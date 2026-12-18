import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import fsSync from "fs"
import path from "path"
import { which } from "@orbit/util/which"
import os from "os"

async function tmpdir() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-which-test-")))
  return { path: dir, [Symbol.asyncDispose]: () => fs.rm(dir, { recursive: true, force: true }) }
}

async function cmd(dir: string, name: string, exec = true) {
  const ext = process.platform === "win32" ? ".cmd" : ""
  const file = path.join(dir, name + ext)
  const body = process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n"
  await fs.writeFile(file, body)
  if (process.platform !== "win32") {
    await fs.chmod(file, exec ? 0o755 : 0o644)
  }
  return file
}

function env(PATH: string): NodeJS.ProcessEnv {
  return {
    PATH,
    PATHEXT: process.env["PATHEXT"],
  }
}

function envPath(Path: string): NodeJS.ProcessEnv {
  return {
    Path,
    PathExt: process.env["PathExt"] ?? process.env["PATHEXT"],
  }
}

function same(a: string | null, b: string) {
  if (process.platform === "win32") {
    expect(a?.toLowerCase()).toBe(b.toLowerCase())
    return
  }

  expect(a).toBe(b)
}

// The test's own reading of what an alias is, to find one without asking the code under test.
function unfollowable(file: string) {
  if (!fsSync.lstatSync(file).isSymbolicLink()) return false
  try {
    fsSync.statSync(file)
    return false
  } catch {
    return true
  }
}

// The folder Orbit starts in belongs to the repository it opened, so a lookup run from there must not depend on it.
function inside<T>(directory: string, run: () => T) {
  const before = process.cwd()
  process.chdir(directory)
  try {
    return run()
  } finally {
    process.chdir(before)
  }
}

describe("util.which", () => {
  test("returns null when command is missing", () => {
    expect(which("orbit-missing-command-for-test")).toBeNull()
  })

  test("finds a command from PATH override", async () => {
    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "tool")

    same(which("tool", env(bin)), file)
  })

  test("uses first PATH match", async () => {
    await using tmp = await tmpdir()
    const a = path.join(tmp.path, "a")
    const b = path.join(tmp.path, "b")
    await fs.mkdir(a)
    await fs.mkdir(b)
    const first = await cmd(a, "dupe")
    await cmd(b, "dupe")

    same(which("dupe", env([a, b].join(path.delimiter))), first)
  })

  test("returns null for non-executable file on unix", async () => {
    if (process.platform === "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await cmd(bin, "noexec", false)

    expect(which("noexec", env(bin))).toBeNull()
  })

  test("uses PATHEXT on windows", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = path.join(bin, "pathext.CMD")
    await fs.writeFile(file, "@echo off\r\n")

    expect(which("pathext", { PATH: bin, PATHEXT: ".CMD" })).toBe(file)
  })

  test("uses Windows Path casing fallback", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "mixed")

    same(which("mixed", envPath(bin)), file)
  })

  test("looks only on PATH, never in the working folder", async () => {
    await using tmp = await tmpdir()
    const here = path.join(tmp.path, "here")
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(here)
    await fs.mkdir(bin)
    await cmd(here, "shadowed")
    await cmd(here, "only-here")
    const installed = await cmd(bin, "shadowed")

    inside(here, () => {
      // The npm `which` package looks in the working folder before PATH on Windows, so a repository could put its own
      // git.exe or rg.exe in front of the installed one.
      same(which("shadowed", env(bin)), installed)
      expect(which("only-here", env(bin))).toBeNull()
    })
  })

  test("does not read an empty PATH entry as the working folder", async () => {
    await using tmp = await tmpdir()
    const here = path.join(tmp.path, "here")
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(here)
    await fs.mkdir(bin)
    await cmd(here, "only-here")
    const installed = await cmd(bin, "installed")

    inside(here, () => {
      expect(which("only-here", env([bin, "", bin].join(path.delimiter)))).toBeNull()
      expect(which("only-here", env(""))).toBeNull()
      same(which("installed", env([bin, ""].join(path.delimiter))), installed)
    })
  })

  test("finds a command in a quoted PATH entry", async () => {
    await using tmp = await tmpdir()
    const file = await cmd(tmp.path, "quoted")

    same(which("quoted", env(`"${tmp.path}"`)), file)
  })

  describe("a relative PATH entry", () => {
    // A decoy in the working folder and in the folders a relative entry can reach from it.
    const plant = async (root: string) => {
      const folders = [root, path.join(root, "bin"), path.join(root, "node_modules", ".bin")]
      await Promise.all(folders.map((folder) => fs.mkdir(folder, { recursive: true })))
      return Promise.all(folders.map((folder) => cmd(folder, "relhit")))
    }
    const relative = [".", "./", "bin", "node_modules/.bin", "node_modules/.bin/"].map((entry) => ({
      name: JSON.stringify(entry),
      spell: () => entry,
    }))
    // Spelled from the test folder so that they reach its `bin` from the working folder, where the decoy is: `D:bin` is
    // the working folder's `bin` on its drive, and `\path\to\bin` is the same folder without a drive.
    const windowsOnly = [
      { name: "a drive-relative entry", spell: (root: string) => `${path.parse(root).root.slice(0, 2)}bin` },
      { name: "a root-relative entry", spell: (root: string) => path.join(root, "bin").slice(2) },
    ]

    for (const { name, spell } of [...relative, ...(process.platform === "win32" ? windowsOnly : [])]) {
      test(`skips ${name}`, async () => {
        await using tmp = await tmpdir()
        const entry = spell(tmp.path)
        await plant(tmp.path)

        expect(inside(tmp.path, () => which("relhit", env(entry)))).toBeNull()
        // Behind an entry that does not resolve, the lookup goes on to the next one.
        const real = path.join(tmp.path, "real")
        await fs.mkdir(real)
        const installed = await cmd(real, "relhit")
        same(
          inside(tmp.path, () => which("relhit", env([entry, real].join(path.delimiter)))),
          installed,
        )
      })
    }

    test("skips .. from a subfolder", async () => {
      await using tmp = await tmpdir()
      await plant(tmp.path)

      expect(inside(path.join(tmp.path, "bin"), () => which("relhit", env("..")))).toBeNull()
    })

    test("still finds the same program through an absolute or quoted entry (control)", async () => {
      await using tmp = await tmpdir()
      const [decoy] = await plant(tmp.path)

      same(inside(tmp.path, () => which("relhit", env(tmp.path))), decoy!)
      same(inside(tmp.path, () => which("relhit", env(`"${tmp.path}"`))), decoy!)
    })
  })

  // An app execution alias (winget, wt, the Store's python) is a reparse point in %LOCALAPPDATA%\Microsoft\WindowsApps
  // that stat cannot follow (EACCES), so the npm package misses it, while where.exe and CreateProcess find it. Each row
  // is skipped, with a line saying so, only where Windows has no alias for this user. Mutation: dropping the alias step,
  // or reading EACCES as "not found", leaves `which` null in every row that expects the alias.
  describe("an app execution alias", () => {
    // A test runner may move LOCALAPPDATA into a home of its own, so the alias folder is found on PATH.
    const windowsApps =
      (process.env["PATH"] ?? "").split(path.delimiter).find((entry) => /[\\/]WindowsApps$/i.test(entry)) ?? ""
    const aliases = () => {
      if (process.platform !== "win32") return []
      const names = windowsApps && fsSync.existsSync(windowsApps) ? fsSync.readdirSync(windowsApps) : []
      // winget first: GitHub's Windows image has it, and it is the alias the regression was found with.
      return names
        .filter((name) => /\.exe$/i.test(name) && unfollowable(path.join(windowsApps, name)))
        .sort((a, b) => Number(b.toLowerCase() === "winget.exe") - Number(a.toLowerCase() === "winget.exe"))
    }
    const first = () => {
      const [name] = aliases()
      if (name) return name
      if (process.platform === "win32") console.log(`skipped: no app execution alias in a WindowsApps folder on PATH`)
      return undefined
    }

    test("is found on PATH by its bare name and by its own name", () => {
      const name = first()
      if (!name) return

      same(which(path.parse(name).name, env(windowsApps)), path.join(windowsApps, name))
      same(which(name, env(windowsApps)), path.join(windowsApps, name))
      // PATHEXT decides the extensions tried, as it does for a file, and with none set they are the package's own.
      expect(which(path.parse(name).name, { PATH: windowsApps, PATHEXT: ".CMD" })).toBeNull()
      const saved = process.env["PATHEXT"]
      delete process.env["PATHEXT"]
      try {
        same(which(path.parse(name).name, { PATH: windowsApps }), path.join(windowsApps, name))
      } finally {
        process.env["PATHEXT"] = saved
      }
    })

    test("is found behind an entry that does not hold it", async () => {
      const name = first()
      if (!name) return
      await using tmp = await tmpdir()

      same(
        which(path.parse(name).name, env([tmp.path, windowsApps].join(path.delimiter))),
        path.join(windowsApps, name),
      )
    })

    test("is found through a link to it in a PATH entry, and never in the working folder", async () => {
      const name = first()
      if (!name) return
      await using tmp = await tmpdir()
      const here = path.join(tmp.path, "here")
      const bin = path.join(tmp.path, "bin")
      await fs.mkdir(here)
      await fs.mkdir(bin)
      // A link to an alias is what an alias looks like to lstat and stat, and it can be put in any folder.
      fsSync.symlinkSync(path.join(windowsApps, name), path.join(bin, "orbit-alias.exe"), "file")
      fsSync.symlinkSync(path.join(windowsApps, name), path.join(here, "orbit-alias.exe"), "file")

      inside(here, () => {
        same(which("orbit-alias", env(bin)), path.join(bin, "orbit-alias.exe"))
        // The working folder is not on PATH, so its alias-like file is never found, whatever kind it is.
        expect(which("orbit-alias", env(path.join(tmp.path, "empty")))).toBeNull()
        expect(which("orbit-alias", env(""))).toBeNull()
        expect(which("orbit-alias", env("."))).toBeNull()
      })
    })

    // The alias step takes only a link that stat fails on with EACCES or EINVAL: a link to nothing (ENOENT) or to a
    // folder (stat succeeds) is not a program.
    for (const [kind, plant] of [
      [
        "a link to nothing",
        (bin: string) => fsSync.symlinkSync(path.join(bin, "missing.exe"), path.join(bin, "orbit-link.exe"), "file"),
      ],
      ["a link to a folder", (bin: string) => fsSync.symlinkSync(bin, path.join(bin, "orbit-link.exe"), "junction")],
    ] as const) {
      test(`is not ${kind}`, async () => {
        if (process.platform !== "win32") return
        await using tmp = await tmpdir()
        plant(tmp.path)

        expect(fsSync.lstatSync(path.join(tmp.path, "orbit-link.exe")).isSymbolicLink()).toBe(true)
        expect(which("orbit-link", env(tmp.path))).toBeNull()
      })
    }
  })

  test("checks a command that names a directory as given", async () => {
    await using tmp = await tmpdir()
    const file = await cmd(tmp.path, "direct")

    same(which(file, env("")), file)
    expect(which(path.join(tmp.path, "absent"), env(tmp.path))).toBeNull()
  })
})
