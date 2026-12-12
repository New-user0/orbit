// sweep-m6-b-runner-3 T4 (rows R14 and R15, class 7): `WorkerDeadline.run(entry, message, options)` runs one Worker and
// yields its reply once `options.decode` accepts it, or fails with a typed error: `Exited` when the Worker ends or fails
// before it replies, `Malformed` when its reply does not decode, `Timeout` when no reply comes within
// `options.deadline` milliseconds, `Unavailable` when the host has no Worker to start. A message equal to the string
// "started" is not the reply: it calls `options.onStarted`. Its release always terminates the Worker, and
// `options.onTerminated` is called once the Worker has stopped. Each fixture Worker under fixture/worker-deadline reads
// nothing it is sent, and the ones that answer stay alive, so only the release can stop them; answer.ts is the control.
//
// Every row runs on both hosts a Worker can be started on: the web's (Bun) and Node's `worker_threads`, which Bun has
// too, so the Node path is the one Node takes.
//
// Mutations: map Exited and Malformed to success (the exit, throw and malformed rows succeed); drop terminate() from the
// release (the malformed, control and endless Workers never close, and their `terminated` never resolves).
import { describe, expect, jest, test } from "bun:test"
import path from "node:path"
import { Effect, Exit, Option, Schema } from "effect"
import { WorkerDeadline } from "@orbit/util/worker-deadline"

const Reply = Schema.Struct({ failures: Schema.Array(Schema.Unknown) })
const fixture = (name: string) => path.join(import.meta.dir, "fixture", "worker-deadline", `${name}.ts`)

const hosts = [
  ["the web's Worker", WorkerDeadline.web],
  ["Node's worker_threads", WorkerDeadline.threads()],
] as const

/** Whether the run failed with the helper's error class `type`. */
const failedWith = (exit: Exit.Exit<unknown, unknown>, type: abstract new (...args: never[]) => unknown) => {
  const error = Exit.findErrorOption(exit)
  return Option.isSome(error) && error.value instanceof type
}

describe.each(hosts)("on %s", (_, host) => {
  /** Runs one fixture Worker through the helper, with what its hooks heard. */
  async function check(name: string, deadline = 10_000) {
    const heard = { started: 0 }
    const terminated = Promise.withResolvers<"terminated">()
    const exit = await Effect.runPromiseExit(
      WorkerDeadline.run(
        fixture(name),
        { schema: { type: "object" }, input: {} },
        {
          deadline,
          decode: Schema.decodeUnknownOption(Reply),
          onStarted: () => heard.started++,
          onTerminated: () => terminated.resolve("terminated"),
          host,
        },
      ),
    )
    // The release has run once the Effect has ended; a Worker it stopped closes soon after.
    const stopped = await Promise.race([terminated.promise, Bun.sleep(5_000).then(() => "still running" as const)])
    return { exit, started: heard.started, stopped }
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
      expect({ name, exited: failedWith(ended.exit, WorkerDeadline.Exited), stopped: ended.stopped }).toEqual({
        name,
        exited: true,
        stopped: "terminated",
      })
    }

    // R15: a reply that does not decode is Malformed, and the Worker that sent it, still alive, is stopped.
    const malformed = await check("malformed")
    expect({ malformed: failedWith(malformed.exit, WorkerDeadline.Malformed), stopped: malformed.stopped }).toEqual({
      malformed: true,
      stopped: "terminated",
    })
  }, 60_000)

  test("fails as Timeout when no reply comes within the deadline, and stops the Worker that is still running", async () => {
    const endless = await check("endless", 300)
    expect({
      timeout: failedWith(endless.exit, WorkerDeadline.Timeout),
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
    expect({
      timeout: failedWith(silent.exit, WorkerDeadline.Timeout),
      started: silent.started,
      stopped: silent.stopped,
    }).toEqual({ timeout: true, started: 0, stopped: "terminated" })
  }, 60_000)
})

// The deadline starts again at "started", so a slow start is not charged to the work: a start that takes 60% of the
// deadline and a check that takes 60% more both pass, though together they take longer than one deadline. The clock is
// moved by hand and the Worker waits on a shared gate for each step, so no wait depends on real time. Mutation: keep the
// first clock running after "started" (the run fails as Timeout).
test("starts the deadline again once the Worker says it has started", async () => {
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
      WorkerDeadline.run(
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

// Which Worker the host starts (class 7, a result for every host): the web's where there is one, Node's worker_threads
// where there is only that, and none, as a typed `Unavailable`, where there is neither. Bun has both, so the rows take
// away the globals that Node and workerd lack; that is the only way to be either host here. Mutations: refuse where only
// worker_threads exists (the Node row gets none), or start a Worker where none exists (the workerd row throws).
test.each([
  ["Bun", "", "web", "accepted"],
  ["Node", "Worker", "threads", "accepted"],
  ["workerd", "Worker getBuiltinModule", "none", "unavailable"],
] as const)("picks the Worker of a host like %s", async (_, missing, picked, outcome) => {
  const worker = globalThis.Worker
  const builtin = process.getBuiltinModule
  // oxlint-disable-next-line no-restricted-globals -- The row removes the globals that the host it stands for lacks.
  if (missing.includes("Worker")) Reflect.deleteProperty(globalThis, "Worker")
  // oxlint-disable-next-line no-restricted-globals -- As above, for the module lookup that workerd lacks.
  if (missing.includes("getBuiltinModule")) Reflect.deleteProperty(process, "getBuiltinModule")
  try {
    const host = WorkerDeadline.host()
    const exit = await Effect.runPromiseExit(
      WorkerDeadline.run(fixture("answer"), {}, { deadline: 10_000, decode: Schema.decodeUnknownOption(Reply) }),
    )
    expect({
      picked: host === undefined ? "none" : host === WorkerDeadline.web ? "web" : "threads",
      outcome: Exit.isSuccess(exit) ? "accepted" : failedWith(exit, WorkerDeadline.Unavailable) ? "unavailable" : exit,
    }).toEqual({ picked, outcome })
  } finally {
    globalThis.Worker = worker
    process.getBuiltinModule = builtin
  }
}, 60_000)
