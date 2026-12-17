import { expect, test } from "bun:test"
import { contextLine, outgoing } from "../src/context"

// clients-ux-21 part 3, coordinator decision of 17 Dec (class 7, resource): the server refuses an editor field with more
// than 1000 problems, so a file whose language tools report more sends 1000, its errors before its warnings, and the
// line under the message counts what was sent. Mutations: drop the cap, or keep the editor's order.
const open = { path: "/work/src/app.ts", language: "typescript" }
const diagnostics = [
  ...Array.from({ length: 1200 }, (_, index) => ({
    line: index + 1,
    column: 1,
    severity: "warning" as const,
    message: "w",
  })),
  ...Array.from({ length: 300 }, (_, index) => ({
    line: index + 1,
    column: 2,
    severity: "error" as const,
    message: "e",
  })),
]

test("a file with more problems than the cap sends the cap, errors first", () => {
  const sent = outgoing({ file: false, problems: true }, { file: open, problems: { file: "src/app.ts", diagnostics } })
  const problems = sent?.problems ?? []
  expect(problems).toHaveLength(1000)
  expect(problems.slice(0, 300).every((item) => item.severity === "error")).toBe(true)
  expect(problems.slice(300).every((item) => item.severity === "warning")).toBe(true)
  // Within a severity the editor's order is kept.
  expect(problems.slice(0, 3).map((item) => item.line)).toEqual([1, 2, 3])
  expect(problems.slice(300, 303).map((item) => item.line)).toEqual([1, 2, 3])
  expect(sent && contextLine("src/app.ts", sent)).toBe("1000 problems in src/app.ts")
})

test("a file at or under the cap sends every problem", () => {
  const sent = outgoing(
    { file: false, problems: true },
    { file: open, problems: { file: "src/app.ts", diagnostics: diagnostics.slice(500) } },
  )
  expect(sent?.problems).toHaveLength(1000)
})
