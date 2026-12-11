import { afterAll, describe, expect, test } from "bun:test"
import { classify, type Classified } from "../src/framework/argv"
import { runOrb } from "./fixture/orb"
import { PrintBooleanFlags, RootValueFlags, Subcommands } from "../src/commands/commands"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// The words of the message are exactly the tokens that follow the flags: the parser sees each boolean flag in its inline
// form, so a word such as yes or run can never be taken for a value or a subcommand.
const printed = (argv: string[]) => {
  const line = classify(argv)
  if (line.mode !== "print") throw new Error(`expected a print line, got ${line.mode}`)
  return line.args
}

test.each([
  [["-p", "run", "the", "tests"], ["--print=true", "run", "the", "tests"]],
  [["-p", "debug", "x"], ["--print=true", "debug", "x"]],
  [["-p", "yes", "do", "it"], ["--print=true", "yes", "do", "it"]],
  [["-pc", "yes"], ["--print=true", "--continue=true", "yes"]],
  [["--model", "x/y", "-p", "fix", "it"], ["--model", "x/y", "--print=true", "fix", "it"]],
  [["fix it", "-p"], ["fix it", "--print=true"]],
  [["--print", "service", "stop"], ["--print=true", "service", "stop"]],
  [["--standalone", "-p", "yes"], ["--standalone=true", "--print=true", "yes"]],
  [["-pm", "x/y", "run", "it"], ["--print=true", "-m", "x/y", "run", "it"]],
  [["-p", "--", "--foo", "bar"], ["--print=true", "--", "--foo", "bar"]],
  [["-p", "x", "--", "-p", "run"], ["--print=true", "x", "--", "-p", "run"]],
  [["--title", "-p", "-p", "x"], ["--title", "-p", "--print=true", "x"]],
  [["-p"], ["--print=true"]],
  [["-p", "--max-turns", "3", "yes"], ["--print=true", "--max-turns", "3", "yes"]],
  [["--max-cost", "0.5", "-p", "run"], ["--max-cost", "0.5", "--print=true", "run"]],
  [["-p", "--thinking", "yes"], ["--print=true", "--thinking=true", "yes"]],
  [["-p", "--bare=false", "x"], ["--print=true", "--bare=false", "x"]],
  [["-p", "--no-thinking", "yes", "do", "it"], ["--print=true", "--thinking=false", "yes", "do", "it"]],
  [["-p", "--thinking", "false", "yes"], ["--print=true", "--thinking=true", "false", "yes"]],
  [["-p", "--bare", "true", "or", "false:"], ["--print=true", "--bare=true", "true", "or", "false:"]],
  [["-p", "-c", "false", "story"], ["--print=true", "--continue=true", "false", "story"]],
  [["--print", "no", "x"], ["--print=true", "no", "x"]],
  [["-p", "--constructor", "x"], ["--print=true", "--constructor", "x"]],
  [["-s=abc", "-p", "run"], ["-s=abc", "--print=true", "run"]],
  [["-p", "--settings", "s.json", "hello"], ["--print=true", "--settings", "s.json", "hello"]],
])("%j is a print line", (argv, expected) => {
  expect(printed(argv)).toEqual(expected)
})

test.each([
  [["run", "-p"]],
  [["run", "-p", "say ok"]],
  [["eval", "s", "--resume", "x"]],
  [["mcp", "add", "x", "--", "server", "-p"]],
  [["--standalone", "run", "-p", "yes"]],
  [["--server", "-p", "run", "a"]],
  [["-s=abc", "run", "-p"]],
  [["--standalone", "true", "run", "-p"]],
  [["--standalone", "yes", "serve", "-p"]],
  [["-c", "false", "run", "-p"]],
  [["--", "-p"]],
  [["service", "start"]],
  [["dir"]],
  [[]],
])("%j is left to the root command unchanged", (argv) => {
  expect(classify(argv)).toEqual({ mode: "root", args: argv })
})

test("a subcommand name is any command the root dispatches on", () => {
  for (const name of Subcommands) expect(classify([name, "-p"]).mode).toBe("root")
  expect(Subcommands).toContain("run")
  expect(Subcommands).toContain("debug")
})

async function helpFlags(args: string[]) {
  const help = (await runOrb(args)).stdout
  return help.split(/\r?\n/).flatMap((line) => {
    // A flag can list a second long name as its alias, such as `--max-steps, --max-turns`.
    const match = line.match(
      /^ {2}--([\w-]+)(?:, (?:-(\w)|--([\w-]+)))?(?: (string|integer|float|number|choice|<[^>]+>))?(?: {2,}|$)/,
    )
    if (!match) return []
    const value = match[4] !== undefined
    return [
      { long: match[1], short: match[2], value },
      ...(match[3] ? [{ long: match[3], short: undefined, value }] : []),
    ]
  })
}

// clients-ux-19-p2: the `--auto` of each command that runs a workflow or a suite says that it starts agents in the bypass
// permission mode, where it said that it approves what they ask. The flow commands name the agents that set `auto` as
// well, since without `--auto` none of them starts in bypass (clients-ux-52-p2, the coordinator decision of 11 Dec).
// Mutation: restore the old text, and each row fails.
test.each([
  [["flow", "run", "--help"], "Run the agents that set permissions to auto, or set none, in the bypass permission mode"],
  [["flow", "resume", "--help"], "Run the agents that set permissions to auto, or set none, in the bypass permission mode"],
  [["eval", "--help"], "Run the tasks' agents in the bypass permission mode"],
])("orb %p describes --auto as the bypass permission mode", async (args, text) => {
  const help = (await runOrb(args)).stdout.split(/\r?\n/)
  expect(help.filter((line) => /^ {2}--auto\b/.test(line)).map((line) => line.replace(/^ {2}--auto +/, ""))).toEqual([
    text,
  ])
})

// `orb -p --help` lists what a print line is parsed with, and `orb --help` is what a person reads first, so both are checked.
test("the flag tables match the flags that orb --help and orb -p --help print", async () => {
  const root = await helpFlags(["--help"])
  const print = await helpFlags(["-p", "--help"])

  const values = [...root, ...print].filter((flag) => flag.value)
  // --rewind-files takes a value that the help does not print, and --append-system-prompt-file is left out of the help.
  expect(
    [...new Set([...values.map((flag) => flag.long), "rewind-files", "append-system-prompt-file"])].sort(),
  ).toEqual(
    [...RootValueFlags.long].sort(),
  )
  expect([...new Set(values.flatMap((flag) => (flag.short ? [flag.short] : [])))].sort()).toEqual(
    [...RootValueFlags.short].sort(),
  )
  // Apart from the ones every command has, the booleans a print line prints are exactly the ones -p rewrites, and the
  // root help lists only ones of those.
  const builtin = ["help", "version", "wizard"]
  const booleans = (flags: typeof root) => flags.filter((flag) => !flag.value && !builtin.includes(flag.long))
  // yolo is an alias of --dangerously-skip-permissions that the help does not print.
  const hidden = ["yolo"]
  expect(booleans(print).map((flag) => flag.long).sort()).toEqual(
    Object.keys(PrintBooleanFlags)
      .filter((name) => !hidden.includes(name))
      .sort(),
  )
  for (const flag of [...booleans(print), ...booleans(root)]) {
    expect(Object.keys(PrintBooleanFlags)).toContain(flag.long)
    expect(PrintBooleanFlags[flag.long]).toBe(flag.short)
  }
}, CLI_STALL_LIMIT)

// The parser has no optional values, so a -r or --resume with nothing after it is rewritten to an empty value, which is
// how a line asks for the session list. It is rewritten on the interface, on `orb run` and on a print line, and nowhere else.
test.each([
  [["-r"], ["--resume="]],
  [["--resume"], ["--resume="]],
  [["-r", "--standalone"], ["--resume=", "--standalone"]],
  [["--resume", "-c"], ["--resume=", "-c"]],
  [["-cr"], ["-c", "--resume="]],
  [["--standalone", "-r"], ["--standalone", "--resume="]],
  [["run", "-r"], ["run", "--resume="]],
  [["run", "hi", "--resume", "--format", "json"], ["run", "hi", "--resume=", "--format", "json"]],
  [["-r", "--", "x"], ["--resume=", "--", "x"]],
  // The interface takes a directory as its first word, which is not a subcommand.
  [[".", "-r"], [".", "--resume="]],
  [["/some/dir", "--resume"], ["/some/dir", "--resume="]],
  [["dir", "-r", "--standalone"], ["dir", "--resume=", "--standalone"]],
])("%j gets an empty resume value on the interface and on run", (argv, expected) => {
  expect(classify(argv)).toEqual({ mode: "root", args: expected })
})

test.each([
  [["-p", "-r"], ["--print=true", "--resume="]],
  [["-r", "-p", "hi"], ["--resume=", "--print=true", "hi"]],
  [["-pr"], ["--print=true", "--resume="]],
  [["-p", "--resume", "--bare", "hi"], ["--print=true", "--resume=", "--bare=true", "hi"]],
])("%j gets an empty resume value on a print line", (argv, expected) => {
  expect(printed(argv)).toEqual(expected)
})

test.each([
  [["-r", "ses_abc"]],
  [["--resume", "ses_abc"]],
  [["--resume=ses_abc"]],
  [["--resume="]],
  [["-r=x"]],
  [["--title", "-r"]],
  [["eval", "s", "--resume", "x"]],
  [["flow", "resume", "-r"]],
  [["mcp", "add", "x", "--", "server", "-r"]],
  [["run", "x", "--", "-r"]],
])("%j keeps its resume flag as typed", (argv) => {
  expect(classify(argv)).toEqual({ mode: "root", args: argv })
})

test.each([
  [["-p", "-r", "ses_abc", "hi"], ["--print=true", "-r", "ses_abc", "hi"]],
  [["-p", "--resume", "fix", "it"], ["--print=true", "--resume", "fix", "it"]],
  [["-p", "x", "--", "-r"], ["--print=true", "x", "--", "-r"]],
])("%j takes the word after -r as its value on a print line", (argv, expected) => {
  expect(printed(argv)).toEqual(expected)
})

// A word after a bare flag that widens what runs would be sent as part of the message on a print line, while
// `orb run` reads it as the flag's value: the line is refused instead of guessing.
const widening = ["--trust", "--auto", "--yolo", "--dangerously-skip-permissions"]
const literalWords = ["false", "no", "0", "off", "n", "true", "yes"]

test.each(widening.flatMap((flag) => literalWords.map((word) => [flag, word] as const)))(
  "orb -p %s %s is a usage error",
  (flag, word) => {
    expect(classify(["-p", flag, word, "fix", "it"]).mode).toBe("usage")
    // The flag may come before -p.
    expect(classify([flag, word, "-p", "fix"]).mode).toBe("usage")
  },
)

test.each(widening)("orb -p %s keeps its inline and bare forms", (flag) => {
  expect(printed(["-p", `${flag}=false`, "fix"])).toEqual(["--print=true", `${flag}=false`, "fix"])
  expect(printed(["-p", flag, "--model", "x/y", "fix"])).toEqual(["--print=true", `${flag}=true`, "--model", "x/y", "fix"])
  // On an ordinary line the word is the flag's value, which is what `orb run` does too.
  expect(classify(["run", flag, "false", "fix"]).mode).toBe("root")
})

// clients-ux-3 C3 (FU-M2-028, spec D5): print is a flag with no value. `-p`, `--print` and a cluster of short flags that
// holds `p` are a print line; any spelling that gives it a value, `false` included, or turns it off is a usage error
// with one line, before any server starts. The tokens after `--` are never looked at.
const printValues = [
  ["--print=x", "hi"],
  ["--print=false", "hi"],
  ["--print=true", "hi"],
  ["--print=", "hi"],
  ["-p=1", "hi"],
  ["-cp=1", "hi"],
  ["--no-print", "hi"],
  ["--model", "x/y", "--print=yes", "hi"],
]

describe("print takes no value", () => {
  test.each(printValues.map((argv) => [argv]))("%j is a usage error", (argv) => {
    expect(classify(argv)).toEqual({ mode: "usage", message: "--print takes no value" })
  })

  test.each([
    [["-p", "hi"], ["--print=true", "hi"]],
    [["--print", "hi"], ["--print=true", "hi"]],
    [["-cp", "hi"], ["--continue=true", "--print=true", "hi"]],
  ])("%j is a print line", (argv, expected) => {
    expect(printed(argv)).toEqual(expected)
  })

  test("a print spelling after -- is an operand", () => {
    expect(classify(["hi", "--", "--print=x"])).toEqual({ mode: "root", args: ["hi", "--", "--print=x"] })
  })

  // A cluster whose letters are not all booleans ends with the letter that takes the value, which is not print: `-m`
  // takes `p=x` as the model.
  test("control: -mp=x gives the value to -m, not to print", () => {
    expect(classify(["-mp=x", "hi"])).toEqual({ mode: "root", args: ["-mp=x", "hi"] })
  })

  // A cluster of booleans whose last letter is not print gives the value to that letter. Mutation: treating every
  // all-boolean cluster with a value as print's makes `-c=1` a usage error.
  test("control: -c=1 gives the value to -c, not to print", () => {
    expect(classify(["-c=1", "hi"])).toEqual({ mode: "root", args: ["-c=1", "hi"] })
  })

  // Where a bare -p would not make the line a print line, a print spelling with a value is the subcommand's to read.
  test.each<[string[], Classified]>([
    [["run", "hi", "--print=x"], { mode: "root", args: ["run", "hi", "--print=x"] }],
    [["serve", "-p=4096"], { mode: "root", args: ["serve", "-p=4096"] }],
    [["--print=x", "run", "hi"], { mode: "usage", message: "--print takes no value" }],
  ])("after a subcommand, %j is left to it; before one, it is a usage error", (argv, expected) => {
    expect(classify(argv)).toEqual(expected)
  })

  // A print flag before a first word that names a subcommand makes the line a print line, and on a print line every
  // valued print spelling is refused wherever it sits: each print spelling × subcommand word × valued spelling, after
  // the word and after a message word. Mutation: dropping `prints` from the valued check in argv.ts starts these runs.
  const afterSubcommandWord = [["-p"], ["--print"], ["-cp"]].flatMap((starter) =>
    ["run", "serve"].flatMap((word) =>
      ["--print=false", "--print=x", "--print=", "--no-print", "-p=1", "-cp=1"].flatMap((spelling) => [
        [...starter, word, spelling],
        [...starter, word, "hi", spelling],
      ]),
    ),
  )
  test.each(afterSubcommandWord.map((argv) => [argv]))(
    "%j is a print line with a valued print: a usage error",
    (argv) => {
      expect(classify(argv)).toEqual({ mode: "usage", message: "--print takes no value" })
    },
  )

  // A print flag after the subcommand word is the subcommand's, so the line does not print and a valued print after it
  // is the subcommand's too. Mutation: testing only that a print flag is there, not where, refuses these.
  test.each([[["run", "-p", "--print=x"]], [["serve", "-p", "-p=4096"]], [["run", "--print", "hi", "--no-print"]]])(
    "control: %j is left to the subcommand",
    (argv) => {
      expect(classify(argv)).toEqual({ mode: "root", args: argv })
    },
  )

  test.each([
    [["--print=x", "--output-format", "json", "hi"], "--print takes no value", "json"],
    [["--output-format=stream-json", "--print=x", "hi"], "--print takes no value", "stream-json"],
    [
      ["-p", "--trust", "false", "x", "--output-format=json"],
      "write --trust or --trust=false: a word after --trust is ambiguous on a print line",
      "json",
    ],
    [["--print=x", "hi"], "--print takes no value", undefined],
    // A line that ends in --output-format names no format. Mutation: reading the token after it without checking it is
    // there throws instead of giving the usage error.
    [["--print=x", "hi", "--output-format"], "--print takes no value", undefined],
  ])("the usage error of %j names the output format the line asks for", (argv, message, format) => {
    expect(classify(argv)).toStrictEqual({ mode: "usage", message, format })
  })

  // The real `orb`, pointed at a server that only counts what reaches it: a usage error reaches nothing, and the plain
  // forms are print lines that connect to it.
  const reached: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      reached.push(new URL(request.url).pathname)
      return new Response("Not found", { status: 404 })
    },
  })
  afterAll(() => server.stop(true))
  const at = () => ["--server", `http://127.0.0.1:${server.port}`]

  test.each([
    ...printValues.map((argv) => [argv]),
    [["-p", "run", "--print=false"]],
    [["-p", "serve", "--print=x"]],
    [["-cp", "run", "hi", "--no-print"]],
    [["--print", "serve", "-p=1"]],
  ])(
    "orb %j exits 1 with one line before any server starts",
    async (argv) => {
      const before = reached.length
      const result = await runOrb([...at(), ...argv])
      expect({ code: result.exitCode, stderr: result.stderr.trim(), stdout: result.stdout }).toEqual({
        code: 1,
        stderr: "--print takes no value",
        stdout: "",
      })
      expect(reached.length - before).toBe(0)
    },
    CLI_STALL_LIMIT,
  )

  // Each usage error a line can give, in each format that reports a run as JSON: exactly one result line on stdout that
  // carries the message as its error, nothing on stderr, exit 1, and the server never reached. Mutations: dropping
  // either format from index.ts prints the text line on stderr instead; dropping `format` from the ambiguity error in
  // argv.ts does the same for its rows.
  test.each([
    [["--print=x", "--output-format", "json", "hi"], "--print takes no value"],
    [["--print=x", "--output-format", "stream-json", "hi"], "--print takes no value"],
    [
      ["-p", "--output-format", "json", "--trust", "false", "hi"],
      "write --trust or --trust=false: a word after --trust is ambiguous on a print line",
    ],
    [
      ["-p", "--output-format=stream-json", "--trust", "false", "hi"],
      "write --trust or --trust=false: a word after --trust is ambiguous on a print line",
    ],
  ])("orb %j reports its usage error as one result line", async (argv, message) => {
    const before = reached.length
    const result = await runOrb([...at(), ...argv])
    const lines = result.stdout.trim().split(/\r?\n/)
    expect({ code: result.exitCode, stderr: result.stderr.trim(), lines: lines.length }).toEqual({
      code: 1,
      stderr: "",
      lines: 1,
    })
    expect(JSON.parse(lines[0] ?? "")).toMatchObject({ type: "result", is_error: true, error: message })
    expect(reached.length - before).toBe(0)
  }, CLI_STALL_LIMIT)

  test.each([[["-p", "hi"]], [["--print", "hi"]], [["-cp", "hi"]]])(
    "control: orb %j is a print line that reaches the server",
    async (argv) => {
      const before = reached.length
      const result = await runOrb([...at(), ...argv])
      expect(result.stderr).not.toContain("--print takes no value")
      expect(reached.length - before).toBeGreaterThan(0)
    },
    CLI_STALL_LIMIT,
  )
})
