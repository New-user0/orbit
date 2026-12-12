export * as PermissionMatch from "./match.js"

import { Permission } from "@orbit/schema/permission"
import { Agent } from "../agent.js"
import { ManagedNetwork } from "../managed-network.js"
import { ToolNames } from "../tool/names.js"
import { Wildcard } from "../util/wildcard.js"
import { PermissionNative } from "./native.js"
import { PathRules } from "./rules.js"

/** The folders of the Location a request is decided in, which a native path rule's anchors stand for. */
export type Folders = PathRules.Folders

/** What a request says beyond its action and resources that a native rule may name (`PermissionNative.Facts`). */
export type Facts = PermissionNative.Facts

// The actions whose resource is a path. A legacy rule for one ignores case on every platform, as a native path rule does.
const paths = new Set(["Read", "Edit", "external_directory"])

// A legacy rule names an action the way it was written: `edit` and `Edit` are one action, as `shell` and `Bash` are, so
// a rule written before the tools took their current names still decides. Only the spellings of one tool are equal,
// never two tools, and case counts on every platform.
export function actionMatches(action: string, pattern: string) {
  return ToolNames.spellings(action).some((spelling) => Wildcard.match(spelling, pattern, false))
}

/**
 * The spelling of `action` that the legacy deny or ask `rule` names only when case is ignored (`Shell` names `shell`
 * so), or nothing. Such a rule still decides, since a deny or an ask may name more than was meant and an allow never
 * does, and `Permission` tells the person once.
 */
export function folded(action: string, rule: Permission.Rule) {
  if (rule.origin?.syntax === "native" || rule.effect === "allow" || actionMatches(action, rule.action))
    return undefined
  return ToolNames.spellings(action).find((spelling) => Wildcard.match(spelling, rule.action, true))
}

/** Whether `rule` names the tool of a request of `action`, in the rule's own syntax. */
export function names(action: string, rule: Permission.Rule, facts?: Facts) {
  if (rule.origin?.syntax === "native") return PermissionNative.names(rule, action, facts)
  return actionMatches(action, rule.action) || folded(action, rule) !== undefined
}

/** The last rule of `rules` for `action` that matches any of `subjects`, which are the spellings of one resource. */
export function last(
  action: string,
  subjects: ReadonlyArray<string>,
  rules: Permission.Ruleset,
  folders?: Folders,
  facts?: Facts,
) {
  // The list is read once for its native path rules, whose `!` rules can take back what an earlier one matched.
  const native = PathRules.list(rules, folders)
  const web = ManagedNetwork.bearsUrl(action)
  // A legacy deny or ask of a URL also meets one more spelling of its path, the one a server that decodes escapes,
  // collapses `/`, drops `;` parameters or ignores case reads. An allow never sees it, so it cannot widen an allow.
  const respelled = web ? subjects.flatMap((subject) => normalizedUrl(subject) ?? []) : []
  // A legacy rule for a path, or for a command that runs in PowerShell, ignores case on every platform. A legacy allow
  // of a URL names it with its case on every platform; a deny or an ask of one keeps the platform's reading.
  const ignoreCase = (rule: Permission.Rule) =>
    paths.has(ToolNames.canonical(action)) || facts?.powershell === true
      ? true
      : web && rule.effect === "allow"
        ? false
        : undefined
  const matched = (rule: Permission.Rule, index: number) => {
    if (!names(action, rule, facts)) return false
    if (rule.origin?.syntax === "native") {
      if (rule.resource === "*") return true
      if (PermissionNative.paths.has(rule.action)) return subjects.some((subject) => native(index, subject))
      return subjects.some((subject) => PermissionNative.content(rule, subject, facts))
    }
    const own = ignoreCase(rule)
    return (
      subjects.some((subject) => legacy(rule, subject, web, own)) ||
      (rule.effect !== "allow" && respelled.some((subject) => legacy(rule, subject, web, true)))
    )
  }
  // A native deny or ask whose pattern is over the budget is never run: it matches every subject as an ask, and a deny
  // that the rules before it end in still holds over it (`PathRules.over`, class 7).
  let asked: Permission.Rule | undefined
  const heard = speakers()
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]!
    // Once a rule spoke, an older allow changes nothing unless it is the newest rule of its own legacy list.
    if (!heard.may(rule) || (heard.heads.length > 0 && rule.effect === "allow" && heard.segment(rule) === undefined))
      continue
    if (!matched(rule, index)) continue
    heard.hear(rule)
    if (PermissionNative.paths.has(ToolNames.canonical(rule.action)) && PathRules.over(rule)) {
      asked ??= PathRules.asked(rule)
      continue
    }
    heard.heads.push(rule)
    if (rule.effect === "deny") break
  }
  const spoke = heard.said()
  return spoke === undefined || (asked !== undefined && spoke.effect !== "deny") ? (asked ?? spoke) : spoke
}

/**
 * Which rules of one list speak to a request, read newest first; the list's answer is a deny of any of them, else an
 * ask of the block the newest is in, else the newest (`said`). A rule that no document wrote (Orbit's own, a mode's, a
 * plugin's) speaks only when no newer rule spoke, as in any ordered list, so a person's later rule still lifts a built-in
 * deny. A document's legacy rules (its v1 `permission` key, `tools` map and legacy `permissions` array, at the top level
 * or in one of its `agents.<id>` blocks) are one ordered list, in which only the newest that matches speaks (§3). Every
 * native rule a document wrote speaks. So a deny that a document wrote is a floor that no rule of another source lifts:
 * not a native allow of the same file, not another document's rules for the agent, not a rule that no document wrote
 * (class 8). An ask that a document wrote holds against the other rules of its own block, in either syntax; past that,
 * asks and allows keep their order, so a later document's rule for the agent still answers it.
 */
function speakers() {
  const heads: Permission.Rule[] = []
  const spoken = new Set<string>()
  // The block of a document that `rule` is in (its top level, or its rules for one agent), in either syntax; nothing for
  // a rule that no document wrote.
  const block = (rule: Permission.Rule) =>
    rule.origin?.document === undefined
      ? undefined
      : `${rule.origin.source}\0${rule.origin.scope ?? ""}\0${rule.origin.document}`
  // The legacy list of a document that `rule` is in; nothing for a native rule or one that no document wrote.
  const segment = (rule: Permission.Rule) => (rule.origin?.syntax === "native" ? undefined : block(rule))
  return {
    heads,
    segment,
    /** Whether `rule` can still speak if it matches. */
    may: (rule: Permission.Rule) => {
      if (rule.origin?.document === undefined) return heads.length === 0
      const key = segment(rule)
      return key === undefined || !spoken.has(key)
    },
    /** `rule` matched, so its legacy list has spoken. */
    hear: (rule: Permission.Rule) => {
      const key = segment(rule)
      if (key !== undefined) spoken.add(key)
    },
    said: () => {
      const newest = heads.at(0)
      return (
        heads.find((rule) => rule.effect === "deny") ??
        heads.find((rule) => rule.effect === "ask" && block(rule) === block(newest!)) ??
        newest
      )
    },
  }
}

// A legacy rule's pattern against one subject. The `METHOD url` resource of a write is met only by a pattern that is `*`
// or that starts with a method and a space (`POST https://…`, `* https://…`): a pattern written for a host or a URL,
// however it starts, never allows a write, while a deny of the URL still blocks one through its URL resource.
function legacy(rule: Permission.Rule, subject: string, web: boolean, ignoreCase: boolean | undefined) {
  if (web && WRITE.test(subject) && rule.resource !== "*" && !METHOD.test(rule.resource)) return false
  return Wildcard.match(subject, rule.resource, ignoreCase)
}

// A URL has no space, so a web subject with one is the `METHOD url` resource of a write.
const WRITE = /^[A-Za-z][A-Za-z-]* /
const METHOD = /^(?:\*|[A-Za-z][A-Za-z-]*) /

// The URL of a `url` or `METHOD url` subject with its path written one way: every percent escape decoded, each run of
// `/` one `/`, the `;` parameters cut from each segment, and the path in lower case. Nothing for a subject that is no URL
// (a host alias), and nothing when it is already written so. A web resource is always an http(s) URL (`PermissionWeb`).
function normalizedUrl(subject: string) {
  const split = /^([A-Za-z][A-Za-z-]* )?(.*)$/s.exec(subject)!
  const text = split[2]!
  if (!URL.canParse(text)) return undefined
  const url = new URL(text)
  const path = url.pathname
    .replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) =>
      new TextDecoder().decode(Uint8Array.from(run.slice(1).split("%"), (hex) => parseInt(hex, 16))),
    )
    .split("/")
    .map((segment) => segment.split(";")[0])
    .join("/")
    .replace(/\/{2,}/g, "/")
    .toLowerCase()
  const spelled = `${split[1] ?? ""}${url.origin}${path}${url.search}`
  return spelled === subject ? undefined : spelled
}

// The resource and its own aliases form one combined subject: the last rule matching any of them decides, so a later
// allow written against one spelling still lifts an earlier broad deny, exactly as it does without aliases. A pattern
// is matched against every spelling alike, so one that starts with a wildcard (*.example.com) can also match text
// inside an alias, such as a query string that ends with it.
export function evaluate(
  action: string,
  resource: string,
  rules: Permission.Ruleset,
  aliases: ReadonlyArray<string> = [],
): Permission.Rule {
  return last(action, [resource, ...aliases], rules) ?? fallthrough(action)
}

// The ask that stands for "no rule said anything", told apart from a rule that asks by identity, since a rule can be
// written `* * ask` and look the same.
const fallthroughs = new WeakSet<Permission.Rule>()

function fallthrough(action: string): Permission.Rule {
  const rule: Permission.Rule = { action, resource: "*", effect: "ask" }
  fallthroughs.add(rule)
  return rule
}

/** Whether `rule`, as `evaluate` or `decide` returned it, is the default ask that no configured or saved rule matched. */
export function isFallthrough(rule: Permission.Rule) {
  return fallthroughs.has(rule)
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

/**
 * What a step leaves out (`hiddenBy`): with an action alone, whether the tool is denied as a whole; with a name too,
 * whether that one agent or skill of the action is denied. An MCP server's tool is asked with its server and tool
 * (`mcp`), which the native `mcp__server` rules name, and a tool with its own name and the session's shell (`facts`),
 * which a native `Write` or `PowerShell` rule names.
 */
export type Hidden = (
  action: string,
  name?: string,
  mcp?: Facts["mcp"],
  facts?: Pick<Facts, "tool" | "powershell">,
) => boolean

/**
 * What `lists` leave out, each list decided on its own so that no list shows what another denies (the floor). A list
 * denies a tool as a whole when one of its rules for the tool's action that speak (`speakers`), a deny with content
 * (`Bash rm *`) left aside, is a deny of `*`: a deny with content hides nothing and lifts nothing, so it never undoes an
 * earlier whole-tool deny, while a list that allows or asks about something of the tool after its own deny of `*`, in the
 * same ordered list, hides nothing. A list denies a name when it denies the name (`last`).
 */
export function hiddenBy(lists: ReadonlyArray<Permission.Ruleset>): Hidden {
  return (action, name, mcp, facts) =>
    lists.some((rules) => {
      if (name !== undefined) return last(action, [name], rules)?.effect === "deny"
      const heard = speakers()
      rules
        .toReversed()
        .filter((rule) => names(action, rule, { ...facts, mcp }) && !(rule.effect === "deny" && rule.resource !== "*"))
        .forEach((rule) => {
          if (!heard.may(rule)) return
          heard.hear(rule)
          heard.heads.push(rule)
        })
      return heard.heads.some((rule) => rule.effect === "deny")
    })
}

/**
 * What the lists of rules say together about a resource, or nothing when no rule of any list speaks to it. In each list
 * the last rule that matches one of the resource's `subjects` speaks for that list, and the lists combine (`pick`). A
 * place the resource leads to is decided by the lists together in the same way, and decides the resource when it is
 * stricter: `leads` holds, for each such place, every spelling it may be written in. A deny or an ask for such a place
 * applies to the resource, while an allow that matches only such a place never does, since it was written for the place
 * and not for the spelling that leads there. So an allow that one list holds for a link's spelling (a saved "Always" for
 * the folder the link is in) does not lift the question another list puts to the place the link leads to; an allow for
 * that place, in any list, does (classes 4, 8).
 */
export function verdict(
  action: string,
  subjects: ReadonlyArray<string>,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  lists: ReadonlyArray<Permission.Ruleset>,
  folders: Folders | undefined,
  facts?: Facts,
) {
  const decided = implied(
    action,
    subjects,
    lists,
    folders,
    pick(lists.map((rules) => last(action, subjects, rules, folders, facts))),
  )
  if (decided?.effect === "deny") return decided
  const led = strictest(action, leads, lists, folders, facts)
  if (led === undefined || decided === undefined) return led ?? decided
  if (led.effect === "deny" || decided.effect !== "ask") return led
  // Both ask: an ask that someone wrote for the place holds over the question nobody wrote for the spelling.
  return liftable(decided) && !liftable(led) ? led : decided
}

/**
 * The managed layer's verdict: each managed file's top-level rules (`rules`) and its rules for the agent (`agent`) speak
 * each for themselves, in either syntax, and a deny from any of them wins, then an ask, then an allow, whatever order
 * the files were read in (`managedLists`).
 */
export function managedVerdict(
  action: string,
  subjects: ReadonlyArray<string>,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  rules: Permission.Ruleset,
  folders: Folders | undefined,
  facts?: Facts,
  agent: Permission.Ruleset = [],
) {
  return verdict(action, subjects, leads, managedLists(rules, agent), folders, facts)
}

/**
 * The managed rules as the lists they are decided in: one for each managed file's top-level rules (`rules`) and another
 * for each file's rules for the agent (`agent`), as `groups` keeps a config document's agent entries apart from its own
 * list. Inside a list the file's legacy rules are one ordered list, in which the last that matches speaks, and each of
 * its native rules speaks for itself (`speakers`); the lists' answers together (`pick`) give deny, then ask, then allow.
 * So no later file's allow, no allow of the file's other syntax and no allow of the file for the agent undoes a deny or
 * an ask of the file or of another file, nor the other way round: a deny is a floor inside one file too (class 8). Rules
 * of no file (set by no managed file) are one list of each kind.
 */
export function managedLists(rules: Permission.Ruleset, agent: Permission.Ruleset = []) {
  return [rules, agent].flatMap((kind) => [...Map.groupBy(kind, (rule) => rule.origin?.document ?? "").values()])
}

// An Edit allow also allows a Read (D5): a Read that no list denies and no written ask holds is allowed when the lists
// together allow an edit of the same place and one of them does so by a native Edit rule. It comes after every Read deny
// and ask, so it lifts neither, and it is for the place only: what the place leads to is still decided by the Read rules
// for it (`strictest`). A legacy `edit` allow keeps meaning edits alone.
function implied(
  action: string,
  subjects: ReadonlyArray<string>,
  lists: ReadonlyArray<Permission.Ruleset>,
  folders: Folders | undefined,
  decided: Permission.Rule | undefined,
) {
  if (ToolNames.canonical(action) !== "Read") return decided
  if (decided !== undefined && !liftable(decided)) return decided
  const edits = lists.map((rules) => last("Edit", subjects, rules, folders))
  if (pick(edits)?.effect !== "allow") return decided
  return edits.find((rule) => rule?.effect === "allow" && rule.origin?.syntax === "native") ?? decided
}

// The strictest decision about one of the places a resource leads to, each place decided by every list together: a
// deny, else an ask that is not the default question, else the default question. Only a deny or an ask counts. The
// spelling of the resource itself is not among a lead's spellings: a rule that names only the link must not decide the
// place it leads to, which is why the Plan agent's allow for its folder is also written for the folder's real path
// (`PlanPlugin`).
function strictest(
  action: string,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  lists: ReadonlyArray<Permission.Ruleset>,
  folders: Folders | undefined,
  facts: Facts | undefined,
) {
  const found = leads.flatMap((subjects) => {
    const rule = pick(lists.map((rules) => last(action, subjects, rules, folders, facts)))
    return rule?.effect === "deny" || rule?.effect === "ask" ? [rule] : []
  })
  return found.find((rule) => rule.effect === "deny") ?? found.find((rule) => !Agent.isDefaultAsk(rule)) ?? found[0]
}

/**
 * The lists that `rules` holds, each decided on its own: one for every config document's top-level rules (their origin
 * names the document), and one for the rest, which an agent's own list holds (Orbit's built-in rules, the agent's
 * entries, and rules a plugin wrote with no origin). The order inside each list is kept.
 */
export function groups(rules: Permission.Ruleset): ReadonlyArray<Permission.Ruleset> {
  return [
    ...Map.groupBy(rules, (rule) =>
      rule.origin?.source === "config" ? `config\0${rule.origin.scope}\0${rule.origin.document ?? ""}` : "",
    ).values(),
  ]
}

/**
 * Whether an allow from another list lifts `rule`: only an ask that nobody wrote does. That is the fallthrough, the
 * default question for a place outside the project, an ask of the default posture, and an ask a mode puts on an agent.
 */
export function liftable(rule: Permission.Rule) {
  return (
    rule.effect === "ask" &&
    (isFallthrough(rule) || Agent.isDefaultAsk(rule) || Agent.isModeRule(rule) || Agent.isPostureRule(rule))
  )
}

/** What the lists decide about a resource (`verdict`), or the question nobody wrote when no rule of theirs speaks to it. */
export function decide(
  action: string,
  subjects: ReadonlyArray<string>,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  lists: ReadonlyArray<Permission.Ruleset>,
  folders?: Folders,
  facts?: Facts,
) {
  return verdict(action, subjects, leads, lists, folders, facts) ?? fallthrough(action)
}

// What each list's rule gives together, so that nothing one list says lifts a deny or an ask that another list wrote: a
// deny from any list denies, else an ask that someone wrote asks, else an allow allows, else the question nobody wrote is
// asked. Nothing when no list has a rule.
function pick(rules: ReadonlyArray<Permission.Rule | undefined>) {
  const found = rules.filter((rule) => rule !== undefined)
  return (
    found.find((rule) => rule.effect === "deny") ??
    found.find((rule) => rule.effect === "ask" && !liftable(rule)) ??
    found.find((rule) => rule.effect === "allow") ??
    found.find((rule) => rule.effect === "ask")
  )
}
