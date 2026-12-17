import { expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { EditorContext } from "../src/prompt.js"

// clients-ux-21 part 3 (FU-M4-35): the problems the editor reports ride in the prompt's editor field, so the field's
// decoder is where a client's problem rows are checked. Lines and columns are 1-based, and the severity is one of the
// editor's four. Mutations: accept a 0 line or column, accept any severity, make the message optional, or require the code or the
// source.
const decode = Schema.decodeUnknownOption(EditorContext)
const problem = { line: 1, column: 1, severity: "error" as const, message: "m" }

test("an editor field with problems decodes, with the code and the source optional", () => {
  const editor = {
    path: "/p/a.ts",
    problems: [problem, { ...problem, line: 2, column: 4, severity: "hint" as const, code: "2322", source: "ts" }],
  }
  expect(Option.getOrUndefined(decode(editor))).toEqual(editor)
  expect(Option.getOrUndefined(decode({ path: "/p/a.ts" }))).toEqual({ path: "/p/a.ts" })
})

test.each([
  ["a 0 line", { line: 0 }],
  ["a 0 column", { column: 0 }],
  ["a column that is not whole", { column: 1.5 }],
  ["a severity the editor does not have", { severity: "fatal" }],
  ["a message that is not text", { message: 1 }],
  ["no message", { message: undefined }],
])("a problem with %s is refused", (_, change) => {
  expect(Option.isNone(decode({ path: "/p/a.ts", problems: [{ ...problem, ...change }] }))).toBe(true)
})
