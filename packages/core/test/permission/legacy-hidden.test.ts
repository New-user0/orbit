import { describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer } from "effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { done, rule, runner, toolNames } from "../lib/permission-runner"

// permissions-17 test 4, legacy arrays: a whole-tool deny written as `{ action, resource: "*", effect: "deny" }` hides
// the tool wherever it stands in its array, as the native rows of `native.test.ts` test 4 pin for `allow`, `ask` and
// `deny` lists. A deny with content after it lifts nothing, so the next step does not offer Bash in either order.
// Control: a deny with content alone hides nothing. Every row drives the runner: the array comes from the person's config
// document, a prompt is admitted through `Session.prompt`, and the step's tool list is what the scripted model was given.
// Mutation: decide `PermissionMatch.hiddenBy` by the last rule that names the tool, a deny with content included (the
// first row then offers Bash).

const it = testEffect(Layer.empty)

setDefaultTimeout(CORE_STALL_LIMIT)

describe("permissions-17 test 4: a legacy whole-tool deny hides the tool wherever it stands", () => {
  const offered = (permissions: ReadonlyArray<ReturnType<typeof rule>>) =>
    Effect.gen(function* () {
      const s = yield* runner({ user: { shell: "bash", permissions } })
      const before = (yield* s.requests).length
      yield* s.push(done(`look-${before}`))
      yield* s.prompt("look")
      return toolNames((yield* s.requests)[before]).includes("Bash")
    })
  const orders = [
    {
      name: "a whole-tool deny before a deny with content hides the tool",
      permissions: [rule("Bash", "*", "deny"), rule("Bash", "rm *", "deny")],
      shown: false,
    },
    {
      name: "a whole-tool deny after a deny with content hides the tool",
      permissions: [rule("Bash", "rm *", "deny"), rule("Bash", "*", "deny")],
      shown: false,
    },
    {
      name: "control: a deny with content alone hides nothing",
      permissions: [rule("Bash", "rm *", "deny")],
      shown: true,
    },
  ]
  orders.forEach((row) =>
    it.live(row.name, () =>
      Effect.gen(function* () {
        expect(yield* offered(row.permissions)).toBe(row.shown)
      }),
    ),
  )
})
