import { describe, expect, test } from "bun:test"
import path from "path"

// permissions-3a-p1 (§4.0 P11, §5 test 10, forced timing, class 7): a pathological native path rule stays bounded.
// `compile` and `matches` run synchronously, so the test runner's own timeout cannot fire on a loop in them: they run in a
// Worker, and the test ends the Worker when the deadline passes. The deadline times the work only; loading the module is
// waited for apart. The rows are three shapes on which a backtracking matcher runs without bound, each against a path it
// does not match and one it does: a 1,024-character pattern of repeated `**/` against 4,096-character paths; `**/a/`
// seven times, groups that are not next to each other, against a path 60 folders deep; and `*.` eight times in one name
// against a 100-character name. A pattern over the 1,024-character cap that would match its path matches nothing.
// The `ignore` library's own regular expression takes about 9 s for the `**/a/` row and over a minute for the `*.` row
// (measured on Windows), so the rows pin `Gitignore`'s automaton. On the base there is no `PathRules`, so the Worker
// fails to load. Mutations: test the subject with the library's `ignores` in `PathRules.matches` (the deadline fires);
// lift the 1,024 cap (the row over it then matches, or the deadline fires).

const DEADLINE = 2_000
// Loading `PathRules` in a new Worker is not what is timed; this only bounds a Worker that never says it is ready.
const LOAD = 60_000

type Message =
  | { readonly type: "ready" }
  | {
      readonly type: "done"
      readonly lengths: {
        readonly capped: number
        readonly subject: number
        readonly dots: number
        readonly name: number
      }
      readonly rows: ReadonlyArray<{ readonly name: string; readonly matched: boolean }>
    }

describe("permissions-3a test 10: a pathological pattern stays bounded (P11)", () => {
  test("compile and matches finish inside the Worker deadline for three backtracking shapes, and the cap decides a pattern over it", async () => {
    const worker = new Worker(path.join(import.meta.dir, "..", "fixture", "path-rules-deadline.ts"))
    const next = (limit: number, what: string) =>
      new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${what} took over ${limit} ms`)), limit)
        worker.onmessage = (event: MessageEvent<Message>) => {
          clearTimeout(timer)
          resolve(event.data)
        }
        worker.onerror = (event) => {
          clearTimeout(timer)
          reject(new Error(`the Worker failed: ${event.message}`))
        }
      })
    try {
      const ready = await next(LOAD, "loading PathRules")
      expect(ready).toEqual({ type: "ready" })
      const result = next(DEADLINE, "compile and matches")
      worker.postMessage("go")
      expect(await result).toEqual({
        type: "done",
        lengths: { capped: 1_024, subject: 4_096, dots: 17, name: 100 },
        rows: [
          { name: "capped, no match", matched: false },
          { name: "capped, a match", matched: true },
          { name: "over the cap", matched: false },
          { name: "*. parts, one long name, no match", matched: false },
          { name: "*. parts, one long name, a match", matched: true },
          { name: "**/a/ parts, a deep path, no match", matched: false },
          { name: "**/a/ parts, a deep path, a match", matched: true },
        ],
      })
    } finally {
      worker.terminate()
    }
  }, 90_000)
})
