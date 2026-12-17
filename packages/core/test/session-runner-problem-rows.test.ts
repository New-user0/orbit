import { expect, test } from "bun:test"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { SessionMessage } from "@orbit/core/session/message"
import { toLLMMessages } from "@orbit/core/session/runner/to-llm-message"
import { DateTime } from "effect"

// clients-ux-21 part 3, coordinator decision of 17 Dec (class 7, resource): the problems rows are lowered on every step
// for every message in the history that has them, so their running length is one pass over the rows. The decoder caps
// a client's field at 1000 problems; this list is far past the cap so that a running length that copies the list on
// each row (the base's) takes many seconds, while one pass takes well under one. Measured on Windows: one pass 50 ms
// idle and at most 150 ms with six busy loops; the base 31 s idle. The limit is the 5 s floor of the AGENTS.md rule.
// Mutation: build the running length by copying the list for each row.
const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") })

test("the rows of a long problems list are measured in one pass", () => {
  const problems = Array.from({ length: 200_000 }, (_, index) => ({
    line: index + 1,
    column: 1,
    severity: "warning" as const,
    message: "m".repeat(80),
  }))
  // Past the cap, so built without the decoder's checks.
  const message = SessionMessage.User.make(
    {
      id: SessionMessage.ID.make("msg_a"),
      type: "user",
      text: "words",
      editor: { path: "/p/a.ts", problems },
      time: { created: DateTime.makeUnsafe(0) },
    },
    { disableChecks: true },
  )
  const started = performance.now()
  const out = toLLMMessages([message], model)
  const elapsed = performance.now() - started
  const text = out[0].content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  expect(text).toContain("reports 200000 problems")
  expect(text).toContain("more problems left out)")
  expect(elapsed).toBeLessThan(5_000)
})
