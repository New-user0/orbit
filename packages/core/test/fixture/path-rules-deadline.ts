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

// The session folder that a pattern with no leading `/` is matched below.
const folders = { directory: path.join(root, "w"), config: path.join(root, "cfg"), home: path.join(root, "home") }

// A rule from a session: a `//` one needs no anchor folder, and any other is below the session folder.
const rule = (pattern: string) => ({
  action: "Read",
  resource: pattern,
  effect: "deny" as const,
  origin: { source: "session" as const, syntax: "native" as const },
})

self.onmessage = () => {
  // At the wildcard cap: `//`, 8 parts of `**`, and the name `xy`.
  const capped = `//${"**/".repeat(8)}xy`
  // Over the cap, so a deny of it matches every path, as an ask (`PathRules.over`): the cap, not the time it takes,
  // decides it, and it matches a path that it would not match if it were run.
  const over = `//${"**/".repeat(700)}y`
  // 17 characters that lint passes: eight `*` parts in one name. A regular expression tries every way of placing the
  // eight dots among a long name's dots before it gives up.
  const dots = "*.*.*.*.*.*.*.*.x"
  // `**/a/` seven times: groups that are not next to each other, against a path 60 folders of `a` deep.
  const folders7 = `${"**/a/".repeat(7)}xy`
  const deep = (last: string) => path.join(folders.directory, ...Array.from({ length: 60 }, () => "a"), last)
  const rows = [
    { name: "capped, no match", pattern: capped, subject: subject("xz") },
    { name: "capped, a match", pattern: capped, subject: subject("xy") },
    { name: "over the cap", pattern: over, subject: subject("xz") },
    {
      name: "*. parts, one long name, no match",
      pattern: dots,
      subject: path.join(folders.directory, ".".repeat(100)),
    },
    {
      name: "*. parts, one long name, a match",
      pattern: dots,
      subject: path.join(folders.directory, `${".".repeat(99)}x`),
    },
    { name: "**/a/ parts, a deep path, no match", pattern: folders7, subject: deep("xz") },
    { name: "**/a/ parts, a deep path, a match", pattern: folders7, subject: deep("xy") },
  ]
  postMessage({
    type: "done",
    lengths: {
      capped: capped.length,
      subject: subject("xy").length,
      dots: dots.length,
      name: path.basename(rows[3]!.subject).length,
    },
    rows: rows.map((row) => {
      PathRules.compile(rule(row.pattern))
      return { name: row.name, matched: PathRules.matches(rule(row.pattern), row.subject, folders) }
    }),
  })
}
postMessage({ type: "ready" })
