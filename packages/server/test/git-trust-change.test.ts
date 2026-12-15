import fs from "node:fs/promises"
import { realpathSync } from "node:fs"
import path from "node:path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { AppProcess, AppProcessError } from "@orbit/util/process"
import { Effect, Fiber, Logger, Option, Schedule } from "effect"
import { systemError } from "effect/PlatformError"
import { HttpServerRequest } from "effect/unstable/http"
import { ChildProcess } from "effect/unstable/process"
import { git } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { gitServer } from "./fixture/git-server"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// sweep-m6-b-git-trust, FU-M4-345 (class 7), rows T17 and T18. A Location asks git once per folder which repository it
// uses, and keeps the answer until a trust event (`ProjectTrust.repositoryOf`). A start of git that failed (a spawn that
// failed under load, a git missing from PATH) is not an answer: the callers waiting on it get the refusal "git could not
// be started", logged once, and the next caller starts git again. The answers git gave stay kept: T15 and T16 in core's
// `git-trust-change.test.ts` are the control.
//
// The server's real process spawner is wrapped: it fails the next `rev-parse` questions a test names (`plan`) that ask
// which repository git uses in the Location's folder `repo/src` with a spawn error, and passes every other command to the
// real process. The Location is a
// folder below its project so that the project's own question (`Project.resolve`, asked in `repo`) is never the one that
// fails. The Git provider asks for the branch as soon as trust arrives, so its question is the first start: the routes
// read its empty branch, and the next `GET /api/vcs/status` is the caller after it.
//
// Mutation: keep the failed fiber in the map. The next request then starts no `rev-parse` and lists nothing.

/** What the wrapped spawner does with the questions in `repo/src`. */
interface Plan {
  /** Whether the questions fail yet: the ones asked while the Location opens untrusted run. */
  armed: boolean
  /** How each of the next questions fails, in order: at once, or held until `release`. The rest run. */
  fails: ("now" | "held")[]
  /** Questions asked in `repo/src`, failed or not. */
  starts: number
  /** Callers that joined a held start while it waited. */
  joined: number
  /** The request whose question is the held start, when a request asked it. */
  starter?: Request
  /** The fiber of the held start. */
  held?: Fiber.Fiber<unknown, unknown>
  readonly entered: PromiseWithResolvers<void>
  readonly release: PromiseWithResolvers<void>
  readonly bothJoined: PromiseWithResolvers<void>
}

const plan = (...fails: ("now" | "held")[]): Plan => ({
  armed: false,
  fails,
  starts: 0,
  joined: 0,
  entered: Promise.withResolvers(),
  release: Promise.withResolvers(),
  bothJoined: Promise.withResolvers(),
})

const asksRepository = (command: ChildProcess.Command, folder: string) =>
  ChildProcess.isStandardCommand(command) &&
  command.args.includes("rev-parse") &&
  command.args.includes("--absolute-git-dir") &&
  command.options.cwd !== undefined &&
  path.relative(folder, command.options.cwd) === ""

const spawner = (state: Plan, folder: string) => (real: AppProcess.Interface) =>
  AppProcess.Service.of({
    ...real,
    run: (command, options) => {
      if (!asksRepository(command, folder)) return real.run(command, options)
      state.starts++
      const fail = state.armed ? state.fails.shift() : undefined
      if (fail === undefined) return real.run(command, options)
      return Effect.gen(function* () {
        if (fail === "held") {
          // The start runs in a fiber forked from the caller that started it, with that caller's services.
          state.starter = Option.getOrUndefined(yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest))
            ?.source as Request | undefined
          // Each caller that waits on this start joins its fiber, which adds an observer to it.
          yield* Effect.withFiber((fiber) =>
            Effect.sync(() => {
              state.held = fiber
              const add = fiber.addObserver.bind(fiber)
              Object.assign(fiber, {
                addObserver: (observer: Parameters<typeof add>[0]) => {
                  state.joined++
                  if (state.joined >= 2) state.bothJoined.resolve()
                  return add(observer)
                },
              })
            }),
          )
          state.entered.resolve()
          yield* Effect.promise(() => state.release.promise)
        }
        return yield* new AppProcessError({
          command: "git",
          cause: systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn", description: "spawn git ENOENT" }),
        })
      })
    },
  })

/** A repository with `src/a.txt` changed, a server whose spawner follows `state`, and the refusals it logs. */
const setup = (state: Plan) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-git-failed-start-")).path
    const repo = path.join(root, "repo")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(repo, "src"), { recursive: true })
      await git(repo, "init", "-b", "main")
      await git(repo, "config", "user.email", "t@orbit.test")
      await git(repo, "config", "user.name", "T")
      await git(repo, "config", "commit.gpgsign", "false")
      await Bun.write(path.join(repo, "src", "a.txt"), "one\n")
      await git(repo, "add", "-A")
      await git(repo, "commit", "-m", "one")
      await Bun.write(path.join(repo, "src", "a.txt"), "two\n")
    })
    const src = realpathSync.native(path.join(repo, "src"))
    const refusals: string[] = []
    const logger = Logger.make((entry) => {
      const [message, details] = Array.isArray(entry.message) ? entry.message : [entry.message]
      if (message === "git not used for this folder") refusals.push(String((details as { reason?: string })?.reason))
    })
    const server = yield* gitServer({ spawner: spawner(state, src), logger })
    // The Location opens untrusted, and its provider registers without starting git.
    yield* server.provider(src)
    state.armed = true
    const grant = server.request("POST", "/api/location/trust", { location: src, body: { trust: true, persist: false } })
    return { server, src, refusals, grant }
  })

const changed = (files: readonly string[]) => files.some((file) => file.endsWith("a.txt"))

describe("asks git again after a start that failed, and keeps an answer git gave", () => {
  it.live("T17: the first start fails: no branch, one refusal; the next request starts git once and lists the change", () =>
    Effect.gen(function* () {
      const state = plan("now")
      const s = yield* setup(state)
      expect((yield* s.grant).status).toBe(200)
      // The provider's question after the grant is the start that fails; its refusal is logged once it is answered.
      yield* Effect.sync(() => s.refusals.length).pipe(
        Effect.filterOrFail((count) => count > 0),
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("15 seconds"),
      )
      expect(state.starts).toBe(1)
      expect(s.refusals).toEqual(["git could not be started"])
      expect(yield* s.server.provider(s.src)).toEqual({ provider: "git", branch: {} })

      const next = yield* s.server.status(s.src)

      expect(changed(next)).toBe(true)
      expect(state.starts).toBe(2)
      // An answer git gave is kept: a later request starts no new question, and nothing more is logged.
      expect(changed(yield* s.server.status(s.src))).toBe(true)
      expect(state.starts).toBe(2)
      expect(s.refusals).toEqual(["git could not be started"])
    }),
  )

  it.live(
    "T18 (forced): the start fails while two requests are joined to it: both are empty, and a third starts git once",
    () =>
      Effect.gen(function* () {
        const state = plan("held")
        const s = yield* setup(state)
        expect((yield* s.grant).status).toBe(200)
        // The provider's question holds the start; two requests arrive while it waits and join it.
        yield* Effect.promise(() => state.entered.promise)
        const first = Effect.runPromise(s.server.status(s.src))
        const second = Effect.runPromise(s.server.status(s.src))
        yield* Effect.promise(() => state.bothJoined.promise).pipe(Effect.timeout("15 seconds"))
        state.release.resolve()

        expect(yield* Effect.promise(() => Promise.all([first, second]))).toEqual([[], []])
        expect(state.starts).toBe(1)

        const third = yield* s.server.status(s.src)

        expect(changed(third)).toBe(true)
        expect(state.starts).toBe(2)
        expect(s.refusals).toEqual(["git could not be started"])
      }),
  )

  // §2a, steps 3 and 5: a failed start takes itself out whether or not anyone still waits on it. The provider's question
  // fails at once, as in T17; the next `GET /api/vcs/status` then starts the held question and is the only caller waiting
  // on it. Its client goes away, so the server interrupts the request (the web handler's abort listener, the path a
  // closed connection takes), and only then does the start fail. No caller sees the failure, and the next request still
  // starts git once and lists the change.
  // Mutation: take the entry out in the caller that joined the start, after the join (round 2's code); the request after
  // the failure then starts no `rev-parse` and lists nothing.
  it.live("forced: the only request waiting on a start is cancelled before it fails; the next request starts git once", () =>
    Effect.gen(function* () {
      const state = plan("now", "held")
      const s = yield* setup(state)
      expect((yield* s.grant).status).toBe(200)
      yield* Effect.sync(() => s.refusals.length).pipe(
        Effect.filterOrFail((count) => count > 0),
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("15 seconds"),
      )
      expect(state.starts).toBe(1)

      const cancelled = Effect.runPromise(s.server.request("GET", "/api/vcs/status", { location: s.src }))
      yield* Effect.promise(() => state.entered.promise).pipe(Effect.timeout("15 seconds"))
      expect(state.starts).toBe(2)
      expect(state.starter).toBeDefined()
      state.starter!.signal.dispatchEvent(new Event("abort"))
      expect((yield* Effect.promise(() => cancelled)).status).toBe(499)
      expect(state.joined).toBe(0)
      state.release.resolve()
      yield* Fiber.await(state.held!)

      const next = yield* s.server.status(s.src)

      expect(changed(next)).toBe(true)
      expect(state.starts).toBe(3)
      expect(s.refusals).toEqual(["git could not be started"])
    }),
  )

  // §2a, step 3: a failed start takes out only its own entry. A trust event while the start is held clears the kept
  // answers, and the next request starts git anew and keeps git's answer; when the held start then fails, that newer
  // answer stays kept. A request sent before the event has cleared the map joins the held start instead, so requests are
  // sent until one starts git.
  // Mutation: delete the entry whatever it holds (drop `used.get(directory) === joined`); the request after the failure
  // then starts git a third time.
  it.live("forced: a start that fails after a trust event replaced it leaves the newer answer kept", () =>
    Effect.gen(function* () {
      const state = plan("held")
      const s = yield* setup(state)
      expect((yield* s.grant).status).toBe(200)
      yield* Effect.promise(() => state.entered.promise)

      const regrant = Effect.runPromise(s.grant)
      const probes: Promise<readonly string[]>[] = []
      yield* Effect.sync(() => {
        probes.push(Effect.runPromise(s.server.status(s.src)))
        return state.starts
      }).pipe(
        Effect.filterOrFail((starts) => starts >= 2),
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("15 seconds"),
      )
      expect((yield* Effect.promise(() => regrant)).status).toBe(200)
      // The newer start is git's own answer, kept for the requests after it.
      expect(changed(yield* s.server.status(s.src))).toBe(true)
      expect(state.starts).toBe(2)

      state.release.resolve()
      yield* Effect.promise(() => Promise.all(probes))
      // The caller that started the held one logs its refusal once it has seen the failure.
      yield* Effect.sync(() => s.refusals).pipe(
        Effect.filterOrFail((refusals) => refusals.includes("git could not be started")),
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("15 seconds"),
      )

      expect(changed(yield* s.server.status(s.src))).toBe(true)
      expect(state.starts).toBe(2)
    }),
  )
})
