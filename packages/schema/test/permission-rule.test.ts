import { describe, expect, test } from "bun:test"
import type { Permission } from "../src/permission.js"

// permissions-17 tests 1 to 3 (§2.1, §5): the native rule string, `Tool` or `Tool(content)`, as `PermissionRule` parses,
// formats, splits and checks it. These are the pure functions of `@orbit/schema/permission-rule`; the config doors and the
// runner that use them are pinned in core (`config/permission-lists.test.ts`, `permission/native.test.ts`).

/** `PermissionRule` (`packages/schema/src/permission-rule.ts`, permissions-17 §2.1) as these tests call it. */
interface PermissionRule {
  /** The tool and the content of one rule string, the content unescaped; none for `Tool`, `Tool()` and `Tool(*)`. */
  readonly parse: (
    text: string,
  ) => { readonly tool: string; readonly content?: string } | { readonly invalid: unknown; readonly reason: string }
  /** The canonical string of a parsed rule. */
  readonly format: (rule: { readonly tool: string; readonly content?: string }) => string
  /** The rule strings of one line, split on commas and whitespace outside parentheses. */
  readonly parseList: (text: string) => ReadonlyArray<string>
  /** The problems of one rule string (§1.2, §2.4); none for a rule that applies. */
  readonly validate: (text: string) => ReadonlyArray<unknown>
  /** The rules of an `{ allow, ask, deny }` object, each with `origin` and `syntax: "native"`. */
  readonly toRuleset: (
    lists: {
      readonly allow?: ReadonlyArray<string>
      readonly ask?: ReadonlyArray<string>
      readonly deny?: ReadonlyArray<string>
    },
    origin: Permission.Origin,
  ) => ReadonlyArray<Permission.Rule>
  /** Whether a parsed rule's tool names something Orbit knows without its tool registry. */
  readonly known: (tool: string) => boolean
}

// The tests were written before the module, so they load it by name when a test runs: the file type-checks without it.
const MODULE: string = "../src/permission-rule.ts"
const load = async (): Promise<PermissionRule> => (await import(MODULE)).PermissionRule

const roundTrip = async (text: string) => {
  const PermissionRule = await load()
  const parsed = PermissionRule.parse(text)
  if ("invalid" in parsed) throw new Error(`${JSON.stringify(text)} did not parse: ${parsed.reason}`)
  return PermissionRule.format(parsed)
}

// A rule is refused when it does not parse or when it parses and has a problem.
const refused = async (text: string) => {
  const PermissionRule = await load()
  const parsed = PermissionRule.parse(text)
  return "invalid" in parsed || PermissionRule.validate(text).length > 0
}

describe("permissions-17 test 1: round-trip", () => {
  // Strings already in their canonical form come back unchanged. Inside the content, `\(`, `\)` and `\\` stand for a
  // parenthesis and a backslash, and formatting writes them so again.
  const canonical = [
    "Bash",
    "Read",
    "Bash(npm run build)",
    "Bash(npm:*)",
    "Bash(git * main)",
    "Bash(echo \\*)",
    'Bash(python -c "f\\(1\\)")',
    "Bash(echo \\(x\\))",
    "Bash(echo a\\\\b)",
    "Bash(echo \\\\\\(x)",
    "Bash(echo \\))",
    "Read(src/**)",
    "Edit(//c/work/*.ts)",
    "mcp__docs",
    "mcp__docs__*",
    "mcp__docs__search",
    "WebFetch(domain:example.com)",
    "WebFetch(domain:*.example.com)",
    "WebSearch(orbit release notes)",
    "Agent(explore)",
    "Skill(review:*)",
    "my-plugin_tool(x y)",
  ]
  for (const text of canonical)
    test(`format(parse(${JSON.stringify(text)})) is the same string`, async () => {
      expect(await roundTrip(text)).toBe(text)
    })

  // Other spellings come back in the canonical one: the whole tool as its bare name, an old Orbit tool name as the
  // current one, and the content with the escapes it needs and no more.
  const spellings: ReadonlyArray<readonly [string, string]> = [
    ["Bash(*)", "Bash"],
    ["Bash()", "Bash"],
    ["read(x)", "Read(x)"],
    ["shell(ls -la)", "Bash(ls -la)"],
    ["webfetch(domain:example.com)", "WebFetch(domain:example.com)"],
    // The reference's old names are read as the tools they stand for (coordinator, 12 Dec). Mutation: drop an entry of
    // `renamed`; its row then keeps the old name.
    ["Task(explore)", "Agent(explore)"],
    ["Task", "Agent"],
    ["KillShell", "TaskStop"],
    ["AgentOutputTool", "TaskOutput"],
    ["BashOutputTool", "TaskOutput"],
    // A parenthesis inside the content that is not escaped is content, from the first `(` to the last `)`.
    ["Bash(echo (x))", "Bash(echo \\(x\\))"],
    // `\\` before `(` is a backslash, and the `(` after it is content: unescaping `\\` first would eat the escape.
    // Mutation: unescape backslashes before parentheses. This row then gives `Bash(a\(b)`.
    ["Bash(a\\\\(b)", "Bash(a\\\\\\(b)"],
  ]
  for (const [text, expected] of spellings)
    test(`${JSON.stringify(text)} formats as ${JSON.stringify(expected)}`, async () => {
      expect(await roundTrip(text)).toBe(expected)
    })

  test("the pattern is kept verbatim apart from its escapes", async () => {
    const PermissionRule = await load()
    expect({
      plain: PermissionRule.parse("Bash(  git   push  )"),
      escaped: PermissionRule.parse("Bash(echo \\(x\\) a\\\\b)"),
      whole: PermissionRule.parse("Bash(*)"),
      empty: PermissionRule.parse("Bash()"),
      bare: PermissionRule.parse("Bash"),
      mcp: PermissionRule.parse("mcp__a_b__c"),
    }).toEqual({
      plain: { tool: "Bash", content: "  git   push  " },
      escaped: { tool: "Bash", content: "echo (x) a\\b" },
      whole: { tool: "Bash" },
      empty: { tool: "Bash" },
      bare: { tool: "Bash" },
      mcp: { tool: "mcp__a_b__c" },
    })
  })
})

describe("permissions-17 test 2: parseList splits at depth 0 only", () => {
  // Mutation: keep one in-or-out flag instead of a depth. The first row then splits after `f(1)`, whose `)` ends the
  // flag while the outer parenthesis is still open.
  const rows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ['Bash(python -c "f(1) + g(2)"), Read(src/**) Edit', ['Bash(python -c "f(1) + g(2)")', "Read(src/**)", "Edit"]],
    // An escaped `)` does not close the rule.
    ["Bash(echo \\)), Read", ["Bash(echo \\))", "Read"]],
    ["Bash(echo \\( x), Read", ["Bash(echo \\( x)", "Read"]],
    // Commas and spaces inside the parentheses stay; runs of separators give no empty entries.
    ["  Bash(a, b c) ,, Read(x y)\tEdit  ", ["Bash(a, b c)", "Read(x y)", "Edit"]],
    ["", []],
  ]
  for (const [text, expected] of rows)
    test(`parseList(${JSON.stringify(text)})`, async () => {
      const PermissionRule = await load()
      expect([...PermissionRule.parseList(text)]).toEqual([...expected])
    })

  test("each entry of a formatted list parses back to the rule it was", async () => {
    const PermissionRule = await load()
    const rules = [
      { tool: "Bash", content: 'python -c "f(1) + g(2)"' },
      { tool: "Bash", content: "echo )" },
      { tool: "Read", content: "src/**" },
      { tool: "Edit" },
    ]
    const line = rules.map((rule) => PermissionRule.format(rule)).join(", ")
    expect(PermissionRule.parseList(line).map((text) => PermissionRule.parse(text))).toEqual(rules)
  })
})

describe("permissions-17 test 3: invalid rules", () => {
  // One row for each problem of §1.2 and §2.4. Read and Edit patterns are linted by the path family that core registers
  // (permissions-3a), so they are pinned through the config doors in core.
  const invalid: ReadonlyArray<readonly [string, string]> = [
    ["empty", ""],
    ["blank", "   "],
    ["an unclosed parenthesis", "Bash(ls"],
    ["an extra closing parenthesis", "Bash(ls))"],
    ["empty parentheses", "Bash()"],
    ["parentheses with no tool", "(ls)"],
    ["a name that is a built-in tool's only when case is ignored", "READ(x)"],
    ["a lower-case spelling of a built-in tool", "bash"],
    ["a lower-case spelling of a built-in tool with content", "bash(ls)"],
    ["a name outside the plugin grammar", "Web.Fetch(x)"],
    ["an MCP rule with content", "mcp__docs(search)"],
    ["an MCP tool rule with content", "mcp__docs__search(*)"],
    ["`:*` that is not at the end of a shell rule", "Bash(npm:* run)"],
    ["`:*` with no prefix", "Bash(:*)"],
    ["a URL in a WebFetch rule", "WebFetch(https://example.com/docs)"],
    ["a WebFetch rule without domain:", "WebFetch(example.com)"],
    ["a domain: with no host", "WebFetch(domain:)"],
    ["a domain: with a wildcard inside the host", "WebFetch(domain:exa*mple.com)"],
    ["a domain: with a scheme", "WebFetch(domain:https://example.com)"],
    ["a wildcard in a WebSearch rule", "WebSearch(orbit *)"],
    // The files a tool writes are named by an Edit rule, as the reference matches them (coordinator, 12 Dec). Mutation:
    // accept a writer's content; these rows are then accepted.
    ["content for Write", "Write(secrets/**)"],
    ["content for Patch", "Patch(src/*)"],
    ["content for NotebookEdit", "NotebookEdit(a.ipynb)"],
  ]
  for (const [problem, text] of invalid)
    test(`refuses ${problem}: ${JSON.stringify(text)}`, async () => {
      expect(await refused(text)).toBe(true)
    })

  // Control: the forms §2.3 and §2.4 accept, among them an old Orbit name and a plugin's lower-case name.
  const valid = [
    "Bash",
    "Bash(npm run *)",
    "Bash(npm:*)",
    "PowerShell(Remove-Item *)",
    "mcp__docs",
    "mcp__docs__*",
    "mcp__docs__search",
    "WebFetch",
    "WebFetch(domain:example.com)",
    "WebFetch(domain:*.example.com)",
    "WebFetch(domain:127.0.0.1)",
    "WebSearch(orbit release notes)",
    "Agent(explore)",
    "Task(explore)",
    "Write",
    "Workflow(explore)",
    "Skill(review)",
    "Skill(review:*)",
    "read(x)",
    "my-plugin_tool(x)",
  ]
  for (const text of valid)
    test(`accepts ${JSON.stringify(text)}`, async () => {
      const PermissionRule = await load()
      expect("invalid" in PermissionRule.parse(text)).toBe(false)
      expect(PermissionRule.validate(text)).toEqual([])
    })

  test("content for a tool that writes files is reported with what to write instead", async () => {
    const PermissionRule = await load()
    expect(JSON.stringify(PermissionRule.validate("Write(secrets/**)"))).toContain("Edit rule")
  })

  test("a name that differs from a built-in only by case is reported with the name it means", async () => {
    const PermissionRule = await load()
    expect(JSON.stringify(PermissionRule.validate("READ(x)"))).toContain("Read")
    expect(JSON.stringify(PermissionRule.validate("bash"))).toContain("Bash")
  })
})

describe("permissions-17 §2.2: toRuleset", () => {
  // A document's survivors come out as its allows, then its asks, then its denies, so the floor's last match in the
  // document's list gives deny, then ask, then allow (§2.2, §2a A 5). Mutation: emit deny, ask, allow. The order fails.
  test("emits allows, then asks, then denies, each with the origin and syntax native", async () => {
    const PermissionRule = await load()
    const origin = { source: "config", scope: "user", document: "/home/me/.config/orbit/orbit.json" } as const
    const rules = PermissionRule.toRuleset(
      { deny: ["Bash(npm run danger)"], ask: ["Bash(git push:*)"], allow: ["Bash(npm run *)", "Read"] },
      origin,
    )
    expect(rules.map((rule) => [rule.action, rule.resource, rule.effect])).toEqual([
      ["Bash", "npm run *", "allow"],
      ["Read", "*", "allow"],
      ["Bash", "git push:*", "ask"],
      ["Bash", "npm run danger", "deny"],
    ])
    expect(rules.map((rule) => rule.origin)).toEqual(rules.map(() => ({ ...origin, syntax: "native" })))
  })
})

describe("permissions-17: the names Orbit knows without its tool registry (coordinator, 12 Dec)", () => {
  // A built-in tool, by its current name, an old Orbit name or the reference's old name (`parse` gives the current one),
  // PowerShell, Orbit's own action and every `mcp__` form are known. Any other name waits for the registry, which a
  // plugin or an MCP server adds tools to (`config/permission-lists.test.ts` pins the report). MultiEdit is not in the
  // reference's table of renamed tools, so it is not known. Mutation: take every name (the unknown row then fails).
  test("built-in names, PowerShell, external_directory and mcp__ forms are known; others are not", async () => {
    const PermissionRule = await load()
    const tool = (text: string) => {
      const parsed = PermissionRule.parse(text)
      return "invalid" in parsed ? text : parsed.tool
    }
    const known = ["Read", "read(x)", "Task(explore)", "KillShell", "BashOutputTool", "PowerShell", "Execute", "LSP"]
    const other = ["external_directory", "mcp__docs", "mcp__docs__*", "mcp__docs__search"]
    const unknown = ["Wrte", "Bassh(rm:*)", "MultiEdit", "ListMcpResourcesTool", "orbit_models", "docs_search"]
    expect({
      known: [...known, ...other].filter((text) => !PermissionRule.known(tool(text))),
      unknown: unknown.filter((text) => PermissionRule.known(tool(text))),
    }).toEqual({ known: [], unknown: [] })
  })
})
