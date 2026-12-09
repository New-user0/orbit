import fs from "fs/promises"
import path from "path"
import { and, asc, eq } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schedule, Scope } from "effect"
import { LLMEvent } from "@orbit/ai"
import { TestLLM } from "@orbit/ai/testing"
import { Event } from "@orbit/schema/event"
import type { Permission as PermissionSchema } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { EventTable } from "@orbit/core/event/sql"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { WorkingDirectories } from "@orbit/core/working-directories"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { modeServer } from "../fixture/mode-server"
import { tmpdirScoped } from "../fixture/tmpdir"

// permissions-6-p2 (§2a, §4.0): the session's own working directories. The runner entry point of the spec tests: a
// server over a new repository with the real Session, SessionRunner, FileAccess, Permission and WorkingDirectories, a
// scripted model (`TestLLM`) that makes the tool calls, and a restart over the same database. Every observable is read
// through the runner (a question asked or not, a model request), never from the service back.
//
// permissions-6-p2 adds `WorkingDirectories.set`, its `InvalidError` and `Session.Info.directories`. Until then the
// view below types what the tests call, so the package typechecks on the test branch while every test still fails there.
// The builder replaces `setDirectories` with a plain call of `set` and `directoriesOf` with the field, and deletes the
// view.

/** Why `WorkingDirectories.set` refused an entry (§2.2). */
export type Reason = "missing" | "not-directory" | "share" | "wildcard" | "relative"

/** `WorkingDirectories.InvalidError`, as the tests read it. */
export interface InvalidError {
  readonly _tag: string
  readonly directory: string
  readonly reason: Reason
}

interface SetView {
  readonly set?: (sessionID: Session.ID, directories: ReadonlyArray<string>) => Effect.Effect<void, InvalidError, never>
}

/**
 * `WorkingDirectories.set` of the Location the effect runs in. The Location's graph builds the service for `Permission`;
 * its type is not among the services `Instance.provide` names until the builder lists `WorkingDirectories.node` there,
 * which the routes of clients-ux-3-p2 need as well.
 */
export const setDirectories = (sessionID: Session.ID, directories: ReadonlyArray<string>) =>
  Effect.serviceOption(WorkingDirectories.Service).pipe(
    Effect.flatMap((found) => {
      const view: (WorkingDirectories.Interface & SetView) | undefined = Option.getOrUndefined(found)
      if (view?.set === undefined)
        return Effect.die(
          new Error("WorkingDirectories.set does not exist in a session's Location yet (permissions-6-p2)"),
        )
      return view.set(sessionID, directories)
    }),
  ) as unknown as Effect.Effect<void, InvalidError, Instance.Services>

/** The durable session directories a session's info carries (`Session.Info.directories`), or undefined. */
export const directoriesOf = (info: Session.Info): ReadonlyArray<string> | undefined => {
  const view: Session.Info & { readonly directories?: ReadonlyArray<string> } = info
  return view.directories
}

export const DIRECTORIES_EVENT = Event.versionedType("session.directories.updated", 1)
export const MOVED_EVENT = Event.versionedType("session.moved", 1)

export interface Options {
  /** The person's own `orbit.json`, in the global config folder. */
  readonly user?: Record<string, unknown>
  /** More replacements, for the server's services and for each Location's. */
  readonly replace?: LayerNode.Replacements
}

/**
 * A repository at `<root>/repo` with a top-level session in it, a working directory candidate at `<root>/working` and a
 * folder at `<root>/outside`, each holding `a.txt` and `b.txt`, and one server over them. `restart` closes the server and
 * starts another over the same database, as a process restart does.
 */
export const family = Effect.fn("family")(function* (options: Options = {}) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  const home = path.join(root, "home")
  const config = path.join(root, "config")
  const working = path.join(root, "working")
  const outside = path.join(root, "outside")
  yield* repository(repo)
  yield* Effect.promise(async () => {
    for (const folder of [home, config, working, outside, path.join(root, "managed")])
      await fs.mkdir(folder, { recursive: true })
    for (const folder of [working, outside])
      for (const name of ["a.txt", "b.txt"]) await fs.writeFile(path.join(folder, name), `${name} in ${folder}`)
    await fs.writeFile(path.join(config, "orbit.json"), JSON.stringify(options.user ?? {}))
  })
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
  const replacements: LayerNode.Replacements = [
    Global.node.replace(
      Global.layerWith({
        home,
        config,
        data: path.join(root, "data"),
        state: path.join(root, "state"),
        cache: path.join(root, "cache"),
      }),
    ),
    ...(options.replace ?? []),
  ]
  const start = Effect.fn("start")(function* () {
    const scope = yield* Scope.make()
    const context = yield* Layer.buildWithScope(modeServer(root, llm, { replace: replacements }), scope)
    return { scope, context }
  })
  const state = { server: yield* start() }
  yield* Effect.addFinalizer(() => Scope.close(state.server.scope, Exit.void))

  const sessions = () => Context.get(state.server.context, Session.Service)
  /** Runs `effect` in the Location of `sessionID`, on the server running now. */
  const inSession = <A, E, R>(sessionID: Session.ID, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const info = yield* sessions().get(sessionID).pipe(Effect.orDie)
      return yield* Context.get(state.server.context, Instance.Service)
        .provide(info)(effect)
        .pipe(Effect.provide(state.server.context))
    })
  const created = yield* sessions().create({
    location: Location.Ref.make({ directory: AbsolutePath.make(repo) }),
    // A title, so that no title request reaches the scripted model.
    title: "permissions-6-p2",
    agent: Agent.ID.make("build"),
  })
  const sessionID = created.id

  /** Every question pending in the Location of `sessionID`, its subagents' included. */
  const pending = (sessionID: Session.ID) =>
    inSession(
      sessionID,
      Permission.Service.use((permission) => permission.list()),
    )

  /**
   * Admits a prompt to `id` and waits until it is idle again. Each question asked meanwhile is recorded and answered with
   * `answer`: "once" by default, so that the scripted run goes on the same way whether it asks or not; a turned-down
   * question ends the run. The questions are returned.
   */
  const run = (text: string, id: Session.ID = sessionID, answer: "once" | "reject" = "once") =>
    Effect.gen(function* () {
      const asked: PermissionSchema.Request[] = []
      yield* sessions().prompt({ sessionID: id, text })
      const idle = yield* sessions().wait(id).pipe(Effect.forkChild)
      while (idle.pollUnsafe() === undefined) {
        for (const request of yield* pending(id)) {
          asked.push(request)
          yield* inSession(
            id,
            Permission.Service.use((permission) => permission.reply({ requestID: request.id, reply: answer })),
          ).pipe(Effect.ignore)
        }
        yield* Effect.sleep("10 millis")
      }
      yield* Fiber.join(idle).pipe(Effect.timeout("60 seconds"))
      return asked
    })

  return {
    root,
    repo,
    home,
    config,
    working,
    outside,
    llm,
    sessionID,
    sessions,
    inSession,
    pending,
    run,
    /** Every model request the runner made, in order. */
    requests: llm.requests(),
    /** Scripts the model's next answers, in order. */
    push: llm.push,
    /** `WorkingDirectories.set` on `id`, in its Location. */
    set: (id: Session.ID, directories: ReadonlyArray<string>) => inSession(id, setDirectories(id, directories)),
    /** Waits until a question is pending in the Location of `id`, and returns them all. */
    questions: (id: Session.ID = sessionID) =>
      pending(id).pipe(
        Effect.repeat({ until: (requests) => requests.length > 0, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("30 seconds"),
      ),
    /** Answers a pending question. */
    reply: (id: Session.ID, requestID: Permission.ID, reply: "once" | "reject") =>
      inSession(
        id,
        Permission.Service.use((permission) => permission.reply({ requestID, reply })),
      ),
    /** The data of each durable event of `type` that `id` recorded, in order. */
    events: (id: Session.ID, type: string) =>
      Effect.gen(function* () {
        const { db } = Context.get(state.server.context, Database.Service)
        const rows = yield* db
          .select({ data: EventTable.data })
          .from(EventTable)
          .where(and(eq(EventTable.aggregate_id, id), eq(EventTable.type, type)))
          .orderBy(asc(EventTable.seq))
          .all()
          .pipe(Effect.orDie)
        return rows.map((row) => row.data)
      }),
    /** Records the answer of every `permission.replied` the Location of `sessionID` publishes from now on. */
    replies: Effect.fn("replies")(function* () {
      const replied: Array<{ readonly requestID: string; readonly reply: string }> = []
      const bus = Context.get(state.server.context, Bus.Service)
      const unsubscribe = yield* inSession(
        sessionID,
        bus.listen((event) =>
          event.type === Permission.Event.Replied.type
            ? Effect.sync(() => void replied.push(event.data as { requestID: string; reply: string }))
            : Effect.void,
        ),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      return replied
    }),
    /** Closes the server and starts another over the same database and files. */
    restart: Effect.gen(function* () {
      yield* Scope.close(state.server.scope, Exit.void)
      state.server = yield* start()
    }),
    /**
     * Holds the next call of `tool` that a session other than `except` makes, before it runs, until `release` is
     * completed; `entered` completes when the call is held. Registered in the Location of `sessionID`.
     */
    holdTool: Effect.fn("holdTool")(function* (tool: string, except: Session.ID) {
      const entered = yield* Deferred.make<Session.ID>()
      const release = yield* Deferred.make<void>()
      const armed = { once: true }
      yield* inSession(
        sessionID,
        PluginHooks.Service.use((hooks) =>
          hooks.register("tool", "execute.before", (event) =>
            Effect.gen(function* () {
              if (event.tool !== tool || event.sessionID === except || !armed.once) return
              armed.once = false
              yield* Deferred.succeed(entered, event.sessionID)
              yield* Deferred.await(release)
            }),
          ),
        ),
      )
      return { entered, release }
    }),
  }
})

export type Family = Effect.Success<ReturnType<typeof family>>

/** A model answer that calls these tools at once. */
export const calls = (
  ...items: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: unknown }>
) => TestLLM.toolCalls(...items.map((item) => LLMEvent.toolCall(item)))

/** A model answer that ends the step with text. */
export const done = (id = "done") => TestLLM.text("Done.", id)

/** A model answer that reads `file`. */
export const read = (id: string, file: string) => calls({ id, name: "Read", input: { file_path: file } })

/** A model answer that starts a foreground subagent with `prompt`. */
export const spawn = (id: string, prompt: string) =>
  calls({ id, name: "Agent", input: { agent: "explore", description: "Read a file", prompt } })

/** The folders a question asked about, as its resources name them, with forward slashes. */
export const askedFolders = (requests: ReadonlyArray<PermissionSchema.Request>) =>
  requests.filter((request) => request.action === "external_directory").flatMap((request) => request.resources)

/** A path with forward slashes, as a rule names it. */
export const slashed = (place: string) => place.replaceAll("\\", "/")
