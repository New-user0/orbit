// A Worker for `test/permission/rules-deadline.test.ts`: the rows whose cost is the list or the legacy wildcard, through
// `PermissionMatch.last`, the matcher every list of rules is decided with. It loads the module, says it is ready, and on
// "go" runs the rows and posts what each found. Loading is left out of the deadline: only the work is timed.
import path from "path"
import { PermissionMatch } from "@orbit/core/permission/match"

declare const self: Worker

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "w"), config: path.join(root, "cfg"), home: path.join(root, "home") }

// A deny from a session, in the native syntax: a pattern with no leading `/` is matched below the session folder.
const native = (resource: string) => ({
  action: "Read",
  resource,
  effect: "deny" as const,
  origin: { source: "session" as const, syntax: "native" as const },
})

// A file 20 folders below `src` in the session folder.
const deep = (name: string) => path.join(folders.directory, "src", ...Array.from({ length: 20 }, () => "a"), name)
const thousand = (make: (n: number) => string) => Array.from({ length: 1_000 }, (_, n) => native(make(n)))

self.onmessage = () => {
  // Each positive rule matches `keep.txt` (a class of one more character keeps the patterns apart).
  const keep = thousand((n) => `src/**/[k${n}]eep.txt`)
  const rows = [
    {
      name: "1,000 rules and 1,000 ! rules, none matches",
      rules: [...thousand((n) => `src/d${n}/**/*.txt`), ...thousand((n) => `!src/d${n}/keep.txt`)],
      subject: deep("x.md"),
    },
    {
      name: "1,000 rules and 1,000 ! rules, each match taken back",
      rules: [...keep, ...thousand((n) => `!src/**/[k${n}]eep.txt`)],
      subject: deep("keep.txt"),
    },
    {
      name: "1,000 rules and 1,000 ! rules, the last match kept",
      rules: [...keep, ...thousand((n) => `!src/**/[o${n}]ther.txt`)],
      subject: deep("keep.txt"),
    },
    // `!` rules of `**/` eight times, the wildcard cap, against a 4,000-character path that the one rule before them does
    // not match: what they would take back is never asked, so none of them is tested against the path.
    {
      name: "1,000 long ! rules after a rule that does not match",
      rules: [native("src/none.txt"), ...thousand((n) => `!${"**/".repeat(8)}x${n}`)],
      subject: path.join(folders.directory, "src", ...Array.from({ length: 2_000 }, () => "a"), "x1"),
    },
    // A legacy deny, which a project document of a folder that is not trusted keeps, against a 400-character path.
    {
      name: "a legacy deny with six * parts, no match",
      rules: [{ action: "Read", resource: "*/*/*/*/*/*b", effect: "deny" as const }],
      subject: "a/".repeat(200),
    },
    {
      name: "a legacy deny with six * parts, a match",
      rules: [{ action: "Read", resource: "*/*/*/*/*/*b", effect: "deny" as const }],
      subject: `${"a/".repeat(200)}b`,
    },
  ]
  postMessage({
    type: "done",
    rows: rows.map((row) => {
      const found = PermissionMatch.last("Read", [row.subject], row.rules, folders)
      return { name: row.name, length: row.subject.length, found: found?.resource ?? null }
    }),
  })
}
postMessage({ type: "ready" })
