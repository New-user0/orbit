import { describe, expect, test } from "bun:test"
import path from "path"
import type { Permission } from "@orbit/schema/permission"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"
import { native } from "../lib/path-rules"

// permissions-3a-p1: direct rows for the parts of `PathRules` and of the path family in `PermissionMatch` that the runner
// rows of rules.test.ts do not reach. They count for no row of the spec's outcome matrix; each pins one line, named by
// the mutation that fails it.

const root = path.resolve("/orbit-units")
const folders = {
  directory: path.join(root, "repo", "pkg"),
  config: path.join(root, "config"),
  home: path.join(root, "home"),
}
const at = (...parts: string[]) => path.join(root, ...parts)
const session = { source: "session" } as const

describe("PathRules.matches", () => {
  // Mutation: add the pattern as a string, which the library splits at line breaks (`*` then matches everything).
  test("a line break in a pattern does not make it two patterns", () => {
    expect(PathRules.matches(native("Read", "//x\n*", "deny", session), at("y"), folders)).toBe(false)
  })

  // Mutation: trim a trailing `/**` with nothing before it, which leaves an empty pattern that matches nothing.
  test("~/** covers what is in the home folder and nothing outside it", () => {
    const rule = native("Read", "~/**", "deny", session)
    expect({
      inside: PathRules.matches(rule, at("home", "a", "b"), folders),
      outside: PathRules.matches(rule, at("elsewhere", "b"), folders),
    }).toEqual({ inside: true, outside: false })
  })

  // Mutation: resolve a relative subject from the process's folder when no folders are given; the second row then
  // matches. Dropping the check for an anchored rule fails the first row with a TypeError.
  test("without the Location's folders an anchored rule and a relative subject match nothing", () => {
    expect(PathRules.matches(native("Read", "a.txt", "deny", session), at("a.txt"))).toBe(false)
    expect(PathRules.matches(native("Read", PathRules.exact(path.resolve("a.txt")), "deny", session), "a.txt")).toBe(
      false,
    )
  })

  // Mutation: drop `isPathValid`; the library then throws for the empty path and for one that climbs out.
  test("the anchor's folder itself and a place outside it match nothing", () => {
    const rule = native("Read", "**", "deny", session)
    expect({
      itself: PathRules.matches(rule, folders.directory, folders),
      outside: PathRules.matches(rule, at("repo", "x"), folders),
    }).toEqual({ itself: false, outside: false })
  })
})

describe("PathRules.matches: anchors and literal characters", () => {
  // Mutation: drop both slashes of `//` instead of one; the single part `x` then floats and matches an `x` at any depth.
  test("a // pattern of one part names that part of the root and no deeper folder of the name", () => {
    const deep = at("repo", "x")
    expect({
      rooted: PathRules.matches(native("Read", `//${path.basename(deep)}`, "deny", session), deep, folders),
      exact: PathRules.matches(native("Read", PathRules.exact(deep), "deny", session), deep, folders),
    }).toEqual({ rooted: false, exact: true })
  })

  // The library writes `\` as `/` in a Windows path only when it holds no control character, and a literal `?` is
  // written as NUL, so a path below an anchor must reach it with `/` already. Mutation: hand the library the platform's
  // `relative` as it is; on Windows the deny then misses `a\q?m`.
  test("an escaped ? matches a literal ? in a name below the session folder, and no other character", () => {
    const rule = native("Read", "a/q\\?m", "deny", session)
    expect({
      literal: PathRules.matches(rule, path.join(folders.directory, "a", "q?m"), folders),
      other: PathRules.matches(rule, path.join(folders.directory, "a", "qXm"), folders),
    }).toEqual({ literal: true, other: false })
  })
})

describe("PathRules.exact", () => {
  // The saved rule names a drive as `//c/…`, the spelling the person writes. Mutation: keep the drive's case.
  test("writes the place from the root, a drive as its lower-case letter", () => {
    expect(PathRules.exact(process.platform === "win32" ? "C:\\Keys\\id" : "/Keys/id")).toBe(
      process.platform === "win32" ? "//c/Keys/id" : "//Keys/id",
    )
  })
})

describe("PathRules.rootOf", () => {
  // Mutations: leave out the agent source (an agent's rules from a document then take the session folder); return the
  // config folder for the last case.
  test("an agent's rules from a project document take its holder; a managed document's take the session folder", () => {
    expect({
      agent: PathRules.rootOf(
        { source: "agent", scope: "project", document: at("repo", ".orbit", "orbit.json") },
        folders,
      ),
      managed: PathRules.rootOf({ source: "config", scope: "managed", document: at("managed", "orbit.json") }, folders),
      user: PathRules.rootOf({ source: "config", scope: "user" }, folders),
    }).toEqual({ agent: at("repo"), managed: folders.directory, user: folders.config })
  })
})

describe("PathRules.lint", () => {
  // Mutations: report a tool rule with no pattern; lint every action; drop the `*` neighbour checks or the escape.
  const valid: ReadonlyArray<readonly [string, string]> = [
    ["Write", "*"],
    ["Bash", "#x"],
    ["Read", "a/**/b"],
    ["Read", "a**b"],
    ["Read", "a\\*b"],
    ["Read", "*x"],
    ["Read", "src/*x"],
    ["Read", "a*.md"],
  ]
  for (const [action, pattern] of valid)
    test(`reports nothing for ${action}(${pattern})`, () => {
      expect(PathRules.lint(native(action, pattern, "deny", session))).toEqual([])
    })
})

describe("PermissionMatch.verdict: legacy rules and case", () => {
  // Mutation: drop the path actions from the case flag; on Linux and macOS the allow then misses `SRC/x`. Making every
  // legacy rule ignore case fails the shell row there. On Windows every legacy rule ignored case before and still does.
  test("a legacy path allow meets another case of the name; a shell rule keeps its case off Windows", () => {
    const verdict = (action: string, subject: string, rule: Permission.Rule): string =>
      PermissionMatch.verdict(action, [subject], [], [[rule]], folders)?.effect ?? "none"
    expect(verdict("Read", "SRC/x", { action: "read", resource: "src/*", effect: "allow" })).toBe("allow")
    expect(verdict("Bash", "LS", { action: "bash", resource: "ls", effect: "allow" })).toBe(
      process.platform === "win32" ? "allow" : "none",
    )
  })
})

describe("PermissionMatch.verdict: an Edit allow and a Read", () => {
  const user = { source: "config", scope: "user", document: at("config", "orbit.json") } as const
  const editAllow = native("Edit", "src/**", "allow", user)
  const read = (action: string, lists: ReadonlyArray<Permission.Ruleset>) =>
    PermissionMatch.verdict(action, ["src/a.txt"], [], lists, folders)?.effect

  test("control: a native Edit allow allows a Read that nothing decided", () => {
    expect(read("Read", [[editAllow]])).toBe("allow")
  })

  // Mutation: take any list's Edit allow; the deny of edits in another list then lets the read through.
  test("not when another list denies the edit", () => {
    expect(read("Read", [[editAllow], [{ action: "edit", resource: "*", effect: "deny" }]])).toBeUndefined()
  })

  // Mutation: let any Edit allow decide; a legacy `edit` allow then allows reads.
  test("not by a legacy edit allow", () => {
    expect(read("Read", [[{ action: "edit", resource: "*", effect: "allow" }]])).toBeUndefined()
  })

  // Mutation: drop the check of the action; a command whose text the Edit allow matches is then allowed.
  test("only for a Read", () => {
    expect(read("Bash", [[native("Edit", "**", "allow", user)]])).toBeUndefined()
  })
})
