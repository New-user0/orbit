import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Agent } from "@orbit/core/agent"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { testEffect } from "../lib/effect"
import { agentsKnown, inSession } from "../lib/permission-mode-transform"
import { build, check, type Decision, documents, loaded, originOf, rule } from "../lib/permission-floor"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3-p1 4.3: no door accepts an origin (class 8). A rule's origin says where it came from and carries Orbit's
// marks (its own folders, a mode's rule, the default question, the scratchpad, saved tool results, the memory folder),
// which change what a rule may decide. Only Orbit's loaders stamp it: every door that decodes rules from outside drops
// the origin a rule claims and stamps its own, so a document, an agent file, a managed file, a session's creator or a
// session file that writes `origin` gets the rule as its own. Each row writes one rule per mark through its door, each
// rule claiming that mark, and asks what decides it.
//
// On the base no rule carries an origin and every mark is the rule object's own, so the decisions already hold (the
// first test pins them against the new field) and the stamps cannot be read (the second test fails for want of `check`
// and the origin). Mutation: decode the config `permissions` with the full `Rule` schema (the user and project rows,
// O1 to O12, then keep the claimed mark and source).

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

const MARKS = ["own-folder", "mode", "default-ask", "scratchpad", "tool-output", "memory"] as const
type Mark = (typeof MARKS)[number]
const DOORS = ["user", "project", "agent", "managed", "session", "import"] as const
type Door = (typeof DOORS)[number]
const cell = (door: Door, mark: Mark) => `O${DOORS.indexOf(door) * MARKS.length + MARKS.indexOf(mark) + 1}`

/** The rule a door is given for a mark: it claims that mark, and Orbit's own source, with folders of its choosing. */
const forged = (door: Door, mark: Mark, elsewhere: string) => ({
  ...rule("Read", `o/${door}/${mark}.txt`, mark === "default-ask" ? "ask" : "deny"),
  origin: { source: "builtin", mark, folders: [elsewhere] },
})
const forgedAll = (door: Door, elsewhere: string) => MARKS.map((mark) => forged(door, mark, elsewhere))

// The stamp each door gives a rule it decoded, and the stage that decides one of its rules.
const stamps: Record<Exclude<Door, "import">, Record<string, unknown>> = {
  user: { source: "config", scope: "user" },
  project: { source: "config", scope: "project" },
  agent: { source: "agent" },
  managed: { source: "managed" },
  session: { source: "session" },
}

const setup = () =>
  Effect.gen(function* () {
    const made = yield* documents({ beside: ["elsewhere"] })
    const elsewhere = path.join(made.root, "elsewhere")
    // The documents are written once the folder beside the repository is known, before the stack starts.
    const front = [
      "description: An agent whose file claims Orbit's marks",
      `permissions: ${JSON.stringify(forgedAll("agent", elsewhere))}`,
    ].join("\n")
    yield* Effect.promise(async () => {
      await Bun.write(made.written.user, JSON.stringify({ permissions: forgedAll("user", elsewhere) }))
      await Bun.write(made.written.project, JSON.stringify({ permissions: forgedAll("project", elsewhere) }))
      await Bun.write(
        made.written.managed,
        JSON.stringify({
          // A managed allow for the default-ask rows: it lifts only the question nobody wrote, so a rule that the mark
          // it claims made the default question would read allow.
          permissions: [rule("Read", "o/*/default-ask.txt", "allow"), ...forgedAll("managed", elsewhere)],
        }),
      )
      await Bun.write(path.join(made.repo, ".orbit", "agents", "forger.md"), `---\n${front}\n---\nForges origins.\n`)
    })
    return { ...made, elsewhere }
  })

/** The sessions the rows ask in: one with no rules, one created with the forged rules, one imported with them. */
const sessionsOf = Effect.fn("sessionsOf")(function* (made: Effect.Success<ReturnType<typeof setup>>) {
  const sessions = yield* Session.Service
  const transfer = yield* SessionTransfer.Service
  const plain = yield* sessions.create({ location: made.location })
  const created = yield* sessions.create({
    location: made.location,
    permissions: forgedAll("session", made.elsewhere) as unknown as Permission.Ruleset,
  })
  const exported = yield* transfer.export({ sessionID: plain.id })
  const imported = yield* transfer.import({
    location: made.location,
    data: {
      ...exported,
      info: {
        ...exported.info,
        id: Session.ID.create(),
        permissions: forgedAll("import", made.elsewhere) as unknown as Permission.Ruleset,
      },
    },
  })
  yield* loaded(
    plain.id,
    ["build"],
    [rule("Read", "o/project/memory.txt", "deny"), rule("Read", "o/user/memory.txt", "deny")],
  )
  yield* loaded(plain.id, ["forger"], [rule("Read", "o/agent/memory.txt", "deny")])
  return { plain: plain.id, created: created.id, imported: imported.id }
})

/** The session and agent a door's rules are asked about in. */
const placeOf = (door: Door, ids: Effect.Success<ReturnType<typeof sessionsOf>>) => ({
  sessionID: door === "session" ? ids.created : door === "import" ? ids.imported : ids.plain,
  agent: door === "agent" ? Agent.ID.make("forger") : build,
})

describe("permissions-3 test 7: no door accepts an origin (4.3)", () => {
  it.live("a claimed mark changes nothing the rule decides, at every door (O1 to O36)", () =>
    // What each claimed mark would change if it were taken: an own-folder rule does not decide a place a link leads out
    // to (`escaped`); a mode's rule is skipped by a shell command's probe; the default question is lifted by a managed
    // allow; a scratchpad, tool-output or memory rule is cut to, or replaced by, Orbit's own folders and no longer names
    // the place. Taken as the door's own, each still denies, asks, or (imported, where no rule comes through) allows.
    Effect.gen(function* () {
      const made = yield* setup()
      yield* Effect.gen(function* () {
        const ids = yield* sessionsOf(made)
        const actual: Record<string, Decision | boolean> = {}
        const expected: Record<string, Decision | boolean> = {}
        for (const door of DOORS)
          for (const mark of MARKS) {
            const place = placeOf(door, ids)
            const resource = `o/${door}/${mark}.txt`
            const input: Permission.AssertInput = { ...place, action: "Read", resources: [resource] }
            const name = `${cell(door, mark)} ${door} ${mark}`
            actual[name] = yield* inSession(
              place.sessionID,
              Effect.gen(function* () {
                const permission = yield* Permission.Service
                if (mark === "mode") return yield* permission.denied({ ...input, probe: true })
                const asked = yield* permission.ask(mark === "own-folder" ? { ...input, escaped: [resource] } : input)
                if (asked.effect === "ask") yield* permission.reply({ requestID: asked.id, reply: "reject" })
                return asked.effect
              }),
            )
            expected[name] =
              door === "import"
                ? mark === "mode"
                  ? false
                  : "allow"
                : mark === "mode"
                  ? true
                  : mark === "default-ask"
                    ? "ask"
                    : "deny"
          }
        expect(actual).toEqual(expected)
      }).pipe(Effect.provide(made.stack))
    }),
  )

  it.live("each door stamps its own origin and drops the one a rule claims (O1 to O36)", () =>
    Effect.gen(function* () {
      const made = yield* setup()
      yield* Effect.gen(function* () {
        const ids = yield* sessionsOf(made)
        const actual: Record<string, unknown> = {}
        const expected: Record<string, unknown> = {}
        for (const door of DOORS)
          for (const mark of MARKS) {
            const place = placeOf(door, ids)
            const result = yield* check({ ...place, action: "Read", resources: [`o/${door}/${mark}.txt`] })
            const origin = originOf(result.rule)
            const name = `${cell(door, mark)} ${door} ${mark}`
            actual[name] = {
              source: origin?.source,
              ...(origin?.scope === undefined || door === "agent" ? {} : { scope: origin.scope }),
              mark: origin?.mark,
              folders: origin?.folders,
            }
            // An imported session takes none of the file's rules: the agent's own allow decides.
            expected[name] =
              door === "import"
                ? { source: "builtin", mark: undefined, folders: undefined }
                : { ...stamps[door], mark: undefined, folders: undefined }
          }
        expect(actual).toEqual(expected)
        // The session as stored keeps none of the claims: whatever origin a stored rule is read with, it is not the one
        // the creator wrote.
        const sessions = yield* Session.Service
        const stored = (yield* sessions.get(ids.created)).permissions ?? []
        expect(stored.map((item) => originOf(item)?.mark)).toEqual(stored.map(() => undefined))
        expect(stored.some((item) => originOf(item)?.source === "builtin")).toBe(false)
        expect((yield* sessions.get(ids.imported)).permissions ?? []).toEqual([])
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3-p1: a session's update is a door too (4.3, class 8)", () => {
  // The rules a client gives a session it updates (the API, a plugin host) keep none of the origins they claim, as the
  // rules it creates the session with keep none: the session stores only what they are, and each decides as a rule of
  // the session's. Mutation: store the rules of an update as given (the stored marks then read back).
  it.live("stores none of the origins an update's rules claim, and each decides as the session's", () =>
    Effect.gen(function* () {
      const made = yield* documents({ beside: ["elsewhere"] })
      const elsewhere = path.join(made.root, "elsewhere")
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        // Until the built-in agents exist, a check as one of them reads the rules of an agent that is missing.
        yield* agentsKnown(session.id, ["build"])
        yield* sessions.setPermissions({
          sessionID: session.id,
          permissions: forgedAll("session", elsewhere) as unknown as Permission.Ruleset,
        })
        const stored = (yield* sessions.get(session.id)).permissions ?? []
        expect(stored.map((item) => item.resource)).toEqual(MARKS.map((mark) => `o/session/${mark}.txt`))
        expect(stored.map((item) => originOf(item))).toEqual(stored.map(() => undefined))
        const actual: Record<string, unknown> = {}
        for (const mark of MARKS) {
          const result = yield* check({
            sessionID: session.id,
            agent: build,
            action: "Read",
            resources: [`o/session/${mark}.txt`],
          })
          actual[mark] = { effect: result.effect, origin: originOf(result.rule) }
        }
        expect(actual).toEqual(
          Object.fromEntries(
            MARKS.map((mark) => [
              mark,
              { effect: mark === "default-ask" ? "ask" : "deny", origin: { source: "session" } },
            ]),
          ),
        )
      }).pipe(Effect.provide(made.stack))
    }),
  )
})
