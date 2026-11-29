import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-ripgrep-path-")))
afterAll(() => fs.rm(root, { recursive: true, force: true }))

const executable = process.platform === "win32" ? "rg.exe" : "rg"

// The one lookup that the search tool (RipgrepBinary) and `orb doctor` share, so the doctor names the ripgrep that runs
// (class 3, class 10): `which` over PATH with Orbit's bin folder after it, then the copy in the bin folder, else none.
async function folders(name: string) {
  const dirs = { path: path.join(root, name, "path"), bin: path.join(root, name, "bin") }
  await Promise.all([dirs.path, dirs.bin].map((dir) => fs.mkdir(dir, { recursive: true })))
  return dirs
}

async function program(dir: string, options: { readonly executable?: boolean } = {}) {
  const file = path.join(dir, executable)
  await Bun.write(file, process.platform === "win32" ? "" : "#!/bin/sh\nexit 0\n")
  if (process.platform !== "win32") await fs.chmod(file, options.executable === false ? 0o644 : 0o755)
  return file
}

async function withPath<A>(value: string, body: () => Promise<A>) {
  const before = process.env.PATH
  process.env.PATH = value
  return body().finally(() => {
    process.env.PATH = before
  })
}

// The module is new in this unit. It is loaded by its path, so that this file typechecks before the module exists and
// fails as a test, not as a load error, until it does.
async function load(): Promise<{ readonly findRipgrep: (bin: string) => string | undefined }> {
  return import(path.join(import.meta.dir, "ripgrep-path.ts"))
}

// Windows names a file in any case, and the lookup may hand back the extension as PATHEXT spells it.
const fold = (text: string | undefined) => (process.platform === "win32" ? text?.toLowerCase() : text)

describe("findRipgrep", () => {
  test("PATH first, then the bin folder, else undefined", async () => {
    const lookup = await load()
    const first = await folders("both")
    const onPath = await program(first.path)
    await program(first.bin)
    expect(fold(await withPath(first.path, async () => lookup.findRipgrep(first.bin)))).toBe(fold(onPath))

    // A copy in the bin folder that `which` passes over (on POSIX, one without the executable bit) is still the one the
    // search tool takes, as RipgrepBinary did before the lookup moved here.
    const second = await folders("bin-only")
    const inBin = await program(second.bin, { executable: false })
    expect(fold(await withPath(second.path, async () => lookup.findRipgrep(second.bin)))).toBe(fold(inBin))

    const third = await folders("none")
    expect(await withPath(third.path, async () => lookup.findRipgrep(third.bin))).toBeUndefined()
  })
})
