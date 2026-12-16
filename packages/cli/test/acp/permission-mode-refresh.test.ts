// clients-ux-19-p1 §2.7: ACP reads the session's permission mode again on each event that may change it, and the reads
// run at once. These rows hold a read's answer on the wire fixture's server so that it lands after a later one, which is
// the moment the option could go back to a mode the session has left.
import { expect, test } from "bun:test"
import type { SessionConfigOption } from "@agentclientprotocol/sdk"
import {
  durableEvent,
  ephemeralEvent,
  rpcError,
  secondModel,
  startSession,
  startWire,
  testModel,
  type Wire,
} from "./wire-fixture"

/**
 * A permission mode route whose reads answer with the state as it was when each read arrived. A read made while `hold`
 * is set waits for `release`, and `held` resolves once it has arrived.
 */
function heldRoute() {
  const route = {
    state: {
      mode: "default",
      root: "ses_root",
      allow_bypass: false,
      available: ["default", "accept-edits", "plan", "dont-ask"],
      unavailable: [],
    },
    hold: false,
    held: Promise.withResolvers<void>(),
    release: () => {},
    fetch: (request: { readonly method: string; readonly path: string }) => {
      if (request.method !== "GET" || !request.path.endsWith("/permission-mode")) return undefined
      const answer = Response.json({ data: route.state })
      if (!route.hold) return answer
      route.hold = false
      route.held.resolve()
      return new Promise<Response>((resolve) => (route.release = () => resolve(answer)))
    },
  }
  return route
}

const permissionValues = (acp: Wire, sessionId: string) =>
  acp.updates.flatMap((item) =>
    item.sessionId === sessionId && item.update.sessionUpdate === "config_option_update"
      ? item.update.configOptions.flatMap((option: SessionConfigOption) =>
          option.id === "permission_mode" ? [option.currentValue] : [],
        )
      : [],
  )

// Two quick selections by another client: the read made for the first answers after the read made for the second. The
// option shows the second, and the first's answer is dropped. Mutation: offer every answer (drop the latest-read check);
// the option goes back to accept-edits after plan.
test("an earlier read that answers last does not put the option back on the mode the session left", async () => {
  const route = heldRoute()
  await using acp = await startSession({ fetch: route.fetch })
  const selected = (mode: string) =>
    acp.server.send(durableEvent("session.permission.mode.selected", { sessionID: acp.sessionId, mode, source: "api" }))

  route.state = { ...route.state, mode: "accept-edits" }
  route.hold = true
  selected("accept-edits")
  await route.held.promise

  route.state = { ...route.state, mode: "plan" }
  selected("plan")
  await acp.until(() => permissionValues(acp, acp.sessionId).includes("plan"), "a pushed Permissions option in plan")

  // The first read answers now, with the state it was given (accept-edits). A later change is read and pushed after it,
  // so the dropped answer has had its turn by the time that push arrives.
  route.release()
  route.state = { ...route.state, mode: "dont-ask" }
  selected("dont-ask")
  await acp.until(
    () => permissionValues(acp, acp.sessionId).includes("dont-ask"),
    "a pushed Permissions option in dont-ask",
  )
  expect(permissionValues(acp, acp.sessionId)).toEqual(["plan", "dont-ask"])
})

// The same holds for the reads a config change starts, which read every attached session. Mutation: as above.
test("an earlier read started by a config change that answers last is dropped too", async () => {
  const route = heldRoute()
  await using acp = await startSession({ fetch: route.fetch })

  route.state = { ...route.state, mode: "accept-edits" }
  route.hold = true
  acp.server.send(ephemeralEvent("config.updated", {}))
  await route.held.promise

  route.state = { ...route.state, mode: "plan" }
  acp.server.send(ephemeralEvent("config.updated", {}))
  await acp.until(() => permissionValues(acp, acp.sessionId).includes("plan"), "a pushed Permissions option in plan")

  route.release()
  route.state = { ...route.state, mode: "dont-ask" }
  acp.server.send(ephemeralEvent("config.updated", {}))
  await acp.until(
    () => permissionValues(acp, acp.sessionId).includes("dont-ask"),
    "a pushed Permissions option in dont-ask",
  )
  expect(permissionValues(acp, acp.sessionId)).toEqual(["plan", "dont-ask"])
})

// The attach reads the mode too, and a selection by another client can land while that read is out. The attach's read is
// held with the old mode, the selection is read and answers plan, then the held read answers default. The editor sees
// only plan: the session/new answer leaves the option out, and a push brings plan. Mutations: read before the entry is in
// `sessions` (the selection is dropped, no second read starts and the option stays on default); apply the attach's
// answer whatever was read since (drop the `=== 0` check; the session/new answer shows default, a mode the session left).
test("a selection that lands while the attach reads the mode is read again and wins over the attach's answer", async () => {
  const route = heldRoute()
  await using acp = await startWire({ fetch: route.fetch })
  await acp.initialize()
  const reads = () =>
    acp.server.requests.filter((request) => request.method === "GET" && request.path.endsWith("/permission-mode"))

  route.hold = true
  const created = acp.newSession()
  await route.held.promise
  const sessionId = reads()[0]?.path.split("/").at(-2) ?? ""
  expect(sessionId).toStartWith("ses_")

  route.state = { ...route.state, mode: "plan" }
  acp.server.send(
    durableEvent("session.permission.mode.selected", { sessionID: sessionId, mode: "plan", source: "api" }),
  )
  await acp.until(() => reads().length === 2, "a read started by the selection")
  route.release()

  const session = await created
  await acp.until(() => permissionValues(acp, sessionId).includes("plan"), "a pushed Permissions option in plan")
  const answered = (session.configOptions ?? []).flatMap((option: SessionConfigOption) =>
    option.id === "permission_mode" ? [option.currentValue] : [],
  )
  expect([...answered, ...permissionValues(acp, sessionId)]).toEqual(["plan"])
})

// Control (class 14): reads that answer in order are each applied, so the check drops only answers a later read
// overtook. Mutation: apply only the first read's answer (compare with 1); the option never reaches plan.
test("control: reads that answer in order are each applied", async () => {
  const route = heldRoute()
  await using acp = await startSession({ fetch: route.fetch })
  for (const mode of ["accept-edits", "plan"]) {
    route.state = { ...route.state, mode }
    acp.server.send(durableEvent("session.permission.mode.selected", { sessionID: acp.sessionId, mode, source: "api" }))
    await acp.until(() => permissionValues(acp, acp.sessionId).includes(mode), `a pushed Permissions option in ${mode}`)
  }
  expect(permissionValues(acp, acp.sessionId)).toEqual(["accept-edits", "plan"])
})

// A read that fails after the session was attached (the server cannot say the mode for now) changes nothing: the option
// stays on the last mode the server said, and later pushes still carry it. The failed read is waited for, then two model
// switches by another client each push the options, so the failed answer has had its turn before the rows are read.
// Mutation: offer a failed read's empty answer (drop `!permission`); the option leaves the editor.
test("a read that fails after attach leaves the option on the last mode the server said", async () => {
  const failed = Promise.withResolvers<void>()
  const route = { fail: false }
  await using acp = await startSession({
    fetch: (request) => {
      if (request.method !== "GET" || !request.path.endsWith("/permission-mode")) return undefined
      if (!route.fail)
        return Response.json({
          data: {
            mode: "default",
            root: "ses_root",
            allow_bypass: false,
            available: ["default", "plan"],
            unavailable: [],
          },
        })
      route.fail = false
      failed.resolve()
      return Response.json({ message: "unavailable" }, { status: 503 })
    },
  })
  route.fail = true
  acp.server.send(
    durableEvent("session.permission.mode.selected", { sessionID: acp.sessionId, mode: "plan", source: "api" }),
  )
  await failed.promise
  for (const model of [secondModel.id, testModel.id]) {
    acp.server.send(
      durableEvent("session.model.selected", { sessionID: acp.sessionId, model: { providerID: "test", id: model } }),
    )
    await acp.until(
      () =>
        acp.updates.some(
          (item) =>
            item.sessionId === acp.sessionId &&
            item.update.sessionUpdate === "config_option_update" &&
            item.update.configOptions.some(
              (option: SessionConfigOption) => option.id === "model" && option.currentValue === `test/${model}`,
            ),
        ),
      `a pushed model option on ${model}`,
    )
  }
  const pushes = acp.updates.flatMap((item) =>
    item.sessionId === acp.sessionId && item.update.sessionUpdate === "config_option_update"
      ? [item.update.configOptions.find((option: SessionConfigOption) => option.id === "permission_mode")?.currentValue]
      : [],
  )
  expect(pushes).toEqual(["default", "default"])
})

// Class 9 at the ACP door: a refusal's message reaches the editor written out, whatever the server put in it: a title
// sequence, a line break, a carriage return and a bell. Mutation: drop `plain` in `toRequestError`.
test("a refusal's control characters and line breaks reach the editor written out", async () => {
  const message = "Bypass is off\u001b]0;owned\u0007\nnext line\rover"
  await using acp = await startSession({
    fetch: (request) =>
      request.method === "POST" && request.path.endsWith("/permission-mode")
        ? Response.json(
            { _tag: "PermissionModeForbiddenError", mode: "bypass", reason: "managed", message },
            { status: 403 },
          )
        : undefined,
  })
  const refused = await rpcError(
    acp.request("session/set_config_option", {
      sessionId: acp.sessionId,
      configId: "permission_mode",
      value: "bypass",
    }),
  )
  expect(refused.data).toEqual({ type: "permission_mode", mode: "bypass", reason: "managed" })
  expect(refused.message).toContain("Bypass is off\\x1b]0;owned\\x07\\nnext line\\x0dover")
  expect(refused.message).not.toMatch(/[\u0000-\u001f\u007f]/)
})
