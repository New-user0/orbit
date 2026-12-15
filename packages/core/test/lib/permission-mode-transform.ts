import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Fiber, Schedule } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { Form } from "@orbit/core/form"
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

/** An assertion with the traits a tool hands Permission. */
export type TraitInput = Permission.AssertInput

/** An edit tool's traits: not read-only, needs nobody, not MCP. */
export const editTraits: Permission.Traits = { readOnly: false, requiresUserInteraction: false, mcp: false }

/** A rule marked as the default posture (permissions-8a's mark), which a mode may lift. */
export const postureRule = (rule: Permission.Rule): Permission.Rule => Agent.postureRule(rule)

/** Whether `rule` carries the posture mark. */
export const isPostureRule = (rule: Permission.Rule) => Agent.isPostureRule(rule)

/** A permission mode, as a root session selects it. */
export type Mode = Permission.Request["mode"] & {}

/** The mode a question was asked in, as the server put it on the request. */
export const modeOf = (request: Permission.Request) => request.mode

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

/**
 * Waits until the session's Location knows each agent. The built-in agents arrive once their plugin starts, and until
 * then a check made as one of them reads the rules of an agent that is missing, which refuse everything.
 */
export const agentsKnown = (sessionID: Session.ID, names: ReadonlyArray<string>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* until(
        Effect.forEach(names, (name) => agents.resolve(name)).pipe(
          Effect.map((found) => found.every((agent) => agent !== undefined)),
        ),
      )
    }),
  )

// Calls through the real tools.

/**
 * How one call ended: it ran, it was refused (with the refusal's text), it put a permission question to the person, or
 * it put a form of its own to the person (AskUserQuestion's questions, ExitPlanMode's plan, WebSearch's consent).
 */
export type Outcome =
  | { readonly kind: "ran"; readonly execution: ToolExecution }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "asked"; readonly request: Permission.Request }
  | { readonly kind: "formed"; readonly title: string }

/**
 * Runs one call of a tool as `agent` in the session, through the registry as the runner does, and reports how it ended.
 * A call that asks, or shows a form, is stopped once its question or form is pending, which closes it for clients.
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
      const forms = yield* Form.Service
      const before = new Set((yield* permission.forSession(sessionID)).map((request) => request.id))
      const formsBefore = new Set((yield* forms.list({ sessionID })).map((form) => form.id))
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
          const formed = (yield* forms.list({ sessionID })).find((form) => !formsBefore.has(form.id))
          if (formed) {
            yield* Fiber.interrupt(fiber)
            return { kind: "formed", title: formed.title } as const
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
