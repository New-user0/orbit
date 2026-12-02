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
// condition of a `?:`) is not written, so it is not kept.
//
// Every other way to reach the terminal is banned (see `handsOn`): each place in a file that reaches it past those calls
// is listed in `handedOn` by its text, once for each time it is there, with what writes there.

const src = path.join(import.meta.dir, "..", "src")

// What each file writes without escaping it where it writes it, and why. "Orbit" is a value Orbit made, "typed" is what
// the person typed or set in their own environment, and "escaped" names where the text was escaped and the test that
// pins it.
const dumps = "dump-handlers.test.ts"
const channels = 'run/noninteractive.test.ts "runNonInteractivePrompt output channels"'
const flow = 'flow.test.ts "orb flow prints what a run store says without the characters that act on a terminal"'
const runID =
  'Orbit: a run ID, which the run store reads only in the runner\'s own shape (flow/test/store.test.ts "a row whose ID is not one the runner makes is not a run")'
const listed: ReadonlyArray<readonly [file: string, value: string, reason: string, times?: number]> = [
  ["commands/handlers/acp.ts", "failure", "Orbit: how its private server ended, a signal name or its own message"],
  ["commands/handlers/eval.ts", "result.id", runID],
  ["commands/handlers/flow/execute.ts", "result.id", runID, 3],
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
  ["commands/handlers/flow/watch.ts", "view", `escaped: render() of flow/show.ts (${flow})`, 2],
  ["commands/handlers/loop.ts", "run", "Orbit: a count"],
  ["commands/handlers/loop.ts", "times", "typed: a number"],
  ["commands/handlers/loop.ts", "session", "typed or Orbit: the --session argument or a new session ID"],
  ["commands/handlers/mcp/add.ts", "input.name", "typed: an argument"],
  ["commands/handlers/mcp/add.ts", "configPath", "Orbit: the person's global config file"],
  ["commands/handlers/mcp/list.ts", "lines", `escaped: plain on each name and error (${dumps} "orb mcp list")`],
  ["commands/handlers/mcp/logout.ts", "input.name", "typed: an argument", 3],
  ["commands/handlers/models.ts", "models", `escaped: plain on each name (${dumps} "orb models")`],
  ["commands/handlers/pair.ts", "links", "Orbit: pairing links to its own addresses"],
  [
    "commands/handlers/pair.ts",
    "renderUnicodeCompact(links[0], { border: 2 })",
    "Orbit: the QR code of the first of those links",
  ],
  ["commands/handlers/pair.ts", "url.port", "Orbit: its own address", 3],
  ["commands/handlers/pair.ts", "url.hostname", "Orbit: its own address"],
  ["commands/handlers/plugin/add.ts", "input.package", "typed: an argument", 3],
  ["commands/handlers/plugin/add.ts", "configPath", "Orbit: the person's global config file", 2],
  ["commands/handlers/plugin/add.ts", "config.path", "Orbit: the person's CLI config file"],
  [
    "commands/handlers/plugin/check.ts",
    "format(result.items)",
    `escaped: format() in plugin/inventory.ts plains each name and version (${dumps} "orb plugin check")`,
  ],
  ["commands/handlers/plugin/list.ts", "output", `escaped: format() plains each cell (${dumps} "orb plugin list")`],
  ["commands/handlers/plugin/remove.ts", "input.package", "typed: an argument", 2],
  ["commands/handlers/plugin/remove.ts", "removed", "Orbit: the person's global and CLI config files"],
  ["commands/handlers/plugin/update.ts", "item.runtime", 'Orbit: "Server" or "TUI"'],
  ["commands/handlers/plugin/update.ts", "item.item.runtime", 'Orbit: "Server" or "TUI"', 2],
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
  ["mini-host.ts", "value", "Mini's own frames, drawn by its renderer", 2],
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
  [
    "run/noninteractive.ts",
    "line",
    `escaped: body where the thinking line is built (${channels}, "a thinking line")`,
    2,
  ],
  [
    "run/noninteractive.ts",
    "value.label",
    `escaped: progress where the label is built (${channels}, "the label of a step")`,
  ],
  ["run/noninteractive.ts", "label", `escaped: progress where the label is built (${channels}, "the label of a step")`],
  ["run/noninteractive.ts", "message", "Orbit: a literal note"],
  ["run/noninteractive.ts", "result.line", "escaped: envelopeResultLine() is a jsonLine (run/format.ts)"],
  ["run/run.ts", "info.icon", "Orbit: one of the tool view's own markers (tui/src/mini/tool.ts)", 2],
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
    {
      name: "a write through globalThis by a quoted member",
      source: 'globalThis["process"].stdout.write(x)',
      values: ["x"],
    },
    { name: "a write to a cast stream", source: "(process.stdout as NodeJS.WriteStream).write(x)", values: ["x"] },
    {
      name: "a write to a stream that satisfies a type",
      source: "(process.stderr satisfies Writable).write(x)",
      values: ["x"],
    },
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

// Each way the decision of 2 December bans (and each that joined it since) has a row that fails when its rule goes.
test.each([
  // fs: its writers by descriptor, and every spelling that reaches them.
  { name: "fs.writeSync", source: 'import fs from "node:fs"\nfs.writeSync(fd, x)', handed: true },
  { name: "writeSync imported by name", source: 'import { writeSync } from "node:fs"\nwriteSync(2, x)', handed: true },
  { name: "writeFileSync to descriptor 1", source: 'import fs from "node:fs"\nfs.writeFileSync(1, x)', handed: true },
  {
    name: "appendFileSync to a descriptor in a variable",
    source: 'import fs from "fs"\nfs.appendFileSync(fd, x)',
    handed: true,
  },
  {
    name: "createWriteStream with fd 2",
    source: 'import fs from "node:fs"\nfs.createWriteStream("", { fd: 2 })',
    handed: true,
  },
  { name: "an fd option of any value", source: "makeStream({ fd })", handed: true },
  { name: "fs required and written", source: 'require("node:fs").writeSync(2, x)', handed: true },
  { name: "fs imported at run time", source: 'const fs = await import("node:fs")\nfs.writeSync(2, x)', handed: true },
  { name: "fs imported with import =", source: 'import fs = require("node:fs")\nfs.writeSync(2, x)', handed: true },
  { name: "an fd option named by a string", source: 'makeStream({ "fd": 2 })', handed: true },
  {
    name: "fs destructured from require",
    source: 'const { writeSync } = require("fs")\nwriteSync(2, x)',
    handed: true,
  },
  {
    name: "a writer of fs taken off its call",
    source: 'import fs from "node:fs"\nconst w = fs.writeFileSync',
    handed: true,
  },
  { name: "fs handed on", source: 'import fs from "node:fs"\nf(fs)', handed: true },
  { name: "fs re-exported", source: 'import fs from "node:fs"\nexport { fs }', handed: true },
  { name: "a member of fs by a computed key", source: 'import fs from "node:fs"\nfs[name](2, x)', handed: true },
  { name: "fs's WriteStream", source: 'import { WriteStream } from "node:fs"\nnew WriteStream(file)', handed: true },
  { name: "a writer of fs re-exported", source: 'export { writeSync } from "node:fs"', handed: true },
  {
    name: "a file written by a path",
    source: 'import fs from "node:fs"\nimport path from "node:path"\nfs.writeFileSync(path.join(dir, "a"), x)',
    handed: false,
  },
  {
    name: "a file written by a literal path",
    source: 'import fs from "node:fs"\nfs.writeFileSync("out.txt", x)',
    handed: false,
  },
  {
    name: "a file appended by a constant path",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nconst target = path.join(a, "b")\nfs.appendFileSync(target, x)',
    handed: false,
  },
  {
    name: "a file appended by a variable path",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nlet target = path.join(a, "b")\nfs.appendFileSync(target, x)',
    handed: true,
  },
  {
    name: "fs imported at run time and a folder made",
    source: 'const fs = await import("node:fs")\nfs.mkdirSync(dir)',
    handed: false,
  },
  { name: "fs required and a folder made", source: 'const fs = require("node:fs")\nfs.mkdirSync(dir)', handed: false },
  { name: "a module required by name", source: 'const path = require("node:path")', handed: false },
  { name: "fs's writer read off an awaited import", source: '(await import("node:fs")).writeSync(2, x)', handed: true },
  { name: "an fd option with a computed name", source: 'makeStream({ ["fd"]: 2 })', handed: true },
  { name: "a folder made", source: 'import fs from "node:fs"\nfs.mkdirSync(dir, { recursive: true })', handed: false },
  {
    name: "fs/promises' writeFile of a path",
    source: 'import { writeFile } from "node:fs/promises"\nwriteFile("out.txt", x)',
    handed: false,
  },
  {
    name: "fs/promises' writeFile of a value that may be a handle",
    source: 'import { writeFile } from "node:fs/promises"\nwriteFile(file, x)',
    handed: true,
  },
  {
    name: "fs/promises' open of a path",
    source: 'import { open } from "node:fs/promises"\nopen("out.txt", "w")',
    handed: false,
  },
  {
    name: "fs/promises' open of a value that may be a descriptor",
    source: 'import { open } from "node:fs/promises"\nopen(file, "w")',
    handed: true,
  },
  {
    name: "fs.promises.writeFile of a path",
    source: 'import fs from "node:fs"\nfs.promises.writeFile("out.txt", x)',
    handed: false,
  },
  {
    name: "fs.promises.writeFile of a value that may be a handle",
    source: 'import fs from "node:fs"\nfs.promises.writeFile(file, x)',
    handed: true,
  },
  { name: "fs.promises handed on", source: 'import fs from "node:fs"\nf(fs.promises)', handed: true },
  { name: "fs/promises handed on", source: 'import * as p from "node:fs/promises"\nf(p)', handed: true },
  {
    name: "fs/promises required and its writeFile of a value that may be a handle",
    source: 'const p = require("node:fs/promises")\np.writeFile(file, x)',
    handed: true,
  },
  {
    name: "the /dev folder given to path.join, to fs.writeFileSync",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nimport { open } from "node:fs/promises"\nfs.writeFileSync(path.join("/dev", "stdout"), x)',
    handed: true,
  },
  {
    name: "the /dev folder given to path.join, to Bun.write",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nimport { open } from "node:fs/promises"\nBun.write(path.join("/dev", "stderr"), x)',
    handed: true,
  },
  {
    name: "the /dev folder given to path.join, to fs.promises.writeFile",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nimport { open } from "node:fs/promises"\nfs.promises.writeFile(path.join("/dev", "tty"), x)',
    handed: true,
  },
  {
    name: "the /dev folder given to path.join, to open of fs/promises",
    source:
      'import fs from "node:fs"\nimport path from "node:path"\nimport { open } from "node:fs/promises"\nopen(path.join("/dev", "tty"), "w")',
    handed: true,
  },
  {
    name: "the /proc folder given to path.join",
    source: 'import path from "node:path"\nf(path.join("/proc", "self", "fd", "1"))',
    handed: true,
  },
  {
    name: "the Windows device folder given to path.win32.join",
    source: 'import path from "node:path"\nf(path.win32.join("\\\\.", "CON"))',
    handed: true,
  },
  { name: "a folder named like /dev", source: 'const p = "/devices"\nconst q = "/processes"', handed: false },
  {
    name: "a path.join of an ordinary folder",
    source: 'import fs from "node:fs"\nimport path from "node:path"\nfs.writeFileSync(path.join(dir, "out.txt"), x)',
    handed: false,
  },
  { name: "a local value named fs", source: "const fs = files()\nfs.writeSync(2, x)", handed: false },
  { name: "a file read by descriptor", source: 'import fs from "node:fs"\nfs.readFileSync(0)', handed: false },
  // Bun.file and Bun.write by descriptor.
  { name: "Bun.write to Bun.file(1)", source: "Bun.write(Bun.file(1), x)", handed: true },
  { name: "a writer of Bun.file(2)", source: "Bun.file(2).writer().write(x)", handed: true },
  { name: "Bun.file of a descriptor in a variable", source: "Bun.file(fd).writer()", handed: true },
  { name: "Bun.write to a descriptor", source: "Bun.write(fd, x)", handed: true },
  { name: "Bun.file taken off its call", source: "const open = Bun.file", handed: true },
  { name: "Bun's file imported from bun", source: 'import { file } from "bun"', handed: true },
  { name: "a file read by name", source: 'Bun.file("a").text()', handed: false },
  { name: "a file read through a variable", source: "await Bun.file(file).text()", handed: false },
  {
    name: "a file written by a path",
    source: 'import path from "node:path"\nBun.write(path.join(dir, "a"), x)',
    handed: false,
  },
  // tty's WriteStream, whatever descriptor it is given.
  { name: "a tty write stream", source: 'import tty from "node:tty"\nnew tty.WriteStream(1)', handed: true },
  {
    name: "a tty write stream of a descriptor in a variable",
    source: 'import tty from "node:tty"\nnew tty.WriteStream(fd)',
    handed: true,
  },
  {
    name: "tty's WriteStream imported",
    source: 'import { WriteStream } from "node:tty"\nnew WriteStream(fd)',
    handed: true,
  },
  { name: "tty required inline", source: 'new (require("node:tty").WriteStream)(fd).write(x)', handed: true },
  { name: "tty handed on", source: 'import * as tty from "node:tty"\nf(tty)', handed: true },
  { name: "a terminal asked about", source: 'import { isatty } from "node:tty"\nisatty(1)', handed: false },
  { name: "a tty read stream", source: 'import { ReadStream } from "node:tty"\nnew ReadStream(fd)', handed: false },
  // process.emitWarning, process._rawDebug and every other member of process outside a short read-only list.
  { name: "emitWarning", source: "process.emitWarning(x)", handed: true },
  { name: "_rawDebug", source: "process._rawDebug(x)", handed: true },
  { name: "emitWarning taken off its call", source: "const warn = process.emitWarning", handed: true },
  { name: "a member of process by a computed key", source: "process[name](x)", handed: true },
  { name: "the process's arguments", source: "const a = process.argv.slice(2)", handed: false },
  { name: "process's environment by a computed key", source: "const v = process.env[name]", handed: false },
  { name: "an exit code", source: "process.exit(1)", handed: false },
  // globalThis.process and every other alias of process.
  { name: "a member of process through globalThis", source: "globalThis.process.emitWarning(x)", handed: true },
  { name: 'globalThis["process"] bound', source: 'const p = globalThis["process"]\np.emitWarning(x)', handed: true },
  { name: 'a stream of globalThis["process"]', source: 'f(globalThis["process"].stdout)', handed: true },
  { name: "global.process bound", source: "const p = global.process\np.emitWarning(x)", handed: true },
  { name: "a stream of global.process", source: "f(global.process.stdout)", handed: true },
  { name: "self.process", source: "const p = self.process", handed: true },
  { name: "window.process", source: "const p = window.process", handed: true },
  { name: "globalThis cast", source: '(globalThis as any)["process"].emitWarning(x)', handed: true },
  { name: "globalThis handed on", source: "const g = globalThis\ng.process.emitWarning(x)", handed: true },
  { name: "a member of globalThis by a computed key", source: "const p = globalThis[name]", handed: true },
  { name: "process destructured from globalThis", source: "const { process: p } = globalThis", handed: true },
  { name: "process passed on", source: "f(process)", handed: true },
  { name: "process destructured", source: "const { stdout } = process", handed: true },
  { name: "process in an object", source: "run({ process })", handed: true },
  { name: "process exported", source: "export default process", handed: true },
  { name: "a stream imported", source: 'import { stderr } from "node:process"', handed: true },
  { name: "process required", source: 'const p = require("process")', handed: true },
  { name: "process imported at run time", source: 'const p = await import("node:process")', handed: true },
  { name: "process re-exported", source: 'export { stdout } from "node:process"', handed: true },
  { name: "process loaded through import.meta.require", source: 'import.meta.require("node:process")', handed: true },
  { name: "import.meta handed on", source: "const meta = import.meta", handed: true },
  { name: "import.meta.require taken off its call", source: "const load = import.meta.require", handed: true },
  { name: "module.require", source: 'const fs = module.require("node:fs")', handed: true },
  {
    name: "process through two names of the global object",
    source: "const p = globalThis.global.process",
    handed: true,
  },
  { name: "process's type", source: "type P = typeof process", handed: false },
  {
    name: "a property named process destructured from a local value",
    source: "const { process: p } = options",
    handed: false,
  },
  { name: "a stream passed on", source: "f(process.stdout)", handed: true },
  { name: "a stream passed on through globalThis", source: "f(globalThis.process.stdout)", handed: true },
  { name: "a stream cast and passed on", source: "f(process.stdout as Writable)", handed: true },
  { name: "a stream's descriptor", source: "fs.writeSync(process.stdout.fd, x)", handed: true },
  { name: "a bound write", source: "const w = process.stdout.write.bind(process.stdout)", handed: true },
  { name: "a stream's method taken off its call", source: "const listen = process.stdout.on", handed: true },
  { name: "a write called through call", source: "process.stdout.write.call(undefined, x)", handed: true },
  { name: "a local value named global", source: "const global = load()\nglobal.config", handed: false },
  { name: "a parameter named process", source: "function f(process: P) {\n  process.emitWarning(x)\n}", handed: false },
  { name: "the environment through globalThis", source: "const home = globalThis.process.env.HOME", handed: false },
  { name: "a global other than process", source: "globalThis.fetch(url)", handed: false },
  { name: "process in a type", source: "type E = typeof process.env", handed: false },
  { name: "a stream in a type", source: "let s: typeof process.stdout", handed: false },
  { name: "process's environment", source: "const home = process.env.HOME", handed: false },
  { name: "the folder of this module", source: "const dir = import.meta.dir", handed: false },
  // Bun.stdout, Bun.stderr and the other members of Bun outside a short list.
  { name: "Bun's stdout", source: "Bun.write(Bun.stdout, x)", handed: true },
  { name: "a writer of Bun's stderr", source: "Bun.stderr.writer().write(x)", handed: true },
  {
    name: "Bun's streams imported from bun",
    source: 'import { stdout, write } from "bun"\nwrite(stdout, x)',
    handed: true,
  },
  { name: "bun required", source: 'const { stderr } = require("bun")', handed: true },
  { name: "Bun through globalThis", source: 'f(globalThis["Bun"].stdout)', handed: true },
  { name: "Bun handed on", source: "const b = Bun\nb.stdout", handed: true },
  { name: "a member of Bun by a computed key", source: "Bun[name]", handed: true },
  { name: "Bun's shell, which prints what it runs", source: "await Bun.$`echo ${x}`", handed: true },
  { name: "Bun.spawn, whose stderr is the terminal's", source: 'Bun.spawn(["a"])', handed: true },
  { name: "a computed member of Bun.file called", source: 'Bun.file[name]("a.json")', handed: true },
  { name: "a file of Bun bound by its path", source: 'const f = Bun.file("a.json")', handed: false },
  { name: "Bun.write to Bun.file of a path", source: 'Bun.write(Bun.file("a.json"), x)', handed: false },
  { name: "a pause", source: "await Bun.sleep(10)", handed: false },
  { name: "Bun's stdin read", source: "const s = Bun.stdin.stream()", handed: false },
  // console, whose methods the guard reads as writes, only as a call.
  { name: "console passed on", source: "const c = console\nc.log(x)", handed: true },
  { name: "console.log passed on", source: "lines.forEach(console.log)", handed: true },
  { name: "console through globalThis", source: "const c = globalThis.console", handed: true },
  { name: "console's module imported", source: 'import { log } from "node:console"', handed: true },
  { name: "console replaced", source: "console.log = f", handed: true },
  { name: "a method of console by a computed key", source: "console[name](x)", handed: true },
  { name: "console.log called through call", source: "console.log.call(console, x)", handed: true },
  { name: "a computed member of console.log called", source: "console.log[name](x)", handed: true },
  // A module that runs code from a string, starts a child or names a module at run time.
  { name: "a module loaded by a computed name", source: "const m = require(name)", handed: true },
  { name: "a module imported by a computed name", source: "const m = await import(name)", handed: true },
  { name: "eval", source: "eval(code)", handed: true },
  { name: "a new Function", source: "const f = new Function(code)", handed: true },
  { name: "vm imported", source: 'import vm from "node:vm"', handed: true },
  { name: "createRequire imported", source: 'import { createRequire } from "node:module"', handed: true },
  { name: "child_process imported", source: 'import { spawn } from "node:child_process"', handed: true },
  { name: "a worker started", source: 'import { Worker } from "node:worker_threads"', handed: true },
  { name: "a REPL started", source: 'import repl from "node:repl"', handed: true },
  { name: "a cluster worker started", source: 'import cluster from "node:cluster"', handed: true },
  { name: "a child given the terminal", source: 'run(command, { stdout: "inherit" })', handed: true },
  { name: "a child given descriptors", source: "run(command, { stdio: [0, 1, 2] })", handed: true },
  {
    name: "a child whose output is piped",
    source: 'run(command, { stdout: "pipe", stderr: "ignore" })',
    handed: false,
  },
  // util's writers.
  { name: "util's debuglog", source: 'import { debuglog } from "node:util"\ndebuglog("x")(y)', handed: true },
  { name: "util's deprecate, which warns", source: 'import util from "node:util"\nutil.deprecate(f, m)', handed: true },
  {
    name: "util's comparison",
    source: 'import { isDeepStrictEqual } from "node:util"\nisDeepStrictEqual(a, b)',
    handed: false,
  },
  // What draws to the terminal on its own: Effect's services and logger, Clack, OpenTUI and the TUI.
  { name: "Effect's Console imported", source: 'import { Console } from "effect"', handed: true },
  { name: "Effect's Stdio imported", source: 'import { Effect, Stdio } from "effect"', handed: true },
  {
    name: "Effect's Terminal imported by path",
    source: 'import { Terminal as T } from "@effect/platform"',
    handed: true,
  },
  { name: "Effect's Stdio module imported", source: 'import * as S from "effect/Stdio"', handed: true },
  { name: "Effect's Logger imported", source: 'import { Logger } from "effect"', handed: true },
  { name: "Effect's namespace imported", source: 'import * as E from "effect"', handed: true },
  { name: "Clack imported", source: 'import { log } from "@clack/prompts"', handed: true },
  { name: "OpenTUI imported", source: 'import { createCliRenderer } from "@opentui/core"', handed: true },
  { name: "the TUI imported", source: 'import { run } from "@orbit/tui"', handed: true },
  { name: "Mini imported at run time", source: 'const mini = import("@orbit/tui/mini")', handed: true },
  { name: "Clack's types imported", source: 'import type { CommonOptions } from "@clack/prompts"', handed: false },
  {
    name: "nothing but Clack's types imported",
    source: 'import { type CommonOptions } from "@clack/prompts"',
    handed: false,
  },
  { name: "Effect's Console re-exported", source: 'export { Console } from "effect"', handed: true },
  { name: "process imported with import =", source: 'import p = require("node:process")', handed: true },
  { name: "every export of fs re-exported", source: 'export * from "node:fs"', handed: true },
  { name: "a reader of fs re-exported", source: 'export { readFileSync } from "node:fs"', handed: false },
  { name: "a writer of util re-exported", source: 'export { debuglog } from "node:util"', handed: true },
  { name: "a writer of tty re-exported", source: 'export { WriteStream } from "node:tty"', handed: true },
  { name: "Mini's types imported", source: 'import type { MiniFrontendInput } from "@orbit/tui/mini"', handed: false },
  {
    name: "a helper of the TUI imported",
    source: 'import { toolOutputText } from "@orbit/tui/mini/tool"',
    handed: false,
  },
  { name: "Effect imported", source: 'import { Effect, Option } from "effect"', handed: false },
  { name: "UI imported", source: 'import { UI } from "./ui"', handed: false },
  // Terminal devices, named in a string or a template.
  { name: "a terminal device", source: 'fs.openSync("/dev/tty", "w")', handed: true },
  { name: "the proc entry of descriptor 1", source: 'fs.writeFileSync("/proc/self/fd/1", x)', handed: true },
  { name: "the proc entry of a pid", source: "const p = `/proc/${pid}/fd/2`", handed: true },
  { name: "the Windows console", source: 'const t = "CONOUT$"', handed: true },
  { name: "the Windows console device", source: 'const t = "CON"', handed: true },
  { name: "the Windows console's error stream", source: 'const t = "conerr$"', handed: true },
  { name: "the Windows console by its device path", source: 'const t = "\\\\\\\\.\\\\CON"', handed: true },
  {
    name: "a stream named in a comment or a string",
    source: '// f(process.stdout)\nconst s = "process.stderr"',
    handed: false,
  },
  // The calls the guard reads as writes, and the file's own helpers that forward to them.
  { name: "UI.println passed on", source: "items.forEach(UI.println)", handed: true },
  { name: "UI handed on", source: "const ui = UI", handed: true },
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
  {
    name: "a stream passed on after a regex literal",
    source: String.raw`s.replace(/"/g, ""); f(process.stdout)`,
    handed: true,
  },
  { name: "a write", source: "process.stdout.write(x)\nconsole.log(x)\nUI.println(x)", handed: false },
  {
    name: "a file's print called",
    source: "function print(line: string) {\n  process.stdout.write(line)\n}\nprint(x)",
    handed: false,
  },
  { name: "a stream's size", source: "if (process.stdout.isTTY) f(process.stderr.columns)", handed: false },
  { name: "a stream's listener", source: 'process.stdout.on("error", f)', handed: false },
  { name: "a write to a parenthesised stream", source: "(process.stdout)!.write(x)", handed: false },
  { name: "a write through ?.", source: "process.stdout?.write(x)", handed: false },
  { name: "a write to a cast stream", source: "(process.stdout as NodeJS.WriteStream).write(x)", handed: false },
  { name: 'a write through globalThis["process"]', source: 'globalThis["process"].stdout.write(x)', handed: false },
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

// Each write of a listed value is listed once: the table has an entry for each time its file writes the value, so a new
// write of a listed name in the same file fails here until it is escaped or listed with its own reason.
function unlistedWrites(written: readonly string[], table: readonly string[]) {
  const left = [...table]
  return [
    ...written.flatMap((value) => {
      const at = left.indexOf(value)
      if (at === -1) return [`written, not listed: ${value}`]
      left.splice(at, 1)
      return []
    }),
    ...left.map((value) => `listed, not written: ${value}`),
  ]
}

const listedFor = (file: string) =>
  listed.filter((entry) => entry[0] === file).flatMap((entry) => Array.from({ length: entry[3] ?? 1 }, () => entry[1]))

test.each(files)("$file writes only literals, escaped text and the values the table lists, once each", (item) => {
  expect(
    unlistedWrites(
      item.writes.flatMap((write) => write.values),
      listedFor(item.file),
    ),
  ).toEqual([])
})

test("every file the table lists is one that writes", () => {
  expect(listed.filter((entry) => !files.some((item) => item.file === entry[0])).map((entry) => entry[0])).toEqual([])
})

test.each([
  { name: "a second write of a listed value", written: ["message", "message"], table: ["message"], found: 1 },
  { name: "a write of a value not listed", written: ["other"], table: ["message"], found: 2 },
  { name: "a listed value no longer written", written: [], table: ["message"], found: 1 },
  { name: "each write listed once", written: ["message", "message"], table: ["message", "message"], found: 0 },
])("the table counts each write: $name", (row) => {
  expect(unlistedWrites(row.written, row.table)).toHaveLength(row.found)
})

test("a second write of a listed name in one file is found in the source", () => {
  const source = "function f(message: string) { UI.println(message); UI.println(message) }"
  expect(
    unlistedWrites(
      writes(source, "row.ts").flatMap((write) => write.values),
      ["message"],
    ),
  ).toEqual(["written, not listed: message"])
})

// Each place that reaches the terminal other than through a call this guard reads (see `handsOn`), with what writes
// there. A place is its text, once for each time the file has it, so a new one in a file already listed fails too.
const clack =
  'the Clack wrapper, which escapes each text it hands Clack (clack.test.ts "Clack $sink writes out the characters that act on a terminal")'
const handedOn: ReadonlyArray<readonly [file: string, place: string, reason: string]> = [
  [
    "commands/handlers/acp.ts",
    "process.stdout",
    "ACP's channel to the editor that started it, which reads JSON-RPC, not a terminal",
  ],
  [
    "commands/handlers/default.ts",
    'import "@orbit/tui"',
    "the terminal UI, which draws its own frames (the terminal UI's class 9 rows in docs/untrusted-repositories.md, tui/test/body-sinks.test.tsx)",
  ],
  ...[
    ["commands/handlers/mcp/add.ts", "writeFile(configPath)"],
    ["commands/handlers/plugin/add.ts", "writeFile(temporary)"],
    ["commands/handlers/plugin/remove.ts", "writeFile(temporary)"],
  ].map(
    ([file, place]) =>
      [file!, place!, "the config file it edits, a path that resolveConfigPath returns, not a terminal"] as const,
  ),
  ...Array.from(
    { length: 6 },
    () => ["commands/handlers/session/export.ts", "process.stderr", `the output of a Clack call: ${clack}`] as const,
  ),
  ...Array.from(
    { length: 2 },
    () =>
      [
        "commands/handlers/session/list.ts",
        '"inherit"',
        "the pager's output, which is the file's own output, listed above as escaped",
      ] as const,
  ),
  ...["process.stderr", "process.stderr", "process.stdout"].map(
    (place) =>
      [
        "commands/handlers/trust.ts",
        place,
        "the stream of the file's print, whose calls this guard reads as writes",
      ] as const,
  ),
  ...['"/dev/tty"', '"CONIN$"'].map(
    (place) =>
      ["mini-host.ts", place, "the terminal device, which it opens only to read keys from (a ReadStream)"] as const,
  ),
  [
    "mini.ts",
    'import("@orbit/tui/mini")',
    "Mini, which draws its own frames (Mini's class 9 rows in docs/untrusted-repositories.md, tui/test/body-sinks.test.tsx)",
  ],
  [
    "run/output-schema.ts",
    "Bun.file(path)",
    "the schema file --output-schema names, which it only reads (exists, bytes)",
  ],
  [
    "services/standalone.ts",
    '"inherit"',
    "the server's stderr with --print-logs, where it writes log lines that util's logging escapes (util/test/logging.test.ts \"a log value with control characters is written as JSON, in the file and on stderr\")",
  ],
  [
    "ssh-askpass.ts",
    'import { Stdio } from "effect"',
    "ssh's pipe, which gets the person's own answer through Effect's Stdio",
  ],
  ["ui/clack.ts", 'import "@clack/prompts"', clack],
  ...['import "@clack/core"', 'import "@clack/prompts"'].map(
    (place) =>
      [
        "ui/integration-picker.ts",
        place,
        'the picker, which draws its own rows with plain on each label and hint (clack.test.ts "Clack $sink writes out the characters that act on a terminal", the integration picker rows)',
      ] as const,
  ),
  ...['import "@opentui/core"', 'import "@opentui/solid"', "process.stdout"].map(
    (place) => ["ui/timeline.tsx", place, "createTimelineHost, which has no caller (this file)"] as const,
  ),
]

test("each place that reaches the terminal past the guard is one the table lists", () => {
  expect(
    sources.flatMap((item) => handsOn(item.text, item.file).map((place) => `${item.file}: ${place}`)).toSorted(),
  ).toEqual(handedOn.map((entry) => `${entry[0]}: ${entry[1]}`).toSorted())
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

// The ban list. A global, or a module a file imports or requires, that can reach the terminal is a root. The guard
// follows each reference to a root through every spelling of it (an import, a require, `import()`, a destructuring,
// `globalThis` and its other names, `["name"]`, `?.`, `!`, parentheses and `as`) to the members it reads, and each use
// outside the short lists below is a place the table has to list. A computed member, a root handed to other code and a
// module named at run time cannot be followed, so each is such a place too.

// The names of the global object.
const globalNames = /^(?:globalThis|global|self|window)$/
// The globals that are roots; a member of the global object outside them is not.
const globalRoots = /^(?:process|console|Bun|require|module|eval|Function|globalThis)$/
// The members of process that read or end the process; `stdout` and `stderr` are read in `place`.
const processReads =
  /^(?:env|argv|argv0|execArgv|execPath|cwd|chdir|platform|arch|pid|ppid|exit|exitCode|version|versions|on|off|once|kill|stdin|hrtime|uptime|title|umask|nextTick|getuid|getgid|memoryUsage|cpuUsage)$/
// The members of Bun that neither write nor start a child; `file` and `write` are read in `place`.
const bunReads =
  /^(?:stdin|env|sleep|sleepSync|which|version|revision|hash|nanoseconds|Glob|argv|main|inspect|deepEquals|stringWidth|fileURLToPath|pathToFileURL|resolveSync|randomUUIDv7|semver|password|CryptoHasher|gc|peek|escapeHTML|TOML|YAML)$/
// The modules a file may import, read member by member: the members of each that neither write nor take a descriptor.
const moduleReads: Record<string, RegExp> = {
  fs: /^(?:read|stat|lstat|exists|mkdir|mkdtemp|rm|unlink|rename|realpath|access|open|close|watch|unwatch|chmod|copyFile|cp|symlink|link|readlink|truncate|utimes|opendir|glob)\w*$|^(?:constants|Stats|Dirent|Dir)$/,
  "fs/promises":
    /^(?:read|stat|lstat|access|mkdir|mkdtemp|rm|unlink|rename|realpath|chmod|copyFile|cp|symlink|link|readlink|truncate|utimes|opendir|glob|constants|writeFile|appendFile|open)\w*$/,
  tty: /^(?:isatty|ReadStream)$/,
  util: /^(?:isDeepStrictEqual|inspect|format|formatWithOptions|promisify|callbackify|types|parseArgs|stripVTControlCharacters|styleText|TextEncoder|TextDecoder|getSystemErrorName|aborted|MIMEType|parseEnv)$/,
}
// The writers of fs that take a path or a descriptor: a path is fine, anything else may be descriptor 1 or 2.
const pathWriters = /^(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream)$/
const promiseWriters = /^(?:writeFile|appendFile|open)$/
// The modules that reach the terminal however they are used: the process, console and Bun modules, the ones that run
// code from a string or start a child, and the packages that draw to the terminal themselves.
const terminalModules =
  /^(?:process|console|bun|child_process|vm|module|worker_threads|repl|cluster|@clack\/.+|@opentui\/.+|@orbit\/tui|@orbit\/tui\/mini|(?:effect|@effect\/.+)\/(?:Stdio|Console|Terminal|Logger))$/
// The services of Effect that write to the streams, whatever module they come from.
const effectWriters = /^(?:Stdio|Console|Terminal|Logger)$/
// Paths that open a terminal or a descriptor of the process, on Linux, macOS and Windows.
const devices = /^(?:\/dev(?:\/|$)|\/proc(?:\/|$)|\\\\[.?](?:\\|$))|^(?:CON|CONIN\$|CONOUT\$|CONERR\$)(?:\..*)?$/i

/**
 * Each place in `source` that reaches stdout, stderr or the terminal other than through a call `writes` reads, as its
 * text. `file` names the file, which decides whether it is read as TSX.
 */
function handsOn(source: string, file = "row.ts") {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const checker = bind(tree)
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
  return all.flatMap((node) => place(node, { tree, checker, helpers }).map((text) => text.replace(/\s+/g, " ")))
}

type Scope = { tree: ts.SourceFile; checker: ts.TypeChecker; helpers: string[] }

/** The place `node` is, if it reaches the terminal past the guard. */
function place(node: ts.Node, scope: Scope): string[] {
  if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
    return devices.test(node.text) || node.text === "inherit" ? [node.getText()] : []
  // A descriptor handed to a stream, and a child given the terminal by descriptor.
  if (
    (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
    (key(node.name) === "fd" ||
      (ts.isPropertyAssignment(node) &&
        /^(?:stdio|stdout|stderr)$/.test(key(node.name)) &&
        nodes(node.initializer).some(ts.isNumericLiteral)))
  )
    return [node.getText()]
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return brought(node)
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
    return terminalModules.test(moduleName(node.moduleReference.expression)) ? [node.getText()] : []
  if (ts.isCallExpression(node) && loads(node)) {
    const name = moduleName(node.arguments[0])
    if (!name || terminalModules.test(name)) return [node.getText()]
    // A module read member by member that a declaration binds is followed through the names it binds.
    if (!(name in moduleReads) || ts.isVariableDeclaration(outer(node).parent)) return []
    return follow(node, [name], scope)
  }
  if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
    const use = outer(node).parent
    return ts.isPropertyAccessExpression(use) && use.name.text !== "require" ? [] : [use.getText()]
  }
  if (ts.isIdentifier(node) && reference(node)) {
    const root = origin(node, scope)
    if (root && (globalRoots.test(root[0]!) || root[0]! in moduleReads)) {
      // `require("x")` is read as the module it loads.
      if (root[0] === "require" && root.length === 1 && loads(outer(node).parent)) return []
      return follow(node, root, scope)
    }
  }
  // A call the guard reads as a write, or a helper of the file that forwards to one, handed to other code.
  if (!(ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isIdentifier(node))) return []
  if (ts.isIdentifier(node) && !reference(node)) return []
  const name = member(node)
  if (!name) return []
  const use = outer(node)
  if (name === "UI")
    return (ts.isPropertyAccessExpression(use.parent) || ts.isElementAccessExpression(use.parent)) &&
      use.parent.expression === use
      ? []
      : [node.getText()]
  if (!name.includes(".") && !scope.helpers.includes(name)) return []
  return sink.test(name) && !(ts.isCallExpression(use.parent) && use.parent.expression === use) ? [node.getText()] : []
}

/** What an import or an export brings in that reaches the terminal. */
function brought(node: ts.ImportDeclaration | ts.ExportDeclaration) {
  if (!node.moduleSpecifier) return []
  const name = moduleName(node.moduleSpecifier)
  const clause = ts.isImportDeclaration(node) ? node.importClause : undefined
  if (clause?.isTypeOnly || (ts.isExportDeclaration(node) && node.isTypeOnly)) return []
  const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause
  const named =
    bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
      ? bindings.elements
          .filter((element) => !element.isTypeOnly)
          .map((element) => (element.propertyName ?? element.name).text)
      : []
  // An import of nothing but types loads nothing.
  if (clause && !clause.name && bindings && ts.isNamedImports(bindings) && named.length === 0) return []
  const whole = ts.isImportDeclaration(node)
    ? !clause || (bindings !== undefined && ts.isNamespaceImport(bindings))
    : !bindings || ts.isNamespaceExport(bindings)
  const keyword = ts.isImportDeclaration(node) ? "import" : "export"
  const from = node.moduleSpecifier.getText()
  if (terminalModules.test(name)) return [`${keyword} ${from}`]
  if (whole && (/^(?:effect|@effect\/.+)$/.test(name) || (ts.isExportDeclaration(node) && name in moduleReads)))
    return [`${keyword} * from ${from}`]
  // An export of a module read member by member hands on what it exports.
  const handed = named.filter(
    (item) =>
      effectWriters.test(item) ||
      (ts.isExportDeclaration(node) && name in moduleReads && !moduleReads[name]!.test(item)),
  )
  return handed.length > 0 ? [`${keyword} { ${handed.join(", ")} } from ${from}`] : []
}

/** The places a use of `root` (a global, or a module with the member a binding took) reaches past the guard. */
function follow(node: ts.Node, root: string[], scope: Scope) {
  const read = chain(node)
  return reaches([...root, ...read.names], read.top, scope)
}

/** Whether reading `path` at `top` reaches the terminal past the guard, as the place it is. */
function reaches(path: string[], top: ts.Node, scope: Scope): string[] {
  const use = outer(top)
  const call = ts.isCallExpression(use.parent) && use.parent.expression === use ? use.parent : undefined
  const argument = call?.arguments[0]
  const at = [top.getText()]
  const given = [`${top.getText()}(${argument?.getText() ?? ""})`]
  const [name, ...rest] = path
  if (name === "globalThis") {
    // A member of the global object is the global it names; the object itself, or a computed member of it, is not
    // followed.
    if (rest[0] === undefined || rest[0] === "") return at
    const global = globalNames.test(rest[0]) ? "globalThis" : rest[0]
    return globalRoots.test(global) ? reaches([global, ...rest.slice(1)], top, scope) : []
  }
  if (name === "process") {
    if (rest[0] === "stdout" || rest[0] === "stderr") {
      // A stream's size is read, and its `write` is a call the guard reads (one taken off its call is found below).
      if (/^(?:isTTY|columns|rows)$/.test(rest[1] ?? "")) return []
      return /^(?:write|on|off|once)$/.test(rest[1] ?? "") && call ? [] : at
    }
    return rest[0] !== undefined && processReads.test(rest[0]) ? [] : at
  }
  // A method of console taken off its call is a call the guard reads handed on, found below `follow` in `place`.
  if (name === "console") return rest.length > 0 && rest[0] !== "" ? [] : at
  if (name === "Bun") {
    if (rest.length === 1 && rest[0] === "file")
      return call && (pathLike(argument, scope) || readOnly(call)) ? [] : given
    if (rest.length === 1 && rest[0] === "write")
      return call && (pathLike(argument, scope) || bunFileOfPath(argument, scope)) ? [] : given
    return rest[0] !== undefined && bunReads.test(rest[0]) ? [] : at
  }
  if (name !== undefined && name in moduleReads) {
    // `fs.promises` is the module `fs/promises`; its writers and `open` take a path only, as the writers of fs do.
    if (name === "fs" && rest[0] === "promises") return reaches(["fs/promises", ...rest.slice(1)], top, scope)
    if (
      rest.length === 1 &&
      ((name === "fs" && pathWriters.test(rest[0]!)) || (name === "fs/promises" && promiseWriters.test(rest[0]!)))
    )
      return call && pathLike(argument, scope) ? [] : given
    return rest[0] !== undefined && moduleReads[name]!.test(rest[0]) ? [] : at
  }
  // `require`, `module`, `eval` and `Function` run or load code the guard cannot read.
  return at
}

/** The static members read off `node` (`.name`, `["name"]`, through `?.`, `!`, parentheses and `as`), and the access that reads the last. */
function chain(node: ts.Node) {
  const names: string[] = []
  let top = node
  for (;;) {
    const access = outer(top).parent
    if (ts.isPropertyAccessExpression(access) && access.expression === outer(top)) {
      names.push(access.name.text)
      top = access
      continue
    }
    if (ts.isElementAccessExpression(access) && access.expression === outer(top)) {
      top = access
      // A computed member cannot be followed, so it ends the chain unread.
      if (!ts.isStringLiteralLike(access.argumentExpression)) return { names: [...names, ""], top }
      names.push(access.argumentExpression.text)
      continue
    }
    return { names, top }
  }
}

/**
 * What an identifier names: a global (the global object under any of its names is `globalThis`), or the module a
 * binding imports or requires with the member it takes. A value the file declares otherwise names nothing.
 */
function origin(node: ts.Identifier, scope: Scope): string[] | undefined {
  const symbol = ts.isShorthandPropertyAssignment(node.parent)
    ? scope.checker.getShorthandAssignmentValueSymbol(node.parent)
    : ts.isExportSpecifier(node.parent)
      ? scope.checker.getExportSpecifierLocalTargetSymbol(node.parent)
      : scope.checker.getSymbolAtLocation(node)
  const declaration = symbol?.declarations?.find((item) => item.getSourceFile() === scope.tree)
  if (!declaration) return [globalNames.test(node.text) ? "globalThis" : node.text]
  if (ts.isImportSpecifier(declaration))
    return [
      moduleName(declaration.parent.parent.parent.moduleSpecifier),
      (declaration.propertyName ?? declaration.name).text,
    ]
  if (ts.isNamespaceImport(declaration)) return [moduleName(declaration.parent.parent.moduleSpecifier)]
  if (ts.isImportClause(declaration)) return [moduleName(declaration.parent.moduleSpecifier)]
  if (ts.isImportEqualsDeclaration(declaration) && ts.isExternalModuleReference(declaration.moduleReference))
    return [moduleName(declaration.moduleReference.expression)]
  if (ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isIdentifier(declaration.name))
    return required(declaration.initializer)
  if (
    ts.isBindingElement(declaration) &&
    ts.isObjectBindingPattern(declaration.parent) &&
    ts.isVariableDeclaration(declaration.parent.parent) &&
    declaration.parent.parent.initializer
  ) {
    const module = required(declaration.parent.parent.initializer)
    return module && [...module, (declaration.propertyName ?? declaration.name).getText()]
  }
  return undefined
}

/** The module an expression loads, through `await`, parentheses and `as`. */
function required(node: ts.Expression) {
  const inner = unwrap(node)
  if (!ts.isCallExpression(inner) || !loads(inner)) return undefined
  const name = moduleName(inner.arguments[0])
  return name ? [name] : undefined
}

/**
 * Whether a node is a call of `require` or `import()`. (`module.require` and `import.meta.require` are places of their
 * own, see `place`.)
 */
function loads(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node)) return false
  const callee = unwrap(node.expression)
  return callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")
}

/** The name of a property in an object literal, or "" when it is computed from something other than a literal. */
function key(name: ts.PropertyName) {
  const inner = ts.isComputedPropertyName(name) ? name.expression : name
  return ts.isIdentifier(inner) || ts.isStringLiteralLike(inner) ? inner.text : ""
}

/** A module's name without `node:`, or "" when it is not a literal. */
function moduleName(node: ts.Node | undefined) {
  return node && ts.isStringLiteralLike(node) ? node.text.replace(/^node:/, "") : ""
}

/** Whether an argument is a path for certain: a string, a template, or what the path module returns. */
function pathLike(node: ts.Expression | undefined, scope: Scope) {
  if (!node) return false
  const inner = unwrap(node)
  if (ts.isStringLiteralLike(inner) || ts.isTemplateExpression(inner)) return true
  // A constant is the path it was set to.
  const declaration = ts.isIdentifier(inner)
    ? scope.checker.getSymbolAtLocation(inner)?.declarations?.find(ts.isVariableDeclaration)
    : undefined
  if (declaration?.initializer && ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const)
    return pathLike(declaration.initializer, scope)
  const root = ts.isCallExpression(inner) ? first(inner.expression) : undefined
  return root !== undefined && origin(root, scope)?.[0] === "path"
}

/** Whether an argument is `Bun.file` of a path. */
function bunFileOfPath(node: ts.Expression | undefined, scope: Scope) {
  const inner = node && unwrap(node)
  return (
    inner !== undefined &&
    ts.isCallExpression(inner) &&
    member(inner.expression) === "Bun.file" &&
    pathLike(inner.arguments[0], scope)
  )
}

/** Whether what a call returns is only read: `Bun.file(x).text()` and the like cannot write. */
function readOnly(call: ts.CallExpression) {
  const use = outer(call).parent
  return (
    ts.isPropertyAccessExpression(use) &&
    /^(?:text|json|arrayBuffer|bytes|exists|stream|size|type)$/.test(use.name.text)
  )
}

/** The identifier an access starts from. */
function first(node: ts.Node): ts.Identifier | undefined {
  const inner = unwrap(node)
  if (ts.isIdentifier(inner)) return inner
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner) || ts.isCallExpression(inner))
    return first(inner.expression)
  return undefined
}

/** A checker for one file alone, with no library and no other module, so a name it cannot resolve is a global. */
function bind(tree: ts.SourceFile) {
  const host: ts.CompilerHost = {
    getSourceFile: (name) => (name.endsWith(tree.fileName) ? tree : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "",
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    fileExists: (name) => name.endsWith(tree.fileName),
    readFile: () => undefined,
  }
  return ts
    .createProgram({
      rootNames: [tree.fileName],
      options: { noLib: true, noResolve: true, types: [], moduleDetection: ts.ModuleDetectionKind.Force },
      host,
    })
    .getTypeChecker()
}

/** Every node of a parsed tree. */
function nodes(tree: ts.Node) {
  const all: ts.Node[] = []
  const visit = (node: ts.Node) => {
    all.push(node)
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return all
}

/** The dotted name an identifier or a member access reads, such as `process.stdout.write`, through `()`, `!`, `as`, `?.` and `["x"]`. */
function member(node: ts.Node): string | undefined {
  if (ts.isIdentifier(node)) return node.text
  if (wraps(node)) return member(node.expression)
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

/** Whether a node only wraps the expression in it: parentheses, `!`, `as`, `satisfies`, a type assertion or `await`. */
function wraps(
  node: ts.Node,
): node is
  | ts.ParenthesizedExpression
  | ts.NonNullExpression
  | ts.AsExpression
  | ts.SatisfiesExpression
  | ts.TypeAssertion
  | ts.AwaitExpression {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isAwaitExpression(node)
  )
}

/** The expression inside the wrappers around it. */
function unwrap(node: ts.Node): ts.Node {
  return wraps(node) ? unwrap(node.expression) : node
}

/** `node` with the wrappers around it. */
function outer(node: ts.Node): ts.Node {
  return wraps(node.parent) ? outer(node.parent) : node
}

/** Whether an identifier is a value read in code, rather than a name being declared, a property's name or a type's. */
function reference(node: ts.Identifier) {
  if (ts.findAncestor(node, (item) => ts.isTypeNode(item) && !ts.isExpressionWithTypeArguments(item))) return false
  if (ts.isShorthandPropertyAssignment(node.parent)) return true
  if (ts.isBindingElement(node.parent) && node.parent.propertyName === node) return false
  if (ts.isExportSpecifier(node.parent))
    return node.parent.propertyName === undefined || node.parent.propertyName === node
  return !("name" in node.parent && node.parent.name === node)
}
