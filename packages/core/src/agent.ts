export * as Agent from "./agent.js"

import path from "path"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Array, Context, Effect, Layer, Types } from "effect"
import { Agent } from "@orbit/schema/agent"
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
 * Each rule is marked where it is made (`isOwnFolder`), not recognised by its value, so a rule of the person's with the
 * very same value is the person's. The mark is the rule object itself: an agent that takes the object over by reference
 * keeps it, and a copy of the object, a stored rule or a decoded one does not carry it, so such a copy counts as the
 * person's. Each is held to its folder in both spellings (`held`).
 */
export const folders = (
  global: Pick<Global.Interface, "data" | "tmp" | "config">,
  real: Pick<Global.Interface, "data" | "tmp" | "config"> = global,
): Info["permissions"] => {
  const allow = (resource: string, folders: readonly string[]) =>
    own({ action: "external_directory", resource, effect: "allow" as const }, folders)
  const data = places(global.data, real.data)
  const toolOutputs = data.map((data) => path.join(data, "tool-output"))
  const shellOutputs = data.map((data) => path.join(data, "shell"))
  const tmp = places(global.tmp, real.tmp)
  const config = places(global.config, real.config)
  return [
    ...data.flatMap((data, index) => {
      // Names every session's saved results until `narrowToolOutput` cuts it to the folder of the session that asks.
      const output = allow(path.join(toolOutputs[index]!, "*"), toolOutputs)
      perSession.set(output, { kind: "tool-output", root: toolOutputs[index]!, roots: toolOutputs })
      return [allow(SHELL_OUTPUT_GLOB(data), shellOutputs), output]
    }),
    ...tmp.map((folder) => allow(path.join(folder, "*"), tmp)),
    ...config.map((folder) => allow(path.join(folder, "*"), config)),
  ]
}

/**
 * Every allow Orbit writes for a folder, with the folders it is held to. Such an allow is a wildcard, `<folder>/*`, and
 * a wildcard reads a `\` as a separator, so outside Windows it would also match `<folder>\x`, a folder beside the folder;
 * and a link inside the folder can lead out of it. `Permission` therefore lets the allow decide a place only when the
 * place, and every place it leads to, is in one of these folders (class 4). `held` is the only writer, and the allows
 * of Orbit's own are marked only through `own`, which holds them, so no allow of Orbit's for a folder is without them.
 */
const holds = new WeakMap<object, readonly string[]>()

/** Holds `rule`, an allow Orbit writes for a folder, to `folders` (see `holds`) and returns it. */
export const held = <A extends object>(rule: A, folders: readonly string[]) => {
  holds.set(rule, folders)
  return rule
}

/** The folders that `rule` may decide a place in, when Orbit wrote it for a folder (`held`). */
export const heldFolders = (rule: object) => holds.get(rule)

const orbitOwn = new WeakSet<object>()
export const isOwnFolder = (rule: object) => orbitOwn.has(rule)

// Marks an allow of Orbit's own for a folder and holds it to `folders`.
const own = <A extends object>(rule: A, folders: readonly string[]) => {
  orbitOwn.add(held(rule, folders))
  return rule
}

// A folder reached through a link is decided by where it really leads, so each allow is also written for the real path.
const places = (spelled: string, leads: string) => (spelled === leads ? [spelled] : [spelled, leads])

/** The folder under the temporary folder that holds the scratchpads, one per session lineage (`SessionScratchpad`). */
export const scratchpadRoot = (tmp: string) => path.join(tmp, "sessions")

/**
 * The allows written for a folder of every session (the scratchpads, the saved tool results), each with the root it
 * names and the other spelling of that root, when the folder above it is reached through a link. The scratchpad allow is
 * the same kind of rule as Plan's allow for its folder, and both are Orbit's own like `folders`, so they never decide a
 * place that a link leads out to.
 */
const perSession = new WeakMap<
  object,
  { readonly kind: "scratchpad" | "tool-output"; readonly root: string; readonly roots: readonly string[] }
>()

/**
 * The allow that lets an agent edit in its session's scratchpad without a question, written for each spelling of the
 * temporary folder. It sits next to the allows of `folders`, before the rules of the person, so a deny of theirs still
 * wins. As written it names every session's scratchpad; `narrowScratchpad` cuts it to the folder of the session that asks.
 */
export const scratchpad = (
  global: Pick<Global.Interface, "tmp">,
  real: Pick<Global.Interface, "tmp"> = global,
): Info["permissions"] => {
  const roots = places(global.tmp, real.tmp).map(scratchpadRoot)
  return roots.map((root) => {
    const rule = own({ action: "Edit", resource: path.join(root, "*"), effect: "allow" as const }, roots)
    perSession.set(rule, { kind: "scratchpad", root, roots })
    return rule
  })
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

// The cut allow is held to the folder of the one session it is for, as it is spelled and as it really is.
const narrow = (kind: "scratchpad" | "tool-output", rules: Info["permissions"], key: string | undefined) =>
  rules.flatMap((rule) => {
    const written = perSession.get(rule)
    if (written?.kind !== kind) return [rule]
    if (key === undefined) return []
    return [
      own(
        { ...rule, resource: path.join(written.root, key, "*") },
        written.roots.map((root) => path.join(root, key)),
      ),
    ]
  })

/** The allow that `memory` writes, which `placeMemory` turns into the allow for the project's memory folder. */
const memoryAllows = new WeakSet<object>()

/** The allows that `placeMemory` made. */
const placedMemory = new WeakSet<object>()

/**
 * The allow of Orbit's own for the project's memory folder, which the file tools reach without a question. As written it
 * names the folder that holds every project's memory and decides nothing: `Permission` puts the folder of its Location in
 * its place (`placeMemory`), since `memory.directory` can move it. It is an `external_directory` allow like the ones of
 * `folders`, so an agent that keeps those after a deny of everything, as Explore does, keeps this one too.
 */
export const memory = (global: Pick<Global.Interface, "data">): Info["permissions"] => {
  const folder = path.join(global.data, "memory")
  const rule = own({ action: "external_directory", resource: path.join(folder, "*"), effect: "allow" as const }, [
    folder,
  ])
  memoryAllows.add(rule)
  return [rule]
}

/**
 * `rules` with each allow that `memory` wrote replaced by allows for each memory folder (the project's, and the roots of
 * agent memory) as it is named and as it really is. The real folder is the only one a call's real place may be in for
 * the allow to decide (`heldFolders`), so a link inside the folder cannot carry the allow out of it. The order of the
 * rules is kept.
 */
export const placeMemory = (rules: Info["permissions"], folders: readonly Placed[]) =>
  place(memoryAllows, rules, folders, placedMemory)

/** Whether `placeMemory` made `rule`: the allow for a memory folder, which the file tools use and the shell does not. */
export const isMemoryAllow = (rule: object) => placedMemory.has(rule)

/** The allow that `workingDirectories` writes, which `placeWorkingDirectories` turns into the allows for each one. */
const workingAllows = new WeakSet<object>()

/**
 * The allow of Orbit's own for the session's working directories (`additional_directories`), which the file tools and
 * the shell reach without the folder question. As written it names a folder under the data folder that holds nothing and
 * decides nothing: `Permission` puts the working directories in its place (`placeWorkingDirectories`). It sits next to
 * the allows of `folders`, after the default question and before the rules of the person, so a deny or an ask of theirs
 * for a place in a working directory still decides. Being Orbit's own, it never decides a place that a link of an
 * untrusted project leads out to, and an agent that keeps the `external_directory` allows, as Explore does, keeps it.
 */
export const workingDirectories = (global: Pick<Global.Interface, "data">): Info["permissions"] => {
  const folder = path.join(global.data, "working")
  const rule = own({ action: "external_directory", resource: path.join(folder, "*"), effect: "allow" as const }, [
    folder,
  ])
  workingAllows.add(rule)
  return [rule]
}

/**
 * `rules` with the allow that `workingDirectories` wrote replaced by allows for each working directory as it is named
 * and as it really is. The real folder is the only one a call's real place may be in for the allow to decide
 * (`heldFolders`), so a link inside a working directory that leads out of it is decided by the rules for where it
 * leads (class 4). The order of the rules is kept.
 */
export const placeWorkingDirectories = (rules: Info["permissions"], folders: readonly Placed[]) =>
  place(workingAllows, rules, folders)

/** A folder an allow is placed for: as it is named, and where it really is. */
interface Placed {
  readonly folder: string
  readonly real: string
}

const place = (
  markers: WeakSet<object>,
  rules: Info["permissions"],
  folders: readonly Placed[],
  placed?: WeakSet<object>,
) =>
  rules.flatMap((rule) => {
    if (!markers.has(rule)) return [rule]
    return folders.flatMap((folder) =>
      places(folder.folder, folder.real).map((spelling) => {
        const made = own({ ...rule, resource: path.join(spelling, "*") }, [folder.real])
        placed?.add(made)
        return made
      }),
    )
  })

/**
 * Marks a rule that a mode puts on an agent, such as Plan's deny of every edit, and returns it. The mode decides what the
 * agent's own tools may do; it is not a rule of the person's, so the deny-only probes a shell command makes for the files
 * it names (`Permission.AssertInput.probe`) skip it and the command is asked about as the mode says. The mark is the rule
 * object itself, as for `folders`.
 */
export const modeRule = <A extends object>(rule: A) => {
  orbitMode.add(rule)
  return rule
}
const orbitMode = new WeakSet<object>()
export const isModeRule = (rule: object) => orbitMode.has(rule)

/**
 * Marks the built-in `external_directory * ask` that `Info.default` gives every agent (and Explore's copy of it) and
 * returns it. It is the default question for a place outside the project, not a rule the person wrote, so a managed
 * `allow` lifts it as it lifts the fallthrough ask. The mark is the rule object itself, as for `folders`; the person's
 * own `external_directory` ask, a session's, a grant's lead, the built-in `.env` asks and Plan's mode asks stay explicit.
 */
export const defaultAsk = <A extends object>(rule: A) => {
  orbitDefaultAsk.add(rule)
  return rule
}
const orbitDefaultAsk = new WeakSet<object>()
export const isDefaultAsk = (rule: object) => orbitDefaultAsk.has(rule)

/**
 * Marks a rule that the default posture gives an agent, and returns it. Like the default ask, it stands for "nobody
 * decided this", so a permission mode may lift its ask (bypass, and accept-edits inside the working directories) and a
 * plugin hook's allow is not held back by it. The mark is the rule object itself, as for `folders`: a rule of the same
 * value that someone wrote is not marked.
 */
export const postureRule = <A extends object>(rule: A) => {
  orbitPosture.add(rule)
  return rule
}
const orbitPosture = new WeakSet<object>()
export const isPostureRule = (rule: object) => orbitPosture.has(rule)

export interface Selection {
  readonly id: ID
  readonly info: Info | undefined
}

type Data = {
  agents: Map<ID, Types.DeepMutable<Info>>
  default?: ID
}

export type Editor = {
  list: () => readonly Info[]
  get: (id: ID) => Info | undefined
  default: (id: ID | undefined) => void
  update: (id: ID, fn: (agent: Types.DeepMutable<Info>) => void) => void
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
    const permissions = [
      ...folders(global, real),
      ...memory(global),
      ...workingDirectories(global),
      ...scratchpad(global, real),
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
          defaults.permissions.forEach((rule) => {
            if (rule.action === "external_directory" && rule.effect === "ask") defaultAsk(rule)
          })
          const current =
            editor.agents.get(id) ??
            ({
              ...defaults,
              permissions: [...defaults.permissions, ...permissions],
            } as Types.DeepMutable<Info>)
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
