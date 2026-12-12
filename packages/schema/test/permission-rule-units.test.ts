import { describe, expect, test } from "bun:test"
import { PermissionRule } from "../src/permission-rule.js"

// permissions-17-p1: the problems of `PermissionRule.parse` and `validate` that the spec's tables (permission-rule.test.ts)
// do not reach, each with the kind it is reported as. They count for no row of the outcome matrix.

describe("PermissionRule: more refused spellings", () => {
  const kind = (text: string) => {
    const parsed = PermissionRule.parse(text)
    if ("invalid" in parsed) return `invalid: ${parsed.reason}`
    return PermissionRule.validate(text).map((problem) => problem.kind)
  }

  test("a ) with no (, and a ) that an escape takes, do not close a rule", () => {
    expect({
      stray: kind("Bash)"),
      escaped: kind("Bash(ls\\)"),
    }).toEqual({
      stray: "invalid: a `)` that no `(` opens",
      escaped: "invalid: the `(` is never closed by a `)` at the end",
    })
  })

  test("an MCP rule names a server, and a domain names a host without a port", () => {
    expect({
      server: kind("mcp__"),
      tool: kind("mcp__docs__a.b"),
      port: kind("WebFetch(domain:example.com:8080)"),
      space: kind("WebFetch(domain:example .com)"),
      address: kind("WebFetch(domain:[::1])"),
    }).toEqual({ server: ["name"], tool: ["name"], port: ["domain"], space: ["domain"], address: [] })
  })

  test("a family check that core passes in runs for its tool alone", () => {
    const seen: string[] = []
    const families = { Read: (rule: PermissionRule.Parsed) => (seen.push(rule.content ?? ""), [{ kind: "path", message: "no" }]) }
    expect({
      read: PermissionRule.validate("Read(x)", families).map((problem) => problem.kind),
      edit: PermissionRule.validate("Edit(x)", families),
      seen,
    }).toEqual({ read: ["path"], edit: [], seen: ["x"] })
  })
})

describe("PermissionRule: the parts the tables do not reach (test gate)", () => {
  // Mutations: drop the "no tool" check; let the content's depth climb back after a `)` that closed nothing; read a bare
  // old name as written; keep `Tool(*)` in `format`; let a stray `)` in a line take the depth below zero; drop the empty
  // check; validate a rule that does not parse; emit a rule that fails `validate`; read `Bash` as an MCP rule; skip the
  // `:*` check for PowerShell; take a path in a domain; let the second backslash of an escaped backslash escape the `)`
  // after it; forget that `PowerShell` is a built-in name. Each fails a row here.
  test("parse: a rule with no tool, a ) that closes nothing before more content, a bare old name, an escaped backslash", () => {
    expect({
      noTool: PermissionRule.parse("(x)"),
      closed: PermissionRule.parse("Bash(a)(b)"),
      shell: PermissionRule.parse("shell"),
      read: PermissionRule.parse("read"),
      backslash: PermissionRule.parse(String.raw`Bash(a\\)`),
    }).toEqual({
      noTool: { invalid: "(x)", reason: "a rule starts with the name of a tool" },
      closed: { invalid: "Bash(a)(b)", reason: "a `)` inside the content closes nothing" },
      shell: { tool: "Bash" },
      read: { tool: "Read" },
      backslash: { tool: "Bash", content: "a\\" },
    })
  })

  test("format writes Tool(*) as the bare name", () => {
    expect(PermissionRule.format({ tool: "Bash", content: "*" })).toBe("Bash")
  })

  test("parseList: a ) with no ( does not keep the rest of the line in one rule", () => {
    expect(PermissionRule.parseList("a) b")).toEqual(["a)", "b"])
  })

  test("validate: empty, unparsed, a PowerShell prefix, a path in a domain, and the case of PowerShell", () => {
    const kinds = (text: string) => PermissionRule.validate(text).map((problem) => problem.kind)
    expect({
      empty: kinds(""),
      blank: kinds("  "),
      unparsed: kinds("Bash(x"),
      prefix: kinds("PowerShell(Get-Item:*x)"),
      path: kinds("WebFetch(domain:example.com/x)"),
      powershell: PermissionRule.validate("powershell(x)").map((problem) => problem.message),
    }).toEqual({
      empty: ["empty"],
      blank: ["empty"],
      unparsed: ["syntax"],
      prefix: ["prefix"],
      path: ["url"],
      powershell: ["tool names are matched with their case; did you mean PowerShell?"],
    })
  })

  test("toRuleset leaves out a rule that does not validate, and mcpName reads no other tool", () => {
    expect(PermissionRule.toRuleset({ deny: ["READ(x)", "Bash(ls)"] }, { source: "config" })).toEqual([
      { action: "Bash", resource: "ls", effect: "deny", origin: { source: "config", syntax: "native" } },
    ])
    expect(PermissionRule.mcpName("Bash")).toBeUndefined()
  })
})
