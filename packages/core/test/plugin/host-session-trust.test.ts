// sweep-m6-b-trust-2 T10 (FU-M4-373, class 12, class 13): a plugin loaded by the real host drives sessions through its
// session doors, which reach core `Session` without a route. Once a session's folder is no longer trusted, every door
// that admits work or asks a model refuses with the typed `WorkspaceTrust.UntrustedError` naming the folder and admits
// nothing: create in that folder, a child of that session, prompt, generate, command, compact and synthetic. The host
// drops its own duplicate checks for these doors, so the core gate is what refuses them. The control is the same doors
// while the folder is trusted. Mutation: remove the `SessionTrust.requireFor` call from core `generate`, and the generate
// row runs.
import { expect } from "bun:test"
import fs from "node:fs/promises"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Cause, Effect, Exit } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { pluginTestNodes, pluginTestReplacements } from "./fixture"

// The real ProjectTrust over a store that trusts no folder by itself, instead of the trusted mock of PluginTestLayer.
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([pluginTestNodes, WorkspaceTrust.node]), [
    ...pluginTestReplacements,
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
  ]),
)

it.live("a plugin's session doors meet the core gate once a session's folder is no longer trusted", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const trust = yield* WorkspaceTrust.Service
    const context = yield* PluginHost.make(plugins)
    const tmp = yield* tmpdirScoped("orbit-plugin-host-session-trust-")
    const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
    yield* trust.grant(directory, { persist: false, via: "test" })
    const session = yield* sessions.create({ title: "Elsewhere", location: Location.Ref.make({ directory }) })
    const sessionID = session.id
    // Each door as the plugin meets it: refused by the gate for this folder, run, or failed otherwise.
    const outcome = (effect: Effect.Effect<unknown, unknown>) =>
      effect.pipe(
        Effect.exit,
        Effect.map((exit) => {
          if (Exit.isSuccess(exit)) return "ran"
          const error = Cause.squash(exit.cause)
          if (error instanceof WorkspaceTrust.UntrustedError)
            return error.directory === directory ? "refused" : `refused for ${error.directory}`
          return error instanceof Error ? `${error.name}: ${error.message}` : Cause.pretty(exit.cause)
        }),
      )
    const admitting = {
      create: () => context.session.create({ location: { directory } }),
      child: () => context.session.create({ parentID: sessionID }),
      prompt: () => context.session.prompt({ sessionID, text: "hi", resume: false }),
      synthetic: () => context.session.synthetic({ sessionID, text: "hi", resume: false }),
    }
    const asking = {
      generate: () => context.session.generate({ sessionID, prompt: "hi" }),
      command: () => context.session.command({ sessionID, name: "review", text: "" }),
      compact: () => context.session.compact({ sessionID }),
    }

    // The trusted control: the doors that admit work run (generate, command and compact need a model or a command this
    // host does not have, so their control is the routes' and the core table's).
    const control: Record<string, string> = {}
    for (const [name, call] of Object.entries(admitting)) control[name] = yield* outcome(call())
    expect(control).toEqual({ create: "ran", child: "ran", prompt: "ran", synthetic: "ran" })
    for (const item of yield* sessions.inbox(sessionID)) yield* sessions.cancelInbox({ sessionID, inboxID: item.id })
    const before = (yield* sessions.list()).data.length

    yield* trust.revoke(directory)
    const refused: Record<string, string> = {}
    for (const [name, call] of Object.entries({ ...admitting, ...asking })) refused[name] = yield* outcome(call())
    expect(refused).toEqual({
      create: "refused",
      child: "refused",
      prompt: "refused",
      synthetic: "refused",
      generate: "refused",
      command: "refused",
      compact: "refused",
    })
    expect(yield* sessions.inbox(sessionID)).toEqual([])
    expect((yield* sessions.list()).data.length).toBe(before)
    // What the session holds still reads.
    expect(yield* outcome(context.session.get({ sessionID }))).toBe("ran")
  }),
)
