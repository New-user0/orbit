export * as PermissionPolicy from "./policy.js"

import { Context, Effect, Layer, type Scope } from "effect"
import type { Document, Entry, Scope as ConfigScope } from "@orbit/schema/config"
import type { Permission } from "@orbit/schema/permission"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { plain } from "@orbit/util/plain"
import type { ManagedPolicy } from "../managed-policy.js"

/**
 * The configuration policies' answer for the checks that run no plugin hook (`Permission.denied` and
 * `Permission.allowed`: the editor field, the file-change reminder, the shell guard's probes). The configuration policy
 * plugin installs its own decision here, the same one its `permission.evaluate` hook applies, so a policy refuses a
 * file there as it refuses the tool, and no other plugin code runs on those paths. It only refuses: nothing here
 * allows what the rules do not (classes 3 and 8).
 */

/** What a check asks about, in the shape the `permission.evaluate` hook is shown it. */
export interface Subject {
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly aliases?: Readonly<Record<string, ReadonlyArray<string>>>
  readonly leads?: Readonly<Record<string, ReadonlyArray<ReadonlyArray<string>>>>
}

/** The message of the statement that refuses `subject`, or undefined when none does. */
export type Refusal = (subject: Subject) => string | undefined

/** The message of the statement that turns `mode` off, or undefined when none does. */
export type ModeRefusal = (mode: Permission.Mode) => string | undefined

export interface Interface {
  /** Installs the policies' decision for as long as the scope is open. */
  readonly install: (refusal: Refusal, modes?: ModeRefusal) => Effect.Effect<void, never, Scope.Scope>
  readonly refuses: Refusal
  /**
   * The installed answer for a mode. `PermissionMode.availability` does not ask it: a new session's mode is decided
   * before its Location's services (the policy plugin among them) have started, so availability ranks the same
   * `statements` with `modeRefusal` itself. The permission.mode policy test asks both and pins that they agree.
   */
  readonly refusesMode: ModeRefusal
}

export class Service extends Context.Service<Service, Interface>()("@orbit/PermissionPolicy") {}

const layer = Layer.sync(Service, () => {
  const state: { installed?: { readonly refusal: Refusal; readonly modes?: ModeRefusal } } = {}
  return Service.of({
    install: (refusal, modes) => {
      const installed = { refusal, modes }
      return Effect.acquireRelease(
        Effect.sync(() => void (state.installed = installed)),
        () => Effect.sync(() => void (state.installed === installed && delete state.installed)),
      )
    },
    refuses: (subject) => state.installed?.refusal(subject),
    refusesMode: (mode) => state.installed?.modes?.(mode),
  })
})

export const node = makeLocationNode({ service: Service, layer, deps: [] })

// Authority from lowest to highest; the last matching statement decides. Files a repository carries rank lowest,
// flags outrank them, the user's own config outranks both, and organization-supplied documents (remote, managed)
// outrank the user.
const rank = { project: 0, local: 1, flag: 2, user: 3, remote: 4, managed: 5 } satisfies Record<ConfigScope, number>

/**
 * Every `experimental.policies` statement in force, lowest authority first, each with who set it. Authored documents are
 * ordered by scope rank; the stable sort keeps the reversed config order inside a scope, so an outer document still
 * outranks an inner one. A document without a scope counts as user. Organization statements from the connected Console
 * follow every authored one and have the final say.
 */
export function statements(entries: ReadonlyArray<Entry>, organization: ManagedPolicy.Current) {
  const by = organization.organization ? `${plain(organization.organization)}'s policy` : "your organization's policy"
  return [
    ...entries
      // A managed document's statements arrive through ManagedPolicy, so ranking it here would count them twice.
      .filter((entry): entry is Document => entry.type === "document" && entry.scope !== "managed")
      .toReversed()
      .toSorted((a, b) => rank[a.scope ?? "user"] - rank[b.scope ?? "user"])
      .flatMap((entry) =>
        (entry.info.experimental?.policies ?? []).map((policy) => ({ ...policy, by: "configuration policy" })),
      ),
    ...organization.statements.map((policy) => ({ ...policy, by })),
  ]
}

/** The modes a `permission.mode` statement can turn off. Every other mode is always available. */
export const switchable: ReadonlyArray<Permission.Mode> = ["bypass", "auto"]

/**
 * Why `mode` is turned off by a `permission.mode` statement, or undefined. A statement names one mode exactly: a pattern,
 * or a mode that cannot be turned off, decides nothing (the configuration policy plugin reports it).
 */
export function modeRefusal(current: ReturnType<typeof statements>, mode: Permission.Mode) {
  if (!switchable.includes(mode)) return undefined
  const policy = current.findLast((policy) => policy.action === "permission.mode" && policy.resource === mode)
  if (policy?.effect !== "deny") return undefined
  return `The ${mode} permission mode is turned off by ${policy.by}`
}
