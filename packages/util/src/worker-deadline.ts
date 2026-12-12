export * as WorkerDeadline from "./worker-deadline.js"

import { Data, Effect, Option } from "effect"

/** No reply came within the deadline. */
export class Timeout extends Data.TaggedError("WorkerDeadline.Timeout")<{ readonly deadline: number }> {}

/** The Worker ended, or failed, before it replied. */
export class Exited extends Data.TaggedError("WorkerDeadline.Exited")<{ readonly message: string }> {}

/** The Worker's reply did not decode. */
export class Malformed extends Data.TaggedError("WorkerDeadline.Malformed")<{ readonly message: string }> {}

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
}

/**
 * Starts one Worker from `entry`, posts it `message` and yields the first reply that decodes. Every other outcome is a
 * typed failure: `Exited` when the Worker ends or fails first, `Malformed` when its reply does not decode, `Timeout` when
 * a deadline passes. The Worker is terminated however the wait ends, an interrupt included, so no work outlives it.
 */
export const run = <A>(entry: string | URL, message: unknown, options: Options<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const worker = new Worker(entry)
      worker.addEventListener("close", () => options.onTerminated?.())
      return worker
    }),
    (worker) =>
      Effect.callback<A, Timeout | Exited | Malformed>((resume) => {
        const late = () => resume(Effect.fail(new Timeout({ deadline: options.deadline })))
        const timer = { current: setTimeout(late, options.deadline) }
        const settle = (effect: Effect.Effect<A, Exited | Malformed>) => {
          clearTimeout(timer.current)
          resume(effect)
        }
        worker.addEventListener("message", (event) => {
          if (event.data !== "started") {
            const reply = options.decode(event.data)
            return settle(
              Option.isSome(reply)
                ? Effect.succeed(reply.value)
                : Effect.fail(new Malformed({ message: "the reply of the Worker does not decode" })),
            )
          }
          clearTimeout(timer.current)
          timer.current = setTimeout(late, options.deadline)
          options.onStarted?.()
        })
        worker.addEventListener("error", (event) => settle(Effect.fail(new Exited({ message: event.message }))))
        worker.addEventListener("close", () =>
          settle(Effect.fail(new Exited({ message: "the Worker ended before it replied" }))),
        )
        worker.postMessage(message)
        return Effect.sync(() => clearTimeout(timer.current))
      }),
    (worker) => Effect.sync(() => worker.terminate()),
  )
