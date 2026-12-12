import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Exit, Layer } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { testEffect } from "../lib/effect"
import { agentRules, inSession, select } from "../lib/permission-mode-transform"
import {
  build,
  check,
  checkWith,
  type CheckResult,
  type Decision,
  documents,
  evaluateHook,
  loaded,
  originOf,
  plan,
  rule,
  saveAlways,
  slashed,
  type Stage,
} from "../lib/permission-floor"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3-p1: `Permission.check` decides an input without asking anyone. It creates no request, publishes nothing
// and runs no plugin hook, and it says which stage decided and, when a rule did, which rule, with the origin its loader
// stamped. `denied` and `allowed` are one-line wrappers over it with the answers they give today. Every test runs the
// real Session, the real Location services, the real config loader and the real managed settings files. Nothing here is
// about trust: the core preload trusts every folder, so the project's documents load.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

describe("permissions-3 test 4: check decides without asking", () => {
  // A plugin hook that dies is installed, so a check that reached the hooks would die. Control: `ask` with the same hook
  // dies. Mutation: route `check` through the evaluation with the hooks on (the rows then die), or let it create the
  // request (the pending list is then not empty).
  it.live("creates no request, publishes no question, runs no hook, and names the deciding rule with its origin", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: { permissions: [rule("Edit", "c/asked.txt", "ask"), rule("Edit", "c/refused.txt", "deny")] },
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Edit", "c/refused.txt", "deny")])
        yield* evaluateHook(session.id, () => Effect.die(new Error("a plugin hook ran during a check")))
        const bus = yield* Bus.Service
        const asked: unknown[] = []
        const unsubscribe = yield* bus.listen((event) =>
          event.type === Permission.Event.Asked.type ? Effect.sync(() => void asked.push(event.data)) : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const input = (resource: string): Permission.AssertInput => ({
          sessionID: session.id,
          agent: build,
          action: "Edit",
          resources: [resource],
          save: [resource],
        })

        const explicit = yield* check(input("c/asked.txt"))
        const refused = yield* check(input("c/refused.txt"))
        expect({ effect: explicit.effect, stage: explicit.stage }).toEqual({ effect: "ask", stage: "explicit-ask" })
        expect({ effect: refused.effect, stage: refused.stage }).toEqual({ effect: "deny", stage: "floor" })
        // The rule that decided, with the origin the config loader stamped: the person's own document.
        for (const [result, resource] of [
          [explicit, "c/asked.txt"],
          [refused, "c/refused.txt"],
        ] as const) {
          expect(result.rule).toMatchObject({ action: "Edit", resource })
          const origin = originOf(result.rule)
          expect(origin).toMatchObject({ source: "config", scope: "user" })
          expect(slashed(origin?.document ?? "")).toEndWith("config/orbit.json")
          expect(origin?.mark).toBeUndefined()
        }
        // Nothing was asked: no pending request and no `permission.asked` event.
        yield* inSession(
          session.id,
          Effect.gen(function* () {
            const permission = yield* Permission.Service
            expect(yield* permission.forSession(session.id)).toEqual([])
          }),
        )
        expect(asked).toEqual([])
        // The control: `ask` runs the hooks, and the hook that dies is there.
        const control = yield* inSession(
          session.id,
          Effect.gen(function* () {
            const permission = yield* Permission.Service
            return yield* Effect.exit(permission.ask(input("c/asked.txt")))
          }),
        )
        expect(Exit.isFailure(control)).toBe(true)
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3 test 5: the failure matrix of check (4.1, class 7)", () => {
  // Every row gives an explicit answer and none fails open. Mutation: return allow when the session is missing (the first
  // row then succeeds); answer a closed service with allow (the last row reads allow).
  it.live("each failure gives its own explicit answer", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: {
          permissions: [rule("Edit", "user/*", "deny")],
          experimental: { policies: [{ action: "permission", resource: "Edit:pol/*", effect: "deny" }] },
        },
        managed: {
          permissions: [rule("Edit", "man/*", "deny")],
          managed: { network: { denied_domains: ["blocked.example"] } },
        },
        files: {
          // A drop-in that does not parse costs only itself; the base file and the good drop-in still decide.
          "managed/managed-settings.d/10-broken.json": "{ this is not json",
          "managed/managed-settings.d/20-good.json": JSON.stringify({ permissions: [rule("Edit", "man2/*", "deny")] }),
        },
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Edit", "user/*", "deny")])
        // An agent whose rules a plugin's code wrote, with no origin: the rule joins the list it is in and still decides.
        yield* agentRules(session.id, { "t-code": [rule("*", "*", "allow"), rule("Edit", "code/*", "deny")] })
        const input = (resource: string, extra: Partial<Permission.AssertInput> = {}): Permission.AssertInput => ({
          sessionID: session.id,
          agent: build,
          action: "Edit",
          resources: [resource],
          ...extra,
        })
        const answer = (result: CheckResult) => ({ effect: result.effect, stage: result.stage })
        const missing = yield* Effect.exit(check(input("a.txt", { sessionID: Session.ID.create() })))
        const rows: Record<string, { effect: Decision; stage: Stage }> = {
          "an agent that is not there refuses everything": answer(
            yield* check(input("a.txt", { agent: Agent.ID.make("nobody") })),
          ),
          "a policy refuses without its plugin's hook running": answer(yield* check(input("pol/a.txt"))),
          "a managed denied domain refuses a fetch": answer(
            yield* check(input("https://blocked.example/a", { action: "WebFetch" })),
          ),
          "the managed base file decides beside a drop-in that does not parse": answer(
            yield* check(input("man/a.txt")),
          ),
          "the good drop-in decides beside the one that does not parse": answer(yield* check(input("man2/a.txt"))),
          "a rule a plugin's code wrote, with no origin, still decides": answer(
            yield* check(input("code/a.txt", { agent: Agent.ID.make("t-code") })),
          ),
        }
        expect(rows).toEqual({
          "an agent that is not there refuses everything": { effect: "deny", stage: "floor" },
          "a policy refuses without its plugin's hook running": { effect: "deny", stage: "policy" },
          "a managed denied domain refuses a fetch": { effect: "deny", stage: "network" },
          "the managed base file decides beside a drop-in that does not parse": { effect: "deny", stage: "managed" },
          "the good drop-in decides beside the one that does not parse": { effect: "deny", stage: "managed" },
          "a rule a plugin's code wrote, with no origin, still decides": { effect: "deny", stage: "floor" },
        })
        // A session that is not there is the typed error it is today, never an answer.
        expect(Exit.isFailure(missing)).toBe(true)
        if (Exit.isFailure(missing)) expect(String(missing.cause)).toContain("Session.NotFoundError")
        // A closed service refuses, with its own stage.
        const closed = yield* inSession(
          session.id,
          Effect.gen(function* () {
            const permission = yield* Permission.Service
            yield* permission.close
            return yield* checkWith(permission, input("a.txt"))
          }),
        )
        expect(answer(closed)).toEqual({ effect: "deny", stage: "closed" })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3 test 6: denied and allowed agree with check", () => {
  // Twelve inputs, one for each way an answer is reached. For each, `denied` is true exactly when `check` denies and
  // `allowed` exactly when it allows, and the effect is the one `denied` and `allowed` give today. Mutation: make `denied`
  // leave out the managed rules (the managed deny row then disagrees).
  it.live("the two non-asking checks are check's answer", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: {
          permissions: [rule("Edit", "agree/deny.txt", "deny"), rule("Edit", "agree/ask.txt", "ask")],
          experimental: { policies: [{ action: "permission", resource: "Edit:agree/policy.txt", effect: "deny" }] },
        },
        managed: {
          permissions: [
            rule("Edit", "agree/managed-deny.txt", "deny"),
            rule("Edit", "agree/managed-ask.txt", "ask"),
            rule("Edit", "agree/managed-allow.txt", "allow"),
          ],
          managed: { network: { denied_domains: ["blocked.example"] } },
        },
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          location: made.location,
          permissions: [rule("Edit", "agree/session-deny.txt", "deny")],
        })
        yield* loaded(session.id, ["build"], [rule("Edit", "agree/ask.txt", "ask")])
        yield* agentRules(session.id, { "t-plain": [] })
        yield* saveAlways(session.id, "Edit", ["agree/saved.txt"])
        const plain = Agent.ID.make("t-plain")
        const rows: ReadonlyArray<{ name: string; input: Partial<Permission.AssertInput>; effect: Decision }> = [
          { name: "a person's deny", input: { resources: ["agree/deny.txt"] }, effect: "deny" },
          { name: "a person's ask", input: { resources: ["agree/ask.txt"] }, effect: "ask" },
          { name: "the agent's own allow", input: { resources: ["agree/plain.txt"] }, effect: "allow" },
          { name: "the question nobody wrote", input: { agent: plain, resources: ["agree/plain.txt"] }, effect: "ask" },
          { name: "a managed deny", input: { resources: ["agree/managed-deny.txt"] }, effect: "deny" },
          { name: "a managed ask", input: { resources: ["agree/managed-ask.txt"] }, effect: "ask" },
          {
            name: "a managed allow over the question nobody wrote",
            input: { agent: plain, resources: ["agree/managed-allow.txt"] },
            effect: "allow",
          },
          { name: "a policy's refusal", input: { resources: ["agree/policy.txt"] }, effect: "deny" },
          {
            name: "a managed denied domain",
            input: { action: "WebFetch", resources: ["https://blocked.example/x"] },
            effect: "deny",
          },
          { name: "the session's deny", input: { resources: ["agree/session-deny.txt"] }, effect: "deny" },
          {
            name: "a saved always over the question nobody wrote",
            input: { agent: plain, resources: ["agree/saved.txt"] },
            effect: "allow",
          },
          { name: "the built-in .env ask", input: { action: "Read", resources: ["agree/.env"] }, effect: "ask" },
        ]
        const actual: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const row of rows) {
          const input: Permission.AssertInput = {
            sessionID: session.id,
            agent: build,
            action: "Edit",
            resources: [],
            ...row.input,
          }
          const answers = yield* inSession(
            session.id,
            Effect.gen(function* () {
              const permission = yield* Permission.Service
              return { denied: yield* permission.denied(input), allowed: yield* permission.allowed(input) }
            }),
          )
          const checked = yield* check(input)
          actual[row.name] = { ...answers, check: checked.effect }
          expected[row.name] = { denied: row.effect === "deny", allowed: row.effect === "allow", check: row.effect }
        }
        expect(actual).toEqual(expected)
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3-p1: the stage of an answer that a lift or a mode gave", () => {
  // `check` names what lifted the question nobody wrote: a managed allow (stage managed, with that rule), or the mode in
  // force (stage mode), and don't-ask's refusal is the mode's too, which `denied` does not count as a deny of the rules.
  // Mutation: stage a managed allow's lift as the rules' default, or a mode's lift as the rules' (the first two rows then
  // read default); let `denied` count don't-ask's refusal (the last row then reads true).
  it.live("a managed allow, a mode's lift and don't-ask each name their stage", () =>
    Effect.gen(function* () {
      const made = yield* documents({ managed: { permissions: [rule("Edit", "lift/managed.txt", "allow")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        // An agent with no rules: every edit is the question nobody wrote.
        yield* agentRules(session.id, { "t-plain": [] })
        const traits = { readOnly: false, requiresUserInteraction: false, mcp: false }
        const input = (resource: string): Permission.AssertInput => ({
          sessionID: session.id,
          agent: Agent.ID.make("t-plain"),
          action: "Edit",
          resources: [resource],
          traits,
        })
        const managed = yield* check(input("lift/managed.txt"))
        yield* select(session.id, "accept-edits")
        const lifted = yield* check(input("lift/mode.txt"))
        yield* select(session.id, "dont-ask")
        const refused = yield* check(input("lift/refused.txt"))
        const denied = yield* inSession(
          session.id,
          Effect.gen(function* () {
            const permission = yield* Permission.Service
            return yield* permission.denied(input("lift/refused.txt"))
          }),
        )
        expect({
          managed: { effect: managed.effect, stage: managed.stage, origin: originOf(managed.rule) },
          lifted: { effect: lifted.effect, stage: lifted.stage },
          refused: { effect: refused.effect, stage: refused.stage },
          denied,
        }).toEqual({
          managed: { effect: "allow", stage: "managed", origin: { source: "managed", document: made.written.managed } },
          lifted: { effect: "allow", stage: "mode" },
          refused: { effect: "deny", stage: "mode" },
          denied: false,
        })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3-p1: the rule behind a question nobody wrote", () => {
  // At the default stage `check` names the rule that asked, when a rule did: the built-in `external_directory * ask` for
  // a folder outside the project, and Plan's `Bash * ask`, the mode's. Plan's ask stays the mode's under bypass, which
  // lifts only a question nobody wrote (2.2), so the command is still asked. Mutations: end the combine with the
  // fallthrough in place of an ask that an allow may lift (both rules then read as no rule, and bypass lifts Plan's
  // ask); name no rule at the default stage (both rules read as no rule).
  it.live("the default folder question and Plan's command ask each name their rule, and bypass does not lift the mode's", () =>
    Effect.gen(function* () {
      const made = yield* documents({ beside: ["outside"] })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location, allowBypass: true })
        yield* loaded(session.id, ["build", "plan"], [])
        const traits = { readOnly: false, requiresUserInteraction: false, mcp: false }
        const seen = (result: CheckResult) => ({
          effect: result.effect,
          stage: result.stage,
          mark: originOf(result.rule)?.mark,
        })
        const folder = yield* check({
          sessionID: session.id,
          agent: build,
          action: "external_directory",
          resources: [path.join(made.root, "outside", "*")],
          traits,
        })
        const command = (resource: string) =>
          check({ sessionID: session.id, agent: plan, action: "Bash", resources: [resource], traits })
        const before = yield* command("ls")
        yield* select(session.id, "bypass")
        const bypassed = yield* command("ls -a")
        expect({ folder: seen(folder), command: seen(before), bypassed: seen(bypassed) }).toEqual({
          folder: { effect: "ask", stage: "default", mark: "default-ask" },
          command: { effect: "ask", stage: "default", mark: "mode" },
          bypassed: { effect: "ask", stage: "default", mark: "mode" },
        })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})
