import path from "path"
import { Effect } from "effect"
import { replace } from "../lib/path-rules"
import { rule, runner, slashed } from "../lib/permission-runner"

declare const self: Worker

// The Worker of "round 21 checks a 20,000-separator fragment" in `permission/mode-working.test.ts`: it builds a runner
// with a folder deny, says it is ready, and on "go" checks long fragments as the shell guard's `named` probe does, posting
// whether each is denied and how long the checks took.

const run = Effect.gen(function* () {
  const s = yield* runner()
  yield* replace(s, () => false, [rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")])
  yield* Effect.promise(() => new Promise<void>((resolve) => {
    self.onmessage = () => resolve()
    self.postMessage("ready")
  }))
  const check = (fragment: string) =>
    s.permission.denied({ sessionID: s.sessionID, action: "Read", resources: [fragment], probe: true, named: true })
  const prefix = "a/".repeat(20_000)
  const start = performance.now()
  const result = [
    yield* check(prefix.slice(0, 6_000) + "b"),
    yield* check(prefix + "b"),
    yield* check(prefix + "plain"),
    yield* check("-a" + prefix + "plain"),
    yield* check("-" + "a".repeat(20_000) + "/plain"),
    yield* check("-" + "a".repeat(255) + "/" + prefix + "plain"),
  ]
  return { result, ms: performance.now() - start }
})

self.postMessage(await Effect.runPromise(Effect.scoped(run)))

