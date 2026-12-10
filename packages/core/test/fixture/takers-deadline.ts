// A child process for `test/permission/rules-deadline.test.ts` (class 7; review round 10): lists of native Read denies
// in which each rule matches the subject and the `!` rule right after it takes it back, checked once each through
// `PermissionMatch.last`, which walks the list from its end so that every rule matches and is taken back. A rule that
// looked for the first `!` rule after it by a scan from the first of them would cost the square of the list. The first
// list holds 20,000 rules and 20,000 `!` rules, each its own object and linted first as the loader does; the second
// 160,000 of each, two objects repeated, so that making it compiles one pattern of each kind. It writes one line of
// JSON: for each list the rules, what the check found, the time it took and its counted work (`Gitignore.work`) per
// character of the subject and per rule of the list.
import path from "path"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"

const root = path.parse(process.cwd()).root
const folders = { directory: path.join(root, "s"), config: path.join(root, "cfg"), home: path.join(root, "home") }
const subject = path.join(folders.directory, "x")

const deny = (resource: string) => ({
  action: "Read",
  resource,
  effect: "deny" as const,
  origin: { source: "session" as const, syntax: "native" as const },
})

const check = (name: string, rules: ReadonlyArray<ReturnType<typeof deny>>) => {
  rules.forEach((rule) => PathRules.lint(rule))
  const work = Gitignore.work()
  const at = performance.now()
  const found = PermissionMatch.last("Read", [subject], rules, folders)
  const ms = performance.now() - at
  const counted = Gitignore.work() - work
  return {
    name,
    rules: rules.length,
    found: found?.resource ?? null,
    ms: Math.round(ms),
    work: Math.round((counted / subject.length / rules.length) * 1_000) / 1_000,
  }
}

const shared = [deny("x"), deny("!x")]
console.log(
  JSON.stringify([
    check("20,000 pairs", Array.from({ length: 20_000 }, () => [deny("x"), deny("!x")]).flat()),
    check("160,000 pairs", Array.from({ length: 160_000 }, () => shared).flat()),
  ]),
)
