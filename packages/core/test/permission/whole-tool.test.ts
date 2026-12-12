import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Layer, Schedule } from "effect"
import { Form } from "@orbit/core/form"
import { Tool } from "@orbit/core/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import { calls, done, resultOf, rule, runner, toolNames, type Runner } from "../lib/permission-runner"

// permissions-17, the coordinator's decision of 12 December and its addendum after review round 5: a native rule that
// names a tool as a whole decides every call of that tool, whatever the tool asks itself. A whole-tool deny refuses the
// call (or leaves the tool out of the step), and a whole-tool ask asks for it, as the reference matches a rule to its
// tool. The table is built from the live tool registry of a runner, so every registered tool is a row (LSP, Execute,
// Glob, the MCP fixture server's tools, the Code Mode tools of Orbit's plugins, and any tool added later), and each row is
// driven through the runner: the rule is in the person's document, a prompt is admitted, the scripted model makes the
// call, and the real registry and `Permission` decide it. Each row also has a control with no rule, in which the same call
// is neither asked about nor refused, so a row cannot pass by a question the tool asks anyway.

const it = testEffect(Layer.empty)

// Each row starts three servers over new git repositories and runs one call in each.
setDefaultTimeout(CORE_STALL_LIMIT)

const named = path.join(import.meta.dir, "..", "fixture", "mcp-named.ts")
const servers = { docs: { type: "local", command: [process.execPath, named, "docs", "search,fetch"] } }
const files = {
  "repo/note.txt": "note\n",
  "repo/book.ipynb": JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
}

/** A server whose person's document holds `permissions`, with the MCP fixture server's tools registered. */
const serve = (permissions?: unknown) =>
  Effect.gen(function* () {
    const s = yield* runner({
      user: { shell: "bash", mcp: { servers }, ...(permissions === undefined ? {} : { permissions }) },
      files,
    })
    yield* s.registered("search", "fetch")
    return s
  })

// The input each tool is called with, where `{}` does not decode or would wait on something the row cannot give. A tool
// added later without an entry is called with `{}`; if that does not decode, its row fails until it gets one here.
const inputs = (repo: string): Readonly<Record<string, unknown>> => ({
  Agent: { agent: "explore", description: "look", prompt: "Look around." },
  AskUserQuestion: {
    questions: [
      {
        question: "Which one?",
        header: "Pick",
        multiSelect: false,
        options: [
          { label: "One", description: "the first" },
          { label: "Two", description: "the second" },
        ],
      },
    ],
  },
  Bash: { command: "echo whole", description: "say" },
  Edit: { file_path: path.join(repo, "note.txt"), old_string: "note", new_string: "edited" },
  EnterWorktree: { name: "whole" },
  ExitPlanMode: { plan: "Nothing to do." },
  Glob: { pattern: "*.txt" },
  Grep: { pattern: "note" },
  LSP: { action: "symbols", path: path.join(repo, "note.txt") },
  NotebookEdit: { notebook_path: path.join(repo, "book.ipynb"), mode: "insert", source: "1", cellType: "code" },
  Read: { file_path: path.join(repo, "note.txt") },
  Skill: { id: "nothing" },
  TaskCreate: { subject: "a task" },
  TaskOutput: { shellID: "none" },
  TaskStop: { shellID: "none" },
  TaskUpdate: { id: "1" },
  TaskWatch: { shellID: "none", pattern: "x" },
  TodoWrite: { todos: [] },
  WebFetch: { url: "http://127.0.0.1:9/", prompt: "read it" },
  WebSearch: { query: "orbit" },
  Workflow: { description: "nothing", script: "return 1" },
  Write: { file_path: path.join(repo, "written.txt"), content: "written\n" },
  Execute: { code: "return 1" },
  orbit_session_rename: { title: "renamed" },
  orbit_session_move: { directory: repo },
  orbit_read_mcp_resource: { server: "docs", uri: "docs://none" },
})

// A call a tool needs made in a step before its own: Edit changes only a file the session has read.
const before = (repo: string): Readonly<Record<string, { readonly name: string; readonly input: unknown }>> => ({
  Edit: { name: "Read", input: { file_path: path.join(repo, "note.txt") } },
})

interface Row {
  /** The tool's registry name, which the rule names. */
  readonly name: string
  /** The call the scripted model makes in the server whose repository is `repo`: the tool, or a script that calls it. */
  readonly call: (repo: string) => { readonly name: string; readonly input: unknown }
}

/**
 * The rows, read from the registry of a server with no rule: every tool the first step offers the model, every Code Mode
 * tool its catalog can hold, and Execute itself. What is left is the registry's tools that this session is not offered,
 * which the control test names.
 */
const rows = Effect.gen(function* () {
  const s = yield* serve()
  yield* s.push(done("look"))
  yield* s.prompt("look")
  const direct = toolNames((yield* s.requests)[0])
  const registered = yield* s.inLocation(Tool.Service.use((registry) => registry.list()))
  const row = (tool: (typeof registered)[number]): Row => ({
    name: tool.id,
    call: (repo) => {
      const input = inputs(repo)[tool.id] ?? {}
      if (direct.includes(tool.id)) return { name: tool.id, input }
      // A Code Mode tool is called from a script, by its namespace and name. A refusal throws, and so does a call of a
      // function the catalog does not hold.
      const at = `tools.${tool.options?.namespace}.${tool.name}`
      const code = `try { return await ${at}(${JSON.stringify(input)}) } catch (e) { return "THREW: " + (e && e.message) }`
      return { name: "Execute", input: { code } }
    },
  })
  const inCatalog = (tool: (typeof registered)[number]) =>
    tool.options?.codemode !== false && tool.options?.available === undefined
  const offered = registered.filter((tool) => direct.includes(tool.id) || inCatalog(tool))
  return {
    rows: [
      ...offered.map(row),
      { name: "Execute", call: (repo: string) => ({ name: "Execute", input: inputs(repo).Execute }) },
    ],
    left: registered.filter((tool) => !offered.includes(tool)),
  }
}).pipe(Effect.scoped)

const REFUSED = /"type":"permission\.rejected"|Permission denied|Subagent denied/
const MISSING = /THREW: Unknown tool /

/**
 * What became of one call in a step of its own: `asked once` (one question was put for it, which the row answered for
 * this once; a second would show as `asked 2 times`), `denied` (a rule refused it, or the step did not offer its tool, or
 * its Code Mode function was not in the catalog), or `other` (it ran, or failed for a reason of its own). A form the tool
 * shows (a question, a plan) is dismissed.
 */
const outcome = (s: Runner, row: Row) =>
  Effect.gen(function* () {
    const first = before(s.repo)[row.name]
    if (first !== undefined) yield* step(s, { id: "before", ...first }, () => Effect.void)
    const asked = { count: 0 }
    const at = yield* step(s, { id: "call", ...row.call(s.repo) }, () =>
      Effect.sync(() => {
        asked.count++
      }),
    )
    if (asked.count > 0) return asked.count === 1 ? "asked once" : `asked ${asked.count} times`
    const text = resultOf((yield* s.requests)[at + 1], "call") ?? ""
    if (REFUSED.test(text) || text.includes('"type":"tool.unknown"') || MISSING.test(text)) return "denied"
    return "other"
  })

/**
 * Runs `call` in a step of its own, answering every question for this once (`asked` is told of one put for the call) and
 * dismissing every form, and answers the number of model requests made before it.
 */
const step = (
  s: Runner,
  call: { readonly id: string; readonly name: string; readonly input: unknown },
  asked: () => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    yield* s.llm.serve(() => done(`done-${before}`))
    yield* s.push(calls(call))
    yield* s.sessions.prompt({ sessionID: s.sessionID, text: "go" })
    const answer = Effect.gen(function* () {
      const requests = yield* s.permission.forSession(s.sessionID)
      yield* Effect.forEach(
        requests,
        (request) =>
          (request.source?.id === call.id ? asked() : Effect.void).pipe(
            Effect.andThen(s.permission.reply({ requestID: request.id, reply: "once" }).pipe(Effect.ignore)),
          ),
        { discard: true },
      )
      yield* s.inLocation(
        Form.Service.use((forms) =>
          forms.list({ sessionID: s.sessionID }).pipe(
            Effect.flatMap((open) =>
              Effect.forEach(open, (form) => forms.cancel(form.id, { message: "dismissed" }).pipe(Effect.ignore), {
                discard: true,
              }),
            ),
          ),
        ),
      )
    }).pipe(Effect.repeat(Schedule.spaced("10 millis")), Effect.orDie)
    yield* Effect.raceFirst(s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"), Effect.orDie), answer)
    return before
  })

describe("permissions-17: a whole-tool rule decides every call of every registered tool (coordinator, 12 Dec)", () => {
  // The registry is read once; the rows run one after another.
  const found: { value?: Effect.Success<typeof rows> } = {}
  const table = Effect.suspend(() =>
    found.value === undefined
      ? rows.pipe(Effect.tap((value) => Effect.sync(() => (found.value = value))))
      : Effect.succeed(found.value),
  )

  // The table reaches the tools the decision names and every kind of gate a call can pass, so it cannot pass vacuously.
  // The registry's tools that this session is not offered are the browser's, which a session is offered only while a
  // browser is attached to it, and Patch, which is offered in place of Edit and Write only to a model that writes
  // patches; Patch asks as Edit with its own name, as Write does, which Write's row pins. A tool added later that this
  // session is not offered fails here until it has a row.
  it.live("control: the table holds every kind of tool, and leaves out only what this session is not offered", () =>
    Effect.gen(function* () {
      const value = yield* table
      const names = value.rows.map((row) => row.name)
      const kinds = [
        "LSP",
        "Execute",
        "Glob",
        "Read",
        "Write",
        "Workflow",
        "Bash",
        "TaskOutput",
        "docs_search",
        "orbit_models",
      ]
      expect({
        missing: kinds.filter((name) => !names.includes(name)),
        left: new Set(value.left.map((tool) => (tool.options?.permission === "browser" ? "browser" : tool.id))),
      }).toEqual({ missing: [], left: new Set(["Patch", "browser"]) })
    }),
  )

  // The rows are split over a few tests by their place in the table, so no test runs them all. Each ask is answered for
  // this once, and the tool's own questions in the call are not asked again by the same rule. Mutations: let
  // `Permission.assertTool` answer false without asking (drop the check): the ask rows of LSP and Execute then answer
  // `other`; let the answer pass no whole-tool ask (`answered` in match.ts false): the ask rows of Read, Bash, Glob,
  // Write and docs_search answer `asked 2 times`.
  const PARTS = 6
  Array.from({ length: PARTS }, (_, part) =>
    it.live(
      `every registered tool, part ${part + 1} of ${PARTS}: a whole-tool deny refuses, a whole-tool ask asks`,
      () =>
        Effect.gen(function* () {
          const value = yield* table
          const mine = value.rows.filter((_, index) => index % PARTS === part)
          const decided = yield* Effect.forEach(mine, (row) =>
            Effect.gen(function* () {
              const control = yield* Effect.scoped(Effect.flatMap(serve(), (s) => outcome(s, row)))
              const ask = yield* Effect.scoped(Effect.flatMap(serve({ ask: [row.name] }), (s) => outcome(s, row)))
              const deny = yield* Effect.scoped(Effect.flatMap(serve({ deny: [row.name] }), (s) => outcome(s, row)))
              return [row.name, { control, ask, deny }] as const
            }),
          )
          expect(Object.fromEntries(decided)).toEqual(
            Object.fromEntries(mine.map((row) => [row.name, { control: "other", ask: "asked once", deny: "denied" }])),
          )
        }),
    ),
  )

  // The reference's old names stand for the tools they were renamed to, for an ask as for a deny. Mutation: drop `Task`
  // from `PermissionRule.renamed`: its row then answers `other` for both.
  it.live("every old name the reference renamed: a deny refuses its tool's call and an ask asks", () =>
    Effect.gen(function* () {
      const value = yield* table
      const old = [
        ["Task", "Agent"],
        ["KillShell", "TaskStop"],
        ["AgentOutputTool", "TaskOutput"],
        ["BashOutputTool", "TaskOutput"],
      ] as const
      const decided = yield* Effect.forEach(old, ([name, tool]) =>
        Effect.gen(function* () {
          const row = value.rows.find((item) => item.name === tool)!
          const ask = yield* Effect.scoped(Effect.flatMap(serve({ ask: [name] }), (s) => outcome(s, row)))
          const deny = yield* Effect.scoped(Effect.flatMap(serve({ deny: [name] }), (s) => outcome(s, row)))
          return [name, { ask, deny }] as const
        }),
      )
      expect(Object.fromEntries(decided)).toEqual(
        Object.fromEntries(old.map(([name]) => [name, { ask: "asked once", deny: "denied" }])),
      )
    }),
  )

  // The answer to a whole-tool ask is the answer to that rule alone: an ask of Edit still asks Write's question about its
  // file, after the ask of Write was answered. Control: the ask of Write alone asks once (its row above). Mutation: let
  // the answer pass every whole-tool ask of the call's questions (`answered` in match.ts without the tool's own name);
  // Write is then asked once.
  it.live("an answered ask of Write does not answer an ask of Edit", () =>
    Effect.gen(function* () {
      const s = yield* serve({ ask: ["Write", "Edit"] })
      const write: Row = { name: "Write", call: (repo) => ({ name: "Write", input: inputs(repo).Write }) }
      expect(yield* outcome(s, write)).toBe("asked 2 times")
    }),
  )

  // A person who turns down the ask before a tool runs, with a message, gives the model that message. A Code Mode script
  // sees the registry gate's error, for a tool that asks for itself (the MCP fixture's tool, asked about as a whole first)
  // as for one that does not (a plugin's `orbit_models`). Mutation: give the gate's error the refusal's own message
  // (`Tool.Error` in the registry gate): neither script sees the person's message.
  it.live("turning a whole-tool ask down with a message gives a Code Mode script the message", () =>
    Effect.gen(function* () {
      const value = yield* table
      const results = yield* Effect.forEach(["orbit_models", "docs_search"], (name) =>
        Effect.scoped(
          Effect.gen(function* () {
            const row = value.rows.find((item) => item.name === name)!
            const s = yield* serve({ ask: [name] })
            const before = (yield* s.requests).length
            yield* s.llm.serve(() => done(`done-${before}`))
            yield* s.push(calls({ id: "call", ...row.call(s.repo) }))
            yield* s.sessions.prompt({ sessionID: s.sessionID, text: "go" })
            const request = yield* s.asked
            yield* s.permission.reply({ requestID: request.id, reply: "reject", message: "Use Glob instead." })
            yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"), Effect.orDie)
            return [name, resultOf((yield* s.requests)[before + 1], "call")] as const
          }),
        ),
      )
      expect(Object.fromEntries(results)).toEqual({
        orbit_models: "THREW: Use Glob instead.",
        docs_search: "THREW: Use Glob instead.",
      })
    }),
  )

  // An MCP tool asks for itself under its own name, and a native rule names it in the `mcp__server__tool` form too, or by
  // its server alone. The ask before the tool runs answers the tool's own question, so the call is asked once. Mutations:
  // ask before the tool runs without the tool's MCP identity (`Permission.assertTool`): never asked; do not tell the
  // tool's question that the call was asked (`toolAsked` in `withCall` or `factsOf`, `asked` in the runtime): asked twice.
  it.live("a whole-tool ask of an MCP tool in the mcp__ form asks once", () =>
    Effect.gen(function* () {
      const row = (yield* table).rows.find((item) => item.name === "docs_search")!
      const decided = (permissions: unknown) =>
        Effect.scoped(Effect.flatMap(serve(permissions), (s) => outcome(s, row)))
      expect({
        tool: yield* decided({ ask: ["mcp__docs__search"] }),
        server: yield* decided({ ask: ["mcp__docs"] }),
      }).toEqual({ tool: "asked once", server: "asked once" })
    }),
  )

  // Only a native deny or ask of the tool as a whole has the call asked about before the tool runs. A legacy rule of the
  // whole tool, a native rule with content, a native allow and a native rule of another tool leave the call to the tool's
  // own question, which asks once (a native rule's content names every file, so the own question asks for it). Mutations
  // (`Permission.assertTool`): take a legacy rule, a rule with content, an allow or a rule of any tool as naming the tool,
  // or ask whatever the rules name: Read is then asked twice.
  it.live(
    "a legacy rule, a rule with content, an allow and another tool's rule leave the call to its own question",
    () =>
      Effect.gen(function* () {
        const read: Row = { name: "Read", call: (repo) => ({ name: "Read", input: inputs(repo).Read }) }
        const decided = (permissions: unknown) =>
          Effect.scoped(Effect.flatMap(serve(permissions), (s) => outcome(s, read)))
        expect({
          legacy: yield* decided([rule("Read", "*", "ask")]),
          content: yield* decided({ ask: ["Read(**)"] }),
          allow: yield* decided({ allow: ["Read"], ask: ["Read(**)"] }),
          other: yield* decided({ ask: ["Read(**)"], deny: ["WebFetch"] }),
        }).toEqual({ legacy: "asked once", content: "asked once", allow: "asked once", other: "asked once" })
      }),
  )
})
