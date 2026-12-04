export * as PermissionMatch from "./match.js"

import { Permission } from "@orbit/schema/permission"
import { Agent } from "../agent.js"
import { ToolNames } from "../tool/names.js"
import { Wildcard } from "../util/wildcard.js"

type Matcher = (subject: string, pattern: string) => boolean

/**
 * How a rule written in the native syntax matches a resource, by the family of its action (keyed by the canonical name
 * of the family's tool). A rule in the legacy syntax, and a native rule of a family not listed, is matched as a wildcard.
 * No loader writes a native rule yet, so no family is listed.
 */
const families = new Map<string, Matcher>()

const matcher = (rule: Permission.Rule) =>
  (rule.origin?.syntax === "native" ? families.get(ToolNames.canonical(rule.action)) : undefined) ?? Wildcard.match

// A rule names an action the way it was written: `edit` and `Edit` are one action, as `shell` and `Bash` are, so a rule
// written before the tools took their current names still decides. Only the spellings of one tool are equal, never two tools.
export function actionMatches(action: string, pattern: string) {
  return ToolNames.spellings(action).some((spelling) => Wildcard.match(spelling, pattern))
}

/** The last rule of `rules` for `action` that matches any of `subjects`, which are the spellings of one resource. */
export function last(action: string, subjects: ReadonlyArray<string>, rules: Permission.Ruleset) {
  return rules.findLast(
    (rule) => actionMatches(action, rule.action) && subjects.some((subject) => matcher(rule)(subject, rule.resource)),
  )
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

/** Whether `rule`, as `evaluate` or `combine` returned it, is the default ask that no configured or saved rule matched. */
export function isFallthrough(rule: Permission.Rule) {
  return fallthroughs.has(rule)
}

export function merge(...rulesets: Permission.Ruleset[]): Permission.Ruleset {
  return rulesets.flat()
}

/**
 * What one list of rules says about a resource, or nothing when no rule of the list speaks to it. The last rule that
 * matches one of the resource's `subjects` decides, unless a place it leads to is decided more strictly: `leads` holds,
 * for each such place, every spelling it may be written in. A deny or an ask that matches such a place applies to the
 * resource, while an allow that matches only such a place never does, since it was written for the place and not for
 * the spelling that leads there.
 */
export function verdict(
  action: string,
  subjects: ReadonlyArray<string>,
  leads: ReadonlyArray<ReadonlyArray<string>>,
  rules: Permission.Ruleset,
) {
  const decided = last(action, subjects, rules)
  if (decided?.effect === "deny") return decided
  const led = strictest(action, leads, rules)
  if (led === undefined || decided === undefined) return led ?? decided
  if (led.effect === "deny" || decided.effect !== "ask") return led
  // Both ask: an ask that someone wrote for the place holds over the question nobody wrote for the spelling.
  return liftable(decided) && !liftable(led) ? led : decided
}

/** The managed layer's verdict, which is last-match over the managed rules as every list's is. */
export const managedVerdict = verdict

// The strictest rule that decides one of the places a resource leads to: a deny, else an ask that is not the default
// question, else the default question. Only a deny or an ask counts. The spelling of the resource itself is not among a
// lead's spellings: a rule that names only the link must not decide the place it leads to, which is why the Plan agent's
// allow for its folder is also written for the folder's real path (`PlanPlugin`).
function strictest(action: string, leads: ReadonlyArray<ReadonlyArray<string>>, rules: Permission.Ruleset) {
  const found = leads.flatMap((subjects) => {
    const rule = last(action, subjects, rules)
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

/**
 * The verdicts of every list combined, so that nothing one list says lifts a deny or an ask that another list wrote: a
 * deny from any list denies, else an ask that someone wrote asks, else an allow allows, else the question nobody wrote
 * is asked.
 */
export function combine(action: string, verdicts: ReadonlyArray<Permission.Rule | undefined>) {
  const found = verdicts.filter((rule) => rule !== undefined)
  return (
    found.find((rule) => rule.effect === "deny") ??
    found.find((rule) => rule.effect === "ask" && !liftable(rule)) ??
    found.find((rule) => rule.effect === "allow") ??
    found.find((rule) => rule.effect === "ask") ??
    fallthrough(action)
  )
}
