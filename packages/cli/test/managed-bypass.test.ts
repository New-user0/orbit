import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { scriptedModel } from "./fixture/scripted-model"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const model = scriptedModel(["ok"])
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-managed-bypass-"))
await model.configure(root)
const closed = path.join(root, "managed-closed")
const open = path.join(root, "managed-open")
const asking = path.join(root, "managed-asking")
const askingOpen = path.join(root, "managed-asking-open")
const project = path.join(root, "project")

await Promise.all([
  Bun.write(
    path.join(closed, "managed-settings.json"),
    JSON.stringify({ managed: { disable_bypass_permissions: true } }),
  ),
  Bun.write(path.join(open, "managed-settings.json"), JSON.stringify({ managed: { organization: "Acme" } })),
  // Bypass is off and every shell command is asked about: with the mode dropped, the question is declined headless.
  Bun.write(
    path.join(asking, "managed-settings.json"),
    JSON.stringify({
      managed: { disable_bypass_permissions: true },
      permissions: [{ action: "Bash", resource: "*", effect: "ask" }],
    }),
  ),
  Bun.write(
    path.join(askingOpen, "managed-settings.json"),
    JSON.stringify({ permissions: [{ action: "Bash", resource: "*", effect: "ask" }] }),
  ),
  // Two nodes and two tasks that each take `auto` from `--auto`, so a run meets the managed refusal twice; the same two
  // nodes with `auto` written on them; and the same two after a gate, so a run of the file opens no session until it is
  // resumed.
  Bun.write(
    path.join(project, "workflow.yaml"),
    "name: w\nnodes:\n  - id: a\n    prompt: say ok\n    worktree: false\n  - id: b\n    prompt: say ok\n    worktree: false\n",
  ),
  Bun.write(
    path.join(project, "auto-nodes.yaml"),
    "name: w\nnodes:\n  - id: a\n    prompt: say ok\n    worktree: false\n    permissions: auto\n  - id: b\n    prompt: say ok\n    worktree: false\n    permissions: auto\n",
  ),
  Bun.write(
    path.join(project, "gated.yaml"),
    "name: w\nnodes:\n  - id: ship\n    type: gate\n    message: go on?\n  - id: a\n    needs: [ship]\n    prompt: say ok\n    worktree: false\n  - id: b\n    needs: [ship]\n    prompt: say ok\n    worktree: false\n",
  ),
  Bun.write(
    path.join(project, "suite.json"),
    JSON.stringify({ name: "s", tasks: ["one", "two"].map((id) => ({ id, prompt: "say ok" })) }),
  ),
])

afterAll(async () => {
  model.stop()
  await removeTree(root)
})

// `watch`, when given, sees what the command has printed after each piece of it and can stop the command: the terminal UI
// never ends by itself.
async function orb(
  args: string[],
  managed: string,
  watch?: (printed: { stdout: string; stderr: string }, stop: () => void) => void,
) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root, { USERPROFILE: root, ORBIT_DEV_DIRECTORY: project, ORBIT_MANAGED_DIR: managed }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), CLI_STALL_LIMIT - 10_000)
  const printed = { stdout: "", stderr: "" }
  const read = async (stream: ReadableStream<Uint8Array>, into: "stdout" | "stderr") => {
    const decoder = new TextDecoder()
    for await (const chunk of stream) {
      printed[into] += decoder.decode(chunk, { stream: true })
      watch?.(printed, () => child.kill())
    }
  }
  const [code] = await Promise.all([child.exited, read(child.stdout, "stdout"), read(child.stderr, "stderr")])
  clearTimeout(timer)
  return { code, output: printed.stdout + printed.stderr, stdout: printed.stdout, stderr: printed.stderr }
}

const notice = "does not allow skipping permission prompts"
const occurrences = (text: string) => text.split(notice).length - 1
const useModel = ["--model", model.model]

// Every door of the command line that selects the mode that skips permission prompts. With managed settings that turn it
// off, each ignores the mode, prints the notice once and goes on (FU-M3-307).
const doors = {
  "run --auto": ["run", "--standalone", ...useModel, "--auto", "say ok"],
  "run --yolo": ["run", "--standalone", ...useModel, "--yolo", "say ok"],
  "run --dangerously-skip-permissions": ["run", "--standalone", ...useModel, "--dangerously-skip-permissions", "say ok"],
  "-p --auto": ["-p", "--standalone", ...useModel, "--auto", "say ok"],
  "-p --dangerously-skip-permissions": ["-p", "--standalone", ...useModel, "--dangerously-skip-permissions", "say ok"],
  "loop --auto": ["loop", "--standalone", ...useModel, "--auto", "--times", "1", "10s", "say ok"],
}

// Every command that runs a workflow or a suite, with every way `auto` reaches its nodes there: `--auto` on `orb flow
// run`, `auto` written on the nodes with `--auto` (without it a node never asks for bypass, clients-ux-52-p2, the
// coordinator decision of 11 Dec, so flow.test.ts pins that row), `--auto` on `orb flow resume` of a run that paused at
// a gate before any node, and `--auto` on `orb eval`. Each asks for the mode for two node sessions; when policy refuses
// it, the nodes run without it and their agents are told why (flow.test.ts P2-T4), and the run prints the notice the
// first time, so once although both are refused (clients-ux-19-p2, class 13). With bypass left open, nothing is refused
// and nothing is printed. Mutations: print it for each refused node, and the four managed rows fail; print it only for
// a node that takes the run's default, and the row of the nodes' own `auto` fails.
const runs = {
  "flow run --auto": (managed: string) =>
    orb(["flow", "run", "--standalone", ...useModel, "--auto", "workflow.yaml"], managed),
  "flow run --auto, with auto written on its nodes": (managed: string) =>
    orb(["flow", "run", "--standalone", ...useModel, "--auto", "auto-nodes.yaml"], managed),
  "flow resume --auto": async (managed: string) => {
    const paused = await orb(["flow", "run", "--standalone", ...useModel, "gated.yaml"], managed)
    expect(paused.code).toBe(2)
    expect(occurrences(paused.output)).toBe(0)
    const id = paused.stderr.match(/(run_\w+) is waiting for a decision/)?.[1] ?? "no run"
    expect((await orb(["flow", "approve", "--standalone", id, "ship"], managed)).code).toBe(0)
    return orb(["flow", "resume", "--standalone", "--auto", id], managed)
  },
  "eval --auto": (managed: string) =>
    orb(["eval", "--standalone", "--auto", "--models", model.model, "suite.json"], managed),
}

describe("orb with managed settings that turn bypass off", () => {
  for (const [name, args] of Object.entries(doors)) {
    test(`${name} goes on without the mode and prints the notice once`, async () => {
      const result = await orb(args, closed)
      expect(result.code).toBe(0)
      expect(occurrences(result.output)).toBe(1)
    }, CLI_STALL_LIMIT)
  }

  for (const [name, start] of Object.entries(runs))
    for (const settings of [
      { name: "turn bypass off", managed: closed, notices: 1 },
      { name: "leave bypass open", managed: open, notices: 0 },
    ])
      test(`${name} ${settings.notices === 1 ? "prints the notice once" : "prints no notice"} when managed settings ${settings.name}`, async () => {
        const result = await start(settings.managed)
        expect(result.code).toBe(0)
        expect(occurrences(result.output)).toBe(settings.notices)
      }, CLI_STALL_LIMIT)

  test("--format json puts the notice in a warning line of the same stream", async () => {
    const result = await orb(["run", "--standalone", ...useModel, "--auto", "--format", "json", "say ok"], closed)
    expect(result.code).toBe(0)
    const lines = result.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    expect(lines.filter((line) => line.type === "warning")).toEqual([
      expect.objectContaining({ message: expect.stringContaining(notice) }),
    ])
    expect(occurrences(result.stderr)).toBe(0)
  }, CLI_STALL_LIMIT)

  // The root command prints no notice of its own. The terminal UI reads the server's settings at home and shows one
  // notice before any prompt (permission-mode.test.tsx). Dropping the home notice leaves stdout with none.
  // Printing the root handler's notice again raises the CLI count to one.
  test("the root command goes on to the terminal UI, which shows the managed notice once on its home screen", async () => {
    const homeNotice = "Bypass permissions mode is turned off"
    const drawn = (stdout: string) => stdout.includes("\u001b[?1049h") && stdout.includes("Ask anything")
    const seen = { drawn: false }
    const result = await orb(["--standalone", "--auto"], closed, (printed, stop) => {
      if (seen.drawn || !drawn(printed.stdout) || !printed.stdout.includes(homeNotice)) return
      seen.drawn = true
      setTimeout(stop, 5_000)
    })
    expect(drawn(result.stdout)).toBe(true)
    expect(occurrences(result.output)).toBe(0)
    expect(result.stdout.split(homeNotice).length - 1).toBe(1)
  }, CLI_STALL_LIMIT)

  // Dropping the mode is never wider than refusing: the run keeps asking, and a question nobody can answer is declined.
  test("a managed ask in the run is declined where nothing can answer", async () => {
    const marker = path.join(project, "asked.txt")
    await fs.rm(marker, { force: true })
    const asked = scriptedModel([{ tool: { name: "Bash", input: { command: "echo hi > asked.txt" } } }, "done"])
    await asked.configure(root)
    try {
      const result = await orb(
        ["run", "--standalone", "--model", asked.model, "--auto", "do it"],
        asking,
      )
      expect(occurrences(result.output)).toBe(1)
      expect(result.output).toContain("auto-rejecting")
      expect(await Bun.file(marker).exists()).toBe(false)
    } finally {
      asked.stop()
      await model.configure(root)
    }
  }, CLI_STALL_LIMIT)

  // With bypass allowed the run is in bypass (no notice), and an ask that the managed rule keeps is still declined: the
  // client never answers an ask on the person's behalf (clients-ux-19 §2.4), so only the server's mode lifts an ask.
  test("with bypass allowed, a managed ask that survives bypass is still declined", async () => {
    const marker = path.join(project, "asked.txt")
    await fs.rm(marker, { force: true })
    const asked = scriptedModel([{ tool: { name: "Bash", input: { command: "echo hi > asked.txt" } } }, "done"])
    await asked.configure(root)
    try {
      const result = await orb(["run", "--standalone", "--model", asked.model, "--auto", "do it"], askingOpen)
      expect(occurrences(result.output)).toBe(0)
      expect(result.output).toContain("--auto skips every permission prompt for now")
      expect(result.output).toContain("auto-rejecting")
      expect(await Bun.file(marker).exists()).toBe(false)
    } finally {
      asked.stop()
      await model.configure(root)
      await fs.rm(marker, { force: true })
    }
  }, CLI_STALL_LIMIT)

  test("a run that does not ask to skip prompts prints no notice", async () => {
    const result = await orb(["run", "--standalone", ...useModel, "say ok"], closed)
    expect(occurrences(result.output)).toBe(0)
    expect(result.code).toBe(0)
  }, CLI_STALL_LIMIT)

  test("the same flags print no notice when managed settings leave bypass open", async () => {
    const result = await orb(["run", "--standalone", ...useModel, "--auto", "say ok"], open)
    expect(occurrences(result.output)).toBe(0)
    expect(result.code).toBe(0)
  }, CLI_STALL_LIMIT)
})
