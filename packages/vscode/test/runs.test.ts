import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { decide, decisionText, decodeNodes, decodeRuns, nodeItem, nodes, orb, runItem, runs } from "../src/runs"
import { standIn } from "./fixture/orb"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { VSCODE_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// `orb` from source behind a stand-in, which hands on the folder it was called from. `orb flow run` runs a workflow's
// code only in a trusted folder, so the stand-in trusts the test repository the way the CLI tests' environment does.
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-runs-"))
const executable = path.join(root, "orb")
await standIn(executable, root, { ORBIT_TRUST_PROJECT: "1" })
const repository = path.join(root, "repo")

afterAll(async () => {
  // The readers below ask the background service whether the folder is trusted, which starts one under this HOME.
  await orb(executable, root, ["service", "stop"]).catch(() => undefined)
  await removeTree(root)
})

test("lists runs and their nodes, and approves a waiting gate", async () => {
  await fs.mkdir(repository, { recursive: true })
  await Bun.write(
    path.join(repository, "gate.ts"),
    `export default {
  name: "gated",
  async run(ctx) {
    const decision = await ctx.gate("ship", { message: "Ship it?" })
    return decision
  },
}
`,
  )
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
  ])
    await Bun.spawn(["git", ...args], { cwd: repository, stdout: "ignore", stderr: "ignore" }).exited
  await orb(executable, repository, ["flow", "run", "--standalone", "gate.ts"], 120_000).catch(() => undefined)
  // The Runs view reads the run store through `orb flow`, whose readers open it only in a folder the background service
  // trusts (trust-first), and that service trusts no folder on its own. A person who ran a workflow here has trusted the
  // folder; `orb trust` does that here.
  await orb(executable, repository, ["trust"])

  const listed = await runs(executable, repository)

  expect(listed).toHaveLength(1)
  expect(runItem(listed[0])).toMatchObject({ label: "gated", icon: "question", context: "run-waiting" })
  const waiting = await nodes(executable, repository, listed[0].id)
  expect(waiting.map(nodeItem)).toEqual([
    {
      label: "ship",
      description: "waiting for a decision",
      tooltip: "ship\n\nShip it?",
      icon: "question",
      context: "gate",
    },
  ])

  await decide(executable, repository, { run: listed[0].id, gate: "ship", approve: true, note: "go" })

  expect((await nodes(executable, repository, listed[0].id)).map((node) => [node.id, node.status])).toEqual([
    ["ship", "succeeded"],
  ])
  await expect(decide(executable, repository, { run: listed[0].id, gate: "ship", approve: true })).rejects.toThrow(
    "ship is not waiting for a decision",
  )
}, VSCODE_STALL_LIMIT)

// Class 13: the Runs view runs `orb flow`, under `--format json` where it reads the output, and shows what the command
// said on stderr when it fails. So a run store that links to a network share, which the CLI refuses before it contacts
// the share, reaches each call the view makes as the CLI's one line, with no colour in it. Making the link needs the
// right to make one (Developer Mode or an elevated shell), which CI's Windows runner has. Mutation: the CLI writing that
// line only for the text format, as it did before; the view then shows `Command failed: ...` for the JSON calls.
test.skipIf(process.platform !== "win32")(
  "a run store on a network share reaches each Runs view call as the CLI's one line that says why",
  async () => {
    const contacts: string[] = []
    const share = net.createServer((socket) => {
      contacts.push(`${socket.remoteAddress}`)
      socket.destroy()
    })
    await new Promise<void>((resolve) => share.listen(0, "127.0.0.1", resolve))
    const port = (share.address() as net.AddressInfo).port
    const project = path.join(root, "shared-store")
    await fs.mkdir(project, { recursive: true })
    // `orb flow clean` works only in a git repository.
    await Bun.spawn(["git", "init", "-q", project], { stdout: "ignore", stderr: "ignore" }).exited
    // Trusted before its store is linked, as a person trusts a folder before they run workflows in it.
    await orb(executable, project, ["trust"])
    const linked = await fs
      .symlink(`\\\\127.0.0.1@${port}\\DavWWWRoot\\store`, path.join(project, ".orbit"), "dir")
      .then(
        () => true,
        () => false,
      )
    if (!linked) return
    const run = "run_20260101000012_0a1b2c"
    const calls = [
      ["runs", () => runs(executable, project)],
      ["nodes", () => nodes(executable, project, run)],
      ["decide", () => decide(executable, project, { run, gate: "ship", approve: true })],
      ["clean", () => orb(executable, project, ["flow", "clean"])],
    ] as const
    for (const [call, made] of calls) {
      const said = await made().then(
        () => "",
        (error: Error) => error.message,
      )
      expect({ call, said }).toEqual({ call, said: expect.stringContaining("network share") })
      expect({ call, said }).toEqual({ call, said: expect.stringContaining(path.join(project, ".orbit", "runs.db")) })
      expect({ call, lines: said.split(/\r?\n/).length, escape: said.includes("\u001b") }).toEqual({
        call,
        lines: 1,
        escape: false,
      })
    }
    expect(contacts).toEqual([])
    await new Promise<void>((resolve) => share.close(() => resolve()))
  },
  VSCODE_STALL_LIMIT,
)

test("writes out control characters that a run store holds, in labels and tooltips", () => {
  const hostile = "a\u202Eb\u001b[2Jc"
  const run = runItem({ id: hostile, workflow: hostile, status: "failed", updated: 0 })
  const node = nodeItem({
    id: hostile,
    status: "failed",
    attempts: 1,
    message: hostile,
    error: { message: hostile },
    started: 0,
  })
  const lying = runItem({ id: "a", workflow: "w", status: hostile as "failed", updated: 0 })
  const words = decisionText(true, hostile, hostile)
  for (const text of [
    run.label,
    run.tooltip,
    node.label,
    node.tooltip,
    lying.description,
    lying.tooltip,
    words.title,
    words.failure,
    words.done,
    decisionText(false, hostile, hostile).title,
  ]) {
    expect(text).not.toContain("\u202E")
    expect(text).not.toContain("\u001b")
  }
})

test("decodes a run store's JSON once: strings and finite numbers are kept, anything else costs only itself", () => {
  const hostile = "a\u202Eb\u001b[2Jc"
  const items = decodeNodes({
    nodes: [
      {
        id: "odd",
        status: "succeeded",
        attempts: 1,
        started: 0,
        ended: 1,
        result: { usage: { input: hostile, output: 2, cost: hostile } },
      },
      {
        id: "loud",
        status: "succeeded",
        attempts: 1,
        started: 0,
        result: { usage: { input: 1, output: 2, cost: { a: 1 } } },
      },
      { id: 7, status: "failed" },
      null,
      { id: "plain", status: hostile, attempts: hostile, started: hostile, error: { message: 7 }, message: 3 },
    ],
  }).map(nodeItem)

  expect(items.map((item) => item.label)).toEqual(["odd", "loud", "plain"])
  expect(items[0].description).toBe("2 tokens \u00B7 0s")
  expect(items[1].description).toBe("3 tokens")
  expect(items[2]).toMatchObject({ icon: "error", tooltip: "plain" })
  for (const item of items)
    for (const text of [item.label, item.description, item.tooltip]) expect(text).not.toMatch(/[\u202E\u001b]/)
  expect(decodeNodes("nope")).toEqual([])
  expect(decodeRuns([{ id: "r", workflow: hostile, status: hostile, updated: "x" }, "x", { id: 1 }])).toEqual([
    { id: "r", workflow: hostile, status: "failed", updated: 0 },
  ])
})
