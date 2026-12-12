import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer, Schedule, Stream } from "effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { read, token, tokenFiles } from "../lib/path-rules"
import { rule, runner, type Runner, type Setup } from "../lib/permission-runner"
import { bash, decided, decidedEach } from "../lib/native-rules"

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
      const before = yield* decided(s, [bash("held", "echo held")])
      const heard = yield* s.managedSettings
        .changes()
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      const file = yield* addSecurity(s)
      const snapshots = Array.from(yield* Fiber.join(heard).pipe(Effect.timeout("10 seconds")))
      expect({
        before,
        heard: snapshots.map((snapshot) => snapshot.sources.includes(file)),
        after: yield* decided(s, [bash("held", "echo held"), bash("free", "echo free")]),
      }).toEqual({ before: { held: "ran" }, heard: [true], after: { held: "refused", free: "ran" } })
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
