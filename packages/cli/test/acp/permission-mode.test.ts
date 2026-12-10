// clients-ux-19-p1 §2.7 in process: ACP's "Permissions" option. permission-mode.subprocess.test.ts runs the agent as a
// child against the real server; these run the same agent in this process against the wire fixture, whose permission
// mode route answers as each row sets it, so the lines that build, refresh and select the option are recorded.
import { expect, test } from "bun:test"
import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import { durableEvent, ephemeralEvent, rpcError, startSession, type ServerRequest, type Wire } from "./wire-fixture"

/** The permission mode route of a fake server: `state` is what a read answers, and `answer` what a selection gets. */
function modeRoute() {
  const route = {
    state: {
      mode: "default",
      root: "ses_root",
      allow_bypass: false,
      available: ["default", "accept-edits", "plan"],
      unavailable: [],
    } as Record<string, unknown>,
    answer: undefined as Response | undefined,
    selections: [] as unknown[],
    /** What else the server changes when it takes a selection, such as the agent plan switches to. */
    selected: (_mode: string) => {},
    fetch: (request: ServerRequest) => {
      if (!request.path.endsWith("/permission-mode")) return undefined
      if (request.method === "GET") return Response.json({ data: route.state })
      route.selections.push(request.body)
      if (route.answer) return route.answer
      const mode = (request.body as { mode: string }).mode
      route.state = { ...route.state, mode }
      route.selected(mode)
      return Response.json({ data: route.state })
    },
  }
  return route
}

const permission = (options: ReadonlyArray<SessionConfigOption> | null | undefined) =>
  options?.find((option) => option.id === "permission_mode")

const updates = (acp: Wire, sessionId: string) =>
  acp.updates.flatMap((item) =>
    item.sessionId === sessionId && item.update.sessionUpdate === "config_option_update"
      ? [item.update.configOptions]
      : [],
  )

// The option shows the mode the server reads with the modes a selection would take now, in Orbit's words, and is read
// again when the config changes. Mutations: leave the server's answer out of the option; drop the refresh on
// `config.updated`.
test("the Permissions option follows the server's mode, and a config change reads it again", async () => {
  const route = modeRoute()
  await using acp = await startSession({ fetch: route.fetch })
  expect(permission(acp.session.configOptions)).toEqual({
    id: "permission_mode",
    name: "Permissions",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Ask before changes" },
      { value: "accept-edits", name: "Accept file edits" },
      { value: "plan", name: "Plan (read only)" },
    ],
  })

  route.state = { ...route.state, mode: "accept-edits" }
  acp.server.send(ephemeralEvent("config.updated", {}))
  const pushed = await acp.until(
    () => updates(acp, acp.sessionId).find((options) => permission(options)?.currentValue === "accept-edits"),
    "a pushed Permissions option in accept-edits",
  )
  expect(permission(pushed)?.currentValue).toBe("accept-edits")

  // A selection by another client, and an agent switch (plan is an agent), are read again the same way. Mutations: drop
  // the refresh on a selection; drop it on an agent switch.
  route.state = { ...route.state, mode: "plan" }
  acp.server.send(
    durableEvent("session.permission.mode.selected", { sessionID: acp.sessionId, mode: "plan", source: "api" }),
  )
  await acp.until(
    () => updates(acp, acp.sessionId).find((options) => permission(options)?.currentValue === "plan"),
    "a pushed Permissions option in plan",
  )
  route.state = { ...route.state, mode: "dont-ask" }
  acp.server.send(
    durableEvent("session.agent.selected", { sessionID: acp.sessionId, agent: "plan", previous: "build" }),
  )
  await acp.until(
    () => updates(acp, acp.sessionId).find((options) => permission(options)?.currentValue === "dont-ask"),
    "a pushed Permissions option in dont-ask",
  )
})

// Choosing a mode selects it on the server without `allow_bypass` and answers with the server's new state and the agent
// the session has then, since choosing plan switches to the plan agent; a value that is not a mode is refused before any
// request. Mutations: send `allow_bypass`; answer with the option as it was; answer with the agent as it was.
test("choosing a mode selects it without allow_bypass, and a value that is not a mode is refused", async () => {
  const route = modeRoute()
  await using acp = await startSession({ fetch: route.fetch })
  route.selected = (mode) => {
    const session = acp.server.sessions.get(acp.sessionId)
    if (session && mode === "plan") acp.server.sessions.set(acp.sessionId, { ...session, agent: "plan" })
  }
  const chosen = await acp.request("session/set_config_option", {
    sessionId: acp.sessionId,
    configId: "permission_mode",
    value: "plan",
  })
  expect(route.selections).toEqual([{ mode: "plan" }])
  expect(permission(chosen.configOptions)?.currentValue).toBe("plan")
  expect(chosen.configOptions.find((option) => option.id === "mode")?.currentValue).toBe("plan")

  const invalid = await rpcError(
    acp.request("session/set_config_option", {
      sessionId: acp.sessionId,
      configId: "permission_mode",
      value: "sideways",
    }),
  )
  expect(JSON.stringify(invalid)).toContain("sideways")
  expect(route.selections).toHaveLength(1)
})

// A refusal answers the request with the server's reason, written out so that it cannot act on the editor's terminal
// (class 9, class 13). Mutations: drop the mapping of a refusal (the agent fails with an internal error); drop `plain`.
test("a refused mode answers with the server's reason, with its control characters written out", async () => {
  const route = modeRoute()
  await using acp = await startSession({ fetch: route.fetch })
  for (const [status, tag, reason] of [
    [403, "PermissionModeForbiddenError", "not_allowed"],
    [400, "PermissionModeUnavailableError", "environment"],
  ] as const) {
    route.answer = Response.json(
      { _tag: tag, mode: "bypass", reason, message: "Bypass is off\u001b[2J\u0007 here" },
      { status },
    )
    const refused = await rpcError(
      acp.request("session/set_config_option", {
        sessionId: acp.sessionId,
        configId: "permission_mode",
        value: "bypass",
      }),
    )
    expect(refused.data).toEqual({ type: "permission_mode", mode: "bypass", reason })
    expect(refused.message).toContain("Bypass is off")
    expect(refused.message).not.toMatch(/[\u0000-\u001f\u007f]/)
  }
})

// A server that cannot say the mode (an older one) gives the editor no Permissions option. Mutation: offer one anyway.
test("no Permissions option when the server cannot say the mode", async () => {
  await using acp = await startSession()
  expect(permission(acp.session.configOptions)).toBeUndefined()
})
