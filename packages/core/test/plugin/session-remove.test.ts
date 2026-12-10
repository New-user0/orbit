import { expect } from "bun:test"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { PluginPromise } from "@orbit/core/plugin/promise"
import { Session } from "@orbit/core/session"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

it.live("Effect plugins can remove sessions and their children", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const context = yield* PluginHost.make(plugins)
    const parent = yield* context.session.create({ title: "Temporary worker" })
    const child = yield* sessions.create({ parentID: parent.id })
    const unrelated = yield* context.session.create({ title: "Unrelated session" })

    expect(yield* context.session.remove({ sessionID: parent.id })).toBeUndefined()

    expect(yield* sessions.get(parent.id).pipe(Effect.flip)).toMatchObject({
      _tag: "Session.NotFoundError",
      sessionID: parent.id,
    })
    expect(yield* sessions.get(child.id).pipe(Effect.flip)).toMatchObject({
      _tag: "Session.NotFoundError",
      sessionID: child.id,
    })
    expect(yield* context.session.get({ sessionID: unrelated.id })).toEqual(unrelated)
    expect(yield* context.session.remove({ sessionID: parent.id }).pipe(Effect.flip)).toMatchObject({
      _tag: "Session.NotFoundError",
      sessionID: parent.id,
    })
  }),
)

it.live("Promise plugins can remove sessions and their children", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const sessions = yield* Session.Service
    const context = yield* PluginHost.make(plugins)
    const parent = yield* context.session.create({ title: "Temporary worker" })
    const child = yield* sessions.create({ parentID: parent.id })
    const unrelated = yield* context.session.create({ title: "Unrelated session" })

    yield* PluginPromise.fromPromise({
      id: "test.session-remove",
      async setup(ctx) {
        expect(await ctx.session.remove({ sessionID: parent.id })).toBeUndefined()
        await expect(ctx.session.get({ sessionID: parent.id })).rejects.toThrow()
        await expect(ctx.session.get({ sessionID: child.id })).rejects.toThrow()
        expect(await ctx.session.get({ sessionID: unrelated.id })).toMatchObject({ id: unrelated.id })
        await expect(ctx.session.remove({ sessionID: parent.id })).rejects.toThrow()
      },
    }).effect(context)

    expect((yield* sessions.list()).data.map((session) => session.id)).toEqual([unrelated.id])
  }),
)

// clients-ux-21 part 2 round 2, FU-M2-023 (class 9): a plugin chooses the title of a session it creates or renames, and
// every client and the session list show it, so the host stores it written out, as `plain` writes it, as it stores the
// `session.title` hook's title. Control: a plain title is stored as it is. Mutation: pass the plugin's title on raw at
// `session.create` or at `session.update`, and that door's first row stores the raw characters.
for (const [door, title, stored] of [
  ["create", "Fix \x1b]0;owned\x07 the ‮build", "Fix \\x1b]0;owned\\x07 the \\u{202e}build"],
  ["update", "Fix \x1b]0;owned\x07 the ‮build", "Fix \\x1b]0;owned\\x07 the \\u{202e}build"],
  ["create", "Fix the build", "Fix the build"],
  ["update", "Fix the build", "Fix the build"],
] as const)
  it.live(`a plugin's session ${door} stores ${title === stored ? "a plain title (control)" : "its title"} written out`, () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const sessions = yield* Session.Service
      const context = yield* PluginHost.make(plugins)
      const created = yield* context.session.create(door === "create" ? { title } : { title: "Before" })
      if (door === "update") yield* context.session.update({ sessionID: created.id, title })
      expect((yield* sessions.get(created.id)).title).toBe(stored)
    }),
  )
