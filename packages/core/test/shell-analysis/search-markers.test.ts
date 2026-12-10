import { describe, expect, test, setDefaultTimeout } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { which } from "@orbit/util/which"
import { runProgram } from "../fixture/run-program"
import { bash, pwsh, powershell, SHELL_START } from "./helper"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// Each attack plants a marker outside a temporary project and a control run shows that the attack really reads it. The
// verdict then has to refuse the attack and allow the safe form (class 14: a negative test must not pass vacuously).

const bashPath = which("bash")
const windows = process.platform === "win32"
const rg = which("rg")
// A missing tool or platform shows as a skip. A precondition that fails inside a test is a failure, never a silent pass.
const withBash = test.skipIf(!bashPath)
const dirs: string[] = []

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-search-")))
  dirs.push(root)
  const outside = path.join(root, "outside")
  const inside = path.join(root, "project")
  fs.mkdirSync(outside)
  fs.mkdirSync(inside)
  fs.writeFileSync(path.join(outside, "marker.txt"), "OUTSIDE_MARKER\n")
  return { root, outside, inside }
}

async function run(cwd: string, command: string) {
  const result = await runProgram([bashPath!, "-c", command], { cwd, env: { ...process.env, RIPGREP_CONFIG_PATH: "" } })
  return result.stdout.toString() + result.stderr.toString()
}

function link(target: string, at: string) {
  try {
    fs.symlinkSync(target, at, windows ? "junction" : "dir")
    return true
  } catch {
    return false
  }
}

process.on("exit", () => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe("xargs splits a name at a blank", () => {
  withBash.skipIf(windows)("a directory named `a ` plus an absolute path reads the outside marker", async () => {
    const { outside, inside } = project()
    // `./a <outside>/x.txt` splits into `./a` and `<outside>/x.txt`.
    const planted = path.join(inside, `a ${outside}`)
    fs.mkdirSync(planted, { recursive: true })
    fs.writeFileSync(path.join(planted, "marker.txt"), "INSIDE\n")
    fs.writeFileSync(path.join(outside, "marker.txt"), "OUTSIDE_MARKER\n")
    const unsafe = "find . -type f | xargs head"
    const safe = "find . -type f -print0 | xargs -0 head"
    // Control: the attack prints the marker.
    expect(await run(inside, unsafe)).toContain("OUTSIDE_MARKER")
    expect(bash(unsafe).readOnly).toBe(false)
    // The safe form prints only the files that exist under the project and is read-only.
    const output = await run(inside, safe)
    expect(output).not.toContain("OUTSIDE_MARKER")
    expect(output).toContain("INSIDE")
    expect(bash(safe).readOnly).toBe(true)
  }, SHELL_START)
})

describe("recursion that follows a link", () => {
  withBash("grep -R reads through a link and grep -r does not", async () => {
    const { outside, inside } = project()
    expect(link(outside, path.join(inside, "docs"))).toBe(true)
    const control = await run(inside, "grep -R OUTSIDE_MARKER .")
    expect(control).toContain("OUTSIDE_MARKER")
    expect(await run(inside, "grep -r OUTSIDE_MARKER .")).not.toContain("OUTSIDE_MARKER")
    expect(bash("grep -R OUTSIDE_MARKER .").readOnly).toBe(false)
    expect(bash("grep -r OUTSIDE_MARKER .").readOnly).toBe(true)
  }, SHELL_START)
  test.skipIf(!bashPath || !rg)("rg -L reads through a link and rg does not", async () => {
    const { outside, inside } = project()
    expect(link(outside, path.join(inside, "docs"))).toBe(true)
    expect(await run(inside, "rg -L OUTSIDE_MARKER")).toContain("OUTSIDE_MARKER")
    expect(await run(inside, "rg OUTSIDE_MARKER")).not.toContain("OUTSIDE_MARKER")
    expect(bash("rg -L OUTSIDE_MARKER").readOnly).toBe(false)
    expect(bash("rg OUTSIDE_MARKER").readOnly).toBe(true)
  }, SHELL_START)
  test.skipIf(!windows)("findstr /S reads through a junction, so it is not on the list", async () => {
    const { outside, inside } = project()
    expect(link(outside, path.join(inside, "docs"))).toBe(true)
    const result = await runProgram(["findstr", "/S", "/M", "OUTSIDE_MARKER", "*"], { cwd: inside })
    expect(result.stdout.toString()).toContain("marker.txt")
    expect(powershell("findstr /S foo *.ts", pwsh()).readOnly).toBe(false)
    expect(powershell("findstr /I foo *.ts", pwsh()).readOnly).toBe(true)
  })
})

describe("the program a search starts", () => {
  test.skipIf(!bashPath || !rg || windows)("rg --pre runs a program per file, and the verdict refuses it", async () => {
    const { inside } = project()
    fs.writeFileSync(path.join(inside, "a.txt"), "hello\n")
    fs.writeFileSync(path.join(inside, "pre.sh"), "#!/bin/sh\necho PRE_RAN > ran.txt\ncat \"$1\"\n", { mode: 0o755 })
    expect(await run(inside, "rg --pre ./pre.sh hello a.txt")).toContain("hello")
    expect(fs.existsSync(path.join(inside, "ran.txt"))).toBe(true)
    expect(bash("rg --pre ./pre.sh hello a.txt").readOnly).toBe(false)
  }, SHELL_START)
  withBash("find -exec writes a file, and the verdict refuses it", async () => {
    const { inside } = project()
    fs.writeFileSync(path.join(inside, "a.txt"), "x\n")
    await run(inside, "find . -name a.txt -exec touch made.txt ';'")
    expect(fs.existsSync(path.join(inside, "made.txt"))).toBe(true)
    expect(bash("find . -name a.txt -exec touch made.txt ';'").readOnly).toBe(false)
  }, SHELL_START)
  withBash("sed w writes a file, and the verdict refuses it", async () => {
    const { inside } = project()
    fs.writeFileSync(path.join(inside, "a.txt"), "x\n")
    await run(inside, "sed -n 'w copy.txt' a.txt")
    expect(fs.existsSync(path.join(inside, "copy.txt"))).toBe(true)
    expect(bash("sed -n 'w copy.txt' a.txt").readOnly).toBe(false)
    expect(bash("sed -n 1p a.txt").readOnly).toBe(true)
  }, SHELL_START)
})

describe("a path operand that a joined folder does not change (class 4)", () => {
  test.skipIf(!windows)("findstr /D: with an absolute outside file prints the marker, and the reads hold that file", async () => {
    const { outside, inside } = project()
    fs.mkdirSync(path.join(inside, "sub"))
    const file = path.join(outside, "marker.txt")
    const result = await runProgram(["findstr", "/D:sub", "OUTSIDE_MARKER", file], { cwd: inside })
    expect(result.stdout.toString()).toContain("OUTSIDE_MARKER")
    // The analysis reads PowerShell's recorded answer for the same shape, since the temporary path is not recorded.
    expect(powershell("findstr /D:sub foo C:\\x\\f", pwsh()).readPaths).toContain("C:\\x\\f")
  })
  const fd = which("fd") ?? which("fdfind")
  test.skipIf(!bashPath || !fd)("fd with a repeated --base-directory uses the last one, so the verdict refuses", async () => {
    const { inside } = project()
    fs.mkdirSync(path.join(inside, "src"))
    const text = `${path.basename(fd!, path.extname(fd!))} --base-directory src --base-directory .. -t f .`
    expect(await run(inside, text)).toContain("outside")
    expect(bash(text).readOnly).toBe(false)
  }, SHELL_START)
})
