// A Worker for `test/permission/rules-deadline.test.ts`: `Gitignore` writes and compiles patterns of 128 KB, 128 times
// what lint keeps, of the shapes on which the `ignore` library's replacers backtrack. Writing and compiling are linear in
// the pattern, so each takes milliseconds; a replacer or a compile step that tried each start of a run again would take
// minutes. It loads the module, says it is ready, and on "go" posts what it wrote for each pattern. Loading is left out
// of what the test times.
import { Gitignore } from "@orbit/core/permission/gitignore"

declare const self: Worker

const SIZE = 128 * 1_024
const fill = (unit: string, tail: string) => `${unit.repeat(Math.floor((SIZE - tail.length) / unit.length))}${tail}`

const shapes: ReadonlyArray<readonly [string, string]> = [
  // The library's star replacer tries each start of a run of characters other than `\`.
  ["a run of names", fill("a", "x")],
  ["a run of folders", fill("a/", "x")],
  // Its trailing-space and escaped-space replacers try each start of a run of backslashes.
  ["a run of backslashes", fill("\\", "a")],
  ["a run of backslashes before a space", fill("\\", "a\\ ")],
  // Its class replacer tries each `[` of a run before the `/` that ends them.
  ["a run of [ before a /", fill("[a", "/x")],
  ["stars between names", fill("*a", "x")],
  ["a run of **/", fill("**/", "x")],
]

// The engine gives up on the trailing-space replacer's search past some length, so that one is slow only at a few KB:
// 128 runs of 8 KB of backslashes (about 60 ms each through the library's replacer).
const runs = Array.from({ length: 128 }, (_, index) => `${"\\".repeat(8 * 1_024 - 8)}a${index}`)

self.onmessage = () => {
  postMessage({
    type: "done",
    rows: [
      ...shapes.map(([name, pattern]) => ({
        name,
        length: pattern.length,
        written: Gitignore.expression(pattern) !== undefined,
        compiled: Gitignore.compile(pattern) !== undefined,
      })),
      {
        name: "128 runs of backslashes of 8 KB",
        length: runs.length,
        written: runs.every((pattern) => Gitignore.expression(pattern) !== undefined),
        compiled: true,
      },
    ],
  })
}
postMessage({ type: "ready" })
