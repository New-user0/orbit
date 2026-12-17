import { describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Agent } from "@orbit/core/agent"
import { PermissionMatch } from "@orbit/core/permission/match"
import { Session } from "@orbit/core/session"
import { testEffect } from "../lib/effect"
import { agentRules } from "../lib/permission-mode-transform"
import {
  build,
  type Decision,
  decide,
  documents,
  evaluateHook,
  explore,
  loaded,
  plan,
  rule,
  saveAlways,
  slashed,
} from "../lib/permission-floor"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3-p1: the deny floor. Rules are grouped by where they came from (the agent's own, one group per config
// document, the session's, the saved approvals) and the groups combine deny, then ask, then allow: a deny from any group
// denies, an ask that someone wrote asks over any allow, and only a default ask is lifted by an allow from another group.
// Inside a group the last matching rule still decides, so a document can carve out of its own deny. Every test runs the
// real Session, the real Location services, the real config loader over a real user, project and local document, and
// the real managed settings file. Nothing here is about trust: the core preload trusts every folder, so the project's
// documents load.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

describe("permissions-3 4.2: nothing below lifts the floor", () => {
  // Rows are where a deny or an ask that someone wrote comes from; columns are what must not lift it. Each cell asks
  // twice: once for a deny of the row's source (expected deny) and once for its ask (expected ask). Every resource names
  // its row and column, so each lifter matches only its own cell.
  //
  // Mutation: combine the groups by the last match across all of them (the base's single list). The later-document
  // cells of the user and project rows (F11, F16), the saved-always ask cells (F2, F7, F12, F17, F22) and the session
  // allow cells (F3, F8, F13, F18) then read allow.
  type Column = "later" | "saved" | "session" | "hook" | "managed"
  const COLUMNS: ReadonlyArray<Column> = ["later", "saved", "session", "hook", "managed"]
  type Source = "builtin" | "agent" | "user" | "project" | "session"
  const SOURCES: ReadonlyArray<Source> = ["builtin", "agent", "user", "project", "session"]
  // The cell numbers of permissions-3 4.2; the session row has no session-allow column.
  const cell = (source: Source, column: Column) => {
    const row = SOURCES.indexOf(source)
    const index = COLUMNS.indexOf(column)
    if (source !== "session") return `F${row * 5 + index + 1}`
    return `F${21 + ["later", "saved", "hook", "managed"].indexOf(column)}`
  }
  const columns = (source: Source) => COLUMNS.filter((column) => source !== "session" || column !== "session")

  // The two questions of a cell: the deny and the ask of the row's source, each with the agent that holds it.
  const queries = (source: Source, column: Column) =>
    source === "builtin"
      ? [
          // Explore denies every edit (`* * deny`); every agent asks before reading a `.env` file.
          { effect: "deny" as const, agent: explore, action: "Edit", resource: `b/${column}-deny.txt` },
          { effect: "ask" as const, agent: build, action: "Read", resource: `b/${column}-ask/.env` },
        ]
      : [
          { effect: "deny" as const, agent: build, action: "Edit", resource: `${source[0]}/${column}-deny.txt` },
          { effect: "ask" as const, agent: build, action: "Edit", resource: `${source[0]}/${column}-ask.txt` },
        ]
  // The deny and the ask that `source` writes for each column.
  const written = (source: "a" | "u" | "p" | "s") =>
    COLUMNS.flatMap((column) => [
      rule("Edit", `${source}/${column}-deny.txt`, "deny"),
      rule("Edit", `${source}/${column}-ask.txt`, "ask"),
    ])

  const setup = () =>
    documents({
      user: {
        permissions: [
          ...written("u"),
          // The later document for the built-in row.
          rule("Edit", "b/later*", "allow"),
          rule("Read", "b/later*", "allow"),
        ],
        agents: { build: { permissions: written("a") } },
      },
      project: {
        permissions: [
          ...written("p"),
          // The later document for the `agents.<id>.permissions`, the user and the session rows.
          rule("Edit", "a/later*", "allow"),
          rule("Edit", "u/later*", "allow"),
          rule("Edit", "s/later*", "allow"),
        ],
      },
      // The later document for the project row.
      local: { permissions: [rule("Edit", "p/later*", "allow")] },
      managed: { permissions: [rule("Edit", "*/managed*", "allow"), rule("Read", "*/managed*", "allow")] },
    })

  it.live("every deny and every written ask holds against what comes below it (F1 to F24)", () =>
    Effect.gen(function* () {
      const made = yield* setup()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({
          location: made.location,
          permissions: [...written("s"), rule("Edit", "*/session*", "allow"), rule("Read", "*/session*", "allow")],
        })
        yield* loaded(
          session.id,
          ["build", "explore"],
          [
            rule("Edit", "u/later-deny.txt", "deny"),
            rule("Edit", "p/later-deny.txt", "deny"),
            rule("Edit", "p/later*", "allow"),
            rule("Read", "b/later*", "allow"),
          ],
        )
        yield* loaded(session.id, ["build"], [rule("Edit", "a/later-deny.txt", "deny")])
        yield* saveAlways(session.id, "Edit", ["*/saved*"])
        yield* saveAlways(session.id, "Read", ["*/saved*"])
        yield* evaluateHook(session.id, (event) =>
          Effect.sync(() => {
            if (event.resources.some((resource) => resource.includes("/hook"))) event.effect = "allow"
          }),
        )
        const actual: Record<string, Decision> = {}
        const expected: Record<string, Decision> = {}
        for (const source of SOURCES)
          for (const column of columns(source))
            for (const query of queries(source, column)) {
              const name = `${cell(source, column)} ${source} ${query.effect} under ${column}`
              const decided = yield* decide({
                sessionID: session.id,
                agent: query.agent,
                action: query.action,
                resources: [query.resource],
              })
              actual[name] = decided.effect
              expected[name] = query.effect
            }
        expect(actual).toEqual(expected)
      }).pipe(Effect.provide(made.stack))
    }),
  )

  it.live("the controls: a carve-out, a saved always over the default ask, an agent entry over its own deny", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: {
          permissions: [rule("Edit", "carve/*", "deny"), rule("Edit", "carve/open.txt", "allow")],
          agents: { explore: { permissions: [rule("Edit", "entry/*", "allow")] } },
        },
        beside: ["elsewhere", "unsaved"],
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Edit", "carve/open.txt", "allow")])
        yield* loaded(session.id, ["explore"], [rule("Edit", "entry/*", "allow")])
        const elsewhere = `${slashed(path.join(made.root, "elsewhere"))}/*`
        const unsaved = `${slashed(path.join(made.root, "unsaved"))}/*`
        yield* saveAlways(session.id, "external_directory", [elsewhere])
        const ask = (agent: Agent.ID, action: string, resource: string) =>
          decide({ sessionID: session.id, agent, action, resources: [resource] }).pipe(
            Effect.map((decided) => decided.effect),
          )
        expect({
          "a document's own later allow carves out of its deny": yield* ask(build, "Edit", "carve/open.txt"),
          "the rest of that deny holds": yield* ask(build, "Edit", "carve/shut.txt"),
          "a saved always lifts the default question for a folder outside": yield* ask(
            build,
            "external_directory",
            elsewhere,
          ),
          "a folder nobody saved is still asked about": yield* ask(build, "external_directory", unsaved),
          "an agents.<id>.permissions allow lifts that agent's own deny": yield* ask(explore, "Edit", "entry/x.txt"),
        }).toEqual({
          "a document's own later allow carves out of its deny": "allow",
          "the rest of that deny holds": "deny",
          "a saved always lifts the default question for a folder outside": "allow",
          "a folder nobody saved is still asked about": "ask",
          "an agents.<id>.permissions allow lifts that agent's own deny": "allow",
        })
      }).pipe(Effect.provide(made.stack))
    }),
  )

  it.live("D9: Plan's ask for every command is the mode's, so a person's allow and a saved always lift it", () =>
    // Plan asks about every shell command by a rule the mode puts on it, not one the person wrote, so it is not an explicit
    // ask: a document's allow and a saved always lift it as they do on the base, until permissions-7-p2 removes the rule.
    // Mutation: leave Plan's `Bash * ask` unmarked (both rows then read ask, as an explicit ask does).
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: [rule("Bash", "d9-doc *", "allow")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["plan"], [rule("Bash", "d9-doc *", "allow")])
        yield* saveAlways(session.id, "Bash", ["d9-saved *"])
        const ask = (resource: string) =>
          decide({ sessionID: session.id, agent: plan, action: "Bash", resources: [resource] }).pipe(
            Effect.map((decided) => decided.effect),
          )
        expect({
          document: yield* ask("d9-doc run"),
          saved: yield* ask("d9-saved run"),
          control: yield* ask("d9-other run"),
        }).toEqual({ document: "allow", saved: "allow", control: "ask" })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3 test 2: the .env ask survives read *", () => {
  // The plan's named test. Every agent asks before reading a `.env` file by a built-in rule; a person's `Read * allow` is
  // an allow from another group, so it does not lift that ask. Control: a file that is not a `.env` file is read.
  // Mutation: drop the explicit-ask stage of the combine (the .env row then reads allow).
  it.live("a Read of config/.env asks under a user document's Read * allow", () =>
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: [rule("Read", "*", "allow")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Read", "*", "allow")])
        const read = (resource: string) =>
          decide({ sessionID: session.id, agent: build, action: "Read", resources: [resource] }).pipe(
            Effect.map((decided) => decided.effect),
          )
        expect({ env: yield* read("config/.env"), plain: yield* read("config/app.txt") }).toEqual({
          env: "ask",
          plain: "allow",
        })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3 test 3: a saved always lifts only the default ask (FU-M2-030, P3 part)", () => {
  // A saved `Bash *` approval is an allow of the saved group. It lifts the question nobody wrote (an agent with no rule
  // for `ls`), never an ask that a person wrote (`Bash git push * ask` in their document). Mutation: append the saved
  // group to the agent's rules (the base): the git push row then reads allow.
  it.live("a saved Bash * does not lift a configured git push ask, and does lift the default ask for ls", () =>
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: [rule("Bash", "git push *", "ask")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Bash", "git push *", "ask")])
        // An agent with no rules: every command is the question nobody wrote.
        yield* agentRules(session.id, { "t-plain": [] })
        const plain = Agent.ID.make("t-plain")
        const bash = (agent: Agent.ID, command: string) =>
          decide({ sessionID: session.id, agent, action: "Bash", resources: [command] }).pipe(
            Effect.map((decided) => decided.effect),
          )
        const before = yield* bash(plain, "ls")
        yield* saveAlways(session.id, "Bash", ["*"])
        expect({
          "ls before the approval": before,
          "ls after it": yield* bash(plain, "ls"),
          "git push after it": yield* bash(build, "git push origin main"),
        }).toEqual({ "ls before the approval": "ask", "ls after it": "allow", "git push after it": "ask" })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-3-p1: one list per document, also inside one scope", () => {
  // A project's `orbit.json` and `orbit.jsonc` are two documents of the same scope, and each is a list of its own, so a
  // deny of either holds over the other's allow whichever is read first: each document denies one file and allows the
  // file that the other denies. Control: a file neither names is read. Mutation: key the lists by the scope alone (the
  // later document's allow then lifts one of the two denies).
  it.live("a deny of one project document holds over another project document's allow", () =>
    Effect.gen(function* () {
      const first = [rule("Read", "one.txt", "deny"), rule("Read", "two.txt", "allow")]
      const second = [rule("Read", "two.txt", "deny"), rule("Read", "one.txt", "allow")]
      const made = yield* documents({
        project: { permissions: first },
        files: { "repo/orbit.jsonc": JSON.stringify({ permissions: second }) },
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [...first, ...second])
        const read = (resource: string) =>
          decide({ sessionID: session.id, agent: build, action: "Read", resources: [resource] }).pipe(
            Effect.map((decided) => decided.effect),
          )
        expect({ one: yield* read("one.txt"), two: yield* read("two.txt"), other: yield* read("three.txt") }).toEqual({
          one: "deny",
          two: "deny",
          other: "allow",
        })
      }).pipe(Effect.provide(made.stack))
    }),
  )

  // Documents with no path, such as inline content of two scopes, are two lists too: a list is keyed by the scope as well
  // as the path. Rules with no config origin share the agent's list. Mutation: key the lists by the path alone (the
  // two documents then share one list).
  test("documents with no path are told apart by their scope", () => {
    const at = (scope: string) => ({ source: "config" as const, scope })
    const lists = PermissionMatch.groups([
      { ...rule("Read", "*", "deny"), origin: at("user") },
      { ...rule("Read", "*", "allow"), origin: at("flag") },
      rule("Read", "x", "allow"),
    ])
    expect(lists.map((list) => list.map((item) => item.effect))).toEqual([["deny"], ["allow"], ["allow"]])
  })
})
