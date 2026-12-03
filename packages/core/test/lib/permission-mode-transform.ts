import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Fiber, Schedule } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionStore } from "@orbit/core/session/store"
import { Tool } from "@orbit/core/tool"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { executeTool, type ToolExecution } from "./tool"

// permissions-7-p1 adds `Agent.postureRule` and `Agent.isPostureRule`, `Permission.AssertInput.traits` and
// `Permission.Request.mode`. Until then these views type what the tests use, so that the package typechecks on the test
// branch while every test still fails there for want of the behaviour. The builder replaces them with direct calls and
// plain fields, and deletes the views (keep the stack and the helpers below them).

/** What `AssertInput.traits` carries: the resolved traits of the calling tool, and whether it is an MCP tool. */
export interface Traits {
  readonly readOnly: boolean
  readonly requiresUserInteraction: boolean
  readonly mcp: boolean
}

/** An assertion with the traits a tool hands Permission. */
export type TraitInput = Permission.AssertInput & { readonly traits?: Traits }

/** An edit tool's traits: not read-only, needs nobody, not MCP. */
export const editTraits: Traits = { readOnly: false, requiresUserInteraction: false, mcp: false }

const marks = Agent as unknown as {
  readonly postureRule?: <A extends object>(rule: A) => A
  readonly isPostureRule?: (rule: object) => boolean
}

/**
 * A rule marked as the default posture (permissions-8a's mark). On the base the mark does not exist and the rule stays
 * unmarked, which makes it a rule someone wrote: no mode lifts it, so every row that expects a lift fails there.
 */
export const postureRule = (rule: Permission.Rule): Permission.Rule => marks.postureRule?.(rule) ?? rule

/** Whether `rule` carries the posture mark; false on the base, where nothing can. */
export const isPostureRule = (rule: Permission.Rule) => marks.isPostureRule?.(rule) ?? false

/** A permission mode, as a root session selects it. */
export type Mode = Parameters<PermissionMode.Interface["select"]>[0]["mode"]

/** The mode a question was asked in, as the server put it on the request. */
export const modeOf = (request: Permission.Request) => (request as Permission.Request & { readonly mode?: Mode }).mode

// The stack.

export const build = Agent.ID.make("build")

export interface Setup {
  /** What the repository's `orbit.json` says. */
  readonly config?: Record<string, unknown>
  /** What the organization's managed settings file says. */
  readonly managed?: Record<string, unknown>
  /** Folders to create next to the repository, by name. */
  readonly beside?: ReadonlyArray<string>
}

/**
 * A real repository with its config and the managed settings folder, and the server over them: the real Session, the
 * real Location services (Permission, PermissionMode, the tools, the plugins) and the real managed settings files. No
 * model runs, and nothing watches files.
 */
export const project = Effect.fn("project")(function* (setup: Setup = {}) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"))
    if (setup.managed)
      await fs.writeFile(path.join(root, "managed", "managed-settings.json"), JSON.stringify(setup.managed))
    if (setup.config) await fs.writeFile(path.join(repo, "orbit.json"), JSON.stringify(setup.config))
    for (const folder of setup.beside ?? []) await fs.mkdir(path.join(root, folder), { recursive: true })
  })
  const stack = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      ManagedSettings.node,
      ManagedPolicy.node,
      Instance.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          config: path.join(root, "config"),
          data: path.join(root, "data"),
          state: path.join(root, "state"),
          cache: path.join(root, "cache"),
        }),
      ),
      ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
    ],
  )
  return { root, repo, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/** Runs `effect` with the services of the session's own Location. */
export const inSession = <A, E, R>(sessionID: Session.ID, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const instances = yield* Instance.Service
    return yield* instances.provide(yield* sessions.get(sessionID))(effect)
  })

/** Selects the mode of a root session through its Location's mode service, as every door does. */
export const select = (sessionID: Session.ID, mode: Mode) =>
  inSession(
    sessionID,
    PermissionMode.Service.use((modes) => modes.select({ sessionID, mode, source: "api" })),
  )

/**
 * Gives agents of the session's Location exactly these rules for as long as the calling scope is open. A rule object is
 * kept as given, so a mark on it holds.
 */
export const agentRules = (sessionID: Session.ID, agents: Readonly<Record<string, Permission.Ruleset>>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const service = yield* Agent.Service
      yield* service.transform((editor) => {
        for (const [id, rules] of Object.entries(agents))
          editor.update(Agent.ID.make(id), (agent) => {
            agent.permissions = [...rules]
          })
      })
    }),
  )

/** Reads again every 5 ms until `check` holds; the test's own timeout bounds the wait. */
export const until = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  check.pipe(Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("5 millis") }), Effect.asVoid)

// Calls through the real tools.

/** How one call ended: it ran, it was refused (with the refusal's text), or it put a question to the person. */
export type Outcome =
  | { readonly kind: "ran"; readonly execution: ToolExecution }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "asked"; readonly request: Permission.Request }

/**
 * Runs one call of a tool as `agent` in the session, through the registry as the runner does, and reports how it ended.
 * A call that asks is stopped once its question is pending, which closes the question for clients.
 */
export const callTool = (
  sessionID: Session.ID,
  agent: Agent.ID,
  name: string,
  input: unknown,
  id = `call_${name}_${Math.random().toString(36).slice(2)}`,
) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      const permission = yield* Permission.Service
      const before = new Set((yield* permission.forSession(sessionID)).map((request) => request.id))
      const fiber = yield* executeTool(registry, {
        agent,
        messageID: SessionMessage.ID.make("msg_mode_transform"),
        sessionID,
        call: { type: "tool-call" as const, id, name, input },
      }).pipe(Effect.forkChild)
      const drive = (): Effect.Effect<Outcome> =>
        Effect.gen(function* () {
          const done = fiber.pollUnsafe()
          if (done) {
            if (Exit.isFailure(done)) return yield* Effect.die(new Error(`${name} died: ${String(done.cause)}`))
            const execution = done.value
            if (execution.status === "completed") return { kind: "ran", execution } as const
            return { kind: "refused", message: execution.error?.message ?? "" } as const
          }
          const asked = (yield* permission.forSession(sessionID)).find((request) => !before.has(request.id))
          if (asked) {
            yield* Fiber.interrupt(fiber)
            return { kind: "asked", request: asked } as const
          }
          yield* Effect.sleep("2 millis")
          return yield* drive()
        })
      return yield* drive()
    }),
  )

/** The outcome's kind, the one word a table compares. */
export const kind = (outcome: Outcome) => outcome.kind

/** The text Orbit refuses with in don't-ask mode names the mode, so the model can tell why. */
export const DONT_ASK = /don'?t[- ]ask/i
