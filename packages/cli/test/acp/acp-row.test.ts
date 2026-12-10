// clients-ux-3-p2, re-plan round 6 (timing class): a row of additional-directories.subprocess.test.ts that starts
// `orb acp` takes its limit from what it starts, measured under load, and at that limit stops its children and lets its
// fixture clean up before the runner's own timeout, so a slow row fails with a named error and leaves no child and no
// late rejection behind. One row per cell of that rule; the children here are small scripts, so the forced rows do not
// depend on how fast `orb` starts.
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { tmpdir } from "../fixture/tmpdir"
import { CLEANUP, limits, measured, row, startAcp } from "./acp-row"

// A child that answers `initialize` and nothing after it, as an `orb acp` whose turn hangs.
const silent = [
  process.execPath,
  "-e",
  `for await (const line of console) {
    const message = JSON.parse(line)
    if (message.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n")
  }`,
]

// A child that reads its input and answers nothing, as an `orb acp` that hangs as it starts.
const mute = [process.execPath, "-e", `for await (const line of console) {}`]

// A child that leaves a marker as it starts and exits.
const marking = (marker: string) => [
  process.execPath,
  "-e",
  `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`,
]

const roundUp5 = (seconds: number) => Math.ceil(seconds / 5) * 5

describe("a subprocess row of additional directories", () => {
  test("R1: a row that ends in time passes and aborts nothing", async () => {
    const seen = { aborted: true }
    const [run, timeout] = row(5_000, async (signal) => {
      await Bun.sleep(10)
      seen.aborted = signal.aborted
    })
    await run()
    expect(seen.aborted).toBe(false)
    expect(timeout).toBe(5_000 + CLEANUP + 5_000)
  })

  test("R2: a row that fails before its limit fails with its own error", async () => {
    const [run] = row(5_000, async () => {
      throw new Error("the row's own failure")
    })
    await expect(run()).rejects.toThrow("the row's own failure")
  })

  // At its limit the row aborts its signal and waits only for the body to unwind, then fails naming the limit. The body
  // here does nothing until the abort, so the row is decided by the abort alone, however loaded the machine is.
  // Mutation: do not abort at the limit (the body never unwinds, and the row fails only after CLEANUP).
  test("R3: a row past its limit aborts its body and fails naming the limit, without waiting out the cleanup", async () => {
    const started = Date.now()
    const [run] = row(
      200,
      (signal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    )
    await expect(run()).rejects.toThrow("the row passed its limit of 0.2 s, and its children were stopped")
    expect(Date.now() - started).toBeLessThan(CLEANUP)
  }, 60_000)

  // Forced: the child answers its first request and never the next, as an `orb acp` whose turn hangs, and the signal
  // aborts while that request waits. The child is killed and the request rejects at once, not at its own 60 s.
  // Mutations: drop the abort listener in `startAcp`, or the rejection of waiting requests when the output ends (the
  // request is still waiting 30 s later).
  test("R3b: an abort while a request waits kills the child and rejects the request at once", async () => {
    await using tmp = await tmpdir()
    const abort = new AbortController()
    const acp = await startAcp({ root: tmp.path, signal: abort.signal, command: silent })
    const waiting = acp.request("session/new", { cwd: tmp.path, mcpServers: [] }).then(
      () => "answered",
      (error: Error) => error.message,
    )
    abort.abort(new Error("past the limit"))
    expect(await Promise.race([waiting, Bun.sleep(30_000).then(() => "still waiting")])).toBe(
      "ACP exited before it answered request 2",
    )
    expect(await Promise.race([acp.exited.then(() => "exited"), Bun.sleep(5_000).then(() => "running")])).toBe("exited")
    await acp.close()
  }, 60_000)

  // Forced: the child never answers `initialize`, so that request times out (here at 0.5 s). The child is killed before
  // `startAcp` fails, so a row that fails at its start leaves no child running. Mutation: do not stop the child when its
  // first request fails (`startAcp` waits for an exit that never comes).
  test("R3c: a child that never answers its first request is stopped when that request times out", async () => {
    await using tmp = await tmpdir()
    const abort = new AbortController()
    const started = startAcp({ root: tmp.path, signal: abort.signal, command: mute, requestLimit: 500 }).then(
      () => "started",
      (error: Error) => error.message,
    )
    const outcome = await Promise.race([started, Bun.sleep(30_000).then(() => "still waiting")])
    // Under the mutation the child is still running: the abort kills it.
    abort.abort(new Error("the row is over"))
    expect(outcome).toBe("timed out waiting for initialize")
  }, 60_000)

  // A row whose start slot came only after its limit starts nothing. Mutation: drop the aborted check after the slot (the
  // child starts and leaves its marker).
  test("R4: a start after the row's limit starts no child", async () => {
    await using tmp = await tmpdir()
    const marker = path.join(tmp.path, "started")
    const abort = new AbortController()
    abort.abort(new Error("past the limit"))
    await expect(startAcp({ root: tmp.path, signal: abort.signal, command: marking(marker) })).rejects.toThrow(
      "past the limit",
    )
    expect(existsSync(marker)).toBe(false)
  }, 60_000)

  // Every row of the subprocess file goes through `row`, so none keeps a limit of its own. On the head before this round
  // the first row kept 60 s, under twice the slowest loaded ACP row. Mutation: give one row a literal limit again.
  test("R5: every row of the subprocess file takes its limit from `row`", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "additional-directories.subprocess.test.ts")).text()
    const rows = source.match(/\btest(\.each\([^)]*\)|\.skipIf\([^)]*\))?\(/g) ?? []
    const wrapped = source.match(/\.\.\.row\(limits\.(acp|import), async \(signal/g) ?? []
    expect(rows.length).toBeGreaterThan(0)
    expect(wrapped.length).toBe(rows.length)
    expect(source).not.toMatch(/\},\s*[\d_]+\s*\)|^\s*[\d_]+,?\s*$|ROW_LIMIT/m)
  })

  // The limits are at least twice the slowest loaded time of what each kind of row starts, rounded up to 5 s (AGENTS.md,
  // Testing). Mutation: lower either limit.
  test.each([
    ["one orb acp", limits.acp, measured.acp],
    ["orb acp with an import and an export", limits.import, measured.acp + measured.orbPair],
  ] as const)("R6: the limit of a row with %s is twice its measured time", (_kind, limit, seconds) => {
    expect(limit).toBeGreaterThanOrEqual(roundUp5(2 * seconds) * 1000)
  })
})
