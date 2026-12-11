export * as ConfigPermissionLists from "./permission-lists.js"

import { isRecord } from "@orbit/ai/utils/record"
import type { Permission } from "@orbit/schema/permission"
import { PermissionRule } from "@orbit/schema/permission-rule"
import { plain, plainPath } from "@orbit/util/plain"
import { PermissionNative } from "../permission/native.js"

/** A problem with one entry, in the shape `ConfigNormalize` reports. */
export interface Diagnostic {
  readonly kind: "conflict" | "invalid" | "unsupported"
  readonly path: readonly string[]
  readonly message: string
  /**
   * The tool a kept rule names when no built-in tool, Orbit action or MCP form has that name (`PermissionRule.known`).
   * A plugin or an MCP server may still register a tool of that name, so the report waits until the tools are known
   * (`Config.Interface.reportNames`) and stands only when no registered tool has the name either.
   */
  readonly tool?: string
}

// Keys another product writes beside its lists, which Orbit reads under its own names.
const renamed: Readonly<Record<string, string>> = {
  defaultMode: "permission_mode",
  additionalDirectories: "additional_directories",
  disableBypassPermissionsMode: "managed.disable_bypass_permissions",
}

/** Whether `value` is the native object of lists, which a `permissions` key may hold in place of the legacy array. */
export const isLists = (value: unknown): value is Record<string, unknown> => isRecord(value)

/**
 * The rules of a `permissions` object of `allow`, `ask` and `deny` lists of rule strings, in the native syntax. Each entry
 * is checked on its own: one that is not a string, does not parse or has a problem (`PermissionNative.problems`) is
 * reported once at its own path, with its value written out, and costs only itself; a list that is not an array is
 * reported at its key, and the other lists still load. A key in a report's path is written out as `plainPath` writes it.
 * The survivors come out as `PermissionRule.toRuleset` orders them, with an origin of `source` that the loader replaces
 * with the document's own, keeping `syntax: "native"`.
 */
export function rules(
  lists: Record<string, unknown>,
  path: readonly string[],
  diagnostics: Diagnostic[],
): Permission.Rule[] {
  const kept = Object.fromEntries(
    Object.entries(lists).flatMap(([key, list]) => {
      // A key is the document's own text and reaches the report's path, so one this module does not take is written out
      // (class 9), and a key with a space at its end is not shown as the list it resembles.
      const at = [...path, plainPath(key)]
      const effect = PermissionRule.effects.find((item) => item === key)
      if (effect === undefined) {
        const orbit = renamed[key]
        diagnostics.push({
          kind: "unsupported",
          path: at,
          message:
            orbit === undefined
              ? "ignored a key that is not an allow, ask or deny list"
              : `ignored ${key}, which Orbit does not read here; its setting is ${orbit}`,
        })
        return []
      }
      if (!Array.isArray(list)) {
        diagnostics.push({ kind: "invalid", path: at, message: `ignored the ${key} list, which is not a list: ${shown(list)}` })
        return []
      }
      return [[effect, list.flatMap((entry, index) => checked(entry, effect, [...at, String(index)], diagnostics))]]
    }),
  )
  return [...PermissionRule.toRuleset(kept, { source: "config" })]
}

// One entry of a list, kept when it applies. A path pattern over the budget applies with its report (`PermissionNative.applies`).
function checked(entry: unknown, effect: Permission.Effect, at: string[], diagnostics: Diagnostic[]) {
  if (typeof entry !== "string") {
    diagnostics.push({ kind: "invalid", path: at, message: `ignored a rule that is not a string: ${shown(entry)}` })
    return []
  }
  const problems = PermissionNative.problems(entry, effect)
  const applies = PermissionNative.applies(problems)
  if (problems.length > 0)
    diagnostics.push({
      kind: applies ? "unsupported" : "invalid",
      path: at,
      message: `${applies ? "kept" : "ignored"} the rule ${shown(entry)}: ${problems.map((problem) => problem.message).join("; ")}`,
    })
  if (!applies) return []
  // A rule that parses names its tool; one whose name Orbit does not know is reported once the tools are known.
  const tool = (PermissionRule.parse(entry) as PermissionRule.Parsed).tool
  if (!PermissionRule.known(tool))
    diagnostics.push({
      kind: "unsupported",
      path: at,
      message: `the rule ${shown(entry)} names ${shown(tool)}, which no tool or action has, so it decides nothing`,
      tool,
    })
  return [entry]
}

// A value from a document as a report shows it: on one line, with the characters that act on a terminal written out.
function shown(value: unknown) {
  return plain(typeof value === "string" ? value : JSON.stringify(value))
}
