import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer, Schedule, Stream } from "effect"
import { Agent } from "@orbit/core/agent"
import { Session } from "@orbit/core/session"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { read, token, tokenFiles } from "../lib/path-rules"
import { rule, runner, type Runner, type Setup } from "../lib/permission-runner"
import { bash, decided, decidedEach } from "../lib/native-rules"
import { check, documents } from "../lib/permission-floor"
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
    ["legacy", { permissions: [rule("Bash", "echo held", "allow")] }, { permissions: [rule("Bash", "echo held", "deny")] }],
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

  it.live("a subscriber that comes after the reload settled loses nothing: current() holds it, and the check denies", () =>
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
