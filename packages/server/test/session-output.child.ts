// Run by session-output.test.ts in a child `bun test`, which the parent kills at its deadline: each row hands in an answer
// whose check never ends inline (a 40-level `anyOf` chain, or a backtracking pattern), so a check left on the event loop
// would block this process and every timer in it. Each row waits for the Worker's own `started` message, or for the
// Session to go idle, before it acts or reads: no row sleeps, so the moment it is about (mid-check) is hit every time.
import { expect } from "bun:test"
import { SessionOutput } from "@orbit/core/session/output"
import { Effect } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { anyOfChain, backtracking, backtrackingAnswer, checkServer, handIns, type Message, seam } from "./fixture/output-check"

// A row's own limit stays under the parent's deadline, so a wait that only holds a fiber fails here with this report.
const LIMIT = SERVER_STALL_LIMIT - 20_000
// The deadline a row gives a check it settles another way (an interrupt): no row reaches it.
const UNREACHED = 600_000
const LATE = "The structured output check did not finish in time, so the answer was rejected"
const TIMED_OUT = SessionOutput.rejection([
  { pointer: "", reason: "could not be checked against the schema within 10 seconds" },
])

/**
 * The messages of the prompt whose text is `text`: its user message and the replies that follow it, up to the next user
 * message or the end of the busy period, each as its type and text.
 */
const answered = (messages: readonly Message[], text: string) => {
  const start = messages.findIndex((message) => message.type === "user" && message.text === text)
  if (start < 0) return []
  const end = messages.findIndex(
    (message, index) => index > start && (message.type === "user" || message.type === "idle"),
  )
  return messages.slice(start, end < 0 ? undefined : end).map((message) => ({
    type: message.type,
    text: message.text,
    content: message.content?.map((part) => (part.type === "text" ? part.text : part.type)),
  }))
}

// T3 (R5, R6, class 7): the check of a costly schema that passes its deadline (50 ms here, 10 s in the product) is
// stopped, and the hand-in is rejected with the deadline's reason, one warning naming the Session, and its Worker
// terminated. The rejection is an attempt: R5's model is asked again (its next request carries the rejection), and its
// second rejection spends the second attempt; R6's only attempt is spent by the first, and nothing more is asked.
it.live(
  "rejects a hand-in whose check passes the deadline and terminates the Worker",
  () =>
    Effect.gen(function* () {
      expect(seam).toBeDefined()
      for (const row of [
        { name: "R5", schema: anyOfChain(40), answers: [{}, {}], attempts: 2 },
        { name: "R6", schema: backtracking, answers: [backtrackingAnswer], attempts: 1 },
      ]) {
        const root = (yield* tmpdirScoped("orbit-session-output-")).path
        const marker = `OUTPUT-CHECK-${row.name}`
        const server = yield* checkServer({
          root,
          // The regular expression engine gives up on `^(a+)+$` after a fixed amount of work, which a fast runner spends
          // in under 300 ms; the deadline stays far under that, or the check ends first and the row sees a plain mismatch.
          deadline: 50,
          scripts: {
            [marker]: row.answers.map((answer, index) => TestLLM.tool(`late-${index}`, SessionOutput.NAME, answer)),
          },
        })
        const id = yield* Effect.promise(() => server.create())
        const admitted = yield* Effect.promise(() =>
          server.prompt(id, {
            text: `${marker} answer`,
            turn: { output: { schema: row.schema, attempts: row.attempts } },
          }),
        )
        expect(admitted.status).toBe(200)
        yield* Effect.promise(() => server.idle(id))
        // Every Worker that was started was stopped (a Worker left running keeps this wait from ending).
        yield* Effect.promise(() => Promise.all(row.answers.map((_, index) => server.terminated(index))))

        const messages = yield* Effect.promise(() => server.messages(id))
        const steps = yield* Effect.promise(() => server.steps(marker))
        expect({
          row: row.name,
          handIns: handIns(messages, SessionOutput.NAME),
          workers: server.workers(),
          warnings: server
            .warnings()
            .filter((line) => line.message.includes(LATE))
            .map((line) => line.annotations.includes(id)),
          // The model is asked once for each attempt, each time after the rejection before it, and never again.
          steps: steps.map((step, index) => index === 0 || step.includes(JSON.stringify(TIMED_OUT).slice(1, -1))),
          // The turn fails once its attempts are spent: the last rejection is the last thing it did.
          ended: messages.at(-1),
        }).toEqual({
          row: row.name,
          handIns: row.answers.map(() => ({ status: "error", error: SessionOutput.REJECTED, message: TIMED_OUT })),
          workers: row.answers.length,
          warnings: row.answers.map(() => true),
          steps: row.answers.map(() => true),
          ended: expect.objectContaining({ type: "idle", outcome: "failed" }),
        })
      }
    }),
  LIMIT,
)

// T5 (R8): while session A's hand-in is being checked in its Worker, session B's one-step prompt is answered: B is idle
// before A's check has settled. A's check is then settled by an interrupt. Control: B's prompt on a server of its own,
// with nothing else running, gives the same messages.
it.live(
  "serves another session while one hand-in is being checked",
  () =>
    Effect.gen(function* () {
      expect(seam).toBeDefined()
      const scripts = () => ({
        "OUTPUT-CHECK-A": [TestLLM.tool("endless", SessionOutput.NAME, {})],
        "OUTPUT-CHECK-B": [TestLLM.text("B is answered", "b-text")],
      })
      const server = yield* checkServer({
        root: (yield* tmpdirScoped("orbit-session-output-")).path,
        deadline: UNREACHED,
        scripts: scripts(),
      })
      const a = yield* Effect.promise(() => server.create())
      const b = yield* Effect.promise(() => server.create())
      const settled = { a: false }
      void server.terminated(0).then(() => (settled.a = true))

      yield* Effect.promise(() =>
        server.prompt(a, { text: "OUTPUT-CHECK-A answer", turn: { output: { schema: anyOfChain(40), attempts: 1 } } }),
      )
      yield* Effect.promise(() => server.started(0))
      yield* Effect.promise(() => server.prompt(b, { text: "OUTPUT-CHECK-B question" }))
      yield* Effect.promise(() => server.idle(b))
      const during = { settled: settled.a, workers: server.workers() }
      const together = answered(yield* Effect.promise(() => server.messages(b)), "OUTPUT-CHECK-B question")

      yield* Effect.promise(() => server.interrupt(a))
      yield* Effect.promise(() => server.terminated(0))
      yield* Effect.promise(() => server.idle(a))

      const alone = yield* checkServer({
        root: (yield* tmpdirScoped("orbit-session-output-")).path,
        deadline: UNREACHED,
        scripts: scripts(),
      })
      const control = yield* Effect.promise(() => alone.create())
      yield* Effect.promise(() => alone.prompt(control, { text: "OUTPUT-CHECK-B question" }))
      yield* Effect.promise(() => alone.idle(control))

      expect(during).toEqual({ settled: false, workers: 1 })
      expect(together.length).toBeGreaterThan(1)
      expect(together).toEqual(
        answered(yield* Effect.promise(() => alone.messages(control)), "OUTPUT-CHECK-B question"),
      )
    }),
  LIMIT,
)

// T7 (R9 to R11): an interrupt while the Worker is mid-check terminates it within a second, accepts no hand-in, and the
// Session goes idle (R9). A prompt queued behind the hand-in stays parked through the interrupt, as the interrupt route
// leaves queued prompts, and the next run delivers it first: it is answered as it is when the hand-in finishes (R10
// against the oracle R11, where the same hand-in is accepted and the queued prompt follows it).
it.live(
  "terminates the Worker when the hand-in is interrupted",
  () =>
    Effect.gen(function* () {
      expect(seam).toBeDefined()
      const queued = "OUTPUT-CHECK-QUEUED next"
      const run = (answer: unknown) =>
        Effect.gen(function* () {
          const server = yield* checkServer({
            root: (yield* tmpdirScoped("orbit-session-output-")).path,
            deadline: UNREACHED,
            scripts: {
              "OUTPUT-CHECK-HAND-IN": [TestLLM.tool("hand-in", SessionOutput.NAME, answer), TestLLM.stop()],
              "OUTPUT-CHECK-QUEUED": [TestLLM.text("The queued prompt is answered", "queued-text")],
              "OUTPUT-CHECK-FOLLOW-UP": [TestLLM.text("The follow-up is answered", "follow-up-text")],
            },
          })
          const id = yield* Effect.promise(() => server.create())
          yield* Effect.promise(() =>
            server.prompt(id, {
              text: "OUTPUT-CHECK-HAND-IN answer",
              turn: { output: { schema: anyOfChain(40), attempts: 1 } },
            }),
          )
          yield* Effect.promise(() => server.started(0))
          expect((yield* Effect.promise(() => server.prompt(id, { text: queued, delivery: "queue" }))).status).toBe(200)
          return { server, id }
        })

      // R9 and R10: `{}` never finishes its check; the interrupt ends it.
      const stopped = yield* run({})
      const at = performance.now()
      const interrupted = yield* Effect.promise(() => stopped.server.interrupt(stopped.id))
      yield* Effect.promise(() => stopped.server.terminated(0))
      const terminatedAfter = performance.now() - at
      yield* Effect.promise(() => stopped.server.idle(stopped.id))
      const afterInterrupt = {
        interrupted: interrupted.body as unknown,
        terminatedWithinASecond: terminatedAfter < 1_000,
        accepted: handIns(yield* Effect.promise(() => stopped.server.messages(stopped.id)), SessionOutput.NAME).filter(
          (handIn) => handIn.status === "completed",
        ),
        last: (yield* Effect.promise(() => stopped.server.messages(stopped.id))).at(-1)?.type,
        parked: (yield* Effect.promise(() => stopped.server.inbox(stopped.id))).length,
        asked: (yield* Effect.promise(() => stopped.server.steps("OUTPUT-CHECK-QUEUED"))).length,
      }
      expect(afterInterrupt).toEqual({
        interrupted: { interrupted: true },
        terminatedWithinASecond: true,
        accepted: [],
        last: "idle",
        parked: 1,
        asked: 0,
      })
      // The next run, started by a follow-up the person queues, delivers the parked prompt first.
      yield* Effect.promise(() =>
        stopped.server.prompt(stopped.id, { text: "OUTPUT-CHECK-FOLLOW-UP later", delivery: "queue" }),
      )
      yield* Effect.promise(() => stopped.server.idle(stopped.id))
      const resumed = yield* Effect.promise(() => stopped.server.messages(stopped.id))
      const order = resumed.flatMap((message) => (message.type === "user" ? [message.text] : []))

      // R11, the oracle: `{ done: true }` is accepted, and the queued prompt follows the hand-in.
      const finished = yield* run({ done: true })
      yield* Effect.promise(() => finished.server.idle(finished.id))
      const oracle = yield* Effect.promise(() => finished.server.messages(finished.id))
      expect(handIns(oracle, SessionOutput.NAME).map((handIn) => handIn.status)).toEqual(["completed"])

      expect(order).toEqual(["OUTPUT-CHECK-HAND-IN answer", queued, "OUTPUT-CHECK-FOLLOW-UP later"])
      expect(answered(resumed, queued).length).toBeGreaterThan(1)
      expect(answered(resumed, queued)).toEqual(answered(oracle, queued))
    }),
  LIMIT,
)
