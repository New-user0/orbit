import type { PromptResponse, SessionNotification } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { Orbit } from "@orbit/client/promise"
import path from "node:path"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

describe("acp retry subprocess", () => {
  test("reports provider retries during the turn and on cancellation", async () => {
    await using fixture = await createAcpFixture({
      respond: () =>
        Response.json(
          { error: { message: "rate-limited upstream", type: "rate_limit_error" } },
          // A long backoff keeps the retry pending until the cancel lands.
          { status: 429, headers: { "retry-after": "30" } },
        ),
    })
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)

    const prompt = acp.send<PromptResponse>("session/prompt", {
      sessionId: session.sessionId,
      prompt: [{ type: "text", text: "hello" }],
    })
    const scheduled = await acp.waitForNotification<SessionNotification>(
      "session/update",
      (params) => params.sessionId === session.sessionId && params.update.sessionUpdate === "session_info_update",
    )
    const retry = scheduled.params.update._meta?.["orbit/retry"]
    expect(retry).toMatchObject({ attempt: 2, error: { message: expect.stringContaining("rate-limited upstream") } })

    await acp.notify("session/cancel", { sessionId: session.sessionId })
    const response = expectOk(await prompt.response)
    expect(response.stopReason).toBe("cancelled")
    expect(response._meta?.["orbit/retry"]).toEqual(retry)
  }, CLI_STALL_LIMIT)
})

// clients-ux-26-p3, Doors row `acp limit.steps after a wake-up` (FU-M4-007, D5; the coordinator decisions of 12 Dec).
// ACP sends no `turn`, so its prompt meets a step limit only in a turn that another door limited. Here that door is the
// HTTP API of the same private server that `orb acp` started (`server-address.ts` hands the row its address): a prompt
// with `maxSteps: 2` starts the turn, and the editor's prompt is steered into it while its first step is held, so it
// joins that turn. The turn spends its two steps and ends; a synthetic message queued in the same busy period then
// wakes the Session into a turn of its own. The wake-up keeps the limit of the turn before it, with a fresh step
// allowance: its two steps each call Read, and the limit ends it before a third. The busy period's one terminal is the
// editor prompt's, and `max_turn_requests` reaches the client as its stop reason.
// Mutations: map `limit.steps` to `end_turn` in `ACPTranslate` (the stop reason is `end_turn`); count a wake-up's steps
// from the prompt that set the limit, as before D5 (the wake-up gets no request).
describe("acp turn limits subprocess", () => {
  test("acp limit.steps after a wake-up", async () => {
    const wake = "Background work finished: look at notes.txt."
    const held = Promise.withResolvers<void>()
    const reached = Promise.withResolvers<void>()
    // The model's requests in the session, each as the messages it carried; a request without tools is the title's.
    const asked: string[] = []
    await using fixture = await createAcpFixture({
      respond: (request) => {
        const body = request as { readonly tools?: unknown; readonly messages?: unknown }
        if (!body.tools) return "Title"
        const messages = JSON.stringify(body.messages)
        asked.push(messages)
        if (asked.length === 1) {
          reached.resolve()
          return held.promise.then(() => "First answer.")
        }
        // The wake-up reads a file at each step, so only the limit ends it; a third request would end it on its own.
        if (messages.includes(wake) && asked.filter((item) => item.includes(wake)).length <= 2)
          return new Response(readCall(path.join(fixture.home, "notes.txt"), `call_read_${asked.length}`), {
            headers: { "content-type": "text/event-stream" },
          })
        return "Second answer."
      },
    })
    await Bun.write(path.join(fixture.home, "notes.txt"), "notes\n")
    const address = path.join(fixture.root, "server-address.json")
    const acp = fixture.spawn({
      BUN_OPTIONS: `--preload=${path.join(import.meta.dir, "server-address.ts")}`,
      ORBIT_TEST_SERVER_ADDRESS: address,
    })
    await initialize(acp)
    const session = await newSession(acp, fixture.home)
    // `orb acp` answers only once its server reported where it listens, and the preload writes the file before that.
    const server = (await Bun.file(address).json()) as { readonly url: string; readonly password: string }
    const api = Orbit.make({
      baseUrl: server.url,
      headers: { authorization: `Basic ${btoa(`orbit:${server.password}`)}` },
    })
    const sessionID = session.sessionId

    await api.session.prompt({ sessionID, text: "Limited by the API.", turn: { maxSteps: 2 } })
    await reached.promise
    const prompt = acp.send<PromptResponse>("session/prompt", {
      sessionId: sessionID,
      prompt: [{ type: "text", text: "Steered in by the editor." }],
    })
    // The editor's prompt waits in the inbox as a steer before the held step ends, so the turn takes it at its next step.
    await until(async () => (await api.session.inbox.list({ sessionID })).some((item) => item.type === "user"))
    await api.session.synthetic({ sessionID, text: wake, delivery: "queue" })
    held.resolve()

    expect(expectOk(await prompt.response).stopReason).toBe("max_turn_requests")
    // Two steps for the limited turn (the second carries the editor's prompt), then two for the wake-up and no third.
    expect(asked.map((item) => [item.includes("Steered in by the editor."), item.includes(wake)])).toEqual([
      [false, false],
      [true, false],
      [true, true],
      [true, true],
    ])
  }, CLI_STALL_LIMIT)
})

// Polls `check` until it holds, within the runner's stall limit.
async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + CLI_STALL_LIMIT - 10_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("the condition did not hold in time")
    await Bun.sleep(20)
  }
}

// A streamed reply that calls Read on `file`.
function readCall(file: string, id: string) {
  const call = { index: 0, id, type: "function", function: { name: "Read", arguments: "" } }
  const chunks = [
    { choices: [{ delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }], usage: null },
    {
      choices: [
        { delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ file_path: file }) } }] } },
      ],
      usage: null,
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: null },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
  ]
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`
}
