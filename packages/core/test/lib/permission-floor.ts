import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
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
import { PermissionSaved } from "@orbit/core/permission/saved"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionErrors } from "@orbit/core/session/error"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionStore } from "@orbit/core/session/store"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { inSession, until } from "./permission-mode-transform"

// permissions-3-p1 adds `Permission.Rule.origin` (where a rule came from, with Orbit's marks as data) and
// `Permission.Interface.check` (a decision that asks nobody, with the stage that decided it). Until then these views type
// what the tests use, so that the package typechecks on the test branch while every test still fails there for want of
// the behaviour. The builder replaces them with direct calls and plain fields, and deletes the views (keep the stack and
// the helpers below them).

/** Where a rule came from, as Orbit's own loaders stamp it (permissions-3 2.1). */
export interface Origin {
  readonly source: "builtin" | "agent" | "config" | "managed" | "session" | "saved"
  readonly scope?: string
  readonly document?: string
  readonly syntax?: "legacy" | "native"
  readonly mark?: string
  readonly folders?: ReadonlyArray<string>
}

/** The stage of the evaluation that decided a check (permissions-3 2.3). */
export type Stage = "closed" | "floor" | "policy" | "network" | "managed" | "explicit-ask" | "allow" | "default"

export type Decision = typeof Permission.Effect.Type

/** What `Permission.check` answers: the effect, the stage that decided it and, when a rule decided, that rule. */
export interface CheckResult {
  readonly effect: Decision
  readonly stage: Stage
  readonly rule?: Permission.Rule
}

/** The origin a rule carries, undefined on the base, where no rule carries one. */
export const originOf = (rule: Permission.Rule | undefined) =>
  (rule as (Permission.Rule & { readonly origin?: Origin }) | undefined)?.origin

type CheckView = {
  readonly check?: (input: Permission.AssertInput) => Effect.Effect<CheckResult, SessionErrors.NotFoundError>
}

/** `Permission.check` on the session's Location. On the base it does not exist, and the test fails here saying so. */
export const check = (input: Permission.AssertInput) =>
  inSession(
    input.sessionID,
    Effect.gen(function* () {
      const permission = (yield* Permission.Service) as Permission.Interface & CheckView
      if (permission.check === undefined)
        return yield* Effect.die(new Error("Permission.check does not exist yet (permissions-3-p1)"))
      return yield* permission.check(input)
    }),
  )

/** `check` on a Permission service in hand, for a test that closed it or holds it across sessions. */
export const checkWith = (permission: Permission.Interface, input: Permission.AssertInput) => {
  const view = permission as Permission.Interface & CheckView
  if (view.check === undefined) return Effect.die(new Error("Permission.check does not exist yet (permissions-3-p1)"))
  return view.check(input)
}

// The stack.

export interface Documents {
  /** The person's own `orbit.json`, in the global config folder. */
  readonly user?: Record<string, unknown>
  /** The repository's `orbit.json`. */
  readonly project?: Record<string, unknown>
  /** The repository's `orbit.local.json`, the document after the project's. */
  readonly local?: Record<string, unknown>
  /** The organization's `managed-settings.json`. */
  readonly managed?: Record<string, unknown>
  /** More files to write, by path relative to the root (`repo/...`, `managed/managed-settings.d/...`), as text. */
  readonly files?: Readonly<Record<string, string>>
  /** Folders to make beside the repository. */
  readonly beside?: ReadonlyArray<string>
}

/**
 * A real repository with the person's, the project's, the local and the managed documents, and the server over them: the
 * real Session (with its import), the real Location services (Permission, the tools, the plugins, the config loader) and
 * the real managed settings files. No model runs, and nothing watches files. The core preload trusts every folder, so the
 * repository's documents load; nothing here is about trust.
 */
export const documents = Effect.fn("documents")(function* (setup: Documents = {}) {
  const root = (yield* tmpdirScoped()).path
  const repo = path.join(root, "repo")
  yield* repository(repo)
  const written = {
    user: path.join(root, "config", "orbit.json"),
    project: path.join(repo, "orbit.json"),
    local: path.join(repo, "orbit.local.json"),
    managed: path.join(root, "managed", "managed-settings.json"),
  }
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"), { recursive: true })
    await fs.mkdir(path.join(root, "config"), { recursive: true })
    for (const key of ["user", "project", "local", "managed"] as const) {
      const value = setup[key]
      if (value !== undefined) await fs.writeFile(written[key], JSON.stringify(value))
    }
    for (const [file, text] of Object.entries(setup.files ?? {})) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
    for (const folder of setup.beside ?? []) await fs.mkdir(path.join(root, folder), { recursive: true })
  })
  const stack = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionTransfer.node,
      PermissionSaved.node,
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
  return { root, repo, written, location: Location.Ref.make({ directory: AbsolutePath.make(repo) }), stack }
})

/**
 * Waits until each agent holds each rule given (by action, resource and effect), so the config documents have been
 * applied: the built-in agents exist before the config plugin pushes the documents' rules into them, and a check made in
 * between reads none of them.
 */
export const loaded = (sessionID: Session.ID, agents: ReadonlyArray<string>, rules: ReadonlyArray<Permission.Rule>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const service = yield* Agent.Service
      yield* until(
        Effect.forEach(agents, (id) => service.resolve(id)).pipe(
          Effect.map((found) =>
            found.every(
              (agent) =>
                agent !== undefined &&
                rules.every((wanted) =>
                  agent.permissions.some(
                    (item) =>
                      item.action === wanted.action &&
                      item.resource === wanted.resource &&
                      item.effect === wanted.effect,
                  ),
                ),
            ),
          ),
        ),
      )
    }),
  )

/** A rule as the tests write it. */
export const rule = (action: string, resource: string, effect: Decision): Permission.Rule => ({
  action,
  resource,
  effect,
})

/** `ask` on the session's Location: the effect, and the question it left pending, which is then rejected. */
export const decide = (input: Permission.AssertInput) =>
  inSession(
    input.sessionID,
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const result = yield* permission.ask(input)
      const pending = yield* permission.get(result.id)
      if (pending) yield* permission.reply({ requestID: result.id, reply: "reject" })
      return { effect: result.effect, pending }
    }),
  )

/** Saves an "always" approval for the session's project, as a reply of "always" does. */
export const saveAlways = (sessionID: Session.ID, action: string, resources: ReadonlyArray<string>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const location = yield* Location.Service
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: location.project.id, action, resources: [...resources] })
    }),
  )

/** Registers a plugin's `permission.evaluate` hook on the session's Location for as long as the calling scope is open. */
export const evaluateHook = (sessionID: Session.ID, hook: (event: EvaluateEvent) => Effect.Effect<void>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("permission", "evaluate", hook)
    }),
  )

/** What a plugin's `permission.evaluate` hook is handed, and may change. */
export type EvaluateEvent = PluginHooks.Domains["permission"]["evaluate"]

/** A path with forward slashes, for comparing a path a document or a request names. */
export const slashed = (place: string) => place.replaceAll("\\", "/")

export const build = Agent.ID.make("build")
export const explore = Agent.ID.make("explore")
export const plan = Agent.ID.make("plan")
