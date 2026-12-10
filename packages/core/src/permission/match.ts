export * as PermissionMatch from "./match.js"

import { Permission } from "@orbit/schema/permission"
import { Agent } from "../agent.js"
import { ToolNames } from "../tool/names.js"
import { Wildcard } from "../util/wildcard.js"
import { PathRules } from "./rules.js"

/** The folders of the Location a request is decided in, which a native path rule's anchors stand for. */
export type Folders = PathRules.Folders

/**
 * The families whose rules written in the native syntax are path rules (`PathRules`), by the canonical name of the
 * family's tool. A rule in the legacy syntax, and a native rule of a family not listed, is matched as a wildcard.
 */
const families = new Set(["Read", "Edit"])

// The actions whose resource is a path. A legacy rule for one ignores case on every platform, as a native path rule does.
const paths = new Set(["Read", "Edit", "external_directory"])

// A rule names an action the way it was written: `edit` and `Edit` are one action, as `shell` and `Bash` are, so a rule
// written before the tools took their current names still decides. Only the spellings of one tool are equal, never two tools.
export function actionMatches(action: string, pattern: string) {
  return ToolNames.spellings(action).some((spelling) => Wildcard.match(spelling, pattern))
}

/** The last rule of `rules` for `action` that matches any of `subjects`, which are the spellings of one resource. */
export function last(action: string, subjects: ReadonlyArray<string>, rules: Permission.Ruleset, folders?: Folders) {
  // The list is read once for its native path rules, whose `!` rules can take back what an earlier one matched.
  const native = PathRules.list(rules, folders)
  const ignoreCase = paths.has(ToolNames.canonical(action)) || undefined
  const matched = (rule: Permission.Rule, index: number) => {
    if (!actionMatches(action, rule.action)) return false
    if (rule.origin?.syntax === "native" && families.has(ToolNames.canonical(rule.action)))
      return subjects.some((subject) => native(index, subject))
    return subjects.some((subject) => Wildcard.match(subject, rule.resource, ignoreCase))
  }
  // A native deny or ask whose pattern is over the budget is never run: it matches every subject as an ask, and a deny
  // that the rules before it end in still holds over it (`PathRules.over`, class 7).
  let asked: Permission.Rule | undefined
  for (let index = rules.length - 1; index >= 0; index--) {
    const rule = rules[index]!
    if (!matched(rule, index)) continue
    if (!families.has(ToolNames.canonical(rule.action)) || !PathRules.over(rule))
      return asked === undefined || rule.effect === "deny" ? rule : asked
    asked ??= PathRules.asked(rule)
  }
  return asked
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
 * whether that one agent or skill of the action is denied.
 */
export type Hidden = (action: string, name?: string) => boolean

/**
 * What `lists` leave out, each list decided on its own so that no list shows what another denies (the floor). A list
 * denies a tool as a whole when its last rule for the tool's action is a deny of `*`, so a deny with content (`Bash rm *`)
 * hides nothing, and neither does a list that allows something of the tool after its own deny of `*`. A list denies a name
 * when its last rule that matches the name is a deny.
 */
export function hiddenBy(lists: ReadonlyArray<Permission.Ruleset>): Hidden {
  return (action, name) =>
    lists.some((rules) => {
      if (name !== undefined) return last(action, [name], rules)?.effect === "deny"
      const rule = rules.findLast((rule) => actionMatches(action, rule.action))
      return rule?.effect === "deny" && rule.resource === "*"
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
) {
  const decided = implied(
    action,
    subjects,
    lists,
    folders,
    pick(lists.map((rules) => last(action, subjects, rules, folders))),
  )
  if (decided?.effect === "deny") return decided
  const led = strictest(action, leads, lists, folders)
  if (led === undefined || decided === undefined) return led ?? decided
  if (led.effect === "deny" || decided.effect !== "ask") return led
  // Both ask: an ask that someone wrote for the place holds over the question nobody wrote for the spelling.
  return liftable(decided) && !liftable(led) ? led : decided
}

/** The managed layer's verdict, which is last-match over the managed rules, one list. */
export function managedVerdict(
  action: string,
  subjects: ReadonlyArray<string>,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  rules: Permission.Ruleset,
  folders: Folders | undefined,
) {
  return verdict(action, subjects, leads, [rules], folders)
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
) {
  const found = leads.flatMap((subjects) => {
    const rule = pick(lists.map((rules) => last(action, subjects, rules, folders)))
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
) {
  return verdict(action, subjects, leads, lists, folders) ?? fallthrough(action)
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
