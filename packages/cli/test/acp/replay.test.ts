import { describe, expect, test } from "bun:test"
import path from "node:path"
import type { SessionMessageInfo } from "@orbit/client/promise"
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
