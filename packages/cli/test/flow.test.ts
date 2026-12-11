import { afterAll, beforeAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { runProgram } from "../../core/test/fixture/run-program"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import {
  type Feed,
  type ModeHost,
  modeFiles,
  modeOf,
  scriptedModel,
  startModeServer,
} from "../../server/test/fixture/mode-http"
import { isolatedEnv } from "./fixture/environment"
import { startSlot } from "./fixture/start-gate"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT, stallLimit } from "../../core/test/fixture/runner-stall"

// `orb flow` end to end: a real standalone server, a scripted local model and a real git repository. Each agent node
// asks to write <node>.txt, so the merged checkout shows exactly which nodes ran and merged.
const requests: Array<{ node: string; step: "write" | "reply"; model: string; prompt: string }> = []
const failing = new Set<string>()
let inflight = 0
let concurrent = 0
// A test that expects nodes to run side by side sets this to how many; the first write requests then wait until that
// many are in flight, so a slow process start on a loaded machine cannot let one finish before the next begins.
let gather = 0

const ollama = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(request) {
    const pathname = new URL(request.url).pathname
    const details = {
      format: "gguf",
      family: "llama",
      families: ["llama"],
      parameter_size: "1B",
      quantization_level: "Q4_K_M",
    }
    if (pathname === "/api/tags")
      return Response.json({
        models: ["tiny:1b", "spare:1b"].map((name) => ({
          name,
          model: name,
          modified_at: "2026-01-01T00:00:00Z",
          size: 1,
          digest: "d",
          details,
        })),
      })
    if (pathname === "/api/show")
      return Response.json({
        parameters: "",
        capabilities: ["completion", "tools"],
        model_info: { "general.architecture": "llama", "llama.context_length": 32_768 },
        details: { parent_model: "", ...details },
      })
    if (pathname === "/api/ps") return Response.json({ models: [] })
    const body = await request.json()
    const messages: Array<{ role: string; content?: unknown }> = body.messages ?? []
    const prompt = JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content ?? "")
    const node = prompt.match(/write (\w+)\.txt/)?.[1]
    const content = prompt.match(/ saying (\w+)/)?.[1] ?? node
    // Title generation and other requests without tools get a plain reply.
    if (!body.tools || !node) return stream([{ delta: { role: "assistant", content: "Flow task" }, finish: "stop" }])
    const step = messages.at(-1)?.role === "tool" ? "reply" : "write"
    requests.push({ node, step, model: body.model, prompt })
    if (failing.has(node) || failing.has(`${node}@${body.model}`))
      return Response.json(
        { error: { message: "model crashed", type: "invalid_request_error" } },
        { status: 400, headers: { "content-type": "application/json" } },
      )
    if (step === "reply")
      return stream([{ delta: { role: "assistant", content: `Wrote ${node}.txt` }, finish: "stop" }])
    inflight++
    concurrent = Math.max(concurrent, inflight)
    const want = gather
    const giveUp = Date.now() + 20_000
    while (want > 0 && inflight < want && Date.now() < giveUp) await Bun.sleep(10)
    // Reset on either outcome, so a barrier that never fills does not slow every later write request by 20 s.
    gather = 0
    await Bun.sleep(400)
    inflight--
    return stream([
      {
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call_${node}`,
              type: "function",
              function: {
                name: "Write",
                arguments: JSON.stringify({ file_path: `${node}.txt`, content: `${content}\n` }),
              },
            },
          ],
        },
        finish: "tool_calls",
      },
    ])
  },
})

function stream(chunks: Array<{ delta: unknown; finish: string }>) {
  const events = chunks.flatMap((chunk) => [
    { choices: [{ index: 0, delta: chunk.delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: chunk.finish }] },
    { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } },
  ])
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-"))
// The workflows and suites live in a folder of their own: the root is the home directory of the isolated environment,
// which no server trusts without a grant, and a command that loads a file needs the folder that holds it trusted.
const flows = path.join(root, "flows")
const workflow = path.join(flows, "three.ts")

beforeAll(async () => {
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await Bun.write(
    path.join(root, "config", "orbit.json"),
    JSON.stringify({
      providers: {
        ollama: {
          settings: { baseURL: `http://127.0.0.1:${ollama.port}/v1` },
          // Priced per million tokens, so 1000 input and 100 output tokens cost $0.0012.
          models: { "tiny:1b": { cost: { input: 1, output: 2 } } },
        },
      },
    }),
  )
  await Bun.write(
    workflow,
    `export default {
  name: "three",
  async run(ctx) {
    const results = await ctx.parallel(
      ["a", "b", "c"].map((node) => () => ctx.agent(node, { prompt: \`write \${node}.txt\`, model: "ollama/tiny:1b" })),
    )
    return ctx.merge("merge", results)
  },
}
`,
  )
})

afterAll(async () => {
  await ollama.stop(true)
  await removeTree(root)
})

test("parallel agents run in separate worktrees and merge into the checkout", async () => {
  const repository = await repo("parallel")
  requests.length = 0
  concurrent = 0
  gather = 2

  const result = await orb(repository, ["flow", "run", "--standalone", workflow])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "merged", merged: expect.any(Array) })
  expect(await files(repository)).toEqual(["a.txt", "b.txt", "c.txt", "readme.md"])
  expect(concurrent).toBeGreaterThan(1)
  const shown = JSON.parse(
    (await orb(repository, ["flow", "show", "--standalone", await runID(repository), "--format", "json"])).stdout,
  )
  expect(shown.run.status).toBe("succeeded")
  expect(shown.nodes.map((node: { id: string; status: string }) => [node.id, node.status]).toSorted()).toEqual([
    ["a", "succeeded"],
    ["b", "succeeded"],
    ["c", "succeeded"],
    ["merge", "succeeded"],
  ])
}, stallLimit(27.09))

// The project of a folder inside a repository is the repository. The runner's git looks for the repository no further
// up than the project's folder, which the command takes from the server, so the run still gets its worktrees there.
test("orb flow run in a folder inside a repository runs its agents in worktrees of that repository", async () => {
  const repository = await repo("inside")
  const inside = path.join(repository, "docs")
  await fs.mkdir(inside)
  requests.length = 0
  concurrent = 0
  gather = 2

  const result = await orb(inside, ["flow", "run", "--standalone", workflow])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "merged", merged: expect.any(Array) })
  expect(await files(repository)).toEqual(["a.txt", "b.txt", "c.txt", "readme.md"])
}, CLI_STALL_LIMIT)

// Classes 1 and 3: a folder whose `.git` file names the git directory of the repository around it. Git would apply that
// repository's config and hooks to the worktree commands of `clean`, and the decision for the folder does not cover that
// repository, so the command stops and says why. The control is the same command in the repository itself.
test("orb flow clean stops in a folder whose .git leads into another repository's git directory", async () => {
  const repository = await repo("pointer-clean")
  const sub = path.join(repository, "sub")
  await fs.mkdir(sub)
  await Bun.write(path.join(sub, ".git"), "gitdir: ../.git\n")

  const refused = await orb(sub, ["flow", "clean", "--standalone", "--trust"])

  expect(refused.code).toBe(1)
  expect(refused.stderr).toContain("orb flow clean does not use git here")
  const control = await orb(repository, ["flow", "clean", "--standalone", "--trust"])
  expect({ code: control.code, stderr: control.code === 0 ? "" : control.stderr }).toEqual({ code: 0, stderr: "" })
}, CLI_STALL_LIMIT)

test("resume reruns only the node that failed", async () => {
  const repository = await repo("resume")
  requests.length = 0
  failing.add("c")

  const failed = await orb(repository, ["flow", "run", "--standalone", workflow])

  expect(failed.code).toBe(1)
  expect(failed.stderr).toContain("c failed")
  expect(await files(repository)).toEqual(["readme.md"])
  const id = await runID(repository)
  const before = requests.length
  expect(requests.filter((request) => request.node === "c").length).toBeGreaterThan(0)
  failing.clear()

  const resumed = await orb(repository, ["flow", "resume", "--standalone", id])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expect(requests.slice(before).map((request) => request.node)).toEqual(["c", "c"])
  expect(resumed.stderr).toContain("= a (recorded)")
  expect(resumed.stderr).toContain("= b (recorded)")
  expect(await files(repository)).toEqual(["a.txt", "b.txt", "c.txt", "readme.md"])
  const listed = JSON.parse((await orb(repository, ["flow", "ls", "--standalone", "--format", "json"])).stdout)
  expect(listed.map((run: { id: string; status: string }) => [run.id, run.status])).toEqual([[id, "succeeded"]])
}, stallLimit(34.74))

async function repo(name: string) {
  const directory = path.join(root, name)
  await fs.mkdir(directory, { recursive: true })
  await Bun.write(path.join(directory, "readme.md"), "fixture\n")
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
  ])
    await Bun.spawn(["git", ...args], { cwd: directory, stdout: "ignore", stderr: "ignore" }).exited
  return directory
}

async function files(directory: string) {
  const child = Bun.spawn(["git", "ls-files"], { cwd: directory, stdout: "pipe" })
  return (await new Response(child.stdout).text()).split("\n").filter(Boolean).toSorted()
}

async function runID(directory: string) {
  return JSON.parse((await orb(directory, ["flow", "ls", "--standalone", "--format", "json"])).stdout)[0].id as string
}

// Git must see the configuration orb ran with: on Windows the isolated home hides a global core.autocrlf, so a file
// orb checked out with CRLF would otherwise look modified.
function gitEnv() {
  return isolatedEnv(root, { USERPROFILE: root })
}

// A child holds a start slot while it runs, so a loaded runner never has more of these cold children than the start gate
// allows beside the other files'.
function orb(directory: string, args: string[]) {
  return startSlot(async () => {
    const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(root, {
        USERPROFILE: root,
        ORBIT_DEV_DIRECTORY: directory,
        ORBIT_CONFIG: undefined,
        ORBIT_CONFIG_CONTENT: undefined,
        OLLAMA_CONTEXT_LENGTH: undefined,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
  })
}

test("a failing model is retried, then the fallback model completes the node", async () => {
  const repository = await repo("fallback")
  const file = path.join(flows, "fallback.ts")
  await Bun.write(
    file,
    `export default {
  name: "fallback",
  run: (ctx) =>
    ctx.agent("r", {
      prompt: "write r.txt",
      model: "ollama/tiny:1b",
      worktree: false,
      retry: { maxAttempts: 2, retryOn: ["invalid"], backoff: { initial: 10 }, fallbackModels: ["ollama/spare:1b"] },
    }),
}
`,
  )
  requests.length = 0
  failing.add("r@tiny:1b")

  const result = await orb(repository, ["flow", "run", "--standalone", file])
  failing.clear()

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(requests.map((request) => `${request.model}:${request.step}`)).toEqual([
    "tiny:1b:write",
    "tiny:1b:write",
    "spare:1b:write",
    "spare:1b:reply",
  ])
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "succeeded",
    model: "ollama/spare:1b",
    attempts: 3,
    text: "Wrote r.txt",
  })
  expect(await Bun.file(path.join(repository, "r.txt")).text()).toBe("r\n")
  const status = Bun.spawn(["git", "status", "--porcelain"], { cwd: repository, stdout: "pipe", env: gitEnv() })
  expect(await new Response(status.stdout).text()).toBe("?? r.txt\n")
}, CLI_STALL_LIMIT)

test("a merge conflict is reported and leaves the checkout clean", async () => {
  const repository = await repo("conflict")
  const file = path.join(flows, "conflict.ts")
  await Bun.write(
    file,
    `export default {
  name: "conflict",
  async run(ctx) {
    const results = await ctx.parallel(
      ["x", "y"].map((node) => () => ctx.agent(node, { prompt: \`write same.txt saying \${node}\`, model: "ollama/tiny:1b" })),
    )
    return ctx.merge("merge", results)
  },
}
`,
  )

  const result = await orb(repository, ["flow", "run", "--standalone", file])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  const merged = JSON.parse(result.stdout)
  expect(merged).toMatchObject({ status: "conflict", conflict: { files: ["same.txt"] } })
  expect(merged.merged).toHaveLength(1)
  const status = Bun.spawn(["git", "status", "--porcelain"], { cwd: repository, stdout: "pipe", env: gitEnv() })
  expect(await new Response(status.stdout).text()).toBe("")
  expect(await Bun.file(path.join(repository, "same.txt")).text()).toMatch(/^[xy]\r?\n$/)
}, CLI_STALL_LIMIT)

test("a gate pauses the run until a person approves it, then resume continues past it", async () => {
  const repository = await repo("gate")
  const file = path.join(flows, "gate.ts")
  await Bun.write(
    file,
    `export default {
  name: "gated",
  async run(ctx) {
    const work = await ctx.agent("g", { prompt: "write g.txt" })
    const decision = await ctx.gate("ship", { message: "Merge g into the checkout?" })
    if (!decision.approved) return { shipped: false }
    // Runs only after the resume, which passes no --model: the run's recorded default must still apply.
    await ctx.agent("after", { prompt: "write after.txt", worktree: false })
    await ctx.merge("merge", [work])
    return { shipped: true, note: decision.note }
  },
}
`,
  )
  requests.length = 0

  const paused = await orb(repository, ["flow", "run", "--standalone", "--model", "ollama/tiny:1b", file])

  expect(paused.code).toBe(2)
  expect(paused.stderr).toContain("ship: Merge g into the checkout?")
  expect(await files(repository)).toEqual(["readme.md"])
  const id = await runID(repository)
  expect((await orb(repository, ["flow", "ls", "--standalone", "--format", "json"])).stdout).toContain('"status": "waiting"')
  expect((await orb(repository, ["flow", "show", "--standalone", id])).stdout).toContain("? ship")
  const calls = requests.length

  const approved = await orb(repository, ["flow", "approve", "--standalone", id, "ship", "--note", "looks good"])
  expect(approved.code).toBe(0)
  expect((await orb(repository, ["flow", "approve", "--standalone", id, "ship"])).code).not.toBe(0)
  const resumed = await orb(repository, ["flow", "resume", "--standalone", id])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(resumed.stdout)).toEqual({ shipped: true, note: "looks good" })
  expect(requests.slice(calls).map((request) => request.node)).toEqual(["after", "after"])
  expect(await files(repository)).toEqual(["g.txt", "readme.md"])
}, stallLimit(44.77))

test("a budget pauses the run before it overspends, and cost reports spend by node", async () => {
  const repository = await repo("budget")
  const file = path.join(flows, "budget.ts")
  await Bun.write(
    file,
    `export default {
  name: "budgeted",
  async run(ctx) {
    for (const node of ["p", "q", "r"])
      await ctx.agent(node, { prompt: \`write \${node}.txt\`, model: "ollama/tiny:1b", worktree: false })
    return "done"
  },
}
`,
  )
  requests.length = 0

  // Each node makes two model calls of 1100 tokens: p and q fit under 3000 tokens, r would not start.
  const paused = await orb(repository, ["flow", "run", "--standalone", "--max-tokens", "3000", file])

  expect(paused.code).toBe(2)
  expect(paused.stderr).toContain("budget: Budget reached")
  expect([...new Set(requests.map((request) => request.node))]).toEqual(["p", "q"])
  const id = await runID(repository)
  expect((await orb(repository, ["flow", "approve", "--standalone", id, "budget"])).code).toBe(0)

  const resumed = await orb(repository, ["flow", "resume", "--standalone", id])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expect([...new Set(requests.map((request) => request.node))]).toEqual(["p", "q", "r"])
  const cost = JSON.parse((await orb(repository, ["flow", "cost", "--standalone", id, "--format", "json"])).stdout)
  expect(cost.rows.map((row: { node: string }) => row.node)).toEqual(["p", "q", "r"])
  expect(cost.rows[0]).toMatchObject({ model: "ollama/tiny:1b", attempts: 1, input: 2000, output: 200 })
  expect(cost.total).toMatchObject({ attempts: 3, input: 6000, output: 600 })
  expect(cost.total.cost).toBeCloseTo(0.0072, 6)
  expect((await orb(repository, ["flow", "cost", "--standalone", id])).stdout).toContain("total")
}, stallLimit(44.78))

test("a model that does not exist is named in the error, and the fallback model runs", async () => {
  const repository = await repo("missing-model")
  const file = path.join(flows, "missing.ts")
  await Bun.write(
    file,
    `export default {
  name: "missing",
  run: (ctx) =>
    ctx.agent("m", {
      prompt: "write m.txt",
      model: "ollama/no-such-model",
      worktree: false,
      retry: { maxAttempts: 1, fallbackModels: ["ollama/tiny:1b"] },
    }),
}
`,
  )

  const result = await orb(repository, ["flow", "run", "--standalone", file])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(result.stderr).toContain(
    "! m attempt 1: invalid: Model ollama/no-such-model is not available. Available ollama models: ollama/spare:1b, ollama/tiny:1b.",
  )
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "succeeded", model: "ollama/tiny:1b", attempts: 2 })
}, CLI_STALL_LIMIT)

test("uncommitted changes stop the merge with a clear message, and resume merges once they are committed", async () => {
  const repository = await repo("dirty")
  await Bun.write(path.join(repository, "readme.md"), "edited but not committed\n")
  requests.length = 0

  const failed = await orb(repository, ["flow", "run", "--standalone", workflow])

  expect(failed.code).toBe(1)
  expect(failed.stderr).toContain("! uncommitted changes in readme.md")
  expect(failed.stderr).toContain("merge: your checkout has uncommitted changes in readme.md. Commit or stash them")
  const calls = requests.length
  await Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "edit"], {
    cwd: repository,
  }).exited

  const resumed = await orb(repository, ["flow", "resume", "--standalone", await runID(repository)])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expect(requests.length).toBe(calls)
  expect(await files(repository)).toEqual(["a.txt", "b.txt", "c.txt", "readme.md"])
}, stallLimit(29.48))

test("replay re-runs a recorded run without models, reports changed inputs, and stops where the workflow diverges", async () => {
  const repository = await repo("replay")
  const recorded = await orb(repository, ["flow", "run", "--standalone", workflow])
  expect(recorded.code).toBe(0)
  const id = await runID(repository)
  const calls = requests.length
  const worktrees = await fs.readdir(path.join(repository, ".orbit", "worktrees"))

  // A replay goes on from the run store, so it asks a server whether the folder is trusted before it reads the store:
  // a private server here, though the replay itself calls no model.
  const same = await orb(repository, ["flow", "replay", "--standalone", id])

  expect({ code: same.code, stderr: same.code === 0 ? "" : same.stderr }).toEqual({ code: 0, stderr: "" })
  expect(same.stderr).toContain(`replaying ${id} as`)
  expect(same.stderr).toContain("= a (replayed)")
  expect(same.stderr).toContain(`replay matches the recorded output of ${id}`)
  expect(JSON.parse(same.stdout)).toEqual(JSON.parse(recorded.stdout))
  expect(requests.length).toBe(calls)
  expect(await fs.readdir(path.join(repository, ".orbit", "worktrees"))).toEqual(worktrees)

  const edited = path.join(flows, "three-edited.ts")
  await Bun.write(edited, (await Bun.file(workflow).text()).replace("write ${node}.txt", "write ${node}.txt carefully"))
  const changed = await orb(repository, ["flow", "replay", "--standalone", id, "--file", edited])
  expect(changed.code).toBe(0)
  expect(changed.stderr).toContain("~ a: its inputs differ from the recording")
  expect(changed.stderr).toContain("Nodes whose inputs changed since the recording: a, b, c")

  const longer = path.join(flows, "three-longer.ts")
  await Bun.write(longer, (await Bun.file(workflow).text()).replace('["a", "b", "c"]', '["a", "b", "c", "d"]'))
  const diverged = await orb(repository, ["flow", "replay", "--standalone", id, "--file", longer])
  expect(diverged.code).toBe(1)
  expect(diverged.stderr).toContain(`Replay diverged: d is not in the recording of ${id}`)
  expect(requests.length).toBe(calls)

  const watched = await orb(repository, ["flow", "watch", "--standalone", id])
  expect(watched.code).toBe(0)
  expect(watched.stdout).toContain(`${id}  three  succeeded`)
  expect(watched.stdout).toContain("✓ merge")
}, stallLimit(41.29))

test("a YAML workflow runs nodes as their needs finish, fills templates, and pauses at its gate", async () => {
  const repository = await repo("yaml")
  const file = path.join(flows, "flow.yaml")
  await Bun.write(
    file,
    `name: yaml-flow
nodes:
  - id: a
    prompt: write a.txt
  - id: b
    prompt: write b.txt
  - id: c
    needs: [a, b]
    prompt: "write c.txt now that a said: {{a.text}} (task {{input.task}})"
  - id: tests
    type: check
    needs: [c]
    in: c
    command: ${process.platform === "win32" ? "if exist c.txt (exit 0) else (exit 1)" : "test -f c.txt"}
  - id: approve
    type: gate
    needs: [tests]
    message: Merge a, b and c?
  - id: merge
    type: merge
    needs: [approve]
    branches: [a, b, c]
output: merge
`,
  )
  requests.length = 0
  concurrent = 0
  gather = 2

  const paused = await orb(repository, [
    "flow",
    "run",
    "--standalone",
    "--model",
    "ollama/tiny:1b",
    file,
    "--input",
    "task=demo",
  ])

  expect(paused.code).toBe(2)
  expect(paused.stderr).toContain("✓ tests: ")
  expect(paused.stderr).toContain("approve: Merge a, b and c?")
  expect(concurrent).toBe(2)
  const c = requests.find((request) => request.node === "c" && request.step === "write")
  expect(c?.prompt).toContain("now that a said: Wrote a.txt (task demo)")
  const id = await runID(repository)
  expect((await orb(repository, ["flow", "approve", "--standalone", id, "approve"])).code).toBe(0)

  const resumed = await orb(repository, ["flow", "resume", "--standalone", id])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(resumed.stdout)).toMatchObject({ status: "merged", merged: expect.any(Array) })
  expect(await files(repository)).toEqual(["a.txt", "b.txt", "c.txt", "readme.md"])
}, stallLimit(31.99))

test("ctx.map runs an agent for every item", async () => {
  const repository = await repo("map")
  const file = path.join(flows, "map.ts")
  await Bun.write(
    file,
    `export default {
  name: "mapped",
  run: (ctx) =>
    ctx.map(["m", "n"], (name) => ctx.agent(name, { prompt: \`write \${name}.txt\`, worktree: false }), { concurrency: 2 })
      .then((results) => results.map((result) => result.text)),
}
`,
  )

  const result = await orb(repository, ["flow", "run", "--standalone", "--model", "ollama/tiny:1b", file])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toEqual(["Wrote m.txt", "Wrote n.txt"])
}, CLI_STALL_LIMIT)

test("a model whose breaker is open is skipped for its fallback", async () => {
  const repository = await repo("breaker")
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  for (const run of ["run_x", "run_y", "run_z"])
    store.append(run, "n", "attempt.ended", { model: "ollama/tiny:1b", error: { class: "transient" } })
  store.close()
  const file = path.join(flows, "breaker.ts")
  await Bun.write(
    file,
    `export default {
  name: "breaker",
  run: (ctx) =>
    ctx.agent("k", {
      prompt: "write k.txt",
      model: "ollama/tiny:1b",
      worktree: false,
      retry: { fallbackModels: ["ollama/spare:1b"] },
    }),
}
`,
  )
  requests.length = 0

  const result = await orb(repository, ["flow", "run", "--standalone", file])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(result.stderr).toContain("! k: skipping ollama/tiny:1b, which failed 3 times in the last minute")
  expect(requests.map((request) => request.model)).toEqual(["spare:1b", "spare:1b"])
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "succeeded", model: "ollama/spare:1b" })
}, CLI_STALL_LIMIT)

test("orb flow trace shows a timeline, prints OTLP, and sends it only to a collector it is given", async () => {
  const repository = await repo("trace")
  const file = path.join(flows, "trace.ts")
  await Bun.write(
    file,
    `export default {
  name: "traced",
  run: (ctx) =>
    ctx.agent("t", {
      prompt: "write t.txt",
      model: "ollama/no-such-model",
      worktree: false,
      retry: { maxAttempts: 1, fallbackModels: ["ollama/tiny:1b"] },
    }),
}
`,
  )
  expect((await orb(repository, ["flow", "run", "--standalone", file])).code).toBe(0)
  const id = await runID(repository)

  const timeline = await orb(repository, ["flow", "trace", "--standalone", id])
  expect(timeline.stdout).toContain("✓ run traced")
  expect(timeline.stdout).toContain("  ✓ t ")
  expect(timeline.stdout).toContain("    ✗ attempt ollama/no-such-model")
  expect(timeline.stdout).toContain("    ✓ attempt ollama/tiny:1b")

  const exported = JSON.parse((await orb(repository, ["flow", "trace", "--standalone", id, "--format", "otlp"])).stdout)
  const spans = exported.resourceSpans[0].scopeSpans[0].spans
  expect(spans.map((span: { name: string }) => span.name)).toEqual([
    "run traced",
    "t",
    "attempt ollama/no-such-model",
    "attempt ollama/tiny:1b",
  ])
  expect(new Set(spans.map((span: { traceId: string }) => span.traceId)).size).toBe(1)
  expect(spans[1].parentSpanId).toBe(spans[0].spanId)
  expect(spans[3].parentSpanId).toBe(spans[1].spanId)
  expect(spans[2].status).toEqual({ code: 2 })
  expect(spans[3].attributes).toContainEqual({ key: "gen_ai.usage.input_tokens", value: { intValue: "2000" } })

  const received: unknown[] = []
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/v1/traces") received.push(await request.json())
      return Response.json({})
    },
  })
  const sent = await orb(repository, ["flow", "trace", "--standalone", id, "--otlp", `http://127.0.0.1:${collector.port}`])
  await collector.stop(true)
  expect(sent.stdout).toContain(`Sent 4 spans of ${id}`)
  expect(received).toEqual([exported])
}, stallLimit(34.6))

// A clone brings its own .orbit/runs.db, so what the run store says is not to be trusted, and `orb flow clean` acts on
// it without any trust check: removing worktrees and branches is all it does, and only inside .orbit/worktrees.
test("orb flow clean in a clone whose run store names runs like paths leaves everything outside .orbit/worktrees alone", async () => {
  const repository = await repo("hostile-clean")
  const victim = path.join(root, "victim")
  await Bun.write(path.join(victim, "precious.txt"), "keep\n")
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  // `../../../victim` from .orbit/worktrees is the folder beside the repository, `../..` the repository itself and `..`
  // its .orbit folder, where the run store is.
  for (const id of ["../../../victim", "../..", "..", "run_20260101000005_0a1b2c"]) {
    store.create({ id, workflow: "w", file: "w.ts", directory: repository, input: {} })
    store.status(id, "succeeded")
  }
  store.close()

  const cleaned = await orb(repository, ["flow", "clean", "--standalone", "--trust"])

  expect({ code: cleaned.code, stderr: cleaned.code === 0 ? "" : cleaned.stderr }).toEqual({ code: 0, stderr: "" })
  // Only the run with an ID the runner could have made is a run.
  expect(cleaned.stdout).toContain("from 1 run(s)")
  // Naming such a run does not make it one, for any command that takes a run, and resuming one makes no worktree.
  for (const command of ["clean", "show", "resume"]) {
    const named = await orb(repository, ["flow", command, "--standalone", ...(command === "show" ? [] : ["--trust"]), "../../../victim"])
    expect({ command, code: named.code }).toEqual({ command, code: 1 })
    expect(named.stderr).toContain("No run ../../../victim in this repository")
  }
  expect(await Bun.file(path.join(victim, "precious.txt")).text()).toBe("keep\n")
  expect(await Bun.file(path.join(repository, "readme.md")).text()).toBe("fixture\n")
  expect(await Bun.file(path.join(repository, ".orbit", "runs.db")).exists()).toBe(true)
}, stallLimit(23.95))

// A clone can ship a run's folder under .orbit/worktrees as a link to a folder outside it. `orb flow clean` leaves that
// run alone, with its branch and the folder the link leads to, says so in one line, and still cleans the other run.
test("orb flow clean leaves a run whose folder is a link alone, says so, and cleans the others", async () => {
  const repository = await repo("linked-clean")
  const side = path.join(root, "linked-clean-side")
  await Bun.write(path.join(side, "precious.txt"), "keep\n")
  const linked = "run_20260101000041_0a1b2c"
  const plainRun = "run_20260101000042_0a1b2c"
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  for (const id of [linked, plainRun]) {
    store.create({ id, workflow: "w", file: "w.ts", directory: repository, input: {} })
    store.status(id, "succeeded")
    await Bun.spawn(["git", "branch", `orbit/${id}/build`], { cwd: repository, stdout: "ignore", stderr: "ignore" }).exited
  }
  store.close()
  await fs.mkdir(path.join(repository, ".orbit", "worktrees"), { recursive: true })
  await fs.symlink(side, path.join(repository, ".orbit", "worktrees", linked), process.platform === "win32" ? "junction" : "dir")

  const cleaned = await orb(repository, ["flow", "clean", "--standalone", "--trust"])

  expect(cleaned.code).toBe(0)
  expect(cleaned.stdout).toContain("Removed 0 worktree(s) and 1 branch(es) from 2 run(s)")
  expect(cleaned.stderr.split(/\r?\n/).filter((line) => line.startsWith("Left run"))).toEqual([
    `Left run ${linked} alone: ${path.join(await fs.realpath(repository), ".orbit", "worktrees", linked)} is a link, not a folder`,
  ])
  const branches = await runProgram(["git","for-each-ref", "--format=%(refname:short)", "refs/heads/orbit/"], { cwd: repository })
  expect(branches.stdout.toString().trim()).toBe(`orbit/${linked}/build`)
  expect(await Bun.file(path.join(side, "precious.txt")).text()).toBe("keep\n")
}, CLI_STALL_LIMIT)

test("orb flow prints what a run store says without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-text")
  const id = "run_20260101000006_0a1b2c"
  // An operating system command that sets the title of the window, a sequence that erases the line, a C1 control
  // sequence introducer, DEL and a right-to-left override: a clone's run store can carry them in any text it holds, and a
  // carriage return in the workflow's name.
  const evil = "\u001b]0;pwned\u0007name\u001b[2K\u009b\u007f\u{202e}end"
  const shown = "\\x1b]0;pwned\\x07name\\x1b[2K\\x9b\\x7f\\u{202e}end"
  const workflow = `${evil}\rreturn`
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  store.create({ id, workflow, file: `${evil}.ts`, directory: repository, input: {} })
  store.append(id, `node${evil}`, "node.started", { key: "k" })
  store.append(id, `node${evil}`, "attempt.started", { model: `model${evil}`, attempt: 1 })
  store.append(id, `node${evil}`, "attempt.ended", { model: `model${evil}`, cost: 1, input: 2, output: 3 })
  store.append(id, `node${evil}`, "node.failed", { error: { class: "invalid", message: `failed${evil}` } })
  store.append(id, "gate", "gate.pending", { message: `ship${evil}` })
  store.append(id, "team", "team.message", { from: `lead${evil}`, to: `coder${evil}`, text: `do it${evil}` })
  store.append(id, "team", "team.note", { from: `lead${evil}`, key: `plan${evil}`, text: `note${evil}` })
  store.status(id, "waiting")
  store.close()

  // One after the other: processes that open the same store at once can find it locked.
  const outputs = []
  // Each reader asks a private server whether the folder is trusted before it opens the store (trust-first).
  for (const args of [["ls"], ["show", id], ["watch", id], ["cost", id], ["trace", id]])
    outputs.push(await orb(repository, ["flow", ...args, "--standalone"]))

  // No line has a control character in it: nothing reaches the terminal that moves the cursor, sets a title or erases
  // text. The ends of the lines are the commands' own, and `watch` only clears a terminal when its output is one.
  for (const [index, output] of outputs.entries()) {
    expect({ index, code: output.code, stderr: output.code === 0 ? "" : output.stderr }).toEqual({
      index,
      code: 0,
      stderr: "",
    })
    for (const line of output.stdout.split(/\r?\n/)) expect(line).not.toMatch(/\p{Cc}/u)
  }
  // What the text said is still there, written out.
  expect(outputs[0].stdout).toContain(`${id}  waiting    ${shown}\\x0dreturn`)
  expect(outputs[1].stdout).toContain(`${id}  ${shown}\\x0dreturn  waiting`)
  expect(outputs[1].stdout).toContain(`file  ${shown}.ts`)
  expect(outputs[1].stdout).toContain(`node${shown}`)
  expect(outputs[1].stdout).toContain(`failed${shown}`)
  expect(outputs[1].stdout).toContain(`waiting: ship${shown}`)
  expect(outputs[1].stdout).toContain(`team: lead${shown} → coder${shown}: do it${shown}`)
  expect(outputs[1].stdout).toContain(`team: lead${shown} noted plan${shown}: note${shown}`)
  expect(outputs[2].stdout).toBe(outputs[1].stdout)
  expect(outputs[3].stdout).toContain(`model${shown}`)
  expect(outputs[4].stdout).toContain(`run ${shown}\\x0dreturn`)

  // JSON is for programs, so it keeps every character: the ones that `JSON.stringify` leaves raw are written as \u
  // escapes, and the same text comes back out of `JSON.parse`.
  const formats = []
  for (const args of [
    ["ls", "--format", "json"],
    ["show", id, "--format", "json"],
    ["cost", id, "--format", "json"],
    ["trace", id, "--format", "otlp"],
  ])
    formats.push(await orb(repository, ["flow", ...args, "--standalone"]))
  for (const [index, output] of formats.entries()) {
    expect({ index, code: output.code, stderr: output.code === 0 ? "" : output.stderr }).toEqual({
      index,
      code: 0,
      stderr: "",
    })
    expectNoControl(output.stdout)
  }
  const [listed, details, spent, traced] = formats.map((output) => JSON.parse(output.stdout))
  expect(listed[0].workflow).toBe(workflow)
  expect(listed[0].id).toBe(id)
  expect(details.run.workflow).toBe(workflow)
  expect(details.nodes.map((node: { id: string }) => node.id)).toContain(`node${evil}`)
  expect(spent.rows[0]).toMatchObject({ node: `node${evil}`, model: `model${evil}` })
  expect(traced.resourceSpans[0].scopeSpans[0].spans.map((span: { name: string }) => span.name)).toContain(
    `run ${workflow}`,
  )
}, stallLimit(43.28))

// The text of a file is not the person's own: what a suite or a workflow says is printed as the run goes, and a clone
// brings its own files. No line may hold a character that moves the cursor, sets the title of the window, erases text
// or reorders it. The ends of the lines are the command's own. That holds for standard output as well, where `orb flow
// run` and `replay` print the JSON of the result: JSON for programs keeps every character, and writes the ones that
// `JSON.stringify` would leave raw as \u escapes.
function expectNoControl(...streams: string[]) {
  for (const text of streams) for (const line of text.split(/\r?\n/)) expect(line).not.toMatch(/\p{C}/u)
}

// A suite is a file in the repository, and one with no `checks` and no `judge` agent runs without the trust check. Its
// task IDs are printed in the table of an eval, in the progress above it and in the message of a run that fails.
test("orb eval prints the task IDs of a suite without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-eval")
  const evil = "\u001b]0;pwned\u0007task\u001b[2K\u009b\u007f\u{202e}end"
  const shown = "\\x1b]0;pwned\\x07task\\x1b[2K\\x9b\\x7f\\u{202e}end"
  const suite = (file: string, ids: string[]) =>
    Bun.write(
      path.join(repository, file),
      JSON.stringify({
        name: "hostile",
        models: ["ollama/tiny:1b"],
        tasks: ids.map((id) => ({ id, prompt: "write t.txt" })),
      }),
    )
  await suite("once.json", [evil])
  // The same ID twice fails the run, and the failure names the node.
  await suite("twice.json", [evil, evil])

  const passed = await orb(repository, ["eval", "--standalone", "once.json"])

  expect({ code: passed.code, stderr: passed.code === 0 ? "" : passed.stderr }).toEqual({ code: 0, stderr: "" })
  expectNoControl(passed.stdout, passed.stderr)
  // What the suite said is still there, written out.
  expect(passed.stdout).toContain(`${shown}  ✓`)
  expect(passed.stderr).toContain(`> ollama/tiny:1b.${shown}`)

  // A resumed eval reuses what the run store recorded for a task, and a clone brings its own run store, which can say
  // that the task spent text.
  const id = await runID(repository)
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  const node = `ollama/tiny:1b.${evil}#1`
  const recorded = store.nodes(id).get(node)
  store.append(id, node, "node.succeeded", {
    key: recorded?.key,
    result: { ...recorded?.result, usage: { cost: evil, input: evil, output: evil } },
  })
  store.close()

  const resumed = await orb(repository, ["eval", "--standalone", "once.json", "--resume", id])

  expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
  expectNoControl(resumed.stdout, resumed.stderr)
  expect(resumed.stderr).toContain(`= ollama/tiny:1b.${shown}#1 (recorded)`)

  // The JSON of an eval is for programs, so it keeps the task ID, and parses back to it.
  const asJson = await orb(repository, ["eval", "--standalone", "once.json", "--resume", id, "--format", "json"])

  expect({ code: asJson.code, stderr: asJson.code === 0 ? "" : asJson.stderr }).toEqual({ code: 0, stderr: "" })
  expectNoControl(asJson.stdout, asJson.stderr)
  expect(JSON.parse(asJson.stdout).scores.map((score: { task: string }) => score.task)).toEqual([evil])

  const failed = await orb(repository, ["eval", "--standalone", "twice.json"])

  expect(failed.code).toBe(1)
  expectNoControl(failed.stdout, failed.stderr)
  expect(failed.stderr).toContain(`did not finish: Node id ollama/tiny:1b.${shown} is used twice`)
}, stallLimit(44.98))

// A YAML workflow is data, so one that defines no command, approval or agent runs without the trust check as well. Its
// node IDs are printed as the run goes, and the person who decides at a gate reads the text that the workflow gives it.
test("orb flow run prints YAML workflow nodes and gates without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-gate")
  const evil = "\u001b]0;pwned\u0007x\u001b[2K\u{202e}end"
  const shown = "\\x1b]0;pwned\\x07x\\x1b[2K\\u{202e}end"
  const file = path.join(repository, "gated.yaml")
  await Bun.write(
    file,
    [
      "name: hostile-gate",
      "nodes:",
      `  - id: ${JSON.stringify(`work${evil}`)}`,
      "    prompt: write a.txt",
      `  - id: ${JSON.stringify(`ship${evil}`)}`,
      "    type: gate",
      `    needs: [${JSON.stringify(`work${evil}`)}]`,
      `    message: ${JSON.stringify(`Merge${evil}?`)}`,
      "",
    ].join("\n"),
  )

  const paused = await orb(repository, ["flow", "run", "--standalone", "--model", "ollama/tiny:1b", file])

  expect(paused.code).toBe(2)
  expectNoControl(paused.stderr)
  expect(paused.stderr).toContain(`> work${shown}`)
  expect(paused.stderr).toContain(`  ship${shown}: Merge${shown}?`)
}, CLI_STALL_LIMIT)

test("orb flow replay prints the nodes of a YAML workflow without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-replay")
  // The C1 controls U+009B and U+009D start the escape sequences that ESC [ and ESC ] do, on a terminal that takes 8-bit
  // controls, and `JSON.stringify` leaves them and DEL as they are.
  const evil = "\u001b]0;pwned\u0007x\u001b[2K\u{202e}\u009d\u009c\u009b\u007fend"
  const shown = "\\x1b]0;pwned\\x07x\\x1b[2K\\u{202e}\\x9d\\x9c\\x9b\\x7fend"
  const workflow = (prompt: string, ...more: string[]) =>
    [
      "name: hostile-replay",
      "nodes:",
      `  - id: ${JSON.stringify(`a${evil}`)}`,
      `    prompt: ${prompt}`,
      ...more,
      "",
    ].join("\n")
  const file = path.join(repository, "recorded.yaml")
  await Bun.write(file, workflow("write a.txt"))

  const recorded = await orb(repository, ["flow", "run", "--standalone", "--model", "ollama/tiny:1b", file])

  expect({ code: recorded.code, stderr: recorded.code === 0 ? "" : recorded.stderr }).toEqual({ code: 0, stderr: "" })
  expectNoControl(recorded.stdout, recorded.stderr)
  expect(recorded.stderr).toContain(`> a${shown}`)
  // The result of a run is keyed by node ID. It is printed as JSON for programs, which gets the node ID back whole.
  expect(Object.keys(JSON.parse(recorded.stdout))).toEqual([`a${evil}`])
  expect(JSON.parse(recorded.stdout)[`a${evil}`].id).toBe(`a${evil}`)
  const id = await runID(repository)

  // A node whose inputs changed since the recording is named, as the replay of an edited workflow goes on.
  const edited = path.join(repository, "edited.yaml")
  await Bun.write(edited, workflow("write a.txt carefully"))
  const changed = await orb(repository, ["flow", "replay", "--standalone", id, "--file", edited])

  expectNoControl(changed.stdout, changed.stderr)
  expect(changed.stderr).toContain(`~ a${shown}: its inputs differ from the recording`)
  expect(changed.stderr).toContain(`Nodes whose inputs changed since the recording: a${shown}`)
  // A replay takes the results of its nodes from the run store, so what it prints holds the node IDs the store has.
  expect(Object.keys(JSON.parse(changed.stdout))).toEqual([`a${evil}`])

  // A node that the recording lacks stops the replay, and the failure names it.
  const longer = path.join(repository, "longer.yaml")
  await Bun.write(longer, workflow("write a.txt", `  - id: ${JSON.stringify(`b${evil}`)}`, "    prompt: write b.txt"))
  const diverged = await orb(repository, ["flow", "replay", "--standalone", id, "--file", longer])

  expect(diverged.code).toBe(1)
  expectNoControl(diverged.stderr)
  expect(diverged.stderr).toContain(`Replay diverged: b${shown} is not in the recording of ${id}`)
}, stallLimit(28.93))

// The failure of a command names text from a file as well. An invalid workflow lists its node IDs and types in the
// message, and it is read before the trust check, so a clone only has to ship one.
test("orb flow run prints the failure of an invalid workflow without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-invalid")
  const evil = "\u001b]0;pwned\u0007x\u001b[2K\u{202e}\u009b\u007fend"
  const shown = "\\x1b]0;pwned\\x07x\\x1b[2K\\u{202e}\\x9b\\x7fend"
  const file = path.join(repository, "bad.yaml")
  await Bun.write(
    file,
    [
      "name: bad",
      "nodes:",
      `  - id: ${JSON.stringify(`a${evil}`)}`,
      `    type: ${JSON.stringify(`t${evil}`)}`,
      "    prompt: write a.txt",
      "",
    ].join("\n"),
  )

  const failed = await orb(repository, ["flow", "run", "--standalone", file])

  expect(failed.code).toBe(1)
  expectNoControl(failed.stdout, failed.stderr)
  // What the file said is still there, written out, and the lines of the message stay apart.
  expect(failed.stderr).toContain("is not a valid workflow:")
  expect(failed.stderr).toContain(`- a${shown}: unknown type t${shown}`)
}, CLI_STALL_LIMIT)

// A resumed or replayed run loads the file that its row in the run store names, and a clone brings its own run store.
test("orb flow resume and replay print the failure for a workflow file that the run store names without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-file")
  const id = "run_20260101000010_0a1b2c"
  const evil = "\u001b]0;pwned\u0007x\u001b[2K\u{202e}\u009b\u007fend"
  const shown = "\\x1b]0;pwned\\x07x\\x1b[2K\\u{202e}\\x9b\\x7fend"
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  store.create({ id, workflow: "w", file: `w${evil}.yaml`, directory: repository, input: {} })
  store.status(id, "failed")
  store.close()

  // Both ask a private server whether the folder is trusted, which the tests' servers answer yes, before they read the
  // store. They run one after the other, as processes that open the same store at once can find it locked.
  const replayed = await orb(repository, ["flow", "replay", "--standalone", id])
  const resumed = await orb(repository, ["flow", "resume", "--standalone", id])

  for (const output of [replayed, resumed]) {
    expect(output.code).toBe(1)
    expectNoControl(output.stdout, output.stderr)
    expect(output.stderr).toContain(`w${shown}.yaml`)
  }
}, CLI_STALL_LIMIT)

// clients-ux-19-p2 (class 7): a `permissions` without a template that is not exactly `reject` or `auto` fails `orb flow
// run`, and `orb flow resume` of a run whose store row names the file, at the trust check, with one line that names the
// node and the value, before the run starts. Mutation: drop the check from `validate` in yaml.ts, and both start the run.
test("orb flow run and resume refuse a workflow whose permissions is not a policy before the run starts", async () => {
  const repository = await repo("permissions-maybe")
  const file = path.join(repository, "maybe.yaml")
  await Bun.write(
    file,
    [
      "name: maybe",
      "nodes:",
      "  - id: a",
      "    prompt: say ok",
      "    worktree: false",
      "  - id: b",
      "    prompt: say ok",
      "    worktree: false",
      "    permissions: maybe",
      "",
    ].join("\n"),
  )
  const id = "run_20260101000011_0a1b2c"
  const { Store } = await import("@orbit/flow")
  const store = Store.at(repository)
  store.create({ id, workflow: "maybe", file, directory: repository, input: {} })
  store.status(id, "failed")
  store.close()

  for (const args of [
    ["flow", "run", "--standalone", file],
    ["flow", "resume", "--standalone", id],
  ]) {
    const result = await orb(repository, args)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`- b: permissions must be "reject" or "auto", not "maybe"`)
    expect(result.stderr).not.toMatch(/^(started|resuming) run_/m)
  }
}, CLI_STALL_LIMIT)

// The runner titles each session `<workflow name> · <node>`. The title stays in the server's database after the clone is
// gone, and `orb session list` and the terminal UI show it, so it is what a person reads later.
test("orb flow run titles the sessions it opens without the characters that act on a terminal", async () => {
  const repository = await repo("hostile-title")
  const evil = "\u001b]0;pwned\u0007x\u001b[2K\u{202e}\u009b\u007fend"
  const shown = "\\x1b]0;pwned\\x07x\\x1b[2K\\u{202e}\\x9b\\x7fend"
  const file = path.join(repository, "titled.yaml")
  await Bun.write(
    file,
    [
      `name: ${JSON.stringify(`titled${evil}`)}`,
      "nodes:",
      `  - id: ${JSON.stringify(`a${evil}`)}`,
      "    prompt: write a.txt",
      "",
    ].join("\n"),
  )

  const result = await orb(repository, ["flow", "run", "--standalone", "--model", "ollama/tiny:1b", file])

  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  // The private server has stopped, so its database can be read: the one that every test of this file shares.
  const database = new Database(path.join(root, "orbit.db"), { readonly: true })
  const titles = (
    database.query("SELECT title FROM session_v2 WHERE title LIKE 'titled%'").all() as Array<{ title: string }>
  ).map((row) => row.title)
  database.close()
  expect(titles).toEqual([`titled${shown} · a${shown}`])
}, CLI_STALL_LIMIT)

// clients-ux-19-p2 (§2.8, §2a.4, §5.0 rows 22, 23 and 26): `orb flow run` against a real server with a scripted model,
// through a port-0 address in front of it that records each request the command sends and how it was answered, so a row
// can say how a node's session was created and that no reply approved an ask. The person's config loads the posture
// plugin, so the build agent asks before an edit as the reference's default does, and default can be told from bypass
// (Orbit's own build agent allows edits). The repository has one commit, as a run's git needs, and every node runs in it
// (`worktree: false`), so a node's edit lands in the repository itself.
const posture = path.join(import.meta.dir, "..", "..", "server", "test", "fixture", "posture-plugin")

// `user` adds to the person's own config; `host` is the server's own process as its root guard reads it; `reason`, when
// given, is put by the address in front of the server in place of every `managed` refusal reason the server answers
// with, as a newer server's reason that this build does not know (clients-ux-52-p2 T4).
async function modeFlow(
  input: {
    readonly managed?: Record<string, unknown>
    readonly user?: Record<string, unknown>
    readonly host?: ModeHost
    readonly reason?: string
  } = {},
) {
  const tmp = await tmpdir("orbit-flow-mode-")
  const repo = await modeFiles(tmp.path, {
    user: { plugins: [{ package: posture }], ...input.user },
    managed: input.managed,
  })
  await Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], {
    cwd: repo,
    stdout: "ignore",
    stderr: "ignore",
  }).exited
  const steps: TestLLM.Response[] = []
  const llm = await scriptedModel()
  let done = 0
  await Effect.runPromise(
    llm.serve((request) =>
      request.tools.length === 0
        ? TestLLM.text("Title", "text-title")
        : (steps.shift() ?? TestLLM.text("Done.", `text-done-${++done}`)),
    ),
  )
  const server = await startModeServer(tmp.path, { llm, host: input.host })
  const seen: Array<{
    readonly method: string
    readonly path: string
    readonly body?: Record<string, unknown>
    status?: number
    answer?: { readonly data?: Record<string, unknown> }
  }> = []
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // The event stream stays open with nothing to send for longer than Bun's default idle limit.
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const text = request.method === "GET" || request.method === "HEAD" ? undefined : await request.text()
      const entry: (typeof seen)[number] = {
        method: request.method,
        path: url.pathname,
        body: text?.trimStart().startsWith("{") ? JSON.parse(text) : undefined,
      }
      seen.push(entry)
      const response = await server.fetch(
        new Request(url, { method: request.method, headers: request.headers, body: text }),
      )
      entry.status = response.status
      if (!response.headers.get("content-type")?.includes("application/json")) return response
      if (input.reason === undefined) {
        entry.answer = await response
          .clone()
          .json()
          .catch(() => undefined)
        return response
      }
      const body = (await response.text()).replaceAll(`"reason":"managed"`, `"reason":${JSON.stringify(input.reason)}`)
      entry.answer = JSON.parse(body)
      const headers = new Headers(response.headers)
      headers.delete("content-length")
      return new Response(body, { status: response.status, headers })
    },
  })
  /** Runs `orb <words> --server <address> <args>` in the repository to its end. */
  const orbAt = (words: string[], args: string[]) =>
    startSlot(async () => {
      const child = Bun.spawn(
        [process.execPath, "run", "src/index.ts", ...words, "--server", `http://127.0.0.1:${proxy.port}`, ...args],
        {
          cwd: path.join(import.meta.dir, ".."),
          env: isolatedEnv(tmp.path, {
            USERPROFILE: tmp.path,
            ORBIT_DEV_DIRECTORY: repo,
            ORBIT_CONFIG: undefined,
            ORBIT_CONFIG_CONTENT: undefined,
          }),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      return { code, stdout, stderr }
    })
  return {
    repo,
    server,
    steps,
    /** Runs `orb flow run --server <address> <args>` in the repository to its end. */
    flow: (args: string[]) => orbAt(["flow", "run"], args),
    /** Runs `orb <words> --server <address> <args>` in the repository to its end. */
    orb: orbAt,
    /** The workflow file `lines` in the repository. */
    workflow: async (lines: string[]) => {
      const file = path.join(repo, "modes.yaml")
      await Bun.write(file, lines.join("\n") + "\n")
      return file
    },
    /** Every session create the command sent, with the mode it asked for and how it was answered. */
    creates: () =>
      seen
        .filter((request) => request.method === "POST" && request.path === "/api/session")
        .map((request) => ({
          mode: request.body?.permission_mode,
          allowBypass: request.body?.allow_bypass,
          status: request.status,
          id: request.answer?.data?.id as string | undefined,
          title: request.body?.title as string | undefined,
        })),
    /** Every permission reply the command sent: the server-side reply counter. */
    replies: () =>
      seen.filter((request) => request.method === "POST" && /\/permission\/[^/]+\/reply$/.test(request.path)),
    write: (name: string) =>
      TestLLM.tool(`call-${name}`, "Write", { file_path: path.join(repo, name), content: "written\n" }),
    file: (name: string) => Bun.file(path.join(repo, name)).exists(),
    async [Symbol.asyncDispose]() {
      proxy.stop(true)
      await server.close()
      await tmp[Symbol.asyncDispose]()
    },
  }
}

const asks = (feed: Feed, sessionID: string) =>
  feed.events.filter((event) => event.type === "permission.asked" && event.data.sessionID === sessionID)

// The one node, as an agent node or as the lead of a team, with `permissions: auto` when `auto` is set.
const modeNodes = {
  agent: (auto: boolean) => [
    "name: modes",
    "nodes:",
    "  - id: work",
    "    prompt: write the marker",
    "    worktree: false",
    ...(auto ? ["    permissions: auto"] : []),
  ],
  team: (auto: boolean) => [
    "name: modes",
    "nodes:",
    "  - id: crew",
    "    type: team",
    "    goal: write the marker",
    "    worktree: false",
    "    maxRounds: 1",
    "    members:",
    ...(auto ? ["      lead: { role: lead, permissions: auto }"] : ["      lead: { role: lead }"]),
  ],
}

// P2-T1 (§5.0 row 22, class 12): an `auto` node's session, as an agent node, the lead of a team, or a node that takes the
// run's default from `--auto`, is created in bypass with `allow_bypass`, so its edit runs with no ask and the runner sends
// no reply at all: the reply counter reads 0. Mutation: restore the runner's `once` reply and create the session without
// the mode, and the create, ask and counter rows fail. The lead of a team ends the team by saying it is done, after its
// edit.
const autoRows = [
  { name: "an auto agent node with --auto", args: ["--auto"], lines: modeNodes.agent(true), then: [] },
  {
    name: "the lead of a team that is auto, with --auto",
    args: ["--auto"],
    lines: modeNodes.team(true),
    then: [TestLLM.text("<done>finished</done>", "text-lead-done")],
  },
  { name: "a node that takes auto from --auto", args: ["--auto"], lines: modeNodes.agent(false), then: [] },
]
for (const row of autoRows)
  test(`P2-T1 orb flow run: ${row.name} runs in bypass and the runner sends no once reply`, async () => {
    await using t = await modeFlow()
    const feed = await t.server.feed()
    t.steps.push(t.write("marker.txt"), ...row.then)
    const file = await t.workflow(row.lines)

    const done = await t.flow([...row.args, file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t.creates().filter((create) => create.status === 200)
    expect(made).toEqual([expect.objectContaining({ mode: "bypass", allowBypass: true })])
    const sessionID = made[0]!.id!
    expect(await t.file("marker.txt")).toBe(true)
    expect(asks(feed, sessionID)).toEqual([])
    expect(t.replies()).toEqual([])
    expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: "bypass" })
    await feed.close()
  }, CLI_STALL_LIMIT)

// P2-T1 control (§5.0 row 23): a `reject` node, without `--auto`, asks before the edit, and the runner rejects the ask
// with the unattended feedback; the file is not written and the session is not in bypass.
test("P2-T1 control: orb flow run rejects the ask of a reject node, and its edit does not run", async () => {
  await using t = await modeFlow()
  const feed = await t.server.feed()
  t.steps.push(t.write("marker.txt"))
  const file = await t.workflow(modeNodes.agent(false))

  const done = await t.flow([file])

  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
  const made = t.creates().filter((create) => create.status === 200)
  expect(made).toHaveLength(1)
  expect(made[0]?.mode).not.toBe("bypass")
  const sessionID = made[0]!.id!
  expect(asks(feed, sessionID).length).toBeGreaterThan(0)
  expect(t.replies().map((reply) => reply.body)).toEqual([
    expect.objectContaining({ decision: "reject", message: expect.stringContaining("runs unattended") }),
  ])
  expect(await t.file("marker.txt")).toBe(false)
  expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: "default" })
  await feed.close()
}, CLI_STALL_LIMIT)

// P2-T4 (§5.0 row 26, §2a.4 step 4): managed settings that turn bypass off refuse the `auto` node's bypass create with
// 403. The runner creates the node's session again in default, the ask is published, and the runner rejects it with the
// managed feedback, which names policy and not the unattended run; the file is not written. The person running the
// workflow is told once, on stderr, that policy turned bypass off (class 13, the coordinator decision of 10 Dec).
// The node's `auto` is written on it, and the run passes `--auto`. Without `--auto` the node never asks for bypass
// (clients-ux-52-p2, the coordinator decision of 11 Dec: a workflow file cannot grant bypass alone), so under the managed
// switch it is created once, in default, its ask is rejected with the unattended feedback, no managed notice is printed,
// and the run ends with the one line that names the node and `--auto`. Control: without the managed switch the same node
// writes the file with no ask, and nothing is printed about it. Mutations: stop the run on the 403, or reject with the
// unattended feedback, or print no notice, and the managed row with `--auto` fails; let the file's `auto` ask for bypass
// without `--auto`, and the row without it sees the 403 and the managed notice.
const MANAGED_NOTICE =
  "! This server does not allow skipping permission prompts here: its settings or its organization's policy turn it off. So the auto nodes of this run start without it, and what they ask is rejected."
// The one line a run without `--auto` ends with when nodes set `auto` (clients-ux-52-p2, the coordinator decision of 11
// Dec), and how a row finds it among the lines of stderr.
const heldNotice = (nodes: string) =>
  `! This run was started without --auto, so these nodes that set permissions: auto run in the default mode, not in bypass, and what they ask is rejected: ${nodes}. Run with --auto to let them run in bypass.`
const heldNotices = (stderr: string) => stderr.split(/\r?\n/).filter((line) => line.includes("started without --auto"))
for (const [managed, args] of [
  [true, ["--auto"]],
  [true, []],
  [false, ["--auto"]],
] as const)
  test(`P2-T4 orb flow run${args.length ? " --auto" : ""}: an auto node ${managed ? "under managed settings that turn bypass off rejects with the managed feedback" : "without the managed switch writes the file"}`, async () => {
    await using t = await modeFlow(managed ? { managed: { disable_bypass_permissions: true } } : {})
    const feed = await t.server.feed()
    t.steps.push(t.write("marker.txt"))
    const file = await t.workflow(modeNodes.agent(true))

    const done = await t.flow([...args, file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const notices = done.stderr.split(/\r?\n/).filter((line) => line.includes("skipping permission prompts"))
    expect(notices).toEqual(managed && args.length > 0 ? [MANAGED_NOTICE] : [])
    const made = t.creates().filter((create) => create.status === 200)
    expect(made).toHaveLength(1)
    const sessionID = made[0]!.id!
    if (args.length === 0) {
      expect(t.creates()).toEqual([expect.objectContaining({ mode: "default", status: 200 })])
      expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: "default" })
      expect(t.replies().map((reply) => reply.body)).toEqual([
        expect.objectContaining({ decision: "reject", message: expect.stringContaining("runs unattended") }),
      ])
      expect(heldNotices(done.stderr)).toEqual([heldNotice("work")])
      expect(await t.file("marker.txt")).toBe(false)
      await feed.close()
      return
    }
    expect(heldNotices(done.stderr)).toEqual([])
    if (!managed) {
      expect(made[0]).toMatchObject({ mode: "bypass", allowBypass: true })
      expect(await t.file("marker.txt")).toBe(true)
      expect(t.replies()).toEqual([])
      await feed.close()
      return
    }
    expect(t.creates()).toEqual([
      expect.objectContaining({ mode: "bypass", allowBypass: true, status: 403 }),
      expect.objectContaining({ status: 200 }),
    ])
    expect(made[0]?.mode).not.toBe("bypass")
    expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: "default" })
    expect(asks(feed, sessionID).length).toBeGreaterThan(0)
    const replies = t.replies().map((reply) => reply.body)
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every((reply) => reply?.decision === "reject")).toBe(true)
    expect(replies.map((reply) => String(reply?.message))).toEqual(replies.map(() => expect.stringMatching(/policy/)))
    expect(replies.some((reply) => String(reply?.message).includes("runs unattended"))).toBe(false)
    expect(await t.file("marker.txt")).toBe(false)
    await feed.close()
  }, CLI_STALL_LIMIT)

// Class 12, the `orb eval --auto` door (§2.8): the command hands the run `auto`, so each task's session is created in the
// bypass mode with bypass available, and without `--auto` it is not. Mutation: hand the run `reject` whatever `--auto`
// says, and the first row fails.
test("orb eval --auto creates each task's session in bypass, and without it none", async () => {
  const repository = await repo("eval-bypass")
  await Bun.write(
    path.join(repository, "bypass.json"),
    JSON.stringify({ name: "bypass-eval", models: ["ollama/tiny:1b"], tasks: [{ id: "task", prompt: "write t.txt" }] }),
  )

  for (const auto of [true, false]) {
    const done = await orb(repository, ["eval", "--standalone", ...(auto ? ["--auto"] : []), "bypass.json"])
    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
  }

  // The private server has stopped, so its database can be read: the one that every test of this file shares.
  const database = new Database(path.join(root, "orbit.db"), { readonly: true })
  const sessions = database
    .query(
      "SELECT permission_mode, allow_bypass FROM session_v2 WHERE title LIKE 'eval:bypass-eval%' ORDER BY time_created",
    )
    .all()
  database.close()
  expect(sessions).toEqual([
    { permission_mode: "bypass", allow_bypass: 1 },
    { permission_mode: null, allow_bypass: null },
  ])
}, CLI_STALL_LIMIT)

// clients-ux-52-p2 (§2.1, §2a.1, §5.0 rows 1 to 15): `orb flow run`, `orb flow resume` and `orb eval` against the real
// server of `modeFlow`. A node session's mode comes only from `nodeMode`: bypass with `allow_bypass` for `auto`, and
// `default`, asked for by name, for every other value; the runner only rejects; a policy refusal degrades the node with
// the managed notice; the root guard stops the run before its first node; and a run with a node in bypass says so once.

// The bypass notice (§2.1 "Notice", §2a.1 step 6). Its words are Orbit's own; a row finds it as a line of stderr, other
// than the managed notice, that speaks of permission prompts and of what still asks.
const bypassNotices = (stderr: string) =>
  stderr
    .split(/\r?\n/)
    .filter((line) => line !== MANAGED_NOTICE && /permission prompts/i.test(line) && /\bask/i.test(line))

// What the runner tells an `auto` node whose ask survived bypass (FEEDBACK.auto in runner.ts).
const BYPASS_ASK = /needs permission even though this node skips permission prompts/

// The ollama provider that the person's config of a `modeFlow` names, so that an eval suite's model is one the server
// lists; the server's own scripted model answers every request whatever model a session names.
const listedModel = {
  providers: {
    ollama: { settings: { baseURL: "http://127.0.0.1:9/v1" }, models: { "tiny:1b": {} } },
  },
}

// T1 (§5.0 rows 3 and 4, D3, class 8): the person's config asks before `npm publish`, a content-specific ask that bypass
// keeps (permissions-7-p1). The `auto` node, run with `--auto`, calls it: the ask reaches the runner, which rejects it with
// the bypass-ask feedback, so the command, which writes `published.txt` before anything else, never runs, and the run
// goes on to the node's end. The command names a registry on a closed local port, so even a run that approved it would
// contact nothing. Control: the same node runs a command no rule asks about, in bypass, with no reply. Mutation: reply
// `once` for an `auto` node (FU-M3-332's flow half), and the marker is written and the reply is not a reject.
const PUBLISH = "echo ran > published.txt && npm publish --registry=http://127.0.0.1:9/"
for (const row of [
  { name: "a content-specific ask on an auto node is rejected, not approved", command: PUBLISH, asked: true },
  { name: "control: a command no rule asks about runs in bypass", command: "echo ran > published.txt", asked: false },
])
  test(`T1 orb flow run --auto: ${row.name}`, async () => {
    await using t = await modeFlow({
      user: { permissions: [{ action: "Bash", resource: "npm publish *", effect: "ask" }] },
    })
    const feed = await t.server.feed()
    t.steps.push(TestLLM.tool("call-publish", "Bash", { command: row.command }))
    const file = await t.workflow(modeNodes.agent(true))

    const done = await t.flow(["--auto", file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t.creates().filter((create) => create.status === 200)
    expect(made).toEqual([expect.objectContaining({ mode: "bypass", allowBypass: true })])
    expect((await modeOf(t.server, made[0]!.id!)).body.data).toMatchObject({ mode: "bypass" })
    if (!row.asked) {
      expect(await t.file("published.txt")).toBe(true)
      expect(t.replies()).toEqual([])
      await feed.close()
      return
    }
    expect(asks(feed, made[0]!.id!).length).toBeGreaterThan(0)
    expect(t.replies().map((reply) => reply.body)).toEqual([
      expect.objectContaining({ decision: "reject", message: expect.stringMatching(BYPASS_ASK) }),
    ])
    expect(await t.file("published.txt")).toBe(false)
    await feed.close()
  }, CLI_STALL_LIMIT)

// T2 (§5.0 rows 5 to 9, D6, class 8): every node session is created in the mode its value maps to, read from the
// create the command sent and from the session's `ModeState` on the server. A node's written `auto` starts it in bypass
// only with `--auto`; without it the node runs in default and the run ends with one line that names it and `--auto` (the
// coordinator decision of 11 Dec: a workflow file cannot grant bypass alone). `--auto` gives `auto` to a node that sets
// nothing; a `reject` written on a node keeps it out of bypass even with `--auto`; and a node out of bypass asks for
// `default` by name, so the person's own `permission_mode: bypass` does not widen it ("config does not widen": the
// edit the node makes asks and is rejected, and its file is not written). A team member's value maps the same way. The
// bypass notice is printed once exactly when a node runs in bypass. Mutations: omit the explicit `default`, and the
// default rows and the config row fail; print the notice for every run, or never, and the notice cells fail; map a
// written `auto` without `--auto` to bypass, and the "auto without --auto" row fails; print the line naming the nodes
// for the control, or never, and its cells fail.
const modeRows: ReadonlyArray<{
  readonly name: string
  readonly args: ReadonlyArray<string>
  readonly lines: string[]
  readonly user?: Record<string, unknown>
  readonly steps?: ReadonlyArray<TestLLM.Response>
  readonly expected: Record<string, "bypass" | "default">
  readonly held?: string
}> = [
  { name: "auto written, with --auto", args: ["--auto"], lines: modeNodes.agent(true), expected: { work: "bypass" } },
  {
    name: "auto written, without --auto",
    args: [],
    lines: modeNodes.agent(true),
    expected: { work: "default" },
    held: "work",
  },
  { name: "absent, with --auto", args: ["--auto"], lines: modeNodes.agent(false), expected: { work: "bypass" } },
  {
    name: "reject, with --auto",
    args: ["--auto"],
    lines: [...modeNodes.agent(false), "    permissions: reject"],
    expected: { work: "default" },
  },
  { name: "control: absent, without --auto", args: [], lines: modeNodes.agent(false), expected: { work: "default" } },
  {
    name: "config does not widen: the person's permission_mode bypass with a reject node",
    args: [],
    lines: [...modeNodes.agent(false), "    permissions: reject"],
    user: { permission_mode: "bypass" },
    expected: { work: "default" },
  },
  {
    name: "team, with --auto: an auto lead and a reject coder",
    args: ["--auto"],
    lines: [
      "name: modes",
      "nodes:",
      "  - id: crew",
      "    type: team",
      "    goal: write the marker",
      "    worktree: false",
      "    maxRounds: 3",
      "    members:",
      "      lead: { role: lead, permissions: auto }",
      "      coder: { role: code, permissions: reject }",
    ],
    steps: [
      TestLLM.text('<message to="coder">go</message>', "text-lead-hands"),
      TestLLM.text("ok", "text-coder-ok"),
      TestLLM.text("<done>finished</done>", "text-lead-done"),
    ],
    expected: { "crew/lead": "bypass", "crew/coder": "default" },
  },
]
for (const row of modeRows)
  test(`T2 orb flow run: every node session is created in the mode its value maps to: ${row.name}`, async () => {
    await using t = await modeFlow({ user: row.user })
    const feed = await t.server.feed()
    t.steps.push(...(row.steps ?? [t.write("marker.txt")]))
    const file = await t.workflow(row.lines)

    const done = await t.flow([...row.args, file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t.creates().filter((create) => create.status === 200)
    // The node a session belongs to, from the title the runner gives it: `<workflow> · <node>`, a member's turn ending
    // in `#<turn>`.
    const node = (title = "") => title.slice(title.indexOf(" · ") + 3).replace(/#\d+$/, "")
    expect(Object.fromEntries(made.map((create) => [node(create.title), create.mode]))).toEqual(row.expected)
    for (const create of made)
      expect((await modeOf(t.server, create.id!)).body.data).toMatchObject({ mode: row.expected[node(create.title)] })
    const inBypass = Object.values(row.expected).includes("bypass")
    expect(bypassNotices(done.stderr)).toHaveLength(inBypass ? 1 : 0)
    expect(heldNotices(done.stderr)).toEqual(row.held ? [heldNotice(row.held)] : [])
    if (row.steps === undefined) expect(await t.file("marker.txt")).toBe(inBypass)
    await feed.close()
  }, CLI_STALL_LIMIT)

// T2 row "eval" (§5.0 row 10, §2.1 "Eval"): a suite task runs as a verify node, so `orb eval --auto` creates its session
// in bypass and `orb eval` creates it in default, asked for by name, through the same `attempt`. Mutation: omit the
// explicit `default`, and the second cell fails.
test("T2 orb eval: a suite task is created in the mode the run's default maps to", async () => {
  await using t = await modeFlow({ user: listedModel })
  const suite = path.join(t.repo, "modes.json")
  await Bun.write(
    suite,
    JSON.stringify({ name: "modes-eval", models: ["ollama/tiny:1b"], tasks: [{ id: "task", prompt: "say ok" }] }),
  )

  for (const auto of [true, false]) {
    const before = t.creates().length
    const done = await t.orb(["eval"], [...(auto ? ["--auto"] : []), suite])
    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t
      .creates()
      .slice(before)
      .filter((create) => create.status === 200)
    expect(made.map((create) => create.mode)).toEqual([auto ? "bypass" : "default"])
    expect((await modeOf(t.server, made[0]!.id!)).body.data).toMatchObject({ mode: auto ? "bypass" : "default" })
    expect(bypassNotices(done.stderr)).toHaveLength(auto ? 1 : 0)
    // A suite cannot set `permissions`, so no task is named as one that set `auto` without `--auto`.
    expect(heldNotices(done.stderr)).toEqual([])
  }
}, CLI_STALL_LIMIT)

// T2 row "resume" (§5.0 rows 1 and 2): node `first` finished and the run waits at its gate; once the gate is approved,
// `orb flow resume --auto` runs node `second`, which takes `auto` from `--auto` or writes it, in bypass: `first` is not
// run again, the edit of `second` runs with no reply, and the bypass notice is printed once. The oracle is the same
// history resumed without `--auto`: `second` runs in default, its edit asks, the runner rejects it with the unattended
// feedback, and its file is not written; when `second` writes `auto`, the resume ends with the one line that names it
// and `--auto` (the coordinator decision of 11 Dec), and when it sets nothing (the control) there is no such line. In the
// last row `first` writes `auto` too and the first run was started with `--auto`, so `first` ran in bypass there; the
// resume without `--auto` reuses it from the store and opens no session for it, so the line names `second` alone
// (class 9). Mutations: print no bypass notice on resume, and the `--auto` rows fail; map a written `auto` without
// `--auto` to bypass, and the rows that write it without `--auto` fail; name a node when its `permissions` are read,
// before the reuse, and the last row names `first` as well.
for (const [auto, written, reused] of [
  [true, false, false],
  [false, false, false],
  [true, true, false],
  [false, true, false],
  [false, true, true],
] as const)
  test(`T2 orb flow resume${auto ? " --auto" : ""}: a waiting node${written ? " that writes auto" : ""} of a resumed run ${auto ? "runs in bypass" : "runs in default (oracle)"}${reused ? ", after an auto node the run reuses" : ""}`, async () => {
    await using t = await modeFlow()
    const feed = await t.server.feed()
    const file = await t.workflow([
      "name: resumed",
      "nodes:",
      "  - id: first",
      "    prompt: say ok",
      "    worktree: false",
      `    permissions: ${reused ? "auto" : "reject"}`,
      "  - id: wait",
      "    type: gate",
      "    needs: [first]",
      "    message: go on?",
      "  - id: second",
      "    needs: [wait]",
      "    prompt: write the marker",
      "    worktree: false",
      ...(written ? ["    permissions: auto"] : []),
    ])

    const paused = await t.flow([...(reused ? ["--auto"] : []), file])
    expect(paused.code).toBe(2)
    expect(t.creates().map((create) => create.mode)).toEqual([reused ? "bypass" : "default"])
    const id = /started (\S+)/.exec(paused.stderr)?.[1]
    expect(id).toBeDefined()
    expect((await t.orb(["flow", "approve"], [id!, "wait"])).code).toBe(0)
    const before = t.creates().length
    t.steps.push(t.write("marker.txt"))

    const resumed = await t.orb(["flow", "resume"], [...(auto ? ["--auto"] : []), id!])

    expect({ code: resumed.code, stderr: resumed.code === 0 ? "" : resumed.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t
      .creates()
      .slice(before)
      .filter((create) => create.status === 200)
    expect(made.map((create) => create.title?.endsWith(" · second"))).toEqual([true])
    const sessionID = made[0]!.id!
    expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: auto ? "bypass" : "default" })
    expect(await t.file("marker.txt")).toBe(auto)
    expect(heldNotices(paused.stderr)).toEqual([])
    expect(heldNotices(resumed.stderr)).toEqual(written && !auto ? [heldNotice("second")] : [])
    if (auto) {
      expect(made[0]).toMatchObject({ mode: "bypass", allowBypass: true })
      expect(t.replies()).toEqual([])
      expect(bypassNotices(resumed.stderr)).toHaveLength(1)
      await feed.close()
      return
    }
    expect(asks(feed, sessionID).length).toBeGreaterThan(0)
    expect(t.replies().map((reply) => reply.body)).toEqual([
      expect.objectContaining({ decision: "reject", message: expect.stringContaining("runs unattended") }),
    ])
    await feed.close()
  }, CLI_STALL_LIMIT)

// T4 (§2.1 "A refused bypass", §2a.1 steps 2 and 5, §5.0 rows 12 to 15, class 7 and 13): a refused bypass degrades or
// stops by its reason, as the table "When the server refuses bypass" in docs/flow.md says.
// - managed `disable_bypass_permissions`, a 403 `managed`: the node runs in default, its asks are rejected with the
//   managed feedback, the managed notice is printed once and the bypass notice never;
// - a 403 whose reason this build does not know (the server's 403 `managed` answered with a newer server's reason): the
//   same;
// - control, no policy: the node runs in bypass, its edit runs, and the bypass notice is printed once.
// Mutations: stop the run on an unknown reason, and its row fails; print the bypass notice for a node that policy kept
// out of bypass, and the managed rows fail.
const refusedRows = [
  { name: "managed disable_bypass_permissions", managed: true, reason: undefined },
  { name: "a reason this build does not know", managed: true, reason: "a-reason-from-a-newer-server" },
  { name: "control: no policy", managed: false, reason: undefined },
] as const
for (const row of refusedRows)
  test(`T4 orb flow run --auto: a refused bypass degrades or stops by reason: ${row.name}`, async () => {
    await using t = await modeFlow({
      managed: row.managed ? { disable_bypass_permissions: true } : undefined,
      reason: row.reason,
    })
    const feed = await t.server.feed()
    t.steps.push(t.write("marker.txt"))
    const file = await t.workflow(modeNodes.agent(false))

    const done = await t.flow(["--auto", file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const lines = done.stderr.split(/\r?\n/)
    expect(lines.filter((line) => line === MANAGED_NOTICE)).toHaveLength(row.managed ? 1 : 0)
    expect(bypassNotices(done.stderr)).toHaveLength(row.managed ? 0 : 1)
    const made = t.creates().filter((create) => create.status === 200)
    expect(made).toHaveLength(1)
    const sessionID = made[0]!.id!
    expect((await modeOf(t.server, sessionID)).body.data).toMatchObject({ mode: row.managed ? "default" : "bypass" })
    expect(await t.file("marker.txt")).toBe(!row.managed)
    if (!row.managed) {
      expect(t.replies()).toEqual([])
      await feed.close()
      return
    }
    expect(made[0]?.mode).toBe("default")
    expect(asks(feed, sessionID).length).toBeGreaterThan(0)
    const replies = t.replies().map((reply) => reply.body)
    expect(replies.length).toBeGreaterThan(0)
    expect(replies.every((reply) => reply?.decision === "reject")).toBe(true)
    expect(replies.map((reply) => String(reply?.message))).toEqual(replies.map(() => expect.stringMatching(/policy/)))
    await feed.close()
  }, CLI_STALL_LIMIT)

// T4, the root guard (§5.0 row 13, Q1, the coordinator's settlement of 4 Dec: a reason beside
// `config.effective.permissions.bypass`): a server that runs as root outside a sandbox (5c's injected probe) refuses
// bypass with 400 `environment`, and `orb flow run --auto` stops before its first node: no session is created at all,
// not even for the `reject` node that comes first and would run in default; stderr holds one line naming
// ORBIT_SANDBOXED=1, with no stack; the exit status is 1. `orb eval --auto --format json`, the flow and eval door with a
// JSON format, prints the typed error as JSON on stdout as well (class 13). Control: a root server that says it runs in
// a sandbox runs both nodes, the second in bypass. Mutations: learn the root guard only at the first `auto` node's create,
// and the `reject` node's session is created; treat `environment` as the policy row, and the run goes on in default.
const rootHost = (env: Record<string, string>): ModeHost => ({ platform: "linux", uid: 0, env })
const rootNodes = [
  "name: modes",
  "nodes:",
  "  - id: first",
  "    prompt: say ok",
  "    worktree: false",
  "    permissions: reject",
  "  - id: second",
  "    needs: [first]",
  "    prompt: write the marker",
  "    worktree: false",
]
// The root pre-check runs whenever a node would start in bypass (the coordinator decision of 11 Dec): `--auto` and a
// node that sets nothing, as above, or that writes `auto`. Mutation: key the stop on the run's default alone and ignore
// what the file lists, and the `reject` row below stops.
for (const written of [false, true])
  test(`T4 orb flow run --auto: the root guard stops the run before its first node${written ? ", for a node that writes auto" : ""}`, async () => {
    await using t = await modeFlow({ host: rootHost({}) })
    t.steps.push(t.write("marker.txt"))
    const file = await t.workflow([...rootNodes, ...(written ? ["    permissions: auto"] : [])])

    const done = await t.flow(["--auto", file])

    expect(t.creates()).toEqual([])
    expect(done.code).toBe(1)
    const lines = done.stderr.split(/\r?\n/)
    expect(lines.filter((line) => line.includes("ORBIT_SANDBOXED=1"))).toHaveLength(1)
    expect(lines.filter((line) => /^\s+at /.test(line))).toEqual([])
    expect(bypassNotices(done.stderr)).toEqual([])
    expect(await t.file("marker.txt")).toBe(false)
  }, CLI_STALL_LIMIT)

test("T4 orb eval --auto --format json: the root guard stops the eval with a typed JSON error", async () => {
  await using t = await modeFlow({ host: rootHost({}), user: listedModel })
  const suite = path.join(t.repo, "modes.json")
  await Bun.write(
    suite,
    JSON.stringify({ name: "modes-eval", models: ["ollama/tiny:1b"], tasks: [{ id: "task", prompt: "say ok" }] }),
  )

  const done = await t.orb(["eval"], ["--auto", "--format", "json", suite])

  expect(t.creates()).toEqual([])
  expect(done.code).toBe(1)
  const json = done.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line))
  expect(json).toEqual([
    expect.objectContaining({
      type: "error",
      error: expect.objectContaining({ type: "environment", message: expect.stringContaining("ORBIT_SANDBOXED=1") }),
    }),
  ])
  const lines = done.stderr.split(/\r?\n/)
  expect(lines.filter((line) => line.includes("ORBIT_SANDBOXED=1"))).toHaveLength(1)
  expect(lines.filter((line) => /^\s+at /.test(line))).toEqual([])
}, CLI_STALL_LIMIT)

// The other side of the coordinator decision of 11 Dec, on the same root server: a run in which no node would start in
// bypass is not stopped. With `--auto` and only `reject` nodes, both nodes run in default; without `--auto`, a node that
// writes `auto` runs in default too, and the run ends with the one line that names it. Mutations: stop on `--auto`
// alone, and the first row fails; stop on a written `auto` without `--auto`, and the second row fails.
for (const row of [
  { name: "--auto with only reject nodes runs every node in default", args: ["--auto"], last: "    permissions: reject" },
  { name: "a node that writes auto, without --auto, runs in default", args: [], last: "    permissions: auto" },
])
  test(`T4 orb flow run on a root server: ${row.name}`, async () => {
    await using t = await modeFlow({ host: rootHost({}) })
    t.steps.push(TestLLM.text("ok", "text-first-ok"), t.write("marker.txt"))
    const file = await t.workflow([...rootNodes, row.last])

    const done = await t.flow([...row.args, file])

    expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
    const made = t.creates().filter((create) => create.status === 200)
    expect(made.map((create) => create.mode)).toEqual(["default", "default"])
    expect(done.stderr).not.toContain("ORBIT_SANDBOXED=1")
    expect(bypassNotices(done.stderr)).toEqual([])
    expect(heldNotices(done.stderr)).toEqual(row.args.length === 0 ? [heldNotice("second")] : [])
    expect(await t.file("marker.txt")).toBe(false)
  }, CLI_STALL_LIMIT)

test("T4 control: a root server in a sandbox runs every node, the auto one in bypass", async () => {
  await using t = await modeFlow({ host: rootHost({ ORBIT_SANDBOXED: "1" }) })
  t.steps.push(TestLLM.text("ok", "text-first-ok"), t.write("marker.txt"))
  const file = await t.workflow(rootNodes)

  const done = await t.flow(["--auto", file])

  expect({ code: done.code, stderr: done.code === 0 ? "" : done.stderr }).toEqual({ code: 0, stderr: "" })
  const made = t.creates().filter((create) => create.status === 200)
  expect(made.map((create) => create.mode)).toEqual(["default", "bypass"])
  expect(await t.file("marker.txt")).toBe(true)
  expect(bypassNotices(done.stderr)).toHaveLength(1)
}, CLI_STALL_LIMIT)
