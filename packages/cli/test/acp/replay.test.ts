import type { LoadSessionResponse, PromptResponse, SessionNotification } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import path from "node:path"
import type { SessionMessageInfo } from "@orbit/client/promise"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import { createAcpFixture, expectOk, initialize, newSession, type AcpProcess } from "./subprocess"
import { assistantMessage, makeSession, startWire } from "./wire-fixture"

describe("acp session replay over the wire", () => {
  test("replays user, text, reasoning, and tool messages in order on session/load", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_replay", makeSession("ses_replay"))
    acp.server.messages.set("ses_replay", replayFixtureMessages())
    await acp.initialize()

    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_replay", mcpServers: [] })

    const updates = acp.updates.filter((item) => item.update.sessionUpdate !== "available_commands_update")
    expect(updates.every((update) => update.sessionId === "ses_replay")).toBe(true)
    expect(updates.map((item) => item.update.sessionUpdate)).toEqual([
      "user_message_chunk",
      "user_message_chunk",
      "user_message_chunk",
      "agent_message_chunk",
      "agent_thought_chunk",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
      "tool_call_update",
      "tool_call",
    ])
    expect(updates[1]?.update).toMatchObject({
      content: { type: "resource_link", uri: "file:///workspace/note.md", name: "note.md", mimeType: "text/markdown" },
    })
    expect(updates[2]?.update).toMatchObject({
      content: { type: "resource", resource: { mimeType: "text/plain", text: "hello" } },
    })
    expect(updates[4]?.update).toMatchObject({ messageId: "msg_assistant:reasoning:0" })
    expect(updates[6]?.update).toMatchObject({
      toolCallId: "call_done",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "done" } },
        { type: "content", content: { type: "image", mimeType: "image/png", data: "AAAA" } },
      ],
      rawOutput: { metadata: { exit: 0 } },
    })
    expect(updates[8]?.update).toMatchObject({
      toolCallId: "call_running",
      status: "in_progress",
      title: "pwd",
      locations: [],
    })
    expect(updates[10]?.update).toMatchObject({
      toolCallId: "call_failed",
      status: "failed",
      content: [
        { type: "content", content: { type: "text", text: "partial" } },
        { type: "content", content: { type: "text", text: "failed hard" } },
      ],
    })
    expect(updates[11]?.update).toMatchObject({ toolCallId: "call_streaming", status: "pending", rawInput: {} })
    // Every replayed pending call shows the recorded input and, for a shell, the command as its title.
    expect(updates[5]?.update).toMatchObject({ title: "printf done", rawInput: { command: "printf done" } })
    expect(updates[7]?.update).toMatchObject({ title: "pwd", rawInput: { command: "pwd" } })
    expect(updates[9]?.update).toMatchObject({ title: "read", rawInput: { path: "/workspace/missing.ts" } })
  })

  test("continues replay after one message fails to translate", async () => {
    await using acp = await startWire({
      fetch(request) {
        if (request.path !== "/api/session/ses_replay_failure/message") return undefined
        return Response.json({
          data: [
            replayToolMessage("call_first", { status: "error", input: {}, metadata: {} }),
            replayToolMessage("call_after", {
              status: "completed",
              input: { command: "printf done" },
              metadata: { exit: 0 },
              content: [{ type: "text", text: "done" }],
            }),
          ],
          cursor: {},
        })
      },
    })
    acp.server.sessions.set("ses_replay_failure", makeSession("ses_replay_failure"))
    await acp.initialize()

    const loaded = await acp.request("session/load", {
      cwd: "/workspace",
      sessionId: "ses_replay_failure",
      mcpServers: [],
    })

    expect(loaded.configOptions).toBeDefined()
    expect(
      acp.updates.flatMap((item) =>
        item.update.sessionUpdate === "tool_call" || item.update.sessionUpdate === "tool_call_update"
          ? [[item.update.toolCallId, item.update.sessionUpdate]]
          : [],
      ),
    ).toEqual([
      ["call_first", "tool_call"],
      ["call_after", "tool_call"],
      ["call_after", "tool_call_update"],
    ])
  })
})

// A replayed call names the places the tool recorded when it resolved them, never the input's own spelling of a path:
// `cfg/notes.md` can be a link to a folder outside the project. With no place recorded (a call from before the places
// were kept, or a tool that never resolved one) a replayed update names none and draws no diff. Class 4, 8 and 12.
describe("acp session replay names the recorded places", () => {
  const real = path.resolve("/outside/config/notes.md")
  const link = path.resolve("/workspace/cfg/notes.md")
  const input = { file_path: "cfg/notes.md", old_string: "a", new_string: "b", content: "b" }
  const states = {
    completed: { status: "completed", content: [{ type: "text", text: "ok" }] },
    running: { status: "running" },
    error: { status: "error", error: { type: "tool.error", message: "no" } },
  }
  for (const tool of ["write", "edit", "read", "notebook_edit", "glob", "grep", "lsp", "patch"])
    for (const [name, state] of Object.entries(states))
      for (const recorded of [true, false])
        test(`${tool} ${name} with ${recorded ? "the recorded place" : "no recorded place"}`, async () => {
          await using acp = await startWire()
          acp.server.sessions.set("ses_places", makeSession("ses_places"))
          acp.server.messages.set("ses_places", [
            {
              ...assistantMessage("msg_places"),
              content: [
                {
                  type: "tool",
                  id: "call_places",
                  name: tool,
                  time: { created: 1, completed: 2 },
                  state: { ...state, input, metadata: recorded ? { places: [real] } : {} },
                },
              ],
            },
          ] as unknown as SessionMessageInfo[])
          await acp.initialize()
          await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_places", mcpServers: [] })

          const updates = acp.updates.flatMap((item) =>
            item.update.sessionUpdate === "tool_call" || item.update.sessionUpdate === "tool_call_update"
              ? [item.update]
              : [],
          )
          expect(updates.length).toBe(2)
          // Everything a person is shown outside the raw input: the places and the diff's file.
          const shown = updates.flatMap((update) => [
            ...(update.locations ?? []).map((item) => item.path),
            ...(update.content ?? []).flatMap((item) => (item.type === "diff" ? [item.path] : [])),
          ])
          expect(shown).not.toContain(link)
          expect(shown.every((item) => item === real)).toBe(true)
          if (!recorded) expect(shown).toEqual([])
          // The pending call carries the recorded input and names only the recorded places (checked in `shown`).
          expect(updates[0]).toMatchObject({ status: "pending", title: tool, rawInput: input })
        })
})

// A shell call's replayed rows show the command and the recorded input, and never a `cwd` where the command did not run.
// `cfg` is a link to a folder outside the project: the command ran in `real`, which the record holds or does not.
describe("acp session replay of a shell call through a link", () => {
  const real = path.resolve("/outside/config")
  const session = path.resolve("/workspace")
  const states = {
    completed: { status: "completed", content: [{ type: "text", text: "ok" }] },
    running: { status: "running" },
    error: { status: "error", error: { type: "tool.error", message: "no" } },
  }
  for (const tool of ["bash", "powershell"])
    for (const [name, state] of Object.entries(states))
      for (const recorded of [true, false])
        test(`${tool} ${name} with a workdir, ${recorded ? "recorded" : "not recorded"}`, async () => {
          await using acp = await startWire()
          acp.server.sessions.set("ses_shell", makeSession("ses_shell"))
          acp.server.messages.set("ses_shell", [
            {
              ...assistantMessage("msg_shell"),
              content: [
                {
                  type: "tool",
                  id: "call_shell",
                  name: tool,
                  time: { created: 1, completed: 2 },
                  state: {
                    ...state,
                    input: { command: "echo ran", workdir: "cfg", cwd: "/elsewhere" },
                    metadata: recorded ? { places: [real] } : {},
                  },
                },
              ],
            },
          ] as unknown as SessionMessageInfo[])
          await acp.initialize()
          await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_shell", mcpServers: [] })

          const updates = acp.updates.flatMap((item) =>
            item.update.sessionUpdate === "tool_call" || item.update.sessionUpdate === "tool_call_update"
              ? [item.update]
              : [],
          )
          expect(updates.length).toBe(2)
          expect(updates[0]).toMatchObject({ status: "pending", title: "echo ran" })
          for (const update of updates) {
            if ("rawInput" in update) expect(update.rawInput).toEqual({ command: "echo ran", workdir: "cfg" })
            const shown = (update.locations ?? []).map((item) => item.path)
            expect(shown).toEqual(recorded ? [real] : [])
            expect(shown).not.toContain(session)
          }
        })

  test("a shell call without a workdir shows the command and the session folder", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_shell", makeSession("ses_shell"))
    acp.server.messages.set("ses_shell", [
      {
        ...assistantMessage("msg_shell"),
        content: [
          {
            type: "tool",
            id: "call_shell",
            name: "bash",
            time: { created: 1, completed: 2 },
            state: { status: "running", input: { command: "echo ran" }, metadata: { places: [session] } },
          },
        ],
      },
    ] as unknown as SessionMessageInfo[])
    await acp.initialize()
    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_shell", mcpServers: [] })
    const first = acp.updates.find((item) => item.update.sessionUpdate === "tool_call")?.update
    expect(first).toMatchObject({ title: "echo ran", rawInput: { command: "echo ran" } })
  })
})

// permissions-6-p2 T17 (§2.8, §4.0 M6; FU-M3-039; class 3). A session that moved keeps its earlier calls: a shell call
// without a workdir ran in the folder the session was in at the time, so its replay names that folder, and a call after
// the move names the folder it moved to. Before the first move the folder in effect is the one that move left; the
// control, a session that never moved, names its own folder for every call. Mutation: give every call the session's
// current folder (the call before the move names the new folder).
describe("acp session replay of a moved session", () => {
  const shell = (id: string, created: number) => ({
    ...assistantMessage(`msg_${id}`, { time: { created, completed: created + 1 } }),
    content: [
      {
        type: "tool",
        id,
        name: "bash",
        time: { created, completed: created + 1 },
        state: { status: "completed", input: { command: "pwd" }, metadata: {}, content: [] },
      },
    ],
  })
  const moved = {
    id: "msg_moved",
    type: "location-switched",
    time: { created: 3 },
    location: { directory: "/workspace" },
    previous: { location: { directory: "/workspace-old" } },
  }

  // A move recorded without the folder it left: the calls before it fall back to the session's folder, not the folder it
  // went to. Mutation: fall back to the move's own folder (the call before it names `/workspace-next`).
  const unrecorded = {
    id: "msg_unrecorded",
    type: "location-switched",
    time: { created: 3 },
    location: { directory: "/workspace-next" },
  }

  for (const row of [
    {
      name: "moved mid-history",
      messages: [shell("call_before", 1), moved, shell("call_after", 5)],
      before: "/workspace-old",
      after: "/workspace",
    },
    {
      name: "moved without the folder it left",
      messages: [shell("call_before", 1), unrecorded, shell("call_after", 5)],
      before: "/workspace",
      after: "/workspace-next",
    },
    {
      name: "never moved",
      messages: [shell("call_before", 1), shell("call_after", 5)],
      before: "/workspace",
      after: "/workspace",
    },
  ])
    test(`replay gives each call the folder it ran in: ${row.name}`, async () => {
      await using acp = await startWire()
      acp.server.sessions.set("ses_moved", makeSession("ses_moved"))
      acp.server.messages.set("ses_moved", row.messages as unknown as SessionMessageInfo[])
      await acp.initialize()
      await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_moved", mcpServers: [] })

      const ran = acp.updates.flatMap((item) =>
        item.update.sessionUpdate === "tool_call" ? [[item.update.toolCallId, item.update.rawInput]] : [],
      )
      expect(ran).toEqual([
        ["call_before", { command: "pwd", cwd: row.before }],
        ["call_after", { command: "pwd", cwd: row.after }],
      ])
    })
})

function replayToolMessage(id: string, state: Record<string, unknown>) {
  return {
    ...assistantMessage(`msg_${id}`),
    content: [{ type: "tool", id, name: "shell", time: { created: 1, completed: 2 }, state }],
  }
}

function replayFixtureMessages(): SessionMessageInfo[] {
  return [
    {
      id: "msg_user",
      type: "user",
      text: "hello",
      time: { created: 1 },
      files: [
        { data: "", mime: "text/markdown", name: "note.md", source: { type: "uri", uri: "file:///workspace/note.md" } },
        { data: "aGVsbG8=", mime: "text/plain", name: "inline.txt", source: { type: "inline" } },
      ],
    },
    assistantMessage("msg_assistant", {
      time: { created: 2, completed: 3 },
      content: [
        { type: "text", text: "answer" },
        { type: "reasoning", text: "thinking" },
        {
          type: "tool",
          id: "call_done",
          name: "shell",
          time: { created: 2, completed: 3 },
          state: {
            status: "completed",
            input: { command: "printf done" },
            metadata: { exit: 0 },
            content: [
              { type: "text", text: "done" },
              { type: "file", uri: "data:image/png;base64,AAAA", mime: "image/png", name: "image.png" },
            ],
          },
        },
        {
          type: "tool",
          id: "call_running",
          name: "shell",
          time: { created: 2, ran: 2 },
          state: { status: "running", input: { command: "pwd" }, metadata: {} },
        },
        {
          type: "tool",
          id: "call_failed",
          name: "read",
          time: { created: 2, completed: 3 },
          state: {
            status: "error",
            input: { path: "/workspace/missing.ts" },
            metadata: { bytes: 0 },
            content: [{ type: "text", text: "partial" }],
            error: { type: "tool.error", message: "failed hard" },
          },
        },
        {
          type: "tool",
          id: "call_streaming",
          name: "shell",
          time: { created: 2 },
          state: { status: "streaming", input: '{"command":' },
        },
      ],
    }),
  ]
}

// clients-ux-21 P4-T2, row 28 (FU-M2-024): a real `orb acp` with its own server and a scripted model. The reply's first
// attempt stops at the output limit with a draft, under the runner's own output cap, and the runner asks again at the
// model's maximum with an output-escalation notice that names the draft's message. Live, the draft was already streamed
// and cannot be taken back; a replay of the same history skips it and shows the whole reply only.
// Mutation: replay the assistant message the notice names, and the draft comes back.
describe("acp session replay of a replaced attempt", () => {
  const draft = "A draft that stopped at the output limit."
  const whole = "The whole reply."

  test("replay skips a replaced attempt", async () => {
    const asked: number[] = []
    await using fixture = await createAcpFixture({
      respond: (body) => {
        const request = body as {
          readonly tools?: unknown
          readonly max_tokens?: number
          readonly max_completion_tokens?: number
        }
        if (!request.tools) return "Title"
        asked.push(request.max_completion_tokens ?? request.max_tokens ?? 0)
        return asked.length === 1 ? reply(draft, "length") : reply(whole, "stop")
      },
    })
    // The runner's own output cap, below the model's limit of 10 000, is what an escalation raises.
    const config = path.join(fixture.root, "config", "orbit.json")
    await Bun.write(config, JSON.stringify({ ...(await Bun.file(config).json()), output_token_cap: 2_000 }))
    const acp = fixture.spawn()
    await initialize(acp)
    const session = await newSession(acp, fixture.home)

    const answered = expectOk(
      await acp.request<PromptResponse>(
        "session/prompt",
        { sessionId: session.sessionId, prompt: [{ type: "text", text: "Write the reply" }] },
        60_000,
      ),
    )
    expect(answered.stopReason).toBe("end_turn")
    // The second request is the escalation, at the model's maximum, not a resume under the cap.
    expect(asked).toEqual([2_000, 10_000])
    // Live, the draft was streamed before the notice, so the replay below is what hides it.
    const live = messageText(await drain(acp, session.sessionId))
    expect(live).toContain(draft)
    expect(live).toContain(whole)

    expectOk(
      await acp.request<LoadSessionResponse>("session/load", {
        cwd: fixture.home,
        sessionId: session.sessionId,
        mcpServers: [],
      }),
    )
    expect(messageText(await drain(acp, session.sessionId))).toBe(whole)
  }, CLI_STALL_LIMIT)

  // A prompt carries metadata that its client chose (the prompt route's `metadata`), and the synthetic route and plugins
  // add synthetics with any metadata, so only the runner's output-escalation notice names an attempt that it replaced, as
  // the model's history and the terminal UI read it. Control rows: `replaces` beside another notice, or beside none,
  // hides nothing, and neither does a prompt whose metadata copies that notice. Mutations: take the notice from any
  // message, and the prompt hides the reply it names; take `replaces` from any synthetic, and the control rows lose the
  // draft.
  // FU-M4-201, the runner-notice delivery rule: a client can POST a synthetic message whose metadata copies that notice,
  // and it reaches history steered or queued, with a delivery. The model still reads the reply it names, so the replay
  // shows it too: only the runner's notice, recorded with no delivery, replaces anything. Mutation: drop the delivery
  // check in the replay, and the steer and queue rows lose the draft.
  const escalation = { notice: "output-escalation", replaces: "msg_draft" }
  test.each([
    ["an output-escalation notice", escalation, undefined, "keptwhole"],
    ["a notice of another kind", { notice: "fallback", replaces: "msg_draft" }, undefined, "keptdraftwhole"],
    ["no notice", { replaces: "msg_draft" }, undefined, "keptdraftwhole"],
    ["a client's steered output-escalation notice", escalation, "steer", "keptdraftwhole"],
    ["a client's queued output-escalation notice", escalation, "queue", "keptdraftwhole"],
  ] as const)("only a notice names a replaced attempt: a synthetic with %s", async (_, metadata, delivery, shown) => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_named", makeSession("ses_named"))
    acp.server.messages.set("ses_named", [
      {
        id: "msg_prompt",
        type: "user",
        text: "hello",
        time: { created: 1 },
        metadata: { notice: "output-escalation", replaces: "msg_kept" },
      },
      assistantMessage("msg_kept", { content: [{ type: "text", text: "kept" }] }),
      assistantMessage("msg_draft", { content: [{ type: "text", text: "draft" }] }),
      { id: "msg_notice", type: "synthetic", text: "", time: { created: 3 }, metadata, ...(delivery && { delivery }) },
      assistantMessage("msg_whole", { content: [{ type: "text", text: "whole" }] }),
    ])
    await acp.initialize()
    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_named", mcpServers: [] })

    expect(messageText(acp.updates.map((item) => item.update))).toBe(shown)
  })
})

// Every update the process has sent for the session and the test has not read yet, oldest first.
async function drain(acp: AcpProcess, sessionId: string) {
  const updates: SessionNotification["update"][] = []
  while (true) {
    const next = await acp
      .waitForNotification<SessionNotification>("session/update", (params) => params.sessionId === sessionId, 1)
      .catch(() => undefined)
    if (!next) return updates
    updates.push(next.params.update)
  }
}

// The text of the model's reply in those updates.
function messageText(updates: ReadonlyArray<SessionNotification["update"]>) {
  return updates
    .flatMap((update) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? [update.content.text] : [],
    )
    .join("")
}

// A scripted reply that ends as `finish` says.
function reply(text: string, finish: string) {
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ]
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}
