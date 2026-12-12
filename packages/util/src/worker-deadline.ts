export * as WorkerDeadline from "./worker-deadline.js"

import { Data, Effect, Option } from "effect"

/** No reply came within the deadline. */
export class Timeout extends Data.TaggedError("WorkerDeadline.Timeout")<{ readonly deadline: number }> {}

/** The Worker ended, or failed, before it replied. */
export class Exited extends Data.TaggedError("WorkerDeadline.Exited")<{ readonly message: string }> {}

/** The Worker's reply did not decode. */
export class Malformed extends Data.TaggedError("WorkerDeadline.Malformed")<{ readonly message: string }> {}

/** The host has no Worker of any kind to start (workerd). */
export class Unavailable extends Data.TaggedError("WorkerDeadline.Unavailable")<{}> {}

/** What a started Worker tells its host: each message, a failure, and that it has stopped. */
export interface Events {
  readonly message: (data: unknown) => void
  readonly error: (message: string) => void
  readonly close: () => void
}

/** A Worker the host started: what it is sent, and how it is stopped. */
export interface Started {
  readonly post: (message: unknown) => void
  readonly terminate: () => void
}

/** Starts a Worker from `entry` and tells `events` what it does. */
export type Host = (entry: string | URL, events: Events) => Started

/** The web's Worker, which Bun, Deno and browsers have. */
export const web: Host = (entry, events) => {
  const worker = new Worker(entry)
  worker.addEventListener("message", (event) => events.message(event.data))
  worker.addEventListener("error", (event) => events.error(event.message))
  worker.addEventListener("close", () => events.close())
  return { post: (message) => worker.postMessage(message), terminate: () => worker.terminate() }
}

/**
 * The Worker this host can start: the web's where it has one (Bun), Node's `worker_threads` where it has that instead
 * (Node, which has no web Worker), and none elsewhere (workerd).
 */
export function host(): Host | undefined {
  if (typeof Worker === "function") return web
  return threads()
}

/** Node's `worker_threads`, where the host has it. */
export function threads(): Host | undefined {
  if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") return undefined
  const threads = process.getBuiltinModule("node:worker_threads")
  return (entry, events) => {
    const worker = new threads.Worker(entry)
    worker.on("message", (data: unknown) => events.message(data))
    worker.on("error", (error: Error) => events.error(error.message))
    worker.on("exit", () => events.close())
    return { post: (message) => worker.postMessage(message), terminate: () => void worker.terminate() }
  }
}

export interface Options<A> {
  /**
   * Milliseconds the Worker may take to post "started", and then again to post its reply, so a slow start is not charged
   * to the work it was started for.
   */
  readonly deadline: number
  /** The reply, or none when the Worker's message is not one. */
  readonly decode: (reply: unknown) => Option.Option<A>
  /** Called when the Worker posts the string "started", which is never the reply. */
  readonly onStarted?: () => void
  /** Called once the Worker has stopped, whether it ended by itself or was terminated. */
  readonly onTerminated?: () => void
  /** The Worker to start; the one `host()` finds by default. */
  readonly host?: Host
}

/**
 * Starts one Worker from `entry` on `options.host` or the host's own (`host()`), posts it `message` and yields the first
 * reply that decodes. Every other outcome is a typed failure: `Exited` when the Worker ends or fails first, `Malformed`
 * when its reply does not decode, `Timeout` when a deadline passes, and `Unavailable` when the host has no Worker to
 * start. The Worker is terminated however the wait ends, an interrupt included, so no work outlives it.
 */
export const run = <A>(entry: string | URL, message: unknown, options: Options<A>) =>
  Effect.gen(function* () {
    const start = options.host ?? host()
    if (!start) return yield* new Unavailable()
    const worker: { started?: Started } = {}
    return yield* Effect.callback<A, Timeout | Exited | Malformed>((resume) => {
      const late = () => resume(Effect.fail(new Timeout({ deadline: options.deadline })))
      const timer = { current: setTimeout(late, options.deadline) }
      const settle = (effect: Effect.Effect<A, Exited | Malformed>) => {
        clearTimeout(timer.current)
        resume(effect)
      }
      worker.started = start(entry, {
        message: (data) => {
          if (data !== "started") {
            const reply = options.decode(data)
            return settle(
              Option.isSome(reply)
                ? Effect.succeed(reply.value)
                : Effect.fail(new Malformed({ message: "the reply of the Worker does not decode" })),
            )
          }
          clearTimeout(timer.current)
          timer.current = setTimeout(late, options.deadline)
          options.onStarted?.()
        },
        error: (text) => settle(Effect.fail(new Exited({ message: text }))),
        close: () => {
          options.onTerminated?.()
          settle(Effect.fail(new Exited({ message: "the Worker ended before it replied" })))
        },
      })
      worker.started.post(message)
      return Effect.sync(() => clearTimeout(timer.current))
    }).pipe(Effect.ensuring(Effect.sync(() => worker.started?.terminate())))
  })
