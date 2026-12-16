// clients-ux-18, the permission-mode API: `GET` and `POST /api/session/:sessionID/permission-mode`. The server checks
// everything before it changes anything and commits at most one selection under the root's selection lock; the answer is
// the state read after that commit (spec §2a.1). A child follows its root and cannot set its own mode (class 8). An
// unavailable mode is a typed 403 or 400 with the core's reason (classes 7 and 13). Every row drives the real routes of
// the real server (`ServerFetch.make`) and, where a prompt runs, the real session runner with a scripted model.
import { Database } from "bun:sqlite"
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { PermissionMode } from "@orbit/core/permission/mode"
import { PermissionModeNode } from "@orbit/core/permission/mode-node"
import { Event } from "@orbit/schema/config"
import { Location } from "@orbit/schema/location"
import { AbsolutePath } from "@orbit/schema/schema"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { Deferred, Effect, Layer, Stream } from "effect"
import type { LLMEvent } from "../../ai/src"
import { TestLLM } from "../../ai/src/testing"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import {
  createSession,
  type Feed,
  modeFiles,
  type ModeHost,
  modeOf,
  type ModeServer,
  noModeEvent,
  scriptedModel,
  selectMode,
  startModeServer,
} from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

/** A server over a new folder with `files`, closed and removed when `body` ends. */
async function withServer(
  files: Parameters<typeof modeFiles>[1],
  options: Parameters<typeof startModeServer>[1],
  body: (server: ModeServer) => Promise<void>,
) {
  await using tmp = await tmpdir("orbit-mode-api-")
  await modeFiles(tmp.path, files)
  const server = await startModeServer(tmp.path, options)
  try {
    await body(server)
  } finally {
    await server.close()
  }
}

/** Waits until the session's busy period is over, through the server's own wait route. */
const idle = async (server: ModeServer, sessionID: string) => {
  const waited = await server.request("POST", `/api/experimental/session/${sessionID}/wait`)
  expect(waited.status).toBe(204)
}

const prompt = async (server: ModeServer, sessionID: string, text: string) => {
  const admitted = await server.request("POST", `/api/session/${sessionID}/prompt`, { text })
  expect(admitted.status).toBe(200)
}

/** A model answer that is held until `release` is opened, then gives `events`. */
const held = (release: Deferred.Deferred<void>, events: ReadonlyArray<LLMEvent>) =>
  Stream.fromEffect(Deferred.await(release)).pipe(Stream.flatMap(() => Stream.fromIterable(events)))

/**
 * The person's config with the reference's default posture: the build agent asks before an edit, and a mode may lift
 * that ask (`fixture/posture-plugin`). Orbit's own build agent allows edits in default mode.
 */
const posture = { user: { plugins: [{ package: path.join(import.meta.dir, "fixture/posture-plugin") }] } }

const deferred = () => Effect.runSync(Deferred.make<void>())
const open = (gate: Deferred.Deferred<void>) => Effect.runSync(Deferred.succeed(gate, undefined))

const asked = (feed: Feed, sessionID: string) =>
  feed.events.filter((event) => event.type === "permission.asked" && event.data.sessionID === sessionID)
const replies = (feed: Feed, requestID: unknown) =>
  feed.events
    .filter((event) => event.type === "permission.replied" && event.data.requestID === requestID)
    .map((event) => event.data.reply)

test("get and set return the root's state", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const first = await createSession(server)
    const second = await createSession(server)

    const before = await modeOf(server, first)
    expect(before.status).toBe(200)
    expect(before.body.data).toMatchObject({ mode: "default", root: first, allow_bypass: false })

    // Mutation: answer with the state read before the commit, and the answer says default.
    const set = await selectMode(server, first, { mode: "accept-edits" })
    expect(set.status).toBe(200)
    expect(set.body.data).toMatchObject({ mode: "accept-edits", root: first, allow_bypass: false })
    await feed.until(() => feed.modes(first).length > 0, "the selection")
    expect(feed.modes(first)).toHaveLength(1)
    expect(feed.modes(first)[0]?.data).toMatchObject({ sessionID: first, mode: "accept-edits", source: "api" })
    expect((await modeOf(server, first)).body.data).toMatchObject({ mode: "accept-edits", root: first })

    // Control (class 14): another session's state is its own.
    expect((await modeOf(server, second)).body.data).toMatchObject({ mode: "default", root: second })

    // Row 4: the current mode again succeeds and publishes nothing (reference: a transition to the same mode returns
    // early).
    const again = await selectMode(server, first, { mode: "accept-edits" })
    expect(again.status).toBe(200)
    expect(again.body.data).toMatchObject({ mode: "accept-edits" })
    expect(await noModeEvent(server, feed, first, second)).toHaveLength(1)
  })
})

// Row 26: `available` lists the modes a set would accept now, in ring order, and `unavailable` every other mode with the
// core's reason, computed on each read.
test("get lists the modes a set would accept now and why the others are refused", async () => {
  const ring = ["default", "accept-edits", "plan", "bypass", "auto", "dont-ask"]
  // Each refusal carries the core's own text, which a client shows as it is: the reason alone tells a person nothing.
  const texts: Record<string, string> = {
    not_allowed: "The bypass permission mode has not been made available to this session",
    unsupported: "The auto permission mode cannot be used yet: nothing here can decide its requests",
    managed: "The bypass permission mode is turned off by organization policy",
  }
  const refusal = (mode: string, reason: string) => ({ mode, reason, message: texts[reason] })
  await withServer({}, {}, async (server) => {
    const plain = await createSession(server)
    const allowed = await createSession(server, { allow_bypass: true })
    const without = (await modeOf(server, plain)).body.data
    expect(without?.available).toEqual(ring.filter((mode) => mode !== "bypass" && mode !== "auto"))
    expect(without?.unavailable).toEqual([refusal("bypass", "not_allowed"), refusal("auto", "unsupported")])
    const given = (await modeOf(server, allowed)).body.data
    expect(given).toMatchObject({ allow_bypass: true })
    expect(given?.available).toEqual(ring.filter((mode) => mode !== "auto"))
    expect(given?.unavailable).toEqual([refusal("auto", "unsupported")])
  })
  // Managed settings turn bypass off: the creation's `allow_bypass` cannot make it available, and the reason is policy's.
  await withServer({ managed: { disable_bypass_permissions: true } }, {}, async (server) => {
    const asked = await createSession(server, { allow_bypass: true })
    const state = (await modeOf(server, asked)).body.data
    expect(state?.available).toEqual(ring.filter((mode) => mode !== "bypass" && mode !== "auto"))
    expect(state?.unavailable).toEqual([refusal("bypass", "managed"), refusal("auto", "unsupported")])
  })
  // A `permission.mode` statement in the Location's config turns bypass off as well, and the read names that statement as
  // the reason. Mutation: decide the read without the Location's config, and bypass reads as `not_allowed` instead.
  const denied = { experimental: { policies: [{ action: "permission.mode", resource: "bypass", effect: "deny" }] } }
  await withServer({ user: denied }, {}, async (server) => {
    const asked = await createSession(server, { allow_bypass: true })
    const state = (await modeOf(server, asked)).body.data
    expect(state?.available).toEqual(ring.filter((mode) => mode !== "bypass" && mode !== "auto"))
    expect(state?.unavailable).toEqual([
      {
        mode: "bypass",
        reason: "managed",
        message: expect.stringMatching(/^The bypass permission mode is turned off by /),
      },
      refusal("auto", "unsupported"),
    ])
  })
})

// Row 26, class 3: a child reads its root's state, and the root's folder decides all of it, the list as well as the mode,
// as it decides a set on the root. A move changes only the moved session's folder, so a child made before its root moved
// away asks from the folder the root left. Here the root, given bypass, moves into a repository whose orbit.json turns
// bypass off; the child stays in the server's repository, which does not. Mutation: list the modes with the config of the
// Location that asks (the child lists bypass as available while a set on the root is refused as `managed`). Control
// (class 14): root and child in one folder list the same modes, and bypass is available and selected. The plan rows
// select plan on the root first, so the root's folder decides its mode by its agent: the list still comes from there
// (mutation: return no read with a plan root's mode, and the moved plan row lists bypass as available).
for (const moved of [true, false])
  for (const plan of [false, true])
    test(`get lists the modes a set would accept now and why the others are refused: a child lists its root's folder's (${moved ? "root moved away" : "control, one folder"}${plan ? ", root in plan" : ""})`, async () => {
      await withServer({}, {}, async (server) => {
        const other = path.join(server.root, "other")
        await fs.mkdir(other)
        const init = Bun.spawn(["git", "init", "--quiet", other], { stdout: "ignore", stderr: "ignore" })
        expect(await init.exited).toBe(0)
        await Bun.write(
          path.join(other, "orbit.json"),
          JSON.stringify({
            experimental: { policies: [{ action: "permission.mode", resource: "bypass", effect: "deny" }] },
          }),
        )
        const feed = await server.feed()
        const root = await createSession(server, { allow_bypass: true })
        const child = await createSession(server, { parentID: root })
        if (plan) expect((await selectMode(server, root, { mode: "plan" })).status).toBe(200)
        if (moved) {
          expect((await server.request("POST", `/api/session/${root}/move`, { directory: other })).status).toBe(204)
          await feed.until(
            (events) => events.some((event) => event.type === "session.moved" && event.data.sessionID === root),
            "the root's move",
          )
        }
        // The fixture: the child stays in the server's repository, and the root is where the row puts it.
        const placed = async (sessionID: string) =>
          (await server.request("GET", `/api/session/${sessionID}`)).body.data as unknown as {
            location: { directory: string }
          }
        expect(path.basename((await placed(child)).location.directory)).toBe("repo")
        expect(path.basename((await placed(root)).location.directory)).toBe(moved ? "other" : "repo")

        const ofRoot = (await modeOf(server, root)).body.data
        const ofChild = (await modeOf(server, child)).body.data
        expect(ofChild).toMatchObject({ mode: plan ? "plan" : "default", root, allow_bypass: true })
        expect({ available: ofChild?.available, unavailable: ofChild?.unavailable }).toEqual({
          available: ofRoot?.available,
          unavailable: ofRoot?.unavailable,
        })
        const set = await selectMode(server, root, { mode: "bypass" })
        if (!moved) {
          expect(ofChild?.available).toContain("bypass")
          expect(set.status).toBe(200)
          expect((await modeOf(server, child)).body.data).toMatchObject({ mode: "bypass", root })
          return
        }
        expect(ofChild?.available).not.toContain("bypass")
        expect(ofChild?.unavailable).toContainEqual({
          mode: "bypass",
          reason: "managed",
          message: expect.stringMatching(/^The bypass permission mode is turned off by /),
        })
        // What the list says is what a set on the root decides.
        expect(set.status).toBe(403)
        expect(set.body).toMatchObject({ _tag: "PermissionModeForbiddenError", mode: "bypass", reason: "managed" })
      })
    })

// Class 7, spec 2a.1 step 1: every field of the set is decoded before anything is read. Mutation: decode any one of them
// as a plain string or any value, and its row reaches the service (an event, a 409, or a 200).
const undecodable: ReadonlyArray<{ readonly name: string; readonly payload: Record<string, unknown> }> = [
  { name: "an unknown mode", payload: { mode: "yolo" } },
  { name: "an unknown expected mode", payload: { mode: "accept-edits", expected: "yolo" } },
  { name: "an unknown scope", payload: { mode: "accept-edits", scope: "forever" } },
  { name: "an allow_bypass that is not a boolean", payload: { mode: "accept-edits", allow_bypass: "yes" } },
]

for (const row of undecodable)
  test(`an unknown mode is a 400 and changes nothing: ${row.name}`, async () => {
    await withServer({}, {}, async (server) => {
      const feed = await server.feed()
      const sessionID = await createSession(server)
      const barrier = await createSession(server)
      const refused = await selectMode(server, sessionID, row.payload)
      expect(refused.status).toBe(400)
      expect(await noModeEvent(server, feed, sessionID, barrier)).toEqual([])
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "default", allow_bypass: false })
    })
  })

// The same for the create fields: nothing is created. Control (class 14): the same create without the field succeeds.
test("an unknown mode is a 400 and changes nothing: the create fields", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const created = () => feed.events.filter((event) => event.type === "session.created").length
    const before = created()
    for (const fields of [{ permission_mode: "yolo" }, { allow_bypass: "yes" }])
      expect(
        (await server.request("POST", "/api/session", { location: { directory: server.repo }, ...fields })).status,
      ).toBe(400)
    const control = await createSession(server)
    await feed.until(
      (events) => events.some((event) => event.type === "session.created" && event.data.sessionID === control),
      "the control session",
    )
    expect(created()).toBe(before + 1)
  })
})

test("a child follows its root and cannot set its own", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const root = await createSession(server)
    const child = await createSession(server, { parentID: root })

    // Mutation: drop the child check, and the child gets a mode of its own.
    const refused = await selectMode(server, child, { mode: "accept-edits" })
    expect(refused.status).toBe(400)
    expect(refused.body).toMatchObject({ _tag: "InvalidRequestError", kind: "child_session" })
    expect(String(refused.body.message)).toContain(root)
    expect(await noModeEvent(server, feed, child, root)).toEqual([])
    // The barrier selected accept-edits on the root: the child reads the root's mode and names it.
    expect((await modeOf(server, child)).body.data).toMatchObject({ mode: "accept-edits", root })

    // Control (class 14): a selection on the root changes what the child reads.
    expect((await selectMode(server, root, { mode: "dont-ask" })).status).toBe(200)
    expect((await modeOf(server, child)).body.data).toMatchObject({ mode: "dont-ask", root })

    // Creating a child with a mode or with bypass made available is refused before anything is written. The control
    // child created after them is the only new child the stream announces.
    const created = () =>
      feed.events.filter((event) => event.type === "session.created" && event.data.parentID === root).length
    const children = created()
    for (const fields of [{ permission_mode: "accept-edits" }, { allow_bypass: true }]) {
      const answer = await server.request("POST", "/api/session", { parentID: root, ...fields })
      expect(answer.status).toBe(400)
      expect(answer.body).toMatchObject({ _tag: "InvalidRequestError", kind: "child_session" })
      // Mutation: leave the parent out of the text, and the person is not told whose mode the child follows.
      expect(String(answer.body.message)).toContain(root)
    }
    const control = await createSession(server, { parentID: root })
    await feed.until(
      (events) => events.some((event) => event.type === "session.created" && event.data.sessionID === control),
      "the control child",
    )
    expect(created()).toBe(children + 1)
  })
})

// A core refusal whose reason this build does not know: a newer core's. The service is the real one but for that.
const unknownReason: LayerNode.Replacements = [
  PermissionModeNode.node.replace(
    PermissionModeNode.node.mapLayer((layer) =>
      Layer.effect(
        PermissionMode.Service,
        Effect.gen(function* () {
          const modes = yield* PermissionMode.Service
          return PermissionMode.Service.of({
            ...modes,
            select: (input) =>
              input.mode === "dont-ask"
                ? Effect.fail(
                    new PermissionMode.UnavailableError({
                      mode: input.mode,
                      reason: "quota",
                      message: "The dont-ask permission mode is over its quota",
                    }),
                  )
                : modes.select(input),
          })
        }),
      ).pipe(Layer.provide(layer)),
    ),
  ),
]

const rootHost: ModeHost = { platform: "linux", uid: 0, env: {} }

// T4: each reason the core gives maps to its status by settle item 6: policy forbids it (403), or it cannot run here
// (400). Mutation: map every refusal to 403, and the environment and auto rows fail.
const refusals: ReadonlyArray<{
  readonly name: string
  readonly files?: Parameters<typeof modeFiles>[1]
  readonly host?: ModeHost
  readonly replace?: LayerNode.Replacements
  readonly payload: Record<string, unknown>
  readonly status: number
  readonly tag: string
  readonly reason: string
  /** How the core's own text for the refusal starts. */
  readonly message: string
}> = [
  {
    name: "bypass under managed disable_bypass_permissions is 403 managed",
    files: { managed: { disable_bypass_permissions: true } },
    payload: { mode: "bypass", allow_bypass: true },
    status: 403,
    tag: "PermissionModeForbiddenError",
    reason: "managed",
    message: "The bypass permission mode is turned off by organization policy",
  },
  {
    name: "bypass on a session that was not given it is 403 not_allowed",
    payload: { mode: "bypass" },
    status: 403,
    tag: "PermissionModeForbiddenError",
    reason: "not_allowed",
    message: "The bypass permission mode has not been made available to this session",
  },
  {
    name: "bypass while the server runs as root outside a sandbox is 400 environment",
    host: rootHost,
    payload: { mode: "bypass", allow_bypass: true },
    status: 400,
    tag: "PermissionModeUnavailableError",
    reason: "environment",
    message: "The bypass permission mode cannot be used while the server runs as root",
  },
  {
    name: "auto, which nothing here can decide, is 400 unsupported",
    payload: { mode: "auto" },
    status: 400,
    tag: "PermissionModeUnavailableError",
    reason: "unsupported",
    message: "The auto permission mode cannot be used yet: nothing here can decide its requests",
  },
  {
    name: "a reason this build does not know is 403",
    replace: unknownReason,
    payload: { mode: "dont-ask" },
    status: 403,
    tag: "PermissionModeForbiddenError",
    reason: "quota",
    message: "The dont-ask permission mode is over its quota",
  },
]

for (const row of refusals)
  test(`each unavailable mode gets its status and reason: ${row.name}`, async () => {
    await withServer(row.files ?? {}, { host: row.host, replace: row.replace }, async (server) => {
      const feed = await server.feed()
      const sessionID = await createSession(server)
      const barrier = await createSession(server)
      const refused = await selectMode(server, sessionID, row.payload)
      expect(refused.status).toBe(row.status)
      expect(refused.body).toMatchObject({ _tag: row.tag, mode: row.payload.mode, reason: row.reason })
      // The core's text, which a client shows as it is. Mutation: answer the reason as the message, and every row fails.
      expect(String(refused.body.message)).toStartWith(row.message)
      expect(await noModeEvent(server, feed, sessionID, barrier)).toEqual([])
      const state = (await modeOf(server, sessionID)).body.data
      expect(state).toMatchObject({ mode: "default", allow_bypass: false })
      // A read lists the mode as a selection decides it, so a client offers what a set accepts. Mutation: decide the read
      // without the server's environment, and the root row lists bypass as `not_allowed`. The injected reason is the
      // stand-in service's alone, so the read does not list it.
      if (row.replace === undefined)
        expect(state?.unavailable).toContainEqual({
          mode: row.payload.mode,
          reason: row.reason,
          message: refused.body.message,
        })
    })
  })

test("each unavailable mode gets its status and reason: control, bypass made available with no policy succeeds", async () => {
  await withServer({}, {}, async (server) => {
    const sessionID = await createSession(server)
    const set = await selectMode(server, sessionID, { mode: "bypass", allow_bypass: true })
    expect(set.status).toBe(200)
    expect(set.body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
  })
})

/** A read of the mode service held once: its `select` or `state` for one session, until the test releases it. */
interface ReadHold {
  readonly sessionID: string
  readonly at: "select" | "state"
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

// The real mode service, but for a read that `holds` names, which waits there once.
const holdingReads = (holds: Array<ReadHold>): LayerNode.Replacements => [
  PermissionModeNode.node.replace(
    PermissionModeNode.node.mapLayer((layer) =>
      Layer.effect(
        PermissionMode.Service,
        Effect.gen(function* () {
          const modes = yield* PermissionMode.Service
          const wait = (sessionID: string, at: ReadHold["at"]) =>
            Effect.suspend(() => {
              const index = holds.findIndex((hold) => hold.sessionID === sessionID && hold.at === at)
              if (index === -1) return Effect.void
              const hold = holds.splice(index, 1)[0]!
              return Deferred.succeed(hold.reached, undefined).pipe(Effect.andThen(Deferred.await(hold.release)))
            })
          return PermissionMode.Service.of({
            ...modes,
            select: (input) => wait(input.sessionID, "select").pipe(Effect.andThen(modes.select(input))),
            state: (sessionID) => wait(sessionID, "state").pipe(Effect.andThen(modes.state(sessionID))),
          })
        }),
      ).pipe(Layer.provide(layer)),
    ),
  ),
]

// Forced timing: a session removed after the route found it, while the mode service reads it. The real service fails as
// it does for an unknown session, and the route answers 404, as it does for a session removed before the request. Each
// row holds one read the routes make, removes the session over HTTP, then releases the read. Mutation: let that read's
// not-found escape unmapped, and the row answers 500. Control (class 14): the same held read released with the session
// still there answers as usual.
const midRead: ReadonlyArray<{
  readonly name: string
  readonly at: ReadHold["at"]
  readonly target: "root" | "child"
  readonly call: (
    server: ModeServer,
    ids: { readonly root: string; readonly child: string },
  ) => ReturnType<typeof modeOf>
  readonly status: number
}> = [
  {
    name: "get, at its read of the state",
    at: "state",
    target: "root",
    call: (server, ids) => modeOf(server, ids.root),
    status: 200,
  },
  {
    name: "set, before its selection",
    at: "select",
    target: "root",
    call: (server, ids) => selectMode(server, ids.root, { mode: "accept-edits" }),
    status: 200,
  },
  {
    name: "set, at its read of the state after the selection",
    at: "state",
    target: "root",
    call: (server, ids) => selectMode(server, ids.root, { mode: "accept-edits" }),
    status: 200,
  },
  {
    name: "set on a child, at its read of the root the refusal names",
    at: "state",
    target: "child",
    call: (server, ids) => selectMode(server, ids.child, { mode: "accept-edits" }),
    status: 400,
  },
]

for (const row of midRead)
  for (const removed of [true, false])
    test(`a session removed while a route reads its mode is 404: ${row.name}${removed ? "" : " (control, still there)"}`, async () => {
      const holds: Array<ReadHold> = []
      await withServer({}, { replace: holdingReads(holds) }, async (server) => {
        const root = await createSession(server)
        const ids = { root, child: await createSession(server, { parentID: root }) }
        const hold = { sessionID: ids[row.target], at: row.at, reached: deferred(), release: deferred() }
        holds.push(hold)
        const answer = row.call(server, ids)
        await Effect.runPromise(Deferred.await(hold.reached))
        if (removed) expect((await server.request("DELETE", `/api/session/${hold.sessionID}`)).status).toBe(204)
        open(hold.release)
        const settled = await answer
        expect(settled.status).toBe(removed ? 404 : row.status)
        if (removed) expect(settled.body).toMatchObject({ _tag: "SessionNotFoundError" })
      })
    })

// T6, forced timing: a bypass set is held in its availability check, after it read the policy and before it decided,
// while managed settings turn bypass off and the reload reaches the session's Location (the `config.updated` a reload of
// the managed settings publishes). The check saw bypass on, so the set succeeds, and the revocation pass that the reload
// starts must wait for it and then move the session to default (spec T6: "or succeeds and a following degrade event moves
// it to default"). The pass takes the roots kept in bypass in the order they were created, so a root kept in bypass after
// the held one shows whether the pass got past it while it was held. Nothing reads bypass while the switch is on.
// Mutations: read availability outside the selection step (the route checks, then selects without checking: the hold is
// reached outside it, the pass gets past the root, and the session is left in bypass with no move); decide the grant of
// allow_bypass for a bypass set again after its check (the set records allow_bypass false).
test("a managed flip during a bypass set never leaves the session in bypass", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const before = await createSession(server, { allow_bypass: true })
    const racing = await createSession(server)
    const after = await createSession(server, { allow_bypass: true })
    // The first read starts the Location's services, whose own pass at start lists no root kept in bypass yet; only then
    // are the roots around the held one put in bypass, so no pass but the reload's checks them.
    expect((await modeOf(server, racing)).body.data).toMatchObject({ mode: "default", allow_bypass: false })
    for (const sessionID of [before, after])
      expect((await selectMode(server, sessionID, { mode: "bypass" })).body.data).toMatchObject({ mode: "bypass" })
    const moved = (sessionID: string) =>
      feed.modes(sessionID).some((event) => event.data.source === "policy" && event.data.mode === "default")

    const held = server.holdNextCheck()
    const set = selectMode(server, racing, { mode: "bypass", allow_bypass: true })
    await held.reached
    // The held check is the selection's own, made under the lock that orders the session's selections.
    expect([...PermissionMode.selecting].some((id) => id === racing)).toBe(true)
    await Effect.runPromise(
      server.policy().set("file", { statements: [], restrictions: { disable_bypass_permissions: true } }),
    )
    await Effect.runPromise(
      server
        .bus()
        .publish(Event.Updated, {}, { location: Location.Ref.make({ directory: AbsolutePath.make(server.repo) }) }),
    )
    await feed.until(() => moved(before), "the move of the root kept in bypass before the held one")
    expect((await modeOf(server, racing)).body.data?.mode).not.toBe("bypass")
    // The pass is at the held root and cannot get past it while the set holds it; one that could would move the root
    // after it within this wait.
    await Promise.race([feed.until(() => moved(after), "the root after").catch(() => undefined), Bun.sleep(1_000)])
    expect(moved(after)).toBe(false)

    held.release()
    const answer = await set
    expect(answer.status).toBe(200)
    expect(answer.body.data).toMatchObject({ mode: "default", allow_bypass: true })
    await feed.until(() => moved(racing) && moved(after), "the moves of the held root and the root after it")
    expect(feed.modes(racing).map((event) => [event.data.mode, event.data.source, event.data.allow_bypass])).toEqual([
      ["bypass", "api", true],
      ["default", "policy", undefined],
    ])
    expect((await modeOf(server, racing)).body.data).toMatchObject({ mode: "default", allow_bypass: true })
  })
})

// T9, forced timing: the subscriber connects only once the set has answered, so it never sees the selection's event; a
// read on connect still gives the new mode, and no client depends on having seen the event.
test("a subscriber that connects after a set still reads the new mode", async () => {
  await withServer({}, {}, async (server) => {
    const sessionID = await createSession(server)
    expect((await selectMode(server, sessionID, { mode: "accept-edits" })).status).toBe(200)
    const feed = await server.feed()
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "accept-edits", root: sessionID })
    expect(feed.modes(sessionID)).toEqual([])
  })
})

// T10, forced timing (C3): the Edit question is announced (`permission.asked`) and the set lands in the same moment. The
// question is held once it is pending and before it is published (`holdNextAsk`, "announcement"), the set is sent, and
// the question is released only once the selection's re-check (permissions-7-p1) has decided it again: sessions in one
// folder share the Location's one re-check, which takes the selections in order, so another session's question settled
// for a later selection proves it. The question then settles as allowed exactly once, with one `permission.replied`,
// though it reads the mode again itself once it is published, and a repeated set replies to nothing. A second row holds a
// question at its decision, after it read default and before it is pending, and the set lands there: the question is
// decided by the mode read after its hooks, so it is never asked and the edit runs. Control (class 14): plan, selected at
// the announcement, does not lift the question, which the re-check and its own read decide again as an ask and which
// stays pending until accept-edits is selected. Mutations: settle a question without taking it out of `pending` first
// (`claim` in permission.ts: the announced question gets a second reply); drop the re-check after a selection (the
// sequencing question is never answered); decide a question by the mode read before its hooks only (the question held at
// its decision is asked).
test("a set during a pending ask re-checks it once", async () => {
  await withServer(posture, {}, async (server) => {
    const feed = await server.feed()
    const sequencer = await createSession(server)
    const announced = await createSession(server)
    const decided = await createSession(server)
    const planned = await createSession(server)
    const write = (name: string) =>
      Effect.runPromise(
        server.llm.push(
          TestLLM.tool(`call-${name}`, "Write", { file_path: path.join(server.repo, name), content: name }),
        ),
      )
    const pendingOf = async (sessionID: string) =>
      (
        (await server.request("GET", `/api/session/${sessionID}/permission`)).body.data as unknown as ReadonlyArray<{
          id: unknown
        }>
      ).map((item) => item.id)
    const written = (name: string) => fs.readFile(path.join(server.repo, name), "utf8")

    await write("sequencer.txt")
    await prompt(server, sequencer, "write sequencer.txt")
    await feed.until(() => asked(feed, sequencer).length > 0, "the sequencer's question")
    const sequencerAsk = asked(feed, sequencer)[0]?.data.id

    // The announced question is pending and nobody has seen it when the set lands.
    await write("announced.txt")
    const announcement = server.holdNextAsk("announced.txt", "announcement")
    await prompt(server, announced, "write announced.txt")
    await announcement.reached
    const [announcedAsk] = await pendingOf(announced)
    expect(announcedAsk).toBeDefined()
    expect(asked(feed, announced)).toEqual([])
    expect((await selectMode(server, announced, { mode: "accept-edits" })).status).toBe(200)
    expect((await selectMode(server, announced, { mode: "accept-edits" })).status).toBe(200)
    expect((await selectMode(server, sequencer, { mode: "accept-edits" })).status).toBe(200)
    await feed.until(() => replies(feed, sequencerAsk).length > 0, "the sequencer's reply")
    expect(replies(feed, announcedAsk)).toEqual(["once"])
    announcement.release()
    await feed.until(() => asked(feed, announced).length > 0, "the announced question")
    expect(asked(feed, announced)[0]?.data).toMatchObject({ id: announcedAsk, action: "Edit", mode: "default" })
    await idle(server, announced)
    await idle(server, sequencer)
    // Its own read of the mode once published found it settled: one reply.
    expect(replies(feed, announcedAsk)).toEqual(["once"])
    expect(await written("announced.txt")).toBe("announced.txt")
    expect(await written("sequencer.txt")).toBe("sequencer.txt")
    // A repeated set after the question settled replies to nothing.
    expect((await selectMode(server, announced, { mode: "accept-edits" })).status).toBe(200)

    // Held at its decision: the set lands after the question read default and before it is pending.
    await write("decided.txt")
    const decision = server.holdNextAsk("decided.txt", "decision")
    await prompt(server, decided, "write decided.txt")
    await decision.reached
    expect((await selectMode(server, decided, { mode: "accept-edits" })).status).toBe(200)
    decision.release()
    await idle(server, decided)
    expect(asked(feed, decided)).toEqual([])
    expect(await written("decided.txt")).toBe("decided.txt")
    // Its hooks were handed default's ask, then accept-edits' allow.
    expect(await server.evaluated("decided.txt", 2)).toEqual(["ask", "allow"])

    // Control: plan selected at the announcement leaves the question pending.
    await write("planned.txt")
    const planning = server.holdNextAsk("planned.txt", "announcement")
    await prompt(server, planned, "write planned.txt")
    await planning.reached
    const [plannedAsk] = await pendingOf(planned)
    expect((await selectMode(server, planned, { mode: "plan" })).status).toBe(200)
    // Asked in default, then decided again in plan by the re-check: both ask.
    expect(await server.evaluated("planned.txt", 2)).toEqual(["ask", "ask"])
    planning.release()
    // And by its own read of the mode once published.
    expect(await server.evaluated("planned.txt", 3)).toEqual(["ask", "ask", "ask"])
    expect(await pendingOf(planned)).toEqual([plannedAsk])
    expect(replies(feed, plannedAsk)).toEqual([])
    expect((await selectMode(server, planned, { mode: "accept-edits" })).status).toBe(200)
    await feed.until(() => replies(feed, plannedAsk).length > 0, "the planned question's reply")
    await idle(server, planned)
    expect(await written("planned.txt")).toBe("planned.txt")

    expect(replies(feed, announcedAsk)).toEqual(["once"])
    expect(replies(feed, sequencerAsk)).toEqual(["once"])
    expect(replies(feed, plannedAsk)).toEqual(["once"])
  })
})

// T11, forced timing: the first set is held inside the selection lock, at its check (`holdNextCheck`: after its read of
// the policy and before its decision), and the second is released into the service against it (`holdingReads` holds it
// just before the service's select, outside the lock, until the first is held). The second must wait for the first: it
// neither answers nor publishes while the first is held, and once the first is released the two events arrive in the
// order the lock took them. The restore row sends two restores carrying the same `expected` the same way: the first is
// held at its read of the mode `expected` is compared with, so the second can only read it once the first has committed,
// and exactly one restore is applied; the other gets 409. Mutation: run a selection outside
// `PermissionMode.locks.withLock` (both rows: the second set answers while the first is held, and the second restore is
// applied too). The wait for an answer that must not come is bounded, so only the mutation depends on its length.
const restores = [false, true] as const
for (const restore of restores)
  test(`two sets in flight end in one order${restore ? ": two restores with the same expected, one applies" : ""}`, async () => {
    const holds: Array<ReadHold> = []
    await withServer({}, { replace: holdingReads(holds) }, async (server) => {
      const feed = await server.feed()
      const sessionID = await createSession(server)
      const barrier = await createSession(server)
      if (restore) expect((await selectMode(server, sessionID, { mode: "accept-edits" })).status).toBe(200)
      // Starts the Location's services, so that nothing but the first set reads the policy while its check is armed.
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({
        mode: restore ? "accept-edits" : "default",
      })
      const before = (await noModeEvent(server, feed, sessionID, barrier)).length
      const [first, second] = restore
        ? [
            { mode: "default", expected: "accept-edits" },
            { mode: "dont-ask", expected: "accept-edits" },
          ]
        : [{ mode: "accept-edits" }, { mode: "dont-ask" }]

      const check = server.holdNextCheck()
      const firstAnswer = selectMode(server, sessionID, first)
      await check.reached
      // The held check is the first selection's own, made under the session's selection lock.
      expect([...PermissionMode.selecting].some((id) => id === sessionID)).toBe(true)
      const entering = { sessionID, at: "select" as const, reached: deferred(), release: deferred() }
      holds.push(entering)
      const secondAnswer = selectMode(server, sessionID, second)
      await Effect.runPromise(Deferred.await(entering.reached))
      open(entering.release)
      const early = await Promise.race([secondAnswer.then(() => "answered"), Bun.sleep(1_000).then(() => "waiting")])
      expect(early).toBe("waiting")
      expect(feed.modes(sessionID)).toHaveLength(before)

      check.release()
      const answers = await Promise.all([firstAnswer, secondAnswer])
      if (!restore) {
        expect(answers.map((answer) => answer.status)).toEqual([200, 200])
        await feed.until(() => feed.modes(sessionID).length >= before + 2, "both selections")
        expect(feed.modes(sessionID).map((event) => event.data.mode)).toEqual(["accept-edits", "dont-ask"])
        expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "dont-ask" })
        return
      }
      expect(answers.map((answer) => answer.status)).toEqual([200, 409])
      expect(answers[1]?.body).toMatchObject({ _tag: "ConflictError" })
      expect(
        (await noModeEvent(server, feed, sessionID, barrier)).slice(before).map((event) => event.data.mode),
      ).toEqual(["default"])
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "default" })
    })
  })

test("expected guards a restore", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const sessionID = await createSession(server)
    const barrier = await createSession(server)
    expect((await selectMode(server, sessionID, { mode: "accept-edits" })).status).toBe(200)
    await feed.until(() => feed.modes(sessionID).length === 1, "the first selection")

    // Mutation: ignore `expected`, and the restore overwrites accept-edits. The answer names the session and the mode it
    // is in, which a client shows; mutation: name the expected mode as the one in force.
    const stale = await selectMode(server, sessionID, { mode: "default", expected: "plan" })
    expect(stale.status).toBe(409)
    expect(stale.body).toEqual({
      _tag: "ConflictError",
      resource: sessionID,
      message: `Session ${sessionID} is in the accept-edits permission mode, not plan`,
    })
    expect(await noModeEvent(server, feed, sessionID, barrier)).toHaveLength(1)
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "accept-edits" })
    const current = await selectMode(server, sessionID, { mode: "default", expected: "accept-edits" })
    expect(current.status).toBe(200)
    expect(current.body.data).toMatchObject({ mode: "default" })

    // `allow_bypass: true` makes bypass available, as a launch with the allow flag does.
    const given = await selectMode(server, sessionID, { mode: "bypass", allow_bypass: true })
    expect(given.status).toBe(200)
    expect(given.body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
    // A request that would leave the session in bypass without it is refused and changes nothing.
    // Counted once the stream has caught up with every selection made so far.
    const events = (await noModeEvent(server, feed, sessionID, barrier)).length
    const inUse = await selectMode(server, sessionID, { mode: "bypass", allow_bypass: false })
    expect(inUse.status).toBe(400)
    expect(inUse.body).toMatchObject({ _tag: "InvalidRequestError", kind: "bypass_in_use" })
    expect(await noModeEvent(server, feed, sessionID, barrier)).toHaveLength(events)
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
    // Leaving bypass while taking it away is fine.
    const leave = await selectMode(server, sessionID, { mode: "default", allow_bypass: false })
    expect(leave.status).toBe(200)
    expect(leave.body.data).toMatchObject({ mode: "default", allow_bypass: false })
  })
})

// T12, spec §2a.1 step 6: plan keeps the mode that leaving it returns to, so selecting plan while taking bypass away from a
// session in bypass, or from one in plan that keeps bypass, would leave it in bypass without bypass: 400 and nothing
// changes, and switching its agent afterwards cannot land it there. Mutation: refuse only a selection of bypass itself
// (both plan rows answer 200, and the agent switch reads bypass with allow_bypass false).
test("expected guards a restore: plan with allow_bypass false over a kept bypass is 400 bypass_in_use", async () => {
  await withServer({}, {}, async (server) => {
    const feed = await server.feed()
    const sessionID = await createSession(server, { allow_bypass: true })
    const barrier = await createSession(server)
    expect((await selectMode(server, sessionID, { mode: "bypass" })).status).toBe(200)
    const refusedFrom = async (mode: string) => {
      const events = (await noModeEvent(server, feed, sessionID, barrier)).length
      const inUse = await selectMode(server, sessionID, { mode: "plan", allow_bypass: false })
      expect(inUse.status).toBe(400)
      expect(inUse.body).toMatchObject({ _tag: "InvalidRequestError", kind: "bypass_in_use" })
      expect(await noModeEvent(server, feed, sessionID, barrier)).toHaveLength(events)
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode, allow_bypass: true })
    }
    await refusedFrom("bypass")
    // Control (class 14): plan without taking bypass away is selected, and keeps bypass to return to.
    expect((await selectMode(server, sessionID, { mode: "plan" })).body.data).toMatchObject({
      mode: "plan",
      allow_bypass: true,
    })
    await refusedFrom("plan")
    // Leaving plan for the build agent returns to the kept bypass, which the session may still use.
    expect((await server.request("POST", `/api/session/${sessionID}/agent`, { agent: "build" })).status).toBe(204)
    expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
    // Leaving bypass while taking it away is fine.
    expect((await selectMode(server, sessionID, { mode: "default", allow_bypass: false })).body.data).toMatchObject({
      mode: "default",
      allow_bypass: false,
    })
  })
})

// T13, forced timing: the server undoes a run's selection itself when the busy period after it ends; the model holds the
// step until the test releases it, and nothing but reads is sent after the prompt. permissions-5b-p3 owns the undo; this
// pins that the HTTP field reaches it.
for (const scoped of [true, false])
  test(`a run-scoped selection is reverted by the server: ${scoped ? "scope run" : "control, without scope it stays"}`, async () => {
    await withServer({}, {}, async (server) => {
      const sessionID = await createSession(server)
      expect((await selectMode(server, sessionID, { mode: "accept-edits" })).status).toBe(200)
      const set = await selectMode(server, sessionID, {
        mode: "bypass",
        allow_bypass: true,
        ...(scoped ? { scope: "run" } : {}),
      })
      expect(set.status).toBe(200)
      const release = deferred()
      await Effect.runPromise(server.llm.push(held(release, TestLLM.text("Done.", "text-held"))))
      await prompt(server, sessionID, "work")
      await Effect.runPromise(server.llm.wait(1))
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
      open(release)
      await idle(server, sessionID)
      expect((await modeOf(server, sessionID)).body.data).toMatchObject(
        scoped ? { mode: "accept-edits", allow_bypass: false } : { mode: "bypass", allow_bypass: true },
      )
    })
  })

// T13, the other way of `PermissionMode.Inputs.allowBypass`'s list: the undo puts bypass availability back as it was
// before the run, so a run-scoped `allow_bypass: false` over a session given bypass at creation takes it away only for
// the busy period. The control, without the scope, keeps it taken away. Mutation: write `allow_bypass: false` in the
// undo (mode.ts `undoHeld`), and the scoped row still reads false after the busy period.
for (const scoped of [true, false])
  test(`a run-scoped selection is reverted by the server: allow_bypass false over a session given bypass, ${scoped ? "scope run gives it back" : "control, without scope it stays taken away"}`, async () => {
    await withServer({}, {}, async (server) => {
      const sessionID = await createSession(server, { allow_bypass: true })
      const set = await selectMode(server, sessionID, {
        mode: "default",
        allow_bypass: false,
        ...(scoped ? { scope: "run" } : {}),
      })
      expect(set.status).toBe(200)
      const release = deferred()
      await Effect.runPromise(server.llm.push(held(release, TestLLM.text("Done.", "text-held"))))
      await prompt(server, sessionID, "work")
      await Effect.runPromise(server.llm.wait(1))
      const during = (await modeOf(server, sessionID)).body.data
      expect(during).toMatchObject({ mode: "default", allow_bypass: false })
      expect(during?.available).not.toContain("bypass")
      open(release)
      await idle(server, sessionID)
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({
        mode: "default",
        allow_bypass: scoped,
        available: scoped ? expect.arrayContaining(["bypass"]) : expect.not.arrayContaining(["bypass"]),
      })
    })
  })

// T13's restart row (spec §2a.3): the server stops in the middle of the busy period that a run's selection began, with a
// second prompt queued. The next server undoes the selection at startup recovery, before it resumes the execution, so
// every model request it makes runs in the restored mode, and no prompt gets a notice.
test("a run-scoped selection is reverted by the server: a restart mid busy period reverts it at startup recovery", async () => {
  await using tmp = await tmpdir("orbit-mode-api-restart-")
  await modeFiles(tmp.path)
  const first = await scriptedModel()
  const stuck = deferred()
  await Effect.runPromise(first.push(held(stuck, TestLLM.text("Never.", "text-never"))))
  const before = await startModeServer(tmp.path, { llm: first })
  const sessionID = await createSession(before)
  try {
    expect((await selectMode(before, sessionID, { mode: "accept-edits" })).status).toBe(200)
    expect((await selectMode(before, sessionID, { mode: "bypass", allow_bypass: true, scope: "run" })).status).toBe(200)
    await prompt(before, sessionID, "first")
    await Effect.runPromise(first.wait(1))
    await prompt(before, sessionID, "queued")
  } finally {
    await before.close()
  }
  // Nothing undid it on the way down: the stopped server left the session in bypass.
  const stored = new Database(path.join(tmp.path, "orbit.sqlite"), { readonly: true })
  const row = stored.query("select permission_mode, allow_bypass from session_v2 where id = ?").get(sessionID)
  stored.close()
  expect(row).toEqual({ permission_mode: "bypass", allow_bypass: 1 })

  const second = await scriptedModel()
  const ready = Promise.withResolvers<ModeServer>()
  const observed: unknown[] = []
  await Effect.runPromise(
    second.serve(() =>
      Stream.fromEffect(
        Effect.promise(async () => {
          const after = await ready.promise
          observed.push((await modeOf(after, sessionID)).body.data?.mode)
        }),
      ).pipe(Stream.flatMap(() => Stream.fromIterable(TestLLM.text("Done.", "text-done")))),
    ),
  )
  const after = await startModeServer(tmp.path, { llm: second })
  ready.resolve(after)
  try {
    // Recovery resumes the execution after the server starts serving, so a wait sent first could find it not started.
    await Effect.runPromise(second.wait(1))
    await idle(after, sessionID)
    const state = (await modeOf(after, sessionID)).body.data
    expect(state).toMatchObject({ mode: "accept-edits", allow_bypass: false })
    expect(state?.notice).toBeUndefined()
    expect(observed.length).toBeGreaterThan(0)
    expect(observed.every((mode) => mode === "accept-edits")).toBe(true)
  } finally {
    await after.close()
  }
})

// T14 and its control (rows 1 and 2): a prompt sent after earlier work finished, whose first step the model holds, runs
// its edit in the mode selected while it waited. The control is the same history with no selection, the oracle: the edit
// asks. Mutation: read the mode once per busy period instead of at each check, and the edit asks.
for (const selected of [true, false])
  test(`a prompt waiting behind finished work runs in the newly selected mode: ${selected ? "accept-edits selected" : "control, no selection"}`, async () => {
    await withServer(posture, {}, async (server) => {
      const feed = await server.feed()
      const sessionID = await createSession(server)
      const file = path.join(server.repo, "notes.txt")
      await prompt(server, sessionID, "first")
      await idle(server, sessionID)

      const release = deferred()
      await Effect.runPromise(
        server.llm.push(held(release, TestLLM.tool("call-write", "Write", { file_path: file, content: "written\n" }))),
      )
      await prompt(server, sessionID, "second")
      await Effect.runPromise(server.llm.wait(2))
      if (selected) expect((await selectMode(server, sessionID, { mode: "accept-edits" })).status).toBe(200)
      open(release)

      if (!selected) {
        await feed.until(() => asked(feed, sessionID).length > 0, "the edit's question")
        expect(asked(feed, sessionID)[0]?.data).toMatchObject({ action: "Edit", mode: "default" })
        expect(await Bun.file(file).exists()).toBe(false)
        return
      }
      await idle(server, sessionID)
      expect(asked(feed, sessionID)).toEqual([])
      expect(await fs.readFile(file, "utf8")).toBe("written\n")
      // One model request per step: the first prompt's, then the edit's step and the step after its result.
      expect(await Effect.runPromise(server.llm.requests())).toHaveLength(3)
    })
  })
