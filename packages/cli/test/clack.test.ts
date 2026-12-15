import { afterEach, expect, spyOn, test } from "bun:test"
import type { CommonOptions } from "@clack/prompts"
import { Glob } from "bun"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"
import {
  autocomplete,
  cancel,
  confirm,
  intro,
  log,
  multiselect,
  outro,
  password,
  select,
  spinner,
  text,
} from "../src/ui/clack"
import { selectIntegration } from "../src/ui/integration-picker"
import { printError } from "../src/util/error"

// What the CLI's prompts, pickers and status lines draw comes from a server, a config file, an integration or the
// store: a session title, an MCP server's name, a credential label, a form field, an authentication command's output
// (class 9). Each row hands one field a set-title sequence, a C1 control sequence, DEL and a right-to-left override, and
// reads what Clack wrote to its output stream. The escaped `\x1b]0;pwned` is the control that shows the field was drawn.
const hostile = "e\u001b]0;pwned\u0007\u009b31m\u007f\u202eend"
const raw = ["\u001b]0;pwned", "\u0007", "\u009b", "\u007f", "\u202e"]
const deadline = 10_000

afterEach(() => {
  process.exitCode = 0
})

function sink() {
  const chunks: string[] = []
  const output = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk))
      done()
    },
  })
  return { output, text: () => chunks.join("") }
}

// Waits on the marker itself, escaped or raw, so a slow machine only makes the row slower.
async function drawn(text: () => string) {
  const start = Date.now()
  while (!text().includes("pwned")) {
    if (Date.now() - start > deadline) throw new Error(`the marker was never drawn:\n${text()}`)
    await Bun.sleep(5)
  }
}

// Draws a prompt, presses the keys a row needs, waits for the marker and then cancels the prompt.
async function prompted(run: (streams: Required<CommonOptions>) => Promise<unknown>, keys = "") {
  const screen = sink()
  const input = new PassThrough()
  const controller = new AbortController()
  const result = run({ input, output: screen.output, signal: controller.signal })
  if (keys) input.write(keys)
  await drawn(screen.text)
  controller.abort()
  await result
  return screen.text()
}

const said = (draw: (options: CommonOptions) => void) => {
  const screen = sink()
  draw({ output: screen.output })
  return screen.text()
}

const options = (field: "label" | "hint") => [
  { value: "first", label: field === "label" ? hostile : "first", hint: field === "hint" ? hostile : undefined },
  { value: "second", label: "second" },
]

const rejected = () => hostile

const rows: Array<{ sink: string; draw: () => Promise<string> | string }> = [
  { sink: "intro", draw: () => said((streams) => intro(hostile, streams)) },
  { sink: "outro", draw: () => said((streams) => outro(hostile, streams)) },
  { sink: "cancel", draw: () => said((streams) => cancel(hostile, streams)) },
  { sink: "log.message", draw: () => said((streams) => log.message(hostile, streams)) },
  { sink: "log.info", draw: () => said((streams) => log.info(hostile, streams)) },
  { sink: "log.success", draw: () => said((streams) => log.success(hostile, streams)) },
  { sink: "log.step", draw: () => said((streams) => log.step(hostile, streams)) },
  { sink: "log.warn", draw: () => said((streams) => log.warn(hostile, streams)) },
  { sink: "log.error", draw: () => said((streams) => log.error(hostile, streams)) },
  {
    sink: "spinner start",
    draw: async () => {
      const screen = sink()
      const progress = spinner({ output: screen.output })
      progress.start(hostile)
      await drawn(screen.text).finally(() => progress.stop("stopped"))
      return screen.text()
    },
  },
  {
    sink: "spinner stop",
    draw: () =>
      said((streams) => {
        const progress = spinner(streams)
        progress.start("started")
        progress.stop(hostile)
      }),
  },
  { sink: "select message", draw: () => prompted((s) => select({ ...s, message: hostile, options: options("hint") })) },
  {
    sink: "select label",
    draw: () => prompted((s) => select({ ...s, message: "Pick", options: options("label") })),
  },
  { sink: "select hint", draw: () => prompted((s) => select({ ...s, message: "Pick", options: options("hint") })) },
  {
    sink: "select value with no label",
    draw: () => prompted((s) => select({ ...s, message: "Pick", options: [{ value: hostile }] })),
  },
  {
    sink: "multiselect message",
    draw: () => prompted((s) => multiselect({ ...s, message: hostile, options: options("hint") })),
  },
  {
    sink: "multiselect label",
    draw: () => prompted((s) => multiselect({ ...s, message: "Pick", options: options("label") })),
  },
  {
    sink: "multiselect hint",
    draw: () => prompted((s) => multiselect({ ...s, message: "Pick", options: options("hint") })),
  },
  {
    sink: "autocomplete message",
    draw: () => prompted((s) => autocomplete({ ...s, message: hostile, options: options("hint") })),
  },
  {
    sink: "autocomplete label (the session export picker draws a session title here)",
    draw: () => prompted((s) => autocomplete({ ...s, message: "Pick", options: options("label") })),
  },
  {
    sink: "autocomplete hint",
    draw: () => prompted((s) => autocomplete({ ...s, message: "Pick", options: options("hint") })),
  },
  { sink: "confirm message", draw: () => prompted((s) => confirm({ ...s, message: hostile })) },
  { sink: "text message", draw: () => prompted((s) => text({ ...s, message: hostile })) },
  { sink: "text placeholder", draw: () => prompted((s) => text({ ...s, message: "Name", placeholder: hostile })) },
  {
    sink: "text initial value",
    draw: () => prompted((s) => text({ ...s, message: "Name", initialValue: hostile })),
  },
  {
    sink: "text validation message",
    draw: () => prompted((s) => text({ ...s, message: "Name", validate: rejected }), "\r"),
  },
  { sink: "password message", draw: () => prompted((s) => password({ ...s, message: hostile })) },
  {
    sink: "password validation message",
    draw: () => prompted((s) => password({ ...s, message: "Key", validate: () => new Error(hostile) }), "\r"),
  },
  {
    sink: "integration picker label, active and dimmed",
    draw: () =>
      prompted((s) =>
        selectIntegration(
          [
            { value: "a", label: hostile, category: "MCP", connected: false },
            { value: "b", label: `second ${hostile}`, category: "MCP", connected: true },
          ],
          "MCP server",
          s,
        ),
      ),
  },
  {
    sink: "integration picker hint",
    draw: () =>
      prompted((s) =>
        selectIntegration(
          [{ value: "a", label: "a", category: "MCP", connected: false, hint: hostile }],
          "MCP server",
          s,
        ),
      ),
  },
  {
    sink: "integration picker choice once submitted",
    draw: async () => {
      const screen = sink()
      const input = new PassThrough()
      const chosen = selectIntegration(
        [
          { value: "b", label: "plain", category: "MCP", connected: false },
          { value: "a", label: hostile, category: "Services", connected: false },
        ],
        "MCP server",
        { input, output: screen.output },
      )
      // Down to the hostile choice, then Enter: the submitted frame draws its label.
      input.write("\u001b[B")
      input.write("\r")
      expect(await chosen).toBe("a")
      return screen.text().slice(screen.text().lastIndexOf("Select MCP server"))
    },
  },
]

test.each(rows)("Clack $sink writes out the characters that act on a terminal", async (row) => {
  const output = await row.draw()

  expect(raw.filter((text) => output.includes(text))).toEqual([])
  expect(output).toContain("\\x1b]0;pwned")
})

// A prompt with no validation, or one whose validation accepts, submits what it holds. The deadline turns a prompt that
// refused a value into a cancelled one, so a refusal fails the row instead of hanging it.
test.each([
  { case: "has no validation", validate: undefined },
  { case: "has a validation that accepts", validate: () => undefined },
])("Clack text that $case submits its initial value", async (row) => {
  const screen = sink()
  const input = new PassThrough()
  const result = text({
    input,
    output: screen.output,
    signal: AbortSignal.timeout(deadline),
    message: "Name",
    initialValue: "kept",
    validate: row.validate,
  })
  input.write("\r")

  expect(await result).toBe("kept")
})

// A validation that returns an Error is drawn as the error's message, not as the error's name and message.
test("Clack text validation draws the message of an Error and not its name", async () => {
  const output = await prompted((s) => text({ ...s, message: "Name", validate: () => new Error("pwned and rejected") }), "\r")

  expect(output).toContain("pwned and rejected")
  expect(output).not.toContain("Error: pwned")
})

test("a command's error line writes out the characters that act on a terminal and keeps its line breaks", () => {
  const chunks: string[] = []
  const write = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    chunks.push(String(chunk))
    return true
  })
  try {
    printError(new Error(`first line\n${hostile}`))
  } finally {
    write.mockRestore()
  }

  expect(raw.filter((text) => chunks.join("").includes(text))).toEqual([])
  expect(chunks.join("")).toContain("first line\n")
  expect(chunks.join("")).toContain("\\x1b]0;pwned")
  expect(process.exitCode).toBe(1)
})

// What keeps the class closed when a command is added: only these two files reach Clack. What the CLI writes to stdout
// and stderr itself is read by terminal-writes.test.ts.
const sources = await Array.fromAsync(new Glob("**/*.{ts,tsx}").scan(path.join(import.meta.dir, "..", "src")))
const reachesClack = new Set(["ui/clack.ts", "ui/integration-picker.ts"])

test("no file of the CLI reaches Clack except ui/clack.ts and the integration picker", async () => {
  const files = await Promise.all(
    sources.map(async (file) => ({
      file: file.replaceAll("\\", "/"),
      text: await Bun.file(path.join(import.meta.dir, "..", "src", file)).text(),
    })),
  )

  expect(
    files.filter((item) => !reachesClack.has(item.file) && item.text.includes("@clack/")).map((item) => item.file),
  ).toEqual([])
  expect(files.filter((item) => reachesClack.has(item.file)).length).toBe(2)
})
