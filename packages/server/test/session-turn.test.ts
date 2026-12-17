import { expect, setDefaultTimeout } from "bun:test"
import { Bus } from "@orbit/core/bus"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionMessage } from "@orbit/core/session/message"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Effect, Layer } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

it.live("takes turn options on a prompt and returns them, with the delivery, on the user message", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-session-turn-")))
    const ids = { first: SessionMessage.ID.create(), second: SessionMessage.ID.create() }
    // Deliver each admitted prompt, in order, the way the runner would, without a model.
    const execution = Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const pending = [ids.first, ids.second]
        return SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          resume: () => Effect.void,
          wake: (sessionID) =>
            Effect.suspend(() => {
              const inboxID = pending.shift()
              return inboxID ? bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID }) : Effect.void
            }).pipe(Effect.asVoid),
          interrupt: () => Effect.succeed(false),
          hold: () => Effect.void,
          release: () => Effect.void,
          awaitIdle: () => Effect.void,
        })
      }),
    )
    const handler = yield* ServerFetch.make(
      {
        app: { version: "test-version" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        models: { fetch: false },
        trust: { implicit: true },
      },
      {
        overrides: [
          SessionExecution.node.replace(
            makeGlobalNode({ service: SessionExecution.Service, layer: execution, deps: [Bus.node] }),
          ),
        ],
      },
    )
    const request = (path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://orbit.local${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: body === undefined ? undefined : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json()) as Record<string, unknown> }
      })
    const created = yield* request("/api/session", { location: { directory: tmp.path } })
    const sessionID = Session.ID.make((created.body.data as { id: string }).id)
    const prompt = (body: Record<string, unknown>) => request(`/api/session/${sessionID}/prompt`, body)
    const turn = {
      maxSteps: 3,
      maxCost: 0.25,
      maxTokens: 9_000,
      fallbackModel: { id: "backup", providerID: "provider", variant: "fast" },
    }

    // Options that are not valid are refused at the boundary, and admit nothing. A key the options do not define counts
    // as not valid: dropping it would admit the prompt with fewer limits than it asked for, and options with nothing
    // left in them lift the limits set earlier in the turn.
    for (const invalid of [
      { maxSteps: 0 },
      { maxCost: -1 },
      { maxCost: 0 },
      { maxTokens: 1.5 },
      { fallbackModel: "provider/backup" },
      { max_steps: 2 },
      { maxTurns: 9 },
      { maxSteps: 2, max_cost: 1 },
      { maxSteps: 2, fallbackModel: { id: "backup", providerID: "provider" }, maxCosts: 1 },
      { output: { schema: { type: "object" }, attempts: 0 } },
      { output: { schema: { type: "object" }, attempts: 21 } },
      { output: { schema: { type: "object" }, attempts: 1.5 } },
      { output: { attempts: 3 } },
      { output: { schema: { type: "object" }, retries: 3 } },
      { output: { schema: "not an object" } },
    ])
      expect(yield* prompt({ id: ids.first, text: "Refused", turn: invalid })).toMatchObject({
        status: 400,
        body: { _tag: "InvalidRequestError" },
      })
    expect((yield* request(`/api/session/${sessionID}/message?order=asc`)).body.data).toEqual([])

    // A schema that decodes but cannot be enforced is refused at admission with the problem and the field, and admits
    // nothing. Each goes as an item of its own: the server answers an item it refused with that refusal for
    // `Session.promptOutcomeMillis`, so its hooks run once (clients-ux-21-p3, coordinator decision of 17 Dec after review
    // round 2), as the last row shows through this route.
    const refusedID = SessionMessage.ID.create()
    for (const [id, schema, message] of [
      [refusedID, { type: "array" }, /"type": "object"/],
      [
        SessionMessage.ID.create(),
        { type: "object", properties: { a: { $ref: "https://example.com/a.json" } } },
        /outside the schema/,
      ],
      [SessionMessage.ID.create(), { type: "object", frobnicate: true }, /Unknown keyword "frobnicate"/],
    ] as const) {
      const refused = yield* prompt({ id, text: "Refused", turn: { output: { schema } } })
      expect(refused).toMatchObject({ status: 400, body: { _tag: "InvalidRequestError", field: "turn.output.schema" } })
      expect(String(refused.body.message)).toMatch(message)
    }
    const again = yield* prompt({ id: refusedID, text: "Limited work", turn })
    expect(again).toMatchObject({ status: 400, body: { _tag: "InvalidRequestError", field: "turn.output.schema" } })
    expect(String(again.body.message)).toMatch(/"type": "object"/)
    expect((yield* request(`/api/session/${sessionID}/message?order=asc`)).body.data).toEqual([])
    expect((yield* request(`/api/session/${sessionID}/inbox`)).body.data).toEqual([])

    const limited = yield* prompt({ id: ids.first, text: "Limited work", turn })
    expect(limited.status).toBe(200)
    expect(limited.body.data).toMatchObject({
      id: ids.first,
      delivery: "steer",
      payload: { text: "Limited work", turn },
    })
    const plain = yield* prompt({ id: ids.second, text: "Plain work", delivery: "queue" })
    expect(plain.status).toBe(200)
    expect((plain.body.data as { payload: object }).payload).not.toHaveProperty("turn")

    const messages = (yield* request(`/api/session/${sessionID}/message?order=asc`)).body.data as Array<
      Record<string, unknown>
    >
    expect(messages).toMatchObject([
      { id: ids.first, type: "user", text: "Limited work", turn, delivery: "steer" },
      { id: ids.second, type: "user", text: "Plain work", delivery: "queue" },
    ])
    expect(messages[1]).not.toHaveProperty("turn")
  }),
)
