// A Worker for `test/permission/rules-deadline.test.ts`. It loads `PathRules`, says it is ready, and on "go" compiles and
// matches the pathological rows, then posts what each matched. Loading is left out of the deadline: only the work is
// timed. A module that does not load fails the Worker, which the test reports as such.
import path from "path"
import { pathRules } from "./path-rules-module"

declare const self: Worker

const PathRules = await pathRules()
const root = path.parse(process.cwd()).root
const LENGTH = 4_096

// A path of exactly `LENGTH` characters from the filesystem root that ends in the part `last`.
const subject = (last: string) => {
  const middle = "a/".repeat(2_000)
  const filler = "c".repeat(LENGTH - root.length - 1 - middle.length - last.length)
  return path.normalize(`${root}${filler}/${middle}${last}`)
}

// A `//` rule: from the filesystem root, so it needs no anchor folder.
const rule = (pattern: string) => ({
  action: "Read",
  resource: pattern,
  effect: "deny" as const,
  origin: { source: "session" as const, syntax: "native" as const },
})

self.onmessage = () => {
  // 1,024 characters: `//`, 340 parts of `**`, and the name `xy`.
  const capped = `//${"**/".repeat(340)}xy`
  // Over the cap, and it would match `y`: the cap, not the time it takes, decides it.
  const over = `//${"**/".repeat(700)}y`
  const rows = [
    { name: "capped, no match", pattern: capped, subject: subject("xz") },
    { name: "capped, a match", pattern: capped, subject: subject("xy") },
    { name: "over the cap", pattern: over, subject: subject("y") },
  ]
  postMessage({
    type: "done",
    lengths: { capped: capped.length, subject: subject("xy").length },
    rows: rows.map((row) => {
      PathRules.compile(rule(row.pattern))
      return { name: row.name, matched: PathRules.matches(rule(row.pattern), row.subject) }
    }),
  })
}
postMessage({ type: "ready" })
