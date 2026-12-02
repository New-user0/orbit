import { describe, expect } from "bun:test"
import { Orbit } from "@orbit/client/promise"
import { Clock, Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "../../../core/test/lib/effect"
import { ACPCatalog } from "../../src/acp/catalog"
import {
  buildAgent,
  ephemeralEvent,
  planAgent,
  startWire,
  testModel,
  type Wire,
  type WireOptions,
} from "./wire-fixture"

describe("acp catalog service", () => {
  it.effect("coalesces reloads requested during a reload into one more load", () => {
    const gate = { held: false, release: Promise.withResolvers<void>() }
    return withCatalog(
      {
        fetch: (request) =>
          request.path === "/api/agent" && gate.held ? gate.release.promise.then(() => undefined) : undefined,
      },
      (acp) =>
        Effect.gen(function* () {
          const catalog = yield* ACPCatalog.Service
          yield* catalog.get("/workspace")
          gate.held = true

          const running = yield* catalog.reload("/workspace").pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => acp.until(() => requests(acp, "/api/agent") === 2, "the held reload"))
          const queued = yield* Effect.all(
            [0, 1].map(() => catalog.reload("/workspace").pipe(Effect.forkChild({ startImmediately: true }))),
          )
          acp.server.catalog.agents = [planAgent, buildAgent]
          gate.held = false
          gate.release.resolve()
          yield* Fiber.join(running)
          yield* Fiber.joinAll(queued)

          expect(reads(acp, "agent")).toBe(3)
          expect((yield* catalog.get("/workspace")).defaultModeID).toBe("plan")
        }),
    )
  })

  it.effect("keeps the previous catalog when a reload fails", () => {
    const failing = { model: false }
    return withCatalog(
      {
        fetch: (request) =>
          failing.model && request.path === "/api/model"
            ? Response.json({ name: "ModelsNotReadyError", data: { message: "catalog is warming" } }, { status: 503 })
            : undefined,
      },
      () =>
        Effect.gen(function* () {
          const catalog = yield* ACPCatalog.Service
          const before = yield* catalog.get("/workspace")
          failing.model = true

          yield* catalog.reload("/workspace")

          expect(yield* catalog.get("/workspace")).toBe(before)
        }),
    )
  })

  // The model and agent routes answer once the Location's plugins are applied, so an empty list is the answer and not
  // a state that passes: one read decides, with no timer, and the refusal is typed (FU-M5-021). The test clock never
  // moves in these rows unless a row moves it, so a load that waits on a timer never ends.
  it.effect("an empty model list is answered by one read, at once", () =>
    withCatalog({}, (acp) =>
      Effect.gen(function* () {
        const catalog = yield* ACPCatalog.Service
        acp.server.catalog.models = []

        const loading = yield* catalog.get("/workspace").pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* settled(loading, "the load to end with the test clock held still")
        const error = yield* Fiber.join(loading)

        expect(error).toMatchObject({ _tag: "ACPCatalogUnavailableError", reason: "models" })
        expect(reads(acp, "model")).toBe(1)
        expect(yield* Clock.currentTimeMillis).toBe(0)
      }),
    ),
  )

  // Forced timing: model.updated is sent the moment the failed load ends, while no entry for the folder exists, so it
  // reaches no reload. The next get does not depend on it: a failed load is not kept, and that get reads again.
  it.effect("a model.updated that fires right after the failed read is used by the next get", () =>
    withCatalog({}, (acp) =>
      Effect.gen(function* () {
        const catalog = yield* ACPCatalog.Service
        acp.server.catalog.models = []

        const failed = yield* catalog.get("/workspace").pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        yield* settled(failed, "the empty load to fail with the test clock held still")
        expect(yield* Fiber.join(failed)).toMatchObject({ _tag: "ACPCatalogUnavailableError", reason: "models" })
        acp.server.send(ephemeralEvent("model.updated", {}, { directory: "/workspace" }))
        acp.server.catalog.models = [testModel]

        const loaded = yield* catalog.get("/workspace")

        expect(loaded.defaultModel).toEqual({ providerID: "test", id: "test-model", variant: "default" })
        expect(reads(acp, "model")).toBe(2)
      }),
    ),
  )

  // Forced timing: the server holds the model read, as it does while the Location's plugins activate. The load sets no
  // client-side timeout on that one read: the test clock passes 30 seconds before the answer, and the read still decides.
  // The removal of the old retry cap is pinned by 'an empty model list is answered by one read, at once'.
  it.effect("a held model read has no client-side timeout", () => {
    const gate = { held: true, release: Promise.withResolvers<void>() }
    return withCatalog(
      {
        fetch: (request) =>
          request.path === "/api/model" && gate.held ? gate.release.promise.then(() => undefined) : undefined,
      },
      (acp) =>
        Effect.gen(function* () {
          const catalog = yield* ACPCatalog.Service
          const loading = yield* catalog.get("/workspace").pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => acp.until(() => requests(acp, "/api/model") === 1, "the held model read"))

          yield* TestClock.adjust("30 seconds")
          expect(loading.pollUnsafe()).toBeUndefined()
          gate.held = false
          gate.release.resolve()
          const loaded = yield* Fiber.join(loading)

          expect(loaded.defaultModel).toEqual({ providerID: "test", id: "test-model", variant: "default" })
          expect(requests(acp, "/api/model")).toBe(1)
          expect(reads(acp, "model")).toBe(1)
        }),
    )
  })

  // Forced timing: the caller is interrupted while the model read is held. Its wait ends at once, but the load it started
  // is shared and goes on, so a get that comes next joins it without a second read; when the read then answers with no
  // model, the failure is not kept, and a later get reads again.
  it.effect("an interrupted caller stops waiting; the shared read goes on and its failure is not kept", () => {
    const gate = { held: true, release: Promise.withResolvers<void>() }
    return withCatalog(
      {
        fetch: (request) =>
          request.path === "/api/model" && gate.held ? gate.release.promise.then(() => undefined) : undefined,
      },
      (acp) =>
        Effect.gen(function* () {
          const catalog = yield* ACPCatalog.Service
          acp.server.catalog.models = []
          const interrupted = yield* catalog.get("/workspace").pipe(Effect.forkChild({ startImmediately: true }))
          yield* Effect.promise(() => acp.until(() => requests(acp, "/api/model") === 1, "the held model read"))

          yield* Fiber.interrupt(interrupted)
          expect(Exit.hasInterrupts(yield* Fiber.await(interrupted))).toBe(true)

          const joined = yield* catalog
            .get("/workspace")
            .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
          gate.held = false
          gate.release.resolve()
          yield* settled(joined, "the held load to fail with the test clock held still")
          expect(yield* Fiber.join(joined)).toMatchObject({ _tag: "ACPCatalogUnavailableError", reason: "models" })
          expect(requests(acp, "/api/model")).toBe(1)

          acp.server.catalog.models = [testModel]
          const loaded = yield* catalog.get("/workspace")

          expect(loaded.defaultModel).toEqual({ providerID: "test", id: "test-model", variant: "default" })
          expect(reads(acp, "model")).toBe(2)
        }),
    )
  })
})

function withCatalog<A, E>(options: WireOptions, body: (acp: Wire) => Effect.Effect<A, E, ACPCatalog.Service>) {
  return Effect.acquireRelease(
    Effect.promise(() => startWire(options)),
    (acp) => Effect.promise(() => acp[Symbol.asyncDispose]()),
  ).pipe(
    Effect.flatMap((acp) =>
      body(acp).pipe(
        Effect.provideServiceEffect(ACPCatalog.Service, ACPCatalog.make(Orbit.make({ baseUrl: acp.server.url }))),
      ),
    ),
  )
}

// Catalog reads are real HTTP, so this waits in real time, with the test clock held still, for the fiber to end. It
// fails after 5 real seconds rather than at the test's own timeout.
function settled<A, E>(fiber: Fiber.Fiber<A, E>, description: string) {
  const deadline = Date.now() + 5_000
  return TestClock.withLive(Effect.sleep("5 millis")).pipe(
    Effect.repeat({ until: () => fiber.pollUnsafe() !== undefined || Date.now() > deadline }),
    Effect.andThen(
      Effect.sync(() => {
        if (fiber.pollUnsafe() === undefined) throw new Error(`timed out waiting for ${description}`)
      }),
    ),
  )
}

function reads(acp: Wire, kind: "model" | "agent") {
  return acp.server.catalogReads.filter((read) => read.kind === kind).length
}

function requests(acp: Wire, path: string) {
  return acp.server.requests.filter((request) => request.path === path).length
}
