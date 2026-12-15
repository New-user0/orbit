// permissions-17 p2, coordinator decision of 12 Dec (after review round 1 of p2), class 8: a managed file's rules for an
// agent (`agents.<id>.permissions`) are decided as a list of their own, apart from the file's top-level rules, and they
// keep the memory folder's carve-out that the top-level rules have: a managed ask for the agent does not reach a memory
// file, as no other ask does, while a managed deny for the agent decides one. A project file still meets the agent's
// managed ask, the control that the agent's managed rules apply at all. Mutation: hand the agent's managed rules to
// `managedVerdict` without leaving their asks out for a memory folder (`agent` for `reaching(agent)` in `managedRule`);
// the memory file is then asked.
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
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
import { Project } from "@orbit/core/project"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { SessionSchema } from "@orbit/core/session/schema"
import { SessionStore } from "@orbit/core/session/store"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { it } from "../lib/effect"
import { insertSession } from "../lib/session-row"

const probe = Agent.ID.make("probe")
const session = SessionSchema.ID.make("ses_managed_agent_memory")

const layout = Effect.gen(function* () {
  const root = (yield* tmpdirScoped()).path
  const folders = { project: path.join(root, "project"), data: path.join(root, "data"), tmp: path.join(root, "tmp") }
  yield* Effect.promise(() =>
    Promise.all(Object.values(folders).map((folder) => fs.mkdir(folder, { recursive: true }))),
  )
  return { root, ...folders, memory: path.join(folders.data, "memory", Project.ID.global) }
})
type Layout = Effect.Success<typeof layout>

const permissions = (l: Layout) =>
  Effect.provide(
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionStore.node,
        PermissionSaved.node,
        Agent.node,
        PluginHooks.node,
        ManagedPolicy.node,
        Permission.node,
        FileAccess.node,
        ProjectTrust.node,
      ]),
      [
        Global.node.replace(Global.layerWith({ tmp: l.tmp, data: l.data, config: path.join(l.root, "config") })),
        Config.node.replace(Config.testLayer()),
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(l.project) }))),
        ),
      ],
    ),
  )

// An Edit of `file` as the file tools ask it: the folder first, then the file.
const edit = (file: string) =>
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const base = { sessionID: session, agent: probe }
    const target = yield* access.resolve({ path: file, kind: "file" })
    const external = access.externalRequest([target], base)
    if (external) {
      const folder = (yield* permission.ask({ ...external, id: Permission.ID.create() })).effect
      if (folder !== "allow") return folder
    }
    return (yield* permission.ask({
      id: Permission.ID.create(),
      action: "Edit",
      resources: [target.resource],
      ...FileAccess.leadsOf([target]),
      ...base,
    })).effect
  })

describe("a managed file's rules for an agent in the memory folder", () => {
  it.live("deny a memory file, while the agent's managed ask does not reach one", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const out = yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* agents.transform((editor) =>
          editor.update(probe, (agent) => {
            agent.permissions = agent.permissions.filter(
              (rule) => !(rule.action === "*" && rule.resource === "*" && rule.effect === "allow"),
            )
          }),
        )
        yield* insertSession({ id: session, directory: l.project, agent: probe })
        const policy = yield* ManagedPolicy.Service
        yield* policy.set("file", {
          statements: [],
          agentRules: {
            [probe]: [
              { action: "Edit", resource: path.join(l.memory, "denied.md"), effect: "deny" },
              { action: "Edit", resource: "*", effect: "ask" },
            ],
          },
        })
        return {
          denied: yield* edit(path.join(l.memory, "denied.md")),
          asked: yield* edit(path.join(l.memory, "other.md")),
          project: yield* edit(path.join(l.project, "a.md")),
        }
      }).pipe(permissions(l))
      expect(out).toEqual({ denied: "deny", asked: "allow", project: "ask" })
    }),
  )
})
