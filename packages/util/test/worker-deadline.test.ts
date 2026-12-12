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
import { Effect, Exit, Fiber, Option, Schema } from "effect"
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
  async function check(name: string, deadline = 10_000, message: unknown = { schema: { type: "object" }, input: {} }) {
    const heard = { started: 0 }
    const terminated = Promise.withResolvers<"terminated">()
    const exit = await Effect.runPromiseExit(
      WorkerDeadline.run(fixture(name), message, {
        deadline,
        decode: Schema.decodeUnknownOption(Reply),
        onStarted: () => heard.started++,
        onTerminated: () => terminated.resolve("terminated"),
        host,
      }),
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

  // A message the Worker cannot be sent (one that does not clone) is Exited, a typed failure and not a throw out of
  // `run`, and the Worker that was started for it, which would answer and stay alive, is stopped all the same. Mutations:
  // send it bare (the run dies with DataCloneError), or fail the send as Unavailable.
  test("fails as Exited when the Worker cannot be sent its message, and stops it", async () => {
    const unsent = await check("answer", 10_000, { send: () => "a function does not clone" })
    expect({ exited: failedWith(unsent.exit, WorkerDeadline.Exited), stopped: unsent.stopped }).toEqual({
      exited: true,
      stopped: "terminated",
    })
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

// No deadline clock outlives the wait, whether a reply ended it or an interrupt did: a clock left behind would hold the
// process open for up to the whole deadline after the check is over. The clock is faked so its timers can be counted.
// Mutations: keep the clock when the reply settles the run (the "replied" count is 1); keep it when the wait is
// interrupted (the "interrupted" count is 1).
test("leaves no deadline clock behind once the Worker has replied or the wait is interrupted", async () => {
  jest.useFakeTimers()
  const counts = await (async () => {
    const replied = await Effect.runPromiseExit(
      WorkerDeadline.run(fixture("answer"), {}, { deadline: 10_000, decode: Schema.decodeUnknownOption(Reply) }),
    )
    const afterReply = jest.getTimerCount()
    const started = Promise.withResolvers<void>()
    const fiber = Effect.runFork(
      WorkerDeadline.run(
        fixture("endless"),
        {},
        { deadline: 10_000, decode: Schema.decodeUnknownOption(Reply), onStarted: started.resolve },
      ),
    )
    await started.promise
    const interrupted = await Effect.runPromiseExit(Fiber.interrupt(fiber))
    return {
      replied: Exit.isSuccess(replied) && afterReply,
      interrupted: Exit.isSuccess(interrupted) && jest.getTimerCount(),
    }
  })().finally(() => jest.useRealTimers())

  expect(counts).toEqual({ replied: 0, interrupted: 0 })
}, 60_000)

// Which Worker the host starts (class 7, a result for every host): the web's where there is one, Node's worker_threads
// where there is only that, and none, as a typed `Unavailable`, wherever no Worker can be constructed. Bun has both, so
// each row takes away or replaces the globals of the host it stands for; that is the only way to be that host here. A
// host whose module lookup gives nothing, throws, or gives a module without a Worker is offered no host, so the default
// `available()` of SessionOutput says false for it too (session-output.test.ts). A host whose Worker cannot be
// constructed is offered one, which only a start can tell, and that start fails as `Unavailable` with why, never as a
// throw out of `run`. Mutations: refuse where only worker_threads exists (the Node row gets none); return the module
// whatever it holds (the "gives nothing" and "no Worker" rows die with a TypeError); look the module up without the
// guard (the "throws" row dies); start the Worker bare (both "cannot be constructed" rows die).
const NONE = "unavailable: this host has no Worker to start"
/** The Worker constructor of a host that has the name and nothing behind it. */
const notImplemented = class {
  constructor() {
    throw new Error("Worker is not implemented")
  }
}
const remove = (target: object, key: string) =>
  // oxlint-disable-next-line no-restricted-globals -- A row removes the global of a host that lacks it.
  Reflect.deleteProperty(target, key)
/** A host without the web's Worker whose module lookup is `found`. */
const lookup = (found: () => unknown) => {
  remove(globalThis, "Worker")
  process.getBuiltinModule = found as typeof process.getBuiltinModule
}
const shapes = [
  ["Bun", () => true, "web", "accepted"],
  ["Node", () => remove(globalThis, "Worker"), "threads", "accepted"],
  ["workerd", () => remove(globalThis, "Worker") && remove(process, "getBuiltinModule"), "none", NONE],
  ["a host with no process", () => remove(globalThis, "Worker") && remove(globalThis, "process"), "none", NONE],
  ["a host whose module lookup gives no worker_threads", () => lookup(() => undefined), "none", NONE],
  [
    "a host whose module lookup throws",
    () =>
      lookup(() => {
        throw new Error("no such module")
      }),
    "none",
    NONE,
  ],
  ["a host whose worker_threads has no Worker", () => lookup(() => ({})), "none", NONE],
  [
    "a host whose worker_threads Worker cannot be constructed",
    () => lookup(() => ({ Worker: notImplemented })),
    "threads",
    "unavailable: Worker is not implemented",
  ],
  [
    "a host whose web Worker cannot be constructed",
    () => (globalThis.Worker = notImplemented as unknown as typeof Worker),
    "web",
    "unavailable: Worker is not implemented",
  ],
] as const
test.each(shapes)(
  "picks the Worker of a host like %s",
  async (_, install, picked, outcome) => {
    const worker = globalThis.Worker
    const node = globalThis.process
    const builtin = process.getBuiltinModule
    install()
    try {
      const host = WorkerDeadline.host()
      const exit = await Effect.runPromiseExit(
        WorkerDeadline.run(fixture("answer"), {}, { deadline: 10_000, decode: Schema.decodeUnknownOption(Reply) }),
      )
      const error = Exit.findErrorOption(exit)
      expect({
        picked: host === undefined ? "none" : host === WorkerDeadline.web ? "web" : "threads",
        outcome: Exit.isSuccess(exit)
          ? "accepted"
          : Option.isSome(error) && error.value instanceof WorkerDeadline.Unavailable
            ? `unavailable: ${error.value.message}`
            : exit,
      }).toEqual({ picked, outcome })
    } finally {
      globalThis.process = node
      globalThis.Worker = worker
      process.getBuiltinModule = builtin
    }
  },
  60_000,
)
