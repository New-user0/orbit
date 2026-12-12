import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import type { OrbitClient } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { evaluate } from "../src/eval"
import { loadWorkflow, workflowApprovals, workflowBypass } from "../src/load"
import { EnvironmentStop, run } from "../src/runner"
import { Store } from "../src/store"
import type { Context, Workflow } from "../src/workflow"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { FLOW_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-permissions-"))

afterAll(() => removeTree(root))

// The run's default as `--auto` sets it. A node starts in bypass only in such a run (the coordinator decision of 11 Dec).
const AUTO = "auto" as const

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
 * sends them, the pending list of the folder (`permission.request.list`, every session's) holds each until it is
 * answered, and the run's session ends only once those of it and of its subagents are answered too. `parents` gives a
 * session its `parentID`, and `mode` its permission mode, as `session.get` reads them; every session runs in the folder
 * `LOCATION`. With `drop`, the stream ends as the first prompt asks, so that ask reaches only the pending list, and the
 * next stream the run opens goes live as the first did. With `askWhileRead`, the first `session.get` makes an ask of
 * that id for the session it reads, on the stream and in the pending list, and answers only once the run has replied
 * to that ask or has read a session again.
 */
function server(
  input: {
    readonly refusal?: Error
    readonly stream?: () => AsyncGenerator<unknown>
    readonly foreign?: string
    readonly pending?: Readonly<Record<string, ReadonlyArray<string>>>
    readonly parents?: Readonly<Record<string, string>>
    readonly mode?: string
    readonly listError?: { readonly error: Error; readonly at: "once" | "later" }
    readonly getError?: Error
    readonly drop?: boolean
    readonly askWhileRead?: string
  } = {},
) {
  const replies: Reply[] = []
  const creates: Array<{ readonly mode?: unknown; readonly allowBypass?: unknown }> = []
  const swept: string[] = []
  const events: unknown[] = []
  const waiters: Array<() => void> = []
  const readers: Array<() => void> = []
  const asked = Object.entries(input.pending ?? {}).flatMap(([sessionID, ids]) => ids.map((id) => ({ id, sessionID })))
  let prompts = 0
  let reads = 0
  let released = false
  let dropping = false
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
            if (dropping) {
              dropping = false
              return
            }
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
        readers.splice(0).forEach((resolve) => resolve())
      },
      request: {
        // A list that fails `once` throws before it returns a promise, as a client without the method does.
        list(request: { readonly location: { readonly directory: string } }) {
          if (input.listError?.at === "once") throw input.listError.error
          if (input.listError) return Promise.reject(input.listError.error)
          swept.push(request.location.directory)
          return Promise.resolve({ data: asked.filter((ask) => !answered(ask.id)) })
        },
      },
    },
    session: {
      async create(body: { readonly permission_mode?: unknown; readonly allow_bypass?: unknown }) {
        creates.push({ mode: body.permission_mode, allowBypass: body.allow_bypass })
        if (body.permission_mode === "bypass" && input.refusal) throw input.refusal
        return { id: "ses_run" }
      },
      async get(request: { readonly sessionID: string }) {
        reads++
        readers.splice(0).forEach((resolve) => resolve())
        if (input.askWhileRead && reads === 1) {
          const ask = { id: input.askWhileRead, sessionID: request.sessionID }
          asked.push(ask)
          events.push({ type: "permission.asked", data: ask })
          wake()
          while (!answered(ask.id) && reads === 1 && !released)
            await new Promise<void>((resolve) => readers.push(resolve))
        }
        if (input.getError) throw input.getError
        return {
          id: request.sessionID,
          parentID: input.parents?.[request.sessionID],
          permissionMode: input.mode,
          location: { directory: LOCATION },
        }
      },
      async prompt() {
        if (input.foreign)
          events.push({ type: "permission.asked", data: { id: `per_foreign_${prompts}`, sessionID: input.foreign } })
        const ask = { id: `per_${++prompts}`, sessionID: "ses_run" }
        if (input.drop && prompts === 1) {
          asked.push(ask)
          dropping = true
        } else events.push({ type: "permission.asked", data: ask })
        wake()
      },
      async wait() {
        const blocked = () =>
          replies.filter((reply) => /^per_\d+$/.test(reply.requestID ?? "")).length < prompts ||
          asked.some((ask) => owned(ask.sessionID) && !answered(ask.id))
        while (blocked() && !released) await new Promise<void>((resolve) => waiters.push(resolve))
      },
      async interrupt() {},
    },
    shell: { list: async () => ({ data: [] }) },
    // The one model an eval of these tests names.
    model: { list: async () => ({ data: [{ providerID: "ollama", id: "a" }] }) },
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
    readers.splice(0).forEach((resolve) => resolve())
  }
  return { client, replies, creates, swept, release }

  function answered(id: string) {
    return replies.some((reply) => reply.requestID === id)
  }

  // The run's session waits on its own asks and on those of its subagents, at any depth.
  function owned(session: string | undefined): boolean {
    if (session === undefined) return false
    return session === "ses_run" || owned(input.parents?.[session])
  }
}

// The folder every session of `server` runs in, as `session.get` reports it.
const LOCATION = "session-location"

// A refusal as the client throws it: an Error that carries the server's declared body.
const refusal = (tag: string, reason: string) =>
  Object.assign(new Error(`bypass refused: ${reason}`), { _tag: tag, mode: "bypass", reason })

// What an `auto` node gets for each answer the server gives to its bypass create (§2.8, classes 7 and 13). Bypass is
// granted: the node runs in it, and an ask that bypass keeps is rejected, never approved, with feedback that says the
// node skips prompts. Policy turns bypass off (403 `managed`), or a 403 gives a reason this build does not know (a newer
// server's, clients-ux-52-p2): the node is created again in default, asked for by name, and its asks are rejected with
// feedback that names policy, not the unattended run. Any other refusal (403 `not_allowed`, the root guard's 400
// `environment`, and a 400 whose reason reads `managed`) is not mapped here: the attempt fails with the server's reason,
// and no second create is sent. A 403 that gives a reason this build knows as one that is not a policy's (`environment`,
// `unsupported`, which this server sends only as a 400) is not mapped either. Mutations: answer `once` for an `auto`
// node, and the first row fails; stop on the 403 `managed`, or reject its asks with the unattended feedback, and the
// second row fails; stop on a reason this build does not know, and the third row fails; create again after any refusal,
// and the last rows fail; leave `environment` or `unsupported` out of the reasons that are not a policy's, and its 403
// row fails; read the reason without the 403's tag, and the last row fails.
const cases = [
  {
    name: "the server starts it in bypass",
    creates: [{ mode: "bypass", allowBypass: true }],
    feedback: /skips permission prompts, and nobody is here/,
  },
  {
    name: "policy turns bypass off",
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    creates: [{ mode: "bypass", allowBypass: true }, { mode: "default" }],
    feedback: /organization's policy, so this node runs without skipping permission prompts and/,
  },
  {
    name: "a 403 gives a reason this build does not know",
    refusal: refusal("PermissionModeForbiddenError", "a-reason-from-a-newer-server"),
    creates: [{ mode: "bypass", allowBypass: true }, { mode: "default" }],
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
    name: "a 403 names the root guard's reason",
    refusal: refusal("PermissionModeForbiddenError", "environment"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: environment",
  },
  {
    name: "a 403 names the reason a mode is not supported",
    refusal: refusal("PermissionModeForbiddenError", "unsupported"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: unsupported",
  },
  {
    name: "a refusal that is not the 403 names managed",
    refusal: refusal("PermissionModeUnavailableError", "managed"),
    creates: [{ mode: "bypass", allowBypass: true }],
    failed: "bypass refused: managed",
  },
]

for (const item of cases) {
  // A node's `auto` reaches bypass only with `--auto`, the run's default `auto`, so both rows pass it: one node writes
  // `auto` as well, and one takes the run's.
  for (const where of ["the node, with --auto", "the run's default"] as const) {
    test(`an auto request by ${where} when ${item.name}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const t = server({ refusal: item.refusal })
      const result = await run({
        client: t.client,
        directory,
        trusted: true,
        file: path.join(directory, "workflow.ts"),
        permissions: "auto",
        workflow: {
          name: "permissions",
          run: (ctx) =>
            ctx.agent("work", {
              prompt: "go",
              worktree: false,
              retry: { maxAttempts: 1 },
              ...(where === "the node, with --auto" ? { permissions: "auto" as const } : {}),
            }),
        },
      })

      expect(t.creates).toEqual(item.creates)
      // The feedback names no mode.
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

// clients-ux-19-p2 (class 13, the coordinator decision of 10 Dec): the person running the workflow learns that policy
// turned bypass off from one line of the run's log, the first time a node is kept out of it, however many are. The notice
// is decided in one place, where the runner adopts a node's session (`adopt` in runner.ts), from the create's answer
// alone, so where a node's `auto` came from cannot change it. This table pins that for every source of `auto` and every
// entry that opens sessions: the run's default (`--auto`) on agent nodes, `auto` written on the agent nodes, on team
// members and on verify nodes, each with `--auto` (without it no node asks for bypass, the coordinator decision of 11
// Dec), `--auto` on an eval's tasks, and `--auto` on a resumed run. Each source opens
// two sessions that ask for bypass, so "once" is tested, against every answer the server can give: a 403 `managed`
// prints one line, and bypass granted, a 403 `not_allowed`, the root guard's 400 and a 400 whose reason reads `managed`
// print none. Mutations: print nothing, and every `managed` row fails; print it for each node kept out, and they fail as
// well; print it only for a node that takes the run's default, and the `managed` rows of the agent nodes, team members
// and verify nodes that write `auto` fail; adopt a node's or a member's session without the notice, and the
// `managed` rows of the sources that open it fail; take any 403, or any reason `managed`, as policy, and the
// `not_allowed` or the 400 `managed` column fails. The same table pins the bypass notice (clients-ux-52-p2, §2a.1 step
// 6): one line when bypass is granted, however many sessions start in it, and none for any refusal. Mutations: print it
// for every session, and the granted rows fail; never print it, and they fail as well; print it for a session that
// policy kept out of bypass, and the `managed` rows fail.
const noticeAnswers = [
  { name: "policy keeps every auto node out of bypass", refusal: refusal("PermissionModeForbiddenError", "managed") },
  { name: "every auto node runs in bypass" },
  { name: "the session was not given bypass", refusal: refusal("PermissionModeForbiddenError", "not_allowed") },
  { name: "the root guard refuses bypass", refusal: refusal("PermissionModeUnavailableError", "environment") },
  {
    name: "a refusal that is not the 403 names managed",
    refusal: refusal("PermissionModeUnavailableError", "managed"),
  },
]
const agentNode = (ctx: Context, id: string, permissions?: "auto") =>
  ctx.agent(id, {
    prompt: "go",
    worktree: false,
    retry: { maxAttempts: 1 },
    onError: "continue",
    ...(permissions ? { permissions } : {}),
  })
const twice = (make: (id: string) => () => Promise<unknown>) => ["one", "two"].map(make)
const noticeSources: ReadonlyArray<{
  readonly name: string
  readonly start: (entry: { client: OrbitClient; directory: string; log: (line: string) => void }) => Promise<unknown>
}> = [
  {
    name: "--auto on agent nodes",
    start: (entry) =>
      run({
        ...entry,
        trusted: true,
        file: path.join(entry.directory, "workflow.ts"),
        permissions: "auto",
        workflow: { name: "permissions", run: (ctx) => ctx.parallel(twice((id) => () => agentNode(ctx, id))) },
      }),
  },
  {
    name: "auto written on the agent nodes, with --auto",
    start: (entry) =>
      run({
        ...entry,
        trusted: true,
        file: path.join(entry.directory, "workflow.ts"),
        permissions: "auto",
        workflow: { name: "permissions", run: (ctx) => ctx.parallel(twice((id) => () => agentNode(ctx, id, "auto"))) },
      }),
  },
  {
    name: "auto written on team members, with --auto",
    start: (entry) =>
      run({
        ...entry,
        trusted: true,
        file: path.join(entry.directory, "workflow.ts"),
        permissions: "auto",
        workflow: {
          name: "permissions",
          run: (ctx) =>
            ctx.parallel(
              twice(
                (id) => () =>
                  ctx.team(id, {
                    goal: "go",
                    worktree: false,
                    maxRounds: 1,
                    onError: "continue",
                    members: { lead: { role: "lead", permissions: "auto" } },
                  }),
              ),
            ),
        },
      }),
  },
  {
    name: "auto written on verify nodes, with --auto",
    start: (entry) =>
      run({
        ...entry,
        trusted: true,
        file: path.join(entry.directory, "workflow.ts"),
        permissions: "auto",
        workflow: {
          name: "permissions",
          run: (ctx) =>
            ctx.parallel(
              twice(
                (id) => () =>
                  ctx.verify(id, {
                    prompt: "go",
                    worktree: false,
                    checks: [],
                    maxIterations: 1,
                    retry: { maxAttempts: 1 },
                    onError: "continue",
                    permissions: "auto",
                  }),
              ),
            ),
        },
      }),
  },
  {
    name: "--auto on an eval's tasks",
    start: (entry) =>
      evaluate({
        ...entry,
        trusted: true,
        file: path.join(entry.directory, "suite.json"),
        models: ["ollama/a"],
        permissions: "auto",
        suite: { name: "s", tasks: ["one", "two"].map((id) => ({ id, prompt: "go", checks: [] })) },
      }),
  },
  {
    name: "--auto on a resumed run",
    // The first run stops before its first node, so only the resume opens sessions, with the resume's own `--auto`.
    start: async (entry) => {
      const resumed = { now: false }
      const workflow: Workflow = {
        name: "permissions",
        run: (ctx) => {
          if (!resumed.now) throw new Error("stopped before the first node")
          return ctx.parallel(twice((id) => () => agentNode(ctx, id)))
        },
      }
      const file = path.join(entry.directory, "workflow.ts")
      const first = await run({ ...entry, trusted: true, file, workflow })
      expect(first.status).toBe("failed")
      resumed.now = true
      return run({ ...entry, trusted: true, file, workflow, resume: first.id, permissions: "auto" })
    },
  },
]
for (const source of noticeSources)
  for (const answer of noticeAnswers)
    test(`a run says once that policy turned bypass off, and only then: ${answer.name}, auto from ${source.name}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const t = server({ refusal: answer.refusal })
      const lines: string[] = []
      await deadline(source.start({ client: t.client, directory, log: (line) => lines.push(line) }), t)

      expect(t.creates.filter((create) => create.mode === "bypass")).toHaveLength(2)
      expect(lines.filter((line) => line.includes("skipping permission prompts"))).toEqual(
        answer === noticeAnswers[0] ? [MANAGED_NOTICE] : [],
      )
      expect(lines.filter((line) => line === BYPASS_NOTICE)).toHaveLength(answer === noticeAnswers[1] ? 1 : 0)
    }, FLOW_STALL_LIMIT)

// The notices as the person reads them: `orb flow run`, `orb flow resume` and `orb eval` print the run's log on stderr.
const MANAGED_NOTICE =
  "! This server does not allow skipping permission prompts here: its settings or its organization's policy turn it off. So the auto nodes of this run start without it, and what they ask is rejected."
const BYPASS_NOTICE =
  "! The auto nodes of this run skip permission prompts: only deny rules and explicit ask rules still stop them, and what they ask is rejected."

// A run with `--auto` whose nodes write `reject` starts no session in bypass, so it does not say that it skips prompts,
// though the server would grant bypass (§2a.1 step 6). Mutation: print the bypass notice for any session that policy did
// not keep out of bypass, whatever its node's policy, and this test fails.
test("a run with --auto whose nodes write reject does not say that its nodes skip permission prompts", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server()
  const lines: string[] = []
  await run({
    client: t.client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    permissions: AUTO,
    log: (line) => lines.push(line),
    workflow: {
      name: "permissions",
      run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false, permissions: "reject" }),
    },
  })

  expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  expect(lines.filter((line) => /skip permission prompts/.test(line))).toEqual([])
})

test("creates a reject node in default, asked for by name, with the unattended feedback", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server({ refusal: refusal("PermissionModeForbiddenError", "managed") })
  await run({
    client: t.client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
  })

  expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  expect(t.replies).toEqual([
    {
      sessionID: "ses_run",
      requestID: "per_1",
      decision: "reject",
      message: expect.stringContaining("runs unattended"),
    },
  ])
})

// clients-ux-52-p2 (class 7): only a refused bypass is read as policy turning it off. A create in default that a server
// refuses with a 403, whatever its reason, fails the node with the server's reason after that one create: it is not
// created again or counted as kept out by policy, so no managed notice is printed. Mutation: send a default create
// through the refusal mapping of a bypass one, and the row sees a second create and the notice.
test("a refused default create fails the node, and is not read as policy", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server()
  const lines: string[] = []
  const result = await run({
    client: {
      ...t.client,
      session: {
        ...t.client.session,
        create: async (body: { readonly permission_mode?: unknown; readonly allow_bypass?: unknown }) => {
          await t.client.session.create(body as never)
          throw refusal("PermissionModeForbiddenError", "a-reason-from-a-newer-server")
        },
      },
    } as unknown as OrbitClient,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    log: (line) => lines.push(line),
    workflow: {
      name: "permissions",
      run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false, retry: { maxAttempts: 1 } }),
    },
  })

  expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  expect(result).toMatchObject({ status: "failed", error: expect.stringContaining("a-reason-from-a-newer-server") })
  expect(lines).not.toContain(MANAGED_NOTICE)
})

// A team member keeps on its later turns, which continue its session, what its first turn's create found: in bypass,
// each of its asks gets the bypass feedback; kept out of bypass by policy, each gets the policy feedback. Mutations: give
// a continued turn the member's own `auto` again, and the policy row's second reply fails; count a continued session as
// kept out by policy, and the bypass row's second reply fails. Each row runs with `--auto`, with `auto` set on the member
// as well or taken from the run's default by a member that sets nothing. Mutation: take a member's policy without the
// run's default, and the default rows create no bypass session.
const teamRows = [
  { name: "in bypass", creates: [{ mode: "bypass", allowBypass: true }], feedback: /nobody is here/ },
  {
    name: "kept out of bypass by policy",
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    creates: [
      { mode: "bypass", allowBypass: true },
      { mode: "default", allowBypass: undefined },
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
        permissions: "auto",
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
// A turn stored with no policy of the runner's, as a build that kept none stored every turn and created every `auto`
// member's session out of bypass, takes its feedback from the mode the server reports for the continued session: the
// bypass feedback only for a session in bypass, and the unattended feedback otherwise, never the bypass feedback for a
// session that does not skip prompts (class 13). Mutations: record no policy with the turn, or restore none on reuse,
// and the first row fails; accept any key of the feedback table (`in`), and the second row fails; give a turn with no
// policy the member's `auto`, and the second and third rows fail; give it the unattended feedback whatever the mode,
// and the fourth row fails; restore it in a folder that is not trusted, and the last row fails.
const resumeRows: ReadonlyArray<{
  readonly name: string
  readonly trusted: boolean
  readonly stored?: Readonly<Record<string, string>>
  readonly removed?: string
  readonly mode?: string
  readonly foreign?: string
  readonly feedback: RegExp
}> = [
  {
    name: "gives the continued turn the policy its first turn found",
    trusted: true,
    feedback: /organization's policy/,
  },
  {
    name: "ignores a stored policy that is not one of the runner's",
    trusted: true,
    stored: { policy: "toString" },
    feedback: /runs unattended/,
  },
  {
    name: "gives a turn stored without a policy, whose session is out of bypass, the unattended feedback",
    trusted: true,
    removed: "policy",
    mode: "default",
    feedback: /runs unattended/,
  },
  {
    name: "gives a turn stored without a policy, whose session is in bypass, the bypass feedback",
    trusted: true,
    removed: "policy",
    mode: "bypass",
    feedback: /skips permission prompts, and nobody is here/,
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
    const options = { directory, trusted: row.trusted, file: path.join(directory, "workflow.ts"), permissions: AUTO }
    const managed = refusal("PermissionModeForbiddenError", "managed")
    // The first run's create is granted bypass only for a session the resumed run's server reports in bypass.
    const first = await run({
      ...options,
      client: server({ refusal: row.mode === "bypass" ? undefined : managed }).client,
      workflow: workflow(1),
    })
    const database = new Database(path.join(directory, ".orbit", "runs.db"))
    for (const [key, value] of Object.entries(row.stored ?? {}))
      database
        .query("UPDATE event SET data = json_set(data, ?, ?) WHERE node = ? AND type = 'node.succeeded'")
        .run(`$.result.${key}`, value, "crew/lead#1")
    if (row.removed)
      database
        .query("UPDATE event SET data = json_remove(data, ?) WHERE node = ? AND type = 'node.succeeded'")
        .run(`$.result.${row.removed}`, "crew/lead#1")
    database.close()

    const t = server({ refusal: managed, foreign: row.foreign, mode: row.mode })
    await run({ ...options, client: t.client, workflow: workflow(2), resume: first.id })

    expect(t.replies.map((reply) => [reply.sessionID, reply.requestID, reply.decision, reply.message])).toEqual([
      ["ses_run", "per_1", "reject", expect.stringMatching(row.feedback)],
    ])
  })

// A reused turn whose stored policy is not one of the runner's keeps the policy an earlier reused turn of the same
// session restored, rather than the member's `auto`: the session's first create found it, and the session keeps it
// (class 5, class 13). Mutation: fall back to the member's options, and the third turn's ask gets the bypass feedback.
test("a resumed team run keeps the policy an earlier reused turn restored when a later one stores none of the runner's", async () => {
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
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts"), permissions: AUTO }
  const managed = refusal("PermissionModeForbiddenError", "managed")
  const first = await run({ ...options, client: replying(server({ refusal: managed })), workflow: workflow(2) })
  const database = new Database(path.join(directory, ".orbit", "runs.db"))
  database
    .query(
      "UPDATE event SET data = json_set(data, '$.result.policy', 'toString') WHERE node = ? AND type = 'node.succeeded'",
    )
    .run("crew/lead#2")
  database.close()

  const t = server({ refusal: managed })
  await run({ ...options, client: replying(t), workflow: workflow(3), resume: first.id })

  expect(t.replies.map((reply) => [reply.requestID, reply.decision, reply.message])).toEqual([
    ["per_1", "reject", expect.stringMatching(/organization's policy/)],
  ])
})

// clients-ux-19-p2, §2a.4 step 2 (class 7), forced timing: a run that was killed while a team member's ask was pending
// leaves that ask, made before the resumed run's stream existed, so the stream never sends it. The ask can be the member
// session's own, or one of a subagent the member started (a child, or a child of that child), which keeps the member busy
// as well. The resumed run reuses the member's first turn and continues its session, which stays blocked on the old ask,
// so a run that does not find it waits for the continued turn forever; the run has a 10 s deadline, after which the test
// releases the session and fails. The run reads the pending asks of the folder the member's session runs in, and rejects
// each one that the member's session owns with the feedback of the policy the member's first turn found, for each policy;
// an ask of a session that is not the run's, in the same folder, is left alone. A control with no pending ask gets only
// the continued turn's own ask rejected. Mutations: skip the read, and every row with a pending ask misses its deadline;
// read only the asks of the member's own session, and the subagent rows miss it; reject an ask whose owner is unknown,
// and the unrelated row fails; reject by the member's own option instead of the policy its first turn found, and the
// managed rows fail.
const policyRows = [
  { name: "a reject member", permissions: "reject" as const, feedback: /runs unattended/ },
  { name: "an auto member in bypass", permissions: "auto" as const, feedback: /nobody is here/ },
  {
    name: "an auto member kept out of bypass by policy",
    permissions: "auto" as const,
    refusal: refusal("PermissionModeForbiddenError", "managed"),
    feedback: /organization's policy/,
  },
]
const askers: ReadonlyArray<{
  readonly name: string
  readonly pending: Readonly<Record<string, ReadonlyArray<string>>>
  readonly rejected: ReadonlyArray<readonly [string, string]>
}> = [
  { name: "its own session", pending: { ses_run: ["old_1"] }, rejected: [["ses_run", "old_1"]] },
  { name: "its subagent", pending: { ses_child: ["old_c"] }, rejected: [["ses_child", "old_c"]] },
  {
    name: "a subagent of its subagent, beside an unrelated session",
    pending: { ses_grand: ["old_g"], ses_other: ["old_x"] },
    rejected: [["ses_grand", "old_g"]],
  },
  { name: "nobody", pending: {}, rejected: [] },
]
for (const row of policyRows)
  for (const asker of askers)
    test(`a resumed team run rejects what its killed run left pending for ${row.name}, asked by ${asker.name}`, async () => {
      const directory = await fs.mkdtemp(path.join(root, "run-"))
      const options = { directory, trusted: true, file: path.join(directory, "workflow.ts"), permissions: AUTO }
      const first = await run({
        ...options,
        client: server({ refusal: row.refusal }).client,
        workflow: crew(1, row.permissions),
      })

      const t = server({
        refusal: row.refusal,
        pending: asker.pending,
        parents: { ses_child: "ses_run", ses_grand: "ses_child" },
      })
      const outcome = await deadline(
        run({ ...options, client: t.client, workflow: crew(2, row.permissions), resume: first.id }),
        t,
      )

      expect(outcome).not.toBe("late")
      expect(t.replies.map((reply) => [reply.sessionID, reply.requestID, reply.decision, reply.message])).toEqual([
        ...asker.rejected.map(([session, id]) => [session, id, "reject", expect.stringMatching(row.feedback)]),
        ["ses_run", "per_1", "reject", expect.stringMatching(row.feedback)],
      ])
      // The folder read is the one the continued session runs in, as the server reports it.
      expect(t.swept).toEqual([LOCATION])
    }, FLOW_STALL_LIMIT)

// clients-ux-19-p2 (class 7), forced timing: the run's event stream ends after it was live, at the moment a node's session
// asks, so the ask reaches only the server's pending list. The run opens the stream again, and its `server.connected`
// sweeps the folders the run's sessions run in, so the ask is rejected and the node finishes. Mutations: do not open the
// stream again, or do not sweep at `server.connected`, and the run misses its 10 s deadline.
test("a run whose event stream ends after it was live opens it again and rejects what was asked meanwhile", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server({ drop: true })

  const outcome = await deadline(
    run({
      client: t.client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
    }),
    t,
  )

  expect(outcome).toMatchObject({ status: "succeeded" })
  expect(t.replies).toEqual([
    {
      sessionID: "ses_run",
      requestID: "per_1",
      decision: "reject",
      message: expect.stringContaining("runs unattended"),
    },
  ])
  expect(t.swept).toEqual([path.resolve(directory)])
}, FLOW_STALL_LIMIT)

// A continued session the server cannot report (its `session.get` fails) costs only the asks it left, with one line, and
// the run goes on (class 7). Mutation: let the failure through, and the run fails.
test("a resumed team run whose continued session cannot be read says so in one line and goes on", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts"), permissions: AUTO }
  const first = await run({ ...options, client: server().client, workflow: crew(1, "auto") })
  const lines: string[] = []

  const t = server({ getError: new Error("no such session") })
  const outcome = await deadline(
    run({ ...options, client: t.client, workflow: crew(2, "auto"), resume: first.id, log: (line) => lines.push(line) }),
    t,
  )

  expect(outcome).toMatchObject({ status: "succeeded" })
  expect(lines.filter((line) => line.includes("pending asks"))).toEqual([
    "! the pending asks of ses_run could not be read: no such session",
  ])
  expect(t.replies.map((reply) => reply.requestID)).toEqual(["per_1"])
}, FLOW_STALL_LIMIT)

// Forced timing (class 7): the continued session asks while the resumed run reads it, and that read then fails, so the
// run never sweeps its folder and hears the ask only on the stream. The policy the store keeps for the session is in
// force from before the read, so the ask is rejected with it and the run goes on. Mutation: set the stored policy only
// once the read is done, and the ask finds no owner, stays pending, and the continued turn misses its 10 s deadline.
test("a resumed team run rejects with the stored policy what the continued session asks while it is read", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts"), permissions: AUTO }
  const first = await run({ ...options, client: server().client, workflow: crew(1, "auto") })

  const t = server({ getError: new Error("no such session"), askWhileRead: "old_1" })
  const outcome = await deadline(run({ ...options, client: t.client, workflow: crew(2, "auto"), resume: first.id }), t)

  expect(outcome).toMatchObject({ status: "succeeded" })
  expect(t.replies.map((reply) => [reply.sessionID, reply.requestID, reply.decision, reply.message])).toEqual([
    ["ses_run", "old_1", "reject", expect.stringMatching(/skips permission prompts, and nobody is here/)],
    ["ses_run", "per_1", "reject", expect.stringMatching(/skips permission prompts, and nobody is here/)],
  ])
}, FLOW_STALL_LIMIT)

// In a folder that is not trusted the session the store names, which may be any session, is not continued, so its
// pending asks are left alone (class 5). Mutation: read them in a folder that is not trusted, and `old_1` is rejected.
test("a resumed team run in a folder that is not trusted leaves the pending asks of the session the store names", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: false, file: path.join(directory, "workflow.ts"), permissions: AUTO }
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
}, FLOW_STALL_LIMIT)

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
      `! the pending asks in ${LOCATION} could not be read: list refused`,
    ])
    expect(t.replies.map((reply) => reply.requestID)).toEqual(["per_1"])
  }, FLOW_STALL_LIMIT)

// clients-ux-19-p2, the coordinator decision of 10 Dec (class 7): a `permissions` value that is not `reject` or `auto`
// fails with one line naming the node and the value, as early as the value is known, and nothing runs after it. A value
// with no template is known at load: `loadWorkflow` and the trust listers fail with the line, and no session is created
// at all. One whose templates all name the run's input is known when the run starts: the run fails before its first
// session. One that names a node is known when that node starts: that node opens no session, and neither does any node
// after it. Kept, an empty one left every ask of the node unanswered, and a word the feedback table does not hold
// rejected the ask with no feedback. Each row is a YAML workflow whose first node `a` is valid, then the node under test
// `b` (an agent node, a verify node, or a member of a team) that needs it, run through `loadWorkflow` and `run` as
// `orb flow run` does. Mutations: drop the load check, and every static row creates `a`'s session; drop the check at the
// start of the run, and every input row creates it; drop the latch, and every node row creates `c`'s.
const surfaces = [
  {
    name: "an agent node",
    id: "b",
    lines: (value: string) => [
      "  - id: b",
      "    needs: [a]",
      "    prompt: go",
      "    worktree: false",
      `    permissions: ${value}`,
    ],
  },
  {
    name: "a verify node",
    id: "b",
    lines: (value: string) => [
      "  - id: b",
      "    type: verify",
      "    needs: [a]",
      "    prompt: go",
      "    worktree: false",
      "    checks: []",
      `    permissions: ${value}`,
    ],
  },
  {
    name: "a team member",
    id: "b/lead",
    lines: (value: string) => [
      "  - id: b",
      "    type: team",
      "    needs: [a]",
      "    goal: go",
      "    worktree: false",
      "    maxRounds: 1",
      "    members:",
      "      lead:",
      `        permissions: ${value}`,
    ],
  },
]
const later = ["  - id: c", "    needs: [a]", "    prompt: go", "    worktree: false"]
// The line that makes the node before it write `reject`.
const REJECT = "    permissions: reject"

// As written in the file, and as the line shows it.
const staticRows = [
  { written: "maybe", shown: '"maybe"' },
  { written: "Auto", shown: '"Auto"' },
  { written: "' auto'", shown: '" auto"' },
  { written: "''", shown: '""' },
  { written: "constructor", shown: '"constructor"' },
  { written: "null", shown: "null" },
  { written: "", shown: "null" },
  { written: "1", shown: "1" },
  { written: "true", shown: "true" },
  { written: "[auto]", shown: '["auto"]' },
  { written: "{ mode: auto }", shown: '{"mode":"auto"}' },
]
for (const surface of surfaces)
  for (const row of staticRows)
    test(`a static permissions ${JSON.stringify(row.written)} on ${surface.name} fails the load, and no session opens`, async () => {
      const t = server()
      const file = await flowFile([...surface.lines(row.written), ...later])
      const line = `${surface.id}: permissions must be "reject" or "auto", not ${row.shown}`

      const outcome = await loadAndRun(file, {}, t)

      expect(outcome).toContain(`\n- ${line}`)
      // The trust listers read the file as the load does, so the run is refused before anything is asked.
      await expect(workflowApprovals(file)).rejects.toThrow(line)
      expect(t.creates).toEqual([])
    }, FLOW_STALL_LIMIT)

const inputRows = [
  { mode: "", shown: '""' },
  { mode: "maybe", shown: '"maybe"' },
  { mode: "constructor", shown: '"constructor"' },
  { mode: { mode: "auto" }, shown: JSON.stringify(JSON.stringify({ mode: "auto" })) },
]
for (const surface of surfaces)
  for (const row of inputRows)
    test(`a permissions template that fills to ${row.shown} from the input on ${surface.name} fails the run before its first session`, async () => {
      const t = server()
      const file = await flowFile([...surface.lines('"{{input.mode}}"'), ...later])

      const outcome = await loadAndRun(file, { mode: row.mode }, t)

      expect(outcome).toBe(`${surface.id}: permissions must be "reject" or "auto", not ${row.shown}`)
      expect(t.creates).toEqual([])
    }, FLOW_STALL_LIMIT)

// `a` replies `done`, so a template that names it fills to a word that is not a policy.
for (const surface of surfaces)
  test(`a permissions template that fills to a reply on ${surface.name} fails the run, and no node starts after it`, async () => {
    const t = server()
    const file = await flowFile([...surface.lines('"{{a.text}}"'), ...later])

    const outcome = await loadAndRun(file, {}, t)

    expect(outcome).toBe(`${surface.id}: permissions must be "reject" or "auto", not "done"`)
    expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  }, FLOW_STALL_LIMIT)

// A template that names a node as well as the input is known only when that node starts, so `a` runs and the line shows
// the value as `b` filled it. Mutation: check at the start of the run a value whose templates only include the input,
// and the run fails there on `"x"` before `a` opens a session.
for (const surface of surfaces)
  test(`a permissions template that names the input and a reply on ${surface.name} is checked when that node starts`, async () => {
    const t = server()
    const file = await flowFile([...surface.lines('"{{input.mode}}{{a.text}}"'), ...later])

    const outcome = await loadAndRun(file, { mode: "x" }, t)

    expect(outcome).toBe(`${surface.id}: permissions must be "reject" or "auto", not "xdone"`)
    expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  }, FLOW_STALL_LIMIT)

// The controls: a valid value, written or filled in from the input, runs every node, `b` in bypass under `--auto`. `a`
// and `c` write `reject`, so that they do not take the run's `auto`.
for (const surface of surfaces)
  for (const written of ["auto", '"{{input.mode}}"'])
    test(`a permissions ${written} that is a policy on ${surface.name} runs every node`, async () => {
      const t = server()
      const file = await flowFile([REJECT, ...surface.lines(written), ...later, REJECT])

      await loadAndRun(file, { mode: "auto" }, t, AUTO)

      expect(t.creates).toEqual([
        { mode: "default", allowBypass: undefined },
        { mode: "bypass", allowBypass: true },
        { mode: "default", allowBypass: undefined },
      ])
    }, FLOW_STALL_LIMIT)

// A workflow written in TypeScript can pass any value, which is known only when the node starts, and fails the same way.
for (const value of [1, null, "Auto"])
  test(`a permissions ${JSON.stringify(value)} that a module passes fails the node before it opens a session`, async () => {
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
          run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false, permissions: value as unknown as "auto" }),
        },
      }),
      t,
    )

    expect(outcome).toMatchObject({
      status: "failed",
      error: `work: permissions must be "reject" or "auto", not ${JSON.stringify(value)}`,
    })
    expect(t.creates).toEqual([])
  }, FLOW_STALL_LIMIT)

// Nothing starts once a node's permissions was not a policy, even when a module catches that node's failure and goes on:
// each kind of node it then reaches ends the run with the line, records nothing, runs no command and opens no session.
// Mutations, each `begin` of the runner made a bare claim: the gate pauses the run on `later` instead; the check runs
// its command; the verify node and the team record that they started; the merge fails for want of a repository instead.
const after = [
  { kind: "a gate", start: (ctx: Context) => ctx.gate("later", { message: "Ship it?" }) },
  { kind: "a check", start: (ctx: Context) => ctx.check("later", { command: "echo ran> marker" }) },
  {
    kind: "a verify node",
    start: (ctx: Context) => ctx.verify("later", { prompt: "go", worktree: false, checks: [] }),
  },
  {
    kind: "a team",
    start: (ctx: Context) =>
      ctx.team("later", { goal: "go", worktree: false, maxRounds: 1, members: { lead: { role: "lead" } } }),
  },
  { kind: "a merge", start: (ctx: Context) => ctx.merge("later", []) },
]
for (const row of after)
  test(`${row.kind} a module reaches after it caught a node's permissions failure ends the run with that line`, async () => {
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
          run: async (ctx) => {
            await ctx
              .agent("work", { prompt: "go", worktree: false, permissions: "Auto" as unknown as "auto" })
              .catch(() => undefined)
            return row.start(ctx)
          },
        },
      }),
      t,
    )

    expect(outcome).toMatchObject({
      status: "failed",
      error: `work: permissions must be "reject" or "auto", not "Auto"`,
    })
    expect(laterEvents(directory)).toEqual([])
    expect(await Bun.file(path.join(directory, "marker")).exists()).toBe(false)
    expect(t.creates).toEqual([])
  }, FLOW_STALL_LIMIT)

// Forced timing: another node's permissions fails while a team member's first turn waits on its prompt, so the team's
// next turn is the first thing to start after it. It does not start: the team fails with the line, and the member is
// prompted once. Mutation: the turn's `begin` made a bare claim, and the member's second turn is recorded and prompted.
test("a team member's next turn after another node's permissions failure does not start", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server()
  const prompted = Promise.withResolvers<void>()
  const halted = Promise.withResolvers<void>()
  let prompts = 0
  const client = {
    ...t.client,
    session: {
      ...t.client.session,
      async prompt(...args: Parameters<OrbitClient["session"]["prompt"]>) {
        prompts++
        prompted.resolve()
        await halted.promise
        return t.client.session.prompt(...args)
      },
    },
  } as unknown as OrbitClient

  const outcome = await deadline(
    run({
      client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: {
        name: "permissions",
        run: async (ctx) => {
          const team = ctx.team("later", {
            goal: "go",
            worktree: false,
            maxRounds: 2,
            onError: "continue",
            members: { lead: { role: "lead" } },
          })
          await prompted.promise
          await ctx
            .agent("work", { prompt: "go", worktree: false, permissions: "Auto" as unknown as "auto" })
            .catch(() => undefined)
          halted.resolve()
          return team
        },
      },
    }),
    t,
  )

  expect(outcome).toMatchObject({ status: "failed", error: `work: permissions must be "reject" or "auto", not "Auto"` })
  expect(prompts).toBe(1)
  expect(laterEvents(directory).filter((event) => event.node === "later/lead#2")).toEqual([])
}, FLOW_STALL_LIMIT)

// The client of `t`, whose sessions answer each prompt with a message of their own, so a continued session's later turn
// has a reply as well. Each reply is a team message from the lead to itself, so the lead has something pending every
// round and the team plays every round it is given.
function replying(t: ReturnType<typeof server>) {
  let prompts = 0
  return {
    ...t.client,
    session: {
      ...t.client.session,
      async prompt(...args: Parameters<OrbitClient["session"]["prompt"]>) {
        prompts++
        return t.client.session.prompt(...args)
      },
    },
    message: {
      async list() {
        return {
          data: Array.from({ length: prompts }, (_, index) => ({
            id: `msg_${prompts - index}`,
            type: "assistant",
            content: [{ type: "text", text: '<message to="lead">again</message>' }],
            tokens: {},
          })),
        }
      },
    },
  } as unknown as OrbitClient
}

// The events the run store of the run in `directory` holds for the node `later` and the turns of its members.
function laterEvents(directory: string) {
  const database = new Database(path.join(directory, ".orbit", "runs.db"))
  const events = database
    .query<
      { node: string; type: string },
      []
    >("SELECT node, type FROM event WHERE node = 'later' OR node LIKE 'later/%' ORDER BY seq")
    .all()
  database.close()
  return events
}

// A YAML workflow of node `a`, then `lines`, in a folder of its own.
async function flowFile(lines: string[]) {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const file = path.join(directory, "workflow.yaml")
  await Bun.write(
    file,
    ["name: w", "nodes:", "  - id: a", "    prompt: go", "    worktree: false", ...lines, ""].join("\n"),
  )
  return file
}

// Loads `file` and runs it as `orb flow run` does: the load's error, or the run's error or status.
function loadAndRun(
  file: string,
  input: Record<string, unknown>,
  t: ReturnType<typeof server>,
  permissions?: typeof AUTO,
) {
  return loadWorkflow(file).then(
    async (workflow) => {
      const result = await deadline(
        run({ client: t.client, trusted: true, directory: path.dirname(file), file, input, workflow, permissions }),
        t,
      )
      return result === "late" ? result : (result.error ?? result.status)
    },
    (error: Error) => error.message,
  )
}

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
  }, FLOW_STALL_LIMIT)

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

// clients-ux-52-p2 (§2a.1 step 2, class 7): a run whose default is `auto` reads `config.effective` before its first node,
// and stops there, with `EnvironmentStop` and no session, only when the server gives the reason `environment`. Every
// other answer goes on to the nodes, whose creates meet the server's own refusal: `managed`, a reason this build does not
// know, a server too old to give one, and a read that fails. A run without `auto` as its default does not stop, and
// neither does a replay, which opens no session. Mutations: stop on any reason, and the `managed` and unknown rows fail;
// drop the `auto` condition, and the default row fails; drop the replay condition, and the replay row fails; let a failed
// read stop the run, and its row fails; leave the check out, and the first row fails. A run with `auto` asks once, for
// the run's own folder, whose config entries can carry the `permission.mode` statement that refuses bypass, and a run
// without it does not ask. Mutation: ask for another folder, and every `auto` row fails.
const rootRows: ReadonlyArray<{
  readonly name: string
  readonly effective: () => Promise<unknown>
  readonly permissions?: "auto"
  readonly stops: boolean
}> = [
  {
    name: "the root guard, with auto",
    effective: async () => ({ permissions: { bypass: false, bypass_reason: "environment" } }),
    permissions: "auto",
    stops: true,
  },
  {
    name: "policy, with auto",
    effective: async () => ({ permissions: { bypass: false, bypass_reason: "managed" } }),
    permissions: "auto",
    stops: false,
  },
  {
    name: "a reason this build does not know, with auto",
    effective: async () => ({ permissions: { bypass: false, bypass_reason: "a-reason-from-a-newer-server" } }),
    permissions: "auto",
    stops: false,
  },
  {
    name: "a server too old to give a reason, with auto",
    effective: async () => ({ permissions: { bypass: false } }),
    permissions: "auto",
    stops: false,
  },
  {
    name: "a read that fails, with auto",
    effective: async () => Promise.reject(new Error("unreachable")),
    permissions: "auto",
    stops: false,
  },
  {
    name: "the root guard, without auto as the default",
    effective: async () => ({ permissions: { bypass: false, bypass_reason: "environment" } }),
    stops: false,
  },
]
for (const row of rootRows)
  test(`a run ${row.stops ? "stops before its first node" : "goes on to its nodes"} on ${row.name}`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const t = server()
    const asked: unknown[] = []
    const effective = (input: unknown) => {
      asked.push(input)
      return row.effective()
    }
    const outcome = await run({
      client: { ...t.client, config: { effective } } as unknown as OrbitClient,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      permissions: row.permissions,
      workflow: { name: "permissions", run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }) },
    }).catch((error: unknown) => error)

    expect(asked).toEqual(row.permissions === "auto" ? [{ location: { directory } }] : [])
    if (row.stops) {
      expect(outcome).toBeInstanceOf(EnvironmentStop)
      expect(outcome).toMatchObject({ type: "environment", message: expect.stringContaining("ORBIT_SANDBOXED=1") })
      expect(t.creates).toEqual([])
      return
    }
    expect(outcome).toMatchObject({ status: "succeeded" })
    expect(t.creates).toHaveLength(1)
  })

test("a replay with auto does not stop on the root guard, since it opens no session", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts") }
  const workflow: Workflow = {
    name: "permissions",
    run: (ctx) => ctx.agent("work", { prompt: "go", worktree: false }),
  }
  const first = await run({ ...options, client: server().client, workflow })
  const t = server()

  const result = await run({
    ...options,
    client: {
      ...t.client,
      config: { effective: async () => ({ permissions: { bypass: false, bypass_reason: "environment" } }) },
    } as unknown as OrbitClient,
    workflow,
    permissions: "auto",
    replay: first.id,
  })

  expect(result.status).toBe("succeeded")
  expect(t.creates).toEqual([])
})

// clients-ux-52-p2, the coordinator decision of 12 Dec (classes 7, 13 and 15): the table "When the server refuses bypass"
// in docs/flow.md is the one place that says what a run does when the server refuses bypass, and this test holds it to
// the runner. Each row below is a row of that table with every server answer it covers. For each answer the runner runs
// node `first`, which sets `reject`, then node `work`, which sets `auto`, under `--auto`, and the row's "The run" cell
// must be the sentence of `REFUSAL_OUTCOMES` for what the run did, for every answer of the row. The row's "The server
// answers" cell must be the description given here of the answers driven, each test its last column names must exist in
// the file it names, the doc must list exactly these rows, and the other places that describe a refused bypass must link
// to the table. So a sentence of the table that the runner does not do, a change of the runner that moves an outcome, and
// a row without the answers that pin it each fail here. Mutations: treat a 403 `not_allowed` as policy, and the row of the
// 403s that are not policy fails; treat a 400 `managed` as policy, and the 400 row fails; stop on any reason the read
// gives, and the policy and unknown-reason rows fail; give the read or the create a deadline, and the timeout row fails;
// write the policy outcome in the 400 row of the doc, and that row fails; drop a link, and the last test fails.
const REPO = path.join(import.meta.dir, "..", "..", "..")
const REFUSAL_OUTCOMES = {
  bypass: "Starts the node's session in bypass, and says once a run that its `auto` nodes skip permission prompts.",
  degrade:
    "Starts the node's session again in default, prints the managed notice once a run, and rejects the node's asks with feedback that names the policy.",
  stop: "Stops before its first node, with no session, and prints one line that names `ORBIT_SANDBOXED=1`. The command exits with status 1, and `orb eval --format json` also prints the error of type `environment` on stdout.",
  fail: "Runs the nodes before it, and fails the node with the server's reason.",
  wait: "Waits for the answer: neither call has a deadline, and a node's `timeout` counts only from its prompt.",
}
const NEWER = "a-reason-from-a-newer-server"
const ALLOWED = { bypass: true }
type RefusalCell = {
  readonly name: string
  // What `config.effective` gives as `permissions`; `fails` rejects, and `held` answers `ALLOWED` once the test lets go.
  readonly read: { readonly bypass: boolean; readonly bypass_reason?: string } | "fails" | "held"
  // How the create of `work` in bypass is answered: granted when left out, refused with the error, or `held` until the
  // test lets go.
  readonly create?: Error | "held"
}
const refusalTable: ReadonlyArray<{
  readonly case: string
  readonly answers: string
  readonly cells: ReadonlyArray<RefusalCell>
}> = [
  {
    case: "Bypass allowed",
    answers: "The read gives no reason, and the create starts the session in bypass.",
    cells: [{ name: "granted", read: ALLOWED }],
  },
  {
    case: "Policy",
    answers:
      "The create is refused with a 403 `managed`, as the server's settings or its organization's policy turn bypass off. The read gives `managed`, or fails.",
    cells: [
      {
        name: "a 403 managed",
        read: { bypass: false, bypass_reason: "managed" },
        create: refusal("PermissionModeForbiddenError", "managed"),
      },
      {
        name: "a 403 managed after a read that fails",
        read: "fails",
        create: refusal("PermissionModeForbiddenError", "managed"),
      },
    ],
  },
  {
    case: "A 403 whose reason this build does not know",
    answers:
      "The create is refused with a 403 whose reason this build does not know, as a newer server's can be. The read gives that reason.",
    cells: [
      {
        name: "a 403 with a newer server's reason",
        read: { bypass: false, bypass_reason: NEWER },
        create: refusal("PermissionModeForbiddenError", NEWER),
      },
    ],
  },
  {
    case: "Root",
    answers: "The read gives `environment`: the server runs as root outside Windows without `ORBIT_SANDBOXED=1`.",
    cells: [
      {
        name: "the root guard",
        read: { bypass: false, bypass_reason: "environment" },
        create: refusal("PermissionModeUnavailableError", "environment"),
      },
    ],
  },
  {
    case: "A 400",
    answers:
      "The read gives no reason, and the create is refused with a 400, whatever its reason: `environment`, `unsupported`, `managed` or one this build does not know.",
    cells: ["environment", "unsupported", "managed", NEWER].map((reason) => ({
      name: `a 400 ${reason}`,
      read: ALLOWED,
      create: refusal("PermissionModeUnavailableError", reason),
    })),
  },
  {
    case: "A 403 for a reason that is not policy",
    answers:
      "The read gives no reason, and the create is refused with a 403 `not_allowed`, `environment` or `unsupported`.",
    cells: ["not_allowed", "environment", "unsupported"].map((reason) => ({
      name: `a 403 ${reason}`,
      read: ALLOWED,
      create: refusal("PermissionModeForbiddenError", reason),
    })),
  },
  {
    case: "An older server",
    answers:
      "The read gives no `bypass_reason`, as a server too old to give one does, or fails, so a root server refuses only at the create, with a 400 `environment`.",
    cells: [
      {
        name: "a read without bypass_reason",
        read: { bypass: false },
        create: refusal("PermissionModeUnavailableError", "environment"),
      },
      { name: "a read that fails", read: "fails", create: refusal("PermissionModeUnavailableError", "environment") },
    ],
  },
  {
    case: "A timeout",
    answers: "The read, or the create, does not answer.",
    cells: [
      { name: "the read does not answer", read: "held" },
      { name: "the create does not answer", read: ALLOWED, create: "held" },
    ],
  },
]

// The rows of the table under `heading` in `doc`, as their cells.
function docTable(doc: string, heading: string) {
  const lines = doc.split(/\r?\n/)
  const start = lines.indexOf(heading)
  if (start < 0) return []
  const end = lines.findIndex((line, index) => index > start && line.startsWith("#"))
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .filter((line) => line.startsWith("|"))
    .slice(2)
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    )
}

// The text of `doc` from `heading` to the next heading of the same or a higher level.
function docSection(doc: string, heading: string) {
  const lines = doc.split(/\r?\n/)
  const start = lines.indexOf(heading)
  if (start < 0) return ""
  const level = heading.indexOf(" ")
  const end = lines.findIndex((line, index) => index > start && /^#+ /.test(line) && line.indexOf(" ") <= level)
  return lines.slice(start, end < 0 ? undefined : end).join("\n")
}

// What the run did for one answer: a key of `REFUSAL_OUTCOMES`, or what was seen when it is none of them.
async function refusalOutcome(cell: RefusalCell) {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server({ refusal: cell.create instanceof Error ? cell.create : undefined })
  const lines: string[] = []
  const hold = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<"reached">()
  const create = t.client.session.create
  const client = {
    ...t.client,
    config: {
      effective: async () => {
        if (cell.read === "fails") throw new Error("unreachable")
        if (cell.read !== "held") return { permissions: cell.read }
        reached.resolve("reached")
        await hold.promise
        return { permissions: ALLOWED }
      },
    },
    session: {
      ...t.client.session,
      create: async (body: Parameters<typeof create>[0]) => {
        if (cell.create === "held" && body?.permission_mode === "bypass") {
          reached.resolve("reached")
          await hold.promise
        }
        return create(body)
      },
    },
  } as unknown as OrbitClient
  const running = run({
    client,
    directory,
    trusted: true,
    file: path.join(directory, "workflow.ts"),
    permissions: AUTO,
    log: (line) => lines.push(line),
    workflow: {
      name: "permissions",
      run: async (ctx) => {
        await ctx.agent("first", { prompt: "go", worktree: false, permissions: "reject" })
        return ctx.agent("work", {
          prompt: "go",
          worktree: false,
          permissions: "auto",
          retry: { maxAttempts: 1 },
          ...(cell.create === "held" ? { timeout: 1 } : {}),
        })
      },
    },
  }).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  )
  const created = {
    default: { mode: "default", allowBypass: undefined },
    bypass: { mode: "bypass", allowBypass: true },
  }
  if (cell.read === "held" || cell.create === "held") {
    const first = await Promise.race([reached.promise, running])
    // Nothing the run waits on here is a timer, so a run that does wait has moved no further after this pause, under
    // any load.
    await Bun.sleep(50)
    const settled = await Promise.race([running.then(() => true), Bun.sleep(0).then(() => false)])
    const during = [...t.creates]
    hold.resolve()
    await running
    t.release()
    if (first === "reached" && !settled && Bun.deepEquals(during, cell.read === "held" ? [] : [created.default]))
      return "wait"
    return { first, settled, during }
  }
  const outcome = await running
  t.release()
  const messages = t.replies.map((reply) => reply.message ?? "")
  const seen = {
    outcome: "error" in outcome ? String(outcome.error) : outcome.result,
    creates: t.creates,
    lines,
    messages,
  }
  if ("error" in outcome)
    return outcome.error instanceof EnvironmentStop &&
      t.creates.length === 0 &&
      outcome.error.message.includes("ORBIT_SANDBOXED=1")
      ? "stop"
      : seen
  const result = outcome.result
  const unattended = /runs unattended/.test(messages[0] ?? "")
  const notices = (notice: string) => lines.filter((line) => line === notice).length
  if (
    result.status === "failed" &&
    cell.create instanceof Error &&
    (result.error ?? "").includes(cell.create.message) &&
    Bun.deepEquals(t.creates, [created.default, created.bypass]) &&
    messages.length === 1 &&
    unattended
  )
    return "fail"
  if (
    result.status === "succeeded" &&
    Bun.deepEquals(t.creates, [created.default, created.bypass, created.default]) &&
    notices(MANAGED_NOTICE) === 1 &&
    notices(BYPASS_NOTICE) === 0 &&
    messages.length === 2 &&
    unattended &&
    /organization's policy/.test(messages[1] ?? "")
  )
    return "degrade"
  if (
    result.status === "succeeded" &&
    Bun.deepEquals(t.creates, [created.default, created.bypass]) &&
    notices(BYPASS_NOTICE) === 1 &&
    notices(MANAGED_NOTICE) === 0 &&
    messages.length === 2 &&
    unattended &&
    /skips permission prompts, and nobody is here/.test(messages[1] ?? "")
  )
    return "bypass"
  return seen
}

const REFUSAL_HEADING = "### When the server refuses bypass"
const FLOW_DOC = await Bun.file(path.join(REPO, "docs", "flow.md")).text()
const refusalDoc = docTable(FLOW_DOC, REFUSAL_HEADING)

test("the refusal table in docs/flow.md lists the rows the runner is driven with", () => {
  expect(refusalDoc.map((row) => row[0])).toEqual(refusalTable.map((row) => row.case))
})

for (const row of refusalTable)
  test(`the refusal table in docs/flow.md: ${row.case}`, async () => {
    const written = refusalDoc.find((cells) => cells[0] === row.case) ?? []
    expect(written).toHaveLength(4)
    const [, answers, outcome, pinned = ""] = written
    expect(answers).toBe(row.answers)
    const key = Object.entries(REFUSAL_OUTCOMES).find((entry) => entry[1] === outcome)?.[0]
    expect({ outcome, known: key !== undefined }).toEqual({ outcome, known: true })
    for (const cell of row.cells)
      expect({ cell: cell.name, saw: await refusalOutcome(cell) }).toEqual({ cell: cell.name, saw: key ?? "" })
    const named = await Promise.all(
      pinned.split("; ").flatMap((group) =>
        [...group.matchAll(/"([^"]+)"/g)].map(async (title) => {
          const file = /^`([^`]+)`/.exec(group)?.[1] ?? ""
          const text = await Bun.file(path.join(REPO, file))
            .text()
            .catch(() => "")
          return { file, title: title[1], found: text.includes(title[1] ?? "") }
        }),
      ),
    )
    expect(named.length).toBeGreaterThan(0)
    expect(named.filter((entry) => !entry.found)).toEqual([])
  }, FLOW_STALL_LIMIT)

// Every other place that describes a refused bypass links to the table instead of saying an outcome again.
test("the refusal table in docs/flow.md is linked from every other place that describes a refused bypass", async () => {
  const upgrading = await Bun.file(path.join(REPO, "docs", "upgrading.md")).text()
  const places = [
    {
      name: "flow.md Permissions, above the table",
      text: docSection(FLOW_DOC, "## Permissions").split(REFUSAL_HEADING)[0] ?? "",
      link: "](#when-the-server-refuses-bypass)",
    },
    ...[
      "### Flow and eval `auto` nodes run in the bypass mode, and the run approves no ask",
      "### Flow and eval nodes name their mode, say when they skip prompts, and stop as root before the first node",
    ].map((heading) => ({
      name: `upgrading.md ${heading}`,
      text: docSection(upgrading, heading),
      link: "](flow.md#when-the-server-refuses-bypass)",
    })),
  ]
  expect(places.map((place) => ({ name: place.name, links: place.text.includes(place.link) }))).toEqual(
    places.map((place) => ({ name: place.name, links: true })),
  )
})

// clients-ux-52-p2, the coordinator decision of 11 Dec (a workflow file cannot grant bypass alone; §2.1, §2a.1 step 4,
// §5.0 rows 5 to 7, class 2 and 8): a node that writes `auto` starts in bypass only when the person passed `--auto`.
// Without it, each such node, written on an agent node, a verify node or a team member, is created in default, asked
// for by name, its asks are rejected with the unattended feedback, and the run ends with one line that names every such
// node and `--auto`. With `--auto` the same nodes start in bypass and the line is not printed. Control: nodes that set
// nothing, without `--auto`, run in default and print no line. Mutations: map `auto` without `--auto` to bypass, and the
// rows without `--auto` see bypass creates and the bypass feedback; print the line for each node, or never, and the
// rows without `--auto` fail; print it for a run with `--auto`, or for nodes that set nothing, and those rows fail.
const heldLines = (lines: ReadonlyArray<string>) => lines.filter((line) => line.includes("started without --auto"))
const heldSurfaces = [
  {
    name: "agent nodes",
    nodes: ["one", "two"],
    lines: (value: string | undefined) =>
      ["one", "two"].flatMap((id) => [
        `  - id: ${id}`,
        "    needs: [a]",
        "    prompt: go",
        "    worktree: false",
        ...(value ? [`    permissions: ${value}`] : []),
      ]),
  },
  {
    name: "verify nodes",
    nodes: ["one", "two"],
    lines: (value: string | undefined) =>
      ["one", "two"].flatMap((id) => [
        `  - id: ${id}`,
        "    type: verify",
        "    needs: [a]",
        "    prompt: go",
        "    worktree: false",
        "    checks: []",
        "    maxIterations: 1",
        ...(value ? [`    permissions: ${value}`] : []),
      ]),
  },
  {
    name: "team members",
    nodes: ["one/lead", "two/lead"],
    lines: (value: string | undefined) =>
      ["one", "two"].flatMap((id) => [
        `  - id: ${id}`,
        "    type: team",
        "    needs: [a]",
        "    goal: go",
        "    worktree: false",
        "    maxRounds: 1",
        "    members:",
        value ? `      lead: { role: lead, permissions: ${value} }` : "      lead: { role: lead }",
      ]),
  },
]
const heldRows: ReadonlyArray<{
  readonly name: string
  readonly value?: string
  readonly auto: boolean
  readonly mode: "bypass" | "default"
  readonly feedback: RegExp
  readonly held: boolean
}> = [
  { name: "auto without --auto", value: "auto", auto: false, mode: "default", feedback: /runs unattended/, held: true },
  { name: "auto with --auto", value: "auto", auto: true, mode: "bypass", feedback: /nobody is here/, held: false },
  {
    name: "control: nothing set, without --auto",
    auto: false,
    mode: "default",
    feedback: /runs unattended/,
    held: false,
  },
]
for (const surface of heldSurfaces)
  for (const row of heldRows)
    test(`a node's auto starts it in bypass only under --auto: ${row.name}, on ${surface.name}`, async () => {
      const t = server()
      // `a`, the agent node the others need, takes the same value, as the stub gives every session one ID.
      const file = await flowFile([
        ...(row.value ? [`    permissions: ${row.value}`] : []),
        ...surface.lines(row.value),
      ])
      const named = ["a", ...surface.nodes]
      const lines: string[] = []

      // Every reply ends a team, whose lead is done once it says so.
      const message = {
        list: async () => ({
          data: [{ id: "msg_1", type: "assistant", content: [{ type: "text", text: "<done>ok</done>" }], tokens: {} }],
        }),
      }

      const result = await deadline(
        run({
          client: { ...t.client, message } as unknown as OrbitClient,
          trusted: true,
          directory: path.dirname(file),
          file,
          workflow: await loadWorkflow(file),
          ...(row.auto ? { permissions: AUTO } : {}),
          log: (line) => lines.push(line),
        }),
        t,
      )

      expect(result).toMatchObject({ status: "succeeded" })
      expect(t.creates).toEqual(
        named.map(() =>
          row.mode === "bypass" ? { mode: "bypass", allowBypass: true } : { mode: "default", allowBypass: undefined },
        ),
      )
      expect(t.replies.map((reply) => reply.message)).toEqual(named.map(() => expect.stringMatching(row.feedback)))
      expect(heldLines(lines)).toEqual(
        row.held
          ? [
              `! This run was started without --auto, so these nodes that set permissions: auto run in the default mode, not in bypass, and what they ask is rejected: ${named.join(", ")}. Run with --auto to let them run in bypass.`,
            ]
          : [],
      )
    }, FLOW_STALL_LIMIT)

// The same decision on a resumed run: the first run stops at a gate before `second`, which writes `auto`, and the resume
// starts it in bypass only with its own `--auto`; without it `second` runs in default and the resume names it. A replay of
// a run without `--auto` opens no session, so it names no node. Mutations: take the first run's default on resume, and
// the rows differ from their `--auto`; name the nodes of a replay, and the replay row fails.
for (const auto of [true, false])
  test(`a resumed run starts a waiting auto node in bypass only under its own --auto: ${auto ? "with" : "without"} it`, async () => {
    const file = await flowFile([
      REJECT,
      "  - id: wait",
      "    type: gate",
      "    needs: [a]",
      "    message: go on?",
      "  - id: second",
      "    needs: [wait]",
      "    prompt: go",
      "    worktree: false",
      "    permissions: auto",
    ])
    const options = { trusted: true, directory: path.dirname(file), file, workflow: await loadWorkflow(file) }
    const first = await run({ ...options, client: server().client })
    expect(first.status).toBe("waiting")
    const store = Store.at(path.dirname(file))
    expect(store.decide(first.id, "wait", true)).toBeUndefined()
    store.close()
    const t = server()
    const lines: string[] = []

    const result = await deadline(
      run({
        ...options,
        client: t.client,
        resume: first.id,
        ...(auto ? { permissions: AUTO } : {}),
        log: (line) => lines.push(line),
      }),
      t,
    )

    expect(result).toMatchObject({ status: "succeeded" })
    expect(t.creates).toEqual([
      auto ? { mode: "bypass", allowBypass: true } : { mode: "default", allowBypass: undefined },
    ])
    expect(heldLines(lines)).toHaveLength(auto ? 0 : 1)
    expect(heldLines(lines).join("")).toContain(auto ? "" : ": second.")
  }, FLOW_STALL_LIMIT)

test("a replay of a run whose auto node ran without --auto names no node, since it opens no session", async () => {
  const file = await flowFile([
    REJECT,
    "  - id: second",
    "    needs: [a]",
    "    prompt: go",
    "    worktree: false",
    "    permissions: auto",
  ])
  const options = { trusted: true, directory: path.dirname(file), file, workflow: await loadWorkflow(file) }
  const first = await deadline(run({ ...options, client: server().client }), { release: () => {} })
  expect(first).toMatchObject({ status: "succeeded" })
  const t = server()
  const lines: string[] = []

  const result = await run({
    ...options,
    client: t.client,
    replay: (first as { id: string }).id,
    log: (line) => lines.push(line),
  })

  expect(result.status).toBe("succeeded")
  expect(t.creates).toEqual([])
  expect(heldLines(lines)).toEqual([])
})

// The line names a node only once a session of it runs in default in this run (class 9): the coordinator decision of 11
// Dec asks it to name the nodes held in default, and a node that opens no session in this run was held in nothing.
// The first run is started with `--auto`, so `first`, which writes `auto`, runs in bypass, and the run waits at a gate;
// the resume, without `--auto`, reuses `first` from the store, as an agent node, a verify node's iteration or a team
// member's turn, and runs `second`, an agent node that writes `auto` too (an agent node, as the stub server gives every
// session one ID, which a team would continue). The line names `second` alone. Mutation: record the node when its
// `permissions` are read, before the reuse, and every row names `first` (`first/lead`) as well.
const reusedSurfaces: ReadonlyArray<{
  readonly name: string
  readonly step: (ctx: Context, id: string) => Promise<unknown>
}> = [
  {
    name: "an agent node",
    step: (ctx, id) => ctx.agent(id, { prompt: "go", worktree: false, permissions: "auto" }),
  },
  {
    name: "a verify node's iteration",
    step: (ctx, id) =>
      ctx.verify(id, { prompt: "go", worktree: false, checks: [], maxIterations: 1, permissions: "auto" }),
  },
  {
    name: "a team member's turn",
    step: (ctx, id) =>
      ctx.team(id, {
        goal: "go",
        worktree: false,
        maxRounds: 1,
        members: { lead: { role: "lead", permissions: "auto" } },
      }),
  },
]
// Every reply ends a team, whose lead is done once it says so.
const finishing = (t: ReturnType<typeof server>) =>
  ({
    ...t.client,
    message: {
      list: async () => ({
        data: [{ id: "msg_1", type: "assistant", content: [{ type: "text", text: "<done>ok</done>" }], tokens: {} }],
      }),
    },
  }) as unknown as OrbitClient
for (const surface of reusedSurfaces)
  test(`a resume without --auto does not name an auto node it reuses from the store: ${surface.name}`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const workflow: Workflow = {
      name: "held",
      run: async (ctx) => {
        await surface.step(ctx, "first")
        await ctx.gate("wait", { message: "go on?" })
        return ctx.agent("second", { prompt: "go", worktree: false, permissions: "auto" })
      },
    }
    const options = { directory, trusted: true, file: path.join(directory, "workflow.ts"), workflow }
    const original = server()
    const first = await deadline(run({ ...options, client: finishing(original), permissions: AUTO }), original)
    expect(first).toMatchObject({ status: "waiting" })
    expect(original.creates).toEqual([{ mode: "bypass", allowBypass: true }])
    const store = Store.at(directory)
    expect(store.decide((first as { id: string }).id, "wait", true)).toBeUndefined()
    store.close()
    const t = server()
    const lines: string[] = []

    const result = await deadline(
      run({ ...options, client: finishing(t), resume: (first as { id: string }).id, log: (line) => lines.push(line) }),
      t,
    )

    expect(result).toMatchObject({ status: "succeeded" })
    expect(lines).toContainEqual(expect.stringMatching(/^= first\S* \(recorded\)$/))
    expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
    expect(heldLines(lines)).toEqual([
      "! This run was started without --auto, so these nodes that set permissions: auto run in the default mode, not in bypass, and what they ask is rejected: second. Run with --auto to let them run in bypass.",
    ])
  }, FLOW_STALL_LIMIT)

// The other ways a node held out of bypass opens no session in default in this run (class 9). An attempt whose model is
// not available ends before its session exists, so the node is not named, and `second`, which runs, is. A resumed team
// member whose first turn ran in bypass under the first run's `--auto` continues that session, which keeps bypass, so
// the resume without `--auto` does not say the member runs in default. Mutations: record the node when its
// `permissions` are read, and the first test names `missing`; record it for any session its turns adopt, whatever the
// session's policy, and the second names `crew/lead`.
test("a run without --auto does not name an auto node whose attempt ends before its session exists", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const t = server()
  const lines: string[] = []

  const result = await deadline(
    run({
      client: t.client,
      directory,
      trusted: true,
      file: path.join(directory, "workflow.ts"),
      workflow: {
        name: "held",
        run: async (ctx) => {
          await ctx.agent("missing", {
            prompt: "go",
            worktree: false,
            model: "ollama/missing",
            permissions: "auto",
            onError: "continue",
          })
          return ctx.agent("second", { prompt: "go", worktree: false, permissions: "auto" })
        },
      },
      log: (line) => lines.push(line),
    }),
    t,
  )

  expect(result).toMatchObject({ status: "succeeded" })
  expect(lines).toContainEqual(expect.stringMatching(/^✗ missing: Model ollama\/missing is not available/))
  expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
  expect(heldLines(lines)).toEqual([
    "! This run was started without --auto, so these nodes that set permissions: auto run in the default mode, not in bypass, and what they ask is rejected: second. Run with --auto to let them run in bypass.",
  ])
}, FLOW_STALL_LIMIT)

test("a resume without --auto does not name a team member whose continued session kept bypass", async () => {
  const directory = await fs.mkdtemp(path.join(root, "run-"))
  const workflow = (maxRounds: number): Workflow => ({
    name: "held",
    run: (ctx) =>
      ctx.team("crew", {
        goal: "go",
        worktree: false,
        maxRounds,
        onError: "continue",
        members: { lead: { role: "lead", permissions: "auto" } },
      }),
  })
  const options = { directory, trusted: true, file: path.join(directory, "workflow.ts") }
  const original = server()
  const first = await deadline(
    run({ ...options, client: original.client, workflow: workflow(1), permissions: AUTO }),
    original,
  )
  expect(original.creates).toEqual([{ mode: "bypass", allowBypass: true }])
  const t = server()
  const lines: string[] = []

  await deadline(
    run({
      ...options,
      client: t.client,
      workflow: workflow(2),
      resume: (first as { id: string }).id,
      log: (line) => lines.push(line),
    }),
    t,
  )

  expect(lines).toContain("> crew/lead#2")
  expect(t.creates).toEqual([])
  expect(t.replies.map((reply) => reply.message)).toEqual([expect.stringMatching(/nobody is here/)])
  expect(heldLines(lines)).toEqual([])
}, FLOW_STALL_LIMIT)

// The root pre-check runs whenever a node would start in bypass (the coordinator decision of 11 Dec, §2a.1 step 2,
// class 7): `--auto` and a node that writes `auto` or sets nothing, as `workflowBypass` lists them for a YAML file, which
// is what `orb flow run` passes as `bypass`; a run that cannot be listed (`bypass` left out, a module or a suite) is taken
// to have one. A file-written `auto` with `--auto` stops before any session; `--auto` with only `reject` nodes runs; a
// file-written `auto` without `--auto` runs too, every node in default, as no node would start in bypass. Mutations:
// stop on `--auto` alone, and the `reject` row fails; drop `--auto` from the condition, and the row without it fails;
// ignore the listing, and the listed row stops nothing or the empty row stops.
const ROOT = { permissions: { bypass: false, bypass_reason: "environment" } }
const listedRows: ReadonlyArray<{
  readonly name: string
  readonly lines: ReadonlyArray<string>
  readonly auto: boolean
  readonly listed: boolean
  readonly stops: boolean
}> = [
  {
    name: "a file-written auto with --auto",
    lines: [REJECT, ...later, "    permissions: auto"],
    auto: true,
    listed: true,
    stops: true,
  },
  { name: "a node that sets nothing, with --auto", lines: [REJECT, ...later], auto: true, listed: true, stops: true },
  { name: "only reject nodes, with --auto", lines: [REJECT, ...later, REJECT], auto: true, listed: true, stops: false },
  {
    name: "a file-written auto without --auto",
    lines: [REJECT, ...later, "    permissions: auto"],
    auto: false,
    listed: true,
    stops: false,
  },
  {
    name: "only reject nodes, with --auto, and no listing",
    lines: [REJECT, ...later, REJECT],
    auto: true,
    listed: false,
    stops: true,
  },
]
for (const row of listedRows)
  test(`a run on a root server ${row.stops ? "stops before its first node" : "runs every node in default"}: ${row.name}`, async () => {
    const file = await flowFile([...row.lines])
    const t = server()

    const outcome = await run({
      client: { ...t.client, config: { effective: async () => ROOT } } as unknown as OrbitClient,
      trusted: true,
      directory: path.dirname(file),
      file,
      workflow: await loadWorkflow(file),
      ...(row.auto ? { permissions: AUTO } : {}),
      ...(row.listed ? { bypass: await workflowBypass(file) } : {}),
    }).catch((error: unknown) => error)

    if (row.stops) {
      expect(outcome).toBeInstanceOf(EnvironmentStop)
      expect(t.creates).toEqual([])
      return
    }
    expect(outcome).toMatchObject({ status: "succeeded" })
    expect(t.creates).toEqual([
      { mode: "default", allowBypass: undefined },
      { mode: "default", allowBypass: undefined },
    ])
  })

// What `workflowBypass` gives `orb flow run` for the two shapes the rows above do not cover, on the same root server
// with `--auto`: a node that opens no session (a gate) is not one that can start in bypass, so a file whose only other
// node writes `reject` runs to its gate; and a module, whose nodes are known only once it runs, cannot be listed, so its
// run is taken to have such a node and stops before its first, even when that node writes `reject` (the recorded limit).
// Mutations: list every node whatever its type, and the gate row stops; list a module as having no node, and the module
// row runs.
for (const row of [
  {
    name: "a YAML file whose other node is a gate runs to the gate",
    file: "workflow.yaml",
    lines: [REJECT, "  - id: wait", "    type: gate", "    needs: [a]", "    message: go on?"],
    stops: false,
  },
  { name: "a module stops before its first node, as it cannot be listed", file: "workflow.ts", lines: [], stops: true },
])
  test(`a run on a root server with --auto: ${row.name}`, async () => {
    const directory = await fs.mkdtemp(path.join(root, "run-"))
    const file = path.join(directory, row.file)
    await Bun.write(
      file,
      row.file.endsWith(".yaml")
        ? ["name: w", "nodes:", "  - id: a", "    prompt: go", "    worktree: false", ...row.lines, ""].join("\n")
        : "export default {}\n",
    )
    const t = server()

    const outcome = await run({
      client: { ...t.client, config: { effective: async () => ROOT } } as unknown as OrbitClient,
      trusted: true,
      directory,
      file,
      workflow: row.file.endsWith(".yaml")
        ? await loadWorkflow(file)
        : {
            name: "w",
            run: (ctx) => ctx.agent("a", { prompt: "go", worktree: false, permissions: "reject" }),
          },
      permissions: AUTO,
      bypass: await workflowBypass(file),
    }).catch((error: unknown) => error)

    if (row.stops) {
      expect(outcome).toBeInstanceOf(EnvironmentStop)
      expect(t.creates).toEqual([])
      return
    }
    expect(outcome).toMatchObject({ status: "waiting" })
    expect(t.creates).toEqual([{ mode: "default", allowBypass: undefined }])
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
    await run({
      client: t.client,
      trusted: true,
      directory,
      file,
      workflow: await loadWorkflow(file),
      permissions: AUTO,
    })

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
}, FLOW_STALL_LIMIT)
