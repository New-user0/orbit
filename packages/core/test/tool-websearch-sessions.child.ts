// Run by tool-websearch.test.ts in a child `bun test`, which the parent kills at its deadline: two sessions searching at
// once must not hang, and a wait that blocked this process would also stop any deadline kept inside it.
import { expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { Session } from "@orbit/core/session"
import { testEffect } from "./lib/effect"
import { TestWebSearch } from "./lib/websearch"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { call, expectNotEnabled, expectNothingHappened, pending, setupReal, start } from "./tool-websearch-fixture"

const it = testEffect(TestWebSearch.layer)

// Session B's call opens its own form while A's is pending, and fails at once when B's form is cancelled; A's form is
// left as it was. The row's own limit stays under the parent's deadline, so a wait that only holds a fiber fails here
// with this process's report.
it.effect(
  "a session's pending consent form does not hold another session's search",
  () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const other = Session.ID.make("ses_websearch_other")
      const held = yield* start(fixture, "call-held")
      const tools = yield* fixture.registry.snapshot()
      const fiber = yield* tools
        .execute({ ...call("call-other", "other query"), sessionID: other })
        .pipe(Effect.flip, Effect.forkChild)
      const form = yield* pending(fixture, [], other)
      yield* fixture.forms.cancel(form.id)
      expectNotEnabled(yield* Fiber.join(fiber))
      expect(yield* fixture.forms.state(held.form.id)).toMatchObject({ status: "pending" })
      yield* fixture.forms.cancel(held.form.id)
      expectNotEnabled(yield* Fiber.join(held.fiber))
      yield* expectNothingHappened(fixture)
    }),
  CORE_STALL_LIMIT - 20_000,
)
