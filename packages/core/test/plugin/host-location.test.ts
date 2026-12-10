import { expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Cause, Effect, Exit, Option } from "effect"
import { locationSpellings, tagOf } from "../fixture/location-spellings"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { pluginTestNodes, pluginTestReplacements } from "./fixture"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// A plugin names a Location in this process, past every server route, so its doors refuse the names a route refuses: a
// folder that is not absolute would be read from this process's working folder, and a name no file system takes cannot
// be decided at all. Each is refused with `Location.InvalidDirectoryError` before a Location is built or a session made
// (class 3, class 12, class 13; FU-M4-376). The store trusts no folder by itself; the control folder is granted. The SDK
// host's rows are in packages/sdk/test/host-location.test.ts, as core does not depend on the SDK.
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([pluginTestNodes, WorkspaceTrust.node]), [
    ...pluginTestReplacements,
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
  ]),
)

it.live("a plugin's location and an SDK host's location are refused when not absolute", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const trust = yield* WorkspaceTrust.Service
    const context = yield* PluginHost.make(plugins)
    const root = (yield* tmpdirScoped("orbit-plugin-host-location-")).path
    const repo = AbsolutePath.make(path.join(root, "repo"))
    yield* Effect.promise(() => fs.mkdir(repo))
    yield* trust.grant(repo, { persist: false, via: "test" })

    // Every door a plugin names a Location through.
    const doors: Record<string, (directory: string) => Effect.Effect<unknown, unknown>> = {
      "session.create": (directory: string) =>
        context.session.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) }),
      "agent.list": (directory: string) => context.agent.list({ location: { directory } }),
      "mcp.list": (directory: string) => context.mcp.list({ location: { directory } }),
    }

    // The control: an absolute trusted folder is served at every door.
    expect(yield* context.session.create({ location: Location.Ref.make({ directory: repo }) })).toMatchObject({
      location: { directory: repo },
    })
    for (const [door, call] of Object.entries(doors)) {
      const exit = yield* Effect.exit(call(repo))
      expect({ door, served: Exit.isSuccess(exit) }).toEqual({ door, served: true })
    }
    const before = (yield* sessions.list()).data.map((session) => session.id).toSorted()

    const answers = yield* Effect.forEach(locationSpellings(root), (row) =>
      Effect.forEach(Object.entries(doors), ([door, call]) =>
        Effect.exit(call(row.directory)).pipe(
          Effect.map((exit) => ({
            row: row.name,
            door,
            answer: Exit.isSuccess(exit)
              ? "served"
              : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "died", onSome: tagOf }),
          })),
        ),
      ),
    )
    expect(answers.flat().filter((answer) => answer.answer !== "Location.InvalidDirectoryError")).toEqual([])
    // No refused row made a session.
    expect((yield* sessions.list()).data.map((session) => session.id).toSorted()).toEqual(before)
  }),
)
