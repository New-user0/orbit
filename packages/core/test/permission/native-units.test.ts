import { describe, expect, test } from "bun:test"
import path from "path"
import { Effect } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { ConfigPermissionExpand } from "@orbit/core/config/expand-permissions"
import { ConfigNormalize } from "@orbit/core/config/normalize"
import { ConfigPermissionLists } from "@orbit/core/config/permission-lists"
import { AgentFile } from "@orbit/core/config/plugin/agent-file"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PermissionNative } from "@orbit/core/permission/native"
import { Mcp } from "@orbit/core/mcp/index"
import { McpTool } from "@orbit/core/tool/mcp"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { logged, strings, type Line } from "../lib/native-rules"

// permissions-17-p1: direct rows for the lines of the native families and of the legacy changes that the runner rows of
// native.test.ts, web-rules.test.ts and permission-lists.test.ts do not reach. They count for no row of the spec's outcome
// matrix; each pins one line, named by the mutation that fails it.

const config = { source: "config", syntax: "native" } as const
const native = (action: string, resource: string, effect: Permission.Effect): Permission.Rule => ({
  action,
  resource,
  effect,
  origin: config,
})
const effect = (action: string, subject: string, rules: Permission.Ruleset, facts?: PermissionMatch.Facts) =>
  PermissionMatch.last(action, [subject], rules, undefined, facts)?.effect ?? "none"

describe("PermissionMatch.last: native rules of the whole tool", () => {
  // A rule with no content is the whole tool, whatever its family reads: a whole-tool Read rule is not the path pattern
  // `*`, which names only what is under the session folder, and a `domain:` rule or an exact family would not read `*`
  // as everything. Mutation: drop the `*` check in `last` (each row then meets nothing).
  test("a native rule with no content matches every resource of its tool", () => {
    expect({
      read: effect("Read", path.resolve("/orbit-native-units/elsewhere/x"), [native("Read", "*", "deny")]),
      web: effect("WebFetch", "https://example.com/x", [native("WebFetch", "*", "deny")]),
      search: effect("WebSearch", "any query", [native("WebSearch", "*", "deny")]),
      other: effect("Grep", "TODO", [native("Grep", "*", "deny")]),
    }).toEqual({ read: "deny", web: "deny", search: "deny", other: "deny" })
  })
})

describe("PermissionMatch.last: the PowerShell family", () => {
  // A `PowerShell` rule names the shell tool only for a command that runs in PowerShell. Mutation: let it name every
  // shell command (the bash row is then denied).
  test("a PowerShell rule names a command that runs in PowerShell and no other", () => {
    const rules = [native("PowerShell", "Remove-Item *", "deny")]
    expect({
      powershell: effect("Bash", "remove-item x", rules, { powershell: true }),
      bash: effect("Bash", "Remove-Item x", rules),
    }).toEqual({ powershell: "deny", bash: "none" })
  })

  // Every legacy rule for a PowerShell command ignores case, on every platform. Mutation: take the case flag of the
  // platform for it (off Windows the row is then not denied).
  test("a legacy rule for a PowerShell command ignores case", () => {
    expect(
      effect("Bash", "remove-item x", [{ action: "Bash", resource: "Remove-Item *", effect: "deny" }], {
        powershell: true,
      }),
    ).toBe("deny")
  })
})

describe("PermissionMatch.last: a Bash pattern with parts between its stars", () => {
  // Each part between two stars is found in order after the part before it; once one is missing the rest are not looked
  // for. Mutations: look each middle part up from the start of the command (the out-of-order row then matches); keep
  // looking after a part is missing (the row with `--force` but no `origin` then goes on to `to`, past the end of what it found).
  test("the middle parts are found in order, and a missing one fails the rule", () => {
    const rules = [native("Bash", "git * --force * origin * to * main", "deny")]
    expect({
      inOrder: effect("Bash", "git push --force x origin y to z main", rules),
      outOfOrder: effect("Bash", "git push origin --force to main", rules),
      missing: effect("Bash", "git push --force to main", rules),
    }).toEqual({ inOrder: "deny", outOfOrder: "none", missing: "none" })
  })

  // The last part must end the command and start after the parts before it. Mutations: drop the length check (`abcd`
  // then meets `a*bc*cd` with `bc` and `cd` sharing a `c`); drop the end check (`git push dev` then meets `git * main`).
  test("the last part ends the command, after the parts before it", () => {
    expect({
      overlap: effect("Bash", "abcd", [native("Bash", "a*bc*cd", "deny")]),
      end: effect("Bash", "git push dev", [native("Bash", "git * main", "deny")]),
      control: effect("Bash", "abcxcd", [native("Bash", "a*bc*cd", "deny")]),
    }).toEqual({ overlap: "none", end: "none", control: "deny" })
  })
})

describe("PermissionNative: names and content past the config doors (test gate)", () => {
  // A document can claim the native syntax for a rule of its array, which then skips the lists' checks: such a rule
  // still names its tool exactly. A `Bash` rule for a command that runs in PowerShell ignores case, as every rule for one
  // does. Mutations: compare tool names with case ignored (the `bash` row then denies); take the case of a `Bash` rule
  // for a PowerShell command (the PowerShell row then misses).
  test("a native rule names its tool with its case, and a Bash rule ignores case for a PowerShell command", () => {
    expect({
      lower: effect("Bash", "ls", [native("bash", "ls", "deny")]),
      powershell: effect("Bash", "remove-item x", [native("Bash", "Remove-Item *", "deny")], { powershell: true }),
    }).toEqual({ lower: "none", powershell: "deny" })
  })

  // A pattern without `domain:` is no domain, whatever follows its first seven characters; and a native rule is never
  // reported as matched with its case ignored, since it never is. Mutations: read every pattern from its eighth
  // character (the `notdom:` row then denies); let `folded` report a native rule (the last row then names `bash`).
  test("a WebFetch pattern needs domain:, and a native rule is never folded", () => {
    expect({
      notDomain: effect("WebFetch", "https://example.com/x", [native("WebFetch", "notdom:example.com", "deny")]),
      folded: PermissionMatch.folded("bash", native("Bash", "ls", "deny")),
    }).toEqual({ notDomain: "none", folded: undefined })
  })

  // `domain:` names a host in `ManagedNetwork.pattern`'s grammar, beyond what the schema can read: a leading dot names
  // none. An allow over the path budget says what it does instead as an allow. Mutations: skip the domain grammar (the
  // dotted row then has no problem); lint every rule as a deny (the allow row then says it asks).
  test("the families' own checks: a domain the host grammar refuses, and an allow over the path budget", () => {
    const diagnostics: ConfigPermissionLists.Diagnostic[] = []
    ConfigPermissionLists.rules({ allow: [`Read(${"?".repeat(9)})`] }, ["permissions"], diagnostics)
    expect({
      dotted: PermissionNative.problems("WebFetch(domain:.example.com)", "deny").map((problem) => problem.kind),
      allow: diagnostics.map((item) => item.message.endsWith("so this allow is not applied")),
    }).toEqual({ dotted: ["domain"], allow: [true] })
  })
})

describe("PermissionMatch.names: the MCP identity", () => {
  // `mcp__server__*` is the whole server, `mcp__server__tool` one tool, and neither names a call without an identity.
  // Mutation: compare the tool part when the rule names none (the `*` row then misses).
  test("an MCP rule names the server and the tool the request carries", () => {
    const mcp = { server: "docs", tool: "search" }
    const names = (action: string, facts?: PermissionMatch.Facts) =>
      PermissionMatch.names("docs_search", native(action, "*", "deny"), facts)
    expect({
      star: names("mcp__docs__*", { mcp }),
      tool: names("mcp__docs__search", { mcp }),
      other: names("mcp__docs__fetch", { mcp }),
      none: names("mcp__docs"),
    }).toEqual({ star: true, tool: true, other: false, none: false })
  })
})

describe("ConfigPermissionExpand: native rules and the case of a legacy action", () => {
  const home = path.resolve("/orbit-native-units/home")
  // A native path rule reads `~/` as its own anchor, so it is left as written. Mutation: drop the native check (the
  // native rule then names the home folder's absolute path).
  test("a native rule is left as written", () => {
    expect(ConfigPermissionExpand.expandPermissions([native("Read", "~/.ssh/**", "deny")], home)).toEqual([
      native("Read", "~/.ssh/**", "deny"),
    ])
  })

  // A legacy deny that names a path action only with case ignored gets its expanded copy, as the evaluator lets it
  // decide; an allow does not. Mutation: fold case for every rule (the allow then gets a copy that allows `Read`).
  test("a legacy deny in another case is expanded and an allow is not", () => {
    const expanded = (effect: Permission.Effect) =>
      ConfigPermissionExpand.expandPermissions([{ action: "READ", resource: "~/x", effect }], home).map(
        (rule) => `${rule.action} ${rule.resource}`,
      )
    expect({ deny: expanded("deny"), allow: expanded("allow") }).toEqual({
      deny: ["READ ~/x", `Read ${path.join(home, "x")}`],
      allow: ["READ ~/x"],
    })
  })
})

describe("ConfigPermissionLists.rules: a pattern the path lint holds over the budget", () => {
  // A path pattern over the budget is kept with its report, as `PathRules.over` decides what it does; any other problem
  // leaves the rule out. Mutation: leave out every rule with a problem (the budget row is then missing).
  test("a pattern over the budget is kept and reported, and a drive path is left out", () => {
    const diagnostics: ConfigPermissionLists.Diagnostic[] = []
    const rules = ConfigPermissionLists.rules(
      { deny: [`Read(${"?".repeat(9)})`, "Read(C:/x)"] },
      ["permissions"],
      diagnostics,
    )
    expect({
      rules: rules.map((rule) => rule.resource),
      reports: diagnostics.map((item) => [item.path.join("."), item.kind]),
    }).toEqual({
      rules: ["?".repeat(9)],
      reports: [
        ["permissions.deny.0", "unsupported"],
        ["permissions.deny.1", "invalid"],
      ],
    })
  })
})

describe("ConfigPermissionLists.rules and the doors it serves", () => {
  // A key that is neither a list nor one Orbit reads under another name is reported as such. Mutation: name an Orbit key
  // for every key (the row then names `undefined`).
  test("an unknown key of the lists is reported once and the lists still load", () => {
    const diagnostics: ConfigPermissionLists.Diagnostic[] = []
    const rules = ConfigPermissionLists.rules({ deny: ["Bash"], extra: true }, ["permissions"], diagnostics)
    expect({ rules: rules.length, reports: diagnostics.map((item) => [item.path.join("."), item.message]) }).toEqual({
      rules: 1,
      reports: [["permissions.extra", "ignored a key that is not an allow, ask or deny list"]],
    })
  })

  // The legacy `agent` and `mode` maps read the object too. Mutation: leave `ownRules` out of `legacyDoor` (the entry's
  // object is then dropped as a malformed value).
  test("an entry of the legacy agent map reads the native lists", () => {
    const result = ConfigNormalize.normalize({ agent: { build: { permissions: { deny: ["Bash(git push:*)"] } } } })
    const agents =
      result.type === "normalized" ? (result.encoded.agents as Record<string, { permissions?: unknown }>) : {}
    expect(agents.build?.permissions).toEqual([
      { action: "Bash", resource: "git push:*", effect: "deny", origin: { source: "config", syntax: "native" } },
    ])
  })
})

describe("PermissionMatch: a write, and the facts of every verdict (test gate)", () => {
  // A legacy web pattern meets the `METHOD url` resource of a write when it is `*` or starts with a method, `*` among
  // them. Mutations: drop the `*` exception (the first row then misses); drop `*` from the method forms (the second).
  test("a legacy * and a * method pattern meet a write", () => {
    const legacy = (resource: string): Permission.Rule => ({ action: "WebFetch", resource, effect: "allow" })
    expect({
      star: effect("WebFetch", "POST https://example.com/x", [legacy("*")]),
      anyMethod: effect("WebFetch", "POST https://example.com/x", [legacy("* https://example.com/*")]),
    }).toEqual({ star: "allow", anyMethod: "allow" })
  })

  // What a request says beyond its action reaches a list's own rules, the leads of its command and the managed rules.
  // Mutations: leave the facts out of `verdict`'s lists, of `strictest` or of `managedVerdict` (each row then misses).
  test("a PowerShell rule decides the request, its leads and the managed rules", () => {
    const rules = [native("PowerShell", "Remove-Item *", "deny")]
    const facts = { powershell: true }
    expect({
      own: PermissionMatch.verdict("Bash", ["remove-item x"], [], [rules], undefined, facts)?.effect,
      lead: PermissionMatch.verdict("Bash", ["echo x"], [["remove-item x"]], [rules], undefined, facts)?.effect,
      managed: PermissionMatch.managedVerdict("Bash", ["remove-item x"], [], rules, undefined, facts)?.effect,
    }).toEqual({ own: "deny", lead: "deny", managed: "deny" })
  })
})

describe("McpTool.identity and the config lists (test gate)", () => {
  // The identity cleans each part as the joined action does. Mutations: keep the server or the tool as written.
  test("an MCP tool's identity is its cleaned server and tool", () => {
    expect(McpTool.identity({ server: Mcp.ServerName.make("docs.v2"), name: "find.all" })).toEqual({
      server: "docs_v2",
      tool: "find_all",
    })
  })

  // An object of lists that leaves no rule still sets the list, as an empty array does; a v1 `permission` of an
  // `agents.<id>` entry is reported once, at its own path, by the legacy decoder that merges it with the tools map.
  // Mutations: set the list only for an array (the empty object then sets nothing); report a bad field of a legacy entry
  // at the entry's own path (the row then names `agents.build`).
  test("an empty object of lists, and a bad v1 permission of an agent entry", () => {
    const empty = ConfigNormalize.normalize({ permissions: { deny: [] } })
    const agent = ConfigNormalize.normalize({ agents: { build: { permission: 5 } } })
    expect({
      empty: empty.type === "normalized" ? empty.encoded.permissions : "rejected",
      agent: agent.diagnostics.map((item) => item.path.join(".")),
    }).toEqual({ empty: [], agent: ["agents.build.permission"] })
  })

  // The v1 `permission` key reads a single effect for every tool, reports a tool whose value is no effect and no map at
  // its own path, and a legacy `agent` entry that is no map is reported at its id. Mutations: report the tool at the
  // top-level path alone (the second row then names `permission` without the tool); drop the string form (the first row
  // then has no rule).
  test("a v1 permission of one effect, a tool of no effect or map, and a legacy agent entry that is no map", () => {
    const whole = ConfigNormalize.normalize({ agents: { build: { permission: "deny" } } })
    const tool = ConfigNormalize.normalize({ permission: { bash: 5 } })
    const entry = ConfigNormalize.normalize({ agent: { build: 5 } })
    expect({
      whole: whole.type === "normalized" ? (whole.encoded.agents as Record<string, unknown>).build : "rejected",
      tool: tool.diagnostics.map((item) => item.path.join(".")),
      entry: entry.diagnostics.map((item) => item.path.join(".")),
    }).toEqual({
      whole: { permissions: [{ action: "*", resource: "*", effect: "deny" }] },
      tool: ["permission.bash"],
      entry: ["agent.build"],
    })
  })
})

describe("PermissionNative: a WebFetch rule that names no domain", () => {
  // A document can claim the native syntax for a rule of its array, which then skips the checks of the lists. A WebFetch
  // pattern that is not a domain matches nothing. Mutation: read the pattern as a host without `domain:` (the first row
  // then denies).
  test("matches nothing, and neither does a domain that is no host", () => {
    expect({
      bare: effect("WebFetch", "https://example.com/x", [native("WebFetch", "example.com", "deny")]),
      dotted: effect("WebFetch", "https://example.com/x", [native("WebFetch", "domain:.example.com", "deny")]),
    }).toEqual({ bare: "none", dotted: "none" })
  })
})

describe("AgentFile.load: a file read again reports nothing new", () => {
  const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node])))
  // The agents plugin reads its files again at each config change, with one record of what it reported. Mutation: log
  // every note at every read (the second read then repeats the line).
  it.live("a bad entry of an agent file is reported at the first read and not at the next", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fs = yield* FSUtil.Service
      yield* Effect.promise(() =>
        Bun.write(
          path.join(tmp.path, "agents", "checker.md"),
          `---\ndescription: checker\npermissions: ${JSON.stringify({ deny: ["Bash(echo held)", 42] })}\n---\nCheck.\n`,
        ),
      )
      const reported = new Set<string>()
      const count = (lines: ReadonlyArray<Line>) =>
        lines.filter((line) => strings(line).some((text) => text.includes('"permissions.deny.1"'))).length
      const first: Line[] = []
      yield* logged(
        first,
        AgentFile.load(fs, tmp.path, () => Effect.succeed(true), reported),
      )
      const second: Line[] = []
      yield* logged(
        second,
        AgentFile.load(fs, tmp.path, () => Effect.succeed(true), reported),
      )
      expect({ first: count(first), second: count(second) }).toEqual({ first: 1, second: 0 })
    }),
  )
})
