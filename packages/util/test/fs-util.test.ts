import path from "path"
import { existsSync, realpathSync } from "fs"
import { mkdtemp, mkdir, rm, symlink } from "fs/promises"
import { tmpdir } from "os"
import { describe, expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { FSUtil } from "../src/fs-util.js"
import { xdgBase } from "../src/path.js"
import { shortPath } from "./fixture/short-name.js"

const windows = process.platform === "win32"

// A path in a tool call is drawn and resolved by `resolveFrom`, on the server and in each client, so each spelling of a
// Windows path names the file that Windows opens: a `\\?\` or `\\.\` prefix is the plain path, and trailing periods
// and spaces go as Windows drops them. Elsewhere these are names like any other.
describe("FSUtil.resolveFrom on Windows spellings", () => {
  const directory = path.resolve(windows ? "C:\\work\\project" : "/work/project")
  const home = path.resolve(windows ? "C:\\Users\\person" : "/home/person")
  const rows: ReadonlyArray<readonly [input: string, windows: string]> = [
    ["\\\\?\\C:\\work\\project\\.env", "C:\\work\\project\\.env"],
    ["\\\\.\\C:\\work\\project\\.env", "C:\\work\\project\\.env"],
    ["//?/C:/work/project/.env", "C:\\work\\project\\.env"],
    ["\\\\?\\c:\\work\\project\\.env", "C:\\work\\project\\.env"],
    ["\\\\?\\UNC\\server\\share\\.env", "\\\\server\\share\\.env"],
    [".env.", "C:\\work\\project\\.env"],
    [".env ", "C:\\work\\project\\.env"],
    [".env. . ", "C:\\work\\project\\.env"],
    ["cfg.\\orbit.json", "C:\\work\\project\\cfg\\orbit.json"],
    ["cfg.", "C:\\work\\project\\cfg"],
    // Windows keeps a space, or a second period, at the end of a part that is not the last.
    ["cfg \\orbit.json", "C:\\work\\project\\cfg \\orbit.json"],
    ["cfg..\\orbit.json", "C:\\work\\project\\cfg..\\orbit.json"],
    // A part of only periods is a name, and `..` climbs.
    ["...", "C:\\work\\project\\..."],
    ["sub\\..\\.env", "C:\\work\\project\\.env"],
    ["~\\.env.", "C:\\Users\\person\\.env"],
    // Controls.
    [".env", "C:\\work\\project\\.env"],
    [".env.local", "C:\\work\\project\\.env.local"],
  ]
  for (const [input, expected] of rows)
    test(`resolves ${JSON.stringify(input)}`, () => {
      expect(FSUtil.resolveFrom(directory, input, home)).toBe(windows ? expected : path.resolve(directory, input))
    })

  test("leaves a path alone off Windows", () => {
    if (windows) return
    expect(FSUtil.windowsTrim("/work/project/.env.")).toBe("/work/project/.env.")
    expect(FSUtil.windowsPath("//?/C:/x")).toBe("//?/C:/x")
  })
})

// The shell analysis asks for a platform that is not the host's, so Windows rules run on any host and POSIX rules on Windows.
describe("FSUtil.resolveFrom with an injected platform", () => {
  const rows: ReadonlyArray<readonly [platform: NodeJS.Platform, directory: string, input: string, expected: string]> = [
    ["win32", "C:\\work", "/c/Users/u/x", "C:\\Users\\u\\x"],
    ["win32", "C:\\work", "/cygdrive/d/x", "D:\\x"],
    ["win32", "C:\\work", "/mnt/c/x", "C:\\x"],
    ["win32", "C:\\work", "\\\\?\\C:\\x", "C:\\x"],
    ["win32", "C:\\work", "x. ", "C:\\work\\x"],
    ["win32", "C:\\work", "~/x", "C:\\Users\\u\\x"],
    ["win32", "C:\\work", "..\\..\\x", "C:\\x"],
    ["linux", "/work", "/c/Users/u/x", "/c/Users/u/x"],
    ["linux", "/work", "x. ", "/work/x. "],
    ["linux", "/work", "~/x", "/home/u/x"],
    ["linux", "/work", "a/../../x", "/x"],
    ["darwin", "/work", "//srv/x", "/srv/x"],
  ]
  for (const [platform, directory, input, expected] of rows)
    test(`${platform} resolves ${JSON.stringify(input)}`, () => {
      expect(FSUtil.resolveFrom(directory, input, platform === "win32" ? "C:\\Users\\u" : "/home/u", platform)).toBe(expected)
    })

  test("windowsPath and windowsTrim take the platform too", () => {
    expect(FSUtil.windowsPath("/c/x", "win32")).toBe("C:/x")
    expect(FSUtil.windowsPath("/c/x", "linux")).toBe("/c/x")
    expect(FSUtil.windowsTrim("C:\\work\\x. ", "win32")).toBe("C:\\work\\x")
    expect(FSUtil.windowsTrim("/work/x. ", "linux")).toBe("/work/x. ")
  })
})

// A Location's folder and an explicit config file are taken only when absolute in this sense, because a server or a
// host would read any other spelling from a folder of its own (class 3, FU-M4-376).
describe("FSUtil.fullyAbsolute", () => {
  const rows: [NodeJS.Platform, string, boolean][] = [
    ["linux", "/work/repo", true],
    ["linux", "repo", false],
    ["linux", "./repo", false],
    ["linux", "../repo", false],
    ["linux", "~/repo", false],
    ["linux", "", false],
    ["darwin", "/", true],
    ["win32", String.raw`C:\work\repo`, true],
    ["win32", "c:/work/repo", true],
    ["win32", String.raw`\\server\share\repo`, true],
    ["win32", "//server/share", true],
    ["win32", "repo", false],
    ["win32", String.raw`..\repo`, false],
    ["win32", String.raw`~\repo`, false],
    ["win32", String.raw`\repo`, false],
    ["win32", "/repo", false],
    ["win32", "/c/repo", false],
    ["win32", "C:repo", false],
    ["win32", "C:", false],
    ["win32", String.raw`\\?\C:\repo`, false],
    ["win32", String.raw`\\.\C:\repo`, false],
    ["win32", "//?/C:/repo", false],
    ["win32", String.raw`\\server`, false],
    ["win32", "\\\\server\\", false],
    ["win32", "", false],
  ]
  for (const [platform, input, expected] of rows)
    test(`${platform} ${JSON.stringify(input)} is ${expected ? "" : "not "}absolute`, () => {
      expect(FSUtil.fullyAbsolute(input, platform)).toBe(expected)
      // Class 3: an XDG base folder is used only when it is fully absolute, and is otherwise ignored.
      expect(xdgBase(input, platform)).toBe(expected ? input : undefined)
    })
  test("an unset XDG base folder names none", () => expect(xdgBase(undefined)).toBeUndefined())
})

// `real` answers the real path the system gives, undefined for a path that is not there, and an error for a name the
// disk refuses (side fix round 2 of foundations-14 part 1, which places recorded session folders by it). Mutations:
// answering undefined for every failure fails the refused-name expectation; the part-by-part `realpath` keeps a link in
// the answer on no platform but keeps the spelled case on Windows, which fails the case expectation there.
describe("FSUtil.real", () => {
  test("gives the real path, undefined for a path that is not there, and an error for a name the disk refuses", async () => {
    const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "fs-real-")))
    try {
      const folder = path.join(root, "Folder")
      await mkdir(folder)
      await symlink(folder, path.join(root, "link"), "junction")
      const answer = async (file: string) => {
        const result = await Effect.runPromise(
          FSUtil.Service.use((fs) => fs.real(file)).pipe(
            Effect.provide(FSUtil.layer.pipe(Layer.provide(NodeFileSystem.layer))),
            Effect.result,
          ),
        )
        return result._tag === "Success" ? result.success : "error"
      }
      expect(await answer(path.join(root, "link"))).toBe(folder)
      expect(await answer(path.join(root, "missing", "deeper"))).toBeUndefined()
      expect(await answer(path.join(root, "a".repeat(40_000)))).toBe("error")
      if (process.platform === "win32") expect(await answer(folder.toUpperCase())).toBe(folder)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

// permissions-3a test 13 (FU-M3-125): `FSUtil.Service.resolve` gives the long name of each part of a path, as the sync
// `FSUtil.resolve` does, so trust and containment code that compares what it resolved with a project folder never meets a
// folder under its 8.3 short name as another folder. On the base it answers with the platform `realPath`, which keeps
// the short names it was given. Mutation: revert to `realPath`; the short rows must fail. Windows only: elsewhere there
// are no short names, and on a Windows volume that makes none the row fails visibly rather than pass.
describe("FSUtil.Service.resolve", () => {
  const resolve = (spelled: string) =>
    Effect.runPromise(
      FSUtil.Service.use((fs) => fs.resolve(spelled)).pipe(
        Effect.provide(FSUtil.layer.pipe(Layer.provide(NodeFileSystem.layer))),
      ),
    )

  ;(windows ? test : test.skip)("resolve gives long names", async () => {
    const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "fs-long-")))
    try {
      const folder = path.join(root, "a-long-folder-name", "another-long-folder")
      const file = path.join(folder, "a-long-file-name.txt")
      await mkdir(folder, { recursive: true })
      await Bun.write(file, "x")
      const short = shortPath(file)
      const shortFolder = shortPath(folder)
      expect([short === undefined || short === file, shortFolder === undefined || shortFolder === folder]).toEqual([
        false,
        false,
      ])
      expect(await resolve(short!)).toBe(file)
      expect(await resolve(shortFolder!)).toBe(folder)
      // A name below a short folder that is not there yet keeps its own spelling, under the folder's long name.
      expect(await resolve(path.join(shortFolder!, "missing.txt"))).toBe(path.join(folder, "missing.txt"))
      // A path whose first folder is not there has no part the system can name, so it keeps its spelling.
      const nowhere = path.join(path.parse(root).root, `no-such~${path.basename(root)}`, "x.txt")
      expect(await resolve(nowhere)).toBe(nowhere)
      // The control: a long path is given back as it is.
      expect(await resolve(file)).toBe(file)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // The system's own real path of a drive made with `subst` is the folder behind it, as it is the share behind a mapped
  // drive, which to the rules is an ordinary path (D9). Only the short parts take their long names, counted from the
  // end, so the drive keeps its letter. Mutation: answer with the system's real path; the drive row fails.
  ;(windows ? test : test.skip)("resolve keeps the drive a short name is reached through", async () => {
    const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "fs-drive-")))
    const drive = [..."QRSTUVWXYZ"].find((letter) => !existsSync(`${letter}:\\`))
    try {
      const folder = path.join(root, "a-long-folder-name")
      await mkdir(folder)
      await Bun.write(path.join(folder, "a-long-file-name.txt"), "x")
      expect([drive !== undefined, await subst([`${drive}:`, root])]).toEqual([true, 0])
      const file = path.join(`${drive}:\\`, "a-long-folder-name", "a-long-file-name.txt")
      const short = shortPath(file)
      expect(short?.includes("~")).toBe(true)
      expect(await resolve(short!)).toBe(file)
    } finally {
      await subst([`${drive}:`, "/D"])
      await rm(root, { recursive: true, force: true })
    }
  })

  // A path that is not there is resolved as it is spelled, so a link in it is not followed, and the system's real path of
  // a part at or below a link is under the link's target, whose names do not line up with the parts spelled above it.
  // Each short part takes the last name of its own real path instead: a short folder above a junction keeps the
  // junction and the missing leaf below it, and a short folder below the junction takes its long name. A short name of
  // the link itself names the link's own entry, which its real path (the target) does not name, so it keeps its spelling.
  // Mutation: align the long names from the end of the deepest existing part's real path (the earlier code); the first
  // and the link rows fail. Mutation: drop the link check; the link row gives the target's name.
  ;(windows ? test : test.skip)(
    "resolve gives long names around a link that a missing leaf is reached through",
    async () => {
      const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "fs-link-")))
      try {
        const folder = path.join(root, "a-long-folder-name")
        const target = path.join(root, "t1", "t2", "t3")
        await mkdir(folder)
        await mkdir(path.join(target, "a-long-inner-folder"), { recursive: true })
        await symlink(target, path.join(folder, "junc"), "junction")
        await symlink(target, path.join(folder, "a-long-junction-name"), "junction")
        const shortFolder = shortPath(folder)
        const shortJunction = shortPath(path.join(folder, "a-long-junction-name"))
        const shortInner = shortPath(path.join(folder, "junc", "a-long-inner-folder"))
        expect(
          [shortFolder, shortJunction, shortInner].map((short) => path.basename(short ?? "").includes("~")),
        ).toEqual([true, true, true])
        expect(await resolve(path.join(shortFolder!, "junc", "missing.txt"))).toBe(
          path.join(folder, "junc", "missing.txt"),
        )
        expect(await resolve(path.join(shortJunction!, "missing.txt"))).toBe(
          path.join(folder, path.basename(shortJunction!), "missing.txt"),
        )
        expect(await resolve(path.join(folder, "junc", path.basename(shortInner!), "missing.txt"))).toBe(
          path.join(folder, "junc", "a-long-inner-folder", "missing.txt"),
        )
        // The control: a part without `~` keeps its spelling, even where the disk has it in another case.
        expect(await resolve(path.join(shortFolder!, "junc", "A-LONG-INNER-FOLDER", "missing.txt"))).toBe(
          path.join(folder, "junc", "A-LONG-INNER-FOLDER", "missing.txt"),
        )
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})

// `subst` under a deadline, awaited so the test's own timeout can still fire while it runs.
async function subst(args: string[]) {
  return Bun.spawn(["subst", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 60_000 }).exited
}
