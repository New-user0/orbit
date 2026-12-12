import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { stallLimit } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { replace, step, token, tokenFiles, type Call } from "../lib/path-rules"
import { rule, runner, slashed, type Runner } from "../lib/permission-runner"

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
// Each table starts a server and runs a shell for every row: the slowest, the bash folder-change table, took 46.97 s on a
// loaded Windows machine (12 Dec, with the round-5 rows).
setDefaultTimeout(stallLimit(46.97))

const windows = process.platform === "win32"
// The PowerShell host the shell tool starts: Windows PowerShell on Windows, pwsh elsewhere where it is installed.
const powershell = windows ? "powershell" : Bun.which("pwsh") ? "pwsh" : undefined

type Outcome = "ran" | "asked" | "refused"

interface Row {
  readonly command: string
  /** The file the shell really reads or writes, relative to the root. */
  readonly opens: string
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
  // The controls: a real folder, so both placements are the repository's own file.
  { command: "cat plain/../secret.txt", opens: "repo/secret.txt", expect: ["ran", "ran"] },
  { command: "cd -P plain/.. && cat secret.txt", opens: "repo/secret.txt", expect: ["ran", "ran"] },
]

const POWERSHELL: ReadonlyArray<Row> = [
  // PowerShell applies `..` to the name and reads `repo/secret.txt`; the system's placement leads out.
  { command: "Get-Content olnk/../secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  { command: "Set-Location olnk/..; Get-Content secret.txt", opens: "repo/secret.txt", expect: ["asked", "refused"] },
  { command: "Get-Content plain/../secret.txt", opens: "repo/secret.txt", expect: ["ran", "ran"] },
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
const FOLDER_BASH: ReadonlyArray<Row> = [
  { command: "cat s.txt", opens: "repo/s.txt", expect: ["ran", "ran"] },
  { command: "cd plain && bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "cd plain; sh -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "pushd plain && bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "builtin cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "command cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: 'cd "$X"; cat s.txt', opens: "repo/s.txt", expect: ["asked", "asked"] },
  { command: 'cd "$(echo plain)"; cat s.txt', opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  { command: "eval cd plain; cat s.txt", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  // Its words are still placed from every folder it may be in, so the deny meets them before anything asks.
  { command: 'bash -c "$(echo cat plain/s.txt)"', opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: 'bash -c "$S"', opens: "repo/s.txt", expect: ["asked", "asked"] },
  // The reviewer's round-5 commands (the coordinator's decision of 12 Dec after review round 5: only straight-line code
  // is placed, and everything else asks, with nothing but a deny deciding it). A word before a folder change in a loop
  // body runs from the new folder on the next pass; `-execdir` runs in each match's folder; `command bash -c`, `trap`,
  // `eval` and a script on standard input hand code on unread. Where Orbit still places a word of that code (from where
  // the code starts), the deny meets it; elsewhere the command asks. Mutations: `enclosed` never set (the loop rows run
  // under both rule sets); `UNREAD` without `eval` and `trap` (those rows run under the agent's own rules); `runs` not
  // looking through `command` (the `command bash -c` rows run under the agent's own rules).
  { command: "for i in 1 2; do cat s.txt; cd plain; done", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  { command: "for i in 1 2; do bash -c 'cat s.txt'; cd plain; done", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  { command: "find . -name s.txt -execdir cat s.txt \\;", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  { command: "command bash -c 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "cd plain && command bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "trap 'cat plain/s.txt' EXIT", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "eval 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["asked", "refused"] },
  { command: "bash <<< 'cat plain/s.txt'", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  { command: "echo 'cat plain/s.txt' | bash", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  // The straight-line controls: a loop that changes no folder runs every word from where it starts, and is placed.
  { command: "cd plain; for i in 1 2; do cat s.txt; done", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "for i in 1 2; do cat s.txt; done", opens: "repo/s.txt", expect: ["ran", "ran"] },
]

const FOLDER_POWERSHELL = (host: string): ReadonlyArray<Row> => [
  { command: "Get-Content s.txt", opens: "repo/s.txt", expect: ["ran", "ran"] },
  { command: `Set-Location plain; ${host} -Command 'Get-Content s.txt'`, opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "Set-Location plain; bash -c 'cat s.txt'", opens: "repo/plain/s.txt", expect: ["ran", "refused"] },
  { command: "Set-Location (Join-Path . plain); Get-Content s.txt", opens: "repo/plain/s.txt", expect: ["asked", "asked"] },
  // The reviewer's round-5 loops: a block may run after a location change, so input with both asks. The control changes
  // location with no block.
  {
    command: "foreach ($i in 1,2) { Get-Content s.txt; Set-Location plain }",
    opens: "repo/plain/s.txt",
    expect: ["asked", "asked"],
  },
  {
    command: "1..2 | ForEach-Object { Get-Content s.txt; Set-Location plain }",
    opens: "repo/plain/s.txt",
    expect: ["asked", "asked"],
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
  ...(row.writes ? { wrote: path.join(s.root, row.opens) } : { marker: token(row.opens) }),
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
