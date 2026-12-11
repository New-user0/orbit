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
