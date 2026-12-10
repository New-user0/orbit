import { afterAll, expect, test } from "bun:test"
import type { OrbitClient } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { loadWorkflow, workflowApprovals } from "../src/load"
import { run } from "../src/runner"
import { removeTree } from "../../core/test/fixture/remove-tree"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-permissions-"))

afterAll(() => removeTree(root))

type Reply = {
  readonly sessionID?: string
  readonly requestID?: string
  readonly decision: string
  readonly message?: string
}

/**
 * The part of the server a run talks to. `effective` is what `config.effective` answers; the agent's one action asks
 * permission as soon as its prompt is sent, and the session ends once that ask has been answered.
 */
function server(effective: () => Promise<unknown>) {
  const replies: Reply[] = []
  const events: unknown[] = []
  let wake = () => {}
  let answered = () => {}
  const answer = new Promise<void>((resolve) => (answered = resolve))
  const client = {
    config: { effective },
    event: {
      async *subscribe(options: { signal: AbortSignal }) {
        options.signal.addEventListener("abort", () => wake())
        // The stream opens as the server's does.
        yield { type: "server.connected", data: {} }
        while (!options.signal.aborted) {
          const next = events.shift()
          if (next) yield next
          else await new Promise<void>((resolve) => (wake = resolve))
        }
      },
    },
    permission: {
      async reply(input: Reply) {
        replies.push(input)
        answered()
      },
    },
    session: {
      async create() {
        return { id: "ses_run" }
      },
      async get() {
        return {}
      },
      async prompt() {
        events.push({ type: "permission.asked", data: { id: "per_1", sessionID: "ses_run" } })
        wake()
      },
      wait: () => answer,
      async interrupt() {},
    },
    shell: { list: async () => ({ data: [] }) },
    message: {
      async list() {
        return { data: [{ id: "msg_1", type: "assistant", content: [{ type: "text", text: "done" }], tokens: {} }] }
      },
    },
  } as unknown as OrbitClient
  return { client, replies }
}

// What an `auto` node's agent is told for each answer the server can give (class 13), as the CLI keeps them apart. Only the
// server's no names causes, and all of them, since it covers its root guard and a `permission.mode` statement of any
// scope as well as the managed keys. A server that does not report it, or cannot be asked, is not said to refuse.
// Mutations: read a missing answer or a failed read as the refusal, and the last two rows fail; blame the organization's
// managed settings for the refusal, and its row fails; approve on anything but a yes, and every rejecting row fails.
const cases = [
  { name: "the server leaves bypass open", effective: async () => ({ permissions: { bypass: true } }) },
  {
    name: "the server turns bypass off",
    effective: async () => ({ permissions: { bypass: false } }),
    rejected:
      "Skipping permission prompts is not available on this server (its settings or its organization's policy turn it off, or it runs as root without ORBIT_SANDBOXED=1), so this request was rejected.",
  },
  {
    name: "the server does not report it",
    effective: async () => ({}),
    rejected:
      "This run cannot confirm that the server allows skipping permission prompts (the server does not report it), so this request was rejected.",
  },
  {
    name: "the server cannot be asked",
    effective: () => Promise.reject(new Error("offline")),
    rejected:
      "This run cannot confirm that the server allows skipping permission prompts (it could not be asked), so this request was rejected.",
  },
]

for (const item of cases) {
  for (const where of ["the node", "the run's default"] as const) {
    test(`answers an auto request by ${where} when ${item.name}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const { client, replies } = server(item.effective)
      const result = await run({
        client,
        directory,
        trusted: true,
        file: path.join(directory, "workflow.ts"),
        ...(where === "the run's default" ? { permissions: "auto" as const } : {}),
        workflow: {
          name: "permissions",
          run: (ctx) =>
            ctx.agent("work", {
              prompt: "go",
              worktree: false,
              ...(where === "the node" ? { permissions: "auto" as const } : {}),
            }),
        },
      })

      expect(result.status).toBe("succeeded")
      expect(replies).toEqual([
        {
          sessionID: "ses_run",
          requestID: "per_1",
          ...(item.rejected === undefined ? { decision: "once" } : { decision: "reject", message: item.rejected }),
        },
      ])
    })
  }
}

test("leaves a reject node as it was, with the unattended feedback and not the refused-bypass one", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const { client, replies } = server(async () => ({ permissions: { bypass: false } }))
  await run({
    client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
  })

  expect(replies[0]).toMatchObject({ decision: "reject" })
  expect(replies[0]?.message).toContain("runs unattended")
  expect(replies[0]?.message).not.toContain("not available on this server")
})

// Every node that `workflowApprovals` lists for a YAML file is one that the runner answers with `auto`, so each of them
// must get the refused-bypass rejection when bypass is off. A node the list misses would be approved without the check.
const yamlRows = [
  {
    id: "work",
    file: ["name: w", "nodes:", "  - id: work", "    prompt: go", "    worktree: false", "    permissions: auto"],
  },
  {
    id: "work",
    file: [
      "name: w",
      "nodes:",
      "  - id: work",
      "    type: verify",
      "    prompt: go",
      "    worktree: false",
      "    permissions: auto",
      "    checks: []",
    ],
  },
  {
    id: "crew/lead",
    file: [
      "name: w",
      "nodes:",
      "  - id: crew",
      "    type: team",
      "    goal: go",
      "    worktree: false",
      "    maxRounds: 1",
      "    members:",
      "      lead:",
      "        permissions: auto",
    ],
  },
]

for (const row of yamlRows) {
  test(`gives ${row.id} of a YAML file the refused-bypass rejection when workflowApprovals lists it`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const file = path.join(directory, "workflow.yaml")
    await Bun.write(file, row.file.join("\n") + "\n")
    expect((await workflowApprovals(file)).map((item) => item.id)).toEqual([row.id])

    const { client, replies } = server(async () => ({ permissions: { bypass: false } }))
    await run({ client, trusted: true, directory, file, workflow: await loadWorkflow(file) })

    expect(replies[0]).toMatchObject({ decision: "reject" })
    expect(replies[0]?.message).toContain("not available on this server")
  })
}

/**
 * clients-ux-19-p2: a server whose event stream goes live late. The stream hears only what is published once it is live,
 * as the server's own does (it subscribes, then sends `server.connected`). It goes live when `connect` resolves: at once
 * when the node's prompt has published its ask, or after `fallback` ms for a runner that waits for the stream before it
 * opens a session. The ask stays in the pending list (`permission.request.list`) until it is answered, and the session
 * ends once it is. `order` records when the stream was opened, went live and was listed, and when the session was
 * created and asked.
 */
function lateStream(fallback: number) {
  const order: string[] = []
  const replies: Reply[] = []
  const pending: Array<{ readonly id: string; readonly sessionID: string }> = []
  const live = new Set<(event: unknown) => void>()
  const connect = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const client = {
    config: { effective: async () => ({ permissions: { bypass: true } }) },
    event: {
      async *subscribe(options: { signal: AbortSignal }) {
        order.push("subscribe")
        const timer = setTimeout(() => connect.resolve(), fallback)
        await connect.promise
        clearTimeout(timer)
        const queue: unknown[] = []
        let wake = () => {}
        const deliver = (event: unknown) => {
          queue.push(event)
          wake()
        }
        live.add(deliver)
        options.signal.addEventListener("abort", () => wake())
        order.push("connected")
        yield { type: "server.connected", data: {} }
        try {
          while (!options.signal.aborted) {
            const next = queue.shift()
            if (next) yield next
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        } finally {
          live.delete(deliver)
        }
      },
    },
    permission: {
      request: {
        async list() {
          order.push("list")
          return { data: [...pending] }
        },
      },
      async reply(input: Reply) {
        replies.push(input)
        const index = pending.findIndex((item) => item.id === input.requestID)
        if (index >= 0) pending.splice(index, 1)
        answered.resolve()
      },
    },
    session: {
      async create() {
        order.push("create")
        return { id: "ses_run" }
      },
      async get() {
        return {}
      },
      async prompt() {
        // The agent's one action asks at once, before the prompt call returns, and only a live stream hears it.
        const ask = { id: "per_1", sessionID: "ses_run" }
        pending.push(ask)
        order.push("asked")
        live.forEach((deliver) => deliver({ type: "permission.asked", data: ask }))
        connect.resolve()
      },
      wait: () => answered.promise,
      async interrupt() {},
    },
    shell: { list: async () => ({ data: [] }) },
    message: {
      async list() {
        return { data: [{ id: "msg_1", type: "assistant", content: [{ type: "text", text: "done" }], tokens: {} }] }
      },
    },
  } as unknown as OrbitClient
  return { client, order, replies, release: () => (connect.resolve(), answered.resolve()) }
}

// clients-ux-19-p2, P2-T2 (§5.0 row 24, §2a.4, class 7), forced timing: the risky moment is an ask published before the
// run's event stream is live, which a runner that opens the node's session at once meets every time here, since the
// stream goes live only after the ask. The runner hears every ask of its sessions all the same: it waits for the
// stream's first `server.connected` before it creates a node session, lists the pending asks once it is connected, and
// rejects the ask with the unattended feedback, never with `once`. A run that misses the ask waits for its answer
// forever, so the run has a 10 s deadline, after which the test releases it and fails. Mutation: create the session
// before the stream is connected (and read no pending list), and the deadline fails.
test("an ask published before the subscription is live is still answered", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const server = lateStream(1_000)
  const deadline = Promise.withResolvers<"late">()
  const timer = setTimeout(() => deadline.resolve("late"), 10_000)
  const running = run({
    client: server.client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
  })

  const outcome = await Promise.race([running.then((result) => result.status), deadline.promise])
  clearTimeout(timer)
  if (outcome === "late") {
    server.release()
    await running
  }

  expect(outcome).toBe("succeeded")
  expect(server.replies).toEqual([
    {
      sessionID: "ses_run",
      requestID: "per_1",
      decision: "reject",
      message: expect.stringContaining("runs unattended"),
    },
  ])
  // No node session is opened before the stream is live (§2.8, step 1 of §2a.4).
  expect(server.order.indexOf("connected")).toBeGreaterThanOrEqual(0)
  expect(server.order.indexOf("connected")).toBeLessThan(server.order.indexOf("create"))
}, 30_000)
