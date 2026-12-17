import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import { isBuiltin } from "node:module"
import os from "node:os"
import path from "node:path"
import { autoload } from "../../cli/script/autoload"
import { lookupsInDependencies } from "../../cli/script/runtime-requires"
import { makePdf, pageWidth, widths } from "./lib/pdf"
import { removeTree } from "./fixture/remove-tree"
import { runProgram } from "./fixture/run-program"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// The PDF library loads with a dynamic import, which a compiled binary must bundle: a name the bundle leaves open is
// looked up in the folder the binary starts in, and that folder can be a repository that is not trusted yet. These tests
// compile fixture/pdf-pages.ts, start the binary in a folder that holds a marker-writing `pdf-lib`, and cut pages through it.
setDefaultTimeout(CORE_STALL_LIMIT)

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-pdf-compiled-"))
const repository = path.join(root, "repository")
const entry = path.join(import.meta.dir, "fixture", "pdf-pages.ts")
let binary = ""
const decoys = ["pdf-lib", "pako", "tslib", "@pdf-lib/standard-fonts", "@pdf-lib/upng"]

beforeAll(async () => {
  await Promise.all([
    // A decoy for the library and for every package it brought into the lockfile, each writing its own marker.
    ...decoys.map((name) =>
      Bun.write(
        path.join(repository, "node_modules", name, "index.js"),
        `require("fs").writeFileSync(process.cwd() + "/decoy-${name.replace("/", "-")}.marker", "ran")\nmodule.exports = {}\n`,
      ),
    ),
    Bun.write(path.join(repository, "document.pdf"), await makePdf(6)),
  ])
  const built = await Bun.build({ entrypoints: [entry], compile: { ...autoload, outfile: path.join(root, "pdf-pages") } })
  expect(built.success).toBe(true)
  binary = built.outputs[0].path
})

afterAll(() => removeTree(root))

const planted = () =>
  Promise.all(decoys.map((name) => Bun.file(path.join(repository, `decoy-${name.replace("/", "-")}.marker`)).exists()))

// sweep-m6-b-pdf P11 (row 14): the binary reads the PDF through the PDF child, which is the binary started again with
// ORBIT_PDF_CHILD set. Without the dispatch at the top of the entry, that start runs the whole program instead of the
// child, and no page is counted.
test("cuts pages through the compiled binary and never loads the library from the folder it started in", async () => {
  const run = await runProgram([binary, "document.pdf", "2", "4"], { cwd: repository, deadline: CORE_STALL_LIMIT - 10_000 })

  expect(run.stderr.toString()).toBe("")
  expect(run.exitCode).toBe(0)
  expect(JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? "")).toEqual({ total: 6, cut: 3 })
  expect(await planted()).toEqual(decoys.map(() => false))
})

// P11: the dispatch itself. Started as the child, the binary takes a header line and the PDF on stdin and answers with
// its count line, then the cut.
test("started as the PDF child, the compiled binary answers its count line and then the cut", async () => {
  const child = Bun.spawn([binary], {
    cwd: repository,
    env: { ...process.env, ORBIT_PDF_CHILD: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  child.stdin.write(`${JSON.stringify({ first: 2, last: 4 })}\n`)
  child.stdin.write(await Bun.file(path.join(repository, "document.pdf")).bytes())
  await child.stdin.end()
  const late = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(late)

  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  const lines = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
  expect(lines.map((line) => Object.keys(line))).toEqual([["total"], ["cut"]])
  expect(lines[0]).toEqual({ total: 6 })
  expect(await widths(new Uint8Array(Buffer.from(lines[1].cut as string, "base64")))).toEqual([2, 3, 4].map(pageWidth))
  expect(await planted()).toEqual(decoys.map(() => false))
})

// P12 in the compiled binary: it starts the child as itself, with no argument; the runtime's flags and the entry's path
// belong to a run from source.
test("the compiled binary starts the PDF child as itself, with no argument", async () => {
  const run = await runProgram([binary, "--child-command"], { cwd: repository, deadline: CORE_STALL_LIMIT - 10_000 })

  expect(run.exitCode).toBe(0)
  const command = JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? "") as string[]
  expect(command.map((part) => path.basename(part))).toEqual([path.basename(binary)])
  expect(path.isAbsolute(command[0]!)).toBe(true)
})

test("the bundle leaves nothing for the runtime to resolve", async () => {
  const built = await Bun.build({ entrypoints: [entry], target: "bun", minify: false, metafile: true })
  expect(built.success).toBe(true)
  const text = (await Promise.all(built.outputs.map((output) => output.text()))).join("\n")

  // The library is inside the bundle, so these would only appear as imports the bundler could not follow.
  expect(text).not.toMatch(/\bimport\(\s*["']pdf-lib["']\s*\)/)
  expect(text).not.toMatch(/\brequire\(\s*["'](?:canvas|@napi-rs\/canvas)["']\s*\)/)
  // The fixture starts the child through CrossSpawnSpawner, whose CommonJS dependencies require Node's builtins; Bun
  // carries those, so only a require of anything else is a lookup left to the folder.
  const required = [...text.matchAll(/__require\(([^)]*)\)/g)].map((match) => match[1].trim())
  expect(required.filter((name) => !/^["'][^"']+["']$/.test(name) || !isBuiltin(name.slice(1, -1)))).toEqual([])
  expect(text).not.toContain("new Function")
  expect(text).not.toContain("eval(")
  // CrossSpawnSpawner holds a process handle only on Windows. Its one held dlopen call opens kernel32.dll by
  // absolute path in System32, so the folder the binary starts in supplies nothing.
  const inputs = Object.keys(built.metafile!.inputs).map((input) => path.resolve(input).replaceAll("\\", "/"))
  const held = lookupsInDependencies.filter((item) => /\bdlopen\s*\(/.test(item.lookup))
  const kernel32 = held.find(
    (item) => item.input === "packages/util/src/runtime/process-handle.bun.ts" && item.lookup.startsWith("dlopen("),
  )
  if (!kernel32) throw new Error("Missing held kernel32 lookup for the Windows process handle")
  expect(held.filter((item) => inputs.some((file) => file.endsWith(`/${item.input}`)))).toEqual([kernel32])
  const flat = text.replace(/\s+/g, " ")
  const calls = [...flat.matchAll(/\bdlopen\s*\(/g)].map((match) => flat.slice(match.index, match.index + 120))
  expect(calls).toEqual([kernel32.lookup])
  expect(calls[0]).not.toMatch(/dlopen\(\s*["'`]/)
  expect(text).not.toContain("createRequire")
  expect(text).not.toContain("import.meta.resolve")
  expect(text).not.toMatch(/new Worker\(/)
})
