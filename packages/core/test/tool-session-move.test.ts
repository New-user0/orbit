import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schedule } from "effect"
import { AbsolutePath } from "@orbit/core/schema"
import type { Session } from "@orbit/core/session"
import { testEffect } from "./lib/effect"
import { MOVED_EVENT, calls, done, family, type Family } from "./lib/session-working-directories"

// permissions-6-p2 T12 (§2a B, §4.0 M0 to M4; FU-M2-105; classes 3 and 12). The model's `session_move` asks the folder
// question for a destination outside the working set, about the folder it then moves to, and a decline leaves the
// session where it is. Trust is decided first, with no question. The person's and trusted code's doors (the move route's
// `Session.move`, a plugin's `ctx.session.move`) ask nothing. Each row drives the real runner: a scripted model calls
// `tools.orbit.session_move` through `Execute`, as a model does.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository and runs one or two scripted steps.
setDefaultTimeout(60_000)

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

  // M4 (class 12): the person's door asks nothing for a folder outside, and still checks trust. The move route calls
  // `Session.move`, and a plugin's `ctx.session.move` is `Session.move` itself (`plugin/host.ts`), so these rows are both
  // doors; the model's tool, which reaches the same function after its question, is the control above. Mutation: put the
  // question in `SessionMove.move` (each row here asks).
  it.live("the move route and a plugin's move ask nothing, and still check trust", () =>
    Effect.gen(function* () {
      const f = yield* family()
      // A session takes a move at its next boundary, which an idle session reaches at once.
      const movedTo = (target: string) =>
        where(f).pipe(
          Effect.repeat({ until: (at) => at === target, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("20 seconds"),
        )
      yield* f.sessions().move({ sessionID: f.sessionID, directory: AbsolutePath.make(f.outside) })
      expect(yield* movedTo(f.outside)).toBe(f.outside)
      expect(yield* f.pending(f.sessionID)).toEqual([])

      const target = yield* elsewhere(f)
      yield* f.sessions().move({ sessionID: f.sessionID, directory: AbsolutePath.make("~/elsewhere") })
      expect(yield* movedTo(target)).toBe(target)
      expect(yield* f.pending(f.sessionID)).toEqual([])

      const refused = yield* f
        .sessions()
        .move({ sessionID: f.sessionID, directory: AbsolutePath.make(f.home) })
        .pipe(Effect.flip)
      expect(refused).toMatchObject({ _tag: "WorkspaceTrust.UntrustedError", directory: f.home })
      expect(yield* where(f)).toBe(target)
    }),
  )
})
