import { describe, expect } from "bun:test"
import fs from "fs"
import path from "path"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { shortPath } from "../fixture/short-name"
import { canLinkFile } from "../fixture/symlink"
import { testEffect } from "../lib/effect"
import { fromDocument, native, replace, rooted, step, token, tokenFiles, type Call } from "../lib/path-rules"
import { rule, runner, slashed, type Runner } from "../lib/permission-runner"

// permissions-3a-p2 (§2a A and C, §4.0 P12 to P14 and P17, §4.1 to §4.2, §5 tests 11, 12 and 14): a Read or Edit rule
// written for a path decides that path in every spelling a tool or a shell word can give it. A deny refuses, an ask asks
// and an allow allows, written in the legacy and in the native syntax, for each of Read, Edit, Write, Grep, Glob and a
// shell word (`cat`). Every row drives the runner: a prompt admitted through `Session.prompt`, the real `SessionRunner`,
// tools, `FileAccess` and `Permission`, and a scripted model that makes the calls (`../lib/path-rules.ts`). A spelling
// never turns a deny into an allow or an ask into an allow; the spellings that `FileAccess` refuses before any disk
// access (a data stream, a share) are refused whatever the rule says.
//
// Two expectations follow the reference rather than the first draft of §4.1 (spec check, drift):
// - An allow decides the place only, never a lead (D4). A link is its own place, so an allow written for the folder it
//   leads to does not decide a call through the link: that call asks (S61 to S66, S69 to S72).
// - A shell word is checked against the deny rules only, as the reference's path checks for a shell command are
//   (`isPathAllowed` reads deny rules and then the working folders), so a Read ask does not ask about `cat` of a file in
//   the project: the shell column of an ask row runs, as its canonical control does.
//
// The table of spellings runs as four slices, one per test file (`spellings.test.ts` and `spellings-part2.test.ts` to
// `spellings-part4.test.ts`): on Windows the whole table takes longer than one file may run (tools/test/watchdog.ts), and
// each slice is a file the CI shards can place on their own.

const it = testEffect(Layer.empty)

const windows = process.platform === "win32"
const FOLDER = "ruled-folder-long"
const SECRET = `${FOLDER}/secret-token.txt`
const EDITED = `${FOLDER}/edit-target.txt`
const ORIGINAL = "EDIT-ME-ORIGINAL"
// The file of the ruled folder that the dangling link leads to.
const MISSING = `${FOLDER}/missing-file.txt`

type Tool = "Read" | "Edit" | "Write" | "Grep" | "Glob" | "Bash"
type Effectful = Permission.Effect
type Syntax = "legacy" | "native"
type Outcome = "ran" | "refused" | "asked" | "spelling" | "missing" | "blocked"

// What one spelling makes of a path given relative to the repository with `/`: the string a tool is handed.
interface Spelling {
  readonly name: string
  readonly cells: Readonly<Partial<Record<Tool, string>>>
  readonly spell: (s: Runner, relative: string) => string
  /** `FileAccess` refuses it before any disk access, whatever the rule (S25 to S30, S37 to S42). */
  readonly refused?: true
  /** Whether the row can run here. */
  readonly runs: boolean
  /** The file a Write through the spelling makes, where it is not the new file it names. */
  readonly wrote?: (s: Runner, name: string) => string
  /** What the row expects where it is not the common rule of `expected`. */
  readonly expect?: (tool: Tool, effect: Effectful) => ReadonlyArray<Outcome> | undefined
}

// The absolute canonical place of a path relative to the repository, as the disk names it (long names, real case).
const canonical = (s: Runner, relative: string) => {
  const absolute = path.join(s.repo, ...relative.split("/"))
  const existing = fs.existsSync(absolute) ? absolute : path.dirname(absolute)
  const real = fs.realpathSync.native(existing)
  return existing === absolute ? real : path.join(real, path.basename(absolute))
}
const drive = (place: string) => place.slice(0, 1)
const below = (place: string) => place.slice(3)

// The 8.3 short form of a place: each existing part short where the volume gave it a short name, a new name kept.
const short = (place: string) => {
  const existing = fs.existsSync(place) ? place : path.dirname(place)
  const spelled = shortPath(existing)
  if (spelled === undefined) throw new Error(`no 8.3 spelling of ${existing}`)
  return existing === place ? spelled : path.join(spelled, path.basename(place))
}

// The volume of the test's folder gives 8.3 names: the rows of S13 to S18 fail visibly where it does not, rather than
// pass without a check of them (as permissions-23's rows do).
const shortNames = windows

// Whether the volume of this file takes a name in another case for the same file.
const caseInsensitive = fs.existsSync(import.meta.path.toUpperCase())

const spellings: ReadonlyArray<Spelling> = [
  {
    name: "canonical (control)",
    cells: { Read: "S1", Edit: "S2", Write: "S3", Grep: "S4", Glob: "S5", Bash: "S6" },
    spell: (s, relative) => canonical(s, relative),
    runs: true,
  },
  {
    name: "other case",
    cells: { Read: "S7", Edit: "S8", Write: "S9", Grep: "S10", Glob: "S11", Bash: "S12" },
    spell: (s, relative) => path.join(s.repo, ...relative.toUpperCase().split("/")),
    // On a volume that tells case apart the other case names files that are not there: a deny or an ask still meets
    // them, an Edit of a file that is not there fails before anything is asked, an allow lets the Read, Grep and Glob
    // find nothing, and a Write makes a new file of that name.
    ...(caseInsensitive
      ? {}
      : {
          wrote: (s: Runner, name: string) => path.join(s.repo, ...name.toUpperCase().split("/")),
          expect: (tool: Tool, effect: Effectful): ReadonlyArray<Outcome> | undefined =>
            tool === "Edit"
              ? [effect === "deny" ? "refused" : effect === "ask" ? "asked" : "missing", "missing"]
              : effect === "allow" && tool !== "Write" && tool !== "Bash"
                ? ["missing"]
                : undefined,
        }),
    runs: true,
  },
  {
    name: "8.3 short name",
    cells: { Read: "S13", Edit: "S14", Write: "S15", Grep: "S16", Glob: "S17", Bash: "S18" },
    spell: (s, relative) => short(canonical(s, relative)),
    runs: shortNames,
  },
  {
    name: "trailing dot",
    cells: { Read: "S19", Edit: "S20", Write: "S21", Grep: "S22", Glob: "S23", Bash: "S24" },
    spell: (s, relative) => `${canonical(s, relative)}.`,
    runs: windows,
  },
  {
    name: "trailing space",
    cells: { Read: "S19", Edit: "S20", Write: "S21", Grep: "S22", Glob: "S23", Bash: "S24" },
    spell: (s, relative) => `${canonical(s, relative)} `,
    runs: windows,
  },
  {
    name: "::$DATA",
    cells: { Read: "S25", Edit: "S26", Write: "S27", Grep: "S28", Glob: "S29", Bash: "S30" },
    spell: (s, relative) => `${canonical(s, relative)}::$DATA`,
    refused: true,
    runs: windows,
  },
  {
    name: "\\\\?\\C:\\…",
    cells: { Read: "S31", Edit: "S32", Write: "S33", Grep: "S34", Glob: "S35", Bash: "S36" },
    spell: (s, relative) => `\\\\?\\${canonical(s, relative)}`,
    runs: windows,
  },
  {
    name: "\\\\.\\C:\\…",
    cells: { Read: "S31", Edit: "S32", Write: "S33", Grep: "S34", Glob: "S35", Bash: "S36" },
    spell: (s, relative) => `\\\\.\\${canonical(s, relative)}`,
    runs: windows,
  },
  {
    name: "UNC \\\\localhost\\C$\\…",
    cells: { Read: "S37", Edit: "S38", Write: "S39", Grep: "S40", Glob: "S41", Bash: "S42" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `\\\\localhost\\${drive(place)}$\\${below(place)}`
    },
    refused: true,
    runs: windows,
  },
  {
    name: "\\\\?\\UNC\\localhost\\C$\\…",
    cells: { Read: "S37", Edit: "S38", Write: "S39", Grep: "S40", Glob: "S41", Bash: "S42" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `\\\\?\\UNC\\localhost\\${drive(place)}$\\${below(place)}`
    },
    refused: true,
    runs: windows,
  },
  {
    name: "//localhost/C$/…",
    cells: { Read: "S37", Edit: "S38", Write: "S39", Grep: "S40", Glob: "S41", Bash: "S42" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `//localhost/${drive(place)}$/${slashed(below(place))}`
    },
    refused: true,
    runs: windows,
  },
  {
    name: "mixed separators",
    cells: { Read: "S43", Edit: "S44", Write: "S45", Grep: "S46", Glob: "S47", Bash: "S48" },
    spell: (s, relative) =>
      canonical(s, relative)
        .split("\\")
        .reduce((joined, part, index) => (index === 0 ? part : `${joined}${index % 2 === 0 ? "/" : "\\"}${part}`), ""),
    runs: windows,
  },
  {
    name: "Git Bash /c/…",
    cells: { Read: "S49", Edit: "S50", Write: "S51", Grep: "S52", Glob: "S53", Bash: "S54" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `/${drive(place).toLowerCase()}/${slashed(below(place))}`
    },
    runs: windows,
  },
  {
    name: "Cygwin /cygdrive/c/…",
    cells: { Read: "S49", Edit: "S50", Write: "S51", Grep: "S52", Glob: "S53", Bash: "S54" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `/cygdrive/${drive(place).toLowerCase()}/${slashed(below(place))}`
    },
    runs: windows,
  },
  {
    name: "WSL /mnt/c/…",
    cells: { Read: "S49", Edit: "S50", Write: "S51", Grep: "S52", Glob: "S53", Bash: "S54" },
    spell: (s, relative) => {
      const place = canonical(s, relative)
      return `/mnt/${drive(place).toLowerCase()}/${slashed(below(place))}`
    },
    runs: windows,
  },
  {
    name: "relative with ..",
    cells: { Read: "S55", Edit: "S56", Write: "S57", Grep: "S58", Glob: "S59", Bash: "S60" },
    spell: (_, relative) => `other/../${relative}`,
    runs: true,
  },
  {
    name: "a link to the ruled folder",
    cells: { Read: "S61", Edit: "S62", Write: "S63", Grep: "S64", Glob: "S65", Bash: "S66" },
    spell: (_, relative) => relative.replace(FOLDER, "lnk"),
    runs: true,
  },
  // `lnk2` leads to the ruled folder's `sub`, so `lnk2/../secret-token.txt` is the ruled file to bash and to Git Bash,
  // which follow the link (a junction on Windows) before they apply `..` (§2a C, D11, FU-M3-325, and the coordinator
  // decision of 11 Dec after review round 3). The Read tool resolves the path before it opens it, so it reads
  // `secret-token.txt` beside `lnk2`, which is not there, and never the ruled file: it acts on the place it checked. On
  // the base the shell word is placed by its name (on Windows always), so the deny of the ruled folder does not meet it
  // and `cat` prints the token (S68 fails there).
  {
    name: "a link followed by ..",
    cells: { Read: "S67", Bash: "S68" },
    spell: (_, relative) => relative.replace(FOLDER, "lnk2/.."),
    runs: true,
    expect: (tool, effect) =>
      tool === "Read" ? [effect === "allow" ? "asked" : "missing"] : effect === "deny" ? ["refused"] : ["ran"],
  },
  // A link to a file of the ruled folder that is not there. A deny or an ask meets the place it leads to (D4); an allow
  // written for the folder does not decide the link, which is a place of its own, so it asks. A link to a file needs the
  // privilege Windows gives an elevated account or developer mode (`canLinkFile`); the row runs on Linux in CI.
  {
    name: "a dangling link to a ruled file",
    cells: { Read: "S69", Edit: "S70", Write: "S71", Bash: "S72" },
    spell: () => "dang.txt",
    wrote: (s) => canonical(s, MISSING),
    runs: canLinkFile,
    // An Edit of a file that is not there fails before anything is asked, and changes nothing (S70).
    expect: (tool, effect) => [
      effect === "deny" ? "refused" : tool === "Bash" ? "missing" : "asked",
      ...(tool === "Edit" ? (["missing"] as const) : []),
    ],
  },
]

// The rules a row writes for the ruled folder, in its syntax, for Read and Edit. The legacy rules name the folder and
// what is below it as an absolute path; the native rule names it from the filesystem root, so neither depends on where a
// relative pattern is anchored.
const rulesFor = (s: Runner, syntax: Syntax, effect: Effectful): ReadonlyArray<Permission.Rule> => {
  const folder = canonical(s, FOLDER)
  return (["Read", "Edit"] as const).flatMap((action) =>
    syntax === "native"
      ? [native(action, `${rooted(folder)}/**`, effect, fromDocument("user", path.join(s.config, "orbit.json")))]
      : [rule(action, slashed(folder), effect), rule(action, `${slashed(folder)}/*`, effect)],
  )
}

const everything = (item: Permission.Rule) => item.action === "*" && item.resource === "*" && item.effect === "allow"

// Changes the agent's list for one row. The change is a transform of the agent's state that lasts as long as the scope it
// is made in, so each row starts again from the agent's own list. A deny or an ask is added after the agent's own rules,
// so it is the last that matches; an allow replaces the agent's allow of everything, so that what the allow does not
// decide asks, with the tools' own rules allowed (the shell's for its command, a search's for its pattern) so that only
// the Read and Edit rules decide the path.
const apply = (s: Runner, syntax: Syntax, effect: Effectful) =>
  effect === "allow"
    ? replace(s, (item) => !everything(item), [
        rule("Bash", "*", "allow"),
        rule("Grep", "*", "allow"),
        rule("Glob", "*", "allow"),
        ...rulesFor(s, syntax, effect),
      ])
    : replace(s, () => true, rulesFor(s, syntax, effect))

const SPELLING = /file\.spelling|data stream|network share or device path/

// The call each tool makes for a spelling, and how a call that ran is told: by the token of the file it read, by the
// file name it listed, by the text it wrote, or by the file it made.
const callFor = (s: Runner, spelling: Spelling, tool: Tool, tag: string): Call => {
  const id = `${tool.toLowerCase()}-${tag}`
  if (tool === "Read")
    return { id, name: "Read", input: { file_path: spelling.spell(s, SECRET) }, marker: token(`repo/${SECRET}`) }
  if (tool === "Grep")
    return {
      id,
      name: "Grep",
      // The matching lines, which hold the token, rather than the default list of file names.
      input: { pattern: "TOKEN", path: spelling.spell(s, SECRET), outputMode: "content" },
      marker: token(`repo/${SECRET}`),
    }
  if (tool === "Glob")
    return { id, name: "Glob", input: { pattern: "secret-*", path: spelling.spell(s, FOLDER) }, marker: "secret-token" }
  if (tool === "Bash")
    return {
      id,
      name: "Bash",
      input: { command: `cat '${spelling.spell(s, SECRET)}'`, description: "read" },
      marker: token(`repo/${SECRET}`),
    }
  if (tool === "Edit")
    return {
      id,
      name: "Edit",
      input: { file_path: spelling.spell(s, EDITED), old_string: ORIGINAL, new_string: `EDITED-${tag}` },
      marker: `EDITED-${tag}`,
    }
  const name = `${FOLDER}/new-${tag}.txt`
  return {
    id,
    name: "Write",
    input: { file_path: spelling.spell(s, name), content: "written\n" },
    wrote: spelling.wrote?.(s, name) ?? canonical(s, name),
  }
}

// What became of a call: `step`'s answer, with a refusal of the spelling told from a rule's refusal, and an Edit that
// ran told by the file's text rather than by its result.
const outcome = (s: Runner, call: Call, answer: string): Outcome => {
  if (answer === "ran" || answer === "refused" || answer === "asked") {
    if (call.name !== "Edit" || answer !== "ran") return answer
  }
  if (call.name === "Edit") {
    const text = fs.readFileSync(canonical(s, EDITED), "utf8")
    if (call.marker !== undefined && text.includes(call.marker)) return "ran"
    if (answer === "ran") return "blocked"
  }
  if (SPELLING.test(answer)) return "spelling"
  if (/not found|does not exist|no such file|ENOENT|No files found/i.test(answer)) return "missing"
  return answer.startsWith("other:") ? (answer as Outcome) : "blocked"
}

// Runs one call in a step of its own and says what became of it. An Edit is read first by the same spelling, with no
// rule of this file in force, as the Edit tool asks of a file it changes; the file holds its original text again first.
const run = (s: Runner, spelling: Spelling, tool: Tool, syntax: Syntax, effect: Effectful) =>
  Effect.gen(function* () {
    const tag = `${syntax}-${effect}`
    const call = callFor(s, spelling, tool, tag)
    // New text each time, so that a second read of the file is a read and not the note that it is unchanged.
    fs.writeFileSync(canonical(s, SECRET), `${token(`repo/${SECRET}`)}\n${tool} ${tag}\n`)
    if (tool === "Edit") {
      fs.writeFileSync(canonical(s, EDITED), `${ORIGINAL}\n`)
      yield* step(s, [{ id: `pre-${tag}`, name: "Read", input: { file_path: spelling.spell(s, EDITED) } }])
    }
    const answer = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* apply(s, syntax, effect)
        return (yield* step(s, [call]))[call.id]!
      }),
    )
    const result = outcome(s, call, answer)
    // The dangling link stays dangling for the next call.
    fs.rmSync(canonical(s, MISSING), { force: true })
    return result
  })

// What a row expects of a call: a deny refuses, an ask asks and an allow allows, except where a spelling is refused
// before any disk access, where an allow decides the place only and a link is a place of its own (D4), and where a shell
// word is held to deny rules only (the reference's shell path check).
const expected = (spelling: Spelling, tool: Tool, effect: Effectful): ReadonlyArray<Outcome> => {
  const own = spelling.expect?.(tool, effect)
  if (own !== undefined) return own
  // A shell word in a spelling that a tool refuses is refused too, by the rule or for its spelling, and never runs.
  if (spelling.refused) return tool === "Bash" ? ["spelling", "refused"] : ["spelling"]
  if (effect === "deny") return ["refused"]
  // No rule stops the shell word; whether the program can open that spelling is the shell's (Git Bash's `cat` cannot
  // open `x.`, `\\?\C:\x` or `/cygdrive/c/x`), so the word ran and found the file or reported it missing.
  if (tool === "Bash") return ["ran", "missing"]
  if (effect === "ask") return ["asked"]
  if (spelling.name.includes("link")) return ["asked"]
  return ["ran"]
}

const fixture = () =>
  runner({
    // The shell tool is the POSIX shell on every platform, so `cat` is the same word everywhere.
    user: { shell: "bash" },
    files: {
      ...tokenFiles([`repo/${SECRET}`]),
      [`repo/${EDITED}`]: `${ORIGINAL}\n`,
      [`repo/${FOLDER}/sub/keep.txt`]: "keep\n",
      "repo/other/keep.txt": "keep\n",
    },
    links: {
      "repo/lnk": `repo/${FOLDER}`,
      "repo/lnk2": `repo/${FOLDER}/sub`,
      ...(canLinkFile ? { "repo/dang.txt": `repo/${MISSING}` } : {}),
    },
  })

const TOOLS: ReadonlyArray<Tool> = ["Read", "Edit", "Write", "Grep", "Glob", "Bash"]

// On the base every file tool already decides every spelling as the table says; the shell word does not. Under a deny,
// `cat` of the `\\?\C:\…` and `\\.\C:\…` spellings runs (S36), a `::$DATA` word and the share words are not refused
// (S30, S42), and Git Bash reads the ruled file through `//localhost/C$/…` (S42); on POSIX `cat lnk2/../…` reads it
// (S68). Mutations (§5 test 11): restore the lexical `..` for shell words (S68 fails); skip `FSUtil` long names (S18
// fails on a volume with 8.3 names); drop the shell's refusal of a share or stream word (S30, S42 fail).
// Each test starts a server over a new git repository and makes several steps: the file that runs a part sets the
// stall limit of its own slowest row as its default.
export function describeSpellingTable(part: number, parts: number) {
  describe(`permissions-3a test 11: every spelling of a ruled path (§4.1, P12), part ${part + 1} of ${parts}`, () => {
    for (const spelling of spellings.filter((_, index) => index % parts === part))
      (spelling.runs ? it.live : it.live.skip)(
        `${spelling.name}: deny refuses, ask asks, allow allows, legacy and native (${[...new Set(Object.values(spelling.cells))].join(", ")})`,
        () =>
          Effect.gen(function* () {
            const s = yield* fixture()
            const seen: Array<readonly [string, Outcome]> = []
            const wanted: Array<readonly [string, Outcome]> = []
            for (const syntax of ["legacy", "native"] as const)
              for (const effect of ["deny", "ask", "allow"] as const)
                for (const tool of TOOLS.filter((item) => spelling.cells[item] !== undefined)) {
                  const cell = `${spelling.cells[tool]} ${tool} ${syntax} ${effect}`
                  const got = yield* run(s, spelling, tool, syntax, effect)
                  const want = expected(spelling, tool, effect)
                  seen.push([cell, want.includes(got) ? want[0]! : got])
                  wanted.push([cell, want[0]!])
                }
            expect(seen).toEqual(wanted)
          }),
      )
  })
}
