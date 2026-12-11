// m5-quality, FU-M5-009 (classes 6 and 9): a model's Markdown reaches ACP clients that render it, each text on its own,
// every chunk of a message ID together, or every chunk of one kind appended into one block. Over fuzzed text in random
// pieces, spread over messages and over message and thought kinds, live and on a session/load replay, no image or raw
// tag renders in any of those with Bun's renderer or with `marked`, and text with neither comes back as written but for
// word joiners. The fuzz runs in a child process with a deadline, since a tracker that loops would block the test
// runner's own timeout.
import { expect, test } from "bun:test"
import path from "path"
import { stallLimit } from "../../../core/test/fixture/runner-stall"

const SEED = 20261124
const CASES = 20_000
// The rows start their fuzz children, which a stall of the runner's C: disk can hold (core/test/fixture/runner-stall.ts):
// the slower row took 82.47 s at most in the Windows JUnit of the ten green runs 48489115858 to 48510111811 (run
// 48499026809). A child is killed 10 s before its row's limit, so the row fails with its output.
const LIMIT = stallLimit(82.47)
const DEADLINE = LIMIT - 10_000

async function fuzz(renderer: "bun" | "marked", seed = SEED) {
  const child = Bun.spawn(
    [process.execPath, path.join(import.meta.dir, "image-fuzz.ts"), `${seed}`, `${CASES}`, renderer],
    {
      cwd: path.join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "inherit",
    },
  )
  const timer = setTimeout(() => child.kill(), DEADLINE)
  const output = await new Response(child.stdout).text()
  clearTimeout(timer)
  expect(await child.exited).toBe(0)
  return JSON.parse(output) as {
    counts: { cases: number; controls: number }
    failures: { mode: string; parts: unknown }[]
    controls: { input: string }[]
  }
}

function clean(result: Awaited<ReturnType<typeof fuzz>>) {
  expect(result.counts.cases).toBe(CASES)
  expect(result.counts.controls).toBeGreaterThan(CASES / 2)
  expect(result.failures.map((failure) => ({ mode: failure.mode, parts: failure.parts }))).toEqual([])
  expect(result.controls).toEqual([])
}

test(
  "the model's Markdown: no image or raw tag renders, in any piece, text or client, over fuzzed text, with either renderer",
  async () => {
    for (const result of await Promise.all([fuzz("bun"), fuzz("marked")])) clean(result)
  },
  LIMIT,
)

// Fix loop 12: the seeds at which review 12 found a second `[` line that `marked` reads as a definition over a fence
// line, which the tracker of fix loop 11 took as the start of code.
test(
  "the model's Markdown: the same over the seeds that found a definition that a second `[` line starts",
  async () => {
    const runs = [6, 7, 9].flatMap((seed) => [fuzz("bun", seed), fuzz("marked", seed)])
    for (const result of await Promise.all(runs)) clean(result)
  },
  LIMIT,
)
