import { beforeAll, describe, expect } from "bun:test"
import { existsSync, readdirSync, statSync } from "fs"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Duration, Effect, Exit, Layer } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { ShellAnalysis } from "@orbit/core/shell/analysis"
import { ShellGuard } from "@orbit/core/shell/guard"
import { ShellParse } from "@orbit/core/shell/parse"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { FSUtil } from "@orbit/util/fs-util"
import { Glob } from "@orbit/util/glob"
import { Global } from "@orbit/util/global"
import { LinkShare } from "@orbit/util/link-share"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { location } from "./fixture/location"
import { analyse, context, facts, fillListing, noHost, provide } from "./fixture/shell-facts"
import { shortPath } from "./fixture/short-name"
import { pwshStarted } from "./fixture/pwsh-started"
import { untrustedProjectNodes } from "./fixture/project-trust"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// The guard over a real disk: FileAccess, ProjectTrust and FSUtil are the production services, in a project that is
// trusted (as the core tests run) and in one that nothing trusts. Bash is analysed with the platform's own path rules, so
// the same rows run on Windows and elsewhere; the rows that need a link to a missing place or a symlink to a file skip
// where the account cannot make one.

const win = process.platform === "win32"
const slash = (file: string) => file.replaceAll("\\", "/")
const sessionID = Session.ID.make("ses_shell_guard")

const directories = (found: ShellGuard.Facts) => found.external.map((target) => target.externalDirectory?.directory)

// A link to a folder. A junction on Windows, which needs no privilege.
const link = (target: string, name: string) => fs.symlink(target, name, win ? "junction" : "dir")

const layout = Effect.gen(function* () {
  const tmp = (yield* tmpdirScoped()).path
  const project = path.join(tmp, "project")
  const outside = path.join(tmp, "outside")
  const home = path.join(tmp, "home")
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(project, "a"), { recursive: true })
    await fs.mkdir(path.join(project, "sub"))
    await fs.mkdir(outside)
    await fs.mkdir(path.join(home, ".ssh"), { recursive: true })
  })
  return { tmp, project, outside, home }
})

const placesOf = (found: ShellGuard.Facts) =>
  found.probes
    .filter((probe) => probe.action === "Read" && probe.spelled !== undefined)
    .flatMap((probe) => probe.resources.map(slash))

// permissions-3a-p2, the coordinators' decisions of 16 Dec after review round 21 and of 17 Dec after review round 22
// (classes 4 and 6): each fragment of a command is looked up on the disk within a budget of 1,024 checks: each listing of
// a folder, each part of a word walked, and a word of one part only when a listing names it. Past the budget the command
// is unplaced, the text is still scanned, and a `crowded` probe lets a deny with a place refuse it. A fragment that names
// a share is never looked up, and a device prefix before a drive path is looked up as that path. Mutations: no budget
// (1,025 checks, placed); charging the entire missing tail (the 600-part word is unplaced); a word of one
// part charged whether or not a listing names it (the 2,000 missing words are unplaced); no device prefix taken off (the
// drive path is not looked up). In "never looks up a place a link leads to on a share", dropping the trusted
// question loses the external target, dropping the untrusted refusal loses file.spelling, and resolving the
// link first shows up in the recorder.
describe("ShellGuard.facts: fragments looked up on the disk (round 21)", () => {
  it.live("at most 1,024 checks, past which the command is unplaced and the text is still scanned", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      // Names the listing of the working folder holds, so each costs a check; the listing costs one more.
      yield* Effect.promise(() =>
        Promise.all(Array.from({ length: 1024 }, (_, i) => fs.writeFile(path.join(site.project, `f${i}`), ""))),
      )
      yield* Effect.gen(function* () {
        for (const count of [1023, 1024, 1025]) {
          const command = "echo " + Array.from({ length: count - 1 }, (_, i) => `f${i}`).join(" ")
          recorded.calls.length = 0
          const found = yield* facts(command, { cwd: site.project })
          expect(found.unplaced).toBe(count > 1024)
          expect(found.findings.some((finding) => finding.reason === "unplaced")).toBe(count > 1024)
          expect(found.probes.filter((probe) => probe.crowded).map((probe) => probe.action)).toEqual(
            count > 1024 ? ["Read", "Edit"] : [],
          )
          expect(found.probes.find((probe) => probe.named)?.resources).toContain(`f${count - 2}`)
          expect(recorded.calls.filter((call) => /^real .*[/\\]f\d+$/.test(call))).toHaveLength(Math.min(count, 1024) - 1)
        }
        // Words no listing names cost nothing, however many there are.
        recorded.calls.length = 0
        const missing = yield* facts("echo " + Array.from({ length: 2000 }, (_, i) => `g${i}`).join(" "), { cwd: site.project })
        expect(missing.unplaced).toBe(false)
        expect(recorded.calls.filter((call) => /^real .*[/\\]g\d+$/.test(call))).toEqual([])
        const deep = yield* facts(`echo ${"a/".repeat(600)}b`, { cwd: site.project })
        expect(deep.unplaced).toBe(false)
      }).pipe(provide(site.project, true, recorded))
    }),
  )

  const windows = win ? it.live : it.live.skip
  windows("never looks a share up, and looks a device-prefixed drive path up as the path", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      for (const command of [
        String.raw`echo '\\host\share\x'`,
        // A wildcard on a share is never listed (round 22).
        String.raw`echo '\\host\share\*' '\\?\UNC\host\share\x*'`,
        // A folder a command changes to on a share is never listed (test gate on 3fdac214).
        String.raw`cd '\\host\share\d' && echo y`,
        String.raw`xargs '-a\\host\share\x' echo`,
        "grep -n //TODO a",
        `echo '\\\\?\\${site.project}\\sub'`,
      ])
        yield* facts(command, { cwd: site.project }).pipe(provide(site.project, true, recorded))
      expect(sharesTouched(recorded.touched)).toEqual([])
      expect(recorded.calls.filter((call) => call.startsWith("real "))).toContain(`real ${path.join(site.project, "sub")}`)
    }),
  )

  // Which words are looked up (test gate on c05073de): each word from each folder once, a wildcard never as written but
  // through the listings it matches, a value glued to an option only after its first letter, and none further
  // than a file name's length (`NAME_MAX`) from the end of its letters. Check missing glued values by their
  // probes, since the walk stops before the final x. An earlier split would add sub/x or a 256-letter value.
  it.live("looks each word up once, a wildcard only through listings, and a glued value only within its option's letters", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      const file = path.join(site.project, "sub", "x")
      yield* Effect.promise(() => fs.writeFile(file, "x"))
      const looked = (pattern: RegExp) => recorded.calls.filter((call) => call.startsWith("real ") && pattern.test(call))
      yield* Effect.gen(function* () {
        yield* facts("echo a/sub/x sub/x", { cwd: site.project })
        expect(looked(/./).filter((call) => call === `real ${file}`)).toHaveLength(1)
        recorded.calls.length = 0
        yield* facts("echo 'p*' 's?b/x'", { cwd: site.project })
        expect(looked(/[*?]/)).toEqual([])
        recorded.calls.length = 0
        const glued = placesOf(yield* facts("echo -sub/x", { cwd: site.project }))
        expect(looked(/./)).not.toContain(`real ${file}`)
        expect(glued).toContain(slash(path.join(site.project, "ub", "x")))
        recorded.calls.length = 0
        const long = placesOf(yield* facts(`echo -${"a".repeat(300)}/x`, { cwd: site.project }))
        expect(long.filter((place) => /a{256}\/x$/.test(place))).toHaveLength(1)
        expect(long.filter((place) => /(?<!a)a{255}\/x$/.test(place))).toHaveLength(1)
      }).pipe(provide(site.project, true, recorded))
    }),
  )

  for (const trusted of [true, false])
    windows(`never looks up a place a link leads to on a share (${trusted ? "trusted" : "untrusted"})`, () =>
      Effect.gen(function* () {
        const site = yield* layout
        const links = [path.join(site.project, "lnk"), path.join(site.project, "sub", "shl")]
        const target = "\\\\192.0.2.201\\share\\x"
        yield* Effect.promise(() => Promise.all(links.map((file) => fs.symlink(target, file, "dir"))))
        expect(yield* Effect.promise(() => Promise.all(links.map((file) => fs.readlink(file))))).toEqual([target, target])
        const recorded = recordedFileSystem()
        yield* Effect.gen(function* () {
          for (const word of ["lnk/s.txt", "l*/s.txt", "l?k", "s?b/shl/x", "a/../lnk/s.txt"]) {
            const command = word === "lnk/s.txt" ? `echo ${word}` : `echo '${word}'`
            const run = facts(command, { cwd: site.project })
            if (trusted) {
              const found = yield* run
              expect(directories(found)).toEqual([AbsolutePath.make(target)])
              expect(found.unplaced).toBe(true)
              continue
            }
            expect(yield* run.pipe(Effect.flip)).toMatchObject({
              code: "file.spelling", message: FileAccess.shareFailure(word).message,
            })
          }
        }).pipe(provide(site.project, trusted, recorded))
        const opened = recorded.calls.filter((call) => /^(real|resolve|stat|isDir|readDirectoryEntries) /.test(call))
        expect(opened.filter((call) => links.some((link) => call.includes(link)))).toEqual([])
        expect(sharesTouched(recorded.touched)).toEqual([])
      }),
      CORE_STALL_LIMIT,
    )
})

// permissions-3a-p2, the coordinator's decision of 17 Dec after review round 22 (class 4), at the guard: which lookups a
// word costs and what real places they give. Mutations, each failing the row named: a listed name compared with its case
// (`SUB` is not looked up); no other spelling looked up on Windows whatever the listing says (`x~1`, `y.`, `z.txt:s`); a
// wildcard's plain file match followed on the disk (`real …sub/x` is called); no `.` and `..` for a dotted wildcard part
// (`.*/sub/x` from `a` gives no place); a place that is not there yet dropped (`lnk/new/n.txt`), or kept with Windows'
// trailing dots (`l?k/n.txt..`). Skipping files before charging fails "pays each listing" at 1,008 words and `s*/x`.
describe("ShellGuard.facts: links resolve on every path (round 22)", () => {
  it.live("a word of one part is looked up only when a listing names it, or may be another spelling on Windows", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      yield* facts("echo SUB nothere x~1 y. z.txt:s", { cwd: site.project }).pipe(provide(site.project, true, recorded))
      const looked = recorded.calls.filter((call) => call.startsWith("stat ")).map((call) => path.basename(call.slice(5)))
      expect(looked).toContain("SUB")
      expect(looked).not.toContain("nothere")
      // FileAccess names `y.` as Windows does, without its trailing dot.
      for (const name of ["x~1", "y", "z.txt:s"]) expect(looked.includes(name)).toBe(win)
    }),
  )

  it.live("a wildcard is matched against listings, following only what may be a link, with . and .. for a dotted part", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(site.project, "sub", "x"), "x")
        await link(path.join(site.project, "sub"), path.join(site.project, "lnk"))
      })
      const sub = slash(path.join(yield* Effect.promise(() => fs.realpath(site.project)), "sub"))
      yield* Effect.gen(function* () {
        const looked = () => recorded.calls.filter((call) => call.startsWith("real ")).map((call) => slash(call.slice(5)))
        expect(placesOf(yield* facts("echo 's*/*'", { cwd: site.project }))).toContain(`${sub}/x`)
        expect(looked()).toContain(slash(path.join(site.project, "sub")))
        expect(looked()).not.toContain(slash(path.join(site.project, "sub", "x")))
        expect(placesOf(yield* facts("echo 'l?k/x'", { cwd: site.project }))).toContain(`${sub}/x`)
        expect(recorded.calls).toContain(`stat ${path.join(site.project, "lnk")}`)
        expect(placesOf(yield* facts("echo '.*/sub/x'", { cwd: path.join(site.project, "a") }))).toContain(`${sub}/x`)
      }).pipe(provide(site.project, true, recorded))
    }),
  )

  it.live("a place that is not there yet is the real place of its nearest folder, with the rest", () =>
    Effect.gen(function* () {
      const site = yield* layout
      yield* Effect.promise(() => link(path.join(site.project, "sub"), path.join(site.project, "lnk")))
      const sub = slash(path.join(yield* Effect.promise(() => fs.realpath(site.project)), "sub"))
      yield* Effect.gen(function* () {
        expect(placesOf(yield* facts("echo lnk/new/n.txt", { cwd: site.project }))).toContain(`${sub}/new/n.txt`)
        // FileAccess drops the trailing dots of a word it names; a wildcard's literal parts are named here.
        if (win) expect(placesOf(yield* facts("echo 'l?k/n.txt..'", { cwd: site.project }))).toContain(`${sub}/n.txt`)
      }).pipe(provide(site.project, true))
    }),
  )

  // Test gate on 3fdac214: the rest of the rules a mutation left unpinned. Mutations, each failing the row named: a word
  // of one part with a wildcard, a home word, or `.` charged only when a listing names it (`l?k`, `~`, `.` give no place);
  // a listed name compared without normalizing it (the decomposed `café` is not looked up); a wildcard part matched with
  // its case (`L?K/x`); the parts after a literal run dropped (`l?k/inner/*`); a file matched before the last part
  // (`sfile/x` is a place).
  it.live("a home word, `.`, a wildcard of one part and a name in another normal form are always looked up", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const recorded = recordedFileSystem()
      const nfc = "café"
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(site.project, nfc), "x")
        await link(path.join(site.project, "sub"), path.join(site.project, "lnk"))
      })
      const sub = slash(path.join(yield* Effect.promise(() => fs.realpath(site.project)), "sub"))
      yield* Effect.gen(function* () {
        yield* facts(`echo ~ ${nfc.normalize("NFD")}`, { cwd: site.project })
        expect(recorded.calls).toContain(`real ${Global.Path.home}`)
        expect(recorded.calls).toContain(`real ${path.join(site.project, nfc.normalize("NFD"))}`)
        const dot = yield* facts("echo .", { cwd: path.join(site.project, "lnk") })
        expect(placesOf(dot)).toContain(sub)
        expect(placesOf(yield* facts("echo 'l?k'", { cwd: site.project }))).toContain(sub)
      }).pipe(provide(site.project, true, recorded))
    }),
  )

  it.live("a wildcard part is matched without case, a file only as the last part, and the parts after a literal run too", () =>
    Effect.gen(function* () {
      const site = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(site.project, "sub", "inner"))
        await fs.writeFile(path.join(site.project, "sub", "inner", "y"), "y")
        await fs.writeFile(path.join(site.project, "sfile"), "s")
        await link(path.join(site.project, "sub"), path.join(site.project, "lnk"))
      })
      const real = slash(yield* Effect.promise(() => fs.realpath(site.project)))
      yield* Effect.gen(function* () {
        expect(placesOf(yield* facts("echo 'L?K/x'", { cwd: site.project }))).toContain(`${real}/sub/x`)
        expect(placesOf(yield* facts("echo 'l?k/inner/*'", { cwd: site.project }))).toContain(`${real}/sub/inner/y`)
        const places = placesOf(yield* facts("echo 's*/x'", { cwd: site.project }))
        expect(places).toContain(`${real}/sub/x`)
        expect(places).not.toContain(`${real}/sfile/x`)
      }).pipe(provide(site.project, true))
    }),
  )

  // A working folder on a share is never listed (class 6), even when the session runs there: the administrative share of
  // the test's own drive stands for one. Mutation: every folder listed, shares too (`readDirectoryEntries \\localhost\…`).
  const windows = win ? it.live : it.live.skip
  windows("never lists a working folder on a share", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const share = `\\\\localhost\\${site.project[0]}$${site.project.slice(2)}`
      const recorded = recordedFileSystem()
      yield* facts("echo y", { cwd: share }).pipe(provide(share, true, recorded))
      expect(recorded.calls.filter((call) => call.startsWith("readDirectoryEntries \\\\"))).toEqual([])
    }),
  )

  // A folder that is there but cannot be listed may hold any name, so each word of one part is looked up from it; one that
  // is not there, or a file, names none, though input Orbit cannot place may change to it, and a word from a folder that
  // is not there is a new file in it, named as Windows names it (test gate on 3a8405c9). Mutations: a folder that cannot
  // be listed names nothing (`y` is not looked up from `sub`); a place that is not a folder names anything (each of 1,030
  // words from `sfile` costs a check, past the budget); a folder that is not there yet names no place (`nothere/y.` is
  // not one), or keeps the trailing dot Windows drops.
  it.live("a folder that cannot be listed may name any word of one part, and one that is not there none", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const sub = path.join(site.project, "sub")
      const sfile = path.join(site.project, "sfile")
      yield* Effect.promise(() => fs.writeFile(sfile, "s"))
      for (const unlistable of [[], [sub]]) {
        const recorded = recordedFileSystem({ readDirectoryEntries: unlistable })
        yield* facts("cd sub && echo y", { cwd: site.project }).pipe(provide(site.project, true, recorded))
        expect(recorded.calls.includes(`real ${path.join(sub, "y")}`)).toBe(unlistable.length > 0)
      }
      const recorded = recordedFileSystem()
      const found = yield* facts("for i in 1; do cd nothere; cat y.; done", { cwd: site.project }).pipe(
        provide(site.project, true, recorded),
      )
      expect(found.unplaced).toBe(true)
      expect(recorded.calls).toContain(`isDir ${path.join(site.project, "nothere")}`)
      expect(recorded.calls).not.toContain(`real ${path.join(site.project, "nothere", "y.")}`)
      expect(placesOf(found).filter((place) => place.endsWith("/nothere/y.") || place.endsWith("/nothere/y"))).toEqual([
        slash(path.join(site.project, "nothere", win ? "y" : "y.")),
      ])
      const words = Array.from({ length: 1030 }, (_, i) => `w${i}`).join(" ")
      const filed = yield* facts(`for i in 1; do cd sfile; done; echo ${words}`, { cwd: site.project }).pipe(
        provide(site.project, true, recorded),
      )
      expect(recorded.calls).toContain(`readDirectoryEntries ${sfile}`)
      expect(filed.probes.filter((probe) => probe.crowded)).toEqual([])
    }),
  )

  // The budget includes the listing of `many`, each missing first part, all twelve entries (ten files and two
  // folders), each match that could be a link and each literal step after it. A cached listing is free.
  it.live("pays each listing, each comparison, each match that may be a link and each literal part, to the budget's last check", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const many = path.join(site.project, "many")
      const recorded = recordedFileSystem()
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(many, "sa"), { recursive: true })
        await fs.mkdir(path.join(many, "sb"))
        await Promise.all(Array.from({ length: 10 }, (_, i) => fs.writeFile(path.join(many, `f${i}`), "")))
      })
      const missing = (count: number) => Array.from({ length: count }, (_, i) => `q${i}/a`).join(" ")
      const crowded = (found: ShellGuard.Facts) => [
        found.unplaced,
        found.findings.some((finding) => finding.reason === "unplaced"),
      ]
      const listed = () =>
        recorded.calls.filter((call) => call.startsWith("readDirectoryEntries ") && path.basename(call) === "sa")
      yield* Effect.gen(function* () {
        // 1 listing, 1,009 missing first parts, 12 comparisons and 2 matches spend the 1,024 checks exactly.
        expect(crowded(yield* facts(`echo ${missing(1009)} 's*'`, { cwd: many }))).toEqual([false, false])
        expect(crowded(yield* facts(`echo ${missing(1010)} 's*'`, { cwd: many }))).toEqual([true, true])
        // The same 12 comparisons and 2 matches, plus one step for `x` from each folder.
        expect(crowded(yield* facts(`echo ${missing(1007)} 's*/x'`, { cwd: many }))).toEqual([false, false])
        expect(crowded(yield* facts(`echo ${missing(1008)} 's*/x'`, { cwd: many }))).toEqual([true, true])
        // Within the budget `sa/*` lists `sa`; once `s*` has spent the last check, it does not.
        recorded.calls.length = 0
        expect(crowded(yield* facts("echo 's*' 'sa/*'", { cwd: many }))).toEqual([false, false])
        expect(listed()).not.toEqual([])
        recorded.calls.length = 0
        expect(crowded(yield* facts(`echo ${missing(1009)} 's*' 'sa/*'`, { cwd: many }))).toEqual([true, true])
        expect(listed()).toEqual([])
      }).pipe(provide(site.project, true, recorded))
    }),
  )
})

// Round 23 mutations (classes 4 and 6). Calling real before checking a match fails "a wildcard never opens
// a link to a share". Enabling comments or negation fails the #* or !* matcher row. Joining the literal tail
// loses plain/s.txt in "a climb after a wildcard". Charging separators up front fails "a missing first part".
// Free comparisons leave "1,000 wildcard misses" without either crowded probe.
// In "a wildcard never opens a link to a share", dropping the trusted target or untrusted refusal
// fails its trust row. Keeping each match separately duplicates the trusted folder.
// Dropping an unresolved lead loses the refusal of `loop1/x` in "a missing part is not asked of the disk".
describe("ShellGuard.facts: expansion walks the disk one part at a time (round 23)", () => {
  const windows = win ? it.live : it.live.skip
  for (const trusted of [true, false])
    windows(`a wildcard never opens a link to a share (${trusted ? "trusted" : "untrusted"})`, () =>
      Effect.gen(function* () {
        const site = yield* layout
        const links = ["lnk", "link"].map((name) => path.join(site.project, name))
        const target = "\\\\192.0.2.201\\share\\x"
        yield* Effect.promise(() => Promise.all(links.map((file) => fs.symlink(target, file, "dir"))))
        expect(yield* Effect.promise(() => Promise.all(links.map((file) => fs.readlink(file))))).toEqual([target, target])
        const recorded = recordedFileSystem()
        yield* Effect.gen(function* () {
          for (const word of ["l*/s.txt", "lnk/*", "l?k/s.txt"]) {
            const run = facts(`echo ${word}`, { cwd: site.project })
            if (trusted) {
              const found = yield* run
              expect(directories(found)).toEqual([AbsolutePath.make(target)])
              expect(found.unplaced).toBe(true)
              continue
            }
            expect(yield* run.pipe(Effect.flip)).toMatchObject({
              code: "file.spelling", message: FileAccess.shareFailure(word).message,
            })
          }
        }).pipe(provide(site.project, trusted, recorded))
        const opened = recorded.calls.filter((call) => /^(real|resolve|stat|isDir|readDirectoryEntries) /.test(call))
        expect(opened.filter((call) => links.some((link) => call.includes(link)))).toEqual([])
        expect(sharesTouched(recorded.touched)).toEqual([])
      }),
      CORE_STALL_LIMIT,
    )

  for (const [pattern, hit, miss] of [
    ["#*", "#hl", "hl"],
    ["!*", "!bl", "bl"],
    ["s*", "SUB", "x"],
    ["*", ".dot", ""],
  ] as const)
    it.live(`a wildcard name ${pattern} matches ${hit} literally`, () =>
      Effect.sync(() => {
        const matches = Glob.name(pattern)
        expect(matches(hit)).toBe(true)
        expect(matches(miss)).toBe(false)
      }),
    )

  it.live("a climb after a wildcard keeps the physical and lexical places", () =>
    Effect.gen(function* () {
      const site = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(site.project, "plain/sub"), { recursive: true })
        await fs.mkdir(path.join(site.project, "deep"))
        await fs.writeFile(path.join(site.project, "plain/s.txt"), "physical")
        await fs.writeFile(path.join(site.project, "deep/s.txt"), "lexical")
        await link(path.join(site.project, "plain/sub"), path.join(site.project, "deep/jl"))
      })
      const found = yield* facts("echo de*/jl/../s.txt", { cwd: site.project }).pipe(provide(site.project, true))
      for (const dir of ["plain", "deep"])
        expect(placesOf(found)).toContain(slash(path.join(site.project, dir, "s.txt")))
    }),
  )

  // Test gate on 3a8405c9: the round-23 rules a mutation left unpinned. Mutations, each failing the row named: a part a
  // listing does not name asked of the disk (`real …nothere` is called); a step whose `realpath` is refused ending the
  // walk (`sub/x` gives no place); a missing place kept with the trailing dot Windows drops (`dl` gives `sub/new.`); an
  // absolute word's climb read lexically only (`…/jl/../s.txt` misses `plain/s.txt`). A loop now refuses the command
  // before the walk can open the loop or pass the unresolved `too-many-links` path to the disk, including on Linux.
  it.live("a missing part is not asked of the disk, a refused realpath does not end the walk, and an absolute climb is physical", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const sub = path.join(site.project, "sub")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(site.project, "plain/sub"), { recursive: true })
        await fs.writeFile(path.join(site.project, "plain/s.txt"), "physical")
        await fs.writeFile(path.join(sub, "x"), "x")
        await link(path.join(site.project, "plain/sub"), path.join(site.project, "jl"))
        await link(path.join(site.project, "loop2"), path.join(site.project, "loop1"))
        await link(path.join(site.project, "loop1"), path.join(site.project, "loop2"))
        if (win) await link(path.join(sub, "new."), path.join(site.project, "dl"))
      })
      const recorded = recordedFileSystem({ real: [sub] })
      yield* Effect.gen(function* () {
        yield* facts("echo nothere/x", { cwd: site.project })
        expect(recorded.calls.filter((call) => call.includes(path.join(site.project, "nothere")))).toEqual([])
        expect(placesOf(yield* facts("echo sub/x", { cwd: site.project }))).toContain(slash(path.join(sub, "x")))
        const climb = placesOf(yield* facts(`echo '${slash(path.join(site.project, "jl"))}/../s.txt'`, { cwd: site.project }))
        expect(climb).toContain(slash(path.join(site.project, "plain", "s.txt")))
        const failure = yield* facts("echo loop1/x", { cwd: site.project }).pipe(Effect.flip)
        expect(failure).toMatchObject({ code: "file.spelling", message: FileAccess.shareFailure("loop1/x").message })
        expect(recorded.calls.filter((call) => /^(real|stat|readDirectoryEntries) .*too-many-links/.test(call))).toEqual([])
        expect(recorded.calls.filter((call) => /^(real|readDirectoryEntries) .*[/\\]loop[12]/.test(call))).toEqual([])
        if (win) expect(placesOf(yield* facts("echo dl", { cwd: site.project }))).toContain(slash(path.join(sub, "new")))
      }).pipe(provide(site.project, true, recorded))
    }),
  )

  it.live("a missing first part costs one check and its tail costs nothing", () =>
    Effect.gen(function* () {
      const site = yield* layout
      yield* Effect.gen(function* () {
        const paths = Array.from({ length: 120 }, (_, i) => `src/feature/module/f${i}.ts`)
        const add = yield* facts(`git add --dry-run ${paths.join(" ")}`, { cwd: site.project })
        expect(add.probes.some((probe) => probe.crowded)).toBe(false)
        for (const count of [1023, 1024]) {
          const words = Array.from({ length: count }, (_, i) => `q${i}/a0`).join(" ")
          const found = yield* facts(`echo ${words}`, { cwd: site.project })
          expect(found.probes.some((probe) => probe.crowded)).toBe(count === 1024)
        }
      }).pipe(provide(site.project, true))
    }),
  )

  it.live("1,000 wildcard misses in 10,000 entries reach the budget", () =>
    Effect.gen(function* () {
      const folder = (yield* tmpdirScoped()).path
      yield* Effect.promise(async () => {
        await fillListing(folder)
        const child = Bun.spawn(
          [
            process.execPath,
            "-e",
            `import { Effect } from "effect"
import { facts, misses, provide } from "./fixture/shell-facts"
const cwd = process.argv.at(-1)
const found = await Effect.runPromise(facts(misses, { cwd }).pipe(provide(cwd, true)))
console.log(JSON.stringify(found.probes.filter((probe) => probe.crowded).map((probe) => probe.action)))`,
            folder,
          ],
          { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
        )
        // Measured on Windows at about 1.3 s for the guard (3.6 s with the listing made), where free comparisons took
        // 23.7 s. The kill is the stall limit, as for every child here, so a stalled runner never fails the row; the
        // crowded probes are what a free comparison loses.
        const timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
        const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        await child.exited
        clearTimeout(timer)
        expect(child.exitCode, error).toBe(0)
        expect(out.trim().split(/\r?\n/).at(-1)).toBe('["Read","Edit"]')
      })
    }),
    CORE_STALL_LIMIT,
  )
})

// Dropping the trusted question loses the starting folder target. Dropping the untrusted refusal or
// naming the first word instead of the folder fails the untrusted starting folder rows. Skipping plain
// files before charging leaves "charges plain files even when another part follows" without either crowded probe.
describe("ShellGuard.facts: share links and wildcard comparisons (round 24)", () => {
  const windows = win ? it.live : it.live.skip
  for (const trusted of [true, false])
    for (const shell of ["bash", "powershell"])
      windows(`${shell} checks a starting folder linked to a share before listing it (${trusted ? "trusted" : "untrusted"})`, () =>
        Effect.gen(function* () {
          const site = yield* layout
          const cwd = path.join(site.project, "lnk")
          const target = "\\\\localhost\\C$\\orbit-no-such-folder"
          const recorded = recordedFileSystem()
          yield* Effect.gen(function* () {
            // Resolve the starting folder before planting the link so FileAccess cannot preempt the walk's refusal.
            const access = yield* FileAccess.Service
            const folder = yield* access.resolve({ path: cwd, kind: "directory" })
            yield* Effect.promise(() => fs.symlink(target, cwd, "dir"))
            recorded.calls.length = 0
            const ctx = context(cwd, site.home, shell)
            const text = "mv a b"
            const run = ShellGuard.facts({ analysis: yield* analyse(text, ctx), text, ctx, cwd: folder, directories: [] })
            if (trusted) {
              const found = yield* run
              expect(directories(found)).toEqual([AbsolutePath.make(target)])
              expect(found.unplaced).toBe(true)
              return
            }
            expect(yield* run.pipe(Effect.flip)).toMatchObject({
              code: "file.spelling", message: FileAccess.shareFailure(cwd).message,
            })
          }).pipe(provide(site.project, trusted, recorded))
          const opened = recorded.calls.filter((call) => /^(real|resolve|stat|isDir|readDirectoryEntries) /.test(call))
          expect(opened.filter((call) => call.includes(cwd))).toEqual([])
          expect(sharesTouched(recorded.touched)).toEqual([])
        }),
      )

  it.live("charges plain files even when another part follows", () =>
    Effect.gen(function* () {
      const site = yield* layout
      const folder = path.join(site.project, "many")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(folder, "sub"), { recursive: true })
        await Promise.all(Array.from({ length: 1100 }, (_, i) => fs.writeFile(path.join(folder, `f${i}`), "")))
      })
      const found = yield* facts("echo '*/x'", { cwd: folder }).pipe(provide(site.project, true))
      expect(found.probes.filter((probe) => probe.crowded).map((probe) => probe.action)).toEqual(["Read", "Edit"])
    }),
  )
})

describe("ShellGuard.facts: places", () => {
  for (const trusted of [true, false]) {
    const label = trusted ? "trusted" : "untrusted"

    it.live(`names the real folder of a place outside the project (${label})`, () =>
      Effect.gen(function* () {
        const { project, outside } = yield* layout
        yield* Effect.gen(function* () {
          const inside = yield* facts("touch a/b", { cwd: project })
          expect(inside.external).toEqual([])
          expect(inside.places.map((place) => place.status)).toEqual(["internal"])

          const out = yield* facts("touch ../outside/b", { cwd: project })
          expect(directories(out)).toEqual([AbsolutePath.make(outside)])

          // A directory change is judged where it leads, and what the command then writes is judged from there.
          expect((yield* facts("cd sub && touch f", { cwd: project })).external).toEqual([])
          expect(directories(yield* facts("cd ../outside && touch f", { cwd: project }))).toEqual([
            AbsolutePath.make(outside),
            AbsolutePath.make(outside),
          ])
        }).pipe(provide(project, trusted))
      }),
    )

    it.live(`judges a file below a link where the link leads (${label})`, () =>
      Effect.gen(function* () {
        const { project, outside } = yield* layout
        yield* Effect.promise(async () => {
          await link(outside, path.join(project, "cfg"))
          await link(outside, path.join(project, "123"))
        })
        yield* Effect.gen(function* () {
          // Both a file that exists under the link and one that is about to be created.
          expect(directories(yield* facts("rm cfg/x", { cwd: project }))).toEqual([AbsolutePath.make(outside)])
          expect(directories(yield* facts("touch cfg/new.txt", { cwd: project }))).toEqual([AbsolutePath.make(outside)])
          expect(directories(yield* facts("printf x > cfg/new.txt", { cwd: project }))).toEqual([
            AbsolutePath.make(outside),
          ])
          // A numeric link is still a link.
          expect(directories(yield* facts("cd 123", { cwd: project }))).toEqual([AbsolutePath.make(outside)])
        }).pipe(provide(project, trusted))
      }),
    )

    it.live(`keeps a spelling that climbs out of the project and back in inside it (${label})`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        yield* Effect.gen(function* () {
          const found = yield* facts(`touch ../${path.basename(project)}/f`, { cwd: project })
          expect(found.external).toEqual([])
          expect(found.places[0]?.status).toBe("internal")
        }).pipe(provide(project, trusted))
      }),
    )

    // A dangling link needs a link to a place that is not there, which Windows allows only to a privileged account.
    it.live(`judges a write through a dangling link where it would land (${label})`, () =>
      Effect.gen(function* () {
        if (win) return
        const { project, outside } = yield* layout
        yield* Effect.promise(() => fs.symlink(path.join(outside, "missing"), path.join(project, "new")))
        yield* Effect.gen(function* () {
          const found = yield* facts("printf x > new", { cwd: project })
          expect(directories(found)).toEqual([AbsolutePath.make(outside)])
        }).pipe(provide(project, trusted))
      }),
    )
  }

  it.live("takes the real place of a removal, so a link to the home folder is critical and a removed link is not", () =>
    Effect.gen(function* () {
      const { project, home } = yield* layout
      yield* Effect.promise(() => link(home, path.join(project, "h")))
      yield* Effect.gen(function* () {
        const reasons = (found: ShellGuard.Facts) => found.findings.map((finding) => finding.reason)
        expect(reasons(yield* facts("rm -rf h/", { cwd: project, home }))).toContain("critical-place")
        // `rm h` removes the link, not what it points to.
        expect(reasons(yield* facts("rm h", { cwd: project, home }))).not.toContain("critical-place")
      }).pipe(provide(project, true))
    }),
  )

  // Class 9: what a person reads of a finding is Orbit's fixed sentence and the place with control characters replaced, so
  // the escape sequence in the command does not reach a terminal through the approval.
  it.live("shows no control character from the command in a finding", () =>
    Effect.gen(function* () {
      const { project, home } = yield* layout
      yield* Effect.gen(function* () {
        for (const command of [
          `rm -rf "${home}/\u001b[2J\u0007"`,
          `rm -rf "/\u001b]0;x\u0007"`,
          `cd a; cd sub; rm "x\u001b[31m"`,
          `rm -rf ~/\u001b[2J`,
        ]) {
          const found = yield* facts(command, { cwd: project, home })
          expect(found.findings.length).toBeGreaterThan(0)
          expect(JSON.stringify(found.findings)).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/)
        }
      }).pipe(provide(project, true))
    }),
  )

  // Windows keeps the case of a name and has two more spellings of a file: its 8.3 name and the `\\?\` form. All of them
  // reach the place they name, so a project spelled any of these ways is still the project (class 4).
  const windows = win ? it.live : it.live.skip
  windows("judges the case, 8.3 and \\\\?\\ spellings of a place by where it is (Windows)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.promise(() => fs.writeFile(path.join(outside, "a long file name.txt"), "x"))
      const file = path.join(outside, "a long file name.txt")
      const shortName = shortPath(file) ?? ""
      yield* Effect.gen(function* () {
        expect((yield* facts(`cat ${slash(project.toUpperCase())}/a/x`, { cwd: project })).external).toEqual([])
        expect((yield* facts(`cat //?/${slash(project)}/a/x`, { cwd: project })).external).toEqual([])
        expect((yield* facts(`cat ${slash(project.toLowerCase())}/sub/x`, { cwd: project })).external).toEqual([])
        // Where the volume keeps no short names there is nothing to check.
        if (shortName.includes("~"))
          expect(directories(yield* facts(`cat ${slash(shortName)}`, { cwd: project }))).toHaveLength(1)
        expect(directories(yield* facts(`cat ${slash(outside.toUpperCase())}/x`, { cwd: project }))).toHaveLength(1)
      }).pipe(provide(project, true))
    }),
  )

  it.live("counts a sandbox root as inside only for a write and only while the call is sandboxed", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.gen(function* () {
        const root = path.dirname(outside)
        const write = `printf x > ../outside/f`
        expect((yield* facts(write, { cwd: project, writable: [root] })).external).toEqual([])
        expect(directories(yield* facts(write, { cwd: project }))).toEqual([AbsolutePath.make(outside)])
        // A read is outside whatever the sandbox allows to be written, and so is a source.
        expect(directories(yield* facts("cat ../outside/f", { cwd: project, writable: [root] }))).toEqual([
          AbsolutePath.make(outside),
        ])
        expect(directories(yield* facts("cp ../outside/f ./k", { cwd: project, writable: [root] }))).toEqual([
          AbsolutePath.make(outside),
        ])
      }).pipe(provide(project, true))
    }),
  )

  it.live("reads the operands of a nested script", () =>
    Effect.gen(function* () {
      const { project, home } = yield* layout
      yield* Effect.gen(function* () {
        const found = yield* facts("bash -c 'cat ~/.ssh/id_rsa'", { cwd: project, home })
        expect(directories(found)).toEqual([AbsolutePath.make(path.join(home, ".ssh"))])
      }).pipe(provide(project, true))
    }),
  )

  // A name FileAccess refuses (a data stream) is a place the guard cannot place, not a failure of the call; a folder to change to
  // that FileAccess refuses is a refusal, as the file tools give.
  it.live("leaves a data stream unresolved", () =>
    Effect.gen(function* () {
      if (!win) return
      const { project } = yield* layout
      yield* Effect.gen(function* () {
        const found = yield* facts("cat notes.txt:payload", { cwd: project })
        expect(found.places.map((place) => [place.status, place.why])).toEqual([["unresolved", "stream"]])
      }).pipe(provide(project, true))
    }),
  )

  // A share is never opened to find out where it is: the place is unresolved, with a finding, and nothing waits on the network.
  it.live("leaves a share unresolved without touching it", () =>
    Effect.gen(function* () {
      if (!win) return
      const { project } = yield* layout
      yield* Effect.gen(function* () {
        const started = Date.now()
        const found = yield* facts("cat //10.255.255.1/s/x", { cwd: project }).pipe(Effect.timeout(Duration.seconds(3)))
        expect(Date.now() - started).toBeLessThan(3000)
        expect(found.places.map((place) => [place.status, place.why])).toEqual([["unresolved", "share"]])
        expect(found.external).toEqual([])
        // Round 19 scans the text even when a share has no filesystem placement.
        expect(found.probes.filter((probe) => !probe.named)).toEqual([])
        expect(found.probes.filter((probe) => probe.named).map((probe) => probe.action)).toEqual(["Read", "Edit"])
      }).pipe(provide(project, true))
    }),
  )
})

// permissions-3a (coordinator decision of 11 Dec, after review round 3; classes 3 and 4): every word, and every folder
// the shell may be in, is placed both ways, on every platform: by its name, where `..` drops the part before it (bash's
// `cd`, PowerShell), and where the system opens it, links followed before a later `..` (the kernel, Git Bash, `cd -P`,
// `set -P`). The stricter answer wins. A link to a folder is a junction on Windows, so every row runs there too. `lnk`
// leads to `deep/a/b`, inside the project; `olnk` leads to `outside/deep`; `plain` is a real folder. Each row names the
// folders asked about and, for a command that runs git, what the bare-repository probe found (`outside` looks like a bare
// repository).
// Mutations: place a word only where the system opens it (the guard without `candidates` when it climbs): the
// `lnk/../..` rows lose `above`; place it only by its name (the guard without `climbs`): every `olnk` row loses
// `outside`; do not record a `cd` the read-only check refuses (`record` false): the `cd -P olnk/..` row loses it; keep
// only the working folder's spelling through a change: the rows after a `cd`, `pushd` or `set -P; cd` lose `outside`;
// place git's folders by name only (`probeGit` without its climbs): the git rows find nothing.
describe("ShellGuard.facts: every word and folder is placed both ways", () => {
  it.live("is judged by its name and where the system opens it", () =>
    Effect.gen(function* () {
      const { tmp, project, outside } = yield* layout
      yield* Effect.promise(async () => {
        await repository(project)
        await fs.mkdir(path.join(project, "deep", "a", "b"), { recursive: true })
        await fs.mkdir(path.join(project, "plain"))
        await fs.mkdir(path.join(outside, "deep"))
        await fs.mkdir(path.join(outside, "objects"))
        await fs.mkdir(path.join(outside, "refs"))
        await fs.writeFile(path.join(outside, "HEAD"), "ref: x\n")
        await link(path.join(project, "deep", "a", "b"), path.join(project, "lnk"))
        await link(path.join(outside, "deep"), path.join(project, "olnk"))
      })
      const real = (file: string) => Effect.promise(() => fs.realpath(file))
      const above = AbsolutePath.make(yield* real(tmp))
      const out = AbsolutePath.make(yield* real(outside))
      const outDeep = AbsolutePath.make(yield* real(path.join(outside, "deep")))
      const deep = yield* real(path.join(project, "deep"))
      const rows: [string, AbsolutePath[], string[]][] = [
        // The controls: the folder above the project, named without a link, and a real folder.
        ["cd ..", [above], []],
        ["cat plain/../x", [], []],
        ["cd -P plain/.. && cat x", [], []],
        ["git -C plain/.. status", [], []],
        // By its name `lnk/../..` is above the project, where bash's `cd` goes; the system stays inside.
        ["cd lnk/../..", [above], []],
        // `ls` lists the folder as a file of the one above it, from either folder the shell may be in.
        ["cd lnk/../.. && ls", [above, AbsolutePath.make(path.dirname(above))], []],
        // By its name `olnk/..` is the project; the system opens `outside`.
        ["cat olnk/../x", [out], []],
        ["cd olnk/..", [out], []],
        ["cd -P olnk/..", [out], []],
        ["cd -P olnk/.. && cat x", [out], []],
        ["cd -L olnk/.. && cat x", [out], []],
        ["set -P; cd olnk/..; cat x", [out], []],
        ["pushd olnk/.. && cat x", [out], []],
        // `olnk` itself leads out; `../x` is above the project from where the shell was, and in `outside` from the link.
        ["cd olnk && cat ../x", [outDeep, above, out], []],
        ["cd -P olnk/.. && echo x > notes", [out], []],
        ["cd -P olnk/.. && git status", [out], ["indicators"]],
        // `git -C` is a folder change (the coordinator's addendum after the gate on 7c70ba9e): git runs where the system
        // opens `olnk/..`, outside the project, which is asked about (mutation: the option table dropped, nothing is asked).
        ["git -C olnk/.. status", [out], ["indicators"]],
        ["git --git-dir=olnk/../.git status", [], ["git-dir"]],
      ]
      yield* Effect.gen(function* () {
        const seen: unknown[] = []
        for (const [command] of rows) {
          const found = yield* facts(command, { cwd: project })
          seen.push([command, [...new Set(directories(found))], found.bare.map((item) => item.why)])
        }
        expect(seen).toEqual(rows)
        // Both places of a word are judged: `deep`, inside the project, asks nothing of its own.
        expect((yield* facts("cd lnk/../..", { cwd: project })).places[0]?.real).toEqual([above, deep])
      }).pipe(provide(project, true))
    }),
  )
})

// Treating a writable root as permission to follow a share link loses the external place in all four
// trusted rows. Dropping the refusal loses file.spelling in all four untrusted rows.
describe("ShellGuard.facts: a place FileAccess refuses", () => {
  const windows = win ? it.live : it.live.skip
  for (const trusted of [true, false])
    for (const command of ["touch lnk/x", "cat lnk/x", "rm lnk/x", "printf x > lnk/x"])
      windows(
        `${command} through a link to a share inside a writable root (${trusted ? "trusted" : "untrusted"})`,
        () =>
          Effect.gen(function* () {
            const site = yield* layout
            const target = "\\\\localhost\\C$\\orbit-no-such-folder"
            yield* Effect.promise(() => fs.symlink(target, path.join(site.project, "lnk"), "dir"))
            const run = facts(command, { cwd: site.project, writable: [site.project] }).pipe(provide(site.project, trusted))
            if (trusted) {
              const found = yield* run
              expect(found.places.map((place) => place.status)).toEqual(["external"])
              expect(directories(found)).toEqual([AbsolutePath.make(target)])
              expect(found.unplaced).toBe(true)
              return
            }
            expect(yield* run.pipe(Effect.flip)).toMatchObject({
              code: "file.spelling", message: FileAccess.shareFailure("lnk/x").message,
            })
          }),
      )
})

const repository = async (folder: string) => {
  await fs.mkdir(path.join(folder, ".git"), { recursive: true })
  await fs.writeFile(path.join(folder, ".git", "HEAD"), "ref: refs/heads/main\n")
}

describe("ShellGuard.facts: a folder only the raw reading found", () => {
  // The drive name is not a disk, so FileAccess refuses it: the call goes on, and the finding says so.
  ;(win ? it.live : it.live.skip)("says an unresolved loose folder as a finding and does not fail the call", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      yield* Effect.gen(function* () {
        const found = yield* facts("Get-Date", { cwd: project, shell: "pwsh", loose: ["HKCU:\\Software"] })
        expect(found.places.map((place) => place.status)).toEqual(["unresolved"])
        expect(found.findings.map((finding) => finding.reason)).toContain("unresolved-path")
      }).pipe(provide(project, true))
    }),
  )
})

describe("ShellGuard.facts: the bare-repository probe", () => {
  const probe = (command: string, cwd: string, root: string) => facts(command, { cwd }).pipe(provide(root, true))
  const why = (found: ShellGuard.Facts) => found.bare.map((item) => item.why)

  it.live("finds nothing in a normal repository, at its root or below it", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      yield* Effect.promise(async () => {
        await repository(project)
        await fs.mkdir(path.join(project, "a", "b"))
      })
      expect((yield* probe("git status", project, project)).bare).toEqual([])
      expect((yield* probe("git status", path.join(project, "a", "b"), project)).bare).toEqual([])
    }),
  )

  for (const indicator of ["HEAD", "objects", "refs"])
    it.live(`flags a folder that holds only ${indicator}`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        yield* Effect.promise(() =>
          indicator === "HEAD"
            ? fs.writeFile(path.join(project, "HEAD"), "ref: x\n")
            : fs.mkdir(path.join(project, indicator)),
        )
        expect(why(yield* probe("git status", project, project))).toEqual(["indicators"])
      }),
    )

  it.live("flags a folder whose .git has no HEAD, and one whose .git/HEAD is a directory", () =>
    Effect.gen(function* () {
      const { project, tmp } = yield* layout
      const other = path.join(tmp, "other")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(project, ".git"))
        await fs.mkdir(path.join(project, "refs"))
        await fs.mkdir(path.join(other, ".git", "HEAD"), { recursive: true })
        await fs.mkdir(path.join(other, "objects"))
      })
      expect(why(yield* probe("git status", project, project))).toEqual(["indicators"])
      expect(why(yield* probe("git status", other, project))).toEqual(["indicators"])
    }),
  )

  it.live("flags a bare-looking ancestor of a nested working folder, as git discovery would find it", () =>
    Effect.gen(function* () {
      const { project, tmp } = yield* layout
      const bare = path.join(tmp, "bare")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(bare, "objects"), { recursive: true })
        await fs.mkdir(path.join(bare, "refs"))
        await fs.mkdir(path.join(bare, "sub"))
        await fs.writeFile(path.join(bare, "HEAD"), "ref: x\n")
      })
      const found = yield* probe("git status", path.join(bare, "sub"), project)
      expect(found.bare).toEqual([{ base: bare, why: "indicators" }])
    }),
  )

  it.live("trusts the .git file of a linked worktree and of a submodule, and no other", () =>
    Effect.gen(function* () {
      const { project, tmp } = yield* layout
      const common = path.join(tmp, "common")
      const worktree = path.join(tmp, "worktree")
      const stray = path.join(tmp, "stray")
      const super_ = path.join(tmp, "super")
      const share = path.join(tmp, "share")
      yield* Effect.promise(async () => {
        await repository(common)
        await fs.mkdir(path.join(common, ".git", "worktrees", "x"), { recursive: true })
        await fs.mkdir(worktree)
        await fs.writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(common, ".git", "worktrees", "x")}\n`)
        await fs.writeFile(path.join(common, ".git", "worktrees", "x", "gitdir"), `${path.join(worktree, ".git")}\n`)
        // A file in a repository can name any folder; only git's own back pointer makes a worktree.
        await fs.mkdir(stray)
        await fs.writeFile(path.join(stray, ".git"), `gitdir: ${common}\n`)
        await repository(super_)
        await fs.mkdir(path.join(super_, ".git", "modules", "m"), { recursive: true })
        await fs.mkdir(path.join(super_, "m"))
        await fs.writeFile(path.join(super_, "m", ".git"), "gitdir: ../.git/modules/m\n")
        await fs.mkdir(share)
        await fs.writeFile(path.join(share, ".git"), "gitdir: //10.255.255.1/s\n")
      })
      expect((yield* probe("git status", worktree, project)).bare).toEqual([])
      expect((yield* probe("git status", path.join(super_, "m"), project)).bare).toEqual([])
      expect(why(yield* probe("git status", stray, project))).toEqual(["unverified-gitdir"])
      // A share named by a .git file is judged by its text, with no connection made.
      const started = Date.now()
      expect(why(yield* probe("git status", share, project))).toEqual(["unverified-gitdir"])
      expect(Date.now() - started).toBeLessThan(3000)
    }),
  )

  it.live("probes the folders a command names: -C, --git-dir and GIT_DIR", () =>
    Effect.gen(function* () {
      const { project, tmp } = yield* layout
      const other = path.join(tmp, "other")
      yield* Effect.promise(async () => {
        await repository(project)
        await fs.mkdir(path.join(other, "objects"), { recursive: true })
        await fs.mkdir(path.join(other, "refs"))
        await fs.writeFile(path.join(other, "HEAD"), "ref: x\n")
      })
      const run = (command: string) => probe(command, project, project)
      expect((yield* run("git -C ../other status")).bare).toEqual([{ base: other, why: "indicators" }])
      // The folder a command changes to is where the next git starts.
      expect((yield* run("cd ../other && git status")).bare).toEqual([{ base: other, why: "indicators" }])
      expect(why(yield* run("git --git-dir=../other/.git status"))).toEqual(["git-dir"])
      expect(why(yield* run("git --git-dir ../other status"))).toEqual(["git-dir"])
      expect(why(yield* run(`GIT_DIR=${slash(other)} git status`))).toEqual(["git-dir"])
      // The repository's own git directory is no finding.
      expect((yield* run("git --git-dir=.git status")).bare).toEqual([])
      const dynamic = yield* run("G=$(mktemp); GIT_DIR=$G; export GIT_DIR; git status")
      expect(dynamic.findings.map((finding) => finding.reason)).toContain("dynamic-git-dir")
    }),
  )

  it.live("reads nothing when the command does not run git", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(project, "objects"))
        await fs.mkdir(path.join(project, "refs"))
        await fs.writeFile(path.join(project, "HEAD"), "ref: x\n")
      })
      expect((yield* probe("ls", project, project)).bare).toEqual([])
      expect(why(yield* probe("git status", project, project))).toEqual(["indicators"])
      expect(why(yield* probe("xargs git status", project, project))).toEqual(["indicators"])
    }),
  )
})

// What the shell request holds, from the analysis and the scanner.
describe("ShellGuard.request", () => {
  const request = (command: string, shell = "sh") =>
    Effect.gen(function* () {
      const ctx = context(process.cwd(), os.homedir(), shell)
      const analysis = yield* analyse(command, ctx)
      const scanned =
        shell === "sh"
          ? { ...(yield* ShellParse.scan(command, shell, ctx.cwd)), bare: yield* ShellParse.bare(command) }
          : undefined
      return { analysis, request: ShellGuard.request(analysis, command, scanned, []) }
    })

  it.live("asks about a redirect with no command by its own statement, with nothing to save", () =>
    Effect.gen(function* () {
      expect((yield* request("> marker")).request).toEqual({ resources: ["> marker"], save: [] })
      // The statement, not the whole text: a saved `printf *` does not cover `> marker`.
      const mixed = (yield* request("printf x; > marker")).request
      expect(mixed?.resources).toEqual(["printf x", "> marker"])
      expect(mixed?.save).toEqual(["printf *"])
    }),
  )

  // A declaration that prints the environment is a request beside any other command, with no save (class 8).
  for (const [command, resources] of [
    ["export -p; ls", ["ls", "export -p"]],
    ["ls; declare -p", ["ls", "declare -p"]],
    ["declare -p && git status", ["git status", "declare -p"]],
    ["export -p | cat", ["cat", "export -p"]],
  ] as const)
    it.live(`holds the printing declaration of ${command} as a request of its own`, () =>
      Effect.gen(function* () {
        const asked = (yield* request(command)).request
        expect(asked?.resources).toEqual([...resources])
        expect(asked?.save).toHaveLength(1)
      }),
    )

  it.live("skips only input that does nothing", () =>
    Effect.gen(function* () {
      for (const command of ["export A=1; cd sub", "# note", "", "A=1", "unset A", "declare -x B=2"])
        expect([command, (yield* request(command)).request]).toEqual([command, undefined])
      // A substitution runs a command, so it is asked about.
      expect((yield* request("A=$(printf x)")).request?.resources).toEqual(["printf x"])
    }),
  )

  it.live("asks about input it cannot read as the whole text and its fragments, with nothing to save", () =>
    Effect.gen(function* () {
      const { analysis, request: asked } = yield* request('printf hello > marker\necho "')
      expect(analysis.opaque).toBeDefined()
      expect(asked?.resources[0]).toBe('printf hello > marker\necho "')
      expect(asked?.save).toEqual([])
      // Wrappers and assignments in front of a fragment do not hide the program from a rule written for it.
      const wrapped = (yield* request("FOO=1 nohup timeout 5 rm x; echo $(true")).request
      expect(wrapped?.resources).toContain("rm x")
    }),
  )

  // Valid bash that the portable scanner once called a syntax error, and input the analysis cannot read: all of it is
  // asked about, and none of it is an error.
  for (const command of [
    "if (true) then echo y; fi",
    "while (true) do echo; done",
    "echo $((1; printf 2))",
    "((echo a); echo b)",
    "printf x; echo $(rm -rf ~)",
  ])
    it.live(`asks about ${JSON.stringify(command)}`, () =>
      Effect.gen(function* () {
        const { request: asked } = yield* request(command)
        expect(asked?.resources[0]).toBe(command)
        expect(asked?.save).toEqual([])
      }),
    )

  // The upgrading note names these as inputs that ask each time; this pins that the analysis reads them as opaque.
  for (const command of [
    "cat <<EOF\n$(printf hello)\nEOF",
    "for f in a b; do printf %s $f; done",
    'greet() { case "$1" in a) printf hello;; *) printf other;; esac; }; greet a',
    '[[ -n <(printf reached > marker) ]]; wait "$!"',
  ])
    it.live(`reads ${JSON.stringify(command)} as opaque, so it asks`, () =>
      Effect.gen(function* () {
        const { analysis, request: asked } = yield* request(command)
        expect(analysis.opaque).toBeDefined()
        expect(asked?.save).toEqual([])
      }),
    )

  it.live("asks about PowerShell the host could not parse as the whole text, without a save", () =>
    Effect.gen(function* () {
      const { analysis, request: asked } = yield* request("Get-ChildItem; Remove-Item x", "pwsh")
      expect(analysis.opaque).toBeDefined()
      expect(asked).toMatchObject({ resources: ["Get-ChildItem; Remove-Item x", "Get-ChildItem", "Remove-Item x"], save: [] })
      // Each fragment also answers to the cmdlet's aliases, so a rule written with one still meets it.
      expect(asked?.aliases?.["Remove-Item x"]).toEqual(expect.arrayContaining(["del x", "ri x"]))
    }),
  )

  // An alias only one edition defines is a spelling of the cmdlet only there. pwsh 7 always has `fhx`, and Windows
  // PowerShell 5.1 does not on every host, so there `fhx` is a program. `lp` is Out-Printer only in 5.1 on Windows.
  for (const [shell, cmdlet, alias, present] of [
    ["pwsh", "Format-Hex", "fhx", true],
    ["powershell", "Format-Hex", "fhx", false],
    ["powershell", "Out-Printer", "lp", win],
    ["pwsh", "Out-Printer", "lp", false],
  ] as const)
    it.live(`${cmdlet} answers to ${present ? "" : "no "}${alias} under ${shell}`, () =>
      Effect.gen(function* () {
        const { request: asked } = yield* request(`Get-ChildItem; ${cmdlet} x`, shell)
        // The control: the fragment has its spellings under both editions.
        expect(asked?.aliases?.[`${cmdlet} x`]).toContain(`${cmdlet.toLowerCase()} x`)
        expect(asked?.aliases?.[`${cmdlet} x`]?.includes(`${alias} x`)).toBe(present)
      }),
    )
})

describe("ShellGuard.authorize", () => {
  const asked: Permission.AssertInput[] = []
  // The rows that read PowerShell's own parse need a host; they skip where there is none.
  const host = Bun.which("pwsh") ?? Bun.which("powershell") ?? undefined
  const real = host ? it.live : it.live.skip
  beforeAll(async () => {
    if (host) await pwshStarted(host)
  }, CORE_STALL_LIMIT)

  // Runs the gate over a project with the given deny rule in force. A request that `denied` matches fails when it is
  // asserted, as a rule would; every other one is recorded as a question.
  // `link` makes `cfg` in the project a link to the folder outside it, which holds a file `s`; the project is then one that
  // nothing trusts, and a link in it that leads out is asked about.
  const run = (
    command: string,
    denied: (input: Permission.AssertInput) => boolean,
    options: { shell?: string; link?: boolean; real?: boolean; env?: Record<string, string> } = {},
  ) =>
    Effect.gen(function* () {
      asked.length = 0
      const { project, outside } = yield* layout
      process.env.ORBIT_GUARD_OUT = outside
      if (options.link) {
        yield* Effect.promise(() => link(outside, path.join(project, "cfg")))
        yield* Effect.promise(() => fs.writeFile(path.join(outside, "s"), "secret"))
      }
      return yield* Effect.gen(function* () {
        const access = yield* FileAccess.Service
        return yield* ShellGuard.authorize({
          command,
          shell: options.shell ?? "sh",
          cwd: yield* access.resolve({ path: project, kind: "directory" }),
          env: options.env ?? {},
          portable: true,
          base: { sessionID },
        })
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(
            LayerNode.group([
              FileAccess.node,
              Permission.node,
              ProjectTrust.node,
              FSUtil.node,
              Location.node,
              PowerShellParse.node,
            ]),
            [
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                ),
              ),
              Permission.node.replace(
                permissionLayer({
                  assert: (input) =>
                    denied(input)
                      ? Effect.fail(
                          new Permission.BlockedError({
                            rules: [],
                            permission: input.action,
                            resources: input.resources,
                          }),
                        )
                      : Effect.sync(() => void asked.push(input)),
                  denied: (input) => Effect.succeed(denied(input)),
                }),
              ),
              ...(options.real ? [] : [PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost))]),
              ...(options.link ? untrustedProjectNodes : []),
            ],
          ),
        ),
        Effect.ensuring(Effect.sync(() => void delete process.env.ORBIT_GUARD_OUT)),
        Effect.exit,
      )
    })

  // permissions-3a-p2, the coordinator's decision of 12 Dec (classes 3 and 4): a script a command starts begins in the
  // folders of that command, every spelling of a folder change moves them, the words of a script Orbit cannot read are
  // placed from where it starts, and where the folder a word is opened from cannot be told the command is asked about as
  // the root of the drive. Each row: whether that root is asked about with no rule in force, and whether a Read deny of
  // `sub/s` refuses the command. Mutations: `nest` without `start` (the nested `cd sub` rows are not refused); no
  // `launchWords` (the `cmd /c type` row is not refused); no `lost` question (every row that asks about the root stops);
  // `peeled` without `builtin` and `command` and `folderChange` without them (those rows are not refused); `changes`
  // without `lost` (the top-level unreadable rows stop asking).
  const root = /^(?:[A-Za-z]:)?\/\*$/
  // Round 19 meets the last parts of sub/s even in placed input. Permission splits at a backslash only on Windows.
  const subS = (input: Permission.AssertInput) =>
    input.action === "Read" &&
    input.resources.some((resource) =>
      input.trailing || input.named
        ? ["s", "sub/s"].includes((win ? slash(resource) : resource).replace(/^(?:\.\/)+/, ""))
        : slash(resource).endsWith("sub/s"),
    )
  for (const [command, rooted, refused] of [
    ["cat s", false, true],
    ["cd sub && bash -c 'cat s'", false, true],
    ["cd sub; sh -c 'cat s'", false, true],
    ["builtin cd sub; cat s", false, true],
    ["command cd sub; cat s", false, true],
    ["cd sub && cmd /c type s", false, true],
    ["cd sub && bash -c 'for f in s; do cat $f; done'", false, true],
    ["pwsh -c 'Get-Content s'", false, true],
    ['cmd /c "cd sub & type s"', true, true],
    ["find . -exec sh -c 'cd sub; cat s' \\;", true, true],
    ["pwsh -EncodedCommand AAAA", true, false],
    ["pwsh -wd sub -c 'Get-Content s'", true, true],
    ["bash -c 'for d in sub; do cd $d; done; cat s'", true, true],
    ["cd - ; cat s", true, true],
    ["popd; cat s", true, true],
    ["eval cd sub; cat s", true, true],
    ["for d in sub; do cd $d; done; cat s", true, true],
    // Input Orbit cannot read (the unknown `$Y`) takes `builtin` and `command` off a folder change too.
    ['builtin cd sub; cat s; echo "$Y"', false, true],
    ['command cd "$X"; cat s', true, true],
    ['cd "$X"; cat s', true, true],
    ['bash -c "$S"', true, false],
    // Each change that leads somewhere unknown in input Orbit cannot read: `popd`, a bare `cd` and `cd -`.
    ['popd; cat s; echo "$Y"', true, true],
    ['cd; cat s; echo "$Y"', true, true],
    ['cd -; cat s; echo "$Y"', true, true],
    // A script Orbit cannot read that changes folder by `cmd`'s own `cd..`; a word it is handed that is built as it runs: a
    // `cmd` variable, and another user's home folder.
    ['cmd /c "cd.. & type s"', true, true],
    ["cmd /c type %X%", true, false],
    ["wsl cat ~root/s", true, false],
    // An absolute word after a change that leads somewhere unknown is still placed where it is, with no question.
    ["popd; /usr/bin/wsl /bin/cat /etc/hostname", false, false],
    // A folder a wrapper's option names, which Orbit does not read, that is a Windows share: it is never asked the disk
    // (class 6), so the folders cannot be told. Elsewhere `//host` is a folder from the root. The raw-fragment scan of the
    // decision of 13 Dec meets `s` as a trailing path on every platform. Mutation: `close` without the share check (the
    // share is looked up, and the row is placed).
    ["env -C //host/share cat s", process.platform === "win32", true],
    // Test gate on db619fec. Git Bash opens a share through /proc/sys, so that spelling of an option folder leaves the
    // folders untold too (mutation: `share` by its leading separators alone, the row is placed). An option folder built as
    // the command runs leaves them untold (mutation: no `optionMoves(...).lost`, the row is placed from where it starts).
    ["env -C /proc/sys/Device/Mup/host/share cat s", process.platform === "win32", true],
    ['env -C "$X" cat s; eval x', true, true],
    // Test gate on 08332ff8: `.` of the null device runs no code, so the folders stay told (mutation: `pieceKind` taking
    // every `.` for code run unread in the shell, the root is asked about). The raw-fragment scan of the decision of 13
    // Dec meets `s` as a trailing path whatever the folders are; "places no word from a folder" below pins that the
    // placed words do not reach `sub`.
    ['echo "$Y"; . /dev/null; cat s', false, true],
    // Test gate on 08332ff8: a script nested deeper than Orbit reads leaves the folders untold, so the root is asked about
    // (mutation: `callsUnread` without `deep`, the row asks nothing about the root).
    [`bash -c "sh -c 'bash -c \\"sh -c ls\\"'"`, true, false],
  ] as const)
    it.live(`places a word from the folder its script starts in, or asks: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false)
        const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
        const denied = yield* run(command, subS)
        expect([external.some((resource) => root.test(slash(resource))), Exit.isFailure(denied)]).toEqual([rooted, refused])
      }),
    )
  // The coordinator's decision of 12 Dec after review round 7 ("bounded" is an allowlist): a `cd` that `CDPATH`, in the
  // environment or assigned in the text, or `cdable_vars` may send to another folder leaves the folders untold, so the deny
  // meets `s` as a trailing path; with neither, `cd y` into a folder that is not there leaves the shell where it is. A
  // script handed to another shell that sources code leaves that shell's folders untold too, and a program named by a
  // pattern may be `cd` itself. Mutations: no `LOOKUP` (the two text rows are placed from the project and run); the
  // environment's `CDPATH` not read (the third row runs); no `caller` check of the handed scripts (the `bash -c` row
  // runs); `callsUnread` false (the pattern row runs).
  for (const [command, env, refused] of [
    ["CDPATH=x; for i in 1 2; do cat s; cd y; done", {}, true],
    ["shopt -s cdable_vars; for i in 1 2; do cat s; cd y; done", {}, true],
    ["for i in 1 2; do cat s; cd y; done", { CDPATH: "x" }, true],
    // The raw-fragment scan meets `s` as a trailing path here too; "places no word from a folder" below pins that this
    // row's placed words stay in the project's folder.
    ["for i in 1 2; do cat s; cd y; done", {}, true],
    ['echo "$Y"; bash -c ". ./x.sh; cat s"', {}, true],
    ["./c* sub; cat s", {}, true],
  ] as const)
    it.live(`leaves the folders untold where a cd can be sent elsewhere: ${command} ${JSON.stringify(env)}`, () =>
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* run(command, subS, { env }))).toBe(refused)
      }),
    )
  // permissions-3a-p2, the coordinator's decision of 12 Dec after review round 5 (classes 3 and 4): Orbit places the words
  // of straight-line code only, and a command with a folder change or code Orbit does not read in any other construct
  // cannot be placed, so its shell request is `unplaced` (decided in the owner's order of 14 Oct). Each row: whether the
  // shell request is unplaced, and whether a Read deny of `sub/s` still refuses the command, for the words Orbit places
  // from every folder the input can reach (the decision after review round 6), or meets as a trailing path where those
  // cannot be told. The first block is the reviewer's round-5 commands and every member of the construct list; the
  // second, the straight-line and folder-keeping controls, which are placed.
  //
  // Mutations: `enclosed` never set (every loop, `if`, subshell and substitution row with a change is placed); `UNREAD`
  // without `eval` (the `eval` rows are placed); `unplaced` false for opaque input (`unreadText` returns false: the
  // function, `case`, brace, `select` and dynamic-head rows are placed); `runs` that does not look through `command` and
  // `builtin` (`command bash -c` and `builtin eval` are placed).
  //
  // Round 19 refuses a mention of s even in the placed controls. The placement checks below exclude named probes.
  const anyShell = (input: Permission.AssertInput) => input.action === "Bash"
  const unplacedRows: ReadonlyArray<readonly [string, boolean, boolean]> = [
    // A word before a folder change in a loop body runs from the new folder on the next pass.
    ["for i in 1 2; do cat s; cd sub; done", true, true],
    ["for i in 1 2; do bash -c 'cat s'; cd sub; done", true, true],
    ["while true; do cat s; cd sub; done", true, true],
    ["until false; do cat s; cd sub; done", true, true],
    ["for i in 1 2; do cat s; pushd sub; done", true, true],
    ["for i in 1 2; do cat s; builtin cd sub; done", true, true],
    ["for i in 1 2; do cat s; cd ..; done", true, true],
    ["for i in 1 2; do cat s; cd sub | true; done", true, true],
    // A change in a condition, an `if`, a subshell or a substitution.
    ["if true; then cd sub; fi; cat s", true, true],
    ["if cd sub; then cat s; fi", true, true],
    ["(cd sub; cat s)", true, true],
    ["x=$(cd sub; cat s)", true, true],
    // Code Orbit does not read: `find -execdir` runs in each match's folder, and the rest is handed on unread.
    ["find . -name s -execdir cat s \\;", true, true],
    ["find . -exec cat sub/s \\;", true, true],
    ["find . -ok cat s \\;", true, true],
    ["command bash -c 'cat sub/s'", true, true],
    ["cd sub && command bash -c 'cat s'", true, true],
    ["command -p sh -c 'cat sub/s'", true, true],
    ["builtin eval 'cat sub/s'", true, true],
    ["trap 'cat sub/s' EXIT", true, true],
    ["eval 'cat sub/s'", true, true],
    ["eval cd sub; cat s", true, true],
    // A script run in the shell itself may change folder as `cd` does, so the folders cannot be told and the deny meets
    // `s` as a trailing path (the coordinator's decision after review round 7: "bounded" is an allowlist). Mutation:
    // `callsUnread` false (these rows, the `alias`, `"$X"` and backtick `eval` rows run).
    ["source x.sh; cat s", true, true],
    [". x.sh; cat s", true, true],
    ["bash <<< 'cat sub/s'", true, true],
    ["echo 'cat sub/s' | bash", true, true],
    ["cat <<'EOF' | sh\ncat sub/s\nEOF", true, true],
    ["echo 'open(1)' | python3", true, false],
    ["node <<< 'x'", true, false],
    ["ls | xargs cat", true, false],
    ["alias c=cd; cat s", true, true],
    ["env -C sub cat s", true, true],
    // Constructs the analysis does not walk (a function, `case`, a brace group, `select`) and a program named as it runs.
    ["f() { cd sub; }; f; cat s", true, true],
    ["case x in x) cd sub;; esac; cat s", true, true],
    ["{ cd sub; cat s; }", true, true],
    ["select x in a; do cd sub; done; cat s", true, true],
    ['"$X" sub; cat s', true, true],
    ['cat s; echo "$(cd sub; pwd)"', true, true],
    // Each other member of the lists: a program named by a pattern, the rest of the code-running programs, a script
    // nested deeper than Orbit reads.
    ["./c* sub; cat s", true, true],
    ["ls | parallel cat", true, false],
    ["fc -s", true, false],
    ["chroot sub cat s", true, true],
    ["coproc cat s", true, true],
    [`bash -c "sh -c 'bash -c \\"sh -c ls\\"'"`, true, false],
    // Input the analysis cannot walk (an unknown variable), with each kind of piece that moves or runs unread code.
    ['echo "$Y"; eval x', true, false],
    ['echo "$Y"; bash x.sh', true, false],
    ['echo "$Y"; python3 x.py', true, false],
    ['echo "$Y"; . x.sh', true, false],
    ['echo "$Y"; find . -exec cat s \\;', true, true],
    ['echo "$Y"; X=1 cd sub; cat s', true, true],
    // Test gate on a115baa7: a piece after `&&` and one in a backtick substitution are pieces of their own, and a change
    // that leads somewhere unknown in input Orbit reads (`popd`, `cd -`) cannot be placed either. Mutations: the split
    // without `&` or without the backtick, and `unplacedInput` without `lost`, each place one of these rows.
    ['echo "$Y" && cd sub && cat s', true, true],
    ['echo "$Y" `eval cat s`', true, true],
    ["popd; cat s", true, true],
    ["cd - ; cat s", true, true],
    // Test gate on db619fec. Mutations: no `-okdir` in `EXECDIR` (the folders are closed, and `s` is not met); no
    // `--chdir=` form in `optionMoves` (`sub` is not reached); words split at blanks alone (the quoted folder is not
    // reached); no `redirected` (`<s` names no file); the quoted scripts read one level deep, or not read again inside
    // (the doubly piped script's `s` is not met).
    ["find . -name s -okdir cat s \\;", true, true],
    ["env --chdir=sub cat s", true, true],
    ["env -C 'sub' cat s", true, true],
    ["for i in 1 2; do cat <s; cd sub; done", true, true],
    [`for i in 1 2; do echo "bash -c 'cat s'" | bash; cd sub; done`, true, true],
    // Test gate on 08332ff8: `eval` of a word that holds no script runs it as a command Orbit does not read, here `cd`
    // to the home folder (mutation: `readCode` without the script check, the row is placed from the session folder and
    // runs).
    ["for i in 1 2; do cat s; eval cd; done", true, true],
    // `chroot`'s folder is its first operand, after its options (mutation: `optionValues` taking the first word, the
    // option, for the folder, so `sub` is not reached).
    ["chroot --userspec=u sub cat s", true, true],
    // A short option fused to its value, a long one by a prefix of its name, and a value that is a wildcard, which leaves
    // the folders untold (mutations: `optionValues` without the fused short form, or without prefixes; `optionMoves`
    // taking a wildcard value for no change at all; each row is placed from the session folder and runs).
    ["env -Csub cat s", true, true],
    ["env --chd=sub cat s", true, true],
    ["env -C su* cat s", true, true],
  ]
  const placedRows: ReadonlyArray<readonly [string, boolean]> = [
    ["cat s", true],
    ["cat sub/s", true],
    ["cd sub && cat s", true],
    ["cd sub; cat s | wc -l", true],
    ["cd sub || exit 1; cat s", true],
    ["cd sub; for i in 1 2; do cat s; done", true],
    ["for i in 1 2; do cat sub/s; done", true],
    ["for i in 1 2; do bash -c 'cd sub; cat s'; done", true],
    ["if test -f s; then cat sub/s; fi", true],
    ["(cat sub/s)", true],
    ["command -v bash && cat sub/s", true],
    ["cd sub && bash -c 'cd ..; cat sub/s'", true],
    ["find . -name s", true],
    ["python3 x.py < s", true],
    // Input the analysis cannot walk that changes no folder and runs nothing unread: each word is placed from the one
    // folder it can run in.
    ["for f in *; do wc -l $f; done", false],
    ['echo "$Y"; cat sub/s', true],
    // A substitution is a piece of its own, not a program named by a variable.
    ["cat <<EOF\n$(printf hello)\nEOF", false],
    ['echo "$Y"; find . -name s', true],
    // Test gate on db619fec: the words of a command Orbit places are not read again as words of one it cannot (mutation:
    // `scripts` for every input, `echo`'s word is met).
    ["echo /sub/s", false],
  ]
  for (const [command, unplaced, refused] of unplacedRows)
    it.live(`cannot place a word in a construct whose order or folder it does not model: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false)
        const shell = asked.filter(anyShell)
        const denied = yield* run(command, subS)
        expect([shell.length === 1 && shell[0]!.unplaced === true, Exit.isFailure(denied)]).toEqual([unplaced, refused])
        // The request is the whole text and its fragments, with no "always".
        expect(shell[0]?.save ?? []).toEqual([])
        expect(shell[0]?.resources).toContain(command.trim())
        // The request says why (mutation: the `unplaced` finding left out).
        expect(shell[0]?.metadata?.findings).toContainEqual(expect.objectContaining({ reason: "unplaced" }))
      }),
    )
  for (const [command, refused] of placedRows)
    it.live(`places a word in straight-line code or a construct that keeps its folder: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false)
        const unplaced = asked.filter(anyShell).some((input) => input.unplaced === true)
        const denied = yield* run(command, subS)
        expect([unplaced, Exit.isFailure(denied)]).toEqual([false, refused])
      }),
    )
  // The rows above that the folders an input can reach did not refuse before the raw-fragment scan (13 Dec), each under a
  // deny of `sub/s` (`sub/n` for an Edit) that a placed word meets and a trailing one does not: no placed word reaches
  // `sub`, so the folders stay as exact as they were. Mutations: those of each row's own comment above (a `cd ..` loop
  // closed into `sub`, `cd y` taken for a folder that is not there, `-ok` taken for `-execdir`).
  const placedOnly =
    (file: string, action: "Read" | "Edit") => (input: Permission.AssertInput) =>
      input.action === action && !input.named && !input.trailing && input.resources.some((resource) => slash(resource).endsWith(`sub/${file}`))
  for (const [command, shell, file, action] of [
    ['echo "$Y"; . /dev/null; cat s', "sh", "s", "Read"],
    ["for i in 1 2; do cat s; cd y; done", "sh", "s", "Read"],
    ["for i in 1 2; do cat s; cd ..; done", "sh", "s", "Read"],
    ["find . -ok cat s \\;", "sh", "s", "Read"],
    ["coproc cat s", "sh", "s", "Read"],
    ['echo "$Y"; find . -exec cat s \\;', "sh", "s", "Read"],
    ["Get-Content s; sl other", "pwsh", "s", "Read"],
    ["for i in 1 2; do echo x > n; cd a; done", "sh", "n", "Edit"],
    ["for i in 1 2; do cat n; cd sub; done", "sh", "n", "Edit"],
  ] as const)
    it.live(`places no word from a folder the input cannot reach: ${command}`, () =>
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* run(command, placedOnly(file, action), { shell }))).toBe(false)
      }),
    )
  // The same in PowerShell, through its own parse: a block may run after a later `Set-Location`, and a call on a block or
  // a variable, Invoke-Expression, a script (by `.ps1` or by a path without a program's extension, dot-sourced or not),
  // `cd..`, the .NET location calls and a process or job with a folder of its own run code Orbit does not read. The
  // controls change no location, or change it with no block, or run a program by its path. Mutations: no block rule (the
  // first three rows are placed); no path rule (`.\build` and `. .\env` are placed).
  for (const [command, unplaced] of [
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub }", true],
    ["1..2 | ForEach-Object { Get-Content s; Set-Location sub }", true],
    ["Set-Location sub; Get-ChildItem | ForEach-Object { Get-Content s }", true],
    ["Invoke-Expression 'Get-Content sub/s'", true],
    ["& { Set-Location sub }; Get-Content s", true],
    [". ./x.ps1; Get-Content s", true],
    ["./x.ps1; Get-Content s", true],
    // PowerShell finds `.\build` as `build.ps1`, whose `Set-Location` outlives it; a program by its path is the control.
    [String.raw`.\build; Get-Content s`, true],
    [String.raw`. .\env; Get-Content s`, true],
    [String.raw`.\tool.exe; Get-Content s`, false],
    ["cd..; Get-Content s", true],
    ["$ExecutionContext.SessionState.Path.SetLocation('sub'); Get-Content s", true],
    ["Start-Process cmd -ArgumentList '/c type s' -WorkingDirectory sub", true],
    ["Start-Job { Get-Content s }", true],
    ["Start-ThreadJob { Get-Content s }", true],
    ["Invoke-Command { Get-Content s }", true],
    ["Set-Alias g Set-Location; g sub; Get-Content s", true],
    ["New-Alias g Set-Location; g sub; Get-Content s", true],
    ["1..2 | ForEach-Object -Parallel { Get-Content s }", true],
    ['cmd /c "cd sub & type s"', true],
    ["Set-Location sub; Get-Content s", false],
    ["Get-ChildItem | ForEach-Object { Get-Content sub/s }", false],
    ["foreach ($i in 1,2) { Get-Content sub/s }", false],
    // Test gate on a115baa7: a script by its `.ps1` name alone (found on `PATH`, its `Set-Location` outlives it) and a call
    // on a variable. Mutations: no `.ps1` rule, no `dynamic` rule.
    ["x.ps1; Get-Content s", true],
    ["& $x; Get-Content s", true],
  ] as const)
    real(`places PowerShell only where no block can run after a location change: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: host!, real: true })
        expect(asked.filter(anyShell).some((input) => input.unplaced === true)).toBe(unplaced)
      }),
    )
  // A call on a variable runs code in the shell itself that Orbit does not read, which may change folder, so the folders
  // its words are opened from cannot be told and the root is asked about, alone or beside another command (the
  // coordinator's decision after review round 7: "bounded" is an allowlist; this replaces the test gate's row on
  // db619fec, where a lone call was bounded). Mutation: `runsUnread` without the `dynamic` rule (both rows are placed).
  for (const [command, rooted] of [
    ["& $x sub", true],
    ["& $x; Get-Content s", true],
  ] as const)
    real(`asks about the root after a call on a variable: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: host!, real: true })
        const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
        expect(external.some((resource) => root.test(slash(resource)))).toBe(rooted)
      }),
    )
  // PowerShell input Orbit cannot read (no parse host here): placed from where it starts only while no piece of it
  // changes location or runs code Orbit does not read.
  for (const [command, unplaced] of [
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub }", true],
    ["Get-Content s; sl sub", true],
    ["& $x; Get-Content s", true],
    ["iex 'Get-Content s'", true],
    ["$x = Set-Location sub; Get-Content s", true],
    ["cd..; Get-Content s", true],
    ["./x.ps1; Get-Content s", true],
    ["$ExecutionContext.SessionState.Path.SetLocation('sub'); Get-Content s", true],
    ["Get-Content sub/s", false],
    ["$x = Get-Content s", false],
    // Test gate on a115baa7: dot-sourcing a script by a path with no `.ps1`, and a line continued with a backtick, whose
    // next line is a word of the same command, not a command of its own. Mutations: no `.` head rule (the first is
    // placed); no continuation join (the second asks).
    [String.raw`. .\env; Get-Content s`, true],
    ["Write-Output `\ncd", false],
    // Test gate on 08332ff8: PowerShell 7's `&&` runs its commands in an order Orbit does not place, though it shows all
    // the code (mutation: `unreadText` without its `&` rule, the `Set-Location` after `&&` is not read and the row is
    // placed).
    ["Get-Content s && Set-Location sub", true],
    // A script by a path with no program's extension, which PowerShell finds as `<path>.ps1` (mutation: `pieceKind`
    // without the path rule, the row is placed).
    [String.raw`.\build; Get-Content s`, true],
  ] as const)
    it.live(`places unread PowerShell only where nothing in it moves: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: "pwsh" })
        expect(asked.filter(anyShell).some((input) => input.unplaced === true)).toBe(unplaced)
      }),
    )

  // The same input under a Read deny of `sub/s`: each word is placed from every folder the input can reach, so the deny
  // meets it whatever the order its pieces run in (the coordinator's decision of 12 Dec after review round 6).
  for (const [command, refused] of [
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub }", true],
    ["Get-Content s; sl sub", true],
    ["$x = Set-Location sub; Get-Content s", true],
    ["iex 'Get-Content sub/s'", true],
    // A word whose folder cannot be told is met as a trailing path, split at PowerShell's backslash on every host.
    // Mutation: the words of PowerShell not given `/` off Windows (`native`: the row runs on Linux and macOS).
    ["Pop-Location; Get-Content sub\\s", true],
    ["Get-Content s; sl other", true],
    // Test gate on db619fec: a folder a program is started in (`-wd`, `-WorkingDirectory`) is one a word may be opened
    // from, in PowerShell's spelling on every host. Mutations: no `-wd` in `CHDIR`; the option folders not given `/` off
    // Windows (`native`: the second row runs on Linux and macOS).
    ["Get-Content s; sl other; Start-Process x -wd sub", true],
    ["Get-Content s; sl other; Start-Process x -WorkingDirectory .\\sub", true],
    // Test gate on 08332ff8: PowerShell's call operator may run a script in the shell itself, and a .NET call may change
    // the process's folder, so the folders are untold (mutations: `unreadText` taking every `&` for a job, the first row
    // runs; `LOCATION_API` without `CurrentDirectory`, the second row runs).
    ["& .\\go.ps1; Get-Content s", true],
    ["[System.IO.Directory]::SetCurrentDirectory('sub'); Get-Content s", true],
    // A folder option of a cmdlet named by its alias (mutation: `folderOptions` by the name as written, `saps` has no
    // entry and `sub` is not reached).
    ["Get-Content s; sl other; saps x -wd sub", true],
    // A parameter by a prefix of its name (mutation: `optionValues` taking PowerShell parameters by their whole names only,
    // `-Work` names nothing and `sub` is not reached).
    ["Get-Content s; sl other; Start-Process x -Work sub", true],
    ["Get-Content s", true],
  ] as const)
    it.live(`meets a deny from every folder unread PowerShell can reach: ${command}`, () =>
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* run(command, subS, { shell: "pwsh" }))).toBe(refused)
      }),
    )
  // Test gate on 08332ff8 (classes 3 and 4): a script the shell runs in itself is a file it reads, so a Read deny of it
  // refuses the command whether Orbit reads the input or not, as the analysis refuses it: bash's `.` and `source`, and
  // PowerShell's `.`, `&` and a script named by its path. Round 19 also refuses a Bash program named by its path.
  // Check extraction separately so a named probe cannot mask a missing script read.
  const goScript = (input: Permission.AssertInput) =>
    input.action === "Read" && input.resources.some((resource) => /go\.(?:sh|ps1)$/.test(slash(resource)))
  for (const [command, shell, parsed, read] of [
    ['echo "$Y"; . ./go.sh', "bash", false, true],
    ['echo "$Y"; source ./go.sh', "bash", false, true],
    ['echo "$Y"; ./go.sh', "bash", false, false],
    [". ./go.sh; cat s", "bash", false, true],
    ["./go.sh; cat s", "bash", false, false],
    [String.raw`. .\go.ps1; Get-Content s`, "pwsh", false, true],
    [String.raw`& .\go.ps1; Get-Content s`, "pwsh", false, true],
    [String.raw`.\go.ps1; Get-Content s`, "pwsh", false, true],
    ["Get-Content s", "pwsh", false, false],
    [String.raw`. .\go.ps1; Get-Content s`, "pwsh", true, true],
    [String.raw`& .\go.ps1; Get-Content s`, "pwsh", true, true],
    [String.raw`.\go.ps1; Get-Content s`, "pwsh", true, true],
  ] as const)
    (parsed ? real : it.live)(`meets a Read deny of a script the shell runs in itself${parsed ? " (parsed)" : ""}: ${command}`, () =>
      Effect.gen(function* () {
        const options = parsed ? { shell: host!, real: true } : { shell }
        const extracted = yield* run(command, (input) => !input.named && goScript(input), options)
        expect(Exit.isFailure(extracted)).toBe(read)
        expect(Exit.isFailure(yield* run(command, goScript, options))).toBe(command.includes("go."))
      }),
    )
  // A file such input writes meets an Edit deny from every folder it can reach, and as a trailing path where those
  // cannot be told: a file a command writes by the analysis, and the target of a write redirect in the text. Mutations:
  // the analysis's written files left out (the `touch` row runs); the redirect targets left out (the `cd "$X"` row runs,
  // since the analysis cannot walk it).
  const subN = (input: Permission.AssertInput) =>
    input.action === "Edit" &&
    input.resources.some((resource) =>
      input.trailing || input.named ? ["n", "sub/n"].includes(slash(resource)) : slash(resource).endsWith("sub/n"),
    )
  for (const [command, refused] of [
    ["for i in 1 2; do touch n; cd sub; done", true],
    ["for i in 1 2; do echo x > n; cd sub; done", true],
    ['cd "$X"; echo x > n', true],
    ["for i in 1 2; do echo x > n; cd a; done", true],
    // Test gate on db619fec: a file the input reads is no file it writes (mutation: the analysis's operands taken whatever
    // their role, the `cat` row is refused).
    ["for i in 1 2; do cat n; cd sub; done", true],
  ] as const)
    it.live(`meets an Edit deny of a file unplaced input writes: ${command}`, () =>
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* run(command, subN))).toBe(refused)
      }),
    )
  // Test gate on db619fec. The deny is matched as written here, with a backslash a separator only on Windows, so a word
  // that keeps PowerShell's backslash off Windows is not taken for `sub/n` by the test. A redirect target is read in
  // PowerShell's spelling on every host (mutation: the redirect targets not given `/` off Windows, the first row runs on
  // Linux and macOS), and a glob a command writes is placed as the folder it names (mutation: its spelling for its
  // literal folder, the second row runs).
  const subNative = (input: Permission.AssertInput) =>
    input.action === "Edit" &&
    input.resources.some((resource) => {
      const spelled = win ? slash(resource) : resource
      return input.trailing ? ["n", "sub/n"].includes(spelled) : spelled.endsWith("sub/n")
    })
  for (const [command, shell, refused] of [
    ['"x" > sub\\n; sl other', "pwsh", true],
    ["for i in 1 2; do rm -f n/*.tmp; cd sub; done", "sh", true],
  ] as const)
    it.live(`meets an Edit deny where PowerShell or a glob names the file: ${command}`, () =>
      Effect.gen(function* () {
        const deny = shell === "sh" ? (input: Permission.AssertInput) => input.action === "Edit" && input.resources.some((resource) => slash(resource) === "sub/n") : subNative
        expect(Exit.isFailure(yield* run(command, deny, { shell }))).toBe(refused)
      }),
    )
  // Test gate on 15b19cee (fix round 20): every wildcard argument is probed as a pattern once per folder and role. A
  // wildcard a placed command writes is an Edit pattern from the folder its scope is in, even though the same argument
  // is also probed as a Read pattern (mutations: the operand's role taken as a read; the probes made distinct by folder
  // and word alone, so the later Read probe of `*` replaces the Edit one: the `rm` row runs). A wildcard argument with no
  // file role is a Read pattern from its scope's folder (mutations: only known readers probed, or every scope taken as
  // the working folder: the `echo *` row runs), and a word that is no wildcard is placed as a name, not probed as a
  // pattern (mutation: every argument probed as a pattern, the `echo n` row is refused).
  const subPattern = (action: string, name: string) => (input: Permission.AssertInput) =>
    input.action === action &&
    input.glob === true &&
    input.named !== true &&
    input.resources.some((resource) => slash(resource).endsWith(`sub/${name}`))
  for (const [command, action, name, refused] of [
    ["cd sub && rm -f *", "Edit", "*", true],
    ["cd sub && echo *", "Read", "*", true],
    ["cd sub && echo n", "Read", "n", false],
  ] as const)
    it.live(`probes each wildcard argument as a pattern of its role: ${command}`, () =>
      Effect.gen(function* () {
        expect(Exit.isFailure(yield* run(command, subPattern(action, name)))).toBe(refused)
      }),
    )
  // A wildcard is probed from every folder the shell may be in when it runs: after `cd sub;` that is `sub`, and the
  // working folder too where the change fails (mutation: the probes made distinct by role and word alone, so the probe
  // from `sub` replaces the one from the working folder and the command runs).
  it.live("probes a wildcard argument from each folder the shell may be in", () =>
    Effect.gen(function* () {
      const working = (input: Permission.AssertInput) =>
        input.action === "Read" &&
        input.glob === true &&
        input.named !== true &&
        input.resources.some((resource) => slash(resource) === "*")
      expect(Exit.isFailure(yield* run("cd sub; echo *", working))).toBe(true)
    }),
  )
  // Test gate on db619fec: the same for a word PowerShell reads, and for a folder a program is started in, each matched
  // as written with only the probe that names it: a word whose folder cannot be told is met as a trailing path in
  // PowerShell's spelling (mutation: the words not given `/` off Windows, the trailing word keeps its backslash), and a
  // word is placed from a `chroot` folder in that spelling (mutation: the option folders not given `/` off Windows, `sub`
  // is not reached). Both rows decide only on Linux and macOS, where CI runs them.
  const spelled = (resource: string) => (win ? slash(resource) : resource)
  for (const [command, denied] of [
    ["Pop-Location; Get-Content deep\\s", (input: Permission.AssertInput) => input.trailing === true && input.resources.some((resource) => spelled(resource) === "deep/s")],
    ["Get-Content s; sl other; chroot .\\sub x", (input: Permission.AssertInput) => input.trailing !== true && input.resources.some((resource) => spelled(resource) === "sub/s")],
  ] as const)
    it.live(`meets a deny of a word or folder in PowerShell's spelling: ${command}`, () =>
      Effect.gen(function* () {
        const exit = yield* run(command, (input) => input.action === "Read" && denied(input), { shell: "pwsh" })
        expect(Exit.isFailure(exit)).toBe(true)
      }),
    )
  // Test gate on db619fec: a word that names no file is not probed in input Orbit cannot place: the empty word a bare
  // redirect leaves, one built as it runs, `cmd`'s own switch, the null device, and a file written under a name built as
  // it runs. Each row records every Read and Edit check, refuses none, and finds none of them (the working folder itself,
  // a `$`, a drive's root or `/c`, the null device). Mutations: each filter on the words left out (`""`, `$`, `/c`, the
  // null device, the redirect targets' filter, the dynamic write operands), so that word is probed.
  const noFile = (resource: string) =>
    resource === "." ||
    resource.includes("$") ||
    resource.includes("<unknown>") ||
    /^(?:[A-Za-z]:)?\/c?$/i.test(resource) ||
    resource.endsWith("dev/null")
  for (const command of [
    "for i in 1 2; do echo x > /dev/null; cd sub; done",
    "for i in 1 2; do bash -c 'cat $X'; cd sub; done",
    "for i in 1 2; do cmd /c type s; cd sub; done",
    'for i in 1 2; do echo x > "$HOME/n"; cd sub; done',
  ])
    it.live(`probes no word that names no file: ${command}`, () =>
      Effect.gen(function* () {
        const seen: string[] = []
        const recorded = (input: Permission.AssertInput) => {
          if (input.action === "Read" || input.action === "Edit") seen.push(...input.resources.map(slash))
          return false
        }
        expect(Exit.isFailure(yield* run(command, recorded))).toBe(false)
        expect(seen.filter(noFile)).toEqual([])
      }),
    )
  // Test gate on daf69966: the raw-fragment scan (the decision of 13 Dec after review round 8) reads a name that only it
  // finds, in an assignment Orbit does not place, in each of its spellings: as PowerShell joins two strings (a quote is a
  // cut: mutation, the reading with quotes as cuts left out), with PowerShell's backtick escape (mutation: only the
  // backslash read as an escape), with a bash escape beside quotes (mutation: the reading with quotes taken out keeps
  // its escapes), and a wildcard as a pattern of names (mutation: a wildcard fragment probed as a plain name).
  for (const [command, shell, name, glob] of [
    ["foreach ($i in 1,2) { $f = 's.txt'+''; Get-Content $f; Set-Location sub }", "pwsh", "s.txt", false],
    ['foreach ($i in 1,2) { $f = "s`.txt"; Get-Content $f; Set-Location sub }', "pwsh", "s.txt", false],
    ["for i in 1 2; do X='s'\\.txt; cat \"$X\"; cd sub; done", "sh", "s.txt", false],
    ["for i in 1 2; do X='s.t*'; cat $X; cd sub; done", "sh", "s.t*", true],
  ] as const)
    it.live(`meets a fragment only the raw scan reads: ${command}`, () =>
      Effect.gen(function* () {
        const met = (input: Permission.AssertInput) =>
          input.action === "Read" &&
          input.named === true &&
          (input.glob === true) === glob &&
          input.resources.some((resource) => slash(resource) === name)
        expect(Exit.isFailure(yield* run(command, met, { shell }))).toBe(true)
      }),
    )
  // PowerShell input Orbit cannot read (no parse host here): `Pop-Location`, `Set-Location -` and `Set-Location +` lead
  // somewhere unknown, and so does `$PWD`, which is wherever an earlier change led.
  for (const command of [
    "Pop-Location; Get-Content s",
    "Set-Location -; Get-Content s",
    "Set-Location +; Get-Content s",
    "Set-Location sub; Set-Location $PWD\\x; Get-Content s",
  ])
    it.live(`asks about the root after an unknown PowerShell change in unread input: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: "pwsh" })
        const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
        expect(external.some((resource) => root.test(slash(resource)))).toBe(true)
      }),
    )
  // Test gate on 08332ff8: `-LiteralPath` takes a wildcard as written, so the change names one folder (here none that is
  // there) and leaves the folders told (mutation: `changes` reading a wildcard `-LiteralPath` as a pattern, the folders
  // are untold and the root is asked about).
  it.live("leaves the folders told after a location change to a -LiteralPath with a wildcard", () =>
    Effect.gen(function* () {
      yield* run("foreach ($i in 1,2) { Get-Content s; Set-Location -LiteralPath:pl*n }", () => false, { shell: "pwsh" })
      const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
      expect(external.some((resource) => root.test(slash(resource)))).toBe(false)
    }),
  )
  // Test gate on 08332ff8: a process PowerShell starts cannot move its shell, so unread input beside it keeps the folders
  // told and asks nothing about the root (mutation: `pieceKind` taking Start-Process for code run in the shell itself).
  it.live("leaves the folders told beside a process unread PowerShell starts", () =>
    Effect.gen(function* () {
      yield* run("Start-Process notepad; Get-Content s", () => false, { shell: "pwsh" })
      const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
      expect(external.some((resource) => root.test(slash(resource)))).toBe(false)
    }),
  )
  // A null device the script writes to is no file it opens: it adds no question.
  it.live("places no word for the null device of a script Orbit cannot read", () =>
    Effect.gen(function* () {
      yield* run("cmd /c \"type s > /dev/null\"", () => false)
      expect(asked.filter((input) => input.action === "external_directory")).toEqual([])
    }),
  )
  // The same through PowerShell's own parse: `$PWD` and a target the pipeline gives (even with a stack name) lead somewhere
  // unknown, while a bare `Set-Location` goes home, which needs no question about the root.
  for (const [command, rooted] of [
    ["Set-Location sub; Set-Location $PWD; Get-Content s", true],
    ["Get-Item sub | Set-Location; Get-Content s", true],
    ["Get-Item sub | Set-Location -StackName st; Get-Content s", true],
    ["Set-Location; Get-Content s", false],
  ] as const)
    real(`asks about the root only where a PowerShell change leads somewhere unknown: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: host!, real: true })
        const external = asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources)
        expect(external.some((resource) => root.test(slash(resource)))).toBe(rooted)
      }),
    )

  // A path or module spelling of a location cmdlet names a program or script of the folder, and code in a location
  // cmdlet's arguments runs, so neither drops out of the shell request (a person's or an organization's `Bash * deny` sees
  // it). The plain cmdlet and its aliases are the control: they run no program and make no request.
  const anyBash = (input: Permission.AssertInput) => input.action === "Bash"
  for (const command of [
    String.raw`scripts\Set-Location .`,
    String.raw`scripts\Push-Location .`,
    String.raw`scripts\Pop-Location`,
    String.raw`& 'scripts\Set-Location' .`,
    String.raw`. 'scripts\Push-Location'`,
    String.raw`Some.Module\Set-Location .`,
  ])
    real(`a location spelling that runs code is denied by a Bash deny: ${command}`, () =>
      Effect.gen(function* () {
        const exit = yield* run(command, anyBash, { shell: host!, real: true })
        expect(Exit.isFailure(exit)).toBe(true)
        expect(asked).toEqual([])
      }),
    )
  // Code in a location cmdlet's own arguments: the other command of the input (`Get-Item .`) is harmless and could be
  // covered by a saved grant, so a deny that names only the location command must still meet it.
  const namesLocation = (input: Permission.AssertInput) =>
    input.action === "Bash" && input.resources.some((resource) => /location/i.test(resource))
  for (const command of [
    String.raw`Get-Item . | Set-Location -Path { [System.IO.File]::WriteAllText('m.txt', 'x'); '.' }`,
    String.raw`Get-Item .; Set-Location ([System.IO.File]::WriteAllText('m.txt', 'y'))`,
    String.raw`Get-Item .; Push-Location (& .\evil.bat)`,
    "Get-Item .; Set-Location $(Get-Date)",
    "Get-Item .; Set-Location -Path:(Get-Date)",
  ])
    real(`code in a location cmdlet's arguments stays in the request: ${command}`, () =>
      Effect.gen(function* () {
        const exit = yield* run(command, namesLocation, { shell: host!, real: true })
        expect(Exit.isFailure(exit)).toBe(true)
        expect(asked).toEqual([])
      }),
    )
  real("the harmless command of that input alone is not denied by that rule", () =>
    Effect.gen(function* () {
      const exit = yield* run("Get-Item .", namesLocation, { shell: host!, real: true })
      expect(Exit.isFailure(exit)).toBe(false)
    }),
  )
  for (const command of ["Set-Location .", "cd ..", "Push-Location sub", "Pop-Location", "Set-Location -Path:sub", "sl sub"])
    // A measured limit: in 50 runs of Windows core 3/3 on a real runner (ci-measure 45943098053) these rows took at most
    // 0.86 s (p95 0.82 s), and 'Push-Location sub' timed out at 5 s once in run 46004257173 while its PowerShell child
    // stood still. By the rule for a row that timed out, twice its p95 plus the longest stall seen (7.2 s), rounded up.
    real(
      `a plain location change makes no shell request: ${command}`,
      () =>
        Effect.gen(function* () {
          const exit = yield* run(command, anyBash, { shell: host!, real: true })
          expect(Exit.isFailure(exit)).toBe(false)
          expect(asked.filter(anyBash)).toEqual([])
        }),
      CORE_STALL_LIMIT,
    )

  // Declarations that print every variable (and so the environment's credentials) are commands a Bash rule must see; the
  // ones that only set named variables stay inert. `printenv` is the control that always asks.
  for (const [command, inert] of [
    ["export -p", false],
    ["declare -p", false],
    ["declare", false],
    ["typeset -p", false],
    ["readonly", false],
    ["export", false],
    ["declare -fx", false],
    ["declare -x -p A", false],
    ["export -f fn", false],
    ["local", false],
    ["export A=1; declare -x B=2", true],
    ["export A", true],
    ["unset A", true],
    ["printenv", false],
  ] as const)
    it.live(`${command} ${inert ? "makes no shell request" : "is denied by a Bash deny"}`, () =>
      Effect.gen(function* () {
        const exit = yield* run(command, anyBash)
        expect(Exit.isFailure(exit)).toBe(!inert)
        expect(asked.filter(anyBash)).toEqual([])
      }),
    )

  it.live("checks every request for a deny before the first question", () =>
    Effect.gen(function* () {
      // The shell request is denied, the folder request would be asked: nothing is asked.
      yield* run("printf x > ../outside/f", (input) => input.action === "Bash")
      expect(asked).toEqual([])
      // An Edit rule on the file blocks it, though both Bash and the folder would be allowed.
      yield* run("printf x > ../outside/f", (input) => input.action === "Edit")
      expect(asked).toEqual([])
      yield* run("cat secret.txt", (input) => input.action === "Read")
      expect(asked).toEqual([])
      // The control: with no deny, both questions are asked, the folder first.
      yield* run("printf x > ../outside/f", () => false)
      expect(asked.map((input) => input.action)).toEqual(["external_directory", "Bash"])
    }),
  )

  // A read-class command that names an output file writes it: an Edit rule decides it, and a file outside the project is
  // asked about as a folder, whichever spelling of the option the command uses (class 8, the shell-paths round).
  for (const command of [
    "sort -o OUT f",
    "sort -oOUT f",
    "sort --output=OUT f",
    "sort --out OUT f",
    "uniq f OUT",
    "find . -fprint OUT",
    "find . -fprintf OUT %p",
    "tree -o OUT",
    "sed -n '/[/]/w OUT' f",
    "sed -n 'w OUT' f",
    "sed -n 's/a/b/w OUT' f",
  ])
    it.live(`${command}: an Edit deny on the output file stops it, and an outside one asks`, () =>
      Effect.gen(function* () {
        const denied = yield* run(command.replaceAll("OUT", "out"), (input) => input.action === "Edit")
        expect(Exit.isFailure(denied)).toBe(true)
        expect(asked).toEqual([])
        const control = yield* run(command.replaceAll("OUT", "out"), () => false)
        expect(Exit.isSuccess(control)).toBe(true)
        const outside = yield* run(command.replaceAll("OUT", "../outside/out"), () => false)
        expect(Exit.isSuccess(outside)).toBe(true)
        expect(asked.map((input) => input.action)).toContain("external_directory")
      }),
    )

  // The portable scanner is quadratic on some inputs (`echo a[ a[ ...`); the analysis' length limit keeps such an input
  // from ever reaching it. Every parse refuses an input over that limit, so the legacy scan gives up on it too, and the
  // fragment split still names the folder it changes to.
  it.live("asks about a very long unreadable input whole and quickly, in portable mode", () =>
    Effect.gen(function* () {
      const long = `cd ../outside; echo ${"a[ ".repeat(21_000)}`
      const started = Date.now()
      yield* run(long, () => false)
      // The folder it changes to is asked about first, though the input is too long to analyse.
      expect(asked.map((input) => input.action)).toEqual(["external_directory", "Bash"])
      expect(asked[0]?.resources).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      expect(asked[1]?.resources[0]).toBe(long.trim())
      expect(asked[1]?.save).toBeUndefined()
      expect(Date.now() - started).toBeLessThan(15_000)
    }),
    // The test's own bound above is 15 s; the runner's default of 5 s would cut the scan short on a busy machine.
    CORE_STALL_LIMIT,
  )

  // Input over the length limit, or that the shell's parser gives up on, still names its folders and files. Each row asks
  // the same question as its short form (class 3/4); the pad is a comment, so it changes nothing the command does.
  const pad = `#${"x".repeat(10_050)}`
  for (const [name, command, shell, link] of [
    ["bash cd and removal", `cd ../outside && rm s ${pad}`, "sh", false],
    ["bash pushd", `pushd ../outside; rm s ${pad}`, "sh", false],
    ["bash quoted cd", `cd "../outside" && rm s ${pad}`, "sh", false],
    ["PowerShell Set-Location", `Set-Location ../outside; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell colon-bound Set-Location", `Set-Location -Path:../outside; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell colon-bound LiteralPath", `Set-Location -LiteralPath:../outside; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell colon-bound Push-Location", `Push-Location -LiteralPath:../outside; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell abbreviated parameter", `sl -l:../outside; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell quote inside the target", `Set-Location ../out"side"; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell quoted colon-bound target", `Set-Location -Path:'../outside'; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell target built after a folder", `Set-Location ../outside/$env:NOPE; Remove-Item s ${pad}`, "pwsh", false],
    ["PowerShell read with -Path:", `Get-Content -Path:cfg/s ${pad}`, "pwsh", true],
    ["PowerShell read with a quote inside", `Get-Content cfg"/"s ${pad}`, "pwsh", true],
    ["PowerShell read of an array element", `Get-Content x,cfg/s ${pad}`, "pwsh", true],
    ["bash read through a link", `cat cfg/s ${pad}`, "sh", true],
    ["PowerShell read through a link", `Get-Content cfg/s ${pad}`, "pwsh", true],
    ["bash read of a quoted word", `cat "cfg/s" ${pad}`, "sh", true],
    ["bash redirect target", `printf x > cfg/s ${pad}`, "sh", true],
  ] as const)
    it.live(`asks for the folder of input it cannot analyse: ${name}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell, link })
        expect(command.length).toBeGreaterThan(10_000)
        // A target built as the command runs is no plain folder, so the folders it can reach are untold and the root of the
        // drive is asked about too (the decision of 13 Dec after review round 8: positive accounting).
        expect(asked.find((input) => input.action === "external_directory")?.resources).toEqual([
          expect.stringMatching(/\/outside\/\*$/),
          ...(command.includes("$env:") ? [expect.stringMatching(root)] : []),
        ])
        // The folder shown is the one the command acts on, with no quote character of the spelling in it.
        expect(asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources).join("")).not.toMatch(/["']/)
      }),
    )

  // The spellings that PowerShell accepts for the same folder (class 3/4): each is asked about as the folder it names, in
  // input too long to analyse (a pad comment) and, with PowerShell's own parser, in its short form.
  const out = "$env:ORBIT_GUARD_OUT"
  const spellings = [
    ["an environment variable", `Set-Location ${out}`],
    ["a braced environment variable", "Set-Location ${env:ORBIT_GUARD_OUT}"],
    ["a quoted environment variable", `Set-Location "${out}"`],
    ["a variable in a colon-bound path", `Set-Location -Path:${out}`],
    ["a stack name before the folder", "Push-Location -StackName st ../outside"],
    ["-PSPath bound with a colon", "Set-Location -PSPath:../outside"],
    ["-PSPath abbreviated", "Set-Location -ps:../outside"],
    ["-PSPath with a space", "Set-Location -PSPath ../outside"],
    ["a switch bound before the folder", "Set-Location -PassThru: $true ../outside"],
    ["a block comment before the folder", "Set-Location <# c #> ../outside"],
    ["a block comment with a line break", "Set-Location <# c\n d #> ../outside"],
    ["an en dash before the parameter", "Set-Location –Path:../outside"],
    ["an em dash before the parameter", "Set-Location —LiteralPath:../outside"],
    ["a module qualifier", "Microsoft.PowerShell.Management\\Set-Location ../outside"],
    ["a quote inside the folder", 'Set-Location ../out"side"'],
  ] as const
  const folders = () =>
    asked.filter((input) => input.action === "external_directory").flatMap((input) => input.resources.map(slash))
  // Padded input is input Orbit cannot place once it changes folder, so its folders are bounded only when every change
  // is to a plain folder (the decision of 13 Dec after review round 8): a variable leaves them untold, and the root of the
  // drive is asked about beside the folder it names; so does a block comment across lines, which the raw reading cuts at
  // the line break, leaving `d #> ../outside` a command Orbit does not know.
  const untold = (name: string) => /variable|line break/.test(name)
  for (const [name, spelling] of spellings)
    it.live(`asks for the folder of padded input: ${name}`, () =>
      Effect.gen(function* () {
        const command = `${spelling}; Remove-Item s ${pad}`
        yield* run(command, () => false, { shell: "pwsh" })
        expect(command.length).toBeGreaterThan(10_000)
        expect(folders()).toEqual([
          expect.stringMatching(/\/outside\/\*$/),
          ...(untold(name) ? [expect.stringMatching(root)] : []),
        ])
      }),
      CORE_STALL_LIMIT,
    )
  // A variable is a word the evaluator cannot reduce, so short input with one is unplaced too, and the root of the drive
  // is asked about beside the folder (the decision of 16 Dec after review round 18).
  for (const [name, spelling] of spellings)
    real(`asks for the same folder with PowerShell's parser, short: ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}; Remove-Item s`, () => false, { shell: host!, real: true })
        expect(folders()).toEqual([
          expect.stringMatching(/\/outside\/\*$/),
          ...(name.includes("variable") ? [expect.stringMatching(root)] : []),
        ])
      }),
    )
  for (const [name, spelling] of [
    ["$HOME", "Set-Location $HOME"],
    ["$HOME with a subfolder", 'Set-Location "$HOME\\.ssh"'],
    ["a variable in a colon-bound path", "Set-Location -Path:$HOME"],
    ["a braced USERPROFILE", "Set-Location ${env:USERPROFILE}"],
  ] as const)
    for (const padded of [true, false])
      real(`asks for the home folder${padded ? " in padded input" : ""}: ${name}`, () =>
        Effect.gen(function* () {
          yield* run(padded ? `${spelling}; Remove-Item s ${pad}` : spelling, () => false, { shell: host!, real: !padded })
          // A variable target in padded input leaves its folders untold, so the root of the drive is asked about after it.
          const home = folders().filter((folder) => folder.toLowerCase().startsWith(slash(os.homedir()).toLowerCase()))
          expect([home.length, folders().filter((folder) => root.test(folder)).length]).toEqual([1, padded ? 1 : 0])
          expect(folders().length).toBe(padded ? 2 : 1)
        }),
      )
  real("asks one folder, with no quote character, for a quote inside the target", () =>
    Effect.gen(function* () {
      yield* run('Set-Location ../out"side"; Remove-Item s', () => false, { shell: host!, real: true })
      expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      expect(folders().join("")).not.toMatch(/["']/)
    }),
  )

  // Text that only looks like the start of a comment or a braced variable (class 3/4/8): a quoted `<#`, a `<#` in a line
  // comment, a quoted `${` must not hide the folder change after it, padded and short.
  const hiding = [
    ["a single-quoted block-comment opener", "Write-Output '<#'; Set-Location ../outside"],
    ["a double-quoted block-comment opener", 'Write-Output "<#"; Set-Location ../outside'],
    ["a curly-quoted block-comment opener", "Write-Output “<#”; Set-Location ../outside"],
    ["a line comment holding an opener", "Write-Output ok # note <#\nSet-Location ../outside"],
    ["a quoted brace opener", "Write-Output '${'; Set-Location ../outside; Write-Output '}a'"],
  ] as const
  for (const [name, spelling] of hiding) {
    it.live(`asks for the folder after ${name}, padded`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}; Remove-Item s ${pad}`, () => false, { shell: "pwsh" })
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      }),
    )
    real(`asks for the folder after ${name}, short`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}; Remove-Item s`, () => false, { shell: host!, real: true })
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      }),
    )
  }
  it.live("asks for a link's folder after a quoted block-comment opener, padded", () =>
    Effect.gen(function* () {
      yield* run(`Write-Output '<#'; Get-Content cfg/s ${pad}`, () => false, { shell: "pwsh", link: true })
      expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
    }),
  )
  // Comment words after a folder change are not folders (a colon in one is refused as a data stream on Windows).
  it.live("asks for the folder, not the comment words, of a folder change with a comment", () =>
    Effect.gen(function* () {
      yield* run("cd ../outside # note: build\necho $FOO", () => false)
      expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      asked.length = 0
      yield* run(`Set-Location ../outside # see HKLM:\\Software; Remove-Item s #${pad}`, () => false, { shell: "pwsh" })
      expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
    }),
  )
  // PowerShell 7 goes home for a location change to nothing, on every host; Windows PowerShell 5.1 fails there, so home is
  // the stricter reading. Each spelling is read in the raw reading and the plain one, on both host kinds.
  it.live("asks for the home folder when a location change names nothing", () =>
    Effect.sync(() => {
      for (const platform of ["win32", "linux"] as const)
        for (const raw of [false, true])
          for (const text of [
            ...(raw ? [] : ["Set-Location", "cd"]),
            "Set-Location $null",
            // The raw reading does not unbrace a name; the plain one is always read as well.
            ...(raw ? [] : ["Set-Location ${env:ORBIT_NO_SUCH_VARIABLE}"]),
            "Set-Location $env:ORBIT_NO_SUCH_VARIABLE",
            "Set-Location -Path:$null",
            // An empty path is home on PowerShell 7, whatever the quotes or the name that was used.
            ...["Set-Location", "cd", "chdir", "sl", "Microsoft.PowerShell.Management\\Set-Location"].flatMap((name) => [
              `${name} ''`,
              `${name} ""`,
              `${name} -Path ''`,
              `${name} -Path:''`,
              `${name} -Path ""`,
            ]),
            // A parameter that is not a path, with no path after it, leaves the location at home.
            ...(raw
              ? []
              : [
                  "Set-Location -PassThru",
                  "cd -PassThru",
                  "sl -ErrorAction:Stop",
                  "cd -Verbose -PassThru",
                  // The end-of-parameters marker names nothing, alone or after parameters, and a block comment pad or a
                  // quoted opener before the command does not hide it (class 3/4/8).
                  ...["cd --", "cd -PassThru --", "cd -Verbose --", "Set-Location -ErrorAction:Stop --"].flatMap((spelling) => [
                    spelling,
                    `${spelling} <#xxx#>`,
                    `${spelling} #xxx`,
                    `Write-Output '<#'; ${spelling} #xxx`,
                  ]),
                  ...["cd -PassThru", "sl -ea:Stop", "cd -Verbose", "cd -ErrorAction:Stop"].flatMap((spelling) => [
                    `${spelling} <#xxx#>`,
                    `Write-Output '<#'; ${spelling} #xxx`,
                  ]),
                ]),
          ])
            expect([platform, raw, text, ShellGuard.locations(text, "pwsh", platform, "", "", raw)]).toEqual([
              platform,
              raw,
              text,
              [os.homedir()],
            ])
      // A parameter that reads a word leaves home named too; the word it reads shows as a folder beside it, inside the project.
      for (const platform of ["win32", "linux"] as const)
        for (const text of ["cd -ErrorAction Stop", "cd -ea Stop", "Set-Location -ErrorVariable ev"])
          expect([text, ShellGuard.locations(text, "pwsh", platform)[0]]).toEqual([text, os.homedir()])
      // A name that is set, and a folder that is written out, are not home.
      expect(ShellGuard.locations("Set-Location ../a", "pwsh", "linux")).toEqual(["../a"])
      for (const text of ["Set-Location -PassThru ../a", "cd -Path ../a -PassThru"])
        expect([text, ShellGuard.locations(text, "pwsh", "linux")]).toEqual([text, ["../a"]])
      expect(ShellGuard.locations("cd -ErrorAction Stop ../a", "pwsh", "linux")).not.toContain(os.homedir())
    }),
  )
  it.live("keeps text that only looks like an opener out of the split", () =>
    Effect.sync(() => {
      for (const text of [
        "Write-Output '<#'; Set-Location ../a",
        'Write-Output "<#"; Set-Location ../a',
        "echo x # <#\nSet-Location ../a",
        "Write-Output '${'; Set-Location ../a; echo '}a'",
      ])
        expect(ShellGuard.locations(text, "pwsh", "win32")).toEqual(["../a"])
      expect(ShellGuard.locations("cd ../a # b: c", "bash", "linux")).toEqual(["../a"])
      expect(ShellGuard.locations("cd ../a ../b", "bash", "linux")).toEqual(["../a"])
      expect(ShellGuard.locations("Set-Location ../a # see HKLM:\\x", "pwsh", "win32")).toEqual(["../a"])
    }),
  )

  // Text that PowerShell does not read as a block comment, which psText once did (class 3/4/8): the raw reading adds the
  // folder, whatever psText made of the text. Seven spellings, the quote characters it missed, and a quote-first word.
  const misread = [
    ["a word that ends in the opener", "Write-Output x<#\nSet-Location ../outside"],
    ["an apostrophe in a here-string", "$h = @'\nit's <#\n'@\nSet-Location ../outside"],
    ["a nested string", 'Write-Output "$("<#")";\nSet-Location ../outside'],
    ["low double quotes", "Write-Output „<#“;\nSet-Location ../outside"],
    ["a low single quote", "Write-Output ‚<#’;\nSet-Location ../outside"],
    ["a high-reversed single quote", "Write-Output ‛<#‛;\nSet-Location ../outside"],
    ["a comment after a closing quote", "Write-Output 'a'# <#\nSet-Location ../outside"],
    ["a comment after a number", "$a = 1# <#\nSet-Location ../outside"],
    ["a double-quoted here-string", '$h = @"\nsay "hi <#\n"@\nSet-Location ../outside'],
    ["a low double quote around the folder", "Set-Location „../outside“"],
    ["a low single quote around the folder", "Set-Location ‚../outside’"],
    ["a comment right after the quoted folder", "Set-Location '../outside'#x"],
  ] as const
  for (const [name, spelling] of misread)
    it.live(`asks for the folder of padded input after ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}\nRemove-Item s ${pad}`, () => false, { shell: "pwsh" })
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
        expect(folders().join("")).not.toMatch(/["'„“‚’‛#]/)
      }),
    )
  for (const [name, spelling] of [misread[0], misread[1]] as const)
    it.live(`asks for a link's folder in padded input after ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}\nGet-Content cfg/s ${pad}`, () => false, { shell: "pwsh", link: true })
        expect(folders()).toContainEqual(expect.stringMatching(/\/outside\/\*$/))
      }),
    )
  // A misread must not drop the folder change after it (class 3/4/8): the raw reading is PowerShell's text as written,
  // where a backslash before a line break joins nothing, and a block comment that closes is blanks.
  for (const [opener, name] of [
    ["Write-Output x<#", misread[0][0]],
    ["$h = @'\nit's <#\n'@", misread[1][0]],
  ] as const)
    // The words of unreadable input are placed from every folder it changes to (re-plan round 3), so `outside\s`, which
    // `Remove-Item` takes from `..\`, asks about `outside` beside the folder above. Its changes are closed under
    // repetition (the coordinator's decision of 12 Dec after review round 6), so `..\` reaches the root of the drive,
    // which is asked about too.
    for (const [line, why, folder] of [
      ["Set-Location ..\\outside\\\nRemove-Item s", "a trailing backslash", [/\/outside\/\*$/]],
      [
        "Set-Location ..\\\nRemove-Item outside\\s",
        "a bare trailing backslash",
        [/\/orbit-core-test-[^/]+\/\*$/, /\/outside\/\*$/, /^(?:[A-Za-z]:)?\/\*$/],
      ],
      ["Set-Location <# c #> ../outside\nRemove-Item s", "a block comment before the folder", [/\/outside\/\*$/]],
    ] as const)
      it.live(
        `asks for the folder of padded input after ${name} and ${why}`,
        () =>
          Effect.gen(function* () {
            yield* run(`${opener}\n${line} ${pad}`, () => false, { shell: "pwsh" })
            expect(folders()).toEqual(folder.map((item) => expect.stringMatching(item)))
            expect(folders().join("")).not.toMatch(/Remove-Item/)
          }),
      )
  it.live("reads PowerShell's raw text as written and blanks a block comment that closes", () =>
    Effect.sync(() => {
      const raw = (text: string) => ShellGuard.locations(text, "pwsh", "win32", "", "", true)
      expect(raw("Write-Output x<#\nSet-Location ..\\\nRemove-Item outside\\s")).toEqual(["..\\"])
      expect(raw("Write-Output x<#\nSet-Location ..\\outside\\\nRemove-Item s")).toEqual(["..\\outside\\"])
      expect(raw("Set-Location <# c #> ../outside")).toEqual(["../outside"])
      expect(raw("Set-Location ../a <# ../b #>")).toEqual(["../a"])
      // A block comment that does not close in its fragment ends the words at its opener.
      expect(raw("Set-Location ../a <# ../b")).toEqual(["../a"])
      expect(ShellGuard.fragmentWords("Get-Content a <# b", true, true)).toEqual(["a"])
      // A word that starts with a quote ends at its closing quote, and a `#` right after it starts a comment.
      expect(ShellGuard.locations("Write-Output 'a'# <#\nSet-Location ../a", "pwsh", "win32")).toEqual(["../a"])
    }),
  )
  // A `<#` inside a word or quotes is not a comment opener (class 3/4/8): the raw reading takes the union of the text as
  // written and the text with closed block comments blanked, so neither reading can lose the folder.
  for (const [name, spelling] of [
    ["a word that ends in the opener", "Set-Location -ErrorVariable e<# ../outside #>"],
    ["a stack name that ends in the opener", "Push-Location -StackName a<# ../outside #>"],
    ["quoted openers", "Write-Output x<#\nSet-Location -ErrorVariable '<#' ../outside -OutVariable '#>'"],
  ] as const)
    it.live(`asks for the folder of padded input with ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling}\nRemove-Item s ${pad}`, () => false, { shell: "pwsh" })
        expect(folders()).toContainEqual(expect.stringMatching(/\/outside\/\*$/))
        expect(folders().join("")).not.toMatch(/Remove-Item/)
      }),
    )
  for (const [name, spelling] of [
    ["a word that ends in the opener", "Get-Content -ErrorVariable e<# cfg/s #>"],
    ["quoted openers", "Get-Content -ErrorVariable '<#' cfg/s -OutVariable '#>'"],
  ] as const)
    it.live(`asks for a link's folder in padded input with ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${spelling} ${pad}`, () => false, { shell: "pwsh", link: true })
        expect(folders()).toContainEqual(expect.stringMatching(/\/outside\/\*$/))
      }),
    )
  it.live("reads an opener inside a word as written", () =>
    Effect.sync(() => {
      expect(ShellGuard.locations("Set-Location -ErrorVariable e<# ../a #>", "pwsh", "win32", "", "", true)).toContain("../a")
      expect(ShellGuard.fragmentWords("Get-Content -ErrorVariable e<# cfg/s #>", true, true)).toContain("cfg/s")
    }),
  )
  // The blanking is one linear pass: a regex over openers that never close is quadratic.
  it.live("reads a megabyte of openers within a deadline", () =>
    Effect.promise(async () => {
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { ShellGuard } from "@orbit/core/shell/guard"
const text = "Set-Location ../a " + "<#a ".repeat(262_144)
ShellGuard.locations(text, "pwsh", "win32", "", "", true)
ShellGuard.fragmentWords(text, true, true)
console.log("done")`,
        ],
        { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" },
      )
      const timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
      const out = await new Response(child.stdout).text()
      await child.exited
      clearTimeout(timer)
      expect(out.trim()).toBe("done")
    }),
    CORE_STALL_LIMIT,
  )
  it.live("does not fail the call for block-commented code that holds a refused spelling", () =>
    Effect.gen(function* () {
      const exit = yield* run(`<# Set-Location HKLM:\\Software #>\nRemove-Item s ${pad}`, () => false, { shell: "pwsh" })
      expect(exit._tag).toBe("Success")
    }),
  )
  it.live("keeps the folder with the quotes read as PowerShell reads them", () =>
    Effect.sync(() => {
      expect(ShellGuard.locations("Set-Location '../a'#x", "pwsh", "win32")).toEqual(["../a"])
      expect(ShellGuard.locations("Set-Location „../a“", "pwsh", "win32")).toEqual(["../a"])
      expect(ShellGuard.fragmentWords("Get-Content a'b'c", true)).toEqual(["abc"])
      // The raw reading finds what psText drops.
      expect(ShellGuard.locations("Write-Output x<#\nSet-Location ../a", "pwsh", "win32")).toEqual([])
      expect(ShellGuard.locations("Write-Output x<#\nSet-Location ../a", "pwsh", "win32", "", "", true)).toEqual(["../a"])
    }),
  )
  // Comment text that holds a separator is not a folder change, whatever it says (decision 1).
  it.live("does not fail the call for a separator inside comment text", () =>
    Effect.gen(function* () {
      for (const [command, shell] of [
        [`Set-Location ../outside # old; Set-Location HKLM:\\Software\nRemove-Item s ${pad}`, "pwsh"],
        ["cd ../outside # note; cd C:x:y\necho $FOO", undefined],
        [`cd ../outside # note; cd C:x:y\necho $FOO ${pad}`, undefined],
      ] as const) {
        asked.length = 0
        const exit = yield* run(command, () => false, shell ? { shell } : {})
        expect(exit._tag).toBe("Success")
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      }
    }),
  )
  // A redirect word is not the operand of a bash cd (class 3/4).
  for (const command of [
    "cd 2>/dev/null ../outside",
    "cd 2> /dev/null ../outside",
    "cd >/dev/null ../outside",
    "cd &>/dev/null ../outside",
    "pushd 2>/dev/null ../outside",
    "cd <> f ../outside",
    "cd 3<> f ../outside",
    "cd >|/dev/null ../outside",
    "cd >| /dev/null ../outside",
    "cd <<- EOF ../outside",
  ])
    for (const padded of [false, true])
      it.live(`asks for the folder after a redirect${padded ? ", padded" : ""}: ${command}`, () =>
        Effect.gen(function* () {
          // A heredoc operator takes its body from the lines after the command.
          const body = command.includes("<<") ? "\nbody\nEOF" : ""
          yield* run(`${command} && rm s; echo $FOO${padded ? ` ${pad}` : ""}${body}`, () => false)
          expect(folders()).toContainEqual(expect.stringMatching(/\/outside\/\*$/))
          // A heredoc's body is read as commands Orbit does not know (`body`), so the folders of that row are untold and
          // the root of the drive is asked about too (the decision of 13 Dec after review round 8: positive accounting).
          expect(folders().filter((folder) => !root.test(folder))).toHaveLength(1)
          expect(folders().some((folder) => root.test(folder))).toBe(body !== "")
        }),
      )
  it.live("picks the folder of a bash cd past redirects and flags", () =>
    Effect.sync(() => {
      for (const text of ["cd 2>/dev/null ../a", "cd 2> /dev/null ../a", "cd >/dev/null ../a", "cd &>/dev/null ../a", "cd <&3 ../a",
        "cd <> f ../a",
        "cd 3<> f ../a",
        "cd <<- EOF ../a",
        "cd >|/dev/null ../a",
        "cd >| /dev/null ../a",
      ])
        expect(ShellGuard.locations(text, "bash", "linux")).toEqual(["../a"])
      expect(ShellGuard.locations("cd ../a ../b", "bash", "linux")).toEqual(["../a"])
      expect(ShellGuard.locations("cd -P ../a 2>&1", "bash", "linux")).toEqual(["../a"])
    }),
  )

  // A word that a link in an untrusted project leads out of: the elements of an array and a colon-bound value come from
  // PowerShell's parser; a block comment before the word and a Unicode dash come from the fragment split.
  for (const command of [
    "Get-Content x,cfg/s",
    "Get-Content -Path:cfg/s",
    "Get-Content -LiteralPath:'cfg/s'",
    "Get-Content cfg/s, x",
    // A cmdlet that no path table knows: the words alone name the file.
    "Invoke-Thing -Path:cfg/s",
    "Invoke-Thing x,cfg/s",
  ])
    real(`asks for a link's folder with PowerShell's parser: ${command}`, () =>
      Effect.gen(function* () {
        yield* run(command, () => false, { shell: host!, link: true, real: true })
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      }),
    )
  for (const [name, command] of [
    ["a block comment before the word", "Get-Content <# c #> cfg/s"],
    ["an en dash before a parameter", "Get-Content –Force cfg/s"],
    ["a block comment closing like a line comment", "Get-Content x <# #> cfg/s"],
  ] as const)
    it.live(`asks for a link's folder in padded input: ${name}`, () =>
      Effect.gen(function* () {
        yield* run(`${command} ${pad}`, () => false, { shell: "pwsh", link: true })
        expect(folders()).toEqual([expect.stringMatching(/\/outside\/\*$/)])
      }),
    )

  // The control: a short input names the same folder, so the long one is not asked more or less than it.
  it.live("asks for the folder of the short form of those inputs", () =>
    Effect.gen(function* () {
      for (const command of [
        "Get-Content x,cfg/s",
        "Get-Content -Path:cfg/s",
        'Get-Content cfg"/"s',
        "Get-Content -LiteralPath:'cfg/s'",
      ]) {
        asked.length = 0
        yield* run(command, () => false, { shell: "pwsh", link: true })
        expect(asked.map((input) => input.action)).toContain("external_directory")
      }
      yield* run("cd ../outside && rm s", () => false)
      expect(asked.map((input) => input.action)).toContain("external_directory")
      yield* run("cat cfg/s", () => false, { link: true })
      expect(asked.map((input) => input.action)).toContain("external_directory")
    }),
  )

  it.live("splits input that cannot be analysed into folders and words, with comments and expansions left out", () =>
    Effect.sync(() => {
      expect(
        ShellGuard.locations('cd ../a && pushd "b c"; cd -P "d"; cd $X; echo cd z', "bash", process.platform),
      ).toEqual(["../a", "b c", "d"])
      expect(ShellGuard.locations("cd x; Set-Location y; ls z", "pwsh", "win32")).toEqual(["x", "y"])
      expect(ShellGuard.locations("New-PSDrive -Name Q -Root z; Pop-Location y", "pwsh", "win32")).toEqual([])
      expect(ShellGuard.fragmentWords('cat a "b c" -n --file=d $E x # e f\nls g')).toEqual(["a", "b c", "d", "x", "g"])
      // PowerShell spellings: a colon-bound parameter gives its value, quotes inside a word are joined and never shown.
      expect(
        ShellGuard.locations("Set-Location -Path:../a; Push-Location -LiteralPath: ../b; sl -pa:c; pushd -l:d", "pwsh", "win32"),
      ).toEqual(["../a", "../b", "c", "d"])
      expect(ShellGuard.locations(`Set-Location ../o"u"t; Set-Location 'a b'x; Set-Location -Path:"../q"`, "pwsh", "win32")).toEqual([
        "../out",
        "a b",
        "x",
        "../q",
      ])
      expect(ShellGuard.locations("Set-Location -PassThru:$true; Set-Location ../x/$Y/z; cd $Y", "pwsh", "win32")).toEqual([
        // -PassThru names no place, so the first command goes home.
        os.homedir(),
        "../x/",
      ])
      // Every word that is not a parameter, and the variables the shell defines for folders.
      expect(ShellGuard.locations("Push-Location -StackName st ../o", "pwsh", "win32")).toEqual(["st", "../o"])
      expect(ShellGuard.locations("Set-Location -PSPath:../a; sl -ps:../b; sl -PSPath ../c; sl -LP:../d", "pwsh", "win32")).toEqual([
        "../a",
        "../b",
        "../c",
        "../d",
      ])
      expect(
        ShellGuard.locations("Set-Location <# c #> ../a; sl –Path:../b; sl —LiteralPath ../c; Microsoft.PowerShell.Management\\sl ../d", "pwsh", "win32"),
      ).toEqual(["../a", "../b", "../c", "../d"])
      process.env.ORBIT_LOCATION_TEST = "/elsewhere"
      expect(
        ShellGuard.locations(
          'sl $env:ORBIT_LOCATION_TEST; sl ${env:ORBIT_LOCATION_TEST}; sl "$env:ORBIT_LOCATION_TEST/x"; sl -Path:$env:ORBIT_LOCATION_TEST; sl $PWD/q',
          "pwsh",
          "win32",
          "/work",
          "/bin/pwsh",
        ),
      ).toEqual(["/elsewhere", "/elsewhere/x", "/work/q"])
      delete process.env.ORBIT_LOCATION_TEST
      expect(ShellGuard.fragmentWords("Get-Content <# a b #> c –Force d #> e\nls f", true)).toEqual(["c", "d", "f"])
      expect(ShellGuard.locations("cd ../out/$X; cd $Y/z", "bash", process.platform)).toEqual(["../out/"])
      // A backtick before `$` makes it a character of the name (the coordinator's decision after review round 7: words as
      // PowerShell reads them), so `` `$q `` is the word `$q`, and an unescaped `$r` is built as it runs and left out.
      expect(ShellGuard.fragmentWords('Get-Content -Path:a/b -LiteralPath: "c d" x"y"z -Force `$q $r # w', true)).toEqual([
        "a/b",
        "c d",
        "xyz",
        "$q",
      ])
    }),
  )
})

// Input the analysis cannot read is searched as raw text for folders a command might change to, comments included. A
// share named there is asked about and never opened: no file system call may name it before the question (class 6, task
// permissions-23). The FSUtil is the recording one, so the rows pin the calls, not how fast the answer came. Share
// spellings are shares on Windows only.
describe("ShellGuard.authorize: a share named in input the analysis cannot read", () => {
  const host = Bun.which("pwsh") ?? Bun.which("powershell") ?? undefined
  const rows: { name: string; command: string; shell: string; needsHost: boolean }[] = [
    ...["//example.invalid/share", "\\\\example.invalid\\share"].flatMap((share) => [
      { name: "bash opaque input", command: `echo $UNSET_R2 #; cd ${share}`, shell: "sh", needsHost: false },
      { name: "bash command substitution", command: `echo \`true\` #; cd ${share}`, shell: "sh", needsHost: false },
      {
        name: "PowerShell parse error",
        command: `Write-Output (1 #; Set-Location ${share}`,
        shell: "pwsh",
        needsHost: true,
      },
    ]),
  ]

  for (const trusted of [true, false])
    for (const row of rows) {
      const test = win && (!row.needsHost || host) ? it.live : it.live.skip
      test(
        `${row.name} ${JSON.stringify(row.command)} touches no share and still asks (${trusted ? "trusted" : "untrusted"})`,
        () =>
          Effect.gen(function* () {
            const { project } = yield* layout
            const recorded = recordedFileSystem()
            const asked: Permission.AssertInput[] = []
            const result = yield* Effect.gen(function* () {
              const access = yield* FileAccess.Service
              return yield* ShellGuard.authorize({
                command: row.command,
                shell: row.shell,
                cwd: yield* access.resolve({ path: project, kind: "directory" }),
                env: {},
                portable: true,
                base: { sessionID },
              })
            }).pipe(
              Effect.provide(
                AppNodeBuilder.build(
                  LayerNode.group([
                    FileAccess.node,
                    Permission.node,
                    ProjectTrust.node,
                    FSUtil.node,
                    Location.node,
                    PowerShellParse.node,
                  ]),
                  [
                    Location.node.replace(
                      Layer.succeed(
                        Location.Service,
                        Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                      ),
                    ),
                    Permission.node.replace(
                      permissionLayer({ assert: (input) => Effect.sync(() => void asked.push(input)) }),
                    ),
                    FSUtil.node.replace(recorded.layer),
                    ...(trusted ? [] : untrustedProjectNodes),
                  ],
                ),
              ),
              Effect.exit,
            )
            expect(result._tag).toBe("Success")
            
            expect(sharesTouched(recorded.touched)).toEqual([])
            // The input is still asked about, as the whole text.
            expect(asked.some((input) => input.action === "Bash")).toBe(true)
          }),
      )
    }
})

// The bare-repository probe stats HEAD, objects, refs and `.git` of every folder git could start in. A repository can ship
// any of them as a link to a share, and a stat through it connects to a host the repository chose, before anyone is asked
// (class 6). The FSUtil is the recording one, so the rows pin which paths were stat-ed, not how long the answer took.
describe("ShellGuard.facts: the bare-repository probe and links to shares", () => {
  const rows = [
    { name: "cwd in the folder", command: "git status", cwd: "sub" },
    { name: "cd into the folder", command: "cd sub && git log", cwd: "" },
    { name: "git -C the folder", command: "git -C sub status", cwd: "" },
  ]
  const shares = { HEAD: "file", objects: "dir", refs: "dir" } as const

  for (const trusted of [true, false])
    for (const row of rows)
      for (const [name, kind] of Object.entries(shares))
        (win ? it.live : it.live.skip)(
          `${name} linked to a share is flagged and never stat-ed: ${row.name} (${trusted ? "trusted" : "untrusted"})`,
          () =>
            Effect.gen(function* () {
              const { project } = yield* layout
              const recorded = recordedFileSystem()
              const made = yield* Effect.promise(async () => {
                await repository(project)
                return fs.symlink("\\\\192.0.2.201\\share\\x", path.join(project, "sub", name), kind).then(
                  () => true,
                  () => false,
                )
              })
              // Without the right to make a link there is nothing to probe.
              if (!made) return
              const started = Date.now()
              const found = yield* facts(row.command, { cwd: path.join(project, row.cwd) }).pipe(
                Effect.provide(
                  AppNodeBuilder.build(
                    LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node]),
                    [
                      Location.node.replace(
                        Layer.succeed(
                          Location.Service,
                          Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                        ),
                      ),
                      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
                      FSUtil.node.replace(recorded.layer),
                      ...(trusted ? [] : untrustedProjectNodes),
                    ],
                  ),
                ),
              )
              expect(Date.now() - started).toBeLessThan(15_000)
              expect(found.bare.map((item) => item.why)).toEqual(["indicators"])
              expect(
                recorded.calls.filter((call) => call.startsWith("stat ") && call.endsWith(path.join("sub", name))),
              ).toEqual([])
              // The control: other paths of the walk are stat-ed as before.
              expect(recorded.calls.some((call) => call.startsWith("stat "))).toBe(true)
            }),
          CORE_STALL_LIMIT,
        )
})

// permissions-7: the shell request may carry `fileEdit`, which lets accept-edits allow it, only when every command is a
// file-system command (`ShellPaths.Facts.fileEdit`) and every place it names really is in the session's folder or the
// project's (class 4). A place the sandbox may write elsewhere is no working directory, nor is a worktree that is the
// root of a drive, which FileAccess leaves out of the project's folders too. Mutations: take the guard's status for
// containment (the sandbox row then reads true), keep a root worktree as a working directory (the root row does), or
// take one place inside for all of them (the row with one place inside and one outside does).
// Dropping an unresolved lead gives `false` for "through a loop of links" instead of refusing the command.
describe("ShellGuard.prepare: the shell request accept-edits may allow", () => {
  const prepare = (command: string, options: { cwd: string; project?: string; writable?: string[] }) =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const prepared = yield* ShellGuard.prepare({
        command,
        shell: "sh",
        cwd: yield* access.resolve({ path: options.cwd, kind: "directory" }),
        env: {},
        portable: true,
        writable: options.writable,
        base: { sessionID },
      })
      return prepared.shell?.fileEdit === true
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([
            FileAccess.node,
            ProjectTrust.node,
            FSUtil.node,
            Location.node,
            PowerShellParse.node,
            Permission.node,
          ]),
          [
            Location.node.replace(
              Layer.succeed(
                Location.Service,
                Location.Service.of(
                  location(
                    { directory: AbsolutePath.make(options.cwd) },
                    options.project === undefined ? {} : { projectDirectory: AbsolutePath.make(options.project) },
                  ),
                ),
              ),
            ),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost)),
          ],
        ),
      ),
    )

  it.live("only for file-system commands whose every place is in a working directory", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      const sub = path.join(project, "sub")
      const away = `mkdir ${slash(path.join(outside, "x"))}`
      expect({
        inside: yield* prepare("mkdir made && touch made/a", { cwd: project }),
        "in the project's folder, from a folder below it": yield* prepare(
          `mkdir ${slash(path.join(project, "a", "x"))}`,
          { cwd: sub, project },
        ),
        outside: yield* prepare(away, { cwd: project }),
        "one place inside and one outside": yield* prepare(`mkdir made ${slash(path.join(outside, "x"))}`, {
          cwd: project,
        }),
        "outside, where the sandbox may write": yield* prepare(away, { cwd: project, writable: [outside] }),
        "outside, under a worktree at the root of the drive": yield* prepare(away, {
          cwd: sub,
          project: path.parse(project).root,
        }),
        "a command that is not one of them": yield* prepare("ls", { cwd: project }),
        "reading a file outside by a redirect": yield* prepare(`mkdir made < ${slash(path.join(outside, "in"))}`, {
          cwd: project,
        }),
        ...(win
          ? {
              "through a loop of links in the project": yield* Effect.gen(function* () {
                yield* Effect.promise(async () => {
                  await link(path.join(project, "loop-b"), path.join(project, "loop-a"))
                  await link(path.join(project, "loop-a"), path.join(project, "loop-b"))
                })
                return yield* prepare("touch loop-a/x", { cwd: project }).pipe(Effect.flip)
              }),
            }
          : {}),
      }).toEqual({
        inside: true,
        "in the project's folder, from a folder below it": true,
        outside: false,
        "one place inside and one outside": false,
        "outside, where the sandbox may write": false,
        "outside, under a worktree at the root of the drive": false,
        "a command that is not one of them": false,
        "reading a file outside by a redirect": false,
        ...(win
          ? {
              "through a loop of links in the project": expect.objectContaining({
                code: "file.spelling",
                message: FileAccess.shareFailure("loop-a/x").message,
              }),
            }
          : {}),
      })
    }),
  )
})

// permissions-3a (§2a C, D11, FU-M3-325, and the coordinator decision of 11 Dec after review round 3): the system, Git
// Bash and `cd -P` follow a link before they apply a later `..`, so a word that climbs is placed where the system opens
// it as well as where its name points, on every platform and in every shell, and the stricter answer wins. `lnk` leads
// to `inner/sub` (a junction on Windows), so `lnk/../leak` is `inner/leak`, a link out of the project, where by its name
// it is `leak`, which is not there. Mutations: place the words for `FileAccess.escaped` by name (the untrusted rows
// fail); expand `~/` with `path.join` (the home row fails); place PowerShell's words by name only (the PowerShell rows
// fail); start a climb from the root at the shell's folder (the root row fails); climb from an unresolved walk (the loop
// row fails); follow no link on Windows (`FileAccess.opens` by the name there: the rows fail on Windows).
describe("ShellGuard.prepare: a word that climbs after a link", () => {
  // The PowerShell row reads PowerShell's own parse, so it needs a host; it skips where there is none.
  const pwsh = Bun.which("pwsh") ?? undefined
  const prepare = (command: string, cwd: string, home: string, trusted: boolean, shell = "sh") =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      return yield* ShellGuard.prepare({
        command,
        shell,
        cwd: yield* access.resolve({ path: cwd, kind: "directory" }),
        env: { HOME: home },
        portable: true,
        base: { sessionID },
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node, PowerShellParse.node, Permission.node]),
          [
            Location.node.replace(
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(cwd) }))),
            ),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            ...(shell === "pwsh" ? [] : [PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost))]),
            ...(trusted ? [] : untrustedProjectNodes),
          ],
        ),
      ),
    )
  const climbing = Effect.gen(function* () {
    const { project, outside, home } = yield* layout
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(project, "inner", "sub"), { recursive: true })
      await link(outside, path.join(project, "inner", "leak"))
      await link(path.join(project, "inner", "sub"), path.join(project, "lnk"))
    })
    return { project, outside, home }
  })

  it.live("a word no command reads is asked about where it lands (untrusted)", () =>
    Effect.gen(function* () {
      const { project, outside, home } = yield* climbing
      const prepared = yield* prepare("echo lnk/../leak/secret", project, home, false)
      expect(prepared.external?.escaped).toEqual([slash(path.join(outside, "*"))])
      // The control: the same word without the climb names a place in the project.
      expect((yield* prepare("echo lnk/leak/secret", project, home, false)).external?.escaped).toBeUndefined()
    }),
  )

  // fd changes into its base directory, following the link there, before it opens a relative path, so `../leak` under
  // `--base-directory lnk` is `inner/leak`, which leads out: its Read is asked about where the link leads and the folder
  // change is asked about, as for the control that spells `inner/leak` itself. `lnk/leak` stays in the project. Mutation:
  // join the base and the path by name (`path.join` in `searched`); the climbing rows are placed at `leak`, which is
  // not there, and nothing is asked about.
  it.live("an fd path that climbs after its base directory is placed where fd opens it (untrusted)", () =>
    Effect.gen(function* () {
      const { project, outside, home } = yield* climbing
      const placed = (command: string) =>
        prepare(command, project, home, false).pipe(
          Effect.map((prepared) => ({
            external: prepared.external?.resources,
            read: prepared.requests.some((request) => request.action === "Read" && request.resources.some((resource) => slash(resource) === slash(outside))),
          })),
        )
      const control = yield* placed("fd --base-directory inner x leak")
      expect(control).toEqual({ external: [slash(path.join(path.dirname(outside), "*"))], read: true })
      expect([
        yield* placed("fd --base-directory lnk x ../leak"),
        yield* placed("fd --base-directory=lnk x ../leak"),
        yield* placed("fd --base-directory lnk x leak"),
      ]).toEqual([control, control, { external: undefined, read: false }])
    }),
  )

  // A word that climbs from the root (`/..`) starts its walk at the root, not at the folder the shell is in.
  ;(win ? it.live.skip : it.live)("a word that climbs from the root is placed from the root (untrusted)", () =>
    Effect.gen(function* () {
      const { project, outside, home } = yield* climbing
      const prepared = yield* prepare(`echo /..${project}/lnk/../leak/secret`, project, home, false)
      expect(prepared.external?.escaped).toEqual([`${outside}/*`])
    }),
  )

  // A walk that meets a link loop has no place to climb from: it stays unresolved through every later part, so no tool
  // opens it and it is not taken for a place under the root.
  ;(win ? it.live.skip : it.live)("a climb past a link loop stays unresolved", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      yield* Effect.promise(() => fs.symlink("loop", path.join(project, "loop")))
      const placed = yield* Effect.gen(function* () {
        const access = yield* FileAccess.Service
        return yield* access.opens(project, "loop/../../x")
      }).pipe(provide(project, true))
      expect([placed, LinkShare.isUnresolved(placed)]).toEqual([placed, true])
    }),
  )

  // PowerShell applies `..` to the name before the system sees the path, but the word is placed where the system would
  // open it too, and the stricter answer wins, on every platform. The control reads the link out by its own name, so the
  // row is not passed by a parse that gave no words.
  ;(!pwsh ? it.live.skip : it.live)("a PowerShell word is placed both ways (untrusted)", () =>
    Effect.gen(function* () {
      const { project, outside, home } = yield* climbing
      yield* Effect.promise(() => pwshStarted(pwsh!))
      const escaped = (command: string) =>
        prepare(command, project, home, false, "pwsh").pipe(Effect.map((prepared) => prepared.external?.escaped))
      expect([yield* escaped("Get-Content inner/leak/secret"), yield* escaped("Get-Content lnk/../leak/secret")]).toEqual([
        [slash(path.join(outside, "*"))],
        [slash(path.join(outside, "*"))],
      ])
    }),
  )

  // pwsh on Linux and macOS starts a program that is no cmdlet with the word as written, so the system follows the link
  // before the `..`: `cat lnk/../leak/secret` reads `inner/leak/secret`, which leads out. Such a word is placed both
  // ways. A program named by its path is no cmdlet, whatever its name holds. Mutations: place a program's words by name
  // only, as a cmdlet's (both rows have no question); take a hyphen in a path for a cmdlet's (the second row has none).
  ;(win || !pwsh ? it.live.skip : it.live)("a PowerShell program's word climbs where the system opens it (untrusted)", () =>
    Effect.gen(function* () {
      const { project, outside, home } = yield* climbing
      yield* Effect.promise(() => pwshStarted(pwsh!))
      const escaped = (command: string) =>
        prepare(command, project, home, false, "pwsh").pipe(Effect.map((prepared) => prepared.external?.escaped))
      expect([
        yield* escaped("cat lnk/../leak/secret"),
        yield* escaped("./run-me lnk/../leak/secret"),
        yield* escaped("if (1) { cat lnk/../leak/secret }"),
      ]).toEqual([[`${outside}/*`], [`${outside}/*`], [`${outside}/*`]])
    }),
  )

  // The read-only check expands `~/` from the home folder of the process, which the core tests make a folder of their
  // own, so the row's links live in a scoped folder there. The word is asked about where it lands, `real`, and by its
  // name, the scoped folder itself.
  it.live("a read through ~/ that climbs after a link is placed where it lands", () =>
    Effect.gen(function* () {
      const { project, home } = yield* climbing
      const own = (yield* tmpdirScoped("climb-", os.homedir())).path
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(own, "real", "sub"), { recursive: true })
        await link(path.join(own, "real", "sub"), path.join(own, "lnk"))
      })
      const word = `~/${slash(path.relative(os.homedir(), own))}/lnk/../x`
      const prepared = yield* prepare(`cat ${word}`, project, home, true)
      const real = yield* Effect.promise(() => fs.realpath(path.join(own, "real")))
      const named = yield* Effect.promise(() => fs.realpath(own))
      expect([word, prepared.external?.resources?.toSorted()]).toEqual([
        word,
        [slash(path.join(named, "*")), slash(path.join(real, "*"))].toSorted(),
      ])
      // A command the analysis cannot read (an escaped space) is read by the scanner and in fragments, whose folder
      // changes are placed both ways too. The folder is spelled from the root: the fragments expand `~` with Orbit's own
      // home, which the core tests keep apart from the process's on Linux. Mutation: place them by name only (`both`
      // without `opens`: `real` is lost).
      const scanned = yield* prepare(`cd ${slash(own)}/lnk/.. && cat a\\ b`, project, home, true)
      expect(scanned.external?.resources?.toSorted()).toEqual(
        [slash(path.join(named, "*")), slash(path.join(real, "*"))].toSorted(),
      )
    }),
  )
})

// permissions-3a (re-plan round 3, the not-ready point of the class): input that cannot be analysed (PowerShell whose
// parse host is not ready yet, as on a cold start; bash the analysis does not read) has no operands, so its words are
// placed as files it may read, both ways: a place outside the project is asked about, and a Read deny of it is met, in a
// trusted project too, from the working folder and from every folder the input changes to. The PowerShell parse here
// answers that its host is not there. Mutations: leave the words out of the guard's places (`words` not passed): the
// outside rows lose their folder and their Read probe; place them from the working folder only: the folder-change rows
// lose their Read probe.
describe("ShellGuard.prepare: the words of input that cannot be analysed", () => {
  const prepare = (command: string, cwd: string, shell: string) =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      return yield* ShellGuard.prepare({
        command,
        shell,
        cwd: yield* access.resolve({ path: cwd, kind: "directory" }),
        env: {},
        portable: true,
        base: { sessionID },
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node, PowerShellParse.node, Permission.node]),
          [
            Location.node.replace(
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(cwd) }))),
            ),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost)),
          ],
        ),
      ),
    )

  it.live("are placed both ways and asked about where they land (trusted)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "deep"))
        await fs.mkdir(path.join(project, "plain"))
        await link(path.join(outside, "deep"), path.join(project, "olnk"))
      })
      const out = slash(yield* Effect.promise(() => fs.realpath(outside)))
      const secret = path.join(out, "secret.txt")
      const placed = (command: string, shell: string) =>
        prepare(command, project, shell).pipe(
          Effect.map((prepared) => [
            command,
            prepared.analysis.opaque !== undefined,
            prepared.external?.resources ?? [],
            prepared.requests.some(
              (request) =>
                request.action === "Read" && request.resources.some((resource) => slash(resource) === slash(secret)),
            ),
          ]),
        )
      const rows: [string, string, boolean][] = [
        ["Get-Content olnk/../secret.txt", "pwsh", true],
        ["Get-Content ../outside/secret.txt", "pwsh", true],
        ["Get-Content plain/../secret.txt", "pwsh", false],
        ["cat olnk/../secret.txt && echo a\\ b", "sh", true],
        ["cat plain/../secret.txt && echo a\\ b", "sh", false],
        // The order of its commands is not known, so a word is placed from every folder the input changes to too.
        ["Set-Location olnk/..; Get-Content secret.txt", "pwsh", true],
        ["Set-Location plain/..; Get-Content secret.txt", "pwsh", false],
        ["cd olnk/.. && cat secret.txt && echo a\\ b", "sh", true],
        ["cd plain/.. && cat secret.txt && echo a\\ b", "sh", false],
      ]
      const seen: unknown[] = []
      for (const [command, shell] of rows) seen.push(yield* placed(command, shell))
      expect(seen).toEqual(
        rows.map(([command, , leads]) => [command, true, leads ? [`${out}/*`] : [], leads]),
      )
    }),
  )

  // A folder change that is the input's only word is placed both ways by the scanner's folders alone, and a redirect
  // fused to its word (`2>`, `2>>`, `<>`, `<`, `*>`) is taken off before the word is placed. Mutations: place the
  // scanner's folders by name only (the folder-change rows lose their folder); drop `<>`, `>>` or the `*` of the redirect
  // pattern (that row's word stays in the project).
  it.live("place a folder change alone both ways and a fused redirect's file (trusted)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "deep"))
        await fs.mkdir(path.join(project, "plain"))
        await link(path.join(outside, "deep"), path.join(project, "olnk"))
      })
      const out = slash(yield* Effect.promise(() => fs.realpath(outside)))
      // Over the parse's length limit, so the input is split into fragments and nothing else reads it.
      const pad = `#${"x".repeat(10_050)}`
      const rows: [string, string, boolean][] = [
        ["Set-Location olnk/..", "pwsh", true],
        ["Set-Location plain/..", "pwsh", false],
        [`cd olnk/.. ${pad}`, "sh", true],
        [`cd plain/.. ${pad}`, "sh", false],
        ["echo a 2>../outside/log && echo a\\ b", "sh", true],
        ["echo a 2>>../outside/log && echo a\\ b", "sh", true],
        ["echo a <>../outside/log && echo a\\ b", "sh", true],
        ["cat <../outside/log && echo a\\ b", "sh", true],
        ["Get-Content x *>../outside/log", "pwsh", true],
        ["echo a 2>>plain/log && echo a\\ b", "sh", false],
      ]
      const seen: unknown[] = []
      for (const [command, shell] of rows) {
        const prepared = yield* prepare(command, project, shell)
        seen.push([command, prepared.analysis.opaque !== undefined, prepared.external?.resources ?? []])
      }
      expect(seen).toEqual(rows.map(([command, , leads]) => [command, true, leads ? [`${out}/*`] : []]))
    }),
  )

  // Only a relative word is placed from the folders the input changes to: `~/x` and an absolute path name one place
  // whatever folder the shell is in. Mutations: place a `~` word, or an absolute one, under each folder change too (a
  // Read of `plain/~/x`, or of the absolute path under `plain`, is probed).
  it.live("place a home or absolute word once, not under each folder change (trusted)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.promise(() => fs.mkdir(path.join(project, "plain")))
      const secret = slash(path.join(yield* Effect.promise(() => fs.realpath(outside)), "secret.txt"))
      const prepared = yield* prepare(`cd plain && cat ~/x ${secret} && echo a\\ b`, project, "sh")
      // Round 19 scans every input. Only placements count here and in the other placement checks below.
      const reads = prepared.requests
        .filter((request) => request.action === "Read" && !request.named && request.trailing !== true)
        .flatMap((request) => request.resources.map(slash))
      expect([
        prepared.analysis.opaque !== undefined,
        reads.filter((resource) => resource.endsWith("/secret.txt")),
        reads.filter((resource) => resource.endsWith("/~/x")),
      ]).toEqual([true, [secret], []])
    }),
  )

  // Test gate on db619fec, for input Orbit cannot place. A folder change that climbs past a link is followed by its name
  // as well as where the system opens it (mutation: `both` by the opened place alone, `plain` is not reached and `s` is
  // not placed from it). Where the folders cannot be told, an absolute word is still placed where it is, and only a
  // relative one is met as a trailing path (mutations: absolute words placed from the folders alone, the piped script's
  // `/secret.txt` is not probed; every word a trailing one, the absolute word is too).
  it.live("places by name and where it opens a folder a link leads above (trusted)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(outside, "deep"))
        await fs.mkdir(path.join(project, "plain"))
        await link(path.join(outside, "deep"), path.join(project, "olnk"))
      })
      const prepared = yield* prepare("for i in 1 2; do cat s; cd olnk/../plain; done", project, "bash")
      const reads = prepared.requests
        .filter((request) => request.action === "Read" && !request.named && request.trailing !== true)
        .flatMap((request) => request.resources.map((resource) => slash(path.resolve(project, resource))))
      expect(reads).toContain(slash(path.join(project, "plain", "s")))
    }),
  )
  it.live("places an absolute word where it is when the folders cannot be told (trusted)", () =>
    Effect.gen(function* () {
      const { project, outside } = yield* layout
      const secret = slash(path.join(yield* Effect.promise(() => fs.realpath(outside)), "secret.txt"))
      const prepared = yield* prepare(`cd "$X"; echo 'cat ${secret}' | bash; cat t ~/u`, project, "bash")
      const reads = (trailing: boolean) =>
        prepared.requests
          .filter((request) => request.action === "Read" && !request.named && (request.trailing === true) === trailing)
          .flatMap((request) => request.resources.map(slash))
      // The absolute word has one placement. The relative word also has a trailing probe.
      expect([reads(false).filter((resource) => resource === secret), reads(true).includes("t")]).toEqual([[secret], true])
    }),
  )

  // Test gate on db619fec: a folder outside the project that the input can be in is asked about, though only the folders
  // closed in another order reach it (`cd a` first, then `../../outside`), and one it would change to in that order that
  // is not there is not (mutations: no folder asked about, the `outside` row asks nothing about it; no existence check,
  // the `x` row asks about an `x` beside the project that is not there).
  for (const [name, asks] of [
    ["outside", true],
    ["x", false],
  ] as const)
    it.live(`asks about a folder outside the project it can be in only if it is there: ${name} (trusted)`, () =>
      Effect.gen(function* () {
        const { tmp, project } = yield* layout
        const folder = `${slash(yield* Effect.promise(() => fs.realpath(tmp)))}/${name}/*`
        const prepared = yield* prepare(`for i in 1 2; do cat s; cd ../../${name}; cd a; done`, project, "bash")
        expect((prepared.external?.resources ?? []).includes(folder)).toBe(asks)
      }),
    )

  // The coordinator's decision of 13 Dec after review round 8 (classes 3 and 4): the folders input Orbit cannot place can
  // reach are told only when every command in it is one Orbit knows, and a folder change one to a plain folder, however
  // it is written. Each row reads `s` in a loop with a change: where the folders are told, `sub/s` is placed and the root
  // of the drive is not asked about; where they are not, the root is asked about.
  // Mutations: `peeled` without `ASSIGNMENT` (the `X=1` rows are untold); no `parenthesisedWords` (the `('sub')` and
  // `@('sub')` rows); `psTargets` without `-StackName`, or taking no value after `-PassThru:`; `uncommented` cutting the
  // words at a block that closes; the module qualifier refused; `inside` pieces read for a command (the `'a;b'` rows);
  // `oneFolder` without its stack-entry check (`pushd +1` is told), or taking no target for one (`cd`, `Set-Location`);
  // `CD_STATE` matching nothing (`HOME=sub; cd ~` is told); an unknown name taken for one that changes no folder (`frob`
  // and `Invoke-Frob` are told); no `printf -v` check; a move whose target is in parentheses but no string taken as told;
  // no comment cut (`cd sub # x` has three targets); `peeled` keeping a redirection before the command (`2>/dev/null cd
  // sub` changes no folder); no substitution check (`` s`echo ub` `` is told, as `s`); the scripts of `eval` left out; the
  // expression rule left out (the block made from a string is told); `ShellPaths` not reading a `CDPATH` assignment or
  // `cdable_vars` in the text (the straight-line rows are placed from `sub`).
  for (const [command, shell, told] of [
    ["for i in 1 2; do cat s; X=1 cd sub; done", "sh", true],
    ["for i in 1 2; do cat s; X=1 pushd sub; done", "sh", true],
    ["for i in 1 2; do cat s; cd sub; echo 'a;b'; done", "sh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -Path ('sub') }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Push-Location @('sub') }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -Path:('sub') }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Push-Location -StackName st sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -PassThru: $true sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location <# c #> sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Microsoft.PowerShell.Management\\Set-Location sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub; Write-Output 'a;b' }", "pwsh", true],
    ["for i in 1 2; do cat s; cd sub # x\ndone", "sh", true],
    ["for i in 1 2; do cat s; 2>/dev/null cd sub; done", "sh", true],
    // A substitution beside a target makes it no plain folder, though the part before it reads as one (`s`).
    ["for i in 1 2; do cat s; cd s`echo ub`; done", "sh", false],
    // A script `eval` runs in the shell is held to the same list, and so is a block made from a string and called.
    ["for i in 1 2; do cat s; eval 'frob x'; cd sub; done", "sh", false],
    ["foreach ($i in 1,2) { Get-Content s; $b = [scriptblock]::Create('Set-Location ' + $x); $b.Invoke() }", "pwsh", false],
    // A `cd` that `CDPATH` or `cdable_vars`, set in the text, may send to another folder, in straight-line code too.
    ["CDPATH=x cd sub; cat s", "sh", false],
    ["CDPATH=x; cd sub; cat s", "sh", false],
    ["for CDPATH in x; do :; done; cd sub; cat s", "sh", false],
    ["read CDPATH < f; cd sub; cat s", "sh", false],
    ["shopt -s cdable_vars; cd sub; cat s", "sh", false],
    ["for i in 1 2; do cat s; pushd sub; pushd +1; done", "sh", false],
    ["for i in 1 2; do cat s; cd sub; cd; done", "sh", false],
    ["for i in 1 2; do cat s; HOME=sub; cd ~; done", "sh", false],
    ["for i in 1 2; do cat s; frob; cd sub; done", "sh", false],
    ["for i in 1 2; do cat s; printf -v HOME %s sub; cd ~; done", "sh", false],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub; Set-Location }", "pwsh", false],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -Path (Join-Path . sub) }", "pwsh", false],
    ["foreach ($i in 1,2) { Get-Content s; Invoke-Frob; Set-Location sub }", "pwsh", false],
    // Test gate on daf69966 (mutations of fix round 8's lines that the rows above left alive, each killed by its row):
    // `--` ends a PowerShell change's parameters (`psTargets` not reading `--`); an alias leads to its cmdlet (`sl` read
    // by its own name); a program run by its Windows path with `.exe` runs in a process of its own (the path rule
    // refusing it, or the name read with its path: the `/bin/cat` row off Windows); a redirection whose target is the
    // next word is skipped with it (`peeled` stopping at `/dev/null`); a piece of assignments alone runs no command (an
    // empty piece taken as unknown); a parameter that names no path takes no target (`-ErrorAction Stop` read as the
    // folder `Stop`); an empty target is no plain folder; a substitution inside a PowerShell string leaves them untold
    // (no `$(` check in PowerShell); a script `trap` runs is held to the list as `eval`'s is (`trap` left out); and
    // `${HOME:=sub}` and `PWD=` assign what a later `cd` reads (each left out of `CD_STATE`). The wildcard rows are
    // also held by `changes`, which leaves a wildcard target untold first.
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -- sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; sl sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; C:\\tools\\git.exe status; Set-Location sub }", "pwsh", process.platform === "win32"],
    ["for i in 1 2; do cat s; 2> /dev/null cd sub; done", "sh", true],
    ["for i in 1 2; do cat s; X=1; cd sub; done", "sh", true],
    ["for i in 1 2; do /bin/cat s; cd sub; done", "sh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location -ErrorAction Stop }", "pwsh", false],
    ["for i in 1 2; do cat s; cd ''; done", "sh", false],
    ["for i in 1 2; do cat s; cd su*; done", "sh", false],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location su* }", "pwsh", false],
    ['foreach ($i in 1,2) { Get-Content s; Write-Output "$(Set-Location sub)" }', "pwsh", false],
    ["for i in 1 2; do cat s; trap 'frob x' EXIT; cd sub; done", "sh", false],
    ["for i in 1 2; do cat s; : ${HOME:=sub}; cd ~; done", "sh", false],
    ["for i in 1 2; do cat s; PWD=sub; cd a; done", "sh", false],
    // Test gate on 13baca1e: a PowerShell property read from a parenthesis's value runs no command, as a value does, at
    // the end of the text too (mutations: no `member` check, or none for the last piece: the first two rows are untold).
    // A call of a member after it, a blank before it, a `.` after another separator, and the same text in bash, where a
    // `.x` after a pattern's `)` is a command, are no property read (mutations: no `(` check, the blank allowed,
    // `member` without `resumes`, `member` without `ps`: each of the other rows is told).
    ["foreach ($i in 1,2) { Get-Content s; (Get-Location).Path.Length; Set-Location sub }", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s; Set-Location sub }; (Get-Location).Path", "pwsh", true],
    ["foreach ($i in 1,2) { Get-Content s;.Path; Set-Location sub }", "pwsh", false],
    ["foreach ($i in 1,2) { Get-Content s; (Get-Location).Invoke('x'); Set-Location sub }", "pwsh", false],
    ["foreach ($i in 1,2) { Get-Content s; (Get-Location) .Path; Set-Location sub }", "pwsh", false],
    ["for i in 1 2; do cat s; case a in a).x;; esac; cd sub; done", "sh", false],
  ] as const)
    it.live(`keeps the folders told only for changes it knows (trusted): ${command}`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        const prepared = yield* prepare(command, project, shell)
        const rooted = (prepared.external?.resources ?? []).some((resource) => /^(?:[A-Za-z]:)?\/\*$/.test(slash(resource)))
        const reads = prepared.requests
          .filter((request) => request.action === "Read" && !request.named && request.trailing !== true)
          .flatMap((request) => request.resources.map((resource) => slash(path.resolve(project, resource))))
        expect([prepared.shell?.unplaced, rooted]).toEqual([true, !told])
        if (told) expect(reads).toContain(slash(path.join(project, "sub", "s")))
      }),
    )

  // permissions-3a-p2, the coordinator's decision of 16 Dec after review round 11 (classes 3 and 4): the words and the
  // commands of PowerShell input Orbit cannot place are read with the one reader of backtick escapes, as pwsh 7.4 reads
  // them (each row's reading checked with pwsh 7.4.6 in the linux-test image and Windows PowerShell 5.1). Each row: the
  // file the loop reads, and whether it is placed in `sub`, where the loop's `Set-Location sub` (or the one the escape
  // hides or shows) moves. Run on 9613baf8, the bare `` `u{78} `` row placed `s.tu` (the cut at its brace), the escaped
  // blank placed ` s`, and the `Set-Location` after a CR a backtick escapes inside a word was no command (the line was
  // joined), so none of the three was placed in `sub`. Mutations: the cut taking one character after a backtick (the
  // `` `u{78} `` row); no boundary in the reader (the blank row); the CR inside a word joined (the CR row); every line
  // break after a backtick kept (the continued row reads `s` as a command). The LF row is the control: pwsh reads
  // `x<LF>Set-Location` as one word, so nothing moves to `sub`.
  for (const [command, file, inSub] of [
    ["foreach ($i in 1,2) { Get-Content s.t`u{78}t; Set-Location sub }", "s.txt", true],
    ['foreach ($i in 1,2) { Get-Content "s.t`u{78}t"; Set-Location sub }', "s.txt", true],
    ["foreach ($i in 1,2) { Get-Content ` s; Set-Location sub }", "s", true],
    ["foreach ($i in 1,2) { Write-Output x`\r\nSet-Location sub; Get-Content s }", "s", true],
    ["foreach ($i in 1,2) { Get-Content `\r\ns; Set-Location sub }", "s", true],
    ["foreach ($i in 1,2) { Write-Output x`\nSet-Location sub; Get-Content s }", "s", false],
  ] as const)
    it.live(`reads a PowerShell escape as pwsh does (trusted): ${JSON.stringify(command)}`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        const prepared = yield* prepare(command, project, "pwsh")
        const reads = prepared.requests
          .filter((request) => request.action === "Read" && !request.named && request.trailing !== true)
          .flatMap((request) => request.resources.map((resource) => slash(path.resolve(project, resource))))
        expect([reads.includes(slash(path.join(project, file))), reads.includes(slash(path.join(project, "sub", file)))]).toEqual([
          true,
          inSub,
        ])
      }),
    )

  // The coordinator's decision of 12 Dec after review round 6: the folders a command Orbit cannot place can reach are
  // capped at 64; past the cap they count as untold, so a deny meets each relative word as a trailing path and the root
  // of the drive is asked about. `cd d` in a loop reaches one folder deeper on each pass while `d/d/...` exists. The
  // control is the same loop over a chain of 10, which is placed from each folder. Mutation: no cap (`REACH` never
  // passed: the long chain is placed and asks nothing about the root). Test gate on db619fec: the chains of 62 and 63 stand on
  // either side of the cap, since the folder one below the deepest is counted before it is found missing (64 folders,
  // and 65; mutation: `>=` for `>`, the chain of 62 counts as untold).
  it.live("count the folders past 64 as untold (trusted)", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      const command = "for i in 1 2; do cat s; cd d; done"
      const seen: unknown[] = []
      for (const depth of [66, 63, 62, 10]) {
        const cwd = path.join(project, `chain-${depth}`)
        yield* Effect.promise(() => fs.mkdir(path.join(cwd, ...Array.from({ length: depth }, () => "d")), { recursive: true }))
        const prepared = yield* prepare(command, cwd, "bash")
        // Untold folders ask about the root of the drive (the raw-fragment scan meets `s` as a trailing path in every row).
        const rooted = (prepared.external?.resources ?? []).some((resource) => /^(?:[A-Za-z]:)?\/\*$/.test(slash(resource)))
        const deepest = slash(path.join(cwd, ...Array.from({ length: depth }, () => "d"), "s"))
        const reads = prepared.requests
          .filter((request) => request.action === "Read" && !request.named && request.trailing !== true)
          .flatMap((request) => request.resources.map((resource) => slash(path.resolve(cwd, resource))))
        seen.push([depth, rooted, reads.includes(deepest)])
      }
      expect(seen).toEqual([
        [66, true, false],
        [63, true, false],
        [62, false, true],
        [10, false, true],
      ])
    }),
  )
})

// permissions-3a (§4.1 S30 and S42, classes 4 and 6): a word that names a share, a device or a data stream is refused
// as a file tool's path in one is, with the same code and message, before any disk is read and whatever a rule says; a
// word in a nested script is held to it too. A `\\?\` prefix before a drive path is the drive path, so it is no refusal.
// A device spelling has the share flag as well. Mutations: leave `share` out of the refused flags (the share and device
// rows run); refuse a stream as a share (the stream row names a share); look only at the top level (the nested row runs);
// let the drive prefix end at the colon (the bare volume rows run).
describe("ShellGuard.prepare: a word in a share, device or stream spelling (Windows)", () => {
  const run = (command: string, cwd: string) =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      return yield* ShellGuard.prepare({
        command,
        shell: "sh",
        cwd: yield* access.resolve({ path: cwd, kind: "directory" }),
        env: {},
        portable: true,
        base: { sessionID },
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(
          LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node, PowerShellParse.node, Permission.node]),
          [
            Location.node.replace(
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(cwd) }))),
            ),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost)),
          ],
        ),
      ),
    )
  const prepare = (command: string, cwd: string) =>
    run(command, cwd).pipe(
      Effect.flip,
      Effect.map((failure) => [
        "code" in failure ? failure.code : failure._tag,
        failure.message.includes("data stream") ? "stream" : "share",
      ]),
      Effect.orElseSucceed(() => ["prepared"]),
    )
  const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    [String.raw`cat '\\?\Volume{00000000-0000-0000-0000-000000000000}\x'`, ["file.spelling", "share"]],
    [String.raw`cat '\\.\pipe\x'`, ["file.spelling", "share"]],
    ["cat '//10.255.255.1/s/x'", ["file.spelling", "share"]],
    ["cat 'notes.txt:payload'", ["file.spelling", "stream"]],
    [String.raw`bash -c "cat '\\\\.\\pipe\\x'"`, ["file.spelling", "share"]],
    // A bare volume prefix with no path after the drive's colon is the raw volume, a device, not the folder `C:`.
    [String.raw`cat '\\.\C:'`, ["file.spelling", "share"]],
    [String.raw`cat '\\?\C:'`, ["file.spelling", "share"]],
    ["cat '//./C:'", ["file.spelling", "share"]],
    [String.raw`head -c 512 '\\.\C:'`, ["file.spelling", "share"]],
    [String.raw`ls '\\?\C:'`, ["file.spelling", "share"]],
    ["cat a.txt", ["prepared"]],
    [String.raw`cat '\\?\C:\x'`, ["prepared"]],
    // A word the program may read as text, a pattern or a revision, is only guessed to be a path: it is asked about.
    ["grep -rn '//TODO' src", ["prepared"]],
    ["rg '//TODO' src", ["prepared"]],
    ["git diff main:a.ts b.ts", ["prepared"]],
    ["git diff HEAD~1:src/a.ts", ["prepared"]],
  ]
  for (const [command, expected] of rows)
    (win ? it.live : it.live.skip)(command, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        expect(yield* prepare(command, project)).toEqual([...expected])
      }),
    )

  // The guessed word is asked about, not passed: the command is asked about each time, as a place that cannot be resolved
  // is. Mutation: refuse a guessed word as well (this row and the four above are refused).
  ;(win ? it.live : it.live.skip)("a guessed word in a share spelling keeps the command's question", () =>
    Effect.gen(function* () {
      const { project } = yield* layout
      const prepared = yield* run("rg '//TODO' src", project)
      expect(prepared.shell).toMatchObject({
        action: "Bash",
        metadata: { findings: [{ reason: "unresolved-path", decision: "ask", exact: true }] },
      })
    }),
  )
})

// mulberry32: the same programs on every run.
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  const mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  const more = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
  return ((more ^ (more >>> 14)) >>> 0) / 4294967296
}

// The files a generated program opens that no Read probe of the gate meets. A probe names a place in the project relative
// to it, or is a pattern that matches the file there; a trailing one names a word whose folder cannot be told, which a
// deny of a file meets when the word's last parts are the file's (`Permission`'s `trailed`). Where the gate asks nothing
// about the root of the drive, it holds that the folders the program can reach are told (the decision of 13 Dec after
// review round 8: bounded only by positive accounting). Neither trailing nor round-19 named probes count as placements.
const unmet =(prepared: ShellGuard.Prepared, project: string, opened: readonly string[]) => {
  const fold = (text: string) => (win ? slash(text).toLowerCase() : text)
  const reads = prepared.requests.filter((input) => input.action === "Read")
  const probed = reads
    .filter((input) => !input.named && input.trailing !== true)
    .flatMap((input) => input.resources.map((resource) => fold(path.resolve(project, resource))))
  const rooted = (prepared.external?.resources ?? []).some((resource) => /^(?:[A-Za-z]:)?\/\*$/.test(slash(resource)))
  const trailing = rooted ? reads.filter((input) => input.named || input.trailing === true).flatMap((input) => input.resources) : []
  const meets = (word: string, file: string) => {
    const parts = word.split("/")
    const tail = parts.slice(parts.lastIndexOf("..") + 1).filter((part) => part !== "" && part !== ".")
    return tail.length > 0 && new Bun.Glob(fold(tail.join("/"))).match(fold(slash(file).split("/").slice(-tail.length).join("/")))
  }
  const patterns = reads
    .filter((input) => input.glob === true && !input.named && input.trailing !== true)
    .flatMap((input) => input.resources.map((resource) => slash(path.resolve(project, resource))))
  return opened.filter(
    (file) =>
      !probed.includes(fold(file)) &&
      !trailing.some((word) => meets(word, file)) &&
      !patterns.some((pattern) => new Bun.Glob(fold(pattern)).match(fold(slash(file)))),
  )
}

// permissions-3a-p2, the coordinator's decision of 12 Dec after review round 5: a seeded grammar that mixes what Orbit
// models (simple commands in sequence and in pipelines, loops, `if`s, subshells and substitutions that change no folder, a
// literal `bash -c` script) with what it does not (a change inside a loop, an `if`, a subshell or a substitution, `eval`,
// `trap`, a function, `case`, a brace group, `xargs`, `find -exec` and `-execdir`). A small evaluator runs each program
// over a fake folder tree as bash would and lists every file `cat` opens. ShellGuard.prepare, the production gate, must
// hand Permission a Read probe of every one of those files, whether it places the program or marks it unplaced: a deny
// meets each file in every mode (the coordinator's decision of 12 Dec after review round 6), by its place or, where the
// folders the program can reach cannot be told, as a trailing path. Mutations: `enclosed` never set, `UNREAD` without
// `eval` or `trap`, opaque input placed whatever it holds (`unreadText` false), and the words of an unplaced program
// placed from the working folder alone (`reach` of that folder only): each makes this row fail with the first program
// whose file no probe meets.
//
// The decision after review round 7 adds spelling: folder targets and words partly quoted, escaped or made by braces,
// wildcards in both, and a script sourced into the shell that changes folder (`go.sh`, in the project's folder only).
// Each spelling's meaning is written beside it, as bash reads it; a wildcard is matched against the fake tree with
// `Bun.Glob`. A probe that is a pattern (`glob`) meets a file it matches, where it is placed or as a trailing path.
// Mutations: words placed as written (`fragmentTokens` with the reader before this round); a wildcard `cd` taken as
// bounded (`changes` returning it as a folder); a script sourced in a handed shell taken as bounded (no `caller` check
// of the handed scripts); a wildcard word placed as a name (no `glob` probe), and the placed wildcard operands or the
// wildcard words of unanalysed input left out: each makes a row fail with the first program whose file no probe meets.
//
// The decision after review round 8 adds prefix assignments (`X=1 cd a`, `HOME=a cd`, `OLDPWD=a cd -`,
// `CDPATH=b cd a`), `HOME` set by a command before `cd ~` (an assignment, `export`, `read`, `printf -v`), and a
// substitution beside a word (`cat $(true) s`, `` cat `true` s ``, `cat <(true) s`), and counts a trailing probe only
// where the gate asks about the root of the drive (`unmet`). Mutations, each failing these rows: an unknown name taken
// for one that changes no folder (all four rows: `read HOME`); `CD_STATE` matching nothing (three rows); no `printf -v`
// check (two rows); a piece after a substitution read from its second word (all four rows); `ShellPaths` not reading a
// `CDPATH` assignment in straight-line code (one row).
describe("ShellGuard.prepare: a generated program is placed rightly or not at all", () => {
  type Shape = "loop" | "if" | "subshell" | "substitution" | "nest" | "function" | "case" | "brace" | "pipe"
  type Node =
    | { kind: "cd"; target: Spelling; prefix?: string }
    | { kind: "lookup"; variable: "HOME" | "OLDPWD" | "CDPATH"; value: Named; target: Named }
    | { kind: "tilde"; how: "assign" | "export" | "read" | "printf"; value: Named }
    | { kind: "cat"; word: Spelling; prefix?: string; beside?: string }
    | { kind: "source"; text: string }
    | { kind: "wrap"; shape: Shape; body: Node[] }
    | { kind: "text"; shape: "eval" | "trap" | "xargs" | "find" | "execdir"; inner: Node }
  // A spelling and what bash makes of it: a name, or a wildcard matched in the folder it runs from.
  type Named = { text: string; name: string }
  type Spelling = Named | { text: string; glob: string }
  const TARGETS: Spelling[] = [
    { text: "a", name: "a" },
    { text: "b", name: "b" },
    { text: "..", name: ".." },
    { text: '"a"', name: "a" },
    { text: 'b""', name: "b" },
    { text: "\\b", name: "b" },
    { text: "{a..a}", name: "a" },
    { text: "a*", glob: "a*" },
    { text: "[b]", glob: "[b]" },
  ]
  const WORDS: Spelling[] = [
    { text: "s", name: "s" },
    { text: "a/s", name: "a/s" },
    { text: "../s", name: "../s" },
    { text: '"s"', name: "s" },
    { text: 's""', name: "s" },
    { text: "\\s", name: "s" },
    { text: "a/{s,}", name: "a/s" },
    { text: "s*", glob: "s*" },
    { text: "a/s*", glob: "a/s*" },
  ]
  // The value of an assignment: no brace expansion and no wildcard happen there.
  const NAMED = TARGETS.filter((spelling): spelling is Named => "name" in spelling && !spelling.text.includes("{"))
  // A substitution beside a word, which leaves the word an argument of the command around it.
  const BESIDE = ["$(true)", "`true`", "<(true)"]
  const SOURCES = [". ./go.sh", "source go.sh"]
  const SHAPES: Shape[] = ["loop", "if", "subshell", "substitution", "nest", "function", "case", "brace", "pipe"]

  const generate = (next: () => number) => {
    const pick = <A,>(list: readonly A[]) => list[Math.floor(next() * list.length)]!
    // The decision after review round 8 adds prefix assignments, to any variable and to those a `cd` reads, and a
    // substitution beside a word.
    const simple = (): Node => {
      const roll = next()
      if (roll < 0.25) return { kind: "cd", target: pick(TARGETS), ...(next() < 0.3 ? { prefix: "X=1 " } : {}) }
      const variable = pick(["HOME", "OLDPWD", "CDPATH"] as const)
      if (roll < 0.33) return { kind: "lookup", variable, value: pick(NAMED), target: pick(NAMED) }
      // `HOME` set by a command, then `cd ~`, which goes where it says.
      if (roll < 0.38) return { kind: "tilde", how: pick(["assign", "export", "read", "printf"] as const), value: pick(NAMED) }
      if (roll < 0.45) return { kind: "source", text: pick(SOURCES) }
      return {
        kind: "cat",
        word: pick(WORDS),
        ...(next() < 0.3 ? { beside: pick(BESIDE) } : {}),
        ...(next() < 0.1 ? { prefix: "X=1 " } : {}),
      }
    }
    const body = (depth: number): Node[] =>
      Array.from({ length: 1 + Math.floor(next() * 2) }, (): Node =>
        depth < 1 && next() < 0.3
          ? { kind: "wrap", shape: pick(["loop", "if", "subshell"] as const), body: body(depth + 1) }
          : simple(),
      )
    const statement = (): Node => {
      const roll = next()
      if (roll < 0.45) return simple()
      if (roll < 0.85) return { kind: "wrap", shape: pick(SHAPES), body: body(0) }
      return { kind: "text", shape: pick(["eval", "trap", "xargs", "find", "execdir"] as const), inner: simple() }
    }
    return Array.from({ length: 1 + Math.floor(next() * 3) }, statement)
  }

  const render = (nodes: Node[]): string => nodes.map(one).join("; ")
  const word = (node: Node): Spelling => (node.kind === "cat" ? node.word : { text: "s", name: "s" })
  const one = (node: Node): string => {
    if (node.kind === "cd") return `${node.prefix ?? ""}cd ${node.target.text}`
    if (node.kind === "lookup") {
      if (node.variable === "HOME") return `HOME=${node.value.text} cd`
      if (node.variable === "OLDPWD") return `OLDPWD=${node.value.text} cd -`
      return `CDPATH=${node.value.text} cd ${node.target.text}`
    }
    if (node.kind === "tilde") {
      const set = {
        assign: `HOME=${node.value.text}`,
        export: `export HOME=${node.value.text}`,
        read: `read HOME <<< ${node.value.text}`,
        printf: `printf -v HOME %s ${node.value.text}`,
      }[node.how]
      return `{ ${set}; cd ~; }`
    }
    if (node.kind === "cat") return `${node.prefix ?? ""}cat ${node.beside ? `${node.beside} ` : ""}${node.word.text}`
    if (node.kind === "source") return node.text
    if (node.kind === "text") {
      if (node.shape === "eval") return `eval '${one(node.inner)}'`
      if (node.shape === "trap") return `trap '${one(node.inner)}' EXIT`
      if (node.shape === "xargs") return `echo ${word(node.inner).text} | xargs cat`
      if (node.shape === "find") return `find . -maxdepth 0 -exec cat ${word(node.inner).text} \\;`
      return `find . -maxdepth 0 -execdir cat ${word(node.inner).text} \\;`
    }
    const inner = render(node.body)
    if (node.shape === "loop") return `for i in 1 2; do ${inner}; done`
    if (node.shape === "if") return `if true; then ${inner}; fi`
    if (node.shape === "subshell") return `(${inner})`
    if (node.shape === "substitution") return `x=$(${inner})`
    if (node.shape === "nest") return `bash -c '${inner}'`
    if (node.shape === "function") return `f() { ${inner}; }; f`
    if (node.shape === "case") return `case x in x) ${inner};; esac`
    if (node.shape === "brace") return `{ ${inner}; }`
    return `${node.body.map(one).join(" | ")} | cat`
  }

  // The places a spelling names from `folder`: its name, or each entry a wildcard matches there (none: bash keeps the
  // word, which names no file of the tree).
  const names = (spelling: Spelling, folder: string) => {
    if ("name" in spelling) return [path.resolve(folder, spelling.name)]
    const parent = path.resolve(folder, path.dirname(spelling.glob))
    if (!existsSync(parent)) return []
    const glob = new Bun.Glob(path.basename(spelling.glob))
    return readdirSync(parent)
      .filter((entry) => glob.match(entry))
      .map((entry) => path.join(parent, entry))
  }
  // Runs a program as bash would: `cd` moves only into a folder of the tree (or out of it), and a wildcard only where it
  // matches one entry; a subshell, a substitution, a nested shell and each element of a pipeline keep their changes to
  // themselves; a trap runs at the end; `find . -maxdepth 0` runs its command, `-execdir` included, in the folder it
  // starts in; and a sourced `go.sh`, which is only in the project's folder, runs `cd a` in the shell itself.
  const evaluate = (nodes: Node[], root: string) => {
    const opened: string[] = []
    const traps: Node[] = []
    const run = (list: Node[], cwd: string): string =>
      list.reduce((folder, node) => {
        if (node.kind === "cd") {
          const targets = names(node.target, folder)
          return targets.length === 1 && existsSync(targets[0]!) && statSync(targets[0]!).isDirectory() ? targets[0]! : folder
        }
        if (node.kind === "tilde") {
          const into = path.resolve(folder, node.value.name)
          return existsSync(into) && statSync(into).isDirectory() ? into : folder
        }
        // `HOME=a cd` and `OLDPWD=a cd -` go to `a`; `CDPATH=b cd a` goes to `b/a` where that is a folder, and else to `a`.
        if (node.kind === "lookup") {
          const into = (place: string) => existsSync(place) && statSync(place).isDirectory()
          const looked = path.resolve(folder, node.value.name, node.target.name)
          const direct = path.resolve(folder, node.variable === "CDPATH" ? node.target.name : node.value.name)
          if (node.variable === "CDPATH" && into(looked)) return looked
          return into(direct) ? direct : folder
        }
        if (node.kind === "cat") {
          opened.push(...names(node.word, folder).filter((file) => "name" in node.word || statSync(file).isFile()))
          return folder
        }
        if (node.kind === "source")
          return existsSync(path.join(folder, "go.sh")) ? run([{ kind: "cd", target: { text: "a", name: "a" } }], folder) : folder
        if (node.kind === "text") {
          if (node.shape === "trap") traps.push(node.inner)
          if (node.shape === "eval") return run([node.inner], folder)
          if (node.shape !== "trap") run([{ kind: "cat", word: word(node.inner) }], folder)
          return folder
        }
        if (node.shape === "loop") return run(node.body, run(node.body, folder))
        if (node.shape === "pipe") {
          node.body.forEach((item) => run([item], folder))
          return folder
        }
        if (node.shape === "subshell" || node.shape === "substitution" || node.shape === "nest") {
          run(node.body, folder)
          return folder
        }
        return run(node.body, folder)
      }, cwd)
    run(traps, run(nodes, root))
    return opened
  }

  // 2,000 programs in four rows of 500, each from its own seed, so a row stays well inside its limit: a program takes
  // about 80 ms on a loaded Windows machine, its folder changes multiplying the places each word is resolved at.
  for (const part of [1, 2, 3, 4])
    it.live(`programs ${part * 500 - 499} to ${part * 500} of 2,000`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        const folders = ["a", "b"].flatMap((first) => [
          first,
          ...["a", "b"].flatMap((second) => [
            path.join(first, second),
            ...["a", "b"].map((third) => path.join(first, second, third)),
          ]),
        ])
        yield* Effect.promise(async () => {
          await Promise.all(folders.map((folder) => fs.mkdir(path.join(project, folder), { recursive: true })))
          // A file `s` in every folder, which a wildcard word names, and the script a program sources.
          await Promise.all(["", ...folders].map((folder) => fs.writeFile(path.join(project, folder, "s"), "s\n")))
          await fs.writeFile(path.join(project, "go.sh"), "cd a\n")
        })
        const next = random(20261212 + part)
        const seen = { placed: 0, unplaced: 0 }
        const wrong: string[] = []
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const cwd = yield* access.resolve({ path: project, kind: "directory" })
          for (let index = 0; index < 500; index++) {
            const program = generate(next)
            const command = render(program)
            const prepared = yield* ShellGuard.prepare({
              command,
              shell: "bash",
              cwd,
              // No program is looked up on the machine's PATH, which on Windows costs tens of milliseconds a word.
              env: { PATH: path.join(project, "bin") },
              portable: true,
              base: { sessionID },
            })
            if (prepared.shell?.unplaced === true) seen.unplaced++
            else seen.placed++
            const missed = unmet(prepared, project, evaluate(program, project))
            if (missed.length > 0) wrong.push(`${command} -> ${missed.map(slash).join(", ")}`)
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(
              LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node, PowerShellParse.node, Permission.node]),
              [
                Location.node.replace(
                  Layer.succeed(
                    Location.Service,
                    Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                  ),
                ),
                Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
                PowerShellParse.node.replace(Layer.succeed(PowerShellParse.Service, noHost)),
              ],
            ),
          ),
        )
        expect(wrong.slice(0, 5)).toEqual([])
        // Neither half is empty, so the row says something about both.
        expect(seen.placed).toBeGreaterThan(100)
        expect(seen.unplaced).toBeGreaterThan(100)
      }),
    )
})

// permissions-3a-p2, the coordinator's decision of 13 Dec after review round 8: the grammar in PowerShell. A location
// change is `Set-Location`, an alias of it or `Push-Location`, and its target is given by position or by `-Path` or
// `-LiteralPath`, bound with a colon or not, and written plain, quoted, in parentheses (`('a')`) or in an array expression
// (`@('a')`); `Get-Content` names its file the same ways. Blocks run twice (`foreach`, `ForEach-Object`), once (`if`, a
// block called with `&` or dot-sourced) or never (a block kept in a variable). The evaluator runs each program as
// PowerShell does: a change moves only into a folder of the tree, and the location a block leaves is the runspace's, so it
// outlives the block. Each program goes through PowerShell's own parser where a host is installed, as the shell tool's
// does, and through the reading of input Orbit cannot parse where none is. Mutations, each failing both rows: a
// parenthesised string not read as a string (`ShellWords.parenthesised` giving nothing); a command in a block not read
// for the files it reads (`if ($true) { Get-Content 's' }` was met by no Read probe).
describe("ShellGuard.prepare: a generated PowerShell program is placed rightly or not at all", () => {
  const host = Bun.which("pwsh") ?? Bun.which("powershell") ?? undefined
  beforeAll(async () => {
    if (host) await pwshStarted(host)
  }, CORE_STALL_LIMIT)
  type Shape = "foreach" | "pipeline" | "if" | "call" | "dot" | "stored"
  type Node = { kind: "cd" | "cat"; text: string; name: string } | { kind: "block"; shape: Shape; body: Node[] }
  const MOVES = ["Set-Location", "Push-Location", "sl", "cd"]
  const SHAPES: Shape[] = ["foreach", "pipeline", "if", "call", "dot", "stored"]
  const spellings = (name: string) => [
    name,
    `'${name}'`,
    `"${name}"`,
    `('${name}')`,
    `@('${name}')`,
    `-Path ${name}`,
    `-Path:${name}`,
    `-Path ('${name}')`,
    `-Path:('${name}')`,
    `-LiteralPath ${name}`,
    `-LiteralPath ('${name}')`,
  ]
  const generate = (next: () => number) => {
    const pick = <A,>(list: readonly A[]) => list[Math.floor(next() * list.length)]!
    const simple = (): Node => {
      const kind = next() < 0.4 ? "cd" : "cat"
      const name = kind === "cd" ? pick(["a", "b", ".."]) : pick(["s", "a/s", "../s"])
      return { kind, name, text: `${kind === "cd" ? pick(MOVES) : "Get-Content"} ${pick(spellings(name))}` }
    }
    const body = (depth: number): Node[] =>
      Array.from({ length: 1 + Math.floor(next() * 2) }, (): Node =>
        depth < 1 && next() < 0.3 ? { kind: "block", shape: pick(SHAPES), body: body(depth + 1) } : simple(),
      )
    const statement = (): Node => (next() < 0.5 ? simple() : { kind: "block", shape: pick(SHAPES), body: body(0) })
    return Array.from({ length: 1 + Math.floor(next() * 3) }, statement)
  }
  const render = (nodes: Node[]): string => nodes.map(one).join("; ")
  const one = (node: Node): string => {
    if (node.kind !== "block") return node.text
    const inner = render(node.body)
    if (node.shape === "foreach") return `foreach ($i in 1,2) { ${inner} }`
    if (node.shape === "pipeline") return `1..2 | ForEach-Object { ${inner} }`
    if (node.shape === "if") return `if ($true) { ${inner} }`
    if (node.shape === "call") return `& { ${inner} }`
    if (node.shape === "dot") return `. { ${inner} }`
    return `$b = { ${inner} }`
  }
  const evaluate = (nodes: Node[], root: string) => {
    const opened: string[] = []
    const run = (list: Node[], cwd: string): string =>
      list.reduce((folder, node) => {
        if (node.kind !== "block") {
          const target = path.resolve(folder, node.name)
          if (node.kind === "cat") opened.push(target)
          return node.kind === "cd" && existsSync(target) && statSync(target).isDirectory() ? target : folder
        }
        if (node.shape === "stored") return folder
        if (node.shape === "foreach" || node.shape === "pipeline") return run(node.body, run(node.body, folder))
        return run(node.body, folder)
      }, cwd)
    run(nodes, root)
    return opened
  }

  // 500 programs in two rows of 250, each from its own seed.
  for (const part of [1, 2])
    it.live(`programs ${part * 250 - 249} to ${part * 250} of 500`, () =>
      Effect.gen(function* () {
        const { project } = yield* layout
        yield* Effect.promise(async () => {
          for (const folder of ["a/a", "a/b", "b/a", "b/b"]) await fs.mkdir(path.join(project, folder), { recursive: true })
        })
        const next = random(20261213 + part)
        const seen = { placed: 0, unplaced: 0 }
        const wrong: string[] = []
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const cwd = yield* access.resolve({ path: project, kind: "directory" })
          for (let index = 0; index < 250; index++) {
            const program = generate(next)
            const command = render(program)
            const prepared = yield* ShellGuard.prepare({
              command,
              shell: host ?? "pwsh",
              cwd,
              env: { PATH: path.join(project, "bin") },
              portable: true,
              base: { sessionID },
            })
            if (prepared.shell?.unplaced === true) seen.unplaced++
            else seen.placed++
            const missed = unmet(prepared, project, evaluate(program, project))
            if (missed.length > 0) wrong.push(`${command} -> ${missed.map(slash).join(", ")}`)
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(
              LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node, PowerShellParse.node, Permission.node]),
              [
                Location.node.replace(
                  Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(project) }))),
                ),
                Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
              ],
            ),
          ),
        )
        expect(wrong.slice(0, 5)).toEqual([])
        expect(seen.placed).toBeGreaterThan(40)
        expect(seen.unplaced).toBeGreaterThan(40)
      }),
      CORE_STALL_LIMIT,
    )
})
