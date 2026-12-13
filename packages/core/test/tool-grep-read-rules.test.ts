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
      expect(yield* grepOne(s, "first", { outputMode: "content" })).toContain(`${TOKEN} env`)
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(s.config, "orbit.json"),
          JSON.stringify({ permissions: [rule("Read", "*.env", "deny")] }),
        ),
      )
      yield* s.reloadConfig
      const second = yield* grepOne(s, "second", { outputMode: "content" })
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

describe("permissions-3-p2 G5: a search that reaches its deadline returns no denied row", () => {
  // Test 14 (forced timing), rewritten by sweep-m6-b-grep, which keeps the rows that arrived when Grep's deadline passes.
  // Ripgrep hands over a page of rows as they arrive, every one in a denied file, and then never finishes. Grep passes
  // the rows it kept through the Read rules, so none is returned, and with nothing left in the call fails with its
  // timeout message rather than reading as no matches. Ripgrep is asked once, with no bound. Glob, called in the same
  // step, is answered by a first fetch of denied entries and never again, and fails with its own timeout message.
  // Mutations: return the rows that arrived without the filter (a denied row is returned); answer a timeout with nothing
  // left in as a page (the call reads "No matches found"); apply Glob's timeout to its first fetch only (the call never
  // ends).
  it.live("a timeout with denied rows arrived first returns no denied row", () =>
    Effect.gen(function* () {
      const fetches: Array<number | undefined> = []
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
            return Effect.forEach(
              Array.from({ length: 12 }, (_, index) => deniedRow(index)),
              (row) => input.onRow?.(row) ?? Effect.void,
            ).pipe(Effect.andThen(Effect.never))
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
          { id: "held", name: "Grep", input: { pattern: TOKEN, limit: 5, outputMode: "content" } },
          { id: "held-glob", name: "Glob", input: { pattern: "*", limit: 5 } },
        ),
        done("held-done"),
      )
      yield* s.prompt("search")
      const next = (yield* s.requests)[before + 1]
      const result = resultOf(next, "held") ?? ""
      const listed = resultOf(next, "held-glob") ?? ""
      expect(result).not.toContain("held0")
      expect(result).toMatch(/Search timed out after \d+ seconds/)
      expect(result).not.toContain("No matches found")
      expect(fetches).toEqual([undefined])
      expect(listed).not.toContain("held0")
      expect(listed).toContain("The search ran out of time after 30 seconds")
      expect(globFetches.length).toBeGreaterThanOrEqual(2)
    }),
  )
})

describe("permissions-3-p2 G4: every result is checked before a page is cut", () => {
  const row = (file: string, line: number, match: boolean) =>
    FileSystem.Match.make({
      entry: FileSystem.Entry.make({ path: file as FileSystem.Entry["path"], type: "file" }),
      line,
      offset: 0,
      text: match ? `${TOKEN} ${file}` : "context",
      submatches: match ? [{ text: TOKEN, start: 0, end: TOKEN.length }] : [],
    })
  /** A ripgrep whose content search answers `rows` and records each limit it is asked for in `fetches`. */
  const scripted = (fetches: Array<number | undefined>, rows: FileSystem.Match[]) =>
    Ripgrep.node.replace(
      Layer.succeed(
        Ripgrep.Service,
        Ripgrep.Service.of({
          find: () => Effect.succeed([]),
          glob: () => Effect.succeed([]),
          grep: (input) =>
            Effect.sync(() => {
              fetches.push(input.limit)
              return rows
            }),
          files: () => Effect.succeed([]),
          count: () => Effect.succeed([]),
        }),
      ),
    )

  // sweep-m6-b-grep (D5) collects ripgrep's whole answer once a call, with no bound, and pages it here; these replace
  // the rows that pinned the refetch loop's fetch sizes. Ripgrep answers 3 matches with a row of context on each side,
  // fewer than the page of 5: the page holds the 3 matches and is the end of the search; and ripgrep answers 6 matches
  // for a page of 5: the page names offset 5. Mutation: give ripgrep a bound (the fetches are then not `[undefined]`).
  it.live("ripgrep is asked once a call, with no bound", () =>
    Effect.gen(function* () {
      const fetches: Array<number | undefined> = []
      const s = yield* runner({
        replace: [
          scripted(fetches, [
            ...["a.txt", "b.txt", "c.txt"].flatMap((file) => [
              row(file, 1, false),
              row(file, 2, true),
              row(file, 3, false),
            ]),
            ...Array.from({ length: 3 }, (_, index) => row(`f${index}.txt`, 1, true)),
          ]),
        ],
      })
      const short = yield* grepOne(s, "short", { limit: 10, context: 1, outputMode: "content" })
      expect(short).toContain("Found 6 matches")
      expect(short).not.toContain("offset:")
      const full = yield* grepOne(s, "full", { limit: 5, outputMode: "content" })
      expect(full).toContain("offset: 5")
      expect(fetches).toEqual([undefined, undefined])
    }),
  )

  // Only a match row is a result: the context rows around a kept match do not fill the page. Ripgrep answers 9 matches
  // with a context row on each side, and its first 3 are in a denied file, so the page of 5 holds the 5 readable matches
  // after them. Mutation: count every kept row as a result (the page then holds 2 matches).
  it.live("the context rows of a kept match do not count toward the page", () =>
    Effect.gen(function* () {
      const fetches: Array<number | undefined> = []
      const s = yield* runner({
        user: { permissions: [rule("Read", "denied.txt", "deny")] },
        replace: [
          scripted(
            fetches,
            Array.from({ length: 9 }, (_, index) => (index < 3 ? "denied.txt" : `f${index}.txt`)).flatMap(
              (file, index) => [
                row(file, 3 * index + 1, false),
                row(file, 3 * index + 2, true),
                row(file, 3 * index + 3, false),
              ],
            ),
          ),
        ],
      })
      const result = yield* grepOne(s, "context", { limit: 5, context: 1, outputMode: "content" })
      expect(fetches).toEqual([undefined])
      expect(["f3.txt", "f4.txt", "f5.txt", "f6.txt", "f7.txt"].filter((file) => result.includes(file))).toHaveLength(5)
      expect(result).not.toContain("denied.txt")
    }),
  )

  // Each found file is checked once a call, however many rows ripgrep gives for it. Here ripgrep names each of 24 files
  // three times, the first 8 under a deny. Mutation: check every row (each file is then checked three times).
  it.live("a file is checked once a call however often ripgrep names it", () =>
    Effect.gen(function* () {
      const fetches: Array<number | undefined> = []
      const files = Array.from({ length: 24 }, (_, index) =>
        index < 8 ? `d${index}.s1` : `r${String(index).padStart(2, "0")}.txt`,
      )
      const s = yield* runner({
        user: { permissions: [rule("Read", "*.s1", "deny")] },
        replace: [scripted(fetches, files.flatMap((file) => [1, 2, 3].map((line) => row(file, line, true))))],
      })
      const checks = new Map<string, number>()
      const permission = s.permission as { -readonly [K in keyof Permission.Interface]: Permission.Interface[K] }
      const check = permission.check
      permission.check = (input) => {
        if (input.action === "Read")
          for (const resource of input.resources) checks.set(resource, (checks.get(resource) ?? 0) + 1)
        return check(input)
      }
      const result = yield* grepOne(s, "once", { limit: 5, outputMode: "content" })
      expect(fetches).toEqual([undefined])
      expect(result).toContain("r08.txt")
      expect(result).not.toContain(".s1")
      expect(files.map((file) => checks.get(file))).toEqual(files.map(() => 1))
      expect([...checks.values()].every((count) => count === 1)).toBe(true)
    }),
  )

  // A search whose output passed ripgrep's bound (`Ripgrep.MAX_OUTPUT_BYTES`) has not been read to its end, so its page
  // is never shown as the end of the search, here when every result read is in a denied file. Glob keeps its own refetch:
  // every answer of it is full and in one denied file, so it asks for 6, then twice as many up to 6,144, and stops there.
  // Mutations: leave `capped` out of a Grep mode's note; drop the cap from Glob's refetch (`list`).
  it.live("a search cut short with only denied results says so", () =>
    Effect.gen(function* () {
      const grepFetches: Array<number | undefined> = []
      const globFetches: number[] = []
      const s = yield* runner({
        user: { permissions: [rule("Read", "*.s1", "deny")] },
        replace: [
          Ripgrep.node.replace(
            Layer.succeed(
              Ripgrep.Service,
              Ripgrep.Service.of({
                find: () => Effect.succeed([]),
                glob: (input) =>
                  Effect.suspend(() => {
                    globFetches.push(input.limit)
                    return input.limit > 6_144
                      ? Effect.never
                      : Effect.succeed(
                          Array.from({ length: input.limit }, () =>
                            FileSystem.Entry.make({ path: "d.s1" as FileSystem.Entry["path"], type: "file" }),
                          ),
                        )
                  }),
                grep: (input) =>
                  Effect.suspend(() => {
                    grepFetches.push(input.limit)
                    return (input.onCapped?.() ?? Effect.void).pipe(
                      Effect.as(Array.from({ length: 6_144 }, () => row("d.s1", 1, true))),
                    )
                  }),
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
          { id: "grep-cap", name: "Grep", input: { pattern: TOKEN, limit: 5, outputMode: "content" } },
          { id: "glob-cap", name: "Glob", input: { pattern: "*", limit: 5 } },
        ),
        done("cap-done"),
      )
      yield* s.prompt("search")
      const next = (yield* s.requests)[before + 1]
      expect({ grep: grepFetches, glob: globFetches }).toEqual({
        grep: [undefined],
        glob: [6, 12, 24, 48, 96, 192, 384, 768, 1_536, 3_072, 6_144],
      })
      const grep = resultOf(next, "grep-cap") ?? ""
      expect({ stopped: grep.includes("the search stopped early"), denied: grep.includes("d.s1") }).toEqual({
        stopped: true,
        denied: false,
      })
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
   * A ripgrep whose Grep modes answer `size` results, telling the caller first when `capped`, and whose Glob fills every
   * room it is given: the first `denied` results are in `denied.txt` and the later ones in files of 100 results each,
   * `r<index / 100>.txt` (two digits, so path order is index order), the result at `index` on line `index + 1`. A few files
   * hold them all, because each file found is checked once and many thousands of checks would outlast the search
   * timeout. Each limit it is asked for is recorded by mode.
   */
  const scriptedModes = (input: { readonly denied: number; readonly size: number; readonly capped: boolean }) => {
    const fetches: Record<(typeof MODES)[number] | "glob", Array<number | undefined>> = {
      content: [],
      files_with_matches: [],
      count: [],
      glob: [],
    }
    const file = (index: number) =>
      RelativePath.make(index < input.denied ? "denied.txt" : `r${String(Math.floor(index / 100)).padStart(2, "0")}.txt`)
    const answer = <A>(
      mode: keyof typeof fetches,
      limit: number | undefined,
      onCapped: (() => Effect.Effect<void>) | undefined,
      make: (file: RelativePath, index: number) => A,
    ) =>
      Effect.suspend(() => {
        fetches[mode].push(limit)
        return (input.capped && onCapped ? onCapped() : Effect.void).pipe(
          Effect.as(Array.from({ length: limit ?? input.size }, (_, index) => make(file(index), index))),
        )
      })
    const layer = Ripgrep.node.replace(
      Layer.succeed(
        Ripgrep.Service,
        Ripgrep.Service.of({
          find: () => Effect.succeed([]),
          glob: (each) =>
            answer("glob", each.limit, undefined, (path) => FileSystem.Entry.make({ path, type: "file" })),
          grep: (each) => answer("content", each.limit, each.onCapped, (path, index) => row(path, index + 1, true)),
          files: (each) => answer("files_with_matches", each.limit, each.onCapped, (path) => path),
          count: (each) => answer("count", each.limit, each.onCapped, (path) => ({ path, count: 1 })),
        }),
      ),
    )
    return { fetches, layer }
  }

  // A search whose output passed ripgrep's bound has not been read to its end, so its page is never shown as the end of
  // the search, in each Grep mode. Ripgrep's answer holds 6,144 results. When the first 9,000 results are in a denied
  // file, no result is left in: each Grep mode says the search stopped early, where it said only "No matches found".
  // When the first 6,142 are, the last two results (in r61.txt) are left in: each Grep mode shows them with the offset
  // after them, 2. Glob keeps its own refetch: it asks for 6, then twice as many up to 6,144, and says its list stops at
  // 0 or 2 results. Mutations: leave `capped` out of a mode's `truncated` or of the content page's `more`; name the offset
  // after a full page (`offset + limit`) for a short one; give the rows at Glob's cap as its whole list.
  for (const cut of [
    { denied: 9_000, kept: 0, notes: ["the search stopped early", "The list stops at 0 results"] },
    { denied: 6_142, kept: 2, notes: ["offset: 2", "The list stops at 2 results"] },
  ])
    it.live(`a search cut short with ${cut.kept} results left in says so`, () =>
      Effect.gen(function* () {
        const scripted = scriptedModes({ denied: cut.denied, size: 6_144, capped: true })
        const s = yield* runner({
          user: { permissions: [rule("Read", "denied.txt", "deny")] },
          replace: [scripted.layer],
        })
        const found = yield* grepAll(s, { limit: 5 })
        const before = (yield* s.requests).length
        yield* s.push(calls({ id: "glob", name: "Glob", input: { pattern: "*", limit: 5 } }), done("glob-done"))
        yield* s.prompt("list")
        const listed = resultOf((yield* s.requests)[before + 1], "glob") ?? ""
        expect(scripted.fetches).toEqual({
          content: [undefined],
          files_with_matches: [undefined],
          count: [undefined],
          glob: [6, 12, 24, 48, 96, 192, 384, 768, 1_536, 3_072, 6_144],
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

  // A page far into the results counts only readable results before it. Here ripgrep answers 5,500 results whose first
  // 300 are in a denied file, and the page is 100 from offset 5,000: each Grep mode shows the 5,001st to the 5,100th
  // readable results (the results 5,300 to 5,399, all in r53.txt, on lines 5,301 to 5,400) with the offset after them.
  // Glob, with a list of 5,000, asks for 5,001 and then 10,002. Mutations: filter after the page is cut (the page then
  // starts 300 results early, in r50.txt); count the cap from nothing in Glob's `list`.
  it.live("a page far into the results counts only readable results before it", () =>
    Effect.gen(function* () {
      const scripted = scriptedModes({ denied: 300, size: 5_500, capped: false })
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
        content: [undefined],
        files_with_matches: [undefined],
        count: [undefined],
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
