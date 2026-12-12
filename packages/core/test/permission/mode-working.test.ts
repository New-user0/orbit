import { describe, expect } from "bun:test"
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
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { until } from "../lib/permission-mode-transform"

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

// permissions-3a-p2, the coordinator's decision of 12 Dec after review round 5: a shell command whose words ShellGuard
// cannot place (`AssertInput.unplaced`) asks with no "always", whatever would allow it, and a deny still decides it
// (shell-safety-12's rule: bypass does not lift the ask). The placed request beside it is the control.
describe("permissions-3a-p2: a shell command whose words cannot be placed", () => {
  const shell = (unplaced: boolean): Permission.AssertInput => ({
    id: Permission.ID.create(),
    sessionID,
    action: "Bash",
    resources: ["for i in 1 2; do cat s; cd sub; done", "cat s", "cd sub"],
    save: ["for *"],
    traits,
    ...(unplaced ? { unplaced: true } : {}),
  })

  // Every source that could allow it at once (the agent's allow, a saved grant, a plugin hook's allow and a managed allow)
  // and every mode. The hooks are handed it as the ask it is, and `check` names the stage that holds it. Mutations:
  // `explicit` without `unplaced` (a hook's or the managed allow lifts it in every mode); `ruled` without it (the hooks
  // are handed an allow); `ruling` without it (`check` reads the allow stage).
  it.effect("asks whatever allows it, in every mode but don't-ask, which refuses it", () =>
    Effect.gen(function* () {
      yield* setup([{ action: "Bash", resource: "*", effect: "allow" }])
      const saved = yield* PermissionSaved.Service
      yield* saved.add({ projectID: Project.ID.global, action: "Bash", resources: ["*"] })
      const hooks = yield* PluginHooks.Service
      const handed = new Set<string>()
      yield* hooks.register("permission", "evaluate", (event) =>
        Effect.sync(() => {
          if (event.resources.length === 3) handed.add(event.effect)
          event.effect = "allow"
        }),
      )
      const policy = yield* ManagedPolicy.Service
      yield* policy.set("file", { statements: [], rules: [{ action: "Bash", resource: "*", effect: "allow" }] })
      const permission = yield* Permission.Service
      const decided: Record<string, unknown> = {}
      for (const mode of ["default", "accept-edits", "plan", "auto", "bypass", "dont-ask"] as const) {
        state.mode = mode
        handed.clear()
        const unplaced = yield* decide(shell(true))
        decided[mode] = { unplaced, handed: [...handed], placed: yield* decide(shell(false)) }
      }
      state.mode = "bypass"
      expect(yield* permission.check(shell(true))).toMatchObject({ effect: "ask", stage: "explicit-ask" })
      expect(decided).toEqual({
        default: { unplaced: "ask", handed: ["ask"], placed: "allow" },
        "accept-edits": { unplaced: "ask", handed: ["ask"], placed: "allow" },
        plan: { unplaced: "ask", handed: ["ask"], placed: "allow" },
        auto: { unplaced: "ask", handed: ["ask"], placed: "allow" },
        bypass: { unplaced: "ask", handed: ["ask"], placed: "allow" },
        "dont-ask": { unplaced: "deny", handed: ["ask"], placed: "allow" },
      })
    }),
  )

  // A deny of any of its resources (the whole text or a fragment) refuses it before anything is asked.
  it.effect("is refused by a deny of the whole text or of a fragment", () =>
    Effect.gen(function* () {
      state.mode = "bypass"
      yield* setup([
        { action: "Bash", resource: "*", effect: "allow" },
        { action: "Bash", resource: "cat *", effect: "deny" },
      ])
      expect(yield* decide(shell(true))).toBe("deny")
    }),
  )

  // Its question offers no "always", and an "always" given to another question does not settle it. Mutations: `lasting`
  // without `unplaced` (the request keeps its save); `asked` that drops `unplaced` from a pending question (the grant
  // settles it).
  it.effect("offers no always and is not settled by another question's always", () =>
    Effect.gen(function* () {
      state.mode = "default"
      yield* setup([])
      const permission = yield* Permission.Service
      const held = yield* permission.ask(shell(true))
      const placed = yield* permission.ask(shell(false))
      const other = yield* permission.ask({ ...shell(false), resources: ["ls"], save: ["*"] })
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
