export * as ShellGuard from "./guard.js"

import type { ToolFailure } from "@orbit/ai"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect, Option } from "effect"
import os from "node:os"
import path from "node:path"
import { FileAccess } from "../file-access.js"
import { Location } from "../location.js"
import { Permission } from "../permission.js"
import { ProjectTrust } from "../project-trust.js"
import { aliasNames, aliasTarget, inspect, LOCATION, type Analysis, type Command, type Context } from "./analysis.js"
import { LinkShare } from "@orbit/util/link-share"
import { ShellLaunch } from "./launch.js"
import { ShellParse } from "./parse.js"
import { PowerShellParse } from "./powershell-parse.js"
import { ShellPaths } from "./paths.js"
import { ShellReadOnly } from "./readonly.js"
import { ShellSafety } from "./safety.js"
import { ShellWords } from "./words.js"
import { ShellWrappers } from "./wrappers.js"

// The effectful half of the shell permission check. The analysis says which files a command names and what it does to
// them; the safety checks describe what no rule may lift. This module puts the disk between them: it resolves every named
// place to where it really is (links followed, a new file under a link judged where the write would land), decides which
// places are outside the project, probes the folders git would discover, and builds the requests the tool makes from
// the analysis. It decides nothing about a person's rules. Whatever it cannot resolve is an `unresolved` place with a
// finding, never a failure of the call (class 7), with one exception that is older than this module: a folder the command
// changes to that FileAccess refuses to name (a drive that is not a disk) refuses the call, as it always did. It opens no
// share and starts no process (class 6).

const WRITES = new Set<ShellPaths.Role>(["remove", "write", "create"])
const CD = new Set(["cd", "pushd", "popd", "set-location", "push-location", "pop-location"])
// What changes the PowerShell location. New-PSDrive makes a drive, which can be a network share, and is an ordinary command.
const MOVES = new Set(["set-location", "push-location", "pop-location"])

export type Place = {
  /** 0 for the input itself, n for the n-th nested script. */
  level: number
  role: ShellPaths.Role
  status: "internal" | "external" | "unresolved"
  why?: "share" | "device" | "stream" | "dynamic" | "refused"
  /** Where each candidate spelling really leads. */
  real: string[]
}

/**
 * A deny-only check of the person's Read or Edit rules. A `trailing` one holds relative words of input whose folder cannot
 * be told, which a deny meets as a trailing path (`Permission.AssertInput.trailing`). A `named` one checks fragments
 * of every command, even when all its words have known placements.
 */
export type Probe = {
  action: "Read" | "Edit"
  resources: string[]
  /** For a `named` probe of real places, the fragment of the command each resource is the real place of. */
  spelled?: string[]
  trailing?: true
  named?: true
  glob?: true
  /** The command names more places than `CHECKS` lets Orbit look up (`Permission.AssertInput.crowded`). */
  crowded?: true
}

export type Facts = {
  places: Place[]
  /** The targets outside the project, as the real place they reach, first seen first. */
  external: FileAccess.Target[]
  /** Deny-only checks of the person's Read and Edit rules against the places the command names. */
  probes: Probe[]
  bare: NonNullable<ShellSafety.GuardFacts["bare"]>
  findings: ShellSafety.Finding[]
  /**
   * Orbit cannot place the input's words: a folder change or code it runs is in a construct whose order or folder Orbit
   * does not model (`unplaced`), or a folder change leads somewhere its text does not give. Its words are then checked
   * against the denies from every folder it can reach (`probes`), and the command is decided in the owner's order of
   * 14 Oct (`Permission.AssertInput.unplaced`).
   */
  unplaced: boolean
  /**
   * The folders the command may open a file in cannot be told, so it is asked about as the root of the working folder's
   * drive, which stands for every folder: an "always" would save an allow of all of them, so the question offers none.
   */
  anywhere: boolean
}

export type Input = {
  analysis: Analysis
  /** The command as it will run, for the checks that read its text. */
  text: string
  ctx: Context
  cwd: FileAccess.Target
  /** Folders the command changes to that the scanner found, absolute, beyond what the analysis lists. */
  directories: readonly string[]
  /**
   * Folders that only a reading of the raw text found, absolute: text a comment or a string may hold, so they are asked
   * about but a spelling FileAccess cannot name never fails the call.
   */
  loose?: readonly string[]
  /**
   * The literal words of input that could not be analysed, absolute: what a command in it may open as a file. Each is a
   * place the command may read, so a place outside the project is asked about and a Read deny meets it.
   */
  words?: readonly string[]
  /** Those of `words` that are still wildcards once read, absolute: each names the files it matches (`Probe.glob`). */
  patterns?: readonly string[]
  /** The folders the command may write when it runs inside the sandbox. Unset when it runs without one. */
  writable?: readonly string[]
  /** Input that could not be analysed changes folder to a place its text does not give (`adrift`). */
  adrift?: boolean
}

const isPowerShell = (analysis: Analysis) => analysis.dialect === "powershell-5.1" || analysis.dialect === "pwsh"

/** One level of the input: the input itself, or a script it starts, with the folders that script starts in. */
type Level = { analysis: Analysis; text: string; depth: number; start?: ShellPaths.Facts["scopes"][number] }

function levels(analysis: Analysis, text: string, depth = 0, start?: Level["start"]): Level[] {
  return [
    { analysis, text, depth, ...(start ? { start } : {}) },
    ...(analysis.nested ?? []).flatMap((item) =>
      levels(item.analysis, item.text, depth + 1, analysis.paths.scopes[item.command]),
    ),
  ]
}

export const facts = Effect.fn("ShellGuard.facts")(function* (input: Input) {
  const access = yield* FileAccess.Service
  const trust = yield* ProjectTrust.Service
  const fs = yield* FSUtil.Service
  const location = yield* Location.Service
  const ps = isPowerShell(input.analysis)
  const all = levels(input.analysis, input.text)
  const folders = yield* Effect.forEach([location.directory, location.project.directory], fs.resolve)
  const roots = yield* Effect.forEach(input.writable ?? [], fs.resolve)

  type Spec = {
    candidates: readonly string[]
    kind: FileAccess.Kind
    role: ShellPaths.Role
    /** A bash removal takes the link away, not what it points to. */
    removal: boolean
    /**
     * The command changes folder to this place. FileAccess refuses a folder it cannot name (a drive that is not a disk, a
     * data stream), and the call is refused with it, as it always was: the shell would otherwise start from a place nobody
     * checked.
     */
    change: boolean
    level: number
  }
  type Resolved = Place & {
    resources: { action: "Read" | "Edit"; resource: string }[]
    external: FileAccess.Target[]
  }

  const resolveCandidate = Effect.fnUntraced(function* (candidate: string, spec: Spec) {
    const opened = access.resolve({ path: candidate, kind: spec.kind })
    const lexical = spec.change ? yield* opened : Option.getOrUndefined(yield* opened.pipe(Effect.option))
    // A share is never asked the disk: following a link or reading its trust would connect to the host before anyone
    // has been asked. A spelling FileAccess refused is not looked up either, and is reported as unresolved.
    const share =
      input.ctx.platform === "win32" && (/^[\\/]{2}/.test(candidate) || ShellReadOnly.windowsShare(candidate))
    if (share || lexical === undefined)
      return {
        real: candidate,
        internal: false,
        external: undefined,
        unresolved: true,
        why: share ? ("share" as const) : ("refused" as const),
        targets: lexical ? [lexical.resource] : [],
      }
    const leads = spec.removal
      ? path.join(yield* trust.leads(path.dirname(candidate)), path.basename(candidate))
      : yield* trust.leads(candidate)
    const inside = folders.some((folder) => FSUtil.contains(folder, leads))
    const sandboxed = WRITES.has(spec.role) && roots.some((root) => FSUtil.contains(root, leads))
    const internal = sandboxed || (lexical !== undefined && lexical.externalDirectory === undefined && inside)
    const actual =
      leads === candidate || lexical === undefined
        ? lexical
        : Option.getOrUndefined(yield* access.resolve({ path: leads, kind: spec.kind }).pipe(Effect.option))
    const reached = actual?.externalDirectory ? actual : lexical?.externalDirectory ? lexical : undefined
    return {
      real: leads,
      internal,
      external: internal ? undefined : reached,
      unresolved: !internal && reached === undefined,
      why: "refused" as const,
      // Until the folder is trusted, the resource of a path that a link of the project leads out is the place it leads
      // to, so the path as the project spells it joins, as a trusted folder names it: a deny written for that spelling
      // decides the command as it decides the file tools (class 3). The probes only deny, so this only adds refusals.
      targets: [
        ...[lexical, actual].flatMap((target) => (target ? [target.resource] : [])),
        ...(lexical.externalDirectory?.escaped
          ? [path.relative(location.directory, lexical.absolute).replaceAll("\\", "/")]
          : []),
      ],
    }
  })

  const resolvePlace = Effect.fnUntraced(function* (
    spec: Spec,
    skip?: Place["why"],
  ): Effect.fn.Return<Resolved, FSUtil.Error | ToolFailure> {
    if (skip !== undefined || spec.candidates.length === 0)
      return {
        level: spec.level,
        role: spec.role,
        status: "unresolved",
        why: skip ?? "dynamic",
        real: [],
        resources: [],
        external: [],
      }
    const found = yield* Effect.forEach(spec.candidates, (candidate) => resolveCandidate(candidate, spec))
    const external = found.flatMap((item) => (item.external ? [item.external] : []))
    const refused = found.some((item) => item.unresolved)
    const actions: ("Read" | "Edit")[] =
      spec.role === "read" ? ["Read"] : spec.role === "source" ? ["Read", "Edit"] : ["Edit"]
    return {
      level: spec.level,
      role: spec.role,
      status: refused ? "unresolved" : external.length > 0 ? "external" : "internal",
      ...(refused ? { why: found.find((item) => item.unresolved)?.why ?? ("refused" as const) } : {}),
      real: found.map((item) => item.real),
      resources: actions.flatMap((action) =>
        [...new Set(found.flatMap((item) => item.targets))].map((resource) => ({ action, resource })),
      ),
      external,
    }
  })

  const operands = all.flatMap((level) => level.analysis.paths.files.map((operand, file) => ({ level, operand, file })))
  const resolved = yield* Effect.forEach(operands, Effect.fnUntraced(function* ({ level, operand }) {
    const command = level.analysis.commands[operand.command]
    const skip = operand.flags.includes("share")
      ? ("share" as const)
      : operand.flags.includes("device")
        ? ("device" as const)
        : operand.flags.includes("stream")
          ? ("stream" as const)
          : operand.form === "dynamic"
            ? ("dynamic" as const)
            : undefined
    const kind =
      operand.form === "glob" || operand.flags.includes("directory") || CD.has(command?.head ?? "")
        ? "directory"
        : "file"
    // Every word is placed both ways and the stricter answer wins (class 3): by its name, where `..` drops the part
    // before it (bash's `cd`, PowerShell, a Win32 program), and where the system opens it, links followed before a later
    // `..` (the kernel, Git Bash, `cd -P`, `set -P`).
    const candidates = [
      ...new Set([
        ...operand.candidates,
        ...(yield* Effect.forEach(operand.climbs ?? [], (climb) => access.opens(climb.from, climb.path))),
      ]),
    ]
    return yield* resolvePlace(
      {
        candidates,
        kind,
        role: operand.role,
        removal: operand.role === "remove" && !ps && operand.form !== "glob" && !/[\\/]\.?$/.test(operand.spelled),
        change: level.depth === 0 && CD.has(command?.head ?? ""),
        level: level.depth,
      },
      skip,
    )
  }))
  const extra = yield* Effect.forEach(input.directories, (directory) =>
    resolvePlace({ candidates: [directory], kind: "directory", role: "read", removal: false, change: true, level: 0 }),
  )
  const guessed = yield* Effect.forEach(input.loose ?? [], (directory) =>
    resolvePlace({ candidates: [directory], kind: "directory", role: "read", removal: false, change: false, level: 0 }),
  )
  const worded = yield* Effect.forEach(input.words ?? [], (word) =>
    resolvePlace({ candidates: [word], kind: "file", role: "read", removal: false, change: false, level: 0 }),
  )
  // The words of a script that a level starts and Orbit cannot read (a nested script that does not parse, `cmd /c`, a
  // shell that `find -exec` starts, `eval`, `trap`, `source`), each placed from every folder that script starts in, by
  // its name and where the system opens it: a deny meets them as it meets the words of a script it reads (class 3). The
  // command still asks (`unplaced`), since the folders that code moves to are not known.
  const unread = all.flatMap((level) => [
    ...(level.depth > 0 && level.analysis.opaque !== undefined
      ? fragmentWords(level.text, isPowerShell(level.analysis)).map((word) => ({ word, scope: level.start }))
      : []),
    ...level.analysis.commands.flatMap((command, index) =>
      runsUnread(command, isPowerShell(level.analysis), input.ctx.platform)
        ? launchWords(command).map((word) => ({ word, scope: level.analysis.paths.scopes[index] }))
        : [],
    ),
  ])
  const placed = yield* Effect.forEach(unread, ({ word, scope }) =>
    Effect.gen(function* () {
      const from = scope ?? { bases: [input.cwd.absolute], trails: [{ from: input.cwd.absolute, path: "" }] }
      const opened = yield* Effect.forEach(from.trails, (trail) =>
        access.opens(trail.from, ShellPaths.along(trail, word, input.ctx).path),
      )
      return yield* resolvePlace({
        candidates: [...new Set([...from.bases.map((base) => FileAccess.resolvePath(base, word)), ...opened])],
        kind: "file",
        role: "read",
        removal: false,
        change: false,
        level: 0,
      })
    }),
  )
  // Where a word cannot be placed because the folder it is opened from cannot be told, the command may open a file in any
  // folder, so it is asked about as the root of the working folder's drive, which no allow for a folder of the project
  // lifts: a relative word after a folder change that leads somewhere unknown, a script that is built as the command
  // runs or encoded, or one Orbit cannot read that changes folder itself (the coordinator's decision of 12 Dec).
  const lost =
    input.adrift === true ||
    unread.some((item) => item.scope?.lost === true && !path.isAbsolute(FSUtil.windowsPath(item.word, input.ctx.platform))) ||
    all.some(
      (level) =>
        level.analysis.paths.files.some((operand) => operand.flags.includes("directory")) ||
        (level.depth > 0 &&
          level.analysis.opaque !== undefined &&
          adrift(level.text, level.analysis.dialect, input.ctx.platform, true)) ||
        level.analysis.commands.some(
          (command) =>
            ShellLaunch.launch(command, input.ctx.platform)?.kind === "opaque" &&
            (command.argv.some((word) => !word.literal) ||
              [command.text, ...command.argv.map((word) => word.value)].some((text) =>
                adrift(text, "bash", input.ctx.platform, true),
              )),
        ),
    )
  // The coordinator's decision of 12 Dec (round 5): only straight-line code is placed, and everything else asks.
  const unplacedInput = lost || all.some((level) => unplaced(level, input.ctx))

  // The coordinator's decision of 12 Dec after review round 6: input Orbit cannot place may open any of its words from
  // any folder it can reach, so each word is placed from every one of them, by name and where the system opens it. A
  // deny then meets it in every mode, before bypass or an allow may lift the command's question (the deny floor), and a
  // place outside the project is asked about. The folders are the working folder closed under every literal folder
  // change the input holds, in any order and any number of times, both ways (`reach`). When they cannot be told, or
  // pass `REACH`, a deny meets a relative word as a trailing path (`Probe.trailing`), and the command asks about the
  // root of the working folder's drive.
  const scripts = unplacedInput ? scriptsOf(all) : []
  // pwsh off Windows takes a backslash as a separator too, so a PowerShell word is read that way on every host.
  const native = (script: { ps: boolean }) => (word: string) =>
    script.ps && input.ctx.platform !== "win32" ? word.replaceAll("\\", "/") : word
  // Both readings give folders (the raw one can only add one); whether a change leads somewhere untold is read with
  // comments and strings taken out, since the raw reading splits a braced variable (`${env:X}`) at its braces (`adrift`).
  const changed = scripts.flatMap((script) =>
    [false, true].map((raw) => {
      const found = changes(script.text, script.dialect, input.ctx.platform, input.cwd.absolute, "", raw)
      return { raw, lost: found.lost, folders: found.folders.map(native(script)) }
    }),
  )
  // A command's own folder option is a folder change (the coordinator's addendum after the gate on 7c70ba9e).
  const options = scripts.map((script) => ({ script, found: optionMoves(script.text, script.ps, input.ctx.platform) }))
  const moves = distinct([
    ...changed.flatMap((item) => item.folders),
    ...options.flatMap((item) => item.found.folders.map(native(item.script))),
  ])
  // `opens` follows links through `ProjectTrust`, which names a share without reading it (class 6).
  const both = (folder: string, word: string) =>
    access.opens(folder, word).pipe(Effect.map((opened) => distinct([FileAccess.resolvePath(folder, word), opened])))
  // The resource of a pattern placed from a folder: the folder before its first wildcard part as FileAccess names it,
  // with the parts from there on as written. A folder FileAccess refuses to name is given as it is spelled.
  const patternResource = (candidate: string) => {
    const parts = candidate.split(input.ctx.platform === "win32" ? /[\\/]/ : "/")
    const found = parts.findIndex((part) => /[*?[\]]/.test(part))
    const at = found === -1 ? parts.length - 1 : found
    const folder = parts.slice(0, at).join("/") || "/"
    const tail = parts.slice(at).join("/")
    return access.resolve({ path: folder, kind: "directory" }).pipe(
      Effect.map((target) => (target.resource === "." ? tail : `${target.resource}/${tail}`)),
      Effect.orElseSucceed(() => `${folder}/${tail}`),
    )
  }
  // A share is never asked the disk (class 6), so a change to one leaves the folders untold.
  const share = (place: string) =>
    input.ctx.platform === "win32" && (/^[\\/]{2}/.test(place) || ShellReadOnly.windowsShare(place))
  // A change into a folder that is not there fails and leaves the shell where it was, so the folders are closed only
  // from those that are: a change the command makes into a folder it creates is placed once, and `cd sub` in a loop
  // reaches `sub/sub` only where that folder exists, which keeps the set bounded.
  const close = (
    seen: readonly string[],
    frontier: readonly string[],
  ): Effect.Effect<readonly string[] | undefined> =>
    Effect.gen(function* () {
      if (frontier.some(share)) return undefined
      const open = yield* Effect.filter(frontier, (folder) => fs.isDir(folder))
      if (open.length === 0) return seen
      const next = yield* Effect.forEach(open, (folder) => Effect.forEach(moves, (move) => both(folder, move)))
      const fresh = distinct(next.flat(2)).filter((folder) => !seen.includes(folder))
      if (seen.length + fresh.length > REACH) return undefined
      return yield* close([...seen, ...fresh], fresh)
    })
  // The folders are bounded only when every folder change is a plain folder once read as the shell reads it, and nothing
  // can move the shell that the text does not show (the coordinator's decision of 12 Dec after review round 7: an
  // allowlist). Anything else leaves them untold: a target or option value that is built as it runs or is a wildcard,
  // `find -execdir`, a `cd` that `CDPATH` or `cdable_vars` may send elsewhere, and code run unread in the shell itself
  // (`callsUnread`: `source`, `.`, `eval`, a PowerShell script, a program named as it runs).
  const bounded =
    unplacedInput &&
    !lost &&
    !changed.some((item) => item.lost && !item.raw) &&
    !options.some((item) => item.found.lost) &&
    !scripts.some((script) => EXECDIR.test(script.text) || LOOKUP.test(script.text)) &&
    (input.ctx.env.CDPATH ?? "") === "" &&
    !all.some((level) => callsUnread(level, input.ctx)) &&
    // A script handed to another shell may source code into that shell, and its later words run from wherever it leads.
    !scripts.some((script) => unreadText(script.text, script.ps, script.dialect, input.ctx.platform) === "caller") &&
    // Every command of every level, and of every script `eval` or `trap` runs in the shell itself, is one whose effect on
    // the folder Orbit knows (the coordinator's decision of 13 Dec after review round 8: positive accounting).
    all.every((level) => accounted(level.text, isPowerShell(level.analysis), level.analysis.dialect, input.ctx.platform)) &&
    scriptsOf(all.filter((level) => /\b(?:eval|trap)\b/.test(level.text))).every((script) =>
      accounted(script.text, script.ps, script.dialect, input.ctx.platform),
    )
  const reach = bounded ? yield* close([input.cwd.absolute], [input.cwd.absolute]) : undefined
  // The words to place, each read as its shell reads it (`ShellWords`): the arguments of every script, and the files it
  // writes, which an Edit deny meets. A word that is still a wildcard once read is a pattern of names (`glob`).
  const argued = distinctWords(
    scripts.flatMap((script) =>
      readWords(script.text, script.ps, false).map((word) => ({ word: native(script)(redirected(word.value)), glob: word.glob })),
    ),
  ).filter(
    (item) =>
      // Not `cmd`'s own switches (`/c`), which would read as a Git Bash drive, and not a script handed on in single
      // quotes that still holds an expansion once read (`bash -c 'cat $X'`), which is code and no file.
      item.word !== "" &&
      !/^\/[A-Za-z?]$/.test(item.word) &&
      !ShellReadOnly.nullSink(item.word) &&
      !/[$`]/.test(item.word),
  )
  const words = [
    ...argued.map((item) => ({ ...item, role: "read" as const })),
    ...distinctWords([
      ...all.flatMap((level) =>
        level.analysis.paths.files.flatMap((operand) =>
          WRITES.has(operand.role) && operand.form !== "dynamic" ? [{ word: operand.prefix ?? operand.spelled, glob: false }] : [],
        ),
      ),
      // The target of every write redirect in the text, which input the analysis cannot walk has no operand for.
      ...scripts.flatMap((script) =>
        [...script.text.matchAll(WRITTEN)]
          .flatMap((match) => fragmentTokens(match[1]!, script.ps).slice(0, 1))
          .filter((word) => word.literal && !ShellReadOnly.nullSink(word.value))
          .map((word) => ({ word: native(script)(word.value), glob: word.glob })),
      ),
    ]).map((item) => ({ ...item, role: "write" as const })),
  ]
  const relative = (word: string) =>
    !word.startsWith("~") && !path.isAbsolute(FSUtil.windowsPath(word, input.ctx.platform))
  // An absolute word names one place from any folder; a relative one is placed from each folder, or, when the folders
  // cannot be told, met as a trailing path.
  const placements = words.flatMap((item) =>
    reach === undefined && relative(item.word)
      ? []
      : (relative(item.word) ? (reach ?? []) : [input.cwd.absolute]).map((folder) => ({ ...item, folder })),
  )
  // Each word placed from those folders is checked against the denies only (`probes`), each place once, since many words
  // name one place from different folders; a folder outside the project that the input can be in is asked about as the
  // folder it is (`visited`, class 4).
  const spots = yield* Effect.forEach(
    placements.filter((item) => !item.glob),
    (item) =>
      both(item.folder, item.word).pipe(
        Effect.map((candidates) => candidates.map((candidate) => `${item.role}\0${candidate}`)),
      ),
    { concurrency: 8 },
  )
  const reached = yield* Effect.forEach(
    distinct(spots.flat()),
    (spot) => {
      const [role, candidate] = spot.split("\0") as ["read" | "write", string]
      return resolvePlace({ candidates: [candidate], kind: "file", role, removal: false, change: false, level: 0 })
    },
    { concurrency: 8 },
  )
  // The coordinator's decision of 16 Dec after review round 20 includes glob arguments even without a file role.
  const globs = [
    ...placements.filter((item) => item.glob),
    ...operands.flatMap(({ operand }) => {
      if (operand.form !== "glob") return []
      const role = WRITES.has(operand.role) ? "write" : "read"
      return operand.bases.map((folder) => ({ role, folder, word: operand.spelled }))
    }),
    ...all.flatMap((level) =>
      level.analysis.commands.flatMap((command, index) => {
        const bases = level.analysis.paths.scopes[index]?.bases ?? [input.cwd.absolute]
        return command.argv.slice(1).filter((word) => word.glob).flatMap((word) =>
          bases.map((folder) => ({ role: "read", folder, word: word.value })),
        )
      }),
    ),
  ]
  // Place each pattern both ways once per folder and role, even when the argument is also a known operand.
  const distinctGlobs = new Map(globs.map((item) => [`${item.role}\0${item.folder}\0${item.word}`, item]))
  const patterned = yield* Effect.forEach(
    distinctGlobs.values(),
    (item) =>
      both(item.folder, item.word).pipe(
        Effect.flatMap((candidates) => Effect.forEach(candidates, patternResource)),
        Effect.map((resources) => ({ role: item.role, resources })),
      ),
    { concurrency: 8 },
  )
  const unreadPatterns = yield* Effect.forEach(input.patterns ?? [], patternResource)
  // A folder the input may change to but that is not there is one the shell never is in. Folders that reach the root of
  // a drive (`cd ..` repeated) are every folder above the working one, which the question about the root stands for.
  const rootward = (reach ?? []).some((folder) => path.parse(folder).root === folder)
  const visited = rootward
    ? []
    : yield* Effect.forEach(
        yield* Effect.filter((reach ?? []).slice(1), (folder) => fs.isDir(folder)),
        (folder) =>
          resolvePlace({ candidates: [folder], kind: "directory", role: "read", removal: false, change: false, level: 0 }),
      )
  const action = (role: "read" | "write") => (role === "read" ? ("Read" as const) : ("Edit" as const))
  const trailing: Probe[] =
    unplacedInput && reach === undefined
      ? (["read", "write"] as const).flatMap((role) =>
          [false, true].flatMap((glob): Probe[] => {
            const resources = words
              .filter((item) => item.role === role && item.glob === glob && relative(item.word))
              .map((item) => item.word)
            return resources.length === 0
              ? []
              : [{ action: action(role), resources, trailing: true, ...(glob ? { glob: true as const } : {}) }]
          }),
        )
      : []
  // Round 19 checks mentions independently of the parser, including commands whose words are all placed.
  const fragments = rawFragments(input.text)
  const swept: Probe[] = (["Read", "Edit"] as const).flatMap((action) =>
    [false, true].flatMap((glob): Probe[] => {
      const resources = fragments.filter((fragment) => /[*?[]/.test(fragment) === glob)
      return resources.length === 0
        ? []
        : [{ action, resources, named: true, ...(glob ? { glob: true as const } : {}) }]
    }),
  )
  // The coordinator's decisions of 16 Dec after review round 21 and of 17 Dec after review round 22 (class 4): text
  // cannot see another spelling of a place (a link or junction, an 8.3 short name, the trailing dots and spaces Windows
  // drops), so a fragment also meets the denies by its real place, from the working folder and every folder the input
  // can reach. A place that is not there yet is the real place of its nearest folder that is, with the rest appended, so a
  // new file written through a link meets the deny of the folder it lands in; and a wildcard fragment is expanded on the
  // disk, each match that may be a link followed. A share is never asked the disk (class 6): neither a fragment that
  // names one nor a place a link leads to on one is looked up, and such a word is asked about as before.
  const win = input.ctx.platform === "win32"
  const local = fragments.map((fragment) => ({
    word: win ? fragment.replace(DEVICE_DRIVE, "") : native({ ps })(fragment),
    spelled: fragment,
  }))
  // The folders a relative fragment may be opened from: the working folder, each folder a command of a placed input
  // runs in, and every folder input Orbit cannot place can reach.
  const reachable = distinct([
    input.cwd.absolute,
    ...all.flatMap((level) => level.analysis.paths.scopes.flatMap((scope) => scope?.bases ?? [])),
    ...(reach ?? []),
  ])
  // Every check on the disk is paid from `CHECKS` (`meter`): a folder's listing, each part of a word walked, and each match
  // of a wildcard that may be a link. A word of one part is looked up only when the listing of its folder names it, so
  // ordinary text costs nothing; on Windows one that may be another spelling of a name (`SECRET~1.TXT`, `s.txt.`, a data
  // stream) is looked up whatever the listing says. Past the budget the deny rules cannot be checked (`crowded`).
  const meter = { left: CHECKS, crowded: false }
  const pay = (cost: number) => {
    meter.left -= cost
    if (meter.left < 0) meter.crowded = true
    return !meter.crowded
  }
  const listings = new Map<string, readonly { name: string; type: string }[] | undefined>()
  // A folder that is not there names nothing; one that is but cannot be listed may name anything.
  const listing = (folder: string) =>
    Effect.gen(function* () {
      if (listings.has(folder)) return listings.get(folder)
      if (!pay(1)) return []
      const entries = yield* fs
        .readDirectoryEntries(folder)
        .pipe(Effect.catch(() => fs.isDir(folder).pipe(Effect.map((dir) => (dir ? undefined : [])))))
      listings.set(folder, entries)
      return entries
    })
  yield* Effect.forEach(
    reachable,
    (folder) => (share(folder) ? Effect.sync(() => void listings.set(folder, [])) : listing(folder)),
    { discard: true },
  )
  const wild = (word: string) => /[*?[]/.test(word)
  const parts = (word: string) => word.split(win ? /[\\/]/ : "/")
  const lookups = budgeted(
    lookupsOf(local, (word) => (relative(word) ? reachable : [input.cwd.absolute]), relative),
    (spot) => {
      if (wild(spot.word) || !relative(spot.word) || /[\\/]/.test(spot.word) || spot.word === "." || spot.word === "..")
        return (spot.word.match(/[\\/]+/g)?.length ?? 0) + 1
      const entries = listings.get(spot.folder)
      return entries === undefined ||
        entries.some((entry) => sameName(entry.name, spot.word)) ||
        (win && /[~:]|[. ]$/.test(spot.word))
        ? 1
        : 0
    },
    meter.left,
  )
  meter.left -= lookups.spent
  meter.crowded = meter.crowded || lookups.crowded
  // Where a lead really is: its real place, or, when it is not there yet, the real place of its nearest folder that is,
  // with the rest appended as Windows names it (trailing dots and spaces dropped).
  const placeOf = (lead: string, tail: readonly string[] = []): Effect.Effect<string | undefined> =>
    fs.real(lead).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((real) => {
        if (real !== undefined) return fs.resolve(real).pipe(Effect.map((place) => path.join(place, ...tail)))
        const up = path.dirname(lead)
        const name = path.basename(lead)
        return up === lead
          ? Effect.succeed(undefined)
          : placeOf(up, [win ? name.replace(/[. ]+$/, "") || name : name, ...tail])
      }),
    )
  // The places a word names from a folder, links followed through `ProjectTrust`, which names a share without reading it.
  const leadsOf = (folder: string, word: string) =>
    both(folder, word).pipe(
      Effect.flatMap((candidates) => Effect.forEach(candidates, (candidate) => trust.leads(candidate))),
      Effect.flatMap((leads) =>
        Effect.forEach(distinct(leads).filter((lead) => !(win && LinkShare.isShare(lead))), (lead) => placeOf(lead)),
      ),
      Effect.map((places) => distinct(places.filter((place) => place !== undefined))),
    )
  // A wildcard word: its folder before the first wildcard part placed as a plain word is, then each wildcard part
  // matched against the listing of each folder reached so far (case ignored, dot names included, so it matches at least
  // what the shell does), each match that is not a plain file followed to its real place, and each run of literal parts
  // placed from there. A match and a run are followed as a plain word is (`leadsOf`), so one that leads to a share is
  // never read (class 6).
  const walk = (reached: readonly string[], rest: readonly string[]): Effect.Effect<readonly string[]> =>
    Effect.gen(function* () {
      const part = rest[0]
      if (part === undefined || reached.length === 0) return reached
      if (!wild(part)) {
        const next = rest.findIndex(wild)
        const run = next === -1 ? rest : rest.slice(0, next)
        if (!pay(reached.length * run.length)) return []
        const placed = yield* Effect.forEach(reached, (folder) => leadsOf(folder, run.join("/")))
        return yield* walk(distinct(placed.flat()), next === -1 ? [] : rest.slice(next))
      }
      // A shell may match a part that starts with a dot against `.` and `..` (bash without `globskipdots`), which the
      // matcher never does, so such a part takes both.
      const dots = part.startsWith(".") ? [".", ".."] : []
      const listed = yield* Effect.forEach(reached, (folder) =>
        listing(folder).pipe(
          Effect.map((entries) => [
            ...(entries ?? [])
              .filter(
                (entry) =>
                  (rest.length === 1 || entry.type !== "file") &&
                  fs.globMatch(part.toLowerCase(), entry.name.toLowerCase()),
              )
              .map((entry) => ({ folder, name: entry.name, file: entry.type === "file" })),
            ...dots.map((name) => ({ folder, name, file: false })),
          ]),
        ),
      )
      const matches = listed.flat()
      if (!pay(matches.filter((match) => !match.file).length)) return []
      const placed = yield* Effect.forEach(matches, (match) =>
        match.file ? Effect.succeed([path.join(match.folder, match.name)]) : leadsOf(match.folder, match.name),
      )
      return yield* walk(distinct(placed.flat()), rest.slice(1))
    })
  const expand = (folder: string, word: string) =>
    Effect.gen(function* () {
      const split = parts(word)
      const first = split.findIndex(wild)
      const roots = yield* leadsOf(folder, first === 0 ? "." : split.slice(0, first).join("/") + "/")
      return yield* walk(roots, split.slice(first))
    })
  const spelledBy = (spot: { spelled: string }) => (places: readonly string[]) =>
    places.map((place) => ({ place, spelled: spot.spelled }))
  const plain = yield* Effect.forEach(
    lookups.taken.filter((spot) => !wild(spot.word)),
    (spot) => leadsOf(spot.folder, spot.word).pipe(Effect.map(spelledBy(spot))),
    { concurrency: 8 },
  )
  // One at a time, since they share the listings and what is left of the budget.
  const expanded = yield* Effect.forEach(
    lookups.taken.filter((spot) => wild(spot.word)),
    (spot) => expand(spot.folder, spot.word).pipe(Effect.map(spelledBy(spot))),
  )
  const existing = [...plain, ...expanded]
  const reals = [...new Map(existing.flat().map((item) => [item.place, item] as const)).values()]
  const realProbes: Probe[] =
    reals.length === 0
      ? []
      : (["Read", "Edit"] as const).map((action) => ({
          action,
          resources: reals.map((item) => item.place),
          spelled: reals.map((item) => item.spelled),
          named: true,
        }))
  const patterns: Probe[] = (["read", "write"] as const).flatMap((role) => {
    const resources = distinct(
      [...patterned, { role: "read" as const, resources: unreadPatterns }]
        .filter((item) => item.role === role)
        .flatMap((item) => item.resources),
    )
    return resources.length === 0 ? [] : [{ action: action(role), resources, glob: true }]
  })
  // A relative argument whose folder cannot be told may be a file in any folder; a program's name is looked up elsewhere.
  const unknown =
    lost || rootward || (unplacedInput && reach === undefined && argued.some((item) => relative(item.word)))
      ? [
          yield* resolvePlace({
            candidates: [path.parse(input.cwd.absolute).root],
            kind: "directory",
            role: "read",
            removal: false,
            change: false,
            level: 0,
          }),
        ]
      : []
  const everything = [...resolved, ...extra, ...guessed, ...worded, ...placed, ...visited, ...unknown]

  const git = ShellSafety.runsGit(input.analysis, input.ctx.platform)
  const probed = git ? yield* probeGit(all, input.cwd.absolute, input.ctx) : { bare: [], dynamic: false }
  const bare = probed.bare

  const found = ShellSafety.check(input.analysis, {
    platform: input.ctx.platform,
    path: input.ctx.path,
    home: input.ctx.home,
    cwd: input.ctx.cwd,
    project: location.project.directory,
    location: location.directory,
    env: input.ctx.env,
    text: input.text,
    facts: {
      bare,
      real: resolved.flatMap((item, index) => {
        const { level, operand, file } = operands[index]!
        return level.depth === 0 && operand.role === "remove" && operand.form !== "glob" && item.real.length > 0
          ? [{ file, places: item.real }]
          : []
      }),
    },
  })

  return {
    places: everything.map(({ resources: _resources, external: _external, ...place }) => place),
    external: everything.flatMap((item) => item.external),
    probes: [
      // A mention may also be a guessed operand. Report the fragment and rule before a placement gives a generic denial.
      ...swept,
      ...realProbes,
      ...everything.flatMap((item) => {
        const actions = [...new Set(item.resources.map((entry) => entry.action))]
        return actions.map(
          (action): Probe => ({
            action,
            resources: item.resources.filter((entry) => entry.action === action).map((entry) => entry.resource),
          }),
        )
      }),
      // The places of the words of input Orbit cannot place, each once and only where no other probe names it.
      ...(["Read", "Edit"] as const).flatMap((action): Probe[] => {
        const named = new Set(
          everything.flatMap((item) => item.resources.filter((entry) => entry.action === action).map((entry) => entry.resource)),
        )
        const resources = distinct(
          reached.flatMap((item) => item.resources.filter((entry) => entry.action === action).map((entry) => entry.resource)),
        ).filter((resource) => !named.has(resource))
        return resources.length === 0 ? [] : [{ action, resources }]
      }),
      ...trailing,
      ...patterns,
      // Past the budget the real places of the command's words are not all known, so any Read or Edit deny with a place
      // refuses it, in every mode (the coordinator's decision of 17 Dec after review round 22); with none it is unplaced.
      ...(meter.crowded
        ? (["Read", "Edit"] as const).map((action): Probe => ({ action, resources: [], crowded: true }))
        : []),
    ],
    bare,
    findings: [
      ...found,
      ...own(all, operands, resolved, ps),
      // A folder that only the raw reading found and FileAccess cannot name never fails the call, but it is said.
      ...guessed
        .filter((item) => item.status === "unresolved")
        .map(() => ShellSafety.finding("too-complex", "unresolved-path")),
      ...(probed.dynamic ? [ShellSafety.finding("too-complex", "dynamic-git-dir")] : []),
      ...(unplacedInput || meter.crowded ? [ShellSafety.finding("too-complex", "unplaced")] : []),
    ].filter(unique),
    unplaced: unplacedInput || meter.crowded,
    anywhere: unknown.length > 0,
  } satisfies Facts
})

// Each fragment with each folder it may be opened from, each once (the coordinator's decisions of 16 Dec after review
// rounds 20 and 21): a relative one also by every part of it after a separator, which is what it ends in, so `$PWD/` or
// anything else in front does not hide the place, and an option by every value glued to its letters (`-aplain/s.txt`).
// It is read lazily, so a long fragment costs only what is taken.
function* lookupsOf(
  items: readonly { word: string; spelled: string }[],
  folders: (word: string) => readonly string[],
  relative: (word: string) => boolean,
) {
  const seen = new Set<string>()
  for (const item of items)
    for (const word of wordsOf(item.word, relative(item.word)))
      for (const folder of folders(item.word)) {
        const key = `${folder}\0${word}`
        if (seen.has(key)) continue
        seen.add(key)
        yield { word, folder, spelled: item.spelled }
      }
}

function* wordsOf(word: string, relative: boolean) {
  yield word
  if (relative)
    for (const match of word.matchAll(/[\\/]+/g)) {
      const tail = word.slice(match.index + match[0].length)
      if (tail !== "") yield tail
    }
  // A value glued to an option's letters (`-aplain/s.txt`, `-Path:plain\s.txt`, `--file:x`) starts after any of them,
  // or is the absolute path at their end (`-a/tmp/x`). A file name is at most `NAME_MAX` long, so a value glued further
  // from the end of the letters names no file.
  const dashes = /^-+/.exec(word)?.[0].length
  if (!dashes) return
  const letters = word.search(/[\\/]|$/)
  for (let at = Math.max(dashes + 1, letters - NAME_MAX); at < letters; at += 1) yield word.slice(at)
  if (letters < word.length) yield word.slice(letters)
}

// The lookups that fit in `budget` checks at what each `costs` (none for a lookup that is not made), what they spent, and
// whether any did not fit.
function budgeted<A>(items: Iterable<A>, costs: (item: A) => number, budget: number) {
  const taken: A[] = []
  let spent = 0
  for (const item of items) {
    const cost = costs(item)
    if (cost === 0) continue
    spent += cost
    if (spent > budget) return { taken, spent, crowded: true }
    taken.push(item)
  }
  return { taken, spent, crowded: false }
}

// Whether a listed name is the name a word spells, as a case-insensitive disk would read it.
function sameName(listed: string, word: string) {
  return listed.normalize("NFC").toLowerCase() === word.normalize("NFC").toLowerCase()
}

function unique(finding: ShellSafety.Finding, index: number, list: ShellSafety.Finding[]) {
  return (
    list.findIndex(
      (item) =>
        item.kind === finding.kind &&
        item.reason === finding.reason &&
        item.command === finding.command &&
        item.place === finding.place,
    ) === index
  )
}

// The guard's own findings: what the places say that the text alone did not.
function own(
  all: Level[],
  operands: { level: Level; operand: ShellPaths.Operand; file: number }[],
  resolved: { status: Place["status"]; why?: Place["why"] }[],
  ps: boolean,
) {
  const found: ShellSafety.Finding[] = []
  operands.forEach(({ level, operand }, index) => {
    const at = level.depth === 0 ? operand.command : undefined
    const place = resolved[index]!
    const unplaceable =
      place.status === "unresolved" &&
      (WRITES.has(operand.role) || (place.why !== undefined && place.why !== "dynamic"))
    if (unplaceable) found.push(ShellSafety.finding("too-complex", "unresolved-path", at))
    if (operand.form === "glob" && (WRITES.has(operand.role) || ps))
      found.push(ShellSafety.finding("too-complex", "glob-write", at))
    if (ps && operand.flags.includes("provider")) found.push(ShellSafety.finding("provider", "provider-path", at))
  })
  all.forEach((level) => {
    const files = level.analysis.paths
    files.unvalidatable.forEach((item) =>
      found.push(ShellSafety.finding("too-complex", "unvalidatable", level.depth === 0 ? item.command : undefined)),
    )
    if (ps) {
      if (
        files.directoryChanges > 0 &&
        files.files.some((operand) => !CD.has(level.analysis.commands[operand.command]?.head ?? ""))
      )
        found.push(ShellSafety.finding("directory", "location-path"))
      return
    }
    if (files.directoryChanges > 1) found.push(ShellSafety.finding("directory", "multiple-cd"))
    if (files.directoryChanges > 0 && files.files.some((operand) => WRITES.has(operand.role)))
      found.push(ShellSafety.finding("directory", "cd-write"))
  })
  return found
}

// ---------------------------------------------------------------------------------------------------------------------
// The one gate every entry point goes through

export type Authorize = {
  command: string
  shell: string
  cwd: FileAccess.Target
  env: Record<string, string | undefined>
  portable: boolean
  /** The folders the command may write when it runs inside the sandbox. Unset when it runs without one. */
  writable?: readonly string[]
  /** Who asks: the session, the agent and the tool call, when there is one, and traits when no tool call brings them. */
  base: Pick<Permission.AssertInput, "sessionID" | "agent" | "source" | "traits">
  /** More for the shell request's metadata, such as the text a client titles it with. */
  metadata?: Record<string, unknown>
}

/** The requests of one input, made but not yet checked or asked. */
export type Prepared = {
  analysis: Analysis
  external?: Permission.AssertInput
  shell?: Permission.AssertInput
  /** Every request of the input, the deny-only probes included. */
  requests: Permission.AssertInput[]
}

/**
 * Asks for everything a shell command needs before it may run: the folders it reaches outside the project, and the
 * command itself. Every request of the call is checked for a deny before the first question, so a call that a rule blocks
 * shows none. The tool and the `!` spans of a command both come through here, so they cannot disagree about what a
 * command does. Input that cannot be analysed is asked about, never refused. Returns the analysis it made. A caller with
 * several inputs prepares them all, runs `denyPass` over each, and only then asks, so a deny in the last one shows no
 * question about the first.
 */
export const authorize = Effect.fn("ShellGuard.authorize")(function* (input: Authorize) {
  const prepared = yield* prepare(input)
  yield* denyPass(prepared)
  yield* ask(prepared)
  return prepared.analysis
})

/** Fails with the block when a rule of the person's or the managed policy denies any request of the input. Asks nobody. */
export const denyPass = Effect.fn("ShellGuard.denyPass")(function* (prepared: Prepared) {
  const permission = yield* Permission.Service
  yield* Effect.forEach(prepared.requests, (item) =>
    permission.denied(item).pipe(Effect.flatMap((denied) => (denied ? permission.assert(item) : Effect.void))),
  )
})

/** Asks the folder question first, then the command. */
export const ask = Effect.fn("ShellGuard.ask")(function* (prepared: Prepared) {
  const permission = yield* Permission.Service
  if (prepared.external) yield* permission.assert(prepared.external)
  if (prepared.shell) yield* permission.assert(prepared.shell)
})

export const prepare = Effect.fn("ShellGuard.prepare")(function* (input: Authorize) {
  const access = yield* FileAccess.Service
  const parser = yield* PowerShellParse.Service
  const ctx: Context = {
    shell: input.shell,
    platform: process.platform,
    path: process.platform === "win32" ? path.win32 : path.posix,
    home: os.homedir(),
    cwd: input.cwd.absolute,
    env: input.env,
    // As `expansions` reads it for the folder question; `$PWD` is wherever an earlier change led, which is not known here.
    folder: (text) => (/\$PWD/i.test(text) ? undefined : ShellParse.directoryArgument(text, true, input.cwd.absolute, input.shell)),
  }
  // The one parse of the call. Input that cannot be analysed is a value here, never an error.
  const analysis = yield* inspect(input.command, ctx, { nested: true }).pipe(
    Effect.provideService(PowerShellParse.Service, parser),
  )
  const ps = isPowerShell(analysis)
  // A word that the command opens as a path and that names a share, a device or a data stream is refused as a file
  // tool's path in one is (`FileAccess`), before any disk is read: no rule is written for that spelling of a file, and
  // opening a share connects to its host (classes 4 and 6). A device spelling (`\\.\pipe\x`) has the share flag too. A
  // word the analysis only guesses is a path (`grep '//TODO'`, `git diff main:a.ts`), and a share or device it could not
  // read as a word, is asked about, as before.
  const spelled = levels(analysis, input.command)
    .flatMap((level) => level.analysis.paths.files)
    .find((operand) => !operand.guess && operand.flags.some((flag) => flag === "share" || flag === "stream"))
  if (spelled?.flags.includes("stream")) return yield* FileAccess.streamFailure(spelled.spelled)
  if (spelled !== undefined) return yield* FileAccess.shareFailure(spelled.spelled)
  // Every parse refuses an input over the length limit (`ShellParse.read`), so the scanners give up on it and it is split
  // into fragments below, which still name the folders it changes to; the portable scanner, quadratic on some inputs,
  // is not even started for it.
  const scanned = ps
    ? undefined
    : yield* scanBash(input.command, input.shell, input.cwd.absolute, input.portable && !analysis.opaque)
  // Input that cannot be analysed, or that a scanner gave up on, is also split into fragments: what they name is asked
  // about whatever else the command does, so the list is never empty for it.
  const fragmentary = analysis.opaque !== undefined || (!ps && scanned === undefined)
  const directories = [
    ...(ps ? (analysis.opaque ? [] : expansions(analysis, input.cwd.absolute, input.shell)) : (scanned?.directories ?? [])),
    ...(fragmentary ? locations(input.command, analysis.dialect, process.platform, input.cwd.absolute, input.shell) : []),
  ]
  // The raw text is read as well as the text with its comments and strings taken out: a misreading of the second can
  // only add a folder here, never drop one.
  // pwsh on Linux and macOS takes a backslash as a separator too, so a word of PowerShell is read that way on every host.
  const native = (word: string) => (ps && process.platform !== "win32" ? word.replaceAll("\\", "/") : word)
  // Each word is placed both ways, by its name and where the system opens it, and both are checked (class 3).
  const both = (word: string) =>
    access
      .opens(input.cwd.absolute, native(word))
      .pipe(Effect.map((opened) => [...new Set([FileAccess.resolvePath(input.cwd.absolute, native(word)), opened])]))
  const read = (folders: string[]) => Effect.forEach(folders, both).pipe(Effect.map((placed) => placed.flat()))
  const loose = fragmentary
    ? locations(input.command, analysis.dialect, process.platform, input.cwd.absolute, input.shell, true)
    : []
  // The words of input that cannot be analysed (a PowerShell parse host that is not ready yet, a parse error): nothing
  // else places what such a command opens, so each is placed as a file it may read, but for the folders it changes to,
  // which are placed as folders above, and the null sinks, which open nothing. The order of its commands is not known,
  // so a relative word is placed from the working folder and from every folder the input changes to.
  const readings = fragmentary ? [...readWords(input.command, ps, false), ...readWords(input.command, ps, true)] : []
  const fragments = distinct(readings.map((word) => word.value))
  // A word that is still a wildcard once read names the files it matches there, which a deny meets as a pattern.
  const globs = distinct(readings.filter((word) => word.glob).map((word) => redirected(word.value)))
  const changes = [...directories, ...loose]
  const files = fragments
    .map(redirected)
    .filter((word) => word !== "" && !changes.includes(word) && !ShellReadOnly.nullSink(word))
  const relative = (word: string) =>
    !word.startsWith("~") && !path.isAbsolute(FSUtil.windowsPath(native(word), process.platform))
  const opensFiles = distinct([
    ...files,
    ...changes.flatMap((folder) => files.filter(relative).map((word) => `${folder}/${word}`)),
  ])
  const opensPatterns = distinct([
    ...globs,
    ...changes.flatMap((folder) => globs.filter(relative).map((word) => `${folder}/${word}`)),
  ])
  const gathered = yield* facts({
    analysis,
    text: input.command,
    ctx,
    cwd: input.cwd,
    directories: yield* read(directories),
    loose: yield* read(loose.filter((folder) => !directories.includes(folder))),
    words: yield* read(opensFiles),
    patterns: yield* read(opensPatterns),
    writable: input.writable,
    adrift: fragmentary && adrift(input.command, analysis.dialect, process.platform),
  })
  // A plain word of the command that a link in an untrusted project leads out of it, such as `cfg/orbit.json` in
  // `cat cfg/orbit.json`, is asked about as the folder it really is in. A path the command builds as it runs is not.
  const literal = [...(ps ? words(analysis) : yield* ShellParse.operands(input.command, input.shell)), ...fragments]
  // pwsh on Linux and macOS starts a program that is no cmdlet (`cat`, `rm`) with the word as written, so its words are
  // placed too, as every word is: both ways, and the stricter answer wins (class 3).
  const opened =
    ps && process.platform !== "win32"
      ? analysis.commands.flatMap((command) =>
          command.source && (command.application || !command.head.includes("-")) ? argumentWords(command.source) : [],
        )
      : []
  const escaped = yield* access.escaped(yield* read([...literal, ...opened]))
  const folders = access.externalRequest([input.cwd, ...gathered.external, ...escaped], input.base)
  // The question about the root of the drive stands for "any folder", so it saves nothing: an "always" would allow every
  // folder of the drive, all of `/` on POSIX (class 8).
  const external = folders && { ...folders, shell: true, ...(gathered.anywhere ? { save: [] } : {}) }
  // Input whose words cannot all be placed is asked about as input Orbit cannot analyse is: the whole text and its
  // fragments, so a deny written for any of them meets it, with no "always" (the coordinator's decision of 12 Dec).
  const requested = gathered.unplaced
    ? opaque(analysis, input.command.trim(), scanned)
    : request(analysis, input.command, scanned, gathered.findings)
  // Accept-edits may allow a command of file-system commands alone (`ShellPaths.Facts.fileEdit`) only when every place it
  // names really is in the session's folder or the project's: a place the sandbox may write elsewhere, or one that cannot
  // be placed, keeps the question (class 4). The working directories are Permission's (`Permission.workingDirectories`).
  const location = yield* Location.Service
  const fs = yield* FSUtil.Service
  const working = Permission.workingDirectories(
    yield* Effect.forEach([location.directory, location.project.directory], fs.resolve),
  )
  const fileEdit =
    analysis.paths.fileEdit &&
    gathered.places.every(
      (place) =>
        place.status !== "unresolved" &&
        place.real.every((real) => working.some((folder) => FSUtil.contains(folder, real))),
    )
  const command = (asked: Request): Permission.AssertInput => ({
    action: "Bash",
    resources: asked.resources,
    // A command that runs in PowerShell is named by `PowerShell` rules, and every rule for it ignores case.
    ...(ps ? { powershell: true } : {}),
    ...(asked.save.length > 0 ? { save: asked.save } : {}),
    ...(asked.aliases ? { aliases: asked.aliases } : {}),
    ...(fileEdit ? { fileEdit } : {}),
    ...(gathered.unplaced ? { unplaced: true } : {}),
    // The folder the command runs in, as resolved here, so a client shows it rather than the input's spelling, and the
    // real folder when a link in an untrusted project leads there. The findings only describe, for now.
    metadata: { workdir: input.cwd.place, findings: gathered.findings, ...input.metadata },
    ...input.base,
  })
  // A command that asks nothing (an assignment, a comment, a change of folder) is asked about as a whole only when a
  // native rule of the shell denies or asks it (a whole-tool ask, or a rule the command meets), and the question shows
  // the command. Any other rule (a mode's ask, a legacy whole ask, a native rule for another command) leaves it unasked.
  const whole = command({ resources: [input.command.trim()], save: [] })
  const permission = yield* Permission.Service
  const shell = requested !== undefined ? command(requested) : (yield* permission.nativelyAsked(whole)) ? whole : undefined
  const requests = [
    ...(shell ? [shell] : []),
    ...(external ? [external] : []),
    ...gathered.probes.map(
      (probe): Permission.AssertInput => ({
        action: probe.action,
        resources: probe.resources,
        probe: true,
        ...(probe.trailing ? { trailing: true } : {}),
        ...(probe.named ? { named: true } : {}),
        ...(probe.spelled ? { spelled: probe.spelled } : {}),
        ...(probe.glob ? { glob: true } : {}),
        ...(probe.crowded ? { crowded: true } : {}),
        ...input.base,
      }),
    ),
  ]
  return { analysis, external, shell, requests } satisfies Prepared
})

// The bash scanner's view of the input. The legacy scan reads what the analysis could not, and always supplies the
// redirected statements without a command and the folders to change to; the portable scanner replaces its commands when it
// is configured and can read the input, and a scanner that cannot never fails the call.
const scanBash = Effect.fnUntraced(function* (command: string, shell: string, cwd: string, portable: boolean) {
  const none = () => Effect.succeed(undefined)
  const legacy = yield* ShellParse.scan(command, shell, cwd).pipe(Effect.catch(none))
  const bare = yield* ShellParse.bare(command)
  const scanned = portable
    ? yield* ShellParse.scan(command, shell, cwd, { portable }).pipe(Effect.catch(none))
    : undefined
  const result = scanned ?? legacy
  return result && bare.length > 0 ? { ...result, bare } : result
})

// ---------------------------------------------------------------------------------------------------------------------
// The bare-repository probe

const GITDIR_LIMIT = 4096
const GIT_DIR = /(?:^|[\s;&|(])(?:export\s+)?GIT_DIR=("[^"]*"|'[^']*'|[^\s;&|)]*)/g

// Walks from each folder git could start in up to the root, as git's discovery does, and reports a folder that looks like
// a repository but is not a normal checkout, a `.git` file that points somewhere unverified, and a git directory named on the
// command line. It only stats and reads small `.git` files. It never runs git and never opens a share (class 1, 5, 6).
const probeGit = Effect.fnUntraced(function* (all: Level[], workdir: string, ctx: Context) {
  const access = yield* FileAccess.Service
  const trust = yield* ProjectTrust.Service
  const fs = yield* FSUtil.Service
  const found: NonNullable<ShellSafety.GuardFacts["bare"]> = []
  const share = (file: string) => process.platform === "win32" && /^[\\/]{2}/.test(file)
  // What a part is. A part that is a share, or leads to one through a link the repository ships, is "Share": it is never
  // stat-ed, because that connects to a host the repository chose (class 6).
  const type = Effect.fnUntraced(function* (file: string) {
    if (share(file) || (yield* LinkShare.of(fs, file)) !== undefined) return "Share" as const
    return yield* fs.stat(file).pipe(
      Effect.map((info) => info.type),
      Effect.orElseSucceed(() => undefined),
    )
  })
  const same = (left: string, right: string) =>
    process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right

  const bases: string[] = [workdir]
  const named: { base: string; value: string }[] = []
  // A git directory built as the command runs: the folder git will use is unknown, whatever form the assignment takes.
  const dynamic = all.some((level) =>
    [...level.text.matchAll(GIT_DIR)].some((match) => /[$`(]/.test(match[1]!.replace(/^(["'])(.*)\1$/, "$2"))),
  )
  // A folder git starts in, or a git directory named from one, is placed by its name here and, below, where the system
  // opens it, links followed before a later `..` (class 3).
  const climbs: { trails: readonly ShellPaths.Trail[]; value: string; named: boolean }[] = []
  all.forEach((level) => {
    level.analysis.paths.scopes.forEach((scope) => {
      bases.push(...scope.bases)
      climbs.push({ trails: scope.trails, value: ".", named: false })
    })
    level.analysis.commands.forEach((command, index) => {
      if (!gitProgram(command)) return
      const scope = level.analysis.paths.scopes[index] ?? { bases: [workdir], trails: [{ from: workdir, path: "" }] }
      const words = command.argv.slice(command.argv.length - command.inner.length + 1)
      const name = (value: string) => {
        scope.bases.forEach((base) => named.push({ base, value }))
        climbs.push({ trails: scope.trails, value, named: true })
      }
      for (let at = 0; at < words.length; at++) {
        const word = words[at]!
        if (!word.value.startsWith("-")) break
        const next = words[at + 1]
        if (word.value === "-C" && next?.literal) {
          bases.push(...scope.bases.map((base) => path.resolve(base, next.value)))
          climbs.push({ trails: scope.trails, value: next.value, named: false })
          at++
        } else if (word.value.startsWith("--git-dir=") && word.literal) {
          name(word.value.slice("--git-dir=".length))
        } else if (word.value === "--git-dir" && next?.literal) {
          name(next.value)
          at++
        } else if (["-c", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source", "--shallow-file"].includes(word.value)) at++
      }
    })
    ;[...level.text.matchAll(GIT_DIR)]
      .map((match) => match[1]!.replace(/^(["'])(.*)\1$/, "$2"))
      .filter((value) => !/[$`(]/.test(value))
      .forEach((value) => named.push({ base: workdir, value }))
  })
  yield* Effect.forEach(climbs, (item) =>
    Effect.forEach(item.trails, (trail) => access.opens(trail.from, ShellPaths.along(trail, item.value, ctx).path)).pipe(
      Effect.map((found) =>
        found.forEach((place) => (item.named ? named.push({ base: workdir, value: place }) : bases.push(place))),
      ),
    ),
  )

  const own = new Map<string, string>()
  // Whether the `.git` of a folder is a normal repository directory.
  const normal = (folder: string) => type(path.join(folder, ".git", "HEAD")).pipe(Effect.map((kind) => kind === "File"))

  // The linked worktrees and submodules that git itself makes: the git directory they name must point back at this folder
  // or sit under an enclosing repository's modules folder. Anything else a repository ships is unverified.
  const verified = Effect.fnUntraced(function* (folder: string) {
    const file = path.join(folder, ".git")
    const size = yield* fs.stat(file).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => Infinity),
    )
    if (size > GITDIR_LIMIT) return false
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
    const line = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(text)
    if (!line || share(line[1]!)) return false
    const target = path.resolve(folder, line[1]!)
    const leads = yield* trust.leads(target)
    if (share(leads)) return false
    if (path.basename(path.dirname(leads)) === "worktrees") {
      const backFile = path.join(leads, "gitdir")
      const back =
        (yield* type(backFile)) === "File"
          ? yield* fs.readFileString(backFile).pipe(Effect.orElseSucceed(() => ""))
          : ""

      const wanted = yield* trust.leads(file)
      if (back.trim() !== "" && same(yield* trust.leads(path.resolve(leads, back.trim())), wanted)) return true
    }
    for (let above = path.dirname(folder); ; above = path.dirname(above)) {
      if ((yield* type(path.join(above, ".git"))) === "Directory") {
        const modules = yield* trust.leads(path.join(above, ".git", "modules"))
        if (FSUtil.contains(modules, leads) && !same(modules, leads)) return true
      }
      if (path.dirname(above) === above) return false
    }
  })

  yield* Effect.forEach(
    [...new Set(bases)],
    Effect.fnUntraced(function* (base) {
      for (let folder = yield* trust.leads(base); ; folder = path.dirname(folder)) {
        const entry = yield* type(path.join(folder, ".git"))
        if (entry === "Share") {
          found.push({ base: folder, why: "unverified-gitdir" })
          return
        }
        if (entry === "File") {
          if (!(yield* verified(folder))) found.push({ base: folder, why: "unverified-gitdir" })
          if (base === workdir) own.set(folder, path.join(folder, ".git"))
          return
        }
        if (entry === "Directory" && (yield* normal(folder))) {
          if (base === workdir) own.set(folder, yield* trust.leads(path.join(folder, ".git")))
          return
        }
        // No valid `.git` here: any one of these makes git take the folder itself for a repository.
        const indicators = yield* Effect.forEach(["HEAD", "objects", "refs"], (name) => type(path.join(folder, name)))
        if (
          indicators.includes("Share") ||
          indicators[0] === "File" ||
          indicators[1] === "Directory" ||
          indicators[2] === "Directory"
        )
          found.push({ base: folder, why: "indicators" })
        if (path.dirname(folder) === folder) return
      }
    }),
  )

  const repository = [...own.values()][0]
  yield* Effect.forEach(named, ({ base, value }) =>
    Effect.gen(function* () {
      const leads = yield* trust.leads(path.resolve(base, value))
      if (repository === undefined || !same(leads, repository)) found.push({ base, why: "git-dir" })
    }),
  )
  return {
    bare: found.filter(
      (item, index) => found.findIndex((other) => other.base === item.base && other.why === item.why) === index,
    ),
    dynamic,
  }
})

function gitProgram(command: Command) {
  const name = path
    .basename(command.inner[0] ?? "")
    .toLowerCase()
    .replace(/\.exe$/, "")
  return name === "git"
}

// ---------------------------------------------------------------------------------------------------------------------
// The shell request

export type Request = {
  resources: string[]
  save: string[]
  aliases?: Record<string, string[]>
}

/**
 * What the shell permission request holds for this input, or undefined when the input is inert: only assignments,
 * declarations without substitutions, directory changes and comments. `scan` is the bash scanner's result (the legacy
 * one when the analysis could not read the input).
 */
export function request(
  analysis: Analysis,
  text: string,
  scan: ShellParse.Result | undefined,
  findings: ShellSafety.Finding[],
): Request | undefined {
  const whole = text.trim()
  if (analysis.opaque) return opaque(analysis, whole, scan)
  if (isPowerShell(analysis)) return powershell(analysis, whole, findings)
  const resources = [...(scan?.commands.map((command) => command.resource) ?? []), ...(scan?.bare ?? [])]
  // The saves stay one per scanned command, as they always were: a client may pair them with the commands.
  if (resources.length > 0) {
    // A declaration that prints the environment is a request of its own beside the scanned commands, so a Bash ask or a rule
    // for it applies and a grant for the other command does not lift it (class 8).
    const printed = analysis.commands
      .filter((command) => PRINTERS.has(command.head) && !assigns(command))
      .map((command) => command.text.trim())
      .filter((resource) => resource !== "" && !resources.includes(resource))
    return { resources: distinct([...resources, ...printed]), save: scan?.commands.map((command) => command.save) ?? [] }
  }
  if (findings.length === 0 && inert(analysis)) return undefined
  return { resources: [whole], save: [] }
}

function distinct<A>(list: readonly A[]) {
  return [...new Set(list)]
}

function distinctWords<A extends { word: string; glob: boolean }>(list: readonly A[]) {
  return list.filter((item, index) => list.findIndex((other) => other.word === item.word && other.glob === item.glob) === index)
}

// Input that Orbit cannot analyse is asked about as a whole and as its fragments, with no saved grant: a fragment can deny
// or ask but never lift the whole.
function opaque(analysis: Analysis, whole: string, scan: ShellParse.Result | undefined): Request {
  const ps = isPowerShell(analysis)
  const pieces = ps
    ? ShellSafety.fragments(whole).map((piece) => piece.replace(/^(["'])(.*?)\1(?=\s|$)/, "$2"))
    : bashFragments(whole)
  const spelled = ps ? pieces.map((piece) => spellings(piece, analysis)) : []
  const aliases = Object.fromEntries(
    // A path or module-qualified first word puts its spellings on the stripped resource, never on the piece: a rule written for
    // the cmdlet then meets the stripped spelling (a deny), while the piece, which may be a program of the repository, still
    // needs a rule of its own.
    spelled.filter((item) => item.names.length > 0).map((item) => [item.stripped ?? item.piece, item.names]),
  )
  return {
    resources: distinct([
      whole,
      ...(scan?.commands.map((command) => command.resource) ?? []),
      ...(scan?.bare ?? []),
      ...pieces,
      // A module-qualified or path-like first word is also judged under its stripped name, as a parsed application is, so a
      // deny written for the cmdlet meets it and an allow cannot lift it.
      ...spelled.flatMap((item) => (item.stripped === undefined ? [] : [item.stripped])),
    ]).filter((item) => item !== ""),
    save: [],
    ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
  }
}

// The spellings a PowerShell rule may be written in for a fragment of unreadable input: its first word without quotes, call
// operator or module qualifier, that word's cmdlet and every alias of it here, each followed by the rest of the fragment
// after one space (so a tab does not hide it).
function spellings(piece: string, analysis: Analysis) {
  const match = /^[&.]?\s*(["']?)([^\s"']+)\1(?=\s|$)/.exec(piece)
  if (!match) return { piece, names: [] as string[], stripped: undefined }
  const bare = strip(match[2]!)
  const target = aliasTarget(bare.toLowerCase(), analysis.dialect, process.platform) ?? bare.toLowerCase()
  const rest = piece.slice(match[0].length).trim()
  const names = [
    ...new Map(
      [bare, target, ...aliasNames().filter((alias) => aliasTarget(alias, analysis.dialect, process.platform) === target)].map(
        (name) => [name.toLowerCase(), name] as const,
      ),
    ).values(),
  ].map((name) => (rest === "" ? name : name + " " + rest))
  return { piece, names, stripped: bare === match[2] ? undefined : names[0] }
}

function bashFragments(text: string) {
  return text
    .split(/[;|&\n(){}]/)
    .flatMap((piece) => {
      const words = piece.trim().split(/\s+/).filter(Boolean)
      // Leading `NAME=value` assignments belong to no program.
      const start = words.findIndex((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
      const rest = start === -1 ? [] : words.slice(start)
      return [rest.join(" "), ShellWrappers.unwrap(rest).inner.join(" ")]
    })
    .filter((piece) => piece !== "")
}

const DECLARATIONS = new Set([
  "export",
  "declare",
  "typeset",
  "local",
  "readonly",
  "unset",
  "cd",
  "pushd",
  "popd",
])

function inert(analysis: Analysis) {
  return (
    analysis.dialect === "bash" &&
    analysis.redirects.length === 0 &&
    !analysis.features.substitution &&
    !analysis.features.heredoc &&
    !analysis.features.herestring &&
    analysis.commands.every(
      (command) =>
        DECLARATIONS.has(command.head) &&
        command.redirects.length === 0 &&
        command.argv.every((word) => word.literal) &&
        (!PRINTERS.has(command.head) || assigns(command)),
    )
  )
}

// These builtins list every variable (or function) with its value when they get no name or a print flag, which would carry
// the environment's credentials to the model. They are inert only when they set named variables.
const PRINTERS = new Set(["export", "declare", "typeset", "local", "readonly"])

function assigns(command: Command) {
  const words = command.argv.slice(1).map((word) => word.value)
  const flags = words.filter((word) => word.startsWith("-"))
  const names = words.filter((word) => !word.startsWith("-"))
  return (
    names.length > 0 &&
    names.every((word) => /^[A-Za-z_][A-Za-z0-9_]*(?:=|$)/.test(word)) &&
    !flags.some((flag) => /[pfF]/.test(flag))
  )
}

// ---------------------------------------------------------------------------------------------------------------------
// PowerShell: everything comes from PowerShell's own parse

// Programs and cmdlets that an "always" grant must never name: they start other programs, run files or script blocks, load
// code, reach the network, redefine names, or are interpreters.
const NEVER = new Set(
  [
    "pwsh powershell cmd sh bash zsh wsl bun deno node python python3 ruby perl php npx start-process start saps invoke-expression iex",
    "invoke-command icm start-job invoke-item ii import-module ipmo install-module install-package install-script save-module update-module",
    "new-module add-type invoke-webrequest iwr curl wget invoke-restmethod irm start-bitstransfer set-alias sal new-alias nal",
    "set-variable sv new-variable nv remove-variable rv clear-variable clv get-wmiobject gwmi invoke-wmimethod get-ciminstance gcim",
    "invoke-cimmethod new-cimsession foreach-object foreach %",
    // Spawners and code runners that a saved "name *" would lift for every argument.
    "start-threadjob register-scheduledjob register-engineevent register-objectevent register-wmievent new-pssession",
    "enter-pssession save-script new-object python2 tsx lua bunx ssh py new-psdrive",
    // Cmdlets whose script-block and member-access arguments run code: a saved "name *" would lift every such argument. Each
    // is listed with its aliases, since a written alias is checked as spelled.
    "where-object where ? select-object select sort-object sort group-object group measure-object measure",
    "format-table ft format-list fl format-wide fw format-custom fc out-string out-host oh write-output echo write",
    "write-host start-sleep sleep invoke-wmimethod iwmi invoke-cimmethod icim",
    // Programs whose arguments change what they do (`route add`, `hostname NAME`, `ipconfig /release`).
    "ipconfig hostname route",
  ]
    .join(" ")
    .split(" "),
)

function powershell(analysis: Analysis, whole: string, findings: ShellSafety.Finding[]): Request | undefined {
  const summary = analysis.summary
  if (summary === undefined) return { resources: [whole], save: [] }
  const resources: string[] = []
  const save: string[] = []
  const aliases: Record<string, string[]> = {}

  summary.commands
    .filter((command) => !relocation(command))
    .forEach((command) => {
      const resource = command.text.trim()
      resources.push(resource)
      const grant = saved(command)
      if (grant !== undefined) save.push(grant)
      if (command.class === "cmdlet") aliases[resource] = canonical(command, analysis)
      else if (command.class === "application" && command.name !== "" && command.dynamic === false) {
        // An application is never lifted by a rule written for a cmdlet. Its stripped spelling is judged as a resource of its own,
        // so a deny written for the cmdlet still meets it, and an allow cannot.
        const stripped = [command.name, ...command.arguments.map((argument) => argument.text)].join(" ")
        if (stripped !== resource) resources.push(stripped)
      }
    })

  summary.statements
    .filter((statement) => statement.top)
    .forEach((statement) => {
      const text = statement.text.trim()
      const commands =
        statement.kind === "PipelineAst" &&
        !statement.assignment &&
        statement.elements.every((element) => element.kind === "command")
      if (!commands) {
        resources.push(text)
        if (!/[*?\r\n]/.test(text)) save.push(text)
        return
      }
      // A redirect to a file is asked about as the statement, which no grant for its commands covers.
      if (statement.redirects.some((redirect) => redirect.kind === "file" && redirect.nullSink !== true))
        resources.push(text)
    })

  const listed = distinct(resources).filter((item) => item !== "")
  if (listed.length > 0)
    return {
      resources: listed,
      save: distinct(save),
      ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
    }
  if (findings.length === 0 && inertPowerShell(summary)) return undefined
  return { resources: [whole], save: [] }
}

function inertPowerShell(summary: PowerShellParse.Summary) {
  if (summary.usings.length > 0 || summary.requires || summary.stopParsing) return false
  return summary.statements
    .filter((statement) => statement.top)
    .every(
      (statement) =>
        statement.redirects.length === 0 &&
        !statement.memberAccess &&
        !statement.subexpression &&
        !statement.expandable &&
        !statement.scriptBlock &&
        (/^\$(?!env:)[A-Za-z_]\w*\s*=\s*(?:'[^']*'|"[^"$`]*"|\d+(?:\.\d+)?|\$(?:true|false|null))$/i.test(
          statement.text.trim(),
        ) ||
          (statement.kind === "PipelineAst" &&
            statement.elements.every((element) => element.kind === "command" && relocation(element.command)))),
    )
}

const PLAIN_ARGUMENTS = new Set(["StringConstantExpressionAst", "ConstantExpressionAst", "VariableExpressionAst"])

// A location cmdlet whose arguments are constants, variables or parameters. A path spelling such as scripts\Set-Location is
// an application (a script or program of the repository), and a script block, parenthesis or subexpression argument runs
// code, so neither may drop out of the request.
function relocation(command: PowerShellParse.Command) {
  return (
    command.class === "cmdlet" &&
    !command.dynamic &&
    MOVES.has(command.name) &&
    command.arguments.every(
      (argument) =>
        PLAIN_ARGUMENTS.has(argument.kind) ||
        (argument.kind === "CommandParameterAst" &&
          (argument.bound === undefined || PLAIN_ARGUMENTS.has(argument.bound.kind))),
    )
  )
}

function strip(name: string) {
  return name.replace(/^(["'])(.*)\1$/, "$2").replace(/^.*\\/, "")
}

// The spellings a rule may be written in for this cmdlet: the name as written without its module qualifier and quotes, the
// cmdlet's own name and each of its aliases here, each followed by the arguments as written, joined by single spaces.
function canonical(command: PowerShellParse.Command, analysis: Analysis) {
  const given = command.arguments.map((argument) => argument.text)
  const names = distinct([
    strip(command.written),
    command.name,
    ...aliasNames().filter((alias) => aliasTarget(alias, analysis.dialect, process.platform) === command.name),
  ])
  return names.map((name) => [name, ...given].join(" "))
}

// The pattern an "always" reply would save for this command: none for what could run anything.
function saved(command: PowerShellParse.Command) {
  const written = strip(command.written)
  const lower = [command.name, written.toLowerCase()]
  if (command.dynamic || command.placeholder || lower.some((name) => NEVER.has(name))) return undefined
  if (command.class === "cmdlet") return `${written} *`
  // A program, or a function of the script: a plain name, never a path, a file or a module-qualified name.
  if (/[\\/]/.test(command.written) || /\.[A-Za-z0-9]+$/.test(written) || !/^[\w-]+$/.test(written)) return undefined
  const positional: string[] = []
  const words = [written]
  for (const argument of command.arguments) {
    if (argument.parameter !== undefined) continue
    if (
      argument.kind !== "StringConstantExpressionAst" ||
      argument.value === undefined ||
      /[\s\\]/.test(argument.value)
    )
      break
    positional.push(argument.value)
    words.push(argument.value)
  }
  // The sentinel shows a program whose prefix needs more words than the command has: a bare `git` would allow every subcommand.
  const sentinel = ShellParse.prefix([...words, "\u0000"])
  if (sentinel.includes("\u0000")) return undefined
  return `${ShellParse.prefix(words).join(" ")} *`
}

/**
 * The folders that the location commands of a PowerShell parse change to when the argument holds a variable the shell
 * defines for folders (`$HOME`, `$env:NAME`, `$PWD`): the analysis leaves such an operand dynamic, and the person is still
 * asked about the folder it names.
 */
export function expansions(analysis: Analysis, cwd: string, shell: string) {
  return (analysis.summary?.commands ?? [])
    .filter(
      (command) => LOCATION.has(command.name) && command.name !== "new-psdrive" && command.name !== "pop-location",
    )
    .flatMap((command) =>
      // PowerShell 7 goes home for a Set-Location with no target: nothing, only parameters that take no path, or an empty
      // path (which the folder reading below turns into home).
      [
        ...(command.name === "set-location" &&
        !namesTarget(
          command.arguments
            .filter((argument) => argument.text !== "--")
            .map((argument) => ({ parameter: argument.parameter, bound: argument.bound !== undefined })),
        )
          ? [os.homedir()]
          : []),
        ...command.arguments.flatMap((argument) => {
        // A word with a variable is read as written; any other word is the constant the parser folded, with its quotes
        // joined (`../out"side"` is `../outside`), so the folder shown never holds a quote character.
        const word =
          argument.parameter === undefined
            ? { text: argument.text, value: argument.value }
            : pathParameter(argument.parameter)
              ? { text: argument.bound?.text, value: argument.bound?.value }
              : undefined
        if (word?.text === undefined) return []
        const folder = word.text.includes("$")
          ? ShellParse.directoryArgument(word.text, true, cwd, shell)
          : word.value === undefined
            ? undefined
            : ShellParse.directoryArgument(word.value, true, cwd, shell)
        return folder === undefined ? [] : [folder]
      }),
      ],
    )
}

// Whether the arguments of a Set-Location name a place: a positional word or a path parameter. Any other parameter that is
// not bound with a colon is taken to read the word after it (`-ErrorAction Stop`) unless it is a switch. Wrongly taking a
// switch for a parameter that reads a value only adds the home question.
function namesTarget(items: { parameter?: string; bound: boolean }[]) {
  const switches = ["passthru", "verbose", "debug"]
  for (let index = 0; index < items.length; index++) {
    const item = items[index]!
    if (item.parameter === undefined) return true
    if (pathParameter(item.parameter)) return true
    const lower = item.parameter.toLowerCase()
    if (item.bound || lower === "vb" || lower === "db" || (lower.length >= 3 && switches.some((name) => name.startsWith(lower)))) continue
    index++
  }
  return false
}

/**
 * The literal words that the commands of a PowerShell parse take as arguments, and the files they redirect to, with
 * parameters left out: what a command may open as a path, for the check that finds a link in an untrusted project that
 * leads out of it. A word the parser could not fold to a constant is not here.
 */
export function words(analysis: Analysis) {
  return (analysis.summary?.statements ?? [])
    .flatMap((statement) => [
      ...statement.elements.flatMap((element) => argumentWords(element.command)),
      ...statement.redirects.flatMap((redirect) => (redirect.value === undefined ? [] : [redirect.value])),
    ])
    .filter((word) => word !== "")
}

/** The literal words a PowerShell command takes as arguments, with parameters left out. */
function argumentWords(command: PowerShellParse.Command) {
  return command.arguments.flatMap((argument) => [
    ...(argument.parameter === undefined && argument.value !== undefined ? [argument.value] : []),
    // -Path:value binds its value to the parameter.
    ...(argument.bound?.value === undefined ? [] : [argument.bound.value]),
    // The elements of `a,b`, which the parser keeps apart from the argument's own value.
    ...(argument.elements ?? []).flatMap((item) => (item.value === undefined ? [] : [item.value])),
  ])
}


/**
 * The folders that the fragments of an input change to, for input that was not analysed: a fragment that starts with a
 * directory-changing command and names a place, in every word that is not a parameter and in the value of a path
 * parameter. Absolute or relative as written; `$HOME`, `$env:NAME`, `${env:NAME}`, `$PWD` and `$PSHOME` are expanded. A
 * target built as the command runs (`../out/$X`) names the nearest folder before the part that is built, and nothing when
 * no folder comes first.
 */
export function locations(
  text: string,
  dialect: Analysis["dialect"],
  platform: NodeJS.Platform,
  cwd = "",
  shell = "",
  raw = false,
) {
  return changes(text, dialect, platform, cwd, shell, raw).folders
}

// The folders of `locations`, and whether a change leads somewhere its text does not give (`lost`): a target built as
// it runs, `-`, `popd`, `Pop-Location`, and a bash `cd` or `pushd` with no target.
function changes(text: string, dialect: Analysis["dialect"], platform: NodeJS.Platform, cwd: string, shell: string, raw: boolean) {
  const ps = dialect === "powershell-5.1" || dialect === "pwsh"
  const lost: boolean[] = []
  const found = pieces(readable(text, ps, raw), ps).flatMap((whole) => variants(whole.text, ps, raw).flatMap((fragment) => {
    const words = peeled(fragmentTokens(fragment, ps), ps)
    if (words.length === 0) return []
    const head = words[0]!.value
    // A module-qualified name (`Microsoft.PowerShell.Management\Set-Location`) is the cmdlet.
    const name = ps ? head.replace(/^.*\\/, "").toLowerCase() : head
    const target = ps ? (aliasTarget(name, dialect, platform) ?? name) : head
    if (target === (ps ? "pop-location" : "popd")) lost.push(true)
    if (!(ps ? MOVES.has(target) && target !== "pop-location" : target === "cd" || target === "pushd")) return []
    // A comment ends the words; bash takes only the first operand of cd and pushd.
    const comment = words.findIndex((word, index) => index > 0 && /^(#|<#)/.test(word.raw))
    const operands = words.slice(1, comment === -1 ? undefined : comment)
    // PowerShell 7 goes home for a bare Set-Location (and its aliases cd, chdir, sl).
    // The end-of-parameters marker names nothing: later words are positional, and a command with none still goes home.
    const home =
      ps &&
      !raw &&
      target === "set-location" &&
      !namesTarget(operands.filter((item) => item.value !== "--").map((item) => parameterOf(item)))
        ? [os.homedir()]
        : []
    const ender = operands.findIndex((item) => item.value === "--")
    const targets = ps ? operands : bashOperands(operands).slice(0, 1)
    if (!ps && targets.length === 0) lost.push(true)
    return [...home, ...targets.flatMap((item, index, rest) => {
      if (ps && index === ender) return []
      const positional = ps && ender !== -1 && index > ender
      const bound = ps && !positional ? colonBound(item, rest[index + 1]) : undefined
      if (bound !== undefined && !pathParameter(bound.name)) return []
      const word = bound?.word ?? item
      if (bound === undefined && !positional && /^[-–—―]/.test(item.raw)) {
        if (item.raw === "-") lost.push(true)
        return []
      }
      if (ps && word.value === "+") lost.push(true)
      // `$PWD` is wherever an earlier change led, which the text does not give (as `prepare` reads it for `Context.folder`).
      if (ps && /\$PWD/i.test(word.value)) lost.push(true)
      if (ps && (word.value === "" || word.value.includes("$"))) {
        const folder = ShellParse.directoryArgument(word.value, true, cwd, shell)
        if (folder !== undefined) return [folder]
      }
      // A folder the word names as it is read; a wildcard leads to whichever folder matches, which the text does not
      // give (`cd pla*`, `Set-Location pl*n`), unless `-LiteralPath` takes it as written.
      if (word.literal && (!word.glob || (bound !== undefined && /^l/i.test(bound.name)))) return [word.value]
      // The word after a bare `-Name:` is that parameter's value, which its own turn above has judged.
      if (!(ps && index > 0 && /^[-–—―]\w+:$/.test(rest[index - 1]!.value))) lost.push(true)
      if (word.literal) return []
      const dynamic = word.value.search(/[$`({]/)
      const prefix = dynamic === -1 ? "" : word.value.slice(0, dynamic)
      const slash = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"))
      return slash === -1 ? [] : [prefix.slice(0, slash + 1)]
    })]
  }))
  // A value that follows `-Name:` is read both as that value and as a word of its own.
  return { folders: distinct(found), lost: lost.length > 0 }
}

/**
 * Whether text that Orbit cannot analyse leaves the folder its later words are opened from unknown: a folder change that
 * `changes` cannot place, or with `strict` any folder change, for a script whose changes nothing follows; or a shell or
 * `eval` it starts with a script that is built as it runs, or a PowerShell that is handed an encoded script or a folder
 * of its own to start in.
 */
function adrift(text: string, dialect: Analysis["dialect"], platform: NodeJS.Platform, strict = false) {
  const ps = dialect === "powershell-5.1" || dialect === "pwsh"
  // The reading with comments and strings taken out: the raw one splits a braced variable (`${env:X}`) at its braces.
  if (!strict && changes(text, dialect, platform, "", "", false).lost) return true
  const dynamic = (word: Token) => /[$`(%]/.test(word.raw)
  return pieces(readable(text, ps, true), ps).some((piece) => {
    const words = peeled(fragmentTokens(piece.text, ps), ps)
    const head = words[0]
    if (head === undefined) return false
    const rest = words.slice(1)
    const name = ps ? head.value.replace(/^.*\\/, "").toLowerCase() : head.value
    const target = ps ? (aliasTarget(name, dialect, platform) ?? name) : name
    // `cmd` takes `cd..` and `cd\x` as a folder change too.
    if (strict && (ps ? MOVES.has(target) : /^(?:cd|chdir|pushd|popd)$/i.test(target) || /^(?:cd|chdir)[.\\/]/i.test(target)))
      return true
    const program = ShellLaunch.programName(head.value, platform)
    if (!ShellLaunch.isShell(program) && !["eval", "iex", "invoke-expression"].includes(target)) return false
    const own = ["encodedcommand", "ec", "encodedarguments", "workingdirectory", "wd"]
    return rest.some(
      (word) =>
        dynamic(word) ||
        ((program === "pwsh" || program === "powershell") &&
          own.includes(ShellLaunch.powershellParameter(word.value)?.name ?? "")),
    )
  })
}

/**
 * Whether Orbit cannot place the words of one level (the coordinator's decision of 12 Dec, after review round 5 of
 * permissions-3a-p2: place only straight-line code; everything else asks). What Orbit models is a list, and anything off
 * it cannot be placed:
 * - straight-line code: simple commands joined by `;`, `&&`, `||`, `|` and `&`, whose folder changes are followed in
 *   the order of the text (each keeps the folder before it too, since it may fail), and a literal script a shell is given
 *   (`bash -c`, `pwsh -Command`), which starts in the folders of the command that starts it;
 * - a loop, condition, `if`, subshell or substitution that changes no folder: every word in it runs from the folder it
 *   starts in, whatever the order. One that changes folder (`enclosed`) cannot be placed: a word before the change runs
 *   from the new folder on the next pass, and a subshell's change ends with it;
 * - in PowerShell, a script block, loop, function or subexpression in input that changes no location, provided
 *   every argument used for path candidates reduces to literals. An unreduced path makes the whole input unplaced
 *   even in a single command, so the raw fragment scan can still meet a deny (round 18, 16 Dec).
 * Code a command runs that Orbit does not read cannot be placed (`runsUnread`), and neither can a level that holds
 * scripts nested deeper than Orbit reads. Input Orbit cannot analyse at all is placed from the folder it starts in only
 * while no piece of it, split at every separator whatever the quotes, changes folder or runs such code (`unreadText`).
 */
function unplaced(level: Level, ctx: Context) {
  const analysis = level.analysis
  const ps = isPowerShell(analysis)
  if (analysis.opaque !== undefined) return unreadText(level.text, ps, analysis.dialect, ctx.platform) !== undefined
  // A command's own folder option moves what it runs (`env -C sub cat s`), which nothing places in order.
  if (optionMoves(level.text, ps, ctx.platform).named) return true
  if (analysis.deep || analysis.commands.some((command) => runsUnread(command, ps, ctx.platform) !== undefined)) return true
  if (ps)
    return (
      analysis.paths.unreduced ||
      LOCATION_API.test(level.text) ||
      (analysis.commands.some((command) => MOVES.has(command.head)) &&
        analysis.commands.some((command) => command.source?.nested === true))
    )
  return analysis.commands.some(
    (command) => command.enclosed === true && ShellPaths.folderChange(command.inner, ctx) !== undefined,
  )
}

/**
 * Whether input Orbit cannot place may run code in its own shell that Orbit does not read, which can change the folder
 * as `cd` does with no folder change in the text: `source`, `.`, `eval`, `trap`, an alias, a program named as it runs, a
 * PowerShell script, call or alias, and scripts nested deeper than Orbit reads. The folders such input can reach cannot
 * be told. Code that runs in a process of its own (`bash -c`, `xargs`, `find -exec`, `Start-Process`) cannot move this
 * shell, and its own folder changes are in the text.
 */
function callsUnread(level: Level, ctx: Context) {
  const analysis = level.analysis
  const ps = isPowerShell(analysis)
  if (analysis.opaque !== undefined) return unreadText(level.text, ps, analysis.dialect, ctx.platform) === "caller"
  return (
    analysis.deep === true ||
    (ps && LOCATION_API.test(level.text)) ||
    analysis.commands.some((command) => runsUnread(command, ps, ctx.platform) === "caller")
  )
}

/**
 * Whether every command of a text of input Orbit cannot place is one whose effect on the folder Orbit knows (the
 * coordinator's decision of 13 Dec after review round 8 of permissions-3a-p2: the folders are bounded only by positive
 * accounting). The text as written is cut at every separator whatever the quotes (`pieces`), and each piece that does
 * not start inside quotes, without the assignments, redirections and keywords before its command and its comments, is
 * empty, starts with a plain name in `STILL` (or a PowerShell value, which runs no command), or is a folder change of
 * `MOVE` to one plain folder. Anything else leaves the folders untold: a name Orbit does not know or that is built as it
 * runs, an assignment to a variable a later `cd` reads (`HOME`, `OLDPWD`, `CDPATH`, `PWD`, anywhere in the text), a
 * substitution anywhere, and a change whose target is not one plain folder (none, `-`, a stack entry, two, a wildcard, a
 * value built as it runs).
 */
function accounted(text: string, ps: boolean, dialect: Analysis["dialect"], platform: NodeJS.Platform) {
  if (ps ? text.includes("$(") : /\$\(|`|[<>]\(/.test(text) || CD_STATE.test(text)) return false
  return pieces(readable(text, ps, true), ps, true).every((piece) => {
    // A piece that starts inside quotes is text of a string, read either way (`inside`), and runs no command of its own.
    if (piece.inside) return true
    // Properties read from the value a parenthesis gives (`(Get-Location).Path`) run no command, as a value does.
    if (piece.member) return true
    const words = peeled(uncommented(fragmentTokens(piece.text, ps), ps), ps)
    const head = words[0]
    if (head === undefined) return true
    // A PowerShell piece that starts with a value is an expression, which runs no command: it moves the location only
    // through a .NET call (`LOCATION_API`), which leaves the folders untold before this (`callsUnread`).
    if (ps && /^[$@\d'"‘’‚‛“”„[]/.test(head.raw)) return true
    if (!head.literal || head.glob) return false
    // PowerShell runs a script named by a path in its own runspace (`.\cat` may be `cat.ps1`), as `runsUnread` reads it;
    // a cmdlet of PowerShell's own modules may be named with its module.
    const qualified = ps && /^Microsoft\.PowerShell\.[\w.]+\\[^\\/]+$/i.test(head.value)
    if (ps && !qualified && /[\\/]/.test(head.value) && !/\.(?:exe|com|bat|cmd)$/i.test(head.value)) return false
    const name = ps ? head.value.replace(/^.*\\/, "").toLowerCase() : head.value
    const target = ps ? (aliasTarget(name, dialect, platform) ?? name) : name
    if (ps ? MOVES.has(target) : MOVE.has(target)) return oneFolder(target, words.slice(1), ps)
    if (!ps && CALLER.has(target)) return readCode(target, words.slice(1))
    // `printf -v` assigns a variable, which may be one a later `cd` reads.
    if (!ps && target === "printf" && words.some((word) => word.value.startsWith("-v"))) return false
    return (ps && STILL_CMDLETS.has(target)) || STILL.has(ShellLaunch.programName(head.value, platform).toLowerCase())
  })
}

// The words of a piece without its comments: a word that starts with `#` ends the words, and in PowerShell a `<#` block
// is left out up to the word that closes it, or ends the words when none does.
function uncommented(tokens: Token[], ps: boolean): Token[] {
  const at = tokens.findIndex((token) => token.raw.startsWith("#") || (ps && token.raw.startsWith("<#")))
  if (at === -1) return tokens
  const close = tokens[at]!.raw.startsWith("<#") ? tokens.findIndex((token, index) => index >= at && token.raw.endsWith("#>")) : -1
  return close === -1 ? tokens.slice(0, at) : [...tokens.slice(0, at), ...uncommented(tokens.slice(close + 1), ps)]
}

// Whether the operands of a folder change name one plain folder: a bash `cd` or `pushd` with one operand that is no
// option or stack entry, and a PowerShell `Set-Location` or `Push-Location` with one target, given by position or by its
// path parameter, beside `-PassThru` and `-StackName` alone. `popd` and `Pop-Location` lead to a folder of the stack.
function oneFolder(target: string, operands: readonly Token[], ps: boolean) {
  if (target === "popd" || target === "pop-location") return false
  const targets = ps ? psTargets(operands) : bashOperands([...operands]).map((word) => ({ word, literalPath: false }))
  const word = targets?.length === 1 ? targets[0]! : undefined
  if (word === undefined || !word.word.literal || word.word.value === "" || /^(?:[+-]\d*|-)$/.test(word.word.value))
    return false
  return !word.word.glob || word.literalPath
}

function psTargets(operands: readonly Token[]) {
  const found: { word: Token; literalPath: boolean }[] = []
  let positional = false
  for (let at = 0; at < operands.length; at++) {
    const item = operands[at]!
    if (!positional && item.value === "--") {
      positional = true
      continue
    }
    if (positional || !/^[-–—―]/.test(item.value)) {
      found.push({ word: item, literalPath: false })
      continue
    }
    const bound = colonBound(item, operands[at + 1])
    const name = (bound?.name ?? item.value.slice(1)).toLowerCase()
    // `-PassThru` is a switch, which takes the next word only after a colon (`-PassThru: $true`).
    if (name.length >= 2 && "passthru".startsWith(name)) {
      if (/:$/.test(item.value)) at++
      continue
    }
    const value = bound?.word ?? operands[at + 1]
    if (bound === undefined || /:$/.test(item.value)) at++
    if ("stackname".startsWith(name)) continue
    if (!pathParameter(name) || value === undefined) return undefined
    found.push({ word: value, literalPath: /^l/.test(name) })
  }
  return found
}


// The bash folder changes `accounted` follows; PowerShell's are `MOVES`.
const MOVE = new Set(["cd", "chdir", "pushd", "popd"])
// An assignment to a variable a later bash `cd` reads, anywhere in the text (`HOME=a cd`, `export OLDPWD=a`), and the
// `${NAME:=value}` expansion that assigns one.
const CD_STATE = /(?:^|[^\w$])(?:HOME|OLDPWD|CDPATH|PWD)\+?=|\$\{(?:HOME|OLDPWD|CDPATH|PWD):?=/
/**
 * The names Orbit knows change no folder of the shell they run in: bash's keywords and the builtins that change none,
 * and programs, each of which runs in a process of its own (a program's own folder options are `FOLDER_OPTIONS`). On
 * Windows a program's name is read without case and without `.exe`.
 */
const STILL = new Set([
  ...["for", "in", "do", "done", "while", "until", "if", "then", "else", "elif", "fi", "case", "esac", "select"],
  ...["[[", "[", "test", "true", "false", ":", "echo", "printf", "exit", "return", "break", "continue", "shift"],
  ...["wait", "set", "export", "sleep", "kill", "type", "which", "pwd"],
  ...["cat", "ls", "head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "sort", "uniq", "cut", "tr", "sed", "awk"],
  ...["gawk", "diff", "cmp", "comm", "find", "xargs", "file", "stat", "du", "df", "touch", "mkdir", "rmdir", "rm"],
  ...["cp", "mv", "ln", "chmod", "chown", "tee", "basename", "dirname", "realpath", "readlink", "date", "seq", "yes"],
  ...["whoami", "uname", "id", "hostname", "md5sum", "sha1sum", "sha256sum", "base64", "xxd", "od", "hexdump", "nl"],
  ...["paste", "join", "split", "fold", "fmt", "column", "rev", "tac", "gzip", "gunzip", "zip", "unzip", "jq"],
  ...["less", "more", "printenv", "env", "sudo", "chroot", "timeout", "nice", "bash", "sh", "zsh", "dash"],
  ...["git", "make", "tar", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "node", "deno", "cargo", "rustc", "go"],
  ...["python", "python3", "py", "pip", "pip3", "pytest", "tsc", "eslint", "prettier", "java", "javac", "gcc"],
  ...["cc", "clang", "cmake", "docker", "kubectl", "curl", "wget", "pwsh", "powershell", "cmd", "wsl"],
])
// PowerShell's keywords and the cmdlets that change no location, by the name an alias leads to.
const STILL_CMDLETS = new Set([
  ...["foreach", "for", "while", "do", "until", "if", "elseif", "else", "switch", "try", "catch", "finally", "break"],
  ...["continue", "return", "exit", "throw", "param", "begin", "process", "end"],
  ...["get-content", "get-childitem", "get-item", "get-itemproperty", "test-path", "resolve-path", "split-path"],
  ...["join-path", "select-string", "write-output", "write-host", "write-error", "write-warning", "write-verbose"],
  ...["out-file", "out-null", "out-string", "out-host", "set-content", "add-content", "clear-content", "copy-item"],
  ...["move-item", "remove-item", "new-item", "rename-item", "get-location", "measure-object", "select-object"],
  ...["where-object", "foreach-object", "sort-object", "group-object", "format-table", "format-list", "format-wide"],
  ...["get-date", "start-sleep", "convertto-json", "convertfrom-json", "get-filehash", "get-member", "compare-object"],
  ...["tee-object", "get-process", "get-command", "get-help", "export-csv", "import-csv", "get-unique"],
  // A process or job runs in a runspace of its own (its own folder is `FOLDER_OPTIONS`), as `PROCESS_CMDLETS` says.
  ...["start-process", "start-job", "start-threadjob"],
])

/**
 * Every shell input is cut at shell metacharacters, once with quotes as cuts and once with quotes taken
 * out, and read without escapes, as bash reads a backslash and PowerShell a backtick (so `s\.txt`, `s"".txt`,
 * `$'s.txt'` and ``s`.txt`` are `s.txt`). The words of the text as each shell reads them (`ShellWords`) are cut the same
 * way, so a brace list is expanded and a PowerShell escape decoded before a deny meets them (`s.tx{t,}` and
 * ``"s.t`u{78}t"`` give `s.txt`: the decision of 13 Dec after review round 9). The null device and `cmd`'s own switches
 * (`/c`) name no file.
 */
function rawFragments(text: string) {
  const cuts = [ShellWords.unescaped, ShellWords.unescapedPowerShell].flatMap((unescape) => [
    ...text.split(RAW_CUT).map(unescape),
    ...unescape(text)
      .split(/[\s;&|()<>`${},=]+/)
      .map((piece) => piece.replace(/['"‘’‚‛“”„]/g, "")),
  ])
  const read = [...ShellWords.bash(text), ...ShellWords.powershell(text)].flatMap((word) => word.value.split(RAW_CUT))
  return distinct([...cuts, ...read]).filter(
    (piece) => piece !== "" && !/^\/[A-Za-z?]$/.test(piece) && !ShellReadOnly.nullSink(piece),
  )
}

// Every shell metacharacter, quotes included, where the raw-fragment scan cuts.
const RAW_CUT = /[\s;&|()<>`$'"‘’‚‛“”„{},=]+/

// The most folders `ShellGuard.facts` places a word of input it cannot place from; past it, the folders count as untold.
const REACH = 64
// The most checks `ShellGuard.facts` makes on the disk to look the fragments of one command up: each listing of a folder,
// each part of each word it walks, and each wildcard match that may be a link. Past it, a Read or Edit deny with a place
// refuses the command, and with none the command is unplaced (the coordinator's decisions of 16 Dec after review round
// 21 and of 17 Dec after review round 22).
const CHECKS = 1024
// The longest name of one file or folder on the file systems Orbit runs on (255 bytes, or UTF-16 units on NTFS).
const NAME_MAX = 255
// A Windows device prefix before a drive path (`\\?\C:\`, `\\.\C:\`), which opens that drive path.
const DEVICE_DRIVE = /^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/
// A write redirect (`>`, `>>`, `>|`, `2>`, `&>`, PowerShell's `*>`) and its target word as written, quotes and escapes
// included (`ShellWords` reads it); not `<>` or a copy of a descriptor.
const WRITTEN = /(?<![<>&\d*])[\d*&]?>{1,2}\|?\s*((?:"[^"]*"|'[^']*'|\\.|[^\s;&|<>()`"'\\])+)/g
// `find` runs these in the folder of each file it finds, which can be any folder below where it starts.
const EXECDIR = /(?:^|\s)-(?:execdir|okdir)(?=\s|$)/
// What makes a bash `cd` look its target up somewhere other than the working folder.
const LOOKUP = /\b(?:CDPATH|cdable_vars)\b/

/**
 * The texts of input Orbit cannot place that may hold a script or a word it opens, with the dialect of the level they are
 * in: each level's own text, and every quoted word in it that holds more than one word, which a shell may be handed
 * (`echo 'cd sub; cat s' | bash`, `bash <<< 'cat s'`, `eval 'cd sub'`).
 */
function scriptsOf(all: Level[]) {
  return all.flatMap((level) => {
    const ps = isPowerShell(level.analysis)
    return [level.text, ...quoted([level.text], ps, 0)].map((text) => ({ text, ps, dialect: level.analysis.dialect }))
  })
}

// A word that holds more than one word, which a shell it is handed runs as a script.
const SCRIPT = /[\s;&|]/

// The quoted scripts inside `texts` that input Orbit cannot analyse hands on (`bash -c 'cd a; cat s'`, `eval 'cat s'`),
// read out of them to the depth Orbit reads nested scripts. Each text is read as written, cut at its separators whatever
// the quotes (`pieces`), so a quoted script is read command by command, each word of it as its shell reads it there.
function quoted(texts: readonly string[], ps: boolean, depth: number): string[] {
  if (depth >= 3) return []
  const found = distinct(
    texts.flatMap((text) =>
      pieces(readable(text, ps, true), ps).flatMap((piece) =>
        fragmentTokens(piece.text, ps).flatMap((word) => (SCRIPT.test(word.value) ? [word.value] : [])),
      ),
    ),
  ).filter((word) => !texts.includes(word))
  return found.length === 0 ? [] : [...found, ...quoted(found, ps, depth + 1)]
}

/**
 * The options that set the folder a program runs in, by program (the coordinator's addendum of 12 Dec after the gate on
 * 7c70ba9e): each is a folder change, under the rules of `cd`. `short` is the one-letter option and `long` the long ones,
 * which GNU programs also take shortened; `file` says the value names a file in the folder, and `operand` that the
 * program's first operand is the folder (`chroot sub cat s`). PowerShell takes a parameter by any prefix of two letters
 * or more, and a cmdlet by its aliases. `timeout`, `nice` and any other program that starts another pass the folder on:
 * the option is read wherever in a command its program is named.
 */
const FOLDER_OPTIONS: Record<string, { short?: string; long: readonly string[]; file?: true; operand?: true; ps?: true }> = {
  env: { short: "C", long: ["chdir"] },
  git: { short: "C", long: [] },
  make: { short: "C", long: ["directory"] },
  tar: { short: "C", long: ["directory"] },
  npm: { long: ["prefix"] },
  pnpm: { short: "C", long: ["dir"] },
  yarn: { long: ["cwd"] },
  cargo: { long: ["manifest-path"], file: true },
  sudo: { short: "D", long: ["chdir"] },
  chroot: { long: [], operand: true },
  "start-process": { long: ["workingdirectory", "wd"], ps: true },
  pwsh: { long: ["workingdirectory", "wd"], ps: true },
  powershell: { long: ["workingdirectory", "wd"], ps: true },
}

/**
 * The folders that the folder options of `text` name (`FOLDER_OPTIONS`), read as the shell reads them; whether one is
 * not a plain folder (built as it runs, or a wildcard); and whether the text holds one at all. In input Orbit cannot
 * place, each is a folder a word may be opened from.
 */
function optionMoves(text: string, ps: boolean, platform: NodeJS.Platform) {
  const values = pieces(readable(text, ps, true), ps).flatMap((piece) => {
    const words = fragmentTokens(piece.text, ps)
    return words.flatMap((word, index) => optionValues(words.slice(index + 1), folderOptions(word.value, ps, platform)))
  })
  return {
    folders: values.flatMap((value) =>
      value.word.literal && !value.word.glob ? [value.file ? path.dirname(value.word.value) : value.word.value] : [],
    ),
    lost: values.some((value) => !value.word.literal || value.word.glob),
    named: values.length > 0,
  }
}

function folderOptions(program: string, ps: boolean, platform: NodeJS.Platform) {
  const name = ShellLaunch.programName(program, platform).toLowerCase()
  return FOLDER_OPTIONS[ps ? (aliasTarget(name, "pwsh", platform) ?? name) : name]
}

// The values of the folder options of one program among the words after its name.
function optionValues(words: readonly Token[], entry: (typeof FOLDER_OPTIONS)[string] | undefined) {
  if (entry === undefined) return []
  const value = (taken: Token | undefined, fused?: string) =>
    taken === undefined ? [] : [{ word: fused === undefined ? taken : { ...taken, value: fused }, file: entry.file === true }]
  if (entry.operand) return value(words.find((word) => !word.value.startsWith("-")))
  return words.flatMap((word, index) => {
    if (entry.ps) {
      const match = /^[-–—―](\w+)(?::(.*))?$/s.exec(word.value)
      const name = match?.[1]?.toLowerCase() ?? ""
      if (!entry.long.some((long) => long === name || (name.length >= 2 && long.startsWith(name)))) return []
      return match![2] === undefined ? value(words[index + 1]) : value(word, match![2])
    }
    if (entry.short !== undefined && word.value === `-${entry.short}`) return value(words[index + 1])
    if (entry.short !== undefined && word.value.startsWith(`-${entry.short}`) && !word.value.startsWith("--"))
      return value(word, word.value.slice(2))
    const long = /^--([\w-]+)(?:=(.*))?$/s.exec(word.value)
    if (long === null || !entry.long.some((name) => name === long[1] || (long[1]!.length >= 3 && name.startsWith(long[1]!))))
      return []
    return long[2] === undefined ? value(words[index + 1]) : value(word, long[2])
  })
}

// PowerShell's call operator before what it runs (`& $x`, `& .\go.ps1`), not `&&`, `&>` or `>&`.
const CALL = /(?<![&>\w])&(?![&>])\s*[^\s;|)}]/

// The .NET spellings of a PowerShell location change, which a method call makes with no command, and a script block made
// from a string (`[scriptblock]::Create('Set-Location ' + $x).Invoke()`), which runs code Orbit does not read in the
// shell itself (permissions-3a-p2, review round 8).
const LOCATION_API = /\$ExecutionContext|SetLocation|PushCurrentLocation|PopLocation|CurrentDirectory|ScriptBlock\]\s*::\s*Create/i

// Bash builtins that run code Orbit does not read in the shell itself, or that change how a later name resolves.
const CALLER = new Set(["eval", "source", ".", "trap", "fc", "alias"])
// Those that start what they run as a process of its own.
const PROCESS = new Set(["xargs", "parallel", "coproc"])
// The PowerShell counterparts, by cmdlet.
const CALLER_CMDLETS = new Set(["invoke-expression", "invoke-command", "set-alias", "new-alias"])
const PROCESS_CMDLETS = new Set(["start-process", "start-job", "start-threadjob"])
// PowerShell's own functions that change location (`cd..`, `cd\`), which are not aliases of Set-Location.
const LOCATION_FUNCTIONS = /^cd(?:\.\.|[\\/~])$/i
// Programs that take a script on standard input when they are given no operand.
const INTERPRETER =
  /^(?:python[\d.]*|py|pypy[\d.]*|node|nodejs|bun|deno|perl[\d.]*|ruby[\d.]*|php[\d.]*|lua(?:jit|[\d.]*)|tclsh[\d.]*|wish[\d.]*|rscript|julia|osascript|irb|jshell|groovy|ts-node|tsx)$/i

/**
 * Whether a command runs code that Orbit does not read, and where: in the shell itself (`caller`), where it can change
 * the folder as `cd` does, or in a process of its own (`process`). In the shell: a program whose name is decided as it
 * runs, `eval`, `trap`, `source` and `.`, an alias, and in PowerShell a call whose target is not a name Orbit can
 * read (a script block, a variable), Invoke-Expression, Invoke-Command, an alias, a script, and PowerShell's own `cd..`
 * and `cd\`. In a process: a wrapper whose options cannot be read, a shell given a script Orbit cannot read
 * (`ShellLaunch`), `command` or `builtin` running a shell, `xargs`, `find -exec` (`-execdir`, `-ok`, `-okdir`), an
 * interpreter that reads its script from standard input, and a PowerShell job or process. `eval` or `trap` of a script
 * Orbit reads, and `source` of the null device, run in the shell only code the text shows (`read`): still not placed in
 * order, but they leave the folders the input can reach told.
 */
function runsUnread(command: Command, ps: boolean, platform: NodeJS.Platform): "caller" | "process" | "read" | undefined {
  if (command.wrapper === "unanalysable" || ShellLaunch.launch(command, platform)?.kind === "opaque") return "process"
  if (ps) {
    if (
      command.source?.dynamic === true ||
      CALLER_CMDLETS.has(command.head) ||
      LOCATION_FUNCTIONS.test(command.head) ||
      // A script runs in the same runspace, so its `Set-Location` outlives it: one named with `.ps1`, or by a path
      // without a program's extension, which PowerShell finds as `<path>.ps1` too (`.\build`, `. .\env`).
      /\.ps[dm]?1$/i.test(command.head) ||
      (/[\\/]/.test(command.head) && !/\.(?:exe|com|bat|cmd)$/i.test(command.head))
    )
      return "caller"
    return PROCESS_CMDLETS.has(command.head) ||
      (command.head === "foreach-object" && command.argv.some((word) => /^[-–—―]pa/i.test(word.value)))
      ? "process"
      : undefined
  }
  if (command.dynamicHead) return "caller"
  const program = runs(command.inner)
  if (program.length === 0) return undefined
  const name = ShellLaunch.programName(program[0]!, platform)
  if (CALLER.has(name)) return readCode(name, command.argv.slice(command.argv.length - program.length + 1)) ? "read" : "caller"
  if (PROCESS.has(name)) return "process"
  // `command bash -c ...`: the script is handed on through a builtin that `ShellLaunch` does not look through.
  if (program.length < command.inner.length && ShellLaunch.isShell(name)) return "process"
  if (name === "find") return ShellWrappers.find([...program]).exec.length > 0 ? "process" : undefined
  return INTERPRETER.test(name) &&
    (command.piped === true || command.redirects.some((item) => item.op === "<" || item.op.startsWith("<<"))) &&
    program.slice(1).every((word) => word.startsWith("-"))
    ? "process"
    : undefined
}

// Whether `eval`, `trap`, `source` or `.` runs only code Orbit reads: `eval` and `trap` given their script as one
// literal word holding more than one word, which `quoted` reads (`eval 'cat s'`), and `source` or `.` of the null
// device, which holds none.
function readCode(name: string, args: readonly { value: string; literal: boolean }[]) {
  const first = args[0]
  if (first === undefined || !first.literal) return false
  if (name === "source" || name === ".") return args.length === 1 && ShellReadOnly.nullSink(first.value)
  return (name === "trap" || (name === "eval" && args.length === 1)) && SCRIPT.test(first.value)
}

// The program a command runs after `builtin` and `command` (and `command -p`); none for `command -v` or `-V`, which only
// look the name up.
function runs(inner: readonly string[]): readonly string[] {
  if (inner[0] === "builtin") return runs(inner.slice(1))
  if (inner[0] !== "command") return inner
  const rest = inner.slice(1)
  const options = rest.findIndex((word) => !/^-[pvV]+$/.test(word))
  const flags = rest.slice(0, options === -1 ? rest.length : options)
  if (flags.some((word) => /[vV]/.test(word))) return []
  return runs(rest.slice(flags.length))
}

/**
 * For input Orbit cannot analyse: whether a piece of it, split at every separator whatever the quotes (so a change in a
 * quoted substitution is a piece of its own), changes folder (`move`, a folder option included) or runs code Orbit does
 * not read, in the shell itself (`caller`) or in a process (`process`), as `runsUnread` says. A shell or an interpreter
 * counts wherever it is, since what it reads cannot be told here, and so does PowerShell's call operator, which may run a
 * script in the shell itself.
 */
function unreadText(text: string, ps: boolean, dialect: Analysis["dialect"], platform: NodeJS.Platform) {
  if (ps && (CALL.test(text) || LOCATION_API.test(text))) return "caller" as const
  // PowerShell 7's `&&`, `||` and `&` (a job): input Orbit cannot read in order, but no code it does not see.
  if (ps && text.includes("&")) return "read" as const
  const kinds = text
    .replace(/`\r?\n/g, "")
    .split(ps ? /[;|\r\n{}()]/ : /[;|\r\n{}()&`]/)
    .map((piece) => pieceKind(piece, ps, dialect, platform))
  return kinds.includes("caller") ? ("caller" as const) : kinds.find((kind) => kind !== undefined)
}

function pieceKind(piece: string, ps: boolean, dialect: Analysis["dialect"], platform: NodeJS.Platform) {
  // A PowerShell assignment hands its variable what the command after it gives (`$x = Set-Location sub`).
  // A bash assignment before a command applies to it, and `X=1 cd x` still changes folder (`peeled`).
  const words = peeled(
    fragmentTokens(ps ? piece.trim().replace(/^(?:\$[\w:]+\s*[+\-*/%]?=\s*)+/, "") : piece.trim(), ps),
    ps,
  )
  const head = words[0]
  if (head === undefined) return undefined
  // `source`'s other spelling and PowerShell's dot-sourcing, and a bash program named by a variable.
  if (head.raw === ".") return !ps && readCode(".", words.slice(1)) ? ("read" as const) : ("caller" as const)
  if (!ps && /^["']?\$[A-Za-z_{]/.test(head.raw)) return "caller" as const
  if (words.some((word, index) => optionValues(words.slice(index + 1), folderOptions(word.value, ps, platform)).length > 0))
    return "move" as const
  const name = ps ? head.value.replace(/^.*\\/, "").toLowerCase() : head.value
  const target = ps ? (aliasTarget(name, dialect, platform) ?? name) : name
  const program = ShellLaunch.programName(head.value, platform)
  if (ShellLaunch.isShell(program) || INTERPRETER.test(program)) return "process" as const
  if (ps) {
    if (MOVES.has(target)) return "move" as const
    if (
      CALLER_CMDLETS.has(target) ||
      LOCATION_FUNCTIONS.test(target) ||
      /\.ps[dm]?1$/i.test(target) ||
      (/[\\/]/.test(head.value) && !/\.(?:exe|com|bat|cmd)$/i.test(head.value))
    )
      return "caller" as const
    return PROCESS_CMDLETS.has(target) ? ("process" as const) : undefined
  }
  if (/^(?:cd|chdir|pushd|popd)$/.test(target)) return "move" as const
  if (CALLER.has(target)) return readCode(target, words.slice(1)) ? ("read" as const) : ("caller" as const)
  if (PROCESS.has(target) || (target === "find" && words.some((word) => /^-(?:exec|execdir|ok|okdir)$/.test(word.value))))
    return "process" as const
  return undefined
}

// The words of a fragment from the command it runs: without the keywords before it, without `builtin` and `command`
// (and `command -p`), which run the command that follows as it is (FU-M3-237), and without the assignments and
// redirections before it, which apply to that command alone (`X=1 cd plain` and `2>/dev/null cd plain` still change
// folder: permissions-3a-p2, review round 8).
function peeled(words: Token[], ps: boolean) {
  if (ps) return words
  const at = words.findIndex(
    (word, index) =>
      !(
        KEYWORD.has(word.value) ||
        ASSIGNMENT.test(word.raw) ||
        REDIRECT.test(word.raw) ||
        (index > 0 && REDIRECT.exec(words[index - 1]!.raw)?.[0] === words[index - 1]!.raw) ||
        (index < words.length - 1 && (word.value === "builtin" || word.value === "command")) ||
        (/^-p+$/.test(word.value) && words[index - 1]?.value === "command")
      ),
  )
  return at < 0 ? [] : words.slice(at)
}

const KEYWORD = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "time", "{"])
// A bash assignment as written: a name, then `=` or `+=`.
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/

// The words a command that starts a shell Orbit cannot read hands it, and the words of each script handed over as one word,
// split as the shell would split them; not `cmd`'s own switches (`/c`), which would read as a Git Bash drive.
function launchWords(command: Command) {
  return distinct([
    ...fragmentWords(command.text),
    ...command.argv.filter((word) => word.literal).flatMap((word) => fragmentWords(`_ ${word.value}`)),
  ])
    .map(redirected)
    .filter((word) => word !== "" && !/^\/[A-Za-z?]$/.test(word) && !ShellReadOnly.nullSink(word))
}

/**
 * The literal words of the fragments of an input that was not analysed, without the first word of each fragment, flags,
 * comments and anything built as the command runs: what a command in it may open as a path. Each is read as its shell
 * reads it (`ShellWords`): quotes taken away and escapes undone, so `s\\.txt` and `s"".txt` are `s.txt`. A PowerShell word
 * is joined the way its argument mode joins it, and a parameter bound with a colon gives its value.
 */
export function fragmentWords(text: string, ps = false, raw = false) {
  return distinct(readWords(text, ps, raw).map((word) => word.value))
}

// The words of `fragmentWords`, with whether each is still a wildcard after it is read.
function readWords(text: string, ps: boolean, raw: boolean): Token[] {
  // A script the shell runs in itself is a file it reads, as the analysis reads it (the test gate on 08332ff8): the pieces
  // keep a leading `.` or `&`, so `. ./go.sh` and `& .\go.ps1` give the script as a word, and a PowerShell script named
  // by its `.ps1` name or by a path from a folder (`.\go.ps1`, `C:\x\go`) is a word too. A bash program run by its
  // path is not read (`./go.sh`), and neither is a module-qualified cmdlet (`Microsoft.PowerShell.Management\cd`).
  return pieces(readable(text, ps, raw), ps, true).flatMap((whole) =>
    variants(whole.text, ps, raw).flatMap((fragment) => {
      const tokens = fragmentTokens(fragment, ps)
      const script = ps && /^(?:\S+\.ps[dm]?1|(?:\.{1,2}|~|[A-Za-z]:)?[\\/]\S*)$/i.test(tokens[0]?.value ?? "")
      const words = script || whole.resumes ? tokens : tokens.slice(1)
      const comment = words.findIndex((word) => /^(#|<#)/.test(word.raw))
      return (comment === -1 ? words : words.slice(0, comment)).flatMap((word, index, rest): Token[] => {
        const bound = ps ? colonBound(word, rest[index + 1]) : undefined
        if (bound !== undefined) return bound.word.literal && bound.word.value !== "" ? [bound.word] : []
        // A long option fused to its value (`--file=x`) gives the value.
        const item =
          !ps && word.value.startsWith("-") && word.value.includes("=")
            ? { ...word, value: word.value.slice(word.value.indexOf("=") + 1) }
            : word
        if (!item.literal || item.value === "" || (ps ? /^[-–—―]/ : /^-/).test(item.value)) return []
        // The elements of a PowerShell array argument `a,b` are words of their own.
        return ps && item.value.includes(",")
          ? [item, ...item.value.split(",").flatMap((value) => (value === "" ? [] : [{ ...item, value }]))]
          : [item]
      })
    }),
  )
}

// The file a word with a redirect fused to it names (`2>/dev/null`, `2>>log`, `<>f`, `*>log`). The fragments have
// already dropped every `&` and `|`, so `&>`, `>|` and `<&3` reach here as `>`, `>` and `<3`.
function redirected(word: string) {
  return word.replace(/^[\d*]*(?:>>|<>|>|<)/, "")
}

// The text that is split into fragments. The raw reading is the text as written: it models no strings or comments, so
// it cannot lose a folder to a misreading of them. The other reading takes comments out.
// A PowerShell parenthesised or array expression of one quoted string is that string (`Set-Location -Path ('plain')`,
// `Get-Content @('s.txt')`), as the parser's summary reads it (`ShellWords.parenthesised`), so a separator does not cut
// it from the command it is a word of.
const readable = (text: string, ps: boolean, raw: boolean) =>
  ps ? parenthesisedWords(raw ? text : psText(text)) : bashText(text, raw)

const parenthesisedWords = (text: string) =>
  text.replace(/(?<![$\w])@?\([^()\r\n]*\)/g, (match) => {
    const word = ShellWords.parenthesised(match)
    return word === undefined ? match : ` ${word.raw} `
  })

// Text cut into the commands it may run at every separator that no escape holds, whatever the quotes, so a script in
// quotes is cut into its commands too. A piece that starts inside quotes is read twice: starting with that quote, so its
// words are read as the shell reads them there (`'a;b' s` gives `b' s`, read as `'b' s`; `sh -c 'cd a; cat s'` gives
// `cat s'`, read as the script `'cat s'`), and as it is, so a quote this reading takes wrongly (a PowerShell
// here-string, an apostrophe in a word) can only add words; both readings are marked `inside`. Bash cuts at a brace only where the brace stands alone (a
// group, `{ cd x; }`), since inside a word it is an expansion that `ShellWords` makes (`pl{a..a}in` is `plain`);
// PowerShell cuts at every brace, but not inside `` `u{78} ``, and joins the lines a backtick continues as pwsh does
// (`ShellWords.continued`: a backtick before a CR and LF inside a bare word escapes the CR, and the LF still cuts). As
// `ShellSafety.fragments` does, a
// piece loses a PowerShell assignment before its command and a leading `&` or `.`, which `callee` keeps, so the script
// they run stays a word of the piece.
//
// In bash a backtick starts or ends a substitution, so it cuts the text as a separator does (`` cd `pwd`/x `` is no
// change to a folder the text gives). A piece that starts where a `)` or a closing backtick ends a substitution, a
// subshell or a parenthesis `resumes` the command around it: its first word is an argument of that command, not a
// program (`cat $(true) s.txt`, `` cat `true` s.txt ``, `cat <(true) s.txt`, `Get-Content (Get-Item x) s.txt`:
// permissions-3a-p2, review round 8). In PowerShell a piece that a `)` ends right before is a `member` when it is only
// properties read from that value, with no blank before the first and no call after the last (`(Get-Location).Path`).
function pieces(text: string, ps: boolean, callee = false) {
  const source = ps ? ShellWords.continued(text) : text.replace(/(^|[\s;&|()])[{}](?=[\s;&|()]|$)/g, "$1;")
  const found: { text: string; inside: boolean; resumes: boolean; member: boolean }[] = []
  const member = (piece: string, next: string) => ps && /^(?:\.[A-Za-z_]\w*)+\s*$/.test(piece) && next !== "("
  let quote: string | undefined
  let open = ""
  let start = 0
  let resumes = false
  let ticks = 0
  for (let at = 0; at < source.length; at++) {
    const char = source[at]!
    const closing = quote === undefined ? undefined : ps ? ShellWords.CLOSING[quote]! : quote
    // An escape: a backslash in bash outside single quotes, a backtick in PowerShell outside single quotes, which takes
    // what `ShellWords.powerShellEscape` reads (only itself where the reader refuses it, as a malformed `` `u{ ``).
    if ((ps ? char === "`" : char === "\\") && !closing?.startsWith("'")) {
      at = ps ? (ShellWords.powerShellEscape(source, at)?.end ?? at) : at + 1
      continue
    }
    if (closing === undefined && (ps ? ShellWords.CLOSING[char] !== undefined : char === "'" || char === '"')) quote = char
    else if (closing?.includes(char)) {
      if (ps && closing.includes(source[at + 1] ?? "\0")) at++
      else quote = undefined
    } else if ((ps ? /[;|\r\n{}()&]/ : /[;|\r\n()&`]/).test(char)) {
      const read = source.slice(start, at)
      found.push(...cut(open, read).map((piece) => ({ ...piece, resumes, member: resumes && member(read, char) })))
      start = at + 1
      open = quote ?? ""
      if (char === "`") ticks++
      resumes = char === ")" || (char === "`" && ticks % 2 === 0)
    }
  }
  const tail = source.slice(start)
  found.push(...cut(open, tail).map((piece) => ({ ...piece, resumes, member: resumes && member(tail, "") })))
  return found
    .map((piece) => {
      const rest = piece.text.trim()
      const command = ps ? rest.replace(/^(?:\$[\w:]+\s*(?:[+\-*/%]?=)\s*)+/, "") : rest
      return { ...piece, text: (callee ? command : command.replace(/^[&.]\s+/, "")).trim() }
    })
    .filter((piece) => piece.text !== "")
}

const cut = (open: string, piece: string) =>
  open === "" ? [{ text: piece, inside: false }] : [{ text: open + piece, inside: true }, { text: piece, inside: true }]

// The raw reading of PowerShell reads each fragment two ways and takes the union of what they find: as written (words end
// at the first word that starts with `#` or `<#`), and with the block comments that close in the fragment blanked. A
// `<#` inside a word or quotes is not a comment opener, so the blanked reading alone could lose the folder between it and
// a later `#>`; the as-written reading alone loses what follows a real comment.
const variants = (fragment: string, ps: boolean, raw: boolean) =>
  ps && raw ? [fragment, blankComments(fragment)] : [fragment]

// One linear pass: blanks each `<#` ... `#>` and stops at the first `<#` that has no `#>` after it.
function blankComments(text: string) {
  const parts: string[] = []
  let at = 0
  while (true) {
    const open = text.indexOf("<#", at)
    if (open === -1) break
    const close = text.indexOf("#>", open + 2)
    if (close === -1) break
    parts.push(text.slice(at, open), " ")
    at = close + 2
  }
  return parts.length === 0 ? text : parts.join("") + text.slice(at)
}

// Bash text with each line cut at a `#` that starts a word outside quotes.
function bashText(text: string, raw: boolean) {
  // The `&` of `&>`, `>&` and `<&` is part of a redirect, not a separator that would cut the command in two.
  // The `|` of `>|` (a redirect that overrides noclobber) is part of it too.
  const whole = joined(text).replace(/&(?=>)|(?<=[<>])&|(?<=>)\|/g, "")
  if (raw) return whole
  return whole
    .split(/(?<=\n)/)
    .map((line) => {
      let quote: string | undefined
      for (let at = 0; at < line.length; at++) {
        const char = line[at]!
        if (char === "\\" && quote !== "'") at++
        else if (quote !== undefined) quote = char === quote ? undefined : quote
        else if (char === '"' || char === "'") quote = char
        else if (char === "#" && (at === 0 || /[\s;&|()<>]/.test(line[at - 1]!)))
          return line.slice(0, at) + (line.endsWith("\n") ? "\n" : "")
      }
      return line
    })
    .join("")
}

const REDIRECT = /^\d*(?:>>|>\||&>>|&>|>&|<<<|<<-|<<|<>|<&|<|>)/

// The words of a bash cd or pushd that can be its folder: flags and redirects are not, and neither is the target of a
// redirect whose operator stands alone.
function bashOperands(words: Token[]) {
  return words.flatMap((word, index) => {
    if (word.raw.startsWith("-") || REDIRECT.test(word.raw)) return []
    const before = words[index - 1]
    return before !== undefined && REDIRECT.exec(before.raw)?.[0] === before.raw ? [] : [word]
  })
}

// PowerShell text before it is split into fragments: block comments are blanks, and `${env:NAME}` is `$env:NAME` (the
// split would cut at its braces); a braced name followed by more word characters is a variable the scan cannot know.
// Quoted strings and line comments are copied as written: a `<#` opens nothing inside them, and `${` opens nothing
// inside single quotes.
function psText(text: string) {
  const braced = /\$\{([^}\r\n]*)\}(\w?)/y
  const variable = (at: number) => {
    braced.lastIndex = at
    const match = braced.exec(text)
    if (match === null) return undefined
    return { text: match[2] === "" ? "$" + match[1] : "$x" + match[2], length: match[0].length }
  }
  let out = ""
  let at = 0
  // Where a word that starts with a quote ends: a `#` right after it starts a comment.
  let quoted = -1
  while (at < text.length) {
    const char = text[at]!
    if (char === "`") {
      out += text.slice(at, at + 2)
      at += 2
      continue
    }
    if (char === "#" && (at === 0 || at === quoted || /[\s;|&(){},]/.test(text[at - 1]!))) {
      const end = text.slice(at).search(/[\r\n]/)
      at = end === -1 ? text.length : at + end
      continue
    }
    if (char === "<" && text[at + 1] === "#") {
      const end = text.indexOf("#>", at + 2)
      out += " "
      at = end === -1 ? text.length : end + 2
      continue
    }
    const found = char === "$" && text[at + 1] === "{" ? variable(at) : undefined
    if (found !== undefined) {
      out += found.text
      at += found.length
      continue
    }
    const closing = ShellWords.CLOSING[char]
    if (closing === undefined) {
      out += char
      at++
      continue
    }
    // A quoted string: a doubled closing quote is one quote character; a backtick escapes in double quotes only.
    const single = closing.startsWith("'")
    const wordStart = at === 0 || /[\s;|&(){},]/.test(text[at - 1]!)
    out += char
    at++
    while (at < text.length) {
      const next = text[at]!
      const inner = !single && next === "$" && text[at + 1] === "{" ? variable(at) : undefined
      if (inner !== undefined) {
        out += inner.text
        at += inner.length
        continue
      }
      if (!single && next === "`") {
        out += text.slice(at, at + 2)
        at += 2
        continue
      }
      out += next
      at++
      if (!closing.includes(next)) continue
      if (!closing.includes(text[at] ?? "\0")) break
      out += text[at]!
      at++
    }
    if (wordStart) quoted = at
  }
  return out
}

// A backslash before a line break joins the words around it in bash. Only bash text passes through here: in PowerShell a
// backslash is a path separator, a backtick joins lines, and `fragments` does that.
const joined = (text: string) => text.replace(/\\\r?\n/g, "")

type Token = ShellWords.Word

// The words of a fragment, read as its shell reads them (`ShellWords`): the reading Orbit gives every word of input it
// cannot place, the same the straight-line walk gives each part of a word.
function fragmentTokens(fragment: string, ps: boolean): Token[] {
  return ps ? ShellWords.powershell(fragment) : ShellWords.bash(fragment)
}

// -Name:value as one word, or `-Name:` followed by its value as the next word.
function parameterOf(token: Token) {
  const match = /^[-–—―](\w+)(:?)/.exec(token.value)
  return match === null ? { parameter: undefined, bound: false } : { parameter: match[1]!, bound: match[2] === ":" }
}

function colonBound(token: Token, next: Token | undefined): { name: string; word: Token } | undefined {
  const match = /^[-–—―](\w+):(.*)$/s.exec(token.value)
  if (!match) return undefined
  if (match[2] !== "")
    return {
      name: match[1]!,
      word: { ...ShellWords.powershell(token.raw.slice(token.raw.indexOf(":") + 1))[0]!, value: match[2]! },
    }
  // A quoted empty value (`-Path:''`) leaves no word after the colon.
  return { name: match[1]!, word: next ?? { raw: "", value: "", literal: true, glob: false } }
}

// -Path, -LiteralPath and -PSPath (-LP in PowerShell 7), with the abbreviations PowerShell accepts (`-p` also fits
// -PassThru, so it needs two letters).
const pathParameter = (name: string) => {
  const lower = name.toLowerCase()
  return (
    (lower.length >= 2 && ("path".startsWith(lower) || "pspath".startsWith(lower))) ||
    "literalpath".startsWith(lower) ||
    lower === "lp"
  )
}

