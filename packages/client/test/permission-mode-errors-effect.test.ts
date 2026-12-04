import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { AbsolutePath, Location, Orbit } from "../src/effect/index"
import { effectModes, forbidden, sessionID, state, unavailable } from "./fixture/permission-mode"

// clients-ux-18 T7 (class 13), the effect client: it decodes only the errors a route declares, so these rows pin that
// `session.permissionMode.set` and `session.create` declare both mode refusals and hand them to the caller under their
// tags with the core's `reason`. An undeclared refusal reaches the caller as a ClientError, so the mutation that declares
// one generic `ForbiddenError` fails every row.

const answering = (body: unknown, status = 200) =>
  HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status }))))

test("the effect client fails a set or a create with the same tags and reasons", async () => {
  const run = (body: unknown, status: number, call: "set" | "create", mode: "bypass" | "auto") =>
    Effect.gen(function* () {
      const client = yield* Orbit.make({ baseUrl: "http://localhost:3000" })
      // The create field is written as the generated input will take it; asserted so it compiles before it exists.
      if (call === "create")
        return yield* client.session
          .create({
            location: Location.Ref.make({ directory: AbsolutePath.make("/projects/app") }),
            permission_mode: mode,
          } as Parameters<typeof client.session.create>[0])
          .pipe(Effect.flip)
      return yield* effectModes(client.session).set({ sessionID, mode }).pipe(Effect.flip)
    }).pipe(Effect.provideService(HttpClient.HttpClient, answering(body, status)), Effect.runPromise)
  for (const call of ["create", "set"] as const) {
    expect(await run(forbidden, 403, call, "bypass")).toMatchObject(forbidden)
    expect(await run(unavailable, 400, call, "auto")).toMatchObject(unavailable)
  }
})

// Control (class 14): an answer decodes to the state, with the modes a set would accept.
test("the effect client reads the state the server answers", async () => {
  const read = await Effect.gen(function* () {
    const client = yield* Orbit.make({ baseUrl: "http://localhost:3000" })
    return yield* effectModes(client.session).get({ sessionID })
  }).pipe(Effect.provideService(HttpClient.HttpClient, answering({ data: state })), Effect.runPromise)
  expect(read).toMatchObject(state)
})
