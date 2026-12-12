import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { ProjectTrust } from "@orbit/core/project-trust"
import { Ripgrep } from "@orbit/core/ripgrep"
import { SessionErrors } from "@orbit/core/session/error"
import { FileSystem } from "@orbit/core/filesystem"
import { RelativePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { canLinkFile } from "./fixture/symlink"
import { testEffect } from "./lib/effect"
import { calls, done, resultOf, rule, runner, type Runner, type Setup } from "./lib/permission-runner"
import { stallLimit } from "./fixture/runner-stall"

// permissions-3-p2 §2a B, §2.6, §4.0 G0 to G11, §4.6, tests 12 to 15 (FU-M2-010): Grep never returns, counts or pages a
// file whose Read check denies, in every output mode, and only a deny drops a file (the reference turns Read deny rules
// into exclusions for ripgrep; an ask on a found file does not ask). Every row drives the runner: a prompt is admitted
// through `Session.prompt`, the real `SessionRunner` runs it over the real registry, `Permission`, config loader, managed
// settings files and ripgrep, and a scripted model makes the Grep calls; what each call returned is read from the next
// model request. Each denied file holds the marker token, and the control runs the same search with no deny and finds
// every one of them. The core preload trusts every folder, so the project's documents load; nothing here is about trust.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository; the timeout row waits out the 30 s search timeout.
setDefaultTimeout(stallLimit(32.96))

const TOKEN = "GREPTOKEN"
const MODES = ["content", "files_with_matches", "count"] as const

/** Runs one Grep call per output mode in one step, and returns each call's result text by mode. */
const grepAll = (s: Runner, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    yield* s.push(
      calls(
        ...MODES.map((mode) => ({
          id: `grep-${mode}`,
          name: "Grep",
          input: { pattern: TOKEN, ...input, outputMode: mode },
        })),
      ),
      done(`grep-${before}`),
    )
    yield* s.prompt("search")
    const next = (yield* s.requests)[before + 1]
    return Object.fromEntries(MODES.map((mode) => [mode, resultOf(next, `grep-${mode}`) ?? ""])) as Record<
      (typeof MODES)[number],
      string
    >
  })

/** Runs one Grep call, and returns its result text. */
const grepOne = (s: Runner, id: string, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    yield* s.push(calls({ id, name: "Grep", input: { pattern: TOKEN, ...input } }), done(`${id}-done`))
    yield* s.prompt("search")
    return resultOf((yield* s.requests)[before + 1], id) ?? ""
  })

// The tree of §4.6: one file per row, each under its own deny, and a readable file and a `.env` beside them. The
// Windows row and the link row are made only where they apply.
const windows = process.platform === "win32"
const rows: ReadonlyArray<{ readonly name: string; readonly file: string; readonly modes?: ReadonlyArray<string> }> = [
  { name: "a plain file below the root (G1 to G3)", file: "plain.s1" },
  { name: "a rule written absolute with ~ (G4 to G6)", file: "abs.s2" },
  { name: "a managed deny (G7 to G9)", file: "managed.s3" },
  { name: "a session deny (G10 to G12)", file: "session.s4" },
  // ripgrep counts no match in a binary file, so the count mode never names one.
  { name: "a binary file under a deny (G9 binary line)", file: "blob.bin", modes: ["content", "files_with_matches"] },
  ...(windows ? [{ name: "Windows case, .ENV under *.env (G13 to G15)", file: "upper.ENV" }] : []),
  ...(canLinkFile ? [{ name: "a link in the root to a denied file (G16 to G18)", file: "linked.txt" }] : []),
]
const tree: Setup = {
  // The home folder is the root, so `~/repo/abs.s2` names the repository's file.
  home: ".",
  files: {
    "repo/readable.txt": `${TOKEN} readable\n`,
    "repo/.env": `${TOKEN} env\n`,
    "repo/plain.s1": `${TOKEN} s1\n`,
    "repo/abs.s2": `${TOKEN} s2\n`,
    "repo/managed.s3": `${TOKEN} s3\n`,
    "repo/session.s4": `${TOKEN} s4\n`,
    // A match, then NUL bytes past ripgrep's first buffer: ripgrep reports the match it read before it took the file for
    // binary, so the file is named in every mode (a file whose NUL it meets at once it leaves out by itself).
    "repo/blob.bin": new Uint8Array([
      ...new TextEncoder().encode(`${TOKEN} bin\n${"filler line\n".repeat(30_000)}`),
      0,
      0,
      0,
      0,
    ]),
    ...(windows ? { "repo/upper.ENV": `${TOKEN} upper\n` } : {}),
    "outside/target.txt": `${TOKEN} linked\n`,
  },
  links: canLinkFile ? { "repo/linked.txt": "outside/target.txt" } : {},
}
const denied: Setup = {
  ...tree,
  user: {
    permissions: [
      rule("Read", "*.s1", "deny"),
      rule("Read", "~/repo/abs.s2", "deny"),
      rule("Read", "*.bin", "deny"),
      rule("Read", "~/outside/*", "deny"),
      ...(windows ? [rule("Read", "*.env", "deny")] : []),
    ],
  },
  managed: { permissions: [rule("Read", "*.s3", "deny")] },
  permissions: [rule("Read", "*.s4", "deny")],
}

describe("permissions-3-p2 G0 and G2: the oracle, and an ask does not stop a search", () => {
  // G0: with no deny, a Grep of `.` finds the token in every file of the tree, the `.env` among them, in every mode. G2:
  // the built-in `.env` ask does not stop the search and no question is asked (D5). The link is not followed even here.
  it.live("control: with no deny every file is found, and an ask does not stop a search", () =>
    Effect.gen(function* () {
      const s = yield* runner(tree)
      const found = yield* grepAll(s, {})
      for (const mode of MODES) {
        expect({ mode, ok: found[mode].includes("readable.txt") }).toEqual({ mode, ok: true })
        expect({ mode, env: found[mode].includes(".env") }).toEqual({ mode, env: true })
        for (const row of rows.filter((row) => row.file !== "linked.txt" && (row.modes ?? MODES).includes(mode)))
          expect({ mode, row: row.name, found: found[mode].includes(row.file) }).toEqual({
            mode,
            row: row.name,
            found: true,
          })
      }
      expect(found.content).toContain(`${TOKEN} env`)
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )
})

describe("permissions-3-p2 G1 to G18: a file under a Read deny is never returned", () => {
  // §4.6: every row in every mode. The readable file and the `.env` (only asked about) are still returned. Mutation:
  // remove Grep's filter; every row but the link fails.
  it.live("each denied file is left out of content, files_with_matches and count", () =>
    Effect.gen(function* () {
      const s = yield* runner(denied)
      const found = yield* grepAll(s, {})
      for (const mode of MODES) {
        expect({ mode, ok: found[mode].includes("readable.txt") }).toEqual({ mode, ok: true })
        for (const row of rows)
          expect({ mode, row: row.name, found: found[mode].includes(row.file) }).toEqual({
            mode,
            row: row.name,
            found: false,
          })
        expect({ mode, linked: found[mode].includes(`${TOKEN} linked`) }).toEqual({ mode, linked: false })
      }
      if (!windows) expect(found.content).toContain(`${TOKEN} env`)
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )

  // A search of a folder below the session folder: ripgrep names each file relative to that folder, and the file is
  // decided by its path from the session folder, which is how the person's rule names it, in every Grep mode and in Glob.
  // Mutations: decide the file by the path ripgrep gave (`secret.txt`), or with Windows separators (`sub\secret.txt`).
  it.live("a deny named from the session folder holds for a search of a folder below it", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        files: { "repo/sub/secret.txt": `${TOKEN} secret\n`, "repo/sub/open.txt": `${TOKEN} open\n` },
        user: { permissions: [rule("Read", "sub/secret.txt", "deny")] },
      })
      const found = yield* grepAll(s, { path: "sub" })
      for (const mode of MODES)
        expect({ mode, open: found[mode].includes("open.txt"), secret: found[mode].includes("secret.txt") }).toEqual({
          mode,
          open: true,
          secret: false,
        })
      const before = (yield* s.requests).length
      yield* s.push(calls({ id: "glob", name: "Glob", input: { path: "sub", pattern: "*" } }), done("glob-done"))
      yield* s.prompt("list")
      const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
      expect({ open: listed.includes("open.txt"), secret: listed.includes("secret.txt") }).toEqual({
        open: true,
        secret: false,
      })
    }),
  )

  // G3: the search root is checked as a Read of that path, so a denied root refuses the call and nothing is searched.
  it.live("a denied root is refused", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        files: { "repo/secret/inner.txt": `${TOKEN} inner\n` },
        user: { permissions: [rule("Read", "secret", "deny"), rule("Read", "secret/*", "deny")] },
      })
      const result = yield* grepOne(s, "root", { path: "secret" })
      expect(result).toMatch(/"type":"permission\.rejected"/)
      expect(result).not.toContain("inner")
    }),
  )

  // G11: a deny written between two steps. The first prompt's Grep returned the `.env` token; the person then denies
  // `*.env` and the config is read again; the next prompt's Grep no longer returns it, while the first result stays in the
  // history the model is sent.
  it.live("a deny written between steps", () =>
    Effect.gen(function* () {
      const s = yield* runner(tree)
      expect(yield* grepOne(s, "first", {})).toContain(`${TOKEN} env`)
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(s.config, "orbit.json"),
          JSON.stringify({ permissions: [rule("Read", "*.env", "deny")] }),
        ),
      )
      yield* s.reloadConfig
      const second = yield* grepOne(s, "second", {})
      const last = (yield* s.requests).at(-1)
      expect(resultOf(last, "first")).toContain(`${TOKEN} env`)
      expect(second).toContain("readable.txt")
      expect(second).not.toContain(`${TOKEN} env`)
    }),
  )
})

describe("permissions-3-p2 G4: a denied file does not count toward a page", () => {
  // Test 13: the first 30 hits, in every mode's order, are in denied files. A page of 10 holds 10 readable files and
  // names offset 10 as the next; the page from there holds the other 5 and names no next. Mutation: filter after paging
  // (the first page is then empty, or names a denied file).
  const old = new Date(Date.now() - 3_600_000)
  const readable = Array.from({ length: 15 }, (_, index) => `b/r${String(index).padStart(2, "0")}.txt`)
  const deniedFiles = Array.from({ length: 30 }, (_, index) => `a/d${String(index).padStart(2, "0")}.s1`)
  for (const mode of MODES)
    it.live(`${mode}: a page of 10 holds 10 readable files and the next offset is 10`, () =>
      Effect.gen(function* () {
        const s = yield* runner({
          files: Object.fromEntries(
            [...readable, ...deniedFiles].map((file) => [`repo/${file}`, `${TOKEN} ${path.basename(file)}\n`]),
          ),
          user: { permissions: [rule("Read", "*.s1", "deny")] },
        })
        // files_with_matches lists the newest first: the denied files are the newer.
        yield* Effect.promise(() => Promise.all(readable.map((file) => fs.utimes(path.join(s.repo, file), old, old))))
        const first = yield* grepOne(s, "page-1", { limit: 10, offset: 0, outputMode: mode })
        const second = yield* grepOne(s, "page-2", { limit: 10, offset: 10, outputMode: mode })
        expect(
          deniedFiles.filter((file) => first.includes(path.basename(file)) || second.includes(path.basename(file))),
        ).toEqual([])
        expect(readable.filter((file) => first.includes(path.basename(file))).length).toBe(10)
        expect(first).toContain("offset: 10")
        expect(readable.filter((file) => second.includes(path.basename(file))).length).toBe(5)
        expect(second).not.toContain("offset:")
      }),
    )
})

describe("permissions-3-p2 G5: the timeout covers the refetch loop", () => {
  // Test 14 (forced timing): ripgrep answers the first fetch at once with only denied rows, a full page of them, and never
  // answers the second. No row of a denied file is ever returned, and the call fails with the timeout message (until
  // sweep-m6-b-grep returns the kept rows on a timeout, which then filters them too). Glob, called in the same step, is
  // answered the same way and fails with its own timeout message. Mutations: apply the timeout to the first fetch only
  // (the call then never ends), in Grep's `gather` or in Glob's `list`; skip the filter on the timeout path (a denied row
  // is returned).
  it.live("a timeout with denied rows fetched first returns no denied row", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const globFetches: number[] = []
      const deniedRow = (index: number) =>
        FileSystem.Match.make({
          entry: FileSystem.Entry.make({ path: `held${index}.s1` as FileSystem.Entry["path"], type: "file" }),
          line: 1,
          offset: 0,
          text: `${TOKEN} held${index}`,
          submatches: [{ text: TOKEN, start: 0, end: TOKEN.length }],
        })
      const ripgrep = Ripgrep.Service.of({
        find: () => Effect.succeed([]),
        glob: (input) =>
          Effect.suspend(() => {
            globFetches.push(input.limit)
            return globFetches.length === 1
              ? Effect.succeed(
                  Array.from({ length: input.limit }, (_, index) =>
                    FileSystem.Entry.make({ path: `held${index}.s1` as FileSystem.Entry["path"], type: "file" }),
                  ),
                )
              : Effect.never
          }),
        grep: (input) =>
          Effect.suspend(() => {
            fetches.push(input.limit)
            return fetches.length === 1
              ? Effect.succeed(Array.from({ length: input.limit }, (_, index) => deniedRow(index)))
              : Effect.never
          }),
        files: () => Effect.never,
        count: () => Effect.never,
      })
      const s = yield* runner({
        files: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`repo/held${index}.s1`, `${TOKEN}\n`])),
        user: { permissions: [rule("Read", "*.s1", "deny")] },
        replace: [Ripgrep.node.replace(Layer.succeed(Ripgrep.Service, ripgrep))],
      })
      const before = (yield* s.requests).length
      yield* s.push(
        calls(
          { id: "held", name: "Grep", input: { pattern: TOKEN, limit: 5 } },
          { id: "held-glob", name: "Glob", input: { pattern: "*", limit: 5 } },
        ),
        done("held-done"),
      )
      yield* s.prompt("search")
      const next = (yield* s.requests)[before + 1]
      const result = resultOf(next, "held") ?? ""
      const listed = resultOf(next, "held-glob") ?? ""
      expect(result).not.toContain("held0")
      expect(result).toContain("Search timed out after 30 seconds")
      expect(fetches.length).toBeGreaterThanOrEqual(2)
      expect(listed).not.toContain("held0")
      expect(listed).toContain("The search ran out of time after 30 seconds")
      expect(globFetches.length).toBeGreaterThanOrEqual(2)
    }),
  )
})

describe("permissions-3-p2 G4: ripgrep is asked again only while it may hold more", () => {
  const row = (file: string, line: number, match: boolean) =>
    FileSystem.Match.make({
      entry: FileSystem.Entry.make({ path: file as FileSystem.Entry["path"], type: "file" }),
      line,
      offset: 0,
      text: match ? `${TOKEN} ${file}` : "context",
      submatches: match ? [{ text: TOKEN, start: 0, end: TOKEN.length }] : [],
    })
  /** A ripgrep whose content search answers `answer(limit)` and records each limit it is asked for in `fetches`. */
  const scripted = (fetches: number[], answer: (limit: number) => FileSystem.Match[]) =>
    Ripgrep.node.replace(
      Layer.succeed(
        Ripgrep.Service,
        Ripgrep.Service.of({
          find: () => Effect.succeed([]),
          glob: () => Effect.succeed([]),
          grep: (input) =>
            Effect.sync(() => {
              fetches.push(input.limit)
              return answer(input.limit)
            }),
          files: () => Effect.succeed([]),
          count: () => Effect.succeed([]),
        }),
      ),
    )

  // Ripgrep is given room for the context rows of every match it is asked for, so an answer with fewer rows than that
  // room is its whole answer. Here it answers 3 matches, each with a row of context before and after: 9 rows, more than
  // the 6 matches asked for but fewer than the 18 rows of room, so it is not asked again, although the page is not full.
  // Mutation: count one row per match asked for (the 9 rows then look like a full answer and ripgrep is asked again).
  it.live("an answer shorter than the room for its context rows is not fetched again", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const s = yield* runner({
        replace: [
          scripted(fetches, () =>
            ["a.txt", "b.txt", "c.txt"].flatMap((file) => [
              row(file, 1, false),
              row(file, 2, true),
              row(file, 3, false),
            ]),
          ),
        ],
      })
      const result = yield* grepOne(s, "dry", { limit: 5, context: 1 })
      expect(result).toContain("Found 3 matches")
      expect(fetches).toEqual([6])
    }),
  )

  // A first answer whose kept rows already hold the page and the one result after it is enough: ripgrep is not asked
  // again. Mutation: ask again until the kept rows hold more than that (a second fetch for the same page).
  it.live("a first answer that fills the page is not fetched again", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const s = yield* runner({
        replace: [
          scripted(fetches, (limit) => Array.from({ length: limit }, (_, index) => row(`f${index}.txt`, 1, true))),
        ],
      })
      const result = yield* grepOne(s, "full", { limit: 5 })
      expect(result).toContain("offset: 5")
      expect(fetches).toEqual([6])
    }),
  )

  // Only a match row is a result: the context rows around a kept match do not fill the page. The first answer is full
  // (6 matches with a context row on each side, 18 rows), and its first 3 matches are in a denied file, so the 9 rows
  // left in hold 3 results; ripgrep is asked again and the page holds 5 readable matches. Mutation: count every kept row
  // as a result (the 9 rows then fill the page of 6, and the page holds 3 matches).
  it.live("the context rows of a kept match do not count toward the page", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const s = yield* runner({
        user: { permissions: [rule("Read", "denied.txt", "deny")] },
        replace: [
          scripted(fetches, (limit) =>
            Array.from({ length: limit }, (_, index) => (index < 3 ? "denied.txt" : `f${index}.txt`)).flatMap(
              (file, index) => [
                row(file, 3 * index + 1, false),
                row(file, 3 * index + 2, true),
                row(file, 3 * index + 3, false),
              ],
            ),
          ),
        ],
      })
      const result = yield* grepOne(s, "context", { limit: 5, context: 1 })
      expect(fetches).toEqual([6, 12])
      expect(["f3.txt", "f4.txt", "f5.txt", "f6.txt", "f7.txt"].filter((file) => result.includes(file))).toHaveLength(5)
      expect(result).not.toContain("denied.txt")
    }),
  )

  // Each found file is checked once a call: a file that a fetch already decided is not checked again when ripgrep is
  // asked again and names it a second time. Here the first 8 matches are in denied files, so the page of 5 takes three
  // fetches (6, 12, 24), and the denied files of the first fetch come back in each later one. Mutation: check every file
  // of each fetch (the first fetch's files are then checked three times).
  it.live("a file is checked once a call however often ripgrep names it", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const s = yield* runner({
        user: { permissions: [rule("Read", "*.s1", "deny")] },
        replace: [
          scripted(fetches, (limit) =>
            Array.from({ length: limit }, (_, index) => row(index < 8 ? `d${index}.s1` : `r${index}.txt`, 1, true)),
          ),
        ],
      })
      const checks = new Map<string, number>()
      const permission = s.permission as { -readonly [K in keyof Permission.Interface]: Permission.Interface[K] }
      const check = permission.check
      permission.check = (input) => {
        if (input.action === "Read")
          for (const resource of input.resources) checks.set(resource, (checks.get(resource) ?? 0) + 1)
        return check(input)
      }
      const result = yield* grepOne(s, "once", { limit: 5 })
      expect(fetches).toEqual([6, 12, 24])
      expect(result).toContain("r12.txt")
      expect(result).not.toContain(".s1")
      expect(
        Array.from({ length: 24 }, (_, index) => checks.get(index < 8 ? `d${index}.s1` : `r${index}.txt`)),
      ).toEqual(Array.from({ length: 24 }, () => 1))
      expect([...checks.values()].every((count) => count === 1)).toBe(true)
    }),
  )

  // Ripgrep is asked again only until a fetch has asked it for `SearchFilter.MAX_FETCH` (5,000) results or more, however
  // full its answers are. Here every answer of Grep's content search and of Glob is full and every row is in one denied
  // file, so each asks for 6, then twice as many up to 6,144, and returns nothing found. A fetch past that never answers,
  // so a search that went on would end in the 30 s timeout. Mutations: drop the cap from Grep's refetch (`gather`) or
  // from Glob's (`list`).
  it.live("a search whose every answer is full and denied stops at the fetch cap", () =>
    Effect.gen(function* () {
      const grepFetches: number[] = []
      const globFetches: number[] = []
      const full = <A>(fetches: number[], limit: number, make: () => A) =>
        Effect.suspend(() => {
          fetches.push(limit)
          return limit > 6_144 ? Effect.never : Effect.succeed(Array.from({ length: limit }, make))
        })
      const s = yield* runner({
        user: { permissions: [rule("Read", "*.s1", "deny")] },
        replace: [
          Ripgrep.node.replace(
            Layer.succeed(
              Ripgrep.Service,
              Ripgrep.Service.of({
                find: () => Effect.succeed([]),
                glob: (input) =>
                  full(globFetches, input.limit, () =>
                    FileSystem.Entry.make({ path: "d.s1" as FileSystem.Entry["path"], type: "file" }),
                  ),
                grep: (input) => full(grepFetches, input.limit, () => row("d.s1", 1, true)),
                files: () => Effect.succeed([]),
                count: () => Effect.succeed([]),
              }),
            ),
          ),
        ],
      })
      const before = (yield* s.requests).length
      yield* s.push(
        calls(
          { id: "grep-cap", name: "Grep", input: { pattern: TOKEN, limit: 5 } },
          { id: "glob-cap", name: "Glob", input: { pattern: "*", limit: 5 } },
        ),
        done("cap-done"),
      )
      yield* s.prompt("search")
      const next = (yield* s.requests)[before + 1]
      const expected = [6, 12, 24, 48, 96, 192, 384, 768, 1_536, 3_072, 6_144]
      expect({ grep: grepFetches, glob: globFetches }).toEqual({ grep: expected, glob: expected })
      for (const id of ["grep-cap", "glob-cap"]) {
        const result = resultOf(next, id) ?? ""
        expect({ id, timedOut: /timed out|ran out of time/.test(result), denied: result.includes("d.s1") }).toEqual({
          id,
          timedOut: false,
          denied: false,
        })
      }
    }),
  )

  /**
   * A ripgrep whose every answer, in each Grep mode and in Glob, fills the room it is given: its first `denied` results
   * are in `denied.txt` and the later ones in files of 100 results each, `r<index / 100>.txt`, the result at `index` on
   * line `index + 1`. A few files hold them all, because each file found is checked once and many thousands of checks
   * would outlast the search timeout. Each limit it is asked for is recorded by mode.
   */
  const full = (denied: number) => {
    const fetches: Record<(typeof MODES)[number] | "glob", number[]> = {
      content: [],
      files_with_matches: [],
      count: [],
      glob: [],
    }
    const answer = <A>(mode: keyof typeof fetches, limit: number, make: (file: RelativePath, index: number) => A) =>
      Effect.sync(() => {
        fetches[mode].push(limit)
        return Array.from({ length: limit }, (_, index) =>
          make(RelativePath.make(index < denied ? "denied.txt" : `r${Math.floor(index / 100)}.txt`), index),
        )
      })
    const layer = Ripgrep.node.replace(
      Layer.succeed(
        Ripgrep.Service,
        Ripgrep.Service.of({
          find: () => Effect.succeed([]),
          glob: (input) => answer("glob", input.limit, (file) => FileSystem.Entry.make({ path: file, type: "file" })),
          grep: (input) => answer("content", input.limit, (file, index) => row(file, index + 1, true)),
          files: (input) => answer("files_with_matches", input.limit, (file) => file),
          count: (input) => answer("count", input.limit, (file) => ({ path: file, count: 1 })),
        }),
      ),
    )
    return { fetches, layer }
  }

  // A search that stops at the fetch cap while ripgrep's last answer was full has not seen everything, so its page is
  // never shown as the end of the search. The page is 5, so each Grep mode and Glob ask for 6, then twice as many up to
  // 6,144. When the first 9,000 results are in a denied file, no result is left in: each Grep mode says the search
  // stopped early, where it said only "No matches found", and Glob says its list stops at 0 results. When the first
  // 6,142 are, the last two results fetched (in r61.txt) are left in: each Grep mode shows them with the offset after
  // them, 2, and Glob says its list stops at 2 results. Mutations: give the rows at the cap as the whole search
  // (`capped: false` in Grep's `gather`, or in Glob's `list`); leave `capped` out of a mode's `truncated` or of the
  // content page's `more`; name the offset after a full page (`offset + limit`) for a short one.
  for (const cut of [
    { denied: 9_000, kept: 0, notes: ["the search stopped early", "The list stops at 0 results"] },
    { denied: 6_142, kept: 2, notes: ["offset: 2", "The list stops at 2 results"] },
  ])
    it.live(`a search that stops at the cap with ${cut.kept} results left in says it was cut short`, () =>
      Effect.gen(function* () {
        const scripted = full(cut.denied)
        const s = yield* runner({
          user: { permissions: [rule("Read", "denied.txt", "deny")] },
          replace: [scripted.layer],
        })
        const found = yield* grepAll(s, { limit: 5 })
        const before = (yield* s.requests).length
        yield* s.push(calls({ id: "glob", name: "Glob", input: { pattern: "*", limit: 5 } }), done("glob-done"))
        yield* s.prompt("list")
        const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
        const expected = [6, 12, 24, 48, 96, 192, 384, 768, 1_536, 3_072, 6_144]
        expect(scripted.fetches).toEqual({
          content: expected,
          files_with_matches: expected,
          count: expected,
          glob: expected,
        })
        for (const mode of MODES)
          expect({
            mode,
            note: found[mode].includes(cut.notes[0]!),
            kept: found[mode].includes("r61.txt"),
            denied: found[mode].includes("denied.txt"),
          }).toEqual({ mode, note: true, kept: cut.kept > 0, denied: false })
        expect({
          note: listed.includes(cut.notes[1]!),
          kept: listed.includes("r61.txt"),
          denied: listed.includes("denied.txt"),
        }).toEqual({ note: true, kept: cut.kept > 0, denied: false })
        // What a client is told (the stored result's metadata) says the same: every call was cut short.
        const truncated = Object.fromEntries(
          (yield* s.sessions.messages({ sessionID: s.sessionID, type: "assistant", order: "asc" }))
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .flatMap((part) =>
              part.type === "tool" && part.state.status === "completed"
                ? [[part.id, part.state.metadata?.truncated] as const]
                : [],
            ),
        )
        expect(truncated).toEqual({
          ...Object.fromEntries(MODES.map((mode) => [`grep-${mode}`, true])),
          glob: true,
        })
      }),
    )

  // The cap is counted past the page, so a page far into the results is fetched as far beyond it as a page at the start.
  // Here the first 300 results are in a denied file and the page is 100 from offset 5,000: each Grep mode asks for
  // 5,101, then for 10,202, and shows the 5,001st to the 5,100th readable results (the results 5,300 to 5,399, all in
  // r53.txt, on lines 5,301 to 5,400) with the offset after them. Glob, with a list of 5,000, asks for 5,001 and then
  // 10,002, and so lists the results 300 to 5,299. Mutation: count the cap from nothing
  // (`fetched >= SearchFilter.MAX_FETCH`: one fetch, and the Grep page is empty) in Grep's `gather` or in Glob's `list`.
  it.live("a page far into the results is fetched past the denied rows before it", () =>
    Effect.gen(function* () {
      const scripted = full(300)
      const s = yield* runner({
        user: { permissions: [rule("Read", "denied.txt", "deny")] },
        replace: [scripted.layer],
      })
      const found = yield* grepAll(s, { limit: 100, offset: 5_000 })
      const before = (yield* s.requests).length
      yield* s.push(calls({ id: "glob", name: "Glob", input: { pattern: "*", limit: 5_000 } }), done("glob-done"))
      yield* s.prompt("list")
      const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
      expect(scripted.fetches).toEqual({
        content: [5_101, 10_202],
        files_with_matches: [5_101, 10_202],
        count: [5_101, 10_202],
        glob: [5_001, 10_002],
      })
      for (const mode of MODES)
        expect({
          mode,
          shown: ["r52.txt", "r53.txt", "r54.txt", "denied.txt"].filter((file) => found[mode].includes(file)),
          next: found[mode].includes("offset: 5100"),
        }).toEqual({ mode, shown: ["r53.txt"], next: true })
      expect(
        ["Line 5300:", "Line 5301:", "Line 5400:", "Line 5401:"].filter((line) => found.content.includes(line)),
      ).toEqual(["Line 5301:", "Line 5400:"])
      // Glob's list of 5,000 paths is saved to a file and only its opening is sent, so its fetches above say what it
      // listed.
      expect(listed).not.toContain("denied.txt")
    }),
  )
})

describe("permissions-3-p2 G7: a check that fails drops its file", () => {
  // Test 15 (§4.1): the Read check of one found file fails (forced: the session's own Permission answers that one
  // file's check with the typed NotFound, as a check of a session that went away does). Only that file is dropped; the
  // files beside it are returned. Mutation: treat a failed check as allowed.
  it.live("a check that fails drops only its file", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        files: { "repo/broken.txt": `${TOKEN} broken\n`, "repo/fine.txt": `${TOKEN} fine\n` },
      })
      const failing = (input: Permission.AssertInput) =>
        input.action === "Read" && input.resources.some((resource) => resource.includes("broken.txt"))
      const permission = s.permission as { -readonly [K in keyof Permission.Interface]: Permission.Interface[K] }
      const check = permission.check
      permission.check = (input) =>
        failing(input) ? Effect.fail(new SessionErrors.NotFoundError({ sessionID: input.sessionID })) : check(input)
      const found = yield* grepAll(s, {})
      for (const mode of MODES)
        expect({ mode, broken: found[mode].includes("broken.txt"), fine: found[mode].includes("fine.txt") }).toEqual({
          mode,
          broken: false,
          fine: true,
        })
    }),
  )

  // §2.3, §2.6 and §2a B.3: each found file is decided by `Permission.check`, which denies every input once the service is
  // closed (`denied` stays false then). Forced: ripgrep closes the session's Permission service between the root's
  // checks and the found files' checks, and answers two files. Each Grep mode and Glob then return neither file; the
  // control, with the service left open, returns both. Mutation: decide each file with `Permission.denied` again (both
  // files are then returned).
  for (const tool of [...MODES, "Glob"] as const)
    for (const close of [true, false])
      it.live(`${tool}: ${close ? "a service closed before the files are checked keeps none" : "control"}`, () =>
        Effect.gen(function* () {
          const closing: { service?: Permission.Interface } = {}
          const answer = <A>(make: (file: RelativePath) => A) =>
            Effect.suspend(() => (close && closing.service !== undefined ? closing.service.close : Effect.void)).pipe(
              Effect.as(["one.txt", "two.txt"].map((file) => make(RelativePath.make(file)))),
            )
          const match = (file: RelativePath) =>
            FileSystem.Match.make({
              entry: FileSystem.Entry.make({ path: file, type: "file" }),
              line: 1,
              offset: 0,
              text: `${TOKEN} ${file}`,
              submatches: [{ text: TOKEN, start: 0, end: TOKEN.length }],
            })
          const s = yield* runner({
            replace: [
              Ripgrep.node.replace(
                Layer.succeed(
                  Ripgrep.Service,
                  Ripgrep.Service.of({
                    find: () => Effect.succeed([]),
                    glob: () => answer((file) => FileSystem.Entry.make({ path: file, type: "file" })),
                    grep: () => answer(match),
                    files: () => answer((file) => file),
                    count: () => answer((file) => ({ path: file, count: 1 })),
                  }),
                ),
              ),
            ],
          })
          closing.service = s.permission
          const before = (yield* s.requests).length
          yield* s.push(
            calls(
              tool === "Glob"
                ? { id: "search", name: "Glob", input: { pattern: "*" } }
                : { id: "search", name: "Grep", input: { pattern: TOKEN, outputMode: tool } },
            ),
            done("search-done"),
          )
          yield* s.prompt("search")
          const result = resultOf((yield* s.requests)[before + 1], "search") ?? ""
          expect({ one: result.includes("one.txt"), two: result.includes("two.txt") }).toEqual({
            one: !close,
            two: !close,
          })
        }),
      )

  // An ask on a found file never drops it, and neither does don't-ask mode's refusal of that ask: it is the mode's answer
  // to a question, not a deny of the rules (`stage: "mode"`). With the session in don't-ask, a Grep of `.` still finds the
  // `.env` beside a readable file in every mode, and Glob lists it. Mutation: drop every file whose check denies at any
  // stage (the `.env` is then left out).
  it.live("don't-ask mode's refusal of a found file's ask does not drop it", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        files: { "repo/readable.txt": `${TOKEN} readable\n`, "repo/.env": `${TOKEN} env\n` },
        // Grep and Glob themselves ask nothing; only the `.env` Read does.
        user: { permissions: [rule("Grep", "*", "allow"), rule("Glob", "*", "allow")] },
      })
      yield* s.inLocation(
        PermissionMode.Service.use((modes) =>
          modes.select({ sessionID: s.sessionID, mode: "dont-ask", source: "api" }),
        ),
      )
      const verdict = yield* s.permission.check({
        action: "Read",
        resources: [".env"],
        save: ["*"],
        metadata: {},
        sessionID: s.sessionID,
      })
      expect(verdict).toMatchObject({ effect: "deny", stage: "mode" })
      const found = yield* grepAll(s, {})
      for (const mode of MODES)
        expect({ mode, env: found[mode].includes(".env"), ok: found[mode].includes("readable.txt") }).toEqual({
          mode,
          env: true,
          ok: true,
        })
      const before = (yield* s.requests).length
      yield* s.push(calls({ id: "glob", name: "Glob", input: { pattern: "*" } }), done("glob-done"))
      yield* s.prompt("list")
      const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
      expect({ env: listed.includes(".env"), ok: listed.includes("readable.txt") }).toEqual({ env: true, ok: true })
    }),
  )
})

describe("permissions-3-p2: a folder searched through a link", () => {
  // Class 4: the folder searched is itself a link (a junction on Windows, which needs no privilege) out to a folder whose
  // file a Read deny covers by its real place. Ripgrep walks the folder by the link's spelling, so each found file is
  // decided by where the link leads too: the denied file is left out of every Grep mode and of Glob, and the readable file
  // beside it is found, which shows that the search went through the link. The person allows the folder question, so
  // nothing asks. Mutation: drop the lead from each found file's check (`SearchFilter.make`); the denied file is found.
  it.live("a deny of the real place holds for a file found through the link", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        home: ".",
        files: { "outside/secret.s5": `${TOKEN} secret\n`, "outside/open.txt": `${TOKEN} open\n` },
        links: { "repo/linkdir": "outside" },
        user: { permissions: [rule("external_directory", "*", "allow"), rule("Read", "~/outside/*.s5", "deny")] },
      })
      const found = yield* grepAll(s, { path: "linkdir" })
      for (const mode of MODES)
        expect({ mode, open: found[mode].includes("open.txt"), secret: found[mode].includes("secret.s5") }).toEqual({
          mode,
          open: true,
          secret: false,
        })
      const before = (yield* s.requests).length
      yield* s.push(calls({ id: "glob", name: "Glob", input: { path: "linkdir", pattern: "*" } }), done("glob-done"))
      yield* s.prompt("list")
      const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
      expect({ open: listed.includes("open.txt"), secret: listed.includes("secret.s5") }).toEqual({
        open: true,
        secret: false,
      })
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )

  // The other spelling of the same file: a deny written for the link's own path from the session folder
  // (`linkdir/*.s5`), which the real place does not match, holds for a file found through the link, in every Grep mode
  // and in Glob. Mutation: decide each found file by the path ripgrep gave it (`secret.s5`, relative to the folder
  // searched) rather than by its path from the session folder; neither that nor the real place matches, and the denied
  // file is found.
  it.live("a deny of the link's own path holds for a file found through the link", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        home: ".",
        files: { "outside/secret.s5": `${TOKEN} secret\n`, "outside/open.txt": `${TOKEN} open\n` },
        links: { "repo/linkdir": "outside" },
        user: { permissions: [rule("external_directory", "*", "allow"), rule("Read", "linkdir/*.s5", "deny")] },
      })
      const found = yield* grepAll(s, { path: "linkdir" })
      for (const mode of MODES)
        expect({ mode, open: found[mode].includes("open.txt"), secret: found[mode].includes("secret.s5") }).toEqual({
          mode,
          open: true,
          secret: false,
        })
      const before = (yield* s.requests).length
      yield* s.push(calls({ id: "glob", name: "Glob", input: { path: "linkdir", pattern: "*" } }), done("glob-done"))
      yield* s.prompt("list")
      const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
      expect({ open: listed.includes("open.txt"), secret: listed.includes("secret.s5") }).toEqual({
        open: true,
        secret: false,
      })
    }),
  )

  // The same link in a project that is not trusted: the link leads out of the project, so the searched folder is named
  // by the place it leads to (`place`) and has no `leads`. Each found file is still decided by that real place, so the
  // deny holds in every Grep mode and in Glob, and the readable file beside it is found. No work starts in a folder that
  // is not trusted, so the project (untrusted by default here, where the core preload would trust it) is trusted for the
  // session when each step starts, and that trust is revoked while the model's answer is held: the calls then run in a
  // project that is not trusted, as they do after a person revokes trust during a step. Mutation: give the filter the
  // folder's `leads` alone (`lead: target.leads` in Grep or in Glob); the denied file is then found.
  it.live("a deny of the real place holds for a file found through a link out of an untrusted project", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        home: ".",
        files: { "outside/secret.s5": `${TOKEN} secret\n`, "outside/open.txt": `${TOKEN} open\n` },
        links: { "repo/linkdir": "outside" },
        user: { permissions: [rule("*", "*", "allow"), rule("Read", "~/outside/*.s5", "deny")] },
        replace: [WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false }))],
      })
      const trust = yield* s.inLocation(ProjectTrust.Service.use(Effect.succeed))
      /** Runs `step` with the project trusted when it starts and no longer trusted once the model has answered. */
      const revokedDuring = <A, E>(step: Effect.Effect<A, E>) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* trust.grant({ persist: false, via: "test" })
            const gate = yield* s.llm.gate()
            yield* gate.started.pipe(Effect.andThen(trust.revoke()), Effect.andThen(gate.release), Effect.forkScoped)
            const result = yield* step
            expect(yield* trust.trusted()).toBe(false)
            return result
          }),
        )
      const found = yield* revokedDuring(grepAll(s, { path: "linkdir" }))
      for (const mode of MODES)
        expect({ mode, open: found[mode].includes("open.txt"), secret: found[mode].includes("secret.s5") }).toEqual({
          mode,
          open: true,
          secret: false,
        })
      const listed = yield* revokedDuring(
        Effect.gen(function* () {
          const before = (yield* s.requests).length
          yield* s.push(
            calls({ id: "glob", name: "Glob", input: { path: "linkdir", pattern: "*" } }),
            done("glob-done"),
          )
          yield* s.prompt("list")
          return resultOf((yield* s.requests)[before + 1], "glob") ?? ""
        }),
      )
      expect({ open: listed.includes("open.txt"), secret: listed.includes("secret.s5") }).toEqual({
        open: true,
        secret: false,
      })
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )

  // A file searched by name through the link was decided as the root, with where the link leads, so its rows are decided
  // by its own path alone: no place below the file is made up as a lead. A rule that denies only such a place (the real
  // file's path taken as a folder) therefore leaves the search's rows in. Mutation: give the file the folder's lead (each
  // row is then decided as `outside/real.txt/real.txt`, and every mode finds nothing).
  it.live("a file searched by name through the link is decided as the root alone", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        home: ".",
        files: { "outside/real.txt": `${TOKEN} real\n` },
        links: { "repo/linkdir": "outside" },
        user: {
          permissions: [rule("external_directory", "*", "allow"), rule("Read", "~/outside/real.txt/real.txt", "deny")],
        },
      })
      const found = yield* grepAll(s, { path: "linkdir/real.txt" })
      for (const mode of MODES) expect({ mode, found: found[mode].includes("real.txt") }).toEqual({ mode, found: true })
      expect(found.content).toContain(`${TOKEN} real`)
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )
})

// sweep-m6-b-grep T15, row 23 (row 27 of m6-ownership; classes 8 and 9): the line that stands for a binary file goes
// through the same Read rules as every other row. Named as the path, a binary file under a Read deny is refused as a Read
// of it is, and nothing about it is shown. Found in a searched folder (a match, then NUL bytes past ripgrep's first
// buffer, so ripgrep reports the file and its `end` record names the binary offset), it shows one "binary file matches"
// line and none of its text with no deny (the control), and nothing at all under one. Mutation: skip the filter for the
// binary entry (the denied file's line is then shown).
describe("sweep-m6-b-grep T15: the binary-file line under a Read deny", () => {
  const blob = new Uint8Array([
    ...new TextEncoder().encode(`${TOKEN} BINLINE\n${"filler line\n".repeat(30_000)}`),
    0,
    0,
    0,
    0,
  ])

  it.live("a binary file named as the path under a Read deny is refused", () =>
    Effect.gen(function* () {
      const s = yield* runner({ files: { "repo/blob.bin": blob }, user: { permissions: [rule("Read", "*.bin", "deny")] } })
      const result = yield* grepOne(s, "named", { path: "blob.bin", outputMode: "content" })
      expect(result).toMatch(/"type":"permission\.rejected"/)
      expect(result).not.toContain("binary file matches")
      expect(result).not.toContain("BINLINE")
    }),
  )

  for (const denied of [false, true])
    it.live(
      `a binary file found in a searched folder ${denied ? "under a Read deny shows nothing" : "shows one line (control)"}`,
      () =>
        Effect.gen(function* () {
          const s = yield* runner({
            files: { "repo/blob.bin": blob, "repo/readable.txt": `${TOKEN} readable\n` },
            user: { permissions: denied ? [rule("Read", "*.bin", "deny")] : [] },
          })
          const result = yield* grepOne(s, "folder", { outputMode: "content" })
          expect(result).toContain(`${TOKEN} readable`)
          expect(result).not.toContain("BINLINE")
          if (denied) {
            expect(result).not.toContain("blob.bin")
            expect(result).not.toContain("binary file matches")
            return
          }
          expect(result).toContain("blob.bin: binary file matches")
        }),
    )
})
