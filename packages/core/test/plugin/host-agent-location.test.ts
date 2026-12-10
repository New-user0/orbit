import { expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Effect } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { pluginTestNodes, pluginTestReplacements } from "./fixture"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// A plugin's agent and MCP doors read the Location it names through the same check as session.create
// (host-location.test.ts), and answer for the plugin's own Location when it names none (class 3; FU-M4-376).
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([pluginTestNodes, WorkspaceTrust.node]), [
    ...pluginTestReplacements,
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
  ]),
)

it.live("a plugin's agent.get refuses a Location that is not absolute, and its doors serve its own Location", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const own = yield* Location.Service
    const context = yield* PluginHost.make(plugins)
    const root = (yield* tmpdirScoped("orbit-plugin-host-agent-")).path
    const repo = path.join(root, "repo")
    yield* Effect.promise(() => fs.mkdir(repo))
    const agentID = (yield* context.agent.list({ location: { directory: repo } })).data[0]!.id

    const refused = yield* Effect.flip(context.agent.get({ agentID, location: { directory: "repo" } }))
    expect(refused).toMatchObject({ _tag: "Location.InvalidDirectoryError", directory: "repo" })

    // Another absolute folder is served from its own Location.
    expect(yield* context.agent.get({ agentID, location: { directory: repo } })).toMatchObject({
      location: { directory: repo },
      data: { id: agentID },
    })
    // Naming none asks the plugin's own Location, which this fixture gives no agents.
    expect((yield* context.agent.list({})).location.directory).toBe(own.directory)
    // A Location named without a folder is the plugin's own folder, so there is no name to check.
    expect((yield* context.agent.list({ location: {} })).location.directory).toBe(own.directory)
    expect(yield* Effect.flip(context.agent.get({ agentID }))).toMatchObject({ message: `Agent not found: ${agentID}` })
    expect((yield* context.mcp.list({})).location.directory).toBe(own.directory)
    // MCP servers of another absolute folder are listed from that folder's Location.
    expect((yield* context.mcp.list({ location: { directory: repo } })).location).toMatchObject({ directory: repo })
  }),
)
