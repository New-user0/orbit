import fs from "fs/promises"
import path from "path"
import { Context, Effect, Exit, Layer, Schedule, Scope } from "effect"
import { LLMEvent, type LLMRequest } from "@orbit/ai"
import { TestLLM } from "@orbit/ai/testing"
import type { Permission as PermissionSchema } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { Tool } from "@orbit/core/tool"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { modeServer } from "../fixture/mode-server"
import { tmpdirScoped } from "../fixture/tmpdir"
import { createSession } from "../fixture/untrusted-session"

// permissions-3-p2 (§4.0): the runner entry point. A prompt is admitted through `Session.prompt`, the real
// `SessionRunner` runs it over the real tool registry, `Permission`, config loader and managed settings files, and a
// scripted model (`TestLLM`) makes the tool calls. What a step offered is read from the model request the runner made.

export interface Setup {
  /** The person's own `orbit.json`, in the global config folder. */
  readonly user?: Record<string, unknown>
  /** The repository's `orbit.json`. */
  readonly project?: Record<string, unknown>
  /** The organization's `managed-settings.json`. */
  readonly managed?: Record<string, unknown>
  /** More files to write, by path relative to the root (`repo/...`, `home/...`), as text or bytes. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>
  /** Links to make, by path relative to the root, each to a target relative to the root. */
  readonly links?: Readonly<Record<string, string>>
  /** The session's own rules. */
  readonly permissions?: PermissionSchema.Ruleset
  /** The session's agent (`build` when not given). */
  readonly agent?: string
  /** The folder the session starts in, relative to the root or absolute (`repo` when not given). */
  readonly directory?: string
  /** Orbit's temporary folder, relative to the root (the system's when not given). */
  readonly tmp?: string
  /** The home folder, relative to the root (`home` when not given). */
  readonly home?: string
  /** The global config folder, relative to the root (`config` when not given). */
  readonly config?: string
  /** Watch the managed folder with the test watcher, so a test can tell the server a managed file changed. */
  readonly watch?: boolean
  /** More replacements, for the server's services and for each Location's. */
  readonly replace?: LayerNode.Replacements
  /** The session may select bypass (`select`). */
  readonly allowBypass?: boolean
}

/** One server over a new repository, with one top-level session in it. */
export const runner = Effect.fn("runner")(function* (setup: Setup = {}) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  const home = path.join(root, setup.home ?? "home")
  const config = path.join(root, setup.config ?? "config")
  const managed = path.join(root, "managed", "managed-settings.json")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.dirname(managed), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    for (const [file, text] of Object.entries(setup.files ?? {})) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
    // A link to a folder is a junction on Windows, which needs no privilege.
    for (const [file, target] of Object.entries(setup.links ?? {})) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      const to = path.join(root, target)
      const directory = await fs.stat(to).then(
        (stat) => stat.isDirectory(),
        () => false,
      )
      await fs.symlink(to, path.join(root, file), directory && process.platform === "win32" ? "junction" : undefined)
    }
    await fs.mkdir(config, { recursive: true })
    await fs.writeFile(path.join(config, "orbit.json"), JSON.stringify(setup.user ?? {}))
    if (setup.project) await fs.writeFile(path.join(repo, "orbit.json"), JSON.stringify(setup.project))
    if (setup.managed) await fs.writeFile(managed, JSON.stringify(setup.managed))
  })
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
  // The server's own managed settings service, the one `Permission` is fed by, kept for a test that subscribes to it. It
  // is built as the server builds it, over the root's managed folder.
  let managedSettings: ManagedSettings.Interface | undefined
  const managedNode = makeGlobalNode({
    service: ManagedSettings.Service,
    layer: ManagedSettings.layer({ directory: path.dirname(managed) }).pipe(
      Layer.tap((built) =>
        Effect.sync(() => {
          managedSettings = Context.get(built, ManagedSettings.Service)
        }),
      ),
    ),
    deps: [FSUtil.node, Watcher.node, ManagedPolicy.node, Global.node],
  })
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const context = yield* Layer.buildWithScope(
    Layer.mergeAll(
      modeServer(root, llm, {
        replace: [
          Global.node.replace(
            Global.layerWith({
              home,
              config,
              data: path.join(root, "data"),
              state: path.join(root, "state"),
              cache: path.join(root, "cache"),
              ...(setup.tmp === undefined ? {} : { tmp: path.join(root, setup.tmp) }),
            }),
          ),
          ...(setup.watch ? [Watcher.node.replace(Watcher.testLayer)] : []),
          ManagedSettings.node.replace(managedNode),
          ...(setup.replace ?? []),
        ],
      }),
      // The same test watcher the managed settings watch through when `watch` is set (layers are shared by identity).
      Watcher.testLayer,
    ),
    scope,
  )
  const sessions = Context.get(context, Session.Service)
  const directory = AbsolutePath.make(path.resolve(root, setup.directory ?? "repo"))
  // In a folder that is not trusted, such as a home folder, the session is one an earlier release left there.
  const created = yield* createSession({
    location: Location.Ref.make({ directory }),
    // A title, so that no title request reaches the scripted model.
    title: "permissions-3-p2",
    agent: Agent.ID.make(setup.agent ?? "build"),
    ...(setup.permissions === undefined ? {} : { permissions: [...setup.permissions] }),
    ...(setup.allowBypass ? { allowBypass: true } : {}),
  }).pipe(Effect.provide(Layer.succeedContext(context)))
  const sessionID = created.id
  const inLocation = Context.get(context, Instance.Service).provide(created)
  // The Location at `folder`, as a request that names the folder is served from it (`LocationServiceMap`).
  const inFolder =
    (folder: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(
          Context.get(context, LocationServiceMap.Service).get(Location.Ref.make({ directory: AbsolutePath.make(folder) })),
        ),
      )
  const permission = yield* inLocation(Permission.Service.use(Effect.succeed))
  if (managedSettings === undefined) return yield* Effect.die(new Error("the server did not read its managed settings"))
  const managedService = managedSettings

  /** Admits a prompt and waits until the session is idle again. */
  const prompt = (text: string) =>
    Effect.gen(function* () {
      yield* sessions.prompt({ sessionID, text })
      yield* sessions.wait(sessionID).pipe(Effect.timeout("60 seconds"))
    })

  return {
    root,
    repo,
    home,
    config,
    managed,
    llm,
    sessions,
    sessionID,
    directory,
    inLocation,
    permission,
    /** Selects the session's permission mode, as a client does. */
    select: (mode: PermissionSchema.Mode) =>
      inLocation(PermissionMode.Service.use((modes) => modes.select({ sessionID, mode, source: "api" }))),
    /**
     * Trusts the project of the Location at `folder`, as the Location trust route (`POST /api/location/trust`) and
     * `orb trust <folder>` do: through that Location's own `ProjectTrust`, which publishes the decision to every Location.
     */
    trustFolder: (folder: string, persist = true) =>
      inFolder(folder)(ProjectTrust.Service.use((trust) => trust.grant({ persist, via: "test" }))),
    /** Runs an effect in the Location at `folder`, as a request that names the folder is served (`LocationServiceMap`). */
    inFolder,
    /** The server's managed layer, which `Permission` reads the managed rules from. */
    policy: Context.get(context, ManagedPolicy.Service),
    /** The server's database, for a test that reads the rows a question left behind. */
    database: Context.get(context, Database.Service),
    /** The server's trust store, for a test that grants a folder without opening a Location there. */
    workspaceTrust: Context.get(context, WorkspaceTrust.Service),
    /** The server's managed settings files, as it last read them, and the snapshot after each reload. */
    managedSettings: managedService,
    /** The test watcher, which tells the server a file changed when `watch` is set. */
    watcher: Context.get(context, Watcher.Test),
    prompt,
    /** Every model request the runner made, in order. */
    requests: llm.requests(),
    /** Scripts the model's next answers, in order. */
    push: llm.push,
    /**
     * Rewrites the managed settings file and tells the server, as the managed folder's watch does: what the server holds
     * is read first, then the file is written and the watch told. Returns the wait for the server to hold the new rules,
     * which reads what it holds until that changed, so a change that landed before the wait began is not missed. Needs
     * `watch`.
     */
    fireManaged: (body: Record<string, unknown>) =>
      Effect.gen(function* () {
        const policy = Context.get(context, ManagedPolicy.Service)
        const watcher = Context.get(context, Watcher.Test)
        const held = () => JSON.stringify([policy.current().rules, policy.current().agentRules])
        const before = held()
        yield* Effect.promise(() => fs.writeFile(managed, JSON.stringify(body)))
        yield* watcher.emit({ type: "update", path: managed })
        return Effect.sync(held).pipe(
          Effect.repeat({ until: (now) => now !== before, schedule: Schedule.spaced("5 millis") }),
          Effect.timeout("10 seconds"),
          Effect.asVoid,
        )
      }),
    /**
     * Waits until the registry holds each tool named, as often as it is named: an MCP server's tools arrive once it has
     * started, under their own names (`lookup`) in the server's namespace.
     */
    registered: (...names: ReadonlyArray<string>) =>
      inLocation(
        Tool.Service.use((registry) =>
          registry.list().pipe(
            Effect.map((tools) =>
              names.every(
                (name) =>
                  tools.filter((tool) => tool.name === name).length >= names.filter((item) => item === name).length,
              ),
            ),
            Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("10 millis") }),
            Effect.timeout("30 seconds"),
            Effect.asVoid,
          ),
        ),
      ),
    /**
     * Has the session's Location read its config again, as a change of a config file makes it, and waits until the
     * session's agent holds every rule of the person's document (the config plugin writes them into the agent).
     */
    reloadConfig: Effect.gen(function* () {
      const loaded = yield* inLocation(Config.Service.use(Effect.succeed))
      if (loaded.reload === undefined) return yield* Effect.die(new Error("the Location's config cannot reload"))
      yield* loaded.reload()
      const wanted: PermissionSchema.Ruleset =
        (yield* Effect.promise(() => Bun.file(path.join(config, "orbit.json")).json())).permissions ?? []
      yield* inLocation(
        Agent.Service.use((agents) =>
          agents.resolve(setup.agent ?? "build").pipe(
            Effect.map((agent) =>
              wanted.every((item) =>
                (agent?.permissions ?? []).some(
                  (held) =>
                    held.action === item.action && held.resource === item.resource && held.effect === item.effect,
                ),
              ),
            ),
            Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
            Effect.timeout("30 seconds"),
          ),
        ),
      )
    }),
    /** Waits until a question is pending for the session, and returns it. */
    asked: questions(1).pipe(Effect.map((requests) => requests[0]!)),
    questions,
  }

  /** Waits until `count` questions are pending for the session, and returns them. */
  function questions(count: number) {
    return permission
      .forSession(sessionID)
      .pipe(
        Effect.repeat({ until: (requests) => requests.length >= count, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("30 seconds"),
      )
  }
})

export type Runner = Effect.Success<ReturnType<typeof runner>>

/** A model answer that calls these tools at once. */
export const calls = (
  ...items: ReadonlyArray<{ readonly id: string; readonly name: string; readonly input: unknown }>
) => TestLLM.toolCalls(...items.map((item) => LLMEvent.toolCall(item)))

/** A model answer that ends the step with text. */
export const done = (id = "done") => TestLLM.text("Done.", id)

/** The names of the tools a model request offered. */
export const toolNames = (request: LLMRequest | undefined) => (request?.tools ?? []).map((tool) => tool.name).toSorted()

/** Everything a model request carried as text: its system prompt, its messages and its tools. */
export const requestText = (request: LLMRequest | undefined) =>
  JSON.stringify({ system: request?.system, messages: request?.messages, tools: request?.tools })

/** The text of the result of the tool call `id` that a model request carried, or undefined when it carried none. */
export const resultOf = (request: LLMRequest | undefined, id: string) => {
  const part = (request?.messages ?? [])
    .flatMap((message) => message.content)
    .find((item) => item.type === "tool-result" && item.id === id)
  if (part === undefined || part.type !== "tool-result") return undefined
  const value: unknown = part.result.value
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return JSON.stringify(value)
  return value
    .map((item: unknown) =>
      typeof item === "object" && item !== null && "text" in item ? String(item.text) : JSON.stringify(item),
    )
    .join("\n")
}

/** A rule as the tests write it. */
export const rule = (action: string, resource: string, effect: PermissionSchema.Effect): PermissionSchema.Rule => ({
  action,
  resource,
  effect,
})

/** A path with forward slashes, as a rule names it. */
export const slashed = (place: string) => place.replaceAll("\\", "/")
