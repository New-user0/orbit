import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Exit, Layer, Scope } from "effect"
import type { LLMRequest } from "@orbit/ai"
import { Agent } from "@orbit/core/agent"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { testEffect } from "../lib/effect"
import { calls, done, requestText, resultOf, rule, runner, toolNames, type Setup } from "../lib/permission-runner"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3-p2 §2a A, §4.0 V0 to V10, §4.5, test 10 and 11: a step offers a tool only when no rule list, managed
// rule or managed agent rule denies it tool-wide when that step's snapshot is made (the reference rebuilds its tool list
// for every request from every source). Every row drives the runner: a prompt is admitted through `Session.prompt`, the
// real `SessionRunner` runs it over the real registry, `Permission`, config loader and managed settings files, a scripted
// model makes the calls, and what each step offered is read from the model request the runner made. The doors are the
// direct list (the session shell, `Bash` or `PowerShell`), the Code Mode catalog (`deferred.lookup`, an MCP tool offered
// through `Execute`), an MCP tool offered directly (`direct_lookup`), an MCP server's instructions (`guide`, shown only
// while one of its tools can be reached) and the agent and skill listings. The core preload
// trusts every folder, so the project's documents load; nothing here is about trust.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository, three MCP servers and a shell.
setDefaultTimeout(CORE_STALL_LIMIT)

const mcp = path.join(import.meta.dir, "..", "fixture", "mcp-traits.ts")
const guide = path.join(import.meta.dir, "..", "fixture", "mcp-instructions.ts")
const servers = {
  direct: { type: "local", command: [process.execPath, mcp], codemode: false },
  deferred: { type: "local", command: [process.execPath, mcp], codemode: true },
  guide: { type: "local", command: [process.execPath, guide], codemode: false },
}
const SKILL = "config/skills/vis-skill/SKILL.md"
const skill = "---\nname: vis-skill\ndescription: VISIBILITY SKILL MARKER\n---\nVISIBILITY SKILL BODY\n"

/** Every door a whole-tool deny closes, as a list of rules, one per door. */
const denies = [
  rule("Bash", "*", "deny"),
  rule("deferred_lookup", "*", "deny"),
  rule("direct_lookup", "*", "deny"),
  rule("guide_only", "*", "deny"),
  rule("Agent", "general", "deny"),
  rule("skill", "vis-skill", "deny"),
]

/** Where the last change to the agent listing that withdraws `general` is in a request's text, or -1. */
const withdrawn = (text: string) =>
  Math.max(
    -1,
    ...[
      ...text.matchAll(
        /Withdrawn since the last listing, so do not start them:(?:\\n- [^\\"]+)*?\\n- general(?=\\n|")/g,
      ),
      ...text.matchAll(/No agents can be started any more\. These agent types were listed before: [^"]*\bgeneral\b/g),
    ].map((match) => match.index),
  )

/** What one model request offered at each door. */
const offered = (request: LLMRequest | undefined) => {
  const names = toolNames(request)
  const text = requestText(request)
  return {
    shell: names.includes("Bash") || names.includes("PowerShell"),
    catalog: text.includes("tools.deferred.lookup("),
    mcp: names.includes("direct_lookup"),
    // A server's instructions are shown only while the session can reach one of its tools (`McpInstructions`).
    instructions: text.includes("MCP SERVER INSTRUCTIONS MARKER"),
    // A later step's agent listing is a change to the session's first one: the first stays in the request, and a change
    // that withdraws an agent follows it as a message. So `general` is offered while no withdrawal of it comes after the
    // last text that lists it.
    agent: text.lastIndexOf("A general subagent for open-ended research") > withdrawn(text),
    skill: text.includes("VISIBILITY SKILL MARKER"),
  }
}
/** The typed refusal a tool result carries when Permission refused the call. */
const REFUSED = /"type":"permission\.rejected"/
const all = { shell: true, catalog: true, mcp: true, instructions: true, agent: true, skill: true }
const none = { shell: false, catalog: false, mcp: false, instructions: false, agent: false, skill: false }

/** The session shell as the request offered it. */
const shellOf = (request: LLMRequest | undefined) =>
  toolNames(request).find((name) => name === "Bash" || name === "PowerShell") ?? "Bash"

/** A server with the three MCP servers and the skill, whose MCP tools have started. */
const start = (setup: Setup = {}) =>
  Effect.gen(function* () {
    const s = yield* runner({
      ...setup,
      user: { ...setup.user, mcp: { servers } },
      files: { [SKILL]: skill, ...setup.files },
    })
    yield* s.registered("lookup", "lookup", "only")
    return s
  })

/** Runs one prompt whose model answers with text alone, and returns what its one step offered. */
const look = (s: Effect.Success<ReturnType<typeof start>>) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    yield* s.push(done(`look-${before}`))
    yield* s.prompt("look")
    return (yield* s.requests)[before]
  })

describe("permissions-3-p2 V0: the oracle", () => {
  // Nothing denies: both steps of the prompt offer every door, and the shell call runs. Each other row is read against it.
  it.live("control: with no deny every door is offered on both steps and the call runs", () =>
    Effect.gen(function* () {
      const s = yield* start()
      const shell = shellOf(yield* look(s))
      yield* s.push(
        calls({ id: "run", name: shell, input: { command: "echo VISIBLE-MARKER", description: "echo" } }),
        done(),
      )
      yield* s.prompt("run it")
      const requests = (yield* s.requests).slice(1)
      expect(requests.map(offered)).toEqual([all, all])
      expect(resultOf(requests[1], "run")).toContain("VISIBLE-MARKER")
      // The catalog still lists the deferred server's other tools, and the direct server's other tools are offered.
      expect(requestText(requests[0])).toContain("tools.deferred.plain(")
      expect(toolNames(requests[0])).toContain("direct_plain")
    }),
  )
})

describe("permissions-3-p2 V1 to V8: a whole-tool deny hides the tool at every door", () => {
  // §4.5: one row per source of the deny, every door at once. Each row also calls the denied agent and skill, which the
  // floor refuses. Mutation: build `hidden` from the agent's and session's rules only (today); the managed rows fail.
  const sources: ReadonlyArray<{ readonly name: string; readonly setup: Setup }> = [
    { name: "the person's document (V2)", setup: { user: { permissions: denies } } },
    { name: "the session's rules", setup: { permissions: denies } },
    { name: "the managed rules (V3, FU-M3-342)", setup: { managed: { permissions: denies } } },
    {
      name: "the managed agents.build.permissions (V4)",
      setup: { managed: { agents: { build: { permissions: denies } } } },
    },
  ]
  for (const source of sources)
    it.live(`a deny in ${source.name} hides each door, and a call to the denied agent or skill is refused`, () =>
      Effect.gen(function* () {
        const s = yield* start(source.setup)
        yield* s.push(
          calls(
            { id: "spawn", name: "Agent", input: { agent: "general", description: "probe", prompt: "probe" } },
            { id: "skill", name: "Skill", input: { id: "vis-skill" } },
          ),
          done(),
        )
        yield* s.prompt("try")
        const requests = yield* s.requests
        expect(offered(requests[0])).toEqual(none)
        expect(resultOf(requests[1], "spawn")).toMatch(REFUSED)
        expect(resultOf(requests[1], "skill")).toMatch(REFUSED)
      }),
    )

  // §2a A.4: the listings agree with `check`, whose policy stage refuses a call that an `experimental.policies` statement
  // names, the person's or the organization's (the managed settings file's statements are the organization's). One row
  // per source: the agent and the skill a statement refuses are left out of the listings, every other door is offered,
  // and the calls to them are refused. Mutation: build `hidden` from the rules alone (the round 1 code); the listings
  // then offer `general` and the skill.
  const refusals = {
    experimental: {
      policies: [
        { action: "permission", resource: "Agent:general", effect: "deny" },
        { action: "permission", resource: "Skill:vis-skill", effect: "deny" },
      ],
    },
  }
  for (const source of [
    { name: "the person's document", setup: { user: refusals } },
    { name: "the organization's managed settings", setup: { managed: refusals } },
  ] satisfies ReadonlyArray<{ readonly name: string; readonly setup: Setup }>)
    it.live(`a policy statement in ${source.name} leaves the agent and the skill it refuses out of the listings`, () =>
      Effect.gen(function* () {
        const s = yield* start(source.setup)
        yield* s.push(
          calls(
            { id: "spawn", name: "Agent", input: { agent: "general", description: "probe", prompt: "probe" } },
            { id: "skill", name: "Skill", input: { id: "vis-skill" } },
          ),
          done(),
        )
        yield* s.prompt("try")
        const requests = yield* s.requests
        expect(offered(requests[0])).toEqual({ ...all, agent: false, skill: false })
        expect(resultOf(requests[1], "spawn")).toMatch(REFUSED)
        expect(resultOf(requests[1], "skill")).toMatch(REFUSED)
      }),
    )

  // A policy is asked only about a name: a statement that refuses the shell as a whole, followed by one that allows part
  // of it, leaves the shell offered, as a list's deny of `*` followed by an allow hides nothing. The skill statement
  // beside them shows the policies are in force. Mutation: ask the policies about the tool as a whole (`*`) too; the
  // deny of `Bash:*` is then the last match and the shell is hidden.
  it.live("a policy that refuses a tool as a whole and then allows part of it leaves the tool offered", () =>
    Effect.gen(function* () {
      const s = yield* start({
        user: {
          experimental: {
            policies: [
              { action: "permission", resource: "Bash:*", effect: "deny" },
              { action: "permission", resource: "Bash:git *", effect: "allow" },
              { action: "permission", resource: "Skill:vis-skill", effect: "deny" },
            ],
          },
        },
      })
      expect(offered(yield* look(s))).toEqual({ ...all, skill: false })
    }),
  )

  // V4 only for that agent: the managed rules for another agent hide nothing from build.
  it.live("a managed agents.<name>.permissions deny for another agent hides nothing from this one", () =>
    Effect.gen(function* () {
      const s = yield* start({ managed: { agents: { plan: { permissions: denies } } } })
      expect(offered(yield* look(s))).toEqual(all)
    }),
  )

  // An agent's own built-in rules: Explore denies every tool it does not name, and the person's later allow cannot widen
  // it (§2.2: a top-level allow does not lift a built-in agent's deny), so no door shows. Mutation: combine the lists by
  // last match across lists (the person's allow then shows the shell).
  it.live("Explore's built-in deny hides each door, and the person's later allow does not show it", () =>
    Effect.gen(function* () {
      const s = yield* start({
        agent: "explore",
        user: { permissions: [rule("Bash", "*", "allow"), rule("direct_lookup", "*", "allow")] },
      })
      const seen = offered(yield* look(s))
      expect({
        shell: seen.shell,
        catalog: seen.catalog,
        mcp: seen.mcp,
        instructions: seen.instructions,
        agent: seen.agent,
      }).toEqual({ shell: false, catalog: false, mcp: false, instructions: false, agent: false })
    }),
  )

  // §2.5: a legacy list denies a tool wholly when its own last rule for the tool is a `*` deny, whatever another list
  // says after it. Mutation: decide visibility by last match over the merged lists (today); the project's allow then
  // shows the shell.
  it.live("a project's later allow does not show a tool the person's document denies wholly", () =>
    Effect.gen(function* () {
      const s = yield* start({
        user: { permissions: [rule("Bash", "*", "deny")] },
        project: { permissions: [rule("Bash", "*", "allow")] },
      })
      expect(offered(yield* look(s)).shell).toBe(false)
    }),
  )

  // V5 and V6, the controls: a deny with content hides nothing, and neither does a document whose last rule for the tool
  // allows after a `*` deny. The call the content deny names is refused when it is made, and nothing runs.
  it.live("controls: a deny with content, and a document's own later allow, hide nothing", () =>
    Effect.gen(function* () {
      const content = yield* start({ user: { permissions: [rule("Bash", "mkdir *", "deny")] } })
      const first = yield* look(content)
      expect(offered(first)).toEqual(all)
      yield* content.push(
        calls({ id: "mk", name: shellOf(first), input: { command: "mkdir refused-marker", description: "mkdir" } }),
        done(),
      )
      yield* content.prompt("make it")
      expect(resultOf((yield* content.requests).at(-1), "mk")).toMatch(REFUSED)
      expect(yield* Effect.promise(() => fs.readdir(content.repo))).not.toContain("refused-marker")

      const carved = yield* start({ user: { permissions: [rule("Bash", "*", "deny"), rule("Bash", "ls", "allow")] } })
      expect(offered(yield* look(carved))).toEqual(all)
    }),
  )
})

describe("permissions-3-p2 V1, V9, V10: a change applies from the next step", () => {
  // Test 11 (forced timing): the first prompt has run, and a second is admitted and waiting. What the server holds is
  // read first, then the managed file is rewritten and the watch told, and the next prompt runs only once the server
  // holds the new rules. Both steps of the first prompt offered the shell and the `general` agent and the call ran; the
  // waiting prompt's step offers neither. No question is asked. Mutation: cache the predicate for the session (the next
  // step then keeps the old list).
  it.live("a managed change hides the tool on the next step", () =>
    Effect.gen(function* () {
      const s = yield* start({ watch: true })
      const shell = shellOf(yield* look(s))
      yield* s.push(
        calls({ id: "run", name: shell, input: { command: "echo BEFORE-MARKER", description: "echo" } }),
        done(),
        done("waiting"),
      )
      yield* s.prompt("run it")
      yield* s.sessions.prompt({ sessionID: s.sessionID, text: "look again", resume: false })
      yield* Effect.flatten(
        s.fireManaged({ permissions: [rule("Bash", "*", "deny"), rule("Agent", "general", "deny")] }),
      )
      yield* s.sessions.resume(s.sessionID)
      yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"))
      const requests = yield* s.requests
      const after = requests[3]
      expect(requests).toHaveLength(4)
      expect(requests.slice(1, 3).map((request) => [offered(request).shell, offered(request).agent])).toEqual([
        [true, true],
        [true, true],
      ])
      expect(resultOf(requests[2], "run")).toContain("BEFORE-MARKER")
      expect([offered(after).shell, offered(after).agent]).toEqual([false, false])
      expect(yield* s.permission.forSession(s.sessionID)).toEqual([])
    }),
  )

  // V10 (forced): the change is fired before the next prompt's step makes its snapshot, and is not awaited first. That
  // step sees one whole set, the old or the new, never the shell from one and the agent listing from the other; the step
  // after the change settled sees the new set. Mutation: read the managed rules again for each door within one step.
  it.live("a change fired before a step's snapshot is read is seen whole by it and by the next step", () =>
    Effect.gen(function* () {
      const s = yield* start({ watch: true })
      expect(offered(yield* look(s))).toEqual(all)
      const settled = yield* s.fireManaged({
        permissions: [rule("Bash", "*", "deny"), rule("Agent", "general", "deny")],
      })
      const racing = offered(yield* look(s))
      yield* settled
      const next = offered(yield* look(s))
      expect(racing.shell).toBe(racing.agent)
      expect([next.shell, next.agent]).toEqual([false, false])
    }),
  )

  // V9: a deny that lands after a step's snapshot was made, while its model answer is held, leaves that step's list as
  // it was; the call it then makes to the tool is refused by `assert` and nothing runs, and the next step no longer
  // offers the tool. Forced: the model's answer is held at its start until the change has been read.
  it.live("a hidden tool's call is refused", () =>
    Effect.gen(function* () {
      const s = yield* start({ watch: true })
      const shell = shellOf(yield* look(s))
      const gate = yield* s.llm.gate()
      yield* s.push(
        calls({ id: "late", name: shell, input: { command: "mkdir hidden-marker", description: "mkdir" } }),
        done(),
      )
      yield* s.sessions.prompt({ sessionID: s.sessionID, text: "make it" })
      yield* gate.started
      yield* Effect.flatten(s.fireManaged({ permissions: [rule("Bash", "*", "deny")] }))
      yield* gate.release
      yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"))
      const requests = (yield* s.requests).slice(1)
      expect(offered(requests[0]).shell).toBe(true)
      expect(resultOf(requests[1], "late")).toMatch(REFUSED)
      expect(yield* Effect.promise(() => fs.readdir(s.repo))).not.toContain("hidden-marker")
      expect(offered(requests[1]).shell).toBe(false)
    }),
  )

  // V10, forced at the moment between the step's read of its rules and its listings: the session's own Permission is
  // wrapped so that the step's read, once it has answered, writes a managed deny of the shell and of `general` and waits
  // until the server holds it. Every door of that step still answers from the rules it read, so the shell and `general`
  // are both offered, and the next step offers neither. Mutation: have the agent listing read the rules again (the step
  // then lists `general` as withdrawn while it offers the shell).
  it.live("a change that lands just after a step read its rules reaches none of that step's doors", () =>
    Effect.gen(function* () {
      const s = yield* start({ watch: true })
      expect(offered(yield* look(s))).toEqual(all)
      const permission = s.permission as { -readonly [K in keyof Permission.Interface]: Permission.Interface[K] }
      const read = permission.hidden
      const change = { fired: false }
      permission.hidden = (sessionID, agent) =>
        read(sessionID, agent).pipe(
          Effect.tap(() => {
            if (change.fired) return Effect.void
            change.fired = true
            return Effect.flatten(
              s.fireManaged({ permissions: [rule("Bash", "*", "deny"), rule("Agent", "general", "deny")] }),
            ).pipe(Effect.orDie)
          }),
        )
      const racing = offered(yield* look(s))
      const next = offered(yield* look(s))
      expect(change.fired).toBe(true)
      expect([racing.shell, racing.agent]).toEqual([true, true])
      expect([next.shell, next.agent]).toEqual([false, false])
    }),
  )
})

describe("permissions-3-p2 §2a A3: a step's doors answer from the rules of the agent it runs as", () => {
  // Forced at the moment between the step's choice of its agent and its read of the rules: a session that names no agent
  // runs as the default the step chose (build), and the session's own Permission is wrapped so that the step's read
  // first makes `locked`, whose rules deny the shell, the default. The step still runs as build, so its doors answer from
  // build's rules and the shell is offered. The change is held in a scope that stays open to the end of the row (a
  // transform is removed when its scope closes), and the row reads back that `locked` is then the default. Mutation: read
  // the rules without the step's agent (the read then takes the new default's rules and hides the shell from a step that
  // runs as build).
  it.live("a default agent chosen after the step chose its agent does not hide that step's tools", () =>
    Effect.gen(function* () {
      const s = yield* start({
        user: {
          agents: { locked: { mode: "primary", description: "Locked", permissions: [rule("Bash", "*", "deny")] } },
        },
      })
      const created = yield* s.sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(s.repo) }),
        title: "no agent",
      })
      expect(created.agent).toBeUndefined()
      const permission = s.permission as { -readonly [K in keyof Permission.Interface]: Permission.Interface[K] }
      const read = permission.hidden
      const change = { fired: false }
      const scope = yield* Scope.make()
      permission.hidden = (sessionID, agent) =>
        Effect.gen(function* () {
          if (!change.fired) {
            change.fired = true
            yield* s
              .inLocation(
                Agent.Service.use((agents) => agents.transform((editor) => editor.default(Agent.ID.make("locked")))),
              )
              .pipe(Scope.provide(scope))
          }
          return yield* read(sessionID, agent)
        })
      const before = (yield* s.requests).length
      yield* s.push(done("no-agent"))
      yield* s.sessions.prompt({ sessionID: created.id, text: "look" })
      yield* s.sessions.wait(created.id).pipe(Effect.timeout("60 seconds"))
      const chosen = yield* s.inLocation(Agent.Service.use((agents) => agents.resolve()))
      yield* Scope.close(scope, Exit.void)
      expect({ fired: change.fired, default: chosen?.id }).toEqual({ fired: true, default: Agent.ID.make("locked") })
      expect(offered((yield* s.requests)[before]).shell).toBe(true)
    }),
  )
})

describe("permissions-3-p2 §4.1: hidden for a session that is gone", () => {
  // The class 7 row: `Permission.hidden` for a session that does not exist fails with the typed NotFound, as `check`
  // does, and never answers with a predicate that offers a tool a deny names.
  it.live("missing session", () =>
    Effect.gen(function* () {
      const s = yield* start({ user: { permissions: [rule("Bash", "*", "deny")] } })
      const known = yield* s.permission.hidden(s.sessionID, Agent.ID.make("build"))
      expect([known("Bash"), known("Read")]).toEqual([true, false])
      const missing = yield* Effect.exit(s.permission.hidden(Session.ID.make("ses_missing_visibility")))
      expect(Exit.isFailure(missing) && missing.cause.toString()).toContain("NotFoundError")
    }),
  )
})
