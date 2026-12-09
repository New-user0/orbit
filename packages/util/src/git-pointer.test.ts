import { describe, expect, test } from "bun:test"
import path from "path"
import { GitPointer } from "./git-pointer.js"

// sweep-m6-b-git-trust (class 3, class 4): the text of a `gitdir:` line or a `commondir` file is read by one function,
// which core's `GitLayout` and flow's `Git.pointer` both call, so that the place Orbit judges before git starts is the
// place flow judges. Rows Q1 to Q3 of the shared table (`packages/flow/test/fixture/git-pointers.ts`) drive the
// drive-relative spelling through `GET /api/vcs/status` and `orb flow run`; this pins the reading itself on every platform.
// Mutation: drop `DRIVE_RELATIVE` from `place`; the drive-relative rows then answer a place against the base.

const base = path.resolve("repo", "work", ".git")
const drive = path.parse(base).root

describe("GitPointer.place", () => {
  test.each(["C:..\\other\\.git", "c:other/.git", "C:", "Q:rel"])(
    "refuses %j, a drive with no separator after it, which git reads against its own working folder",
    (text) => {
      expect(GitPointer.place(base, text, drive)).toBeUndefined()
    },
  )

  test.each(["\\\\127.0.0.1\\x$\\repo", "//127.0.0.1/x/repo"])("refuses %j, a share, unopened", (text) => {
    expect(GitPointer.place(base, text, drive)).toBeUndefined()
  })

  test("refuses no text", () => {
    expect(GitPointer.place(base, undefined, drive)).toBeUndefined()
  })

  test("resolves a relative path against its base", () => {
    expect(GitPointer.place(base, "../other/.git", drive)).toBe(path.resolve(base, "..", "other", ".git"))
    expect(GitPointer.place(base, "gd", drive)).toBe(path.join(base, "gd"))
  })

  test("takes an absolute path as written", () => {
    const absolute = path.resolve("elsewhere", ".git")
    expect(GitPointer.place(base, absolute, drive)).toBe(absolute)
    expect(GitPointer.place(base, absolute.replaceAll("\\", "/"), drive)).toBe(absolute)
  })

  // A rooted path with no drive names the place on `drive`, and none where that is not where it names against the base.
  test.skipIf(process.platform !== "win32")("refuses a rooted path with no drive that names another place", () => {
    const other = drive.toUpperCase().startsWith("Z") ? "Y:\\" : "Z:\\"
    expect(GitPointer.place(base, "\\x\\.git", drive)).toBe(path.resolve(drive, "x", ".git"))
    expect(GitPointer.place(base, "\\x\\.git", other)).toBeUndefined()
  })
})

// The 9 Dec decision (after review round 4): one function, used by both core and flow. Mutation: give either reader a
// resolver of its own (`path.resolve(base, named)` in core's `place` or flow's `follow`); this test then fails.
describe("core and flow read a pointer with the one function", () => {
  const sources = {
    core: path.join(import.meta.dir, "..", "..", "core", "src", "git", "layout.ts"),
    flow: path.join(import.meta.dir, "..", "..", "flow", "src", "git.ts"),
  }
  for (const [name, file] of Object.entries(sources))
    test(`${name} imports GitPointer and resolves no pointer text itself`, async () => {
      const text = await Bun.file(file).text()
      expect(text).toContain('import { GitPointer } from "@orbit/util/git-pointer"')
      expect(text).toContain("GitPointer.place(base, named, drive)")
      expect(text).not.toMatch(/path\.(resolve|join)\(base, named\)/)
      expect(text).not.toMatch(/path\.isAbsolute\(named\)/)
    })
})
