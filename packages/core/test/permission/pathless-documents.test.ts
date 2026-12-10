// permissions-3-p1 2.2: every config document is a list of rules of its own, so a later document cannot lift an earlier
// one's deny or written ask. A document read from no file (a well-known remote one, inline flag content) has no path to
// tell it apart, so the config plugin names it by its place in the load; two of one scope are still two lists (class 8).
// The documents go through the real config plugin into the real agents, and the agents' rules are decided as `Permission`
// decides them: split into lists (`PermissionMatch.groups`), then combined (`PermissionMatch.decide`). The control is a
// carve-out inside one document, which its own later allow still lifts.
//
// Mutation: name a document only by its path (two remote documents then share one list, and the later `Bash * allow`
// lifts the earlier deny and ask).
import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { ConfigNormalize } from "@orbit/core/config/normalize"
import { ConfigAgentPlugin } from "@orbit/core/config/plugin/agent"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Permission } from "@orbit/core/permission"
import { PermissionMatch } from "@orbit/core/permission/match"
import { AgentPlugin } from "@orbit/core/plugin/agent"
import { Document, Info } from "@orbit/schema/config"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { trustedProject } from "../fixture/project-trust"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node, ManagedPolicy.node])),
    trustedProject,
  ),
)

const decodeInfo = Schema.decodeUnknownSync(Info)

// A document of `scope` with no path, read the way config reads one: normalized first, then decoded.
const pathless = (scope: "remote" | "flag", permissions: ReadonlyArray<Permission.Rule>) => {
  const result = ConfigNormalize.normalize({ permissions })
  if (result.type !== "normalized") throw new Error("expected normalized config")
  return new Document({ type: "document", scope, info: decodeInfo(result.encoded) })
}

const rule = (resource: string, effect: Permission.Rule["effect"]): Permission.Rule => ({
  action: "Bash",
  resource,
  effect,
})

const rows = [
  {
    name: "two remote documents: the later allow does not lift the earlier deny",
    documents: [pathless("remote", [rule("git push *", "deny")]), pathless("remote", [rule("*", "allow")])],
    effect: "deny",
  },
  {
    name: "two remote documents: the later allow does not lift the earlier ask",
    documents: [pathless("remote", [rule("git push *", "ask")]), pathless("remote", [rule("*", "allow")])],
    effect: "ask",
  },
  {
    name: "two flag documents: the later allow does not lift the earlier deny",
    documents: [pathless("flag", [rule("git push *", "deny")]), pathless("flag", [rule("*", "allow")])],
    effect: "deny",
  },
  {
    name: "control: one remote document's own later allow lifts its deny",
    documents: [pathless("remote", [rule("git push *", "deny"), rule("*", "allow")])],
    effect: "allow",
  },
] as const

describe("config documents with no path are a list each", () => {
  for (const row of rows)
    it.live(row.name, () =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provide(Config.testLayer([...row.documents])),
        )
        const build = yield* agents.get(Agent.ID.make("build"))
        if (!build) throw new Error("expected the build agent")
        const decided = PermissionMatch.decide(
          "Bash",
          ["git push origin main"],
          [],
          PermissionMatch.groups(build.permissions),
        )
        expect(decided.effect).toBe(row.effect)
      }),
    )
})
