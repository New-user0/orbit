export * as Agent from "./agent.js"

import path from "path"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import type { EditableAgent } from "@orbit/plugin/effect/agent"
import { Array, Context, Effect, Layer } from "effect"
import { Agent } from "@orbit/schema/agent"
import { Permission } from "@orbit/schema/permission"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Bus } from "./bus.js"
import { SessionFolder } from "./session/folder.js"
import { State } from "./state.js"

const SHELL_OUTPUT_GLOB = (data: string) => path.join(data, "shell", "*", "*")

export const ID = Agent.ID
export type ID = typeof ID.Type
export const Name = Agent.Name
export type Name = Agent.Name
export const defaultID = ID.make("build")

export const Color = Agent.Color

export const Info = Agent.Info
export type Info = Agent.Info

export { Event } from "@orbit/schema/agent"

/**
 * The folders of Orbit's own that every agent may reach outside the project without a question: shell and tool output,
 * the temporary folder and the global config folder. They never decide a place that a link in a project that is not
 * trusted leads out to (`Permission.AssertInput.escaped`): only the person's own rules and approvals do, so that a link
 * the repository ships into the global config folder is asked about.
 *
 * Each rule is marked where it is made (`isOwnFolder`), in its origin, not recognised by its value, so a rule of the
 * person's with the very same value is the person's. A copy of the rule keeps the mark; a rule that comes in from outside
 * the server never has it, since every door that reads rules drops the origin they bring. Each is held to its folder in
 * both spellings (`heldFolders`).
 */
export const folders = (
  global: Pick<Global.Interface, "data" | "tmp" | "config">,
  real: Pick<Global.Interface, "data" | "tmp" | "config"> = global,
): Info["permissions"] => {
  const allow = (resource: string) => ({ action: "external_directory", resource, effect: "allow" as const })
  const data = places(global.data, real.data)
  const toolOutputs = data.map((data) => path.join(data, "tool-output"))
  const shellOutputs = data.map((data) => path.join(data, "shell"))
  const tmp = places(global.tmp, real.tmp)
  const config = places(global.config, real.config)
  return [
    ...data.flatMap((data, index) => [
      marked(allow(SHELL_OUTPUT_GLOB(data)), "own-folder", shellOutputs),
      // Names every session's saved results until `narrowToolOutput` cuts it to the folder of the session that asks.
      marked(allow(path.join(toolOutputs[index]!, "*")), "tool-output", toolOutputs),
    ]),
    ...tmp.map((folder) => marked(allow(path.join(folder, "*")), "own-folder", tmp)),
    ...config.map((folder) => marked(allow(path.join(folder, "*")), "own-folder", config)),
  ]
}

type Mark = NonNullable<Permission.Origin["mark"]>

// `rule` with `mark` in its origin, and the folders the mark holds it to. A rule that has no origin is Orbit's own.
const marked = (rule: Permission.Rule, mark: Mark, folders?: readonly string[]): Permission.Rule => ({
  ...rule,
  origin: {
    source: rule.origin?.source ?? "builtin",
    mark,
    ...(folders === undefined ? {} : { folders: [...folders] }),
  },
})

// The marks of Orbit's own allows for its folders, which never decide a place a link leads out to.
const OWN: ReadonlyArray<Mark> = ["own-folder", "scratchpad", "tool-output", "memory", "working"]
export const isOwnFolder = (rule: Permission.Rule) => rule.origin?.mark !== undefined && OWN.includes(rule.origin.mark)

/**
 * Holds `rule`, an allow Orbit writes for a folder that is not one of its own (Plan's folder), to `folders`: a copy of
 * the rule with the mark in its origin (see `heldFolders`).
 */
export const held = (rule: Permission.Rule, folders: readonly string[]) => marked(rule, "plan-folder", folders)

/**
 * The folders that `rule` may decide a place in, when Orbit wrote it for a folder. Such an allow is a wildcard,
 * `<folder>/*`, and a wildcard reads a `\` as a separator, so outside Windows it would also match `<folder>\x`, a folder
 * beside the folder; and a link inside the folder can lead out of it. `Permission` therefore lets the allow decide a place
 * only when the place, and every place it leads to, is in one of these folders (class 4). Every allow Orbit writes for a
 * folder has them in its origin, except the memory and working-directory allows as written, which name a folder that
 * holds nothing until they are placed (`placeMemory`, `placeWorkingDirectories`) and are held to that folder.
 */
export const heldFolders = (rule: Permission.Rule) =>
  rule.origin?.folders ??
  (rule.origin?.mark === "memory" || rule.origin?.mark === "working" ? [path.dirname(rule.resource)] : undefined)

// A folder reached through a link is decided by where it really leads, so each allow is also written for the real path.
const places = (spelled: string, leads: string) => (spelled === leads ? [spelled] : [spelled, leads])

/** The folder under the temporary folder that holds the scratchpads, one per session lineage (`SessionScratchpad`). */
export const scratchpadRoot = (tmp: string) => path.join(tmp, "sessions")

/**
 * The first folder on the way to the scratchpads that is not this user's own (`Global.ownFolder`): the temporary folder,
 * then the folder of sessions under it. A link at either counts against it and is not followed (class 4). Undefined
 * when both are this user's folders, or when one is not there, which leaves nothing under it to use or remove. It is the
 * one check for every use of the folder: the allows below, the scratchpad's instruction, making and removing a
 * scratchpad, and retention.
 */
export const foreignFolder = async (tmp: string) => {
  for (const folder of [tmp, scratchpadRoot(tmp)]) {
    const own = await Global.ownFolder(folder)
    if (own === undefined) return undefined
    if (!own) return folder
  }
  return undefined
}

/**
 * The allow that lets an agent edit in its session's scratchpad without a question, written for each spelling of the
 * temporary folder. It sits next to the allows of `folders`, before the rules of the person, so a deny of theirs still
 * wins. As written it names every session's scratchpad, and it holds every spelling of the folder above them (the same
 * kind of rule as the saved tool results' allow); `narrowScratchpad` cuts it to the folder of the session that asks.
 */
export const scratchpad = (
  global: Pick<Global.Interface, "tmp">,
  real: Pick<Global.Interface, "tmp"> = global,
): Info["permissions"] => {
  const roots = places(global.tmp, real.tmp).map(scratchpadRoot)
  return roots.map((root) =>
    marked({ action: "Edit", resource: path.join(root, "*"), effect: "allow" as const }, "scratchpad", roots),
  )
}

/**
 * `rules` as they apply to the session whose scratchpad folder is `key`: each allow that `scratchpad` made names only
 * that folder, and a session with no scratchpad (`key` is undefined) has none. The order of the rules is kept, so a
 * later rule of the person's still wins. The cut allow is Orbit's own, as the one it came from is.
 */
export const narrowScratchpad = (rules: Info["permissions"], key: string | undefined) =>
  narrow("scratchpad", rules, key)

/**
 * `rules` as they apply to the session `sessionID`: the tool-output allow of `folders` names only the folder of that
 * session's own saved results. A subagent, a parent and a fork each have their own, so reading another's asks. A session
 * whose ID cannot name a folder has none (class 5).
 */
export const narrowToolOutput = (rules: Info["permissions"], sessionID: string) =>
  narrow("tool-output", rules, SessionFolder.KEY.test(sessionID) ? sessionID : undefined)

// The allow as written names `<root>/*`, and its folders are every spelling of that root. The cut allow is held to the
// folder of the one session it is for, as it is spelled and as it really is.
const narrow = (kind: "scratchpad" | "tool-output", rules: Info["permissions"], key: string | undefined) =>
  rules.flatMap((rule) => {
    if (rule.origin?.mark !== kind) return [rule]
    if (key === undefined) return []
    const root = path.dirname(rule.resource)
    return [
      marked(
        { ...rule, resource: path.join(root, key, "*") },
        "own-folder",
        (rule.origin.folders ?? [root]).map((folder) => path.join(folder, key)),
      ),
    ]
  })

/**
 * The allow of Orbit's own for the project's memory folder, which the file tools reach without a question. As written it
 * names the folder that holds every project's memory and decides nothing: `Permission` puts the folder of its Location in
 * its place (`placeMemory`), since `memory.directory` can move it. It is an `external_directory` allow like the ones of
 * `folders`, so an agent that keeps those after a deny of everything, as Explore does, keeps this one too.
 */
export const memory = (global: Pick<Global.Interface, "data">): Info["permissions"] => [
  marked({ action: "external_directory", resource: path.join(global.data, "memory", "*"), effect: "allow" }, "memory"),
]

/**
 * `rules` with each allow that `memory` wrote replaced by allows for each memory folder (the project's, and the roots of
 * agent memory) as it is named and as it really is. The real folder is the only one a call's real place may be in for
 * the allow to decide (`heldFolders`), so a link inside the folder cannot carry the allow out of it. The order of the
 * rules is kept.
 */
export const placeMemory = (rules: Info["permissions"], folders: readonly Placed[]) => place("memory", rules, folders)

/** Whether `placeMemory` made `rule`: the allow for a memory folder, which the file tools use and the shell does not. */
export const isMemoryAllow = (rule: Permission.Rule) =>
  rule.origin?.mark === "memory" && rule.origin.folders !== undefined

/**
 * The allow of Orbit's own for the session's working directories (`additional_directories`), which the file tools and
 * the shell reach without the folder question. As written it names a folder under the data folder that holds nothing and
 * decides nothing: `Permission` puts the working directories in its place (`placeWorkingDirectories`). It sits next to
 * the allows of `folders`, after the default question and before the rules of the person, so a deny or an ask of theirs
 * for a place in a working directory still decides. Being Orbit's own, it never decides a place that a link of an
 * untrusted project leads out to, and an agent that keeps the `external_directory` allows, as Explore does, keeps it.
 */
export const workingDirectories = (global: Pick<Global.Interface, "data">): Info["permissions"] => [
  marked({ action: "external_directory", resource: path.join(global.data, "working", "*"), effect: "allow" }, "working"),
]

/**
 * `rules` with the allow that `workingDirectories` wrote replaced by allows for each working directory as it is named
 * and as it really is. The real folder is the only one a call's real place may be in for the allow to decide
 * (`heldFolders`), so a link inside a working directory that leads out of it is decided by the rules for where it
 * leads (class 4). The order of the rules is kept.
 */
export const placeWorkingDirectories = (rules: Info["permissions"], folders: readonly Placed[]) =>
  place("working", rules, folders)

/** A folder an allow is placed for: as it is named, and where it really is. */
interface Placed {
  readonly folder: string
  readonly real: string
}

// An allow as written has the mark and no folders; each one placed has the folder it is for, so placing twice changes
// nothing.
const place = (mark: "memory" | "working", rules: Info["permissions"], folders: readonly Placed[]) =>
  rules.flatMap((rule) => {
    if (rule.origin?.mark !== mark || rule.origin.folders !== undefined) return [rule]
    return folders.flatMap((folder) =>
      places(folder.folder, folder.real).map((spelling) =>
        marked({ ...rule, resource: path.join(spelling, "*") }, mark, [folder.real]),
      ),
    )
  })

/**
 * A copy of `rule` marked as one that a mode puts on an agent, such as Plan's deny of every edit. The mode decides what
 * the agent's own tools may do; it is not a rule of the person's, so the deny-only probes a shell command makes for the
 * files it names (`Permission.AssertInput.probe`) skip it and the command is asked about as the mode says, and an allow
 * from another list lifts its ask as it lifts the default question.
 */
export const modeRule = (rule: Permission.Rule) => marked(rule, "mode")
export const isModeRule = (rule: Permission.Rule) => rule.origin?.mark === "mode"

/**
 * A copy of `rule` marked as the built-in `external_directory * ask` that `Info.default` gives every agent (and
 * Explore's copy of it). It is the default question for a place outside the project, not a rule the person wrote, so a
 * managed `allow` lifts it as it lifts the fallthrough ask. The person's own `external_directory` ask, a session's, a
 * grant's lead and the built-in `.env` asks stay explicit.
 */
export const defaultAsk = (rule: Permission.Rule) => marked(rule, "default-ask")
export const isDefaultAsk = (rule: Permission.Rule) => rule.origin?.mark === "default-ask"

/**
 * A copy of `rule` marked as one that the default posture gives an agent. Like the default ask, it stands for "nobody
 * decided this", so a permission mode may lift its ask (bypass, and accept-edits inside the working directories) and a
 * plugin hook's allow is not held back by it. A rule of the same value that someone wrote is not marked.
 */
export const postureRule = (rule: Permission.Rule) => marked(rule, "posture")
export const isPostureRule = (rule: Permission.Rule) => rule.origin?.mark === "posture"

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

type Data = {
  agents: Map<ID, EditableAgent>
  default?: ID
}

export type Editor = {
  list: () => readonly Info[]
  get: (id: ID) => Info | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: EditableAgent) => void) => void
  remove: (id: ID) => void
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (id: ID) => Effect.Effect<Info | undefined>
  readonly resolve: (id?: ID | string) => Effect.Effect<Info | undefined>
  readonly select: (id?: ID | string) => Effect.Effect<Selection>
  readonly list: () => Effect.Effect<Info[]>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Agent") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const global = yield* Global.Service
    const fs = yield* FSUtil.Service
    const lead = (folder: string) =>
      fs.resolve(folder).pipe(
        // A folder that is not a link keeps its own spelling, so no second rule is written for it.
        Effect.map((resolved) => (resolved.toLowerCase() === path.resolve(folder).toLowerCase() ? folder : resolved)),
        // Any failure keeps the spelled path: `resolve` dies, not fails, on a link loop at the folder.
        Effect.catchCause(() => Effect.succeed(folder)),
      )
    const real = {
      data: yield* lead(global.data),
      // The temporary folder is taken by its name. `Global` resolves only the shared base above it, so following a link
      // at the folder itself would adopt what another user planted there, and write these allows for its target
      // (class 4).
      tmp: global.tmp,
      config: yield* lead(global.config),
    }
    // Decided once, as the agents' rules are: a temporary folder or folder of sessions that is not this user's own gets
    // neither the allow for the temporary folder nor the scratchpad's, so a file there is asked about like any other
    // place outside the project (class 4). One that cannot be looked at is not this user's own either.
    const own = (yield* Effect.promise(() => foreignFolder(global.tmp).catch(() => global.tmp))) === undefined
    const permissions = [
      ...folders(global, real).filter((rule) => own || rule.resource !== path.join(global.tmp, "*")),
      ...memory(global),
      ...workingDirectories(global),
      ...(own ? scratchpad(global, real) : []),
    ]
    const state = State.create<Data, Editor>({
      name: "agent",
      initial: () => ({ agents: new Map() }),
      editor: (editor) => ({
        list: () => Array.fromIterable(editor.agents.values()) as Info[],
        get: (id) => editor.agents.get(id),
        default: (id) => {
          editor.default = id
        },
        update: (id, fn) => {
          const defaults = Info.default(id)
          const current =
            editor.agents.get(id) ??
            ({
              ...defaults,
              permissions: [
                ...defaults.permissions.map((rule) =>
                  rule.action === "external_directory" && rule.effect === "ask"
                    ? defaultAsk(rule)
                    : { ...rule, origin: { source: "builtin" as const } },
                ),
                ...permissions,
              ],
            } as EditableAgent)
          if (!editor.agents.has(id)) editor.agents.set(id, current)
          fn(current)
          current.id = id
        },
        remove: (id) => {
          editor.agents.delete(id)
        },
      }),
      notify: () => bus.publish(Agent.Event.Updated, {}).pipe(Effect.asVoid),
    })
    const selectable = (agent: Info | undefined) =>
      agent && agent.mode !== "subagent" && !agent.hidden ? agent : undefined
    const selectedDefault = () => {
      const data = state.get()
      const configured = data.default ? selectable(data.agents.get(data.default)) : undefined
      if (configured) return configured
      const build = selectable(data.agents.get(ID.make("build")))
      if (build) return build
      for (const agent of data.agents.values()) {
        const fallback = selectable(agent)
        if (fallback) return fallback
      }
    }

    return Service.of({
      transform: state.transform,
      reload: state.reload,
      get: Effect.fn("Agent.get")(function* (id) {
        return state.get().agents.get(id)
      }),
      resolve: Effect.fnUntraced(function* (id) {
        if (id !== undefined) return state.get().agents.get(ID.make(id))
        return selectedDefault()
      }),
      select: Effect.fn("Agent.select")(function* (id) {
        if (id !== undefined) {
          const selected = ID.make(id)
          return { id: selected, info: state.get().agents.get(selected) }
        }
        const info = selectedDefault()
        return { id: info?.id ?? defaultID, info }
      }),
      list: Effect.fn("Agent.list")(function* () {
        const agents = Array.fromIterable(state.get().agents.values())
        const selected = selectedDefault()
        if (!selected) return agents
        return [selected, ...agents.filter((agent) => agent.id !== selected.id)]
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node, Global.node, FSUtil.node] })
