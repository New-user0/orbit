import { expect, setDefaultTimeout } from "bun:test"
import { Session } from "@orbit/schema/session"
import { Effect, Schema } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

const SessionResponse = Schema.Struct({ data: Schema.toEncoded(Session.Info) })
const SessionsResponse = Schema.Struct({ data: Schema.Array(Schema.toEncoded(Session.Info)) })

it.live("creates a child at its parent's location and lists it under the parent", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      trust: { implicit: true },
    })
    const create = (body: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("http://orbit.local/api/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        expect(response.status).toBe(200)
        return Schema.decodeUnknownSync(SessionResponse)(await response.json()).data
      })
    const parent = yield* create({ title: "Parent" })
    const child = yield* create({ parentID: parent.id, title: "Child", location: { directory: "/unused" } })
    const response = yield* Effect.promise(() =>
      handler(new Request(`http://orbit.local/api/session?parentID=${parent.id}`)),
    )
    expect(response.status).toBe(200)
    const children = Schema.decodeUnknownSync(SessionsResponse)(yield* Effect.promise(() => response.json()))

    expect(child).toMatchObject({ parentID: parent.id, location: parent.location })
    expect(children.data.map((session) => session.id)).toEqual([child.id])
  }).pipe(Effect.scoped),
)

it.live("returns not found when creating a child of a missing session", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      trust: { implicit: true },
    })
    const parentID = Session.ID.create()
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://orbit.local/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ parentID, title: "Child" }),
        }),
      ),
    )
    expect(response.status).toBe(404)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "SessionNotFoundError",
      sessionID: parentID,
    })
  }).pipe(Effect.scoped),
)

// clients-ux-21 part 2, FU-M2-023 (class 9): the person, `orb run --title`, the SDK and ACP name a session through these
// routes, and every client and the session list show the title, so Session.create and Session.rename store it written
// out (StoredTitle.of): the escape that sets a terminal's title, the one that clears a line, U+009B and the right-to-left
// override come back as text, in the answer and in the stored session. Control: a plain title is stored as it is.
// Mutation: publish the raw title in Session.create, and the POST row stores the raw characters; in Session.rename, the
// PATCH row.
const hostile = "Fix \x1b]0;owned\x07 \x1b[2K\x9b the ‮build"
const written = "Fix \\x1b]0;owned\\x07 \\x1b[2K\\x9b the \\u{202e}build"
for (const [route, title, stored] of [
  ["POST /api/session", hostile, written],
  ["POST /api/session", "Fix the build", "Fix the build"],
  ["PATCH /api/session", hostile, written],
  ["PATCH /api/session", "Fix the build", "Fix the build"],
] as const)
  it.live(`${route} stores ${title === stored ? "a plain title" : "a title written out"}`, () =>
    Effect.gen(function* () {
      const handler = yield* ServerFetch.make({
        app: { version: "test" },
        database: { path: ":memory:" },
        fs: { filewatcher: false },
        trust: { implicit: true },
      })
      const call = (method: string, url: string, body?: unknown) =>
        Effect.promise(() =>
          handler(
            new Request(`http://orbit.local${url}`, {
              method,
              headers: { "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          ),
        )
      const read = (response: Response) =>
        Effect.promise(() => response.json()).pipe(
          Effect.map((body) => Schema.decodeUnknownSync(SessionResponse)(body).data),
        )
      const created = yield* call("POST", "/api/session", { title: route === "POST /api/session" ? title : "Before" })
      expect(created.status).toBe(200)
      const session = yield* read(created)
      if (route === "PATCH /api/session")
        expect((yield* call("PATCH", `/api/session/${session.id}`, { title })).status).toBe(204)
      const answered = route === "POST /api/session" ? session.title : stored
      expect([answered, (yield* read(yield* call("GET", `/api/session/${session.id}`))).title]).toEqual([
        stored,
        stored,
      ])
    }).pipe(Effect.scoped),
  )
