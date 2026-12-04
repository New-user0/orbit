import { expect, test } from "bun:test"
import { isPermissionModeForbiddenError, isPermissionModeUnavailableError, Orbit } from "../src/promise/index"
import { forbidden, promiseModes, sessionID, state, unavailable } from "./fixture/permission-mode"

// clients-ux-18 T7 (class 13), the promise client: the server refuses an unavailable permission mode with one of two
// tagged errors, 403 `PermissionModeForbiddenError` when policy forbids it and 400 `PermissionModeUnavailableError` when it
// cannot run here, each with the core's `reason`, and the generated client hands the refusal to the caller under its tag,
// so every client can branch on the tag and read the reason without parsing text. Each row answers with the body the
// server encodes; the SDK's test (packages/sdk/test/permission-mode.test.ts) drives the same calls against a real
// server. The effect client's rows are in permission-mode-errors-effect.test.ts.

const answering = (body: unknown, status: number) => async () =>
  body === undefined ? new Response(null, { status }) : Response.json(body, { status })

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )

test.each([
  [forbidden, 403],
  [unavailable, 400],
] as const)(
  "the promise client hands a refusal of a set to the caller under its tag (row %#)",
  async (refusal, status) => {
    const client = Orbit.make({ baseUrl: "http://localhost:3000", fetch: answering(refusal, status) })
    const error = await rejection(promiseModes(client.session).set({ sessionID, mode: refusal.mode }))
    expect(error).toMatchObject(refusal)
    // The generated guards tell the two refusals apart by tag alone.
    expect([isPermissionModeForbiddenError(error), isPermissionModeUnavailableError(error)]).toEqual([
      refusal === forbidden,
      refusal === unavailable,
    ])
  },
)

// Control (class 14): an answer decodes to the state, with the modes a set would accept.
test("the promise client reads the state the server answers", async () => {
  const client = Orbit.make({ baseUrl: "http://localhost:3000", fetch: answering({ data: state }, 200) })
  expect(await promiseModes(client.session).get({ sessionID })).toEqual(state)
  expect(await promiseModes(client.session).set({ sessionID, mode: "accept-edits" })).toEqual(state)
})

// Class 7, an older server without the route: its bare 404 is a failure the caller sees, never a state that reads as
// default and allowed.
test("a server without the route fails the read rather than answer a mode", async () => {
  const client = Orbit.make({ baseUrl: "http://localhost:3000", fetch: answering(undefined, 404) })
  const error = await rejection(promiseModes(client.session).get({ sessionID }))
  expect(error).toBeDefined()
  expect(error).not.toHaveProperty("mode")
})
