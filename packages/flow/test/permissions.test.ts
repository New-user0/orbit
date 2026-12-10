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
 * With `foreign`, each prompt first publishes an ask of that session too, one that is not the run's. `pending` holds, by
 * session, asks that were made before the stream went live, as a run that was killed leaves them: the stream never
 * sends them, the session's pending list holds each until it is answered, and the run's session ends only once its own
 * are answered too.
 */
function server(
  input: {
    readonly refusal?: Error
    readonly stream?: () => AsyncGenerator<unknown>
    readonly foreign?: string
    readonly pending?: Readonly<Record<string, ReadonlyArray<string>>>
    readonly listError?: { readonly error: Error; readonly at: "once" | "later" }
  } = {},
) {
  const replies: Reply[] = []
  const creates: Array<{ readonly mode?: unknown; readonly allowBypass?: unknown }> = []
  const events: unknown[] = []
  const waiters: Array<() => void> = []
  let prompts = 0
  let released = false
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
      // A list that fails `once` throws before it returns a promise, as a client without the method does.
      list(request: { readonly sessionID: string }) {
        if (input.listError?.at === "once") throw input.listError.error
        if (input.listError) return Promise.reject(input.listError.error)
        return Promise.resolve(
          (input.pending?.[request.sessionID] ?? [])
            .filter((id) => !answered(id))
            .map((id) => ({ id, sessionID: request.sessionID })),
        )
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
        const blocked = () =>
          replies.filter((reply) => /^per_\d+$/.test(reply.requestID ?? "")).length < prompts ||
          (input.pending?.ses_run ?? []).some((id) => !answered(id))
        while (blocked() && !released) await new Promise<void>((resolve) => waiters.push(resolve))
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
  // Ends a session that still waits for an answer, so a test whose run missed an ask can fail instead of hanging.
  const release = () => {
    released = true
    waiters.splice(0).forEach((resolve) => resolve())
  }
  return { client, replies, creates, release }

  function answered(id: string) {
    return replies.some((reply) => reply.requestID === id)
  }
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
// kept out by policy, and the bypass row's second reply fails. Each row runs with `auto` set on the member and, as
// `--auto` sets it, as the run's default for a member that sets nothing. Mutation: take a member's policy without the
// run's default, and the default rows create no bypass session.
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
  for (const where of ["the member", "the run's default"] as const)
    test(`a team member ${row.name} keeps its feedback on its later turns when auto comes from ${where}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const t = server({ refusal: row.refusal })
      await run({
        client: t.client,
        directory,
        trusted: true,
        file: path.join(directory, "workflow.ts"),
        ...(where === "the run's default" ? { permissions: "auto" as const } : {}),
        workflow: {
          name: "permissions",
          run: (ctx) =>
            ctx.team("crew", {
              goal: "go",
              worktree: false,
              maxRounds: 2,
              onError: "continue",
              members: {
                lead: where === "the member" ? { role: "lead", permissions: "auto" } : { role: "lead" },
              },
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

// clients-ux-19-p2, §2a.4 step 2 (class 7), forced timing: a run that was killed while a team member's ask was pending
// leaves that ask on the member's session, made before the resumed run's stream existed, so the stream never sends it.
// The resumed run reuses the member's first turn and continues its session, which stays blocked on the old ask, so a
// run that does not read the session's pending asks waits for the continued turn forever; the run has a 10 s deadline,
// after which the test releases the session and fails. The run rejects the old ask with the feedback of the policy the
// member's first turn found, for each policy, and a control with no pending ask gets only the continued turn's own ask
// rejected. Mutations: skip the read, and the three policy rows miss their deadline; reject by the member's own option
// instead of the policy its first turn found, and the managed row fails.
const pendingRows = [
  { name: "a reject member", permissions: "reject" as const, pending: ["old_1"], feedback: /runs unattended/ },
  { name: "an auto member in bypass", permissions: "auto" as const, pending: ["old_1"], feedback: /nobody is here/ },
  {
    name: "an auto member kept out of bypass by policy",
    permissions: "auto" as const,
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    pending: ["old_1"],
    feedback: /organization's policy/,
  },
  { name: "a member with no pending ask", permissions: "auto" as const, pending: [], feedback: /nobody is here/ },
]
for (const row of pendingRows)
  test(`a resumed team run rejects what its killed run left pending for ${row.name}`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const options = { directory, trusted: true, file: path.join(directory, "workflow.ts") }
    const first = await run({
      ...options,
      client: server({ refusal: row.refusal }).client,
      workflow: crew(1, row.permissions),
    })

    const t = server({ refusal: row.refusal, pending: { ses_run: row.pending } })
    const outcome = await deadline(
      run({ ...options, client: t.client, workflow: crew(2, row.permissions), resume: first.id }),
      t,
    )

    expect(outcome).not.toBe("late")
    expect(t.replies.map((reply) => [reply.sessionID, reply.requestID, reply.decision, reply.message])).toEqual([
      ...row.pending.map((id) => ["ses_run", id, "reject", expect.stringMatching(row.feedback)]),
      ["ses_run", "per_1", "reject", expect.stringMatching(row.feedback)],
    ])
  }, 30_000)

// In a folder that is not trusted the session the store names, which may be any session, is not continued, so its
// pending asks are left alone (class 5). Mutation: read them in a folder that is not trusted, and `old_1` is rejected.
test("a resumed team run in a folder that is not trusted leaves the pending asks of the session the store names", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: false, file: path.join(directory, "workflow.ts") }
  const first = await run({ ...options, client: server().client, workflow: crew(1, "auto") })
  const database = new Database(path.join(directory, ".orbit", "runs.db"))
  database
    .query("UPDATE event SET data = json_set(data, '$.result.session', ?) WHERE node = ? AND type = 'node.succeeded'")
    .run("ses_other", "crew/lead#1")
  database.close()

  const t = server({ pending: { ses_other: ["old_1"] } })
  const outcome = await deadline(run({ ...options, client: t.client, workflow: crew(2, "auto"), resume: first.id }), t)

  expect(outcome).not.toBe("late")
  expect(t.replies.map((reply) => [reply.sessionID, reply.requestID])).toEqual([["ses_run", "per_1"]])
}, 30_000)

// A read that fails, whether its promise rejects or the call throws before it returns one, costs only those asks, with
// one log line (class 7). Mutations: let a rejection through, and both rows fail; catch only a rejection, and the
// `once` row fails.
for (const at of ["later", "once"] as const)
  test(`a resumed team run whose pending list fails ${at} says so in one line and goes on`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const options = { directory, trusted: true, file: path.join(directory, "workflow.ts") }
    const first = await run({ ...options, client: server().client, workflow: crew(1, "auto") })
    const lines: string[] = []

    const t = server({ listError: { error: new Error("list refused"), at } })
    const outcome = await deadline(
      run({
        ...options,
        client: t.client,
        workflow: crew(2, "auto"),
        resume: first.id,
        log: (line) => lines.push(line),
      }),
      t,
    )

    expect(outcome).not.toBe("late")
    expect(lines.filter((line) => line.includes("pending asks"))).toEqual([
      "! the pending asks of ses_run could not be read: list refused",
    ])
    expect(t.replies.map((reply) => reply.requestID)).toEqual(["per_1"])
  }, 30_000)

// A node's `permissions` can be a template, filled when the node starts, or any value at all, and one that is neither
// `reject` nor `auto` fails the run with one line naming the node and the value before the node opens a session. Kept,
// an empty one left every ask of the node unanswered, and a word the feedback table does not hold (`Auto`, or a key of
// its prototype) rejected the ask with no feedback (class 7). Each row runs a YAML file through `loadWorkflow`, with
// the value as the run's input, for an agent node and for a team member. Mutation: take the value as it is, and each
// row's node opens a session, so its error and its creates fail.
const malformedRows = [
  { name: "empty after templating", value: "", shown: '""' },
  { name: "an unknown word", value: "Auto", shown: '"Auto"' },
  { name: "a key of the object prototype", value: "constructor", shown: '"constructor"' },
  {
    name: "an object, filled in as JSON",
    value: { mode: "auto" },
    shown: JSON.stringify(JSON.stringify({ mode: "auto" })),
  },
]
const malformedNodes = [
  {
    id: "work",
    file: [
      "name: w",
      "nodes:",
      "  - id: work",
      "    prompt: go",
      "    worktree: false",
      '    permissions: "{{input.mode}}"',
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
      '        permissions: "{{input.mode}}"',
    ],
  },
]
for (const node of malformedNodes)
  for (const row of malformedRows)
    test(`a permissions value ${row.name} fails ${node.id} before it opens a session`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const file = path.join(directory, "workflow.yaml")
      await Bun.write(file, node.file.join("\n") + "\n")
      const t = server()

      const outcome = await deadline(
        run({
          client: t.client,
          trusted: true,
          directory,
          file,
          input: { mode: row.value },
          workflow: await loadWorkflow(file),
        }),
        t,
      )

      expect(outcome).toMatchObject({
        status: "failed",
        error: `${node.id}: permissions must be "reject" or "auto", not ${row.shown}`,
      })
      expect(t.creates).toEqual([])
    }, 30_000)

// A value that is not a string, which a workflow written in TypeScript can pass, fails the same way.
test("a permissions value that is not a string fails the node before it opens a session", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server()

  const outcome = await deadline(
    run({
      client: t.client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: {
        name: "permissions",
        run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false, permissions: 1 as unknown as "auto" }),
      },
    }),
    t,
  )

  expect(outcome).toMatchObject({ status: "failed", error: 'work: permissions must be "reject" or "auto", not 1' })
  expect(t.creates).toEqual([])
}, 30_000)

// The control: a template that fills to a policy runs the node with it.
for (const node of malformedNodes)
  test(`a permissions template that fills to a policy runs ${node.id} with it`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const file = path.join(directory, "workflow.yaml")
    await Bun.write(file, node.file.join("\n") + "\n")
    const t = server()

    await deadline(
      run({
        client: t.client,
        trusted: true,
        directory,
        file,
        input: { mode: "auto" },
        workflow: await loadWorkflow(file),
      }),
      t,
    )

    expect(t.creates[0]).toEqual({ mode: "bypass", allowBypass: true })
    expect(t.replies[0]?.message).toMatch(/nobody is here/)
  }, 30_000)

function crew(maxRounds: number, permissions: "reject" | "auto"): Workflow {
  return {
    name: "permissions",
    run: (ctx) =>
      ctx.team("crew", {
        goal: "go",
        worktree: false,
        maxRounds,
        onError: "continue",
        members: { lead: { role: "lead", permissions } },
      }),
  }
}

// The run's result, or `late` after 10 s, once the session the run still waits on has been released.
async function deadline<T>(running: Promise<T>, t: { readonly release: () => void }) {
  const late = Promise.withResolvers<"late">()
  const timer = setTimeout(() => late.resolve("late"), 10_000)
  const outcome = await Promise.race([running, late.promise])
  clearTimeout(timer)
  if (outcome !== "late") return outcome
  t.release()
  await running
  return outcome
}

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

// A replay answers every node from the recording and opens no session, so it neither opens the event stream nor waits
// for it to go live, even when it is given a client. Mutation: open the stream on a replay as well, and the stream here,
// which ends before it is live, fails the replay.
test("a replay opens no event stream", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts") }
  const workflow: Workflow = {
    name: "permissions",
    run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }),
  }
  const first = await run({ ...options, client: server().client, workflow })
  const opened: string[] = []

  const result = await run({
    ...options,
    client: server({
      stream: async function* () {
        opened.push("stream")
      },
    }).client,
    workflow,
    replay: first.id,
  })

  expect({ status: result.status, opened }).toEqual({ status: "succeeded", opened: [] })
})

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
// node session before the stream's first `server.connected` (step 1 of §2a.4; a session that a resumed run continues
// exists before then, and the rows above pin the pending list it reads for one), and it rejects the ask with the unattended feedback, never with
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
