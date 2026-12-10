import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { scriptedModel } from "./fixture/scripted-model"
import { removeTree } from "../../core/test/fixture/remove-tree"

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
  // Two nodes and two tasks that each take `auto` from `--auto`, so a run meets the managed refusal twice.
  Bun.write(
    path.join(project, "workflow.yaml"),
    "name: w\nnodes:\n  - id: a\n    prompt: say ok\n    worktree: false\n  - id: b\n    prompt: say ok\n    worktree: false\n",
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

async function orb(args: string[], managed: string, extra: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root, { USERPROFILE: root, ORBIT_DEV_DIRECTORY: project, ORBIT_MANAGED_DIR: managed, ...extra }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 60_000)
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  clearTimeout(timer)
  return { code, output: stdout + stderr, stdout, stderr }
}

const notice = "does not allow skipping permission prompts"
const occurrences = (text: string) => text.split(notice).length - 1
const useModel = ["--model", model.model]

// Every door of the command line that selects the mode that skips permission prompts. With managed settings that turn it
// off, each ignores the mode, prints the notice once and goes on (FU-M3-307). `orb flow run` and `orb eval` ask for the
// mode for each node's session, and when policy refuses it, the node runs without it and its agent is told why
// (flow.test.ts P2-T4); the run prints the notice the first time, so once although both of its nodes are refused
// (clients-ux-19-p2, class 13). Mutation: print it for each refused node, and the two rows fail.
const doors = {
  "run --auto": ["run", "--standalone", ...useModel, "--auto", "say ok"],
  "run --yolo": ["run", "--standalone", ...useModel, "--yolo", "say ok"],
  "run --dangerously-skip-permissions": ["run", "--standalone", ...useModel, "--dangerously-skip-permissions", "say ok"],
  "-p --auto": ["-p", "--standalone", ...useModel, "--auto", "say ok"],
  "-p --dangerously-skip-permissions": ["-p", "--standalone", ...useModel, "--dangerously-skip-permissions", "say ok"],
  "loop --auto": ["loop", "--standalone", ...useModel, "--auto", "--times", "1", "10s", "say ok"],
  "flow run --auto": ["flow", "run", "--standalone", ...useModel, "--auto", "workflow.yaml"],
  "eval --auto": ["eval", "--standalone", "--auto", "--models", model.model, "suite.json"],
}

describe("orb with managed settings that turn bypass off", () => {
  for (const [name, args] of Object.entries(doors)) {
    test(`${name} goes on without the mode and prints the notice once`, async () => {
      const result = await orb(args, closed)
      expect(result.code).toBe(0)
      expect(occurrences(result.output)).toBe(1)
    }, 90_000)
  }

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
  }, 90_000)

  test("the root command goes on to the terminal UI instead of being refused", async () => {
    const result = await orb(["--standalone", "--auto"], closed)
    expect(occurrences(result.output)).toBe(1)
  }, 90_000)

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
  }, 90_000)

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
  }, 90_000)

  test("a run that does not ask to skip prompts prints no notice", async () => {
    const result = await orb(["run", "--standalone", ...useModel, "say ok"], closed)
    expect(occurrences(result.output)).toBe(0)
    expect(result.code).toBe(0)
  }, 90_000)

  test("the same flags print no notice when managed settings leave bypass open", async () => {
    const result = await orb(["run", "--standalone", ...useModel, "--auto", "say ok"], open)
    expect(occurrences(result.output)).toBe(0)
    expect(result.code).toBe(0)
  }, 90_000)

  // The controls of the flow and eval rows: their nodes run in bypass, and nothing is refused.
  for (const name of ["flow run --auto", "eval --auto"] as const)
    test(`${name} prints no notice when managed settings leave bypass open`, async () => {
      const result = await orb(doors[name], open)
      expect(occurrences(result.output)).toBe(0)
      expect(result.code).toBe(0)
    }, 90_000)
})
