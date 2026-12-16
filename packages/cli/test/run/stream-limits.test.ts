import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Orbit } from "@orbit/client/promise"
import { SessionMessage } from "@orbit/schema/session-message"
import { Deferred, Effect, Stream } from "effect"
import { LLMEvent } from "../../../ai/src"
import { TestLLM } from "../../../ai/src/testing"
import { it } from "../../../core/test/lib/effect"
import { removeTree } from "../../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import { restartableSession, scriptedSession } from "../../../server/test/fixture/scripted-session"
import { runStream } from "../../src/run/stream"
import { delivered, finished, harness, sessionID, succeeded, type Event } from "../fixture/stream-harness"

// The cost limit of a stream run covers the whole process, as the budget of a long-lived session does: a message that
// is admitted later gets what the earlier ones left, and once nothing is left no message runs. The steps and tokens
// limits stay per message. The client answers from the test's state, so the arithmetic is the driver's own. What each
// message spent is what the server's turn usage route answers for it, not what the step events carry.
const stepStarted: Event = {
  id: "evt_step",
  created: 1,
  type: "session.step.started",
  data: { sessionID, assistantMessageID: "msg_assistant", agent: "build", model: { providerID: "p", id: "m" } },
}

const stepEnded = (cost: number): Event => ({
  id: "evt_step_end",
  created: 2,
  type: "session.step.ended",
  data: {
    sessionID,
    assistantMessageID: "msg_assistant",
    finish: "stop",
    cost,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  },
})

test("each message gets what the earlier ones left of the cost limit, and none runs once it is spent", async () => {
  const h = harness({ turn: { maxCost: 1, maxSteps: 5 } })
  const run = async (text: string, index: number, cost: number) => {
    h.send({ type: "user", text })
    while (h.state.admitted.length <= index) await Bun.sleep(10)
    const id = h.state.admitted[index]
    h.state.usage.set(id, { steps: 1, cost, counted: 2 })
    h.state.messages = finished(id, `answer ${index}`)
    h.emit(delivered(id))
    h.emit(stepStarted)
    h.emit(stepEnded(cost))
    h.emit(succeeded)
    await h.until((line) => line.type === "result" && line.result === `answer ${index}`)
  }

  await run("one", 0, 0.6)
  await run("two", 1, 0.5)
  // The third message finds the budget spent: it is answered with the limit result and never admitted.
  h.send({ type: "user", text: "three" })
  await h.until((line) => line.type === "result" && line.subtype === "error_max_cost")
  h.close()
  h.idle()
  const code = await h.settle()

  expect(h.state.prompts).toHaveLength(2)
  expect(h.state.prompts[0].turn).toEqual({ maxCost: 1, maxSteps: 5 })
  expect(h.state.prompts[1].turn?.maxCost).toBeCloseTo(0.4, 10)
  expect(h.state.prompts[1].turn?.maxSteps).toBe(5)
  // Control: a server that echoes the limits has nothing withdrawn.
  expect(h.state.calls.filter((call) => call.startsWith("cancel"))).toEqual([])
  const results = h.lines.filter((line) => line.type === "result")
  expect(results.map((line) => line.cost)).toEqual([0.6, 0.5, 0])
  expect(results[2]).toMatchObject({ is_error: true, subtype: "error_max_cost", outcome: "failed" })
  expect(code).toBe(1)
}, CLI_STALL_LIMIT)

test("a server that drops the limits it was sent stops the run with a version error", async () => {
  const h = harness({ turn: { maxSteps: 3 } })
  // An older server ignores the fields it does not know, so its echo carries no limits.
  h.state.echo = false
  h.send({ type: "user", text: "one" })
  await h.until((line) => line.type === "error")

  expect(h.lines.find((line) => line.type === "error")?.error).toMatchObject({ type: "version-mismatch" })
  // The admitted prompt is withdrawn before the interrupt, which does nothing for a drain that has not started.
  expect(h.state.calls.slice(0, 2)).toEqual([`cancel:${h.state.admitted[0]}`, "interrupt"])
  expect(await h.settle()).toBe(1)
  expect(h.lines.filter((line) => line.type === "result")).toEqual([
    expect.objectContaining({ is_error: true, outcome: "failed" }),
  ])
}, CLI_STALL_LIMIT)

// clients-ux-26 part 3 (FU-M4-004, D4): the process budget counts what the server's turn usage counts, a subagent's
// spend included, and each result reports that figure. The root session's own response cost 0.3, which is all the
// events of the root show; the subagent it started spent 0.8 more, which only the turn usage route counts. So the
// second message finds the budget spent and is never admitted. Mutation: sum the root's own responses on the client.
test("the shared cost limit counts subagent spend", async () => {
  const h = harness({ turn: { maxCost: 1, maxSteps: 5 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]
  h.state.usage.set(id, { steps: 1, cost: 1.1, counted: 60 })
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(stepStarted)
  h.emit(stepEnded(0.3))
  h.emit(succeeded)
  await h.until((line) => line.type === "result" && line.result === "answer 0")

  h.send({ type: "user", text: "two" })
  await h.until((line) => line.type === "result" && line.subtype === "error_max_cost", 5_000)
  h.close()
  h.idle()
  const code = await h.settle()

  expect(h.state.usageReads).toContainEqual({ sessionID, message: id })
  expect(h.state.prompts).toHaveLength(1)
  const results = h.lines.filter((line) => line.type === "result")
  expect(results.map((line) => line.cost)).toEqual([1.1, 0])
  expect(results[0]).toMatchObject({ steps: 1 })
  expect(results[1]).toMatchObject({ is_error: true, subtype: "error_max_cost", outcome: "failed" })
  expect(code).toBe(1)
}, CLI_STALL_LIMIT)

// A period that runs none of this run's messages (a wake-up after a background task) belongs to the turn of the message
// before it, so it reads that turn and reports what the turn added since its last result: the process budget then counts
// the wake-up's spend once. Mutation: report the turn's whole figure again, or read nothing for the wake-up.
test("a wake-up's result reports what it added to the turn before it", async () => {
  const h = harness({ turn: { maxCost: 1, maxSteps: 5 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]
  h.state.usage.set(id, {
    steps: 1,
    cost: 0.3,
    counted: 10,
    breakdown: { input: 4, output: 3, reasoning: 2, cache: { read: 50, write: 1 } },
  })
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result" && line.result === "answer 0")

  h.state.usage.set(id, {
    steps: 2,
    cost: 0.5,
    counted: 16,
    breakdown: { input: 6, output: 5, reasoning: 3, cache: { read: 80, write: 2 } },
  })
  h.emit(delivered("msg_wakeup"))
  h.emit(succeeded)
  await h.until((line) => line.type === "result" && line.cost !== 0.3)

  h.send({ type: "user", text: "two" })
  while (h.state.admitted.length < 2) await Bun.sleep(10)
  h.close()
  h.idle()
  const second = h.state.admitted[1]
  h.state.messages = finished(second, "answer 1")
  h.emit(delivered(second))
  h.emit(succeeded)
  await h.settle()

  expect(h.state.usageReads.slice(0, 2)).toEqual([
    { sessionID, message: id },
    { sessionID, message: id },
  ])
  const results = h.lines.filter((line) => line.type === "result")
  expect(results[0]).toMatchObject({ steps: 1, cost: 0.3 })
  expect(results[0]).toMatchObject({
    tokens: { input: 4, output: 3, reasoning: 2, cache: { read: 50, write: 1 } },
  })
  // Every kind of token the wake-up added, and only that.
  expect(results[1]).toMatchObject({
    steps: 1,
    tokens: { input: 2, output: 2, reasoning: 1, cache: { read: 30, write: 1 } },
  })
  expect(results[1]!.cost).toBeCloseTo(0.2, 10)
  // The second message gets what the first turn and its wake-up left of the budget.
  expect(h.state.prompts[1]!.turn?.maxCost).toBeCloseTo(0.5, 10)
}, CLI_STALL_LIMIT)

// A wake-up continues the turn of the latest message, not the first one: after two messages' turns, the wake-up reads the
// second turn and reports what it added there. Mutation: keep the first message as the turn a wake-up continues (the
// wake-up reads the first turn, which ended at the second message, and reports nothing).
test("a wake-up after a later message's turn reads that turn", async () => {
  const h = harness({ turn: { maxCost: 1, maxSteps: 5 } })
  const run = async (text: string, index: number, cost: number) => {
    h.send({ type: "user", text })
    while (h.state.admitted.length <= index) await Bun.sleep(10)
    const id = h.state.admitted[index]
    h.state.usage.set(id, { steps: 1, cost, counted: 2 })
    h.state.messages = finished(id, `answer ${index}`)
    h.emit(delivered(id))
    h.emit(succeeded)
    await h.until((line) => line.type === "result" && line.result === `answer ${index}`)
    return id
  }

  await run("one", 0, 0.1)
  const second = await run("two", 1, 0.2)
  h.state.usage.set(second, { steps: 2, cost: 0.5, counted: 5 })
  h.emit(delivered("msg_wakeup"))
  h.emit(succeeded)
  await h.until(() => h.lines.filter((line) => line.type === "result").length >= 3)
  await run("three", 2, 0)
  h.close()
  h.idle()
  await h.settle()

  // The first two periods read the first turn, then both; the wake-up's period reads only the second turn.
  expect(h.state.usageReads[3]).toEqual({ sessionID, message: second })
  const results = h.lines.filter((line) => line.type === "result")
  expect(results[2]).toMatchObject({ steps: 1 })
  expect(results[2]!.cost).toBeCloseTo(0.3, 10)
  // The third message gets what both turns and the wake-up left of the budget.
  expect(h.state.prompts[2]!.turn?.maxCost).toBeCloseTo(0.4, 10)
}, CLI_STALL_LIMIT)

// Classes 7 and 13: without the turn's figure the process budget cannot be kept, so a read the server refuses (a server
// from before the route) ends the run with one error and one failed result. Mutation: go on with figures of zero.
test("a turn usage read that fails ends the run", async () => {
  const h = harness({ turn: { maxCost: 1 } })
  h.state.usageError = new Error("UnsupportedContentType")
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result")
  h.close()
  h.idle()
  expect(await h.settle()).toBe(1)

  expect(h.lines.filter((line) => line.type === "error")).toEqual([
    expect.objectContaining({ error: expect.objectContaining({ type: "turn-usage" }) }),
  ])
  expect(h.lines.filter((line) => line.type === "result")).toEqual([
    expect.objectContaining({ is_error: true, outcome: "failed" }),
  ])
}, CLI_STALL_LIMIT)

// clients-ux-26 p3 review round 3 (class 7, one bad entry costs only itself): a period re-reads the turn of the last
// message as well as its own, and the route refuses a prompt the session no longer holds (a committed revert removed it)
// with MessageNotFoundError. Cells:
// - an earlier turn is gone: the wake-ups after it add nothing, the run goes on, and the gone turn is read only once;
// - the period's own prompt is gone: the run stops, as for any other refusal of its own figure.
// Mutations: fail on any refused read (the first cell stops the run); take a refusal of the period's own prompt for an
// undone earlier turn (the second cell goes on); keep reading the gone turn (a third read of it).
test.each([
  { name: "an earlier turn the next periods re-read", own: false, exit: 0 },
  { name: "the period's own turn", own: true, exit: 1 },
] as const)("a reverted prompt costs only itself: $name", async (cell) => {
  const h = harness({ turn: { maxCost: 1 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]!
  h.state.usage.set(id, { steps: 1, cost: 0.3, counted: 2 })
  h.state.messages = finished(id, "answer 0")
  if (cell.own) h.state.usageGone.add(id)
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result")
  if (!cell.own) {
    h.state.usageGone.add(id)
    for (const wake of ["msg_wake_1", "msg_wake_2"]) {
      const before = h.lines.filter((line) => line.type === "result").length
      h.emit(delivered(wake))
      h.emit(succeeded)
      await h.until(() => h.lines.filter((line) => line.type === "result").length > before)
    }
  }
  h.close()
  h.idle()
  expect(await h.settle()).toBe(cell.exit)

  const results = h.lines.filter((line) => line.type === "result")
  if (cell.own) {
    expect(h.lines.filter((line) => line.type === "error")).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ type: "turn-usage" }) }),
    ])
    expect(results).toEqual([expect.objectContaining({ is_error: true, outcome: "failed" })])
    return
  }
  expect(results).toEqual([
    expect.objectContaining({ is_error: false, steps: 1, cost: 0.3 }),
    expect.objectContaining({ is_error: false, steps: 0, cost: 0 }),
    expect.objectContaining({ is_error: false, steps: 0, cost: 0 }),
  ])
  expect(h.state.usageReads).toEqual([
    { sessionID, message: id },
    { sessionID, message: id },
  ])
}, CLI_STALL_LIMIT)

// Class 7: only a revert (the route's MessageNotFoundError) lets an earlier turn's re-read add nothing. Any other refusal
// of it (here a server that no longer answers the route) leaves the budget unknown, so the wake-up's period ends the run
// as a refusal of its own figure does. Mutation: take every refusal for a revert (the run goes on with figures of zero).
test("an earlier turn's re-read that fails for another reason than a revert ends the run", async () => {
  const h = harness({ turn: { maxCost: 1 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]!
  h.state.usage.set(id, { steps: 1, cost: 0.3, counted: 2 })
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result")
  h.state.usageError = new Error("UnsupportedContentType")
  h.emit(delivered("msg_wake_1"))
  h.emit(succeeded)
  await h.until(() => h.lines.filter((line) => line.type === "result").length >= 2)
  h.close()
  h.idle()
  expect(await h.settle()).toBe(1)

  expect(h.state.usageReads).toEqual([
    { sessionID, message: id },
    { sessionID, message: id },
  ])
  expect(h.lines.filter((line) => line.type === "error")).toEqual([
    expect.objectContaining({ error: expect.objectContaining({ type: "turn-usage" }) }),
  ])
  expect(h.lines.filter((line) => line.type === "result")).toEqual([
    expect.objectContaining({ is_error: false, steps: 1, cost: 0.3 }),
    expect.objectContaining({ is_error: true, outcome: "failed" }),
  ])
}, CLI_STALL_LIMIT)

// A wake-up that follows another wake-up continues the same turn: each reads the turn of the last message and reports
// what it added since the result before it, and the budget counts both. Mutation: forget the turn once a wake-up's
// period ends (the second wake-up reads nothing and reports nothing, and the next message gets more than is left).
test("a second wake-up in a row reads the same turn and reports what it added", async () => {
  const h = harness({ turn: { maxCost: 1 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]!
  h.state.usage.set(id, { steps: 1, cost: 0.1, counted: 2 })
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result")
  for (const [index, wake] of [
    [2, { steps: 2, cost: 0.3, counted: 4 }],
    [3, { steps: 3, cost: 0.6, counted: 6 }],
  ] as const) {
    h.state.usage.set(id, wake)
    h.emit(delivered(`msg_wake_${index}`))
    h.emit(succeeded)
    await h.until(() => h.lines.filter((line) => line.type === "result").length >= index)
  }

  h.send({ type: "user", text: "two" })
  while (h.state.admitted.length < 2) await Bun.sleep(10)
  h.close()
  h.idle()
  const second = h.state.admitted[1]!
  h.state.messages = finished(second, "answer 1")
  h.emit(delivered(second))
  h.emit(succeeded)
  expect(await h.settle()).toBe(0)

  expect(h.state.usageReads.slice(0, 3)).toEqual([
    { sessionID, message: id },
    { sessionID, message: id },
    { sessionID, message: id },
  ])
  const results = h.lines.filter((line) => line.type === "result")
  expect(results[1]).toMatchObject({ steps: 1 })
  expect(results[1]!.cost).toBeCloseTo(0.2, 10)
  expect(results[2]).toMatchObject({ steps: 1 })
  expect(results[2]!.cost).toBeCloseTo(0.3, 10)
  // The second message gets what the turn and both wake-ups left of the budget.
  expect(h.state.prompts[1]!.turn?.maxCost).toBeCloseTo(0.4, 10)
}, CLI_STALL_LIMIT)

// A message steered into a running period joins its turn, so the period reads the turn its first message began, and
// only that one, and its one result reports that figure. Mutation: read the turn of the period's last message instead
// (the result reports what the steered message alone began).
test("a period of two messages reads the turn its first message began", async () => {
  const h = harness({ turn: { maxCost: 1 } })
  h.send({ type: "user", text: "one" })
  h.send({ type: "user", text: "two" })
  while (h.state.admitted.length < 2) await Bun.sleep(10)
  const first = h.state.admitted[0]!
  const second = h.state.admitted[1]!
  h.state.usage.set(first, { steps: 2, cost: 0.4, counted: 3 })
  h.state.usage.set(second, { steps: 1, cost: 0.1, counted: 1 })
  h.state.messages = finished(second, "answer")
  h.close()
  h.idle()
  h.emit(delivered(first))
  h.emit(delivered(second))
  h.emit(succeeded)
  expect(await h.settle()).toBe(0)

  expect(h.state.usageReads).toEqual([{ sessionID, message: first }])
  expect(h.lines.filter((line) => line.type === "result")).toEqual([
    expect.objectContaining({ is_error: false, steps: 2, cost: 0.4 }),
  ])
}, CLI_STALL_LIMIT)

// A message that the server failed before delivering it never began a turn, so its failed result has no figures to read
// and reports none. Control: the delivered message of the same run reads its turn. Mutation: read the turn of a period
// that never ran.
test("a message that failed before its delivery reads no turn usage", async () => {
  const h = harness({ turn: { maxCost: 1 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  h.emit({
    id: "evt_failed",
    created: 3,
    type: "session.execution.failed",
    data: { sessionID, error: { type: "provider.transport", message: "down" } },
  })
  await h.until((line) => line.type === "result")
  expect(h.state.usageReads).toEqual([])

  h.send({ type: "user", text: "two" })
  while (h.state.admitted.length < 2) await Bun.sleep(10)
  h.close()
  h.idle()
  const second = h.state.admitted[1]!
  h.state.usage.set(second, { steps: 1, cost: 0.25, counted: 2 })
  h.state.messages = finished(second, "answer 1")
  h.emit(delivered(second))
  h.emit(succeeded)
  await h.settle()

  expect(h.state.usageReads).toEqual([{ sessionID, message: second }])
  const results = h.lines.filter((line) => line.type === "result")
  expect(results[0]).toMatchObject({ is_error: true, steps: 0, cost: 0 })
  expect(results[1]).toMatchObject({ is_error: false, steps: 1, cost: 0.25 })
}, CLI_STALL_LIMIT)

// D4, one figure, end to end: each result reports only its own turn, read from the real server's turn usage route after
// a later turn has run, and the process budget counts each spend once. The driver runs in process with the real
// generated client against the embedded server and a scripted model (each turn is one response: the first of 4,000
// input tokens, the second of 8,000, priced at the fixed tier). A proxy in front of the server forces the moment where
// the driver reads the earlier turn after the later one ran:
// - queued: the second message is queued while the first turn streams, so the runner delivers it after that turn with
//   no idle marker between, and the driver's read for the first period is held until the second turn has ended;
// - reconnect: the event stream drops before the first message and comes back only after both turns ran, so the resync
//   closes both periods after the fact.
// The third message then gets what the two turns left of the budget. Mutation: no upper bound on the route's turn (the
// first result reports both turns, and the third message gets less than is left).
const turnBound = (steps: (gate: Deferred.Deferred<void>) => TestLLM.Response[]) => Effect.gen(function* () {
  const root = yield* Effect.promise(async () =>
    fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "orbit-turn-bound-")),
  )
  yield* Effect.addFinalizer(() => Effect.promise(() => removeTree(root)))
  const project = path.join(root, "project")
  yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
  yield* Effect.promise(() => Bun.$`git init -q`.cwd(project).quiet())
  // The agent's steps take the scripted answers in order; a step behind the gate waits for the test before it answers.
  const gate = yield* Deferred.make<void>()
  const server = yield* scriptedSession(root, project, steps(gate))
  const proxy = {
    subscriptions: 0,
    cut: () => {},
    reconnect: undefined as Promise<void> | undefined,
    usage: undefined as Promise<void> | undefined,
  }
  const served = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const forward = new Request(`http://orbit.local${url.pathname}${url.search}`, request)
      if (url.pathname.endsWith("/turn/usage") && proxy.usage) await proxy.usage
      if (url.pathname !== "/api/event") return server.handler(forward)
      proxy.subscriptions += 1
      if (proxy.subscriptions > 1 && proxy.reconnect) await proxy.reconnect
      const upstream = await server.handler(forward)
      const reader = upstream.body!.getReader()
      proxy.cut = () => void reader.cancel()
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await reader.read().catch(() => ({ done: true as const, value: undefined }))
            if (next.done) return controller.close()
            controller.enqueue(next.value)
          },
          cancel: () => reader.cancel(),
        }),
        { status: upstream.status, headers: upstream.headers },
      )
    },
  })
  yield* Effect.addFinalizer(() => Effect.promise(() => served.stop(true)))
  const lines: Array<Record<string, any>> = []
  const typed: string[] = []
  const input = { closed: false }
  const run = runStream({
    client: Orbit.make({ baseUrl: served.url.toString().replace(/\/$/, "") }),
    sessionID: server.sessionID,
    location: { directory: project },
    thinking: false,
    attached: true,
    turn: { maxCost: 1 },
    envelope: { cwd: project, version: "test" },
    stdin: {
      async *[Symbol.asyncIterator]() {
        while (true) {
          while (typed.length > 0) yield new TextEncoder().encode(typed.shift() ?? "")
          if (input.closed) return
          await Bun.sleep(20)
        }
      },
    },
    resolveFile: async () => ({ url: "data:text/plain;base64,", filename: "a", mime: "text/plain" }),
    write: (line) => lines.push(JSON.parse(line)),
    reconnect: { baseMs: 10, capMs: 20, giveUpMs: CLI_STALL_LIMIT },
  })
  return {
    proxy,
    gate,
    stepRequests: server.stepRequests,
    // A background task's completion, admitted as the server's own wake-up input: synthetic, with no message of the run.
    wake: Effect.promise(() =>
      server.handler(
        new Request(`http://orbit.local/api/session/${server.sessionID}/synthetic`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "A background task finished.", delivery: "steer" }),
        }),
      ),
    ).pipe(Effect.map((response) => response.status)),
    // A request another client sends to the server, past the driver and its proxy.
    post: (route: string, body: Record<string, unknown> = {}) =>
      Effect.promise(() =>
        server.handler(
          new Request(`http://orbit.local/api/session/${server.sessionID}${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        ),
      ).pipe(Effect.map((response) => response.status)),
    rows: server.rows,
    queued: server.queued,
    send: (value: Record<string, unknown>) => typed.push(JSON.stringify({ type: "user", ...value }) + "\n"),
    results: () => lines.filter((line) => line.type === "result"),
    // The driver writes its init line once its first event stream has carried an event, so a cut after it is a drop the
    // driver reconnects from. A request that only reached the proxy can still be cut before that event.
    connected: () => lines.some((line) => line.type === "init"),
    // The resync writes this line once it has closed every period the gap held.
    reconnected: () => lines.some((line) => line.type === "system" && line.subtype === "reconnected"),
    finish: Effect.promise(() => {
      input.closed = true
      return run
    }),
  }
})

// An answer that waits for the test before it streams.
const gated = (gate: Deferred.Deferred<void>, events: ReturnType<typeof TestLLM.textWithUsage>) =>
  Stream.fromEffect(Deferred.await(gate)).pipe(Stream.flatMap(() => Stream.fromIterable(events)))

// Waits for a condition the server or the driver reaches on its own; the row's own time limit bounds the wait.
const until = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    while (!(yield* check)) yield* Effect.sleep("20 millis")
  })

for (const scenario of ["queued", "reconnect"] as const)
  it.live(
    `each result reports only its own turn and the budget counts each spend once (${scenario})`,
    () =>
      Effect.gen(function* () {
        const s = yield* turnBound((gate) => [
          gated(gate, TestLLM.textWithUsage("answer one", "text_one", 4_000)),
          TestLLM.textWithUsage("answer two", "text_two", 8_000),
        ])
        yield* until(Effect.sync(s.connected))
        const one = SessionMessage.ID.create()
        const two = SessionMessage.ID.create()
        const three = SessionMessage.ID.create()
        const released = Promise.withResolvers<void>()
        const ended = (count: number) => s.rows("idle").pipe(Effect.map((idle) => idle.length >= count))
        if (scenario === "queued") {
          s.proxy.usage = released.promise
          s.send({ text: "one", id: one })
          yield* until(s.stepRequests.pipe(Effect.map((requests) => requests.length >= 1)))
          s.send({ text: "two", id: two, delivery: "queue" })
          // The second message waits in the inbox while the first turn streams.
          yield* until(s.queued(two))
          yield* Deferred.succeed(s.gate, undefined)
          yield* until(ended(1))
          // The second message began its turn as a queued delivery, with no idle marker after the first turn.
          const users = yield* s.rows("user")
          const [idle] = yield* s.rows("idle")
          expect(users.map((row) => row.id)).toEqual([one, two])
          const [firstReply, secondReply] = yield* s.rows("assistant")
          expect(firstReply!.seq).toBeLessThan(users[1]!.seq)
          expect(secondReply!.seq).toBeLessThan(idle!.seq)
          released.resolve()
        }
        if (scenario === "reconnect") {
          s.proxy.reconnect = released.promise
          s.proxy.cut()
          yield* Deferred.succeed(s.gate, undefined)
          s.send({ text: "one", id: one })
          yield* until(ended(1))
          s.send({ text: "two", id: two })
          yield* until(ended(2))
          expect(s.results()).toEqual([])
          released.resolve()
        }
        yield* until(Effect.sync(() => s.results().length >= 2))
        s.send({ text: "three", id: three })
        yield* until(Effect.sync(() => s.results().length >= 3))
        expect(yield* s.finish).toBe(0)

        const spent = (yield* s.rows("assistant")).map((row) =>
          "cost" in row.data ? Number(row.data.cost) : Number.NaN,
        )
        expect(spent[0]).toBeGreaterThan(0)
        expect(spent[1]).toBeGreaterThan(spent[0]!)
        const results = s.results()
        expect(results[0]).toMatchObject({ is_error: false, steps: 1 })
        expect(results[0]!.cost).toBeCloseTo(spent[0]!, 10)
        expect(results[1]).toMatchObject({ is_error: false, steps: 1 })
        expect(results[1]!.cost).toBeCloseTo(spent[1]!, 10)
        const admitted = (yield* s.rows("user")).find((row) => row.id === three)!.data
        expect("turn" in admitted ? admitted.turn?.maxCost : undefined).toBeCloseTo(1 - spent[0]! - spent[1]!, 10)
      }),
    CLI_STALL_LIMIT,
  )

// clients-ux-26 p3, coordinator decision of 12 Dec (D4, class 7): a period's spend is every turn it ran. A background
// task's completion wakes the Session after the first turn; the server counts the wake-up in the first turn, up to the
// next prompt that begins a turn (`SessionTurn.next`), and the person's second message, steered into the wake-up, begins
// that next turn. So the period that runs the wake-up and the second message holds two turns: what the first turn grew
// since its result, and the second turn. The scripted responses cost 0.02 (first turn), 0.04 (the wake-up) and 0.01
// (second message), priced at the fixed tier, and the third message gets the 0.93 the three left of the budget.
// - live: the driver sees the wake-up's delivery and the second message steered into it.
// - reconnect: the event stream drops after the first result and comes back only after the wake-up and the steered
//   second message ended, so the resync closes their period after the fact.
// Mutation: read only the period's own turn (the second result reports 0.01, and the third message gets 0.97).
for (const scenario of ["live", "reconnect"] as const)
  it.live(
    `a wake-up's spend counts when a message is steered into it (${scenario})`,
    () =>
      Effect.gen(function* () {
        const s = yield* turnBound((gate) => [
          TestLLM.textWithUsage("answer one", "text_one", 4_000),
          gated(gate, TestLLM.textWithUsage("wake answer", "text_wake", 8_000)),
          TestLLM.textWithUsage("answer two", "text_two", 2_000),
        ])
        yield* until(Effect.sync(s.connected))
        const one = SessionMessage.ID.create()
        const two = SessionMessage.ID.create()
        const three = SessionMessage.ID.create()
        const released = Promise.withResolvers<void>()
        const ended = (count: number) => s.rows("idle").pipe(Effect.map((idle) => idle.length >= count))
        s.send({ text: "one", id: one })
        yield* until(ended(1))
        yield* until(Effect.sync(() => s.results().length >= 1))
        if (scenario === "reconnect") {
          s.proxy.reconnect = released.promise
          s.proxy.cut()
        }
        expect(yield* s.wake).toBe(200)
        // The wake-up streams; the second message waits in the inbox and is steered in at its step's end.
        yield* until(s.stepRequests.pipe(Effect.map((requests) => requests.length >= 2)))
        s.send({ text: "two", id: two })
        yield* until(s.queued(two))
        yield* Deferred.succeed(s.gate, undefined)
        yield* until(ended(2))
        if (scenario === "reconnect") {
          expect(s.results()).toHaveLength(1)
          released.resolve()
          yield* until(Effect.sync(s.reconnected))
        }
        yield* until(Effect.sync(() => s.results().length >= 2))
        s.send({ text: "three", id: three })
        yield* until(Effect.sync(() => s.results().length >= 3))
        expect(yield* s.finish).toBe(0)

        // The server's own shape: the wake-up answered before the second message, with no idle marker between them.
        const [firstReply, wakeReply, secondReply] = yield* s.rows("assistant")
        const users = yield* s.rows("user")
        const idle = yield* s.rows("idle")
        expect(users.map((row) => row.id)).toEqual([one, two, three])
        expect(wakeReply!.seq).toBeGreaterThan(idle[0]!.seq)
        expect(wakeReply!.seq).toBeLessThan(users[1]!.seq)
        expect(secondReply!.seq).toBeLessThan(idle[1]!.seq)
        const spent = [firstReply, wakeReply, secondReply].map((row) =>
          "cost" in row!.data ? Number(row!.data.cost) : Number.NaN,
        )
        expect(spent[0]).toBeCloseTo(0.02, 10)
        expect(spent[1]).toBeCloseTo(0.04, 10)
        expect(spent[2]).toBeCloseTo(0.01, 10)
        const results = s.results()
        expect(results[0]).toMatchObject({ is_error: false, steps: 1 })
        expect(results[0]!.cost).toBeCloseTo(0.02, 10)
        // The wake-up's response and the second message's response, each counted once.
        expect(results[1]).toMatchObject({ is_error: false, steps: 2 })
        expect(results[1]!.cost).toBeCloseTo(0.05, 10)
        const admitted = users[2]!.data
        expect("turn" in admitted ? admitted.turn?.maxCost : undefined).toBeCloseTo(0.93, 10)
      }),
    CLI_STALL_LIMIT,
  )

// A wake-up that began and ended inside a reconnect gap, while the run had nothing in flight, still gets its result: the
// resync reads the gap from the end of the last closed period and closes the wake-up's period as its delivery would have
// on the live path. So the second message, admitted after the reconnect, already gets what the first turn and the
// wake-up left (0.94), and the third what all three left (0.93). Mutations: start the resync only at an open period or
// a message without a result (no wake-up result; the second message gets 0.98), or open no period for a delivered
// synthetic message in the walk (the same).
it.live(
  "a wake-up inside a reconnect gap is counted before the next message is admitted",
  () =>
    Effect.gen(function* () {
      const s = yield* turnBound((gate) => [
        TestLLM.textWithUsage("answer one", "text_one", 4_000),
        gated(gate, TestLLM.textWithUsage("wake answer", "text_wake", 8_000)),
        TestLLM.textWithUsage("answer two", "text_two", 2_000),
      ])
      yield* until(Effect.sync(s.connected))
      const one = SessionMessage.ID.create()
      const two = SessionMessage.ID.create()
      const three = SessionMessage.ID.create()
      const released = Promise.withResolvers<void>()
      const ended = (count: number) => s.rows("idle").pipe(Effect.map((idle) => idle.length >= count))
      s.send({ text: "one", id: one })
      yield* until(ended(1))
      yield* until(Effect.sync(() => s.results().length >= 1))
      s.proxy.reconnect = released.promise
      s.proxy.cut()
      yield* Deferred.succeed(s.gate, undefined)
      expect(yield* s.wake).toBe(200)
      yield* until(ended(2))
      expect(s.results()).toHaveLength(1)
      released.resolve()
      yield* until(Effect.sync(s.reconnected))
      expect(s.results()).toHaveLength(2)
      s.send({ text: "two", id: two })
      yield* until(Effect.sync(() => s.results().length >= 3))
      s.send({ text: "three", id: three })
      yield* until(Effect.sync(() => s.results().length >= 4))
      expect(yield* s.finish).toBe(0)

      const spent = (yield* s.rows("assistant")).map((row) => ("cost" in row.data ? Number(row.data.cost) : Number.NaN))
      expect(spent.slice(0, 3).map((cost) => Math.round(cost * 100) / 100)).toEqual([0.02, 0.04, 0.01])
      const results = s.results()
      expect(results[1]).toMatchObject({ is_error: false, steps: 1, result: "wake answer" })
      expect(results[1]!.cost).toBeCloseTo(0.04, 10)
      expect(results[2]).toMatchObject({ is_error: false, steps: 1 })
      expect(results[2]!.cost).toBeCloseTo(0.01, 10)
      const users = yield* s.rows("user")
      const turn = (id: string) => {
        const data = users.find((row) => row.id === id)!.data
        return "turn" in data ? data.turn?.maxCost : undefined
      }
      expect(turn(two)).toBeCloseTo(0.94, 10)
      expect(turn(three)).toBeCloseTo(0.93, 10)
    }),
  CLI_STALL_LIMIT,
)

// clients-ux-26 p3 review round 3 (class 7, one bad entry costs only itself), through the real server: after the first
// message's result, the person reverts in another client and the controller sends the second message. The second
// period re-reads the first turn. Cells:
// - control, nothing reverted: the first turn did not grow, and the second result reports 0.01;
// - the first prompt was reverted (a committed revert at it): its read is refused, it adds nothing, and the run goes on;
// - the first prompt's response was reverted (a committed revert at the response): its figure drops to 0, which adds
//   nothing rather than taking the 0.02 off the second result.
// In each, the third message gets 1 - 0.02 - 0.01 = 0.97: the budget never gets back what was spent. Mutations: fail on
// any refused read (the prompt cell stops the run); let a figure that shrank subtract (the response cell reports -0.01
// and the third message gets 0.99).
for (const cell of ["control, nothing reverted", "the prompt was reverted", "its response was reverted"] as const)
  it.live(
    `a turn a revert changed after its result costs only itself: ${cell}`,
    () =>
      Effect.gen(function* () {
        const s = yield* turnBound(() => [
          TestLLM.textWithUsage("answer one", "text_one", 4_000),
          TestLLM.textWithUsage("answer two", "text_two", 2_000),
        ])
        yield* until(Effect.sync(s.connected))
        const one = SessionMessage.ID.create()
        const two = SessionMessage.ID.create()
        const three = SessionMessage.ID.create()
        s.send({ text: "one", id: one })
        yield* until(Effect.sync(() => s.results().length >= 1))
        const [reply] = yield* s.rows("assistant")
        if (cell !== "control, nothing reverted") {
          const to = cell === "the prompt was reverted" ? one : reply!.id
          expect(yield* s.post("/revert/stage", { messageID: to, files: false })).toBe(200)
          expect(yield* s.post("/revert/commit")).toBe(204)
          expect((yield* s.rows("user")).map((row) => row.id)).toEqual(cell === "the prompt was reverted" ? [] : [one])
          expect(yield* s.rows("assistant")).toEqual([])
        }
        s.send({ text: "two", id: two })
        yield* until(Effect.sync(() => s.results().length >= 2))
        s.send({ text: "three", id: three })
        yield* until(Effect.sync(() => s.results().length >= 3))
        expect(yield* s.finish).toBe(0)

        const results = s.results()
        expect(results[0]).toMatchObject({ is_error: false, steps: 1 })
        expect(results[0]!.cost).toBeCloseTo(0.02, 10)
        expect(results[1]).toMatchObject({ is_error: false, steps: 1, result: "answer two" })
        expect(results[1]!.cost).toBeCloseTo(0.01, 10)
        const admitted = (yield* s.rows("user")).find((row) => row.id === three)!.data
        expect("turn" in admitted ? admitted.turn?.maxCost : undefined).toBeCloseTo(0.97, 10)
      }),
    CLI_STALL_LIMIT,
  )

// Coordinator decision of 12 Dec after the gate on 904ad3f6 (the resync walk's delivery check): a runner's notice has no
// delivery and no delivery event, so the live stream opens no period for it, and neither does a reconnect that finds it
// in the gap. After the first result the event stream drops; another client's prompt runs a turn whose first response
// stops at the output limit, so the runner records its output-limit notice and the reply continues; the stream comes
// back after that turn ended. Mutation: drop the delivery check (the resync opens a period at the notice and writes a
// second result before the second message is sent).
it.live(
  "a runner's notice in a reconnect gap opens no period",
  () =>
    Effect.gen(function* () {
      const cut = (text: string, id: string) =>
        TestLLM.complete(
          { reason: { normalized: "length" } },
          LLMEvent.textStart({ id }),
          LLMEvent.textDelta({ id, text }),
          LLMEvent.textEnd({ id }),
        )
      const s = yield* turnBound(() => [
        TestLLM.textWithUsage("answer one", "text_one", 4_000),
        cut("another client's reply, cut", "text_cut"),
        TestLLM.text("and continued", "text_continued"),
        TestLLM.textWithUsage("answer two", "text_two", 2_000),
      ])
      yield* until(Effect.sync(s.connected))
      const one = SessionMessage.ID.create()
      const two = SessionMessage.ID.create()
      const released = Promise.withResolvers<void>()
      s.send({ text: "one", id: one })
      yield* until(Effect.sync(() => s.results().length >= 1))
      s.proxy.reconnect = released.promise
      s.proxy.cut()
      expect(yield* s.post("/prompt", { text: "Another client's prompt" })).toBe(200)
      yield* until(s.rows("idle").pipe(Effect.map((idle) => idle.length >= 2)))
      // The gap holds the runner's notice, recorded with no delivery.
      const notices = (yield* s.rows("synthetic")).filter((row) => row.data.metadata?.notice !== undefined)
      expect(notices.length).toBeGreaterThan(0)
      expect(notices.map((row) => ("delivery" in row.data ? row.data.delivery : undefined))).toEqual(
        notices.map(() => undefined),
      )
      released.resolve()
      yield* until(Effect.sync(s.reconnected))
      expect(s.results()).toHaveLength(1)
      s.send({ text: "two", id: two })
      yield* until(Effect.sync(() => s.results().length >= 2))
      expect(yield* s.finish).toBe(0)
      expect(s.results()[1]).toMatchObject({ is_error: false, result: "answer two" })
    }),
  CLI_STALL_LIMIT,
)

// Coordinator decision of 12 Dec after the gate on 904ad3f6, and spec §2a ("A run that a restart interrupts reports
// after the recovered busy period's terminal"): a server that stops while a stream-json period runs keeps the turn's
// claim, and the next start continues the turn with its restart notice (no delivery) and ends it. Two real server
// processes over one database; a proxy stands between the driver and whichever is up, and holds the driver's reconnect
// until the second is. The first server's event stream ends at its stop, and the driver's period stays open across the
// reconnect: it writes the period's one result after the continued turn ended, with the whole turn's figures from the
// second server's route. (A live `session.execution.interrupted` with reason shutdown still ends the period, since a
// declined tool call's interruption carries that reason: `run/stream.test.ts`, "a permission_reply of reject …".)
it.live(
  "a server restart in a period reports once, after the continued turn: two real server processes",
  () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(async () =>
        fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "orbit-restart-period-")),
      )
      yield* Effect.addFinalizer(() => Effect.promise(() => removeTree(root)))
      const project = path.join(root, "project")
      yield* Effect.promise(() => fs.mkdir(project, { recursive: true }))
      yield* Effect.promise(() => Bun.$`git init -q`.cwd(project).quiet())
      const server = yield* restartableSession(root, project)
      // The first process streams the start of a reply and stops before the reply ends.
      const first = yield* server.boot([
        TestLLM.hangAfter(
          LLMEvent.stepStart({ index: 0 }),
          LLMEvent.textStart({ id: "text_cut" }),
          LLMEvent.textDelta({ id: "text_cut", text: "Half of" }),
        ),
      ])
      const session = yield* first.create("Restarted run")
      const proxy = {
        live: first.handler,
        ready: Promise.resolve(),
        subscriptions: 0,
        // What the driver's event stream carried, as text.
        seen: "",
        cut: () => {},
      }
      const served = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        async fetch(request) {
          const url = new URL(request.url)
          if (url.pathname === "/api/event") proxy.subscriptions += 1
          await proxy.ready
          const upstream = await proxy.live(new Request(`http://orbit.local${url.pathname}${url.search}`, request))
          if (url.pathname !== "/api/event") return upstream
          const reader = upstream.body!.getReader()
          const decoder = new TextDecoder()
          const ended = Promise.withResolvers<void>()
          proxy.cut = () => ended.resolve()
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                const next = await Promise.race([
                  reader.read().catch(() => ({ done: true as const, value: undefined })),
                  ended.promise.then(() => ({ done: true as const, value: undefined })),
                ])
                if (next.done) return controller.close()
                proxy.seen += decoder.decode(next.value, { stream: true })
                controller.enqueue(next.value)
              },
              cancel: () => reader.cancel(),
            }),
            { status: upstream.status, headers: upstream.headers },
          )
        },
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => served.stop(true)))
      const lines: Array<Record<string, any>> = []
      const typed: string[] = []
      const input = { closed: false }
      const run = runStream({
        client: Orbit.make({ baseUrl: served.url.toString().replace(/\/$/, "") }),
        sessionID: session.id,
        location: { directory: project },
        thinking: false,
        attached: true,
        envelope: { cwd: project, version: "test" },
        stdin: {
          async *[Symbol.asyncIterator]() {
            while (true) {
              while (typed.length > 0) yield new TextEncoder().encode(typed.shift() ?? "")
              if (input.closed) return
              await Bun.sleep(20)
            }
          },
        },
        resolveFile: async () => ({ url: "data:text/plain;base64,", filename: "a", mime: "text/plain" }),
        write: (line) => lines.push(JSON.parse(line)),
        reconnect: { baseMs: 10, capMs: 20, giveUpMs: CLI_STALL_LIMIT },
      })
      const results = () => lines.filter((line) => line.type === "result")
      yield* until(Effect.sync(() => proxy.subscriptions >= 1))
      const one = SessionMessage.ID.create()
      typed.push(JSON.stringify({ type: "user", text: "one", id: one }) + "\n")
      yield* until(first.stepRequests.pipe(Effect.map((requests) => requests.length >= 1)))
      yield* until(Effect.sync(() => proxy.seen.includes('"session.text.delta"')))

      // The first process stops. Until the second is up, the proxy holds every request, as a restarting server leaves
      // its port unanswered.
      const up = Promise.withResolvers<void>()
      proxy.ready = up.promise
      yield* first.stop
      proxy.cut()
      // The driver handles every event of a stream before it notices the stream ended and subscribes again.
      yield* until(Effect.sync(() => proxy.subscriptions >= 2))
      expect(results()).toEqual([])

      const second = yield* server.boot([TestLLM.textWithUsage("recovered answer", "text_recovered", 2_000)])
      yield* Effect.addFinalizer(() => second.stop)
      proxy.live = second.handler
      up.resolve()
      yield* second.recover
      yield* until(second.rows(session.id, "idle").pipe(Effect.map((idle) => idle.length >= 1)))
      yield* until(Effect.sync(() => results().length >= 1))
      input.closed = true
      expect(yield* Effect.promise(() => run)).toBe(0)

      // The continued turn told the model the server restarted, with a notice that has no delivery.
      const notices = (yield* second.rows(session.id, "synthetic")).filter(
        (row) => row.data.metadata?.notice === "restart",
      )
      expect(notices).toHaveLength(1)
      expect("delivery" in notices[0]!.data ? notices[0]!.data.delivery : undefined).toBeUndefined()
      const usage = yield* Effect.promise(() =>
        second
          .handler(new Request(`http://orbit.local/api/session/${session.id}/turn/usage?message=${one}`))
          .then((response) => response.json() as Promise<{ data: { steps: number; cost: number } }>),
      )
      expect(results()).toHaveLength(1)
      expect(results()[0]).toMatchObject({ is_error: false, subtype: "success", steps: usage.data.steps })
      expect(results()[0]!.result).toContain("recovered answer")
      expect(results()[0]!.cost).toBeCloseTo(usage.data.cost, 10)
      expect(usage.data.cost).toBeGreaterThan(0)
    }),
  CLI_STALL_LIMIT,
)
