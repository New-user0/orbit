import { describe, expect, setDefaultTimeout } from "bun:test"
import { Deferred, Effect, Exit, Layer, Queue, Schema, Scope } from "effect"
import { Browser } from "@orbit/plugin-browser/rpc"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { CodeModeCatalog } from "@orbit/core/codemode/catalog"
import { CodeModeInstructions } from "@orbit/core/codemode/instructions"
import { Plugin } from "@orbit/core/plugin"
import { Rpc } from "@orbit/core/rpc"
import { Session } from "@orbit/core/session"
import { SessionContext } from "@orbit/core/session/context"
import { testEffect } from "../lib/effect"
import { build, check, documents, explore, loaded, originOf, rule } from "../lib/permission-floor"
import { agentsKnown, callTool, inSession } from "../lib/permission-mode-transform"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// The desktop browser under the deny floor. The browser plugin used to deny `browser` on every agent and allow it on an
// attached session's rules, relying on the session's later allow to undo the agent's deny. Under the floor an agent's
// deny holds over a session's allow, so the plugin writes no deny: its tools are offered only to a session with a
// browser attached (`Tool.Options.available`), and the attachment's allow answers only the question that no rule wrote.
// Each test runs the real Location services with the real browser plugin, attaches a browser over the plugin's own RPC
// as the desktop does, and reads the tools as the runner does.

const it = testEffect(Layer.empty)

setDefaultTimeout(CORE_STALL_LIMIT)

// The browser tools are deferred: the model reaches them through a Code Mode program, which sees a refusal as an error.
const PROGRAM = `try { return { ran: await tools.browser.tabs.list({}) } } catch (error) { return { refused: String(error?.message ?? error) } }`

describe("the desktop browser tools are offered only to a session with a browser attached", () => {
  // One session gets a browser, which is replaced and then ends; another session never gets one. At each moment the
  // session context, which builds each step's tool list, offers the browser namespace in the Code Mode catalog to the
  // attached session alone, and the other session's Code Mode instructions keep the length they had before any browser.
  // Mutations: leave `available` out of the browser tools' options (tools.ts), and the rows with no browser attached
  // fail; let `attached` (connection.ts) answer true for a session once attached, and the last row fails; build the
  // snapshot for no session in `SessionContext.select`, and the attached rows fail.
  it.live("offers the tools from the attachment until it ends, to the attached session alone", () =>
    Effect.gen(function* () {
      const made = yield* documents()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const attached = yield* sessions.create({ location: made.location })
        const bystander = yield* sessions.create({ location: made.location })
        yield* inSession(attached.id, Plugin.awaitActivation)
        const base = (yield* offered(bystander.id)).rendered
        const first = yield* Scope.make()
        const second = yield* Scope.make()
        // Each moment: what happens, then whether the attached session is offered the browser tools.
        const timeline = [
          ["before any browser attaches", Effect.void, false],
          ["once a browser attaches", desktop(attached.id).pipe(Scope.provide(first)), true],
          ["once a second browser replaces it", desktop(attached.id).pipe(Scope.provide(second)), true],
          ["once the replaced browser's connection ends", Scope.close(first, Exit.void), true],
          ["once the browser that replaced it ends", Scope.close(second, Exit.void), false],
        ] as const
        for (const [moment, act, attachedOffered] of timeline) {
          yield* act
          const seen = { attached: yield* offered(attached.id), bystander: yield* offered(bystander.id) }
          expect({
            moment,
            attached: seen.attached.namespace,
            bystander: seen.bystander.namespace,
            bystanderLength: seen.bystander.rendered.length,
          }).toEqual({ moment, attached: attachedOffered, bystander: false, bystanderLength: base.length })
          expect({ moment, mentions: seen.attached.rendered.includes("browser.tabs.list") }).toEqual({
            moment,
            mentions: attachedOffered,
          })
          if (!attachedOffered) expect(seen.attached.rendered).toBe(base)
        }
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("the desktop browser under the deny floor", () => {
  // Mutation: push `browser * deny` onto every agent again in `BrowserConnection.make` (the attached call is then refused
  // with "Permission denied" at stage `floor`).
  it.live("an attached session's browser call runs, and a session with no browser cannot reach the tools", () =>
    Effect.gen(function* () {
      const made = yield* documents()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const attached = yield* sessions.create({ location: made.location })
        const alone = yield* sessions.create({ location: made.location })
        yield* desktop(attached.id)

        expect(yield* browse(attached.id, build)).toEqual({ ran: { tabs: [], focusedTabID: null } })
        expect(yield* answer(attached.id, build)).toEqual({ effect: "allow", stage: "allow" })

        // No browser: the program finds no browser tools, so nothing is sent to a browser and no rule is asked.
        const unreached = refusal(yield* browse(alone.id, build))
        expect(unreached).not.toContain("[browser.")
        expect(unreached).not.toContain("Permission denied")
        expect(unreached).toContain("browser")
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

/**
 * What the session context offers the session for its next step: whether the Code Mode catalog holds the browser
 * namespace, and the Code Mode instructions the model reads.
 */
const offered = (sessionID: Session.ID) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const context = yield* SessionContext.Service
      const catalog = (yield* context.select(sessionID)).tools.codeModeCatalog
      if (catalog === undefined) return yield* Effect.die(new Error("Code Mode is off"))
      // The registered namespace stays in the catalog with no tools when none of its tools is offered, as it did when a
      // rule hid them; the model reads only namespaces that hold a tool.
      const listed = CodeModeCatalog.summarize(catalog, { budget: Infinity }).namespaces
      return {
        namespace: (listed.find((namespace) => namespace.name === "browser")?.count ?? 0) > 0,
        rendered: CodeModeInstructions.render(CodeModeCatalog.summarize(catalog)),
      }
    }),
  )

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
 * each command sent to it with an empty tab list, as the desktop app does. Returns once the plugin says the browser is
 * attached, which it says after the attachment is in place and its allow is in the session's rules. Closing the scope
 * ends the connection as the desktop does when it closes, and waits until the plugin has let the attachment go.
 */
const desktop = (sessionID: Session.ID) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      yield* Plugin.awaitActivation
      const rpc = yield* Rpc.Service
      const browser = rpc.client(Browser.Definition)
      const bus = yield* Bus.Service
      const connectionID = crypto.randomUUID()
      const commands = yield* Queue.unbounded<string>()
      const attached = yield* Deferred.make<void>()
      // `listen` returns once the listener is in place, so no control event sent after it is missed.
      const unsubscribe = yield* bus.listen((event) => {
        if (event.type !== `rpc.${Browser.Definition.id}.control`) return Effect.void
        const control = Schema.decodeUnknownOption(Browser.Control)(event.data)
        if (control._tag === "None" || control.value.connectionID !== connectionID) return Effect.void
        if (control.value.type === "attached") return Deferred.succeed(attached, undefined).pipe(Effect.asVoid)
        if (control.value.type !== "command") return Effect.void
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
      yield* Deferred.await(attached)
    }),
  )
