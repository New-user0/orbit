export * as PermissionNative from "./native.js"

import type { Permission } from "@orbit/schema/permission"
import { PermissionRule } from "@orbit/schema/permission-rule"
import { ManagedNetwork } from "../managed-network.js"
import { ToolNames } from "../tool/names.js"
import { PathRules } from "./rules.js"

// The families of rules written in the native syntax, `Tool(content)` (permissions-17). A native rule names its tool
// exactly, case included, and each family reads the content its own way:
// - `mcp__server`, `mcp__server__*` and `mcp__server__tool` name an MCP server's tools by the server and the tool the
//   request carries (`Facts.mcp`), never by the joined `<server>_<tool>` action, which two servers can share;
// - `Bash` and `PowerShell` take the text of one command: exact, `prefix:*`, or a pattern where `*` is any text, `\*` a
//   star and `\\` a backslash, whose single trailing ` *` may also match nothing. Case counts for bash and is ignored for
//   a command that runs in PowerShell, which a `PowerShell` rule alone names;
// - `WebFetch` takes `domain:<host>` or `domain:*.<domain>`, the grammar of `ManagedNetwork.pattern`, matched against
//   the host of the URL resource, never against the `METHOD url` resource of a write;
// - `Skill` takes a skill's name or `name:*`, a leading `/` ignored;
// - `Read` and `Edit` are path rules (`PathRules`), matched by `PermissionMatch`;
// - every other tool, `WebSearch` and `Agent` among them, takes its resource text exactly.
// A rule with no content names the whole tool. A rule names a tool that asks under another tool's action (Write, Patch and
// NotebookEdit under Edit, Workflow under Agent) by the tool's own name too (`Facts.tool`), beside every rule of the action.

/** What a request says beyond its action and resources that a native rule may name. */
export interface Facts {
  /** The MCP server and tool of the call, each cleaned as the action's parts are (`McpTool.name`). */
  readonly mcp?: { readonly server: string; readonly tool: string }
  /** The command runs in PowerShell. */
  readonly powershell?: boolean
  /** The tool whose own question this is, by its registry name, when it asks under another action (Write as Edit). */
  readonly tool?: string
  /** The call of `tool` was asked about as a whole before it ran (`Permission.assertTool`). */
  readonly asked?: boolean
}

/** The families whose rules are path rules, by tool name. */
export const paths = new Set(["Read", "Edit"])

/** Whether the native `rule` names the tool of a request of `action`. */
export function names(rule: Permission.Rule, action: string, facts?: Facts) {
  const mcp = PermissionRule.mcpName(rule.action)
  if (mcp !== undefined)
    return (
      facts?.mcp !== undefined && mcp.server === facts.mcp.server && (mcp.tool === undefined || mcp.tool === facts.mcp.tool)
    )
  if (facts?.tool !== undefined && rule.action === ToolNames.canonical(facts.tool)) return true
  const tool = ToolNames.canonical(action)
  if (rule.action === ToolNames.powershell) return tool === ToolNames.tools.shell && facts?.powershell === true
  return rule.action === tool
}

/**
 * Whether the content of the native `rule` matches `subject`, for a family that is not a path family. A rule of the whole
 * tool (`*`) is decided before it gets here (`PermissionMatch.last`).
 */
export function content(rule: Permission.Rule, subject: string, facts?: Facts) {
  if (rule.action === ToolNames.tools.shell || rule.action === ToolNames.powershell)
    return command(rule.resource, subject, rule.action === ToolNames.powershell || facts?.powershell === true)
  if (rule.action === ToolNames.tools.webfetch) return domain(rule.resource, subject)
  if (rule.action === ToolNames.tools.skill) return skill(rule.resource, subject)
  return subject === rule.resource
}

/**
 * The problems of one rule string, the families' own checks included: a path pattern's lint and a domain's grammar.
 * `effect` names the list the rule is in, which a path pattern over the budget says what it does instead by.
 */
export function problems(text: string, effect: Permission.Effect) {
  return PermissionRule.validate(text, {
    Read: (rule) => lint(rule, effect),
    Edit: (rule) => lint(rule, effect),
    WebFetch: (rule) =>
      rule.content === undefined || ManagedNetwork.pattern(rule.content.slice("domain:".length)) !== undefined
        ? []
        : [{ kind: "domain", message: "domain: names no host that a request can have" }],
  })
}

/**
 * Whether a rule with `found` problems still applies. A path pattern over the budget does, as `PathRules.over` says
 * (it never widens what its list allows); every other problem leaves the rule out.
 */
export const applies = (found: ReadonlyArray<PermissionRule.Problem>) => found.every((problem) => problem.kind === "budget")

function lint(rule: PermissionRule.Parsed, effect: Permission.Effect) {
  return PathRules.lint({
    action: rule.tool,
    resource: rule.content ?? "*",
    effect,
    origin: { source: "config", syntax: "native" },
  })
}

// A command rule. The text of the pattern is split at each `*` that is not escaped into the literal parts between them,
// which are fitted to the command from the left without backtracking: each part has a fixed length, so the first place
// it fits after the part before it is the best one.
function command(pattern: string, text: string, ignoreCase: boolean) {
  const fold = (value: string) => (ignoreCase ? value.toLowerCase() : value)
  const subject = fold(text)
  if (pattern.endsWith(":*")) {
    const prefix = fold(pattern.slice(0, -2))
    return subject === prefix || subject.startsWith(`${prefix} `)
  }
  const parts = literals(pattern).map(fold)
  if (parts.length === 1) return subject === parts[0]
  // A single trailing ` *` also matches the command without it: `ls *` matches `ls`.
  if (parts.length === 2 && parts[1] === "" && parts[0]!.endsWith(" ") && subject === parts[0]!.slice(0, -1)) return true
  const first = parts[0]!
  const last = parts.at(-1)!
  if (!subject.startsWith(first)) return false
  const end = parts.slice(1, -1).reduce((index, part) => {
    if (index === -1) return -1
    const found = subject.indexOf(part, index)
    return found === -1 ? -1 : found + part.length
  }, first.length)
  return end !== -1 && subject.length - last.length >= end && subject.endsWith(last)
}

// The literal parts of a command pattern between its unescaped stars: `\*` is a star and `\\` a backslash.
function literals(pattern: string) {
  const parts = [""]
  const chars = Array.from(pattern)
  const state = { skip: false }
  chars.forEach((char, index) => {
    if (state.skip) {
      state.skip = false
      return
    }
    const next = chars[index + 1]
    if (char === "\\" && (next === "*" || next === "\\")) {
      parts[parts.length - 1] += next
      state.skip = true
      return
    }
    if (char === "*") {
      parts.push("")
      return
    }
    parts[parts.length - 1] += char
  })
  return parts
}

// A `domain:` rule against the host of a URL resource. The `METHOD url` resource of a write does not parse as a URL, so
// a domain rule never decides it: no host rule allows a write. A pattern that is no domain (a rule a document wrote in
// the array form with the native syntax claimed) matches nothing.
function domain(pattern: string, subject: string) {
  const host = pattern.startsWith("domain:") ? ManagedNetwork.pattern(pattern.slice("domain:".length)) : undefined
  if (host === undefined || !URL.canParse(subject)) return false
  return ManagedNetwork.matches([host], new URL(subject).hostname)
}

function skill(pattern: string, subject: string) {
  const name = pattern.replace(/^\//, "")
  if (name.endsWith(":*")) return subject.startsWith(name.slice(0, -2))
  return subject === name
}
