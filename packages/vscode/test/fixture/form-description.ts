// clients-ux-21 part 2 round 5 (class 9, the shape of written-out text): where a form field's description goes. The
// picker shows it as the one line `plain` writes, so that line's length decides: up to `formInlineLimit` (200) it is the
// picker's placeholder or prompt, and past it the description opens beside the chat as a document with the lines `body`
// keeps. The two forms differ in length: `plain` writes a line break as two characters, a tab as four and a format or
// separator character as eight, and trims the ends, where `body` keeps each as it is. So each row is a spelling whose
// two forms fall on different sides of the limit, or a boundary, or a control; every field type that asks with a
// placeholder or a prompt is used once. `recovery.test.ts` sends each row as `form.created` to the controller, and
// `extension-review.test.ts` asks the form the controller builds with VS Code's stubbed pickers.
//
// `line` is what the picker shows, `document` what opens beside the chat; a field has at most one of them.
export const formDescriptionRows: ReadonlyArray<{
  readonly name: string
  readonly type: "boolean" | "string" | "number" | "multiselect"
  readonly options?: boolean
  readonly description?: string
  readonly line?: string
  readonly document?: string
}> = [
  // The review finding: 182 characters with their line breaks, 206 on one line.
  {
    name: "a plan of 26 lines, short with its lines and past the limit on one",
    type: "boolean",
    description: "Step 1\n".repeat(26),
    document: "Step 1\n".repeat(26),
  },
  {
    name: "a line break, at the limit on one line",
    type: "string",
    options: true,
    description: `${"x".repeat(197)}\n.`,
    line: `${"x".repeat(197)}\\n.`,
  },
  {
    name: "a line break, one past the limit on one line",
    type: "string",
    options: true,
    description: `${"x".repeat(198)}\n.`,
    document: `${"x".repeat(198)}\n.`,
  },
  {
    name: "Windows line breaks",
    type: "number",
    description: "Step 1\r\n".repeat(26),
    document: "Step 1\n".repeat(26),
  },
  { name: "tabs", type: "string", description: "\tcol".repeat(45), document: "\tcol".repeat(45) },
  {
    name: "zero-width joiners",
    type: "multiselect",
    description: "a‍b ".repeat(30),
    document: "a‍b ".repeat(30),
  },
  {
    name: "line separators",
    type: "string",
    options: true,
    description: "line ".repeat(40),
    document: "line ".repeat(40),
  },
  // Past the limit with its spaces, and four characters once `plain` trims them.
  { name: "spaces at the end", type: "boolean", description: `Plan${" ".repeat(300)}`, line: "Plan" },
  { name: "one line at the limit", type: "string", options: true, description: "x".repeat(200), line: "x".repeat(200) },
  {
    name: "one line past the limit",
    type: "string",
    options: true,
    description: "x".repeat(201),
    document: "x".repeat(201),
  },
  // Controls: escape sequences are as long in both forms, a short description with a line break is the picker's on one
  // line, and a blank or missing one leaves the field's title.
  {
    name: "escape sequences past the limit",
    type: "number",
    description: "\x1b[2J".repeat(50),
    document: "\\x1b[2J".repeat(50),
  },
  { name: "a short description with a line break", type: "boolean", description: "a\nb", line: "a\\nb" },
  { name: "a blank description", type: "string", description: "   ", line: "" },
  { name: "no description", type: "boolean" },
]
