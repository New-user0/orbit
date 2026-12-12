import { afterEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test"
import {
  Orbit,
  type EventSubscribeOutput,
  type JsonValue,
  type SessionMessageAssistantTool,
  type SessionMessageInfo,
  type SessionTurnOptions,
  type TokenUsageInfo,
} from "@orbit/client/promise"
import { EOL } from "node:os"
import path from "node:path"
import { runNonInteractivePrompt } from "../../src/run/noninteractive"
import { reportRunError } from "../../src/run/run"
import { UI } from "../../src/run/ui"
import { isolatedEnv } from "../fixture/environment"
import { startSlot } from "../fixture/start-gate"
import { tmpdir } from "../fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

type V2Event = EventSubscribeOutput
type FormInfo = Extract<V2Event, { type: "form.created" }>["data"]["form"]
const location = { directory: "/work tree", workspaceID: "wrk_1" }

function ok<T>(data: T) {
  return Promise.resolve(data)
}

function form(id: string, sessionID: string): FormInfo {
  return {
    id,
    sessionID,
    title: "Input requested",
    fields: [{ key: "authorization", type: "external", url: "https://example.com/form" }],
  }
}

function formCreated(info: FormInfo, eventLocation = location): V2Event {
  return { id: `evt_${info.id}`, created: 0, type: "form.created", location: eventLocation, data: { form: info } }
}

function prompted(inboxID: string): V2Event {
  return {
    id: "evt_prompted",
    created: 0,
    type: "session.inbox.delivered",
    durable: { aggregateID: "ses_1", seq: 0, version: 1 },
    data: { sessionID: "ses_1", inboxID },
  }
}

function settled(
  outcome: "success" | "interrupted" = "success",
  reason: "user" | "shutdown" | "superseded" | "inactivity" = "user",
): V2Event {
  if (outcome === "interrupted")
    return {
      id: "evt_interrupted",
      created: 0,
      type: "session.execution.interrupted",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: { sessionID: "ses_1", reason },
    }
  return {
    id: "evt_succeeded",
    created: 0,
    type: "session.execution.succeeded",
    durable: { aggregateID: "ses_1", seq: 1, version: 1 },
    data: { sessionID: "ses_1" },
  }
}

function stepStarted(messageID = "msg_assistant", agent = "build"): V2Event {
  return {
    id: `evt_step_started_${messageID}`,
    created: 1,
    type: "session.step.started",
    durable: { aggregateID: "ses_1", seq: 1, version: 1 },
    data: {
      started: 1,
      sessionID: "ses_1",
      assistantMessageID: messageID,
      agent,
      model: { providerID: "test", id: "test-model" },
    },
  }
}

function stepFailed(message: string, messageID = "msg_assistant", cost?: number): V2Event {
  return {
    id: `evt_step_failed_${messageID}`,
    created: 2,
    type: "session.step.failed",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: {
      sessionID: "ses_1",
      assistantMessageID: messageID,
      ...(cost === undefined
        ? {}
        : { cost, tokens: { input: 2, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
      error: { type: "provider.transport", message },
    },
  }
}

function stepEnded(messageID: string, finish: "stop" | "length" | "tool-calls" = "stop", cost = 0): V2Event {
  return {
    id: `evt_step_ended_${messageID}`,
    created: 3,
    type: "session.step.ended",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: {
      sessionID: "ses_1",
      assistantMessageID: messageID,
      finish,
      cost,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  }
}

function textEnded(messageID: string, text: string, ordinal = 0): V2Event {
  return {
    id: `evt_text_ended_${messageID}_${ordinal}`,
    created: 2,
    type: "session.text.ended",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: { sessionID: "ses_1", assistantMessageID: messageID, ordinal, text },
  }
}

// What the hidden notice carries when the runner raises the output limit and answers again from the start.
const replacing = (messageID: string): Record<string, JsonValue> => ({
  notice: "output-escalation",
  replaces: messageID,
})

function escalation(metadata: Record<string, JsonValue>, description?: string): V2Event {
  return {
    id: "evt_escalation",
    created: 3,
    type: "session.synthetic",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: { sessionID: "ses_1", text: "The output limit was raised.", description, metadata },
  }
}

function reasoningEnded(messageID: string, text: string): V2Event {
  return {
    id: `evt_reasoning_ended_${messageID}`,
    created: 2,
    type: "session.reasoning.ended",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: { sessionID: "ses_1", assistantMessageID: messageID, ordinal: 0, text },
  }
}

function toolInputStarted(messageID: string, name: string): V2Event {
  return {
    id: `evt_tool_input_${messageID}`,
    created: 2,
    type: "session.tool.input.started",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: { sessionID: "ses_1", assistantMessageID: messageID, id: "call_tool", name },
  }
}

// The model finished writing the call, so it goes ahead; its result has not come back yet.
function toolCalled(messageID: string): V2Event {
  return {
    id: `evt_tool_called_${messageID}`,
    created: 3,
    type: "session.tool.called",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: { sessionID: "ses_1", assistantMessageID: messageID, id: "call_tool", input: {}, executed: false },
  }
}

function toolSucceeded(messageID: string): V2Event {
  return {
    id: `evt_tool_success_${messageID}`,
    created: 3,
    type: "session.tool.success",
    durable: { aggregateID: "ses_1", seq: 3, version: 2 },
    data: {
      sessionID: "ses_1",
      assistantMessageID: messageID,
      id: "call_tool",
      metadata: {},
      content: [{ type: "text", text: "done" }],
      executed: false,
    },
  }
}

function failingTool(messageID: string, name: string, error: { type: string; message: string }): V2Event[] {
  return [
    toolInputStarted(messageID, name),
    {
      id: `evt_tool_failed_${messageID}`,
      created: 3,
      type: "session.tool.failed",
      durable: { aggregateID: "ses_1", seq: 3, version: 2 },
      data: { sessionID: "ses_1", assistantMessageID: messageID, id: "call_tool", error, executed: false },
    },
  ]
}

// A tool call that the model began and the output limit cut off before its input was complete.
const truncatedTool = (messageID: string, name = "write") =>
  failingTool(messageID, name, {
    type: "tool.input-truncated",
    message: "The tool call was cut off by the output limit.",
  })

function permissionAsked(action: string, resources: string[]): V2Event {
  return {
    id: "evt_permission",
    created: 0,
    type: "permission.asked",
    data: { id: "per_1", sessionID: "ses_1", action, resources },
  }
}

// What the server projects for an assistant message, for a run that reads its history instead of its events.
function assistant(
  id: string,
  finish: "stop" | "length" | "tool-calls" | "error" | undefined,
  text?: string,
  error?: { type: string; message: string },
  spent?: { cost: number; tokens: number },
): SessionMessageInfo {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test-model" },
    content: text === undefined ? [] : [{ type: "text", text }],
    ...(finish ? { finish } : {}),
    ...(error ? { error } : {}),
    ...(spent
      ? { cost: spent.cost, tokens: { input: spent.tokens, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
      : {}),
    time: { created: 2, completed: 3 },
  }
}

// A response of the model that called the structured-output tool once, and how the server settled that call.
function handedIn(
  id: string,
  value: Record<string, JsonValue>,
  status: "completed" | "error" = "completed",
  callID = `call_${id}`,
): SessionMessageInfo {
  const state: SessionMessageAssistantTool["state"] =
    status === "completed"
      ? { status: "completed", input: value, content: [{ type: "text", text: "accepted" }] }
      : { status: "error", input: value, error: { type: "output.rejected", message: "rejected" } }
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test-model" },
    content: [{ type: "tool", id: callID, name: "StructuredOutput", state, time: { created: 2, completed: 3 } }],
    finish: "tool-calls",
    time: { created: 2, completed: 3 },
  }
}

function synthetic(id: string, metadata: Record<string, JsonValue>, description?: string): SessionMessageInfo {
  return { id, type: "synthetic", text: "The output limit was raised.", description, metadata, time: { created: 3 } }
}

// The messages of a session that the server returns, newest first and ending with the prompt of the run.
function history(...chronological: SessionMessageInfo[]) {
  return (promptID: string): SessionMessageInfo[] => [
    ...chronological.toReversed(),
    { id: promptID, type: "user", text: "hello", time: { created: 1 } },
  ]
}

function executionFailed(message: string, type = "provider.transport"): V2Event {
  return {
    id: "evt_execution_failed",
    created: 3,
    type: "session.execution.failed",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: {
      sessionID: "ses_1",
      error: { type, message },
    },
  }
}

function failedTool(inboxID: string): V2Event[] {
  return [
    prompted(inboxID),
    {
      id: "evt_failed_tool_input",
      created: 1,
      type: "session.tool.input.started",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        name: "shell",
      },
    },
    {
      id: "evt_failed_tool_called",
      created: 2,
      type: "session.tool.called",
      durable: { aggregateID: "ses_1", seq: 2, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        input: { command: "printf partial && false" },
        executed: true,
      },
    },
    {
      id: "evt_failed_tool_progress",
      created: 3,
      type: "session.tool.progress",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        metadata: { checkpoint: 1 },
      },
    },
    {
      id: "evt_failed_tool_terminal",
      created: 4,
      type: "session.tool.failed",
      durable: { aggregateID: "ses_1", seq: 4, version: 2 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_failed_tool",
        id: "call_failed_tool",
        error: { type: "unknown", message: "tool failed" },
        metadata: { checkpoint: 1 },
        content: [{ type: "text", text: "partial output" }],
        executed: true,
      },
    },
    settled(),
  ]
}

function answered(text: string) {
  return (inboxID: string): V2Event[] => [
    prompted(inboxID),
    {
      id: "evt_text_ended",
      created: 1,
      type: "session.text.ended",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: { sessionID: "ses_1", assistantMessageID: "msg_answer", ordinal: 0, text },
    },
    settled(),
  ]
}

function successfulGrep(inboxID: string): V2Event[] {
  const text = "Found 2 matches\n/src/a.ts:\n  Line 1: needle\n/src/b.ts:\n  Line 2: needle"
  return [
    prompted(inboxID),
    {
      id: "evt_grep_input",
      created: 1,
      type: "session.tool.input.started",
      durable: { aggregateID: "ses_1", seq: 1, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        name: "grep",
      },
    },
    {
      id: "evt_grep_called",
      created: 2,
      type: "session.tool.called",
      durable: { aggregateID: "ses_1", seq: 2, version: 1 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        input: { pattern: "needle" },
        executed: true,
      },
    },
    {
      id: "evt_grep_success",
      created: 3,
      type: "session.tool.success",
      durable: { aggregateID: "ses_1", seq: 3, version: 2 },
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_grep",
        id: "call_grep",
        metadata: { matches: 2 },
        content: [{ type: "text", text }],
        executed: false,
      },
    },
    settled(),
  ]
}

// Runs one non-interactive prompt against a mocked SDK. `turn` produces the
// live events the prompt admission triggers, keyed by the generated message ID.
async function run(input: {
  turn: (inboxID: string) => V2Event[]
  pendingForms?: FormInfo[]
  attached?: boolean
  format?: "default" | "json" | "stream-json" | "result"
  jsonSchema?: unknown
  envelope?: { cwd: string; agent?: string; model?: string; version: string }
  compatibility?: "v1"
  cancel?: (input: { sessionID: string; formID: string }) => Promise<void>
  renderTool?: (part: SessionMessageAssistantTool) => Promise<void>
  renderToolError?: (part: SessionMessageAssistantTool) => Promise<void>
  messages?: (inboxID: string) => SessionMessageInfo[]
  wait?: () => Promise<void>
  verbose?: boolean
  terminalDelay?: number
  // How the event stream ends once the events of the turn have been delivered: it finishes, or the connection drops.
  streamEnd?: "done" | "disconnect"
  thinking?: boolean
  // Called as an event is about to be delivered, which waits for what it returns.
  beforeEvent?: (event: V2Event) => void | Promise<void>
  // The history is not returned until this settles.
  historyGate?: Promise<void>
  // The limits and fallback model the prompt asks for, and whether the fake server admits them (an old one drops them).
  options?: SessionTurnOptions
  admit?: boolean
  // The turn options the fake server records instead of the ones it was sent.
  admitTurn?: SessionTurnOptions
  // What the server's turn usage route answers for the prompt; nothing spent unless a test says so. `usageAnswer` replaces
  // the answer: a string is the body it returns, anything else is thrown.
  usage?: { steps: number; cost: number; tokens?: TokenUsageInfo }
  usageAnswer?: unknown
}) {
  // A call that no stub covers fails at once and offline. It used to reach DNS for orbit.test, which cost seconds per call and
  // made the file time out whenever the resolver was slow.
  const sdk = Orbit.make({
    baseUrl: "https://orbit.test",
    fetch: (async (request: RequestInfo | URL) => {
      throw new Error(`unstubbed request: ${request instanceof Request ? request.url : String(request)}`)
    }) as unknown as typeof fetch,
  })
  const values: V2Event[] = [{ id: "evt_connected", type: "server.connected", data: {} }]
  let wake: (() => void) | undefined
  let queued = false
  const wait = Promise.withResolvers<void>()
  const stream = (async function* (): AsyncGenerator<V2Event, void, unknown> {
    while (true) {
      const value = values.shift()
      if (!value) {
        if (input.streamEnd === "disconnect" && queued) throw new Error("socket closed")
        if (input.streamEnd === "done" && queued) return
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        continue
      }
      if (value.type.startsWith("session.execution.")) {
        if (input.terminalDelay) await Bun.sleep(input.terminalDelay)
        setTimeout(wait.resolve, 0)
      }
      await input.beforeEvent?.(value)
      yield value
    }
  })()
  spyOn(sdk.event, "subscribe").mockImplementation(() => stream)
  spyOn(sdk.shell, "list").mockImplementation(() => ok({ data: [] }) as never)
  spyOn(sdk.permission, "list").mockImplementation(() => ok([]) as never)
  spyOn(sdk.permission, "reply").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session, "interrupt").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session.inbox, "cancel").mockImplementation(() => ok(undefined) as never)
  spyOn(sdk.session.form, "list").mockImplementation(
    (request) => ok(input.pendingForms?.filter((item) => item.sessionID === request.sessionID) ?? []) as never,
  )
  spyOn(sdk.form, "list").mockImplementation(
    () =>
      ok({
        location: { ...location, project: { id: "proj_1", directory: location.directory } },
        data: input.pendingForms?.filter((item) => item.sessionID === "global") ?? [],
      }) as never,
  )
  spyOn(sdk.session.form, "cancel").mockImplementation((request) => (input.cancel?.(request) ?? ok(undefined)) as never)
  let promptID = "msg_prompt"
  spyOn(sdk.session, "wait").mockImplementation(() => input.wait?.() ?? wait.promise)
  spyOn(sdk.session, "turnUsage").mockImplementation(
    (request) =>
      (input.usageAnswer !== undefined
        ? typeof input.usageAnswer === "string"
          ? ok(input.usageAnswer)
          : Promise.reject(input.usageAnswer)
        : request.message === promptID
        ? ok({
            steps: input.usage?.steps ?? 0,
            cost: input.usage?.cost ?? 0,
            counted: 0,
            breakdown: input.usage?.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
        : Promise.reject(new Error(`no turn for ${request.message}`))) as never,
  )
  spyOn(sdk.message, "list").mockImplementation(async () => {
    await input.historyGate
    return {
      data: input.messages?.(promptID) ?? [{ id: promptID, type: "user", text: "hello", time: { created: 1 } }],
      cursor: {},
    }
  })
  spyOn(sdk.session, "prompt").mockImplementation((request) => {
    const messageID = request.id ?? "msg_prompt"
    promptID = messageID
    values.push(...input.turn(messageID))
    queued = true
    wake?.()
    wake = undefined
    const payload = { text: "hello", ...(input.admit === false ? {} : { turn: input.admitTurn ?? request.turn }) }
    return ok({
      id: messageID,
      sessionID: "ses_1",
      time: { created: 1 },
      type: "user",
      payload,
      delivery: "steer",
    }) as never
  })
  await runNonInteractivePrompt({
    client: sdk,
    sessionID: "ses_1",
    location,
    message: "hello",
    files: [],
    thinking: input.thinking ?? false,
    verbose: input.verbose,
    format: input.format ?? "default",
    jsonSchema: input.jsonSchema,
    envelope: input.envelope,
    turn: input.options,
    attached: input.attached ?? false,
    compatibility: input.compatibility,
    renderTool: input.renderTool ?? (() => Promise.resolve()),
    renderToolError: input.renderToolError ?? (() => Promise.resolve()),
  })
  return sdk
}

// `tty` is whether stdout is a terminal, which decides where the answer is written. A run is a pipe unless it says so.
// `record` keeps what a run throws, which `orb run` reports itself, and `capture` fails the test with it.
async function record(input: Parameters<typeof run>[0] & { tty?: boolean }) {
  const stdout: string[] = []
  const stderr: string[] = []
  const exitCode = process.exitCode
  const isTTY = process.stdout.isTTY
  Object.defineProperty(process.stdout, "isTTY", { value: input.tty ?? false, configurable: true, writable: true })
  const stdoutWrite = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  try {
    const outcome = await run(input).then(
      (sdk) => ({ sdk, error: undefined }),
      (thrown) => ({ sdk: undefined, error: thrown }),
    )
    return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode, ...outcome }
  } finally {
    process.exitCode = exitCode ?? 0
    Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true, writable: true })
    stdoutWrite.mockRestore()
    stderrWrite.mockRestore()
  }
}

async function capture(input: Parameters<typeof record>[0]) {
  const output = await record(input)
  if (output.error !== undefined) throw output.error
  return { stdout: output.stdout, stderr: output.stderr, exitCode: output.exitCode }
}

// The events that a format of JSON lines printed.
const events = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

afterEach(() => {
  mock.restore()
  process.exitCode = 0
})

describe("runNonInteractivePrompt", () => {
  // --verbose prints what each step of the run spent, from its step event, in the text format only: the JSON formats
  // carry the turn's figures in their result instead. Mutations: drop the --verbose check, or drop the text-format check.
  test("--verbose prints each step's usage in the text format only", async () => {
    const turn = (inboxID: string) => [prompted(inboxID), stepStarted("msg_a"), stepEnded("msg_a", "stop", 0.25), settled()]
    const line = "usage: 1 in, 1 out, 0 reasoning, 0 cache read, 0 cache write, cost 0.25"
    const printed = async (input: { verbose: boolean; format?: "json" }) => {
      const output = await capture({ turn, ...input })
      return `${output.stdout}${output.stderr}`.includes(line)
    }
    expect({
      verbose: await printed({ verbose: true }),
      quiet: await printed({ verbose: false }),
      json: await printed({ verbose: true, format: "json" }),
    }).toEqual({ verbose: true, quiet: false, json: false })
  })

  test("result format prints one JSON object with the final answer", async () => {
    const output = await capture({ format: "result", turn: answered("All tests pass.") })
    expect(output.stdout.trim().split("\n")).toHaveLength(1)
    expect(JSON.parse(output.stdout)).toMatchObject({
      type: "result",
      sessionID: "ses_1",
      is_error: false,
      result: "All tests pass.",
    })
  })

  test("a JSON schema reads the answer from the accepted hand-in, never from the text", async () => {
    const schema = { type: "object", properties: { count: { type: "number" } } }
    const valid = await capture({
      format: "result",
      jsonSchema: schema,
      turn: answered("Done."),
      messages: history(handedIn("msg_one", { count: 3 })),
    })
    expect(JSON.parse(valid.stdout)).toMatchObject({ is_error: false, structured_output: { count: 3 } })

    // JSON in the prose is not the answer, fenced or not.
    for (const text of ['{"count": 3}', '```json\n{"count": 3}\n```']) {
      const prose = await capture({ format: "result", jsonSchema: schema, turn: answered(text) })
      const result = JSON.parse(prose.stdout)
      expect(result).toMatchObject({ is_error: true, error: "The run ended without an accepted structured answer." })
      expect(result).not.toHaveProperty("structured_output")
      expect(prose.exitCode).toBe(1)
    }
  })

  test("the latest hand-in is the answer, and a rejected one leaves none", async () => {
    const schema = { type: "object" }
    const later = await capture({
      format: "result",
      jsonSchema: schema,
      turn: answered("Done."),
      messages: history(
        handedIn("msg_one", { count: 1 }),
        handedIn("msg_two", { count: 2 }, "error"),
        handedIn("msg_three", { count: 3 }),
      ),
    })
    expect(JSON.parse(later.stdout)).toMatchObject({ is_error: false, structured_output: { count: 3 } })

    const rejected = await capture({
      format: "result",
      jsonSchema: schema,
      turn: answered("Done."),
      messages: history(handedIn("msg_one", { count: 1 }), handedIn("msg_two", { count: 2 }, "error")),
    })
    expect(JSON.parse(rejected.stdout)).toMatchObject({ is_error: true })
    expect(JSON.parse(rejected.stdout)).not.toHaveProperty("structured_output")
  })

  test("keeps formatted tool output and compact tool metadata in JSON", async () => {
    const output = await capture({ format: "json", turn: successfulGrep })
    const events = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "tool_use",
      part: {
        tool: "grep",
        state: {
          status: "completed",
          output: expect.stringContaining("Found 2 matches"),
          metadata: {
            metadata: { matches: 2 },
            content: [{ type: "text", text: expect.stringContaining("/src/a.ts") }],
          },
        },
      },
    })
    expect(events[0].part.state.metadata.metadata).toEqual({ matches: 2 })
    expect(events[0].part.state.metadata.result).toBeUndefined()
  })

  test("uses session.wait then reconciles projected output without a terminal event", async () => {
    const idle = Promise.withResolvers<void>()
    let done = false
    const task = capture({
      format: "json",
      turn: (messageID) => [prompted(messageID)],
      wait: () => idle.promise,
      messages: (messageID) => [
        {
          id: "msg_assistant",
          type: "assistant",
          agent: "build",
          model: { providerID: "test", id: "test-model" },
          content: [{ type: "text", text: "projected answer" }],
          finish: "stop",
          time: { created: 2, completed: 3 },
        },
        { id: messageID, type: "user", text: "hello", time: { created: 1 } },
      ],
    }).then((output) => {
      done = true
      return output
    })

    await Bun.sleep(0)
    await Bun.sleep(0)
    expect(done).toBe(false)
    idle.resolve()
    const output = await task
    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([expect.objectContaining({ type: "text", part: expect.objectContaining({ text: "projected answer" }) })])
  })

  test("reports an observed execution failure before prompt promotion", async () => {
    const output = await capture({
      format: "json",
      turn: () => [executionFailed("instructions unavailable")],
      messages: () => [],
    })

    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({
        type: "error",
        error: { type: "provider.transport", message: "instructions unavailable" },
      }),
    ])
    expect(output.exitCode).toBe(1)
  })

  test("waits for a terminal failure when idle wins before projection", async () => {
    for (const promotedBeforeFailure of [true, false]) {
      const output = await capture({
        format: "json",
        turn: (messageID) => [
          ...(promotedBeforeFailure ? [prompted(messageID)] : []),
          executionFailed("selection unavailable"),
        ],
        messages: (messageID) =>
          promotedBeforeFailure ? [{ id: messageID, type: "user", text: "hello", time: { created: 1 } }] : [],
        wait: () => Promise.resolve(),
        terminalDelay: 10,
      })

      expect(output.exitCode).toBe(1)
      expect(output.stdout).toContain("selection unavailable")
    }
  })

  test("cancels session and global form blockers and exits on pre-promotion interrupt", async () => {
    const sdk = await run({
      pendingForms: [form("frm_pending", "ses_1"), form("frm_pending_global", "global")],
      // No prompted event: the execution settles interrupted before promotion,
      // which must not leave the consume loop waiting forever.
      turn: () => [formCreated(form("frm_live", "global")), settled("interrupted")],
    })
    const globalOptions = {
      headers: {
        "x-orbit-directory": "%2Fwork%20tree",
      },
    }
    expect(sdk.session.form.cancel).toHaveBeenCalledWith({ sessionID: "global", formID: "frm_live" }, globalOptions)
    expect(sdk.session.form.cancel).toHaveBeenCalledWith({ sessionID: "ses_1", formID: "frm_pending" })
    expect(sdk.session.form.cancel).toHaveBeenCalledWith(
      { sessionID: "global", formID: "frm_pending_global" },
      globalOptions,
    )
    expect(sdk.form.list).toHaveBeenCalledWith({
      location: { directory: "/work tree" },
    })
    expect(process.exitCode).toBe(1)
  })

  test("attach mode cancels only session-owned forms", async () => {
    const sdk = await run({
      attached: true,
      pendingForms: [form("frm_pending", "ses_1"), form("frm_pending_global", "global")],
      turn: (messageID) => [formCreated(form("frm_live", "global")), prompted(messageID), settled()],
    })
    expect(sdk.session.form.cancel).toHaveBeenCalledWith({ sessionID: "ses_1", formID: "frm_pending" })
    expect(sdk.form.list).not.toHaveBeenCalled()
    expect(sdk.session.form.cancel).not.toHaveBeenCalledWith(
      { sessionID: "global", formID: "frm_live" },
      expect.anything(),
    )
    expect(sdk.session.form.cancel).not.toHaveBeenCalledWith(
      { sessionID: "global", formID: "frm_pending_global" },
      expect.anything(),
    )
    expect(process.exitCode).toBe(1)
  })

  test("V1 JSON output flushes step_start before an unrelated step failure", async () => {
    const output = await capture({
      compatibility: "v1",
      format: "json",
      turn: (messageID) => [
        prompted(messageID),
        stepStarted(),
        stepFailed("Provider request failed"),
        executionFailed("Provider request failed"),
      ],
    })

    expect(
      output.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    ).toEqual([
      expect.objectContaining({ type: "step_start", part: expect.objectContaining({ type: "step-start" }) }),
      expect.objectContaining({
        type: "error",
        error: { type: "provider.transport", message: "Provider request failed" },
      }),
    ])
    expect(output.stderr).toBe("")
    const sdk = await run({ compatibility: "v1", turn: (messageID) => [prompted(messageID), settled()] })
    expect(sdk.session.wait).not.toHaveBeenCalled()
    expect(sdk.message.list).not.toHaveBeenCalled()
  })

  test("V1 default output flushes step_start before an unrelated execution failure", async () => {
    const output = await capture({
      compatibility: "v1",
      turn: (messageID) => [prompted(messageID), stepStarted(), executionFailed("Execution failed")],
    })

    expect(output.stdout).toBe("")
    expect(output.stderr).toContain("> build · test-model")
    expect(output.stderr).toMatch(/Error: (\u001b\[0m)?Execution failed/)
    expect(output.stderr.indexOf("> build · test-model")).toBeLessThan(output.stderr.indexOf("Execution failed"))
  })

  test("V1 preserves terminal-finish failure suppression before content", async () => {
    const output = await capture({
      compatibility: "v1",
      format: "json",
      turn: (messageID) => [
        prompted(messageID),
        stepStarted(),
        stepFailed("The provider response ended unexpectedly."),
        executionFailed("The provider response ended unexpectedly."),
      ],
    })

    expect(output).toEqual({ stdout: "", stderr: "", exitCode: 0 })
  })

  test("renders a native terminal failure snapshot when live progress was missed", async () => {
    const rendered: SessionMessageAssistantTool[] = []
    const failed: SessionMessageAssistantTool[] = []
    await capture({
      turn: (inboxID) => failedTool(inboxID).filter((event) => event.type !== "session.tool.progress"),
      renderTool: (part) => {
        rendered.push(part)
        return Promise.resolve()
      },
      renderToolError: (part) => {
        failed.push(part)
        return Promise.resolve()
      },
    })

    expect(rendered).toMatchObject([
      {
        id: "call_failed_tool",
        state: {
          status: "completed",
          metadata: { checkpoint: 1 },
          content: [{ type: "text", text: "partial output" }],
        },
      },
    ])
    expect(failed).toMatchObject([
      {
        id: "call_failed_tool",
        state: {
          status: "error",
          metadata: { checkpoint: 1 },
          content: [{ type: "text", text: "partial output" }],
          error: { message: "tool failed" },
        },
      },
    ])
  })

  test("keeps failed tool partial output out of the explicit V1 JSON bridge shape", async () => {
    const output = await capture({ compatibility: "v1", format: "json", turn: failedTool })
    const events = output.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "tool_use",
      part: {
        type: "tool",
        id: "call_failed_tool",
        tool: "shell",
        state: {
          status: "error",
          input: { command: "printf partial && false" },
          error: "tool failed",
        },
      },
    })
    expect(events[0].part.state.output).toBeUndefined()
    expect(events[0].part.state.metadata.metadata).toBeUndefined()
    expect(events[0].part.state.metadata.content).toBeUndefined()
    expect(output.stderr).toBe("")
  })
})

describe("runNonInteractivePrompt while the runner recovers", () => {
  const errors = (stderr: string) => stderr.match(/Error: /g) ?? []
  // A run with nothing to wait for, so that it reads its history as soon as it can.
  const idle = { turn: (messageID: string) => [prompted(messageID)], wait: () => Promise.resolve() }

  test("a failed step that another step follows is not an error", async () => {
    const turn = (messageID: string) => [
      prompted(messageID),
      stepFailed("stream ended"),
      stepStarted(),
      textEnded("msg_answer", "recovered"),
      settled(),
    ]

    const text = await capture({ turn })
    expect(text.exitCode).toBe(0)
    expect(text.stderr).not.toContain("stream ended")
    expect(errors(text.stderr)).toEqual([])
    expect(text.stdout).toBe(`recovered${EOL}`)

    const result = await capture({ format: "result", turn })
    expect(JSON.parse(result.stdout)).toMatchObject({
      type: "result",
      sessionID: "ses_1",
      is_error: false,
      result: "recovered",
    })
    expect(result.exitCode).toBe(0)

    const json = await capture({ format: "json", turn })
    expect(events(json.stdout).map((event) => event.type)).toEqual(["step_start", "text"])
    expect(json.exitCode).toBe(0)
  })

  describe("when the events are behind the history", () => {
    // The server ended the run and answered the wait before the events of its last steps reached this process. They
    // arrive while the history is being read, which is returned after the last of them.
    const behind = (before: V2Event[], late: V2Event[], messages: SessionMessageInfo[]) => {
      const waitGate = Promise.withResolvers<void>()
      const historyGate = Promise.withResolvers<void>()
      return {
        turn: (messageID: string) => [prompted(messageID), ...before, ...late],
        wait: () => waitGate.promise,
        historyGate: historyGate.promise,
        messages: history(...messages),
        beforeEvent: async (event: V2Event) => {
          if (event === late[0]) {
            waitGate.resolve()
            await Bun.sleep(20)
          }
          if (event.type.startsWith("session.execution.")) setTimeout(historyGate.resolve, 20)
        },
      }
    }

    test("a failed step that the history shows another step followed is not an error", async () => {
      const output = await capture(
        behind(
          [stepFailed("stream ended", "msg_one")],
          [stepStarted("msg_two"), textEnded("msg_two", "recovered"), stepEnded("msg_two"), settled()],
          [
            assistant("msg_one", undefined, undefined, { type: "provider.transport", message: "stream ended" }),
            assistant("msg_two", "stop", "recovered"),
          ],
        ),
      )
      expect(errors(output.stderr)).toEqual([])
      expect(output.stderr).not.toContain("stream ended")
      expect(output.stdout).toBe(`recovered${EOL}`)
      expect(output.exitCode).toBe(0)
    })

    test("text that the output limit cut is joined to the text that the history shows after it", async () => {
      const output = await capture(
        behind(
          [stepStarted("msg_one"), textEnded("msg_one", "forty-tw"), stepEnded("msg_one", "length")],
          [stepStarted("msg_two"), textEnded("msg_two", "o."), stepEnded("msg_two"), settled()],
          [assistant("msg_one", "length", "forty-tw"), assistant("msg_two", "stop", "o.")],
        ),
      )
      expect(output.stdout).toBe(`forty-two.${EOL}`)
      expect(output.exitCode).toBe(0)
    })

    test("a failure that the history shows is reported once, and so is the failure of the execution", async () => {
      const failure = { type: "provider.transport", message: "gave up" }
      const output = await capture(
        behind(
          [],
          [stepStarted("msg_one"), stepFailed("gave up", "msg_one"), executionFailed("gave up")],
          [assistant("msg_one", undefined, undefined, failure)],
        ),
      )
      expect(errors(output.stderr)).toHaveLength(1)
      expect(output.exitCode).toBe(1)
    })
  })

  test("the failure of the execution is reported once and replaces a step failure that was held back", async () => {
    const turn = (messageID: string) => [
      prompted(messageID),
      stepFailed("step message"),
      executionFailed("execution message"),
    ]

    const text = await capture({ turn })
    expect(errors(text.stderr)).toHaveLength(1)
    expect(text.stderr).toContain("execution message")
    expect(text.stderr).not.toContain("step message")
    expect(text.exitCode).toBe(1)

    const json = await capture({ format: "json", turn })
    expect(events(json.stdout)).toEqual([
      expect.objectContaining({ type: "error", error: { type: "provider.transport", message: "execution message" } }),
    ])
    expect(json.exitCode).toBe(1)
  })

  test("a failed step that nothing follows is reported when the execution succeeds and when the stream ends", async () => {
    const endings = [
      { turn: (messageID: string) => [prompted(messageID), stepFailed("late failure"), settled()] },
      {
        turn: (messageID: string) => [prompted(messageID), stepFailed("late failure")],
        streamEnd: "done" as const,
        wait: () => Bun.sleep(20),
      },
      {
        turn: (messageID: string) => [prompted(messageID), stepFailed("late failure")],
        streamEnd: "disconnect" as const,
        wait: () => Bun.sleep(20),
      },
    ]

    for (const ending of endings) {
      const text = await capture(ending)
      expect(errors(text.stderr)).toHaveLength(1)
      expect(text.stderr).toContain("late failure")
      expect(text.exitCode).toBe(1)

      const json = await capture({ ...ending, format: "json" })
      expect(events(json.stdout)).toEqual([
        expect.objectContaining({ type: "error", error: { type: "provider.transport", message: "late failure" } }),
      ])

      const result = await capture({ ...ending, format: "result" })
      expect(JSON.parse(result.stdout)).toMatchObject({ is_error: true })
      expect(result.exitCode).toBe(1)
    }
  })

  test("a failed step is reported when the run is stopped by someone else", async () => {
    // This run did not ask for the interruption, so it does not hide the failure that came before it.
    const output = await capture({
      turn: (messageID) => [prompted(messageID), stepFailed("late failure"), settled("interrupted")],
    })
    expect(errors(output.stderr)).toHaveLength(1)
    expect(output.stderr).toContain("late failure")
    expect(output.exitCode).toBe(1)
  })

  test("a failed step is reported in place of the interruption that follows it", async () => {
    const failed = await capture({
      turn: (messageID) => [prompted(messageID), stepFailed("late failure"), settled("interrupted", "shutdown")],
    })
    expect(errors(failed.stderr)).toHaveLength(1)
    expect(failed.stderr).toContain("late failure")
    expect(failed.stderr).not.toContain("Session interrupted")
    expect(failed.exitCode).toBe(1)

    // With nothing held back, the interruption is what is reported.
    const interrupted = await capture({
      turn: (messageID) => [prompted(messageID), settled("interrupted", "shutdown")],
    })
    expect(errors(interrupted.stderr)).toHaveLength(1)
    expect(interrupted.stderr).toContain("Session interrupted: shutdown")
    expect(interrupted.exitCode).toBe(1)
  })

  test("the result reports a stop that the user did not ask for as an interruption with its reason", async () => {
    const envelope = { cwd: "/tmp", version: "test" }
    const shutdown = await capture({
      format: "result",
      envelope,
      turn: (messageID) => [prompted(messageID), settled("interrupted", "shutdown")],
    })
    expect(JSON.parse(shutdown.stdout)).toMatchObject({ is_error: true, outcome: "interrupted", reason: "shutdown" })
    expect(shutdown.exitCode).toBe(1)
  })

  test("the result takes the run's own outcome before the answer's validity, field by field", async () => {
    const envelope = { cwd: "/tmp", version: "test" }
    const jsonSchema = { type: "object" }
    const answer =
      (text: string, ...ending: V2Event[]) =>
      (messageID: string) => [
        prompted(messageID),
        stepStarted("msg_one"),
        textEnded("msg_one", text),
        stepEnded("msg_one"),
        ...ending,
      ]
    const rows: {
      name: string
      turn: (messageID: string) => V2Event[]
      messages?: (messageID: string) => SessionMessageInfo[]
      expected: Record<string, unknown>
      absent: string[]
    }[] = [
      {
        name: "success",
        turn: answer("Done.", settled()),
        messages: history(handedIn("msg_one", { a: 1 })),
        expected: { is_error: false, outcome: "succeeded", structured_output: { a: 1 } },
        absent: ["reason", "error"],
      },
      {
        name: "no accepted hand-in after a success",
        turn: answer("nope", settled()),
        expected: {
          is_error: true,
          outcome: "failed",
          reason: "invalid_output",
          error: "The run ended without an accepted structured answer.",
        },
        absent: ["structured_output"],
      },
      {
        name: "the turn ending without an answer",
        turn: (messageID) => [
          prompted(messageID),
          executionFailed("The turn ended without handing in an answer.", "output.missing"),
        ],
        expected: {
          is_error: true,
          outcome: "failed",
          reason: "invalid_output",
          subtype: "error",
          error: "The turn ended without handing in an answer.",
        },
        absent: ["structured_output"],
      },
      {
        name: "the attempt limit",
        turn: (messageID) => [
          prompted(messageID),
          executionFailed("The model did not hand in an answer within 5 attempts.", "limit.structured-output"),
        ],
        messages: history(handedIn("msg_one", { a: 1 }, "error")),
        expected: {
          is_error: true,
          outcome: "failed",
          reason: "error",
          subtype: "error_max_structured_output_retries",
        },
        absent: ["structured_output"],
      },
      {
        name: "failure with an empty answer",
        turn: (messageID) => [prompted(messageID), executionFailed("boom")],
        expected: { is_error: true, outcome: "failed", reason: "error", error: "boom" },
        absent: ["structured_output"],
      },
      {
        name: "failure after an accepted answer",
        turn: answer("nope", executionFailed("boom")),
        messages: history(handedIn("msg_one", { a: 1 })),
        expected: { is_error: true, outcome: "failed", reason: "error", error: "boom" },
        absent: ["structured_output"],
      },
      {
        name: "interruption",
        turn: answer("nope", settled("interrupted", "shutdown")),
        expected: {
          is_error: true,
          outcome: "interrupted",
          reason: "shutdown",
          error: "Session interrupted: shutdown",
        },
        absent: [],
      },
      {
        name: "stop at the output limit",
        turn: (messageID) => [
          prompted(messageID),
          stepStarted("msg_one"),
          textEnded("msg_one", "nope"),
          stepEnded("msg_one", "length"),
          settled(),
        ],
        expected: { is_error: true, outcome: "failed" },
        absent: [],
      },
    ]

    // One after the other: each run replaces process.stdout.write.
    for (const row of rows) {
      const output = await capture({
        format: "result",
        envelope,
        jsonSchema,
        turn: row.turn,
        ...(row.messages ? { messages: row.messages } : {}),
      })
      const result = JSON.parse(output.stdout)
      expect({ row: row.name, ...result }).toMatchObject({ row: row.name, ...row.expected })
      row.absent.forEach((key) => expect({ row: row.name, has: key in result }).toEqual({ row: row.name, has: false }))
      expect(output.exitCode).toBe(1 - Number(row.expected.is_error === false))
    }
  })

  // clients-ux-26 part 3 (D4, D11): the figures of the result are what the server's turn usage route counted for the
  // prompt, a failed step's spend and the subagents' included, never the sums of the step events this client saw (here
  // 2 steps, $0.75 and 3 input tokens). Mutation: report the event sums.
  test("the result reports the turn usage the server counted for its prompt, not the events' sums", async () => {
    const tokens = { input: 40, output: 9, reasoning: 2, cache: { read: 5, write: 3 } }
    const output = await record({
      format: "result",
      envelope: { cwd: "/tmp", version: "test" },
      usage: { steps: 1, cost: 1.25, tokens },
      turn: (messageID) => [
        prompted(messageID),
        stepStarted("msg_one"),
        stepFailed("gave up", "msg_one", 0.25),
        stepStarted("msg_two"),
        stepEnded("msg_two", "stop", 0.5),
        settled(),
      ],
    })

    const sdk = output.sdk!
    const prompt = (sdk.session.prompt as Mock<typeof sdk.session.prompt>).mock.calls[0][0]
    const reads = (sdk.session.turnUsage as Mock<typeof sdk.session.turnUsage>).mock.calls.map((call) => call[0])
    expect(reads).toEqual([{ sessionID: "ses_1", message: prompt.id as string }])
    expect(JSON.parse(output.stdout)).toMatchObject({ steps: 1, cost: 1.25, tokens })
  })

  // A prompt that never reached the history began no turn, so there are no figures to read, and the run's own error
  // is the only one. Mutation: read the turn usage of a prompt that was not promoted.
  test("a prompt that was not promoted reads no turn usage", async () => {
    const output = await record({
      format: "result",
      turn: (messageID) => [prompted(messageID), settled()],
      messages: () => [],
    })
    expect(output.sdk?.session.turnUsage).not.toHaveBeenCalled()
    expect(JSON.parse(output.stdout)).toMatchObject({ is_error: true, error: "Prompt was not promoted" })
  })

  // The text format prints no figures, so it reads none, and a server without the route still answers it.
  test("the text format reads no turn usage", async () => {
    const output = await record({ turn: (messageID) => [prompted(messageID), settled()] })
    expect(output.sdk?.session.turnUsage).not.toHaveBeenCalled()
    expect(output.exitCode ?? 0).toBe(0)
  })

  // Classes 7 and 13: a refusal, an answer that is not the figure and no answer in time each fail the run with one
  // message, in place of figures of the client's own. Mutations: ignore the refusal; take an answer without its
  // breakdown; read a timeout as any other failure.
  test.each([
    [
      "a refusal",
      { _tag: "MessageNotFoundError", message: "Message not found: msg_x" },
      /^Could not read what the turn used: Message not found: msg_x$/,
    ],
    ["an answer that is not the figure", "malformed", /^The server's answer about what the turn used could not be read\.$/],
    // The generated client's error for a 404 with no body, which a server from before the route answers.
    [
      "a server from before the route",
      Object.assign(new Error("UnsupportedContentType"), { name: "ClientError" }),
      /^The server is older than this client and cannot report what the turn used\./,
    ],
    ["no answer in time", new DOMException("The operation timed out.", "TimeoutError"), /^The server did not say in time/],
    [
      "a timeout carried as a cause",
      new Error("fetch failed", { cause: new DOMException("The operation timed out.", "TimeoutError") }),
      /^The server did not say in time/,
    ],
  ] as const)("a turn usage read that meets %s fails the run", async (_name, answer, error) => {
    const output = await record({
      format: "result",
      turn: (messageID) => [prompted(messageID), settled()],
      usageAnswer: answer,
    })
    expect(output.exitCode).toBe(1)
    expect(JSON.parse(output.stdout)).toMatchObject({
      is_error: true,
      error: expect.stringMatching(error),
      usage: { steps: 0, cost: 0 },
    })
  })

  describe("structured output", () => {
    const envelope = { cwd: "/tmp", version: "test" }
    const jsonSchema = { type: "object" }

    test("text format prints the accepted value as one line, with control characters escaped", async () => {
      const hostile = { note: "a\u001b[31mred\u001b[0m\nsecond line\u0007", "key\u001b]0;x\u0007": 1 }
      const output = await capture({
        envelope,
        jsonSchema,
        turn: (messageID) => [prompted(messageID), settled()],
        messages: history(handedIn("msg_one", hostile)),
      })

      expect(output.stdout.endsWith(EOL)).toBe(true)
      expect(output.stdout.trimEnd().split("\n")).toHaveLength(1)
      expect(output.stdout).not.toMatch(/[\u001b\u0007]/)
      expect(JSON.parse(output.stdout)).toEqual(hostile)
      expect(output.exitCode ?? 0).toBe(0)
    })

    test.each(["result", "stream-json", "json"] as const)("%s format escapes control characters in the value", async (format) => {
      const hostile = { note: "a\u001b[31mred\nline\u0007" }
      const output = await capture({
        format,
        envelope,
        jsonSchema,
        turn: (messageID) => [prompted(messageID), settled()],
        messages: history(handedIn("msg_one", hostile)),
      })

      expect(output.stdout).not.toMatch(/[\u001b\u0007]/)
      if (format !== "json")
        expect(events(output.stdout).find((event) => event.type === "result")).toMatchObject({
          structured_output: hostile,
        })
    })

    test("text format prints nothing on stdout and one error line when the attempts ran out", async () => {
      const output = await capture({
        envelope,
        jsonSchema,
        turn: (messageID) => [
          prompted(messageID),
          executionFailed("The model did not hand in an answer within 5 attempts.", "limit.structured-output"),
        ],
        messages: history(handedIn("msg_one", { a: 1 }, "error")),
      })

      expect(output.stdout).toBe("")
      expect(output.stderr.match(/within 5 attempts/g)).toHaveLength(1)
      expect(output.exitCode).toBe(1)
    })

    test("text format with no accepted answer fails instead of printing the prose", async () => {
      const output = await capture({ envelope, jsonSchema, turn: answered('{"a": 1}') })

      expect(output.stdout).toBe("")
      expect(output.stderr).toContain("without an accepted structured answer")
      expect(output.exitCode).toBe(1)
    })

    test("stream-json shows the hand-in like any tool call, then the result with the value", async () => {
      const output = await capture({
        format: "stream-json",
        envelope,
        jsonSchema,
        turn: (messageID) => [
          prompted(messageID),
          stepStarted("msg_one"),
          {
            id: "evt_call",
            created: 2,
            type: "session.tool.called",
            durable: { aggregateID: "ses_1", seq: 2, version: 1 },
            data: {
              sessionID: "ses_1",
              assistantMessageID: "msg_one",
              id: "call_msg_one",
              input: { a: 1 },
              executed: false,
            },
          } as V2Event,
          stepEnded("msg_one", "tool-calls"),
          settled(),
        ],
        messages: history(handedIn("msg_one", { a: 1 })),
      })

      const lines = events(output.stdout)
      expect(lines.at(-1)).toMatchObject({ type: "result", is_error: false, subtype: "success", structured_output: { a: 1 } })
      expect(lines.some((line) => line.type === "tool_use" && line.part.tool === "StructuredOutput")).toBe(true)
    })

    test("a server that drops the output field fails the run and never falls back to the text", async () => {
      const options = { output: { schema: jsonSchema } }
      // One server records the turn without `output`, the other records no turn at all.
      for (const dropped of [{ admitTurn: {} }, { admit: false }]) {
        const output = await capture({
          format: "result",
          envelope,
          jsonSchema,
          options,
          ...dropped,
          turn: answered('{"a": 1}'),
        })

        const result = JSON.parse(output.stdout)
        expect(result).toMatchObject({ is_error: true })
        expect(result.error).toContain("output schema")
        expect(result).not.toHaveProperty("structured_output")
        expect(output.exitCode).toBe(1)
      }
    })

    test("a server that echoes a different schema or attempts fails the run", async () => {
      const sent = { output: { schema: jsonSchema, attempts: 3 } }
      const output = await capture({
        format: "result",
        envelope,
        jsonSchema,
        options: sent,
        turn: answered('{"a": 1}'),
        // Admitted with other attempts than were sent.
        admitTurn: { output: { schema: jsonSchema, attempts: 4 } },
      })

      expect(JSON.parse(output.stdout)).toMatchObject({ is_error: true })
      expect(output.exitCode).toBe(1)
    })

    test("a server that stores the schema with its keys in another order is accepted", async () => {
      const sent = { output: { schema: { type: "object", properties: { a: { type: "string", minLength: 1 } } } } }
      const output = await capture({
        format: "result",
        envelope,
        jsonSchema: sent.output.schema,
        options: sent,
        turn: (messageID) => [prompted(messageID), settled()],
        messages: history(handedIn("msg_one", { a: "x" })),
        admitTurn: { output: { schema: { properties: { a: { minLength: 1, type: "string" } }, type: "object" } } },
      })

      expect(JSON.parse(output.stdout)).toMatchObject({ is_error: false, structured_output: { a: "x" } })
    })
  })

  test("a failed run with a schema in the text format prints its error once", async () => {
    const output = await capture({
      envelope: { cwd: "/tmp", version: "test" },
      jsonSchema: { type: "object" },
      turn: (messageID) => [prompted(messageID), executionFailed("boom")],
    })
    expect(output.stderr.match(/boom/g)).toHaveLength(1)
    expect(output.exitCode).toBe(1)
  })

  test("a failed step that nothing follows is reported when the execution ends, before the history is read", async () => {
    // What has been written to stderr so far, which a run's reading of the history can look at.
    const writtenSoFar = () =>
      (process.stderr.write as unknown as Mock<(chunk: unknown) => boolean>).mock.calls
        .map((call) => String(call[0]))
        .join("")

    for (const ending of [settled(), settled("interrupted")]) {
      let beforeHistory = ""
      const output = await capture({
        turn: (messageID) => [prompted(messageID), stepFailed("late failure"), ending],
        messages: (messageID) => {
          beforeHistory = writtenSoFar()
          return [{ id: messageID, type: "user", text: "hello", time: { created: 1 } }]
        },
      })
      expect(beforeHistory).toContain("late failure")
      expect(errors(output.stderr)).toHaveLength(1)
    }
  })

  test("a run that is stopped with a signal does not report the failure that was held back", async () => {
    const output = await capture({
      turn: (messageID) => [prompted(messageID), stepFailed("late failure"), settled("interrupted")],
      // The signal arrives as the interruption does, after the failed step was seen. Only the handler of this run is
      // called, because other listeners belong to the test runner.
      beforeEvent: (event) => {
        if (event.type === "session.execution.interrupted") process.listeners("SIGINT").at(-1)?.("SIGINT")
      },
    })
    expect(output.stderr).not.toContain("late failure")
    expect(output.exitCode).toBe(130)
  })

  test("reads only the error of the last assistant message from the history", async () => {
    const earlier = { type: "provider.transport", message: "earlier failure" }
    const later = { type: "provider.transport", message: "later failure" }

    const recovered = await capture({
      ...idle,
      messages: history(assistant("msg_a", undefined, undefined, earlier), assistant("msg_b", "stop", "fixed")),
    })
    expect(errors(recovered.stderr)).toEqual([])
    expect(recovered.stderr).not.toContain("earlier failure")
    expect(recovered.stdout).toBe(`fixed${EOL}`)
    expect(recovered.exitCode).toBe(0)

    const failing = await capture({
      ...idle,
      messages: history(
        assistant("msg_a", undefined, undefined, earlier),
        assistant("msg_b", undefined, undefined, later),
      ),
    })
    expect(errors(failing.stderr)).toHaveLength(1)
    expect(failing.stderr).toContain("later failure")
    expect(failing.stderr).not.toContain("earlier failure")
    expect(failing.exitCode).toBe(1)

    const result = await capture({
      ...idle,
      format: "result",
      messages: history(assistant("msg_a", undefined, undefined, earlier), assistant("msg_b", "stop", "fixed")),
    })
    expect(JSON.parse(result.stdout)).toMatchObject({
      type: "result",
      sessionID: "ses_1",
      is_error: false,
      result: "fixed",
    })
  })

  test("a failure that the history shows after the events ended is not dropped", async () => {
    // The events showed a failed step and a step after it, but the history says that the last one failed as well.
    const output = await capture({
      turn: (messageID) => [prompted(messageID), stepFailed("first"), stepStarted("msg_two"), settled()],
      messages: history(
        assistant("msg_assistant", undefined, undefined, { type: "provider.transport", message: "first" }),
        assistant("msg_two", undefined, undefined, { type: "provider.transport", message: "second" }),
      ),
    })
    expect(errors(output.stderr)).toHaveLength(1)
    expect(output.stderr).toContain("second")
    expect(output.exitCode).toBe(1)
  })

  test("writes the text of a step before a request for permission that comes after it", async () => {
    const output = await capture({
      tty: true,
      turn: (messageID) => [
        prompted(messageID),
        stepStarted("msg_one"),
        textEnded("msg_one", "Working on it."),
        permissionAsked("edit", ["src/a.ts"]),
        stepEnded("msg_one"),
        settled(),
      ],
    })
    const lines = output.stderr.split(EOL)
    expect(lines).toContain("Working on it.")
    expect(lines.findIndex((line) => line.includes("permission requested"))).toBeGreaterThan(
      lines.indexOf("Working on it."),
    )
  })

  // clients-ux-19: nobody can approve here, so every ask is rejected; a launch that skips prompts asks the server for
  // bypass instead. Outside V1 the rejection carries feedback and the model goes on. The V1 bridge rejects with none,
  // stops the session, and ends as a rejection, not as an interruption. Mutations: read V1 as going on; leave the V1 run
  // unmarked as rejected; do not stop the V1 session.
  test("every ask is rejected: with feedback outside V1, and with a stop under V1", async () => {
    const turn = (messageID: string) => [
      prompted(messageID),
      permissionAsked("edit", ["src/a.ts"]),
      settled("interrupted", "shutdown"),
    ]
    const v2 = await record({ turn })
    expect(v2.error).toBeUndefined()
    expect(v2.sdk?.permission.reply).toHaveBeenCalledWith({
      sessionID: "ses_1",
      requestID: "per_1",
      decision: "reject",
      message: expect.any(String),
    })
    expect(v2.sdk?.session.interrupt).not.toHaveBeenCalled()
    expect(v2.stderr).toContain("Session interrupted: shutdown")

    const v1 = await record({ compatibility: "v1", turn })
    expect(v1.error).toBeUndefined()
    expect(v1.sdk?.permission.reply).toHaveBeenCalledWith({ sessionID: "ses_1", requestID: "per_1", decision: "reject" })
    expect(v1.sdk?.session.interrupt).toHaveBeenCalledTimes(1)
    expect(v1.stderr).toContain("auto-rejecting")
    expect(v1.stderr).not.toContain("Session interrupted")
  })

  describe("text that the output limit cut", () => {
    // Two steps, the first of which stopped at the output limit.
    const cut =
      (first: string, second: string, finish: "length" | "stop" = "length") =>
      (messageID: string) => [
        prompted(messageID),
        stepStarted("msg_one"),
        textEnded("msg_one", first),
        stepEnded("msg_one", finish),
        stepStarted("msg_two"),
        textEnded("msg_two", second),
        stepEnded("msg_two"),
        settled(),
      ]

    test("is joined in the answer", async () => {
      const result = await capture({ format: "result", turn: cut("The answer is forty-tw", "o.") })
      expect(JSON.parse(result.stdout)).toMatchObject({
        type: "result",
        sessionID: "ses_1",
        is_error: false,
        result: "The answer is forty-two.",
      })
    })

    test("gives the same answer in the result and stream-json envelopes", async () => {
      const envelope = { cwd: "/tmp", version: "test" }
      // One after the other: each run replaces process.stdout.write.
      const results = []
      for (const format of ["result", "stream-json"] as const) {
        const output = await capture({
          format,
          envelope,
          jsonSchema: { type: "object" },
          turn: cut("The answer is forty-tw", "o."),
          messages: history(handedIn("msg_one", { name: "Alice" })),
        })
        results.push(JSON.parse(output.stdout.trim().split(/\r?\n/).at(-1)!))
      }

      results.forEach((result) =>
        expect(result).toMatchObject({
          is_error: false,
          result: "The answer is forty-two.",
          structured_output: { name: "Alice" },
        }),
      )
    })

    test("is written as one line to a pipe and to a terminal", async () => {
      const piped = await capture({ turn: cut("The answer is forty-tw", "o.") })
      expect(piped.stdout).toBe(`The answer is forty-two.${EOL}`)

      const terminal = await capture({ tty: true, turn: cut("The answer is forty-tw", "o.") })
      expect(terminal.stdout).toBe("")
      expect(terminal.stderr.split(EOL)).toContain("The answer is forty-two.")
      expect(terminal.stderr.split(EOL)).not.toContain("o.")
    })

    test("is joined as it is, without a separator or trimming, and only after a step that stopped at the limit", async () => {
      const spaced = await capture({ turn: cut("one ", " two") })
      expect(spaced.stdout).toBe(`one  two${EOL}`)

      const whole = await capture({ turn: cut("The answer is forty-tw", "o.", "stop") })
      expect(whole.stdout).toBe(`The answer is forty-tw${EOL}o.${EOL}`)
      const wholeResult = await capture({ format: "result", turn: cut("The answer is forty-tw", "o.", "stop") })
      expect(JSON.parse(wholeResult.stdout).result).toBe("The answer is forty-tw\n\no.")
    })

    test("is not joined across a step that failed, which the runner continues", async () => {
      // Only a step that stopped at the limit is carried on by the next one; a step that failed has its text written as
      // it is, and the step that follows it writes its own.
      const output = await capture({
        turn: (messageID) => [
          prompted(messageID),
          stepStarted("msg_one"),
          textEnded("msg_one", "forty-tw"),
          stepFailed("stream ended", "msg_one"),
          stepStarted("msg_two"),
          textEnded("msg_two", "o."),
          stepEnded("msg_two"),
          settled(),
        ],
      })
      expect(output.stdout).toBe(`forty-tw${EOL}o.${EOL}`)
      expect(errors(output.stderr)).toEqual([])
      expect(output.exitCode).toBe(0)
    })

    test("stays one part per line in the JSON formats, which end it with the reason of the step", async () => {
      for (const format of ["json", "stream-json"] as const) {
        const output = await capture({ format, turn: cut("The answer is forty-tw", "o.") })
        expect(events(output.stdout).map((event) => [event.type, event.part.messageID])).toEqual([
          ["step_start", "msg_one"],
          ["text", "msg_one"],
          ["step_finish", "msg_one"],
          ["step_start", "msg_two"],
          ["text", "msg_two"],
          ["step_finish", "msg_two"],
        ])
        expect(events(output.stdout).find((event) => event.type === "step_finish").part.reason).toBe("length")
        expect(
          events(output.stdout)
            .filter((event) => event.type === "text")
            .map((event) => event.part.text),
        ).toEqual(["The answer is forty-tw", "o."])
      }
    })

    test("is not joined across something that is written in between", async () => {
      const between =
        (...inBetween: V2Event[]) =>
        (messageID: string) => [
          prompted(messageID),
          stepStarted("msg_one"),
          textEnded("msg_one", "forty-tw"),
          stepEnded("msg_one", "length"),
          stepStarted("msg_two"),
          ...inBetween,
          textEnded("msg_two", "o."),
          stepEnded("msg_two"),
          settled(),
        ]

      // A thinking line is written between them when it is shown, and nothing is when it is not.
      const shown = await capture({ thinking: true, turn: between(reasoningEnded("msg_two", "hm")) })
      expect(shown.stdout).toBe(`forty-tw${EOL}Thinking: hm${EOL}o.${EOL}`)
      const hidden = await capture({ turn: between(reasoningEnded("msg_two", "hm")) })
      expect(hidden.stdout).toBe(`forty-two.${EOL}`)

      // A tool call that failed is written between them, and so is one that succeeded, and one that has only begun to
      // run.
      const failed = await capture({
        turn: between(...failingTool("msg_two", "grep", { type: "unknown", message: "no" })),
      })
      expect(failed.stdout).toBe(`forty-tw${EOL}o.${EOL}`)
      expect(errors(failed.stderr)).toHaveLength(1)
      const succeeded = await capture({ turn: between(toolSucceeded("msg_two")) })
      expect(succeeded.stdout).toBe(`forty-tw${EOL}o.${EOL}`)
      const running = await capture({ turn: between(toolInputStarted("msg_two", "grep"), toolCalled("msg_two")) })
      expect(running.stdout).toBe(`forty-tw${EOL}o.${EOL}`)

      // Text that waits for the end of its step is not carried on by a step that starts without having seen it end.
      const unended = await capture({
        turn: (messageID) => [
          prompted(messageID),
          stepStarted("msg_one"),
          textEnded("msg_one", "forty-tw"),
          stepStarted("msg_two"),
          textEnded("msg_two", "o."),
          stepEnded("msg_two"),
          settled(),
        ],
      })
      expect(unended.stdout).toBe(`forty-tw${EOL}o.${EOL}`)
    })

    test("is written when the run ends, and when the history is read", async () => {
      // No step ended after the text, and no execution ended either: the stream stopped, which fails the run, and the
      // text that was waiting is in the result however it stopped.
      const endings = [
        { streamEnd: "done" as const, error: "Event stream disconnected during prompt execution" },
        { streamEnd: "disconnect" as const, error: "socket closed" },
      ]
      for (const ending of endings) {
        const ended = await record({
          turn: (messageID) => [prompted(messageID), stepStarted("msg_one"), textEnded("msg_one", "last words")],
          streamEnd: ending.streamEnd,
          wait: () => Bun.sleep(20),
          format: "result",
        })
        expect(ended.error).toEqual(new Error(ending.error))
        expect(JSON.parse(ended.stdout)).toMatchObject({ is_error: true, result: "last words" })
      }

      const read = await capture({
        ...idle,
        messages: history(assistant("msg_one", "length", "The answer is forty-tw"), assistant("msg_two", "stop", "o.")),
      })
      expect(read.stdout).toBe(`The answer is forty-two.${EOL}`)
    })
  })

  test("a tool call that the output limit cut off is a note, not an error", async () => {
    const failed: SessionMessageAssistantTool[] = []
    const turn = (messageID: string) => [
      prompted(messageID),
      stepStarted("msg_one"),
      textEnded("msg_one", "Writing the file."),
      ...truncatedTool("msg_one"),
      stepEnded("msg_one", "length"),
      stepStarted("msg_two"),
      textEnded("msg_two", "Done."),
      stepEnded("msg_two"),
      settled(),
    ]

    const text = await capture({
      turn,
      renderToolError: (part) => {
        failed.push(part)
        return Promise.resolve()
      },
    })
    expect(text.stderr.match(/Tool call cut off by the output limit: write/g)).toHaveLength(1)
    expect(text.stderr).toContain(
      `${UI.Style.TEXT_DIM}Tool call cut off by the output limit: write${UI.Style.TEXT_NORMAL}`,
    )
    expect(errors(text.stderr)).toEqual([])
    expect(failed).toEqual([])
    expect(text.stdout).toBe(`Writing the file.${EOL}Done.${EOL}`)
    expect(text.exitCode).toBe(0)

    // The JSON formats keep the event, as they do for any tool call.
    const json = await capture({ format: "stream-json", turn })
    expect(events(json.stdout).filter((event) => event.type === "tool_use")).toEqual([
      expect.objectContaining({
        part: expect.objectContaining({
          tool: "write",
          state: expect.objectContaining({ status: "error", error: "The tool call was cut off by the output limit." }),
        }),
      }),
    ])

    // The same note when the history is what shows the call.
    const read = await capture({
      ...idle,
      messages: (messageID) => [
        {
          ...assistant("msg_one", "length"),
          content: [
            {
              type: "tool",
              id: "call_tool",
              name: "write",
              executed: false,
              state: {
                status: "error",
                input: {},
                metadata: {},
                error: { type: "tool.input-truncated", message: "The tool call was cut off by the output limit." },
              },
              time: { created: 2 },
            },
          ],
        },
        { id: messageID, type: "user", text: "hello", time: { created: 1 } },
      ],
    })
    expect(read.stderr.match(/Tool call cut off by the output limit: write/g)).toHaveLength(1)
    expect(errors(read.stderr)).toEqual([])

    // Any other failed tool call is still reported as one.
    const other = await capture({ turn: failedTool })
    expect(errors(other.stderr)).toHaveLength(1)
    expect(other.stderr).toContain("tool failed")
  })

  describe("an output-escalation notice", () => {
    // The first attempt stopped at the output limit and the runner answers again from the start, so the first attempt is
    // no part of the answer. The run is described by its events and by the history that the server projects.
    const attempts = (first: string, second: string, ...inFirst: V2Event[]) => ({
      events: (messageID: string) => [
        prompted(messageID),
        stepStarted("msg_first"),
        textEnded("msg_first", first),
        ...inFirst,
        stepEnded("msg_first", "length"),
        escalation(replacing("msg_first")),
        stepStarted("msg_second"),
        textEnded("msg_second", second),
        stepEnded("msg_second"),
        settled(),
      ],
      history: {
        ...idle,
        messages: history(
          assistant("msg_first", "length", first),
          synthetic("msg_notice", replacing("msg_first")),
          assistant("msg_second", "stop", second),
        ),
      },
    })
    const runs = (first: string, second: string) =>
      [
        ["its events", { turn: attempts(first, second).events }],
        ["its history", attempts(first, second).history],
      ] as const

    test.each(runs("Draft", "Answer"))(
      "drops the replaced attempt from the answer when it reads %s",
      async (_, source) => {
        const result = await capture({ ...source, format: "result" })
        expect(JSON.parse(result.stdout)).toMatchObject({
          type: "result",
          sessionID: "ses_1",
          is_error: false,
          result: "Answer",
        })
        expect(result.exitCode).toBe(0)

        const text = await capture(source)
        expect(text.stdout).toBe(`Answer${EOL}`)
        expect(text.exitCode).toBe(0)
      },
    )

    test.each(runs('{"a":1}', '{"b":2}'))(
      "does not take the structured answer from the text of a replaced attempt when it reads %s",
      async (_, source) => {
        const result = await capture({ ...source, format: "result", jsonSchema: { type: "object" } })
        const parsed = JSON.parse(result.stdout)
        expect(parsed).toMatchObject({ type: "result", sessionID: "ses_1", is_error: true, result: '{"b":2}' })
        expect(parsed).not.toHaveProperty("structured_output")
        expect(result.exitCode).toBe(1)
      },
    )

    test.each(runs("Draft", "Answer"))(
      "prints one notice line that names the replaced message when it reads %s",
      async (_, source) => {
        for (const format of ["json", "stream-json"] as const) {
          const output = await capture({ ...source, format })
          expect(events(output.stdout).filter((event) => event.type === "notice")).toEqual([
            {
              type: "notice",
              timestamp: expect.any(Number),
              sessionID: "ses_1",
              notice: "output-escalation",
              replaces: "msg_first",
            },
          ])
          // The parts of both attempts are still printed, for a program to drop by the message they belong to.
          expect(
            events(output.stdout)
              .filter((event) => event.type === "text")
              .map((event) => [event.part.messageID, event.part.text]),
          ).toEqual([
            ["msg_first", "Draft"],
            ["msg_second", "Answer"],
          ])
        }

        // The other formats print no line for it.
        for (const format of ["default", "result"] as const) {
          const quiet = await capture({ ...source, format })
          expect(quiet.stdout).not.toContain("notice")
          expect(quiet.stderr).not.toContain("output limit")
        }
      },
    )

    test("prints the notice line whether or not the notice has a description", async () => {
      const line = {
        type: "notice",
        timestamp: expect.any(Number),
        sessionID: "ses_1",
        notice: "output-escalation",
        replaces: "msg_first",
      }
      for (const description of [undefined, "Raised the output limit"]) {
        const fromEvents = await capture({
          format: "stream-json",
          turn: (messageID) => [prompted(messageID), escalation(replacing("msg_first"), description), settled()],
        })
        expect(events(fromEvents.stdout)).toEqual([line])

        // No message answers, so the run waits for the end of the events as well.
        const fromHistory = await capture({
          ...idle,
          turn: (messageID) => [prompted(messageID), settled()],
          format: "stream-json",
          messages: history(synthetic("msg_notice", replacing("msg_first"), description)),
        })
        expect(events(fromHistory.stdout)).toEqual([line])
      }
    })

    test("drops the note about a tool call that the replaced attempt left unfinished", async () => {
      const replacedRun = await capture({ turn: attempts("Draft", "Answer", ...truncatedTool("msg_first")).events })
      expect(replacedRun.stdout).toBe(`Answer${EOL}`)
      expect(replacedRun.stderr).not.toContain("cut off")
      expect(errors(replacedRun.stderr)).toEqual([])

      // Without the notice the draft and the note are written, so the run above did not lack them in the first place.
      const kept = await capture({
        turn: (messageID) => [
          prompted(messageID),
          stepStarted("msg_first"),
          textEnded("msg_first", "Draft"),
          ...truncatedTool("msg_first"),
          stepEnded("msg_first", "length"),
          stepStarted("msg_second"),
          textEnded("msg_second", "Answer"),
          stepEnded("msg_second"),
          settled(),
        ],
      })
      expect(kept.stdout).toBe(`Draft${EOL}Answer${EOL}`)
      expect(kept.stderr).toContain("cut off")
    })

    test("replaces only the message it names, and only when it names one", async () => {
      // With nothing replaced, the text of the second step carries on from the text of the first, which the limit cut.
      const turn = (metadata?: Record<string, JsonValue>) => (messageID: string) => [
        prompted(messageID),
        stepStarted("msg_first"),
        textEnded("msg_first", "Draft"),
        stepEnded("msg_first", "length"),
        ...(metadata ? [escalation(metadata)] : []),
        stepStarted("msg_second"),
        textEnded("msg_second", "Answer"),
        stepEnded("msg_second"),
        settled(),
      ]
      const control = await capture({ format: "result", turn: turn(replacing("msg_first")) })
      expect(JSON.parse(control.stdout).result).toBe("Answer")

      const unnamed: Array<Record<string, JsonValue>> = [
        { notice: "output-escalation" },
        { notice: "output-escalation", replaces: 42 },
        { notice: "output-escalation", replaces: "first" },
        { notice: "restart", replaces: "msg_first" },
      ]
      for (const metadata of [undefined, replacing("msg_elsewhere"), ...unnamed]) {
        const result = await capture({ format: "result", turn: turn(metadata) })
        expect(JSON.parse(result.stdout)).toMatchObject({ is_error: false, result: "DraftAnswer" })
      }

      // And no line says that anything was replaced.
      for (const metadata of unnamed) {
        const lines = await capture({ format: "stream-json", turn: turn(metadata) })
        expect(events(lines.stdout).filter((event) => event.type === "notice")).toEqual([])
      }
    })
  })

  test("V1 reports a failed step at once and writes each text part as it ends", async () => {
    const failed = await capture({
      compatibility: "v1",
      turn: (messageID) => [
        prompted(messageID),
        stepStarted("msg_one"),
        stepFailed("boom", "msg_one"),
        stepStarted("msg_two"),
        textEnded("msg_two", "recovered"),
        stepEnded("msg_two"),
        settled(),
      ],
    })
    expect(failed.stderr).toContain("> build · test-model")
    expect(failed.stderr).toMatch(/Error: (\u001b\[0m)?boom/)
    expect(failed.stdout).toBe(`recovered${EOL}`)
    expect(failed.exitCode).toBe(1)

    const cut = await capture({
      compatibility: "v1",
      turn: (messageID) => [
        prompted(messageID),
        stepStarted("msg_one"),
        textEnded("msg_one", "forty-tw"),
        stepEnded("msg_one", "length"),
        stepStarted("msg_two"),
        textEnded("msg_two", "o."),
        stepEnded("msg_two"),
        ...failingTool("msg_two", "write", { type: "tool.input-truncated", message: "cut" }),
        settled(),
      ],
    })
    expect(cut.stdout).toBe(`forty-tw${EOL}o.${EOL}`)
    // V1 has no note for a cut-off call: it is an error there, as it was before.
    expect(errors(cut.stderr)).toHaveLength(1)
  })
})

describe("runNonInteractivePrompt output channels", () => {
  // A set-title sequence, one that erases the line, the C1 starts of a control sequence and of a command string, DEL, a
  // carriage return, a right-to-left override and a zero-width space: what text from a repository can carry.
  const hostile = "\u001b]0;pwned\u0007\u001b[2K\u009b31m\u009d0;x\u007f\r\u{202e}\u{200b}end"
  const shown = "\\x1b]0;pwned\\x07\\x1b[2K\\x9b31m\\x9d0;x\\x7f\\x0d\\u{202e}\\u{200b}end"

  // What a terminal would act on: the characters of Unicode category C that are left on a line once the colors of the
  // run itself are taken out.
  const acting = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => Object.values(UI.Style).reduce((rest, code) => rest.replaceAll(code, ""), line))
      .filter((line) => /\p{C}/u.test(line))

  // Each way that text reaches stderr in the default format.
  const toStderr: Array<[string, Parameters<typeof capture>[0]["turn"]]> = [
    ["the failure of an execution", (id) => [prompted(id), executionFailed(hostile)]],
    ["a failed step that nothing follows", (id) => [prompted(id), stepFailed(hostile), settled()]],
    [
      "a failed tool call",
      (id) => [prompted(id), ...failingTool("msg_one", "grep", { type: "unknown", message: hostile }), settled()],
    ],
    [
      "a tool call that was cut off",
      (id) => [prompted(id), ...truncatedTool("msg_one", hostile), stepEnded("msg_one", "length"), settled()],
    ],
    ["the label of a step", (id) => [prompted(id), stepStarted("msg_one", hostile), settled()]],
    ["a request for permission", (id) => [permissionAsked(hostile, [hostile]), prompted(id), settled()]],
    ["the description of a notice", (id) => [prompted(id), escalation({ notice: "fallback" }, hostile), settled()]],
  ]

  test.each(toStderr)("writes out the text of %s on stderr", async (_, turn) => {
    const output = await capture({ turn })
    expect(acting(output.stderr)).toEqual([])
    expect(output.stderr).toContain(shown)
  })

  test("writes out the error that the history shows the same way", async () => {
    const output = await capture({
      turn: (messageID) => [prompted(messageID)],
      wait: () => Promise.resolve(),
      messages: history(assistant("msg_one", undefined, undefined, { type: "provider.transport", message: hostile })),
    })
    expect(acting(output.stderr)).toEqual([])
    expect(output.stderr).toContain(shown)
  })

  // Each way that model text reaches the person in the default format: a pipe gets it on stdout, and a terminal through
  // the run's own lines on stderr (`UI.println`). The text is a message body, so its line breaks stay and the rest of
  // what acts on a terminal is written out (`body`): the matrix spelling, a set-title sequence, a C1 control sequence, a
  // right-to-left override and DEL. A plain answer is the control, which reaches the person as it was.
  const bodyHostile = "\u001b]0;pwned\u0007\u001b[2K\u009b31m\u009d0;x\u007f\r\u{202e}two\nlines"
  const bodyShown = "\\x1b]0;pwned\\x07\\x1b[2K\\x9b31m\\x9d0;x\\x7f\\x0d\\u{202e}two\nlines"
  // The italic of a thinking line on a terminal is the run's own, like the colors of `UI.Style`.
  const own = (text: string) => acting(text.replaceAll("\u001b[3m", ""))
  const toStdout: Array<[string, boolean, (text: string) => V2Event[]]> = [
    ["a part of the answer", false, (text) => [textEnded("msg_one", text), settled()]],
    ["a thinking line", true, (text) => [reasoningEnded("msg_one", text), textEnded("msg_one", "done"), settled()]],
  ]

  test.each(toStdout)(
    "writes out %s in the default format, on a pipe and on a terminal",
    async (_, thinking, events) => {
      for (const tty of [false, true]) {
        const output = await capture({ tty, thinking, turn: (id) => [prompted(id), ...events(bodyHostile)] })
        const shown = tty ? output.stderr : output.stdout
        expect(own(shown)).toEqual([])
        expect(shown).toContain(bodyShown)
        const control = await capture({ tty, thinking, turn: (id) => [prompted(id), ...events("plain\ntext")] })
        expect(tty ? control.stderr : control.stdout).toContain("plain\ntext")
      }
    },
  )

  // Each way that text reaches stdout as a line of JSON: what to read the text from, and what it has to equal.
  const toJson: Array<[string, Parameters<typeof capture>[0]["turn"], (lines: ReturnType<typeof events>) => unknown]> =
    [
      [
        "the failure of an execution",
        (id) => [prompted(id), executionFailed(hostile)],
        (lines) => lines.find((line) => line.type === "error").error.message,
      ],
      [
        "a part of the answer",
        (id) => [prompted(id), textEnded("msg_one", hostile), settled()],
        (lines) => lines.find((line) => line.type === "text").part.text,
      ],
      [
        "a failed tool call",
        (id) => [prompted(id), ...failingTool("msg_one", hostile, { type: "unknown", message: hostile }), settled()],
        (lines) => lines.find((line) => line.type === "tool_use").part.state.error,
      ],
      [
        "the name of a tool",
        (id) => [prompted(id), ...failingTool("msg_one", hostile, { type: "unknown", message: "no" }), settled()],
        (lines) => lines.find((line) => line.type === "tool_use").part.tool,
      ],
      [
        "the description of a notice",
        (id) => [prompted(id), escalation({ notice: "fallback" }, hostile), settled()],
        (lines) => lines.find((line) => line.type === "notice").message,
      ],
      [
        "the message that a notice replaces",
        (id) => [prompted(id), escalation({ notice: "output-escalation", replaces: `msg_${hostile}` }), settled()],
        (lines) => lines.find((line) => line.type === "notice").replaces.slice("msg_".length),
      ],
    ]

  test.each(toJson)("writes out %s as JSON that parses back to the same text", async (_, turn, read) => {
    for (const format of ["json", "stream-json"] as const) {
      const output = await capture({ format, turn })
      expect(acting(output.stdout)).toEqual([])
      expect(read(events(output.stdout))).toBe(hostile)
    }
  })

  test("writes out the result as JSON that parses back to the same text", async () => {
    const output = await capture({ format: "result", turn: answered(hostile) })
    expect(acting(output.stdout)).toEqual([])
    expect(JSON.parse(output.stdout).result).toBe(hostile)
  })

  test("writes out the error that comes before a session exists as JSON that parses back to the same text", async () => {
    for (const format of ["json", "stream-json"] as const) {
      const stdout: string[] = []
      const exitCode = process.exitCode
      const write = spyOn(process.stdout, "write").mockImplementation((chunk) => {
        stdout.push(String(chunk))
        return true
      })
      try {
        reportRunError({ format }, hostile, "ses_1")
      } finally {
        write.mockRestore()
        process.exitCode = exitCode
      }
      expect(acting(stdout.join(""))).toEqual([])
      expect(JSON.parse(stdout.join("")).error.message).toBe(hostile)
    }
  })

  // In a process of its own, because a process prints one result and the tests above have printed theirs.
  test("writes out the result for an error that comes before a session exists the same way", async () => {
    const source = `import { reportRunError } from ${JSON.stringify(path.join(import.meta.dir, "../../src/run/run.ts"))}
reportRunError({ format: "result" }, ${JSON.stringify(hostile)}, "ses_1")`
    // The child shares the run's transpiler cache and folders of its own (`isolatedEnv`) and holds a start slot, as every
    // child of the cli tests does: with its own cache it transpiled and wrote the whole import graph of run.ts first, and
    // it did not end within 30 s once on a Windows runner (run 46009156809) though it takes about a second.
    await using root = await tmpdir()
    const [code, stdout, stderr] = await startSlot(async () => {
      const child = Bun.spawn([process.execPath, "-e", source], {
        env: isolatedEnv(root.path),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    })
    expect({ code, stderr }).toEqual({ code: 1, stderr: "" })
    expect(acting(stdout)).toEqual([])
    expect(JSON.parse(stdout)).toEqual({
      type: "result",
      sessionID: "ses_1",
      is_error: true,
      subtype: "error",
      result: "",
      usage: { steps: 0, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      truncated: false,
      error: hostile,
    })
  })
})

describe("runNonInteractivePrompt limits and results", () => {
  const options: SessionTurnOptions = {
    maxSteps: 2,
    maxCost: 0.5,
    fallbackModel: { providerID: "test", id: "backup", variant: "high" },
  }
  const twoSteps = (messageID: string) => [
    prompted(messageID),
    stepStarted("msg_one"),
    stepEnded("msg_one", "tool-calls"),
    stepStarted("msg_two"),
    textEnded("msg_two", "Done."),
    stepEnded("msg_two"),
    settled(),
  ]
  const limitFailure =
    (type: string, message = "The turn reached its limit.") =>
    (id: string) => [
      prompted(id),
      stepStarted("msg_one"),
      stepEnded("msg_one", "tool-calls", 0.75),
      executionFailed(message, type),
    ]

  test("sends the limits and the fallback model with the prompt, and nothing when none was asked for", async () => {
    const sdk = await run({ turn: twoSteps, options })
    expect((sdk.session.prompt as Mock<typeof sdk.session.prompt>).mock.calls[0][0]).toMatchObject({ turn: options })
    const plain = await run({ turn: twoSteps })
    expect((plain.session.prompt as Mock<typeof plain.session.prompt>).mock.calls[0][0]).not.toHaveProperty("turn")
  })

  test.each(["default", "json", "result"] as const)(
    "a server that does not echo the limits fails the run with a version error in %s",
    async (format) => {
      const output = await record({ turn: twoSteps, options, admit: false, format })
      expect(output.error).toBeUndefined()
      expect(output.exitCode).toBe(1)
      if (format === "default") expect(output.stderr).toMatch(/older version/)
      if (format === "json")
        expect(events(output.stdout)[0]).toMatchObject({ type: "error", error: { type: "version-mismatch" } })
      if (format === "result")
        expect(JSON.parse(output.stdout)).toMatchObject({
          is_error: true,
          subtype: "error",
          error: expect.stringMatching(/older version/),
        })
    },
  )

  test("a server that does not echo the limits has its session interrupted", async () => {
    const output = await record({ turn: twoSteps, options, admit: false })
    expect(output.sdk?.session.interrupt).toHaveBeenCalledTimes(1)
    expect(output.exitCode).toBe(1)
  })

  // FU-M2-043: the prompt is admitted before the echo is checked and the interrupt does nothing for a drain that has
  // not started, so the prompt itself is withdrawn first.
  test("a server that does not echo the limits has the prompt withdrawn before the interrupt", async () => {
    const output = await record({ turn: twoSteps, options, admit: false })
    const sdk = output.sdk!
    const prompt = (sdk.session.prompt as Mock<typeof sdk.session.prompt>).mock.calls[0][0]
    const cancel = sdk.session.inbox.cancel as Mock<typeof sdk.session.inbox.cancel>
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel.mock.calls[0][0]).toEqual({ sessionID: prompt.sessionID as string, inboxID: prompt.id as string })
    expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(
      (sdk.session.interrupt as Mock<typeof sdk.session.interrupt>).mock.invocationCallOrder[0],
    )
  })

  test("a server that echoes the limits has nothing withdrawn", async () => {
    const output = await record({ turn: twoSteps, options })
    expect(output.sdk?.session.inbox.cancel).not.toHaveBeenCalled()
  })

  // The two responses of `twoSteps` as the server projects them, which is where the result takes its usage from.
  const twoStepHistory = history(
    assistant("msg_one", "tool-calls", undefined, undefined, { cost: 0.25, tokens: 10 }),
    assistant("msg_two", "stop", "Done.", undefined, { cost: 0.15, tokens: 5 }),
  )
  const oneStepHistory = (cost: number) =>
    history(assistant("msg_one", "tool-calls", undefined, undefined, { cost, tokens: 10 }))

  // FU-M2-078, FU-M2-076: the steps a result reports are the server's count, which `server/test/session-turn-usage.test.ts`
  // pins; the client counts nothing of its own.
  test.each([
    ["limit.steps", "error_max_steps"],
    ["limit.tokens", "error_max_tokens"],
    ["limit.cost", "error_max_cost"],
  ])("an execution that failed with %s gives the subtype %s and exits 1", async (type, subtype) => {
    const output = await capture({
      format: "result",
      options: { maxSteps: 1, maxCost: 0.5, maxTokens: 10 },
      turn: limitFailure(type),
      messages: oneStepHistory(0.75),
      usage: { steps: 1, cost: 0.75 },
    })
    expect(JSON.parse(output.stdout)).toMatchObject({
      is_error: true,
      subtype,
      error: "The turn reached its limit.",
      usage: { steps: 1, cost: 0.75 },
    })
    expect(output.exitCode).toBe(1)
  })

  // The server counts subagents and compaction spend too, so the root session's own spend ($0.30) can be below the
  // limit, and the result reports what the limit counted (FU-M4-004, D4).
  test("a cost limit is reached whatever the root session's own responses cost", async () => {
    const output = await capture({
      format: "result",
      options: { maxCost: 0.5 },
      turn: limitFailure("limit.cost", "The turn reached its cost limit of $0.5 after spending $0.6100."),
      messages: oneStepHistory(0.3),
      usage: { steps: 1, cost: 0.61 },
    })
    expect(JSON.parse(output.stdout)).toMatchObject({ is_error: true, subtype: "error_max_cost", usage: { cost: 0.61 } })
  })

  test("a cost limit that the server cannot count is a plain error", async () => {
    const output = await capture({
      format: "result",
      options: { maxCost: 0.5 },
      turn: (id) => [prompted(id), executionFailed("The model has no price.", "limit.cost-unknown")],
    })
    expect(JSON.parse(output.stdout)).toMatchObject({ is_error: true, subtype: "error" })
    expect(output.exitCode).toBe(1)
  })

  test.each([
    ["limit.steps", "error_max_steps"],
    ["limit.cost", "error_max_cost"],
    ["limit.cost-unknown", "error"],
    ["limit.tokens-unknown", "error"],
    ["context.limit", "error"],
  ])("a %s failure carries the subtype %s on its error line in json and stream-json", async (type, subtype) => {
    for (const format of ["json", "stream-json"] as const) {
      const lines = await capture({ format, turn: limitFailure(type, "Reached it.") })
      expect(events(lines.stdout).filter((event) => event.type === "error")).toEqual([
        expect.objectContaining({ subtype, error: { type, message: "Reached it." } }),
      ])
    }
    const text = await capture({ turn: limitFailure(type, "Reached it.") })
    expect(text.stderr).toContain("Reached it.")
    expect(text.exitCode).toBe(1)
  })

  test("a version error carries the subtype error in json", async () => {
    const output = await capture({ turn: twoSteps, options, admit: false, format: "json" })
    expect(events(output.stdout)[0]).toMatchObject({ type: "error", subtype: "error" })
  })

  // The envelope's result line keeps the limit subtype next to its own fields, in both formats that print it.
  test.each(["result", "stream-json"] as const)(
    "the envelope's result line carries the subtype with outcome, reason and totals in %s",
    async (format) => {
      const envelope = { cwd: "/tmp", version: "test" }
      const answered =
        (text: string, ...ending: V2Event[]) =>
        (id: string) => [
          prompted(id),
          stepStarted("msg_one"),
          textEnded("msg_one", text),
          stepEnded("msg_one", "stop", 0.75),
          ...ending,
        ]
      const rows: {
        name: string
        turn: (id: string) => V2Event[]
        jsonSchema?: unknown
        expected: Record<string, unknown>
      }[] = [
        { name: "success", turn: answered("{}", settled()), expected: { subtype: "success", outcome: "succeeded" } },
        {
          name: "failure",
          turn: answered("x", executionFailed("boom")),
          expected: { subtype: "error", outcome: "failed", reason: "error", error: "boom" },
        },
        {
          name: "interruption",
          turn: answered("x", settled("interrupted", "shutdown")),
          expected: { subtype: "error", outcome: "interrupted", reason: "shutdown" },
        },
        ...(
          [
            ["limit.steps", "error_max_steps"],
            ["limit.tokens", "error_max_tokens"],
            ["limit.cost", "error_max_cost"],
            ["limit.cost-unknown", "error"],
            ["limit.tokens-unknown", "error"],
            ["context.limit", "error"],
          ] as const
        ).map(([type, subtype]) => ({
          name: type,
          turn: answered("x", executionFailed("Reached it.", type)),
          expected: { subtype, outcome: "failed", reason: "error", error: "Reached it." },
        })),
        {
          name: "no accepted hand-in under a schema",
          turn: answered("nope", settled()),
          jsonSchema: { type: "object" },
          expected: { subtype: "error", outcome: "failed", reason: "invalid_output" },
        },
        {
          name: "limit.structured-output",
          turn: answered("x", executionFailed("Out of attempts.", "limit.structured-output")),
          jsonSchema: { type: "object" },
          expected: {
            subtype: "error_max_structured_output_retries",
            outcome: "failed",
            reason: "error",
            error: "Out of attempts.",
          },
        },
        {
          name: "output.missing",
          turn: answered("x", executionFailed("No answer.", "output.missing")),
          jsonSchema: { type: "object" },
          expected: { subtype: "error", outcome: "failed", reason: "invalid_output", error: "No answer." },
        },
      ]

      // One after the other: each run replaces process.stdout.write.
      for (const row of rows) {
        const output = await capture({
          format,
          envelope,
          jsonSchema: row.jsonSchema,
          turn: row.turn,
          usage: { steps: 1, cost: 0.75 },
        })
        const result = events(output.stdout).find((event) => event.type === "result")
        expect({ row: row.name, ...result }).toMatchObject({
          row: row.name,
          is_error: row.name !== "success",
          steps: 1,
          cost: 0.75,
          truncated: false,
          ...row.expected,
        })
        expect(result).not.toHaveProperty("usage")
      }
    },
  )

  test("a successful run has the subtype success and counts its steps and tokens", async () => {
    const output = await capture({
      format: "result",
      options,
      turn: twoSteps,
      messages: twoStepHistory,
      usage: { steps: 2, cost: 0.4, tokens: { input: 15, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
    })
    expect(JSON.parse(output.stdout)).toEqual({
      type: "result",
      sessionID: "ses_1",
      is_error: false,
      subtype: "success",
      result: "Done.",
      usage: { steps: 2, cost: 0.4, tokens: { input: 15, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      truncated: false,
    })
    expect(output.exitCode).toBe(0)
  })

  test("a final step that stopped at the output limit warns and sets truncated, and the run still succeeds", async () => {
    const turn = (id: string) => [
      prompted(id),
      stepStarted("msg_one"),
      textEnded("msg_one", "The answer is forty-tw"),
      stepEnded("msg_one", "length"),
      settled(),
    ]
    const result = await capture({ format: "result", turn })
    expect(JSON.parse(result.stdout)).toMatchObject({ is_error: false, subtype: "success", truncated: true })
    expect(result.exitCode).toBe(0)

    const text = await capture({ turn })
    expect(text.stderr).toContain("The answer was cut off by the output limit.")
    expect(text.exitCode).toBe(0)

    // A step that carries on from the cut is the final one, so nothing is truncated.
    const continued = await capture({
      turn: (id) => [
        prompted(id),
        stepStarted("msg_one"),
        textEnded("msg_one", "The answer is forty-tw"),
        stepEnded("msg_one", "length"),
        stepStarted("msg_two"),
        textEnded("msg_two", "o."),
        stepEnded("msg_two"),
        settled(),
      ],
    })
    expect(continued.stderr).not.toContain("cut off")
  })

  test("a limit that stops the run right after a step cut off by the output limit still sets truncated", async () => {
    const output = await capture({
      format: "result",
      options: { maxSteps: 1 },
      turn: (id) => [
        prompted(id),
        stepStarted("msg_one"),
        textEnded("msg_one", "The answer is forty-tw"),
        stepEnded("msg_one", "length"),
        executionFailed("Reached 1 step.", "limit.steps"),
      ],
      messages: history(assistant("msg_one", "length", "The answer is forty-tw", undefined, { cost: 0, tokens: 3 })),
    })
    expect(JSON.parse(output.stdout)).toMatchObject({ subtype: "error_max_steps", truncated: true })
  })

  describe("when the event that ended the run trails the history", () => {
    // The wait answers at once and the history holds the response, but the limit event arrives later.
    const late = (type: string) => ({
      wait: () => Promise.resolve(),
      terminalDelay: 50,
      turn: limitFailure(type, "Reached it."),
      messages: oneStepHistory(0.75),
    })

    test.each(["result", "json", "stream-json"] as const)(
      "a limit stop is not written as a success in %s",
      async (format) => {
        const output = await capture({ ...late("limit.steps"), format })
        expect(output.exitCode).toBe(1)
        if (format === "result")
          return expect(JSON.parse(output.stdout)).toMatchObject({
            is_error: true,
            subtype: "error_max_steps",
            error: "Reached it.",
          })
        expect(events(output.stdout).filter((event) => event.type === "error")).toEqual([
          expect.objectContaining({ subtype: "error_max_steps" }),
        ])
      },
    )

    // The runner checks the limits before each retry, so a response that failed part way can push the spend over one.
    const idleFailed = { id: "msg_idle", type: "idle", outcome: "failed", time: { created: 4 } } as const
    const partialThenLimit = (type: string) => ({
      wait: () => Promise.resolve(),
      terminalDelay: 50,
      turn: (id: string) => [
        prompted(id),
        stepStarted("msg_one"),
        stepEnded("msg_one", "tool-calls", 0.2),
        stepStarted("msg_two"),
        stepFailed("stream cut", "msg_two"),
        executionFailed("Reached it.", type),
      ],
      messages: (id: string) => [
        idleFailed,
        ...history(
          assistant("msg_one", "tool-calls", undefined, undefined, { cost: 0.2, tokens: 10 }),
          assistant(
            "msg_two",
            "error",
            undefined,
            { type: "provider.transport", message: "stream cut" },
            { cost: 0.4, tokens: 5 },
          ),
        )(id),
      ],
    })

    test.each([
      ["limit.cost", "error_max_cost"],
      ["limit.tokens", "error_max_tokens"],
    ])("a failed partial step followed by %s is reported as %s, not as the step failure", async (type, subtype) => {
      const result = await capture({
        ...partialThenLimit(type),
        format: "result",
        options: { maxCost: 0.5, maxTokens: 10 },
      })
      expect(JSON.parse(result.stdout)).toMatchObject({ is_error: true, subtype, error: "Reached it." })
      expect(result.exitCode).toBe(1)
      for (const format of ["json", "stream-json"] as const) {
        const lines = await capture({ ...partialThenLimit(type), format })
        expect(events(lines.stdout).filter((event) => event.type === "error")).toEqual([
          expect.objectContaining({ subtype, error: { type, message: "Reached it." } }),
        ])
      }
    })

    test("a failed partial step whose terminal event never arrives is reported as the step failure", async () => {
      const result = await capture({
        format: "result",
        wait: () => Promise.resolve(),
        turn: (id) => [prompted(id), stepStarted("msg_two"), stepFailed("stream cut", "msg_two")],
        messages: partialThenLimit("limit.cost").messages,
      })
      expect(JSON.parse(result.stdout)).toMatchObject({ is_error: true, subtype: "error", error: "stream cut" })
    }, CLI_STALL_LIMIT)

    test("a limit stop right after a step cut off by the output limit is not a success while the event is behind", async () => {
      const output = await capture({
        format: "result",
        wait: () => Promise.resolve(),
        terminalDelay: 50,
        turn: (id) => [
          prompted(id),
          stepStarted("msg_one"),
          textEnded("msg_one", "forty-tw"),
          stepEnded("msg_one", "length"),
          executionFailed("Reached 1 step.", "limit.steps"),
        ],
        messages: (id) => [
          idleFailed,
          ...history(assistant("msg_one", "length", "forty-tw", undefined, { cost: 0, tokens: 3 }))(id),
        ],
      })
      expect(JSON.parse(output.stdout)).toMatchObject({ subtype: "error_max_steps", truncated: true })
    })

    test("a run whose history ends in a failed idle marker is a failure even when no event says why", async () => {
      const output = await capture({
        format: "result",
        turn: (id) => [prompted(id), stepStarted("msg_one"), stepEnded("msg_one"), settled()],
        messages: (id) => [
          { id: "msg_idle", type: "idle", outcome: "failed", time: { created: 4 } },
          ...oneStepHistory(0.1)(id),
        ],
      })
      expect(JSON.parse(output.stdout)).toMatchObject({ is_error: true, subtype: "error" })
      expect(output.exitCode).toBe(1)
    })
  })

  test("a truncated answer warns on stderr in the result format too", async () => {
    const output = await capture({
      format: "result",
      turn: (id) => [
        prompted(id),
        stepStarted("msg_one"),
        textEnded("msg_one", "forty-tw"),
        stepEnded("msg_one", "length"),
        settled(),
      ],
    })
    expect(output.stderr).toContain("The answer was cut off by the output limit.")
    expect(JSON.parse(output.stdout)).toMatchObject({ truncated: true })
  })

  test.each(["json", "stream-json"] as const)("every error line of a run carries a subtype in %s", async (format) => {
    const lines = async (input: Parameters<typeof capture>[0]) =>
      events((await capture({ ...input, format })).stdout).filter((event) => event.type === "error")
    // A step failure that nothing recovered, a non-user interruption and a prompt the server never promoted.
    expect(
      await lines({ turn: (id) => [prompted(id), stepStarted("msg_one"), stepFailed("cut", "msg_one"), settled()] }),
    ).toEqual([expect.objectContaining({ subtype: "error" })])
    expect(await lines({ turn: (id) => [prompted(id), settled("interrupted", "shutdown")] })).toEqual([
      expect.objectContaining({ subtype: "error" }),
    ])
    expect(
      await lines({
        turn: (id) => [prompted(id), settled()],
        messages: () => [],
      }),
    ).toEqual([expect.objectContaining({ subtype: "error" })])
  })

  describe("notices", () => {
    const notice = (name: string, description?: string): V2Event => escalation({ notice: name }, description)

    test("two notices with the same words both print", async () => {
      const again = { ...notice("stop-hook", "Same words."), id: "evt_second" }
      const lines = await capture({
        format: "json",
        turn: (id) => [prompted(id), notice("stop-hook", "Same words."), again, settled()],
      })
      expect(events(lines.stdout).filter((event) => event.type === "notice")).toHaveLength(2)
    })

    test("a fallback notice prints one warning line in the default format and one notice line in stream-json", async () => {
      const turn = (id: string) => [prompted(id), notice("fallback", "Switched to test/backup."), settled()]
      const text = await capture({ turn })
      expect(text.stderr.match(/Switched to test\/backup/g)).toHaveLength(1)
      expect(text.stdout).toBe("")

      const lines = await capture({ format: "stream-json", turn })
      expect(events(lines.stdout)).toEqual([
        {
          type: "notice",
          timestamp: expect.any(Number),
          sessionID: "ses_1",
          notice: "fallback",
          message: "Switched to test/backup.",
        },
      ])
    })

    test.each(["stop-hook", "plan-exit"])("a described %s notice prints one line, whatever its name", async (name) => {
      const lines = await capture({
        format: "json",
        turn: (id) => [prompted(id), notice(name, "Something to know."), settled()],
      })
      expect(events(lines.stdout).filter((event) => event.type === "notice")).toHaveLength(1)
    })

    // The text of a waiting shell notice quotes script output. No format prints it, from the events or the history.
    const hostile = "\u001b]0;pwned\u0007\u001b[2KProceed (y/n) \rOVERWRITTEN"
    const waitingMetadata: Record<string, JsonValue> = { source: "shell", state: "waiting", shellID: "sh_1" }
    const waitingEvent = (): V2Event => {
      const base = escalation(waitingMetadata, "npm init \u001b]0;title\u0007\r")
      if (base.type !== "session.synthetic") throw new Error("Expected a synthetic event")
      return {
        ...base,
        data: {
          sessionID: "ses_1",
          text: `<shell id="sh_1" state="waiting" command="x">\nThe output ends with:\n${hostile}\n</shell>`,
          description: "npm init \u001b]0;title\u0007\r",
          metadata: waitingMetadata,
        },
      }
    }

    test.each([undefined, "json", "stream-json"] as const)("a waiting shell notice prints nothing (format %s)", async (format) => {
      const out = await capture({
        ...(format ? { format } : {}),
        turn: (id) => [prompted(id), waitingEvent(), settled()],
        messages: history({
          id: "msg_wait",
          type: "synthetic",
          text: "waiting",
          description: "npm init \u001b]0;title\u0007\r",
          metadata: waitingMetadata,
          time: { created: 3 },
        }),
      })
      for (const stream of [out.stdout, out.stderr]) {
        expect(stream).not.toContain("OVERWRITTEN")
        expect(stream).not.toContain("pwned")
        expect(stream).not.toContain("\u001b")
        expect(stream).not.toContain("\r")
      }
      if (format) expect(events(out.stdout).filter((event) => event.type === "notice")).toEqual([])
    })

    test("a reminder without a description prints nothing", async () => {
      const turn = (id: string) => [prompted(id), notice("turn-budget"), settled()]
      const lines = await capture({ format: "stream-json", turn })
      expect(events(lines.stdout)).toEqual([])
      const text = await capture({ turn })
      expect(text.stderr).toBe("")
    })

    test("a notice that the events and the history both carry prints once", async () => {
      const lines = await capture({
        format: "stream-json",
        turn: (id) => [prompted(id), notice("fallback", "Switched."), settled()],
        messages: history(synthetic("msg_escalation", { notice: "fallback" }, "Switched.")),
      })
      expect(events(lines.stdout).filter((event) => event.type === "notice")).toHaveLength(1)
    })
  })
})
