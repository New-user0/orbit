import { expect, test } from "bun:test"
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
    h.state.usage.set(id, { steps: 1, cost, tokens: 2 })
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
}, 30_000)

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
}, 30_000)

// clients-ux-26 part 3 (FU-M4-004, D4): the process budget counts what the server's turn usage counts, a subagent's
// spend included, and each result reports that figure. The root session's own response cost 0.3, which is all the
// events of the root show; the subagent it started spent 0.8 more, which only the turn usage route counts. So the
// second message finds the budget spent and is never admitted. Mutation: sum the root's own responses on the client.
test("the shared cost limit counts subagent spend", async () => {
  const h = harness({ turn: { maxCost: 1, maxSteps: 5 } })
  h.send({ type: "user", text: "one" })
  while (h.state.admitted.length === 0) await Bun.sleep(10)
  const id = h.state.admitted[0]
  h.state.usage.set(id, { steps: 1, cost: 1.1, tokens: 60 })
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
}, 30_000)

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
    tokens: 10,
    breakdown: { input: 4, output: 3, reasoning: 2, cache: { read: 50, write: 1 } },
  })
  h.state.messages = finished(id, "answer 0")
  h.emit(delivered(id))
  h.emit(succeeded)
  await h.until((line) => line.type === "result" && line.result === "answer 0")

  h.state.usage.set(id, {
    steps: 2,
    cost: 0.5,
    tokens: 16,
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
}, 30_000)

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
}, 30_000)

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
  h.state.usage.set(second, { steps: 1, cost: 0.25, tokens: 2 })
  h.state.messages = finished(second, "answer 1")
  h.emit(delivered(second))
  h.emit(succeeded)
  await h.settle()

  expect(h.state.usageReads).toEqual([{ sessionID, message: second }])
  const results = h.lines.filter((line) => line.type === "result")
  expect(results[0]).toMatchObject({ is_error: true, steps: 0, cost: 0 })
  expect(results[1]).toMatchObject({ is_error: false, steps: 1, cost: 0.25 })
}, 30_000)
