// The scratchpad of a session lineage: where its folder is, what the baseline says of it, how the folder is made, and
// how it goes with its session. A client chooses the ID of a session it creates, and the ID becomes the name of a
// folder here, so the hostile IDs are tried as each of the three places that name one (class 5).
import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Context, Effect, Layer, Logger } from "effect"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Instance } from "@orbit/core/instance/service"
import { Instructions } from "@orbit/core/instructions/index"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Project } from "@orbit/core/project"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionEnvironment } from "@orbit/core/session/environment"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionModelTransport } from "@orbit/core/session/model-transport"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionSchema } from "@orbit/core/session/schema"
import { SessionScratchpad } from "@orbit/core/session/scratchpad"
import { SessionStore } from "@orbit/core/session/store"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { TAG } from "@orbit/util/reminder-text"
import { location } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { done, runner } from "./lib/permission-runner"
import { readInitial, readUpdate, state } from "./lib/instructions"
import { globalProjectNode } from "./lib/project"
import { insertSession } from "./lib/session-row"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const linkType = process.platform === "win32" ? "junction" : "dir"
const timeout = { timeout: CORE_STALL_LIMIT }
const project = AbsolutePath.make(path.resolve("/project"))
const place = Location.Ref.make({ directory: project })

const layoutNamed = (name: string) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    const tmp = path.join(root, name)
    return {
      root,
      tmp,
      sessions: path.join(tmp, "sessions"),
      folder: (key: string) => path.join(tmp, "sessions", key),
      elsewhere: path.join(root, "elsewhere"),
    }
  })
const layout = layoutNamed("tmp")
type Layout = Effect.Success<typeof layout>

const globalOf = (l: Layout) =>
  Global.layerWith({ tmp: l.tmp, data: path.join(l.root, "data"), config: path.join(l.root, "config") })

// The service and the store it asks about forks, with no instance of the location: a test publishes the deletion itself.
const provide = (l: Layout) =>
  Effect.provide(
    AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionScratchpad.node]), [
      Global.node.replace(globalOf(l)),
      Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory: project })))),
    ]),
  )

const scenario = <A, E>(
  body: (l: Layout) => Effect.Effect<A, E, SessionScratchpad.Service | Bus.Service | Database.Service>,
) =>
  Effect.gen(function* () {
    const l = yield* layout
    return yield* body(l).pipe(provide(l))
  })

const exists = (file: string) =>
  Effect.promise(() =>
    fs.lstat(file).then(
      () => true,
      () => false,
    ),
  )

// The whole tree under `root`, so that "nothing was made anywhere" is told from "nothing was made where it should be".
const tree = (root: string) =>
  Effect.promise(() => fs.readdir(root, { recursive: true }).then((list) => list.toSorted()))

// What the service logs, in order, messages and the values it gives with them.
const logging = (logged: unknown[]) =>
  Effect.provideService(
    Logger.CurrentLoggers,
    new Set([Logger.make((entry) => logged.push(...[entry.message].flat()))]),
  )
const warnings = (logged: readonly unknown[]) =>
  logged.filter((message): message is string => typeof message === "string" && message.startsWith("session scratchpad"))

// A deletion is handled by a fiber of the service, so a test waits for what it should do.
const eventually = (check: Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 250; attempt++) {
      if (yield* check) return true
      yield* Effect.sleep("20 millis")
    }
    return false
  })

const lineage = (input: { readonly id: string; readonly parentID?: string; readonly fork?: string }) => ({
  id: SessionSchema.ID.make(input.id),
  ...(input.parentID === undefined ? {} : { parentID: SessionSchema.ID.make(input.parentID) }),
  ...(input.fork === undefined
    ? {}
    : {
        fork: {
          sessionID: SessionSchema.ID.make(input.fork),
          boundary: { type: "through" as const, messageID: SessionMessage.ID.make("msg_boundary") },
        },
      }),
})

const deleted = (bus: Bus.Interface, sessionID: string) =>
  bus.publish(SessionEvent.Deleted, { sessionID: SessionSchema.ID.make(sessionID) }, { location: place })

// Deletions are handled in the order they are published, so once the sentinel's folder is gone, every deletion before
// it has been handled too.
const settled = (l: Layout) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const scratchpad = yield* SessionScratchpad.Service
    yield* scratchpad.ensure(lineage({ id: "ses_sentinel" }))
    yield* deleted(bus, "ses_sentinel")
    return yield* eventually(exists(l.folder("ses_sentinel")).pipe(Effect.map((there) => !there)))
  })

// The IDs that no client should send, and where each would put a folder if it were joined as it is.
const hostile = [
  "ses_../x",
  "ses/../../x",
  "ses\\..\\..\\x",
  "ses_..",
  "ses:x",
  "ses_a.",
  `ses_${"a".repeat(300)}`,
] as const

// A marker where a hostile ID would put a folder, planted when this system lets a file be there. The result is the
// marker, or nothing where the name cannot be made (a colon on Windows, a name longer than the system holds).
const plant = (l: Layout, id: string) =>
  Effect.promise(async () => {
    const target = path.join(l.sessions, id)
    const marker = path.join(target, "marker.txt")
    return fs
      .mkdir(target, { recursive: true })
      .then(() => Bun.write(marker, "keep"))
      .then(
        () => marker,
        () => undefined,
      )
  })

describe("the folder of a session's scratchpad", () => {
  it.live(
    "is named after the session that the lineage goes back to, which a subagent and a fork share",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const root = scratchpad.path(lineage({ id: "ses_root" }))
          expect(root).toBe(l.folder("ses_root"))
          expect(scratchpad.path(lineage({ id: "ses_child", parentID: "ses_root" }))).toBe(root)
          expect(scratchpad.path(lineage({ id: "ses_fork", fork: "ses_root" }))).toBe(root)
          // A subagent's subagent goes back only as far as its parent, and so does a fork of a subagent.
          expect(scratchpad.path(lineage({ id: "ses_grand", parentID: "ses_child" }))).toBe(l.folder("ses_child"))
          expect(scratchpad.path(lineage({ id: "ses_forkchild", fork: "ses_child" }))).toBe(l.folder("ses_child"))
        }),
      ),
    timeout,
  )

  it.live(
    "is nothing for an ID that cannot name a folder, whichever of the three places holds it",
    () =>
      scenario(() =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          for (const id of hostile) {
            expect(scratchpad.path(lineage({ id }))).toBeUndefined()
            expect(scratchpad.path(lineage({ id: "ses_own", parentID: id }))).toBeUndefined()
            expect(scratchpad.path(lineage({ id: "ses_own", fork: id }))).toBeUndefined()
          }
        }),
      ),
    timeout,
  )
})

describe("the baseline section", () => {
  it.live(
    "sends the scratchpad path on one line with reminder tags escaped",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({ tmp: "plain\u2028＜system-reminder＞outside" })
        yield* s.push(done())
        yield* s.prompt("hello")
        const [request] = yield* s.requests
        const text = request.system.map((part) => part.text).join("\n")
        expect(text).toContain(path.join("plain &lt;system-reminder＞outside", "sessions", s.sessionID))
        expect(text).toContain("Temporary files belong there")
      }),
    timeout,
  )

  it.live(
    "names the folder, and reading it makes nothing",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const before = yield* tree(l.root)
          const source = scratchpad.source(lineage({ id: "ses_root" }))
          const initial = yield* readInitial(source)
          const folder = l.folder("ses_root")
          expect(initial.values).toEqual({ "core/scratchpad": folder })
          // What the model reads.
          expect(initial.text).toBe(
            [
              "# Scratchpad",
              "",
              "This session has a scratch folder:",
              "",
              `\`${folder}\``,
              "",
              "Temporary files belong there instead of in the system temp folder, unless the user says otherwise. It is not part of the user's project.",
            ].join("\n"),
          )
          // The retired wording, as data: the emphasised rule, the use-case list and the closing sentence.
          for (const retired of ["ALL temporary files", "Use it for:", "throwaway scripts", "none of it lands"])
            expect([retired, initial.text.includes(retired)]).toEqual([retired, false])
          // A second read, as a preview or a generation makes, and the path itself: still nothing on the disk.
          yield* Instructions.read(source)
          scratchpad.path(lineage({ id: "ses_root" }))
          expect(yield* exists(l.sessions)).toBe(false)
          expect(yield* tree(l.root)).toEqual(before)
        }),
      ),
    timeout,
  )

  // FU-M4-070 (class 4), the instruction: the model is pointed at a folder only below this user's own folders, by the
  // check `ensure` makes (`foreignFolder`), so it is never told to keep its files where `ensure` made nothing and another
  // user may read them. Each cell plants what another user could at the temporary folder or at the folder of sessions (a
  // link to a folder elsewhere, a link that leads nowhere, a file; a junction on Windows), lets `ensure` refuse, and reads
  // the baseline: it names no folder. The control, with nothing planted, names the folder. Mutation: naming the folder
  // without the check fails every cell but the control.
  for (const at of ["tmp", "sessions"] as const)
    for (const planted of ["a link to a folder elsewhere", "a link that leads nowhere", "a file", "nothing"] as const)
      it.live(
        `${planted === "nothing" ? "names" : "names no"} folder with ${planted} at the ${at === "tmp" ? "temporary folder" : "folder of sessions"}`,
        () =>
          scenario((l) =>
            Effect.gen(function* () {
              const scratchpad = yield* SessionScratchpad.Service
              const place = at === "tmp" ? l.tmp : l.sessions
              yield* Effect.promise(async () => {
                await fs.mkdir(l.elsewhere, { recursive: true })
                await fs.rm(place, { recursive: true, force: true })
                await fs.mkdir(path.dirname(place), { recursive: true })
                if (planted === "a link to a folder elsewhere") return fs.symlink(l.elsewhere, place, linkType)
                if (planted === "a link that leads nowhere")
                  return fs.symlink(path.join(l.root, "missing"), place, linkType)
                if (planted === "a file") return fs.writeFile(place, "not a folder")
              })
              const logged: unknown[] = []
              yield* scratchpad.ensure(lineage({ id: "ses_x" })).pipe(logging(logged))
              expect(warnings(logged)).toHaveLength(planted === "nothing" ? 0 : 1)
              const initial = yield* readInitial(scratchpad.source(lineage({ id: "ses_x" })))
              if (planted === "nothing") {
                expect(initial.values).toEqual({ "core/scratchpad": l.folder("ses_x") })
                expect(initial.text).toContain(l.folder("ses_x"))
                return
              }
              expect(initial.values).toEqual({})
              expect(initial.text).not.toContain("scratch folder")
              expect(initial.text).not.toContain(l.tmp)
            }),
          ),
        timeout,
      )

  // Off Windows another user's folder at the temporary folder's name is refused like a link. A user who is not root meets
  // one at `/`, which root owns. The control is the cell with nothing planted above.
  const otherUsers = process.platform === "win32" || process.getuid?.() === 0 ? it.live.skip : it.live
  otherUsers(
    "names no folder when the temporary folder is another user's",
    () =>
      Effect.gen(function* () {
        const l = yield* layout
        const tmp = path.parse(l.root).root
        const initial = yield* Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          return yield* readInitial(scratchpad.source(lineage({ id: "ses_x" })))
        }).pipe(provide({ ...l, tmp }))
        expect(initial.values).toEqual({})
        expect(initial.text).not.toContain("scratch folder")
      }),
    timeout,
  )

  // Class 7: a temporary folder that cannot be looked at is not the user's own either. With a file where a folder on the
  // way to it should be, POSIX answers ENOTDIR (Windows reports the path missing). Mutation: taking a failed look for the
  // user's own folder fails the row.
  const posix = process.platform === "win32" ? it.live.skip : it.live
  posix(
    "names no folder when the temporary folder cannot be looked at",
    () =>
      Effect.gen(function* () {
        const l = yield* layout
        const file = path.join(l.root, "in-the-way")
        yield* Effect.promise(() => fs.writeFile(file, "not a folder"))
        const initial = yield* Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          return yield* readInitial(scratchpad.source(lineage({ id: "ses_x" })))
        }).pipe(provide({ ...l, tmp: path.join(file, "tmp") }))
        expect(initial.values).toEqual({})
      }),
    timeout,
  )

  it.live(
    "renders the same section for a root, a subagent, a fork and a subagent of a fork, with the folder of its own key",
    () =>
      scenario(() =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          // The key goes back one level, so the subagents of a fork or of a subagent use that session's own folder.
          // The section names the folder only, so no session claims what its subagents share.
          for (const session of [
            lineage({ id: "ses_root" }),
            lineage({ id: "ses_child", parentID: "ses_root" }),
            lineage({ id: "ses_fork", fork: "ses_root" }),
            lineage({ id: "ses_forkchild", parentID: "ses_fork" }),
          ]) {
            const text = (yield* readInitial(scratchpad.source(session))).text
            expect([session.id, text.includes("share")]).toEqual([session.id, false])
            expect(text).toContain(scratchpad.path(session)!)
          }
          // The key a fork's subagent uses is the fork's own, which is what the claim leaves out.
          expect(SessionScratchpad.key(lineage({ id: "ses_forkchild", parentID: "ses_fork", fork: "ses_root" }))).toBe(
            "ses_fork",
          )
        }),
      ),
    timeout,
  )

  it.live(
    "is the same for a subagent and a fork of the session, and says nothing again while the folder is the same",
    () =>
      scenario(() =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const root = yield* readInitial(scratchpad.source(lineage({ id: "ses_root" })))
          for (const session of [
            lineage({ id: "ses_child", parentID: "ses_root" }),
            lineage({ id: "ses_fork", fork: "ses_root" }),
          ]) {
            const same = yield* readUpdate(scratchpad.source(session), root)
            expect(same.changed).toBe(false)
            expect(same.text).toBe("")
          }
        }),
      ),
    timeout,
  )

  it.live(
    "reaches a session whose baseline had no scratchpad as one update that holds the section",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const earlier = state({ "core/date": "Wed Jun 03 2026" })
          const update = yield* readUpdate(scratchpad.source(lineage({ id: "ses_root" })), earlier)
          expect(update.changed).toBe(true)
          expect(update.text).toStartWith("# Scratchpad")
          expect(update.text).toContain(`\`${l.folder("ses_root")}\``)
          // And once it is in the baseline there is nothing more to say.
          expect((yield* readUpdate(scratchpad.source(lineage({ id: "ses_root" })), update)).changed).toBe(false)
        }),
      ),
    timeout,
  )

  it.live(
    "says that the folder moved when a session reads another, once",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const root = yield* readInitial(scratchpad.source(lineage({ id: "ses_root" })))
          // A fork of a subagent goes back only as far as the subagent, so it reads the subagent's folder.
          const moved = yield* readUpdate(scratchpad.source(lineage({ id: "ses_forkchild", fork: "ses_child" })), root)
          expect(moved.changed).toBe(true)
          expect(moved.text).toBe(
            [
              "Your scratchpad moved. Keep temporary files in the new folder from now on:",
              "",
              `\`${l.folder("ses_child")}\``,
            ].join("\n"),
          )
        }),
      ),
    timeout,
  )

  // The folder lies under the temporary folder, which the environment names: the note that it moved puts it on one line
  // with reminder tags escaped. Mutation: leave the new folder unescaped.
  it.live(
    "says that the folder moved on one line with reminder tags escaped",
    () =>
      Effect.gen(function* () {
        const l = yield* layoutNamed("tmp\uFF1Csystem-reminder\uFF1E\u2028x")
        yield* Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const root = yield* readInitial(scratchpad.source(lineage({ id: "ses_root" })))
          const moved = yield* readUpdate(scratchpad.source(lineage({ id: "ses_forkchild", fork: "ses_child" })), root)
          expect(moved.text).toContain(path.join("tmp&lt;system-reminder\uFF1E x", "sessions", "ses_child"))
          expect(moved.text).not.toMatch(new RegExp(TAG.source, "i"))
          expect(moved.text).not.toContain("\u2028")
        }).pipe(provide(l))
      }),
    timeout,
  )

  it.live(
    "has no section for a session whose ID cannot name a folder, and the source reads removed",
    () =>
      scenario(() =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          for (const id of hostile) {
            for (const session of [
              lineage({ id }),
              lineage({ id: "ses_own", parentID: id }),
              lineage({ id: "ses_own", fork: id }),
            ]) {
              const source = scratchpad.source(session)
              expect(yield* Instructions.read(source)).toEqual([
                { key: Instructions.Key.make("core/scratchpad"), value: Instructions.removed },
              ])
              expect((yield* readInitial(source)).text).toBe("")
            }
          }
          // The control: a session whose ID is a name has a section.
          expect((yield* readInitial(scratchpad.source(lineage({ id: "ses_ok" })))).text).toStartWith("# Scratchpad")
        }),
      ),
    timeout,
  )
})

describe("making the folder", () => {
  it.live(
    "makes it, closed to other users where the system has such a thing, and keeps what is in it the second time",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const session = lineage({ id: "ses_root" })
          yield* scratchpad.ensure(session)
          const info = yield* Effect.promise(() => fs.lstat(l.folder("ses_root")))
          expect(info.isDirectory()).toBe(true)
          // Windows has no such mode: its temporary folder is already the person's own.
          if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o700)
          yield* Effect.promise(() => Bun.write(path.join(l.folder("ses_root"), "notes.txt"), "keep"))
          yield* scratchpad.ensure(session)
          expect(yield* Effect.promise(() => Bun.file(path.join(l.folder("ses_root"), "notes.txt")).text())).toBe(
            "keep",
          )
        }),
      ),
    timeout,
  )

  it.live(
    "makes the folder of the lineage and not one named after the subagent or the fork",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          yield* scratchpad.ensure(lineage({ id: "ses_child", parentID: "ses_root" }))
          yield* scratchpad.ensure(lineage({ id: "ses_fork", fork: "ses_root" }))
          expect(yield* Effect.promise(() => fs.readdir(l.sessions))).toEqual(["ses_root"])
        }),
      ),
    timeout,
  )

  it.live(
    "does not use a link that stands where the folder should be, and does not fail",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          yield* Effect.promise(async () => {
            await fs.mkdir(l.sessions, { recursive: true })
            await fs.mkdir(l.elsewhere, { recursive: true })
            await fs.symlink(l.elsewhere, l.folder("ses_root"), linkType)
          })
          const logged: unknown[] = []
          yield* scratchpad.ensure(lineage({ id: "ses_root" })).pipe(logging(logged))
          expect(warnings(logged)).toHaveLength(1)
          expect(yield* Effect.promise(() => fs.readdir(l.elsewhere))).toEqual([])
          expect((yield* Effect.promise(() => fs.lstat(l.folder("ses_root")))).isSymbolicLink()).toBe(true)
        }),
      ),
    timeout,
  )

  // FU-M4-070 (class 4), the making side: off Windows the temporary folder is shared, and the name of Orbit's folder in it
  // is known to every user, so what stands at the temporary folder or at the folder of sessions may be another user's.
  // The folder is made only below this user's own folders, by the same check a remove makes (`foreignFolder`), whatever
  // stands there: a link to a folder elsewhere, a link that leads nowhere, or a file. Each cell makes nothing anywhere,
  // logs one warning that names the place, leaves what stands there as it is, and is what `foreignFolder` names. The
  // control is the same layout with the user's own folders. Mutation: dropping the check before the mkdir fails the two
  // cells of a link to a folder, whose target gets the folder.
  for (const at of ["tmp", "sessions"] as const)
    for (const planted of ["a link to a folder elsewhere", "a link that leads nowhere", "a file", "nothing"] as const)
      it.live(
        `makes no folder below ${planted} at the ${at === "tmp" ? "temporary folder" : "folder of sessions"}`,
        () =>
          scenario((l) =>
            Effect.gen(function* () {
              const scratchpad = yield* SessionScratchpad.Service
              const place = at === "tmp" ? l.tmp : l.sessions
              const missing = path.join(l.root, "missing")
              yield* Effect.promise(async () => {
                await fs.mkdir(l.elsewhere, { recursive: true })
                // The layer made the temporary folder; what is planted takes the place's place.
                await fs.rm(place, { recursive: true, force: true })
                await fs.mkdir(path.dirname(place), { recursive: true })
                if (planted === "a link to a folder elsewhere") return fs.symlink(l.elsewhere, place, linkType)
                if (planted === "a link that leads nowhere") return fs.symlink(missing, place, linkType)
                if (planted === "a file") return fs.writeFile(place, "not a folder")
              })
              const logged: unknown[] = []
              yield* scratchpad.ensure(lineage({ id: "ses_x" })).pipe(logging(logged))
              if (planted === "nothing") {
                expect(warnings(logged)).toEqual([])
                expect((yield* Effect.promise(() => fs.lstat(l.folder("ses_x")))).isDirectory()).toBe(true)
                expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBeUndefined()
                return
              }
              expect(warnings(logged)).toHaveLength(1)
              expect(JSON.stringify(logged)).toContain(JSON.stringify(place))
              expect(yield* tree(l.elsewhere)).toEqual([])
              expect(yield* exists(missing)).toBe(false)
              const found = yield* Effect.promise(() => fs.lstat(place))
              expect(planted === "a file" ? found.isFile() : found.isSymbolicLink()).toBe(true)
              expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBe(place)
            }),
          ),
        timeout,
      )

  it.live(
    "logs one line and does not fail when the folder of sessions is a file",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          yield* Effect.promise(() => Bun.write(l.sessions, "not a folder"))
          const logged: unknown[] = []
          yield* scratchpad.ensure(lineage({ id: "ses_root" })).pipe(logging(logged))
          expect(warnings(logged)).toHaveLength(1)
          expect(yield* Effect.promise(() => Bun.file(l.sessions).text())).toBe("not a folder")
        }),
      ),
    timeout,
  )

  // Class 5: the ID is joined into a path only after its shape is checked. Nothing is made anywhere, and each ID
  // that cannot name a folder is told once, with the characters that act on a terminal written out (class 9).
  for (const id of hostile)
    for (const position of ["id", "parentID", "fork"] as const)
      it.live(
        `makes nothing for ${JSON.stringify(id.length > 30 ? `${id.slice(0, 12)}...` : id)} as the ${position}, and logs once`,
        () =>
          scenario((l) =>
            Effect.gen(function* () {
              const scratchpad = yield* SessionScratchpad.Service
              const marker = yield* plant(l, id)
              const before = yield* tree(l.root)
              const logged: unknown[] = []
              const session =
                position === "id"
                  ? lineage({ id })
                  : position === "parentID"
                    ? lineage({ id: "ses_own", parentID: id })
                    : lineage({ id: "ses_own", fork: id })
              yield* scratchpad.ensure(session).pipe(logging(logged))
              expect(yield* tree(l.root)).toEqual(before)
              expect(warnings(logged)).toHaveLength(1)
              if (marker !== undefined) expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("keep")
            }),
          ),
        timeout,
      )

  it.live(
    "writes an ID with control characters out in the line that names it",
    () =>
      scenario(() =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const logged: unknown[] = []
          yield* scratchpad.ensure(lineage({ id: "ses_\u001b]0;title\u0007\u001b[31m" })).pipe(logging(logged))
          expect(warnings(logged)).toHaveLength(1)
          const text = JSON.stringify(logged)
          expect(text).not.toContain("\\u001b")
          expect(text).not.toContain("\\u0007")
          expect(text).toContain("\\\\x1b")
        }),
      ),
    timeout,
  )

  it.live(
    "makes the folder of an ID that is a name, as a control for the rows above",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const scratchpad = yield* SessionScratchpad.Service
          const logged: unknown[] = []
          yield* scratchpad.ensure(lineage({ id: "ses_ok" })).pipe(logging(logged))
          expect(warnings(logged)).toEqual([])
          expect((yield* Effect.promise(() => fs.lstat(l.folder("ses_ok")))).isDirectory()).toBe(true)
        }),
      ),
    timeout,
  )
})

describe("removing the folder with its session", () => {
  it.live(
    "removes the folder when the session whose ID names it is deleted",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          yield* insertSession({ id: "ses_root", directory: project })
          yield* scratchpad.ensure(lineage({ id: "ses_root" }))
          yield* Effect.promise(() => Bun.write(path.join(l.folder("ses_root"), "notes.txt"), "scratch"))
          yield* deleted(bus, "ses_root")
          expect(yield* eventually(exists(l.folder("ses_root")).pipe(Effect.map((there) => !there)))).toBe(true)
          // Only that folder: the folder of sessions and its other folders stay.
          expect(yield* exists(l.sessions)).toBe(true)
        }),
      ),
    timeout,
  )

  it.live(
    "keeps the folder when a subagent or a fork is deleted, and removes it with the session that names it",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          yield* insertSession({ id: "ses_root", directory: project })
          yield* insertSession({ id: "ses_child", directory: project, parentID: "ses_root" })
          yield* insertSession({ id: "ses_fork", directory: project, fork: "ses_root" })
          yield* scratchpad.ensure(lineage({ id: "ses_child", parentID: "ses_root" }))
          // The subagent and the fork go first, and nothing is removed that the session of the folder still uses.
          yield* deleted(bus, "ses_child")
          yield* deleted(bus, "ses_fork")
          expect(yield* settled(l)).toBe(true)
          expect(yield* exists(l.folder("ses_root"))).toBe(true)
          yield* deleted(bus, "ses_root")
          expect(yield* eventually(exists(l.folder("ses_root")).pipe(Effect.map((there) => !there)))).toBe(true)
        }),
      ),
    timeout,
  )

  it.live(
    "keeps the folder of a deleted session while a fork of it is left, so the fork keeps its files",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          yield* insertSession({ id: "ses_root", directory: project })
          yield* insertSession({ id: "ses_fork", directory: project, fork: "ses_root" })
          yield* scratchpad.ensure(lineage({ id: "ses_fork", fork: "ses_root" }))
          yield* Effect.promise(() => Bun.write(path.join(l.folder("ses_root"), "notes.txt"), "the fork's"))
          yield* deleted(bus, "ses_root")
          expect(yield* settled(l)).toBe(true)
          expect(yield* Effect.promise(() => Bun.file(path.join(l.folder("ses_root"), "notes.txt")).text())).toBe(
            "the fork's",
          )
        }),
      ),
    timeout,
  )

  // FU-M4-070 (class 4): the folder of sessions is under the temporary folder, which other users share where the system
  // has users. A remove follows no link: not one that stands at the temporary folder or at the folder of sessions, which
  // would put every session's folder somewhere else, nor one that stands at a session's folder. Each is left alone with
  // one warning, and the folder of a victim's session survives. The control is a real session's folder, which goes as
  // before.
  it.live(
    "a scratchpad remove does not follow a link at the sessions folder or at a session folder",
    () =>
      Effect.gen(function* () {
        for (const at of ["tmp", "sessions", "session"] as const) {
          const l = yield* layout
          const victim = path.join(l.root, "victim")
          const marker = path.join(victim, ...(at === "tmp" ? ["sessions"] : []), "ses_x", "marker")
          const logged: Array<{ level: string; message: unknown[] }> = []
          const logger = Logger.make((entry) => logged.push({ level: entry.logLevel, message: [entry.message].flat() }))
          const warned = () => logged.filter((entry) => entry.level === "Warn")
          const told = yield* Effect.gen(function* () {
            const bus = yield* Bus.Service
            const scratchpad = yield* SessionScratchpad.Service
            yield* Effect.promise(async () => {
              await Bun.write(marker, "keep")
              // The layer made the temporary folder; a link takes its place.
              if (at === "tmp") await fs.rm(l.tmp, { recursive: true, force: true })
              if (at === "tmp") return fs.symlink(victim, l.tmp, linkType)
              await fs.mkdir(l.tmp, { recursive: true })
              if (at === "sessions") return fs.symlink(victim, l.sessions, linkType)
              await fs.mkdir(l.sessions, { recursive: true })
              await fs.symlink(path.join(victim, "ses_x"), l.folder("ses_x"), linkType)
            })
            if (at === "session") {
              // The control: a real folder of a session goes with its session, by the same handler.
              yield* scratchpad.ensure(lineage({ id: "ses_ok" }))
              yield* deleted(bus, "ses_ok")
              expect(yield* eventually(exists(l.folder("ses_ok")).pipe(Effect.map((there) => !there)))).toBe(true)
            }
            yield* deleted(bus, "ses_x")
            return yield* eventually(Effect.sync(() => warned().length > 0))
          }).pipe(provide(l), Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
          expect(yield* exists(marker)).toBe(true)
          expect(told).toBe(true)
          expect(warned()).toHaveLength(1)
          const named = at === "tmp" ? l.tmp : at === "sessions" ? l.sessions : l.folder("ses_x")
          expect(warned()[0]!.message.some((part) => typeof part === "object" && part !== null && Object.values(part).includes(named))).toBe(true)
          // What stands there is left as it is.
          expect((yield* Effect.promise(() => fs.lstat(named))).isSymbolicLink()).toBe(true)
        }
      }),
    timeout,
  )

  // FU-M4-070 (class 4): off Windows the temporary folder is shared, so a folder on the way to the scratchpads that is
  // another user's is refused like a link. A user who is not root meets one at `/`, which root owns; the control is a
  // folder of the user's own.
  test.skipIf(process.platform === "win32" || process.getuid!() === 0)(
    "a folder on the way that is another user's is refused",
    async () => {
      expect((await fs.lstat("/")).uid).not.toBe(process.getuid!())
      expect(await SessionScratchpad.foreignFolder("/")).toBe("/")
      const own = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-scratchpad-own-"))
      expect(await SessionScratchpad.foreignFolder(own)).toBeUndefined()
      await fs.mkdir(path.join(own, "sessions"))
      expect(await SessionScratchpad.foreignFolder(own)).toBeUndefined()
      await fs.rm(own, { recursive: true, force: true })
    },
  )

  // A missing folder on the way to the scratchpads leaves nothing under it to remove, so it is no reason to warn; a link
  // or a file there is.
  it.live("a missing temporary or sessions folder is not taken for another user's", () =>
    Effect.gen(function* () {
      const l = yield* layout
      expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBeUndefined()
      yield* Effect.promise(() => fs.mkdir(l.tmp, { recursive: true }))
      expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBeUndefined()
      // The controls: a file at the folder of sessions, then the folder itself, which is the user's own.
      yield* Effect.promise(() => fs.writeFile(l.sessions, "not a folder"))
      expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBe(l.sessions)
      yield* Effect.promise(async () => {
        await fs.rm(l.sessions)
        await fs.mkdir(l.sessions)
      })
      expect(yield* Effect.promise(() => SessionScratchpad.foreignFolder(l.tmp))).toBeUndefined()
    }),
  )

  // Class 7: a folder on the way that cannot be looked at is not taken for a missing one. With a file where a folder on
  // the way to the temporary folder should be, POSIX says so with ENOTDIR and the check fails; Windows reports the path
  // missing, which leaves nothing under it to remove.
  it.live("a folder on the way that cannot be looked at is not taken for a missing one", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const file = path.join(l.root, "in-the-way")
      yield* Effect.promise(() => fs.writeFile(file, "not a folder"))
      const checked = yield* Effect.promise(() =>
        SessionScratchpad.foreignFolder(path.join(file, "tmp")).then(
          (folder) => ({ folder }),
          (error: NodeJS.ErrnoException) => ({ code: error.code }),
        ),
      )
      expect(checked).toEqual(process.platform === "win32" ? { folder: undefined } : { code: "ENOTDIR" })
    }),
  )

  // Class 7: a session's folder that cannot be looked at is not taken for a missing one either. With the folder of
  // sessions closed to its owner, POSIX answers EACCES for the session's folder: the remove fails with one warning and
  // removes nothing, and once the folder of sessions opens again the same deletion removes it (the control). Root may
  // look into any folder, so the row runs as a user who is not root. It runs off Windows only: a deny in the folders'
  // access lists made `lstat` fail with EPERM on a development machine, but not on the Windows CI runner (run
  // 47365804018).
  describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a closed folder of sessions", () =>
    it.live(
      "a session's folder that cannot be looked at is not taken for a missing one",
      () =>
        Effect.gen(function* () {
          const logged: unknown[] = []
          // The logger reaches the service's own fiber only when it is in place before the service is built.
          yield* scenario((l) =>
            Effect.gen(function* () {
              const bus = yield* Bus.Service
              const scratchpad = yield* SessionScratchpad.Service
              yield* scratchpad.ensure(lineage({ id: "ses_closed" }))
              const told = yield* Effect.gen(function* () {
                yield* Effect.promise(() => fs.chmod(l.sessions, 0))
                yield* deleted(bus, "ses_closed")
                return yield* eventually(Effect.sync(() => warnings(logged).length > 0))
              }).pipe(Effect.ensuring(Effect.promise(() => fs.chmod(l.sessions, 0o700))))
              expect(told).toBe(true)
              expect(warnings(logged)).toEqual(["session scratchpad not removed"])
              expect(yield* exists(l.folder("ses_closed"))).toBe(true)
              yield* deleted(bus, "ses_closed")
              expect(yield* eventually(exists(l.folder("ses_closed")).pipe(Effect.map((there) => !there)))).toBe(
                true,
              )
            }),
          ).pipe(logging(logged))
        }),
      timeout,
    ),
  )

  // A session that never made its folder leaves nothing to remove, so its deletion logs nothing. Deletions are handled
  // in order, so the warning of a link deleted after it shows that it was handled, and it is the only warning.
  it.live(
    "deleting a session whose folder was never made logs nothing",
    () =>
      Effect.gen(function* () {
        const logged: unknown[] = []
        // The logger reaches the service's own fiber only when it is in place before the service is built.
        yield* scenario((l) =>
          Effect.gen(function* () {
            const bus = yield* Bus.Service
            yield* Effect.promise(async () => {
              await fs.mkdir(l.elsewhere, { recursive: true })
              await fs.mkdir(l.sessions, { recursive: true })
              await fs.symlink(l.elsewhere, l.folder("ses_link"), linkType)
            })
            yield* deleted(bus, "ses_nofolder")
            yield* deleted(bus, "ses_link")
            expect(yield* eventually(Effect.sync(() => warnings(logged).length > 0))).toBe(true)
          }),
        ).pipe(logging(logged))
        expect(warnings(logged)).toEqual([
          "session scratchpad not removed: a link or not this user's folder stands on its path",
        ])
      }),
    timeout,
  )

  it.live(
    "removes a link inside the folder as a link, and not what it points to",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          const marker = path.join(l.elsewhere, "marker.txt")
          yield* scratchpad.ensure(lineage({ id: "ses_root" }))
          yield* Effect.promise(async () => {
            await fs.mkdir(l.elsewhere, { recursive: true })
            await Bun.write(marker, "keep")
            await fs.symlink(l.elsewhere, path.join(l.folder("ses_root"), "inner"), linkType)
          })
          yield* deleted(bus, "ses_root")
          expect(yield* eventually(exists(l.folder("ses_root")).pipe(Effect.map((there) => !there)))).toBe(true)
          expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("keep")
        }),
      ),
    timeout,
  )

  // Class 5: a deletion carries only the ID, and a client chose it. Deleting a session with an ID that cannot name a
  // folder, or one whose parent or fork source cannot, leaves a marker at the place that ID would have named.
  for (const id of hostile)
    for (const position of ["id", "parentID", "fork"] as const)
      it.live(
        `leaves what is at ${JSON.stringify(id.length > 30 ? `${id.slice(0, 12)}...` : id)} when its session is deleted, as the ${position}`,
        () =>
          scenario((l) =>
            Effect.gen(function* () {
              const bus = yield* Bus.Service
              const scratchpad = yield* SessionScratchpad.Service
              const marker = yield* plant(l, id)
              const own = position === "id" ? id : "ses_own"
              yield* insertSession({ id, directory: project })
              if (position !== "id")
                yield* insertSession({
                  id: own,
                  directory: project,
                  ...(position === "parentID" ? { parentID: id } : { fork: id }),
                })
              yield* scratchpad.ensure(
                position === "id"
                  ? lineage({ id })
                  : position === "parentID"
                    ? lineage({ id: own, parentID: id })
                    : lineage({ id: own, fork: id }),
              )
              yield* deleted(bus, own)
              if (position !== "id") yield* deleted(bus, id)
              expect(yield* settled(l)).toBe(true)
              if (marker !== undefined) expect(yield* Effect.promise(() => Bun.file(marker).text())).toBe("keep")
            }),
          ),
        timeout,
      )

  // The control for the rows above: the sentinel's folder is made and removed by the same path, so a row cannot pass
  // because deletions are never handled.
  it.live(
    "removes the folder of an ID that is a name, as a control for the rows above",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          yield* scratchpad.ensure(lineage({ id: "ses_ok" }))
          expect(yield* exists(l.folder("ses_ok"))).toBe(true)
          yield* deleted(bus, "ses_ok")
          expect(yield* eventually(exists(l.folder("ses_ok")).pipe(Effect.map((there) => !there)))).toBe(true)
        }),
      ),
    timeout,
  )
})

// The whole path, through the session service and a booted location, the way a client deletes a session. The service
// of the location handles the deletion, so the folder is gone without the test publishing anything.
describe("deleting a session through the session service", () => {
  const transport = Layer.succeed(
    SessionModelTransport.Service,
    SessionModelTransport.Service.of({
      bind: () => ({ execute: () => Effect.die("Unexpected WebSocket execution") }),
      close: () => Effect.void,
      closeAll: Effect.void,
    }),
  )
  const instanceLayer = (l: Layout) =>
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        SessionProjector.node,
        SessionStore.node,
        SessionEnvironment.node,
        Session.node,
        Instance.node,
        LocationServiceMap.node,
      ]),
      [
        Global.node.replace(globalOf(l)),
        Project.node.replace(globalProjectNode),
        SessionExecution.node.replace(SessionExecution.noopLayer),
        SessionModelTransport.node.replace(transport),
        offlineModels,
      ],
    )

  it.live(
    "removes the folder with the session whose ID names it, and not with a subagent",
    () =>
      Effect.gen(function* () {
        const l = yield* layout
        const directory = (yield* tmpdirScoped()).path
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const locations = yield* LocationServiceMap.Service
          const at = Location.Ref.make({ directory: AbsolutePath.make(directory) })
          const root = yield* sessions.create({ location: at })
          const child = yield* sessions.create({ parentID: root.id })
          const context = yield* Effect.acquireRelease(locations.contextEffect(at), () => locations.invalidate(at))
          const scratchpad = Context.get(context, SessionScratchpad.Service)
          yield* scratchpad.ensure(child)
          const folder = l.folder(root.id)
          expect(yield* exists(folder)).toBe(true)

          yield* sessions.remove(child.id)
          // The subagent shares the folder, so deleting the subagent leaves it.
          yield* Effect.sleep("300 millis")
          expect(yield* exists(folder)).toBe(true)

          yield* sessions.remove(root.id)
          expect(yield* eventually(exists(folder).pipe(Effect.map((there) => !there)))).toBe(true)
        }).pipe(Effect.provide(instanceLayer(l)))
      }),
    timeout,
  )

  it.live(
    "keeps the folder of a deleted session while a fork of it is left",
    () =>
      Effect.gen(function* () {
        const l = yield* layout
        const directory = (yield* tmpdirScoped()).path
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const locations = yield* LocationServiceMap.Service
          const at = Location.Ref.make({ directory: AbsolutePath.make(directory) })
          const root = yield* sessions.create({ location: at })
          const context = yield* Effect.acquireRelease(locations.contextEffect(at), () => locations.invalidate(at))
          const scratchpad = Context.get(context, SessionScratchpad.Service)
          // A fork needs a message to fork at, and the row is what the guard reads, so it is stored as a fork is.
          yield* insertSession({ id: "ses_forked_later", directory, fork: root.id })
          yield* scratchpad.ensure(root)
          yield* sessions.remove(root.id)
          yield* Effect.sleep("300 millis")
          expect(yield* exists(l.folder(root.id))).toBe(true)
        }).pipe(Effect.provide(instanceLayer(l)))
      }),
    timeout,
  )
})

// A row keeps a folder only when its lineage goes back to the deleted session: by its parent, or by its fork source
// when it has no parent. A fork that is itself a subagent goes back to its parent.
describe("the rows that keep a folder", () => {
  it.live(
    "does not keep the folder for a fork that has a parent of its own",
    () =>
      scenario((l) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const scratchpad = yield* SessionScratchpad.Service
          yield* insertSession({ id: "ses_root", directory: project })
          yield* insertSession({ id: "ses_parent", directory: project })
          yield* insertSession({ id: "ses_fork", directory: project, parentID: "ses_parent", fork: "ses_root" })
          yield* scratchpad.ensure(lineage({ id: "ses_root" }))
          yield* deleted(bus, "ses_root")
          expect(yield* eventually(exists(l.folder("ses_root")).pipe(Effect.map((there) => !there)))).toBe(true)
        }),
      ),
    timeout,
  )
})
