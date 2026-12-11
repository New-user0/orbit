export * as ConfigPermissionExpand from "./expand-permissions.js"

import path from "path"
import type { FileAccess } from "../file-access.js"
import type { Permission } from "../permission.js"
import type { ReadTool } from "../tool/plugin/read.js"
import type { EditTool } from "../tool/plugin/edit.js"
import { ToolNames } from "../tool/names.js"
import { Wildcard } from "../util/wildcard.js"

type PathAction = FileAccess.ExternalDirectoryAuthorization["action"] | typeof ReadTool.name | typeof EditTool.name
const pathActions = ["external_directory", "Read", "Edit"] as const satisfies readonly PathAction[]

/** Config and managed rules share this, so `~` and `$HOME` mean the same folder in both. */
export function expandPermissions(rules: Permission.Ruleset, home: string): Permission.Ruleset {
  // Expand only resources tools resolve as filesystem paths. Bash resources are raw shell text:
  // rewriting `$HOME/private/**` would miss `$HOME/private/key`, and safe expansion needs shell-aware parsing.
  return rules.flatMap((rule) => {
    // A native path rule reads `~/` as its own anchor (`PathRules`), and a native rule names one tool exactly.
    if (rule.origin?.syntax === "native" || !matchesPathAction(rule)) return [rule]
    const expanded = { ...rule, resource: expandHome(rule.resource, home) }
    if (isPathAction(rule.action)) return [expanded]
    // A pattern such as `*`, `Read*` or (for a deny or an ask) `READ` also names Bash, whose text stays as written. Keep
    // the rule as written (it still decides Bash text such as `~/.ssh/run.sh`) and add one expanded copy for each path
    // action the pattern names, so the copy never decides Bash or any other tool.
    if (expanded.resource === rule.resource) return [rule]
    return [rule, ...pathActions.filter((item) => names(item, rule)).map((item) => ({ ...expanded, action: item }))]
  })
}

function isPathAction(action: string) {
  return pathActions.some((item) => item === ToolNames.canonical(action))
}

// The same test the evaluator applies (`PermissionMatch.names`), without importing it back into the config: an allow
// names an action with its case, and a deny or an ask also with its case ignored.
function matchesPathAction(rule: Permission.Rule) {
  return pathActions.some((item) => names(item, rule))
}

function names(action: string, rule: Permission.Rule) {
  return ToolNames.spellings(action).some(
    (spelling) =>
      Wildcard.match(spelling, rule.action, false) ||
      (rule.effect !== "allow" && Wildcard.match(spelling, rule.action, true)),
  )
}

function expandHome(resource: string, home: string) {
  if (resource === "~" || resource === "$HOME") return home
  // `~\` is home only on Windows, exactly where FSUtil.resolveFrom (which the tools resolve paths with) reads it so.
  const relative =
    resource.startsWith("~/") || (process.platform === "win32" && resource.startsWith("~\\"))
      ? resource.slice(2)
      : resource.startsWith("$HOME/") || resource.startsWith("$HOME\\")
        ? resource.slice(6)
        : undefined
  if (relative !== undefined) return (path.posix.isAbsolute(home) ? path.posix : path.win32).join(home, relative)
  return resource
}
