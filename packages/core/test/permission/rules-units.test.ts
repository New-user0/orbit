import { describe, expect, test } from "bun:test"
import path from "path"
import ignore from "ignore"
import type { Permission } from "@orbit/schema/permission"
import { CompatNames } from "@orbit/compat/names"
import { Agent } from "@orbit/core/agent"
import { PermissionMatch } from "@orbit/core/permission/match"
import { Gitignore } from "@orbit/core/permission/gitignore"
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
  // Mutations: add the pattern as a string, which the library splits at line breaks, and read the last rule it makes (`*`
  // then matches everything) or the first (`y` then matches `y`).
  test("a line break in a pattern does not make it two patterns", () => {
    expect(PathRules.matches(native("Read", "//x\n*", "deny", session), at("y"), folders)).toBe(false)
    expect(PathRules.matches(native("Read", "y\nz", "deny", session), path.join(folders.directory, "y"), folders)).toBe(
      false,
    )
  })

  // Mutation: drop both characters of `~/` instead of the `~` alone; the name then floats and matches at any depth below
  // the home folder.
  test("a ~/ pattern of one name names it in the home folder and in no folder below", () => {
    const rule = native("Read", "~/a.txt", "deny", session)
    expect({
      home: PathRules.matches(rule, at("home", "a.txt"), folders),
      below: PathRules.matches(rule, at("home", "sub", "a.txt"), folders),
    }).toEqual({ home: true, below: false })
  })

  // Mutation: take an absolute subject as it is spelled; a `//` deny then misses the place spelled through `..`.
  test("an absolute subject spelled through .. is the place it resolves to", () => {
    const rule = native("Read", PathRules.exact(at("repo", "secret.txt")), "deny", session)
    expect(PathRules.matches(rule, [at("repo", "x"), "..", "secret.txt"].join(path.sep), folders)).toBe(true)
  })

  // Class 7, coordinator decision of 9 Dec (after review round 4): a list is compiled once. The compiled form is kept with
  // each rule, so a list of 5,000 distinct patterns, more than the 4,096 the global table of round 3 held, is not
  // compiled again by its second check: every rule still has the compiled form it got in the first. Mutation: keep the
  // compiled forms in a table by pattern that empties when it holds 4,096 (round 3); the first rules then get new ones.
  test("a list of 5,000 distinct patterns is compiled by its first check and not again by its second", () => {
    const rules = Array.from({ length: 5_000 }, (_, index) =>
      native("Read", `once/d${index}/**/*.txt`, "deny", session),
    )
    const subject = path.join(folders.directory, "once", "x.md")
    expect(PermissionMatch.last("Read", [subject], rules, folders)).toBeUndefined()
    const first = rules.map((rule) => PathRules.compile(rule))
    expect(PermissionMatch.last("Read", [subject], rules, folders)).toBeUndefined()
    const second = rules.map((rule) => PathRules.compile(rule))
    expect(second.filter((compiled, index) => compiled !== first[index])).toHaveLength(0)
    expect(first.every((compiled) => compiled !== undefined)).toBe(true)
  })

  // Class 7 (coordinator decision of 10 Dec, after review round 9): a pattern of `LENGTH` (256) characters and one of
  // `WILDCARDS` (8) wildcards are run, and one character or one wildcard more is over the budget: an allow of it matches
  // nothing and a deny every subject, as an ask (`PermissionMatch.last`), and lint reports it. The subject is one the
  // patterns at the caps do not match, so only the outcome over the budget matches it. Mutations: let a cap admit one
  // more (`>` as `>=` for either in `build`); the row over it then runs and matches nothing.
  test("a pattern at either cap is run, and one past it is over the budget", () => {
    const subject = path.join(folders.directory, "b".repeat(PathRules.LENGTH + 10))
    const rows = {
      length: `${"a".repeat(PathRules.LENGTH - 1)}*`,
      lengthOver: `${"a".repeat(PathRules.LENGTH)}*`,
      wildcards: "*a".repeat(PathRules.WILDCARDS),
      wildcardsOver: "*a".repeat(PathRules.WILDCARDS + 1),
    }
    const outcome = (pattern: string) => ({
      deny: PathRules.matches(native("Read", pattern, "deny", session), subject, folders),
      allow: PathRules.matches(native("Read", pattern, "allow", session), subject, folders),
      lint: PathRules.lint(native("Read", pattern, "deny", session)).map((problem) => problem.kind),
    })
    const found: unknown = {
      sizes: [rows.length.length, PathRules.wildcards(rows.wildcards)],
      ...Object.fromEntries(Object.entries(rows).map(([name, pattern]) => [name, outcome(pattern)])),
    }
    expect(found).toEqual({
      sizes: [256, 8],
      length: { deny: false, allow: false, lint: [] },
      lengthOver: { deny: true, allow: false, lint: ["budget"] },
      wildcards: { deny: false, allow: false, lint: [] },
      wildcardsOver: { deny: true, allow: false, lint: ["budget"] },
    })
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
    // A relative subject is not read as a place from the root either. Mutation: keep the relative subject as it is when
    // there are no folders; `xb` less its first character then meets `//b`.
    expect(PathRules.matches(native("Read", "//b", "deny", session), "xb")).toBe(false)
    // A `/x` rule stands for its document's folder, which needs the folders too. Mutation: drop the check for that
    // anchor; the row then throws a TypeError.
    expect(PathRules.matches(native("Read", "/a.txt", "deny", session), at("a.txt"))).toBe(false)
    // A `!` rule anchored at a Location folder takes nothing back without one, so a `//` rule before it still matches.
    // Mutation: list it among the `!` rules all the same (`takersOf`); the row then throws a TypeError.
    expect(
      PathRules.matches(native("Read", "//**/a.txt", "deny", session), at("a.txt"), undefined, [
        native("Read", "!/a.txt", "deny", session),
        native("Read", "!a.txt", "deny", session),
      ]),
    ).toBe(true)
  })

  // Each document's `/x` rules stand for that document's folder, worked out once for each rule when it is compiled.
  // Mutation: key the places of folders by the folder's length (`folderPlace`); the second document's rule then reads the
  // first one's folder.
  test("two documents of one scope in a list each anchor their own /x rules", () => {
    const rule = (holder: string) =>
      native("Read", "/a.txt", "deny", {
        source: "config",
        scope: "project",
        document: at(holder, ".orbit", "orbit.json"),
      })
    const check = PathRules.list([rule("one"), rule("two")], folders)
    expect([check(0, at("two", "a.txt")), check(1, at("two", "a.txt"))]).toEqual([false, true])
  })

  // Mutation: drop `isPathValid`; `**` then matches the empty path and one that climbs out.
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
  // A `?` after an escaped backslash (`a\\?`) is the wildcard, not an escaped `?`. Mutation: write every `\?` as the
  // literal, whatever is before it; `a\\?` then matches the name `a?`.
  test("an escaped ? matches a literal ? in a name below the session folder, and no other character", () => {
    const rule = native("Read", "a/q\\?m", "deny", session)
    expect({
      literal: PathRules.matches(rule, path.join(folders.directory, "a", "q?m"), folders),
      other: PathRules.matches(rule, path.join(folders.directory, "a", "qXm"), folders),
      pair: PathRules.matches(native("Read", "a\\\\?", "deny", session), path.join(folders.directory, "a?"), folders),
    }).toEqual({ literal: true, other: false, pair: false })
  })
})

describe("PathRules.exact", () => {
  // Coordinator decision of 10 Dec (after review round 9): the saved rule is a literal, `=` and the place as the matcher
  // reads a path from the root, a drive as its lower-case letter. Mutation: keep the drive's case.
  // A place spelled with `.` and `..` parts is written as the place it resolves to. Mutation: write the place as given
  // (no `path.resolve` in `exact`).
  test("writes the place from the root, a drive as its lower-case letter", () => {
    const windows = process.platform === "win32"
    expect([
      PathRules.exact(windows ? "C:\\Keys\\id" : "/Keys/id"),
      PathRules.exact(windows ? "C:\\Keys\\x\\..\\.\\id" : "/Keys/x/.././id"),
    ]).toEqual(windows ? ["=/c/Keys/id", "=/c/Keys/id"] : ["=/Keys/id", "=/Keys/id"])
  })

  // A root is never saved (§2.6); a literal of one names no place below a root, so lint reports it and it matches
  // nothing. Mutation: let a literal of the drive alone through (`parts.length > 1` in `literal`).
  test("a literal of a root is reported and matches nothing", () => {
    const root = process.platform === "win32" ? "C:\\" : "/"
    const rule = native("Read", PathRules.exact(root), "deny", session)
    expect({
      exact: rule.resource,
      lint: PathRules.lint(rule).map((problem) => problem.kind),
      matched: PathRules.matches(rule, path.join(root, "x"), folders),
    }).toEqual({ exact: process.platform === "win32" ? "=/c/" : "=/", lint: ["literal"], matched: false })
  })

  // A literal is from the root whatever its depth, so a place at the top of a drive or of the root matches itself and no
  // deeper place of its name, and its folder save (`exact(f) + "/"`) matches the folder and what is in it and nothing
  // deeper. Mutations: match a literal at the end of the subject (`endsWith` for equality in `Gitignore.literal`); the
  // deeper rows then match. A folder literal that matches only the folder; the `folder` row then does not.
  test("a place at the top of a drive or of the root matches itself and no deeper place of its name", () => {
    const top = process.platform === "win32" ? "C:\\id" : "/id"
    const deeper = process.platform === "win32" ? "C:\\Keys\\id" : "/Keys/id"
    const rule = (pattern: string) => native("Read", pattern, "deny", session)
    expect({
      top: PathRules.matches(rule(PathRules.exact(top)), top, folders),
      deeper: PathRules.matches(rule(PathRules.exact(top)), deeper, folders),
      itself: PathRules.matches(rule(`${PathRules.exact(top)}/`), top, folders),
      folder: PathRules.matches(rule(`${PathRules.exact(top)}/`), path.join(top, "x", "y"), folders),
      folderDeeper: PathRules.matches(rule(`${PathRules.exact(top)}/`), path.join(deeper, "x"), folders),
      child: PathRules.matches(rule(PathRules.exact(top)), path.join(top, "x"), folders),
    }).toEqual({ top: true, deeper: false, itself: true, folder: true, folderDeeper: false, child: false })
  })

  // A `!` literal takes back what the rules before it of its group (its effect and action, and the root, or on Windows
  // the drive, as its anchor) matched, at the place it names and, for a folder, below it. As in a `.gitignore`, a match
  // of a folder above the place is not taken back by a `!` of the place. Mutations: anchor a literal at the root on
  // Windows (the `!` then meets no `//c/` rule, and `taken` and `folder` stay matched); match a file literal below it.
  test("a ! literal takes back the place it names from a // rule before it", () => {
    const root = process.platform === "win32" ? "C:\\" : "/"
    const rules = (taker: string) => [
      native("Read", process.platform === "win32" ? "//c/keys/*" : "//keys/*", "deny", session),
      native("Read", taker, "deny", session),
    ]
    const matched = (taker: string, subject: string) =>
      PathRules.matches(rules(taker)[0]!, path.join(root, ...subject.split("/")), folders, rules(taker).slice(1))
    const keys = PathRules.exact(path.join(root, "keys", "public"))
    expect({
      taken: matched(`!${keys}`, "keys/public"),
      sibling: matched(`!${keys}`, "keys/private"),
      folder: matched(`!${keys}/`, "keys/public/a.pem"),
      file: matched(`!${keys}`, "keys/public/a.pem"),
      // On Windows a drive's letter in either case is the drive (`=/C/…` is `=/c/…`); elsewhere `/C` is another folder.
      // Mutation: keep the letter's case in the literal's anchor; the `!` then meets no `//c/` rule on Windows.
      upper: matched(`!=${process.platform === "win32" ? "/C" : ""}/keys/public`, "keys/public"),
    }).toEqual({ taken: false, sibling: true, folder: false, file: true, upper: false })
  })
})

describe("PathRules.matches: a // rule of a drive on Windows (coordinator decision of 9 Dec, after review round 4)", () => {
  // As the reference reads `//c/<rest>`: `C:\` is the root and `<rest>` a `.gitignore` pattern from it, so one part
  // floats below the drive, a pattern with a `/` inside is anchored at the drive's root, a leading `/` anchors one part,
  // the letter's case does not matter, and another drive is outside. Two letters are no drive: `//cc/x` is `/cc/x`.
  // Elsewhere `//c/x` is the place `/c/x`. Mutation: read `//c/` as the root's folder `c` (round 3); the floating rows
  // then miss.
  const rule = (pattern: string, effect: "deny" | "allow" = "deny") => native("Read", pattern, effect, session)
  const windows = process.platform === "win32"
  const rows: ReadonlyArray<readonly [string, string, boolean]> = windows
    ? [
        ["//c/.env", "C:\\Users\\me\\proj\\.env", true],
        ["//c/*.pem", "C:\\Users\\me\\keys\\a.pem", true],
        ["//C/.env", "c:\\Users\\me\\proj\\.env", true],
        ["//c/Users/me/.env", "C:\\Users\\me\\.env", true],
        ["//c/Users/me/.env", "C:\\x\\Users\\me\\.env", false],
        ["//c//x", "C:\\x", true],
        ["//c//x", "C:\\a\\x", false],
        ["//c/.env", "D:\\proj\\.env", false],
        ["//cc/x", "C:\\cc\\x", false],
      ]
    : [
        ["//c/.env", "/c/.env", true],
        ["//c/.env", "/c/proj/.env", false],
      ]
  for (const [pattern, subject, expected] of rows)
    test(`${pattern} ${expected ? "matches" : "does not match"} ${subject}`, () => {
      expect(PathRules.matches(rule(pattern), subject, folders)).toBe(expected)
    })

  // A `!` rule takes back what the earlier rules of its drive matched, as a later line of one `.gitignore` file does,
  // and not what a rule of another anchor matched. Mutation: group a drive's rules with the root's (`//`).
  test.skipIf(!windows)("a ! rule of a drive takes back its drive's match and not the root's", () => {
    const subject = "C:\\Users\\me\\proj\\.env"
    expect({
      drive: PathRules.matches(rule("//c/*.env"), subject, folders, [rule("!//c/.env")]),
      // `//c` with nothing after it is the root's folder `c`, the whole drive.
      root: PathRules.matches(rule("//c"), subject, folders, [rule("!//c/.env")]),
    }).toEqual({ drive: false, root: true })
  })

  // A drive's letter is one drive in either case, so a `!` rule written with the other case takes back the match too.
  // Mutation: keep the letter's case; `!//c/` then stands apart from `//C/` and takes nothing back.
  test.skipIf(!windows)("a ! rule takes back its drive's match whatever the letter's case", () => {
    expect(PathRules.matches(rule("//C/a/*"), "C:\\a\\b", folders, [rule("!//c/a/b")])).toBe(false)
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

  // A settings file named on the command line anchors at its own folder, even one that is a config folder. Mutation:
  // take the holder of the file's config folder for it, as for a project document (the row then names `repo`).
  test("a settings file named on the command line takes its own folder, a config folder too", () => {
    expect(
      PathRules.rootOf({ source: "config", scope: "flag", document: at("repo", ".orbit", "settings.json") }, folders),
    ).toBe(at("repo", ".orbit"))
  })

  // A document's name is read as the path it resolves to, so `..` parts climb out of the folders they follow. Mutation:
  // read the parts as written (`folderOf(document)`); the `agents` folder the name passes through then decides, and the
  // row names `repo` rather than `elsewhere`.
  test("an agent file named with .. parts takes the folder it is in once they are resolved", () => {
    const document = [root, "repo", ".orbit", "agents", "..", "..", "..", "elsewhere", "x.md"].join(path.sep)
    expect(PathRules.rootOf({ source: "agent", scope: "project", document }, folders)).toBe(at("elsewhere"))
  })

  // An agent or mode file's rules are stamped with the file. Mutations: take the holder of the file's own folder (every
  // project row then names its agents or modes folder); find the agents folder by its name alone (the last row then
  // names `elsewhere`, whose `agents` folder is not in a config folder); take the shallowest agents folder in a config
  // folder rather than the deepest (`findIndex` for `findLastIndex` in `folderOf`; the `twice` row then names `repo`).
  test("an agent or mode file's rules take the folder that holds the config folder of its agents folder", () => {
    const file = (scope: string, ...parts: string[]) =>
      PathRules.rootOf({ source: "agent", scope, document: at(...parts) }, folders)
    expect({
      agents: file("project", "repo", ".orbit", "agents", "x.md"),
      agent: file("local", "repo", ".orbit", "agent", "x.md"),
      nested: file("project", "repo", ".orbit", "agents", "agents", "team", "x.md"),
      twice: file("project", "repo", ".orbit", "agents", "inner", ".orbit", "agents", "x.md"),
      modes: file("project", "repo", ".orbit", "modes", "m.md"),
      mode: file("project", "repo", ".orbit", "mode", "m.md"),
      compat: file("project", "repo", CompatNames.vendor.directory, "agents", "x.md"),
      shared: file("project", "repo", CompatNames.agents, "agents", "x.md"),
      user: file("user", "config", "agents", "x.md"),
      plain: file("project", "elsewhere", "agents", "repo", "orbit.json"),
    }).toEqual({
      agents: at("repo"),
      agent: at("repo"),
      nested: at("repo"),
      twice: at("repo", ".orbit", "agents", "inner"),
      modes: at("repo"),
      mode: at("repo"),
      compat: at("repo"),
      shared: at("repo"),
      user: folders.config,
      plain: at("elsewhere", "agents", "repo"),
    })
  })
})

describe("PathRules.matches: a ! rule takes back an earlier match of its group", () => {
  const subject = path.join(folders.directory, "src", "secret.txt")
  const user = { source: "config", scope: "user", document: at("config", "orbit.json") } as const
  const taken = (later: ReadonlyArray<Permission.Rule>, rule = native("Read", "src/*", "deny", user)) =>
    PathRules.matches(rule, subject, folders, later)

  // Mutations: drop the effect check (the allow row then takes back the deny); leave the action out of the group (the
  // Edit row then takes it back); leave the anchor out of it (the `/` row then takes it back); match a legacy rule's
  // resource as a native `!` (the legacy row then takes it back).
  test("only a later ! rule of the same action, effect and anchor takes a match back", () => {
    expect({
      same: taken([native("Read", "!src/secret.txt", "deny", user)]),
      spelled: taken([native("read", "!src/secret.txt", "deny", user)]),
      // The other way round: a match by a rule of the old spelling is taken back by a `!` rule of the current one.
      // Mutation: group a match by its rule's own spelling of the action rather than the canonical name.
      old: taken([native("Read", "!src/secret.txt", "deny", user)], native("read", "src/*", "deny", user)),
      other: taken([native("Read", "!src/other.txt", "deny", user)]),
      effect: taken([native("Read", "!src/secret.txt", "allow", user)]),
      action: taken([native("Edit", "!src/secret.txt", "deny", user)]),
      // `/` of a session's rule is the session folder too, but a `/x` rule and a floating one are two groups.
      anchor: taken([native("Read", "!/src/secret.txt", "deny", session)]),
      legacy: taken([
        { action: "Read", resource: "!src/secret.txt", effect: "deny", origin: { ...user, syntax: "legacy" } },
      ]),
      itself: PathRules.matches(native("Read", "!src/secret.txt", "deny", user), subject, folders),
      // A later rule without `!` takes nothing back. Mutation: take every later native rule of the group for a `!` one.
      positive: taken([native("Read", "src/secret.txt", "deny", user)]),
    }).toEqual({
      same: false,
      spelled: false,
      old: false,
      other: true,
      effect: true,
      action: true,
      anchor: true,
      legacy: true,
      itself: false,
      positive: true,
    })
  })

  // A `/x` rule is anchored at its document's folder, as the reference keys its patterns by root, and a `!` rule takes
  // back only what the rules of its own document block matched (coordinator decision of 12 Dec, after review round 3 of
  // permissions-17-p2): two documents of one folder, or a document and the rules no document wrote, are two blocks. A `!`
  // cannot take back a file whose folder an earlier rule matched, as in a `.gitignore` file. Mutations: group `!` rules
  // without their document block (`documentOf`; the `shared`, `config` and `spelled` rows are then taken back); test only
  // the subject itself, not the folders above it (the folder row is then taken back).
  test("a ! rule of the same document takes back; one of another document, another folder or under a matched folder does not", () => {
    const project = { source: "config", scope: "project", document: at("repo", "pkg", ".orbit", "orbit.json") } as const
    const rooted = native("Read", "/src/*", "deny", project)
    expect({
      same: taken([native("Read", "!/src/secret.txt", "deny", project)], rooted),
      // The session folder, which a `/x` rule no document wrote stands for, is the project document's folder too.
      shared: taken([native("Read", "!/src/secret.txt", "deny", project)], native("Read", "/src/*", "deny", session)),
      other: taken([native("Read", "!/src/secret.txt", "deny", user)], rooted),
      folder: taken([native("Read", "!src/secret.txt", "deny", user)], native("Read", "src", "deny", user)),
      // The config folder the person's own document stands for is the folder of a settings file in it, which is another
      // document.
      config: PathRules.matches(native("Read", "/x", "deny", user), at("config", "x"), folders, [
        native("Read", "!/x", "deny", { source: "config", scope: "flag", document: at("config", "s.json") }),
      ]),
      // A document in the same folder spelled with `..` is another document as well.
      spelled: taken(
        [
          native("Read", "!/src/secret.txt", "deny", {
            source: "config",
            scope: "flag",
            document: [folders.directory, "sub", "..", "s.json"].join(path.sep),
          }),
        ],
        native("Read", "/src/*", "deny", session),
      ),
    }).toEqual({ same: false, shared: true, other: true, folder: true, config: true, spelled: true })
  })

  // Without a Location, a rule anchored at one of its folders matches nothing, and a `!` rule anchored at one takes
  // nothing back. Mutations: anchor such a rule at the process's folder (the `session` row then matches); drop the
  // check, in a match or in the `!` rules, that a rule has an anchor (the check then throws).
  test("without a Location, a rule of a Location folder matches nothing and a ! one takes nothing back", () => {
    const subject = path.join(process.cwd(), "src", "x.txt")
    expect({
      session: PathRules.matches(native("Read", "src/*", "deny", user), subject),
      origin: PathRules.matches(native("Read", "/src/*", "deny", session), subject),
      root: PathRules.matches(native("Read", "//**/x.txt", "deny", session), subject, undefined, [
        native("Read", "!src/x.txt", "deny", session),
      ]),
    }).toEqual({ session: false, origin: false, root: true })
  })

  // A `!` with no pattern after it (nothing, spaces the library drops, or `./`) is a `.gitignore` line whose expression is
  // empty: the library's `!` matches every path, so it takes back every earlier match of its group, and of no other group.
  // Mutation: let an expression with no end match nothing (`Gitignore.hits`); each bare row then keeps the deny.
  test("a ! with no pattern after it takes back every earlier match of its group", () => {
    expect({
      bare: taken([native("Read", "!", "deny", user)]),
      spaces: taken([native("Read", "!  ", "deny", user)]),
      dot: taken([native("Read", "!./", "deny", user)]),
      action: taken([native("Edit", "!", "deny", user)]),
      library: ignore().add(["src/*", "!"]).ignores("src/secret.txt"),
    }).toEqual({ bare: false, spaces: false, dot: false, action: true, library: false })
  })

  // A `!` rule takes back only what the rules before it matched, as a later line of a `.gitignore` file does. Mutation:
  // hand each rule every rule of its list; the `!` written first then takes back the deny after it.
  test("a ! rule written before a rule takes nothing back from it", () => {
    const rules = [native("Read", "!src/secret.txt", "deny", user), native("Read", "src/*", "deny", user)]
    expect(PermissionMatch.verdict("Read", [subject], [], [rules], folders)?.effect).toBe("deny")
  })

  // `PermissionMatch.last` reads a list's `!` rules once and keeps what they take for each subject, from the last `!`
  // back (`PathRules.list`). Mutations: hand each rule every `!` rule of its group, wherever it stands (the `!` between
  // the two denies then takes the second back too); keep what they take per group and not per subject (the second
  // spelling is then taken back with the first); keep only the nearest `!` rule's answer instead of joining it with the
  // ones after it (the third row then keeps the first deny).
  test("each rule meets only the ! rules after it, and each subject is taken back on its own", () => {
    const first = native("Read", "src/*", "deny", user)
    const second = native("Read", "src/*.txt", "deny", user)
    const take = (name: string) => native("Read", `!src/${name}`, "deny", user)
    const other = path.join(folders.directory, "src", "other.txt")
    expect({
      between: PermissionMatch.last("Read", [subject], [first, take("secret.txt"), second, take("x")], folders),
      spellings: PermissionMatch.last("Read", [subject, other], [first, take("secret.txt")], folders),
      after: PermissionMatch.last("Read", [subject], [first, take("x"), second, take("secret.txt")], folders),
    }).toEqual({ between: second, spellings: first, after: undefined })
  })
})

describe("Gitignore: what the machine does not run matches nothing", () => {
  // The library writes `\x41` for the code of `A` and `{2}` for a count after `\\`; both are lint's `backslash` or
  // `unreadable` problems. Mutations: drop `x` from the escapes the machine refuses (the pattern then matches `x41`); drop
  // the count check (`a\\{2}` then matches `a\{2}`).
  test("a code escape and a count match nothing", () => {
    const rule = (pattern: string) => native("Read", pattern, "deny", session)
    expect({
      code: PathRules.matches(rule("\\x41"), path.join(folders.directory, "x41"), folders),
      count: PathRules.matches(rule("a\\\\{2}"), path.join(folders.directory, "a\\{2}"), folders),
      lint: PathRules.lint(rule("a\\\\{2}")).map((problem) => problem.kind),
    }).toEqual({ code: false, count: false, lint: ["unreadable"] })
  })
})

describe("Gitignore: a choice of the whole expression", () => {
  // For the name `x\|y` the library writes `(?:^|\/)x\\|y(?=$|\/$)`: a choice of `x\` at the start of a part, with no
  // end, or of `y` at the end. Each row is what that expression's `test` gives. These rows run on every platform; the
  // differential rows that hold a backslash run on POSIX only. Mutations: bind the end to every choice; count a choice
  // with no end only where the level ends. Either way `x\b` and `z/x\b` then miss. A choice with no end that ends where
  // the subject ends matches it too. Mutation: count such a choice only before the level's end; `x\` then misses.
  test("only the last choice takes the end", () => {
    const pattern = Gitignore.compile("x\\\\|y")!
    expect(
      Object.fromEntries(
        ["x\\b", "x\\", "zx\\", "z/x\\b", "y", "ay", "yb"].map((subject) => [
          subject,
          Gitignore.hits(pattern, subject),
        ]),
      ),
    ).toEqual({
      "x\\b": [true],
      "x\\": [true],
      "zx\\": [false],
      "z/x\\b": [false, true],
      y: [true],
      ay: [true],
      yb: [false],
    })
  })

  // For `x\|` the library writes `(?:^|\/)x\\|(?=$|\/$)`: its last choice is empty, so it ends at every end of a part and
  // the pattern matches every path and each folder above it. A match that starts again after the first character reaches
  // that end without reading one (`restartOf`). Mutation: let such a start reach no end with the end (`restartOf`
  // without its `bound`); `b` and `ab/c` then miss.
  test("an empty last choice ends at every end of a part", () => {
    const pattern = Gitignore.compile("x\\\\|")!
    expect(
      Object.fromEntries(["b", "ab/c", "a/b/"].map((subject) => [subject, Gitignore.hits(pattern, subject)])),
    ).toEqual({
      b: [true],
      "ab/c": [true, true],
      "a/b/": [true, true, true],
    })
  })

  // For `\\(xy\\)` the library writes `(?:^|\/)\\(xy\\)(?=$|\/$)`: the name `\` and a group of `xy\`, which the engine
  // runs as `\xy\`. Mutations: read a group only after `(?:` (the pattern then matches nothing); skip three characters
  // for any `(` (the group then loses `xy`).
  test("a group after an escaped backslash groups as the library's own", () => {
    const pattern = Gitignore.compile("\\\\(xy\\\\)")!
    expect(
      Object.fromEntries(
        ["\\xy\\", "a/\\xy\\", "\\\\", "xy"].map((subject) => [subject, Gitignore.hits(pattern, subject)]),
      ),
    ).toEqual({ "\\xy\\": [true], "a/\\xy\\": [false, true], "\\\\": [false], xy: [false] })
  })
})

describe("Gitignore: ranges, refused escapes, loops of a name, and reading on without states", () => {
  const levels = (pattern: string, subjects: ReadonlyArray<string>) => {
    const compiled = Gitignore.compile(pattern)!
    return Object.fromEntries(subjects.map((subject) => [subject, Gitignore.hits(compiled, subject)]))
  }

  // The library keeps a range whose ends are in order, one character to itself included. Mutation: keep only a range
  // whose first end is below its last; `[a-a]` then matches nothing.
  test("a range of one character matches that character", () => {
    expect(levels("[a-a]", ["a", "b"])).toEqual({ a: [true], b: [false] })
  })

  // A backslash before one of `bBcxuk` or a digit is written by the library as an assertion, a reference or a code, which
  // the machine does not run, so the pattern matches nothing; `\d` is a class it runs. Mutation: leave a character out
  // of the refused ones (`b`); `\b` then compiles.
  test("each refused escape compiles to nothing, and a class escape compiles", () => {
    expect({
      refused: [..."bBcxuk0123456789"].filter((char) => Gitignore.compile(`\\${char}`) !== undefined),
      digit: levels("\\d", ["7", "a"]),
    }).toEqual({ refused: [], digit: { "7": [true], a: [false] } })
  })

  // `\\+` is a loop of the name `\` that the library writes from `\\+` in the pattern; two side by side need two
  // backslashes, and a `*` loop next to a `+` loop still needs one. Mutations: merge two `+` loops into one (`a\b` then
  // matches the first row); merge a `*` and a `+` loop into a `*` loop (`ab` then matches the second). A name with a
  // backslash exists on POSIX only; these rows test the machine on the text itself, so they run everywhere.
  test("two loops of a name side by side keep the least each needs", () => {
    expect({
      plus: levels("a\\\\+\\\\+b", ["a\\b", "a\\\\b"]),
      star: levels("a\\\\*\\\\+b", ["ab", "a\\b"]),
    }).toEqual({ plus: { "a\\b": [false], "a\\\\b": [true] }, star: { ab: [false], "a\\b": [true] } })
  })

  // A check past 16 new states reads on without keeping any. A choice that has no end (`\` at the start of a part, from
  // `\\|y`) and matches there ends after its last character, not before it. Mutation: mark that choice's match one
  // character early; it then ends at the `/` and the folder above the subject matches too. The pattern is compiled here,
  // so the 21 letters before the `/` are 21 new states.
  test("a choice with no end that matches after a check stops keeping states ends after its character", () => {
    expect(levels("\\\\|y", ["abcdefghijklmnopqrstu/\\"])).toEqual({ "abcdefghijklmnopqrstu/\\": [false, true] })
  })

  // A pattern that needs more `/` than the subject has is not run. Mutation: run it when the subject has one `/` fewer
  // than it needs; the check then costs work.
  test("a pattern is not run against a subject with fewer / than it needs", () => {
    // What a check costs when it only scans the subject: a pattern that needs five `/` more than it has.
    const counted = (pattern: string) => {
      const compiled = Gitignore.compile(pattern)!
      const before = Gitignore.work()
      return { hits: Gitignore.hits(compiled, "aaaaaaaa/b"), work: Gitignore.work() - before }
    }
    const scan = counted("a/b/c/d/e/f/g").work
    expect(counted("a/b/c")).toEqual({ hits: [false, false], work: scan })
  })

  // A program's jump and run tables take two bytes a number below 32,768 instructions and four from there, so a pattern
  // of 40,000 instructions still jumps where it was written (`Gitignore.compile` is exported; `PathRules` hands it at most
  // 256 characters, about 500 instructions). Mutations: four bytes always (a short pattern's tables are then
  // `Int32Array`); two bytes always (the long pattern's jumps past 32,767 then wrap, and its subject no longer matches).
  test("a program's tables take two bytes a number below 32,768 instructions and four from there", () => {
    const tables = (pattern: Gitignore.Pattern) =>
      [pattern.program.x, pattern.program.y, pattern.program.run].map((table) => table.constructor.name)
    const short = Gitignore.compile("**/a*.txt")!
    const long = Gitignore.compile(`${"a/".repeat(20_000)}*x`)!
    const hits = (subject: string) => Gitignore.hits(long, subject).flatMap((hit, level) => (hit ? [level] : []))
    expect({
      short: tables(short),
      long: tables(long),
      match: hits(`${"a/".repeat(20_000)}bx`),
      other: hits(`${"a/".repeat(20_000)}by`),
    }).toEqual({
      short: ["Int16Array", "Int16Array", "Int16Array"],
      long: ["Int32Array", "Int32Array", "Int32Array"],
      match: [20_000],
      other: [],
    })
  })
})

// Review round 7 (class 7): what each set of an expression reads is worked out once, when the pattern is compiled, and a
// check never asks the engine. So each kind of set is compared here with the engine itself (the library's flag, `i`,
// without `u`), over every code unit: each escape outside a class and inside one, the forms of `\c`, `\x`, `\u` and
// octal escapes, ranges with a class escape at an end, negation, `.`, and single characters whose case folds apart from
// their look. The engine folds case from tables of its own, which are not always those of `toUpperCase` (on this
// runtime U+019B and U+A7DC fold together for `toUpperCase` only), so each group of code units that fold together is
// compared with what the engine reads for each member, and 32 sets of all code units with one bit set or clear show that
// no two code units outside a group fold together. Mutations: read `\c` before a digit as a backslash (`classAtom`); read
// octal escapes of up to three digits whatever the first (`[\400]`); fold by `toUpperCase` as the specification writes
// it (the groups row then finds U+019B); each fails a row here.
describe("Gitignore: each set reads what the engine reads (review round 7)", () => {
  const all = Array.from({ length: 65_536 }, (_, code) => String.fromCharCode(code)).join("")
  const engine = (source: string) => {
    const read = new Uint8Array(65_536)
    for (const match of all.matchAll(new RegExp(`(?:${source})`, "gi"))) read[match.index] = 1
    return read
  }
  const differs = (source: string) => {
    const read = engine(source)
    const reader = Gitignore.readerOf(source)
    return Array.from({ length: 65_536 }, (_, code) => code).some(
      (code) => Gitignore.reads(reader, code) !== (read[code] === 1),
    )
  }
  const hex = (code: number) => `\\u${code.toString(16).padStart(4, "0")}`

  test("each escape, class, range and character reads what the engine reads", () => {
    const printable = Array.from({ length: 94 }, (_, k) => String.fromCharCode(0x21 + k))
    const sources = [
      ...printable.filter((char) => !"bBcxuk0123456789".includes(char)).map((char) => `\\${char}`),
      ...printable.map((char) => `[\\${char}]`),
      ...[
        "[\\c_]",
        "[\\c1]",
        "[\\cA]",
        "[\\cz]",
        "[\\c]",
        "[\\c-]",
        "[\\c-z]",
        "[\\x4]",
        "[\\x41]",
        "[\\xg1]",
        "[\\u004]",
      ],
      ...[
        "[\\u0041]",
        "[\\uD83D]",
        "[\\01]",
        "[\\1]",
        "[\\12]",
        "[\\123]",
        "[\\400]",
        "[\\08]",
        "[\\8]",
        "[\\0]",
        "[\\777]",
      ],
      ...[
        "[\\d-z]",
        "[a-\\d]",
        "[\\w-\\s]",
        "[\\k]",
        "[\\-]",
        "[\\B]",
        "[^]",
        "[]",
        "[^a-z]",
        "[a-z]",
        "[--a]",
        "[a-]",
      ],
      ...["[a-c-e]", "[^\\/]", "[^/]", ".", "a", "K", "é", "İ", "ı", "ß", "ſ", "ǅ", "K", "µ", "Σ", "ς", "σ", "\ud83d"],
      ...[
        "[İ-ı]",
        "[À-ÿ]",
        "[一-鿿]",
        "[\\u0100-\\u017f]",
        "[\\s\\S]",
        "[\\W]",
        "[^\\W]",
        "[^\\D]",
        "\\S",
        "\\W",
        "\\D",
      ],
      ...["[ǅ]", "[ǆ]", "[\\u1e9e]", "[\\u0345]", "[^\\u0130-\\u0131k]", "́", "[\\u0300-\\u036f]", "[\\ud800-\\udbff]"],
      // A range inside an earlier one. Mutation: end two ranges that overlap where the later ends (`normalize`); `e` to
      // `z` then read nothing.
      "[a-zc-d]",
    ]
    expect({ sources: sources.length, differ: sources.filter(differs) }).toEqual({ sources: 244, differ: [] })
  })

  // `folded` gives a code unit alone in its fold as itself. Mutation: give it as nothing; `alone` then counts it.
  test("each group of code units that fold together is what the engine reads for each of its members", () => {
    const seen = new Uint8Array(65_536)
    const alone = Array.from({ length: 65_536 }, (_, code) => code).filter(
      (code) => !Gitignore.folded(code).includes(code),
    ).length
    const groups = Array.from({ length: 65_536 }, (_, code) => code).flatMap((code) => {
      if (seen[code] === 1) return []
      const group = Gitignore.folded(code)
      group.forEach((member) => (seen[member] = 1))
      return group.length > 1 ? [group] : []
    })
    const wrong = groups.filter((group) => {
      const read = engine(`[${group.map(hex).join("")}]`)
      if (read.reduce((sum, value) => sum + value, 0) !== group.length || group.some((member) => read[member] !== 1))
        return true
      return group.some((member) =>
        group.some((other) => !new RegExp(`^${hex(member)}$`, "i").test(String.fromCharCode(other))),
      )
    })
    expect({ many: groups.length > 1_000, wrong, alone }).toEqual({ many: true, wrong: [], alone: 0 })
  })

  test("no two code units outside a group fold together", () => {
    const sets = Array.from({ length: 32 }, (_, k) => {
      const bit = k >> 1
      const ranges: string[] = []
      for (let code = 0; code < 65_536; ) {
        if (((code >> bit) & 1) !== (k & 1)) {
          code++
          continue
        }
        const from = code
        while (code < 65_536 && ((code >> bit) & 1) === (k & 1)) code++
        ranges.push(`${hex(from)}-${hex(code - 1)}`)
      }
      return `[${ranges.join("")}]`
    })
    expect(sets.filter(differs).map((source) => source.slice(0, 40))).toEqual([])
  })
})

describe("PathRules.lint", () => {
  // Mutations: report a tool rule with no pattern or with `*`; lint every action; drop the `*` neighbour checks; read a
  // drive without the separator after its colon (`c:x` is a name, not a drive path).
  const valid: ReadonlyArray<readonly [string, string]> = [
    ["Write", "*"],
    ["Write", ""],
    ["Read", "c:x"],
    ["Bash", "#x"],
    ["Read", "a/**/b"],
    ["Read", "a**b"],
    ["Read", "*x"],
    ["Read", "src/*x"],
    ["Read", "a*.md"],
    // An escaped space is a name's space, not a folder's separator. Mutation: leave `\ ` out of the escapes lint takes
    // out; the pattern then reports a backslash.
    ["Read", "a\\ b"],
  ]
  for (const [action, pattern] of valid)
    test(`reports nothing for ${action}(${pattern})`, () => {
      expect(PathRules.lint(native(action, pattern, "deny", session))).toEqual([])
    })

  // Coordinator decisions of 9 Dec (after review rounds 2 and 4): the test is the reference's, over the whole pattern as
  // written, with no notion of an escape. A pattern is kept when its text starts or ends with `*` or holds `**`, `/*`,
  // `*.` or `*)`, and dropped when it holds a `*` and none of those. So an escaped `*` counts as a `*`: `a\**b` is kept by
  // its `**`, and `a\*b` and `a/\*b` are dropped. Mutations: test each `*` on its own (the rule of round 1; every kept row
  // with a second `*` then reports); drop one of the six places (the row kept only by it reports); read `\*` as a name
  // (round 3: `a\**b` is then dropped and `a\*b`, `a/\*b` kept).
  const kept = [
    "docs/*draft*v2",
    "**/a*b",
    "src/*foo*",
    "*a*b",
    "a*b*",
    "a*b**c",
    "a*b/*c",
    "a*b*.md",
    "a\\**b",
    "x(*)y",
  ]
  const dropped = ["a*b", "x*y/z", "a*b*c", "a/b*c*d", "a\\*b", "a/\\*b", "a\\*b\\*c"]
  test("keeps a pattern with one * in a place a path pattern takes, and drops one with none", () => {
    const kinds = (pattern: string) =>
      PathRules.lint(native("Read", pattern, "deny", session)).map((problem) => problem.kind)
    expect({
      kept: Object.fromEntries(kept.map((pattern) => [pattern, kinds(pattern)])),
      dropped: Object.fromEntries(dropped.map((pattern) => [pattern, kinds(pattern)])),
    }).toEqual({
      kept: Object.fromEntries(kept.map((pattern) => [pattern, []])),
      dropped: Object.fromEntries(dropped.map((pattern) => [pattern, ["wildcard"]])),
    })
  })
})

describe("PermissionMatch.verdict: legacy rules and case", () => {
  // Mutation: drop the path actions from the case flag; on Linux and macOS the allow then misses `SRC/x`. Making every
  // legacy rule ignore case fails the shell row there. On Windows every legacy rule ignored case before and still does.
  test("a legacy path allow meets another case of the name; a shell rule keeps its case off Windows", () => {
    const verdict = (action: string, subject: string, rule: Permission.Rule): string =>
      PermissionMatch.verdict(action, [subject], [], [[rule]], folders)?.effect ?? "none"
    expect(verdict("Read", "SRC/x", { action: "read", resource: "src/*", effect: "allow" })).toBe("allow")
    // The request's action decides, not the rule's: a rule for every action meets another case of a path too. Mutation:
    // take the flag from the rule's action; on Linux and macOS the allow then misses `SRC/x`.
    expect(verdict("Read", "SRC/x", { action: "*", resource: "src/*", effect: "allow" })).toBe("allow")
    expect(verdict("Bash", "LS", { action: "Bash", resource: "ls", effect: "allow" })).toBe(
      process.platform === "win32" ? "allow" : "none",
    )
    // A legacy allow names its action with its case on every platform (FU-M2-097): `bash` is not `Bash`.
    expect(verdict("Bash", "ls", { action: "bash", resource: "ls", effect: "allow" })).toBe("none")
    // A folder outside the project is a path too. Mutation: leave `external_directory` out of the path actions; on Linux
    // and macOS the allow then misses `SRC/x`.
    expect(
      verdict("external_directory", "SRC/x", { action: "external_directory", resource: "src/*", effect: "allow" }),
    ).toBe("allow")
  })

  // A native rule of a tool whose rules name no path is a wildcard, as a legacy one is. Mutation: read every native rule
  // as a path rule; `a` then meets `a/b` as the folder above it, and `x/git status` holds `git status` as its last part.
  test("a native rule of a tool that names no path matches as a wildcard", () => {
    const verdict = (subject: string, resource: string): string =>
      PermissionMatch.verdict("Bash", [subject], [], [[native("Bash", resource, "allow", session)]], folders)?.effect ??
      "none"
    expect({
      command: verdict("git status", "git *"),
      folder: verdict("a/b", "a"),
      part: verdict("x/git status", "git *"),
    }).toEqual({ command: "allow", folder: "none", part: "none" })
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

  // A mode's ask is one nobody wrote, so another list's Edit allow lifts it, and that allow decides the read. Mutation:
  // take the first native Edit rule whatever its effect; the mode's ask then decides.
  test("by the native allow, not by a native ask that the allow lifts", () => {
    expect(read("Read", [[native("Edit", "src/**", "ask", { ...user, mark: "mode" })], [editAllow]])).toBe("allow")
  })

  // Mutation: drop the check of the action; a command whose text the Edit allow matches is then allowed.
  test("only for a Read", () => {
    expect(read("Bash", [[native("Edit", "**", "allow", user)]])).toBeUndefined()
  })
})

// Coordinator decision of 9 Dec, after review round 5 (class 7): a native pattern over the budget, one whose expression
// holds a choice, a group or a repeat that the person wrote, is never run, and its rule takes an outcome that never widens
// what its list allows. `secret.txt\\|x` is the name `secret.txt\` or a name ending in `x`. Each row is one cell of
// effect × `!` × what the rules before and after it say, through `PermissionMatch.last` and `verdict`; the runner rows
// in rules.test.ts drive the same outcomes through a Read. Mutations, each failing the rows named: run the pattern
// (`bounded` always true in `Gitignore.compile`; "deny" and "an ask", which then miss `lib/b.txt`); match an allow over
// the budget too (`rule.effect !== "allow"` as `true`; "allow"); give back the deny over the budget as it is (drop
// `PathRules.asked`; "deny"); ask without looking at the rules before it (return the ask at once; "a deny before");
// keep the earliest ask of several (`??=` as `=`; "two over the budget"); leave out a `!` allow over the budget (its
// `rule.effect !== "allow"` check as `true`; "! allow"); let a `!` deny over the budget take back everything (keep it
// with no pattern; "! deny"); read a legacy rule as over the budget (drop the `syntax` check in `over`; "legacy").
describe("PermissionMatch.last: a native rule over the budget", () => {
  const choice = "secret.txt\\\\|x"
  const over = (effect: Permission.Effect, action = "Read") => native(action, choice, effect, session)
  const subject = path.join(folders.directory, "src", "secret.txt")
  const other = path.join(folders.directory, "lib", "b.txt")
  const decided = (rules: Permission.Ruleset, action = "Read") =>
    [subject, other].map((place) => {
      const rule = PermissionMatch.last(action, [place], rules, folders)
      return rule === undefined ? "none" : `${rule.effect} ${rule.resource}`
    })
  const rows: ReadonlyArray<readonly [string, Permission.Ruleset, ReadonlyArray<string>, string?]> = [
    ["allow: not applied", [over("allow")], ["none", "none"]],
    [
      "allow: an ask before it still asks",
      [native("Read", "src/**", "ask", session), over("allow")],
      ["ask src/**", "none"],
    ],
    ["deny: asks for every path of its tool", [over("deny")], [`ask ${choice}`, `ask ${choice}`]],
    ["an ask: asks for every path of its tool", [over("ask")], [`ask ${choice}`, `ask ${choice}`]],
    [
      "deny: a deny before it still denies",
      [native("Read", "src/**", "deny", session), over("deny")],
      ["deny src/**", `ask ${choice}`],
    ],
    [
      "deny: an allow before it asks",
      [native("Read", "src/**", "allow", session), over("deny")],
      [`ask ${choice}`, `ask ${choice}`],
    ],
    [
      "deny: a rule after it decides",
      [over("deny"), native("Read", "src/**", "allow", session)],
      ["allow src/**", `ask ${choice}`],
    ],
    [
      "deny: two over the budget ask as the later one",
      [over("deny"), native("Read", "x\\\\(a\\\\|b\\\\)", "deny", session)],
      ["ask x\\\\(a\\\\|b\\\\)", "ask x\\\\(a\\\\|b\\\\)"],
    ],
    [
      "deny: a deny before two over the budget still denies",
      [native("Read", "src/**", "deny", session), over("deny"), over("ask")],
      ["deny src/**", `ask ${choice}`],
    ],
    [
      "! allow: takes back every path of the allows before it",
      [native("Read", "src/**", "allow", session), native("Read", `!${choice}`, "allow", session)],
      ["none", "none"],
    ],
    [
      "! deny: takes nothing back",
      [native("Read", "src/**", "deny", session), native("Read", `!${choice}`, "deny", session)],
      ["deny src/**", "none"],
    ],
    ["Edit: not a Read's rule", [over("deny", "Edit")], ["none", "none"]],
    ["Edit: asks for every path of an Edit", [over("deny", "Edit")], [`ask ${choice}`, `ask ${choice}`], "Edit"],
    ["legacy: the same text is a wildcard", [{ action: "Read", resource: choice, effect: "deny" }], ["none", "none"]],
  ]
  for (const [name, rules, expected, action] of rows)
    test(name, () => {
      expect(decided(rules, action)).toEqual([...expected])
    })

  // The ask is one somebody wrote, so an allow of another list does not lift it, and it is the same rule each time; an
  // ask over the budget is itself. Mutations: make a new ask each time (drop the look-up in `PathRules.asked`; "same");
  // copy an ask too (drop its own check; "itself").
  test("the ask holds over another list's allow, and is one rule", () => {
    const deny = over("deny")
    const ask = over("ask")
    expect({
      verdict: PermissionMatch.verdict("Read", [other], [], [[deny], [native("Read", "**", "allow", session)]], folders)
        ?.effect,
      same:
        PermissionMatch.last("Read", [subject], [deny], folders) ===
        PermissionMatch.last("Read", [other], [deny], folders),
      itself: PermissionMatch.last("Read", [subject], [ask], folders) === ask,
    }).toEqual({ verdict: "ask", same: true, itself: true })
  })

  // The rule over the budget is the last that matches, so its own ask decides even when an ask that nobody wrote matched
  // before it: an agent's list holds the posture's question beside the agent's own rules, and another list's allow lifts
  // that question but not the deny's ask. The control has no rule over the budget, so the allow lifts the question.
  // Mutation: return any earlier rule but an allow (`rule.effect !== "allow"` for `rule.effect === "deny"`); the posture's
  // question is then returned, and the allow lifts it.
  test("an ask nobody wrote before it gives way to its ask, which another list's allow does not lift", () => {
    const question = Agent.postureRule({ action: "Read", resource: "*", effect: "ask" })
    const allow = native("Read", "**", "allow", session)
    const decided = (rules: Permission.Ruleset) => {
      const rule = PermissionMatch.verdict("Read", [other], [], [rules, [allow]], folders)
      return rule === undefined ? "none" : `${rule.effect} ${rule.resource}`
    }
    expect({ over: decided([question, over("deny")]), control: decided([question]) }).toEqual({
      over: `ask ${choice}`,
      control: "allow **",
    })
  })

  // Only a native Read or Edit rule is a path rule, so only one can be over the budget: a legacy rule, and a native rule
  // of another tool, is matched by its own family whatever its text. `a\\|*` is a choice as a path pattern, and as a
  // command pattern (permissions-17) the text `a\|` and anything after it. Mutations: drop the `syntax` check in
  // `PathRules.over` ("legacy"); drop the family check in `PermissionMatch.last` (the Bash deny then asks).
  test("a legacy rule, and a native rule of another tool, is never over the budget", () => {
    const legacy = { action: "Read", resource: choice, effect: "deny" as const }
    const command = native("Bash", "a\\\\|*", "deny", session)
    expect({
      legacy: PathRules.over(legacy),
      native: PathRules.over(over("deny")),
      command: PermissionMatch.last("Bash", ["a\\|b"], [command], folders)?.effect,
    }).toEqual({ legacy: false, native: true, command: "deny" })
  })

  // A pattern past a cap keeps its anchor, so a `!` allow past one takes back what the allows of its own anchor matched,
  // and nothing an allow of another anchor matched. `~/` and nine `?` is past the wildcard cap. Mutation: give a pattern
  // past a cap the session's anchor (`{ ...placed, over: "cap" }` without `placed`); the home allow then still applies,
  // and the session's allow is taken back.
  test("a ! allow past a cap takes back the allows of its own anchor and of no other", () => {
    const capped = native("Read", `!~/${"?".repeat(9)}`, "allow", session)
    const decided = (allow: string, subject: string) =>
      PermissionMatch.last("Read", [subject], [native("Read", allow, "allow", session), capped], folders)?.effect ??
      "none"
    expect({
      over: PathRules.over(capped),
      home: decided("~/src/**", at("home", "src", "a.txt")),
      session: decided("src/**", path.join(folders.directory, "src", "a.txt")),
    }).toEqual({ over: true, home: "none", session: "allow" })
  })
})
