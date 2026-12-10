import path from "path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Logger, References, Schedule, Schema } from "effect"
import { Document, Event, Info, type Entry, type Scope } from "@orbit/schema/config"
import { ConfigPolicy } from "@orbit/schema/config/policy"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { ConfigPolicyPlugin } from "@orbit/core/config/plugin/policy"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { PermissionMode } from "@orbit/core/permission/mode"
import { PermissionPolicy } from "@orbit/core/permission/policy"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { AbsolutePath } from "@orbit/core/schema"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// permissions-5c T4: the policy action `permission.mode`. A statement `{ action: "permission.mode", resource: "<mode>",
// effect: "deny" }` refuses that mode, ranked by scope as the configuration policy plugin ranks every statement, with the
// organization's statements last. Only bypass and auto can be turned off (the reference's two), so a statement for
// another mode, or a pattern, is reported once at its path as not enforced and changes nothing (class 7). The plugin
// installs the answer in `PermissionPolicy.refusesMode`. `PermissionMode.availability` does not ask that: a session's
// starting mode is decided before its Location's services (this plugin among them) have started, so availability ranks
// the same statements itself from the Location's entries and the managed policy. Each row asks both, and they agree.

const it = testEffect(PluginTestLayer)

const mode = (effect: "allow" | "deny", resource: string) => ({ action: "permission.mode" as const, resource, effect })
const scoped = (scope: Scope, ...policies: ReadonlyArray<ReturnType<typeof mode>>) =>
  new Document({
    type: "document",
    scope,
    path: AbsolutePath.make(path.resolve(`${scope}-policy`, "orbit.json")),
    info: Schema.decodeUnknownSync(Info)({ experimental: { policies } }),
  })

const addPlugin = Effect.fn(function* (entries: Entry[]) {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin)
  yield* ConfigPolicyPlugin.Plugin.effect(host).pipe(Effect.provide(Config.testLayer(entries)))
})

/** Every log line written while `body` runs, with its annotations, as text. */
const logged = <A, E, R>(lines: string[], body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provide(
      Logger.layer([
        Logger.make((entry) => {
          lines.push(JSON.stringify([entry.message, entry.fiber.getRef(References.CurrentLogAnnotations)]))
        }),
      ]),
    ),
  )

describe("permission.mode statements (permissions-5c T4)", () => {
  // Mutations: match the statement's action loosely (the permission-action control refuses bypass); rank by position
  // instead of scope (the project allow lifts the user deny); leave out the organization's statements, in the plugin or
  // in availability (the organization rows allow bypass); rank the organization's statements first (the organization
  // row over a user allow allows bypass).
  const rows: ReadonlyArray<{
    readonly name: string
    readonly entries: () => Entry[]
    readonly organization?: ReadonlyArray<ReturnType<typeof mode>>
    /** The organization's name, when it is not "Acme". */
    readonly organizationName?: string
    readonly refused: { readonly bypass: boolean; readonly auto: boolean }
    /** Text the refusal of bypass must name. */
    readonly names?: string
  }> = [
    {
      name: "a user-scope deny of bypass refuses bypass alone",
      entries: () => [scoped("user", mode("deny", "bypass"))],
      refused: { bypass: true, auto: false },
    },
    {
      name: "a user-scope deny of auto refuses auto alone",
      entries: () => [scoped("user", mode("deny", "auto"))],
      refused: { bypass: false, auto: true },
    },
    {
      name: "a project-scope allow does not lift a user-scope deny",
      entries: () => [scoped("user", mode("deny", "bypass")), scoped("project", mode("allow", "bypass"))],
      refused: { bypass: true, auto: false },
    },
    {
      name: "a project-scope allow listed first does not lift a user-scope deny",
      entries: () => [scoped("project", mode("allow", "bypass")), scoped("user", mode("deny", "bypass"))],
      refused: { bypass: true, auto: false },
    },
    {
      name: "an organization statement outranks a user allow",
      entries: () => [scoped("user", mode("allow", "bypass"))],
      organization: [mode("deny", "bypass")],
      refused: { bypass: true, auto: false },
      names: "Acme",
    },
    // Class 9: the organization's name reaches a person in the refusal, so it is written on one line with its controls
    // written out. Mutation: put the name in the message as it is (the escape sequence and the line break are there raw).
    {
      name: "an organization statement names the organization on one line, with its controls written out",
      entries: () => [],
      organization: [mode("deny", "bypass")],
      organizationName: "Acme\u001b[2J\nCorp",
      refused: { bypass: true, auto: false },
      names: "Acme\\x1b[2J\\nCorp's policy",
    },
    {
      name: "a user-scope deny of the permission action is not a deny of the mode",
      entries: () => [
        new Document({
          type: "document",
          scope: "user",
          info: Schema.decodeUnknownSync(Info)({
            experimental: { policies: [{ action: "permission", resource: "*", effect: "deny" }] },
          }),
        }),
      ],
      refused: { bypass: false, auto: false },
    },
    { name: "no statement (control)", entries: () => [], refused: { bypass: false, auto: false } },
  ]
  // No row's statement is reported as not enforced: each names bypass or auto, or is of another action. Mutation: report
  // a statement of any action (the permission-action row's `*` is reported).
  for (const row of rows)
    it.effect(row.name, () =>
      Effect.gen(function* () {
        const lines: string[] = []
        yield* logged(
          lines,
          Effect.gen(function* () {
            const managed = yield* ManagedPolicy.Service
            const policy = yield* PermissionPolicy.Service
            if (row.organization)
              yield* managed.set("connection", {
                statements: row.organization.map((item) => Schema.decodeUnknownSync(ConfigPolicy.Info)(item)),
                organization: row.organizationName ?? "Acme",
              })
            yield* addPlugin(row.entries())

            const bypass = policy.refusesMode("bypass")
            expect(typeof bypass === "string").toBe(row.refused.bypass)
            expect(typeof policy.refusesMode("auto") === "string").toBe(row.refused.auto)
            if (row.names) expect(bypass).toContain(row.names)
            // The production path, availability, over the same entries and the same managed policy: a refused mode is
            // refused as managed with the same message, and auto, which nothing can run yet, is otherwise unsupported.
            const inputs = {
              process: { platform: "linux" as const, uid: 1000, env: {} },
              policy: managed.current(),
              entries: row.entries(),
              allowBypass: true,
            }
            const available = PermissionMode.availability("bypass", inputs)
            expect([available?.reason, available?.message]).toEqual(
              row.refused.bypass ? ["managed", bypass] : [undefined, undefined],
            )
            const auto = PermissionMode.availability("auto", inputs)
            expect(auto?.reason).toBe(row.refused.auto ? "managed" : "unsupported")
            if (row.refused.auto) expect(auto?.message).toBe(policy.refusesMode("auto"))
            // The other modes can never be turned off.
            for (const other of ["default", "accept-edits", "plan", "dont-ask"] as const)
              expect(policy.refusesMode(other)).toBeUndefined()
          }),
        )
        expect(lines.filter((line) => line.includes("not enforced"))).toEqual([])
      }),
    )

  // The organization's statements are reported as the authored ones are, once each, and the same statement written in
  // two files is reported at each. Mutations: report authored statements only (the organization's plan is never
  // reported); report each resource once wherever it was written (the project file's plan is not reported).
  it.effect("an organization statement and the same statement in two files are each reported once", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const managed = yield* ManagedPolicy.Service
          yield* managed.set("connection", {
            statements: [Schema.decodeUnknownSync(ConfigPolicy.Info)(mode("deny", "plan"))],
            organization: "Acme",
          })
          yield* addPlugin([scoped("user", mode("deny", "plan")), scoped("project", mode("deny", "plan"))])
        }),
      )
      const reported = lines.filter((line) => line.includes("not enforced"))
      expect(
        ["organization policy", "user-policy", "project-policy"].map(
          (from) => reported.filter((line) => line.includes(from)).length,
        ),
      ).toEqual([1, 1, 1])
      expect(reported).toHaveLength(3)
    }),
  )

  // A managed settings document's statements reach the plugin through the managed policy, as the organization's, so its
  // own entry is not reported a second time. Mutation: report a managed document's statements from its entry as well
  // (the plan statement is reported twice, once at the managed file).
  it.effect("a managed document's statement is reported once, as the organization's", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const managed = yield* ManagedPolicy.Service
          yield* managed.set("file", {
            statements: [Schema.decodeUnknownSync(ConfigPolicy.Info)(mode("deny", "plan"))],
            restrictions: {},
          })
          yield* addPlugin([scoped("managed", mode("deny", "plan"))])
        }),
      )
      const reported = lines.filter((line) => line.includes("not enforced"))
      expect(reported).toHaveLength(1)
      expect(reported[0]).toContain("organization policy")
    }),
  )

  // Class 9: the report names the statement's resource and the file it was written in, both from a file, so each is
  // written on one line with its controls written out. Mutations: log the resource as it is; log the file as it is (the
  // log line holds the raw escape or bell, which JSON writes as \u001b or \u0007).
  it.effect("a statement that is not enforced is reported with its resource and file written out", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      yield* logged(
        lines,
        addPlugin([
          new Document({
            type: "document",
            scope: "user",
            path: AbsolutePath.make(path.resolve("user\u0007policy", "orbit.json")),
            info: Schema.decodeUnknownSync(Info)({ experimental: { policies: [mode("deny", "pl\u001b[2Jan")] } }),
          }),
        ]),
      )
      const reported = lines.filter((line) => line.includes("not enforced"))
      expect(reported).toHaveLength(1)
      expect(reported[0]).toContain(JSON.stringify("pl\\x1b[2Jan"))
      expect(reported[0]).toContain("user\\\\x07policy")
      expect(reported[0]).not.toContain("\\u001b")
      expect(reported[0]).not.toContain("\\u0007")
    }),
  )

  // Class 7: a statement for a mode that cannot be turned off, or a pattern, costs only itself: it is reported once at its
  // path and refuses nothing, and a sibling statement still applies. Mutations: match the resource as a wildcard (b*
  // refuses bypass); report at every check (two lines); drop the whole document's statements (auto is not refused).
  it.effect("a statement for accept-edits or the pattern b* is reported once as not enforced and changes nothing", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      yield* logged(
        lines,
        Effect.gen(function* () {
          const policy = yield* PermissionPolicy.Service
          yield* addPlugin([scoped("user", mode("deny", "accept-edits"), mode("deny", "b*"), mode("deny", "auto"))])
          // Asked twice, as every check asks.
          const asked = [policy, policy].map((current) => ({
            bypass: current.refusesMode("bypass"),
            edits: current.refusesMode("accept-edits"),
            auto: typeof current.refusesMode("auto"),
          }))
          expect(asked).toEqual([
            { bypass: undefined, edits: undefined, auto: "string" },
            { bypass: undefined, edits: undefined, auto: "string" },
          ])
        }),
      )
      for (const resource of ["accept-edits", "b*"]) {
        const reported = lines.filter((line) => line.includes(resource))
        expect({ resource, lines: reported.length }).toEqual({ resource, lines: 1 })
        expect(reported[0]).toContain("experimental.policies")
      }
    }),
  )

  // A statement that a reload adds is reported when the reload is delivered, and one reported before is not reported
  // again. Deliveries are handled in order, so once the second marker is reported the first delivery was handled too.
  // Mutations: report only when the plugin starts (marker-one is never reported, and the wait runs out the test's
  // timeout); report at every delivery (the plan statement is reported three times).
  it.live("a statement a reload adds is reported once, and none is reported twice", () =>
    Effect.gen(function* () {
      const lines: string[] = []
      const seen = (marker: string) =>
        Effect.sync(() => lines.some((line) => line.includes(marker))).pipe(
          Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("20 millis") }),
        )
      yield* logged(
        lines,
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const test = yield* Config.Test
          const plugin = yield* Plugin.Service
          const host = yield* PluginHost.make(plugin)
          yield* ConfigPolicyPlugin.Plugin.effect(host)
          yield* test.setEntries([scoped("user", mode("deny", "plan"), mode("deny", "marker-one"))])
          yield* bus.publish(Event.Updated, {})
          yield* seen("marker-one")
          yield* test.setEntries([
            scoped("user", mode("deny", "plan"), mode("deny", "marker-one"), mode("deny", "marker-two")),
          ])
          yield* bus.publish(Event.Updated, {})
          yield* seen("marker-two")
        }).pipe(Effect.provide(Config.testLayer([scoped("user", mode("deny", "plan"))]))),
      )
      expect(
        ["plan", "marker-one", "marker-two"].map((resource) => ({
          resource,
          lines: lines.filter((line) => line.includes(`"resource":"${resource}"`)).length,
        })),
      ).toEqual([
        { resource: "plan", lines: 1 },
        { resource: "marker-one", lines: 1 },
        { resource: "marker-two", lines: 1 },
      ])
    }),
  )
})
