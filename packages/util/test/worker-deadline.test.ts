// sweep-m6-b-runner-3 T4 (rows R14 and R15, class 7): `WorkerDeadline.run(entry, message, options)` runs one Worker and
// yields its reply once `options.decode` accepts it, or fails with a typed error: `Exited` when the Worker ends or fails
// before it replies, `Malformed` when its reply does not decode, `Timeout` when no reply comes within
// `options.deadline` milliseconds. A message equal to the string "started" is not the reply: it calls
// `options.onStarted`. Its release always terminates the Worker, and `options.onTerminated` is called once the Worker
// has stopped (its `close` event). Each fixture Worker under fixture/worker-deadline reads nothing it is sent, and the
// ones that answer stay alive, so only the release can stop them; answer.ts is the control.
//
// Mutations: map Exited and Malformed to success (the exit, throw and malformed rows succeed); drop terminate() from the
// release (the malformed, control and endless Workers never close, and their `terminated` never resolves).
import { expect, jest, test } from "bun:test"
import path from "node:path"
import { Effect, Exit, Option, Schema } from "effect"

// The helper is this unit's to add, so it is read by name until it exists, and the tree type-checks before it does.
const specifier = "@orbit/util/worker-deadline"
const helper: Record<string, unknown> = await import(specifier).then(
  (module: Record<string, unknown>) => ({ ...module }),
  () => ({}),
)

interface Options {
  readonly deadline: number
  readonly decode: (reply: unknown) => Option.Option<unknown>
  readonly onStarted?: () => void
  readonly onTerminated?: () => void
}
type Run = (entry: string | URL, message: unknown, options: Options) => Effect.Effect<unknown, unknown>

const Reply = Schema.Struct({ failures: Schema.Array(Schema.Unknown) })
const fixture = (name: string) => path.join(import.meta.dir, "fixture", "worker-deadline", `${name}.ts`)

/** Runs one fixture Worker through the helper, with what its hooks heard. */
async function check(name: string, deadline = 10_000) {
  expect(typeof helper.run).toBe("function")
  const run = helper.run as Run
  const heard = { started: 0 }
  const terminated = Promise.withResolvers<"terminated">()
  const exit = await Effect.runPromiseExit(
    run(
      fixture(name),
      { schema: { type: "object" }, input: {} },
      {
        deadline,
        decode: Schema.decodeUnknownOption(Reply),
        onStarted: () => heard.started++,
        onTerminated: () => terminated.resolve("terminated"),
      },
    ),
  )
  // The release has run once the Effect has ended; a Worker it stopped closes soon after.
  const stopped = await Promise.race([terminated.promise, Bun.sleep(5_000).then(() => "still running" as const)])
  return { exit, started: heard.started, stopped }
}

/** Whether the run failed with the helper's error class `name`. */
const failedWith = (exit: Exit.Exit<unknown, unknown>, name: "Exited" | "Malformed" | "Timeout") => {
  const error = Exit.findErrorOption(exit)
  const type = helper[name]
  return Option.isSome(error) && typeof type === "function" && error.value instanceof type
}

test("fails as Exited or Malformed when the Worker exits or answers wrongly", async () => {
  // The control: a reply that decodes is the result, after the start notice, and the Worker is stopped all the same.
  const answer = await check("answer")
  expect({ reply: Exit.getSuccess(answer.exit), started: answer.started, stopped: answer.stopped }).toEqual({
    reply: Option.some({ failures: [] }),
    started: 1,
    stopped: "terminated",
  })

  // R14: a Worker that ends before it replies, and one that fails, are Exited.
  for (const name of ["exit", "throw"]) {
    const ended = await check(name)
    expect({ name, exited: failedWith(ended.exit, "Exited"), stopped: ended.stopped }).toEqual({
      name,
      exited: true,
      stopped: "terminated",
    })
  }

  // R15: a reply that does not decode is Malformed, and the Worker that sent it, still alive, is stopped.
  const malformed = await check("malformed")
  expect({ malformed: failedWith(malformed.exit, "Malformed"), stopped: malformed.stopped }).toEqual({
    malformed: true,
    stopped: "terminated",
  })
}, 60_000)

test("fails as Timeout when no reply comes within the deadline, and stops the Worker that is still running", async () => {
  const endless = await check("endless", 300)
  expect({
    timeout: failedWith(endless.exit, "Timeout"),
    started: endless.started,
    stopped: endless.stopped,
  }).toEqual({ timeout: true, started: 1, stopped: "terminated" })
}, 60_000)

// A Worker that fails is Exited with what it failed with, so the one warning about the check can name it. Mutation: no
// listener for the error (the close that follows gives only "ended").
test("says why a Worker that failed has exited", async () => {
  const failed = await check("throw")
  const error = Exit.findErrorOption(failed.exit)
  expect(Option.isSome(error) && error.value instanceof Error && error.value.message).toContain(
    "the worker failed before it answered",
  )
}, 60_000)

// The deadline also bounds the start: a Worker that never says it has started is stopped all the same. Mutation: start
// the clock only on "started" (the wait never ends).
test("fails as Timeout when the Worker never says it has started", async () => {
  const silent = await check("silent", 300)
  expect({ timeout: failedWith(silent.exit, "Timeout"), started: silent.started, stopped: silent.stopped }).toEqual({
    timeout: true,
    started: 0,
    stopped: "terminated",
  })
}, 60_000)

// The deadline starts again at "started", so a slow start is not charged to the work: a start that takes 60% of the
// deadline and a check that takes 60% more both pass, though together they take longer than one deadline. The clock is
// moved by hand and the Worker waits on a shared gate for each step, so no wait depends on real time. Mutation: keep the
// first clock running after "started" (the run fails as Timeout).
test("starts the deadline again once the Worker says it has started", async () => {
  expect(typeof helper.run).toBe("function")
  const run = helper.run as Run
  const deadline = 1_000
  const gate = new Int32Array(new SharedArrayBuffer(8))
  const started = Promise.withResolvers<void>()
  const open = (slot: number) => {
    Atomics.store(gate, slot, 1)
    Atomics.notify(gate, slot)
  }
  jest.useFakeTimers()
  const exit = await (async () => {
    const result = Effect.runPromiseExit(
      run(
        fixture("gated"),
        { gate },
        { deadline, decode: Schema.decodeUnknownOption(Reply), onStarted: started.resolve },
      ),
    )
    jest.advanceTimersByTime(deadline * 0.6)
    open(0)
    await started.promise
    jest.advanceTimersByTime(deadline * 0.6)
    open(1)
    return result
  })().finally(() => jest.useRealTimers())

  expect(Exit.getSuccess(exit)).toEqual(Option.some({ failures: [] }))
}, 60_000)
