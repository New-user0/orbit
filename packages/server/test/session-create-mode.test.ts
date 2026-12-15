// clients-ux-18, creating a session in a mode (spec §2a.2): `session.create` takes `permission_mode` and `allow_bypass`,
// and an unavailable mode fails the create before any row or event exists, with the typed 403 or 400 every client reads
// (classes 12 and 13). Bypass availability comes only from the ways `PermissionMode.Inputs.allowBypass` lists, none of
// them a config key an untrusted folder could supply (class 8); this file pins those of a create and a selection. Every
// row drives the real routes of the real server.
import { expect, setDefaultTimeout, test } from "bun:test"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Permission } from "@orbit/schema/permission"
import { Schema } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, modeOf, type ModeServer, selectMode, startModeServer } from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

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
        "The bypass permission mode has not been made available to this session, so the session started in default.",
    })
    // Control (class 14): without `allow_bypass`, the configured bypass applies.
    const configured = await createSession(server)
    expect((await modeOf(server, configured)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
  })
})

// T8: keys under the plan's `session.*` names reach nothing: `session.allow_bypass` gives no bypass and
// `session.permission_mode` picks no starting mode, whatever the config loader does with the unknown keys. Bypass comes
// only from the ways `PermissionMode.Inputs.allowBypass` lists. At a create or a selection those are `allow_bypass`,
// and a session starting in bypass, requested or (with no mode requested) the configured `permission_mode`, which
// permissions-5b withholds from an untrusted folder; the table below pins every create and those selections. The run's
// undo and an import are the list's other ways, pinned where they live.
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

// Control (class 14): the create field, without any config, makes bypass available.
test("no config key sets allow_bypass: control, the create field makes bypass available", async () => {
  await withServer({}, {}, async (server) => {
    const sessionID = await createSession(server, { allow_bypass: true })
    const state = (await modeOf(server, sessionID)).body.data
    expect(state).toMatchObject({ mode: "default", allow_bypass: true })
    expect(state?.available).toContain("bypass")
  })
})

// The one table of where bypass availability comes from, by the cells of `PermissionMode.Inputs.allowBypass`'s list,
// all through the real create, set and get routes. A create gives bypass when the session starts in bypass (the mode
// requested, or with none requested the configured one) or says `allow_bypass: true`, so a source with `creates` lists
// every create it can see: no mode and each mode of `PermissionMode.ring`, each with `allow_bypass` absent, true and
// false. The type makes a new mode a missing cell, and each cell's outcome is written out. `rows` adds the selections:
// the grant (G4) and the take-away (T1). After its requests each cell reads the session's state, then selects bypass,
// which must answer 200 exactly when the state lists bypass as available; a refused create must leave no session. The
// run's undo, a fork and an import are pinned where they live (T13 in `session-permission-mode.test.ts`, core
// `permission/mode.test.ts` and `session-transfer.test.ts`).
// Mutations: the `not_allowed` text that said bypass was decided when the session was created fails the T1 row, whose
// session was given bypass at creation; dropping the selection's grant fails both G4 rows; giving bypass for a
// configured bypass when another mode is requested fails the absent column of the person's own config; reading
// availability at creation with bypass given whatever `allow_bypass` says fails its no-mode `false` cell; and
// recording `allow_bypass` without asking policy fails every cell of the policy source that reads it.
const notAllowed = "The bypass permission mode has not been made available to this session"
const policyOff = "The bypass permission mode is turned off by organization policy"
const given = (mode: string) => ({ mode, allow_bypass: true, bypass: "available" })
const withheld = (mode: string, message: string, notice?: string) => ({
  mode,
  allow_bypass: false,
  ...(notice === undefined ? {} : { notice: `${notice}, so the session started in default.` }),
  bypass: { reason: message === notAllowed ? "not_allowed" : "managed", message },
})
const refused = (
  status: number,
  body: { readonly _tag: string; readonly reason?: string; readonly kind?: string },
) => ({
  refused: { status, ...body },
})
const inUse = refused(400, { _tag: "InvalidRequestError", kind: "bypass_in_use" })
const unsupported = refused(400, { _tag: "PermissionModeUnavailableError", reason: "unsupported" })
const managed = refused(403, { _tag: "PermissionModeForbiddenError", reason: "managed" })
type Want = ReturnType<typeof given> | ReturnType<typeof withheld> | ReturnType<typeof refused>
// `allow_bypass` absent, true and false, in that order.
const allows = [undefined, true, false] as const
const policy = { disable_bypass_permissions: true }
const ownBypass = { permission_mode: "bypass" }
const sources: ReadonlyArray<{
  readonly name: string
  readonly files: Parameters<typeof modeFiles>[1]
  readonly creates?: Record<"none" | Permission.Mode, readonly [absent: Want, allowed: Want, withheld: Want]>
  readonly rows?: ReadonlyArray<{
    readonly cell: string
    readonly create?: Record<string, unknown>
    readonly sets?: ReadonlyArray<Record<string, unknown>>
    readonly want: Want
  }>
}> = [
  {
    name: "no config",
    files: {},
    creates: {
      none: [withheld("default", notAllowed), given("default"), withheld("default", notAllowed)],
      default: [withheld("default", notAllowed), given("default"), withheld("default", notAllowed)],
      "accept-edits": [
        withheld("accept-edits", notAllowed),
        given("accept-edits"),
        withheld("accept-edits", notAllowed),
      ],
      plan: [withheld("plan", notAllowed), given("plan"), withheld("plan", notAllowed)],
      bypass: [given("bypass"), given("bypass"), inUse],
      auto: [unsupported, unsupported, unsupported],
      "dont-ask": [withheld("dont-ask", notAllowed), given("dont-ask"), withheld("dont-ask", notAllowed)],
    },
    rows: [
      {
        cell: "G4 allow_bypass selecting default",
        sets: [{ mode: "default", allow_bypass: true }],
        want: given("default"),
      },
      {
        cell: "G4 allow_bypass selecting bypass",
        sets: [{ mode: "bypass", allow_bypass: true }],
        want: given("bypass"),
      },
      {
        cell: "T1 a selection with allow_bypass false, after allow_bypass at create",
        create: { allow_bypass: true },
        sets: [{ mode: "default", allow_bypass: false }],
        want: withheld("default", notAllowed),
      },
    ],
  },
  {
    // A configured bypass is the mode the session starts in only when the create requests none.
    name: "the person's own config starts in bypass",
    files: { user: ownBypass },
    creates: {
      none: [given("bypass"), given("bypass"), withheld("default", notAllowed, notAllowed)],
      default: [withheld("default", notAllowed), given("default"), withheld("default", notAllowed)],
      "accept-edits": [
        withheld("accept-edits", notAllowed),
        given("accept-edits"),
        withheld("accept-edits", notAllowed),
      ],
      plan: [withheld("plan", notAllowed), given("plan"), withheld("plan", notAllowed)],
      bypass: [given("bypass"), given("bypass"), inUse],
      auto: [unsupported, unsupported, unsupported],
      "dont-ask": [withheld("dont-ask", notAllowed), given("dont-ask"), withheld("dont-ask", notAllowed)],
    },
  },
  {
    name: "a trusted project starts in bypass",
    files: { project: ownBypass },
    rows: [{ cell: "G3 a trusted project's configured bypass", want: given("bypass") }],
  },
  {
    name: "session.* keys in the person's own and a trusted project's config",
    files: { user: keys, project: keys },
    rows: [{ cell: "N2 the session.* keys", want: withheld("default", notAllowed) }],
  },
  {
    name: "policy turns bypass off",
    files: { managed: policy },
    rows: [
      { cell: "N5 allow_bypass at create", create: { allow_bypass: true }, want: withheld("default", policyOff) },
      {
        cell: "N5 allow_bypass with a selection",
        sets: [{ mode: "default", allow_bypass: true }],
        want: withheld("default", policyOff),
      },
    ],
  },
  {
    name: "policy turns bypass off and the person's own config starts in bypass",
    files: { managed: policy, user: ownBypass },
    creates: {
      none: [
        withheld("default", policyOff, policyOff),
        withheld("default", policyOff, policyOff),
        withheld("default", policyOff, policyOff),
      ],
      default: [withheld("default", policyOff), withheld("default", policyOff), withheld("default", policyOff)],
      "accept-edits": [
        withheld("accept-edits", policyOff),
        withheld("accept-edits", policyOff),
        withheld("accept-edits", policyOff),
      ],
      plan: [withheld("plan", policyOff), withheld("plan", policyOff), withheld("plan", policyOff)],
      bypass: [managed, managed, inUse],
      auto: [unsupported, unsupported, unsupported],
      "dont-ask": [withheld("dont-ask", policyOff), withheld("dont-ask", policyOff), withheld("dont-ask", policyOff)],
    },
  },
]

for (const source of sources)
  test(`bypass availability comes from these ways and no other: ${source.name}`, async () => {
    const creates = source.creates
    const rows = [
      ...(creates === undefined
        ? []
        : (["none", ...PermissionMode.ring] as const).flatMap((requested) =>
            allows.map((allow, index) => ({
              cell: `a create ${requested === "none" ? "with no mode" : `in ${requested}`}, allow_bypass ${allow ?? "absent"}`,
              create: {
                ...(requested === "none" ? {} : { permission_mode: requested }),
                ...(allow === undefined ? {} : { allow_bypass: allow }),
              },
              sets: [],
              want: creates[requested][index],
            })),
          )),
      ...(source.rows ?? []),
    ]
    await withServer(source.files, {}, async (server) => {
      const got: unknown[] = []
      for (const row of rows) {
        const created = await server.request("POST", "/api/session", {
          location: { directory: server.repo },
          title: "permission mode",
          ...row.create,
        })
        if (created.status !== 200) {
          got.push({
            cell: row.cell,
            refused: {
              status: created.status,
              _tag: created.body._tag,
              ...(created.body.kind === undefined ? {} : { kind: created.body.kind }),
              ...(created.body.reason === undefined ? {} : { reason: created.body.reason }),
            },
          })
          continue
        }
        const sessionID = String(created.body.data?.id)
        const sets: number[] = []
        for (const payload of row.sets ?? []) sets.push((await selectMode(server, sessionID, payload)).status)
        const state = Schema.decodeUnknownSync(Permission.ModeState)((await modeOf(server, sessionID)).body.data)
        const refusal = state.unavailable.find((entry) => entry.mode === "bypass")
        const selected = await selectMode(server, sessionID, { mode: "bypass" })
        got.push({
          cell: row.cell,
          sets,
          mode: state.mode,
          allow_bypass: state.allow_bypass,
          ...(state.notice === undefined ? {} : { notice: state.notice }),
          bypass: state.available.includes("bypass")
            ? "available"
            : { reason: refusal?.reason, message: refusal?.message },
          selected:
            selected.status === 200
              ? 200
              : { status: selected.status, reason: selected.body.reason, message: selected.body.message },
        })
      }
      expect(got).toEqual(
        rows.map((row) =>
          "refused" in row.want
            ? { cell: row.cell, ...row.want }
            : {
                cell: row.cell,
                sets: (row.sets ?? []).map(() => 200),
                ...row.want,
                selected: typeof row.want.bypass === "string" ? 200 : { status: 403, ...row.want.bypass },
              },
        ),
      )
      // A refused create leaves no session behind.
      expect((await listed(server)).length).toBe(rows.filter((row) => !("refused" in row.want)).length)
    })
  })

// N3: an untrusted folder's starting bypass and `session.*` keys give nothing, because the create is refused
// (trust-first) before any session exists.
test("bypass availability comes from these ways and no other: N3 an untrusted project starts in bypass", async () => {
  await withServer({ project: { ...ownBypass, ...keys } }, { trusted: false }, async (server) => {
    const refused = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      title: "untrusted",
    })
    expect([refused.status, refused.body._tag]).toEqual([403, "UntrustedFolderError"])
    expect(await listed(server)).toEqual([])
  })
})
