import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schedule } from "effect"
import type { Permission as PermissionSchema } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Config } from "@orbit/core/config"
import { Mcp } from "@orbit/core/mcp/index"
import { McpTool } from "@orbit/core/tool/mcp"
import { plain, plainPath } from "@orbit/util/plain"
import { tmpdirScoped } from "../fixture/tmpdir"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { readAt, tokenFiles } from "../lib/path-rules"
import { rule, runner, toolNames, type Runner, type Setup } from "../lib/permission-runner"
import { at, bash, decided, decidedEach, logged, strings, type Line } from "../lib/native-rules"

// permissions-17 tests 7 and 8 (§2.2, §2a A, §4.0 R0, R1, N1 to N3, N14, N16, §4.2, §4.5): a config document's
// `permissions` may be an object of `allow`, `ask` and `deny` lists of rule strings. Each entry is checked on its own: a
// bad one is reported once at its exact path, with its value written out, and costs only itself, so the valid deny
// beside it still refuses. What survives decides deny, then ask, then allow. Every row drives the runner: the rules
// come from a real file or flag-scope content that the config loader reads, a prompt is admitted through
// `Session.prompt`, the scripted model makes the calls and the real `SessionRunner`, tools and `Permission` decide them.
// The diagnostics are read where the config loader writes them (the log lines `orb doctor` reads). The session shell is
// bash on every platform, so a `Bash` rule is matched as a bash command (PowerShell has its own rows).

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository, and runs shell commands through the runner.
setDefaultTimeout(CORE_STALL_LIMIT)

const shell = { shell: "bash" }

/** The calls every door row makes: the valid deny refuses `echo held`, and nothing refuses `echo free`. */
const held = [bash("held", "echo held"), bash("free", "echo free")]

// §4.2: the bad entry kinds. Each sits in the same `deny` list as a valid deny, after it, and the list that is not an
// array is the `ask` list beside it. The bad parentheses entry also carries characters that act on a terminal (class 9).
const BAD = {
  "non-string entry": 42,
  "bad parentheses": "Bash(echo held\u001b]0;pwned\u0007\u009b2K‮",
  "lower-case name": "bash(echo held)",
  "MCP with content": "mcp__docs(search)",
  "URL in WebFetch": "WebFetch(https://example.com/x)",
  "wildcard in WebSearch": "WebSearch(orbit *)",
} as const
const lists = { deny: ["Bash(echo held)", ...Object.values(BAD)], ask: "Bash(echo asked)" }
const DROPIN = path.join("managed", "managed-settings.d", "20-team.json")

/** Each cell of a door's row: the path its one diagnostic names and the value it writes out. */
const cells = (first: number) => [
  ...Object.entries(BAD).map(
    ([kind, value], index) => [`E${first + index}`, kind, `permissions.deny.${index + 1}`, String(value)] as const,
  ),
  [`E${first + 6}`, "list not an array", "permissions.ask", lists.ask] as const,
]

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/

/**
 * What the door's load reported for each cell: how many lines name its path, and whether one writes its value out. With
 * `source`, also whether each of those lines names that file as its source (§2.6: a bad entry costs only itself, at its
 * file and path).
 */
const reported = (lines: ReadonlyArray<Line>, first: number, source?: string) =>
  Object.fromEntries(
    cells(first).map(([cell, kind, at_, value]) => {
      const found = at(lines, at_)
      return [
        `${cell} ${kind}`,
        {
          lines: found.length,
          quoted: found.some((line) => strings(line).some((text) => text.includes(plain(value)))),
          clean: found.every((line) => strings(line).every((text) => !CONTROL.test(text))),
          ...(source === undefined ? {} : { source: found.every((line) => strings(line).includes(source)) }),
        },
      ]
    }),
  )

const expected = (first: number, source?: string) =>
  Object.fromEntries(
    cells(first).map(([cell, kind]) => [
      `${cell} ${kind}`,
      { lines: 1, quoted: true, clean: true, ...(source === undefined ? {} : { source: true }) },
    ]),
  )

/**
 * Starts the server of one door row with its log lines captured, and makes the two calls of every row. `source`, a path
 * relative to the runner's root, is the file each cell's line must name as its source.
 */
const door = (first: number, setup: (root: string) => Setup | Effect.Effect<Setup>, source?: string) =>
  Effect.gen(function* () {
    const lines: Line[] = []
    const result = yield* logged(
      lines,
      Effect.gen(function* () {
        const scratch = (yield* tmpdirScoped()).path
        const given = setup(scratch)
        const s = yield* runner(Effect.isEffect(given) ? yield* given : given)
        return { calls: yield* decided(s, held), source: source === undefined ? undefined : path.join(s.root, source) }
      }),
    )
    expect({ calls: result.calls, cells: reported(lines, first, result.source) }).toEqual({
      calls: { held: "refused", free: "ran" },
      cells: expected(first, result.source),
    })
  })

describe("permissions-17 test 7: each bad entry is reported once and costs only itself", () => {
  // Mutation: decode the object as a whole (one bad entry drops it). Every row then runs `echo held`, and E2 and its
  // siblings name `permissions` and not their entry.
  it.live("user document (E1 to E7)", () => door(1, () => ({ user: { ...shell, permissions: lists } })))

  it.live("project document (E8 to E14)", () => door(8, () => ({ user: shell, project: { permissions: lists } })))

  it.live("ORBIT_CONFIG_CONTENT (E15 to E21)", () =>
    door(15, () => ({
      user: shell,
      replace: [Config.node.replace(Config.configured({ content: JSON.stringify({ permissions: lists }) }))],
    })),
  )

  // An inline `--settings` value reaches the server as the flag-scope content, merged into ORBIT_CONFIG_CONTENT
  // (`ConfigOverlay.build`), which the row above covers. A `--settings` file, and ORBIT_CONFIG, reach it as the file the
  // flag scope reads, so this row covers that door.
  it.live("--settings file and ORBIT_CONFIG (E22 to E28)", () =>
    door(22, (scratch) =>
      Effect.promise(async () => {
        const file = path.join(scratch, "settings.json")
        await fs.writeFile(file, JSON.stringify({ permissions: lists }))
        return { user: shell, replace: [Config.node.replace(Config.configured({ file }))] }
      }),
    ),
  )

  it.live("agent Markdown (E29 to E35)", () =>
    door(29, () => ({
      user: shell,
      agent: "checker",
      files: {
        "repo/.orbit/agents/checker.md": `---\ndescription: checker\nmode: primary\npermissions: ${JSON.stringify(lists)}\n---\nCheck.\n`,
      },
    })),
  )

  // permissions-17 part 2 (§2.6 "Per file", §4.2 row "managed drop-in"): a managed drop-in's lists are converted on their
  // own, so each bad entry is reported once at its path in that file and the valid deny beside it still refuses. The
  // valid deny is `Bash(echo held:*)`, which denies `echo held` only when it is read in the native syntax. Mutation:
  // stamp the managed rules with an origin that drops `syntax` (`Permission.stamp`); `echo held` then runs. Each cell's
  // one line names the drop-in as its source. Mutation: name the managed folder as the source of a file's problems
  // (`problem` in `loadFile`); every cell's `source` is then false.
  it.live("managed drop-in (E36 to E42)", () =>
    door(
      36,
      () => ({
        user: shell,
        files: {
          [DROPIN]: JSON.stringify({
            permissions: { ...lists, deny: ["Bash(echo held:*)", ...lists.deny.slice(1)] },
          }),
        },
      }),
      DROPIN,
    ),
  )

  // §2.2, N14: the keys of another product's object that Orbit takes under its own names are reported, each once,
  // naming Orbit's key, and the lists beside them still load. Mutation: drop the unsupported-key report.
  it.live("N14: defaultMode, additionalDirectories and disableBypassPermissionsMode name Orbit's keys", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const result = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({
            user: {
              ...shell,
              permissions: {
                deny: ["Bash(echo held)"],
                defaultMode: "plan",
                additionalDirectories: ["/elsewhere"],
                disableBypassPermissionsMode: "disable",
              },
            },
          })
          return yield* decided(s, held)
        }),
      )
      const names = (key: string, orbit: string) => {
        const found = at(lines, `permissions.${key}`)
        return { lines: found.length, names: found.some((line) => strings(line).some((text) => text.includes(orbit))) }
      }
      expect({
        calls: result,
        defaultMode: names("defaultMode", "permission_mode"),
        additionalDirectories: names("additionalDirectories", "additional_directories"),
        disableBypassPermissionsMode: names("disableBypassPermissionsMode", "managed.disable_bypass_permissions"),
      }).toEqual({
        calls: { held: "refused", free: "ran" },
        defaultMode: { lines: 1, names: true },
        additionalDirectories: { lines: 1, names: true },
        disableBypassPermissionsMode: { lines: 1, names: true },
      })
    }),
  )
})

// Class 9 (coordinator, 12 Dec): a key of a permissions object that is not a list reaches the report's path, in the
// config loader's `path` annotation and in the agent-file note, so it is written out, and a key with a space at its end
// is not shown as the list it resembles. An agent file whose name is not a plain one is named in its note written out
// too. Each row asserts that no line the load logged holds a character that acts on a terminal, that each odd key is
// named once, written out, and that the valid deny beside it still refuses. Mutations: take the key into the path as it
// is (the ESC key's line then holds ESC and BEL); `plain` in place of `plainPath` (the spaced key is then named
// `permissions.deny`); log the agent-file note as it is (the U+202E name then reaches the line).
const ODD = "\u001b]0;pwned\u0007\u009b2K"
const SPACED = "deny "
const odd = { deny: ["Bash(echo held)"], [ODD]: ["Bash(echo free)"], [SPACED]: ["Bash(echo free)"] }

const keys = (lines: ReadonlyArray<Line>) => {
  const named = (shown: string) => lines.filter((line) => strings(line).some((text) => text.includes(shown))).length
  return {
    raw: lines.flatMap(strings).filter((text) => CONTROL.test(text)),
    odd: named(`permissions.${plainPath(ODD)}`),
    spaced: named("permissions.deny\\x20"),
  }
}

describe("permissions-17 class 9: a key the lists do not take is written out", () => {
  it.live("user document: the config loader's path names each odd key once, written out", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const calls = yield* logged(
        lines,
        Effect.gen(function* () {
          return yield* decided(yield* runner({ user: { ...shell, permissions: odd } }), held)
        }),
      )
      expect({ calls, keys: keys(lines) }).toEqual({
        calls: { held: "refused", free: "ran" },
        keys: { raw: [], odd: 1, spaced: 1 },
      })
    }),
  )

  it.live("agent Markdown: the note names each odd key once, and a file with an odd name, written out", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const calls = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({
            user: shell,
            agent: "checker",
            files: {
              "repo/.orbit/agents/checker.md": `---\ndescription: checker\nmode: primary\npermissions: ${JSON.stringify(odd)}\n---\nCheck.\n`,
              "repo/.orbit/agents/a‮b.md": "---\ndescription: odd\n---\nOdd.\n",
            },
          })
          return yield* decided(s, held)
        }),
      )
      expect({
        calls,
        keys: keys(lines),
        name: lines.filter((line) =>
          strings(line).some((text) => text.includes('"a\\u{202e}b" is not a plain agent name')),
        ).length,
      }).toEqual({ calls: { held: "refused", free: "ran" }, keys: { raw: [], odd: 1, spaced: 1 }, name: 1 })
    }),
  )
})

/** Waits until the session agent holds a native rule of `action` for `resource` with `effect`. */
const holds = (s: Runner, action: string, resource: string, effect: PermissionSchema.Effect, agent = "build") =>
  s.inLocation(
    Agent.Service.use((agents) =>
      agents.resolve(agent).pipe(
        Effect.map((found) =>
          (found?.permissions ?? []).some(
            (item) =>
              item.action === action &&
              item.resource === resource &&
              item.effect === effect &&
              item.origin?.syntax === "native",
          ),
        ),
        Effect.repeat({ until: (done) => done, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("30 seconds"),
        Effect.orDie,
      ),
    ),
  )

describe("permissions-17 test 8: the canonical config keeps a Ruleset", () => {
  // R0, the oracle: a legacy array document decides as it does today. It is read against N1 and N2.
  it.live("R0 control: a legacy array's Bash git push * deny refuses git push", () =>
    Effect.gen(function* () {
      const s = yield* runner({ user: { ...shell, permissions: [rule("Bash", "git push *", "deny")] } })
      expect(yield* decidedEach(s, [bash("push", "git push origin main"), bash("status", "git status")])).toEqual({
        push: "refused",
        status: "ran",
      })
    }),
  )

  // A document's object normalizes to rules with `origin.syntax: "native"` that name the document, and the canonical
  // config's `permissions` is still a `Permission.Ruleset`, so the protocol does not change.
  it.live("an object-form document loads as rules in the native syntax, in a Ruleset", () =>
    Effect.gen(function* () {
      const s = yield* runner({ user: { ...shell, permissions: { deny: ["Bash(npm run danger)"] } } })
      const document = path.join(s.config, "orbit.json")
      yield* holds(s, "Bash", "npm run danger", "deny")
      const agent = yield* s.inLocation(Agent.Service.use((agents) => agents.resolve("build")))
      expect(agent?.permissions).toContainEqual({
        action: "Bash",
        resource: "npm run danger",
        effect: "deny",
        origin: expect.objectContaining({ source: "config", scope: "user", syntax: "native" }),
      })
      const entries = yield* s.inLocation(Config.Service.use((config) => config.entries()))
      const user = entries.find((entry) => entry.type === "document" && entry.path === document)
      expect(user?.type === "document" && Array.isArray(user.info.permissions)).toBe(true)
    }),
  )

  // N1. Mutation: emit `toRuleset` as deny, ask, allow (the floor's last match then lets the allow decide): `npm run
  // danger` then runs.
  it.live("N1: an allow of npm run * and a deny of npm run danger: build runs and danger is refused", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        user: { ...shell, permissions: { allow: ["Bash(npm run *)"], deny: ["Bash(npm run danger)"] } },
      })
      expect(yield* decidedEach(s, [bash("build", "npm run build"), bash("danger", "npm run danger")])).toEqual({
        build: "ran",
        danger: "refused",
      })
    }),
  )

  // N2. Same mutation: `git push` then runs under the allow of `git *`.
  it.live("N2: an allow of git * and an ask of git push:*: git push asks and git status runs", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        user: { ...shell, permissions: { allow: ["Bash(git *)"], ask: ["Bash(git push:*)"] } },
      })
      expect(yield* decidedEach(s, [bash("push", "git push origin main"), bash("status", "git status")])).toEqual({
        push: "asked",
        status: "ran",
      })
    }),
  )

  // R1: a list written between two steps decides from the next check. Step 1 ran under no rule; the person's document is
  // rewritten to the object form and the config reads it again; step 2 is refused. Step 1's result stays as it was.
  it.live("R1: a list written between steps refuses the next step's call", () =>
    Effect.gen(function* () {
      const s = yield* runner({ user: shell })
      const first = yield* decided(s, [bash("first", "git push --dry-run")])
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(s.config, "orbit.json"),
          JSON.stringify({ ...shell, permissions: { deny: ["Bash(git push:*)"] } }),
        ),
      )
      const loaded = yield* s.inLocation(Config.Service.use(Effect.succeed))
      if (loaded.reload === undefined) return yield* Effect.die(new Error("the Location's config cannot reload"))
      yield* loaded.reload()
      yield* holds(s, "Bash", "git push:*", "deny")
      const second = yield* decided(s, [bash("second", "git push --dry-run")])
      expect({ first, second }).toEqual({ first: { first: "ran" }, second: { second: "refused" } })
    }),
  )

  // N16: native `agents.<id>.permissions` entries join that agent's list after its built-in rules, as legacy entries do,
  // so the agent's allow of a `.env` file lifts the built-in `.env` ask; a top-level ask of the same document is a list of
  // its own and still asks. Control: a `.env` file nothing allows still asks. Mutation: give native agent entries a list
  // of their own (the allow then no longer lifts the built-in ask, and config/.env asks).
  it.live("N16: an agent entry's native allow lifts the built-in .env ask, and a top-level ask still holds", () =>
    Effect.gen(function* () {
      const names = ["repo/config/.env", "repo/secret/.env", "repo/other/.env"]
      const s = yield* runner({
        user: shell,
        files: tokenFiles(names),
        project: {
          permissions: { ask: ["Read(secret/.env)"] },
          agents: { build: { permissions: { allow: ["Read(config/.env)", "Read(secret/.env)"] } } },
        },
      })
      expect(
        yield* decidedEach(s, [
          readAt("config", s.root, names[0]!),
          readAt("secret", s.root, names[1]!),
          readAt("other", s.root, names[2]!),
        ]),
      ).toEqual({ config: "ran", secret: "asked", other: "asked" })
    }),
  )
})

// The coordinator's decision of 12 December and its addendum after review round 5: the tool name of a native rule
// resolves to a built-in tool (an old name included), Orbit's own action, an MCP form or a tool the registry holds (a
// plugin's, an MCP server's), or the rule is reported once at its place and decides nothing. A plugin or an MCP server
// registers its tools after the config is read, so the report waits for the first step's tools. Each door writes four
// names that resolve to nothing (a typo with content, a typo, a reference name Orbit lacks, and MultiEdit, which the
// reference's table of renamed tools does not map) beside four that resolve: a Code Mode tool a plugin registers
// (`orbit_models`), the MCP fixture server's tool (`docs_search`), a built-in deny, which still refuses, and the action
// the desktop browser's tools ask under (`browser`), which no tool has as its name. Two steps run, so a report made at
// each step would show twice. Mutations: report nothing (`Config.reportNames`): the unknown cells find no line; take every
// name as known (`PermissionRule.known`): the same; report without the registry (an empty `known` in
// `SessionContext.select`): the plugin and MCP cells find a line; leave the tools' actions out of `known`: the browser
// cell finds a line.
const UNKNOWN: ReadonlyArray<string> = ["Bassh(rm:*)", "Wrte", "ListMcpResourcesTool", "MultiEdit"]
const naming = { deny: [...UNKNOWN, "orbit_models", "docs_search", "Bash(echo held)", "browser"] }
const docs = {
  type: "local",
  command: [process.execPath, path.join(import.meta.dir, "..", "fixture", "mcp-named.ts"), "docs", "search,fetch"],
}

/** How many lines name each entry's place under `under`, and whether they quote it written out and clean. */
const placed = (lines: ReadonlyArray<Line>, under: string) =>
  Object.fromEntries(
    naming.deny.map((entry, index) => {
      const found = at(lines, `${under}.${index}`)
      return [
        entry,
        {
          lines: found.length,
          quoted: found.every((line) => strings(line).some((text) => text.includes(plain(entry)))),
          clean: found.every((line) => strings(line).every((text) => !CONTROL.test(text))),
        },
      ]
    }),
  )

/** Starts the server of one door with its log lines captured and runs two steps; the second reports nothing new. */
const namingDoor = (under: string, setup: Setup) =>
  Effect.gen(function* () {
    const lines: Line[] = []
    const calls = yield* logged(
      lines,
      Effect.gen(function* () {
        const s = yield* runner(setup)
        yield* s.registered("search", "fetch")
        const first = yield* decided(s, held)
        const second = yield* decided(s, [bash("rm", "rm -f gone.txt")])
        return { ...first, ...second }
      }),
    )
    expect({ calls, names: placed(lines, under) }).toEqual({
      calls: { held: "refused", free: "ran", rm: "ran" },
      names: Object.fromEntries(
        naming.deny.map((entry) => [entry, { lines: UNKNOWN.includes(entry) ? 1 : 0, quoted: true, clean: true }]),
      ),
    })
  })

describe("permissions-17: a name that resolves to nothing is reported once and decides nothing (coordinator, 12 Dec)", () => {
  const user = { ...shell, mcp: { servers: { docs } } }

  it.live("user document: permissions", () =>
    namingDoor("permissions.deny", { user: { ...user, permissions: naming } }),
  )

  it.live("user document: agents.<id>.permissions", () =>
    namingDoor("agents.build.permissions.deny", { user: { ...user, agents: { build: { permissions: naming } } } }),
  )

  it.live("user document: agent.<id>.permissions (v1)", () =>
    namingDoor("agent.build.permissions.deny", { user: { ...user, agent: { build: { permissions: naming } } } }),
  )

  it.live("user document: mode.<id>.permissions (v1)", () =>
    namingDoor("mode.build.permissions.deny", { user: { ...user, mode: { build: { permissions: naming } } } }),
  )

  it.live("agent file", () =>
    namingDoor("permissions.deny", {
      user,
      agent: "checker",
      files: {
        "repo/.orbit/agents/checker.md": `---\ndescription: checker\nmode: primary\npermissions: ${JSON.stringify(naming)}\n---\nCheck.\n`,
      },
    }),
  )

  it.live("mode file", () =>
    namingDoor("permissions.deny", {
      user,
      agent: "checker",
      files: {
        "repo/.orbit/modes/checker.md": `---\ndescription: checker\npermissions: ${JSON.stringify(naming)}\n---\nCheck.\n`,
      },
    }),
  )

  // A document read again holds the names it writes now: one it no longer writes is not reported, and one it newly
  // writes is, at the next step. The reload comes before the first step, so nothing was reported before it. Mutations
  // (`Config`): keep the held reports of the load before (`naming` not cleared at a load): Wrte is reported too; keep
  // what the first load held (`named` not set on a reload): Wrte is reported and Bassh is not.
  it.live("a reload holds the names the document writes now", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const calls = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({ user: { ...shell, permissions: { deny: ["Wrte", "Bash(echo held)"] } } })
          yield* Effect.promise(() =>
            fs.writeFile(
              path.join(s.config, "orbit.json"),
              JSON.stringify({ ...shell, permissions: { deny: ["Bassh(rm:*)", "Bash(echo held)"] } }),
            ),
          )
          const loaded = yield* s.inLocation(Config.Service.use(Effect.succeed))
          if (loaded.reload === undefined) return yield* Effect.die(new Error("the Location's config cannot reload"))
          yield* loaded.reload()
          yield* holds(s, "Bassh", "rm:*", "deny")
          return yield* decided(s, held)
        }),
      )
      const named = (name: string) => lines.filter((line) => strings(line).some((text) => text.includes(name))).length
      expect({ calls, wrte: named("Wrte"), bassh: named("Bassh") }).toEqual({
        calls: { held: "refused", free: "ran" },
        wrte: 0,
        bassh: 1,
      })
    }),
  )
})

// The coordinator's decision after review round 6: the report waits until every configured MCP server has connected or
// failed, since a server still starting may register the name, and a server's tools count from the moment it connects.
// The fixture server is held back until the row writes its gate file, so the first step always runs while it is still
// starting. A name whose server did not start is reported once, naming the server.
describe("permissions-17: a name an MCP server may have is reported only once every server has started (coordinator, 12 Dec)", () => {
  /** The lines that name `name`. */
  const naming = (lines: ReadonlyArray<Line>, name: string) =>
    lines.filter((line) => strings(line).some((text) => text.includes(name)))

  /** The status of the MCP server `server`, once it is `status`. */
  const reached = (s: Runner, server: string, status: string) =>
    s.inLocation(
      Mcp.Service.use((mcp) =>
        mcp.servers().pipe(
          Effect.map((servers) => servers.find((item) => item.name === server)?.status.status),
          Effect.repeat({ until: (found) => found === status, schedule: Schedule.spaced("10 millis") }),
          Effect.timeout("30 seconds"),
          Effect.orDie,
        ),
      ),
    )

  // The first step runs while the server is still starting: its status is pending and the step offered none of its
  // tools. Nothing is reported then, not even the name no tool has (`Wrte`). Once the server registers `docs_search`, the
  // next step reports `Wrte` once and `docs_search` never. Mutation: report while a server is still starting (drop the
  // pending check in `SessionContext.select`): the first step reports `docs_search`.
  it.live("a step that runs before a server registers its tools reports nothing, and its tool is never reported", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const result = yield* logged(
        lines,
        Effect.gen(function* () {
          const gate = path.join((yield* tmpdirScoped()).path, "go")
          const s = yield* runner({
            user: {
              ...shell,
              mcp: { servers: { docs: { ...docs, environment: { MCP_NAMED_GATE: gate } } } },
              permissions: { deny: ["docs_search", "Wrte", "Bash(echo held)"] },
            },
          })
          const first = yield* decided(s, held)
          const starting = yield* reached(s, "docs", "pending")
          const offered = toolNames((yield* s.requests)[0]).includes("docs_search")
          const early = { docs: naming(lines, "docs_search").length, wrte: naming(lines, "Wrte").length }
          yield* Effect.promise(() => fs.writeFile(gate, ""))
          yield* s.registered("search", "fetch")
          const second = yield* decided(s, [bash("rm", "rm -f gone.txt")])
          return { calls: { ...first, ...second }, starting, offered, early }
        }),
      )
      expect({ ...result, docs: naming(lines, "docs_search").length, wrte: naming(lines, "Wrte").length }).toEqual({
        calls: { held: "refused", free: "ran", rm: "ran" },
        starting: "pending",
        offered: false,
        early: { docs: 0, wrte: 0 },
        docs: 0,
        wrte: 1,
      })
    }),
  )

  // A connected server's tools count as soon as it has connected, before the registry has read them: the registry here
  // never reads an MCP server's tools, and `docs_search` is still not reported. Mutation: leave the connected servers'
  // tools out (`mcp.tools()` in `SessionContext.select`): it is reported.
  it.live("a connected server's tools count before the registry reads them", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const calls = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({
            user: { ...shell, mcp: { servers: { docs } }, permissions: { deny: ["docs_search", "Bash(echo held)"] } },
            replace: [McpTool.node.replace(Layer.succeed(McpTool.Service, McpTool.Service.of({ flush: Effect.void })))],
          })
          yield* reached(s, "docs", "connected")
          return yield* decided(s, held)
        }),
      )
      expect({ calls, docs: naming(lines, "docs_search").length }).toEqual({
        calls: { held: "refused", free: "ran" },
        docs: 0,
      })
    }),
  )

  // A server that fails to start registers nothing, so a name it would have given a tool is reported, once, and the
  // report says that server did not start; a name of no server is reported without it. A remote server that wants a
  // login it was never given (`needs_auth`) did not start either. Both readers that hold names say so: the config loader
  // for a document and the agent plugin for an agent file. Mutations: leave out the servers that did not start
  // (`unstarted` in `SessionContext.select`), or only those that need a login, or the note (`Config.reportNames`, or the
  // agent plugin's report): the line does not name the server. A server's name is a key the document chose, so it is
  // written out in the note (class 9). Mutation: name the server as it is (`Config.reportNames`): the line holds U+202E
  // and U+2066.
  const WILD = "ev‮il⁦"
  const unstarted = { deny: ["gone_search", "locked_search", "ev_il__search", "Wrte", "Bash(echo held)"] }
  const doors = (servers: unknown): ReadonlyArray<readonly [string, Setup]> => [
    ["user document", { user: { ...shell, mcp: { servers }, permissions: unstarted } }],
    [
      "agent file",
      {
        user: { ...shell, mcp: { servers } },
        agent: "checker",
        files: {
          "repo/.orbit/agents/checker.md": `---\ndescription: checker\nmode: primary\npermissions: ${JSON.stringify(unstarted)}\n---\nCheck.\n`,
        },
      },
    ],
  ]
  it.live("a name of a server that did not start is reported once, naming the server", () =>
    Effect.gen(function* () {
      // A remote server that answers every request without a login with 401, so it ends in `needs_auth`.
      const locked = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({ port: 0, fetch: () => new Response(null, { status: 401 }) })),
        (server) => Effect.promise(() => server.stop(true)),
      )
      const servers = {
        gone: { type: "local", command: [process.execPath, "-e", "process.exit(1)"] },
        [WILD]: { type: "local", command: [process.execPath, "-e", "process.exit(1)"] },
        locked: { type: "remote", url: `${locked.url.origin}/mcp` },
      }
      const note = (server: string) => `the MCP server ${server}, which may have it, did not start`
      const results = yield* Effect.forEach(doors(servers), ([door, setup]) =>
        Effect.gen(function* () {
          const lines: Line[] = []
          const calls = yield* logged(
            lines,
            Effect.gen(function* () {
              const s = yield* runner(setup)
              yield* reached(s, "gone", "failed")
              yield* reached(s, "locked", "needs_auth")
              yield* reached(s, WILD, "failed")
              const first = yield* decided(s, held)
              const second = yield* decided(s, [bash("rm", "rm -f gone.txt")])
              return { ...first, ...second }
            }),
          ).pipe(Effect.scoped)
          const noted = (name: string, server: string) =>
            naming(lines, name).map((line) => strings(line).some((text) => text.includes(note(server))))
          return [
            door,
            {
              calls,
              gone: noted("gone_search", "gone"),
              locked: noted("locked_search", "locked"),
              wild: naming(lines, "ev_il__search").map((line) => ({
                noted: strings(line).some((text) => text.includes(note(plain(WILD)))),
                raw: strings(line).some((text) => CONTROL.test(text)),
              })),
              wrte: noted("Wrte", "gone"),
            },
          ] as const
        }),
      )
      expect(Object.fromEntries(results)).toEqual(
        Object.fromEntries(
          doors(servers).map(([door]) => [
            door,
            {
              calls: { held: "refused", free: "ran", rm: "ran" },
              gone: [true],
              locked: [true],
              wild: [{ noted: true, raw: false }],
              wrte: [false],
            },
          ]),
        ),
      )
    }),
  )
})

// Class 9 (coordinator, 12 Dec, and the addendum after review round 5): an agent id is a key the document chose, and the
// config loader names it in a diagnostic's path when it skips the entry, so it is written out there. Mutation: join the
// path as it is (`shownPath` in config.ts): the line then holds U+202E and U+2066.
describe("permissions-17 class 9: a malformed agent id is written out in the config loader's path", () => {
  const ID = "ev‮il⁦"

  it.live("user document: agents.<id> with U+202E and U+2066", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const calls = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({
            user: {
              ...shell,
              permissions: { deny: ["Bash(echo held)"] },
              agents: { [ID]: { permissions: { deny: ["Bash(echo free)"] } } },
            },
          })
          return yield* decided(s, held)
        }),
      )
      expect({
        calls,
        raw: lines.flatMap(strings).filter((text) => CONTROL.test(text)),
        named: lines.filter((line) => strings(line).some((text) => text.includes(`agents.${plainPath(ID)}`))).length,
      }).toEqual({ calls: { held: "refused", free: "ran" }, raw: [], named: 1 })
    }),
  )
})
