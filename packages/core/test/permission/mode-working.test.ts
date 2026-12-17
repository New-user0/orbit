import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { FSUtil } from "@orbit/util/fs-util"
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
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { until } from "../lib/permission-mode-transform"
import { rooted } from "../lib/path-rules"

// permissions-7-p1: what the mode transform reads besides the mode. The session is in the mode the stand-in reader gives
// (`PermissionMode.Reader` is what the mode service installs), so each row decides one thing on Permission alone: which
// folders are working directories for accept-edits, and that the `allowed` probe applies the same stages as `ask`.

const root = path.parse(process.cwd()).root
// A session folder below a worktree that is the root of the drive, as a repository at `C:\` or `/` makes one.
const folder = path.join(root, "orbit-mode-working", "sub")
const sessionID = Session.ID.make("ses_mode_working")
// A session whose root the stand-in reader does not know, as a session that was removed reads.
const unknown = Session.ID.make("ses_mode_working_unknown")
const state: {
  mode: Permission.Request["mode"]
  /** Holds the `at`-th read of a session's mode, once it has read the mode, until released. */
  hold?: {
    readonly sessionID: Session.ID
    readonly at: number
    reads: number
    readonly entered: Deferred.Deferred<void>
    readonly release: Deferred.Deferred<void>
  }
} = { mode: "accept-edits" }

const stack = (directory: string, projectDirectory: string) =>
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
            location(
              { directory: AbsolutePath.make(directory) },
              { projectDirectory: AbsolutePath.make(projectDirectory) },
            ),
          ),
        ),
      ),
      PermissionMode.readerNode.replace(
        Layer.succeed(
          PermissionMode.Reader,
          PermissionMode.Reader.of({
            install: () => Effect.void,
            resolve: (id) => {
              const read =
                state.mode === undefined || id === unknown
                  ? undefined
                  : { root: sessionID, rootMode: state.mode, chain: [sessionID] }
              const hold = state.hold
              if (hold === undefined || hold.sessionID !== id || ++hold.reads !== hold.at) return Effect.succeed(read)
              return Deferred.succeed(hold.entered, undefined).pipe(
                Effect.andThen(Deferred.await(hold.release)),
                Effect.as(read),
              )
            },
          }),
        ),
      ),
    ],
  )

const it = testEffect(stack(folder, root))

const setup = (rules: Permission.Ruleset, sessions: ReadonlyArray<Session.ID> = [sessionID]) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(root), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    for (const id of sessions)
      yield* db
        .insert(SessionTable)
        .values({
          id,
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

  // A session folder that is the root of a drive is no working directory either, as ShellGuard leaves it out for the
  // shell (`Permission.workingDirectories`, which both use), so a file tool and the shell agree on every place (class 3).
  // The project's own folder still is one. Mutation: keep a session folder at the root of a drive (the first two rows
  // read allow).
  it.live("a session folder at the root of a drive is no working directory", () =>
    Effect.gen(function* () {
      const project = path.join(root, "orbit-mode-working", "project")
      const decided = yield* Effect.gen(function* () {
        state.mode = "accept-edits"
        yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
        return {
          "in the session folder": yield* decide(edit("notes.txt")),
          "elsewhere on the drive": yield* decide(edit(path.join(root, "orbit-mode-working-elsewhere", "x.txt"))),
          "in the project's folder": yield* decide(edit(path.join(project, "x.txt"))),
        }
      }).pipe(Effect.provide(stack(root, project), { local: true }))
      expect(decided).toEqual({
        "in the session folder": "ask",
        "elsewhere on the drive": "ask",
        "in the project's folder": "allow",
      })
      expect(Permission.workingDirectories([root, project, path.parse(project).root])).toEqual([project])
    }),
  )

  // The registry gate asks about a tool that does not ask for itself with the resource `*`, which names no place, so such
  // a tool declared as an edit is not lifted by accept-edits for being in the working directories: it can write
  // anywhere. Bypass lifts it, as it lifts every ask nobody wrote. Mutation: read `*` as a place (the accept-edits row
  // reads allow).
  it.effect("the registry gate's `*` is no place in them", () =>
    Effect.gen(function* () {
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
      const gate = (): Permission.AssertInput => ({ ...edit("*"), save: ["*"] })
      state.mode = "accept-edits"
      const accepted = yield* decide(gate())
      state.mode = "bypass"
      expect({ "accept-edits": accepted, bypass: yield* decide(gate()) }).toEqual({
        "accept-edits": "ask",
        bypass: "allow",
      })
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

describe("permissions-7 T8: a question made after a selection's re-check pass listed the pending ones", () => {
  // Forced timing. A check has read the mode for the last time before its question is made (default) and is held there,
  // in the stand-in reader, while the root moves to bypass and that selection's re-check pass runs: the pass lists the
  // pending questions without this one (the root's own question, which the pass settles, shows the pass is over). Once
  // released, the question is pending under a mode that no longer holds, and no later event comes. Permission reads the
  // mode again once the question is pending and decides it again, so it settles as allowed. Mutation: drop that read (the
  // held question stays pending).
  it.live("is decided again once it is pending", () =>
    Effect.gen(function* () {
      const late = Session.ID.make("ses_mode_working_late")
      state.mode = "default"
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })], [sessionID, late])
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      const pending = (id: Session.ID) =>
        permission.forSession(id).pipe(Effect.map((list) => list.map((item) => item.id)))
      const barrier = yield* permission.assert(edit("barrier.txt")).pipe(Effect.exit, Effect.forkChild)
      yield* until(pending(sessionID).pipe(Effect.map((list) => list.length === 1)))

      const hold = {
        sessionID: late,
        at: 2,
        reads: 0,
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      }
      state.hold = hold
      const question = { ...edit("late.txt"), sessionID: late }
      const asked = yield* permission.assert(question).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(hold.entered).pipe(Effect.timeout("20 seconds"))
      state.mode = "bypass"
      yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID, mode: "bypass", source: "api" })
      expect(Exit.isSuccess(yield* Fiber.join(barrier).pipe(Effect.timeout("20 seconds")))).toBe(true)
      expect(yield* pending(late)).toEqual([])
      yield* Deferred.succeed(hold.release, undefined)
      const exit = yield* Fiber.join(asked).pipe(
        Effect.timeoutOption("20 seconds"),
        Effect.ensuring(Effect.sync(() => void (state.hold = undefined))),
      )
      if (exit._tag === "None") yield* permission.reply({ requestID: question.id!, reply: "reject" })
      expect(exit._tag === "Some" && Exit.isSuccess(exit.value)).toBe(true)
    }),
  )

  // The same window for `ask`, which returns once its question is pending: the question it leaves is settled as allowed
  // once, and none is left for a person. Mutation: drop that read in `ask` (the question stays pending).
  it.live("is decided again once it is pending, when ask made it", () =>
    Effect.gen(function* () {
      const late = Session.ID.make("ses_mode_working_late_ask")
      state.mode = "default"
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })], [sessionID, late])
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      const pending = (id: Session.ID) =>
        permission.forSession(id).pipe(Effect.map((list) => list.map((item) => item.id)))
      const replies: string[] = []
      const unsubscribe = yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type !== Permission.Event.Replied.type) return
          const data = event.data as { sessionID: Session.ID; reply: string }
          if (data.sessionID === late) replies.push(data.reply)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const barrier = yield* permission.assert(edit("barrier.txt")).pipe(Effect.exit, Effect.forkChild)
      yield* until(pending(sessionID).pipe(Effect.map((list) => list.length === 1)))

      const hold = {
        sessionID: late,
        at: 2,
        reads: 0,
        entered: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      }
      state.hold = hold
      const question = { ...edit("late.txt"), sessionID: late }
      const asked = yield* permission.ask(question).pipe(Effect.forkChild)
      yield* Deferred.await(hold.entered).pipe(Effect.timeout("20 seconds"))
      state.mode = "bypass"
      yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID, mode: "bypass", source: "api" })
      expect(Exit.isSuccess(yield* Fiber.join(barrier).pipe(Effect.timeout("20 seconds")))).toBe(true)
      expect(yield* pending(late)).toEqual([])
      yield* Deferred.succeed(hold.release, undefined)
      const result = yield* Fiber.join(asked).pipe(
        Effect.timeout("20 seconds"),
        Effect.ensuring(Effect.sync(() => void (state.hold = undefined))),
      )
      const left = yield* pending(late)
      for (const id of left) yield* permission.reply({ requestID: id, reply: "reject" })
      expect({ effect: result.effect, left }).toEqual({ effect: "ask", left: [] })
      yield* until(Effect.sync(() => replies.length > 0)).pipe(Effect.timeout("20 seconds"))
      expect(replies).toEqual(["once"])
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

describe("permissions-7-p1: the working directories as the disk has them", () => {
  // A session folder reached through a link is a working directory both as written and where the link leads, since
  // FileAccess names an edit by both: the resource as written, its lead as the disk has it. Mutation: keep the working
  // directories as written only (the edit asks).
  it.live("a session folder reached through a link", () =>
    Effect.gen(function* () {
      const tmp = (yield* tmpdirScoped()).path
      const target = path.join(tmp, "real")
      const linked = path.join(tmp, "linked")
      yield* Effect.promise(async () => {
        await fs.mkdir(target)
        await fs.symlink(target, linked, process.platform === "win32" ? "junction" : "dir")
      })
      const decided = yield* Effect.gen(function* () {
        state.mode = "accept-edits"
        yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
        const lead = path.join(FSUtil.normalizePath(yield* Effect.promise(() => fs.realpath(target))), "notes.txt")
        return yield* decide({ ...edit("notes.txt"), leads: { "notes.txt": [lead] } })
      }).pipe(Effect.provide(stack(linked, linked), { local: true }))
      expect(decided).toBe("allow")
    }),
  )
})

describe("permissions-7-p1: what a mode lifts", () => {
  // A mode decides each resource of a question: one that a rule allows stays allowed beside one that the mode lifts. The
  // shell's finding (`fileEdit`) lifts only a shell question, never the folder question. Mutations: read an allowed
  // resource as one the mode cannot lift (the two-file row asks); let `fileEdit` lift a question that is not the shell's
  // (the folder row reads allow).
  it.effect("an allowed resource beside a lifted one, and the shell's finding on another question", () =>
    Effect.gen(function* () {
      yield* setup([
        Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" }),
        { action: "Edit", resource: "kept.txt", effect: "allow" },
      ])
      const finding = (action: string, resource: string): Permission.AssertInput => ({
        id: Permission.ID.create(),
        sessionID,
        action,
        resources: [resource],
        traits,
        fileEdit: true,
      })
      state.mode = "bypass"
      const both = yield* decide({ ...edit("kept.txt"), resources: ["kept.txt", "notes.txt"] })
      state.mode = "accept-edits"
      expect({
        "an allowed file and a posture ask in bypass": both,
        "the shell, with its finding, in accept-edits": yield* decide(finding("Bash", "mkdir made")),
        "the folder question, with the finding, in accept-edits": yield* decide(
          finding("external_directory", path.join(root, "orbit-mode-working-elsewhere", "*")),
        ),
      }).toEqual({
        "an allowed file and a posture ask in bypass": "allow",
        "the shell, with its finding, in accept-edits": "allow",
        "the folder question, with the finding, in accept-edits": "ask",
      })
    }),
  )

  // Each resource of a check is lifted by its own place: an edit that names a file in the session folder and one outside
  // the working directories still asks in accept-edits, in either order. Mutation: decide every resource by the first
  // one's place (the row that names the inside file first reads allow).
  it.effect("each resource of an edit by its own place", () =>
    Effect.gen(function* () {
      state.mode = "accept-edits"
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
      const outside = path.join(root, "orbit-mode-working-elsewhere", "x.txt")
      expect({
        "inside alone": yield* decide(edit("notes.txt")),
        "inside, then outside": yield* decide({ ...edit("notes.txt"), resources: ["notes.txt", outside] }),
        "outside, then inside": yield* decide({ ...edit("notes.txt"), resources: [outside, "notes.txt"] }),
      }).toEqual({ "inside alone": "allow", "inside, then outside": "ask", "outside, then inside": "ask" })
    }),
  )
})

describe("permissions-7-p1: the traits a check is decided by", () => {
  // A check that names its own traits is decided by them; one that names none takes those of the tool call it is made in
  // (`Permission.CallTraits`), and with neither it gets the strict answer (class 7). Mutation: let the call's traits
  // replace those a check names (the first row asks).
  it.effect("a check's own traits, else the call's, else none", () =>
    Effect.gen(function* () {
      state.mode = "bypass"
      yield* setup([])
      const person = { ...traits, requiresUserInteraction: true }
      const bare = (): Permission.AssertInput => ({
        id: Permission.ID.create(),
        sessionID,
        action: "Edit",
        resources: ["notes.txt"],
      })
      const within = (call: Permission.Traits) => Effect.provideService(Permission.CallTraits, call)
      expect({
        "its own, in a call that needs a person": yield* decide(edit("notes.txt")).pipe(within(person)),
        "none, in a call that needs a person": yield* decide(bare()).pipe(within(person)),
        "none, in a call that needs nobody": yield* decide(bare()).pipe(within(traits)),
        "none, outside a call": yield* decide(bare()),
      }).toEqual({
        "its own, in a call that needs a person": "allow",
        "none, in a call that needs a person": "ask",
        "none, in a call that needs nobody": "allow",
        "none, outside a call": "ask",
      })
    }),
  )
})

describe("permissions-7-p1: an event whose root is not known", () => {
  // A mode event for a session whose root cannot be read (one that was removed) decides nothing, not even a question
  // whose own root cannot be read either. Mutation: drop that guard (the unknown session's question, which the rules now
  // allow, is settled by it).
  it.live("settles nothing", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([], [sessionID, unknown])
      const permission = yield* Permission.Service
      const bus = yield* Bus.Service
      const stray = { ...edit("stray.txt"), sessionID: unknown }
      const known = edit("known.txt")
      const asked = yield* Effect.forEach([stray, known], (input) =>
        permission.assert(input).pipe(Effect.exit, Effect.forkChild),
      )
      const pending = (id: Session.ID) =>
        permission.forSession(id).pipe(Effect.map((list) => list.map((item) => item.id)))
      yield* until(
        Effect.all([pending(unknown), pending(sessionID)]).pipe(
          Effect.map((lists) => lists.every((list) => list.length === 1)),
        ),
      )
      // Every edit is allowed from now on, so a re-check of either question settles it.
      yield* setup([{ action: "Edit", resource: "*", effect: "allow" }], [])
      yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID: unknown, mode: "bypass", source: "api" })
      // The re-checks run one event at a time, so the known root's question settling is the barrier.
      yield* bus.publish(SessionEvent.PermissionModeSelected, { sessionID, mode: "default", source: "api" })
      yield* Fiber.join(asked[1]!).pipe(Effect.timeout("20 seconds"))
      expect(yield* pending(unknown)).toEqual([stray.id!])
      yield* permission.reply({ requestID: stray.id!, reply: "reject" })
    }),
  )
})

describe("permissions-7-p1: the mode reader", () => {
  // The mode service installs its `resolve` for as long as its scope is open. Before any install and after the scope
  // closes the reader reads no mode, and closing the scope of an earlier install leaves a later one in place. Mutation:
  // keep a resolve after its scope closes (the read after the last close finds a mode).
  it.effect("reads the resolve installed while its scope is open", () =>
    Effect.gen(function* () {
      const reader = yield* PermissionMode.Reader
      const reading = (mode: NonNullable<Permission.Request["mode"]>) => () =>
        Effect.succeed({ root: sessionID, rootMode: mode, chain: [sessionID] })
      const read = () => reader.resolve(sessionID).pipe(Effect.map((resolved) => resolved?.rootMode))
      const before = yield* read()
      const first = yield* Scope.make()
      const second = yield* Scope.make()
      yield* reader.install(reading("bypass")).pipe(Scope.provide(first))
      const installed = yield* read()
      yield* reader.install(reading("dont-ask")).pipe(Scope.provide(second))
      yield* Scope.close(first, Exit.void)
      const replaced = yield* read()
      yield* Scope.close(second, Exit.void)
      expect({ before, installed, replaced, after: yield* read() }).toEqual({
        before: undefined,
        installed: "bypass",
        replaced: "dont-ask",
        after: undefined,
      })
    }).pipe(Effect.provide(AppNodeBuilder.build(PermissionMode.readerNode, []), { local: true })),
  )
})

describe("permissions-7-p1: a hook's allow", () => {
  // A plugin hook's allow answers an ask that nobody wrote, a posture-marked one included, and never one that a rule
  // wrote, in default as in every mode. Mutation: count a posture ask as written (the posture row asks).
  it.effect("answers the posture ask and keeps the written one", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([
        Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" }),
        { action: "Edit", resource: "written.txt", effect: "ask" },
      ])
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("permission", "evaluate", (event) => Effect.sync(() => void (event.effect = "allow")))
      expect({ posture: yield* decide(edit("notes.txt")), written: yield* decide(edit("written.txt")) }).toEqual({
        posture: "allow",
        written: "ask",
      })
    }),
  )

  // A hook that asks about a call the mode allowed is asked once: the mode is read again after the hooks only to decide an
  // ask that the rules gave, which this one is not. Mutation: decide every remaining ask by that reading (the hook runs
  // twice, handed the same allow).
  it.effect("asks once about a call that the mode allowed", () =>
    Effect.gen(function* () {
      state.mode = "bypass"
      yield* setup([Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" })])
      const hooks = yield* PluginHooks.Service
      const handed: Array<string> = []
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.sync(() => {
          if (!event.resources.includes("hooked.txt")) return
          handed.push(event.effect)
          event.effect = "ask"
        }),
      )
      expect({ decided: yield* decide(edit("hooked.txt")), handed }).toEqual({ decided: "ask", handed: ["allow"] })
    }),
  )

  // No mode lifts an ask that a rule wrote, so the hooks are handed it as an ask in bypass too, while the posture ask
  // beside it is handed as the allow bypass makes it. Mutation: let a mode lift a written ask (the hooks are handed an
  // allow for it).
  it.effect("is handed a written ask as an ask in bypass", () =>
    Effect.gen(function* () {
      state.mode = "bypass"
      yield* setup([
        Agent.postureRule({ action: "Edit", resource: "*", effect: "ask" }),
        { action: "Edit", resource: "written.txt", effect: "ask" },
      ])
      const hooks = yield* PluginHooks.Service
      const handed: Record<string, string> = {}
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.sync(() => void (handed[event.resources.join(",")] = event.effect)),
      )
      expect({
        decided: { posture: yield* decide(edit("notes.txt")), written: yield* decide(edit("written.txt")) },
        handed,
      }).toEqual({
        decided: { posture: "allow", written: "ask" },
        handed: { "notes.txt": "allow", "written.txt": "ask" },
      })
    }),
  )
})

// permissions-3a-p2, the coordinator's correction of 12 Dec (the owner's rule of 14 Oct, restated after the round-5
// redesign and again after review round 6): a shell command whose words ShellGuard cannot place
// (`AssertInput.unplaced`) is decided in this order. A deny of the whole text or of a fragment denies; a rule for the
// whole text exactly decides; otherwise it asks with no "always", and bypass and an allow of the whole tool (no
// specifier) lift that ask, while a prefix allow, in any list, does not. The placed request beside it is the control.
describe("permissions-3a-p2: what lifts a shell command whose words cannot be placed", () => {
  const whole = "for i in 1 2; do cat s; cd sub; done"
  const shell = (unplaced: boolean, save: string[] = ["for *"]): Permission.AssertInput => ({
    id: Permission.ID.create(),
    sessionID,
    action: "Bash",
    resources: [whole, "cat s", "cd sub"],
    save,
    traits,
    ...(unplaced ? { unplaced: true } : {}),
  })
  const bash = (resource: string, effect: Permission.Rule["effect"] = "allow"): Permission.Rule => ({
    action: "Bash",
    resource,
    effect,
  })
  // The same rules in the native syntax (permissions-17), as a config document's loader writes them.
  const native = (resource: string): Permission.Rule => ({
    action: "Bash",
    resource,
    effect: "allow",
    origin: { source: "config", scope: "project", syntax: "native" },
  })
  // A prefix allow of every part: it allows the placed request.
  const prefixes = [bash("for *"), bash("cat *"), bash("cd *")]
  const modes = ["default", "accept-edits", "plan", "auto", "bypass", "dont-ask"] as const
  const lifted = { default: "allow", "accept-edits": "allow", plan: "allow", auto: "allow", bypass: "allow", "dont-ask": "allow" }
  const asked = { default: "ask", "accept-edits": "ask", plan: "ask", auto: "ask", bypass: "allow", "dont-ask": "deny" }
  const each = Effect.fnUntraced(function* () {
    const decided: Record<string, unknown> = {}
    for (const mode of modes) {
      state.mode = mode
      decided[mode] = yield* decide(shell(true))
    }
    state.mode = "default"
    return { unplaced: decided, placed: yield* decide(shell(false)) }
  })

  // Mutations: `placeable` that keeps a prefix allow (the prefix row reads allow in every mode); the ask made
  // bypass-immune again (`ruled` asks for every unplaced request: the bypass column reads ask); `exactly` that keeps every
  // resource (the exact rows ask); `exact` that reads a native rule as a legacy one (the native whole-text row asks) or
  // that takes a native pattern for an exact rule (the native pattern row is lifted). Test gate on db619fec: an ask
  // someone wrote for a part is no allow, so it stays and holds in bypass as it does for a placed command. Mutation:
  // `placeable` that sets aside every rule but a deny (the prefix ask row is lifted in bypass).
  it.effect("bypass and an allow of the whole tool lift its question, and a prefix allow does not", () =>
    Effect.gen(function* () {
      const rows: Record<string, Permission.Ruleset> = {
        "no allow": [],
        "a prefix ask of a part": [bash("cat *", "ask")],
        "Bash with no specifier": [bash("*")],
        "the built-in allow of every tool": [{ action: "*", resource: "*", effect: "allow" }],
        "a prefix allow of every part": prefixes,
        "the whole text exactly": [bash(whole)],
        "the whole text exactly, after an ask of every command": [bash("*", "ask"), bash(whole)],
        "a native rule of the whole text": [native(whole)],
        "a native prefix of every part": [native("for:*"), native("cat:*"), native("cd:*")],
        "a native pattern of the whole text": [native("for i in 1 2; do cat s; cd *")],
      }
      const decided: Record<string, unknown> = {}
      for (const [name, rules] of Object.entries(rows)) {
        yield* setup(rules)
        decided[name] = yield* each()
      }
      expect(decided).toEqual({
        "no allow": { unplaced: asked, placed: "ask" },
        "a prefix ask of a part": { unplaced: { ...asked, bypass: "ask" }, placed: "ask" },
        "Bash with no specifier": { unplaced: lifted, placed: "allow" },
        "the built-in allow of every tool": { unplaced: lifted, placed: "allow" },
        "a prefix allow of every part": { unplaced: asked, placed: "allow" },
        "the whole text exactly": { unplaced: lifted, placed: "ask" },
        "the whole text exactly, after an ask of every command": { unplaced: lifted, placed: "ask" },
        "a native rule of the whole text": { unplaced: lifted, placed: "ask" },
        "a native prefix of every part": { unplaced: asked, placed: "allow" },
        "a native pattern of the whole text": { unplaced: asked, placed: "ask" },
      })
      // `check` names the stage: the question nobody wrote, not a written ask.
      state.mode = "default"
      yield* setup(prefixes)
      const permission = yield* Permission.Service
      expect(yield* permission.check(shell(true))).toMatchObject({ effect: "ask", stage: "default" })
    }),
  )

  // A native rule names a star in the text as `\*`: that rule is the whole text exactly, while the same text with a bare
  // `*` is a pattern, which may name other commands too. Mutations: `exact` that compares a native rule's text as a
  // legacy one (the first row asks); `exact` without the wildcard check (the second row is lifted). Test gate on
  // db619fec: `\\` is a backslash, so the star after it is still a wildcard (mutation: the wildcard check without taking
  // `\\` out first, the escaped backslash row is lifted).
  it.effect("a native rule of the whole text decides it, and a native pattern does not", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const starred = "for f in *; do cat $f; cd sub; done"
      const backslashed = "for f in a\\b; do cat $f; cd sub; done"
      const decided: Record<string, unknown> = {}
      for (const [name, text, rules] of [
        ["exact", starred, [native("for f in \\*; do cat $f; cd sub; done")]],
        ["pattern", starred, [native(starred)]],
        ["a backslash, exactly", backslashed, [native("for f in a\\\\b; do cat $f; cd sub; done")]],
        ["a backslash before a star", backslashed, [native("for f in a\\\\*")]],
      ] as const) {
        yield* setup(rules)
        decided[name] = yield* decide({ ...shell(true), resources: [text, "cat $f", "cd sub"] })
      }
      expect(decided).toEqual({
        exact: "allow",
        pattern: "ask",
        "a backslash, exactly": "allow",
        "a backslash before a star": "ask",
      })
    }),
  )

  // A rule meets the whole text exactly only in its own spelling: one of another spelling of it (a cmdlet's alias, which
  // the request lists for the text) is no rule of the whole text, so it is set aside as a prefix allow is. Test gate on
  // db619fec. Mutation: `exact` that takes every native rule with no wildcard as one of the whole text (the native row is
  // lifted).
  it.effect("a rule of another spelling of the whole text does not decide it", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const request = { ...shell(true), aliases: { [whole]: ["another spelling"] } }
      const decided: Record<string, unknown> = {}
      for (const [name, rules] of Object.entries({
        native: [native("another spelling")],
        legacy: [bash("another spelling")],
      })) {
        yield* setup(rules)
        decided[name] = yield* decide(request)
      }
      expect(decided).toEqual({ native: "ask", legacy: "ask" })
    }),
  )

  // A saved grant is a rule of the person's: one of the whole text decides it, a prefix grant does not. Mutation:
  // `placeable` that keeps a saved prefix grant (the first row reads allow).
  it.effect("a saved grant decides it only when it is the whole text exactly", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: Project.ID.global, action: "Bash", resources: ["for *", "cat *", "cd *"] })
      const prefix = { unplaced: yield* decide(shell(true)), placed: yield* decide(shell(false)) }
      yield* saved.add({ projectID: Project.ID.global, action: "Bash", resources: [whole] })
      expect({ prefix, exact: yield* decide(shell(true)) }).toEqual({
        prefix: { unplaced: "ask", placed: "allow" },
        exact: "allow",
      })
    }),
  )

  // The managed layer is held to the same order: a managed allow of the whole tool lifts the question, a managed prefix
  // allow does not. Mutation: `managedRule` without `placeable` (the prefix row reads allow).
  it.effect("a managed allow lifts it only when it is the whole tool's or the whole text's", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const policy = yield* ManagedPolicy.Service
      yield* policy.set("file", { statements: [], rules: prefixes })
      const prefix = { unplaced: yield* decide(shell(true)), placed: yield* decide(shell(false)) }
      yield* policy.set("file", { statements: [], rules: [bash("*")] })
      const tool = yield* decide(shell(true))
      yield* policy.set("file", { statements: [], rules: [bash(whole)] })
      const exact = yield* decide(shell(true))
      yield* policy.set("file", { statements: [], rules: [] })
      expect({ prefix, tool, exact }).toEqual({ prefix: { unplaced: "ask", placed: "allow" }, tool: "allow", exact: "allow" })
    }),
  )

  // A plugin hook's allow answers the question nobody wrote, as it answers any such question.
  it.effect("a plugin hook's allow answers it", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.sync(() => {
          event.effect = "allow"
        }),
      )
      expect(yield* decide(shell(true))).toBe("allow")
    }),
  )

  // A deny of any of its resources (the whole text or a fragment) refuses it before anything is asked, in bypass and
  // under an allow of the whole tool. Mutation: the floor after the exact rule (`exactly` before the floor: the exact
  // allow of the whole text lifts the fragment's deny).
  it.effect("is refused by a deny of the whole text or of a fragment, in bypass too", () =>
    Effect.gen(function* () {
      state.mode = "bypass"
      const decided: Record<string, unknown> = {}
      for (const [name, rules] of Object.entries({
        fragment: [bash("*"), bash("cat s", "deny")],
        whole: [bash("*"), bash(whole, "deny")],
        "fragment, with the whole text allowed exactly": [bash("cat *", "deny"), bash(whole)],
      })) {
        yield* setup(rules)
        decided[name] = yield* decide(shell(true))
      }
      expect(decided).toEqual({ fragment: "deny", whole: "deny", "fragment, with the whole text allowed exactly": "deny" })
    }),
  )

  // Its question offers no "always", and an "always" given to another question for a prefix does not settle it.
  // Mutations: `request` that keeps the save of an unplaced request (it offers one); `asked` that drops `unplaced` from a
  // pending question (the prefix grant settles it).
  it.effect("offers no always and is not settled by another question's prefix always", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const permission = yield* Permission.Service
      const held = yield* permission.ask(shell(true))
      const placed = yield* permission.ask(shell(false))
      const other = yield* permission.ask({ ...shell(false), resources: ["for x"], save: ["for *", "cat *", "cd *"] })
      expect([held.effect, placed.effect, other.effect]).toEqual(["ask", "ask", "ask"])
      expect({ held: (yield* permission.get(held.id))?.save, placed: (yield* permission.get(placed.id))?.save }).toEqual({
        held: undefined,
        placed: ["for *"],
      })
      yield* permission.reply({ requestID: other.id, reply: "always" })
      expect((yield* permission.list()).map((request) => request.id)).toEqual([held.id])
      yield* permission.reply({ requestID: held.id, reply: "reject" })
    }),
  )
})

// permissions-3a-p2, the coordinator's decision of 12 Dec after review round 6: a relative word of a shell command whose
// folder cannot be told (`AssertInput.trailing`) meets a deny as a trailing path, whatever syntax and anchor the deny
// has. Mutations: `trailed` not called (every `trailing` row reads false); `deniedPlace` without the native anchors (the
// native rows read false).
describe("permissions-3a-p2: a word whose folder cannot be told meets a deny as a trailing path", () => {
  const probe = (action: string, resources: string[], trailing = true, glob = false): Permission.AssertInput => ({
    id: Permission.ID.create(),
    sessionID,
    action,
    resources,
    probe: true,
    traits,
    ...(trailing ? { trailing: true } : {}),
    ...(glob ? { glob: true } : {}),
  })
  const slashed = (place: string) => place.replaceAll("\\", "/")
  // A project document of another folder, so a `/x` rule is anchored there and not at the session folder.
  const document = path.join(root, "orbit-mode-working-other", "orbit.json")
  const native = (resource: string, action = "Read"): Permission.Rule => ({
    action,
    resource,
    effect: "deny",
    origin: { source: "config", scope: "project", document, syntax: "native" },
  })
  const secret = path.join(root, "elsewhere", "plain", "s.txt")

  it.effect("a deny of any syntax and anchor meets the word's last parts", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const permission = yield* Permission.Service
      const rows: ReadonlyArray<readonly [string, Permission.Ruleset, Permission.AssertInput]> = [
        ["an absolute deny, the file's name", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["s.txt"])],
        ["an absolute deny, the folder and name", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["./plain/s.txt"])],
        ["an absolute deny, a word after `..`", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["../plain/s.txt"])],
        ["an absolute deny, another file", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["other.txt"])],
        ["an absolute deny, placed from the session folder", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["s.txt"], false)],
        ["a relative deny", [{ action: "Read", resource: "elsewhere/plain/s.txt", effect: "deny" }], probe("Read", ["s.txt"])],
        ["a deny from home", [{ action: "Read", resource: "~/plain/s.txt", effect: "deny" }], probe("Read", ["plain/s.txt"])],
        ["a native deny from the root", [native(rooted(secret))], probe("Read", ["s.txt"])],
        ["a native literal", [native(`=${rooted(secret).slice(1)}`)], probe("Read", ["plain/s.txt"])],
        ["a native deny of the project's folder", [native("/plain/s.txt")], probe("Read", ["s.txt"])],
        ["a native deny anywhere", [native("**/.env")], probe("Read", [".env"])],
        ["a native deny below a folder", [native("secret/**")], probe("Read", ["a.txt"])],
        ["a native deny from home", [native("~/plain/s.txt")], probe("Read", ["s.txt"])],
        ["an Edit deny, an Edit word", [native(rooted(secret), "Edit")], probe("Edit", ["s.txt"])],
        ["an Edit deny, a Read word", [native(rooted(secret), "Edit")], probe("Read", ["s.txt"])],
        ["a `!` rule names no place", [native(`!${rooted(secret)}`)], probe("Read", ["s.txt"])],
        // Test gate on db619fec. Mutations: no `parts.length` check (`..` and `.` meet the deny's own place); no word from the
        // session folder (the name-alone row reads false); a word split at `/` alone (the backslash row reads false on
        // Windows, where `\` separates); every place's last parts replaced only by the whole word (the `**` rows read
        // false, since `secret/**` then names `a/b.txt` from above `secret`).
        ["a word that names no file, `..`", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", [".."])],
        ["a word that names no file, `.`", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["."])],
        ["a word that names no file, under a deny of the session folder", [{ action: "Read", resource: slashed(folder), effect: "deny" }], probe("Read", [".."])],
        ["a deny of the name alone", [{ action: "Read", resource: "s.txt", effect: "deny" }], probe("Read", ["s.txt"])],
        ["a word with a backslash", [{ action: "Read", resource: slashed(secret), effect: "deny" }], probe("Read", ["plain\\s.txt"])],
        ["a native deny below a folder, a word in a folder of its own", [native("secret/**")], probe("Read", ["a/b.txt"])],
        ["an absolute deny below a folder, a word in a folder of its own", [{ action: "Read", resource: `${slashed(path.join(root, "elsewhere"))}/**`, effect: "deny" }], probe("Read", ["deep/s.txt"])],
      ]
      const decided: Record<string, boolean> = {}
      for (const [name, rules, input] of rows) {
        yield* setup(rules)
        decided[name] = yield* permission.denied(input)
      }
      expect(decided).toEqual({
        "an absolute deny, the file's name": true,
        "an absolute deny, the folder and name": true,
        "an absolute deny, a word after `..`": true,
        "an absolute deny, another file": false,
        "an absolute deny, placed from the session folder": false,
        "a relative deny": true,
        "a deny from home": true,
        "a native deny from the root": true,
        "a native literal": true,
        "a native deny of the project's folder": true,
        "a native deny anywhere": true,
        "a native deny below a folder": true,
        "a native deny from home": true,
        "an Edit deny, an Edit word": true,
        "an Edit deny, a Read word": false,
        "a `!` rule names no place": false,
        "a word that names no file, `..`": false,
        "a word that names no file, `.`": false,
        "a word that names no file, under a deny of the session folder": false,
        "a deny of the name alone": true,
        "a word with a backslash": process.platform === "win32",
        "a native deny below a folder, a word in a folder of its own": true,
        "an absolute deny below a folder, a word in a folder of its own": true,
      })
    }),
  )

  // permissions-3a-p2, the coordinator's decision of 12 Dec after review round 7: a shell word that is still a wildcard
  // once read (`AssertInput.glob`) meets a deny where it could name the denied file, as a trailing path where its folder
  // cannot be told and from its folder where it can; and a deny whose pattern does not name its own spelling (`[ab]`)
  // still meets a word (the gate on 7c70ba9e). Mutations: the wildcard filled with a name of its own only (`filled`
  // without `meet`: every wildcard row that can name the file reads false); `patterned` not called (the anchored rows
  // read false); the deny's place used as spelled (`sample` not applied: the class row reads false); a literal rule's
  // place filled in as a pattern (the literal `[ab]` row reads false); a wildcard rule read with classes (the
  // bracket-name row reads false); case kept (the case row reads false). On the head before this round (7c70ba9e) every
  // wildcard row that reads true here, and the class row, read false; the brace, literal and bracket-name rows read true
  // there too and stay as pins.
  it.effect("a wildcard word meets a deny where it could name the denied file", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const permission = yield* Permission.Service
      const deny = (resource: string): Permission.Ruleset => [{ action: "Read", resource, effect: "deny" }]
      const local = (file: string) => slashed(path.join(folder, file))
      const rows: ReadonlyArray<readonly [string, Permission.Ruleset, Permission.AssertInput, boolean]> = [
        ["trailing `s*`", deny(slashed(secret)), probe("Read", ["s*"], true, true), true],
        ["trailing `*.txt`", deny(slashed(secret)), probe("Read", ["*.txt"], true, true), true],
        ["trailing `s?txt`", deny(slashed(secret)), probe("Read", ["s?txt"], true, true), true],
        ["trailing `[s].txt`", deny(slashed(secret)), probe("Read", ["[s].txt"], true, true), true],
        ["trailing `S*`, another case", deny(slashed(secret)), probe("Read", ["S*"], true, true), true],
        ["trailing `pl*/s.txt`", deny(slashed(secret)), probe("Read", ["pl*/s.txt"], true, true), true],
        ["trailing `*.md`", deny(slashed(secret)), probe("Read", ["*.md"], true, true), false],
        ["trailing `other/s*`", deny(slashed(secret)), probe("Read", ["other/s*"], true, true), false],
        ["trailing `.e*` under a native deny anywhere", [native("**/.env")], probe("Read", [".e*"], true, true), true],
        ["anchored `plain/s*`", deny(local("plain/s.txt")), probe("Read", ["plain/s*"], false, true), true],
        ["anchored `plain/*.md`", deny(local("plain/s.txt")), probe("Read", ["plain/*.md"], false, true), false],
        ["anchored `other/s*`", deny(local("plain/s.txt")), probe("Read", ["other/s*"], false, true), false],
        ["anchored, absolute", deny(slashed(secret)), probe("Read", [`${slashed(path.join(root, "elsewhere", "plain"))}/s*`], false, true), true],
        ["anchored under a deny with `**`", deny(`${slashed(folder)}/**/s.txt`), probe("Read", ["plain/s*"], false, true), true],
        ["a deny with a class, a literal word", [native("secret/[ab]/s.txt")], probe("Read", ["s.txt"]), true],
        ["a deny with a class, another file", [native("secret/[ab]/s.txt")], probe("Read", ["t.txt"]), false],
        // No matcher expands braces, so a deny's braces are a name; a wildcard rule has no classes, so its `[ab]` is too.
        ["a deny with braces, a literal word", [native("secret/{a,b}/s.txt")], probe("Read", ["s.txt"]), true],
        ["a wildcard deny with a bracket in its name", deny(`${slashed(path.join(root, "elsewhere", "[ab]"))}/s.txt`), probe("Read", ["s.txt"]), true],
        ["a literal deny with a class in its name", [native(`=${rooted(path.join(root, "elsewhere", "[ab]", "s.txt")).slice(1)}`)], probe("Read", ["s.txt"]), true],
        // Test gate on 08332ff8. A word that is no wildcard once read (`'s*'`) names the file it spells, not those its
        // characters could match (mutation: `filled` without the `glob` flag, the row reads true). A word deeper than the
        // deny's place is set against the deny's parts after its `**` from the end (mutation: `patterned` aligning every
        // part from the start, `s*` stands against nothing and the row reads false).
        ["trailing `s*` that is no wildcard", deny(slashed(secret)), probe("Read", ["s*"], true, false), false],
        ["anchored deeper under a deny with `**`", deny(`${slashed(folder)}/**/s.txt`), probe("Read", ["plain/deep/s*"], false, true), true],
      ]
      const decided: unknown[] = []
      for (const [name, rules, input] of rows) {
        yield* setup(rules)
        decided.push([name, yield* permission.denied(input)])
      }
      expect(decided).toEqual(rows.map(([name, , , expected]) => [name, expected]))
    }),
  )

  // A managed deny meets such a word too, as it meets every other probe. Test gate on db619fec. Mutation: `trailed` given
  // the person's rules alone (the managed row reads false).
  it.effect("a managed deny meets the word's last parts", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const permission = yield* Permission.Service
      const policy = yield* ManagedPolicy.Service
      yield* policy.set("file", { statements: [], rules: [{ action: "Read", resource: slashed(secret), effect: "deny" }] })
      const managed = yield* permission.denied(probe("Read", ["plain/s.txt"]))
      yield* policy.set("file", { statements: [], rules: [] })
      expect([managed, yield* permission.denied(probe("Read", ["plain/s.txt"]))]).toEqual([true, false])
    }),
  )
})

describe("permissions-3a-p2: a fragment must name a place the deny covers (round 19)", () => {
  const probe = (...resources: string[]): Permission.AssertInput => ({
    id: Permission.ID.create(),
    sessionID,
    action: "Read",
    resources,
    traits,
    probe: true,
    named: true,
    glob: resources.some((word) => /[*?[]/.test(word)),
  })
  const deny = (resource: string): Permission.Rule => ({ action: "Read", resource, effect: "deny" })
  const native = (resource: string): Permission.Rule => ({ ...deny(resource), origin: { source: "config", syntax: "native" } })
  const plain = path.join(root, "repo/plain")
  const file = deny(path.join(root, "repo/plain/s.txt").replaceAll("\\", "/"))
  const ssh = path.join(root, "home/.ssh").replaceAll("\\", "/")
  const wide = deny("*")

  it.effect("checks the fragment against its own deny before deciding with the whole list", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const permission = yield* Permission.Service
      const global = yield* Global.Service
      const rows: ReadonlyArray<readonly [Permission.Ruleset, string[], string[]]> = [
        [
          [file],
          [
            "s.txt", "plain/s.txt", "s*", "*.txt", "[s].txt", file.resource,
            // The coordinator's decision of 16 Dec after review round 20 accepts the basename even in another folder.
            "deep/s.txt", "PWD/plain/s.txt", "~+/plain/s.txt", "~0/plain/s.txt", "x\\plain\\s.txt",
            "-aplain/s.txt", "-as.txt", "-Path:plain/s.txt", "-Path:s.txt", "--file=s.txt",
            "D:/other/s.txt", "/other/s*", "~/other/s.txt",
            // Test gate on 15b19cee: a dash-led fragment is also read with only its dashes taken off (mutation: the glued
            // substrings started after the first option letter).
            "-s.txt",
          ],
          ["ls", "other.txt", "*", "?????", "s.txt.bak", "-a", "PWD/other.txt", "~+/other.txt"],
        ],
        // Test gate on 15b19cee. A value after `:` or `=` in a later part (mutation: no value after the delimiter); a
        // glued option spelled with a backslash on every host (mutation: the backslash kept as written, the Windows row
        // runs); an absolute word that climbs back into the folder, which only the direct check meets (mutation: no
        // direct check of an absolute word). An option glued to a part after `..` is no option (mutation: glued
        // substrings of any first part); `-.` and `-..` name ancestors.
        [
          [native(rooted(plain) + "/**")],
          ["plain", "x/plain", "PWD/plain", "-I/usr/include:plain", "-aplain\\x", `${plain}/x/..`],
          ["ls", "other", "repo", ".", "..", "-x/../aplain", "-.", "-..", "-./x", "-../x", `${plain}/x/../..`],
        ],
        // Test gate on 15b19cee: a one-part relative folder deny meets its own folder (mutation: the whole-place
        // alignment allowed only for a one-part place, not for the folder part of a longer one).
        [[deny("plain/**")], ["plain"], ["repo"]],
        [[native(rooted(plain) + "/**/**")], ["plain"], ["repo"]],
        [[deny(plain.replaceAll("\\", "/") + "/**")], ["plain"], ["repo"]],
        [[deny(`${ssh}/**`)], [".ssh/id_rsa", `${ssh}/id_rsa`], ["ls", "id_rsa", "a/b"]],
        [[deny(`${global.home.replaceAll("\\", "/")}/.ssh/**`)], ["~/.ssh/id_rsa"], []],
        // `~/.ssh/x/..` names the denied folder only by the direct check (mutation: no direct check of a `~/` word).
        [[deny("~/.ssh/**")], ["~/.ssh/id_rsa", "HOME/.ssh/id_rsa", ".ssh", "~/.ssh/x/.."], ["id_rsa", "ls"]],
        [[native("~/.ssh/**")], ["HOME/.ssh/id_rsa", ".ssh"], ["id_rsa", "ls"]],
        [[wide], [], ["ls", file.resource]],
        [[deny("**")], [], [file.resource]],
        [[deny("/**")], [], ["/repo/plain/s.txt"]],
        [[{ ...wide, origin: { source: "config", syntax: "native" } }], [], ["ls", file.resource]],
        [[wide, file], [], ["other.txt"]],
        [[file, { ...file, effect: "allow" }], [], ["plain/s.txt"]],
        [[deny("*.env")], ["x.env", ".env"], ["ls"]],
        // A mode's rules name no place: the shell's deny-only checks skip them.
        [[Agent.modeRule(file)], [], ["plain/s.txt", file.resource]],
        [[{ ...deny("**/.env"), origin: { source: "config", syntax: "native" } }], [".env"], ["ls"]],
      ]
      const mismatches: string[] = []
      for (const [rules, denied, allowed] of rows) {
        yield* setup(rules)
        for (const fragment of [...denied, ...allowed]) {
          const input = probe(fragment)
          const refused = yield* permission.denied(input)
          if (refused !== denied.includes(fragment))
            mismatches.push(`${rules.map((rule) => rule.resource).join(", ")}: ${fragment} denied=${refused}`)
          const decision = yield* permission.check(input)
          if (decision.effect !== (denied.includes(fragment) ? "deny" : "allow"))
            mismatches.push(`checked ${fragment}: ${decision.effect}`)
        }
      }
      expect(mismatches).toEqual([])
    }),
  )

  it.effect("names the matching fragment and the deciding rule at the floor and in managed settings", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const permission = yield* Permission.Service
      const policy = yield* ManagedPolicy.Service
      const last = deny("*/plain/s.txt")
      const input = probe("ls", "plain/s.txt")
      yield* setup([file, last])
      const floor = yield* permission.check(input)
      yield* setup([])
      yield* policy.set("file", { statements: [], rules: [file] })
      const managed = yield* permission.check(input)
      yield* policy.set("file", { statements: [], rules: [] })
      expect(floor).toMatchObject({
        effect: "deny",
        stage: "floor",
        message: expect.stringContaining(`"plain/s.txt", which the Read deny rule "${last.resource}" covers`),
      })
      expect(managed).toMatchObject({
        effect: "deny",
        stage: "managed",
        message: expect.stringContaining(`"plain/s.txt", which the Read deny rule "${file.resource}" covers`),
      })
    }),
  )

  // The fragment named is the one whose candidate decided, not the first: an allow lifts the first fragment's deny at
  // the floor, and a managed deny of only the second fragment refuses it.
  it.effect("names the fragment whose candidate the deciding rule refused", () =>
    Effect.gen(function* () {
      state.mode = "default"
      const permission = yield* Permission.Service
      const policy = yield* ManagedPolicy.Service
      const other = deny(path.join(root, "repo/other.txt").replaceAll("\\", "/"))
      const input = probe("plain/s.txt", "other.txt")
      yield* setup([file, { ...file, effect: "allow" }, other])
      const floor = yield* permission.check(input)
      yield* setup([file, { ...file, effect: "allow" }])
      yield* policy.set("file", { statements: [], rules: [other] })
      const managed = yield* permission.check(input)
      // Only a named check carries the reason: the same file checked without `named` keeps its wording.
      const unnamed = yield* permission.check({ ...probe(other.resource), named: undefined })
      yield* policy.set("file", { statements: [], rules: [] })
      const reason = `"other.txt", which the Read deny rule "${other.resource}" covers`
      expect(floor).toMatchObject({ effect: "deny", stage: "floor", message: expect.stringContaining(reason) })
      expect(managed).toMatchObject({ effect: "deny", stage: "managed", message: expect.stringContaining(reason) })
      expect(unnamed).toEqual({ effect: "deny", stage: "managed", rule: other })
    }),
  )
})

// permissions-3a-p2, the coordinator's decision of 16 Dec after review round 21: the fragment scan is linear in a
// fragment's length, so fragments of 20,000 separators, and a glued option of 20,000 characters, are checked against a
// folder deny inside the deadline, in a Worker so that a loop cannot block the runner. The check took 310 to 336 ms idle
// and at most 398 ms beside four busy loops on Windows; the deadline is 5 s, twice that rounded up. Mutations, each of
// which the deadline fails: every suffix of a fragment taken as a tail; glued option names longer than a file name; a
// glued option of more parts than the longest deny's place.
test("round 21 checks a 20,000-separator fragment under a deny inside the Worker deadline", async () => {
  const worker = new Worker(path.join(import.meta.dir, "../fixture/fragment-deadline.ts"))
  const next = (limit: number) =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fragment Worker took over ${limit} ms`)), limit)
      worker.onmessage = (event: MessageEvent<unknown>) => {
        clearTimeout(timer)
        resolve(event.data)
      }
      worker.onerror = (event) => {
        clearTimeout(timer)
        reject(new Error(event.message))
      }
    })
  try {
    expect(await next(60_000)).toBe("ready")
    const result = next(5_000)
    worker.postMessage("go")
    expect(await result).toMatchObject({ result: [false, false, true, true, true, true] })
  } finally {
    worker.terminate()
  }
}, CORE_STALL_LIMIT)
