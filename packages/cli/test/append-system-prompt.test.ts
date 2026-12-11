// clients-ux-3-p2 C7 (§2.5, §5.0 rows 17 and 18; spec D3, D4, D8, D9 and D10; classes 7 and 12):
// `--append-system-prompt <text>` and `--append-system-prompt-file <file>` are flag-scope config of the run's private
// server (`append_system_prompt`). The text ends the main thread's `system[0]`, replacing a configured value; a
// subagent's request does not carry it, and a later run of the same session without the flag does not either, since
// nothing is written to the session. Both flags together are a usage error, a missing file names the path it resolved,
// a UTF-16 file is decoded, and the file form is hidden from help.
//
// Every row runs the real `orb -p` from source in the project folder (fixture/source-run.ts) against a scripted model of
// its own that records the system prompt of each request.
import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { scriptedModel, type ScriptedReply } from "./fixture/scripted-model"
import { ended, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-append-system-prompt-")))
const project = path.join(home, "work", "project")
const TEXT = "APPEND-MARK-C7"

beforeAll(async () => {
  await fs.mkdir(project, { recursive: true })
  await startable(project)
})

afterAll(() => removeTree(home))

/**
 * Runs `orb -p --standalone --output-format json <args>` in the project folder against a scripted model of its own that
 * answers `replies` in order. Returns what it printed and the requests the model was sent.
 */
async function run(args: string[], replies: ReadonlyArray<ScriptedReply> = ["ok"], user: Record<string, unknown> = {}) {
  const model = scriptedModel(replies)
  await model.configure(home)
  // The person's own config, beside the provider the scripted model is reached through.
  const config = path.join(home, "config", "orbit.json")
  await Bun.write(config, JSON.stringify({ ...(await Bun.file(config).json()), ...user }))
  try {
    const result = await startSlot(() =>
      ended(
        spawnIn(project, home, ["-p", "--standalone", "--model", model.model, "--output-format", "json", ...args], {
          env: { PWD: project },
        }),
        `orb -p ${args.join(" ")}`,
        CLI_STALL_LIMIT - 10_000,
      ),
    )
    return { ...result, steps: [...model.steps], requests: model.requests.length }
  } finally {
    await model.stop()
  }
}

function succeeded(result: Awaited<ReturnType<typeof run>>) {
  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  return JSON.parse(result.stdout) as { sessionID: string }
}

// Whether the `system[0]` of a request ends with `text`. The chat route sends the parts of the system prompt as one
// message, one part after another, and `system[1]` is the identity of the request, which opens with "# Your Model"; so
// `system[0]` ends with the text when the text is followed by that heading.
const endsWith = (system: string | undefined, text: string) => (system ?? "").includes(`${text}\n# Your Model`)

// §5.0 row 17. The text ends the main request's `system[0]`; a run of the same session without the flag does not carry
// it. Mutation: write the text to the session (the second run carries it); drop the overlay key (the first does not).
test("appended text reaches the main thread only, for this run only", async () => {
  const control = await run(["hi"])
  succeeded(control)
  expect(control.steps.some((step) => step.system.includes(TEXT))).toBe(false)

  const flagged = await run(["--append-system-prompt", TEXT, "hi"])
  const session = succeeded(flagged).sessionID
  expect(flagged.steps.length).toBeGreaterThan(0)
  expect(flagged.steps.every((step) => endsWith(step.system, TEXT))).toBe(true)

  const later = await run(["-r", session, "again"])
  succeeded(later)
  expect(later.steps.length).toBeGreaterThan(0)
  expect(later.steps.some((step) => step.system.includes(TEXT))).toBe(false)
}, 600_000)

// §5.0 row 17 (spec D10). A subagent's request does not carry the text; the main thread's requests before and after it
// do. Mutation: append in subagents too.
test("a subagent's request does not carry the appended text", async () => {
  const result = await run(
    ["--append-system-prompt", TEXT, "delegate"],
    [
      { tool: { name: "Agent", input: { agent: "general", description: "child work", prompt: "CHILD-TASK-C7" } } },
      "child done",
      "main done",
    ],
  )
  succeeded(result)
  const child = result.steps.filter((step) => step.user.includes("CHILD-TASK-C7"))
  const main = result.steps.filter((step) => !step.user.includes("CHILD-TASK-C7"))
  expect(child.length).toBeGreaterThan(0)
  expect(main.length).toBeGreaterThan(0)
  expect(child.some((step) => step.system.includes(TEXT))).toBe(false)
  expect(main.every((step) => endsWith(step.system, TEXT))).toBe(true)
}, CLI_STALL_LIMIT)

// §5.0 row 17 (spec D8). A configured `append_system_prompt` is replaced by the flag, since flag scope is the highest that
// sets it; without the flag the configured text is there (the control). Mutation: rank the flag document below the
// project's (the configured text stays).
test("the flag replaces a configured append_system_prompt", async () => {
  const user = { append_system_prompt: "CONFIGURED-APPEND-C7" }
  const configured = await run(["hi"], ["ok"], user)
  succeeded(configured)
  expect(configured.steps.every((step) => endsWith(step.system, "CONFIGURED-APPEND-C7"))).toBe(true)

  const flagged = await run(["--append-system-prompt", TEXT, "hi"], ["ok"], user)
  succeeded(flagged)
  expect(flagged.steps.every((step) => endsWith(step.system, TEXT))).toBe(true)
  expect(flagged.steps.some((step) => step.system.includes("CONFIGURED-APPEND-C7"))).toBe(false)
}, CLI_STALL_LIMIT)

// §5.0 row 18 (spec D4). Both flags are a usage error before any server starts. Mutation: let one win.
test("both append flags are a usage error", async () => {
  await Bun.write(path.join(project, "append.txt"), "FROM-FILE\n")
  const result = await run(["--append-system-prompt", TEXT, "--append-system-prompt-file", "append.txt", "hi"])
  expect(result.code).toBe(1)
  expect(result.stdout + result.stderr).toContain("--append-system-prompt")
  expect(result.stdout + result.stderr).toContain("--append-system-prompt-file")
  expect(result.stdout + result.stderr).not.toContain("Unrecognized flag")
  expect(result.requests).toBe(0)
}, CLI_STALL_LIMIT)

// §5.0 row 18 (spec D4). A missing file is an error that names the path it resolved, from the start folder, and exits 1.
// Mutation: name only the value as typed.
test("a missing file names the path it resolved", async () => {
  const result = await run(["--append-system-prompt-file", path.join("notes", "missing.txt"), "hi"])
  expect(result.code).toBe(1)
  // The run prints its result object, whose JSON doubles each backslash of a Windows path, so the error is read from it.
  expect((JSON.parse(result.stdout) as { error: string }).error).toContain(path.join(project, "notes", "missing.txt"))
  expect(result.requests).toBe(0)
}, CLI_STALL_LIMIT)

// §5.0 row 18. The file is read by the CLI's input reader, which decodes UTF-16 with a byte order mark (Windows
// PowerShell 5.1 writes it for `>`), and a 40 KB file, past what a Windows command line would carry, travels in the
// overlay file. Mutation: decode as UTF-8 only (the UTF-16 row's text is not found).
test.each([
  [
    "a UTF-16 LE file with a byte order mark",
    "utf16.txt",
    () => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("UTF16-APPEND-C7", "utf16le")]),
    "UTF16-APPEND-C7",
  ],
  ["a 40 KB file", "large.txt", () => Buffer.from(`${"x".repeat(40 * 1024)}LARGE-APPEND-C7`), "LARGE-APPEND-C7"],
] as const)(
  "%s is decoded and appended",
  async (_label, name, bytes, end) => {
    await Bun.write(path.join(project, name), bytes())
    const result = await run(["--append-system-prompt-file", name, "hi"])
    succeeded(result)
    expect(result.steps.length).toBeGreaterThan(0)
    expect(result.steps.every((step) => endsWith(step.system, end))).toBe(true)
  },
  CLI_STALL_LIMIT,
)

// Spec D9. `orb -p --help` lists the text form and not the file form.
test("the file form is hidden from help", async () => {
  const result = await run(["--help"])
  expect(result.stdout).toContain("--append-system-prompt")
  expect(result.stdout).not.toContain("--append-system-prompt-file")
}, CLI_STALL_LIMIT)
