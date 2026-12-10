import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { takeStartSlot } from "../fixture/start-gate"
import { APPROVAL_ROW_LIMIT, approvalRowTimes } from "./approval-harness"

// The rows of additional-directories.subprocess.test.ts start a real `orb acp`, and some `orb session import` and
// `export` too. Each row runs through `row` below, which takes its limit from what the row starts and stops the row's
// children at that limit, so a slow row fails with a named error and leaves nothing behind (acp-row.test.ts).

/** The slowest loaded time, in seconds, measured for what a row starts. */
export const measured = {
  // One `orb acp` and its turns: the slowest of 4,274 loaded Windows approval rows (approval-harness.ts).
  acp: approvalRowTimes.slowest,
  // Two plain `orb` starts, as `orb session import` and `export`: the slowest of 50 loaded runs
  // (session-import-refusal.test.ts).
  orbPair: 35.1,
}

/**
 * The limit of each kind of row: twice the measured time of what it starts, rounded up to 5 s. One `orb acp` takes the
 * approval rows' 120 s (above its 110 s); an `orb acp` with an import and an export takes 2 x (54.89 + 35.1) = 180 s.
 */
export const limits = { acp: APPROVAL_ROW_LIMIT, import: 180_000 } as const

// What a row may still take once its limit has passed: each `orb acp` gets 5 s to exit on the end of its input before it
// is killed, and the fixture's folder 30 s to be removed (`removeTree`'s deadline); 10 s more covers the rest.
export const CLEANUP = 45_000

/**
 * A row that ends by `limit`. The body gets a signal that aborts at the limit: `startAcp` kills its child then, every
 * request still waiting rejects, and the body unwinds through its `await using` before the runner's own timeout, which
 * is the limit plus `CLEANUP`. The row then fails naming its limit. Returns the test function and that timeout, to be
 * spread into `test`.
 */
export function row<A extends unknown[]>(limit: number, body: (signal: AbortSignal, ...args: A) => Promise<void>) {
  const run = async (...args: A) => {
    const abort = new AbortController()
    const ran = body(abort.signal, ...args)
    const deadline = Promise.withResolvers<"late">()
    const timer = setTimeout(() => deadline.resolve("late"), limit)
    const first = await Promise.race([ran.then(() => "done" as const), deadline.promise]).finally(() =>
      clearTimeout(timer),
    )
    if (first === "done") return
    abort.abort(new Error(`the row passed its limit of ${limit / 1000} s`))
    // The body's own failure after this is the abort's consequence, so it is only waited for.
    await Promise.race([ran.catch(() => undefined), Bun.sleep(CLEANUP)])
    throw new Error(`the row passed its limit of ${limit / 1000} s, and its children were stopped`)
  }
  return [run, limit + CLEANUP + 5_000] as const
}

type Answer = {
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message?: string; readonly data?: unknown }
}

/** The environment `createAcpFixture` gives its children, so every child of a row uses the same database and config. */
export const acpEnv = (root: string) => ({
  USERPROFILE: root,
  ORBIT_CONFIG: undefined,
  ORBIT_CONFIG_CONTENT: undefined,
  ORBIT_DISABLE_AUTOUPDATE: "true",
  ORBIT_MODELS_PATH: path.join(root, "models.json"),
})

/**
 * An `orb acp` child over `root` that, as an editor would, answers every `session/request_permission` with "reject" and
 * records it. It starts in a start slot, and not at all once `signal` has aborted; when `signal` aborts it is killed and
 * every request still waiting rejects. `command` replaces `orb acp`, and `requestLimit` the per-request 60 s, for the
 * rows that test this function.
 */
export async function startAcp(input: {
  readonly root: string
  readonly signal: AbortSignal
  readonly command?: readonly string[]
  readonly requestLimit?: number
}) {
  const release = await takeStartSlot()
  if (input.signal.aborted) {
    release()
    throw input.signal.reason
  }
  const child = Bun.spawn([...(input.command ?? [process.execPath, "run", "src/index.ts", "acp"])], {
    cwd: path.join(import.meta.dir, "../.."),
    env: isolatedEnv(input.root, acpEnv(input.root)),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const stop = () => child.kill("SIGKILL")
  input.signal.addEventListener("abort", stop, { once: true })
  const stderr = new Response(child.stderr).text()
  const asked: Array<{ readonly toolCall: { readonly title?: string } }> = []
  const pending = new Map<
    number,
    { readonly resolve: (message: Answer) => void; readonly reject: (error: Error) => void; readonly timer: Timer }
  >()
  const write = async (message: unknown) => {
    child.stdin.write(`${JSON.stringify(message)}\n`)
    await child.stdin.flush()
  }
  const reader = (async () => {
    const decoder = new TextDecoder()
    const state = { buffered: "" }
    for await (const chunk of child.stdout) {
      state.buffered += decoder.decode(chunk, { stream: true })
      while (state.buffered.includes("\n")) {
        const line = state.buffered.slice(0, state.buffered.indexOf("\n")).trim()
        state.buffered = state.buffered.slice(state.buffered.indexOf("\n") + 1)
        if (!line) continue
        const message = JSON.parse(line)
        if (message.method === "session/request_permission") {
          asked.push(message.params)
          await write({
            jsonrpc: "2.0",
            id: message.id,
            result: { outcome: { outcome: "selected", optionId: "reject" } },
          })
          continue
        }
        if (message.method && message.id !== undefined) {
          await write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } })
          continue
        }
        if (message.method === undefined && message.id !== undefined) pending.get(message.id)?.resolve(message)
      }
    }
  })()
    .catch(() => undefined)
    // No answer comes once the child's output has ended, so a request still waiting fails now, not at its own limit.
    .finally(() => {
      for (const [id, waiter] of pending) {
        clearTimeout(waiter.timer)
        pending.delete(id)
        waiter.reject(new Error(`ACP exited before it answered request ${id}`))
      }
    })
  const next = { id: 1 }
  const send = (method: string, params: unknown) =>
    new Promise<Answer>((resolve, reject) => {
      const id = next.id++
      // A request is bounded by the approval rows' per-request limit (approval-harness.ts `request`).
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timed out waiting for ${method}`))
      }, input.requestLimit ?? 60_000)
      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer)
          pending.delete(id)
          resolve(message)
        },
        reject,
        timer,
      })
      void write({ jsonrpc: "2.0", id, method, params }).catch(() => undefined)
    })
  const request = async <T = { readonly sessionId: string }>(method: string, params: unknown) => {
    const answer = await send(method, params)
    if (answer.error) throw new Error(`${method} failed: ${JSON.stringify(answer.error)}`)
    return answer.result as T
  }
  // A child that never answers its first request is not left running.
  await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "test", version: "0" },
  })
    .catch(async (error: unknown) => {
      stop()
      await child.exited
      throw error
    })
    .finally(release)
  return {
    /** Settles when the child has exited, however it ended. */
    exited: child.exited,
    send,
    request,
    /** The folder questions asked so far: an approval whose title names the external directory. */
    folderQuestions: () => asked.filter((item) => String(item.toolCall.title).includes("external directory")).length,
    async close() {
      input.signal.removeEventListener("abort", stop)
      // A child that is gone already (killed at the row's limit) has no input to end.
      if (child.exitCode === null && child.signalCode === null) child.stdin.end()
      const exited = await Promise.race([child.exited, Bun.sleep(5_000).then(() => undefined)])
      if (exited === undefined) stop()
      await child.exited
      await reader
      return stderr
    },
  }
}

export type Acp = Awaited<ReturnType<typeof startAcp>>
