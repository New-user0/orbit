// `orb -p` against a real private server and a scripted model: the output formats, the steps and tokens they count,
// usage errors and what reaches a terminal. Every run is a child process of src/index.ts. The model, the root and the
// helpers are in fixture/print-harness.ts.
import { expect, test } from "bun:test"
import path from "node:path"
import { PrintParamFlags } from "../src/commands/commands"
import {
  model,
  root,
  workspace,
  instructions,
  schema,
  orb,
  sent,
  base,
  handIn,
  scripted,
  parseLines,
  raw,
  print,
} from "./fixture/print-harness"
import { CLI_STALL_LIMIT, stallLimit } from "../../core/test/fixture/runner-stall"
import { runProgram } from "../../core/test/fixture/run-program"
import { isolatedEnv } from "./fixture/environment"

test("--output-format json prints one result object with the outcome, the steps and the tokens", async () => {
  const run = await sent(["-p", ...base, "--output-format", "json", "say ok"])

  const lines = run.stdout.trim().split(/\r?\n/)
  expect(lines).toHaveLength(1)
  expect(JSON.parse(lines[0])).toMatchObject({
    type: "result",
    is_error: false,
    outcome: "succeeded",
    result: '{"answer":"ok"}',
    rejected: [],
  })
  const result = JSON.parse(lines[0])
  expect(result.steps).toBeGreaterThanOrEqual(1)
  expect(result.tokens.input).toBeGreaterThan(0)
  expect(result.duration_ms).toBeGreaterThan(0)
  expect(result.sessionID).toStartWith("ses_")
}, CLI_STALL_LIMIT)

// The result's tokens are the turn's, which count a title request too; a titled session sends none, so the figure is the
// step's alone (clients-ux-26 part 3).
test("a failed step is counted in the steps and the tokens", async () => {
  await scripted([{ chunks: ["blocked"], finish: "content_filter" }], async (own, home) => {
    const run = await print(own, home, ["--title", "Fixed title", "say ok"])

    const result = JSON.parse(run.stdout)
    expect(result.steps).toBe(1)
    expect(result.tokens.input).toBe(10)
    expect(result.tokens.output).toBe(2)
    expect(result).toMatchObject({ is_error: true, outcome: "failed", reason: "error" })
    expect(run.code).toBe(1)
  })
}, CLI_STALL_LIMIT)

// clients-ux-26 part 3 (D11, FU-M2-076): `steps` counts the main session's steps, as --max-steps does, so the subagent's
// response is not one of them; its spend is still in the tokens. This expected 3 steps while the client counted the
// subagent's steps with the run's.
test("the steps of a subagent are not the run's, and its tokens are", async () => {
  const call = { name: "Agent", input: { agent: "general", description: "child work", prompt: "answer" } }
  await scripted([{ tool: call }, "from the child", "done"], async (own, home) => {
    // A titled session sends no title request, so the tokens are the three responses' alone.
    const run = await print(own, home, ["--title", "Fixed title", "say ok"])

    expect(own.steps).toHaveLength(3)
    const result = JSON.parse(run.stdout)
    expect({ code: run.code, error: result.error }).toEqual({ code: 0, error: undefined })
    expect(result.steps).toBe(2)
    expect(result.tokens.input).toBe(30)
  })
}, CLI_STALL_LIMIT)

test("stream-json starts with the init line, ends with the result line, and every line parses", async () => {
  const run = await sent(["-p", ...base, "--output-format", "stream-json", "say ok"])

  const lines = parseLines(run.stdout)
  expect(lines[0]).toMatchObject({ type: "init", protocol: 1, model: model.model, version: expect.any(String) })
  expect(path.normalize(String(lines[0].cwd)).toLowerCase()).toBe(path.normalize(workspace).toLowerCase())
  expect(lines.at(-1)).toMatchObject({
    type: "result",
    is_error: false,
    outcome: "succeeded",
    result: '{"answer":"ok"}',
  })
  expect(lines.filter((line) => line.type === "result")).toHaveLength(1)
  expect(lines.filter((line) => line.type === "init")).toHaveLength(1)
  expect(lines[0].sessionID).toBe(lines.at(-1)?.sessionID)
  expect(lines.map((line) => line.type)).toContain("text")
  // Fragments are only printed when they are asked for.
  expect(lines.map((line) => line.type)).not.toContain("text_delta")
}, CLI_STALL_LIMIT)

test("--include-partial-messages prints text fragments that add up to the answer", async () => {
  await scripted([{ chunks: ["Hel", "lo ", "there"] }], async (own, home) => {
    const run = await print(own, home, ["--include-partial-messages", "say hi"], "stream-json")

    const lines = parseLines(run.stdout)
    const deltas = lines.filter((line) => line.type === "text_delta")
    expect(deltas.length).toBeGreaterThan(0)
    expect(deltas.map((line) => line.delta).join("")).toBe("Hello there")
    expect(lines.at(-1)).toMatchObject({ type: "result", result: "Hello there" })
  })
}, CLI_STALL_LIMIT)

test("--include-partial-messages without stream-json is a usage error", async () => {
  const before = model.requests.length

  const run = await orb(["-p", ...base, "--include-partial-messages", "say ok"])

  expect(run.code).toBe(1)
  expect(run.stderr).toContain("--include-partial-messages requires --output-format stream-json")
  expect(model.requests.length).toBe(before)
}, CLI_STALL_LIMIT)

test("--verbose outside the text format is a usage error", async () => {
  const before = model.requests.length

  const runs = await Promise.all(
    ["json", "stream-json"].map((format) => orb(["-p", ...base, "--output-format", format, "--verbose", "say ok"])),
  )

  runs.forEach((run) => {
    expect(run.code).toBe(1)
    expect(run.stderr).toContain("--verbose requires --output-format text")
  })
  expect(model.requests.length).toBe(before)
}, CLI_STALL_LIMIT)

test("JSON in the prose of the answer is not the structured answer: the turn is pushed to hand one in, then fails", async () => {
  // A model that only ever writes prose, whatever the turn asks of it.
  await scripted(['{"answer":"ok"}'], async (own, home) => {
    const text = await print(own, home, ["--json-schema", schema, "say ok"], "text")
    const json = await print(own, home, ["--json-schema", schema, "say ok"])

    expect(text.code).toBe(1)
    expect(text.stdout).toBe("")
    expect(json.code).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({ is_error: true, outcome: "failed", reason: "invalid_output" })
    expect(JSON.parse(json.stdout)).not.toHaveProperty("structured_output")
    // One request, then the turn-end notice asks again up to the cap, for each of the two runs.
    expect(own.steps.length).toBe(18)
  })
}, CLI_STALL_LIMIT)

test("five wrong hand-ins fail the run with the retry subtype, and the override changes the count", async () => {
  const wrong = handIn({ answer: 7 })
  await scripted([wrong], async (own, home) => {
    const text = await print(own, home, ["--json-schema", schema, "say ok"], "text")
    expect(text.code).toBe(1)
    expect(text.stdout).toBe("")
    expect(text.stderr.match(/within 5 attempts/g)).toHaveLength(1)
    expect(own.steps).toHaveLength(5)

    const json = await print(own, home, ["--json-schema", schema, "say ok"])
    expect(JSON.parse(json.stdout)).toMatchObject({
      type: "result",
      is_error: true,
      subtype: "error_max_structured_output_retries",
    })
    expect(JSON.parse(json.stdout)).not.toHaveProperty("structured_output")
    expect(own.steps).toHaveLength(10)

    const two = await orb(
      ["-p", "--standalone", "--model", own.model, "--output-format", "json", "--json-schema", schema, "say ok"],
      undefined,
      home,
      { ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES: "2" },
    )
    expect(JSON.parse(two.stdout)).toMatchObject({ subtype: "error_max_structured_output_retries" })
    expect(own.steps).toHaveLength(12)
  })
}, stallLimit(22.01))

test.each(["abc", "0", "21", "1.5"])("ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES=%s is a usage error", async (value) => {
  const before = model.requests.length

  const result = await orb(
    ["-p", ...base, "--output-format", "json", "--json-schema", schema, "say ok"],
    undefined,
    root,
    { ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES: value },
  )

  expect(result.code).toBe(1)
  expect(JSON.parse(result.stdout)).toMatchObject({ is_error: true })
  expect(result.stdout).toContain("ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES")
  expect(model.requests.length).toBe(before)
}, CLI_STALL_LIMIT)

test("a run whose write was rejected prints one summary on stderr and exits 0", async () => {
  // A file outside the folder of the run needs a permission that nobody can give.
  const target = path.join(root, "rejected.txt")
  const outside = { name: "Write", input: { file_path: target, content: "x" } }
  await scripted([{ tool: outside }, "done"], async (own, home) => {
    const text = await print(own, home, ["say ok"], "text")

    expect(text.code).toBe(0)
    expect(text.stdout.trim()).toBe("done")
    expect(text.stderr).toContain("1 request was auto-rejected: ")
    expect(await Bun.file(target).exists()).toBe(false)
  })
  await scripted([{ tool: outside }, "done"], async (own, home) => {
    const json = await print(own, home, ["say ok"])

    const result = JSON.parse(json.stdout)
    expect(json.code).toBe(0)
    expect(result).toMatchObject({ is_error: false, outcome: "succeeded" })
    expect(result.rejected).toHaveLength(1)
  })
}, CLI_STALL_LIMIT)

test("--verbose shows tool output and one usage line per step on stderr", async () => {
  const call = { name: "Read", input: { file_path: path.join(workspace, "AGENTS.md") } }
  await scripted([{ tool: call }, "done"], async (own, home) => {
    const verbose = await print(own, home, ["--verbose", "say ok"], "text")

    expect(verbose.code).toBe(0)
    expect(verbose.stdout.trim()).toBe("done")
    expect(verbose.stderr).toContain(instructions)
    expect(verbose.stderr.match(/usage: /g)).toHaveLength(2)
  })
  await scripted([{ tool: call }, "done"], async (own, home) => {
    const quiet = await print(own, home, ["say ok"], "text")

    expect(quiet.stderr).not.toContain("usage: ")
    expect(quiet.stderr).not.toContain(instructions)
  })
}, CLI_STALL_LIMIT)

test("--verbose tool output keeps tabs and writes out the characters that act on a terminal", async () => {
  const file = path.join(workspace, "tabbed.txt")
  await Bun.write(file, "col\tone\n\u001b[31mred\u001b[0m\rlone\n")
  const call = { name: "Read", input: { file_path: file } }
  const verbose = await scripted([{ tool: call }, "done"], (own, home) =>
    print(own, home, ["--verbose", "say ok"], "text"),
  )

  expect(verbose.stderr).toContain("col\tone")
  expect(verbose.stderr).toContain("\\x1b[31mred")
  expect(verbose.stderr).not.toContain("\u001b[31m")
  // A lone carriage return breaks the line instead of overwriting the one before it.
  expect(verbose.stderr).not.toMatch(/\[0m\\x0d/)
  expect(verbose.stderr).toMatch(/\[0m\r?\n\s*lone/)
}, CLI_STALL_LIMIT)

test("a hostile tool name reaches no terminal or reader as a control character", async () => {
  const hostile = "evil\u001b]0;pwned\u0007\u009b31m x"
  const stream = await scripted([{ tool: { name: hostile, input: {} } }, "done"], (own, home) =>
    print(own, home, ["say ok"], "stream-json"),
  )
  // Its own script, so that the text run calls the tool as well; a shared script would answer it with "done" only.
  const text = await scripted([{ tool: { name: hostile, input: {} } }, "done"], (own, home) =>
    print(own, home, ["--verbose", "say ok"], "text"),
  )
  const control = await scripted([{ tool: { name: "plain_name", input: {} } }, "done"], (own, home) =>
    print(own, home, ["--verbose", "say ok"], "text"),
  )

  // Every line is one JSON value with no raw control or separator character, and the name is still what the model sent.
  stream.stdout
    .trim()
    .split(/\r?\n/)
    .forEach((line) => expect(raw.test(line)).toBe(false))
  expect(parseLines(stream.stdout).some((line) => JSON.stringify(line).includes("evil"))).toBe(true)
  // What reaches the terminal is the text with the characters written out, never the sequence that sets a title.
  expect(text.stderr).toContain("evil\\x1b]0;pwned\\x07")
  expect(text.stderr).not.toContain("\u001b]0;")
  expect(text.stderr).not.toContain("\u0007")
  expect(text.stderr).not.toContain("\u009b")
  // The control run shows that the tool is called and printed, so the absence above is the escaping's doing.
  expect(control.stderr).toContain("plain_name")
}, CLI_STALL_LIMIT)

test("-p reads a piped message, and with no message at all it fails", async () => {
  const before = model.steps.length
  const piped = await orb(["-p", ...base], "from stdin")
  const none = await orb(["-p", ...base])
  const noneJson = await orb(["-p", ...base, "--output-format", "json"])

  expect(piped.code).toBe(0)
  expect(model.steps.slice(before).map((step) => step.user)).toEqual(["from stdin"])
  expect(none.code).toBe(1)
  expect(none.stderr).toContain("You must provide a message")
  expect(noneJson.code).toBe(1)
  expect(noneJson.stdout.trim().split(/\r?\n/)).toHaveLength(1)
  expect(JSON.parse(noneJson.stdout)).toMatchObject({ type: "result", is_error: true })
}, CLI_STALL_LIMIT)

// Every flag that only a printed run uses, with a value where it takes one. A new one that is not listed in the root
// handler runs the interface with no limit and no warning, so this list is the one to extend.
const printedRunFlags: ReadonlyArray<readonly [string, ...string[]]> = [
  ["--output-format", "json"],
  ["--input-format", "stream-json"],
  ["--json-schema", "schema.json"],
  ["--file", "a.txt"],
  ["--title", "x"],
  ["--bare"],
  ["--include-partial-messages"],
  ["--tool-labels"],
  ["--prompt-suggestions"],
  ["--verbose"],
  ["--thinking"],
  ["--max-steps", "2"],
  ["--max-turns", "2"],
  ["--max-cost", "1"],
  ["--max-tokens", "100"],
  ["--fallback-model", "a/b"],
  ["--rewind-files", "msg_x"],
]

test("a flag of a printed run without -p is a usage error", async () => {
  const before = model.requests.length

  for (const [flag, ...value] of printedRunFlags) {
    const result = await orb([flag, ...value])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`${flag === "--max-turns" ? "--max-steps" : flag} can only be used with -p`)
  }
  expect(model.requests.length).toBe(before)
}, stallLimit(89.68))

// --model and --agent are flags of the interface too, so a plain run takes them and refuses only the rest.
test("the flags that the interface also takes are not refused without -p", async () => {
  const result = await orb(["--model", "a/b", "--agent", "build", "--max-steps", "2"])
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("--max-steps can only be used with -p")
  expect(result.stderr).not.toContain("--model")
  expect(result.stderr).not.toContain("--agent")
}, CLI_STALL_LIMIT)

// One hostile string per sink of `renderTool`: the inline title, the description, the block title and the block body.
// Each tool succeeds, so the line that is drawn is the one for a finished call and not the failed line.
// A shell row names the session shell in the config. Left to the host, the session offers the shell tool as PowerShell
// wherever no SHELL is set (GitHub's Windows runner), and a row written for Bash would see its call refused.
const evil = "e\u001b]0;pwned\u0007\u009b31m"
const sinks: Array<{
  sink: string
  name: string
  shell?: string
  input: (value: string) => Record<string, unknown>
  hostile: string
  escaped: string
  // What only a finished call prints for the plain value, so a refused or missing tool fails the row.
  ran: RegExp
}> = [
  {
    sink: "inline title",
    name: "Grep",
    input: (value) => ({ pattern: value }),
    hostile: evil,
    escaped: "e\\x1b]0;pwned\\x07",
    ran: /Grep "plain" .*0 matches/,
  },
  {
    sink: "description",
    name: "Read",
    input: (value) => ({ file_path: path.join(workspace, "AGENTS.md"), note: value }),
    hostile: evil,
    escaped: "e\\x1b]0;pwned\\x07",
    ran: /Read AGENTS\.md .*\[note=plain\]/,
  },
  // The command is the title of the block; a comment keeps the shell from running the characters.
  {
    sink: "block title",
    name: "Bash",
    shell: "bash",
    input: (value) => ({ command: `echo marker # ${value}`, description: "marker" }),
    hostile: evil,
    escaped: "e\\x1b]0;pwned\\x07",
    ran: /^marker\r?$/m,
  },
  // The shell writes the escape sequence itself, so the title holds only its spelling and the output holds the bytes.
  {
    sink: "block body",
    name: "Bash",
    shell: "bash",
    input: (value) => ({ command: `printf '${value}\\n'`, description: "marker" }),
    hostile: "e\\033]0;pwned\\007\\233",
    escaped: "e\\x1b]0;pwned\\x07",
    ran: /^plain\r?$/m,
  },
  // Windows PowerShell is on every Windows host, and there the shell tool is offered under its name.
  ...(process.platform === "win32"
    ? [
        {
          sink: "block title",
          name: "PowerShell",
          shell: "powershell",
          input: (value: string) => ({ command: `Write-Output marker # ${value}`, description: "marker" }),
          hostile: evil,
          escaped: "e\\x1b]0;pwned\\x07",
          ran: /^marker\r?$/m,
        },
        // Windows PowerShell 5.1 has no escape for ESC in a string, so the command builds the characters from their codes.
        {
          sink: "block body",
          name: "PowerShell",
          shell: "powershell",
          input: (value: string) => ({ command: `Write-Output ${value}`, description: "marker" }),
          hostile: '("e" + [char]27 + "]0;pwned" + [char]7 + [char]0x9b)',
          escaped: "e\\x1b]0;pwned\\x07",
          ran: /^plain\r?$/m,
        },
      ]
    : []),
]

test.each(sinks)(
  "a hostile $name input reaches no terminal through the $sink",
  async (row) => {
    const call = (value: string) =>
      scripted([{ tool: { name: row.name, input: row.input(value) } }, "done"], async (own, home) => {
        if (row.shell) {
          const file = path.join(home, "config", "orbit.json")
          await Bun.write(file, JSON.stringify({ ...(await Bun.file(file).json()), shell: row.shell }))
        }
        return print(own, home, ["--yolo", "say ok"], "text")
      })
    const run = await call(row.hostile)
    const control = await call("plain")

    // The control: the tool was offered under this name and finished, so the absence below is the escaping's doing.
    const shown = control.stdout + control.stderr
    expect(shown).toMatch(row.ran)
    expect(shown).not.toContain("✗")
    const printed = run.stdout + run.stderr
    expect(printed).not.toContain("✗")
    expect(printed).toContain(row.escaped)
    // The interface's own colors are escape sequences too, so only what a tool could inject is looked for.
    expect(printed).not.toContain("\u001b]")
    expect(printed).not.toContain("\u0007")
    expect(printed).not.toContain("\u009b")
  },
  CLI_STALL_LIMIT,
)
test("the list of printed-run flags covers every flag the root command refuses without -p", () => {
  const listed = new Set(printedRunFlags.map(([flag]) => flag))
  expect(PrintParamFlags.filter((flag) => !listed.has(flag))).toEqual([])
  expect(PrintParamFlags).not.toContain("--model")
  expect(PrintParamFlags).not.toContain("--agent")
})

// The JSON that a command prints for programs from what the store holds: a set-title sequence, a C1 control sequence, DEL
// and a right-to-left override, of which `JSON.stringify` writes out only the first two (class 9). The text that the
// model sent is stored as it came, so a dump writes it out as `\uXXXX`, which `JSON.parse` reads back as the value. Each
// dump also prints a plain value as it was, the control that shows the stored values reached it.
const stored = "e\u001b]0;pwned\u0007\u009b31m\u007f\u202eend"
const storedDumps: Array<{
  command: string
  dump: (home: string, sessionID: string) => Promise<{ code: number; stdout: string }>
}> = [
  {
    command: "orb session export",
    dump: (home, sessionID) => orb(["session", "export", sessionID, "--standalone"], undefined, home),
  },
  { command: "orb stats", dump: (home) => orb(["stats", "--json", "--all", "--standalone"], undefined, home) },
  {
    command: "orb auth export",
    dump: async (home) => {
      const credential = (id: string, label: string) => ({
        id,
        integrationID: "dump",
        label,
        active: false,
        value: { type: "key", key: "k" },
      })
      const imported = await orb(
        ["auth", "import", "--standalone"],
        JSON.stringify([credential("cred_stored", stored), credential("cred_plain", "plain_name")]),
        home,
      )
      expect({ code: imported.code, stderr: imported.stderr }).toEqual({
        code: 0,
        stderr: expect.stringContaining("Imported 2 credentials"),
      })
      return orb(["auth", "export", "--standalone"], undefined, home)
    },
  },
]

// Every string that a JSON value holds, at any depth.
const strings = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  if (value === null || typeof value !== "object") return []
  return Object.values(value).flatMap(strings)
}

test.each(storedDumps)(
  "$command prints a hostile stored value with no control character, as JSON that parses back to it",
  async (row) => {
    // A session that called a tool by the hostile name, then one by a plain name, and answered with the hostile text.
    const replies = [{ tool: { name: stored, input: {} } }, { tool: { name: "plain_name", input: {} } }, stored]
    const output = await scripted(replies, async (own, home) => {
      const run = await print(own, home, ["say ok"], "stream-json")
      expect(run.code).toBe(0)
      return row.dump(home, String(parseLines(run.stdout).at(-1)?.sessionID))
    })

    expect(output.code).toBe(0)
    expect(output.stdout.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
    expect(strings(JSON.parse(output.stdout))).toContain(stored)
    expect(output.stdout).toContain('"plain_name"')
  },
  CLI_STALL_LIMIT,
)

// The same stored values in the text that a command prints for a person: a tool's name in `orb stats --tools`, and a
// credential's label in `orb auth list` as text and as JSON (class 9). `plain` writes the control characters out as
// escapes, `json` as `\uXXXX`, and the plain row beside the hostile one shows the answer reached the output.
const siblingDumps: Array<{
  command: string
  json: boolean
  dump: (home: string) => Promise<{ code: number; stdout: string }>
}> = [
  {
    command: "orb stats --tools",
    json: false,
    dump: (home) => orb(["stats", "--tools", "--all", "--standalone"], undefined, home),
  },
  ...[false, true].map((asJson) => ({
    command: `orb auth list${asJson ? " --format json" : ""}`,
    json: asJson,
    dump: async (home: string) => {
      const credential = (id: string, label: string) => ({
        id,
        integrationID: "openrouter",
        label,
        active: false,
        value: { type: "key", key: "k" },
      })
      const imported = await orb(
        ["auth", "import", "--standalone"],
        JSON.stringify([credential("cred_stored", stored), credential("cred_plain", "plain_name")]),
        home,
      )
      expect(imported.code).toBe(0)
      return orb(["auth", "list", ...(asJson ? ["--format", "json"] : []), "--standalone"], undefined, home)
    },
  })),
]

test.each(siblingDumps)(
  "$command prints a hostile stored value with no control character",
  async (row) => {
    const replies = [{ tool: { name: stored, input: {} } }, { tool: { name: "plain_name", input: {} } }, stored]
    const output = await scripted(replies, async (own, home) => {
      const run = await print(own, home, ["say ok"], "stream-json")
      expect(run.code).toBe(0)
      return row.dump(home)
    })

    expect(output.code).toBe(0)
    expect(output.stdout.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
    expect(output.stdout).toContain("plain_name")
    if (row.json) expect(strings(JSON.parse(output.stdout))).toContain(stored)
    else expect(output.stdout).toContain("\\x1b]0;pwned")
  },
  CLI_STALL_LIMIT,
)

// sweep-m6-b-runner-3 (FU-M3-216): a schema with a `$ref`, `pattern` or `patternProperties` is checked in a Worker
// with a 10 s deadline, off the private server's event loop; past the deadline the hand-in is rejected and counts as an
// attempt. Each run is `orb run` killed at a deadline, because a check that never ends on the server's event loop would
// hold the child forever.

/** `orb run` against a model of its own, in the environment `orb` gives every run, killed if it never ends. */
async function orbRun(own: { readonly model: string }, home: string, args: string[]) {
  const command = [process.execPath, "run", "src/index.ts", "run", "--standalone", "--model", own.model, ...args]
  const run = await runProgram(command, {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(home, {
      USERPROFILE: home,
      ORBIT_DEV_DIRECTORY: workspace,
      ORBIT_CONFIG: undefined,
      ORBIT_CONFIG_CONTENT: undefined,
      OLLAMA_CONTEXT_LENGTH: undefined,
    }),
    deadline: CLI_STALL_LIMIT - 10_000,
  })
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }
}

// A person with friends, who are people: a `$ref` tree, so the check runs in a Worker.
const people = {
  type: "object",
  $defs: {
    person: {
      type: "object",
      properties: { name: { type: "string" }, friends: { type: "array", items: { $ref: "#/$defs/person" } } },
      required: ["name"],
    },
  },
  properties: { root: { $ref: "#/$defs/person" } },
  required: ["root"],
}

// T2, CLI half (R3): through `orb run --json-schema`, a wrong answer to a `$ref` tree is rejected with the failure the
// validator names, the model is asked again with it, and the right answer is the run's structured output. The Worker
// runs from the source tree here, as it does under `bun run dev`. Mutation: post an empty failure list from the Worker
// (the wrong answer is the structured output).
test("checks a schema with references or patterns in a Worker and gets the same answer", async () => {
  const right = { root: { name: "Ada", friends: [{ name: "Grace" }] } }
  await scripted([handIn({ root: { name: "Ada", friends: [{ name: 7 }] } }), handIn(right), ""], async (own, home) => {
    const file = path.join(home, "people.json")
    await Bun.write(file, JSON.stringify(people))
    const run = await orbRun(own, home, ["--json-schema", file, "say ok"])

    const result = JSON.parse(run.stdout)
    expect({ code: run.code, error: result.error, structured: result.structured_output }).toEqual({
      code: 0,
      error: undefined,
      structured: right,
    })
    expect(own.steps).toHaveLength(3)
    const asked = JSON.stringify(own.steps[1]!.body.messages)
    expect(asked).toContain("/root/friends/0/name: must be a string, not a number")
  })
}, CLI_STALL_LIMIT)

// T8 (R7): the hand-in on the last step `--max-steps 1` allows is rejected at the 10 s deadline (a 40-level `anyOf`
// chain that `{}` fails, which takes 2^40 walks to check), and the run ends with the step limit: no second request.
// Mutation: retry past the limit (a second request is sent). Before the check had a deadline, the run never ended.
test("a hand-in rejected by the deadline on the last allowed step ends the run at the step limit", async () => {
  const chain = {
    type: "object",
    $ref: "#/$defs/level0",
    $defs: Object.fromEntries([
      ...Array.from({ length: 40 }, (_, index) => [
        `level${index}`,
        { anyOf: [{ $ref: `#/$defs/level${index + 1}` }, { $ref: `#/$defs/level${index + 1}` }] },
      ]),
      ["level40", { required: ["done"] }],
    ]),
  }
  await scripted([handIn({}), handIn({ done: true }), ""], async (own, home) => {
    const file = path.join(home, "chain.json")
    await Bun.write(file, JSON.stringify(chain))
    const run = await orbRun(own, home, ["--max-steps", "1", "--json-schema", file, "say ok"])

    const result = JSON.parse(run.stdout)
    expect({ code: run.code, subtype: result.subtype, steps: result.usage?.steps }).toEqual({
      code: 1,
      subtype: "error_max_steps",
      steps: 1,
    })
    expect(result).not.toHaveProperty("structured_output")
    expect(own.steps).toHaveLength(1)
  })
}, CLI_STALL_LIMIT)
