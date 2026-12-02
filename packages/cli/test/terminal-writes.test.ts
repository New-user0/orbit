import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"
import { heldLines } from "../src/util/trust"

// Class 9, for every line the orb CLI writes to a terminal. A value that a server, a file, a plugin, an npm registry or
// a model chose has to pass `plain`, `progress`, `body`, `json` or `jsonLine` (`@orbit/flow/plain`) where it is
// written, or the table below has to say why the value needs none. So a new write of such a value fails here until it
// is escaped or listed with its reason, and the class stays closed when a command is added.
//
// The guard parses each file with TypeScript's own parser, so a string, a template, a comment, a regex literal or JSX
// text cannot hide code from it, and a file the parser cannot read fails. It reads each call that writes to stdout or
// stderr (see `sink`), whatever the spelling of its callee, and keeps the parts of its text that are not literals,
// Orbit's terminal styles, counts or one of those calls. A part that only feeds a call (the array a `map` walks, the
// condition of a `?:`) is not written, so it is not kept. A file that reaches the terminal any other way (a stream or a
// writing function handed on, a stream imported, a member of `process` outside a short read-only list, Effect's Stdio,
// Console or Terminal, a literal 1 or 2 given to a call that writes or opens a file or a stream, a terminal device) is
// listed in `handedOn`.

const src = path.join(import.meta.dir, "..", "src")

// What each file writes without escaping it where it writes it, and why. "Orbit" is a value Orbit made, "typed" is what
// the person typed or set in their own environment, and "escaped" names where the text was escaped and the test that
// pins it.
const dumps = "dump-handlers.test.ts"
const channels = 'run/noninteractive.test.ts "runNonInteractivePrompt output channels"'
const flow = 'flow.test.ts "orb flow prints what a run store says without the characters that act on a terminal"'
const runID =
  'Orbit: a run ID, which the run store reads only in the runner\'s own shape (flow/test/store.test.ts "a row whose ID is not one the runner makes is not a run")'
const listed: ReadonlyArray<readonly [file: string, value: string, reason: string]> = [
  ["commands/handlers/acp.ts", "failure", "Orbit: how its private server ended, a signal name or its own message"],
  ["commands/handlers/eval.ts", "result.id", runID],
  ["commands/handlers/flow/execute.ts", "result.id", runID],
  ["commands/handlers/flow/trace.ts", "run.id", runID],
  [
    "commands/handlers/api.ts",
    "output",
    `escaped: render() writes the answer through json or body (${dumps} "orb api")`,
  ],
  ["commands/handlers/api.ts", "response.status", "Orbit: a number"],
  ["commands/handlers/auth/import.ts", "imported", "Orbit: a count"],
  ["commands/handlers/auth/import.ts", "results.length - imported", "Orbit: a count"],
  [
    "commands/handlers/auth/list.ts",
    "row.integration",
    `escaped: plain where the row is built (${dumps} "orb auth list")`,
  ],
  ["commands/handlers/auth/list.ts", "row.source", `escaped: plain where the row is built (${dumps} "orb auth list")`],
  ["commands/handlers/auth/list.ts", "row.type", 'Orbit: "stored" or "environment"'],
  ["commands/handlers/debug/paths.ts", "paths[input.name.value]", "typed: Orbit's folders, from the environment"],
  ["commands/handlers/debug/paths.ts", "key", "Orbit: the name of one of its folders"],
  ["commands/handlers/debug/paths.ts", "value", "typed: Orbit's folders, from the environment"],
  ...["checks", "probes", "served", "lines(checks)"].map(
    (value) =>
      [
        "commands/handlers/doctor.ts",
        value,
        'escaped: the file\'s print writes checks through lines(), which plains each label and detail (doctor.test.ts "orb doctor escapes at the sink")',
      ] as const,
  ),
  ...["format(table)", "format(tasksTable)"].map(
    (value) =>
      [
        "commands/handlers/eval.ts",
        value,
        'escaped: plain on each cell (flow.test.ts "orb eval prints the task IDs of a suite without the characters that act on a terminal")',
      ] as const,
  ),
  ["commands/handlers/flow/approve.ts", "input.gate", "typed: an argument"],
  ["commands/handlers/flow/approve.ts", "input.run", "typed: an argument"],
  ["commands/handlers/flow/clean.ts", "removed.worktrees", "Orbit: a count"],
  ["commands/handlers/flow/clean.ts", "removed.branches", "Orbit: a count"],
  ["commands/handlers/flow/cost.ts", "cell", `escaped: plain on each name, the rest are numbers (${flow})`],
  [
    "commands/handlers/flow/show.ts",
    "render(run, nodes, events)",
    `escaped: render() plains every stored value (${flow})`,
  ],
  ["commands/handlers/flow/trace.ts", "url", "typed: the OTLP address of a flag or the environment"],
  [
    "commands/handlers/flow/trace.ts",
    "timeline(all.map((span) => ({ ...span, name: plain(span.name) })))",
    `escaped: plain on each span's name (${flow})`,
  ],
  ["commands/handlers/flow/watch.ts", "view", `escaped: render() of flow/show.ts (${flow})`],
  ["commands/handlers/loop.ts", "run", "Orbit: a count"],
  ["commands/handlers/loop.ts", "times", "typed: a number"],
  ["commands/handlers/loop.ts", "session", "typed or Orbit: the --session argument or a new session ID"],
  ["commands/handlers/mcp/add.ts", "input.name", "typed: an argument"],
  ["commands/handlers/mcp/add.ts", "configPath", "Orbit: the person's global config file"],
  ["commands/handlers/mcp/list.ts", "lines", `escaped: plain on each name and error (${dumps} "orb mcp list")`],
  ["commands/handlers/mcp/logout.ts", "input.name", "typed: an argument"],
  ["commands/handlers/models.ts", "models", `escaped: plain on each name (${dumps} "orb models")`],
  ["commands/handlers/pair.ts", "links", "Orbit: pairing links to its own addresses"],
  [
    "commands/handlers/pair.ts",
    "renderUnicodeCompact(links[0], { border: 2 })",
    "Orbit: the QR code of the first of those links",
  ],
  ["commands/handlers/pair.ts", "url.port", "Orbit: its own address"],
  ["commands/handlers/pair.ts", "url.hostname", "Orbit: its own address"],
  ["commands/handlers/plugin/add.ts", "input.package", "typed: an argument"],
  ["commands/handlers/plugin/add.ts", "configPath", "Orbit: the person's global config file"],
  ["commands/handlers/plugin/add.ts", "config.path", "Orbit: the person's CLI config file"],
  [
    "commands/handlers/plugin/check.ts",
    "format(result.items)",
    `escaped: format() in plugin/inventory.ts plains each name and version (${dumps} "orb plugin check")`,
  ],
  ["commands/handlers/plugin/list.ts", "output", `escaped: format() plains each cell (${dumps} "orb plugin list")`],
  ["commands/handlers/plugin/remove.ts", "input.package", "typed: an argument"],
  ["commands/handlers/plugin/remove.ts", "removed", "Orbit: the person's global and CLI config files"],
  ["commands/handlers/plugin/update.ts", "item.runtime", 'Orbit: "Server" or "TUI"'],
  ["commands/handlers/plugin/update.ts", "item.item.runtime", 'Orbit: "Server" or "TUI"'],
  ["commands/handlers/run.ts", "input.messageID", "typed: an argument"],
  [
    "commands/handlers/service/get.ts",
    "yield* ServiceConfig.get(Option.getOrUndefined(input.key), Option.getOrUndefined(input.name))",
    "typed: a setting the person gave the background service",
  ],
  ["commands/handlers/service/restart.ts", "transport.url", "Orbit: the address it listens on"],
  ["commands/handlers/service/status.ts", "found?.url", "Orbit: the address of its own background service"],
  ["commands/handlers/service/start.ts", "JSON.stringify(transport)", "Orbit: the address it listens on"],
  ["commands/handlers/service/start.ts", "transport.url", "Orbit: the address it listens on"],
  ["commands/handlers/session/delete.ts", "input.sessionID", "typed: an argument"],
  [
    "commands/handlers/session/list.ts",
    "output",
    'escaped: json, or formatList(), which plains each title (session-list.test.ts "session list writes out the control characters of a title instead of printing them")',
  ],
  [
    "commands/handlers/stats.ts",
    "output",
    'escaped: json, or plain on each name (stats.test.ts "writes out control characters in tool and model names in every layout")',
  ],
  ...["argument", "revokeAdvice(status.directory)"].map(
    (value) =>
      [
        "commands/handlers/trust.ts",
        value,
        'escaped: plain, or a folder that shellArgument quotes only when it holds no control, line break or bidirectional mark (util/src/shell-argument.test.ts "gives no argument for a name with a control character, a line break or a bidirectional mark")',
      ] as const,
  ),
  [
    "commands/handlers/trust.ts",
    "heldLines(status.directory, applied)",
    "escaped: plain on each held file's name; the kinds are Orbit's (this file, \"heldLines writes out a held file's name\")",
  ],
  ["commands/handlers/trust.ts", "lines", "the file's print, whose calls this guard reads as writes"],
  ["index.ts", "line.message", "Orbit: a usage message that names one of its own flags"],
  ["mini-host.ts", "value", "Mini's own frames, drawn by its renderer"],
  [
    "mini.ts",
    "message",
    "typed or Orbit: a check of Mini's arguments, or a session the person named that is not there",
  ],
  [
    "run/noninteractive.ts",
    "item.line",
    `escaped: progress where the note is built (${channels}, "a tool call that was cut off")`,
  ],
  ["run/noninteractive.ts", "line", `escaped: body where the thinking line is built (${channels}, "a thinking line")`],
  [
    "run/noninteractive.ts",
    "value.label",
    `escaped: progress where the label is built (${channels}, "the label of a step")`,
  ],
  ["run/noninteractive.ts", "label", `escaped: progress where the label is built (${channels}, "the label of a step")`],
  ["run/noninteractive.ts", "message", "Orbit: a literal note"],
  ["run/noninteractive.ts", "result.line", "escaped: envelopeResultLine() is a jsonLine (run/format.ts)"],
  ["run/run.ts", "info.icon", "Orbit: one of the tool view's own markers (tui/src/mini/tool.ts)"],
  [
    "run/run.ts",
    "structured",
    'escaped: jsonLine (run/cost-run.test.ts "the JSON line escapes controls that JSON.stringify leaves raw", run/context-report.test.ts "the JSON line keeps every string and has no raw control or line-separator character")',
  ],
  [
    "run/run.ts",
    "text",
    'escaped: costText() and contextMarkdown() escape each cell (run/cost-run.test.ts, run/context-report.test.ts "every cell is escaped and a pipe cannot add a column")',
  ],
  [
    "run/run.ts",
    'envelopeResultLine({ sessionID, text, failed: false, schema: undefined, structured: undefined, subtype: "success", truncated: false, outcome: "succeeded", reason: undefined, error: undefined, steps: 0, duration: 0, cost: 0, tokens, rejected: [], }).line',
    "escaped: envelopeResultLine() is a jsonLine (run/format.ts)",
  ],
  ["run/stream.ts", "line", "the file's out, whose calls this guard reads as writes"],
  ["run/stream.ts", "line.line", "escaped: envelopeResultLine() is a jsonLine (run/format.ts)"],
  ["run/ui.ts", "message", "UI.println, whose calls this guard reads as writes"],
  ["server-process.ts", "JSON.stringify({ url })", "Orbit: the address it listens on"],
  ["server-process.ts", "url", "Orbit: the address it listens on"],
  ["server-process.ts", "password", "Orbit: the password it made for a server in the foreground"],
  ["services/server-connection.ts", "endpoint.url", "typed: the --server argument"],
  ["services/server-connection.ts", "ORBIT_VERSION", "Orbit: its own version"],
  ["ui/timeline.tsx", "marker", "Orbit: a marker of its own"],
  ["ui/timeline.tsx", "connector", "Orbit: a connector of its own"],
  [
    "ui/timeline.tsx",
    "text",
    'no caller: nothing in the CLI calls createTimelineHost (this file, "createTimelineHost has no caller")',
  ],
  [
    "util/managed-bypass.ts",
    'JSON.stringify({ type: "warning", timestamp: Date.now(), message: notice })',
    "Orbit: one of the notices of this file",
  ],
  ["util/managed-bypass.ts", "notice", "Orbit: one of the notices of this file"],
]

// The callees that write to a terminal, as `member` names them: the streams' own `write`, every `console` method,
// `UI.println` (`run/ui.ts`), and the helpers that forward what they are given, `print` (`doctor.ts`, `trust.ts`) and
// `out` (`run/stream.ts`).
const sink = /^(?:.+\.)?(?:(?:stdout|stderr|stream)\.write|console\.\w+|UI\.println)$|^(?:println|print|out)$/

// The operators whose two sides are both written.
const joins = [
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]

test.each(
  [
    { name: "a literal", source: 'process.stdout.write("Done" + EOL)', values: [] },
    {
      name: "a raw value in a template",
      source: "process.stderr.write(`Failed ${item.name}: ${item.error}${EOL}`)",
      values: ["item.name", "item.error"],
    },
    {
      name: "an escaped value in a template",
      source: "process.stderr.write(`Failed ${plain(item.name)}: ${body(item.error)}${EOL}`)",
      values: [],
    },
    {
      name: "a call that only feeds an escaping call",
      source: "process.stderr.write(`${body(Cause.pretty(cause))}`)",
      values: [],
    },
    { name: "an escaped value padded", source: "process.stdout.write(`${plain(name).padEnd(width)} x`)", values: [] },
    { name: "the fill of a pad", source: "process.stdout.write(`${plain(name).padEnd(10, fill)}`)", values: ["fill"] },
    {
      name: "the fill of a start pad",
      source: "process.stdout.write(name.padStart(10, fill))",
      values: ["name", "fill"],
    },
    { name: "a write through globalThis", source: "globalThis.process.stdout.write(x)", values: ["x"] },
    { name: "a raw value padded", source: "process.stdout.write(`${name.padEnd(width)} x`)", values: ["name"] },
    { name: "both branches of a condition", source: 'process.stdout.write(ok ? `a ${x}` : "b")', values: ["x"] },
    { name: "a multi-line call with a trailing comma", source: "process.stderr.write(\n  `x ${y}`,\n)", values: ["y"] },
    {
      name: "the lines of an array",
      source: "process.stdout.write([`a ${x}`, ...rows.map((row) => `  ${plain(row)}`)].join(EOL))",
      values: ["x"],
    },
    {
      name: "a raw value in a mapped line",
      source: "process.stdout.write(rows.map((row) => `  ${row}`).join(EOL))",
      values: ["rows"],
    },
    {
      name: "the lines of escaped text mapped",
      source: 'process.stdout.write(body(text).split("\\n").map((line) => `  ${line}`).join(EOL))',
      values: [],
    },
    {
      name: "a property of a mapped value",
      source: "process.stdout.write(rows.map((row) => `  ${row.name}`).join(EOL))",
      values: ["row.name"],
    },
    {
      name: "lines mapped through an escaping call",
      source: 'process.stderr.write(text.split(/\\r?\\n/).map(progress).join("\\n"))',
      values: [],
    },
    { name: "every argument of console", source: 'console.error("could not", body(a), b)', values: ["b"] },
    {
      name: "only the text of a write, not its callback",
      source: "stream.write(`${plain(a)}`, (error) => done(error))",
      values: [],
    },
    { name: "a file's own print", source: "print([`${folder} is trusted`], process.stderr)", values: ["folder"] },
    { name: "a number", source: "process.stdout.write(`${items.length} of ${Math.round(total)}`)", values: [] },
    {
      name: "a value through JSON.stringify",
      source: "process.stdout.write(JSON.stringify(value))",
      values: ["JSON.stringify(value)"],
    },
    {
      name: "Orbit's styles",
      source: "UI.println(UI.Style.TEXT_DIM + label + UI.Style.TEXT_NORMAL)",
      values: ["label"],
    },
    {
      name: "an error's message",
      source: "process.stderr.write(errorMessage(error) + EOL)",
      values: ["errorMessage(error)"],
    },
    { name: "a raw value before ??", source: 'process.stdout.write(`x ${x ?? "-"}`)', values: ["x"] },
    { name: "an optional chain before ??", source: 'process.stdout.write(`x ${(a?.b ?? "c")}`)', values: ["a?.b"] },
    { name: "a call inside a comment", source: "// process.stdout.write(x)\nprocess.stdout.write(y)", values: ["y"] },
    // What a hand-made lexer misreads: each literal or comment before a write must leave the write read.
    {
      name: "a write after a regex literal that holds a double quote",
      source: String.raw`s.replace(/"/g, '\\"'); process.stdout.write(x)`,
      values: ["x"],
    },
    {
      name: "a write after a regex literal that holds a single quote",
      source: String.raw`s.replace(/'/g, ""); process.stdout.write(x)`,
      values: ["x"],
    },
    {
      name: "a write after a regex literal that holds a backtick",
      source: "s.replace(/`/g, ''); process.stdout.write(x)",
      values: ["x"],
    },
    {
      name: "a write after a regex literal that holds an escaped slash",
      source: String.raw`s.replace(/\//g, "-"); process.stdout.write(x)`,
      values: ["x"],
    },
    {
      name: "a write after a regex literal that holds a slash and a star",
      source: String.raw`const r = /a\/*b/; process.stdout.write(x)`,
      values: ["x"],
    },
    {
      name: "a write after a regex literal that holds a bracket",
      source: String.raw`s.split(/[(]/); process.stdout.write(x)`,
      values: ["x"],
    },
    { name: "a write after a division", source: "const r = a / 2 / b; process.stdout.write(x)", values: ["x"] },
    {
      name: "a write after JSX text that holds a quote",
      source: "const el = <text>don't</text>\nprocess.stdout.write(x)",
      file: "row.tsx",
      values: ["x"],
    },
    { name: "a write after a comment that holds a quote", source: "// don't\nprocess.stdout.write(x)", values: ["x"] },
    {
      name: "a call inside a block comment",
      source: '/* " process.stdout.write(z) */ process.stdout.write(x)',
      values: ["x"],
    },
    {
      name: "a write after a string that holds a slash pair",
      source: 'const u = "http://a"; process.stdout.write(x)',
      values: ["x"],
    },
    { name: "a template inside a template", source: "process.stdout.write(`a ${`b ${x}`}`)", values: ["x"] },
    // Each spelling of a callee that writes.
    { name: "a write through ?.", source: "process.stdout?.write(x)", values: ["x"] },
    { name: "a write through a quoted member", source: 'process["stderr"].write(x)', values: ["x"] },
    { name: "a write to a parenthesised stream", source: "(process.stdout).write(x)", values: ["x"] },
    { name: "a write whose callee is on two lines", source: "process.stdout\n  .write(x)", values: ["x"] },
    { name: "a console call through a quoted member", source: 'console["log"](x)', values: ["x"] },
    { name: "every console method", source: "console.group(x)", values: ["x"] },
    {
      name: "the separator of a join",
      source: "process.stdout.write(rows.map(plain).join(separator))",
      values: ["separator"],
    },
    { name: "a date", source: "process.stdout.write(`at ${new Date(time).toISOString()}`)", values: [] },
  ].map((row) => ({ file: "row.ts", ...row })),
)("the guard keeps $name", (row) => {
  expect(writes(row.source, row.file).flatMap((write) => write.values)).toEqual([...row.values])
})

test.each([
  { name: "a stream passed on", source: "f(process.stdout)", handed: true },
  { name: "process destructured", source: "const { stdout } = process", handed: true },
  { name: "process passed on", source: "f(process)", handed: true },
  { name: "console passed on", source: "const c = console\nc.log(x)", handed: true },
  { name: "a stream imported", source: 'import { stderr } from "node:process"', handed: true },
  { name: "process required", source: 'const p = require("process")', handed: true },
  { name: "console.log passed on", source: "lines.forEach(console.log)", handed: true },
  { name: "UI.println passed on", source: "items.forEach(UI.println)", handed: true },
  { name: "a bound write", source: "const w = process.stdout.write.bind(process.stdout)", handed: true },
  {
    name: "a file's print passed on",
    source: "function print(line: string) {\n  process.stdout.write(line)\n}\nlines.forEach(print)",
    handed: true,
  },
  { name: "a file's print in an object", source: "function print(line: string) {}\nrun({ print })", handed: true },
  {
    name: "a file's out passed on",
    source: "const out = (line: string) => process.stdout.write(line)\nitems.forEach(out)",
    handed: true,
  },
  { name: "a stream's method taken off its call", source: "const listen = process.stdout.on", handed: true },
  { name: "Bun's stdout", source: "Bun.write(Bun.stdout, x)", handed: true },
  { name: "a write to descriptor 2", source: "fs.writeSync(2, x)", handed: true },
  { name: "a stream's descriptor", source: "fs.writeSync(process.stdout.fd, x)", handed: true },
  { name: "a terminal device", source: 'fs.openSync("/dev/tty", "w")', handed: true },
  {
    name: "a stream passed on after a regex literal",
    source: String.raw`s.replace(/"/g, ""); f(process.stdout)`,
    handed: true,
  },
  { name: "writeFileSync to descriptor 1", source: "fs.writeFileSync(1, x)", handed: true },
  { name: "appendFileSync to descriptor 2", source: "fs.appendFileSync(2, x)", handed: true },
  { name: "Bun.write to Bun.file(1)", source: "Bun.write(Bun.file(1), x)", handed: true },
  { name: "a writer of Bun.file(2)", source: "Bun.file(2).writer().write(x)", handed: true },
  { name: "a write stream of fd 2", source: 'fs.createWriteStream("", { fd: 2 })', handed: true },
  { name: "a stream with fd 1", source: "makeStream({ fd: 1 })", handed: true },
  { name: "a tty write stream", source: "new tty.WriteStream(1)", handed: true },
  { name: "the proc entry of descriptor 1", source: 'fs.writeFileSync("/proc/self/fd/1", x)', handed: true },
  { name: "the proc entry of a pid", source: 'const p = "/proc/42/fd/2"', handed: true },
  { name: "a stream through globalThis", source: "f(globalThis.process.stdout)", handed: true },
  { name: "console through globalThis", source: "const c = globalThis.console", handed: true },
  { name: "emitWarning", source: "process.emitWarning(x)", handed: true },
  { name: "_rawDebug", source: "process._rawDebug(x)", handed: true },
  { name: "a member of process through globalThis", source: "globalThis.process.emitWarning(x)", handed: true },
  { name: "Effect's Console imported", source: 'import { Console } from "effect"', handed: true },
  { name: "Effect's Stdio imported", source: 'import { Effect, Stdio } from "effect"', handed: true },
  {
    name: "Effect's Terminal imported by path",
    source: 'import { Terminal as T } from "@effect/platform"',
    handed: true,
  },
  { name: "Effect's Stdio module imported", source: 'import * as S from "effect/Stdio"', handed: true },
  { name: "a file read by descriptor", source: "fs.readFileSync(0)", handed: false },
  { name: "an exit code", source: "process.exit(1)", handed: false },
  { name: "a file read by name", source: 'Bun.file("a").text()', handed: false },
  { name: "a stream with another fd", source: "makeStream({ fd: 3 })", handed: false },
  { name: "the process's arguments", source: "const a = process.argv.slice(2)", handed: false },
  { name: "a write", source: "process.stdout.write(x)\nconsole.log(x)\nUI.println(x)", handed: false },
  {
    name: "a file's print called",
    source: "function print(line: string) {\n  process.stdout.write(line)\n}\nprint(x)",
    handed: false,
  },
  { name: "a stream's size", source: "if (process.stdout.isTTY) f(process.stderr.columns)", handed: false },
  { name: "a stream's listener", source: 'process.stdout.on("error", f)', handed: false },
  {
    name: "a stream named in a comment or a string",
    source: '// f(process.stdout)\nconst s = "process.stderr"',
    handed: false,
  },
  { name: "UI imported", source: 'import { UI } from "./ui"', handed: false },
  { name: "process in a type", source: "type E = typeof process.env", handed: false },
  { name: "process's environment", source: "const home = process.env.HOME", handed: false },
  { name: "a write to a parenthesised stream", source: "(process.stdout)!.write(x)", handed: false },
  { name: "a write through ?.", source: "process.stdout?.write(x)", handed: false },
])("the guard finds a terminal reached past it: $name", (row) => {
  expect(handsOn(row.source).length > 0).toBe(row.handed)
})

const sources = await Promise.all(
  (await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan(src))).toSorted().map(async (file) => ({
    file: file.replaceAll("\\", "/"),
    text: await Bun.file(path.join(src, file)).text(),
  })),
)

const files = sources
  .map((item) => ({ file: item.file, writes: writes(item.text, item.file) }))
  .filter((item) => item.writes.length > 0)

// A file the parser cannot read would give the guard a broken tree, so it fails here instead of passing unread.
test("every file the guard reads parses without a syntax error", () => {
  expect(
    sources.flatMap((item) =>
      (
        ts.transpileModule(item.text, {
          fileName: item.file,
          reportDiagnostics: true,
          compilerOptions: { jsx: ts.JsxEmit.Preserve },
        }).diagnostics ?? []
      ).map((diagnostic) => `${item.file}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`),
    ),
  ).toEqual([])
})

test.each(files)("$file writes only literals, escaped text and the values the table lists", (item) => {
  const allowed = new Set(listed.filter((entry) => entry[0] === item.file).map((entry) => entry[1]))
  expect(
    item.writes.flatMap((write) =>
      write.values.filter((value) => !allowed.has(value)).map((value) => `${write.line}: ${value}`),
    ),
  ).toEqual([])
})

test("every value the table lists is still written in its file", () => {
  expect(
    listed
      .filter(
        (entry) =>
          !files.some((item) => item.file === entry[0] && item.writes.some((write) => write.values.includes(entry[1]))),
      )
      .map((entry) => `${entry[0]}: ${entry[1]}`),
  ).toEqual([])
})

// A file that reaches the terminal other than through a call this guard reads (see `handsOn`) is listed with what
// writes there.
const handedOn = [
  ["commands/handlers/acp.ts", "ACP's channel to the editor that started it, which reads JSON-RPC, not a terminal"],
  ["commands/handlers/session/export.ts", "the output of a Clack call, which ui/clack.ts escapes (clack.test.ts)"],
  ["commands/handlers/trust.ts", "the stream of the file's print, whose calls this guard reads as writes"],
  ["mini-host.ts", "the terminal device, which it opens only to read keys from (a ReadStream)"],
  ["ssh-askpass.ts", "ssh's pipe, which gets the person's own answer through Effect's Stdio"],
  ["ui/timeline.tsx", "the stream of createTimelineHost, which has no caller"],
]

test("no file reaches the terminal past the guard, except the ones the table lists", () => {
  expect(sources.filter((item) => handsOn(item.text, item.file).length > 0).map((item) => item.file)).toEqual(
    handedOn.map((entry) => entry[0]).toSorted(),
  )
})

// Two reasons of the table that no other file pins.
test("heldLines writes out a held file's name", () => {
  const folder = path.join(path.sep, "project")
  const lines = heldLines(folder, [
    { path: path.join(folder, "a\u001b]0;pwned\u0007\u009b31m‮.json"), kinds: ["mcp"] },
    { path: path.join(folder, "plain.json"), kinds: ["mcp"] },
  ])

  expect(lines.filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(lines.join("\n")).toContain("\\x1b]0;pwned")
  expect(lines.join("\n")).toContain("plain.json")
})

test("createTimelineHost has no caller", () => {
  expect(
    sources
      .filter((item) => !item.file.endsWith("ui/timeline.tsx") && /createTimelineHost|ui\/timeline/.test(item.text))
      .map((item) => item.file),
  ).toEqual([])
})

/** Each call in `source` that writes to a terminal, with the parts of its text that are not escaped where they are written. */
function writes(source: string, file: string) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  return nodes(tree)
    .filter(ts.isCallExpression)
    .flatMap((call) => {
      const name = member(call.expression) ?? ""
      if (!sink.test(name)) return []
      // A write's other arguments are an encoding or a callback, and `print`'s is the stream it writes to.
      const written = /\.write$|^print$/.test(name) ? call.arguments.slice(0, 1) : call.arguments
      return [
        { line: tree.getLineAndCharacterOfPosition(call.getStart()).line + 1, values: written.flatMap(unescaped) },
      ]
    })
}

/** The parts of an expression that reach the terminal as they are. */
function unescaped(node: ts.Expression): string[] {
  if (ts.isParenthesizedExpression(node) || ts.isSpreadElement(node)) return unescaped(node.expression)
  if (ts.isConditionalExpression(node)) return [...unescaped(node.whenTrue), ...unescaped(node.whenFalse)]
  if (ts.isBinaryExpression(node) && joins.includes(node.operatorToken.kind))
    return [...unescaped(node.left), ...unescaped(node.right)]
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return []
  if (ts.isTemplateExpression(node)) return node.templateSpans.flatMap((span) => unescaped(span.expression))
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(unescaped)
  if (/^(?:EOL|(?:UI\.)?Style\.\w+)$/.test(member(node) ?? "")) return []
  // A count, a rounded amount or a date has no text that a file or a server chose.
  if (ts.isPropertyAccessExpression(node) && node.name.text === "length" && member(node.expression)) return []
  if (
    ts.isCallExpression(node) &&
    /^(?:plain|progress|body|json|jsonLine|Math\.\w+)$/.test(member(node.expression) ?? "")
  )
    return []
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const receiver = node.expression.expression
    const method = node.expression.name.text
    const mapper = node.arguments[0]
    if (method === "join") return [...unescaped(receiver), ...node.arguments.flatMap(unescaped)]
    if (method === "map" && mapper && /^(?:plain|progress|body)$/.test(member(mapper) ?? "")) return []
    if (method === "map" && mapper && ts.isArrowFunction(mapper) && !ts.isBlock(mapper.body)) {
      // Where the body writes the parameter itself, it writes an element of the receiver.
      const parameter = mapper.parameters.length === 1 ? mapper.parameters[0]!.name.getText() : undefined
      return unescaped(mapper.body).flatMap((value) => (value === parameter ? unescaped(receiver) : [value]))
    }
    // The fill of a pad is written too.
    if (method === "padEnd" || method === "padStart")
      return [...unescaped(receiver), ...node.arguments.slice(1).flatMap(unescaped)]
    if (/^(?:trim|trimEnd|trimStart|split|filter|toSorted)$/.test(method)) return unescaped(receiver)
    if (/^to\w*String$/.test(method) && ts.isNewExpression(receiver) && member(receiver.expression) === "Date")
      return []
  }
  return [node.getText().replace(/\s+/g, " ")]
}

/**
 * Each place in `source` that reaches stdout, stderr or the terminal other than through a call `writes` reads: a stream,
 * `process` or `console` handed to other code, a writing function taken off its call, the process module imported,
 * Bun's streams, file descriptor 1 or 2, or a terminal device.
 */
function handsOn(source: string, file = "row.ts") {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const all = nodes(tree)
  // The file's own helpers that forward to a stream, such as `print` in doctor.ts.
  const helpers = all.flatMap((node) =>
    (ts.isFunctionDeclaration(node) ||
      (ts.isVariableDeclaration(node) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) &&
    node.name &&
    ts.isIdentifier(node.name) &&
    sink.test(node.name.text)
      ? [node.name.text]
      : [],
  )
  return all
    .filter((node) => reaches(node, helpers))
    .map((node) => `${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText()}`)
}

/** Whether `node` reaches the terminal past the calls `writes` reads; `helpers` are the file's own forwarding helpers. */
function reaches(node: ts.Node, helpers: string[]) {
  if (ts.isStringLiteralLike(node))
    return /^(?:\/dev\/(?:tty|stdout|stderr|fd\/[12])|\/proc\/(?:self|\d+)\/fd\/[12]|CONOUT\$)$/.test(node.text)
  if (ts.isImportDeclaration(node)) {
    const imported = node.importClause?.namedBindings
    // Effect's Stdio, Console and Terminal services write to the streams without a call this guard reads.
    return (
      (ts.isStringLiteral(node.moduleSpecifier) &&
        /^(?:(?:node:)?process|effect\/(?:Stdio|Console|Terminal))$/.test(node.moduleSpecifier.text)) ||
      (imported !== undefined &&
        ts.isNamedImports(imported) &&
        imported.elements.some((element) =>
          /^(?:Stdio|Console|Terminal)$/.test((element.propertyName ?? element.name).text),
        ))
    )
  }
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword || member(node.expression) === "require")
  )
    return /^(?:node:)?process$/.test(
      node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) ? node.arguments[0].text : "",
    )
  // A literal 1 or 2 given to a call that writes, appends, opens a stream or a file by descriptor, or as `fd`.
  if (
    (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
    /(?:^|\.)(?:write\w*|append\w*|createWriteStream|WriteStream|file)$/.test(member(node.expression) ?? "")
  )
    return /^[12]$/.test(node.arguments?.[0]?.getText() ?? "")
  if (ts.isPropertyAssignment(node) && member(node.name) === "fd") return /^[12]$/.test(node.initializer.getText())
  const name = member(node)
  if (!name || !(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || reference(node)))
    return false
  const use = outer(node)
  if (/^Bun\.std(?:out|err)$/.test(name)) return true
  if (/^process\.std(?:out|err)$/.test(name)) {
    // A stream's size and listeners are read, and its `write` is a call the guard reads.
    const read = member(use.parent)?.slice(name.length + 1) ?? ""
    const call = outer(use.parent)
    if (/^(?:isTTY|columns|rows)$/.test(read)) return false
    return !(
      /^(?:write|on|off|once)$/.test(read) &&
      ts.isCallExpression(call.parent) &&
      call.parent.expression === call
    )
  }
  if (/^(?:process|console|UI)$/.test(name)) return member(use.parent) === undefined
  // Any member of process but a short read-only few can write (`emitWarning`, `_rawDebug`).
  if (
    name.startsWith("process.") &&
    !/^process\.(?:env|argv|argv0|execPath|cwd|platform|arch|pid|ppid|exit|exitCode|version|versions|isTTY|columns|rows|on|off|once|kill|stdin|stdout|stderr|hrtime|uptime|title|umask|nextTick|chdir|getuid|getgid|execArgv|memoryUsage|cpuUsage|release|features|config|report)(?:\.|$)/.test(
      name,
    )
  )
    return !ts.isPropertyAccessExpression(node.parent) && !ts.isElementAccessExpression(node.parent)
  if (!name.includes(".") && !helpers.includes(name)) return false
  return sink.test(name) && !(ts.isCallExpression(use.parent) && use.parent.expression === use)
}

/** Every node of a parsed file. */
function nodes(tree: ts.SourceFile) {
  const all: ts.Node[] = []
  const visit = (node: ts.Node) => {
    all.push(node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return all
}

/** The dotted name an identifier or a member access reads, such as `process.stdout.write`, through `()`, `!`, `?.` and `["x"]`. */
function member(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) return member(node.expression)
  if (ts.isPropertyAccessExpression(node)) {
    const object = member(node.expression)
    // `globalThis.process` is `process`.
    return object === "globalThis" ? node.name.text : object && `${object}.${node.name.text}`
  }
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    const object = member(node.expression)
    return object && `${object}.${node.argumentExpression.text}`
  }
  return undefined
}

/** `node` with the parentheses and `!` around it. */
function outer(node: ts.Node): ts.Node {
  return ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) ? outer(node.parent) : node
}

/** Whether an identifier is a value read in code, rather than a name being declared, a property's name or a type's. */
function reference(node: ts.Node) {
  if (!ts.isIdentifier(node) || ts.isQualifiedName(node.parent)) return false
  if (ts.isShorthandPropertyAssignment(node.parent)) return true
  return !("name" in node.parent && node.parent.name === node)
}
