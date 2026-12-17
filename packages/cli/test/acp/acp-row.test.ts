// clients-ux-3-p2, re-plan rounds 6 and 7 (timing class): a row of additional-directories.subprocess.test.ts that starts
// `orb acp` takes its limit from what it starts, measured under load, and at that limit stops its children and lets its
// fixture clean up before the runner's own timeout, so a slow row fails with a named error and leaves no child and no
// late rejection behind. Every wait a row's body can be in at or after its abort ends there (the W rows). The children
// here are small scripts, so the forced rows do not depend on how fast `orb` starts.
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { runOrb } from "../fixture/orb"
import { takeStartSlot, withGate } from "../fixture/start-gate"
import { tmpdir } from "../fixture/tmpdir"
import { CLEANUP, limits, measured, row, startAcp } from "./acp-row"
import { CLI_STALL_LIMIT, stallLimit } from "../../../core/test/fixture/runner-stall"

const answerInitialize = `if (message.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n")`

// A child that answers `initialize` and nothing after it, as an `orb acp` whose turn hangs.
const silent = [
  process.execPath,
  "-e",
  `for await (const line of console) {
    const message = JSON.parse(line)
    ${answerInitialize}
  }`,
]

// A child that answers `initialize` and then exits by itself, as an `orb acp` that crashes after its start.
const quitting = [
  process.execPath,
  "-e",
  `for await (const line of console) {
    const message = JSON.parse(line)
    ${answerInitialize}
    process.exit(0)
  }`,
]

// A child that answers `initialize` and nothing after it, and starts a grandchild that holds the child's output open
// after the child has gone, writing the grandchild's process ID to `pidFile`. Detached, as on Windows a grandchild that
// is not is ended with the child.
const holding = (pidFile: string) => [
  process.execPath,
  "-e",
  `const grandchild = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 120000)"], { stdin: "ignore", stdout: "inherit", stderr: "inherit", detached: true })
  require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid))
  for await (const line of console) {
    const message = JSON.parse(line)
    ${answerInitialize}
  }`,
]

// A child that answers `initialize` and keeps running after its input ends, as an `orb acp` that does not exit on it.
const stubborn = [
  process.execPath,
  "-e",
  // The end of the input reads as an empty line, which is skipped rather than parsed (a parse error would end the child).
  `for await (const line of console) {
    if (!line.trim()) continue
    const message = JSON.parse(line)
    ${answerInitialize}
  }
  setInterval(() => {}, 60_000)`,
]

// A child that reads its input and answers nothing, as an `orb acp` that hangs as it starts.
const mute = [process.execPath, "-e", `for await (const line of console) {}`]

// A child that leaves a marker as it reads its first line and then answers nothing.
const markingMute = (marker: string, gate?: string) => [
  process.execPath,
  "-e",
  `for await (const line of console) {
    ${waitForGate(gate)}
    require("node:fs").writeFileSync(${JSON.stringify(marker)}, "asked")
  }`,
]

// A child that leaves a marker as it starts and exits.
const marking = (marker: string) => [
  process.execPath,
  "-e",
  `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`,
]

// Handle rejections from the start. When a child must reach a marker first, the clock starts just before the abort.
// Other waits start their clock at the call and get LATE beyond any bound of their own.
// In 30 runs each on Windows alongside the core suite, abort to answer took at most 21 ms (W4) and 1.8 ms (W13).
// Twice the worst rounds up to 5 s, within the existing 10 s.
const LATE = 10_000
const answer = (work: Promise<unknown>) =>
  work.then(
    () => "answered",
    (error: Error) => error.message,
  )
const within = (result: Promise<string>, bound = 0) =>
  Promise.race([result, Bun.sleep(bound + LATE).then(() => "still waiting")])
const settle = (work: Promise<unknown>, bound = 0) => within(answer(work), bound)

const START_LIMIT = CLI_STALL_LIMIT - 10_000

function waitForGate(gate?: string) {
  if (!gate) return ""
  return `const deadline = Date.now() + ${START_LIMIT}
    while (!require("node:fs").existsSync(${JSON.stringify(gate)})) {
      if (Date.now() >= deadline) throw new Error("start gate never opened")
      await Bun.sleep(50)
    }`
}

// W4a and W13a hold the marker past LATE. Starting settle at launch makes both answer "still waiting".
/** Waits, up to 10 s under the stall limit, for `file` to appear: the moment a child has reached the point a row aborts at. */
async function appears(file: string, gate?: string) {
  const deadline = Date.now() + START_LIMIT
  if (gate) {
    await Bun.sleep(LATE + 1_000)
    await Bun.write(gate, "open")
  }
  while (!existsSync(file) && Date.now() < deadline) await Bun.sleep(50)
  expect(existsSync(file)).toBe(true)
}

/** Ends the process whose ID `file` holds, if it is still running. */
async function endHolder(file: string) {
  const pid = Number(await Bun.file(file).text())
  if (running(pid)) process.kill(pid, "SIGKILL")
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const abortReason = "the row's abort"

/**
 * Each cell runs the moment it names in a fresh folder and answers what the wait came to (`settle`). The rule: a wait
 * a row can be in at its abort, or can begin after it, ends at once.
 */
const waits: ReadonlyArray<readonly [string, (root: string) => Promise<string>, string]> = [
  // The row is waiting for a start slot of this process's own count when its limit passes. Mutation: drop the abort
  // listener of the queue wait in `takeStartSlot` (the start waits for a slot).
  [
    "W1: a start waiting for a slot of this process's own count",
    (root) =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const started = startAcp({ root, signal: abort.signal, command: silent })
        abort.abort(new Error(abortReason))
        const outcome = await settle(started)
        held()
        return outcome
      }),
    abortReason,
  ],
  // As W1, but the start begins after the limit has passed, so the abort fires no listener of its wait. Mutation: drop
  // the aborted check at the start of `takeStartSlot` (the start waits for a slot).
  [
    "W1a: a start that begins after the row's limit, every slot of this process's own count held",
    (root) =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        abort.abort(new Error(abortReason))
        const outcome = await settle(startAcp({ root, signal: abort.signal, command: silent }))
        held()
        return outcome
      }),
    abortReason,
  ],
  // The waiter the abort ended leaves the queue, so the slot given back next goes to a live waiter. Mutation: keep the
  // gone waiter in the queue (the slot is handed to it and the next take waits).
  [
    "W1b: a slot given back after an abort goes to the next live waiter",
    () =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const gone = settle(takeStartSlot(abort.signal))
        abort.abort(new Error(abortReason))
        await gone
        held()
        return settle(takeStartSlot().then((release) => release()))
      }),
    "answered",
  ],
  // A wait the abort ended gives back no slot, as it held none: with the only slot still held, the next take waits.
  // Mutation: end the gone waiter's wait by answering it in place of rejecting it (`takeStartSlot` then gives back a
  // slot it never took, and the next take answers while the slot is held).
  [
    "W1c: a wait the row's abort ended gives back no slot",
    () =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const gone = settle(takeStartSlot(abort.signal))
        abort.abort(new Error(abortReason))
        await gone
        const next = takeStartSlot()
        // The right answer does not depend on this wait: the slot is held, so the take cannot answer before `held()`.
        const outcome = await Promise.race([
          next.then(() => "took the held slot"),
          Bun.sleep(200).then(() => "waiting"),
        ])
        held()
        const release = await next
        release()
        return outcome
      }),
    "waiting",
  ],
  // The runner's mode: the slots are files every worker shares. Mutation: drop the aborted check of the poll in
  // `takeStartSlot` (the start polls until a slot frees).
  [
    "W2: a start waiting for a slot the run's workers share",
    async (root) => {
      const folder = path.join(root, "slots")
      await fs.mkdir(folder)
      return withGate(folder, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const started = startAcp({ root, signal: abort.signal, command: silent })
        abort.abort(new Error(abortReason))
        const outcome = await settle(started)
        held()
        return outcome
      })
    },
    abortReason,
  ],
  // The slot comes to the waiter, and the limit passes before the waiter runs. The slot is given back and nothing
  // starts. Mutation: drop the release of a slot granted at the abort in `takeStartSlot` (the take answers, and the next
  // one waits).
  [
    "W3: a slot that comes as the row's limit passes is given back",
    () =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const waiting = settle(takeStartSlot(abort.signal))
        held()
        abort.abort(new Error(abortReason))
        return `${await waiting}; next: ${await settle(takeStartSlot().then((release) => release()))}`
      }),
    `${abortReason}; next: answered`,
  ],
  // The limit passes while `initialize` waits. Mutation: drop `end` on the abort in `startAcp` (the start still ends
  // when the killed child's output ends, so this cell holds on its own; W7 is the one that decides).
  ["W4: `initialize` waiting when the row's limit passes", abortInitialize, "ACP exited before it answered request 1"],
  [
    "W4a: `initialize` after a start held past LATE",
    (root) => abortInitialize(root, path.join(root, "gate")),
    "ACP exited before it answered request 1",
  ],
  // The limit passes while a request waits; killing the child ends its output.
  [
    "W6: a request waiting when the row's limit passes",
    async (root) => {
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: silent })
      const waiting = settle(acp.request("session/new", {}))
      abort.abort(new Error(abortReason))
      const outcome = await waiting
      await acp.close()
      return outcome
    },
    "ACP exited before it answered request 2",
  ],
  // As W6, but a grandchild holds the child's output open after the child has gone, so the output does not end.
  // Mutations: drop `end` on the abort, or the rejection of waiting requests in `end` (the request waits its own
  // limit).
  [
    "W7: a request waiting when the row's limit passes, the output held open",
    async (root) => {
      const pidFile = path.join(root, "grandchild")
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: holding(pidFile) })
      await appears(pidFile)
      const waiting = settle(acp.request("session/new", {}))
      abort.abort(new Error(abortReason))
      const outcome = await waiting
      await endHolder(pidFile)
      await settle(acp.close())
      return outcome
    },
    "ACP exited before it answered request 2",
  ],
  // The review finding of round 7: the limit passes between two requests, so the next one is sent to a child that is
  // gone. Mutation: drop the `ended` check in `send` (the request waits its own limit).
  [
    "W8: a request sent after the row's limit has passed",
    async (root) => {
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: silent })
      abort.abort(new Error(abortReason))
      await acp.exited
      const outcome = await settle(acp.request("session/new", {}))
      await acp.close()
      return outcome
    },
    "ACP exited before it answered request 2",
  ],
  // No abort: the child ends its output by itself, and a request is sent after that. Mutation: as W8.
  [
    "W9: a request sent after the child ended its output by itself",
    async (root) => {
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: quitting })
      await acp.exited
      await settle(acp.closed)
      const outcome = await settle(acp.request("session/new", {}))
      await acp.close()
      return outcome
    },
    "ACP exited before it answered request 2",
  ],
  // `close` after the limit, while a grandchild holds the child's output open. Mutation: wait for the output in `close`
  // in place of `closed` (close waits for the grandchild).
  [
    "W10: `close` after the row's limit has passed, the output held open",
    async (root) => {
      const pidFile = path.join(root, "grandchild")
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: holding(pidFile) })
      await appears(pidFile)
      abort.abort(new Error(abortReason))
      const outcome = await settle(acp.close())
      await endHolder(pidFile)
      return outcome
    },
    "answered",
  ],
  // `close` with no abort, of a child that keeps running after its input ends: it gets 5 s, then is killed. Mutation:
  // drop the kill after the 5 s (`close` waits for an exit that never comes).
  [
    "W11: `close` of a child that keeps running after its input ends, once its 5 s have passed,",
    async (root) => {
      const abort = new AbortController()
      const acp = await startAcp({ root, signal: abort.signal, command: stubborn })
      const outcome = await settle(acp.close(), 5_000)
      // Under the mutation the child is still running: the abort kills it.
      abort.abort(new Error(abortReason))
      await acp.exited
      return outcome
    },
    "answered",
  ],
  // An `orb session import` or `export` of a row waiting for a start slot when the limit passes. Mutation: drop the
  // signal from `runOrb`'s slot (the run waits for a slot).
  [
    "W12: an `orb` run waiting for a start slot",
    (root) =>
      withGate(undefined, 1, async () => {
        const held = await takeStartSlot()
        const abort = new AbortController()
        const ran = settle(runOrb(["--version"], { home: root, signal: abort.signal }))
        abort.abort(new Error(abortReason))
        const outcome = await ran
        held()
        return outcome
      }),
    abortReason,
  ],
  // An `orb` run whose child is running when the limit passes: a preload stands in for a command that hangs. The run
  // ends and its child is stopped. Mutations: drop the kill on the abort in `runOrb` (the child keeps running), or the
  // race with the abort (the run waits for the child's pipes).
  ["W13: an `orb` run whose child is running", abortRunningOrb, `${abortReason}; child stopped`],
  [
    "W13a: an `orb` run after a start held past LATE",
    (root) => abortRunningOrb(root, path.join(root, "gate")),
    `${abortReason}; child stopped`,
  ],
]

async function abortInitialize(root: string, gate?: string) {
  const marker = path.join(root, "asked")
  const abort = new AbortController()
  const started = answer(startAcp({ root, signal: abort.signal, command: markingMute(marker, gate) }))
  let outcome!: Promise<string>
  await appears(marker, gate).finally(() => {
    outcome = within(started)
    abort.abort(new Error(abortReason))
  })
  return outcome
}

async function abortRunningOrb(root: string, gate?: string) {
  const pidFile = path.join(root, "hanging")
  const preload = path.join(root, "hang.ts")
  await Bun.write(
    preload,
    `import { writeFileSync } from "node:fs"
    ${waitForGate(gate)}
    writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
    setInterval(() => {}, 60_000)
    await new Promise(() => {})`,
  )
  // The package's bunfig.toml names its own preload, which a `--preload` flag does not add to: a config file does.
  const config = path.join(root, "bunfig.toml")
  await Bun.write(config, `preload = [${JSON.stringify(preload)}]\n`)
  const abort = new AbortController()
  const ran = answer(runOrb(["--version"], { home: root, bun: [`--config=${config}`], signal: abort.signal }))
  let outcome!: Promise<string>
  await appears(pidFile, gate).finally(() => {
    outcome = within(ran)
    abort.abort(new Error(abortReason))
  })
  const result = await outcome
  const pid = Number(await Bun.file(pidFile).text())
  const deadline = Date.now() + LATE
  while (running(pid) && Date.now() < deadline) await Bun.sleep(50)
  const child = running(pid) ? "running" : "stopped"
  if (child === "running") process.kill(pid, "SIGKILL")
  return `${result}; child ${child}`
}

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
  }, CLI_STALL_LIMIT)

  // Every wait a row can be in at its limit, or can begin after it, ends at once (matrix in the PR body). On the head
  // before round 7, W1, W1b, W2, W3, W7, W8, W10, W12 and W13 were still waiting at 10 s, and W9 failed as that head
  // has no end fact to wait for; W4 and W6 held.
  test.each(waits)(
    "%s ends at once",
    async (_name, cell, expected) => {
      await using tmp = await tmpdir()
      expect(await cell(tmp.path)).toBe(expected)
    },
    CLI_STALL_LIMIT,
  )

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
    // The child's start can wait out a stall of the runner's C: disk (core/test/fixture/runner-stall.ts).
    const outcome = await Promise.race([started, Bun.sleep(CLI_STALL_LIMIT - 10_000).then(() => "still waiting")])
    // Under the mutation the child is still running: the abort kills it.
    abort.abort(new Error("the row is over"))
    expect(outcome).toBe("timed out waiting for initialize")
  }, CLI_STALL_LIMIT)

  // A row whose start slot came only after its limit starts nothing. Mutation: drop the aborted check at the start of
  // `takeStartSlot` (the child starts and leaves its marker).
  test("R4: a start after the row's limit starts no child", async () => {
    await using tmp = await tmpdir()
    const marker = path.join(tmp.path, "started")
    const abort = new AbortController()
    abort.abort(new Error("past the limit"))
    await expect(startAcp({ root: tmp.path, signal: abort.signal, command: marking(marker) })).rejects.toThrow(
      "past the limit",
    )
    expect(existsSync(marker)).toBe(false)
  }, CLI_STALL_LIMIT)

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

  // Every wait the rows of the subprocess file start is bound to the row's signal: each `orb acp` and each `orb` run
  // takes it, and the mapped network drive (`net use`, 30 s a call) is mapped at load and unmapped after the file, never
  // inside a row. Mutations: drop `signal` from one `runOrb` call, or map the drive inside its row again.
  test("R5b: every wait a subprocess row starts takes the row's signal, and no row maps a drive", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "additional-directories.subprocess.test.ts")).text()
    const calls = (name: string) => source.split(`${name}(`).slice(1)
    const rows = source.slice(source.indexOf("describe("))
    expect(calls("runOrb").length).toBeGreaterThan(0)
    expect(calls("runOrb").filter((call) => !call.slice(0, call.indexOf("})")).includes("signal"))).toEqual([])
    expect(calls("startAcp").length).toBeGreaterThan(0)
    expect(calls("startAcp").filter((call) => !call.slice(0, call.indexOf("})")).includes("signal"))).toEqual([])
    expect(rows).not.toMatch(/mapDrive\(|unmap\(/)
  })

  // The limits are at least the stall limit of the slowest loaded time of what each kind of row starts, twice the runner's
  // measured stall and that time, rounded up to 5 s (AGENTS.md, Testing; core/test/fixture/runner-stall.ts). Mutation:
  // lower either limit.
  test.each([
    ["one orb acp", limits.acp, measured.acp],
    ["orb acp with an import and an export", limits.import, measured.acp + measured.orbPair],
  ] as const)("R6: the limit of a row with %s is the stall limit of its measured time", (_kind, limit, seconds) => {
    expect(limit).toBeGreaterThanOrEqual(stallLimit(seconds))
  })
})
