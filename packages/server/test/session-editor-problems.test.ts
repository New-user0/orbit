import { expect, setDefaultTimeout } from "bun:test"
import path from "path"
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

// clients-ux-21 part 3, coordinator decision of 17 Dec (class 7, resource): the prompt route takes an editor field with
// up to 1000 problems and keeps them on the user message; a field with 1001 is refused with the typed error and admits
// nothing. Entry point: the real prompt route. Mutation: drop the schema's cap.
it.live("admits an editor field at the problems cap and refuses one past it", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-session-editor-problems-")))
    const id = SessionMessage.ID.create()
    const execution = Layer.effect(
      SessionExecution.Service,
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        return SessionExecution.Service.of({
          active: Effect.succeed(new Set()),
          isActive: () => Effect.succeed(false),
          resume: () => Effect.void,
          wake: (sessionID) => bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id }).pipe(Effect.asVoid),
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
    const request = (url: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://orbit.local${url}`, {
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
    const messages = () => request(`/api/session/${sessionID}/message?order=asc`)
    const editor = (count: number) => ({
      path: path.join(tmp.path, "a.ts"),
      problems: Array.from({ length: count }, (_, index) => ({
        line: index + 1,
        column: 1,
        severity: "warning",
        message: "m",
      })),
    })

    expect(yield* prompt({ id, text: "Too many", editor: editor(1001) })).toMatchObject({
      status: 400,
      body: { _tag: "InvalidRequestError" },
    })
    expect((yield* messages()).body.data).toEqual([])

    const accepted = yield* prompt({ id, text: "At the cap", editor: editor(1000) })
    expect(accepted.status).toBe(200)
    const stored = (yield* messages()).body.data as ReadonlyArray<{ editor?: { problems?: unknown[] } }>
    expect(stored).toHaveLength(1)
    expect(stored[0].editor?.problems).toHaveLength(1000)
  }),
)
