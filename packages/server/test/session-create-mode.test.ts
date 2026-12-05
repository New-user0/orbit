// clients-ux-18, creating a session in a mode (spec §2a.2): `session.create` takes `permission_mode` and `allow_bypass`,
// and an unavailable mode fails the create before any row or event exists, with the typed 403 or 400 every client reads
// (classes 12 and 13). Bypass availability is a launch fact carried by the create field, never a config key a folder
// could supply (class 8). Every row drives the real `session.create` route of the real server.
import { expect, setDefaultTimeout, test } from "bun:test"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, modeOf, type ModeServer, selectMode, startModeServer } from "./fixture/mode-http"

setDefaultTimeout(60_000)

async function withServer(
  files: Parameters<typeof modeFiles>[1],
  options: Parameters<typeof startModeServer>[1],
  body: (server: ModeServer) => Promise<void>,
) {
  await using tmp = await tmpdir("orbit-mode-create-")
  await modeFiles(tmp.path, files)
  const server = await startModeServer(tmp.path, options)
  try {
    await body(server)
  } finally {
    await server.close()
  }
}

const listed = async (server: ModeServer) => {
  const answer = await server.request("GET", `/api/session?directory=${encodeURIComponent(server.repo)}`)
  expect(answer.status).toBe(200)
  return (answer.body.data as unknown as ReadonlyArray<{ id: string }>).map((session) => session.id)
}

// T5: the mode is checked before the session exists. Mutation: create first and check after, and the refused create
// leaves a session behind.
test("creating in an unavailable mode creates nothing", async () => {
  await withServer({ managed: { disable_bypass_permissions: true } }, {}, async (server) => {
    const feed = await server.feed()
    const before = await listed(server)
    const rows = [
      { mode: "bypass", status: 403, tag: "PermissionModeForbiddenError", reason: "managed" },
      { mode: "auto", status: 400, tag: "PermissionModeUnavailableError", reason: "unsupported" },
    ]
    for (const row of rows) {
      const refused = await server.request("POST", "/api/session", {
        location: { directory: server.repo },
        title: "refused",
        permission_mode: row.mode,
      })
      expect(refused.status).toBe(row.status)
      expect(refused.body).toMatchObject({ _tag: row.tag, mode: row.mode, reason: row.reason })
    }
    // Control (class 14): a mode policy leaves alone starts the session in it, plan as the plan agent. Its
    // `session.created` is the only one the stream carries, so the refused creates published none.
    const created = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      title: "plan",
      permission_mode: "plan",
    })
    expect(created.status).toBe(200)
    const planned = String(created.body.data?.id)
    expect(created.body.data).toMatchObject({ agent: "plan" })
    expect((await modeOf(server, planned)).body.data).toMatchObject({ mode: "plan", root: planned })
    await feed.until(
      (events) => events.some((event) => event.type === "session.created" && event.data.sessionID === planned),
      "the control session",
    )
    expect(
      feed.events.filter((event) => event.type === "session.created").map((event) => event.data.sessionID),
    ).toEqual([planned])
    expect((await listed(server)).toSorted()).toEqual([...before, planned].toSorted())
  })
})

test.todo("orb mcp serve sets the mode through the same check (clients-ux-51)")

// T5 row: bypass with `allow_bypass: false` is refused at create as `session.permissionMode.set` refuses it, 400
// `bypass_in_use`, and creates nothing. Mutation: drop the create door's check, and the create answers 403 `not_allowed`.
test("creating in bypass with allow_bypass false is refused as set refuses it", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const refused = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      title: "refused",
      permission_mode: "bypass",
      allow_bypass: false,
    })
    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({ _tag: "InvalidRequestError", kind: "bypass_in_use" })
    expect(await listed(server)).toEqual([])
    // The other door answers the same pair the same way.
    const sessionID = await createSession(server)
    const set = await selectMode(server, sessionID, { mode: "bypass", allow_bypass: false })
    expect(set.status).toBe(400)
    expect(set.body).toMatchObject({ _tag: "InvalidRequestError", kind: "bypass_in_use" })
    // Control (class 14): the pair with `allow_bypass: true`, or without it, starts the session in bypass. Its
    // `session.created` and the first session's are the only ones the stream carries, so the refused create published none.
    const given = await createSession(server, { permission_mode: "bypass", allow_bypass: true })
    const requested = await createSession(server, { permission_mode: "bypass" })
    for (const id of [given, requested])
      expect((await modeOf(server, id)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
    await feed.until(
      (events) => events.some((event) => event.type === "session.created" && event.data.sessionID === requested),
      "the control sessions",
    )
    expect(
      feed.events.filter((event) => event.type === "session.created").map((event) => event.data.sessionID),
    ).toEqual([sessionID, given, requested])
  })
})

// T5 row: a configured bypass with `allow_bypass: false` starts the session in default with a notice, as a configured
// mode that is unavailable does. Mutation: make bypass available at creation whatever `allow_bypass` says, and the
// session starts in bypass with bypass available.
test("a configured bypass with allow_bypass false starts the session in default", async () => {
  await withServer({ user: { permission_mode: "bypass" } }, {}, async (server) => {
    const withheld = await createSession(server, { allow_bypass: false })
    expect((await modeOf(server, withheld)).body.data).toMatchObject({
      mode: "default",
      allow_bypass: false,
      notice:
        "The bypass permission mode was not made available when this session was created, so the session started in default.",
    })
    // Control (class 14): without `allow_bypass`, the configured bypass applies.
    const configured = await createSession(server)
    expect((await modeOf(server, configured)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
  })
})

// T8: no config key makes bypass available or picks the starting mode under the plan's `session.*` names: the only
// starting-mode key is `permission_mode` (permissions-5b, withheld from an untrusted folder), and bypass availability
// comes only from the create field. Whatever the config loader does with the unknown keys, they reach no field.
const keys = { session: { allow_bypass: true, permission_mode: "bypass" } }

test("no config key sets allow_bypass", async () => {
  // A trusted project and the person's own config: the session starts in default without bypass.
  await withServer({ project: keys, user: keys }, {}, async (server) => {
    const sessionID = await createSession(server)
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "default", allow_bypass: false })
  })
  // An untrusted project is refused at create (trust-first), and nothing is created.
  await withServer({ project: keys }, { trusted: false }, async (server) => {
    const refused = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      title: "untrusted",
    })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ _tag: "UntrustedFolderError" })
    expect(await listed(server)).toEqual([])
  })
})

// Control (class 14): the create field is what makes bypass available.
test("no config key sets allow_bypass: control, the create field makes bypass available", async () => {
  await withServer({}, {}, async (server) => {
    const sessionID = await createSession(server, { allow_bypass: true })
    const state = (await modeOf(server, sessionID)).body.data
    expect(state).toMatchObject({ mode: "default", allow_bypass: true })
    expect(state?.available).toContain("bypass")
  })
})
