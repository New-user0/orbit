import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { OrbitClient } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { loadWorkflow, workflowApprovals } from "../src/load"
import { run } from "../src/runner"
import type { Workflow } from "../src/workflow"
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
 * The part of the server a run talks to. A session create that asks for bypass gets `refusal` when one is given, as the
 * client throws a declared error; `stream` replaces the event stream. Every prompt makes the agent's one action ask
 * permission at once (an ask that bypass keeps, in a bypass session), and the session ends once that ask is answered.
 * With `foreign`, each prompt first publishes an ask of that session too, one that is not the run's.
 */
function server(
  input: {
    readonly refusal?: Error
    readonly stream?: () => AsyncGenerator<unknown>
    readonly foreign?: string
  } = {},
) {
  const replies: Reply[] = []
  const creates: Array<{ readonly mode?: unknown; readonly allowBypass?: unknown }> = []
  const events: unknown[] = []
  const waiters: Array<() => void> = []
  let prompts = 0
  let wake = () => {}
  const client = {
    event: {
      subscribe:
        input.stream ??
        async function* (options: { signal: AbortSignal }) {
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
      async reply(reply: Reply) {
        replies.push(reply)
        waiters.splice(0).forEach((resolve) => resolve())
      },
    },
    session: {
      async create(body: { readonly permission_mode?: unknown; readonly allow_bypass?: unknown }) {
        creates.push({ mode: body.permission_mode, allowBypass: body.allow_bypass })
        if (body.permission_mode === "bypass" && input.refusal) throw input.refusal
        return { id: "ses_run" }
      },
      async get() {
        return {}
      },
      async prompt() {
        if (input.foreign)
          events.push({ type: "permission.asked", data: { id: `per_foreign_${prompts}`, sessionID: input.foreign } })
        events.push({ type: "permission.asked", data: { id: `per_${++prompts}`, sessionID: "ses_run" } })
        wake()
      },
      async wait() {
        while (replies.length < prompts) await new Promise<void>((resolve) => waiters.push(resolve))
      },
      async interrupt() {},
    },
    shell: { list: async () => ({ data: [] }) },
    message: {
      async list() {
        return { data: [{ id: "msg_1", type: "assistant", content: [{ type: "text", text: "done" }], tokens: {} }] }
      },
    },
  } as unknown as OrbitClient
  return { client, replies, creates }
}

// A refusal as the client throws it: an Error that carries the server's declared body.
const refusal = (tag: string, reason: string) =>
  Object.assign(new Error(`bypass refused: ${reason}`), { _tag: tag, mode: "bypass", reason })

// What an `auto` node gets for each answer the server gives to its bypass create (§2.8, classes 7 and 13). Bypass is
// granted: the node runs in it, and an ask that bypass keeps is rejected, never approved, with feedback that says the
// node skips prompts. Policy turns bypass off (403 `managed`): the node is created again without a mode, and its asks are
// rejected with feedback that names policy, not the unattended run. Any other refusal (403 `not_allowed`, the root guard's
// 400 `environment`, and a 400 whose reason reads `managed`) is not mapped here: the attempt fails with the server's
// reason, and no second create is sent. Mutations: answer `once` for an `auto` node, and the first row fails; stop on the
// 403 `managed`, or reject its asks with the unattended feedback, and the second row fails; create again after any
// refusal, and the last three rows fail; read the reason without the 403's tag, and the last row fails.
const cases = [
  {
    name: "the server starts it in bypass",
    creates: [{ mode: "bypass", allowBypass: true }],
    feedback: /skips permission prompts, and nobody is here/,
  },
  {
    name: "policy turns bypass off",
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    creates: [{ mode: "bypass", allowBypass: true }, {}],
    feedback: /organization's policy, so this node runs without skipping permission prompts and/,
  },
  {
    name: "the session was not given bypass",
    refusal: refusal("PermissionModeForbiddenError", "not_allowed"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: not_allowed",
  },
  {
    name: "the server runs as root outside a sandbox",
    refusal: refusal("PermissionModeUnavailableError", "environment"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: environment",
  },
  {
    name: "a refusal that is not the 403 names managed",
    refusal: refusal("PermissionModeUnavailableError", "managed"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: managed",
  },
]

for (const item of cases) {
  for (const where of ["the node", "the run's default"] as const) {
    test(`an auto request by ${where} when ${item.name}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const t = server({ refusal: item.refusal })
      const result = await run({
        client: t.client,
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
              retry: { maxAttempts: 1 },
              ...(where === "the node" ? { permissions: "auto" as const } : {}),
            }),
        },
      })

      expect(t.creates.map((create) => (create.mode === undefined ? {} : create))).toEqual(item.creates)
      // A create without the request leaves the mode to the server's configuration, so the feedback names no mode.
      expect(t.replies[0]?.message ?? "").not.toContain("default")
      if (item.failed !== undefined) {
        expect(result).toMatchObject({ status: "failed", error: expect.stringContaining(item.failed) })
        expect(t.replies).toEqual([])
        return
      }
      expect(result.status).toBe("succeeded")
      expect(t.replies).toEqual([
        { sessionID: "ses_run", requestID: "per_1", decision: "reject", message: expect.stringMatching(item.feedback) },
      ])
      expect(t.replies[0]?.message).not.toContain("runs unattended")
    })
  }
}

test("leaves a reject node as it was: no mode at create, and the unattended feedback", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server({ refusal: refusal("PermissionModeForbiddenError", "managed") })
  await run({
    client: t.client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
  })

  expect(t.creates).toEqual([{ mode: undefined, allowBypass: undefined }])
  expect(t.replies).toEqual([
    {
      sessionID: "ses_run",
      requestID: "per_1",
      decision: "reject",
      message: expect.stringContaining("runs unattended"),
    },
  ])
})

// A team member keeps on its later turns, which continue its session, what its first turn's create found: in bypass,
// each of its asks gets the bypass feedback; kept out of bypass by policy, each gets the policy feedback. Mutations: give
// a continued turn the member's own `auto` again, and the policy row's second reply fails; count a continued session as
// kept out by policy, and the bypass row's second reply fails.
const teamRows = [
  { name: "in bypass", creates: [{ mode: "bypass", allowBypass: true }], feedback: /nobody is here/ },
  {
    name: "kept out of bypass by policy",
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    creates: [
      { mode: "bypass", allowBypass: true },
      { mode: undefined, allowBypass: undefined },
    ],
    feedback: /organization's policy/,
  },
]
for (const row of teamRows)
  test(`a team member ${row.name} keeps its feedback on its later turns`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const t = server({ refusal: row.refusal })
    await run({
      client: t.client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: {
        name: "permissions",
        run: (ctx) =>
          ctx.team("crew", {
            goal: "go",
            worktree: false,
            maxRounds: 2,
            onError: "continue",
            members: { lead: { role: "lead", permissions: "auto" } },
          }),
      },
    })

    expect(t.creates).toEqual(row.creates)
    expect(t.replies.map((reply) => [reply.requestID, reply.decision, reply.message])).toEqual([
      ["per_1", "reject", expect.stringMatching(row.feedback)],
      ["per_2", "reject", expect.stringMatching(row.feedback)],
    ])
  })

// A resumed team run reuses a member's first turn from the run store and, in a trusted folder, continues the session it
// names, which keeps the policy that turn's create found: kept out of bypass by policy, the continued turn's ask gets the
// policy feedback, not the bypass feedback the member's `auto` would give (class 13). The policy comes from the store,
// a file the repository ships, so only one of the runner's own counts (class 5), and in a folder that is not trusted,
// where the member opens a new session, the session the store names gets no policy, so the run never answers its asks.
// Mutations: record no policy with the turn, or restore none on reuse, and the first row fails; accept any key of the
// feedback table (`in`), and the second row fails; restore it in a folder that is not trusted, and the third row fails.
const resumeRows = [
  {
    name: "gives the continued turn the policy its first turn found",
    trusted: true,
    feedback: /organization's policy/,
  },
  {
    name: "ignores a stored policy that is not one of the runner's",
    trusted: true,
    stored: { policy: "toString" },
    feedback: /nobody is here/,
  },
  {
    name: "in a folder that is not trusted gives the session the store names no policy",
    trusted: false,
    stored: { session: "ses_other" },
    foreign: "ses_other",
    feedback: /organization's policy/,
  },
]
for (const row of resumeRows)
  test(`a resumed team run ${row.name}`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const workflow = (maxRounds: number): Workflow => ({
      name: "permissions",
      run: (ctx) =>
        ctx.team("crew", {
          goal: "go",
          worktree: false,
          maxRounds,
          onError: "continue",
          members: { lead: { role: "lead", permissions: "auto" } },
        }),
    })
    const options = { directory, trusted: row.trusted, file: path.join(directory, "workflow.ts") }
    const managed = refusal("PermissionModeForbiddenError", "managed")
    const first = await run({ ...options, client: server({ refusal: managed }).client, workflow: workflow(1) })
    const database = new Database(path.join(directory, ".orbit", "runs.db"))
    for (const [key, value] of Object.entries(row.stored ?? {}))
      database
        .query("UPDATE event SET data = json_set(data, ?, ?) WHERE node = ? AND type = 'node.succeeded'")
        .run(`$.result.${key}`, value, "crew/lead#1")
    database.close()

    const t = server({ refusal: managed, foreign: row.foreign })
    await run({ ...options, client: t.client, workflow: workflow(2), resume: first.id })

    expect(t.replies.map((reply) => [reply.sessionID, reply.requestID, reply.decision, reply.message])).toEqual([
      ["ses_run", "per_1", "reject", expect.stringMatching(row.feedback)],
    ])
  })

// The run hears its nodes' asks only on a live stream, so a stream that stops before its first `server.connected`
// fails the run with one line that says so, before any node session is opened (class 7). Mutation: start the workflow
// without waiting for the stream, and the node's session is created and the run hangs on its ask, so the deadline fails.
const stopped = [
  { name: "ends", stream: async function* () {}, reason: "it ended" },
  {
    name: "fails",
    stream: async function* () {
      throw new Error("connection refused")
    },
    reason: "connection refused",
  },
]
for (const item of stopped)
  test(`a run whose event stream ${item.name} before it is live fails without opening a session`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const t = server({ stream: item.stream })
    const deadline = Promise.withResolvers<"late">()
    const timer = setTimeout(() => deadline.resolve("late"), 10_000)
    const running = run({
      client: t.client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
    })

    const result = await Promise.race([running, deadline.promise])
    clearTimeout(timer)

    expect(result).toMatchObject({
      status: "failed",
      error: `The server's event stream stopped before it was live (${item.reason}), so no node could be heard asking`,
    })
    expect(t.creates).toEqual([])
  }, 30_000)

// Every node that `workflowApprovals` lists for a YAML file is one whose session the runner asks to create in bypass, so
// each of them gets the policy feedback when policy turns bypass off. A node the list misses would run in bypass without
// the trust check (class 2; agents.test.ts compares the creates with the list).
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
  test(`asks bypass for ${row.id} of a YAML file, which workflowApprovals lists, and gives it the policy feedback`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const file = path.join(directory, "workflow.yaml")
    await Bun.write(file, row.file.join("\n") + "\n")
    expect((await workflowApprovals(file)).map((item) => item.id)).toEqual([row.id])

    const t = server({ refusal: refusal("PermissionModeForbiddenError", "managed") })
    await run({ client: t.client, trusted: true, directory, file, workflow: await loadWorkflow(file) })

    expect(t.creates[0]).toEqual({ mode: "bypass", allowBypass: true })
    expect(t.replies[0]).toMatchObject({ decision: "reject", message: expect.stringMatching(/organization's policy/) })
  })
}

/**
 * clients-ux-19-p2: a server whose event stream goes live late. The stream hears only what is published once it is live,
 * as the server's own does (it subscribes, then sends `server.connected`). It goes live when `connect` resolves: at once
 * when the node's prompt has published its ask, or after `fallback` ms for a runner that waits for the stream before it
 * opens a session. The session ends once the ask is answered. `order` records when the stream was opened and went live,
 * and when the session was created and asked.
 */
function lateStream(fallback: number) {
  const order: string[] = []
  const replies: Reply[] = []
  const live = new Set<(event: unknown) => void>()
  const connect = Promise.withResolvers<void>()
  const answered = Promise.withResolvers<void>()
  const client = {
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
      async reply(input: Reply) {
        replies.push(input)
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
// stream goes live only after the ask. The runner hears every ask of its sessions all the same, because it creates no
// node session before the stream's first `server.connected` (step 1 of §2a.4; with that in place no session of the run
// exists at connect, so it reads no pending list), and it rejects the ask with the unattended feedback, never with
// `once`. A run that misses the ask waits for its answer forever, so the run has a 10 s deadline, after which the test
// releases it and fails. Mutation: create the session before the stream is connected, and the deadline fails.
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
