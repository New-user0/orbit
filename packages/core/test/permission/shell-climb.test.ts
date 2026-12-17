import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { FileAccess } from "@orbit/core/file-access"
import { Permission } from "@orbit/core/permission"
import { PermissionMode } from "@orbit/core/permission/mode"
import { ProjectTrust } from "@orbit/core/project-trust"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { CORE_STALL_LIMIT, stallLimit } from "../fixture/runner-stall"
import { runProgram } from "../fixture/run-program"
import { fillListing, misses } from "../fixture/shell-facts"
import { shortName } from "../fixture/short-name"
import { testEffect } from "../lib/effect"
import { native, read, replace, rooted, step, token, tokenFiles, type Call } from "../lib/path-rules"
import { resultOf, rule, runner, slashed, type Runner } from "../lib/permission-runner"
import { unreducedPaths } from "../shell-analysis/path-cases"

// permissions-3a-p2, re-plan round 3 (coordinator decision of 11 Dec: every path word is placed both ways; classes 3 and
// 4). A shell word is checked where the system opens it, links followed before a later `..` (the kernel, Git Bash,
// `cd -P`, `set -P`), and where its name points, `..` dropping the part before it (bash's `cd`, PowerShell); the
// stricter answer wins. The working folder is tracked both ways through every folder change, whatever its options.
//
// Every row drives the runner: a prompt admitted through `Session.prompt`, the real `SessionRunner`, the shell tool,
// `ShellGuard`, `FileAccess` and `Permission`, and a scripted model that makes the call. `repo/olnk` leads to
// `outside/deep` (a junction on Windows), so `olnk/..` is `outside` to the system and `repo` by its name; `repo/ilnk`
// leads to `repo/deep/a`, so `ilnk/../..` is above the repository by its name and `repo` to the system; `repo/plain` is a
// real folder, the control. Each row runs under the agent's own rules, where a place outside the project asks, and under
// a deny of the outside file (or of the outside note) with the shell and every outside folder allowed, where only that
// deny can stop it.
//
// Mutations: place a word by its name only (the guard without `climbs`): every link row runs; place it only where the
// system opens it (the guard without `candidates` when a word climbs, and a folder change without its named bases): the
// `ilnk` row runs; let a folder change keep only the working folder's spelling (`state.trails` not extended): the rows
// after a `cd`, `pushd` or `Set-Location` run; follow no link on Windows (`FileAccess.opens` by the name there): the
// Windows rows run. Run on the head before this change (52698ade on Linux, 551f7b63 on Windows), the `cd -P`, `set -P`,
// logical `cd`, `cd` into the link and PowerShell rows, and the Git Bash `cat olnk/../secret.txt` row, ran.

const it = testEffect(Layer.empty)
// Each table starts a server and runs a shell for every row: the slowest, the bash table of round 7, took 87.48 s in the
// Windows JUnit of run 49026798954 (core 2/3), and 57.28 s locally on Windows with another test file running.
setDefaultTimeout(stallLimit(87.48))

const windows = process.platform === "win32"
// The PowerShell host the shell tool starts: Windows PowerShell on Windows, pwsh elsewhere where it is installed.
const powershell = windows ? "powershell" : Bun.which("pwsh") ? "pwsh" : undefined

type Outcome = "ran" | "asked" | "refused"

interface Row {
  readonly command: string
  /** The file the shell really reads or writes, relative to the root. */
  readonly opens: string
  readonly marker?: string
  /** A row that writes: the note it makes, relative to the root, which the deny names. */
  readonly writes?: true
  /** Under the agent's own rules, then under the deny of what it opens outside. */
  readonly expect: readonly [Outcome, Outcome]
}

const BASH: ReadonlyArray<Row> = [
  { command: "cat olnk/../secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd -P olnk/.. && cat secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "set -P; cd olnk/..; cat secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // bash's own `cd` applies `..` to the name and reads `repo/secret.txt`, but the system's placement leads out: the
  // stricter answer wins.
  { command: "cd olnk/.. && cat secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  { command: "pushd olnk/.. && cat secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  { command: "cd olnk && cat ../secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd -P olnk/.. && echo x > notes.txt", opens: "outside/notes.txt", writes: true, expect: ["asked", "refused"] },
  // By its name `ilnk/../..` is above the repository, where bash's `cd` goes; the system would stay in `repo`.
  { command: "cd ilnk/../.. && cat outside/secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // A script a command starts is in the folders that command starts in (the coordinator's decision of 12 Dec).
  { command: "cd olnk && bash -c 'cat ../secret.txt'", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd ../outside && bash -c 'cat secret.txt'", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // A script Orbit cannot read (one that `find -exec` starts): its words are placed where the system opens them too.
  { command: "find . -maxdepth 0 -exec sh -c 'cat olnk/../secret.txt' \\;", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // A loop Orbit cannot place in order: on its second pass `cat` runs where `cd -P` led, `outside` to the system and
  // `repo` by the name. The folders it can reach are closed under the change both ways (the coordinator's decision of 12
  // Dec after review round 6), so the place outside is asked about and the deny meets it. Mutation: the folders closed by
  // the name alone (`both` without `opens`): the row runs under the deny.
  { command: "for i in 1 2; do cat secret.txt; cd -P olnk/..; done", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // Both placements are the repository's own file. Round 19 still meets the outside deny by the name after "..".
  { command: "cat plain/../secret.txt", opens: "repo/secret.txt", expect: ["ran", "refused"] },
  { command: "cd -P plain/.. && cat secret.txt", opens: "repo/secret.txt", expect: ["ran", "refused"] },
]

const POWERSHELL: ReadonlyArray<Row> = [
  // PowerShell applies `..` to the name and reads `repo/secret.txt`; the system's placement leads out.
  { command: "Get-Content olnk/../secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  { command: "Set-Location olnk/..; Get-Content secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  // Round 19 meets the outside deny by the name after ".." here too.
  { command: "Get-Content plain/../secret.txt", opens: "repo/secret.txt", expect: ["ran", "refused"] },
]

// The folder-change class (the coordinator's decision of 12 Dec): a script a command starts begins in the folders that
// command starts in, every spelling of a folder change is followed, and a word whose folder cannot be told asks. Each row
// runs under the agent's own rules, then under the same rules and a Read deny of `repo/plain/s.txt`; `repo/s.txt` is the
// decoy that a word placed from the session folder would name. The row's model call is the reviewer's.
//
// Mutations: start a nested script from the session folder (`nest` without `start`): the `bash -c`, `sh -c`, `pushd`
// and PowerShell rows run under the deny; take `builtin` and `command` for ordinary programs (`folderChange` without
// them): those two rows run; treat a folder change that cannot be placed as a no-op (no `lost` question in the guard):
// the `$X`, substitution, `eval` and `Join-Path` rows run with no question.
// Round 19 meets the deny by basename even when the shell reads the decoy, in both shells and in a loop.
const FOLDER_BASH: ReadonlyArray<Row> = [
  { command: "cat s.txt", opens: "repo/s.txt", expect: ["ran", "refused"] },
  { command: "cd plain && bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "cd plain; sh -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "pushd plain && bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "builtin cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "command cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  // A change whose target cannot be read leaves the folders untold: the command asks about the root of the drive, and a
  // deny meets each of its relative words as a trailing path (the coordinator's decision of 12 Dec after review round 6).
  { command: 'cd "$X"; cat s.txt', opens: "repo/s.txt", expect: ["asked", "refused"] },
  { command: 'cd "$(echo plain)"; cat s.txt', opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "eval cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  // Its words are still placed from every folder it may be in, so the deny meets them before anything asks.
  { command: 'bash -c "$(echo cat plain/s.txt)"', opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: 'bash -c "$S"', opens: "repo/s.txt", expect: ["asked", "asked"] },
  // The reviewer's round-5 commands. Only straight-line code is placed (the coordinator's decision of 12 Dec after
  // review round 5): a word before a folder change in a loop body runs from the new folder on the next pass;
  // `-execdir` runs in each match's folder; `command bash -c`, `trap`, `eval` and a script on standard input hand code on
  // unread. Each is placed from every folder it can reach, so the deny meets it (the decision after review round 6); the
  // agent's built-in allow of every tool lifts the question that remains (the owner's rule of 14 Oct), and `-execdir`,
  // whose folders cannot be told, still asks about the root. Mutations: `enclosed` never set, `UNREAD` without `eval` and
  // `trap`, and `runs` not looking through `command` (each of those rows is placed and runs under the deny); the folders
  // of the input not closed under its changes (`reach` of the working folder alone: the loop rows run under the deny).
  { command: "for i in 1 2; do cat s.txt; cd plain; done", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "for i in 1 2; do bash -c 'cat s.txt'; cd plain; done", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "find . -name s.txt -execdir cat s.txt \\;", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "command bash -c 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "cd plain && command bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "trap 'cat plain/s.txt' EXIT", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "eval 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "bash <<< 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "echo 'cat plain/s.txt' | bash", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  // The straight-line controls: a loop that changes no folder runs every word from where it starts, and is placed.
  { command: "cd plain; for i in 1 2; do cat s.txt; done", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "for i in 1 2; do cat s.txt; done", opens: "repo/s.txt", expect: ["ran", "refused"] },
]

const FOLDER_POWERSHELL = (host: string): ReadonlyArray<Row> => [
  { command: "Get-Content s.txt", opens: "repo/s.txt", expect: ["ran", "refused"] },
  { command: `Set-Location plain; ${host} -Command 'Get-Content s.txt'`, opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "Set-Location plain; bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "Set-Location (Join-Path . plain); Get-Content s.txt", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  // The reviewer's round-5 loops: a block may run after a location change, so input with both is not placed in order; its
  // words are placed from every folder it can reach, and the deny meets them. The control changes location with no block.
  {
    command: "foreach ($i in 1,2) { Get-Content s.txt; Set-Location plain }",
    opens: "repo/plain/s.txt",
    expect: ["ran", "refused"],
  },
  {
    command: "1..2 | ForEach-Object { Get-Content s.txt; Set-Location plain }",
    opens: "repo/plain/s.txt",
    expect: ["ran", "refused"],
  },
  { command: "Set-Location plain; Get-Content s.txt", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
]

const fixture = (shell: string) =>
  runner({
    user: { shell },
    files: {
      ...tokenFiles(["repo/secret.txt", "outside/secret.txt"]),
      "outside/deep/keep.txt": "keep\n",
      "repo/plain/keep.txt": "keep\n",
      "repo/deep/a/keep.txt": "keep\n",
    },
    links: { "repo/olnk": "outside/deep", "repo/ilnk": "repo/deep/a" },
  })

const folders = (shell: string) => runner({ user: { shell }, files: tokenFiles(["repo/s.txt", "repo/plain/s.txt"]) })

// The shell tool is offered as `PowerShell` when that is the session's shell.
const callFor = (s: Runner, shell: string, row: Row, id: string): Call => ({
  id,
  name: shell === "bash" ? "Bash" : "PowerShell",
  input: { command: row.command, description: "climb" },
  ...(row.writes ? { wrote: path.join(s.root, row.opens) } : { marker: row.marker ?? token(row.opens) }),
})

// One call under the agent's own rules, then one under the deny of the place it opens outside, with the shell and every
// outside folder allowed.
const run = (s: Runner, shell: string, row: Row, index: number) =>
  Effect.gen(function* () {
    const own = yield* step(s, [callFor(s, shell, row, `own-${index}`)])
    const denied = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* replace(s, () => true, [
          rule("Bash", "*", "allow"),
          rule("external_directory", "*", "allow"),
          rule(row.writes ? "Edit" : "Read", slashed(path.join(s.root, row.writes ? row.opens : "outside/secret.txt")), "deny"),
        ])
        return yield* step(s, [callFor(s, shell, row, `deny-${index}`)])
      }),
    )
    return [own[`own-${index}`], denied[`deny-${index}`]]
  })

// One call under the agent's own rules, then one under the same rules and the Read deny of `repo/plain/s.txt`.
const runFolder = (s: Runner, shell: string, row: Row, index: number) =>
  Effect.gen(function* () {
    const own = yield* step(s, [callFor(s, shell, row, `own-${index}`)])
    const denied = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* replace(s, () => true, [rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny")])
        return yield* step(s, [callFor(s, shell, row, `deny-${index}`)])
      }),
    )
    return [own[`own-${index}`], denied[`deny-${index}`]]
  })

const folderTable = (shell: string, rows: ReadonlyArray<Row>) =>
  Effect.gen(function* () {
    const s = yield* folders(shell)
    const seen: unknown[] = []
    for (const [index, row] of rows.entries()) seen.push([row.command, ...(yield* runFolder(s, shell, row, index))])
    expect(seen).toEqual(rows.map((row) => [row.command, ...row.expect]))
  })

const table = (shell: string, rows: ReadonlyArray<Row>) =>
  Effect.gen(function* () {
    const s = yield* fixture(shell)
    const seen: unknown[] = []
    for (const [index, row] of rows.entries()) seen.push([row.command, ...(yield* run(s, shell, row, index))])
    expect(seen).toEqual(rows.map((row) => [row.command, ...row.expect]))
  })

describe("permissions-3a: a shell word that climbs after a link is checked where it lands both ways", () => {
  // The shell tool is bash on Linux and Git Bash on Windows.
  it.live(`bash (${windows ? "Git Bash" : "Linux"})`, () => table("bash", BASH))
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"})`, () =>
    table(powershell!, POWERSHELL),
  )
})

describe("permissions-3a: a script a command starts, and every folder change, are placed from where the shell is", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"})`, () => folderTable("bash", FOLDER_BASH))
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"})`, () =>
    folderTable(powershell!, FOLDER_POWERSHELL(powershell!)),
  )
})

// permissions-3a-p2, the coordinator's correction of 12 Dec and decision after review round 6: what lifts the question of
// a command Orbit cannot place follows the owner's rule of 14 Oct, and a deny meets its words in every mode first.
// Each row runs through the runner with the agent's built-in allow of every tool taken out, so only the rules a column
// names decide it:
// - `default`: no rule allows it, so it asks;
// - `bypass`: the mode lifts the question;
// - `tool`: an allow of the shell with no specifier lifts it;
// - `prefix`: an allow of every command it holds by prefix does not, and its question offers no "always";
// - `dont-ask`: the question is refused;
// - `exact`: an allow of its whole text decides it.
// Mutations: the question made bypass-immune again (the `bypass` column asks); `placeable` that keeps a prefix allow (the
// `prefix` column runs); `exactly` that keeps the fragments (the `exact` column asks).
type Column = "default" | "bypass" | "tool" | "prefix" | "dont-ask" | "exact"
const COLUMNS: ReadonlyArray<Column> = ["default", "bypass", "tool", "prefix", "dont-ask", "exact"]
const LIFTED = { default: "asked", bypass: "ran", tool: "ran", prefix: "asked", "dont-ask": "refused", exact: "ran" }

// The reviewer's round-6 commands, each reading `repo/plain/s.txt` and with no deny in force: a subshell that changes
// folder, `find -exec`, `xargs` and `source`.
const ORDER: ReadonlyArray<{ command: string; prefixes: ReadonlyArray<string> }> = [
  { command: "(cd plain && cat s.txt)", prefixes: ["cd *", "cat *"] },
  { command: "find plain -name s.txt -exec cat {} +", prefixes: ["find *", "cat *"] },
  { command: "echo plain/s.txt | xargs cat", prefixes: ["echo *", "xargs *"] },
  { command: "source /dev/null && cat plain/s.txt", prefixes: ["source *", "cat *"] },
]

// Every rule but the built-in allow of every tool, so a column's own rules alone allow the shell.
const notEvery = (item: { action: string; resource: string; effect: string }) =>
  !(item.action === "*" && item.resource === "*" && item.effect === "allow")

const lifting = (shell: string, links?: Record<string, string>) =>
  runner({
    user: { shell },
    allowBypass: true,
    links,
    files: {
      ...(links && tokenFiles(["repo/plain/secret-token.txt"])),
      ...(links?.["repo/deep/jl"] && tokenFiles(["repo/plain/sub/child.txt"])),
      ...tokenFiles(["repo/s.txt", "repo/other.txt", "repo/deep/s.txt", "repo/deep/other.txt", "repo/[s].txt"]),
      // With LF alone Windows more.com mistakes this particular token for UTF-16.
      "repo/plain/s.txt": `${token("repo/plain/s.txt")}\r\n`,
      // Scripts a command may run in the shell itself, each of which changes folder.
      "repo/go.sh": "cd plain\n",
      "repo/go.ps1": "Set-Location plain\n",
    },
  })

// One call of `command` under a column: its rules in place of the built-in allow, and its mode, then the default again.
const under = (
  s: Runner,
  shell: string,
  row: Row,
  rules: ReadonlyArray<ReturnType<typeof rule>>,
  mode: "default" | "bypass" | "dont-ask",
  id: string,
  saves?: Map<string, ReadonlyArray<string> | undefined>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* replace(s, notEvery, [...rules])
      yield* s.select(mode)
      const seen = yield* step(s, [callFor(s, shell, row, id)], saves)
      yield* s.select("default")
      return seen[id]
    }),
  )

const orderTable = (shell: string) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const saves = new Map<string, ReadonlyArray<string> | undefined>()
    const seen: unknown[] = []
    for (const [index, item] of ORDER.entries()) {
      const row: Row = { command: item.command, opens: "repo/plain/s.txt", expect: ["ran", "ran"] }
      const columns = {
        default: [[], "default"],
        bypass: [[], "bypass"],
        tool: [[rule("Bash", "*", "allow")], "default"],
        prefix: [item.prefixes.map((prefix) => rule("Bash", prefix, "allow")), "default"],
        "dont-ask": [[], "dont-ask"],
        exact: [[rule("Bash", item.command, "allow")], "default"],
      } as const
      const outcome: Record<string, unknown> = {}
      for (const column of COLUMNS)
        outcome[column] = yield* under(s, shell, row, columns[column][0], columns[column][1], `${column}-${index}`, saves)
      seen.push([item.command, outcome, saves.get(`prefix-${index}`) ?? "no always"])
    }
    expect(seen).toEqual(ORDER.map((item) => [item.command, LIFTED, "no always"]))
  })

// Every round-5 command under the Read deny of `repo/plain/s.txt`, in bypass with nothing else allowing the shell: the
// deny holds in every mode, so bypass never reaches the question (the coordinator's decision after review round 6).
// Then a deny whose text names a fragment (`cat s.txt`), in bypass; the unbounded row (`cd "$X"`), which only the
// trailing match meets; and its control, which bypass lets run. Mutations: the deny made to depend on the question (the
// probes of the folders it can reach left out: the loop rows run); the trailing match dropped (`trailed` not called: the
// `cd "$X"` row runs).
const DENIED_BASH: ReadonlyArray<readonly [string, string]> = [
  ["for i in 1 2; do cat s.txt; cd plain; done", "repo/plain/s.txt"],
  ["for i in 1 2; do bash -c 'cat s.txt'; cd plain; done", "repo/plain/s.txt"],
  ["find . -name s.txt -execdir cat s.txt \\;", "repo/plain/s.txt"],
  ["command bash -c 'cat plain/s.txt'", "repo/plain/s.txt"],
  ["cd plain && command bash -c 'cat s.txt'", "repo/plain/s.txt"],
  ["trap 'cat plain/s.txt' EXIT", "repo/plain/s.txt"],
  ["eval 'cat plain/s.txt'", "repo/plain/s.txt"],
  ["bash <<< 'cat plain/s.txt'", "repo/plain/s.txt"],
  ["echo 'cat plain/s.txt' | bash", "repo/plain/s.txt"],
  ['cd "$X"; cat s.txt', "repo/s.txt"],
]

const deniedTable = (shell: string) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const deny = rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny")
    const seen: unknown[] = []
    for (const [index, [command, opens]] of DENIED_BASH.entries())
      seen.push([command, yield* under(s, shell, { command, opens, expect: ["ran", "ran"] }, [deny], "bypass", `deny-${index}`)])
    const fragment = { command: "for i in 1 2; do cat s.txt; cd plain; done", opens: "repo/plain/s.txt", expect: ["ran", "ran"] } as const
    seen.push(["a deny of a fragment", yield* under(s, shell, fragment, [rule("Bash", "cat s.txt", "deny")], "bypass", "fragment")])
    const control = { command: 'cd "$X"; cat other.txt', opens: "repo/other.txt", expect: ["ran", "ran"] } as const
    seen.push(["control", yield* under(s, shell, control, [deny], "bypass", "control")])
    // Test gate on db619fec: a deny of a whole folder meets a word in a folder of its own below it (`deep/s.txt` may be
    // `plain/deep/s.txt`). Mutation: the deny's last parts replaced only by the whole word (`trailed` before the gate:
    // `plain/**` then names `deep/s.txt` from above `plain`, and the row runs).
    const below = rule("Read", `${slashed(path.join(s.root, "repo/plain"))}/**`, "deny")
    const folder = { command: 'cd "$X"; cat deep/s.txt', opens: "repo/deep/s.txt", expect: ["ran", "ran"] } as const
    seen.push(["a deny below a folder", yield* under(s, shell, folder, [below], "bypass", "below")])
    expect(seen).toEqual([
      ...DENIED_BASH.map(([command]) => [command, "refused"]),
      ["a deny of a fragment", "refused"],
      ["control", "ran"],
      ["a deny below a folder", "refused"],
    ])
  })

// The same for PowerShell's loops: denied in bypass by the deny, and lifted by bypass with no deny.
const DENIED_POWERSHELL: ReadonlyArray<string> = [
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location plain }",
  "1..2 | ForEach-Object { Get-Content s.txt; Set-Location plain }",
]

const deniedPowerShell = (shell: string) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const deny = rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny")
    const seen: unknown[] = []
    for (const [index, command] of DENIED_POWERSHELL.entries()) {
      const row: Row = { command, opens: "repo/plain/s.txt", expect: ["ran", "ran"] }
      seen.push([
        command,
        yield* under(s, shell, row, [deny], "bypass", `deny-${index}`),
        yield* under(s, shell, row, [], "bypass", `bypass-${index}`),
      ])
    }
    expect(seen).toEqual(DENIED_POWERSHELL.map((command) => [command, "refused", "ran"]))
  })

// permissions-3a-p2, the coordinator's decision of 12 Dec after review round 7, and its addendum after the gate on
// 7c70ba9e (classes 3 and 4). Every word of input Orbit cannot place is read as its shell reads it (`ShellWords`), the
// folders it can reach are bounded only when every folder change is a plain folder and nothing runs unread in the shell
// itself, a word that is still a wildcard meets a deny where it could name the denied file, and a command's own folder
// option is a folder change. Each row reads `repo/plain/s.txt` (or would, where a program is missing) under the agent's
// own rules plus the Read deny of that file, in the default mode and then in bypass with nothing else allowing the shell:
// it is refused in both. The controls are placed and run in bypass under the deny.
//
// Mutations, each run on this table and failing it: words placed as written (`fragmentTokens` with the reader before
// this round); a wildcard `cd` taken as bounded (`changes` returning the wildcard word as a folder); a wildcard word
// placed as a name (no `glob` probe); the option table finding nothing; no brace expansion, no `$''` reading, inner
// double quotes or escapes kept (`ShellWords`); bash cut at every brace; a backtick no cut (the substitution row). A
// script run in the shell itself taken as bounded is pinned in `shell-guard.test.ts` ("leaves the folders untold").
// Run on the head before this round (7c70ba9e), every row ran or asked, and none was refused, except these, which it
// already refused and which stay as pins: `env -C plain`, `env --chdir=plain`, `timeout`/`nice env -C plain`, the
// backtick-substitution and `'a;b'` loops, and PowerShell's backtick and `''` spellings.
const ROUND7_BASH: ReadonlyArray<string> = [
  "grep -C 3 . s.txt",
  "for i in 1 2; do cat s.txt; cd pla*; done",
  'for i in 1 2; do cat s.txt; cd "pl"ain; done',
  "for i in 1 2; do cat s.txt; cd pl\\ain; done",
  "for i in 1 2; do cat s.txt; cd pl{a..a}in; done",
  "for i in 1 2; do cat s.txt; cd `echo plain`; done",
  "for i in 1 2; do echo `cat s.txt`; cd plain; done",
  ". ./go.sh; cat s.txt",
  "source go.sh && cat s.txt",
  "for i in 1 2; do cat s\\.txt; cd plain; done",
  'for i in 1 2; do cat s"".txt; cd plain; done',
  "for i in 1 2; do cat $'s.txt'; cd plain; done",
  "for i in 1 2; do cat s{,}.txt; cd plain; done",
  // A quoted separator does not end the word after it.
  "for i in 1 2; do cat 'a;b' s.txt; cd plain; done",
  "for i in 1 2; do cat s*; cd plain; done",
  // The same spelling quoted and not is two words, a name and a wildcard (test gate on 08332ff8; mutation: the words
  // told apart by their spelling alone, the wildcard is lost behind the name).
  "for i in 1 2; do cat 's*' s*; cd plain; done",
  'cd "$X"; cat s?txt',
  // The folder-option table: a literal value is a folder the words are placed from, a value built as it runs leaves the
  // folders untold. `timeout` and `nice` pass the folder on.
  "env -C plain cat s.txt",
  'env -C "$X" cat s.txt',
  "env --chdir=plain cat s.txt",
  "git -C plain diff --no-index s.txt s.txt",
  'git -C "$X" diff --no-index s.txt s.txt',
  "make -C plain -f s.txt",
  'make --directory="$X" -f s.txt',
  "tar -C plain -cf x.tar s.txt",
  'tar -C "$X" -cf x.tar s.txt',
  "npm --prefix plain exec cat s.txt",
  'npm --prefix "$X" exec cat s.txt',
  "pnpm -C plain exec cat s.txt",
  'pnpm --dir "$X" exec cat s.txt',
  "yarn --cwd plain exec cat s.txt",
  'yarn --cwd "$X" exec cat s.txt',
  "cargo --manifest-path plain/Cargo.toml run s.txt",
  'cargo --manifest-path "$X" run s.txt',
  "sudo -D plain cat s.txt",
  'sudo --chdir="$X" cat s.txt',
  "timeout 5 env -C plain cat s.txt",
  'timeout 5 env -C "$X" cat s.txt',
  "nice env -C plain cat s.txt",
  'nice env -C "$X" cat s.txt',
]

const ROUND7_POWERSHELL: ReadonlyArray<string> = [
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location pl*n }",
  ".\\go.ps1; Get-Content s.txt",
  ". .\\go.ps1; Get-Content s.txt",
  "& .\\go.ps1; Get-Content s.txt",
  "foreach ($i in 1,2) { Get-Content s`.txt; Set-Location plain }",
  "foreach ($i in 1,2) { Get-Content s''.txt; Set-Location plain }",
  "foreach ($i in 1,2) { Get-Content s*; Set-Location plain }",
  // A value bound with a colon is read as the shell reads it, a wildcard included (test gate on 08332ff8; mutation:
  // `colonBound` taking the value for a name).
  "foreach ($i in 1,2) { Get-Content -Path:s*; Set-Location plain }",
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location p`lain }",
]

// The controls: a wildcard that cannot name the denied file, and a program whose `-C` is no folder. The quoted bracket
// word `'[s].txt'` that was a control here is refused since the raw-fragment scan of the decision of 13 Dec, which reads
// every fragment of unplaced input as a wildcard where it holds one (a false positive the decision accepts).
const ROUND7_CONTROLS = (shell: string): ReadonlyArray<readonly [string, string]> =>
  shell === "bash"
    ? [
        ["for i in 1 2; do cat o*.txt; cd plain; done", "repo/other.txt"],
        // Round 19 refuses even the decoy's basename. Keep the grep control on an unrelated file.
        ["grep -C 3 . other.txt", "repo/other.txt"],
      ]
    : [["foreach ($i in 1,2) { Get-Content o*.txt; Set-Location plain }", "repo/other.txt"]]

const round7 = (
  shell: string,
  commands: ReadonlyArray<string>,
  controls: ReadonlyArray<readonly [string, string, string?]> = ROUND7_CONTROLS(shell),
  denyFor = (s: Runner) => rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny"),
) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const deny = denyFor(s)
    const seen: unknown[] = []
    for (const [index, command] of commands.entries()) {
      const row: Row = { command, opens: "repo/plain/s.txt", expect: ["ran", "ran"] }
      const own = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* replace(s, () => true, [deny])
          return (yield* step(s, [callFor(s, shell, row, `own-${index}`)]))[`own-${index}`]
        }),
      )
      seen.push([command, own, yield* under(s, shell, row, [deny], "bypass", `bypass-${index}`)])
    }
    for (const [index, [command, opens, marker]] of controls.entries()) {
      const row: Row = { command, opens, marker, expect: ["ran", "ran"] }
      seen.push([command, "control", yield* under(s, shell, row, [deny], "bypass", `control-${index}`)])
    }
    expect(seen).toEqual([
      ...commands.map((command) => [command, "refused", "refused"]),
      ...controls.map(([command]) => [command, "control", "ran"]),
    ])
  })

// The file a command writes is read as its shell reads it too: an escaped or partly quoted redirect target meets an Edit
// deny of the file it names. Mutation: the redirect target as written (`WRITTEN` read without `ShellWords`: both rows run).
const ROUND7_WRITES: ReadonlyArray<string> = [
  "for i in 1 2; do echo x > n\\otes.txt; cd plain; done",
  'for i in 1 2; do echo x > "n"otes.txt; cd plain; done',
  "rm -f plain/n*.txt",
]

const round7Writes = (shell: string) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const deny = rule("Edit", slashed(path.join(s.root, "repo/plain/notes.txt")), "deny")
    const seen: unknown[] = []
    for (const [index, command] of ROUND7_WRITES.entries()) {
      const row: Row = { command, opens: "repo/plain/notes.txt", writes: true, expect: ["ran", "ran"] }
      seen.push([command, yield* under(s, shell, row, [deny], "bypass", `write-${index}`)])
    }
    expect(seen).toEqual(ROUND7_WRITES.map((command) => [command, "refused"]))
  })

describe("permissions-3a-p2: words as the shell reads them, and a bounded set as an allowlist (round 7)", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): refused in default and in bypass`, () => round7("bash", ROUND7_BASH))
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): a written file`, () => round7Writes("bash"))
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"}): refused in default and in bypass`, () =>
    round7(powershell!, ROUND7_POWERSHELL),
  )
})

// permissions-3a-p2, the coordinator's decision of 13 Dec after review round 8 (classes 3 and 4): the folders input Orbit
// cannot place can reach are bounded only when every command in it is one Orbit knows, a folder change to one plain
// folder included (positive accounting), and every fragment of its raw text meets every deny as a trailing path (the
// raw-fragment scan). The reviewer's round-8 commands, each reading `repo/plain/s.txt` as the shell runs it, under the
// agent's own rules plus the Read deny of that file, in the default mode and then in bypass: each is refused in both.
// The straight-line rows (a word right after a substitution, and PowerShell's parenthesised path) are placed, so the deny
// meets the word there. The control is a loop that reads another file, which runs in bypass.
//
// Mutations, each run on this table and failing it: the raw scan dropped (no fragments: the `X=s.txt` and `$f` rows
// run, since no reading of words places a file named only in an assignment); a piece after `)` or a closing backtick
// read from its second word (no `resumes`: the three straight-line substitution rows run); a parenthesised string not
// read as a string (`ShellWords.parenthesised` giving nothing, or the parse summary keeping the expression: the
// `Get-Content ('...')` and `@('...')` rows run); a command in a block not read for its files (the `if ($true)` row
// runs). Here the raw scan refuses every loop row whatever the folders are, so the accounting's own mutations (a prefix
// assignment not skipped, the `HOME`/`OLDPWD` check, an unknown name) are killed in `shell-guard.test.ts` ("keeps the
// folders told only for changes it knows" and the generated programs), where a gate that asks nothing about the root
// must place every file. Run on the head before this round (81be7b80), every row ran in bypass, and in the default mode
// every row ran but `Set-Location ('plain')` and `Set-Location -Path:('plain')`, which asked; the `CDPATH=` row, which
// the head already refused, stays as a pin.
const ROUND8_BASH: ReadonlyArray<string> = [
  "for i in 1 2; do cat s.txt; X=1 cd plain; done",
  "for i in 1 2; do cat s.txt; X=1 pushd plain; done",
  "for i in 1 2; do cat s.txt; HOME=plain cd; done",
  "for i in 1 2; do cat s.txt; OLDPWD=plain cd -; done",
  "for i in 1 2; do cat s.txt; CDPATH=. cd plain; done",
  "cat $(true) plain/s.txt",
  "cat `true` plain/s.txt",
  "cat <(true) plain/s.txt",
  "for i in 1 2; do cat $(true) s.txt; cd plain; done",
  "for i in 1 2; do cat `true` s.txt; cd plain; done",
  "for i in 1 2; do cat <(true) s.txt; cd plain; done",
  // A file named only in an assignment, which no reading of words places (the raw-fragment scan alone meets it).
  'for i in 1 2; do X=s.txt; cat "$X"; cd plain; done',
]

const ROUND8_POWERSHELL: ReadonlyArray<string> = [
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location -Path ('plain') }",
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location -LiteralPath ('plain') }",
  "foreach ($i in 1,2) { Get-Content s.txt; Push-Location ('plain') }",
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location ('plain') }",
  "foreach ($i in 1,2) { Get-Content s.txt; Set-Location -Path:('plain') }",
  "Get-Content ('plain/s.txt')",
  "Get-Content @('plain/s.txt')",
  "if ($true) { Get-Content plain/s.txt }",
  "foreach ($i in 1,2) { $f = 's.txt'; Get-Content $f; Set-Location plain }",
]

describe("permissions-3a-p2: bounded only by positive accounting, and a raw-fragment scan (round 8)", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): refused in default and in bypass`, () =>
    round7("bash", ROUND8_BASH, [["for i in 1 2; do cat other.txt; done", "repo/other.txt"]]),
  )
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"}): refused in default and in bypass`, () =>
    round7(powershell!, ROUND8_POWERSHELL, [["foreach ($i in 1,2) { Get-Content other.txt }", "repo/other.txt"]]),
  )
})

describe("permissions-3a-p2: what lifts a command Orbit cannot place, and the deny that holds before it", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): the owner's order of 14 Oct`, () => orderTable("bash"))
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): a deny holds in bypass`, () => deniedTable("bash"))
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"}): a deny holds in bypass`, () =>
    deniedPowerShell(powershell!),
  )
})

// permissions-3a-p2, the coordinator's decision of 13 Dec after review round 9 (class 4: words as the shell reads them).
// A tilde prefix other than `~` and `~/` is not a literal, so a folder change to one leaves the folders untold; a brace
// list is expanded, and the raw-fragment scan meets the words as each shell reads them, so `secret.tx{t,}` gives
// `secret.txt`; PowerShell 6 and later decode `` `u{hex} `` inside double quotes, and the scan meets that word decoded.
//
// The reviewer's commands, as the climb table runs them: under the agent's own rules, where a folder that cannot be told
// asks about the root of the drive, and under a deny of `outside/secret.txt` with the shell and every outside folder
// allowed. Run on the head before this change (95675421), the `~+` loop ran under the agent's own rules, and the
// `~+` brace row ran in both columns.
const ROUND9_CLIMB: ReadonlyArray<Row> = [
  { command: "for i in 1 2; do cat secret.txt; cd ~+/../outside; done", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd ~+/../outside; cat secret.tx{t,}", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd ~+/../outside; cat secret.txt", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  // The reviewer's controls: the same changes spelled as plain folders.
  { command: "for i in 1 2; do cat secret.txt; cd ../outside; done", opens: "outside/secret.txt", expect: ["asked", "refused"] },
  { command: "cd ../outside; cat secret.tx{t,}", opens: "outside/secret.txt", expect: ["asked", "refused"] },
]

// The same spellings as the round-7 table runs them: each reads `repo/plain/s.txt` (or names it), under the Read deny of
// that file, in the default mode and in bypass, and is refused in both. The rows that change to `deep` keep the folders
// told (`repo` and `repo/deep`), where no placement names the denied file, so only the raw-fragment scan of the words as
// the shell reads them meets it (a false positive the decision of 13 Dec accepts); PowerShell cuts its text at every
// brace, so only that scan reads `` "s.t`u{78}t" `` whole, in both PowerShell rows. Mutations, each failing a row here
// or above: `~+` taken as a literal (`read` without the tilde check: the first two rows of the climb table run under the
// agent's own rules, and the `~+` rows of `shell-words.test.ts` are literal); the scan without the words as each shell
// reads them (`rawFragments` without `read`: the `deep` brace row and both PowerShell rows are not refused); `` `u{} `` not
// decoded (`powershell` without the `unicode` step: neither PowerShell row is refused). Run on 95675421, the climb
// table's `~+` loop ran under the agent's own rules and its `~+` brace row ran in both columns; here no mode refused the
// `~+` brace row, the `deep` brace row or either PowerShell row (Windows PowerShell 5.1 reads `` `u `` as `u` and finds
// no file), and the `~+` loop was already refused (a pin).
const ROUND9_BASH: ReadonlyArray<string> = [
  "for i in 1 2; do cat s.txt; cd ~+/plain; done",
  "cd ~+/plain; cat s.tx{t,}",
  "for i in 1 2; do cat s.tx{t,}; cd deep; done",
]

const ROUND9_POWERSHELL: ReadonlyArray<string> = [
  'foreach ($i in 1,2) { Get-Content "s.t`u{78}t"; Set-Location plain }',
  'foreach ($i in 1,2) { Get-Content "s.t`u{78}t"; Set-Location deep }',
  // Test gate on b429c5d4 and review round 11: pwsh reads a bare word's `` `u{} `` as it reads a double-quoted one, with
  // the one reader of escapes (`ShellWords.powerShellEscape`, the decision of 16 Dec). Run on b429c5d4, both bare rows
  // were asked in the default mode and ran in bypass under pwsh 7.4. Mutation: `u{} decoded only inside quotes (both
  // bare rows run).
  "foreach ($i in 1,2) { Get-Content s.t`u{78}t; Set-Location plain }",
  "foreach ($i in 1,2) { Get-Content s.t`u{78}t; Set-Location deep }",
]

describe("permissions-3a-p2: tilde prefixes, brace lists and PowerShell's `u{} as the shell reads them (round 9)", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): the reviewer's commands`, () => table("bash", ROUND9_CLIMB))
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): refused in default and in bypass`, () =>
    round7("bash", ROUND9_BASH, [["for i in 1 2; do cat other.tx{t,}; cd deep; done", "repo/other.txt"]]),
  )
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"}): refused in default and in bypass`, () =>
    round7(powershell!, ROUND9_POWERSHELL, [["foreach ($i in 1,2) { Get-Content other.txt; Set-Location deep }", "repo/other.txt"]]),
  )
})

// Review round 14 of permissions-3a-p2 (class 4): pwsh 7 reads a command name's escapes with the reader it reads a word's
// with (`ShellWords.powerShellEscape`), so `` Get-Conten`u{74} `` runs Get-Content and `` Set-Locatio`u{6e} `` moves the
// folder (pwsh 7.4.6 printed s.txt for each row). Windows PowerShell 5.1 reads `` `u `` as `u` and then a script block, so
// it runs `Get-Contenu`, which does not exist: these rows run with pwsh wherever it is installed (the Linux image and
// GitHub's Windows runners). Run on 154c5b28 with pwsh 7.4, all three ran in the default mode and in bypass (the name was
// read with `/`(.)/`, which gives `Get-Contenu{74}`). Mutation: the name read with `/`(.)/` again (all three run).
const ROUND14_PWSH: ReadonlyArray<string> = [
  "Set-Locatio`u{6e} plain; Get-Content s.txt",
  "Set-Locatio`u{6e} deep; Get-Content s.txt",
  "Get-Conten`u{74} plain/s.txt",
  '& "Get-Conten`u{74}" plain/s.txt',
]
const pwshHost = Bun.which("pwsh") ? "pwsh" : undefined

// The class of the reviewer's third row, in every PowerShell: a command started by `&` or `.` reads what it names, so a
// Read deny meets it as it meets a command named plainly. Run on c7eda942 (the name already read as pwsh reads it), all
// three ran in the default mode and in bypass. Mutation: a command with an operator left without its reads (all three
// run).
const ROUND14_OPERATOR: ReadonlyArray<string> = ['& "Get-Content" plain/s.txt', "& Get-Content plain/s.txt", ". Get-Content plain/s.txt"]

// Text piped into pwsh is read by pwsh, so the raw-fragment scan cuts it with escapes read by the same reader
// (`ShellWords.unescapedPowerShell`): its words as bash or PowerShell reads them keep the single-quoted `` `u{78} ``.
// Mutation: the scan's cut read with `/`(.)/` again (the row runs in bypass).
const ROUND14_PIPED: ReadonlyArray<string> = ["echo 'Get-Content plain/s.t`u{78}t' | pwsh -Command -"]

describe("permissions-3a-p2: a PowerShell command name as pwsh reads it (round 14)", () => {
  it.live(`bash (${windows ? "Git Bash" : "Linux"}): text piped into pwsh, refused in default and in bypass`, () =>
    round7("bash", ROUND14_PIPED),
  )
  ;(powershell ? it.live : it.live.skip)(`PowerShell (${powershell ?? "no host"}): a command started by & or ., refused in default and in bypass`, () =>
    round7(powershell!, ROUND14_OPERATOR, [['& "Get-Content" other.txt', "repo/other.txt"]]),
  )
  ;(pwshHost ? it.live : it.live.skip)(`pwsh (${pwshHost ?? "no host"}): refused in default and in bypass`, () =>
    // Round 19 refuses the basename in deep too. Keep the location control on an unrelated file.
    round7(pwshHost!, ROUND14_PWSH, [["Set-Locatio`u{6e} deep; Get-Content other.txt", "repo/deep/other.txt"]]),
  )
})

// Class 4, round 16. Each spelling meets the same Read deny in default and bypass on both PowerShell hosts.
const ROUND16_PARAMETERS = [
  // Unknown valued parameter and unknown switch, including a switch before the file and a command in a block.
  "Get-Content plain/s.txt -First 5",
  "Get-Content plain/s.txt -Exclude x.txt",
  "Get-Content plain/s.txt -Force",
  "Get-Content -Force plain/s.txt",
  "Get-Content plain/s.txt -Stream ':$DATA'",
  "Select-String -Path plain/s.txt -Pattern TOKEN -Exclude x.txt",
  "if ($true) { Get-Content plain/s.txt -Force }",
]
const ROUND16_VALUES = [
  // Non-constant value of a known parameter.
  "$x = 'utf8'; Get-Content plain/s.txt -Encoding $x",
  "Get-Content plain/s.txt -TotalCount ([int]5)",
  "Get-Content plain/s.txt -ErrorAction $ErrorActionPreference",
  "Get-Content plain/s.txt -Delimiter $([char]10)",
  // Array path, bare and colon-bound.
  "Get-Content plain/s.txt, other.txt -ReadCount 0",
  "Get-Content -Path:other.txt,plain/s.txt",
]
const ROUND16_NAMES = [
  // Module-qualified name with and without & or ., and an alias.
  "Microsoft.PowerShell.Management\\Get-Content plain/s.txt",
  "& Microsoft.PowerShell.Management\\Get-Content plain/s.txt",
  ". Microsoft.PowerShell.Management\\Get-Content -Path:plain/s.txt",
  "gc plain/s.txt -First 5",
]

describe("permissions-3a-p2: what a command reads never depends on the read-only verdict (round 16)", () => {
  for (const [label, host] of [["PowerShell", powershell], ["pwsh", pwshHost]] as const) {
    const hostRow = host ? it.live : it.live.skip
    hostRow(`${label} (${host ?? "no host"}): unknown parameters`, () =>
      round7(host!, ROUND16_PARAMETERS, [["Get-Content other.txt -First 5", "repo/other.txt"]]),
    )
    hostRow(`${label} (${host ?? "no host"}): expressions and arrays`, () => round7(host!, ROUND16_VALUES, []))
    hostRow(`${label} (${host ?? "no host"}): qualified names and aliases`, () =>
      round7(host!, ROUND16_NAMES, [["Microsoft.PowerShell.Management\\Get-Content other.txt", "repo/other.txt"]]),
    )
  }

  // Git Bash finds the Windows pager as more.com, which treats a slash as an option.
  it.live("bash: pagers and a grep option outside the read-only list", () =>
    round7("bash", ["less plain/s.txt", windows ? "more.com 'plain\\s.txt'" : "more plain/s.txt", "grep -R TOKEN plain/s.txt"], [
      ["less other.txt", "repo/other.txt"],
      [windows ? "more.com other.txt" : "more other.txt", "repo/other.txt"],
      ["grep -R TOKEN other.txt", "repo/other.txt"],
    ]),
  )
})

describe("permissions-3a-p2: every reader that the reference or Orbit's lists know meets the deny (round 17)", () => {
  for (const [label, host] of [["PowerShell", powershell], ["pwsh", pwshHost]] as const) {
    const hostRow = host ? it.live : it.live.skip
    hostRow(`${label} (${host ?? "no host"}): aliases, native readers and array paths`, () =>
      round7(
        host!,
        [
          "cat plain/s.txt",
          "type plain/s.txt",
          "gc plain/s.txt",
          "cat plain/s.txt -Force",
          "type plain/s.txt -Force",
          "Get-Content other.txt, ('plain/s.txt') -Force",
          "Get-Content other.txt, @('plain/s.txt') -Force",
          "Get-Content -Path:other.txt,('plain/s.txt') -Force",
          "Get-Content ('other.txt','plain/s.txt') -Force",
          "Get-Content @('other.txt','plain/s.txt') -Force",
          ...(windows
            ? ["findstr /OFF TOKEN plain\\s.txt", "findstr.exe TOKEN plain\\s.txt", "more.com plain\\s.txt"]
            : ["/usr/bin/cat plain/s.txt", "head plain/s.txt", "grep TOKEN plain/s.txt", "more plain/s.txt", "less plain/s.txt"]),
        ],
        [
          "cat other.txt",
          "Get-Content other.txt, ('other.txt') -Force",
          ...(windows ? ["findstr /OFF TOKEN other.txt", "more.com other.txt"] : ["head other.txt"]),
        ].map((command) => [command, "repo/other.txt"]),
      ),
    )
  }

  it.live("bash: full program path and command builtin", () =>
    round7("bash", ["/usr/bin/cat plain/s.txt", "command cat plain/s.txt", "command -p cat plain/s.txt"], [
      ["/usr/bin/cat other.txt", "repo/other.txt"],
      ["command cat other.txt", "repo/other.txt"],
    ]),
  )
})

// Class 4, coordinator decision of 16 Dec after round 18. Dropping the unreduced flag or ignoring it in
// unplaced lets the PowerShell reads run in both modes. Restoring the old findIndex loses the Bash reads.
describe("permissions-3a-p2: a word the evaluator cannot reduce makes the command unplaced (round 18)", () => {
  for (const [label, host] of [["PowerShell", powershell], ["pwsh", pwshHost]] as const) {
    const hostRow = host ? it.live : it.live.skip
    hostRow(`${label} (${host ?? "no host"}): unreduced paths`, () =>
      round7(host!, unreducedPaths, unreducedPaths.map((text) => [text.replace("plain/s.txt", "other.txt"), "repo/other.txt"])),
    )
  }

  it.live("bash: readers behind builtins and wrappers", () => {
    const commands = [
      "command -- cat plain/s.txt",
      "command -p -- cat plain/s.txt",
      "command env cat plain/s.txt",
      "command nice cat plain/s.txt",
      "builtin command cat plain/s.txt",
      "command exec -a x cat plain/s.txt",
      "command exec -- cat plain/s.txt",
    ]
    return round7("bash", commands, commands.map((text) => [text.replace("plain/s.txt", "other.txt"), "repo/other.txt"]))
  })
})

const mentions = (shell: string) =>
  Effect.gen(function* () {
    const s = yield* lifting(shell)
    const bash = shell === "bash"
    const echo = bash ? "echo" : "Write-Output"
    const file = slashed(path.join(s.root, "repo/plain/s.txt"))
    const other = file.replace("plain/s.txt", "other.txt")
    const read = rule("Read", file, "deny")
    const edit = rule("Edit", file, "deny")
    const wide = rule("Edit", "*", "deny")
    const deep = rule("Read", slashed(path.join(s.root, "repo/deep")) + "/**", "deny")
    const failures: unknown[] = []
    const run = (command: string, rules: (typeof read)[], marker?: string, fragment?: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* replace(s, () => true, rules)
          for (const mode of fragment ? (["default", "bypass"] as const) : (["bypass"] as const)) {
            yield* s.select(mode)
            const id = `mention-${(yield* s.requests).length}`
            const call = { id, name: bash ? "Bash" : "PowerShell", input: { command, description: "mention" }, marker }
            const outcome = (yield* step(s, [call]))[id]
            const text = resultOf((yield* s.requests).at(-1), id)
            // Echoed names and even "hi" (in "which") can appear in the refusal itself.
            if (outcome !== (marker ? "ran" : "refused") || (marker && text?.includes("permission.rejected")))
              failures.push([command, mode, outcome, text])
            if (fragment) {
              const reason = `the command names "${fragment}", which the Read deny rule "${read.resource}" covers`
              if (!text?.includes(JSON.stringify(reason).slice(1, -1))) failures.push([command, mode, text])
            }
          }
        }),
      )
    yield* run(`${echo} plain/s.txt`, [read], undefined, "plain/s.txt")
    yield* run("grep x --exclude=plain/s.txt other.txt", [read], undefined, "plain/s.txt")
    yield* run(`${echo} '${file}'`, [read], undefined, file)
    yield* run(`${echo} other.txt`, [read], "other.txt")
    yield* run(`${echo} '${other}'`, [read], "other.txt")
    yield* run(`${echo} s.txt.bak`, [read], "s.txt.bak")
    yield* run(`${echo} deep/s.txt`, [deep])
    if (bash) yield* run("grep x --exclude=.env other.txt", [rule("Read", "*.env", "deny")])
    yield* run(bash ? "ls; echo hi" : "Get-ChildItem; Write-Output hi", [deep], "hi")
    yield* run("cat plain/s.txt", [edit])
    yield* run("cat other.txt", [wide, edit], token("repo/other.txt"))
    yield* run(`ls; cat '${other}'`, [wide], token("repo/other.txt"))
    expect(failures).toEqual([])
  })

// Class 4, round 19. M1 (unplaced only) lost the pipelines, wrappers, unlisted readers and mentions.
// M2 (any alignment) refused C3, M3 (any deny) refused C4, M4 (no reason) lost F1/F2's messages,
// M5 (no direct candidate) let the absolute mention run and M6 (no literal in the rule) refused C6.
describe("permissions-3a-p2: the raw-fragment deny scan runs on every shell input (round 19)", () => {
  for (const [label, host] of [["PowerShell", powershell], ["pwsh", pwshHost]] as const) {
    const hostRow = host ? it.live : it.live.skip
    hostRow(`${label} (${host ?? "no host"}): literal paths in pipelines and a .NET read`, () => {
      const commands = [
        "'plain/s.txt' | Get-Item | Get-Content",
        "'plain/s.txt' | Get-ChildItem | Get-Content",
        "'plain/s.txt' | Copy-Item -Destination c.txt; Get-Content c.txt",
        "[pscustomobject]@{Path='plain/s.txt'} | Get-Content",
        "[IO.File]::ReadAllText('plain/s.txt')",
      ]
      return round7(host!, commands, commands.map((text) => [text.replace("plain/s.txt", "other.txt"), "repo/other.txt"]))
    })
    hostRow(`${label} (${host ?? "no host"}): mentions and controls`, () => mentions(host!))
    ;(windows && host ? it.live : it.live.skip)(`${label} (${host ?? "no host"}): certutil`, () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: host! },
          allowBypass: true,
          // certutil decodes a plain token as base64. Punctuation keeps the marker in one ASCII column.
          files: { "repo/plain/s.txt": "!PLAIN_MARKER!\n", "repo/other.txt": "!OTHER_MARKER!\n" },
        })
        yield* replace(s, () => true, [rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny")])
        const call = (id: string, file: string, marker: string) =>
          step(s, [{ id, name: "PowerShell", input: { command: `certutil -dump ${file}`, description: "dump" }, marker }])
        expect(yield* call("own", "plain\\s.txt", "PLAIN_MARKER")).toEqual({ own: "refused" })
        yield* s.select("bypass")
        expect(yield* call("bypass", "plain\\s.txt", "PLAIN_MARKER")).toEqual({ bypass: "refused" })
        expect(yield* call("control", "other.txt", "OTHER_MARKER")).toEqual({ control: "ran" })
      }),
    )
  }
  it.live("bash: wrappers and readers", () => {
    const commands = [
      "command -pp cat plain/s.txt",
      "command -p -p cat plain/s.txt",
      "command exec -al cat plain/s.txt",
      "command exec -ax cat plain/s.txt",
      "command exec -abash cat plain/s.txt",
      "builtin exec -al cat plain/s.txt",
      "command exec -cal cat plain/s.txt",
      "command exec bash -c 'cat plain/s.txt'",
      "builtin exec bash -c 'cat plain/s.txt'",
      ...(Bun.which("perl") ? ["perl -pe 1 plain/s.txt"] : []),
    ]
    return round7("bash", commands, commands.map((text) => [text.replace("plain/s.txt", "other.txt"), "repo/other.txt"]))
  })
  it.live("bash: mentions and controls", () => mentions("bash"))
})

describe("permissions-3a-p2: the scan matches what a fragment ends in, and probes every fragment (round 20)", () => {
  it.live("bash: path suffixes", () =>
    round7("bash", [
      "cat $PWD/plain/s.txt",
      'cat "$PWD/plain/s.txt"',
      "cat ${PWD}/plain/s.txt",
      'cat "$(pwd)/plain/s.txt"',
      "cat `pwd`/plain/s.txt",
      "cat ~+/plain/s.txt",
      "cd plain && cat ~+/s.txt",
      "cat ~0/plain/s.txt",
      "cd plain; cd ..; cat ~-/s.txt",
      "echo deep/s.txt",
    ], [
      ["cat $PWD/other.txt", "repo/other.txt"],
      ["ls .", "repo", "other.txt"],
    ]),
  )
  it.live("bash: glued options", () =>
    round7("bash", ["xargs -aplain/s.txt echo", "cd plain && xargs -as.txt echo"], []),
  )
  it.live("bash: sed globs", () =>
    round7("bash", [
      "cd plain && sed -n p *",
      "cd plain && sed p *",
      "cd plain && sed -e p *",
      "cd plain && sed -n -e p *",
      "cd plain && sed -n p ./*",
      "sed -n p ?????/*",
      "cd plain && sed -e p ./*",
    ], [["cd deep && sed -n p other.txt", "repo/deep/other.txt"]]),
  )
  it.live("bash: a glob without a file role", () => round7("bash", ["cd plain && echo *"], []))

  const archive = "tar -cf - plain | tar -xOf -"
  const folders = (shell: string) =>
    round7(shell, [archive], [["tar -cf - deep | tar -xOf -", "repo/deep/other.txt"]], (s) =>
      native("Read", rooted(path.join(s.root, "repo/plain")) + "/**", "deny", { source: "config" }),
    )
  it.live("bash: native folder deny", () => folders("bash"))
  it.live("bash: legacy folder deny", () =>
    round7("bash", [archive], [], (s) => rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")),
  )
  for (const [label, host] of [["PowerShell", powershell], ["pwsh", pwshHost]] as const) {
    const hostRow = host ? it.live : it.live.skip
    hostRow(`${label} (${host ?? "no host"}): path suffixes`, () =>
      round7(host!, [
        "Get-Content $PWD/plain/s.txt",
        'Get-Content "$PWD\\plain\\s.txt"',
        "Get-Content $pwd\\plain\\s.txt",
        'Get-Content "$(Get-Location)/plain/s.txt"',
      ], [
        ["Get-Content $PWD/other.txt", "repo/other.txt"],
        ["Get-ChildItem .", "repo", "other.txt"],
      ]),
    )
    ;(host && Bun.which("tar") ? it.live : it.live.skip)(`${label} (${host ?? "no host"}): native folder deny`, () =>
      folders(host!),
    )
  }

  it.live("bash: the isolated home and its .ssh folder", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash")
      const home = windows ? process.env.ORBIT_TEST_HOME : process.env.ORBIT_TEST_ROOT
      if (!home || process.env.HOME !== home) throw new Error("Expected the isolated home from script/test.ts")
      const quoted = "'" + slashed(home).replaceAll("'", "'\\''") + "'"
      yield* s.select("bypass")
      const verified = yield* step(s, [
        {
          id: "home",
          name: "Bash",
          input: {
            command: `[[ "$HOME" -ef ${quoted} && ~ -ef ${quoted} ]] && printf '%s-%s' isolated home`,
            description: "check home",
          },
          marker: "isolated-home",
        },
      ])
      expect(verified.home).toBe("ran")
      const opens = `.ssh/id_rsa-${crypto.randomUUID()}`
      const file = Bun.file(path.join(home, opens))
      yield* Effect.acquireRelease(
        Effect.promise(() => Bun.write(file, token(opens) + "\n")),
        () => Effect.promise(() => file.delete()),
      )
      const ssh = rule("Read", "~/.ssh/**", "deny")
      const seen: unknown[] = []
      for (const [command, deny] of [
        [`cat $HOME/${opens}`, ssh],
        [`cat "$HOME/${opens}"`, ssh],
        ["cd ~ && tar -cf - .ssh | tar -xOf -", native("Read", "~/.ssh/**", "deny", { source: "config" })],
      ] as const) {
        yield* replace(s, () => false, [])
        for (const mode of ["default", "bypass"] as const) {
          const row: Row = { command, opens, expect: ["refused", "refused"] }
          const outcome = yield* under(s, "bash", row, [deny], mode, `home-${(yield* s.requests).length}`)
          if (outcome !== "refused") seen.push([command, mode, outcome])
        }
      }
      expect(seen).toEqual([])
    }).pipe(Effect.scoped),
  )
})

// permissions-3a-p2, the coordinator's decision of 16 Dec after review round 21 and its note after the gate on 207173b9
// (class 4). Text cannot see another spelling of a place, so every fragment of a command that names something that exists
// is also looked up on the disk, from the working folder and each folder the command can run in, and its real place
// (links and junctions followed, 8.3 names long, Windows' trailing dots and spaces dropped) meets the denies; and a
// wildcard word meets a relative legacy deny read from the session folder. Each row is refused in default and in bypass,
// and its control runs in bypass under the same deny. `repo/lnk` leads to `repo/plain` and `repo/dlnk` to `repo/deep`
// (junctions on Windows).
//
// Mutations, each failing the rows named: no real-place probes (8.3, trailing dots, links under a folder deny, the
// absolute value glued to an option); links not followed and no long names (the link rows and the glued absolute row);
// only the working folder looked up (`cd plain && perl -pe 1 ./SECRET~1.TXT`); a relative fragment looked up only whole
// (`$PWD\plain\SECRET~1.TXT`); no value glued inside an option's letters (`xargs -aplain/SECRET~1.TXT`); no absolute
// value at the end of an option's letters (the glued absolute row); the refusal naming the real place, not the fragment
// (`tar -chf - lnk`); a wildcard word read from the root for a relative legacy deny, or glob probes meeting only native
// rules (the relative legacy rows). Run on the head before this round (207173b9) on Windows, every row failed but the
// links under a file deny and the globs under a native folder deny, which the text match already refused and stay as pins.
describe("permissions-3a-p2: fragments that exist are also matched by real path (round 21)", () => {
  const links = { "repo/lnk": "repo/plain", "repo/dlnk": "repo/deep" }
  const check = (
    s: Runner,
    shell: string,
    deny: ReturnType<typeof rule>,
    commands: readonly string[],
    control: string,
    opens = "repo/plain/s.txt",
    other = "repo/other.txt",
  ) =>
    Effect.gen(function* () {
      const failures: unknown[] = []
      for (const [index, command] of commands.entries()) {
        const row: Row = { command, opens, expect: ["refused", "refused"] }
        for (const mode of ["default", "bypass"] as const) {
          const id = `${mode}-${index}`
          const outcome = yield* under(s, shell, row, [deny], mode, id)
          if (outcome !== "refused") failures.push([command, mode, outcome])
          if (command.startsWith("tar ")) {
            const reason = `the command names "lnk", which the Read deny rule "${deny.resource}" covers`
            const text = resultOf((yield* s.requests).at(-1), id)
            if (!text?.includes(JSON.stringify(reason).slice(1, -1))) failures.push([command, mode, text])
          }
        }
      }
      const row: Row = { command: control, opens: other, expect: ["ran", "ran"] }
      expect(yield* under(s, shell, row, [deny], "bypass", "control")).toBe("ran")
      expect(failures).toEqual([])
    })

  for (const shell of ["bash", ...(windows ? ["powershell"] : []), "pwsh"]) {
    const host = shell !== "pwsh" || pwshHost
    const live = host ? it.live : it.live.skip
    const win = host && windows ? it.live : it.live.skip
    const bash = shell === "bash"
    const read = bash ? "perl -pe 1" : "Get-Content"
    win(`${shell} 8.3 names`, () =>
      Effect.gen(function* () {
        const s = yield* lifting(shell, links)
        const dir = path.join(s.root, "repo/plain")
        const short = shortName(dir, "secret-token.txt")
        if (!short) return console.log("This volume gave secret-token.txt no 8.3 name")
        yield* check(
          s, shell, rule("Read", slashed(path.join(dir, "secret-token.txt")), "deny"),
          bash
            ? [`perl -pe 1 plain/${short}`, `cd plain && perl -pe 1 ./${short}`, `xargs -aplain/${short} echo`]
            : [`Get-Content @('plain/${short}';'other.txt')`, `[IO.File]::ReadAllText("$PWD\\plain\\${short}")`],
          `${read} other.txt`, "repo/plain/secret-token.txt",
        )
      }),
    )
    if (!bash)
      win(`${shell} trailing dots and spaces`, () =>
        Effect.gen(function* () {
          const s = yield* lifting(shell, links)
          yield* check(s, shell, rule("Read", slashed(path.join(s.root, "repo/plain/s.txt")), "deny"), [
            "Get-Content @('plain/s.txt.';'other.txt')",
            "[IO.File]::ReadAllText('plain\\s.txt...')",
            '[IO.File]::ReadAllText("$PWD\\plain\\s.txt.")',
            "[IO.File]::ReadAllText('plain\\s.txt. ')",
          ], "Get-Content other.txt")
        }),
      )
    for (const kind of ["legacy folder", "native folder", "file"]) {
      live(`${shell} links under a ${kind} deny`, () =>
        Effect.gen(function* () {
          const s = yield* lifting(shell, links)
          const folder = path.join(s.root, "repo/plain")
          const deny = kind === "native folder"
            ? native("Read", rooted(folder) + "/**", "deny", { source: "config" })
            : rule("Read", slashed(folder) + (kind === "file" ? "/s.txt" : "/**"), "deny")
          yield* check(s, shell, deny, [
            bash ? "perl -pe 1 lnk/s.txt" : windows ? "[IO.File]::ReadAllText('lnk\\s.txt')" : "Get-Content lnk/s.txt",
            ...(kind !== "file" && bash ? ["tar -chf - lnk | tar -xOf -"] : []),
            ...(kind !== "file" && !bash && windows ? ["Get-ChildItem 'plain.' | Get-Content"] : []),
          ], `${read} dlnk/other.txt`, "repo/plain/s.txt", "repo/deep/other.txt")
        }),
      )
    }
    for (const kind of ["relative legacy folder", "native folder", "relative legacy file"]) {
      live(`${shell} globs under a ${kind} deny`, () =>
        Effect.gen(function* () {
          const s = yield* lifting(shell)
          const deny = kind === "native folder"
            ? native("Read", rooted(path.join(s.root, "repo/plain")) + "/**", "deny", { source: "config" })
            : rule("Read", kind.endsWith("file") ? "plain/s.txt" : "plain/**", "deny")
          yield* check(s, shell, deny, kind.endsWith("file")
            ? ["cat plain/*"]
            : ["cat p*/s.txt", "cat */s.txt", "cat pl*/s.txt", "cat pl?in/s.txt", "cat ?lain/s.txt", "cat p*/*"],
          "cat d*/other.txt", "repo/plain/s.txt", "repo/deep/other.txt")
        }),
      )
    }
  }

  // An absolute value glued to an option's letters, through a link outside the repository that text cannot see; Git Bash
  // spells the drive as `/c`.
  it.live("bash an absolute value glued to an option, through a link outside the repository", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash", { ...links, elsewhere: "repo/plain" })
      const root = slashed(s.root)
      const spelled = windows ? `/${root[0]!.toLowerCase()}${root.slice(2)}` : root
      yield* check(
        s, "bash", rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny"),
        [`xargs -a${spelled}/elsewhere/s.txt echo`], "perl -pe 1 dlnk/other.txt", "repo/plain/s.txt", "repo/deep/other.txt",
      )
    }),
  )

  // Test gate on c05073de. A value glued to an option is looked up from every folder input Orbit cannot place can reach,
  // here `deep`, which the loop changes to only after the option's command (no command's own folders hold it), where
  // `lnk2` leads to `plain`. Mutation: those folders left out of the lookups (the row asks in default and runs in bypass).
  it.live("bash a glued value from a folder only a loop changes to", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash", { ...links, "repo/deep/lnk2": "repo/plain" })
      yield* check(
        s, "bash", rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny"),
        ["for x in 1 2; do xargs -alnk2/s.txt echo; cd deep; done"], "perl -pe 1 dlnk/other.txt", "repo/plain/s.txt",
        "repo/deep/other.txt",
      )
    }),
  )

  const posix = windows ? it.live.skip : it.live
  posix("bash link into the isolated home's .ssh folder", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash")
      const home = process.env.ORBIT_TEST_ROOT
      if (!home || process.env.HOME !== home) throw new Error("Expected the isolated home from script/test.ts")
      const name = `id_rsa-${crypto.randomUUID()}`
      const opens = `.ssh/${name}`
      const file = Bun.file(path.join(home, opens))
      yield* Effect.acquireRelease(
        Effect.promise(() => Bun.write(file, token(opens) + "\n")),
        () => Effect.promise(() => file.delete()),
      )
      yield* Effect.promise(() => fs.symlink(path.join(home, ".ssh"), path.join(s.root, "repo/lnk")))
      yield* check(s, "bash", rule("Read", "~/.ssh/**", "deny"), [`perl -pe 1 lnk/${name}`], "perl -pe 1 other.txt", opens)
    }).pipe(Effect.scoped),
  )
})

// What each call became, in each mode, with `rules` in place of the built-in allow of every tool.
const outcomes = (
  s: Runner,
  shell: string,
  rules: ReadonlyArray<ReturnType<typeof rule>>,
  rows: ReadonlyArray<{ command: (mode: string) => string; opens: (mode: string) => string; writes?: true }>,
  modes: ReadonlyArray<"default" | "bypass">,
  // Call IDs are unique in a session, since a result is found by its call's ID.
  label: string,
) =>
  Effect.gen(function* () {
    const seen: unknown[] = []
    for (const [index, item] of rows.entries())
      for (const mode of modes) {
        const row: Row = { command: item.command(mode), opens: item.opens(mode), writes: item.writes, expect: ["ran", "ran"] }
        seen.push([row.command, mode, yield* under(s, shell, row, rules, mode, `${label}-${mode}-${index}`)])
      }
    return seen
  })
const fixed = (command: string, opens = "repo/plain/s.txt") => ({ command: () => command, opens: () => opens })
const expected = (rows: ReadonlyArray<{ command: (mode: string) => string }>, modes: readonly string[], outcome: string) =>
  rows.flatMap((item) => modes.map((mode) => [item.command(mode), mode, outcome]))
const both = ["default", "bypass"] as const

// permissions-3a-p2, the coordinator's decision of 17 Dec after review round 22 (class 4): links resolve on every path,
// and the budget never opens the floor. A wildcard fragment is expanded on the disk from each folder the command can run
// in, and each match that may be a link is followed to its real place; a place that is not there yet is the real place
// of its nearest folder that is, with the rest appended; a word of one part costs a lookup only when a listing names it;
// and past the budget a Read or Edit deny with a place refuses the command in every mode. `repo/lnk` leads to
// `repo/plain` and `repo/dlnk` to `repo/deep` (junctions on Windows, symlinks elsewhere).
//
// Mutations, each failing the rows named: no wildcard expansion (`expand` returns nothing: every glob row runs in bypass);
// a place that is not there yet dropped (`placeOf` without its walk up: the `lnk/n` write rows run); past the budget
// unplaced again (no `crowded` probes: the padded row runs in bypass); every word of one part charged as before (the long
// `echo` asks). Run on the head before this round (91efc2c6) on Windows, the glob rows, the `lnk` write rows and the padded
// row ran in bypass, and the long `echo` asked. Removing the narrower-pattern advice fails "bash past the budget".
describe("permissions-3a-p2: links resolve on every path, and the budget never opens the floor (round 22)", () => {
  const links = { "repo/lnk": "repo/plain", "repo/dlnk": "repo/deep" }
  for (const shell of ["bash", ...(windows ? ["powershell"] : []), "pwsh"]) {
    const host = shell !== "pwsh" || pwshHost
    const live = host ? it.live : it.live.skip
    const bash = shell === "bash"

    live(`${shell} a wildcard through a link or junction into a denied folder`, () =>
      Effect.gen(function* () {
        const s = yield* lifting(shell, links)
        const deny = rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")
        const rows = (
          bash
            ? ["perl -pe 1 lnk/*", "perl -pe 1 l*/s.txt", "perl -pe 1 l?k/s.txt", "perl -pe 1 [l]nk/s.txt", "perl -pe 1 l*/*", "perl -pe 1 ./l*/s.txt"]
            : ["Get-Content l*/s.txt", "Get-Content l?k/s.txt", "Get-Content [l]nk/s.txt", "Get-Content lnk/s*"]
        ).map((command) => fixed(command))
        expect(yield* outcomes(s, shell, [deny], rows, both, "glob")).toEqual(expected(rows, both, "refused"))
        const control = [fixed(bash ? "perl -pe 1 d*/other.txt" : "Get-Content d*/other.txt", "repo/deep/other.txt")]
        expect(yield* outcomes(s, shell, [deny], control, ["bypass"], "control")).toEqual(expected(control, ["bypass"], "ran"))
      }),
    )

    live(`${shell} a new file written through a link into an Edit-denied folder`, () =>
      Effect.gen(function* () {
        const s = yield* lifting(shell, links)
        const deny = rule("Edit", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")
        const sep = windows ? "\\" : "/"
        const writes = (into: string, name: string) => ({
          command: (mode: string) =>
            bash
              ? `perl -e 'open(F, ">", "${into}/${name}-${mode}.txt"); print F "x"'`
              : `[IO.File]::WriteAllText("$PWD${sep}${into}${sep}${name}-${mode}.txt","x")`,
          opens: (mode: string) => `repo/${into === "dlnk" ? "deep" : "plain"}/${name}-${mode}.txt`,
          writes: true as const,
        })
        const rows = [
          writes("lnk", "n0"),
          writes("plain", "n2"),
          ...(bash
            ? [
                {
                  command: (mode: string) => `${windows ? "python" : "python3"} -c "open('lnk/n1-${mode}.txt','w').write('x')"`,
                  opens: (mode: string) => `repo/plain/n1-${mode}.txt`,
                  writes: true as const,
                },
              ]
            : []),
        ]
        expect(yield* outcomes(s, shell, [deny], rows, both, "write")).toEqual(expected(rows, both, "refused"))
        const control = [writes("dlnk", "w0")]
        expect(yield* outcomes(s, shell, [deny], control, ["bypass"], "control")).toEqual(expected(control, ["bypass"], "ran"))
      }),
    )
  }

  // Each distinct missing first part costs a check, so the link spelling after the padding is never looked
  // up. Under a Read deny the command is refused in default and in bypass, with the message that says why; with no deny
  // it is unplaced, so the prefix allows are set aside and it asks, and bypass lifts it.
  it.live("bash past the budget: refused under a deny, unplaced with none", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash", links)
      const deny = rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")
      const prefixes = [rule("Bash", "echo *", "allow"), rule("Bash", "perl *", "allow")]
      const padding = Array.from({ length: 1100 }, (_, index) => `q${index}/a`).join(" ")
      const padded = [fixed(`echo ${padding}; perl -pe 1 lnk/s.txt`)]
      // With no deny first, since the rules of one runner accumulate.
      expect(yield* outcomes(s, "bash", prefixes, padded, both, "unplaced")).toEqual([
        [padded[0]!.command(), "default", "asked"],
        [padded[0]!.command(), "bypass", "ran"],
      ])
      expect(yield* outcomes(s, "bash", [deny], padded, both, "padded")).toEqual(expected(padded, both, "refused"))
      const reason = "the command names more paths than Orbit can check against the Read deny rule"
      const result = resultOf((yield* s.requests).at(-1), "padded-bypass-0")
      expect(result).toContain(reason)
      expect(result).toContain("or use a narrower pattern")
    }),
  )

  // A long message of ordinary words (1,100 distinct ones, none of them a name in the folder) costs no lookup, so it stays
  // placed and keeps its prefix allows under a deny. It is kept under the parser's 10,000-character limit
  // (`ShellParse.MAX_LENGTH`), past which input is unplaced in any case.
  it.live("bash a long message of ordinary words keeps its prefix allows", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash", links)
      const words = Array.from({ length: 1100 }, (_, index) => `w${index}`).join(" ")
      const message = [fixed(`echo '${words}' > /dev/null; perl -pe 1 other.txt`, "repo/other.txt")]
      const rules = [
        rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny"),
        rule("Bash", "echo *", "allow"),
        rule("Bash", "perl *", "allow"),
      ]
      expect(yield* outcomes(s, "bash", rules, message, ["default"], "message")).toEqual(expected(message, ["default"], "ran"))
    }),
  )
})

// Round 23 mutations (class 4). Enabling comments or negation fails the literal # or ! rows. Joining the tail
// after de* loses the physical climb in both shells. Charging separators up front refuses the Git dry run in
// both modes. Free listing comparisons let the wildcard commands run in bypass under the Read deny.
describe("permissions-3a-p2: expansion walks the disk one part at a time (round 23)", () => {
  for (const shell of ["bash", ...(windows ? ["powershell"] : []), "pwsh"]) {
    const live = shell === "pwsh" && !pwshHost ? it.live.skip : it.live
    const bash = shell === "bash"
    const read = bash ? "perl -pe 1" : "Get-Content"

    live(`${shell} literal # and ! at the start of a wildcard`, () =>
      Effect.gen(function* () {
        const s = yield* lifting(shell, { "repo/#hl": "repo/plain", "repo/!bl": "repo/plain" })
        const deny = rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")
        const rows = ["#*", "!*"].map((part) => fixed(`${read} ./${part}/s.txt`))
        expect(yield* outcomes(s, shell, [deny], rows, both, "literal")).toEqual(expected(rows, both, "refused"))
        const control = [fixed(`${read} d*/other.txt`, "repo/deep/other.txt")]
        expect(yield* outcomes(s, shell, [deny], control, ["bypass"], "control")).toEqual(expected(control, ["bypass"], "ran"))
      }),
    )

    live(`${shell} climbs after a link with and without a wildcard`, () =>
      Effect.gen(function* () {
        const s = yield* lifting(shell, { "repo/deep/jl": "repo/plain/sub" })
        const deny = rule("Read", slashed(path.join(s.root, "repo/plain")) + "/**", "deny")
        // Without a deny, Git Bash reads plain/s.txt and Windows PowerShell 5.1 reads deep/s.txt for
        // both spellings. A deny of either reading takes precedence.
        const rows = ["de*", "deep"].map((part) =>
          fixed(`${read} ${part}/jl/../s.txt`, bash ? "repo/plain/s.txt" : "repo/deep/s.txt"),
        )
        expect(yield* outcomes(s, shell, [], rows, ["bypass"], "open")).toEqual(expected(rows, ["bypass"], "ran"))
        expect(yield* outcomes(s, shell, [deny], rows, both, "climb")).toEqual(expected(rows, both, "refused"))
      }),
    )
  }

  it.live("bash git add --dry-run keeps its prefix allow for 120 files", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash")
      // All 120 files exist. Git prints the names it would stage, while the shorter suffixes have no such folders.
      const files = Array.from({ length: 120 }, (_, i) => `src/feature/module/f${i}.ts`)
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(s.repo, "src/feature/module"), { recursive: true })
        await Promise.all(files.map((file) => fs.writeFile(path.join(s.repo, file), "export {}\n")))
      })
      const rules = [rule("Read", ".env", "deny"), rule("Bash", "git *", "allow")]
      const row: Row = {
        command: `git add --dry-run ${files.join(" ")}`,
        opens: "repo/" + files[0],
        marker: "add 'src/feature/module/f0.ts'",
        expect: ["ran", "ran"],
      }
      const seen = yield* Effect.forEach(both, (mode) => under(s, "bash", row, rules, mode, `add-${mode}`))
      expect(seen).toEqual([...row.expect])
    }),
  )

  it.live("bash wildcard comparisons past the budget refuse the command under a Read deny", () =>
    Effect.gen(function* () {
      const s = yield* lifting("bash")
      yield* Effect.promise(() => fillListing(s.repo))
      const rows = [fixed(`${misses}; cat other.txt`, "repo/other.txt"), fixed("echo zz*q0; cat other.txt", "repo/other.txt")]
      const rules = [rule("Read", ".env", "deny")]
      expect(yield* outcomes(s, "bash", rules, rows, both, "list")).toEqual(expected(rows, both, "refused"))
      expect(resultOf((yield* s.requests).at(-1), "list-bypass-1")).toContain("more paths than Orbit can check")
    }),
  )
})

// Round 24 (classes 4, 6 and 13). Dropping the trusted share loses the prefix column's folder question.
// Dropping the untrusted refusal loses file.spelling in all three columns. A shell-only refusal in bypass
// or under * * allow disagrees with Read. Refusing a whole listing fails the cat other.txt control.
describe("permissions-3a-p2: a link to a loopback share (round 24)", () => {
  const liveWindows = windows ? it.live : it.live.skip
  const linked = (shell: string, trusted = true) =>
    Effect.gen(function* () {
      const s = yield* runner({
        user: { shell },
        files: { ...tokenFiles(["repo/other.txt"]), "repo/plain/s.txt": `${token("repo/plain/s.txt")}\r\n` },
        replace: [WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: trusted }))],
        allowBypass: true,
      })
      const root = yield* Effect.promise(() => fs.realpath(s.root))
      expect(root).toMatch(/^[A-Za-z]:\\/)
      const plain = path.join(root, "repo/plain")
      const target = `\\\\localhost\\${root[0]}$${plain.slice(2)}`
      yield* Effect.promise(async () => {
        // Check that the drive is shared locally. Opening the share itself can require a different account.
        const net = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "net.exe")
        const shares = await runProgram([net, "share"], { deadline: CORE_STALL_LIMIT })
        expect(shares.success).toBe(true)
        expect(shares.stdout.toString().toUpperCase().split(/\s+/)).toContain(`${root[0]!.toUpperCase()}$`)
        await fs.symlink(target, path.join(s.repo, "lnk"), "dir")
      })
      return { s, target, deny: rule("Read", slashed(plain) + "/**", "deny") }
    })

  for (const shell of ["bash", "powershell", "pwsh"]) {
    const live = shell === "pwsh" && !pwshHost ? it.live.skip : liveWindows
    const head = shell === "bash" ? "cat" : "Get-Content"
    for (const trusted of [false, true])
      for (const column of ["prefix", "bypass", "tool"] as const)
        live(`${shell} wildcard and literal share links (${trusted ? "trusted" : "untrusted"}, ${column})`, () =>
          Effect.gen(function* () {
            const site = yield* linked(shell, trusted)
            const s = site.s
            const rules = {
              prefix: [rule("Bash", `${head} *`, "allow"), site.deny],
              bypass: [site.deny],
              tool: [rule("*", "*", "allow"), site.deny],
            }
            const trust = yield* s.inLocation(ProjectTrust.Service.use(Effect.succeed))
            yield* replace(s, notEvery, rules[column])
            if (column === "bypass")
              yield* s.inLocation(
                PermissionMode.Service.use((modes) =>
                  modes.select({ sessionID: s.sessionID, mode: "bypass", source: "api", allowBypass: true }),
                ),
              )
            const marker = token("repo/plain/s.txt")
            const questions: Permission.Request[] = []
            const control = trusted && column !== "prefix"
              ? (yield* step(s, [read("control", "lnk/s.txt", marker)], undefined, questions)).control
              : undefined
            const words = ["l*/s.txt", "l?k/s.txt", "lnk/s.txt"]
            const seen = []
            for (const [index, word] of words.entries()) {
              // Session.prompt requires trust. Revoke it while the model holds the call, before the tool sees it.
              if (!trusted) {
                yield* trust.grant({ persist: false, via: "test" })
                const gate = yield* s.llm.gate()
                yield* gate.started.pipe(Effect.andThen(trust.revoke()), Effect.andThen(gate.release), Effect.forkScoped)
              }
              const id = `share-${index}`
              const row: Row = { command: `${head} ${word}`, opens: "repo/plain/s.txt", expect: ["ran", "ran"] }
              const outcome = (yield* step(s, [callFor(s, shell, row, id)], undefined, questions))[id]
              expect(yield* trust.trusted()).toBe(trusted)
              // Reject ends the prompt without a second model request. Read the stored tool result in that case too.
              const messages = yield* s.sessions.messages({ sessionID: s.sessionID, type: "assistant" })
              const state = messages.flatMap((message) => message.type === "assistant" ? message.content : [])
                .find((part) => part.type === "tool" && part.id === id)
              seen.push([word, outcome, state?.type === "tool" ? state.state : undefined])
            }
            if (!trusted) {
              expect(questions).toEqual([])
              expect(seen.map(([word, , state]) => [word, state])).toMatchObject(
                words.map((word) => [word, { status: "error", error: { type: "file.spelling", message: FileAccess.shareFailure(word).message } }]),
              )
              return
            }
            if (column === "prefix") {
              expect(questions).toMatchObject(words.map((_, index) => ({
                action: "external_directory", resources: [slashed(site.target) + "/*"], source: { id: `share-${index}` },
              })))
              expect(seen).toMatchObject(words.map((word) => [word, "asked", { status: "error" }]))
              expect(JSON.stringify(seen)).not.toContain(marker)
              return
            }
            expect(questions).toEqual([])
            expect(control).toMatch(/^(ran|other: .*"type":"tool.execution")/)
            expect(seen.map(([word, outcome]) => [word, outcome])).toEqual(words.map((word) => [word, control]))
          }),
        )
  }

  liveWindows("bash runs cat other.txt in bypass beside the link", () =>
    Effect.gen(function* () {
      const site = yield* linked("bash")
      const row: Row = { command: "cat other.txt", opens: "repo/other.txt", expect: ["ran", "ran"] }
      expect(yield* under(site.s, "bash", row, [site.deny], "bypass", "control")).toBe("ran")
    }),
  )
})
