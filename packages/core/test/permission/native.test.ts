import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Exit, Fiber, Layer } from "effect"
import { WebSearch } from "@orbit/core/websearch"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { readAt, tokenFiles, type Call } from "../lib/path-rules"
import { done, requestText, rule, runner, toolNames, type Setup } from "../lib/permission-runner"
import { at, bash, decidedEach, denied, logged, script, strings, type Line } from "../lib/native-rules"
import { build, check, documents, loaded } from "../lib/permission-floor"
import { inSession, select, until } from "../lib/permission-mode-transform"
import { Agent } from "@orbit/core/agent"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { ToolNames } from "@orbit/schema/tool-names"

// permissions-17 tests 4, 5, 6 and 8a (§2.3, §2.4, §2.5, §2a B, §4.0 N4 to N9, §4.3): each family of native rules
// matches as the reference does, MCP rules name a server and a tool, and rules name tools exactly. Every row drives the
// runner: the rules come from a config document the loader reads, a prompt is admitted through `Session.prompt`, the
// scripted model makes the calls, and the real `SessionRunner`, tools and `Permission` decide them. The session shell is
// bash on every platform, so a `Bash` rule is matched as a bash command; the PowerShell rows set PowerShell. Calls that
// may ask, or whose command may fail and so cancel its siblings, go in steps of their own (`decidedEach`).

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository and runs its calls through the runner.
setDefaultTimeout(CORE_STALL_LIMIT)

const shell = { shell: "bash" }
const pwsh = Bun.which("pwsh")

/** A server whose person's document holds `permissions` as written, with the bash shell. */
const withRules = (permissions: unknown, setup: Setup = {}) =>
  runner({ ...setup, user: { ...shell, ...setup.user, permissions } })

describe("permissions-17 test 4: each family matches as the reference does", () => {
  // Shell (§2.3, D7): exact text, `prefix:*` (the prefix alone, or the prefix, a space and more), a wildcard where `\*`
  // is a literal star, and a single trailing ` *` that also matches nothing after the space. Case counts. Mutation: make
  // Bash case-insensitive (`echo loud` is then refused).
  it.live("N8: Bash rules: prefix:*, a wildcard, an escaped star, a trailing space-star, and case", () =>
    Effect.gen(function* () {
      const s = yield* withRules({
        deny: ["Bash(npm:*)", "Bash(git * main)", "Bash(echo \\*)", "Bash(ls *)", "Bash(echo LOUD)"],
      })
      expect(
        yield* decidedEach(s, [
          bash("npm", "npm"),
          bash("npm-more", "npm --version"),
          bash("npmx", "npmx"),
          bash("git-main", "git log main"),
          bash("git", "git log"),
          bash("star", "echo *"),
          bash("word", "echo starred"),
          bash("ls", "ls"),
          bash("ls-more", "ls -a"),
          bash("lsx", "lsx"),
          bash("loud", "echo LOUD"),
          bash("quiet", "echo loud"),
        ]),
      ).toEqual({
        npm: "refused",
        "npm-more": "refused",
        npmx: "ran",
        "git-main": "refused",
        git: "ran",
        star: "refused",
        word: "ran",
        ls: "refused",
        "ls-more": "refused",
        lsx: "ran",
        loud: "refused",
        quiet: "ran",
      })
    }),
  )

  // PowerShell (§2.3, D8): the same forms, case ignored on every platform, for a `PowerShell` rule and for a `Bash` rule
  // of a command that runs in PowerShell. Mutation: make PowerShell case-sensitive (the lower-case rows then run on
  // Linux and macOS). Needs PowerShell 7 (`pwsh`): skipped with that reason where it is absent; CI's Linux image has it.
  // It keeps the file's limit, the package's stall limit: it took under 20 s in the Windows JUnit of run 48868062795.
  ;(pwsh ? it.live : it.live.skip)(
    "N9: PowerShell rules ignore case (needs pwsh)",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: "pwsh", permissions: { deny: ["PowerShell(Write-Output LOUD)", "Bash(Write-Output SHOUT)"] } },
        })
        const call = (id: string, command: string): Call => ({
          id,
          name: "PowerShell",
          input: { command, description: "check" },
        })
        expect(
          yield* decidedEach(s, [
            call("exact", "Write-Output LOUD"),
            call("folded", "write-output loud"),
            call("bash-folded", "write-output shout"),
            call("other", "Write-Output quiet"),
          ]),
        ).toEqual({ exact: "refused", folded: "refused", "bash-folded": "refused", other: "ran" })
      }),
  )

  // WebSearch (D13): the exact query. A local provider answers, so nothing reaches the network.
  it.live("WebSearch rules match the exact query", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["WebSearch(orbit release notes)"] })
      yield* s.inLocation(
        WebSearch.Service.use((websearch) =>
          websearch.transform((editor) => {
            const id = WebSearch.ID.make("local")
            editor.add({ id, name: "Local", execute: () => Effect.succeed([]) })
            editor.default.set(id)
          }),
        ),
      )
      const search = (id: string, query: string): Call => ({ id, name: "WebSearch", input: { query } })
      expect(
        yield* decidedEach(s, [
          search("exact", "orbit release notes"),
          search("longer", "orbit release notes 2026"),
          search("case", "Orbit Release Notes"),
        ]),
      ).toEqual({ exact: "refused", longer: "ran", case: "ran" })
    }),
  )

  // Agent (D13): the exact agent id.
  it.live("Agent rules match the exact agent", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["Agent(explore)"] })
      const start = (id: string, agent: string): Call => ({
        id,
        name: "Agent",
        input: { agent, description: "look", prompt: "Look around." },
      })
      expect(yield* decidedEach(s, [start("explore", "explore"), start("general", "general")])).toEqual({
        explore: "refused",
        general: "ran",
      })
    }),
  )

  // Skill (D13): the exact name or `name:*` as a prefix, a leading `/` in the rule ignored.
  it.live("Skill rules match the exact name, a name:* prefix, and ignore a leading slash", () =>
    Effect.gen(function* () {
      const skill = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n${name} body\n`
      const s = yield* withRules(
        { deny: ["Skill(/first-skill)", "Skill(sec:*)"] },
        {
          files: {
            "config/skills/first-skill/SKILL.md": skill("first-skill"),
            "config/skills/second-skill/SKILL.md": skill("second-skill"),
            "config/skills/third-skill/SKILL.md": skill("third-skill"),
          },
        },
      )
      const load = (id: string): Call => ({ id, name: "Skill", input: { id } })
      expect(yield* decidedEach(s, [load("first-skill"), load("second-skill"), load("third-skill")])).toEqual({
        "first-skill": "refused",
        "second-skill": "refused",
        "third-skill": "ran",
      })
    }),
  )

  // Tool name (§2.3): a rule with no content names the whole tool, matched by equality with its case. A whole-tool deny
  // leaves the tool out of the step (`Permission.hidden`), so the call names a tool that is not there.
  it.live("a rule with no content denies the whole tool and no other", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["Glob"] })
      expect(
        yield* decidedEach(s, [
          { id: "glob", name: "Glob", input: { pattern: "*.md" } },
          { id: "grep", name: "Grep", input: { pattern: "nothing-here" } },
        ]),
      ).toEqual({ glob: "hidden", grep: "ran" })
    }),
  )

  // A whole-tool deny hides the tool wherever it stands in its list: a deny with content after it lifts nothing, so the
  // next step does not offer Bash in either order (ownership row 24). Control: a deny with content alone hides nothing.
  // Mutation: decide by the last rule that names the tool, a deny with content included (the first row offers Bash).
  const offered = (deny: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny })
      const before = (yield* s.requests).length
      yield* s.push(done(`look-${before}`))
      yield* s.prompt("look")
      return toolNames((yield* s.requests)[before]).includes("Bash")
    })
  const orders = [
    { name: "a whole-tool deny before a deny with content hides the tool", deny: ["Bash", "Bash(rm:*)"], shown: false },
    { name: "a whole-tool deny after a deny with content hides the tool", deny: ["Bash(rm:*)", "Bash"], shown: false },
    { name: "control: a deny with content alone hides nothing", deny: ["Bash(rm:*)"], shown: true },
  ]
  orders.forEach((row) =>
    it.live(row.name, () =>
      Effect.gen(function* () {
        expect(yield* offered(row.deny)).toBe(row.shown)
      }),
    ),
  )

  // Other (§2.3): any other tool's content is the exact resource text, never a wildcard.
  it.live("another tool's rule matches its resource text exactly", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["Grep(TODO*)"] })
      expect(
        yield* decidedEach(s, [
          { id: "exact", name: "Grep", input: { pattern: "TODO*" } },
          { id: "widened", name: "Grep", input: { pattern: "TODO-later" } },
        ]),
      ).toEqual({ exact: "refused", widened: "ran" })
    }),
  )
})

const named = path.join(import.meta.dir, "..", "fixture", "mcp-named.ts")
/**
 * Server `a` with tool `b_c` and server `a_b` with tool `c`: both join to the action `a_b_c`. The tool registry keys a
 * tool by that joined name too, so the two cannot be registered by one server at once (the later replaces the earlier):
 * each twin runs in a server of its own, under the same rules, and the rule must tell them apart by its identity alone.
 */
const twins = {
  a: { server: { type: "local", command: [process.execPath, named, "a", "b_c"], codemode: true }, tool: "b_c" },
  a_b: { server: { type: "local", command: [process.execPath, named, "a_b", "c"], codemode: true }, tool: "c" },
} as const

/** What `permissions` do to each twin's tool, called through Code Mode in a server that has only that twin. */
const callTwins = (permissions: unknown) =>
  Effect.forEach(Object.entries(twins), ([name, twin]) =>
    Effect.gen(function* () {
      const s = yield* runner({ user: { ...shell, mcp: { servers: { [name]: twin.server } }, permissions } })
      yield* s.registered(twin.tool)
      const id = `${name}.${twin.tool}`
      const result = yield* decidedEach(s, [script(id, `return await tools.${id}({})`, "MCP-RAN")])
      return [id, denied(result[id]!)] as const
    }),
  ).pipe(Effect.map(Object.fromEntries))

describe("permissions-17 test 5: MCP rules use the server and tool (decision 6, D12)", () => {
  // N6. A rule that keeps a call from running may refuse it or leave the tool out of the Code Mode catalog (a server
  // deny hides its tools, test 8a); either is `denied`. Mutation: match native MCP rules on the joined action (`a_b_c`):
  // `mcp__a` and `mcp__a_b__c` then deny both twins.
  it.live("N6: mcp__a and mcp__a__* deny server a's tool and not server a_b's", () =>
    Effect.gen(function* () {
      expect({
        whole: yield* callTwins({ deny: ["mcp__a"] }),
        star: yield* callTwins({ deny: ["mcp__a__*"] }),
      }).toEqual({
        whole: { "a.b_c": "denied", "a_b.c": "ran" },
        star: { "a.b_c": "denied", "a_b.c": "ran" },
      })
    }),
  )

  it.live("N6: mcp__a_b__c denies server a_b's tool c and not server a's tool b_c", () =>
    Effect.gen(function* () {
      expect(yield* callTwins({ deny: ["mcp__a_b__c"] })).toEqual({ "a.b_c": "ran", "a_b.c": "denied" })
    }),
  )

  // An ask hides nothing, so the call reaches the check, which must name the server and tool the call carries. Mutation:
  // leave the MCP identity off the call's request, or off what the check reads (server a's tool then runs too).
  it.live("N6: an ask of mcp__a asks for server a's tool at the check and lets server a_b's run", () =>
    Effect.gen(function* () {
      expect(yield* callTwins({ ask: ["mcp__a"] })).toEqual({ "a.b_c": "asked", "a_b.c": "ran" })
    }),
  )

  // The legacy joined action keeps its ambiguity, pinned and named in the upgrade note: `a_*` covers both servers.
  it.live("N6 control: a legacy a_* deny denies both", () =>
    Effect.gen(function* () {
      expect(yield* callTwins([rule("a_*", "*", "deny")])).toEqual({ "a.b_c": "denied", "a_b.c": "denied" })
    }),
  )
})

describe("permissions-17 test 6: rules name tools exactly (FU-M2-097, §2.4, §2.5)", () => {
  // N4: `READ(x)` and `bash` are reported with the name they mean and match nothing; `read(x)`, an old Orbit name, is
  // `Read(x)`. The project document anchors the relative patterns at the project. Mutation: compare native tool names
  // ignoring case (`READ(secret.txt)` and `bash` then refuse).
  it.live("N4: READ(x) and bash are reported and match nothing; read(x) is Read(x)", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const names = ["repo/secret.txt", "repo/public.txt"]
      const result = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* runner({
            user: shell,
            files: tokenFiles(names),
            project: { permissions: { deny: ["READ(secret.txt)", "bash", "read(public.txt)"] } },
          })
          return yield* decidedEach(s, [
            readAt("upper", s.root, names[0]!),
            bash("lower", "echo lower"),
            readAt("old", s.root, names[1]!),
          ])
        }),
      )
      const report = (index: number, means: string) => {
        const found = at(lines, `permissions.deny.${index}`)
        return { lines: found.length, means: found.some((line) => strings(line).some((text) => text.includes(means))) }
      }
      expect({
        calls: result,
        upper: report(0, "Read"),
        lower: report(1, "Bash"),
        old: report(2, "Read").lines,
      }).toEqual({
        calls: { upper: "ran", lower: "ran", old: "refused" },
        upper: { lines: 1, means: true },
        lower: { lines: 1, means: true },
        old: 0,
      })
    }),
  )

  // N5: a legacy allow names its action with its case on every platform. The base's `task*` allow covered `TaskOutput`
  // on Windows only; TaskOutput asks nothing, so the row is the same allow of a tool that a rule asks for: in one list,
  // `Glob * ask` then `GLOB * allow` leaves Glob asked, and `Grep * ask` then `Grep * allow` (its own case) allows Grep.
  // The Glob row fails on the base on Windows, where the allow folded case. Mutation: restore the case-folding action
  // match for allows on win32 (the Glob row then runs, on the Windows job).
  it.live("N5: a legacy allow is matched with its case on every platform", () =>
    Effect.gen(function* () {
      const s = yield* withRules([
        rule("Glob", "*", "ask"),
        rule("GLOB", "*", "allow"),
        rule("Grep", "*", "ask"),
        rule("Grep", "*", "allow"),
      ])
      expect(
        yield* decidedEach(s, [
          { id: "glob", name: "Glob", input: { pattern: "*.md" } },
          { id: "grep", name: "Grep", input: { pattern: "nothing-here" } },
        ]),
      ).toEqual({ glob: "asked", grep: "ran" })
    }),
  )

  // N5: a legacy deny or ask still matches with case ignored, so it may over-match, and a match found only that way is
  // reported once, naming the rule's action as written (`Shell`) and the spelling it matched (`shell`). The deny names
  // one command, so the tool stays offered and the call itself is refused. Control: a command it does not name runs.
  // Mutation: drop the report (on Windows, where the base already folded case, the row then fails on its count).
  it.live("N5: a legacy Shell deny still refuses, with one report", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const result = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* withRules([rule("Shell", "echo shout", "deny")])
          return yield* decidedEach(s, [bash("shout", "echo shout"), bash("quiet", "echo quiet")])
        }),
      )
      const reports = lines.filter((line) =>
        strings(line).some((text) => /\bShell\b/.test(text) && /\bshell\b/.test(text)),
      )
      expect({ calls: result, reports: reports.length }).toEqual({
        calls: { shout: "refused", quiet: "ran" },
        reports: 1,
      })
    }),
  )
})

describe("permissions-17 test 8a: a server deny hides its tools (N7, ownership row 24)", () => {
  // Server `a` offers `lookup` directly and sends instructions; server `a_b` offers `other`. A native `mcp__a` deny
  // hides every tool of server `a` from the next step's request, and its instructions with them, and leaves server
  // `a_b`'s tool. Control: with no deny both tools and the instructions are offered. Mutation: leave the server forms
  // out of `Permission.hidden` (`a_lookup` and the instructions are then offered).
  const servers = {
    a: {
      type: "local",
      command: [process.execPath, named, "a", "lookup", "SERVER A INSTRUCTIONS MARKER"],
      codemode: false,
    },
    a_b: { type: "local", command: [process.execPath, named, "a_b", "other"], codemode: false },
  }
  const look = (permissions: unknown) =>
    Effect.gen(function* () {
      const s = yield* runner({
        user: { ...shell, mcp: { servers }, ...(permissions === undefined ? {} : { permissions }) },
      })
      yield* s.registered("lookup", "other")
      const before = (yield* s.requests).length
      yield* s.push(done(`look-${before}`))
      yield* s.prompt("look")
      const request = (yield* s.requests)[before]
      const names = toolNames(request)
      return {
        a: names.includes("a_lookup"),
        a_b: names.includes("a_b_other"),
        instructions: requestText(request).includes("SERVER A INSTRUCTIONS MARKER"),
      }
    })

  it.live("control: with no deny both servers' tools and server a's instructions are offered", () =>
    Effect.gen(function* () {
      expect(yield* look(undefined)).toEqual({ a: true, a_b: true, instructions: true })
    }),
  )

  it.live("N7: a native mcp__a deny hides server a's tools and instructions and not server a_b's", () =>
    Effect.gen(function* () {
      expect(yield* look({ deny: ["mcp__a"] })).toEqual({ a: false, a_b: true, instructions: false })
    }),
  )
})

describe("permissions-17: what Permission reads of an MCP call besides its action (test gate)", () => {
  // `Permission.assert` over the real config loader: a refusal lists the rules for the call, which a native MCP rule is
  // one of by the identity the call carries. Mutation: list the rules by the joined action alone (the refusal then lists
  // only the built-in rules of every action).
  const call = (sessionID: Session.ID): Permission.AssertInput => ({
    sessionID,
    agent: build,
    action: "a_b_c",
    mcp: { server: "a", tool: "b_c" },
    resources: ["*"],
    save: ["*"],
  })

  it.live("a refusal by a native MCP deny names the rule", () =>
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: { deny: ["mcp__a"] } } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [{ action: "mcp__a", resource: "*", effect: "deny" }])
        const refused = yield* inSession(
          session.id,
          Effect.gen(function* () {
            const permission = yield* Permission.Service
            return yield* permission.assert(call(session.id)).pipe(Effect.flip)
          }),
        )
        expect(refused._tag === "Permission.BlockedError" ? refused.rules.map((item) => item.action) : []).toContain(
          "mcp__a",
        )
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-17: a pending question is decided again with the facts it was asked with (test gate)", () => {
  // Four questions pend in default mode: an MCP call, a PowerShell command and Write's Edit question, which a native ask
  // names only by the call's server and tool, by its shell or by the tool that asks, then a question that no rule names.
  // Selecting bypass decides each again in the order they were asked: no mode lifts a written ask, so the first three stay
  // pending, and the last settles, which shows the pass has reached the first three. Mutation: leave `mcp`, `powershell`
  // or `tool` out of the pending item or out of `asked` (the native ask then misses on the re-check, and bypass settles
  // that question too).
  const traits = { readOnly: false, requiresUserInteraction: false, mcp: true }
  it.live("a native ask on an MCP identity or on PowerShell holds a pending question when bypass is selected", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: { permissions: { ask: ["mcp__a__b_c", "PowerShell(Get-Item *)", "Write"] } },
      })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location, allowBypass: true })
        yield* loaded(session.id, ["build"], [{ action: "mcp__a__b_c", resource: "*", effect: "ask" }])
        const pending = (id: Permission.ID) =>
          inSession(
            session.id,
            Permission.Service.use((permission) => permission.get(id)).pipe(Effect.map((found) => found !== undefined)),
          )
        const question = (input: Omit<Permission.AssertInput, "sessionID" | "agent" | "id">) =>
          Effect.gen(function* () {
            const id = Permission.ID.create()
            const fiber = yield* inSession(
              session.id,
              Permission.Service.use((permission) =>
                permission.assert({ ...input, id, sessionID: session.id, agent: build }),
              ),
            ).pipe(Effect.exit, Effect.forkChild)
            yield* until(pending(id))
            return { id, fiber }
          })
        const mcp = yield* question({ action: "a_b_c", mcp: { server: "a", tool: "b_c" }, resources: ["*"], traits })
        const powershell = yield* question({
          action: "Bash",
          powershell: true,
          resources: ["Get-Item secret.txt"],
          traits: { ...traits, mcp: false },
        })
        const write = yield* question({
          action: "Edit",
          tool: "Write",
          resources: [path.join(made.root, "written.txt")],
          traits: { ...traits, mcp: false },
        })
        const unnamed = yield* question({
          action: "external_directory",
          resources: [path.join(made.root, "elsewhere", "*")],
          traits: { ...traits, mcp: false },
        })
        yield* select(session.id, "bypass")
        expect(Exit.isSuccess(yield* Fiber.join(unnamed.fiber))).toBe(true)
        expect({
          mcp: yield* pending(mcp.id),
          powershell: yield* pending(powershell.id),
          write: yield* pending(write.id),
        }).toEqual({ mcp: true, powershell: true, write: true })
        // Turning one question down may end another, so any reply may find nothing to settle.
        yield* Effect.forEach([mcp.id, powershell.id, write.id], (requestID) =>
          inSession(
            session.id,
            Permission.Service.use((permission) => permission.reply({ requestID, reply: "reject" })),
          ).pipe(Effect.ignore),
        )
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-17: a call asked about as a whole has only its whole-tool ask answered (test gate)", () => {
  // The answer to the ask before the tool ran (`toolAsked`) answers a native ask of the tool as a whole, never a deny of
  // it: a deny that meets a question of the call (one the lists gained while the call ran) still refuses. Control: the
  // ask of Read beside it is answered, so Read's question is allowed. Mutation: let the answer pass a whole-tool deny too
  // (`rule.effect === "ask"` in match.ts): Write's question is then not refused.
  it.live("a whole-tool deny still refuses a question of a call that was asked about as a whole", () =>
    Effect.gen(function* () {
      const made = yield* documents({ user: { permissions: { ask: ["Read"], deny: ["Write"] } } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [{ action: "Write", resource: "*", effect: "deny" }])
        const decided = (input: Omit<Permission.AssertInput, "sessionID" | "agent" | "toolAsked">) =>
          check({ ...input, sessionID: session.id, agent: build, toolAsked: true }).pipe(
            Effect.map((result) => result.effect),
          )
        expect({
          read: yield* decided({ action: "Read", tool: "Read", resources: [path.join(made.root, "note.txt")] }),
          write: yield* decided({ action: "Edit", tool: "Write", resources: [path.join(made.root, "written.txt")] }),
        }).toEqual({ read: "allow", write: "deny" })
      }).pipe(Effect.provide(made.stack))
    }),
  )

  // A question of such a call that only a question nobody wrote holds (the Plan agent's ask of every command) is decided
  // again with the answer it was asked with: an "always" to the same command in another call settles it, since the
  // whole-tool ask of Bash had its answer and the grant lifts the Plan agent's ask. Mutation: leave `toolAsked` out of the
  // pending item or out of `asked` (the whole-tool ask then holds it pending).
  it.live(
    "an always reply settles a question of a call asked about as a whole that only the Plan agent's ask holds",
    () =>
      Effect.gen(function* () {
        const made = yield* documents({ user: { permissions: { ask: ["Bash"] } } })
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const session = yield* sessions.create({ location: made.location })
          yield* loaded(session.id, ["plan"], [{ action: "Bash", resource: "*", effect: "ask" }])
          const plan = Agent.ID.make("plan")
          const pending = (id: Permission.ID) =>
            inSession(
              session.id,
              Permission.Service.use((permission) => permission.get(id)).pipe(
                Effect.map((found) => found !== undefined),
              ),
            )
          const reply = (input: Permission.ReplyInput) =>
            inSession(
              session.id,
              Permission.Service.use((permission) => permission.reply(input)),
            )
          const command: Permission.AssertInput = {
            sessionID: session.id,
            agent: plan,
            action: "Bash",
            tool: "Bash",
            toolAsked: true,
            resources: ["touch answered.txt"],
            save: ["touch answered.txt"],
            traits: { readOnly: false, requiresUserInteraction: false, mcp: false },
          }
          // Only the Plan agent's ask, which nobody wrote, asks for it.
          expect((yield* check(command)).stage).toBe("default")
          const question = Effect.gen(function* () {
            const id = Permission.ID.create()
            const fiber = yield* inSession(
              session.id,
              Permission.Service.use((permission) => permission.assert({ ...command, id })),
            ).pipe(Effect.exit, Effect.forkChild)
            yield* until(pending(id))
            return { id, fiber }
          })
          const first = yield* question
          const second = yield* question
          yield* reply({ requestID: second.id, reply: "always" })
          expect(Exit.isSuccess(yield* Fiber.join(second.fiber))).toBe(true)
          const held = yield* pending(first.id)
          if (held) yield* reply({ requestID: first.id, reply: "reject" }).pipe(Effect.ignore)
          expect({ held, settled: Exit.isSuccess(yield* Fiber.join(first.fiber)) }).toEqual({
            held: false,
            settled: true,
          })
        }).pipe(Effect.provide(made.stack))
      }),
  )
})

describe("permissions-17: a managed rule reads the command's shell (test gate)", () => {
  // A managed legacy rule over a command that runs in PowerShell ignores case on every platform, as a configured one
  // does, so the managed deny of `Get-Item *` refuses `get-item secret.txt` in PowerShell. Control: in bash the same
  // command is matched with the platform's case (Windows ignores it). Mutation: decide the managed rules without the
  // call's facts (`managedRule`): Linux and macOS then let the PowerShell command through to the question.
  it.live("a managed deny of a PowerShell command ignores its case", () =>
    Effect.gen(function* () {
      const made = yield* documents({ managed: { permissions: [rule("Bash", "Get-Item *", "deny")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        const command = (powershell: boolean): Permission.AssertInput => ({
          sessionID: session.id,
          agent: build,
          action: "Bash",
          resources: ["get-item secret.txt"],
          powershell,
          traits: { readOnly: false, requiresUserInteraction: false, mcp: false },
        })
        expect({
          powershell: (yield* check(command(true))).effect,
          bash: (yield* check(command(false))).effect === "deny",
        }).toEqual({ powershell: "deny", bash: process.platform === "win32" })
      }).pipe(Effect.provide(made.stack))
    }),
  )
})

describe("permissions-17: a rule names a tool that asks under another action (coordinator, 12 Dec)", () => {
  const write = (s: { readonly repo: string }, id: string): Call => ({
    id,
    name: "Write",
    input: { file_path: path.join(s.repo, `${id}.txt`), content: id },
    wrote: path.join(s.repo, `${id}.txt`),
  })

  // Write asks as Edit, so a rule that names Write decides Write's own question beside every Edit rule: in one list the
  // ask of Write is the last rule that matches Write's call, after the allow of Edit. Control: with the allow alone Write
  // runs. Mutation: leave the calling tool off the check (`withTool` in permission.ts); Write then runs.
  it.live("an ask of Write asks for Write's call, which an allow of Edit lets run without it", () =>
    Effect.gen(function* () {
      const asked = yield* withRules({ allow: ["Edit"], ask: ["Write"] })
      const allowed = yield* withRules({ allow: ["Edit"] })
      expect({
        asked: yield* decidedEach(asked, [write(asked, "asked")]),
        allowed: yield* decidedEach(allowed, [write(allowed, "allowed")]),
      }).toEqual({ asked: { asked: "asked" }, allowed: { allowed: "ran" } })
    }),
  )

  // A rule that names a tool decides that tool's own question and no other the call asks: the folder question a shell
  // command asks for a place outside the project is not Bash's, so an allow of Bash does not lift it. Mutation: give the
  // calling tool to every check its call makes (drop the action test in `withTool`); the command then runs unasked.
  it.live("an allow of Bash does not lift the folder question its command asks", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ allow: ["Bash"] }, { files: { "outside/note.txt": "OUTSIDE-NOTE" } })
      const outside = path.join(s.root, "outside", "note.txt").replaceAll("\\", "/")
      expect(yield* decidedEach(s, [bash("outside", `cat "${outside}"`), bash("inside", "echo inside")])).toEqual({
        outside: "asked",
        inside: "ran",
      })
    }),
  )

  // A deny of Write leaves Write out of the step while Edit is still offered: the registry asks by the tool's own name
  // too. Mutation: drop the name from the registry's question (`snapshot` in tool.ts); Write is then offered and its call
  // refused.
  it.live("a deny of Write hides Write and leaves Edit", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["Write"] })
      const outcome = yield* decidedEach(s, [write(s, "write")])
      const offered = toolNames((yield* s.requests).at(-1))
      expect({ outcome, write: offered.includes("Write"), edit: offered.includes("Edit") }).toEqual({
        outcome: { write: "hidden" },
        write: false,
        edit: true,
      })
    }),
  )

  // `Task` is the reference's old name of Agent, so `Task(explore)` scopes Agent to that agent. Mutation: drop `Task` from
  // `PermissionRule.renamed`; the rule then names no tool and explore runs.
  it.live("Task(explore) refuses the explore agent and lets general run", () =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny: ["Task(explore)"] })
      const start = (id: string, agent: string): Call => ({
        id,
        name: "Agent",
        input: { agent, description: "look", prompt: "Look around." },
      })
      expect(yield* decidedEach(s, [start("explore", "explore"), start("general", "general")])).toEqual({
        explore: "refused",
        general: "ran",
      })
    }),
  )

  // A path rule for writing is an Edit rule, as the reference matches it: `Write(secrets/**)` names no file and is
  // reported once at its place, saying what to write, and never decides. Mutation: accept a writer's content (the rule is
  // then kept silently and no line names its place).
  it.live("Write(secrets/**) is reported with what to write and decides nothing", () =>
    Effect.gen(function* () {
      const lines: Line[] = []
      const outcome = yield* logged(
        lines,
        Effect.gen(function* () {
          const s = yield* withRules({ deny: ["Write(secrets/**)"] })
          return yield* decidedEach(s, [write(s, "kept")])
        }),
      )
      const found = at(lines, "permissions.deny.0")
      expect({
        outcome,
        lines: found.length,
        edit: found.some((line) => strings(line).some((text) => text.includes("Edit rule"))),
      }).toEqual({ outcome: { kept: "ran" }, lines: 1, edit: true })
    }),
  )
})

describe("permissions-17: a whole-tool PowerShell deny hides the shell in a PowerShell session (coordinator, 12 Dec)", () => {
  // The session shell is PowerShell 7 where it is installed, else Windows PowerShell on Windows. Nothing runs in it: the
  // rows read only what the first step offers.
  const powershell = pwsh ? "pwsh" : process.platform === "win32" ? "powershell" : undefined
  const offered = (shell: string, permissions: unknown) =>
    Effect.gen(function* () {
      const s = yield* runner({ user: { shell, permissions } })
      yield* s.push(done("look"))
      yield* s.prompt("look")
      return toolNames((yield* s.requests)[0]).filter((name) => name === "Bash" || name === "PowerShell")
    })

  // Mutation: pass no shell facts to `hiddenBy` (`Permission.hidden`); the native row then offers PowerShell. The legacy
  // row hides it either way, as it did before. Control: with no deny PowerShell is offered.
  ;(powershell ? it.live : it.live.skip)("native and legacy PowerShell denies hide the shell (needs PowerShell)", () =>
    Effect.gen(function* () {
      const shell = powershell ?? "pwsh"
      expect({
        none: yield* offered(shell, []),
        native: yield* offered(shell, { deny: ["PowerShell"] }),
        legacy: yield* offered(shell, [rule("PowerShell", "*", "deny")]),
      }).toEqual({ none: ["PowerShell"], native: [], legacy: [] })
    }),
  )

  // A whole-tool PowerShell ask decides every call of the shell in a PowerShell session, one that asks nothing of its own
  // included (a comment): `Permission.assertTool` names the shell by the session shell. Control: with no rule the same
  // call runs unasked. Mutation: give `assertTool` no PowerShell fact; the ask row then runs.
  ;(powershell ? it.live : it.live.skip)(
    "a whole-tool PowerShell ask asks for a command that asks nothing itself (needs PowerShell)",
    () =>
      Effect.gen(function* () {
        const shell = powershell ?? "pwsh"
        const note: Call = { id: "note", name: "PowerShell", input: { command: "# note", description: "check" } }
        const run = (permissions: unknown) =>
          Effect.scoped(Effect.flatMap(runner({ user: { shell, permissions } }), (s) => decidedEach(s, [note])))
        expect({ none: yield* run([]), ask: yield* run({ ask: ["PowerShell"] }) }).toEqual({
          none: { note: "ran" },
          ask: { note: "asked" },
        })
      }),
  )

  // Control: in a bash session a native PowerShell rule names no tool, so Bash stays. Mutation: hide for a PowerShell
  // rule whatever the shell (Bash is then gone).
  it.live("a native PowerShell deny leaves Bash in a bash session", () =>
    Effect.gen(function* () {
      expect(yield* offered("bash", { deny: ["PowerShell"] })).toEqual(["Bash"])
    }),
  )
})

describe("permissions-17: a whole-tool deny of every tool name and every old name hides that tool (coordinator, 12 Dec)", () => {
  // A generated table over every built-in tool name and every old name of the reference: a whole-tool deny of the name
  // leaves its tool out of the next step, and with it the tools that ask under that tool's action (a deny of Edit still
  // covers Write), and nothing else.

  // The tools that ask under another tool's action, by that action: what a deny of the action also hides.
  const askUnder: Readonly<Record<string, ReadonlyArray<string>>> = {
    Edit: ["Write", "Patch", "NotebookEdit"],
    Agent: ["Workflow"],
  }
  // The reference's old names and the tools they stand for.
  const old = [
    ["Task", "Agent"],
    ["KillShell", "TaskStop"],
    ["AgentOutputTool", "TaskOutput"],
    ["BashOutputTool", "TaskOutput"],
  ] as const
  const names = [...[...new Set<string>(Object.values(ToolNames.tools))].map((name) => [name, name] as const), ...old]

  const offered = (deny: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const s = yield* withRules({ deny })
      yield* s.push(done("look"))
      yield* s.prompt("look")
      return toolNames((yield* s.requests)[0])
    })
  // What the first step offers with no rule, read once: the rows run one after another.
  const control: { offered?: ReadonlyArray<string> } = {}
  const all = Effect.suspend(() =>
    control.offered === undefined
      ? offered([]).pipe(Effect.tap((names) => Effect.sync(() => (control.offered = names))))
      : Effect.succeed(control.offered),
  )

  // The table reaches the tools that ask under another action and the tools the old names stand for, so it cannot pass
  // vacuously.
  it.live("control: the first step offers the tools the table is about", () =>
    Effect.gen(function* () {
      const found = yield* all
      expect(
        ["Edit", "Write", "Agent", "Workflow", "TaskOutput", "TaskStop"].filter((name) => !found.includes(name)),
      ).toEqual([])
    }),
  )

  // Mutations: drop one entry of `PermissionRule.renamed` (its row then hides nothing); ask the registry's question
  // without the tool's own name (the Write, NotebookEdit and Workflow rows then hide nothing).
  names.forEach(([name, tool]) =>
    it.live(`a deny of ${name} hides ${tool} and the tools that ask under it, and nothing else`, () =>
      Effect.gen(function* () {
        const before = yield* all
        const left = yield* offered([name])
        expect(before.filter((item) => !left.includes(item))).toEqual(
          before.filter((item) => item === tool || (askUnder[tool] ?? []).includes(item)),
        )
      }),
    ),
  )
})
