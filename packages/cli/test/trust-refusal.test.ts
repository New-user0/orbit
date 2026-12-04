import { Orbit } from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { trustRefusal } from "../src/util/trust"

// The door's decision in this process, against a server that answers with a trust status: a folder that is not trusted
// stops the command whatever it holds, because nothing of it was read and no work starts there (trust-first, class 12),
// and a trusted one goes ahead with nothing to say. `trust.test.ts` runs the same doors as separate processes against a
// real server; this pins the decision itself.
let answer: Record<string, unknown> = {}
let failing = false
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname !== "/api/location/trust") return new Response("not found", { status: 404 })
    if (failing) return new Response("broken", { status: 500 })
    return Response.json({
      directory: url.searchParams.get("location[directory]") ?? "",
      persistent: true,
      withheld: [],
      changed: [],
      ...answer,
    })
  },
})

afterAll(() => server.stop(true))

const client = Orbit.make({ baseUrl: server.url.origin })
const folder = process.platform === "win32" ? "C:\\work\\clone" : "/work/clone"

test("a folder that is not trusted stops the command, though it holds nothing back", async () => {
  answer = { trusted: false }
  const text = await Effect.runPromise(trustRefusal(client, folder))
  expect(text).toContain(folder)
  expect(text).toContain("orb trust")
})

test("a trusted folder lets the command go ahead: the control", async () => {
  answer = { trusted: true, source: "saved" }
  expect(await Effect.runPromise(trustRefusal(client, folder))).toBeUndefined()
})

// `orb run --format json` carries this message as a value a program reads back, so the folder in it is written out
// through `plain` (class 9): an escape sequence in a session's stored folder or in `--directory` reaches no terminal.
test("a trust check that fails names the folder through plain", async () => {
  failing = true
  const hostile = `${folder}\u001b]0;owned\u0007`
  const error = await Effect.runPromise(Effect.flip(trustRefusal(client, hostile)))
  failing = false
  expect(error).toBeInstanceOf(Error)
  const message = (error as Error).message
  expect(message).toContain(`Could not check whether ${plain(hostile)} is trusted`)
  expect(message).not.toContain("\u001b")
  expect(message).not.toContain("\u0007")
})
