import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import { heldLines } from "../src/util/trust"

// Class 9, for every line the orb CLI writes to a terminal. A value that a server, a file, a plugin, an npm registry or
// a model chose has to pass `plain`, `progress`, `body`, `json` or `jsonLine` (`@orbit/flow/plain`) where it is
// written, or the table below has to say why the value needs none. So a new write of such a value fails here until it
// is escaped or listed with its reason, and the class stays closed when a command is added.
//
// The guard reads each call that writes to stdout or stderr (see `sink`) and keeps the parts of its text that are not
// literals, Orbit's terminal styles, counts or one of those calls. A part that only feeds a call (the array a `map`
// walks, the condition of a `?:`) is not written, so it is not kept. A file that hands the streams themselves on is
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
  ["commands/handlers/pair.ts", "link", "Orbit: a pairing link to one of its own addresses"],
  ["commands/handlers/pair.ts", "line", "Orbit: a line of the QR code of that link"],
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

// The calls that write to a terminal: the streams' own `write`, `console`, `UI.println` (`run/ui.ts`), and the
// helpers that forward what they are given, `print` (`doctor.ts`, `trust.ts`) and `out` (`run/stream.ts`).
const sink =
  /\bprocess\.(?:stdout|stderr)\.write\(|\b(?:stdout|stream)\.write\(|\bconsole\.(?:log|error|warn|info|debug|trace|table|dir)\(|\bUI\.println\(|(?<![.\w])(?<!function )(?:println|print|out)\(/g

test.each([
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
    values: ["row"],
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
  { name: "Orbit's styles", source: "UI.println(UI.Style.TEXT_DIM + label + UI.Style.TEXT_NORMAL)", values: ["label"] },
  {
    name: "an error's message",
    source: "process.stderr.write(errorMessage(error) + EOL)",
    values: ["errorMessage(error)"],
  },
  { name: "a raw value before ??", source: 'process.stdout.write(`x ${x ?? "-"}`)', values: ["x"] },
  { name: "an optional chain before ??", source: 'process.stdout.write(`x ${(a?.b ?? "c")}`)', values: ["a?.b"] },
  { name: "a call inside a comment", source: "// process.stdout.write(x)\nprocess.stdout.write(y)", values: ["y"] },
])("the guard keeps $name", (row) => {
  expect(writes(row.source).flatMap((write) => write.values)).toEqual([...row.values])
})

const files = (
  await Promise.all(
    (await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan(src))).toSorted().map(async (file) => ({
      file: file.replaceAll("\\", "/"),
      writes: writes(await Bun.file(path.join(src, file)).text()),
    })),
  )
).filter((item) => item.writes.length > 0)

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

// A file that hands stdout or stderr itself to other code writes through a name this guard does not read, so each one
// is listed with what writes to it.
const handedOn = [
  ["commands/handlers/acp.ts", "ACP's channel to the editor that started it, which reads JSON-RPC, not a terminal"],
  ["commands/handlers/session/export.ts", "the output of a Clack call, which ui/clack.ts escapes (clack.test.ts)"],
  ["commands/handlers/trust.ts", "the stream of the file's print, whose calls this guard reads as writes"],
  ["ui/timeline.tsx", "the stream of createTimelineHost, which has no caller"],
]

test("no file hands stdout or stderr on, except the ones the table lists", async () => {
  const found = await Promise.all(
    (await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan(src))).map(async (file) => {
      const text = await Bun.file(path.join(src, file)).text()
      const map = levels(text)
      const uses = [
        ...text.matchAll(/\bprocess\.(?:stdout|stderr)\b(?!\.(?:write\(|isTTY\b|columns\b|rows\b|on\(|off\(|once\())/g),
      ]
      return uses.some((use) => map.code[use.index]) ? [file.replaceAll("\\", "/")] : []
    }),
  )
  expect(found.flat().toSorted()).toEqual(handedOn.map((entry) => entry[0]))
})

// Two reasons of the table that no other file pins.
test("heldLines writes out a held file's name", () => {
  const folder = path.join(path.sep, "project")
  const lines = heldLines(folder, [
    { path: path.join(folder, "a\u001b]0;pwned\u0007\u009b31m\u202e.json"), kinds: ["mcp"] },
    { path: path.join(folder, "plain.json"), kinds: ["mcp"] },
  ])

  expect(lines.filter((line) => /\p{C}/u.test(line))).toEqual([])
  expect(lines.join("\n")).toContain("\\x1b]0;pwned")
  expect(lines.join("\n")).toContain("plain.json")
})

test("createTimelineHost has no caller", async () => {
  const callers = await Promise.all(
    (await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan(src)))
      .filter((file) => !file.replaceAll("\\", "/").endsWith("ui/timeline.tsx"))
      .map(async (file) => ({ file, text: await Bun.file(path.join(src, file)).text() })),
  )
  expect(callers.filter((item) => /createTimelineHost|ui\/timeline/.test(item.text)).map((item) => item.file)).toEqual(
    [],
  )
})

/** Each call in `source` that writes to a terminal, with the parts of its text that are not escaped where they are written. */
function writes(source: string) {
  const map = levels(source)
  return [...source.matchAll(sink)]
    .filter((match) => map.code[match.index])
    .map((match) => {
      const parts = split(argument(source.slice(match.index + match[0].length - 1)), /,/)
      // A write's other arguments are an encoding or a callback, and `print`'s is the stream it writes to.
      const written = /write\($|print\($/.test(match[0]) ? parts.slice(0, 1) : parts
      return { line: source.slice(0, match.index).split("\n").length, values: written.flatMap(unescaped) }
    })
}

/** The parts of an expression that reach the terminal as they are. */
function unescaped(expression: string): string[] {
  const text = expression.trim().replace(/,$/, "").trim()
  if (!text) return []
  if (text.startsWith("(") && whole(text)) return unescaped(text.slice(1, -1))
  const condition = split(text, /(?<!\?)\?(?![.?])/)
  if (condition.length > 1) return split(condition.slice(1).join("?"), /:/).flatMap(unescaped)
  const operands = split(text, /(?:\+|\?\?|\|\||&&)/)
  if (operands.length > 1) return operands.flatMap(unescaped)
  if (text.startsWith("...")) return unescaped(text.slice(3))
  if (/^["'`]/.test(text) && whole(text)) return text.startsWith("`") ? interpolations(text).flatMap(unescaped) : []
  if (text.startsWith("[") && whole(text)) return split(text.slice(1, -1), /,/).flatMap(unescaped)
  if (/^(?:\d+|EOL|(?:UI\.)?Style\.\w+)$/.test(text)) return []
  // A count, a rounded amount or a date has no text that a file or a server chose.
  if (/^[\w.]+\.length$|^Math\.\w+\(|^new Date\(.*\)\.to\w*String\(\)$/s.test(text)) return []
  if (/^(?:plain|progress|body|json|jsonLine)\(/.test(text) && whole(text.slice(text.indexOf("(")))) return []
  const call = outerCall(text)
  if (call?.name === "join") return [...unescaped(call.receiver), ...unescaped(call.argument)]
  if (call?.name === "map" && /^(?:plain|progress|body)$/.test(call.argument.trim())) return []
  const arrow = /^(?:\w+|\([^()]*\))\s*=>\s*([\s\S]+)$/.exec(call?.argument.trim() ?? "")
  if (call?.name === "map" && arrow) return unescaped(arrow[1]!)
  if (call && /^(?:padEnd|padStart|trim|trimEnd|trimStart|split|filter|toSorted)$/.test(call.name))
    return unescaped(call.receiver)
  return [text.replace(/\s+/g, " ")]
}

/** The method called last on a chain that makes up the whole of `text`, such as `rows.map(...).join(EOL)`. */
function outerCall(text: string) {
  const map = levels(text)
  const last = [...text.matchAll(/\.(\w+)\(/g)].findLast(
    (match) =>
      map.code[match.index] && map.depth[match.index] === 0 && whole(text.slice(match.index + match[0].length - 1)),
  )
  if (!last) return undefined
  const open = last.index + last[0].length - 1
  return { receiver: text.slice(0, last.index), name: last[1]!, argument: text.slice(open + 1, -1) }
}

/** Whether the bracket, quote or template that opens `text` is the one that closes it at its end. */
function whole(text: string) {
  const map = levels(text)
  return text.length > 1 && map.depth.slice(1).every((depth) => depth > 0) && map.open === 0
}

/** The text between the bracket that opens `text` and the one that closes it. */
function argument(text: string) {
  const map = levels(text)
  const end = map.depth.findIndex(
    (depth, index) => index > 0 && map.code[index] && depth === 1 && ")]}".includes(text[index]!),
  )
  return end === -1 ? text.slice(1) : text.slice(1, end)
}

/** `text` cut at each match of `separator` outside every bracket, string and template. */
function split(text: string, separator: RegExp) {
  const map = levels(text)
  const cuts = map.depth.flatMap((depth, index) => {
    if (!map.code[index] || depth !== 0) return []
    // Sticky, so that a lookbehind sees the character before the separator (the first ? of ??).
    const match = new RegExp(separator.source, "y")
    match.lastIndex = index
    const found = match.exec(text)
    return found ? [[index, index + found[0].length] as const] : []
  })
  // A separator longer than one character, such as `??`, is cut once, at its first character.
  const kept = cuts.filter((cut, index) => index === 0 || cut[0] >= cuts[index - 1]![1])
  return [0, ...kept.map((cut) => cut[1])]
    .map((start, index) => text.slice(start, kept[index]?.[0] ?? text.length).trim())
    .filter(Boolean)
}

/** The expressions inside the `${...}` of a template literal. */
function interpolations(template: string) {
  const map = levels(template)
  return map.depth.flatMap((depth, index) => {
    if (map.code[index] || depth !== 1 || !template.startsWith("${", index)) return []
    const end = map.depth.findIndex(
      (inner, at) => at > index + 1 && map.code[at] && inner === 2 && template[at] === "}",
    )
    return [template.slice(index + 2, end)]
  })
}

/**
 * For each character of `text`, how many brackets, quotes and template parts are open before it, and whether it is code
 * rather than the text of a string, a template or a comment; and how many are still open at the end.
 */
function levels(text: string) {
  const stack: string[] = []
  const depth: number[] = []
  const code: boolean[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    const top = stack.at(-1)
    depth[index] = stack.length
    code[index] = top !== "'" && top !== '"' && top !== "`"
    if (!code[index]) {
      if (char === "\\" || (top === "`" && char === "$" && text[index + 1] === "{")) {
        depth[index + 1] = stack.length
        code[index + 1] = false
        if (char === "$") stack.push("${")
        index++
        continue
      }
      if (char === top) stack.pop()
      continue
    }
    if (char === "/" && (text[index + 1] === "/" || text[index + 1] === "*")) {
      const end = text[index + 1] === "/" ? text.indexOf("\n", index) : text.indexOf("*/", index) + 1
      const last = end <= 0 ? text.length - 1 : end
      for (let at = index; at <= last; at++) {
        depth[at] = stack.length
        code[at] = false
      }
      index = last
      continue
    }
    if ("'\"`([{".includes(char)) stack.push(char)
    if (")]}".includes(char)) stack.pop()
  }
  return { depth, code, open: stack.length }
}
