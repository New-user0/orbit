import { expect, test } from "bun:test"
import { agentsOf, chips, describe, duration, excerpt, phases, rearms, segments, tokens } from "../src/webview/present"

test("reads, searches and edits read as a verb and a path from the workspace folder", () => {
  expect(
    describe(
      {
        type: "tool",
        id: "1",
        name: "read",
        status: "completed",
        input: { path: "/home/me/harness/src/a.ts" },
        output: "1\n2\n3",
      },
      "harness",
    ),
  ).toEqual({ verb: "Read", target: "src/a.ts", meta: "3 lines" })
  expect(
    describe(
      {
        type: "tool",
        id: "2",
        name: "grep",
        status: "completed",
        input: { pattern: "connect(" },
        output: "a.ts:1\nb.ts:2",
      },
      "harness",
    ),
  ).toEqual({ verb: "Search", target: "connect(", meta: "2 results" })
  expect(
    describe(
      {
        type: "tool",
        id: "3",
        name: "edit",
        status: "completed",
        input: { path: "src/a.ts" },
        files: [{ file: "src/a.ts", patch: "", additions: 10, deletions: 3 }],
      },
      "harness",
    ),
  ).toEqual({ verb: "Edit", target: "src/a.ts", add: "+10", del: "−3" })
  expect(
    describe(
      {
        type: "tool",
        id: "3b",
        name: "notebook_edit",
        status: "completed",
        input: { path: "notes/analysis.ipynb" },
        files: [{ file: "notes/analysis.ipynb", patch: "", additions: 2, deletions: 1 }],
      },
      "harness",
    ),
  ).toEqual({ verb: "Edit", target: "notes/analysis.ipynb", add: "+2", del: "−1" })
})

test("a new file is created, and a failing command shows its exit code", () => {
  expect(
    describe(
      {
        type: "tool",
        id: "4",
        name: "write",
        status: "completed",
        input: { path: "src/retry.ts" },
        files: [{ file: "src/retry.ts", patch: "", status: "added", additions: 28 }],
      },
      "harness",
    ),
  ).toMatchObject({ verb: "Create", add: "+28" })
  expect(
    describe(
      {
        type: "tool",
        id: "6",
        name: "write",
        status: "completed",
        input: { path: "hello.txt", content: "hi\nthere\n" },
        output: "Created file successfully: hello.txt",
      },
      "x",
    ),
  ).toMatchObject({ verb: "Create", add: "+2" })
  expect(
    describe(
      { type: "tool", id: "5", name: "shell", status: "completed", input: { command: "bun test\nmore" }, exit: 1 },
      "x",
    ),
  ).toEqual({ verb: "Run", target: "bun test", meta: "exit 1", failed: true })
})

test("background command tools name the command they act on", () => {
  expect(
    describe(
      { type: "tool", id: "7", name: "shell_watch", status: "completed", input: { shellID: "sh_1", pattern: "ready" } },
      "x",
    ),
  ).toEqual({ verb: "Watch", target: "sh_1 for ready" })
  expect(
    describe({ type: "tool", id: "8", name: "shell_stop", status: "completed", input: { shellID: "sh_1" } }, "x"),
  ).toEqual({
    verb: "Stop",
    target: "sh_1",
  })
})

test("a patch excerpt keeps only changed lines", () => {
  const patch = "--- a\n+++ b\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n+more"
  expect(excerpt(patch, 2)).toEqual([
    { kind: "del", text: "old" },
    { kind: "add", text: "new" },
  ])
})

test("inline code and bold are the only markup", () => {
  expect(segments("Use `retry()` **now**, not <b>later</b>")).toEqual([
    { kind: "text", text: "Use " },
    { kind: "code", text: "retry()" },
    { kind: "text", text: " " },
    { kind: "strong", text: "now" },
    { kind: "text", text: ", not <b>later</b>" },
  ])
})

test("a chat's agents come from its workflows and subagent calls, grouped by phase", () => {
  const agents = agentsOf([
    { type: "user", id: "u", text: "go" },
    {
      type: "tool",
      id: "w",
      name: "workflow",
      status: "running",
      agents: [
        {
          sessionID: "a",
          description: "Map",
          agent: "explore",
          status: "completed",
          phase: "Discover",
          started: 0,
          ended: 4000,
          tokens: 1200,
        },
        { sessionID: "b", description: "Fix", agent: "general", status: "running", phase: "Build", started: 1000 },
        {
          sessionID: "c",
          description: "Scan",
          agent: "explore",
          status: "completed",
          phase: "Discover",
          started: 0,
          ended: 2000,
          tokens: 800,
        },
      ],
    },
    { type: "tool", id: "s", name: "subagent", status: "error", input: { description: "Audit", agent: "explore" } },
  ])
  expect(agents.map((agent) => [agent.description, agent.status])).toEqual([
    ["Map", "completed"],
    ["Fix", "running"],
    ["Scan", "completed"],
    ["Audit", "failed"],
  ])
  expect(phases(agents.slice(0, 3)).map((phase) => [phase.name, phase.agents.length])).toEqual([
    ["Discover", 2],
    ["Build", 1],
  ])
  expect(tokens(agents)).toBe(2000)
  expect(duration(agents.slice(0, 3), 75_000)).toBe("1m 15s")
  expect(duration([agents[0]!, agents[2]!], 75_000)).toBe("4s")
})

test("a call under the reference tool names reads like one under the old names", () => {
  const read = (name: string, input: Record<string, unknown>) =>
    describe({ type: "tool", id: "1", name, status: "completed", input, output: "a\nb" }, "harness")
  expect(read("Read", { file_path: "src/a.ts" })).toEqual(read("read", { path: "src/a.ts" }))
  expect(read("Read", { file_path: "src/a.ts" })).toMatchObject({ verb: "Read", target: "src/a.ts" })
  expect(read("Edit", { file_path: "src/a.ts" })).toMatchObject({ verb: "Edit", target: "src/a.ts" })
  expect(read("NotebookEdit", { notebook_path: "n.ipynb" })).toMatchObject({ verb: "Edit", target: "n.ipynb" })
  expect(read("Bash", { command: "bun test" })).toMatchObject({ verb: "Run", target: "bun test" })
  expect(read("Agent", { description: "Look around" })).toMatchObject({ verb: "Agent", target: "Look around" })
})

test("a file tool that carries both field spellings is drawn from the current one", () => {
  const rows = [
    ["read", "file_path"],
    ["write", "file_path"],
    ["edit", "file_path"],
    ["Read", "file_path"],
    ["NotebookEdit", "notebook_path"],
  ] as const
  rows.forEach(([name, current]) =>
    [false, true].forEach((reversed) => {
      const pair: [string, string][] = [
        [current, "/w/real.ts"],
        ["path", "/w/decoy.ts"],
      ]
      const shown = describe(
        { type: "tool", id: "1", name, status: "completed", input: Object.fromEntries(reversed ? pair.reverse() : pair) },
        "w",
      )
      expect(shown.target).toBe("real.ts")
    }),
  )
})

test("the file chip is the base name, on by default, and off when the person's setting says so", () => {
  const workspace = { folder: "w", file: "src/app.ts", includeFile: true }
  expect(chips(workspace, {})).toEqual([expect.objectContaining({ kind: "file", label: "app.ts", on: true })])
  expect(chips({ ...workspace, includeFile: false }, {})).toEqual([
    expect.objectContaining({ kind: "file", label: "app.ts", on: false }),
  ])
  // A click wins over the default, either way.
  expect(chips(workspace, { file: false })[0]?.on).toBe(false)
  expect(chips({ ...workspace, includeFile: false }, { file: true })[0]?.on).toBe(true)
})

test("a selection adds its lines to the file chip, and a single line reads as one", () => {
  const workspace = { folder: "w", file: "src/app.ts", includeFile: true }
  expect(chips({ ...workspace, selection: { file: "src/app.ts", startLine: 3, endLine: 9, startColumn: 1, endColumn: 1 } }, {})[0]?.label).toBe(
    "app.ts:3-9",
  )
  expect(chips({ ...workspace, selection: { file: "src/app.ts", startLine: 4, endLine: 4, startColumn: 1, endColumn: 1 } }, {})[0]?.label).toBe(
    "app.ts:4",
  )
})

test("the problems chip appears only with problems, singular or plural, and starts off", () => {
  const workspace = { folder: "w", file: "src/app.ts", includeFile: true }
  expect(chips(workspace, {}).map((chip) => chip.kind)).toEqual(["file"])
  expect(chips({ ...workspace, problems: { file: "src/app.ts", count: 1 } }, {}).at(-1)).toMatchObject({
    kind: "problems",
    label: "1 problem",
    on: false,
  })
  expect(chips({ ...workspace, problems: { file: "src/app.ts", count: 3 } }, { problems: true }).at(-1)).toMatchObject({
    label: "3 problems",
    on: true,
  })
})

test("with no file there is no file chip", () => {
  expect(chips({ folder: "w", includeFile: true }, {})).toEqual([])
})

test("the file chip comes back for another file or another selection, including other columns on the same lines", () => {
  const selection = { file: "a.ts", startLine: 10, endLine: 10, startColumn: 1, endColumn: 4 }
  const before = { folder: "w", file: "a.ts", selection }
  expect(rearms(before, { ...before })).toBe(false)
  expect(rearms(before, { ...before, selection: { ...selection, startColumn: 5, endColumn: 8 } })).toBe(true)
  expect(rearms(before, { ...before, selection: { ...selection, endLine: 11 } })).toBe(true)
  expect(rearms(before, { folder: "w", file: "a.ts" })).toBe(true)
  expect(rearms(before, { ...before, file: "b.ts" })).toBe(true)
})

// clients-ux-21 part 2, FU-M2-083 (class 9): the row that says what a tool did is drawn from the model's input, the files
// a tool changed and, for a tool Orbit does not know, the name a tool server chose. Each row's text carries a
// right-to-left override (U+202E), which reorders the line, and a C1 control (U+009B starts an escape sequence on a
// terminal that takes 8-bit controls), and both come back written out on one line. Control: the same call with plain
// text is drawn as it is. Mutation: drop `plain` from the target in `describe`, and every row but the MCP tool's name
// fails; drop it from the verb, and that row fails.
const hostile = "a‮b\x9bc"
const written = "a\\u{202e}b\\x9bc"
type Call = { name: string; input: Record<string, unknown>; files?: { file: string; patch: string }[] }
test.each<[string, (text: string) => Call, string, (text: string) => string]>([
  ["a shell command", (s) => ({ name: "Bash", input: { command: `echo ${s}\nsecond` } }), "Run", (s) => `echo ${s}`],
  ["a file the model reads", (s) => ({ name: "Read", input: { file_path: `/w/${s}.txt` } }), "Read", (s) => `/w/${s}.txt`],
  ["a file the model edits", (s) => ({ name: "Edit", input: { file_path: `/w/${s}.txt` } }), "Edit", (s) => `/w/${s}.txt`],
  ["a file the model writes", (s) => ({ name: "Write", input: { file_path: `/w/${s}.txt` } }), "Write", (s) => `/w/${s}.txt`],
  ["a search pattern", (s) => ({ name: "Grep", input: { pattern: s } }), "Search", (s) => s],
  ["a search folder", (s) => ({ name: "Grep", input: { pattern: "x", path: `/w/${s}` } }), "Search", (s) => `x in /w/${s}`],
  ["a find pattern", (s) => ({ name: "Glob", input: { pattern: s } }), "Find", (s) => s],
  ["a URL", (s) => ({ name: "WebFetch", input: { url: `https://example.com/${s}` } }), "Fetch", (s) => `https://example.com/${s}`],
  ["a web query", (s) => ({ name: "WebSearch", input: { query: s } }), "Search", (s) => s],
  ["a subagent's description", (s) => ({ name: "Agent", input: { description: s } }), "Agent", (s) => s],
  ["a workflow's description", (s) => ({ name: "Workflow", input: { description: s } }), "Workflow", (s) => s],
  ["a skill's name", (s) => ({ name: "Skill", input: { name: s } }), "Skill", (s) => s],
  ["a task's subject", (s) => ({ name: "TaskCreate", input: { subject: s } }), "Task", (s) => s],
  ["a plan's reason", (s) => ({ name: "EnterPlanMode", input: { reason: s } }), "Plan", (s) => s],
  ["a background command's ID", (s) => ({ name: "TaskOutput", input: { shellID: s } }), "Output", (s) => s],
  [
    "the files a patch changed",
    (s) => ({ name: "Patch", input: {}, files: [{ file: `/w/${s}.txt`, patch: "" }] }),
    "Edit",
    (s) => `/w/${s}.txt`,
  ],
  ["an MCP tool's first argument", (s) => ({ name: "docs_search", input: { query: s } }), "docs_search", (s) => s],
])("the tool row draws %s written out", (_, call, verb, target) => {
  const draw = (text: string) => describe({ type: "tool", id: "t", status: "completed", ...call(text) }, "")
  expect(draw(hostile)).toMatchObject({ verb, target: target(written) })
  // Control: plain text is drawn as it is.
  expect(draw("abc")).toMatchObject({ verb, target: target("abc") })
})

test("the tool row draws an MCP tool's name written out", () => {
  const draw = (text: string) =>
    describe({ type: "tool", id: "t", name: `docs_${text}`, status: "completed", input: { query: "x" } }, "")
  expect(draw(hostile)).toMatchObject({ verb: `docs_${written}`, target: "x" })
  expect(draw("abc")).toMatchObject({ verb: "docs_abc", target: "x" })
})

// FU-M2-083 (class 9): the agent map names a subagent call by the description and agent the model wrote, written out.
// Control: plain text is drawn as it is. Mutation: drop `plain` from either in `agentsOf`, and its expectation fails.
test("the agent map draws a subagent's description and agent written out", () => {
  expect(
    agentsOf([
      { type: "tool", id: "s", name: "Agent", status: "running", input: { description: hostile, agent: hostile } },
      { type: "tool", id: "c", name: "Agent", status: "running", input: { description: "Review", agent: "reviewer" } },
    ]),
  ).toEqual([
    { sessionID: "s", description: written, agent: written, status: "running" },
    { sessionID: "c", description: "Review", agent: "reviewer", status: "running" },
  ])
})
