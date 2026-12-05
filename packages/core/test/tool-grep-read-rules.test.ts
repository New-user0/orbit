import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Permission } from "@orbit/core/permission"
import { Ripgrep } from "@orbit/core/ripgrep"
import { SessionErrors } from "@orbit/core/session/error"
import { FileSystem } from "@orbit/core/filesystem"
import { canLinkFile } from "./fixture/symlink"
import { testEffect } from "./lib/effect"
import { calls, done, resultOf, rule, runner, type Runner, type Setup } from "./lib/permission-runner"

// permissions-3-p2 §2a B, §2.6, §4.0 G0 to G11, §4.6, tests 12 to 15 (FU-M2-010): Grep never returns, counts or pages a
// file whose Read check denies, in every output mode, and only a deny drops a file (the reference turns Read deny rules
// into exclusions for ripgrep; an ask on a found file does not ask). Every row drives the runner: a prompt is admitted
// through `Session.prompt`, the real `SessionRunner` runs it over the real registry, `Permission`, config loader, managed
// settings files and ripgrep, and a scripted model makes the Grep calls; what each call returned is read from the next
// model request. Each denied file holds the marker token, and the control runs the same search with no deny and finds
// every one of them. The core preload trusts every folder, so the project's documents load; nothing here is about trust.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository; the timeout row waits out the 30 s search timeout.
setDefaultTimeout(120_000)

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
  // sweep-m6-b-grep returns the kept rows on a timeout, which then filters them too). Mutations: apply the timeout to the
  // first fetch only (the call then never ends); skip the filter on the timeout path (a denied row is returned).
  it.live("a timeout with denied rows fetched first returns no denied row", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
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
        glob: () => Effect.succeed([]),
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
      const result = yield* grepOne(s, "held", { limit: 5 })
      expect(result).not.toContain("held0")
      expect(result).toContain("Search timed out after 30 seconds")
      expect(fetches.length).toBeGreaterThanOrEqual(2)
    }),
  )
})

describe("permissions-3-p2 G4: ripgrep is asked again only while it may hold more", () => {
  // Ripgrep is given room for the context rows of every match it is asked for, so an answer with fewer rows than that
  // room is its whole answer. Here it answers 3 matches, each with a row of context before and after: 9 rows, more than
  // the 6 matches asked for but fewer than the 18 rows of room, so it is not asked again, although the page is not full.
  // Mutation: count one row per match asked for (the 9 rows then look like a full answer and ripgrep is asked again).
  it.live("an answer shorter than the room for its context rows is not fetched again", () =>
    Effect.gen(function* () {
      const fetches: number[] = []
      const row = (file: string, line: number, match: boolean) =>
        FileSystem.Match.make({
          entry: FileSystem.Entry.make({ path: file as FileSystem.Entry["path"], type: "file" }),
          line,
          offset: 0,
          text: match ? `${TOKEN} ${file}` : "context",
          submatches: match ? [{ text: TOKEN, start: 0, end: TOKEN.length }] : [],
        })
      const ripgrep = Ripgrep.Service.of({
        find: () => Effect.succeed([]),
        glob: () => Effect.succeed([]),
        grep: (input) =>
          Effect.sync(() => {
            fetches.push(input.limit)
            return ["a.txt", "b.txt", "c.txt"].flatMap((file) => [row(file, 1, false), row(file, 2, true), row(file, 3, false)])
          }),
        files: () => Effect.succeed([]),
        count: () => Effect.succeed([]),
      })
      const s = yield* runner({ replace: [Ripgrep.node.replace(Layer.succeed(Ripgrep.Service, ripgrep))] })
      const result = yield* grepOne(s, "dry", { limit: 5, context: 1 })
      expect(result).toContain("Found 3 matches")
      expect(fetches).toEqual([6])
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
      const deniedCheck = permission.denied
      permission.check = (input) =>
        failing(input) ? Effect.fail(new SessionErrors.NotFoundError({ sessionID: input.sessionID })) : check(input)
      permission.denied = (input) =>
        failing(input)
          ? Effect.fail(new SessionErrors.NotFoundError({ sessionID: input.sessionID }))
          : deniedCheck(input)
      const found = yield* grepAll(s, {})
      for (const mode of MODES)
        expect({ mode, broken: found[mode].includes("broken.txt"), fine: found[mode].includes("fine.txt") }).toEqual({
          mode,
          broken: false,
          fine: true,
        })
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
})
