import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import type { Session } from "@orbit/core/session"
import { FSUtil } from "@orbit/util/fs-util"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { MOVED_EVENT, calls, done, family, type Family } from "./lib/session-working-directories"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// permissions-6-p2 T12 (§2a B, §4.0 M0 to M4, row 43; FU-M2-105; classes 3, 4 and 12). The model's `session_move` asks
// the folder question for a destination outside the working set, about the folder it then moves to, and a decline leaves
// the session where it is. Trust is decided first, and a share or a device is refused before anything reads it, each
// with no question. Trusted code's door (a plugin tool's `ctx.session.move`) asks nothing; the move route's rows are in
// `server/test/session-working-directories.test.ts`. Each row drives the real runner: a scripted model calls
// `tools.orbit.session_move` through `Execute`, as a model does, or the plugin's tool.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository and runs one or two scripted steps.
setDefaultTimeout(CORE_STALL_LIMIT)

/** A model answer that moves the session to `directory` through Code Mode. */
const move = (id: string, directory: string) =>
  calls({
    id,
    name: "Execute",
    input: { code: `return await tools.orbit.session_move(${JSON.stringify({ directory })})` },
  })

/** Where the session works now. */
const where = (f: Family, sessionID: Session.ID = f.sessionID) =>
  f
    .sessions()
    .get(sessionID)
    .pipe(Effect.map((info) => String(info.location.directory)))

/** The state the session's stored history keeps for the tool call `id`. */
const toolState = (f: Family, id: string) =>
  f
    .sessions()
    .messages({ sessionID: f.sessionID })
    .pipe(
      Effect.map((messages) =>
        messages
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .find((part) => part.type === "tool" && part.id === id),
      ),
      Effect.map((part) => (part?.type === "tool" ? part.state : undefined)),
    )

/**
 * A plugin of the person's config whose `relocate` tool moves the session it runs in with `ctx.session.move`, the door a
 * plugin has, and answers how a refusal reached it.
 */
const RELOCATOR = `export default {
  id: "relocator",
  async setup(ctx) {
    await ctx.tool.transform((editor) =>
      editor.add({
        name: "relocate",
        description: "Move this session to a folder",
        input: {
          type: "object",
          properties: { directory: { type: "string" } },
          required: ["directory"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          try {
            await ctx.session.move({ sessionID: context.sessionID, directory: input.directory })
            return { content: "moved" }
          } catch (error) {
            return { content: "refused " + error._tag + " " + error.directory }
          }
        },
      }),
    )
  },
}
`

const elsewhere = (f: Family) =>
  Effect.promise(() => fs.mkdir(path.join(f.home, "elsewhere"))).pipe(Effect.as(path.join(f.home, "elsewhere")))

describe("permissions-6-p2 T12: the model's session_move", () => {
  it.live("session_move asks for a destination outside the working set and moves to the folder it asked about", () =>
    Effect.gen(function* () {
      // M0, the oracle: a destination in a working directory is inside the working set, so nothing is asked.
      const inside = yield* family({ user: { additional_directories: [path.join("..", "working")] } })
      yield* inside.push(move("into-working", inside.working), done("into-working-done"))
      expect(yield* inside.run("Move into the working directory")).toEqual([])
      expect(yield* where(inside)).toBe(inside.working)

      // M1, the marker: `~/elsewhere`, outside, spelled with `~`. One folder question, about the folder the `~`
      // resolves to; turned down, the session stays and records no move, and the call fails. Mutation: skip
      // `authorizeExternal` (nothing is asked and the session moves).
      const declined = yield* family()
      const target = yield* elsewhere(declined)
      yield* declined.push(move("declined", "~/elsewhere"), done("declined-done"))
      const asked = yield* declined.run("Move elsewhere", declined.sessionID, "reject")
      expect(asked.map((request) => [request.action, request.metadata?.paths])).toEqual([
        ["external_directory", [target]],
      ])
      expect(yield* where(declined)).toBe(declined.repo)
      expect(yield* declined.events(declined.sessionID, MOVED_EVENT)).toEqual([])
      expect(yield* toolState(declined, "declined")).toMatchObject({ status: "error" })

      // M2: answered once, the session moves to exactly the folder it asked about.
      const allowed = yield* family()
      const destination = yield* elsewhere(allowed)
      yield* allowed.push(move("allowed", "~/elsewhere"), done("allowed-done"))
      const once = yield* allowed.run("Move elsewhere", allowed.sessionID, "once")
      expect(once.map((request) => request.metadata?.paths)).toEqual([[destination]])
      expect(yield* where(allowed)).toBe(destination)
      // The model is told the folder it moved to, not the `~` it wrote. Mutation: answer with the input's spelling.
      // Separators read as `/` however many times the state's JSON escaped them.
      const told = JSON.stringify(yield* toolState(allowed, "allowed")).replace(/\\+/g, "/")
      expect(told).toContain(destination.replaceAll("\\", "/"))
    }),
  )

  // M3 (class 3, ownership row 48): trust is decided on the destination's canonical folder before any question. The
  // home folder is never trusted implicitly, so a move there is refused, naming it, and nothing is asked.
  it.live("an untrusted destination is refused before any question", () =>
    Effect.gen(function* () {
      const f = yield* family()
      yield* f.push(move("home", "~"), done("home-done"))
      expect(yield* f.run("Move home")).toEqual([])
      expect(yield* where(f)).toBe(f.repo)
      expect(JSON.stringify(yield* toolState(f, "home"))).toContain(
        `${JSON.stringify(f.home).slice(1, -1)} is not trusted`,
      )
      // The control in the same run: the move the model makes next, to a trusted folder outside, is asked about.
      const target = yield* elsewhere(f)
      yield* f.push(move("elsewhere", target), done("elsewhere-done"))
      expect((yield* f.run("Move elsewhere")).map((request) => request.metadata?.paths)).toEqual([[target]])
    }),
  )

  // M4 (class 12): trusted code's door asks nothing for a folder outside, and still checks trust. A plugin of the person's
  // own config adds a tool that calls `ctx.session.move`, and the scripted model calls that tool through the runner. The
  // model's `session_move`, which reaches the same function after its question, is the control above; the move route's
  // rows are in `server/test/session-working-directories.test.ts`. Mutation: put the question in `SessionMove.move`
  // (each move here asks).
  it.live("a plugin's move asks nothing, and still checks trust", () =>
    Effect.gen(function* () {
      // A configured plugin is a folder.
      const plugin = path.join((yield* tmpdirScoped()).path, "relocator")
      yield* Effect.promise(() => Bun.write(path.join(plugin, "index.ts"), RELOCATOR))
      const f = yield* family({
        user: { plugins: [plugin], permissions: [{ action: "relocate", resource: "*", effect: "allow" }] },
      })
      const relocate = (id: string, directory: string) =>
        f.push(calls({ id, name: "relocate", input: { directory } }), done(`${id}-done`))

      yield* relocate("outside", f.outside)
      expect(yield* f.run("Move outside")).toEqual([])
      expect(yield* where(f)).toBe(f.outside)

      // `~` is read from the session's folder as the model's tool reads it.
      const target = yield* elsewhere(f)
      yield* relocate("elsewhere", "~/elsewhere")
      expect(yield* f.run("Move elsewhere")).toEqual([])
      expect(yield* where(f)).toBe(target)

      // Trust is still decided: the home folder is not trusted, so the move is refused, naming it, and nothing is asked.
      yield* relocate("home", f.home)
      expect(yield* f.run("Move home")).toEqual([])
      expect(yield* where(f)).toBe(target)
      expect(yield* toolState(f, "home")).toMatchObject({
        status: "completed",
        content: [{ type: "text", text: `refused WorkspaceTrust.UntrustedError ${f.home}` }],
      })
      expect(yield* f.events(f.sessionID, MOVED_EVENT)).toHaveLength(2)
    }),
  )

  // Row 43 (class 4, spec §3): a share or a device connects to its host, with the person's credentials, when anything
  // reads it, so the model's move refuses one, named or reached through a link, before anything reads it and before any
  // question. The file system records every path it is called with, so the rows pin what was touched, not how fast the
  // answer came. Only Windows has shares, and the link row needs a clone that makes symlinks (Developer Mode, as on
  // Windows CI). Control: the same run's move to a folder outside is asked about. Mutation: remove the share check in
  // `SessionMove` (the file system is handed the share, and the link is statted).
  ;(process.platform === "win32" ? it.live : it.live.skip)(
    "session_move refuses a share, a device and a link to a share before anything reads it or asks",
    () =>
      Effect.gen(function* () {
        const recorded = recordedFileSystem()
        const f = yield* family({ replace: [FSUtil.node.replace(recorded.layer)] })
        const host = `orbit-move-${Date.now()}-${Math.random().toString(36).slice(2)}.invalid`
        const link = path.join(f.root, "shared")
        yield* Effect.promise(() => fs.symlink(`\\\\${host}\\share\\dir`, link, "dir"))
        // The link reads back as the share, so the row cannot pass without checking one.
        expect((yield* Effect.promise(() => fs.readlink(link))).startsWith("\\\\")).toBe(true)
        const rows = [
          ["share", `\\\\${host}\\share\\x`],
          ["share with forward slashes", `//${host}/share/x`],
          ["UNC device", `\\\\?\\UNC\\${host}\\share\\x`],
          ["device", "\\\\.\\Volume{00000000-0000-0000-0000-000000000000}\\x"],
          ["link to a share", link],
          ["below a link to a share", path.join(link, "x")],
        ] as const
        recorded.touched.length = 0
        recorded.calls.length = 0
        for (const [index, [, directory]] of rows.entries()) {
          yield* f.push(move(`share-${index}`, directory), done(`share-${index}-done`))
          expect(yield* f.run(`Move to ${directory}`)).toEqual([])
          expect(yield* toolState(f, `share-${index}`)).toMatchObject({
            metadata: { toolCalls: [{ status: "error" }] },
          })
        }
        expect(sharesTouched(recorded.touched)).toEqual([])
        // The links on the way are read, and nothing else reads the link: a stat or a resolve of it opens the share.
        expect(recorded.calls.filter((call) => call.includes(link) && !call.startsWith(`readLink ${link}`))).toEqual([])
        expect(yield* where(f)).toBe(f.repo)
        expect(yield* f.events(f.sessionID, MOVED_EVENT)).toEqual([])

        // Control: a folder on the disk outside the working set is read and asked about.
        yield* f.push(move("outside", f.outside), done("outside-done"))
        const asked = yield* f.run("Move outside", f.sessionID, "reject")
        expect(asked.map((request) => request.metadata?.paths)).toEqual([[f.outside]])
      }),
  )
})
