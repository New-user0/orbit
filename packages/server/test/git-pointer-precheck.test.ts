import { realpathSync } from "node:fs"
import path from "node:path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { AppProcess } from "@orbit/util/process"
import { Effect, Logger, Schedule } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { TestLLM } from "../../ai/src/testing"
import { traced } from "../../core/test/fixture/git-trace"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import {
  configuredWorktree,
  controlled,
  here,
  revParse,
  rows,
  shared,
  type Built,
  type Row,
} from "../../flow/test/fixture/git-pointers"
import { gitServer } from "./fixture/git-server"

setDefaultTimeout(60_000)

// sweep-m6-b-git-trust, FU-M4-344 (classes 1, 3, 4, 6, 12). Git reads the config of the repository a folder's `.git` leads
// to, `include.path` and all, as soon as it starts, so asking git where that is (`rev-parse`) already read a folder nobody
// trusted. Orbit reads the pointer from files first (`GitAccess.precheck`) and starts no git unless every place it leads
// is trusted. The oracle is git's trace of every process it starts (`GIT_TRACE2`): an untrusted row has no `rev-parse`
// line, the route answers empty, and the programs that `other`'s included config names left no mark. Each untrusted row
// whose pointer leads to a real repository has a trusted control: the same shape with that repository trusted as well,
// where git runs, lists the change and leaves the mark.
//
// Mutation: delete the `precheck` call in `GitAccess.check`. The untrusted rows then show a `rev-parse` line.
// Read a pointer through `FSUtil.windowsPath` again in `GitLayout`'s `place`, as before: rows D1 to D10 then show one.
// Resolve a rooted pointer with no drive against the folder's real path alone: D10 then shows one.

const build = (row: Row) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-git-pointer-")).path
    const built = yield* Effect.promise(() => row.build(root))
    const release = built.release
    if (release !== undefined) yield* Effect.addFinalizer(() => Effect.promise(release))
    return built
  })

/**
 * What `GET /api/vcs/status` answers for the row's folder, with every git process started from the first request on, and
 * the folder each command of the server's process spawner started in (`folders`).
 */
const statusOf = (built: Built, trusted: readonly string[], wait: boolean, logger?: Logger.Logger<unknown, unknown>) =>
  Effect.gen(function* () {
    const folders: string[] = []
    const note = (command: ChildProcess.Command) => {
      if (ChildProcess.isStandardCommand(command) && command.options.cwd !== undefined) folders.push(command.options.cwd)
    }
    const server = yield* gitServer({
      logger,
      spawner: (real) =>
        AppProcess.Service.of({
          ...real,
          run: (command, options) => Effect.suspend(() => (note(command), real.run(command, options))),
          runStream: (command, options) => (note(command), real.runStream(command, options)),
        }),
    })
    yield* server.grant(...trusted)
    const answer = yield* traced(
      Effect.gen(function* () {
        yield* server.provider(built.directory)
        if (!wait) return yield* server.status(built.directory)
        return yield* server.status(built.directory).pipe(
          Effect.filterOrFail((files) => files.length > 0),
          Effect.retry(Schedule.spaced("50 millis")),
          Effect.timeout("15 seconds"),
        )
      }),
    )
    return { ...answer, folders }
  })

/**
 * No git started in the row's folder. A folder below its project (S1 to S8, D5 to D7): the project's own question runs
 * git in `repo`, and none starts in the folder, under any spelling of it (a `subst` drive's or its real path). Any
 * other row starts no git at all.
 */
const refused = (
  built: Built,
  answer: { readonly git: readonly string[]; readonly folders: readonly string[]; readonly value: unknown },
) => {
  const at = (folder: string) => realpathSync.native(folder)
  if (built.project === undefined) expect(revParse(answer.git)).toEqual([])
  expect(answer.folders.filter((folder) => path.relative(at(built.directory), at(folder)) === "")).toEqual([])
  expect(answer.value).toEqual([])
}

describe("starts no git when the folder's .git leads to a folder that is not trusted, for every spelling of the pointer", () => {
  for (const row of here) {
    it.live(`${row.id}: ${row.name}: ${row.expected}`, () =>
      Effect.gen(function* () {
        const built = yield* build(row)
        const answer = yield* statusOf(built, built.trusted, row.expected === "listed")

        if (row.expected === "refused") {
          refused(built, answer)
          expect(yield* Effect.promise(built.marked)).toBe(false)
          return
        }
        expect(answer.value).toContain("a.txt")
        expect(revParse(answer.git).length).toBeGreaterThan(0)
      }),
    )
  }

  for (const row of controlled.filter((item) => item.control === true)) {
    it.live(`${row.id} control: ${row.name}, with the folder it leads to trusted too, lists the change`, () =>
      Effect.gen(function* () {
        const built = yield* build(row)
        const answer = yield* statusOf(built, [...built.trusted, built.outside!], true)

        expect(answer.value).toContain("a.txt")
        expect(revParse(answer.git).length).toBeGreaterThan(0)
        // A git that reads `other`'s config, its include and all, ran the program it names.
        expect(yield* Effect.promise(built.marked)).toBe(true)
      }),
    )
  }

  // Rows D1 to D10, D13 and D14: the pointer names one place from the folder as it is spelled and another from its real
  // path, and git starts in both, so the spelling alone refuses the row: with `other` trusted too, no git starts, while
  // git itself, started in the folder, takes `other` there, which is what a reader that started git would have let it
  // read. Mutation: resolve such a pointer on the drive of the folder as it is spelled (`path.resolve(drive, named)` in
  // the reader's `place`); git then starts in the folder. Resolving the `gitdir:` of a `.git` file (`pointed`) or an
  // entry's `commondir` (`linked`) against its base alone verifies a linked worktree of `inner`, and git starts in D13
  // or D14. Rows Q1 to Q3: a drive with no separator after it, which git reads against its own working folder; git's
  // answer, looking no higher than the folder whose decision covers the row's, is `other`. Mutation: let `GitPointer.place` accept such a pointer and
  // resolve it against its base, as before; git then starts in Q1 to Q3, and in their untrusted rows above it reads
  // `other`'s config.
  for (const row of controlled.filter((item) => item.control === "spelling")) {
    it.live(`${row.id} control: ${row.name}, with the folder it leads to trusted too, is refused; git takes it`, () =>
      Effect.gen(function* () {
        const built = yield* build(row)
        const answer = yield* statusOf(built, [...built.trusted, built.outside!], false)

        refused(built, answer)
        expect(yield* Effect.promise(() => shared(built.directory, built.trusted[0]))).toBe(
          path.join(built.outside!, ".git"),
        )
      }),
    )
  }
})

// §2a, step 6: git's own answer is still judged once the files pass. A `.git` that stays in the trusted folder passes the
// precheck, but the repository's config can name another work tree (`core.worktree`), which only git's answer shows: git
// is asked (`rev-parse`), the refusal names the work tree git reported, and nothing more runs. The control trusts that
// folder as well, and git lists the change there.
// Mutation: return `{ repository }` in `GitAccess.check` without judging git's answer; no refusal is logged and
// `Project.resolve` goes on to run `remote get-url` and `rev-list`.
describe("judges git's own answer once the files pass", () => {
  const configured = Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-git-pointer-")).path
    return yield* Effect.promise(() => configuredWorktree(root))
  })
  const status = (lines: readonly string[]) => lines.filter((line) => /(^|\s)status(\s|$)/.test(line))

  it.live("a core.worktree that names an untrusted folder: refused after git answers", () =>
    Effect.gen(function* () {
      const built = yield* configured
      const refusals: string[] = []
      const logger = Logger.make((entry) => {
        const [message, details] = Array.isArray(entry.message) ? entry.message : [entry.message]
        if (message === "git not used for this folder") refusals.push(String((details as { reason?: string })?.reason))
      })
      const answer = yield* statusOf(built, built.trusted, false, logger)

      // Git was asked, and nothing else ran: not the project's `remote` and `rev-list`, nor the provider's `status`.
      expect(revParse(answer.git).length).toBeGreaterThan(0)
      expect(answer.git.filter((line) => revParse([line]).length === 0)).toEqual([])
      expect(answer.value).toEqual([])
      expect(refusals.length).toBeGreaterThan(0)
      expect(
        refusals.filter((reason) => reason !== `the repository git uses keeps ${built.outside} in a folder that is not trusted`),
      ).toEqual([])
    }),
  )

  it.live("control: with the folder core.worktree names trusted too, lists the change", () =>
    Effect.gen(function* () {
      const built = yield* configured
      const answer = yield* statusOf(built, [...built.trusted, built.outside!], true)

      expect(answer.value).toContain("a.txt")
      expect(status(answer.git).length).toBeGreaterThan(0)
    }),
  )
})

// T14: the same shape (T2) at each other route that starts git for a Location, each with a server of its own. A Location
// asks git which repository it uses once per folder and keeps the answer for every door (`ProjectTrust.git`), and opening
// it resolves its project (`Project.resolve`), so each door is traced from the first request that names the folder: the
// door refuses when nothing on the way to its answer started git, and its answer is the untrusted one.
describe("every door that starts git meets the precheck", () => {
  const T2 = rows.find((row) => row.id === "T2")!

  const door = (
    name: string,
    use: (
      server: Effect.Success<ReturnType<typeof gitServer>>,
      directory: string,
    ) => Effect.Effect<{ readonly empty: boolean }, unknown, never>,
    config?: Record<string, unknown>,
  ) =>
    it.live(`${name}: refused`, () =>
      Effect.gen(function* () {
        const built = yield* build(T2)
        const server = yield* gitServer({ config })
        yield* server.grant(...built.trusted)
        const answer = yield* traced(use(server, built.directory))

        expect(revParse(answer.git)).toEqual([])
        expect(answer.value.empty).toBe(true)
        expect(yield* Effect.promise(built.marked)).toBe(false)
      }),
    )

  door("POST /api/session and GET /api/project (Project.resolve)", (server, directory) =>
    Effect.gen(function* () {
      const created = yield* server.request("POST", "/api/session", { body: { location: { directory } } })
      expect(created.status).toBe(200)
      // The project is named from the folder's files, as an untrusted one is.
      const projects = yield* server.request("GET", "/api/project")
      return { empty: projects.status === 200 }
    }),
  )

  door("GET /api/vcs (the provider's branch)", (server, directory) =>
    server
      .provider(directory)
      .pipe(Effect.map((info) => ({ empty: Bun.deepEquals(info, { provider: "git", branch: {} }) }))),
  )

  door("GET /api/vcs/diff", (server, directory) =>
    Effect.gen(function* () {
      yield* server.provider(directory)
      const answer = yield* server.request("GET", "/api/vcs/diff", { location: directory, query: { mode: "working" } })
      return { empty: JSON.stringify(answer.body?.data) === "[]" }
    }),
  )

  door("POST /api/worktree/refresh, then GET /api/worktree (WorktreeGit)", (server, directory) =>
    Effect.gen(function* () {
      const created = yield* server.request("POST", "/api/session", { body: { location: { directory } } })
      const projectID = (created.body?.data as { readonly projectID: string }).projectID
      yield* server.request("POST", "/api/worktree/refresh", { body: { projectID } })
      const listed = yield* server.request("GET", "/api/worktree", { query: { projectID } })
      return { empty: !JSON.stringify(listed.body).includes('"strategy":"git"') }
    }),
  )

  // The undo snapshot is switched off, so that the git snapshot is the prompt's own door.
  door(
    "POST /api/session/:id/prompt (the git snapshot)",
    (server, directory) =>
      Effect.gen(function* () {
        const id = yield* server.session(directory)
        yield* server.llm.push(TestLLM.text("Done.", "done"))
        const sent = yield* server.request("POST", `/api/session/${id}/prompt`, { body: { text: "hello" } })
        expect(sent.status).toBe(200)
        yield* server.sessions.wait(id).pipe(Effect.timeout("30 seconds"))
        const request = (yield* server.llm.requests()).findLast((item) => (item.tools?.length ?? 0) > 0)
        return { empty: request !== undefined && !JSON.stringify(request).includes("Git facts for this folder") }
      }),
    { snapshots: false },
  )
})
