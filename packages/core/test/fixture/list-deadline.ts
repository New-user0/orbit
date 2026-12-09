// A Worker for `test/permission/rules-deadline.test.ts`: one list of 2,500 native denies and 2,500 `!` denies, each of
// which matches the subject and is taken back, through `PermissionMatch.last`. The list holds more patterns than the table
// of compiled patterns keeps (`PathRules.compile`), so a matcher that read the list's `!` rules again for each rule that
// matches would compile them again each time. It loads the module, says it is ready, and on "go" runs the row and posts
// what it found. Loading is left out of the deadline: only the work is timed.
import path from "path"
import { PermissionMatch } from "@orbit/core/permission/match"

declare const self: Worker

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "w"), config: path.join(root, "cfg"), home: path.join(root, "home") }

const native = (resource: string) => ({
  action: "Read",
  resource,
  effect: "deny" as const,
  origin: { source: "session" as const, syntax: "native" as const },
})
const many = (make: (n: number) => string) => Array.from({ length: 2_500 }, (_, n) => native(make(n)))

self.onmessage = () => {
  const rules = [...many((n) => `src/**/[k${n}]eep.txt`), ...many((n) => `!src/**/[k${n}]eep.txt`)]
  const subject = path.join(folders.directory, "src", ...Array.from({ length: 20 }, () => "a"), "keep.txt")
  const found = PermissionMatch.last("Read", [subject], rules, folders)
  postMessage({ type: "done", rules: rules.length, found: found?.resource ?? null })
}
postMessage({ type: "ready" })
