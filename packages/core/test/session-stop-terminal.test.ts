import { describe, expect } from "bun:test"
import path from "path"
import { eq } from "drizzle-orm"
import { Context, Effect, Exit, Layer, Schedule, Scope, Stream } from "effect"
import { TestLLM } from "@orbit/ai/testing"
import { Agent } from "@orbit/core/agent"
import { Database } from "@orbit/core/database/database"
import { Form } from "@orbit/core/form"
import { Instance } from "@orbit/core/instance"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionTable } from "@orbit/core/session/sql"
import { modeServer, modeServerFiles } from "./fixture/mode-server"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { FAILED_EVENT, INTERRUPTED_EVENT, SUCCEEDED_EVENT, eventRows } from "./lib/permission-run"

// How a busy period ends, by the way it was stopped, through the real Session, Permission, Form, execution and restart
// services over one database file. A busy period that a person ended (a declined call, a dismissed question, an
// interrupt) releases its execution claim, so a restart does not resume it; only a server that stops mid-step keeps the
// claim, and the next server resumes the turn. Each row drives its entry point on the first server, reads the terminal
// it published and the claim it left, then builds a second server over the same files and runs startup recovery.
//
// Mutation: put back `reason ?? "shutdown"` in `SessionExecution.terminal` (the default that read every interruption
// nobody asked the coordinator for as a shutdown). The decline and dismissal rows then end as shutdown, keep the claim
// and are resumed after the restart.

const it = testEffect(Layer.empty)

type Server = Context.Context<Session.Service | Instance.Service | Database.Service>

const question = {
  questions: [
    {
      question: "Which file should hold the notes?",
      header: "File",
      options: [
        { label: "notes.txt", description: "A plain text file" },
        { label: "notes.md", description: "A Markdown file" },
      ],
    },
  ],
}

const rows: ReadonlyArray<{
  readonly name: string
  readonly config?: Record<string, unknown>
  /** The model's first response, given the file it writes. */
  readonly call: (target: string) => TestLLM.Response
  /** What the person, or the server, does once the call waits. */
  readonly act: (server: Server, session: Session.Info, stop: Scope.Closeable) => Effect.Effect<void>
  readonly ends: { readonly type: "succeeded" } | { readonly type: "interrupted"; readonly reason: string }
  readonly claim: "released" | "kept"
}> = [
  {
    name: "a declined permission question",
    config: { permissions: [{ action: "Edit", resource: "*", effect: "ask" }] },
    call: (target) => TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" }),
    act: (server, session) =>
      permissions(server, session).pipe(
        Effect.flatMap((permission) =>
          asked(permission.list()).pipe(
            Effect.flatMap((request) => permission.reply({ requestID: request.id, reply: "reject" })),
          ),
        ),
        Effect.orDie,
      ),
    ends: { type: "interrupted", reason: "user" },
    claim: "released",
  },
  {
    name: "a dismissed question form",
    call: () => TestLLM.tool("call-ask", "AskUserQuestion", question),
    act: (server, session) =>
      forms(server, session).pipe(
        Effect.flatMap((form) =>
          asked(form.list({ sessionID: session.id })).pipe(Effect.flatMap((pending) => form.cancel(pending.id))),
        ),
        Effect.orDie,
      ),
    ends: { type: "interrupted", reason: "user" },
    claim: "released",
  },
  // A rejection with feedback, a dismissal with a message and a hook's block are answers the model reads, so the turn
  // goes on and the busy period succeeds.
  {
    name: "a permission question rejected with feedback",
    config: { permissions: [{ action: "Edit", resource: "*", effect: "ask" }] },
    call: (target) => TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" }),
    act: (server, session) =>
      permissions(server, session).pipe(
        Effect.flatMap((permission) =>
          asked(permission.list()).pipe(
            Effect.flatMap((request) =>
              permission.reply({ requestID: request.id, reply: "reject", message: "Write it to notes.md" }),
            ),
          ),
        ),
        Effect.orDie,
      ),
    ends: { type: "succeeded" },
    claim: "released",
  },
  {
    name: "a question form dismissed with a message",
    call: () => TestLLM.tool("call-ask", "AskUserQuestion", question),
    act: (server, session) =>
      forms(server, session).pipe(
        Effect.flatMap((form) =>
          asked(form.list({ sessionID: session.id })).pipe(
            Effect.flatMap((pending) => form.cancel(pending.id, { message: "Pick one yourself" })),
          ),
        ),
        Effect.orDie,
      ),
    ends: { type: "succeeded" },
    claim: "released",
  },
  {
    name: "a call a PreToolUse hook blocks",
    config: { hooks: { PreToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "exit 2" }] }] } },
    call: (target) => TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" }),
    act: () => Effect.void,
    ends: { type: "succeeded" },
    claim: "released",
  },
  {
    name: "the person's interrupt",
    call: () => Stream.never,
    act: (server, session) => Context.get(server, Session.Service).interrupt(session.id).pipe(Effect.asVoid),
    ends: { type: "interrupted", reason: "user" },
    claim: "released",
  },
  // Control: the one stop that keeps the claim.
  {
    name: "a server that stops mid-step",
    call: () => Stream.never,
    act: (_server, _session, stop) => Scope.close(stop, Exit.void),
    ends: { type: "interrupted", reason: "shutdown" },
    claim: "kept",
  },
]

describe("how a busy period ends, by what stopped it", () => {
  for (const row of rows)
    it.live(
      `${row.name}: ${row.ends.type === "interrupted" ? `interrupted (${row.ends.reason})` : row.ends.type}, claim ${row.claim}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const location = yield* modeServerFiles(root, row.config ?? {})
          const target = path.join(location.directory, "notes.txt")

          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          yield* first.push(row.call(target))
          yield* first.always(TestLLM.text("Done.", "text-done"))
          const before = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(before, Exit.void))
          const running = yield* Layer.buildWithScope(modeServer(root, first), before)
          const sessions = Context.get(running, Session.Service)
          // A session with a title of its own asks the model for none, so the model sees only the steps.
          const created = yield* sessions.create({ location, agent: Agent.ID.make("build"), title: "Stop" })
          yield* sessions.prompt({ sessionID: created.id, text: "Write notes.txt" })
          yield* first.wait(1)
          yield* row.act(running, created, before)
          if (row.claim === "released") yield* sessions.wait(created.id)
          yield* Scope.close(before, Exit.void)

          // A restart over the same files: what the first server left, then startup recovery, which resumes only a
          // claimed turn.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          yield* second.always(TestLLM.text("Resumed.", "text-resumed"))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(modeServer(root, second), after)
          const db = Context.get(restarted, Database.Service).db
          const terminal = (yield* eventRows(db, created.id))
            .filter((event) => [SUCCEEDED_EVENT, FAILED_EVENT, INTERRUPTED_EVENT].includes(event.type))
            .map((event) =>
              event.type === INTERRUPTED_EVENT
                ? { type: "interrupted", reason: (event.data as { readonly reason: string }).reason }
                : { type: event.type === SUCCEEDED_EVENT ? "succeeded" : "failed" },
            )
          expect(terminal).toEqual([row.ends])
          expect(yield* claimed(db, created.id)).toBe(row.claim === "kept")
          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          expect(yield* resumeAttempts(db, created.id)).toBe(row.claim === "kept" ? 1 : 0)
          if (row.claim === "kept") yield* second.wait(1)
          yield* Context.get(restarted, Session.Service).wait(created.id)
          expect((yield* second.requests()).length).toBe(row.claim === "kept" ? 1 : 0)
        }),
      CORE_STALL_LIMIT,
    )
})

const permissions = (server: Server, session: Session.Info) =>
  Context.get(server, Instance.Service).provide(session)(Permission.Service.use(Effect.succeed))

const forms = (server: Server, session: Session.Info) =>
  Context.get(server, Instance.Service).provide(session)(Form.Service.use(Effect.succeed))

/** The first item a list holds, once it holds one. */
const asked = <A>(list: Effect.Effect<ReadonlyArray<A>>) =>
  list.pipe(
    Effect.repeat({ until: (items) => items.length > 0, schedule: Schedule.spaced("20 millis") }),
    Effect.map((items) => items[0]!),
  )

const claimed = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.claimed !== null && row?.claimed !== undefined),
    )

const resumeAttempts = (db: Database.Interface["db"], sessionID: Session.ID) =>
  db
    .select({ attempts: SessionTable.resume_attempts })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.attempts ?? 0),
    )
