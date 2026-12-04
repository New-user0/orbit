import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schema } from "effect"
import { Document, Info, type Entry, type Scope } from "@orbit/schema/config"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Permission } from "@orbit/core/permission"
import { PermissionSaved } from "@orbit/core/permission/saved"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { SessionSchema } from "@orbit/core/session/schema"
import { SessionStore } from "@orbit/core/session/store"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { insertSession } from "./session-row"

// permissions-6-p1: the working directories of a session (`additional_directories`). The shared pieces of the spec tests:
// a project with a working directory beside it, the real Permission stack over a config that names it, and the folder
// question a file tool asks.
//
// permissions-6-p1 adds `@orbit/core/working-directories` and the `additional_directories` key of `Config.Info`. Until
// then the view below types what the tests call, so the package typechecks on the test branch while every test still
// fails there. The builder replaces `loadWorkingDirectories` with a plain import of `WorkingDirectories` and
// `additional` with the key itself, and deletes the view.

/** One working directory, as `WorkingDirectories.current` gives it. */
export interface WorkingDirectory {
  readonly folder: string
  readonly real: string
  readonly source: "config" | "session"
}

/** What the Location-scoped `WorkingDirectories.Service` offers in part 1. */
export interface Directories {
  readonly current: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<WorkingDirectory>, unknown>
  readonly contains: (
    sessionID: SessionSchema.ID,
    place: string,
    leads: ReadonlyArray<string>,
  ) => Effect.Effect<boolean, unknown>
}

/** Stands for the service in the requirements of an effect that uses it, until the module gives it its own tag. */
export interface DirectoriesTag {
  readonly _view: "WorkingDirectories"
}

interface Module {
  readonly Service: {
    readonly use: <A, E, R>(
      f: (service: Directories) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R | DirectoriesTag>
  }
  readonly node: LayerNode.Graph<DirectoriesTag>
}

// A value, not a literal, so that the missing module is not a compile error.
const specifier = "@orbit/core/working-directories"

/** The `WorkingDirectories` namespace. On the base the module is missing, and the test that loads it fails there. */
export const loadWorkingDirectories = Effect.promise(() => import(specifier)).pipe(
  Effect.map((loaded: unknown) => (loaded as { readonly WorkingDirectories: Module }).WorkingDirectories),
)

/** A document's `additional_directories`, read through the view until `Config.Info` declares the key. */
export const additional = (info: Info | undefined) =>
  (info as (Info & { readonly additional_directories?: ReadonlyArray<string> }) | undefined)?.additional_directories

const decodeInfo = Schema.decodeUnknownSync(Info)

/** A config document of `scope` that names `directories` as working directories. */
export const directoriesDocument = (scope: Scope, directories: ReadonlyArray<string>) =>
  new Document({
    type: "document",
    scope,
    path: AbsolutePath.make(path.resolve(`/config/${scope}/orbit.json`)),
    info: decodeInfo({ additional_directories: directories }),
  })

/**
 * A project, a working directory and a folder outside both, with Orbit's own folders in a place of their own so that none
 * of their allows reaches the others.
 */
export const layout = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const folders = {
    project: path.join(root, "project"),
    working: path.join(root, "working"),
    outside: path.join(root, "outside"),
    tmp: path.join(root, "orbit-tmp"),
    data: path.join(root, "orbit-data"),
    config: path.join(root, "orbit-config"),
  }
  yield* Effect.promise(() => Promise.all(Object.values(folders).map((folder) => fs.mkdir(folder, { recursive: true }))))
  yield* Effect.promise(() =>
    Promise.all([
      fs.writeFile(path.join(folders.working, "a.txt"), "inside"),
      fs.writeFile(path.join(folders.outside, "a.txt"), "outside"),
    ]),
  )
  return { root, ...folders }
})
export type Layout = Effect.Success<typeof layout>

export const sessionID = SessionSchema.ID.make("ses_working_directories")
export const agent = Agent.ID.make("test")

/** The nodes the real Permission stack is built from, with FileAccess and ProjectTrust over a real disk. */
export const nodes = [
  Database.node,
  Bus.node,
  SessionStore.node,
  PermissionSaved.node,
  Agent.node,
  PluginHooks.node,
  ManagedPolicy.node,
  Permission.node,
  Global.node,
  FileAccess.node,
  ProjectTrust.node,
  FSUtil.node,
  Location.node,
] as const

/** The replacements of `nodes` for a session in `l.project`, over a config of `entries`. */
export const replacements = (l: Layout, entries: Entry[], config?: Layer.Layer<Config.Service>) =>
  [
    Global.node.replace(Global.layerWith({ tmp: l.tmp, data: l.data, config: l.config })),
    Config.node.replace(config ?? Config.testLayer(entries)),
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(l.project) }))),
    ),
  ] satisfies LayerNode.Replacements

/** The real stack for a session in `l.project`, over a config of `entries`. */
export const provide = (l: Layout, entries: Entry[], more: LayerNode.Replacements = []) =>
  Effect.provide(AppNodeBuilder.build(LayerNode.group(nodes), [...replacements(l, entries), ...more]))

/**
 * The session and its agent: the agent's own rules (an allow of everything and the default folder question, then Orbit's
 * own folders), and `extra` after them, as the person's config rules come.
 */
export const seed = (l: Layout, extra: Permission.Ruleset = []) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => editor.update(agent, (item) => void item.permissions.push(...extra)))
    yield* insertSession({ id: sessionID, directory: l.project, agent })
  })

/** Asks `input` and turns down a question it leaves, so the next row starts with none. */
export const ask = (input: Permission.AssertInput) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const answer = yield* permission.ask({ ...input, id: Permission.ID.create() })
    if (answer.effect === "ask") yield* permission.reply({ requestID: answer.id, reply: "reject" })
    return answer.effect
  })

/**
 * The folder question a file tool asks for `file`, as Read and Edit ask it: the place resolved on the server, then
 * `external_directory` for its folder. "none" when the place is in the project and nothing is asked about its folder.
 */
export const folderQuestion = (file: string) =>
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const target = yield* access.resolve({ path: file })
    const request = access.externalRequest([target], { sessionID, agent })
    if (request === undefined) return { effect: "none" as const, request }
    return { effect: yield* ask(request), request }
  })

/** Just the answer of `folderQuestion`. */
export const answer = (file: string) => folderQuestion(file).pipe(Effect.map((result) => result.effect))

export const slash = (file: string) => file.replaceAll("\\", "/")

/** A link to a folder: a junction on Windows, which needs no privilege. */
export const link = (target: string, name: string) =>
  fs.symlink(target, name, process.platform === "win32" ? "junction" : "dir")
