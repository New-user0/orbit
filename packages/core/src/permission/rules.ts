export * as PathRules from "./rules.js"

import path from "path"
import ignore from "ignore"
import type { Permission } from "@orbit/schema/permission"
import { ConfigTrust } from "../config/trust.js"
import { ToolNames } from "../tool/names.js"
import { Gitignore } from "./gitignore.js"

// Native `Read(…)` and `Edit(…)` rules (permissions-3a). A pattern follows the rules of a `.gitignore` file, as the
// `ignore` library reads them with its default options, so case is ignored on every platform; `Gitignore` runs what the
// library makes of a pattern in bounded time. Where a pattern is anchored depends on how it starts, after a leading `!`:
// `//` is the filesystem root (on Windows `//c/x` is `C:\x`), `~/` is the home folder, `/` is the folder of the document
// the rule came from, and anything else is the session folder, where a name with no slash in it matches at any depth. A
// subject outside the anchor's folder never matches. A `!` rule takes back what the earlier rules of its list with the
// same action, effect and anchor matched, as a later `!` line of one `.gitignore` file does.

/** The folders of the Location a request is decided in, which the anchors of a native path rule stand for. */
export interface Folders {
  /** The session folder. */
  readonly directory: string
  /** Orbit's config folder, where the person's own document lives. */
  readonly config: string
  readonly home: string
}

/** The longest pattern a native path rule may have, in characters. A longer one matches nothing. */
export const LENGTH = 1_024

type Anchor = "root" | "home" | "origin" | "session"

interface Compiled {
  readonly anchor: Anchor
  readonly pattern: Gitignore.Pattern
}

/**
 * A native rule's pattern compiled: its anchor and the automaton for the path below that anchor. Nothing for a pattern
 * longer than `LENGTH` and for one that is no rule (a comment), which match nothing. Each pattern is compiled once while
 * the table holds it.
 */
export function compile(rule: Permission.Rule): Compiled | undefined {
  const pattern = rule.resource
  if (compiled.has(pattern)) return compiled.get(pattern)
  const result = build(pattern)
  // A table that fills is emptied, so what many patterns can hold is bounded.
  if (compiled.size >= COMPILED) compiled.clear()
  compiled.set(pattern, result)
  return result
}

const COMPILED = 4_096
const compiled = new Map<string, Compiled | undefined>()

function build(pattern: string): Compiled | undefined {
  if (pattern.length > LENGTH) return undefined
  const negative = pattern.startsWith("!")
  const rest = negative ? pattern.slice(1) : pattern
  const [anchor, body]: readonly [Anchor, string] = rest.startsWith("//")
    ? ["root", rest.slice(1)]
    : rest.startsWith("~/")
      ? ["home", rest.slice(1)]
      : rest.startsWith("/")
        ? ["origin", rest]
        : ["session", rest.startsWith("./") ? rest.slice(2) : rest]
  // A folder pattern already covers what is below it, so a trailing `/**` goes, unless nothing is before it.
  const text = body
    .replace(/(?<=.)\/\*\*$/, "")
    // The library has no spelling for a literal `?` (`\?` and `[?]` match nothing), so an escaped `?` is written as a
    // character no file name holds, and `matches` writes each `?` of a path as that character.
    .replace(/(?<!\\)((?:\\\\)*)\\\?/g, `$1${QUESTION}`)
  const result = Gitignore.compile(`${negative ? "!" : ""}${text}`)
  return result === undefined ? undefined : { anchor, pattern: result }
}

// What a literal `?` is written as on both sides of a match: NUL, which no file name on any platform holds.
const QUESTION = "\u0000"

/**
 * Whether the native rule `rule` matches the absolute path `subject`, once the `!` rules among `later` (the rules after
 * it in its list) take back what they take. A `!` rule itself matches nothing. A relative subject is taken from the
 * session folder. A rule anchored to a folder needs `folders`; without them only a `//` rule over an absolute subject can
 * match.
 */
export function matches(
  rule: Permission.Rule,
  subject: string,
  folders?: Folders,
  later: ReadonlyArray<Permission.Rule> = [],
) {
  const own = compile(rule)
  if (own === undefined || own.pattern.negative) return false
  const below = relative(own.anchor, rule.origin, subject, folders)?.replaceAll("?", QUESTION)
  if (below === undefined || !ignore.isPathValid(below)) return false
  const group = groupOf(rule, own.anchor, folders)
  const taken = later.flatMap((other) => {
    if (other.origin?.syntax !== "native" || other.effect !== rule.effect) return []
    const taker = compile(other)
    return taker?.pattern.negative === true && groupOf(other, taker.anchor, folders) === group
      ? [Gitignore.hits(taker.pattern, below)]
      : []
  })
  // Each folder above the subject, then the subject: a match of one that no later `!` takes back decides, as the library
  // leaves a path ignored once a folder above it is.
  return Gitignore.hits(own.pattern, below).some((hit, index) => hit && !taken.some((hits) => hits[index]))
}

// The rules one `.gitignore` file would hold together: one action and one anchor, a `/x` one by the folder it stands for.
function groupOf(rule: Permission.Rule, anchor: Anchor, folders: Folders | undefined) {
  const root = anchor === "origin" && folders !== undefined ? rootOf(rule.origin, folders) : anchor
  return `${ToolNames.canonical(rule.action)}\0${root}`
}

// The subject from the anchor's folder, with `/` between its parts, or nothing when it is not below that folder.
function relative(
  anchor: Anchor,
  origin: Permission.Origin | undefined,
  subject: string,
  folders: Folders | undefined,
) {
  const place = path.isAbsolute(subject)
    ? path.resolve(subject)
    : folders === undefined
      ? undefined
      : path.resolve(folders.directory, subject)
  if (place === undefined) return undefined
  if (anchor === "root") return posix(place).slice(1)
  if (folders === undefined) return undefined
  const root = anchor === "home" ? folders.home : anchor === "origin" ? rootOf(origin, folders) : folders.directory
  // The platform's own `relative`, which ignores case on Windows. What is not below the root (empty, `..` first, or
  // another drive) the caller's `isPathValid` refuses.
  const inside = path.relative(root, place)
  return process.platform === "win32" ? inside.replaceAll("\\", "/") : inside
}

/**
 * The folder a `/x` pattern of a rule from `origin` is relative to: for a project or local document the folder that holds
 * its `.orbit` folder or its file (for an agent file, the one that holds the `.orbit` folder its `agents` folder is
 * in), for the person's own document Orbit's config folder, for a settings file named on the
 * command line or in `ORBIT_CONFIG` that file's folder, and for everything else (inline config, managed rules, a
 * session's rules, saved approvals, built-in rules) the session folder.
 */
export function rootOf(origin: Permission.Origin | undefined, folders: Folders) {
  const document = origin?.document
  if (origin?.source !== "config" && origin?.source !== "agent") return folders.directory
  if (origin.scope === "user") return folders.config
  // A document read from no file is named by its place in the load, which is not a path.
  if (document === undefined || !path.isAbsolute(document)) return folders.directory
  if (origin.scope === "project" || origin.scope === "local") return ConfigTrust.holder(folderOf(document))
  if (origin.scope === "flag") return path.dirname(document)
  return folders.directory
}

// The config folder a document was read in: for an agent or mode file (`.orbit/agents/team/x.md`) the one that holds its
// `agents` folder, as `AgentFile` scans it, and for anything else the document's own folder.
function folderOf(document: string) {
  const source = ancestors(path.dirname(document)).find(
    (folder) => sources.has(path.basename(folder)) && ConfigTrust.holder(path.dirname(folder)) !== path.dirname(folder),
  )
  return path.dirname(source ?? document)
}

const sources = new Set(["agent", "agents", "mode", "modes"])

function ancestors(folder: string): string[] {
  const parent = path.dirname(folder)
  return parent === folder ? [folder] : [folder, ...ancestors(parent)]
}

// A path as a `//` pattern reads it: `/` between parts, and on Windows the drive as a lower-case first part.
function posix(place: string) {
  if (process.platform !== "win32") return place
  const slashed = place.replaceAll("\\", "/")
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(slashed)
  return drive === null ? slashed : `/${drive[1]!.toLowerCase()}${slashed.slice(2)}`
}

/**
 * A `//` pattern that matches the absolute path `place` and nothing else: every character the matcher reads as more than
 * itself is escaped, and so are spaces that end a part. A `!` or `#` is a name anywhere but at the start of a pattern,
 * which this one never is. A folder is saved as the result followed by `/**`.
 */
export function exact(place: string) {
  const parts = posix(path.resolve(place)).split("/").slice(1)
  return `//${parts.map((part) => part.replace(/[\\*?[\]]/g, "\\$&").replace(/ +$/, (spaces) => "\\ ".repeat(spaces.length))).join("/")}`
}

/** What is wrong with a native path rule, said in words a person can act on. */
export interface Problem {
  readonly kind: "empty" | "length" | "colon" | "wildcard" | "comment" | "drive" | "backslash" | "unreadable" | "tool"
  readonly message: string
}

// The file tools whose rules name no path that a matcher reads, and the rule to write instead.
const instead: Readonly<Record<string, string>> = {
  Write: "Edit",
  NotebookEdit: "Edit",
  Glob: "Read",
  Grep: "Read",
}

/**
 * The problems of one native rule as a path rule: none for a rule that applies, and none for a rule of a tool that names
 * no path. A rule with a problem is skipped by the loader, which reports each problem once at the rule's source.
 */
export function lint(rule: Permission.Rule): Problem[] {
  const action = ToolNames.canonical(rule.action)
  const pattern = rule.resource
  const other = instead[action]
  if (other !== undefined)
    return pattern === "" || pattern === "*"
      ? []
      : [
          {
            kind: "tool",
            message: `a ${action}(…) pattern decides no path; write ${other}(${pattern}) to rule the files it names`,
          },
        ]
  if (action !== "Read" && action !== "Edit") return []
  if (pattern === "") return [{ kind: "empty", message: "the pattern is empty, so it would match nothing" }]
  if (pattern.length > LENGTH)
    return [{ kind: "length", message: `the pattern is longer than ${LENGTH} characters, so it would match nothing` }]
  const drive = /^([A-Za-z]):[\\/]/.exec(pattern)
  const found = [
    ...(pattern.includes(":*")
      ? [{ kind: "colon" as const, message: "`:*` belongs to command rules; a path pattern cannot hold it" }]
      : []),
    ...(misplaced(pattern)
      ? [
          {
            kind: "wildcard" as const,
            message: "a `*` may only start or end the pattern, or sit in `**`, after a `/` or before a `.`",
          },
        ]
      : []),
    ...(pattern.startsWith("#")
      ? [{ kind: "comment" as const, message: "a leading `#` makes the pattern a comment; write `\\#` for the name" }]
      : []),
    ...(drive !== null
      ? [
          {
            kind: "drive" as const,
            message: `a drive path matches nothing; write //${drive[1]!.toLowerCase()}/${pattern.slice(3).replaceAll("\\", "/")}`,
          },
        ]
      : // What is left once each escape is taken out: a backslash there separates folders, which the matcher reads as an escape.
        pattern.replace(/\\[\\#!*?[\] ]/g, "").includes("\\")
        ? [{ kind: "backslash" as const, message: "a backslash escapes the next character; write `/` between folders" }]
        : []),
  ]
  if (found.length > 0 || compile(rule) !== undefined) return found
  // What the library makes no rule of (a blank pattern) or writes an expression for that the engine refuses.
  return [
    {
      kind: "unreadable" as const,
      message: "the pattern is blank or holds a range out of order (such as `[.-+]`), so it would match nothing",
    },
  ]
}

// Whether a `*` sits where a path pattern does not take one: not at either end, not in `**`, not after `/` and not before
// `.`. An escaped `*` is a name.
function misplaced(pattern: string) {
  return [...pattern.replace(/\\./g, "__")].some(
    (char, index, chars) =>
      char === "*" &&
      index !== 0 &&
      index !== chars.length - 1 &&
      chars[index - 1] !== "*" &&
      chars[index + 1] !== "*" &&
      chars[index - 1] !== "/" &&
      chars[index + 1] !== ".",
  )
}
