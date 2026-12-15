export * as PermissionRule from "./permission-rule.js"

import type { Permission } from "./permission.js"
import { ToolNames } from "./tool-names.js"

/**
 * The native rule syntax: `Tool` or `Tool(content)`. The content runs from the first `(` that is not escaped to the last
 * `)`, which ends the rule; inside it `\(`, `\)` and `\\` stand for a parenthesis and a backslash, and every other
 * character is kept as written. `Tool()` and `Tool(*)` name the whole tool. An old Orbit tool name (`read`, `shell`) is
 * read as the current one, and so is a name the reference gave a tool before it renamed it (`Task` is `Agent`). These
 * are pure functions: the families that match a rule, and those that check one beyond its text (path patterns, domain
 * patterns), live in core.
 */

/** One rule: the tool it names and, unless it names the whole tool, its content with the escapes taken out. */
export interface Parsed {
  readonly tool: string
  readonly content?: string
}

/** A rule string that is not a rule, with why. */
export interface Invalid {
  readonly invalid: string
  readonly reason: string
}

/** Something wrong with a rule that parses. */
export interface Problem {
  readonly kind: string
  readonly message: string
}

/** A check that a family of rules adds for its own content, keyed in `validate` by the tool name. */
export type Family = (rule: Parsed) => ReadonlyArray<Problem>

export interface Lists {
  readonly allow?: ReadonlyArray<string>
  readonly ask?: ReadonlyArray<string>
  readonly deny?: ReadonlyArray<string>
}

/** The lists in the order `toRuleset` emits them, so that the last rule of a list that matches gives deny, then ask, then allow. */
export const effects = ["allow", "ask", "deny"] as const

// The names a plugin or an MCP bridge may give a tool. A native rule names a tool with these characters alone.
const NAME = /^[A-Za-z0-9_-]+$/
const MCP = "mcp__"

// The current names of Orbit's built-in tools, which a rule must spell with their case.
const builtins = [...new Set<string>([...Object.values(ToolNames.tools), ToolNames.powershell])]

/** The names the reference gave tools before it renamed them, each to the tool's current name. */
export const renamed: Readonly<Record<string, string>> = {
  Task: ToolNames.tools.subagent,
  KillShell: ToolNames.tools.shell_stop,
  AgentOutputTool: ToolNames.tools.shell_output,
  BashOutputTool: ToolNames.tools.shell_output,
}

// Orbit's actions that are no tool's name: the question about a place outside the project.
const actions = new Set(["external_directory"])

/**
 * Whether the tool name of a parsed rule names something Orbit knows without its tool registry: a built-in tool (an old
 * name is read as the current one by `parse`), Orbit's own action, or an MCP server or tool in the `mcp__` form. Any
 * other name may still be a tool that a plugin or an MCP server registers, which only the registry can tell
 * (`ConfigPermissionLists`).
 */
export function known(tool: string) {
  return tool.startsWith(MCP) || builtins.includes(tool) || actions.has(tool)
}

// The tools that ask under the Edit action. A rule with no content names one of them, while the files any of them writes
// are named by an Edit rule alone, as the reference matches them.
const writers = new Set<string>([ToolNames.tools.write, ToolNames.tools.patch, ToolNames.tools.notebook_edit])

export function parse(text: string): Parsed | Invalid {
  const escaped = escapes(text)
  const open = unescapedIndex(text, escaped, "(")
  if (open === -1) {
    if (unescapedIndex(text, escaped, ")") !== -1) return { invalid: text, reason: "a `)` that no `(` opens" }
    return { tool: current(text) }
  }
  const last = text.length - 1
  if (text[last] !== ")" || escaped.has(last)) return { invalid: text, reason: "the `(` is never closed by a `)` at the end" }
  const tool = text.slice(0, open)
  if (tool === "") return { invalid: text, reason: "a rule starts with the name of a tool" }
  // A `)` inside the content that closes nothing means the rule ended before it seemed to (`Bash(ls))`). An unescaped `(`
  // there is content, as is everything up to the last `)`.
  const closes = Array.from(text.slice(open + 1, last)).reduce((depth, char, index) => {
    if (depth < 0 || escaped.has(open + 1 + index)) return depth
    return char === "(" ? depth + 1 : char === ")" ? depth - 1 : depth
  }, 0)
  if (closes < 0) return { invalid: text, reason: "a `)` inside the content closes nothing" }
  const content = unescape(text.slice(open + 1, last))
  const name = current(tool)
  return content === "" || content === "*" ? { tool: name } : { tool: name, content }
}

/** The canonical string of a rule: the whole tool as its bare name, and the content with the escapes it needs. */
export function format(rule: Parsed): string {
  if (rule.content === undefined || rule.content === "" || rule.content === "*") return rule.tool
  const chars = Array.from(rule.content)
  const content = chars
    .map((char, index) => {
      if (char === "(" || char === ")") return `\\${char}`
      // A backslash before a star is the shell family's literal star and is kept as it is; any other is doubled, so the
      // parser does not take it for an escape of what follows it, the closing `)` included.
      if (char === "\\") return chars[index + 1] === "*" ? "\\" : "\\\\"
      return char
    })
    .join("")
  return `${rule.tool}(${content})`
}

/**
 * The rule strings of one line, split on commas and whitespace outside parentheses. Parentheses are counted, so a `)`
 * inside the content does not end a rule early, and `\(`, `\)` and `\\` are taken as escapes.
 */
export function parseList(text: string): ReadonlyArray<string> {
  const found: string[] = []
  const state = { current: "", depth: 0, skip: false }
  Array.from(text).forEach((char, index, chars) => {
    if (state.skip) {
      state.skip = false
      state.current += char
      return
    }
    if (char === "\\" && index + 1 < chars.length) {
      state.skip = true
      state.current += char
      return
    }
    if (char === "(") state.depth++
    if (char === ")" && state.depth > 0) state.depth--
    if (state.depth === 0 && (char === "," || /\s/.test(char))) {
      if (state.current !== "") found.push(state.current)
      state.current = ""
      return
    }
    state.current += char
  })
  if (state.current !== "") found.push(state.current)
  return found
}

/**
 * What is wrong with one rule string: none for a rule that applies. `families` adds the checks of the families that
 * read their content further, keyed by the tool name (core registers the path and domain checks).
 */
export function validate(text: string, families: Readonly<Record<string, Family>> = {}): ReadonlyArray<Problem> {
  if (text.trim() === "") return [{ kind: "empty", message: "the rule is empty" }]
  const parsed = parse(text)
  if ("invalid" in parsed) return [{ kind: "syntax", message: parsed.reason }]
  const tool = parsed.tool
  if (tool.startsWith(MCP)) return mcp(tool, text)
  if (!NAME.test(tool))
    return [{ kind: "name", message: "a tool name holds only letters, digits, `_` and `-`" }]
  const meant = builtins.find((name) => name !== tool && name.toLowerCase() === tool.toLowerCase())
  if (meant !== undefined)
    return [{ kind: "case", message: `tool names are matched with their case; did you mean ${meant}?` }]
  if (unescapedIndex(text, escapes(text), "(") === text.length - 2)
    return [{ kind: "empty-content", message: `empty parentheses name nothing; write ${tool} for the whole tool` }]
  return [...content(parsed), ...(families[tool]?.(parsed) ?? [])]
}

/**
 * The rules of an `{ allow, ask, deny }` object, each with `origin` and `syntax: "native"`: its allows, then its asks,
 * then its denies, so that the last rule of the list that matches gives deny, then ask, then allow. A rule that does not
 * parse or has a problem is left out; the config doors report it before they get here.
 */
export function toRuleset(lists: Lists, origin: Permission.Origin): ReadonlyArray<Permission.Rule> {
  return effects.flatMap((effect) =>
    (lists[effect] ?? []).flatMap((text) => {
      const parsed = parse(text)
      if ("invalid" in parsed || validate(text).length > 0) return []
      return [{ action: parsed.tool, resource: parsed.content ?? "*", effect, origin: { ...origin, syntax: "native" as const } }]
    }),
  )
}

/** The server and tool an `mcp__server`, `mcp__server__*` or `mcp__server__tool` rule names; no tool for the whole server. */
export function mcpName(tool: string): { readonly server: string; readonly tool?: string } | undefined {
  if (!tool.startsWith(MCP)) return undefined
  const [server = "", ...rest] = tool.slice(MCP.length).split("__")
  const named = rest.join("__")
  return rest.length === 0 || named === "*" ? { server } : { server, tool: named }
}

function mcp(tool: string, text: string): ReadonlyArray<Problem> {
  const name = mcpName(tool)
  if (text.includes("(")) return [{ kind: "mcp-content", message: "an MCP rule names a server or a tool and takes no content" }]
  if (name === undefined || !NAME.test(name.server) || (name.tool !== undefined && !NAME.test(name.tool)))
    return [{ kind: "name", message: "an MCP rule is mcp__<server>, mcp__<server>__* or mcp__<server>__<tool>" }]
  return []
}

// The current name of a tool written by an old name, Orbit's or the reference's.
function current(name: string) {
  return Object.hasOwn(renamed, name) ? renamed[name]! : ToolNames.canonical(name)
}

// The checks of the families whose content the schema can read on its own.
function content(rule: Parsed): ReadonlyArray<Problem> {
  const text = rule.content
  if (text === undefined) return []
  if (writers.has(rule.tool))
    return [
      {
        kind: "writer",
        message: `${rule.tool} takes no content: write ${rule.tool} for the whole tool, or an Edit rule for the files it writes`,
      },
    ]
  if (rule.tool === ToolNames.tools.shell || rule.tool === ToolNames.powershell) {
    const at = text.indexOf(":*")
    if (at === -1) return []
    if (at !== text.length - 2) return [{ kind: "prefix", message: "`:*` belongs at the end of a command rule" }]
    if (at === 0) return [{ kind: "prefix", message: "`:*` follows the start of a command, which is missing" }]
    return []
  }
  if (rule.tool === ToolNames.tools.webfetch) return domain(text)
  if (rule.tool === ToolNames.tools.websearch && text.includes("*"))
    return [{ kind: "wildcard", message: "a WebSearch rule names one exact query and takes no wildcard" }]
  return []
}

function domain(text: string): ReadonlyArray<Problem> {
  // A URL (`https://…`) and a host with a path both hold a `/`, which no host does.
  if (text.includes("/"))
    return [{ kind: "url", message: "a WebFetch rule names a host as domain:<host>, not a URL" }]
  if (!text.startsWith("domain:")) return [{ kind: "domain", message: "a WebFetch rule is written domain:<host>" }]
  const host = text.slice("domain:".length)
  const name = host.startsWith("*.") ? host.slice(2) : host
  if (name === "") return [{ kind: "domain", message: "domain: names no host" }]
  if (name.includes("*")) return [{ kind: "domain", message: "a wildcard in domain: is allowed only as a leading *." }]
  if (/\s/.test(name) || (name.includes(":") && !/^\[[0-9A-Fa-f:.]+\]$/.test(name)))
    return [{ kind: "domain", message: "domain: names a host, with no scheme, port or space" }]
  return []
}

// The indexes of the characters that an escape takes as written: the character after each `\`. Only `(`, `)` and `\` are
// looked up in it, so a `\` before any other character changes nothing. The backslash itself is dropped by `unescape`.
function escapes(text: string) {
  const found = new Set<number>()
  for (let index = 0; index < text.length - 1; index++) {
    if (text[index] !== "\\") continue
    found.add(index + 1)
    index++
  }
  return found
}

function unescapedIndex(text: string, escaped: ReadonlySet<number>, char: string) {
  for (let index = 0; index < text.length; index++) if (text[index] === char && !escaped.has(index)) return index
  return -1
}

function unescape(text: string) {
  return text.replace(/\\([()\\])/g, "$1")
}
