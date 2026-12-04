import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer, Queue, Schema } from "effect"
import { Browser } from "@orbit/plugin-browser/rpc"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Plugin } from "@orbit/core/plugin"
import { Rpc } from "@orbit/core/rpc"
import { Session } from "@orbit/core/session"
import { testEffect } from "../lib/effect"
import { build, check, documents, explore, loaded, originOf, rule } from "../lib/permission-floor"
import { agentsKnown, callTool, inSession, until } from "../lib/permission-mode-transform"

// The desktop browser under the deny floor. The browser plugin used to deny `browser` on every agent and allow it on an
// attached session's rules, relying on the session's later allow to undo the agent's deny. Under the floor an agent's
// deny holds over a session's allow, so an attached session was refused at stage `floor`. Each test runs the real
// Location services with the real browser plugin, attaches a browser over the plugin's own RPC as the desktop does, and
// calls the tool through the registry as the runner does.

const it = testEffect(Layer.empty)

setDefaultTimeout(60_000)

// The browser tools are deferred: the model reaches them through a Code Mode program, which sees a refusal as an error.
const PROGRAM = `try { return { ran: await tools.browser.tabs.list({}) } } catch (error) { return { refused: String(error?.message ?? error) } }`

describe("the desktop browser under the deny floor", () => {
  // Mutation: push `browser * deny` onto every agent again in `BrowserConnection.make` (the attached call is then refused
  // with "Permission denied" at stage `floor`, and the session with no browser is refused by the rules, not the browser).
  it.live("an attached session's browser call runs, and a session with no browser is refused by the browser", () =>
    Effect.gen(function* () {
      const made = yield* documents()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const attached = yield* sessions.create({ location: made.location })
        const alone = yield* sessions.create({ location: made.location })
        yield* desktop(attached.id)

        expect(yield* browse(attached.id, build)).toEqual({ ran: { tabs: [], focusedTabID: null } })
        expect(yield* answer(attached.id, build)).toEqual({ effect: "allow", stage: "allow" })

        // No browser: the rules allow the call as they allow any tool, and the browser refuses it.
        expect(refusal(yield* browse(alone.id, build))).toStartWith("[browser.disconnected]")
        expect(yield* answer(alone.id, build)).toEqual({ effect: "allow", stage: "allow" })
      }).pipe(Effect.provide(made.stack))
    }),
  )

  // An attachment's allow answers only the question that no rule wrote: the person's own deny of `browser`, and an agent
  // that denies what it does not name (Explore), still refuse an attached session. Control: the first test, where nothing
  // denies `browser` and the same call runs. Mutation: in `PermissionMatch.verdict`, let an allow of one list decide over
  // a deny of another (the attachment then lifts the deny and the call runs, in each of these tests).
  it.live("an attachment does not lift a deny that a rule wrote", () =>
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: [rule("browser", "*", "deny")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const attached = yield* sessions.create({ location: made.location })
        yield* loaded(attached.id, ["build"], [rule("browser", "*", "deny")])
        yield* desktop(attached.id)

        expect(refusal(yield* browse(attached.id, build))).toContain("Permission denied")
        expect(yield* answer(attached.id, build)).toEqual({ effect: "deny", stage: "floor" })
        const decided = yield* check({ sessionID: attached.id, agent: build, action: "browser", resources: ["*"] })
        expect(originOf(decided.rule)).toMatchObject({ source: "config", scope: "user" })
      }).pipe(Effect.provide(made.stack))
    }),
  )

  it.live("an attachment does not lift the deny of an agent that refuses what it does not name", () =>
    Effect.gen(function* () {
      const made = yield* documents()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const attached = yield* sessions.create({ location: made.location })
        yield* agentsKnown(attached.id, ["explore"])
        yield* desktop(attached.id)

        expect(refusal(yield* browse(attached.id, explore))).toContain("Permission denied")
        const decided = yield* check({ sessionID: attached.id, agent: explore, action: "browser", resources: ["*"] })
        expect({ effect: decided.effect, stage: decided.stage }).toEqual({ effect: "deny", stage: "floor" })
        // Explore's own deny of everything it does not name: no document here names `browser`.
        expect(decided.rule).toMatchObject({ action: "*", resource: "*", effect: "deny" })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

/** `Permission.check` of a browser call in the session as `agent`: the effect and the stage that decided. */
const answer = (sessionID: Session.ID, agent: Agent.ID) =>
  check({ sessionID, agent, action: "browser", resources: ["*"] }).pipe(
    Effect.map((result) => ({ effect: result.effect, stage: result.stage })),
  )

/** Lists the browser's tabs in the session as `agent`, through a Code Mode program: what the program returned. */
const browse = (sessionID: Session.ID, agent: Agent.ID) =>
  callTool(sessionID, agent, "Execute", { code: PROGRAM }).pipe(
    Effect.map((outcome): unknown =>
      outcome.kind === "ran" ? JSON.parse(outcome.execution.output.output) : { [outcome.kind]: outcome },
    ),
  )

/** The refusal a program caught, or what it returned instead. */
const refusal = (returned: unknown) =>
  typeof returned === "object" && returned !== null && "refused" in returned
    ? String(returned.refused)
    : JSON.stringify(returned)

/**
 * Attaches a desktop browser to the session over the plugin's RPC for as long as the calling scope is open, and answers
 * each command sent to it with an empty tab list, as the desktop app does. Returns once the attachment's allow is in the
 * session's rules, which is what an attached call is decided with.
 */
const desktop = (sessionID: Session.ID) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const rpc = yield* Rpc.Service
      const browser = rpc.client(Browser.Definition)
      const bus = yield* Bus.Service
      const sessions = yield* Session.Service
      const connectionID = crypto.randomUUID()
      const commands = yield* Queue.unbounded<string>()
      // `listen` returns once the listener is in place, so no command sent after it is missed.
      const unsubscribe = yield* bus.listen((event) => {
        if (event.type !== `rpc.${Browser.Definition.id}.control`) return Effect.void
        const control = Schema.decodeUnknownOption(Browser.Control)(event.data)
        if (control._tag === "None" || control.value.type !== "command" || control.value.connectionID !== connectionID)
          return Effect.void
        return Queue.offer(commands, control.value.requestID).pipe(Effect.asVoid)
      })
      yield* Effect.addFinalizer(() => unsubscribe)
      yield* Queue.take(commands).pipe(
        Effect.flatMap((requestID) =>
          browser.command({ sessionID, connectionID, requestID }).pipe(
            Effect.andThen(
              browser.result({
                sessionID,
                connectionID,
                requestID,
                outcome: { type: "success", result: { value: { tabs: [], focusedTabID: null }, files: [] } },
              }),
            ),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      )
      yield* browser.attach({ sessionID, connectionID, version: 4 }).pipe(Effect.forkScoped)
      yield* until(
        sessions
          .get(sessionID)
          .pipe(
            Effect.map(
              (session) =>
                session?.permissions?.some((rule) => rule.action === "browser" && rule.effect === "allow") ?? false,
            ),
          ),
      )
    }),
  )
