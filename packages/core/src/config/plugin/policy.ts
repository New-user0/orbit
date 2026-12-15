export * as ConfigPolicyPlugin from "./policy.js"

import { define } from "@orbit/plugin/effect/plugin"
import type { Entry } from "@orbit/schema/config"
import { plain } from "@orbit/util/plain"
import { Effect, Stream } from "effect"
import { Config } from "../../config.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { PermissionPolicy } from "../../permission/policy.js"
import { ToolNames } from "../../tool/names.js"
import { Wildcard } from "../../util/wildcard.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "orbit.config.policy",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const managed = yield* ManagedPolicy.Service
    const permissionPolicy = yield* PermissionPolicy.Service
    const loaded = yield* ConfigEntryObserver.observe(config, ctx.event, ctx.provider.reload())
    const policies = () => PermissionPolicy.statements(loaded.entries, managed.current())
    // A `permission.mode` statement turns off one mode it names exactly, and only bypass and auto can be turned off. Any
    // other is reported once, where it was written, and decides nothing, while the statements beside it still apply
    // (class 7).
    const reported = new Set<string>()
    const report = (entries: ReadonlyArray<Entry>) =>
      Effect.forEach(
        [
          ...entries.flatMap((entry) =>
            entry.type === "document" && entry.scope !== "managed"
              ? (entry.info.experimental?.policies ?? []).map((policy) => ({
                  policy,
                  from: entry.path ?? `${entry.scope ?? "user"} config`,
                }))
              : [],
          ),
          ...managed.current().statements.map((policy) => ({ policy, from: "organization policy" })),
        ].filter(
          (item) =>
            item.policy.action === "permission.mode" &&
            !PermissionPolicy.switchable.some((mode) => mode === item.policy.resource),
        ),
        (item) => {
          const key = JSON.stringify([item.from, item.policy.resource])
          if (reported.has(key)) return Effect.void
          reported.add(key)
          return Effect.logWarning("a permission.mode statement is not enforced and is ignored", {
            setting: "experimental.policies",
            resource: plain(item.policy.resource),
            from: plain(item.from),
            enforced: PermissionPolicy.switchable.join(", "),
          })
        },
        { discard: true },
      )
    yield* report(loaded.entries)
    yield* ctx.event.subscribe().pipe(
      Stream.filter((event) => event.type === "config.updated"),
      Stream.runForEach(() => config.entries().pipe(Effect.flatMap(report))),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.provider.transform((providers) => {
      const current = policies()
      for (const record of providers.list()) {
        const policy = current.findLast(
          (policy) => policy.action === "provider.use" && Wildcard.match(record.provider.id, policy.resource),
        )
        if (policy?.effect === "deny") providers.remove(record.provider.id)
      }
    })
    const refusal = (subject: PermissionPolicy.Subject) => {
      const current = policies()
      // Like Permission.evaluate, a resource and its own aliases are one subject:
      // the last policy matching any of its spellings decides.
      // A policy written with an old tool name (`shell:rm *`) still names the same action as `Bash:rm *`.
      const decide = (spellings: ReadonlyArray<string>) => {
        const subjects = ToolNames.spellings(subject.action).flatMap((action) =>
          spellings.map((spelling) => `${action}:${spelling}`),
        )
        return current.findLast(
          (policy) => policy.action === "permission" && subjects.some((item) => Wildcard.match(item, policy.resource)),
        )
      }
      // The places a resource leads to through a link are a separate pass that can only refuse, as Permission tries
      // them: merged into the aliases, an allow written for a lead's spelling would lift a deny of the resource. A
      // policy for the path as an untrusted project spells it meets the call here, since its resource is the real
      // place the link leads to (class 3). The spellings of one place are one subject, as for a rule, so a later allow
      // for the project's spelling of a place lifts a broad deny of it, while a second place is decided on its own.
      const refused = subject.resources
        .flatMap((resource) => [
          decide([resource, ...(subject.aliases?.[resource] ?? [])]),
          ...(subject.leads?.[resource] ?? []).map((spellings) => decide(spellings)),
        ])
        .find((policy) => policy?.effect === "deny")
      return refused === undefined ? undefined : `Blocked by ${refused.by}`
    }
    // The checks that run no plugin hook (the editor field, the file-change reminder, the shell guard's probes) take the
    // same decision from here, so a policy refuses a file there as it refuses the tool (classes 3 and 8).
    yield* permissionPolicy.install(refusal, (mode) => PermissionPolicy.modeRefusal(policies(), mode))
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        const message = refusal(event)
        if (message === undefined) return
        event.effect = "deny"
        event.message = message
      }),
    )
  }),
})
