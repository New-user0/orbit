import { describe, expect, setDefaultTimeout, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer, Schedule, Stream } from "effect"
import { Agent } from "@orbit/core/agent"
import { PermissionMatch } from "@orbit/core/permission/match"
import { Session } from "@orbit/core/session"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { read, token, tokenFiles } from "../lib/path-rules"
import { rule, runner, type Runner, type Setup } from "../lib/permission-runner"
import { bash, decided, decidedEach } from "../lib/native-rules"
import { check, documents, loaded } from "../lib/permission-floor"
import { seeded } from "../fixture/v1-agent-merge"
import { agentRules } from "../lib/permission-mode-transform"

// permissions-17 part 2, tests 12 and 13 (§2.6, §2a C, §4.0 M1 to M4, §4.3, FU-M3-060): the managed files are converted
// each on its own and their rules decide deny, then ask, then allow over every file and either syntax, whatever the file
// order, so a later drop-in's allow never undoes an earlier file's deny or ask. A drop-in added while the server runs
// applies from the next check. Every row drives the runner: the rules come from real managed settings files the server
// reads (the base file and the drop-ins of `managed-settings.d`), a prompt is admitted through `Session.prompt`, the
// scripted model makes the calls, and the real `SessionRunner`, tools and `Permission` decide them.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository and runs its calls through the runner.
setDefaultTimeout(CORE_STALL_LIMIT)

const shell = { shell: "bash" }
const DROP_IN = "managed/managed-settings.d/20-team.json"

/** A server whose managed base file is `base` and whose one drop-in is `dropIn`, each as written. */
const managed = (base: Record<string, unknown>, dropIn?: Record<string, unknown>, setup: Setup = {}) =>
  runner({
    user: shell,
    ...setup,
    managed: base,
    files: { ...setup.files, ...(dropIn === undefined ? {} : { [DROP_IN]: JSON.stringify(dropIn) }) },
  })

// The base file's deny of `~/.ssh/*` and a drop-in's allow of every Read, in each syntax (§4.3 M1 to M3). The person's
// document lets the agent read the home folder, which is outside the project, so no question for the place is put and
// only the managed rules decide a Read there.
const SECRET = "home/.ssh/id_rsa"
const FREE = "home/free.txt"
const homeReads = {
  user: { ...shell, permissions: [rule("external_directory", "~/*", "allow")] },
  files: tokenFiles([SECRET, FREE]),
}
const sshDeny = {
  legacy: { permissions: [rule("Read", "~/.ssh/*", "deny")] },
  native: { permissions: { deny: ["Read(~/.ssh/*)"] } },
}
const readAllow = {
  legacy: { permissions: [rule("Read", "*", "allow")] },
  native: { permissions: { allow: ["Read"] } },
}

/** The Read of the secret under the home folder, and of a file beside it that no rule denies. */
const reads = (s: Runner) => [
  read("secret", path.join(s.home, ".ssh", "id_rsa"), token(SECRET)),
  read("free", path.join(s.home, "free.txt"), token(FREE)),
]

describe("permissions-17 test 12: managed rules: deny, then ask, then allow", () => {
  // The base file's deny alone refuses the secret, in each syntax, so every row below that does not refuse it lost the
  // deny to the drop-in's allow. The legacy row is the control. The native row also pins that a managed file's native
  // rules keep their syntax when the file is converted on its own (§2.6 "Per file"). Mutation: stamp the managed rules
  // with an origin that drops `syntax` (as `Permission.stamp` does); the native `Read(~/.ssh/*)` is then read as a legacy
  // pattern and the secret is read.
  for (const syntax of ["legacy", "native"] as const)
    it.live(`the base file's ${syntax} deny of ~/.ssh/* alone refuses it`, () =>
      Effect.gen(function* () {
        const s = yield* managed(sshDeny[syntax], undefined, homeReads)
        expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
      }),
    )

  // Mutation: restore last-match in `managedVerdict` (one list in file order). M1 to M3 then let the drop-in's allow
  // read the secret.
  for (const [cell, base, dropIn] of [
    ["M1", "legacy", "legacy"],
    ["M2", "native", "native"],
    ["M3", "legacy", "native"],
  ] as const)
    it.live(`${cell}: a base ${base} deny of ~/.ssh/* holds against a drop-in's ${dropIn} allow of every Read`, () =>
      Effect.gen(function* () {
        const s = yield* managed(sshDeny[base], readAllow[dropIn], homeReads)
        expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
      }),
    )

  // M4: a later drop-in's allow does not lift an earlier file's ask. Control: without the drop-in it asks too.
  it.live("M4: a base Bash * ask holds against a drop-in's Bash git * allow", () =>
    Effect.gen(function* () {
      const base = { permissions: [rule("Bash", "*", "ask")] }
      const alone = yield* managed(base)
      const both = yield* managed(base, { permissions: [rule("Bash", "git *", "allow")] })
      expect({
        alone: yield* decidedEach(alone, [bash("git", "git --version")]),
        both: yield* decidedEach(both, [bash("git", "git --version")]),
      }).toEqual({ alone: { git: "asked" }, both: { git: "asked" } })
    }),
  )

  // M5: an earlier allow and a later deny deny, in either syntax (a guard: last-match gives the same answer).
  for (const [syntax, allow, deny] of [
    [
      "legacy",
      { permissions: [rule("Bash", "echo held", "allow")] },
      { permissions: [rule("Bash", "echo held", "deny")] },
    ],
    ["native", { permissions: { allow: ["Bash(echo held)"] } }, { permissions: { deny: ["Bash(echo held)"] } }],
  ] as const)
    it.live(`M5: a base ${syntax} allow and a drop-in's deny deny`, () =>
      Effect.gen(function* () {
        const s = yield* managed(allow, deny)
        expect(yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")])).toEqual({
          held: "refused",
          free: "ran",
        })
      }),
    )

  // M6: the same holds for a managed agent's list. Mutation: decide `agentRules` by last match; the drop-in's allow then
  // runs `echo held`.
  for (const [syntax, deny, allow] of [
    [
      "legacy",
      { agents: { build: { permissions: [rule("Bash", "echo held", "deny")] } } },
      { agents: { build: { permissions: [rule("Bash", "*", "allow")] } } },
    ],
    [
      "native",
      { agents: { build: { permissions: { deny: ["Bash(echo held)"] } } } },
      { agents: { build: { permissions: { allow: ["Bash"] } } } },
    ],
  ] as const)
    it.live(`M6: a managed agents.build ${syntax} deny holds against a drop-in's allow`, () =>
      Effect.gen(function* () {
        const s = yield* managed(deny, allow)
        expect(yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")])).toEqual({
          held: "refused",
          free: "ran",
        })
      }),
    )
})

// Coordinator decision of 12 Dec (after the p2 spec check): a managed native rule keeps its `Tool(specifier)` form through
// stamping, so it decides a call as the same rule written in the person's document does, and it still wins as managed.
// The rule is `Bash(mkdir held:*)`, whose `:*` takes `mkdir held now` only as a native prefix. For a deny and an ask the
// person's document allows every Bash call, so only the managed rule can refuse or ask; these rows run the call through
// the runner. A managed allow lifts only the question nobody wrote, which the runner's agents never put to a command in
// the project, so the allow row asks `Permission.check` for an agent with no rules of its own, whose every command is that
// question: the managed allow lifts it for the command its prefix takes and not for one it does not take (`mkdir heldx`).
// Control: no managed file. Mutation: stamp managed rules in the legacy form (drop `syntax: "native"` in `stamped`); the
// managed column then runs the denied and the asked command and leaves the allowed one asking.
describe("permissions-17 p2: a managed native rule decides as the same rule of the person's document", () => {
  const lists = (effect: string) => ({ permissions: { [effect]: ["Bash(mkdir held:*)"] } })
  const call = [bash("held", "mkdir held now")]
  for (const [effect, outcome] of [
    ["deny", "refused"],
    ["ask", "asked"],
  ] as const)
    it.live(`a managed native ${effect} is the person's native ${effect}, and wins as managed`, () =>
      Effect.gen(function* () {
        const person = { ...shell, permissions: { allow: ["Bash"] } }
        const user = yield* managed({}, undefined, { user: { ...shell, ...lists(effect) } })
        const won = yield* managed(lists(effect), undefined, { user: person })
        const alone = yield* managed({}, undefined, { user: person })
        expect({
          user: yield* decidedEach(user, call),
          managed: yield* decidedEach(won, call),
          without: yield* decidedEach(alone, call),
        }).toEqual({ user: { held: outcome }, managed: { held: outcome }, without: { held: "ran" } })
      }),
    )

  it.live("a managed native allow lifts the question nobody wrote for what its prefix takes", () =>
    Effect.gen(function* () {
      const decide = (files: Parameters<typeof documents>[0], command: string) =>
        Effect.gen(function* () {
          const made = yield* documents(files)
          return yield* Effect.gen(function* () {
            const sessions = yield* Session.Service
            const session = yield* sessions.create({ location: made.location })
            yield* agentRules(session.id, { "t-plain": [] })
            const result = yield* check({
              sessionID: session.id,
              agent: Agent.ID.make("t-plain"),
              action: "Bash",
              resources: [command],
              traits: { readOnly: false, requiresUserInteraction: false, mcp: false },
            })
            return { effect: result.effect, stage: result.stage }
          }).pipe(Effect.provide(made.stack))
        })
      expect({
        taken: yield* decide({ managed: lists("allow") }, "mkdir held now"),
        other: yield* decide({ managed: lists("allow") }, "mkdir heldx"),
        without: yield* decide({}, "mkdir held now"),
      }).toEqual({
        taken: { effect: "allow", stage: "managed" },
        other: { effect: "ask", stage: "default" },
        without: { effect: "ask", stage: "default" },
      })
    }),
  )

  // Inside one managed file, written in the legacy ordered form, the last rule that matches still speaks, as it does in
  // any document of that form (§3: Orbit's legacy lists are not pooled by effect); only the files' answers together give
  // deny, then ask, then allow. Mutation: list the managed rules by file and effect; the file's later allow of
  // `echo held` then loses to its earlier deny of every call.
  it.live("inside one legacy managed file the last rule that matches speaks", () =>
    Effect.gen(function* () {
      const s = yield* managed({ permissions: [rule("Bash", "*", "deny"), rule("Bash", "echo held", "allow")] })
      expect(yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")])).toEqual({
        held: "ran",
        free: "refused",
      })
    }),
  )

  // A managed deny of the whole tool hides it at the next step even when a later drop-in allows it, as it refuses its
  // calls (§2a C step 6): the managed rules are listed for `Permission.hidden` as the managed layer decides them. Control:
  // the drop-in's allow alone hides nothing. Mutation: list the managed rules as one list for `hidden` again; the deny is
  // then followed by the allow, nothing is hidden, and the call is refused instead.
  it.live("a base deny of every Bash call hides the tool against a drop-in's allow", () =>
    Effect.gen(function* () {
      const allow = { permissions: [rule("Bash", "*", "allow")] }
      const both = yield* managed({ permissions: [rule("Bash", "*", "deny")] }, allow)
      const alone = yield* managed({}, allow)
      expect({
        both: yield* decided(both, [bash("held", "echo held")]),
        alone: yield* decided(alone, [bash("held", "echo held")]),
      }).toEqual({ both: { held: "hidden" }, alone: { held: "ran" } })
    }),
  )
})

// Coordinator decision of 12 Dec (after review round 1 of p2), class 8: a deny is a floor inside one managed file too. A
// file's top-level rules and its `agents.<id>.permissions` are decided as lists of their own, so a deny in either is not
// lifted by an allow in the other, and an ask in one still asks against an allow in the other (deny, then ask, then
// allow, as the reference pools them). Controls: the same rules split over the base file and a drop-in, and in the
// person's document (where `groups` keeps an agent's entries apart from the document's list), are refused as before.
// Mutation: decide a file's top-level rules and its rules for the agent as one last-match list again (`managedLists`
// grouping by document alone); the same-file rows then read the secret, run `echo held` and run the asked call.
describe("permissions-17 p2: a managed file's agents.<id>.permissions never lifts the file's own deny or ask", () => {
  const agentRead = {
    legacy: { agents: { build: { permissions: [rule("Read", "*", "allow")] } } },
    native: { agents: { build: { permissions: { allow: ["Read"] } } } },
  }
  const agentSshDeny = {
    legacy: { agents: { build: { permissions: [rule("Read", "~/.ssh/*", "deny")] } } },
    native: { agents: { build: { permissions: { deny: ["Read(~/.ssh/*)"] } } } },
  }
  for (const syntax of ["legacy", "native"] as const) {
    it.live(`one ${syntax} file: its top-level deny of ~/.ssh/* holds against its own agents.build allow of Read`, () =>
      Effect.gen(function* () {
        const s = yield* managed({ ...sshDeny[syntax], ...agentRead[syntax] }, undefined, homeReads)
        expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
      }),
    )

    it.live(`one ${syntax} file: its agents.build deny of ~/.ssh/* holds against its own top-level allow of Read`, () =>
      Effect.gen(function* () {
        const s = yield* managed({ ...readAllow[syntax], ...agentSshDeny[syntax] }, undefined, homeReads)
        expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
      }),
    )

    it.live(`two ${syntax} files (control): a base deny of ~/.ssh/* holds against a drop-in's agents.build allow`, () =>
      Effect.gen(function* () {
        const s = yield* managed(sshDeny[syntax], agentRead[syntax], homeReads)
        expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
      }),
    )
  }

  for (const [syntax, file] of [
    [
      "legacy",
      {
        permissions: [rule("Bash", "echo held", "deny")],
        agents: { build: { permissions: [rule("Bash", "*", "allow")] } },
      },
    ],
    ["native", { permissions: { deny: ["Bash(echo held)"] }, agents: { build: { permissions: { allow: ["Bash"] } } } }],
  ] as const)
    it.live(`one ${syntax} file: its top-level Bash deny holds against its own agents.build allow of Bash`, () =>
      Effect.gen(function* () {
        const s = yield* managed(file)
        expect(yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")])).toEqual({
          held: "refused",
          free: "ran",
        })
      }),
    )

  for (const [syntax, file] of [
    [
      "legacy",
      {
        permissions: [rule("Bash", "echo held", "ask")],
        agents: { build: { permissions: [rule("Bash", "*", "allow")] } },
      },
    ],
    ["native", { permissions: { ask: ["Bash(echo held)"] }, agents: { build: { permissions: { allow: ["Bash"] } } } }],
  ] as const)
    it.live(`one ${syntax} file: its top-level ask still asks against its own agents.build allow`, () =>
      Effect.gen(function* () {
        const s = yield* managed(file)
        expect(yield* decidedEach(s, [bash("held", "echo held"), bash("free", "echo free")])).toEqual({
          held: "asked",
          free: "ran",
        })
      }),
    )

  // The step's listing decides the same lists (`Permission.hidden`): a file's deny of every Bash call hides the tool against
  // the file's own agents.build allow, as against a drop-in's. Control: the allow alone hides nothing. Mutation: list the
  // file's rules and its rules for the agent as one list for `hidden` (`everyList`); nothing is then hidden.
  it.live("one file: its deny of every Bash call hides the tool against its own agents.build allow", () =>
    Effect.gen(function* () {
      const allow = { agents: { build: { permissions: [rule("Bash", "*", "allow")] } } }
      const both = yield* managed({ permissions: [rule("Bash", "*", "deny")], ...allow })
      const alone = yield* managed(allow)
      expect({
        both: yield* decided(both, [bash("held", "echo held")]),
        alone: yield* decided(alone, [bash("held", "echo held")]),
      }).toEqual({ both: { held: "hidden" }, alone: { held: "ran" } })
    }),
  )

  // The person's document keeps an agent's entries apart from its own list, so its deny already holds there.
  it.live("the person's document (control): its deny of ~/.ssh/* holds against its own agents.build allow", () =>
    Effect.gen(function* () {
      const s = yield* managed({}, undefined, {
        ...homeReads,
        user: {
          ...shell,
          permissions: [rule("external_directory", "~/*", "allow"), rule("Read", "~/.ssh/*", "deny")],
          ...agentRead.legacy,
        },
      })
      expect(yield* decided(s, reads(s))).toEqual({ secret: "refused", free: "ran" })
    }),
  )
})

// Test 13 (§2a C, §4.0 M4, forced timing): a drop-in written while the server runs applies from the next check. The
// drop-in sorts before the team's file, and its deny is native, so it denies only when the files are converted each on
// its own and decided deny first. Two orders are forced: a subscriber to `ManagedSettings.changes()` that is in place
// (subscribed at once, `startImmediately`) before the file is written, and one that subscribes only after the reload
// settled, which finds `current()` already holding the drop-in. Mutation: convert the managed rules once at start (read
// the files and stamp the rules only when the layer is built); both rows then run `echo held`.
const SECURITY = "managed/managed-settings.d/10-security.json"
const team = { permissions: [rule("Bash", "*", "allow")] }
const security = { permissions: { deny: ["Bash(echo held:*)"] } }

/** Writes the security drop-in and tells the server, as the managed folder's watch does. */
const addSecurity = (s: Runner) =>
  Effect.gen(function* () {
    const file = path.join(s.root, SECURITY)
    yield* Effect.promise(() => fs.writeFile(file, JSON.stringify(security)))
    yield* s.watcher.emit({ type: "update", path: file })
    return file
  })

const holds = (s: Runner, file: string) =>
  Effect.sync(() => s.managedSettings.current().sources.includes(file)).pipe(
    Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("5 millis") }),
    Effect.timeout("10 seconds"),
  )

describe("permissions-17 test 13: a drop-in added while running applies at once", () => {
  it.live("a subscriber in place before the write hears the change, and the next check denies", () =>
    Effect.gen(function* () {
      const s = yield* managed({}, undefined, { watch: true, files: { [DROP_IN]: JSON.stringify(team) } })
      // The call before the write has an id of its own: a result is found by its call's id in the session's history.
      const before = yield* decided(s, [bash("before", "echo held")])
      const heard = yield* s.managedSettings
        .changes()
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      const file = yield* addSecurity(s)
      const snapshots = Array.from(yield* Fiber.join(heard).pipe(Effect.timeout("10 seconds")))
      expect({
        before,
        heard: snapshots.map((snapshot) => snapshot.sources.includes(file)),
        after: yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")]),
      }).toEqual({ before: { before: "ran" }, heard: [true], after: { held: "refused", free: "ran" } })
    }),
  )

  it.live(
    "a subscriber that comes after the reload settled loses nothing: current() holds it, and the check denies",
    () =>
      Effect.gen(function* () {
        const s = yield* managed({}, undefined, { watch: true, files: { [DROP_IN]: JSON.stringify(team) } })
        const file = yield* addSecurity(s)
        yield* holds(s, file)
        // Subscribed late: nothing more is published, and nothing is needed, since what the server holds is current.
        const late = yield* s.managedSettings
          .changes()
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
        expect({
          current: s.managedSettings.current().sources.includes(file),
          after: yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")]),
        }).toEqual({ current: true, after: { held: "refused", free: "ran" } })
        yield* Fiber.interrupt(late)
      }),
  )
})

// Which rules of one list speak (`PermissionMatch.last`), for the lists that hold more than one source: an agent's own list
// holds Orbit's built-in rules, every document's `agents.<id>` rules and what a plugin or a mode adds; a document's list
// holds its legacy and its native rules. These rows count for no row of the outcome matrix; each pins one line of
// `speakers`, named by the mutation that fails it.
describe("PermissionMatch.last: a deny a document wrote is a floor in its list", () => {
  const written = (document: string, syntax?: "native", source: "agent" | "config" = "agent") => ({
    source,
    scope: "user" as const,
    document,
    ...(syntax === undefined ? {} : { syntax }),
  })
  const at = (effect: "allow" | "ask" | "deny", origin?: ReturnType<typeof written>) => ({
    ...rule("Bash", "*", effect),
    ...(origin === undefined ? {} : { origin }),
  })
  const rows = {
    // Mutation: let a rule no document wrote speak whatever spoke after it (`may` returns true for it); this row then
    // denies.
    "a document's allow lifts a built-in deny before it": [[at("deny"), at("allow", written("a"))], "allow"],
    // Mutation: let a rule no document wrote speak only while nothing spoke, and ignore older rules after one did (stop
    // at the first match); this row then allows.
    "a later rule no document wrote does not lift a document's deny": [[at("deny", written("a")), at("allow")], "deny"],
    // Mutation: hear no rule (`hear` does nothing); the legacy list's older deny then speaks too and this row denies.
    "a document's later legacy allow carves out of its own legacy deny": [
      [at("deny", written("a")), at("allow", written("a"))],
      "allow",
    ],
    // Mutation: key a native rule by its document (`segment`); this row then allows.
    "a document's native allow does not lift its own legacy deny": [
      [at("deny", written("a")), at("allow", written("a", "native"))],
      "deny",
    ],
    "another document's legacy allow does not lift a document's deny": [
      [at("deny", written("a")), at("allow", written("b"))],
      "deny",
    ],
    // Mutation: answer with the newest rule that spoke (`said`); this row then allows.
    "a document's native allow does not lift its own legacy ask": [
      [at("ask", written("a")), at("allow", written("a", "native"))],
      "ask",
    ],
    // Mutation: let an ask of any block hold (`said` takes any ask, not only one of the newest rule's block); this row
    // then asks, and so do `config/agent.test.ts` "applies all global permissions before agent-specific permissions" and
    // test 9's allow row.
    "another document's later allow answers a document's ask": [
      [at("ask", written("a")), at("allow", written("b", "native"))],
      "allow",
    ],
    // A document's top level and its rules for an agent are two blocks, as `Permission.evaluate` reads an agent's list.
    // Mutation: leave the source out of the block (`block`); this row then asks.
    "a document's later rule for the agent answers its own top-level ask": [
      [at("ask", written("a", "native", "config")), at("allow", written("a", "native"))],
      "allow",
    ],
    "the newest of two rules no document wrote speaks": [[at("deny"), at("allow")], "allow"],
    // Mutation: pass over an older legacy allow once a rule spoke, as an older native allow is passed over; the legacy
    // list's deny then speaks and this row denies.
    "a document's legacy carve-out still holds behind a later document's rule": [
      [at("deny", written("a")), at("allow", written("a")), at("allow", written("b", "native"))],
      "allow",
    ],
  } as const
  test("each list's rules speak as `speakers` says", () => {
    const decided = Object.fromEntries(
      Object.entries(rows).map(([name, row]) => [name, PermissionMatch.last("Bash", ["echo x"], row[0])?.effect]),
    )
    expect(decided).toEqual(Object.fromEntries(Object.entries(rows).map(([name, row]) => [name, row[1]])))
  })

  // `hiddenBy` reads a list through the same speakers: a whole-tool deny hides the tool only when it speaks.
  const hidden = {
    // Mutation: hear no rule in `hiddenBy`, or let every rule speak there; the legacy list's older deny then hides Bash.
    "a document's later legacy allow carves out of its own legacy deny": [
      [at("deny", written("a")), at("allow", written("a"))],
      false,
    ],
    // Mutation: let every rule speak in `hiddenBy`; the built-in deny then hides Bash.
    "a document's allow lifts a built-in deny before it": [[at("deny"), at("allow", written("a"))], false],
    "a document's native allow does not lift its own legacy deny": [
      [at("deny", written("a")), at("allow", written("a", "native"))],
      true,
    ],
  } as const
  test("each list hides a tool as `speakers` says", () => {
    const decided = Object.fromEntries(
      Object.entries(hidden).map(([name, row]) => [name, PermissionMatch.hiddenBy([row[0]])("Bash")]),
    )
    expect(decided).toEqual(Object.fromEntries(Object.entries(hidden).map(([name, row]) => [name, row[1]])))
  })
})

// Coordinator decision and addendum of 12 Dec (after review rounds 1 and 2 of p2), class 8: a deny that a document wrote
// is a floor whatever its syntax or block. One file's legacy rules (the v1 `permission` key, the `tools` map) and its
// native lists sit in one list of rules in that order, and a native allow came last there, so before the fix it lifted
// the same file's legacy deny or ask. Each row writes both into one file, at the top level and in `agents.build`, of the
// managed base file and of the person's document, and drives the runner. Mutation: let a document's native rules join
// its legacy list (`speakers` keys a native rule by its document, which is last match over the whole document as before
// the fix); every row then runs the call, and the `tools` rows run `echo held` instead of hiding Bash.
describe("permissions-17 p2: a file's native allow never lifts its own legacy deny or ask", () => {
  const homeAllow = rule("external_directory", "~/*", "allow")
  const kinds = {
    // The reviewer's case: a v1 deny of ~/.ssh/* beside a native allow of every Read.
    read: {
      rules: { permission: { read: { "~/.ssh/*": "deny" } }, permissions: { allow: ["Read"] } },
      calls: reads,
      each: false,
      expected: { secret: "refused", free: "ran" },
    },
    // The `tools` map's deny of Bash beside a native allow of Bash: the tool is hidden, as the deny alone hides it.
    tools: {
      rules: { tools: { bash: false }, permissions: { allow: ["Bash"] } },
      calls: () => [bash("held", "echo held")],
      each: false,
      expected: { held: "hidden" },
    },
    // A v1 ask beside a native allow of Bash still asks.
    ask: {
      rules: { permission: { bash: { "echo held*": "ask" } }, permissions: { allow: ["Bash"] } },
      calls: () => [bash("held", "echo held"), bash("free", "echo free")],
      each: true,
      expected: { held: "asked", free: "ran" },
    },
  } as const
  // Where the file's rules are written: the top level or `agents.build` of the managed base file or of the person's
  // document. The person's document lets the agent read the home folder in each.
  const places = {
    "managed top level": (rules: Record<string, unknown>) =>
      managed(rules, undefined, { ...homeReads, user: { ...shell, permissions: [homeAllow] } }),
    "managed agents.build": (rules: Record<string, unknown>) =>
      managed({ agents: { build: rules } }, undefined, { ...homeReads, user: { ...shell, permissions: [homeAllow] } }),
    "the person's top level": (rules: Record<string, unknown>) =>
      managed({}, undefined, {
        ...homeReads,
        user: {
          ...shell,
          ...rules,
          permission: {
            external_directory: { "~/*": "allow" },
            ...(rules.permission as Record<string, unknown> | undefined),
          },
        },
      }),
    "the person's agents.build": (rules: Record<string, unknown>) =>
      managed({}, undefined, { ...homeReads, user: { ...shell, permissions: [homeAllow], agents: { build: rules } } }),
  }
  for (const [place, server] of Object.entries(places))
    for (const [name, kind] of Object.entries(kinds))
      it.live(`${place}: ${name}: the file's own native allow lifts nothing`, () =>
        Effect.gen(function* () {
          const s = yield* server(kind.rules)
          const calls = kind.calls(s)
          expect(yield* kind.each ? decidedEach(s, calls) : decided(s, calls)).toEqual(kind.expected)
        }),
      )
})

// Coordinator addendum of 12 Dec (after review round 2 of p2), the generated row: seeded documents (the managed base file
// and a drop-in, the person's document and the project's) each mix native lists, v1 `permission` keys, legacy
// `permissions` arrays and `tools` maps, at the top level and in `agents.<id>`, and every call is decided by
// `Permission.check` over the real files, documents and agents. The oracle is the addendum's: a deny if any written rule
// that matches the call denies, else the ordered asks and allows, else what an agent with no rules is told. Every list
// but one gives its asks before its allows: each managed file's top-level rules and its rules for the agent, and each
// of the person's and the project's top-level rules, are lists of their own that the floor and the managed layer decide
// together, deny, then ask, then allow. The one ordered list is the agent's, which holds the person's rules for the agent
// and then the project's, so past a deny the project's block answers when it speaks, an ask of it over its allow. A
// legacy list keeps last match (§3: a file's later legacy allow still carves out of its own earlier legacy deny, pinned
// by "inside one legacy managed file the last rule that matches speaks"), so the generator writes at most one legacy rule
// of one list for each call. Each case has an agent of its own and commands that no other case names (`c<case>-a run`,
// `c<case>-b run`), so the cases of one server do not meet. Mutations: let a document's native rules join its legacy list
// (`segment`), decide `said` by the newest rule alone, or let an ask of any block hold (`said`); each makes calls differ.
describe("permissions-17 p2: generated: any deny a document wrote wins, in either syntax and block", () => {
  const SEED = 1_212_221
  const CASES = 2_000
  const BATCH = 250
  const effects = ["allow", "allow", "ask", "deny"] as const
  type Written = { readonly effect: (typeof effects)[number]; readonly covers: ReadonlyArray<"a" | "b">; doc: string }
  type Lists = { allow: string[]; ask: string[]; deny: string[] }
  const probes = ["a", "b"] as const
  const command = (index: number, probe: "a" | "b") => `c${index}-${probe} run`

  // The documents of one server, and for each case what it wrote for each call.
  const generate = (random: ReturnType<typeof seeded>, first: number) => {
    const lists = (): Lists => ({ allow: [], ask: [], deny: [] })
    const native = { base: lists(), user: lists() }
    const arrays = { dropIn: [] as ReturnType<typeof rule>[], project: [] as ReturnType<typeof rule>[] }
    const v1 = Object.fromEntries(
      ["base", "dropIn", "user", "project"].map((doc) => [doc, {} as Record<string, string>]),
    ) as Record<"base" | "dropIn" | "user" | "project", Record<string, string>>
    const agents = Object.fromEntries(
      ["base", "dropIn", "user", "project"].map((doc) => [doc, {} as Record<string, Record<string, unknown>>]),
    ) as Record<"base" | "dropIn" | "user" | "project", Record<string, Record<string, unknown>>>
    const cases = Array.from({ length: BATCH }, (_, offset) => {
      const index = first + offset
      const written: Written[] = []
      const forms = (whole: boolean) => [
        { pattern: `c${index}-a run`, covers: ["a"] as const },
        { pattern: `c${index}-a:*`, covers: ["a"] as const },
        { pattern: `c${index}-b run`, covers: ["b"] as const },
        { pattern: `c${index}-*`, covers: ["a", "b"] as const },
        ...(whole ? [{ pattern: undefined, covers: ["a", "b"] as const }] : []),
      ]
      const nativeRules = (doc: string, into: Lists, whole: boolean) =>
        Array.from({ length: random.int(3) }, () => {
          const form = random.pick(forms(whole))
          const effect = random.pick(effects)
          into[effect].push(form.pattern === undefined ? "Bash" : `Bash(${form.pattern})`)
          written.push({ effect, covers: form.covers, doc })
        })
      // One legacy list: at most one rule of it for each call, in the v1 key or (when the list has one) the array.
      const legacyRules = (doc: string, key: Record<string, unknown>, array: ReturnType<typeof rule>[] | undefined) => {
        const at = (pattern: string, effect: (typeof effects)[number]) => {
          if (array !== undefined && random.int(2) === 0) return array.push(rule("Bash", pattern, effect))
          key[pattern] = effect
        }
        const shape = random.int(3)
        if (shape === 1) {
          const effect = random.pick(effects)
          at(`c${index}-*`, effect)
          written.push({ effect, covers: ["a", "b"], doc })
        }
        if (shape === 2)
          probes.forEach((probe) => {
            if (random.int(2) === 0) return
            const effect = random.pick(effects)
            at(`c${index}-${probe} *`, effect)
            written.push({ effect, covers: [probe], doc })
          })
      }
      ;(["base", "user"] as const).forEach((doc) => nativeRules(doc, native[doc], false))
      ;(["base", "dropIn", "user", "project"] as const).forEach((doc) => {
        const key: Record<string, unknown> = {}
        legacyRules(doc, key, doc === "dropIn" || doc === "project" ? arrays[doc] : undefined)
        Object.assign(v1[doc], key)
      })
      // The case's agent, in each document or not: a native list or a legacy array, with a `tools` map, a v1 key for the
      // whole tool or for its calls, or neither.
      ;(["base", "dropIn", "user", "project"] as const).forEach((doc) => {
        if (doc !== "user" && random.int(3) === 0) return
        const agentDoc = `${doc} agents`
        const block: Record<string, unknown> = doc === "user" ? { description: "x" } : {}
        const nativeForm = random.int(2) === 0
        const array: ReturnType<typeof rule>[] = []
        if (nativeForm) {
          const into = lists()
          nativeRules(agentDoc, into, true)
          block.permissions = into
        }
        if (!nativeForm) block.permissions = array
        const whole = random.int(4)
        if (whole === 1) {
          const enabled = random.int(2) === 0
          block.tools = { bash: enabled }
          written.push({ effect: enabled ? "allow" : "deny", covers: ["a", "b"], doc: agentDoc })
        }
        if (whole === 2) {
          const effect = random.pick(effects)
          block.permission = { bash: effect }
          written.push({ effect, covers: ["a", "b"], doc: agentDoc })
        }
        if (whole === 0) {
          const key: Record<string, unknown> = {}
          legacyRules(agentDoc, key, nativeForm ? undefined : array)
          if (Object.keys(key).length > 0) block.permission = { bash: key }
        }
        agents[doc][`case${index}`] = block
      })
      return { index, written }
    })
    const sentinel = { sentinel: { description: "x", permissions: [rule("Read", "sentinel", "deny")] } }
    const files = {
      managed: { permissions: native.base, permission: { bash: v1.base }, agents: agents.base },
      user: {
        ...shell,
        permissions: native.user,
        permission: { bash: v1.user },
        agents: { ...agents.user, control: { description: "x" } },
      },
      project: {
        permissions: arrays.project,
        permission: { bash: v1.project },
        agents: { ...agents.project, ...sentinel },
      },
      files: {
        [DROP_IN]: JSON.stringify({
          permissions: arrays.dropIn,
          permission: { bash: v1.dropIn },
          agents: agents.dropIn,
        }),
      },
    }
    return { files, cases }
  }

  const oracle = (written: ReadonlyArray<Written>, probe: "a" | "b", none: string) => {
    const said = written.filter((item) => item.covers.includes(probe))
    const agentList = said.filter((item) => item.doc === "user agents" || item.doc === "project agents")
    const newest = agentList.some((item) => item.doc === "project agents") ? "project agents" : "user agents"
    const effects = [
      ...said.filter((item) => !agentList.includes(item)),
      ...(agentList.some((item) => item.effect === "deny")
        ? agentList
        : agentList.filter((item) => item.doc === newest)),
    ].map((item) => item.effect)
    return (["deny", "ask", "allow"] as const).find((effect) => effects.includes(effect)) ?? none
  }

  it.live(`${CASES} seeded cases: a deny any document wrote wins over every allow and ask`, () =>
    Effect.gen(function* () {
      const random = seeded(SEED)
      const found = yield* Effect.forEach(
        Array.from({ length: CASES / BATCH }, (_, batch) => batch * BATCH),
        (first) =>
          Effect.gen(function* () {
            const generated = generate(random, first)
            const made = yield* documents(generated.files)
            return yield* Effect.gen(function* () {
              const sessions = yield* Session.Service
              const session = yield* sessions.create({ location: made.location })
              yield* loaded(session.id, ["sentinel"], [rule("Read", "sentinel", "deny")])
              const effect = (agent: string, resource: string) =>
                check({
                  sessionID: session.id,
                  agent: Agent.ID.make(agent),
                  action: "Bash",
                  resources: [resource],
                  traits: { readOnly: false, requiresUserInteraction: false, mcp: false },
                }).pipe(Effect.map((result) => result.effect))
              const none = yield* effect("control", "control run")
              return yield* Effect.forEach(generated.cases, (item) =>
                Effect.forEach(probes, (probe) =>
                  effect(`case${item.index}`, command(item.index, probe)).pipe(
                    Effect.map((actual) => ({
                      index: item.index,
                      probe,
                      actual,
                      expected: oracle(item.written, probe, none),
                      written: item.written.filter((written) => written.covers.includes(probe)),
                    })),
                  ),
                ),
              ).pipe(Effect.map((rows) => rows.flat()))
            }).pipe(Effect.provide(made.stack))
          }),
      ).pipe(Effect.map((batches) => batches.flat()))
      const differing = found.filter((row) => row.actual !== row.expected)
      expect({ differing: differing.length, first: differing.slice(0, 3) }).toEqual({ differing: 0, first: [] })
      // The generator reaches the reviewer's cases: one document's legacy deny and its own native allow meet one call,
      // at the top level and in an agent block, and so do a legacy ask and a native allow of one document.
      const meets = (doc: (item: Written) => boolean, legacy: string, nativeEffect: string) =>
        found.filter((row) =>
          row.written.some(
            (one) =>
              doc(one) &&
              one.effect === legacy &&
              row.written.some((other) => other.doc === one.doc && other !== one && other.effect === nativeEffect),
          ),
        ).length
      expect({
        topLevelDeny: meets((item) => !item.doc.endsWith("agents"), "deny", "allow") > 0,
        agentDeny: meets((item) => item.doc.endsWith("agents"), "deny", "allow") > 0,
        ask: meets(() => true, "ask", "allow") > 0,
        // And calls where the project's rules for the agent answer the person's ask for it, which an ask of any block
        // holding would decide otherwise.
        ordered:
          found.filter(
            (row) =>
              row.expected === "allow" &&
              row.written.some((item) => item.doc === "user agents" && item.effect === "ask"),
          ).length > 0,
        outcomes: [...new Set(found.map((row) => row.actual))].toSorted(),
      }).toEqual({ topLevelDeny: true, agentDeny: true, ask: true, ordered: true, outcomes: ["allow", "ask", "deny"] })
    }),
  )
})
