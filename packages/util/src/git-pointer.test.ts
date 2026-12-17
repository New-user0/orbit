import { describe, expect, test } from "bun:test"
import path from "path"
import { GitPointer } from "./git-pointer.js"

// sweep-m6-b-git-trust (class 3, class 4): the text of a `gitdir:` line or a `commondir` file is read by one function,
// which core's `GitLayout` and flow's `Git.pointer` both call. It takes a closed list of shapes and answers none ("cannot
// tell") for every other, which the precheck refuses without starting git (the 9 and 10 Dec decisions). The rows of the
// shared table (`packages/flow/test/fixture/git-pointers.ts`) drive these spellings through `GET /api/vcs/status` and
// `orb flow run`; this pins the reading itself, one row per spelling, on every platform.
//
// Mutations, each failing the rows named: accept a rooted path with no drive (`ROOT` as `/^([A-Za-z]:)?[\\/]/`) fails
// the Windows rooted rows; drop the `crossed` check fails the relative rows read on a moved folder; let a part end with a
// space or a dot on Windows fails the white space, trailing and dot rows there; refuse a leading space on Windows again
// fails the two leading space rows there; read a part outside Windows by the Windows rule (the round 6 review's case)
// fails every row that is taken only outside Windows; take a `.` or `..` part there (drop the `(?!\.\.?$)`) fails the
// `.` and `..` rows; take a line break there fails the line break and carriage return rows; let a part be empty fails
// the empty text and the empty part rows; accept a share (two separators) fails the share rows; let an absolute path
// climb first, as a relative one may (`start` from the first part that is not `..` for both), fails the climbing
// absolute row.

const windows = process.platform === "win32"
const base = path.resolve("repo", "work", ".git")
// The drive of the base on Windows; elsewhere a drive spelling is only text, which no POSIX path starts with.
const drive = windows ? path.parse(base).root.slice(0, 2) : "C:"

// The text and whether it is taken, on Windows and elsewhere. Outside Windows a backslash, a colon, a wildcard, a quote
// and a leading or trailing space or dot are parts of a name that the system allows and git writes as it is, so a text
// that holds one names a place under the base there (a drive or a share spelling is only a name in the folder).
const rows: readonly (readonly [string, string, { readonly win32: boolean; readonly posix: boolean }])[] = [
  ["absolute, drive and backslash", `${drive}\\x\\.git`, { win32: true, posix: true }],
  ["absolute, drive and slash", `${drive}/x/.git`, { win32: true, posix: true }],
  ["absolute, slash (a POSIX path)", "/x/.git", { win32: false, posix: true }],
  ["relative", "inner/.git", { win32: true, posix: true }],
  ["relative with backslashes", "inner\\.git", { win32: true, posix: true }],
  ["relative, climbing first (a submodule's pointer)", "../.git/modules/s", { win32: true, posix: true }],
  ["relative, climbing only (a worktree entry's commondir)", "../..", { win32: true, posix: true }],
  ["a name with a space inside", "my work/.git", { win32: true, posix: true }],
  ["rooted, no drive, backslash", "\\x\\.git", { win32: false, posix: true }],
  ["a Git Bash path", "/c/x/.git", { win32: false, posix: true }],
  ["a Cygwin path", "/cygdrive/c/x/.git", { win32: false, posix: true }],
  ["a WSL path", "/mnt/c/x/.git", { win32: false, posix: true }],
  ["a drive with no separator", "C:x\\.git", { win32: false, posix: true }],
  ["a drive with no separator, climbing", "C:..\\x\\.git", { win32: false, posix: true }],
  ["a drive alone", "C:", { win32: false, posix: true }],
  ["a drive root alone", "C:\\", { win32: false, posix: true }],
  ["a slash and a drive", "/C:/x/.git", { win32: false, posix: true }],
  ["a \\\\?\\ path", "\\\\?\\C:\\x\\.git", { win32: false, posix: true }],
  ["a \\\\.\\ path", "\\\\.\\C:\\x\\.git", { win32: false, posix: true }],
  ["a \\??\\ path", "\\??\\C:\\x\\.git", { win32: false, posix: true }],
  ["a UNC share", "\\\\127.0.0.1\\x$\\repo", { win32: false, posix: true }],
  ["a share with slashes", "//127.0.0.1/x/repo", { win32: false, posix: false }],
  ["empty text", "", { win32: false, posix: false }],
  ["a space", " ", { win32: false, posix: true }],
  ["a tab", "\t", { win32: false, posix: true }],
  ["a tab inside a name", "in\tner/.git", { win32: false, posix: true }],
  ["a leading space", " inner/.git", { win32: true, posix: true }],
  ["a leading space in a later part", "x/ inner/.git", { win32: true, posix: true }],
  ["a trailing space", "inner/.git ", { win32: false, posix: true }],
  ["a trailing dot", "inner/.git.", { win32: false, posix: true }],
  ["a part that ends with a space", "inner /.git", { win32: false, posix: true }],
  ["a part that is only dots", ".../.git", { win32: false, posix: true }],
  ["a . part", "./inner/.git", { win32: false, posix: false }],
  ["a . part inside", "inner/./.git", { win32: false, posix: false }],
  ["a . part at the end", "inner/.", { win32: false, posix: false }],
  ["a .. part after a name", "x/../inner/.git", { win32: false, posix: false }],
  ["a .. part at the end", "inner/..", { win32: false, posix: false }],
  [
    "an absolute path with a .. part",
    `${windows ? `${drive}\\` : "/"}w/x/../inner/.git`,
    { win32: false, posix: false },
  ],
  ["an absolute path that climbs first", `${windows ? `${drive}\\` : "/"}../inner/.git`, { win32: false, posix: false }],
  ["an empty part", "inner//.git", { win32: false, posix: false }],
  ["a trailing separator", "inner/.git/", { win32: false, posix: false }],
  ["a stream name", "inner/.git:x", { win32: false, posix: true }],
  ["a wildcard", "inner/*.git", { win32: false, posix: true }],
  ["a question mark", "inner/?.git", { win32: false, posix: true }],
  ["a quote", 'inner/".git', { win32: false, posix: true }],
  ["an angle bracket", "inner/<.git", { win32: false, posix: true }],
  ["a bar", "inner/|.git", { win32: false, posix: true }],
  ["a NUL", "inner/.git\u0000x", { win32: false, posix: false }],
  ["a line break", "inner/.git\nx", { win32: false, posix: false }],
  ["a carriage return", "inner/.git\rx", { win32: false, posix: false }],
]

describe("GitPointer.place takes a closed list of shapes", () => {
  for (const [name, text, taken] of rows) {
    const expected = windows ? taken.win32 : taken.posix
    test(`${name} (${JSON.stringify(text)}): ${expected ? "the place against the base" : "none"}`, () => {
      expect(GitPointer.place(base, text, false)).toBe(expected ? path.resolve(base, text) : undefined)
    })
  }

  test("no text: none", () => {
    expect(GitPointer.place(base, undefined, false)).toBeUndefined()
  })

  // A relative pointer read for a folder that git starts in on another drive than its real path is none; an absolute one
  // still names its place.
  test("a relative pointer read on a moved folder: none; an absolute one: its place", () => {
    for (const text of ["inner/.git", "../..", "../.git/modules/s"])
      expect(GitPointer.place(base, text, true)).toBeUndefined()
    const absolute = windows ? `${drive}\\x\\.git` : "/x/.git"
    expect(GitPointer.place(base, absolute, true)).toBe(path.resolve(absolute))
  })
})

describe("GitPointer.crossed", () => {
  test.skipIf(!windows)("a folder on another drive than its real path is crossed, in either letter case", () => {
    const other = drive.toUpperCase() === "Z:" ? "Y:" : "Z:"
    expect(GitPointer.crossed(`${other}\\proj`, `${drive}\\root\\proj`)).toBe(true)
    expect(GitPointer.crossed(`${drive.toLowerCase()}\\proj`, `${drive.toUpperCase()}\\root\\proj`)).toBe(false)
  })

  test("a folder on the drive of its real path is not crossed", () => {
    expect(GitPointer.crossed(path.resolve("j"), path.resolve("deep", "work"))).toBe(false)
  })
})

// The 9 and 10 Dec decisions: one function, used by both core and flow. Mutation: give either reader a resolver of its
// own (`path.resolve(base, named)` in core's `place` or flow's `follow`); this test then fails.
describe("core and flow read a pointer with the one function", () => {
  const sources = {
    core: path.join(import.meta.dir, "..", "..", "core", "src", "git", "layout.ts"),
    flow: path.join(import.meta.dir, "..", "..", "flow", "src", "git.ts"),
  }
  for (const [name, file] of Object.entries(sources))
    test(`${name} imports GitPointer and resolves no pointer text itself`, async () => {
      const text = await Bun.file(file).text()
      expect(text).toContain('import { GitPointer } from "@orbit/util/git-pointer"')
      expect(text).toContain("GitPointer.place(base, named, moved)")
      expect(text).toContain("GitPointer.crossed(")
      expect(text).not.toMatch(/path\.(resolve|join)\(base, named\)/)
      expect(text).not.toMatch(/path\.isAbsolute\(named\)/)
    })
})
