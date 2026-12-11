import path from "node:path"
import { isolatedEnv } from "../fixture/environment"
import { takeStartSlot } from "../fixture/start-gate"
import { APPROVAL_ROW_LIMIT, approvalRowTimes } from "./approval-harness"
import { CLI_STALL_LIMIT, stallLimit } from "../../../core/test/fixture/runner-stall"

// The rows of additional-directories.subprocess.test.ts start a real `orb acp`, and some `orb session import` and
// `export` too. Each row runs through `row` below, which takes its limit from what the row starts and stops the row's
// children at that limit, so a slow row fails with a named error and leaves nothing behind (acp-row.test.ts).
//
// Every wait a row's body can be in is bound to the row's signal: the wait for a start slot (`takeStartSlot`), every
// request to its `orb acp` and its `close` (`startAcp`), and each `orb session import` or `export` (`runOrb`). Only the
// fixture's cleanup, which must run, outlasts the abort, under its own deadline (the W rows of acp-row.test.ts).

/** The slowest loaded time, in seconds, measured for what a row starts. */
export const measured = {
  // One `orb acp` and its turns: the slowest of 4,550 loaded Windows approval rows (approval-harness.ts).
  acp: approvalRowTimes.slowest,
  // Two plain `orb` starts, as `orb session import` and `export`: the slowest of 50 loaded runs
  // (session-import-refusal.test.ts).
  orbPair: 35.1,
}

/**
 * The limit of each kind of row: the stall limit of the measured time of what it starts (core/test/fixture/runner-stall.ts),
 * twice the stall and that time, rounded up to 5 s. One `orb acp` takes the approval rows' 2 x (228 + 79.61) = 615.2,
 * so 620 s; an `orb acp` with an import and an export takes 2 x (228 + 79.61 + 35.1) = 685.4, so 690 s.
 */
export const limits = { acp: APPROVAL_ROW_LIMIT, import: stallLimit(79.61 + 35.1) } as const

// What a row may still take once its limit has passed. Every wait of its body ends at the abort, so this is its
// fixture's cleanup: the folder gets 30 s to be removed (`removeTree`'s deadline), and 15 s more covers the rest.
export const CLEANUP = 45_000

/**
 * A row that ends by `limit`. The body gets a signal that aborts at the limit: `startAcp` kills its child then, every
 * request still waiting rejects and every later one rejects at once, and the body unwinds through its `await using`
 * before the runner's own timeout, which is the limit plus `CLEANUP`. The row then fails naming its limit. Returns the
 * test function and that timeout, to be spread into `test`.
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
 * records it. It starts in a start slot, and not at all once `signal` has aborted (`takeStartSlot`). Every wait on the
 * child ends with it: the first of `signal`'s abort (which kills the child) and the end of the child's output rejects
 * every request still waiting, makes every later request reject at once, and settles `closed`, the only thing `close`
 * waits for once the child has exited. `command` replaces `orb acp`, and `requestLimit` the per-request limit (10 s under
 * the stall limit), for the rows that test this function.
 */
export async function startAcp(input: {
  readonly root: string
  readonly signal: AbortSignal
  readonly command?: readonly string[]
  readonly requestLimit?: number
}) {
  const release = await takeStartSlot(input.signal)
  const child = Bun.spawn([...(input.command ?? [process.execPath, "run", "src/index.ts", "acp"])], {
    cwd: path.join(import.meta.dir, "../.."),
    env: isolatedEnv(input.root, acpEnv(input.root)),
    stdin: "pipe",
    stdout: "pipe",
    // Nothing reads it, and a pipe that nobody drains could stall the child.
    stderr: "ignore",
  })
  const asked: Array<{ readonly toolCall: { readonly title?: string } }> = []
  const pending = new Map<
    number,
    { readonly resolve: (message: Answer) => void; readonly reject: (error: Error) => void; readonly timer: Timer }
  >()
  const closed = Promise.withResolvers<void>()
  const state = { ended: false }
  // No answer comes after the row's abort or the end of the child's output, so every wait ends there, not at its limit.
  const end = () => {
    if (state.ended) return
    state.ended = true
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer)
      pending.delete(id)
      waiter.reject(new Error(`ACP exited before it answered request ${id}`))
    }
    closed.resolve()
  }
  // `takeStartSlot` gives no slot once the signal has aborted, and nothing is awaited between it and here.
  input.signal.addEventListener(
    "abort",
    () => {
      child.kill("SIGKILL")
      end()
    },
    { once: true },
  )
  const write = async (message: unknown) => {
    child.stdin.write(`${JSON.stringify(message)}\n`)
    await child.stdin.flush()
  }
  void (async () => {
    const decoder = new TextDecoder()
    const buffer = { text: "" }
    for await (const chunk of child.stdout) {
      buffer.text += decoder.decode(chunk, { stream: true })
      while (buffer.text.includes("\n")) {
        const line = buffer.text.slice(0, buffer.text.indexOf("\n")).trim()
        buffer.text = buffer.text.slice(buffer.text.indexOf("\n") + 1)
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
    .finally(end)
  const next = { id: 1 }
  const send = (method: string, params: unknown) =>
    new Promise<Answer>((resolve, reject) => {
      const id = next.id++
      if (state.ended) return reject(new Error(`ACP exited before it answered request ${id}`))
      // A request is bounded by the approval rows' per-request limit (approval-harness.ts `request`).
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`timed out waiting for ${method}`))
      }, input.requestLimit ?? CLI_STALL_LIMIT - 10_000)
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
      child.kill("SIGKILL")
      await child.exited
      throw error
    })
    .finally(release)
  return {
    /** Settles when the child has exited, however it ended. */
    exited: child.exited,
    /** Settles when every wait on the child has ended: at the row's abort, or when the child's output ends. */
    closed: closed.promise,
    send,
    request,
    /** The folder questions asked so far: an approval whose title names the external directory. */
    folderQuestions: () => asked.filter((item) => String(item.toolCall.title).includes("external directory")).length,
    async close() {
      // A child that is gone already (killed at the row's limit) has no input to end.
      if (child.exitCode === null && child.signalCode === null) child.stdin.end()
      // The row's abort kills the child during this wait too.
      const exited = await Promise.race([child.exited, Bun.sleep(5_000).then(() => undefined)])
      if (exited === undefined) child.kill("SIGKILL")
      await child.exited
      // Not the output itself, which a grandchild that outlives the child can hold open.
      await closed.promise
    },
  }
}

export type Acp = Awaited<ReturnType<typeof startAcp>>
