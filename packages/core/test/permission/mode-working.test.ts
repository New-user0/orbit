import { describe, expect } from "bun:test"
import path from "path"
import { Effect, Fiber, Layer } from "effect"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { PermissionSaved } from "@orbit/core/permission/saved"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Project } from "@orbit/core/project"
import { ProjectTable } from "@orbit/core/project/sql"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionTable } from "@orbit/core/session/sql"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionStore } from "@orbit/core/session/store"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { until } from "../lib/permission-mode-transform"

// permissions-7-p1: what the mode transform reads besides the mode. The session is in the mode the stand-in reader gives
// (`PermissionMode.Reader` is what the mode service installs), so each row decides one thing on Permission alone: which
// folders are working directories for accept-edits, and that the `allowed` probe applies the same stages as `ask`.

const root = path.parse(process.cwd()).root
// A session folder below a worktree that is the root of the drive, as a repository at `C:\` or `/` makes one.
const folder = path.join(root, "orbit-mode-working", "sub")
const sessionID = Session.ID.make("ses_mode_working")
const state: { mode: Permission.Request["mode"] } = { mode: "accept-edits" }

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionStore.node,
      PermissionSaved.node,
      Agent.node,
      PluginHooks.node,
      ManagedPolicy.node,
      Permission.node,
      Global.node,
    ]),
    [
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(
            location({ directory: AbsolutePath.make(folder) }, { projectDirectory: AbsolutePath.make(root) }),
          ),
        ),
      ),
      PermissionMode.readerNode.replace(
        Layer.succeed(
          PermissionMode.Reader,
          PermissionMode.Reader.of({
            install: () => Effect.void,
            resolve: () =>
              Effect.succeed(
                state.mode === undefined ? undefined : { root: sessionID, rootMode: state.mode, chain: [sessionID] },
              ),
          }),
        ),
      ),
    ],
  ),
)

const setup = (rules: Permission.Ruleset) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(root), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "mode-working",
        directory: folder,
        title: "mode working",
        version: "test",
        agent: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) =>
      editor.update(Agent.ID.make("test"), (agent) => {
        agent.permissions = [...rules]
      }),
    )
  })

const traits = { readOnly: false, requiresUserInteraction: false, mcp: false }
const edit = (resource: string): Permission.AssertInput => ({
  id: Permission.ID.create(),
  sessionID,
  action: "Edit",
  resources: [resource],
  traits,
})

/** `ask`, then the question it left is rejected, so the next row starts with none. */
const decide = (input: Permission.AssertInput) =>
  Effect.gen(function* () {
    const permission = yield* Permission.Service
    const result = yield* permission.ask(input)
    if (result.effect === "ask") yield* permission.reply({ requestID: result.id, reply: "reject" })
    return result.effect
  })

describe("permissions-7-p1: the working directories of accept-edits", () => {
  // Mutation: keep a worktree at the root of a drive as a working directory (the row outside the session folder reads
  // allow).
  it.effect("a worktree at the root of a drive is no working directory", () =>
    Effect.gen(function* () {
      state.mode = "accept-edits"
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
      expect({
        "in the session folder": yield* decide(edit("notes.txt")),
        "elsewhere on the drive": yield* decide(edit(path.join(root, "orbit-mode-working-elsewhere", "x.txt"))),
      }).toEqual({ "in the session folder": "allow", "elsewhere on the drive": "ask" })
    }),
  )
})

describe("permissions-7-p1: a pending question keeps what decides it", () => {
  // The re-check after a mode change decides a question with the inputs it was asked with: a shell command that
  // ShellGuard found to be file-system commands inside the working directories (`fileEdit`) settles when the session
  // moves to accept-edits, and the same command without that finding stays pending. Mutation: leave `fileEdit` off the
  // pending question (the first stays pending).
  it.live("a shell question that ShellGuard found to edit files inside settles on accept-edits", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([Agent.postureRule({ action: "Bash", resource: "*", effect: "ask" })])
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      const shell = (fileEdit: boolean): Permission.AssertInput => ({
        id: Permission.ID.create(),
        sessionID,
        action: "Bash",
        resources: [fileEdit ? "mkdir made" : "ls"],
        traits,
        ...(fileEdit ? { fileEdit } : {}),
      })
      const edits = shell(true)
      const other = shell(false)
      const settled = yield* Effect.forEach([edits, other], (input) =>
        permission.assert(input).pipe(Effect.exit, Effect.forkChild),
      )
      const pending = () => permission.forSession(sessionID).pipe(Effect.map((list) => list.map((item) => item.id)))
      yield* until(pending().pipe(Effect.map((list) => list.length === 2)))
      state.mode = "accept-edits"
      yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID, mode: "accept-edits", source: "api" })
      yield* Fiber.join(settled[0]!).pipe(Effect.timeout("20 seconds"))
      expect(yield* pending()).toEqual([other.id!])
      yield* permission.reply({ requestID: other.id!, reply: "reject" })
    }),
  )
})

describe("permissions-7-p1: the probes apply the mode", () => {
  // `allowed` runs the same stages as `ask` without the hooks: bypass lifts the fallthrough ask for it too, don't-ask
  // refuses it, and with no mode read nothing changes. Mutation: leave the mode stage out of `allowed`.
  it.effect("allowed reads the lift and the refusal as ask does", () =>
    Effect.gen(function* () {
      yield* setup([])
      const permission = yield* Permission.Service
      const rows: Record<string, boolean> = {}
      for (const mode of ["bypass", "dont-ask", undefined] as const) {
        state.mode = mode
        rows[mode ?? "no mode read"] = yield* permission.allowed(edit("notes.txt"))
      }
      expect(rows).toEqual({ bypass: true, "dont-ask": false, "no mode read": false })
    }),
  )
})
