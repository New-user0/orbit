import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { findHashImport, verifyArtifact } from "../script/verify-artifact"
import { makePdf, pageWidth, widths } from "../../core/test/lib/pdf"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { runProgram } from "../../core/test/fixture/run-program"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { isolatedEnv } from "./fixture/environment"
import { scriptedModel } from "./fixture/scripted-model"

// Every spelling of a `#name` import in the source, each built by the real bundler with the name left external, as the
// release build does, minified and not.
const sources = {
  require: `const m = require("#ext"); console.log(m)`,
  "require in a template": "console.log(require(`#ext`))",
  "require.resolve": `console.log(require.resolve("#ext"))`,
  "side-effect import": `import "#ext"`,
  "dynamic import": `console.log(await import("#ext"))`,
  "default import": `import x from "#ext"; console.log(x)`,
  "namespace import": `import * as x from "#ext"; console.log(x)`,
}
const clean = [
  `import("./chunk.js")`,
  `import("node:fs")`,
  `require("fs")`,
  `import x from"pkg"`,
  `const label = "#heading"`,
  `text.replace("#", "")`,
  `document.querySelector("#app")`,
  `$("#id")`,
]

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-verify-artifact-"))
// The binary this file builds and runs can hold its folder for a moment after it exits on Windows (EBUSY).
afterAll(() => removeTree(root))
const bundle = async (source: string, minify: boolean) => {
  const entry = path.join(root, `entry-${Bun.hash(source)}.ts`)
  await Bun.write(entry, source)
  const built = await Bun.build({ entrypoints: [entry], target: "bun", minify, external: ["#ext"] })
  expect(built.success).toBe(true)
  return built.outputs[0].text()
}

test.each(Object.entries(sources).flatMap(([name, source]) => [true, false].map((minify) => [name, minify, source] as const)))(
  "finds a # import in bundler output: %s (minified: %p)",
  async (_name, minify, source) => {
    expect(findHashImport(await bundle(source, minify))).toBeDefined()
  },
)

test.each(clean)("leaves ordinary code alone: %s", (text) => {
  expect(findHashImport(`var a = 1;${text};var b = 2`)).toBeUndefined()
})

test("fails an artifact that carries a # import, wherever it falls in the file", async () => {
  const file = path.join(root, "bundle.js")
  await Bun.write(file, `${"x".repeat(2_000_000)};import("#internal/thing")${"y".repeat(10)}`)
  await expect(verifyArtifact(file)).rejects.toThrow("#internal/thing")

  await Bun.write(file, `${"x".repeat(2_000_000)};import("./chunk.js")`)
  await expect(verifyArtifact(file)).resolves.toBeUndefined()
})

test("finds the alias binding of an earlier read", async () => {
  const file = path.join(root, "split.js")
  await Bun.write(file, `var o=import.meta.require;${"x".repeat(3_000_000)};o("#ext");`)
  await expect(verifyArtifact(file)).rejects.toThrow("#ext")
})

// sweep-m6-b-runner-3 T6 (R13, class 10): the structured-output Worker is a second entry of the compiled binary
// (packages/core/src/session/output-worker.ts, embedded as output-worker.js), so the binary starts it from its own
// embedded files, never by a name looked up in the folder it runs in. The release build of this platform (`--single`)
// must pass its own checks with it (verify-artifact and the build lookup guard run inside the build and fail it), embed
// the entry, and check a `$ref` schema through it in the compiled `orb -p`: the wrong answer is rejected with the
// validator's failure and the right one is the structured output. The embed is checked by the file's name in the
// binary's own file system (`B:/~BUN/root/` on Windows, `/$bunfs/root/` elsewhere), the folder Bun.main is in: only the
// second entry writes that name, while the main bundle always holds output.ts's relative "./output-worker.js", so a
// check for the bare name passes without the entry. Mutation: drop the entry from build.ts (the binary embeds no
// root/output-worker.js, and its check cannot start the Worker, so both hand-ins are rejected).
// The row starts two programs in turn, the build (16 s on a Windows desktop at ced4ffed) and the binary (2 s), so each
// gets half of the row's stall limit; the build unit measures both under CI load and sets them from the numbers.
const EACH = (CLI_STALL_LIMIT - 10_000) / 2
// The release build of this platform runs once, for whichever row below needs it first.
let single: Promise<string> | undefined
const buildSingle = () => {
  single ??= (async () => {
    const outdir = path.join(root, "single")
    const cli = path.join(import.meta.dir, "..")
    const build = await runProgram(
      [process.execPath, "run", "script/build.ts", "--single", "--skip-install", `--outdir=${outdir}`],
      { cwd: cli, deadline: EACH },
    )
    expect({
      code: build.exitCode,
      log: build.success ? "" : build.stdout.toString() + build.stderr.toString(),
    }).toEqual({
      code: 0,
      log: "",
    })
    const binary = (await Array.fromAsync(new Bun.Glob("*/bin/orb{,.exe}").scan({ cwd: outdir, absolute: true })))[0]
    expect(binary).toBeDefined()
    return binary!
  })()
  return single
}
test(
  "embeds the structured-output Worker and keeps it free of runtime imports",
  async () => {
    const binary = await buildSingle()
    const embedded = `${process.platform === "win32" ? "B:/~BUN" : "/$bunfs"}/root/output-worker.js`
    expect(Buffer.from(await Bun.file(binary!).arrayBuffer()).includes(embedded)).toBe(true)

    const right = { root: { name: "Ada", friends: [{ name: "Grace" }] } }
    const model = scriptedModel([
      { tool: { name: "StructuredOutput", input: { root: { name: "Ada", friends: [{ name: 7 }] } } } },
      { tool: { name: "StructuredOutput", input: right } },
      "",
    ])
    const home = await fs.realpath(await fs.mkdtemp(path.join(root, "home-")))
    const workspace = path.join(home, "workspace")
    await fs.mkdir(workspace)
    await model.configure(home)
    const schema = path.join(home, "people.json")
    await Bun.write(
      schema,
      JSON.stringify({
        type: "object",
        $defs: {
          person: {
            type: "object",
            properties: { name: { type: "string" }, friends: { type: "array", items: { $ref: "#/$defs/person" } } },
            required: ["name"],
          },
        },
        properties: { root: { $ref: "#/$defs/person" } },
        required: ["root"],
      }),
    )
    try {
      const run = await runProgram(
        [
          binary!,
          "-p",
          "--standalone",
          "--model",
          model.model,
          "--output-format",
          "json",
          "--json-schema",
          schema,
          "say ok",
        ],
        {
          cwd: workspace,
          env: isolatedEnv(home, { USERPROFILE: home, ORBIT_CONFIG: undefined, ORBIT_CONFIG_CONTENT: undefined }),
          deadline: EACH,
        },
      )
      const result = JSON.parse(run.stdout.toString())
      expect({ code: run.exitCode, error: result.error, structured: result.structured_output }).toEqual({
        code: 0,
        error: undefined,
        structured: right,
      })
      expect(JSON.stringify(model.steps[1]?.body.messages)).toContain(
        "/root/friends/0/name: must be a string, not a number",
      )
    } finally {
      await model.stop()
    }
  },
  CLI_STALL_LIMIT,
)

// sweep-m6-b-pdf P11 (row 14, class 10): a compiled orb reads a PDF by starting itself again as the PDF child, with
// ORBIT_PDF_CHILD set, and its entry dispatches to the child before anything else runs. Started that way in a folder
// that holds a marker-writing `pdf-lib`, the release binary takes a header line and the PDF on stdin and answers with
// its count line and then the cut, and loads nothing from the folder. Mutation: drop the dispatch from the CLI's entry
// (the binary runs the CLI instead, which prints its version and no count line). The dispatch is decided by the
// variable alone, so the row passes `--version`: without the dispatch, a bare `orb` starts a background server that
// outlives the row.
test(
  "started as the PDF child, the compiled orb answers its count line and the cut",
  async () => {
    const binary = await buildSingle()
    const folder = await fs.realpath(await fs.mkdtemp(path.join(root, "pdf-child-")))
    await Bun.write(
      path.join(folder, "node_modules", "pdf-lib", "index.js"),
      `require("fs").writeFileSync(process.cwd() + "/decoy.marker", "ran")\nmodule.exports = {}\n`,
    )
    const child = Bun.spawn([binary, "--version"], {
      cwd: folder,
      env: isolatedEnv(folder, { ORBIT_PDF_CHILD: "1" }),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    })
    child.stdin.write(`${JSON.stringify({ first: 2, last: 4 })}\n`)
    child.stdin.write(await makePdf(6))
    await child.stdin.end()
    const late = setTimeout(() => child.kill(), EACH)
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
    expect(await widths(new Uint8Array(Buffer.from(lines[1].cut as string, "base64")))).toEqual(
      [2, 3, 4].map(pageWidth),
    )
    expect(await Bun.file(path.join(folder, "decoy.marker")).exists()).toBe(false)
  },
  CLI_STALL_LIMIT,
)
