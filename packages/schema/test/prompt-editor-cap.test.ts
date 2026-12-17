import { expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { EDITOR_PROBLEMS_MAX, EditorContext } from "../src/prompt.js"

// clients-ux-21 part 3, coordinator decision of 17 Dec (class 7, resource): an editor field carries at most 1000
// problems, and one with more fails decoding, so the server's prompt and command routes refuse it with their typed
// error (pinned through the route in packages/server/test/session-editor-problems.test.ts). Mutation: drop the cap.
const decode = Schema.decodeUnknownOption(EditorContext)
const problems = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ line: index + 1, column: 1, severity: "error", message: "m" }))

test("the cap is 1000 problems", () => {
  expect(EDITOR_PROBLEMS_MAX).toBe(1000)
})

test("a field with problems up to the cap decodes, and one past it is refused", () => {
  expect(Option.getOrUndefined(decode({ path: "/p/a.ts", problems: problems(1000) }))?.problems).toHaveLength(1000)
  expect(Option.isNone(decode({ path: "/p/a.ts", problems: problems(1001) }))).toBe(true)
})
