import type { OrbitEvent } from "@orbit/client"
import { json, type FetchHandler } from "./tui-client"

// clients-ux-20: a session in view of the terminal UI and a server that implements the two permission-mode routes as the
// real one answers them (`session.permissionMode.get` and `.set`), logging every request. Plan is the plan agent: entering
// it switches the session's agent and leaving it puts the agent back, as permissions-5b does. A test can hold the next
// read or selection, answer the next selection with a refusal, or answer the routes 404 as an older server does.

export type Mode = "default" | "accept-edits" | "plan" | "bypass" | "dont-ask" | "auto"

export const location = { directory: "/work", project: { id: "proj", directory: "/work" } }
const base = {
  projectID: "proj",
  location: { directory: "/work" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

export type Held = { reached: Promise<void>; release: () => void }

type Refusal = { status: 400 | 403; tag: string; reason: string; message: string }

function held() {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return { reached, release, view: { reached: reached.promise, release: () => release.resolve() } satisfies Held }
}

export function modeServer(
  input: {
    sessions?: string[]
    mode?: Mode
    /** Bypass is in `available` (the session was given it and nothing refuses it). */
    bypass?: boolean
    /** Auto is in `available`. */
    auto?: boolean
    notice?: string
    /** The routes answer 404, as a server older than them does. */
    missing?: boolean
    agent?: string
    /** A session in view whose root is another session: reads answer the root's state, and only the root is selected. */
    roots?: Record<string, string>
  } = {},
) {
  const sessions = input.sessions ?? ["ses_root"]
  const state = new Map(
    sessions.map((id) => [id, { mode: input.mode ?? ("default" as Mode), allow_bypass: input.bypass === true }]),
  )
  const agents = new Map(sessions.map((id) => [id, input.agent ?? "build"]))
  const requests: Array<{ method: string; path: string; body?: Record<string, unknown> }> = []
  const holds: { get?: ReturnType<typeof held>; set?: ReturnType<typeof held> } = {}
  const refusals: Refusal[] = []
  const answers: unknown[] = []
  const rootOf = (id: string) => input.roots?.[id] ?? id
  const sink: { emit?: (event: OrbitEvent) => void } = {}
  let sequence = 0

  const available = (id: string): Mode[] => [
    "default",
    "accept-edits",
    "plan",
    ...(state.get(id)?.allow_bypass ? (["bypass"] as const) : []),
    "dont-ask",
    ...(input.auto ? (["auto"] as const) : []),
  ]
  const answer = (id: string) => {
    const current = state.get(id)!
    return {
      mode: current.mode,
      root: id,
      allow_bypass: current.allow_bypass,
      ...(input.notice ? { notice: input.notice } : {}),
      available: available(id),
      unavailable: (["bypass", "auto"] as const)
        .filter((mode) => !available(id).includes(mode))
        .map((mode) => ({ mode, reason: "not_allowed", message: `${mode} is not available` })),
    }
  }
  const emit = (type: string, data: Record<string, unknown>) => {
    sequence++
    sink.emit?.({
      id: `evt_mode_${sequence}`,
      created: sequence,
      type,
      durable: { aggregateID: String(data.sessionID), seq: 100 + sequence, version: 1 },
      data,
    } as unknown as OrbitEvent)
  }

  /** Changes the session's mode as another client would, publishing what the server publishes. */
  const select = (id: string, mode: Mode) => {
    const previous = state.get(id)!.mode
    state.set(id, { ...state.get(id)!, mode })
    if (mode === "plan" && previous !== "plan") {
      const from = agents.get(id)!
      agents.set(id, "plan")
      emit("session.agent.selected", { sessionID: id, agent: "plan", previous: from })
    }
    if (previous === "plan" && mode !== "plan") {
      agents.set(id, "build")
      emit("session.agent.selected", { sessionID: id, agent: "build", previous: "plan" })
    }
    emit("session.permission.mode.selected", { sessionID: id, mode, source: "api" })
  }

  const handle: FetchHandler = async (url, request) => {
    const match = /^\/api\/session\/([^/]+)\/permission-mode$/.exec(url.pathname)
    if (!match) return undefined
    const asked = decodeURIComponent(match[1]!)
    const id = request.method === "GET" ? rootOf(asked) : asked
    const body = request.method === "POST" ? ((await request.json()) as Record<string, unknown>) : undefined
    requests.push({ method: request.method, path: url.pathname, ...(body ? { body } : {}) })
    if (input.missing) return json({ _tag: "NotFound", message: "Not Found" }, { status: 404 })
    if (request.method === "POST" && rootOf(asked) !== asked)
      return json(
        {
          _tag: "InvalidRequestError",
          kind: "child_session",
          message: `Session ${asked} follows its top-level session (${rootOf(asked)}), set the mode there`,
        },
        { status: 400 },
      )
    if (!state.has(id)) return json({ _tag: "SessionNotFoundError", sessionID: id, message: "no session" }, { status: 404 })
    if (request.method === "GET") {
      // The answer is what the server read when the request came, however long it is held after that.
      const read = answer(id)
      const hold = holds.get
      holds.get = undefined
      if (hold) {
        hold.reached.resolve()
        await hold.release.promise
      }
      return json({ data: read })
    }
    const hold = holds.set
    holds.set = undefined
    if (hold) {
      hold.reached.resolve()
      await hold.release.promise
    }
    const odd = answers.shift()
    if (odd !== undefined) return json({ data: odd })
    const refusal = refusals.shift()
    if (refusal)
      return json(
        { _tag: refusal.tag, mode: body?.mode, reason: refusal.reason, message: refusal.message },
        { status: refusal.status },
      )
    const mode = body?.mode as Mode
    // A selection that makes bypass available can select it, as the server's does.
    if (!available(id).includes(mode) && !(mode === "bypass" && body?.allow_bypass === true))
      return json(
        { _tag: "PermissionModeForbiddenError", mode, reason: "not_allowed", message: `${mode} is not available` },
        { status: 403 },
      )
    if (body?.allow_bypass === true) state.set(id, { ...state.get(id)!, allow_bypass: true })
    select(id, mode)
    return json({ data: answer(id) })
  }

  return {
    handle,
    requests,
    /** The bodies of every selection sent, in order. */
    sets: () => requests.filter((item) => item.method === "POST").map((item) => item.body!),
    gets: () => requests.filter((item) => item.method === "GET").length,
    mode: (id = sessions[0]!) => state.get(id)!.mode,
    /** Whether the session holds `allow_bypass`. */
    allows: (id = sessions[0]!) => state.get(id)!.allow_bypass,
    agent: (id = sessions[0]!) => agents.get(rootOf(id))!,
    /** Where the server publishes its events: the app fixture's event stream. */
    attach: (emitter: (event: OrbitEvent) => void) => {
      sink.emit = emitter
    },
    select,
    /** A session the server created: it starts in `mode`, given bypass when `allow_bypass` is true. */
    adopt: (id: string, start: { mode: Mode; allow_bypass: boolean }) => {
      state.set(id, start)
      agents.set(id, start.mode === "plan" ? "plan" : "build")
      sessions.push(id)
    },
    holdNextGet: () => {
      holds.get = held()
      return holds.get.view
    },
    holdNextSet: () => {
      holds.set = held()
      return holds.set.view
    },
    refuseNextSet: (refusal: Refusal) => void refusals.push(refusal),
    /** Answers the next selection with this body, as a server whose answer cannot be decoded does. */
    answerNextSet: (data: unknown) => void answers.push(data),
  }
}

export type ModeServer = ReturnType<typeof modeServer>

/** The session routes of a top-level session in view, with the build and plan agents. */
export function sessionRoutes(input: {
  server: ModeServer
  sessions?: string[]
  permissions?: () => object[]
  replies?: string[]
  creates?: Array<Record<string, unknown>>
  refuseCreate?: (body: Record<string, unknown>) => Refusal | undefined
  prompts?: string[]
  /** Sessions that run under another (subagents), by their parent. */
  parents?: Record<string, string>
}): FetchHandler {
  const sessions = [...(input.sessions ?? ["ses_root"])]
  const info = (id: string) => ({
    ...base,
    id,
    title: `Session ${id}`,
    agent: input.server.agent(id),
    ...(input.parents?.[id] ? { parentID: input.parents[id] } : {}),
  })
  return async (url, request) => {
    if (url.pathname.endsWith("/reply")) {
      input.replies?.push(url.pathname)
      return json({})
    }
    if (url.pathname === "/api/session" && request.method === "POST") {
      const body = (await request.json()) as Record<string, unknown>
      input.creates?.push(body)
      const refusal = input.refuseCreate?.(body)
      if (refusal)
        return json(
          { _tag: refusal.tag, mode: body.permission_mode, reason: refusal.reason, message: refusal.message },
          { status: refusal.status },
        )
      const id = typeof body.id === "string" ? body.id : `ses_created_${sessions.length}`
      input.server.adopt(id, {
        mode: (body.permission_mode as Mode | undefined) ?? "default",
        allow_bypass: body.allow_bypass === true || body.permission_mode === "bypass",
      })
      sessions.push(id)
      return json({ data: info(id) })
    }
    if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
      input.prompts?.push(url.pathname.split("/")[3] ?? "")
      return json({ data: {} })
    }
    if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
    if (url.pathname === "/api/fs/list") return json({ location, data: [] })
    if (url.pathname === "/api/location") return json(location)
    if (url.pathname === "/api/session") return json({ data: sessions.map(info), cursor: {} })
    const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
    if (session && sessions.includes(session[1]!)) return json({ data: info(session[1]!) })
    if (/^\/api\/session\/[^/]+\/(message|inbox)$/.test(url.pathname)) return json({ data: [], cursor: {} })
    if (/^\/api\/session\/[^/]+\/permission$/.test(url.pathname)) {
      const id = url.pathname.split("/")[3]
      return json({ data: (input.permissions?.() ?? []).filter((item) => (item as { sessionID?: string }).sessionID === id) })
    }
    if (url.pathname === "/api/agent")
      return json({
        location,
        data: [
          { id: "build", mode: "primary", hidden: false, permissions: [] },
          { id: "plan", mode: "primary", hidden: false, permissions: [] },
        ],
      })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
    return input.server.handle(url, request)
  }
}
