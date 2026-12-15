import { expect, test } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { Orbit } from "../src/effect/index"
import { sessionID } from "./fixture/permission-mode"

// clients-ux-3-p2 (§5.0 row 31), the effect client: `session.directories.set` sends the list to
// `PUT /api/session/:sessionID/directories` and takes the 204, and a refusal for a folder that is not trusted reaches the
// caller under its tag (class 13). Mutation: send the list under another key, or to another route (the request differs).
const refusal = {
  _tag: "UntrustedFolderError",
  directory: "/projects/app",
  persistent: true,
  message: "/projects/app is not trusted. Trust it with `orb trust`, or start `orb` there and answer the question.",
}

async function set(answer: (request: { method: string; url: string; body: unknown }) => Response) {
  const seen: { method: string; url: string; body: unknown }[] = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : undefined
      const sent = { method: request.method, url: request.url, body }
      seen.push(sent)
      return HttpClientResponse.fromWeb(request, answer(sent))
    }),
  )
  const result = await Effect.gen(function* () {
    const client = yield* Orbit.make({ baseUrl: "http://localhost:3000" })
    return yield* client.session.directories.set({ sessionID, directories: ["/projects/shared", "~/docs"] }).pipe(
      Effect.flip,
      Effect.orElseSucceed(() => "set"),
    )
  }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.runPromise)
  return { result, seen }
}

test("the effect client sets a session's directories with one PUT and takes the 204", async () => {
  const answered = await set(() => new Response(null, { status: 204 }))
  expect(answered.result).toBe("set")
  expect(answered.seen).toEqual([
    {
      method: "PUT",
      url: `http://localhost:3000/api/session/${sessionID}/directories`,
      body: { directories: ["/projects/shared", "~/docs"] },
    },
  ])
})

test("the effect client hands an untrusted folder's refusal of the PUT to its caller under its tag", async () => {
  const answered = await set(() => Response.json(refusal, { status: 403 }))
  expect(answered.result).toMatchObject({ _tag: "UntrustedFolderError", directory: "/projects/app" })
})
