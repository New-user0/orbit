export * as PathRules from "./rules.js"

import path from "path"
import ignore from "ignore"
import type { Permission } from "@orbit/schema/permission"
import { ConfigTrust } from "../config/trust.js"
import { ToolNames } from "../tool/names.js"
import { Gitignore } from "./gitignore.js"

// Native `Read(…)` and `Edit(…)` rules (permissions-3a). A pattern follows the rules of a `.gitignore` file, as the
// `ignore` library reads them with its default options, so case is ignored on every platform; `Gitignore` writes the
// library's expression for a pattern and runs it as an automaton whose steps `Gitignore.work` counts. Where a pattern
// is anchored depends on how it starts, after a leading `!`: `//` is the filesystem root, `~/` is the home folder, `/`
// is the folder of the document the rule came from, and anything else is the session folder, where a name with no slash
// in it matches at any depth. On Windows `//c/` is the root of the drive, and what follows it is a pattern from there,
// as the reference reads it: `//c/.env` names a `.env` at any depth of the drive, and `//c//x` the one `C:\x`. A
// subject outside the anchor's folder never matches. A `!` rule takes back what the earlier rules of its list with the
// same action, effect and anchor matched, as a later `!` line of one `.gitignore` file does, and only those of its own
// document: the block it was written in (a document's top level, or its rules for one agent), or the rules no document
// wrote. An agent's list holds every document's rules for the agent, so a later document's `!` deny never takes back a
// deny that another document wrote (class 8).
// A rule that starts with `=`, after a leading `!`, is a literal (`exact` writes one): no pattern, but one place in the
// form the matcher reads a path from the filesystem root, which matches the subject of that place alone, compared code
// unit by code unit with case folded as the pattern engine folds it. A literal that ends in `/` is a folder and what is in
// it. No glob parser reads a literal, so no character of a name can make it match more.

/** The folders of the Location a request is decided in, which the anchors of a native path rule stand for. */
export interface Folders {
  /** The session folder. */
  readonly directory: string
  /** Orbit's config folder, where the person's own document lives. */
  readonly config: string
  readonly home: string
}

/**
 * The longest pattern a native path rule runs, in characters, and the most wildcards it may hold: each `*` or run of
 * them (`**`), each `?` and each class (`[…]`). A pattern over either is over the budget (`over`) and never run. Under
 * them, `test/permission/rules-deadline.test.ts` pins the counted work of each shape it checks, a character of the
 * subject and a rule of the list, and no single formula bounds every pattern (class 7). A literal (`exact`) has neither
 * cap: it is compared, not run.
 */
export const LENGTH = 256
export const WILDCARDS = 8

/** What starts a literal rule, after a leading `!` (`exact`). */
export const LITERAL = "="

type Kind = "root" | "drive" | "home" | "origin" | "session"

/**
 * Where a rule is anchored in a check: `key` names the place in a check's keys and is short whatever the folder, and
 * `root` is the folder, resolved (nothing for the filesystem root).
 */
interface Place {
  readonly key: string
  readonly root?: string
}

/** The Location folders an anchor stands for when the rule names no folder of its own (`Compiled.base`). */
type Base = "home" | "session" | "config" | "directory"

interface Compiled {
  /** The anchor's place when the rule alone decides it: the root, a drive's root, the folder of a rule's document. */
  readonly place?: Place
  /** Otherwise, which folder of the Location the anchor stands for (`locationOf`). */
  readonly base?: Base
  /** The rule's action, by its canonical name. */
  readonly action: string
  readonly negative: boolean
  /** The short name of the document block the rule was written in (`documentOf`), which a `!` rule takes back within. */
  readonly document: string
  /** The automaton of a pattern, nothing for a literal and for a pattern over the budget (`over`), which is never run. */
  readonly pattern?: Gitignore.Pattern
  /** A literal's place from the root, folded (`Gitignore.fold`), with `/` at its end for a folder. */
  readonly literal?: string
  /** Why a pattern is over the budget (`over`): past a cap (`LENGTH`, `WILDCARDS`), or `Gitignore.Pattern.over`. */
  readonly over?: "cap" | "choice" | "table"
}

/**
 * A native rule compiled: its anchor and, for a pattern, the automaton for the path below that anchor, which a pattern
 * over the budget (`over`) is compiled without; for a literal, its place. Nothing for a pattern that is no rule (a
 * comment) and for a literal that names no place (`lint`), which match nothing. The compiled form is kept with the rule
 * itself, so a list's rules are compiled once for as long as the list holds them (`test/permission/rules-units.test.ts`
 * "a list of 5,000 distinct patterns is compiled by its first check and not again by its second"; class 7). What the
 * rule supplies besides its pattern is worked out here too, once: the folder its document anchors a `/x` pattern at, a
 * step a character of the document's name, and its action's canonical name. A later check does not read the document
 * again (`test/permission/rules-deadline.test.ts` "a rule's document is read once, when it is compiled, a step a
 * character").
 */
export function compile(rule: Permission.Rule): Compiled | undefined {
  const known = compiled.get(rule)
  if (known !== undefined) return known ?? undefined
  const result = build(rule)
  compiled.set(rule, result ?? null)
  return result
}

const compiled = new WeakMap<Permission.Rule, Compiled | null>()

function build(rule: Permission.Rule): Compiled | undefined {
  const pattern = rule.resource
  const action = ToolNames.canonical(rule.action)
  const negative = pattern.startsWith("!")
  const rest = negative ? pattern.slice(1) : pattern
  const document = documentOf(rule.origin)
  if (rest.startsWith(LITERAL)) {
    const place = rest.slice(LITERAL.length)
    if (!literal(place)) return undefined
    const key = Gitignore.fold(place.slice(1).replaceAll("?", QUESTION))
    if (process.platform !== "win32") return { place: ROOT, action, negative, document, literal: key }
    // On Windows the first part is the drive, which a `//c/` rule is anchored at too, so a `!` literal takes back what
    // one of those matched, as it does a `//` rule's elsewhere.
    return { place: driveOf(place[1]!), action, negative, document, literal: key.slice(2) }
  }
  const drive = process.platform === "win32" ? /^\/\/([a-z])\//i.exec(rest) : null
  const [anchor, body]: readonly [Kind, string] =
    drive !== null
      ? ["drive", rest.slice(4)]
      : rest.startsWith("//")
        ? ["root", rest.slice(1)]
        : rest.startsWith("~/")
          ? ["home", rest.slice(1)]
          : rest.startsWith("/")
            ? ["origin", rest]
            : ["session", rest.startsWith("./") ? rest.slice(2) : rest]
  const at =
    anchor === "drive"
      ? driveOf(drive![1]!)
      : anchor === "root"
        ? ROOT
        : anchor === "origin"
          ? originOf(rule.origin)
          : anchor
  const placed = { ...(typeof at === "string" ? { base: at } : { place: at }), action, negative, document }
  // Over a cap, the pattern is never written as an expression, compiled or run.
  if (pattern.length > LENGTH || wildcards(pattern) > WILDCARDS) return { ...placed, over: "cap" }
  // A folder pattern already covers what is below it, so a trailing `/**` goes, unless nothing is before it.
  const text = body
    .replace(/(?<=.)\/\*\*$/, "")
    // The library has no spelling for a literal `?` (`\?` and `[?]` match nothing), so an escaped `?` is written as a
    // character no file name holds, and `matches` writes each `?` of a path as that character.
    .replace(/(?<!\\)((?:\\\\)*)\\\?/g, `$1${QUESTION}`)
  const result = Gitignore.compile(`${negative ? "!" : ""}${text}`)
  if (result === undefined) return undefined
  // A pattern over the budget keeps no automaton, since it is never run.
  return { ...placed, ...(result.over === undefined ? { pattern: result } : { over: result.over }) }
}

// The filesystem root, which a `//` pattern is anchored at.
const ROOT: Place = { key: "root" }

// A drive's root, which a `//c/` pattern and a literal on Windows are anchored at.
function driveOf(letter: string): Place {
  const drive = letter.toLowerCase()
  return { key: `drive\0${drive}`, root: `${drive}:\\` }
}

/**
 * The place of the folder `folder`, the same one for every spelling that resolves to the same path, however many rules
 * and Locations name it: a `!` rule takes back what the rules anchored at the same folder matched, and a check tells
 * them apart by the short key alone. Kept for as long as the process runs, one for each folder a rule's document or a
 * Location names.
 */
function folderPlace(folder: string): Place {
  const root = path.resolve(folder)
  const known = placesByFolder.get(root)
  if (known !== undefined) return known
  // Of one width however many folders came before it, so what a check counts for a key does not depend on them.
  const made = { key: `origin\0${placesByFolder.size.toString(36).padStart(6, "0")}`, root }
  placesByFolder.set(root, made)
  return made
}

const placesByFolder = new Map<string, Place>()

/**
 * The places a Location's folders stand for (`Base`), worked out the first time a check meets the Location's folders
 * and kept with them: a step for each character of its session, config and home folders (`Gitignore.spend`), and none
 * in a later check (`test/permission/rules-deadline.test.ts` "a Location's folders are worked out once, a step a
 * character").
 */
function locationOf(location: Folders) {
  const known = locations.get(location)
  if (known !== undefined) return known
  Gitignore.spend(location.directory.length + location.config.length + location.home.length)
  const home = path.resolve(location.home)
  const directory = path.resolve(location.directory)
  const made: Readonly<Record<Base, Place>> = {
    home: { key: "home", root: home },
    session: { key: "session", root: directory },
    config: folderPlace(location.config),
    directory: folderPlace(location.directory),
  }
  locations.set(location, made)
  return made
}

const locations = new WeakMap<Folders, Readonly<Record<Base, Place>>>()

/**
 * The wildcards of a pattern (`WILDCARDS`), as the library reads them: a backslash makes the character after it itself,
 * a run of `*` is one, and a class runs from its `[` to the first `]` after it that no backslash escapes. A `[` that no
 * `]` closes counts as well, so a reading that differs from the library's can only count more.
 */
export function wildcards(pattern: string) {
  return (pattern.match(WILDCARD) ?? []).filter((token) => !token.startsWith("\\")).length
}

// The pattern is at most `LENGTH` characters long when this runs, so a `[` that tries to close at each place costs at
// most their square: 65,536 steps.
const WILDCARD = /\\[^]|\*+|\?|\[(?:\\[^]|[^\\\]])*\]|\[/g

// Whether the text after `=` names one place below a root as `exact` writes it: from the root, with `/` between its
// parts, no part empty, `.` or `..` and no `/` at its end but the one that makes it a folder; on Windows its first part a
// drive's letter, a name after it, and no `\` in it. Any other literal, a root among them, matches no subject, so lint
// reports it rather than keeping a rule that never applies.
function literal(place: string) {
  const parts = (place.endsWith("/") ? place.slice(1, -1) : place.slice(1)).split("/")
  if (!place.startsWith("/") || parts.some((part) => part === "" || part === "." || part === "..")) return false
  if (process.platform !== "win32") return true
  return /^[a-z]$/i.test(parts[0]!) && parts.length > 1 && !place.includes("\\")
}

/**
 * Whether the native rule's pattern is over the budget: it is longer than `LENGTH` or holds more than `WILDCARDS`
 * wildcards, or its expression holds a choice, a group or a repeat that the person wrote, whose work per character no
 * reduction of the machine bounds, or its sets need a table of more than `Gitignore.ENTRIES` entries
 * (`Gitignore.Pattern.over`), so it is never run (class 7). At the caps, 256 characters each a set of its own need 257.
 * Lint reports it at its source, and the rule stays in its list with an outcome that never widens what the list allows:
 * an allow is not applied; a deny or an ask asks for every path of its tool, unless the rules before it deny
 * (`PermissionMatch.last`); a `!` allow takes back every path the allows before it match; a `!` deny or ask takes back
 * nothing.
 */
export function over(rule: Permission.Rule) {
  if (rule.origin?.syntax !== "native") return false
  return compile(rule)?.over !== undefined
}

/** The ask a deny over the budget (`over`) is applied as, the same one each time; an ask is itself. */
export function asked(rule: Permission.Rule): Permission.Rule {
  if (rule.effect === "ask") return rule
  const known = asks.get(rule)
  if (known !== undefined) return known
  const made = { ...rule, effect: "ask" as const }
  asks.set(rule, made)
  return made
}

const asks = new WeakMap<Permission.Rule, Permission.Rule>()

// What a literal `?` is written as on both sides of a match: NUL, which no file name on any platform holds.
const QUESTION = "\u0000"

/**
 * Whether the native rule `rule` matches the path `subject`, once the `!` rules among `later` (the rules after it in its
 * list) take back what they take. A `!` rule itself matches nothing. A relative subject is taken from the session folder,
 * so it needs `folders`. A rule anchored at a folder of the Location (the session, config or home folder, or the session
 * folder a `/x` rule of no document stands for) needs them too; a rule anchored at the root, at a drive or at its
 * document's folder, and a literal, match an absolute subject without them.
 */
export function matches(
  rule: Permission.Rule,
  subject: string,
  folders?: Folders,
  later: ReadonlyArray<Permission.Rule> = [],
) {
  return list([rule, ...later], folders)(0, subject)
}

/**
 * One list of rules made ready to match: the function it returns says whether the native path rule at `index` matches
 * `subject` once the `!` rules after it in the list take back what they take (`matches`). The list's `!` rules are read
 * only once one of its rules has matched, each is tested at most once per subject however many rules before it match,
 * and a rule that matches finds the first of them after it by halving (class 7): in
 * `test/permission/rules-deadline.test.ts`, the rows of "permissions-3a test 10" time lists of 1,000 and of 2,500 rules
 * each with as many `!` rules, and "a list whose every rule is taken back by the ! rule after it costs no more than K
 * and TAKERS" lists of 20,000 and 160,000 pairs. Each step it takes is counted in `Gitignore.work` (`Gitignore.spend`):
 * one a rule asked about, one a rule read for the `!` rules, each character of a key it builds and of a key it keeps,
 * each level of a subject it reads, each halving, each character of what a subject resolves to (of the subject as
 * given, when it resolves to nothing), once per check however many anchors it is placed below, and, when it places the
 * resolved subject below an anchor whose folder is no longer than it, two a character of the folder and of the resolved
 * subject (`relative`); "the counter counts every step of a list" pins the count of one check. A rule's anchor is
 * compiled with it (`compile`: by lint, or else in the rule's first check, a step a character of its document) and a
 * Location's folders are worked out in its first check (`locationOf`, a step a character of them), so a key holds a
 * short name of the anchor and the subject as given, and a later check reads neither a rule's document nor a Location's
 * folders ("the steps a check takes once, beyond the budget of its subject"). A relative subject is resolved from the
 * session folder, and one with no Location resolves to nothing. No single formula bounds every check:
 * `test/permission/rules-deadline.test.ts` pins the budget of each family of lists and subjects it checks, and of the
 * steps a first check takes once (class 7).
 */
export function list(rules: ReadonlyArray<Permission.Rule>, folders?: Folders) {
  const made: { takers?: ReadonlyMap<string, ReadonlyArray<Taker>> } = {}
  const taken = new Map<string, Taken>()
  const location = folders === undefined ? undefined : locationOf(folders)
  // Where a rule is anchored in this Location; nothing for a Location folder when there is no Location.
  const placeOf = (own: Compiled) => own.place ?? (location === undefined ? undefined : location[own.base!])
  // A subject resolved once per check, however many anchors it is placed below: a step a character of what it resolves
  // to, which for a relative subject holds the session folder it is taken from.
  const resolved = new Map<string, string | undefined>()
  const resolve = (subject: string) => {
    if (resolved.has(subject)) return resolved.get(subject)
    const place = path.isAbsolute(subject)
      ? path.resolve(subject)
      : folders === undefined
        ? undefined
        : path.resolve(folders.directory, subject)
    Gitignore.spend(place?.length ?? subject.length)
    resolved.set(subject, place)
    return place
  }
  // What a subject is below each anchor, worked out once per check rather than once per rule.
  const places = new Map<string, string | undefined>()
  const below = (anchor: Place, subject: string) => {
    const key = `${anchor.key}\0${subject}`
    Gitignore.spend(key.length)
    if (places.has(key)) return places.get(key)
    // Keeping the answer under its key.
    Gitignore.spend(key.length)
    const at = resolve(subject)
    const inside = at === undefined ? undefined : relative(anchor, at)?.replaceAll("?", QUESTION)
    const place = inside !== undefined && ignore.isPathValid(inside) ? inside : undefined
    places.set(key, place)
    return place
  }
  // A place folded once per check, for the literals that compare with it.
  const folded = new Map<string, string>()
  const hitsOf = (own: Compiled, place: string) => {
    if (own.literal === undefined) return Gitignore.hits(own.pattern!, place)
    const known = folded.get(place) ?? Gitignore.fold(place)
    folded.set(place, known)
    return Gitignore.literal(own.literal, known)
  }
  return (index: number, subject: string) => {
    Gitignore.spend(1)
    const rule = rules[index]!
    // A `!` rule matches nothing itself, so it is compiled only once a rule before it matches.
    if (rule.resource.startsWith("!")) return false
    const own = compile(rule)
    if (own === undefined) return false
    // Over the budget, an allow matches nothing and a deny or an ask every subject, which no `!` rule takes back (`over`).
    if (own.over !== undefined) return rule.effect !== "allow"
    const anchor = placeOf(own)
    if (anchor === undefined) return false
    const place = below(anchor, subject)
    if (place === undefined) return false
    const hits = hitsOf(own, place)
    Gitignore.spend(hits.length)
    if (!hits.includes(true)) return false
    made.takers ??= takersOf(rules, placeOf)
    const group = `${rule.effect}\0${own.action}\0${anchor.key}\0${own.document}`
    const takers = made.takers.get(group) ?? []
    const key = `${group}\0${place}`
    Gitignore.spend(group.length + key.length)
    const state = taken.get(key) ?? { from: takers.length, after: [] }
    taken.set(key, state)
    const levels = takenFrom(
      takers,
      state,
      (own) => {
        if (own.over === undefined) return hitsOf(own, place)
        Gitignore.spend(place.length)
        return place.split("/").map(() => true)
      },
      after(takers, index),
    )
    // Each folder above the subject, then the subject: a match of one that no later `!` takes back decides, as the
    // library leaves a path ignored once a folder above it is.
    Gitignore.spend(hits.length)
    return hits.some((hit, level) => hit && levels?.[level] !== true)
  }
}

// A native `!` path rule of a list: where it stands in the list, and the rule compiled. A `!` allow over the budget takes
// back every level of every subject (`over`).
interface Taker {
  readonly index: number
  readonly own: Compiled
}

// What one group's `!` rules take back of one subject: `after[k]` holds, for each level of the subject, whether the
// group's `!` rules from its `k`th on take it, worked out from the last of them back to `from`.
interface Taken {
  from: number
  readonly after: Array<ReadonlyArray<boolean>>
}

// Where the first of a group's `!` rules after the rule at `index` stands among them, their count for none. They are in
// list order, so it is found by halving, a step each (class 7). With a scan from the first of them in its place, the
// list of 160,000 pairs of `test/permission/rules-deadline.test.ts` "a list whose every rule is taken back by the !
// rule after it costs no more than K and TAKERS" takes longer than `TAKERS`.
function after(takers: ReadonlyArray<Taker>, index: number) {
  let low = 0
  let high = takers.length
  while (low < high) {
    Gitignore.spend(1)
    const middle = (low + high) >>> 1
    if (takers[middle]!.index > index) high = middle
    else low = middle + 1
  }
  return low
}

// What the group's `!` rules from `first` on take back, each tested once (`hitsOf` gives the levels a rule takes) however
// often this is asked; nothing for none (`first` past the last of them).
function takenFrom(
  takers: ReadonlyArray<Taker>,
  state: Taken,
  hitsOf: (own: Compiled) => ReadonlyArray<boolean>,
  first: number,
) {
  while (state.from > first) {
    state.from--
    const hits = hitsOf(takers[state.from]!.own)
    Gitignore.spend(hits.length)
    const rest = state.after[state.from + 1]
    state.after[state.from] = rest === undefined ? hits : hits.map((hit, level) => hit || rest[level] === true)
  }
  return state.after[first]
}

// The native `!` path rules of a list, in its order, by the effect, action, anchor and document whose matches they take
// back: the rules one `.gitignore` file would hold together, a `/x` one by the folder it stands for, a `//c/` one by its
// drive, and each by the document block it was written in (`documentOf`).
function takersOf(rules: ReadonlyArray<Permission.Rule>, placeOf: (own: Compiled) => Place | undefined) {
  Gitignore.spend(rules.length)
  const found = rules.flatMap((rule, index) => {
    if (rule.origin?.syntax !== "native") return []
    const taker = compile(rule)
    if (taker?.negative !== true) return []
    // Over the budget, a `!` deny or ask takes nothing back (`over`).
    if (taker.over !== undefined && rule.effect !== "allow") return []
    // A rule anchored at a folder of no Location matches nothing, so there is nothing for it to take back.
    const anchor = placeOf(taker)
    if (anchor === undefined) return []
    const group = `${rule.effect}\0${taker.action}\0${anchor.key}\0${taker.document}`
    Gitignore.spend(group.length)
    return [{ index, own: taker, group }]
  })
  return Map.groupBy(found, (taker) => taker.group) as ReadonlyMap<string, ReadonlyArray<Taker>>
}

// The resolved subject `place` from the anchor's folder, with `/` between its parts, or nothing when it is not below that
// folder. Writing it walks the folder and the place, and the caller reads the result: twice a step a character of each.
function relative(anchor: Place, place: string) {
  // The platform's own `relative` ignores the case of ASCII letters alone on Windows, so case never changes a length,
  // and a place shorter than the folder is not below it. Asked first, so a folder longer than the place costs no step
  // (class 7; without it the deep-document rows of `test/permission/rules-deadline.test.ts` "a check's budget in the
  // subject as given and as resolved, its list linted and its Location met" pass their budget). Otherwise the folder is
  // no longer than the place, so placing it costs at most four steps a character of the place, the resolved subject
  // (for a relative subject, resolved from the session folder).
  if (anchor.root !== undefined && anchor.root.length > place.length) return undefined
  Gitignore.spend(2 * ((anchor.root?.length ?? 0) + place.length))
  if (anchor.root === undefined) return posix(place).slice(1)
  // What is not below the root (empty, `..` first, or another drive) the caller's `isPathValid` refuses.
  const inside = path.relative(anchor.root, place)
  return process.platform === "win32" ? inside.replaceAll("\\", "/") : inside
}

/** The folder a `/x` pattern of a rule from `origin` stands for in the Location of `folders` (`originOf`). */
export function rootOf(origin: Permission.Origin | undefined, folders: Folders) {
  const at = originOf(origin)
  if (at === "config") return folders.config
  if (at === "directory") return folders.directory
  return at.root!
}

/**
 * The folder a `/x` pattern of a rule from `origin` is relative to, worked out once when the rule is compiled: for a
 * project or local document the folder that holds its `.orbit` folder or its file (for an agent file, the one that holds
 * the `.orbit` folder its `agents` folder is in), for the person's own document Orbit's config folder (`config`), for a
 * settings file named on the command line or in `ORBIT_CONFIG` that file's folder, and for everything else (inline
 * config, managed rules, a session's rules, saved approvals, built-in rules) the session folder (`directory`). Reading a
 * document's name is a step a character (`Gitignore.spend`), counted where the rule is compiled.
 */
function originOf(origin: Permission.Origin | undefined): Place | "config" | "directory" {
  const document = origin?.document
  if (origin?.source !== "config" && origin?.source !== "agent") return "directory"
  if (origin.scope === "user") return "config"
  // A document read from no file is named by its place in the load, which is not a path.
  if (document === undefined || !path.isAbsolute(document)) return "directory"
  if (origin.scope !== "project" && origin.scope !== "local" && origin.scope !== "flag") return "directory"
  // The document was read once already, a step a character, when its block was named (`documentOf`).
  if (origin.scope === "flag") return folderPlace(path.dirname(document))
  return folderPlace(ConfigTrust.holder(folderOf(path.resolve(document))))
}

// The short name of the document block a rule was written in: its source, scope and document, so a document's top level
// and its rules for an agent are two blocks, as `PermissionMatch` reads them. Of one width however many blocks came
// before it, so what a check counts for a group does not depend on them, and kept for as long as the process runs, one
// for each block a rule names; worked out when the rule is compiled, a step a character of its document. Empty for a
// rule that no document wrote, all of which are one block.
function documentOf(origin: Permission.Origin | undefined) {
  if (origin?.document === undefined) return ""
  Gitignore.spend(origin.document.length)
  const block = `${origin.source}\0${origin.scope ?? ""}\0${origin.document}`
  const known = blocks.get(block)
  if (known !== undefined) return known
  const made = blocks.size.toString(36).padStart(6, "0")
  blocks.set(block, made)
  return made
}

const blocks = new Map<string, string>()

// The config folder a resolved document was read in: for an agent or mode file (`.orbit/agents/team/x.md`) the one that
// holds its `agents` folder, as `AgentFile` scans it, and for anything else the document's own folder. One pass over the
// document's parts finds the deepest such folder.
function folderOf(document: string) {
  const parts = path.dirname(document).split(path.sep)
  const source = parts.findLastIndex(
    (part, index) => sources.has(part) && ConfigTrust.holder(parts[index - 1]!) !== parts[index - 1],
  )
  return source === -1 ? path.dirname(document) : parts.slice(0, source).join(path.sep)
}

const sources = new Set(["agent", "agents", "mode", "modes"])

// A path as a `//` pattern reads it: `/` between parts, and on Windows the drive as a lower-case first part.
function posix(place: string) {
  if (process.platform !== "win32") return place
  const slashed = place.replaceAll("\\", "/")
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(slashed)
  return drive === null ? slashed : `/${drive[1]!.toLowerCase()}${slashed.slice(2)}`
}

/**
 * A literal rule (`LITERAL`) that matches the absolute path `place` and nothing else: the place as the matcher reads a
 * path from the root, `/` between its parts and on Windows the drive as a lower-case first part (`=/c/Users/me/x`). A
 * folder and what is in it is saved as the result followed by `/`. A name's characters are written as they are, since a
 * literal is compared, not read as a pattern.
 */
export function exact(place: string) {
  return `${LITERAL}${posix(path.resolve(place))}`
}

/** What is wrong with a native path rule, said in words a person can act on. */
export interface Problem {
  readonly kind:
    | "empty"
    | "literal"
    | "colon"
    | "wildcard"
    | "comment"
    | "drive"
    | "backslash"
    | "unreadable"
    | "tool"
    | "budget"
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
 * no path. The loader reports each problem once at the rule's source, and skips a rule with a problem, except one over
 * the budget (`budget`, `over`): that rule stays in its list, where the matcher applies it as its message says.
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
  if (pattern.replace(/^!/, "").startsWith(LITERAL))
    return compile(rule) === undefined
      ? [
          {
            kind: "literal",
            message: `a rule that starts with ${LITERAL} names one place from the root, as ${LITERAL}${process.platform === "win32" ? "/c/Users/me/x" : "/home/me/x"} does, with no empty, . or .. part; this one names none, so it would match nothing; for a name that starts with ${LITERAL}, write \\${LITERAL} (\\${LITERAL}notes.txt)`,
          },
        ]
      : []
  // A drive path matches nothing, after an anchor or a `!` too (`//C:/x`, `/C:/x`, `!C:/x`).
  const drive = /^(!?)(?:\/\/?|\.\/)?([A-Za-z]):[\\/]/.exec(pattern)
  const found = [
    ...(pattern.includes(":*")
      ? [{ kind: "colon" as const, message: "`:*` belongs to command rules; a path pattern cannot hold it" }]
      : []),
    ...(misplaced(pattern)
      ? [
          {
            kind: "wildcard" as const,
            message:
              "no `*` of the pattern starts or ends it or sits in `**`, after a `/` or before a `.`; one of them must",
          },
        ]
      : []),
    ...(pattern.startsWith("#")
      ? [{ kind: "comment" as const, message: "a leading `#` makes the pattern a comment; write `\\#` for the name" }]
      : []),
    ...(drive !== null
      ? [{ kind: "drive" as const, message: `a drive path matches nothing; write ${driveSpelling(drive, pattern)}` }]
      : // What is left once each escape is taken out: a backslash there separates folders, which the matcher reads as an escape.
        pattern.replace(/\\[\\#!*?[\] =]/g, "").includes("\\")
        ? [{ kind: "backslash" as const, message: "a backslash escapes the next character; write `/` between folders" }]
        : []),
  ]
  if (found.length > 0) return found
  const own = compile(rule)
  // What the library makes no rule of (a blank pattern) or writes an expression for that the engine refuses.
  if (own === undefined)
    return [
      {
        kind: "unreadable" as const,
        message: "the pattern is blank or holds a range out of order (such as `[.-+]`), so it would match nothing",
      },
    ]
  if (own.over === undefined) return []
  return [
    {
      kind: "budget" as const,
      message: `${CAUSES[own.over]}, ${overOutcome(rule, action, own.negative)}`,
    },
  ]
}

// Why a pattern is over the budget, by `Compiled.over`.
const CAUSES = {
  cap: `the pattern is longer than ${LENGTH} characters or holds more than ${WILDCARDS} wildcards (each * or run of them, ?, or class), which a path rule does not run`,
  choice:
    "an escaped backslash before `|`, `(`, `)`, `*` or `+`, or a `*` after a `[` that is not closed before it, makes a choice, a group or a repeat that a path rule does not run",
  table: `the pattern's characters and classes tell apart more than a path rule's table of ${Gitignore.ENTRIES.toLocaleString("en-US")} entries holds`,
}

// What a rule over the budget does instead (`over`).
function overOutcome(rule: Permission.Rule, action: string, negative: boolean) {
  if (rule.effect === "allow")
    return negative ? "so it takes back every path the allows before it match" : "so this allow is not applied"
  if (negative) return "so it takes nothing back"
  return `so it asks for every ${action} path${rule.effect === "deny" ? " instead of denying" : ""}, unless the rules before it deny`
}

// The `//c/` spelling of a drive path: what follows the drive is a pattern from the drive's root, and one part alone there
// (a folder's trailing `/` aside) is a name at any depth of the drive, so it is written after `//c//`. The drive alone is
// everything on it, `//c/**` (`//c/` would match nothing).
function driveSpelling(drive: RegExpExecArray, pattern: string) {
  const rest = pattern.slice(drive[0].length).replaceAll("\\", "/")
  const root = `${drive[1]}//${drive[2]!.toLowerCase()}/`
  if (rest === "") return `${root}**`
  return rest.replace(/\/$/, "").includes("/") ? `${root}${rest}` : `${root}/${rest}`
}

// Whether the pattern's `*`s sit only where a path pattern does not take one, as the reference decides it on the text as
// written, with no notion of an escape: it holds a `*`, and the text neither starts nor ends with one nor holds `**`,
// `/*`, `*.` or `*)`. So `docs/*draft*v2`, `**/a*b` and `a\**b` are kept, and `a*b`, `a\*b` and `a/\*b` are not.
function misplaced(pattern: string) {
  return pattern.includes("*") && !/^\*|\*$|\*\*|\/\*|\*\.|\*\)/.test(pattern)
}
