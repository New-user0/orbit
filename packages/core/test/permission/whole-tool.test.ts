import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schedule } from "effect"
import { Form } from "@orbit/core/form"
import { Permission } from "@orbit/core/permission"
import { Tool } from "@orbit/core/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import {
  calls,
  done,
  resultOf,
  rule,
  runner,
  slashed,
  toolNames,
  type Runner,
  type Setup,
} from "../lib/permission-runner"

// permissions-17, the coordinator's decisions of 12 December: a native rule that names a tool as a whole decides every
// call of that tool, whatever the tool asks itself. A whole-tool deny refuses the call (or leaves the tool out of the
// step), and a whole-tool ask asks for it, as the reference matches a rule to its tool. The ask is the tool's own question,
// with what the call does on it (the file, the diff, the URL, the pattern, the command), and no allow rule, grant or mode
// answers it; a tool that puts no question of its own (Execute) is asked about once before it runs, as the registry asks
// for a tool that does not ask for itself (class 8). The table is built from the live tool registry of a runner, so every
// registered tool is a row (LSP, Execute, Glob, the MCP fixture server's tools, the Code Mode tools of Orbit's plugins,
// and any tool added later), and each row is driven through the runner: the rule is in the person's document, a prompt
// is admitted, the scripted model makes the call, and the real registry and `Permission` decide it. Each row also has a
// control with no rule, in which the same call is neither asked about nor refused, so a row cannot pass by a question the
// tool asks anyway.

const it = testEffect(Layer.empty)

// Each row starts four servers over new git repositories and runs one call in each.
setDefaultTimeout(CORE_STALL_LIMIT)

const named = path.join(import.meta.dir, "..", "fixture", "mcp-named.ts")
const servers = { docs: { type: "local", command: [process.execPath, named, "docs", "search,fetch"] } }
const files = {
  "repo/note.txt": "note\n",
  "repo/book.ipynb": JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
  "outside/far.txt": "far\n",
  // A folder of the project that `cd sub` changes to, which asks nothing of its own.
  "repo/sub/.keep": "",
  "config/skills/whole-skill/SKILL.md": "---\nname: whole-skill\ndescription: a skill\n---\nwhole skill body\n",
}

/** A server whose person's document holds `permissions`, with the MCP fixture server's tools registered. */
const serve = (permissions?: unknown, more: Partial<Setup> = {}) =>
  Effect.gen(function* () {
    const s = yield* runner({
      ...more,
      user: { shell: "bash", mcp: { servers }, ...(permissions === undefined ? {} : { permissions }), ...more.user },
      files,
    })
    yield* s.registered("search", "fetch")
    return s
  })

// The input each tool is called with, where `{}` does not decode or would wait on something the row cannot give. A tool
// added later without an entry is called with `{}`; if that does not decode, its row fails until it gets one here. Each
// call does something, so a tool that asks only for what does something is asked: the workflow starts an agent and the
// skill is one the session has.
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
  Skill: { id: "whole-skill" },
  TaskCreate: { subject: "a task" },
  TaskOutput: { shellID: "none" },
  TaskStop: { shellID: "none" },
  TaskUpdate: { id: "1" },
  TaskWatch: { shellID: "none", pattern: "x" },
  TodoWrite: { todos: [] },
  WebFetch: { url: "http://127.0.0.1:9/", prompt: "read it" },
  WebSearch: { query: "orbit" },
  Workflow: {
    description: "look",
    script: 'return await tools.agent({ description: "look", prompt: "Look around.", agent: "explore" })',
  },
  Write: { file_path: path.join(repo, "written.txt"), content: "written\n" },
  Execute: { code: "return 1" },
  orbit_session_rename: { title: "renamed" },
  orbit_session_move: { directory: repo },
  orbit_read_mcp_resource: { server: "docs", uri: "docs://none" },
})

// A call a tool needs made in a step before its own: Edit and NotebookEdit change only a file the session has read.
const before = (repo: string): Readonly<Record<string, { readonly name: string; readonly input: unknown }>> => ({
  Edit: { name: "Read", input: { file_path: path.join(repo, "note.txt") } },
  NotebookEdit: { name: "Read", input: { file_path: path.join(repo, "book.ipynb") } },
})

interface Row {
  /** The tool's registry name, which the rule names. */
  readonly name: string
  /** The action the tool puts its own question under, or `false` when it puts none (`Tool.Options.asks`). */
  readonly asks: string | false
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
    asks: tool.options?.asks ?? tool.options?.permission ?? tool.id,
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
  // Execute is the session's own Code Mode tool, which the registry does not list. It puts no question of its own.
  const execute: Row = {
    name: "Execute",
    asks: false,
    call: (repo) => ({ name: "Execute", input: inputs(repo).Execute }),
  }
  return {
    rows: [...offered.map(row), execute],
    left: registered.filter((tool) => !offered.includes(tool)),
  }
}).pipe(Effect.scoped)

const REFUSED = /"type":"permission\.rejected"|Permission denied|Subagent denied/
const MISSING = /THREW: Unknown tool /

/** What an approval shows a person, with the server's folders written as `{root}` so two servers compare. */
type Shown = {
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly metadata?: unknown
  readonly revisable?: boolean
}

/**
 * What became of one call in a step of its own, and what each question put for it showed: `asked once` (one question
 * was put for it, which the row answered for this once; a second would show as `asked 2 times`), `denied` (a rule refused
 * it, or the step did not offer its tool, or its Code Mode function was not in the catalog), or `other` (it ran, or
 * failed for a reason of its own). A form the tool shows (a question, a plan) is dismissed.
 */
const decide = (s: Runner, row: Row, reply: "once" | "always" = "once") =>
  Effect.gen(function* () {
    const first = before(s.repo)[row.name]
    if (first !== undefined) yield* step(s, { id: "before", ...first }, "once", () => Effect.void)
    const roots = yield* Effect.promise(() => fs.realpath(s.root)).pipe(Effect.map((real) => [s.root, real]))
    const shown: Shown[] = []
    const at = yield* step(s, { id: "call", ...row.call(s.repo) }, reply, (request) =>
      Effect.sync(() => void shown.push(written(roots, request))),
    )
    if (shown.length > 0) return { outcome: shown.length === 1 ? "asked once" : `asked ${shown.length} times`, shown }
    const text = resultOf((yield* s.requests)[at + 1], "call") ?? ""
    if (REFUSED.test(text) || text.includes('"type":"tool.unknown"') || MISSING.test(text))
      return { outcome: "denied", shown }
    return { outcome: "other", shown }
  })

const outcome = (s: Runner, row: Row) => decide(s, row).pipe(Effect.map((result) => result.outcome))

// What a request shows, with every spelling of the server's folder written `{root}`: the folder as made and as the disk
// has it, each with its own separators and with forward slashes, as JSON writes them.
function written(roots: ReadonlyArray<string>, request: Permission.Request): Shown {
  const text = JSON.stringify({
    action: request.action,
    resources: request.resources,
    metadata: request.metadata,
    revisable: request.revisable,
  })
  const spellings = roots.flatMap((root) => [JSON.stringify(root).slice(1, -1), slashed(root)])
  // A notebook cell the call inserts gets a new random id, which two runs of a call cannot share.
  const cells = spellings
    .reduce((value, spelling) => value.replaceAll(spelling, "{root}"), text)
    .replace(/\\"id\\": \\"[0-9a-f]{8}\\"/g, '\\"id\\": \\"{cell}\\"')
  return JSON.parse(cells)
}

/**
 * Runs `call` in a step of its own, answering every question with `reply` (`asked` is told of each one put for the
 * call) and dismissing every form, and answers the number of model requests made before it.
 */
const step = (
  s: Runner,
  call: { readonly id: string; readonly name: string; readonly input: unknown },
  reply: "once" | "always",
  asked: (request: Permission.Request) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    const seen = new Set<string>()
    yield* s.llm.serve(() => done(`done-${before}`))
    yield* s.push(calls(call))
    yield* s.sessions.prompt({ sessionID: s.sessionID, text: "go" })
    const answer = Effect.gen(function* () {
      const requests = yield* s.permission.forSession(s.sessionID)
      yield* Effect.forEach(
        requests.filter((request) => !seen.has(request.id)),
        (request) =>
          Effect.sync(() => seen.add(request.id)).pipe(
            Effect.andThen(request.source?.id === call.id ? asked(request) : Effect.void),
            Effect.andThen(s.permission.reply({ requestID: request.id, reply }).pipe(Effect.ignore)),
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

  // The rows are split over a few tests by their place in the table, so no test runs them all. For each tool a
  // whole-tool deny refuses its call and a whole-tool ask asks once, and the question the ask puts shows what the
  // question of a rule naming everything the call does shows (a legacy ask of `*` under the action the tool asks under):
  // the file, the diff, the pattern, the URL, the command, the arguments (class 8). A tool that puts no question of its
  // own is asked about as the registry asks for a tool that does not ask for itself: its action, on `*`. Mutations:
  // ask before every tool that asks for itself with `<Tool> *` and no metadata (the round-5 pre-ask): the shown cells of
  // Read, Edit, Write, Glob, Grep, WebFetch, Bash and the MCP tool differ; drop `asks: false` from Execute or
  // `asks: "Read"` from LSP: their ask rows answer `other`.
  const PARTS = 8
  Array.from({ length: PARTS }, (_, part) =>
    it.live(
      `every registered tool, part ${part + 1} of ${PARTS}: a whole-tool deny refuses, a whole-tool ask asks with what the call does`,
      () =>
        Effect.gen(function* () {
          const value = yield* table
          const mine = value.rows.filter((_, index) => index % PARTS === part)
          const run = (row: Row, permissions: unknown) =>
            Effect.scoped(Effect.flatMap(serve(permissions), (s) => decide(s, row)))
          const decided = yield* Effect.forEach(mine, (row) =>
            Effect.gen(function* () {
              const control = yield* run(row, undefined)
              const ask = yield* run(row, { ask: [row.name] })
              const deny = yield* run(row, { deny: [row.name] })
              const pattern = row.asks === false ? undefined : yield* run(row, [rule(row.asks, "*", "ask")])
              return [
                [row.name, { control: control.outcome, ask: ask.outcome, deny: deny.outcome, shown: ask.shown }],
                [
                  row.name,
                  {
                    control: "other",
                    ask: "asked once",
                    deny: "denied",
                    shown: pattern?.shown ?? [{ action: row.name, resources: ["*"], metadata: {} }],
                  },
                ],
              ] as const
            }),
          )
          expect(Object.fromEntries(decided.map((item) => item[0]))).toEqual(
            Object.fromEntries(decided.map((item) => item[1])),
          )
        }),
    ),
  )

  // What the approval of a whole-tool ask shows, cell by cell, for the tools whose question carries a place, a diff, a
  // pattern, a URL or a command (class 8). The Read and Edit cells are the rows of the approval matrix that the terminal
  // UI and Mini draw (`approval-matrix-pinned.json`, `packages/tui/test/approval-matrix.test.tsx`). A shell command that
  // asks nothing of its own (an assignment) is asked about as a whole, with the command and its folder. Mutation: ask
  // before the tool runs with `<Tool> *` and no metadata: every cell differs.
  it.live("the approval of a whole-tool ask shows the file, the diff, the pattern, the URL and the command", () =>
    Effect.gen(function* () {
      const value = yield* table
      const pinned: ReadonlyArray<{ readonly id: string; readonly request: Shown }> = yield* Effect.promise(() =>
        Bun.file(path.join(import.meta.dir, "..", "fixture", "approval-matrix-pinned.json")).json(),
      )
      const cell = (name: string, input?: unknown) =>
        Effect.gen(function* () {
          const row = value.rows.find((item) => item.name === name)!
          const called: Row = input === undefined ? row : { ...row, call: () => ({ name: row.call("").name, input }) }
          const result = yield* Effect.scoped(Effect.flatMap(serve({ ask: [name] }), (s) => decide(s, called)))
          // Every path these calls show is one of the repository's, written with forward slashes as the fixture is.
          const text = JSON.stringify(result.shown).replaceAll("\\\\", "/").replaceAll("{root}/repo", "{project}")
          return JSON.parse(text) as Shown[]
        })
      const read = yield* cell("Read")
      const edit = yield* cell("Edit")
      const write = yield* cell("Write")
      const notebook = yield* cell("NotebookEdit")
      const glob = yield* cell("Glob")
      const grep = yield* cell("Grep")
      const web = yield* cell("WebFetch")
      const bash = yield* cell("Bash")
      const assignment = yield* cell("Bash", { command: "x=1", description: "set" })
      const lsp = yield* cell("LSP")
      const request = (id: string) => pinned.find((row) => row.id === id)?.request
      expect({
        read,
        edit,
        write: write.map((item) => ({
          action: item.action,
          revisable: item.revisable,
          patch: patchOf(item).includes("+written"),
        })),
        notebook: notebook.map((item) => ({ action: item.action, patch: patchOf(item).includes('"source"') })),
        glob: glob.map((item) => item.resources),
        grep: grep.map((item) => item.resources),
        web: web.map((item) => ({ resources: item.resources, metadata: item.metadata })),
        bash: bash.map((item) => ({ resources: item.resources, workdir: workdirOf(item) })),
        assignment: assignment.map((item) => ({ resources: item.resources, workdir: workdirOf(item) })),
        lsp: lsp.map((item) => ({ action: item.action, metadata: item.metadata })),
      }).toEqual({
        read: [request("Read/whole-tool ask")!],
        edit: [{ ...request("Edit/whole-tool ask")!, revisable: true }],
        write: [{ action: "Edit", revisable: true, patch: true }],
        notebook: [{ action: "Edit", patch: true }],
        glob: [["*.txt"]],
        grep: [["note"]],
        web: [
          {
            resources: expect.arrayContaining(["http://127.0.0.1:9/"]),
            metadata: expect.objectContaining({ url: "http://127.0.0.1:9/", method: "GET" }),
          },
        ],
        bash: [{ resources: ["echo whole"], workdir: "{project}" }],
        assignment: [{ resources: ["x=1"], workdir: "{project}" }],
        lsp: [{ action: "Read", metadata: { paths: ["{project}/note.txt"] } }],
      })
    }),
  )

  // No allow rule, grant or mode answers the question of a whole-tool ask without a person, and a deny still wins. A
  // Read of a file outside the project puts the folder question nobody wrote, which an "always" and bypass answer (the
  // controls), beside the Read question that `ask: ["Read"]` asks: the "always" given to both questions answers the folder
  // one for the next call, and bypass answers it, but the Read question is still asked. An allow of Read in the project's
  // document, and a deny of Read beside the ask, decide a Read in the project. Mutations: let a native whole-tool ask be
  // lifted as the question nobody wrote is (`PermissionMatch.liftable`): the allow and "always" cells answer `other`; let
  // a mode lift an ask someone wrote (`unwritten` in `lifts` and `explicit` in `outcome`, in `Permission`, together): the
  // bypass cell does.
  it.live("an allow, a grant or a mode does not answer a whole-tool ask, and a deny beside it refuses", () =>
    Effect.gen(function* () {
      const read = (yield* table).rows.find((item) => item.name === "Read")!
      const far: Row = {
        name: "Read",
        asks: "Read",
        call: (repo) => ({ name: "Read", input: { file_path: path.join(repo, "..", "outside", "far.txt") } }),
      }
      const run = (row: Row, permissions: unknown, more: Partial<Setup> = {}) =>
        Effect.scoped(Effect.flatMap(serve(permissions, more), (s) => outcome(s, row)))
      const twice = (permissions: unknown) =>
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* serve(permissions)
            const first = yield* decide(s, far, "always")
            const second = yield* decide(s, far)
            return [first.outcome, second.outcome]
          }),
        )
      const bypass = { user: { permission_mode: "bypass" } }
      expect({
        outside: yield* run(far, undefined),
        "always alone": yield* twice(undefined),
        always: yield* twice({ ask: ["Read"] }),
        "bypass alone": yield* run(far, undefined, bypass),
        bypass: yield* run(far, { ask: ["Read"] }, bypass),
        allow: yield* run(read, { ask: ["Read"] }, { project: { permissions: { allow: ["Read"] } } }),
        deny: yield* run(read, { deny: ["Read"], ask: ["Read"] }),
      }).toEqual({
        outside: "asked once",
        "always alone": ["asked once", "other"],
        always: ["asked 2 times", "asked once"],
        "bypass alone": "other",
        bypass: "asked once",
        allow: "asked once",
        deny: "denied",
      })
    }),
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

  // A person who turns down a whole-tool ask with a message gives the model that message. A Code Mode script sees it as
  // the error of the call, for a tool that asks for itself (the MCP fixture's tool, whose own question is the ask) as for
  // one that does not (a plugin's `orbit_models`, which the registry gate asks about). Mutations: give the gate's error the
  // refusal's own message (`Tool.Error` in the registry gate), or the MCP tool's (`ToolFailure` in tool/mcp.ts): that
  // script does not see the person's message.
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
  // its server alone, by the server and tool its question carries. Mutation: leave the MCP identity off the tool's
  // question (`mcp` in tool/mcp.ts): never asked.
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

  // A call that puts no question of its own (Execute's, a shell assignment) is asked about before it runs only when a
  // native rule of its tool denies or asks it: a whole-tool ask asks, a rule for the assignment asks for it, a rule with
  // content that the Execute call's `*` does not meet and an allow leave it unasked. A legacy rule of the whole tool,
  // alone or beside a native rule of another tool, leaves it unasked too. Mutations (`Permission.nativelyAsked`): take a
  // legacy rule as one of the tool's: the legacy cell is asked; take a native rule of any tool: the cell of the legacy
  // rule beside another tool's native rule is asked; leave out the command's own rule (only a rule of the whole shell):
  // the assignment's rule cell answers `other`; keep the spaces around the command (`ShellGuard.prepare`): the rule no
  // longer meets the spaced assignment.
  it.live("only a native rule naming its tool asks about a call that puts no question of its own", () =>
    Effect.gen(function* () {
      const execute = (yield* table).rows.find((item) => item.name === "Execute")!
      const assigning = (command: string): Row => ({
        name: "Bash",
        asks: "Bash",
        call: () => ({ name: "Bash", input: { command, description: "set" } }),
      })
      const assignment = assigning("x=1")
      const decided = (row: Row, permissions: unknown, more: Partial<Setup> = {}) =>
        Effect.scoped(Effect.flatMap(serve(permissions, more), (s) => outcome(s, row)))
      expect({
        legacy: yield* decided(execute, [rule("Execute", "*", "ask")]),
        "legacy beside another tool's native rule": yield* decided(execute, [rule("Execute", "*", "ask")], {
          project: { permissions: { ask: ["Read"] } },
        }),
        content: yield* decided(execute, { ask: ["Execute(return 1)"] }),
        allow: yield* decided(execute, { allow: ["Execute"] }),
        other: yield* decided(execute, { ask: ["Read"] }),
        whole: yield* decided(execute, { ask: ["Execute"] }),
        assignment: yield* decided(assignment, undefined),
        "assignment's rule": yield* decided(assignment, { ask: ["Bash(x=1)"] }),
        "assignment's rule, spaces around the command": yield* decided(assigning("  x=1 \n"), { ask: ["Bash(x=1)"] }),
        "another command's rule": yield* decided(assignment, { ask: ["Bash(y=2)"] }),
      }).toEqual({
        legacy: "other",
        "legacy beside another tool's native rule": "other",
        content: "other",
        allow: "other",
        other: "other",
        whole: "asked once",
        assignment: "other",
        "assignment's rule": "asked once",
        "assignment's rule, spaces around the command": "asked once",
        "another command's rule": "other",
      })
    }),
  )

  // Review round 7 of p1 (class 7/8, a native rule changes the decision of a call it does not match): a call that puts no
  // question of its own is asked about only when a native rule of its tool decides it on its own (`nativelyAsked`). A
  // native rule that does not meet the call (an unrelated deny, any allow) never puts it in front of the other lists: the
  // Plan agent's mode ask, a legacy whole ask, an agent's ask of `*`. A native rule that meets it still asks or refuses,
  // under Plan and build alike. Every cell runs through the runner: the rule in the document, a prompt, the scripted
  // call, the real registry and `Permission`. Mutations (`Permission.nativelyAsked`): count any native rule naming the
  // tool (round 6's check): the Plan cells with an unrelated deny or allow, the build cell beside a legacy ask and the
  // Execute allow of other content are asked; decide with every list, not the native rules alone: the Plan cells with no
  // rule are asked; count a native allow: the cells of an allow the call meets (the command's, the whole Execute) are
  // asked; count the fallthrough: every cell of a rule the call does not meet is asked.
  it.live("a native rule that does not meet a call that asks nothing puts no question to it, in Plan mode too", () =>
    Effect.gen(function* () {
      const execute = (yield* table).rows.find((item) => item.name === "Execute")!
      const shell = (command: string): Row => ({
        name: "Bash",
        asks: "Bash",
        call: () => ({ name: "Bash", input: { command, description: "inert" } }),
      })
      const inert = ["x=1", "# note", "cd sub"]
      // Every inert command in one server with `permissions` (the person's document) and `more`, one step each.
      const each = (permissions: unknown, more: Partial<Setup> = {}) =>
        Effect.scoped(
          Effect.gen(function* () {
            const s = yield* serve(permissions, more)
            const decided = yield* Effect.forEach(inert, (command) =>
              outcome(s, shell(command)).pipe(Effect.map((value) => [command, value] as const)),
            )
            return Object.fromEntries(decided)
          }),
        )
      const one = (row: Row, permissions: unknown, more: Partial<Setup> = {}) =>
        Effect.scoped(Effect.flatMap(serve(permissions, more), (s) => outcome(s, row)))
      const plan = { agent: "plan" }
      const unasked = Object.fromEntries(inert.map((command) => [command, "other"]))
      // An agent whose own list asks about every call.
      const asker = {
        agent: "asker",
        user: { agents: { asker: { description: "asks", permissions: [rule("*", "*", "ask")] } } },
      }
      expect({
        "plan, no rule": yield* each(undefined, plan),
        "plan, native unrelated deny": yield* each({ deny: ["Bash(rm:*)"] }, plan),
        "plan, native unrelated allow": yield* each({ allow: ["Bash(npm test)"] }, plan),
        "plan, legacy deny": yield* each([rule("Bash", "rm *", "deny")], plan),
        "build, legacy whole ask beside a native unrelated deny": yield* each(
          { deny: ["Bash(rm:*)"] },
          { project: { permissions: [rule("Bash", "*", "ask")] } },
        ),
        "plan, native whole ask": yield* one(shell("x=1"), { ask: ["Bash"] }, plan),
        "plan, native ask of the command": yield* one(shell("x=1"), { ask: ["Bash(x=1)"] }, plan),
        "plan, native deny of the command": yield* one(shell("cd sub"), { deny: ["Bash(cd:*)"] }, plan),
        "build, native whole ask": yield* one(shell("x=1"), { ask: ["Bash"] }),
        "build, native ask of the command": yield* one(shell("x=1"), { ask: ["Bash(x=1)"] }),
        "build, native deny of the command": yield* one(shell("cd sub"), { deny: ["Bash(cd:*)"] }),
        "build, legacy whole ask beside a native allow of the command": yield* one(
          shell("x=1"),
          { allow: ["Bash(x=1)"] },
          { project: { permissions: [rule("Bash", "*", "ask")] } },
        ),
        "Execute, agent asks everything, no rule": yield* one(execute, undefined, asker),
        "Execute, agent asks everything, native allow of other content": yield* one(
          execute,
          { allow: ["Execute(x)"] },
          asker,
        ),
        "Execute, agent asks everything, native whole allow": yield* one(execute, { allow: ["Execute"] }, asker),
        "Execute, agent asks everything, native whole ask": yield* one(execute, { ask: ["Execute"] }, asker),
      }).toEqual({
        "plan, no rule": unasked,
        "plan, native unrelated deny": unasked,
        "plan, native unrelated allow": unasked,
        "plan, legacy deny": unasked,
        "build, legacy whole ask beside a native unrelated deny": unasked,
        "plan, native whole ask": "asked once",
        "plan, native ask of the command": "asked once",
        "plan, native deny of the command": "denied",
        "build, native whole ask": "asked once",
        "build, native ask of the command": "asked once",
        "build, native deny of the command": "denied",
        "build, legacy whole ask beside a native allow of the command": "other",
        "Execute, agent asks everything, no rule": "other",
        "Execute, agent asks everything, native allow of other content": "other",
        "Execute, agent asks everything, native whole allow": "other",
        "Execute, agent asks everything, native whole ask": "asked once",
      })
    }),
  )
})

// The diff of the first file a question shows.
function patchOf(item: Shown) {
  const files = (item.metadata as { files?: ReadonlyArray<{ patch?: string }> } | undefined)?.files ?? []
  return files[0]?.patch ?? ""
}

// The folder a shell question shows.
function workdirOf(item: Shown) {
  return (item.metadata as { workdir?: string } | undefined)?.workdir
}
