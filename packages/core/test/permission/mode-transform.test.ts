import { describe, expect, setDefaultTimeout, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Form } from "@orbit/core/form"
import { Permission } from "@orbit/core/permission"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Session } from "@orbit/core/session"
import { Tool } from "@orbit/core/tool"
import { WebSearch } from "@orbit/core/websearch"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { shortName } from "../fixture/short-name"
import { testEffect } from "../lib/effect"
import {
  agentRules,
  agentsKnown,
  build,
  callTool,
  DONT_ASK,
  editTraits,
  inSession,
  isPostureRule,
  kind,
  modeOf,
  type Outcome,
  postureRule,
  project,
  select,
  type TraitInput,
  until,
} from "../lib/permission-mode-transform"
import { waitForCodeModeTool, waitForTool } from "../lib/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-7-p1: the mode transform. A mode changes what Permission decides at evaluation time and never rewrites a
// rule: bypass and accept-edits lift only an ask that nobody wrote (the fallthrough, the built-in default ask, a
// posture-marked rule), every other ask stays, and don't-ask turns what is still an ask after the plugin hooks and the
// managed layer into a refusal. Each test runs the real Session, the real Location services and the real managed settings
// files over a real repository, so the mode reaches Permission as a server's does. Plan is unchanged until
// permissions-7-p2, so it has no column here.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository and creates one root session per mode. T2 and T7 also run real
// tools, which start shell processes and an MCP server.
setDefaultTimeout(CORE_STALL_LIMIT)

type Mode = "default" | "accept-edits" | "bypass" | "dont-ask"
const MODES: ReadonlyArray<Mode> = ["default", "accept-edits", "bypass", "dont-ask"]
type Decision = typeof Permission.Effect.Type

const rule = (action: string, resource: string, effect: Decision): Permission.Rule => ({ action, resource, effect })

/** One root session per mode, each started in it as `--permission-mode` starts one. */
const roots = Effect.fn("roots")(function* (location: Location.Ref, permissions?: Permission.Ruleset) {
  const sessions = yield* Session.Service
  const entries = yield* Effect.forEach(MODES, (mode) =>
    sessions
      .create({ location, permissionMode: mode, permissions, allowBypass: true })
      .pipe(Effect.map((created) => [mode, created.id] as const)),
  )
  return Object.fromEntries(entries) as Record<Mode, Session.ID>
})

/** `ask` on the session's Location: the effect, and the question it left pending, which is then rejected. */
const decide = Effect.fn("decide")(function* (input: TraitInput) {
  return yield* inSession(
    input.sessionID,
    Effect.gen(function* () {
      const permission = yield* Permission.Service
      const result = yield* permission.ask(input)
      const pending = yield* permission.get(result.id)
      if (pending) yield* permission.reply({ requestID: result.id, reply: "reject" })
      return { effect: result.effect, pending }
    }),
  )
})

describe("permissions-7 T1: the mode table", () => {
  // Every mode × every source of a decision, on the real Permission node. Default is the control. Mutations: lift an
  // explicit ask in bypass (the written, .env and session rows read allow); drop the `requiresUserInteraction` check (its
  // row reads allow in bypass); run the lift after the managed layer (the managed row reads allow); read missing traits
  // as an edit's (the no-traits row reads allow); let a mode lift an `escaped` place (that row reads allow).
  type Row = {
    readonly name: string
    readonly input: Omit<TraitInput, "sessionID">
    /** Asked from the roots that carry a session ask rule. */
    readonly sessionRule?: true
    readonly expected: Readonly<Record<Mode, Decision>>
  }
  const lifted = (acceptEdits: Decision): Record<Mode, Decision> => ({
    default: "ask",
    "accept-edits": acceptEdits,
    bypass: "allow",
    "dont-ask": "deny",
  })
  const kept: Record<Mode, Decision> = { default: "ask", "accept-edits": "ask", bypass: "ask", "dont-ask": "deny" }
  const edit = (agent: string, resource: string, extra: Partial<TraitInput> = {}) => ({
    action: "Edit",
    resources: [resource],
    agent: Agent.ID.make(agent),
    traits: editTraits,
    ...extra,
  })

  const table = (elsewhere: string): ReadonlyArray<Row> => [
    {
      name: "the fallthrough ask of an edit inside the project",
      input: edit("t-none", "notes.txt"),
      expected: lifted("allow"),
    },
    {
      name: "the built-in default ask for a folder outside the project",
      input: {
        action: "external_directory",
        resources: [path.join(elsewhere, "*")],
        agent: build,
        traits: editTraits,
      },
      // accept-edits never lifts the folder question.
      expected: lifted("ask"),
    },
    { name: "a posture-marked ask", input: edit("t-posture", "notes.txt"), expected: lifted("allow") },
    { name: "an ask rule someone wrote", input: edit("t-explicit", "notes.txt"), expected: kept },
    {
      name: "the agent's built-in .env ask",
      input: { action: "read", resources: [".env"], agent: build, traits: { ...editTraits, readOnly: true } },
      expected: kept,
    },
    { name: "a session's ask rule", input: edit("t-none", "notes.txt"), sessionRule: true, expected: kept },
    { name: "a managed ask", input: edit("t-none", "managed.txt"), expected: kept },
    { name: "an ask that a plugin hook adds", input: edit("build", "hooked.txt"), expected: kept },
    {
      name: "a tool that needs a person",
      input: {
        action: "AskUserQuestion",
        resources: ["*"],
        agent: Agent.ID.make("t-none"),
        traits: { readOnly: true, requiresUserInteraction: true, mcp: false },
      },
      expected: kept,
    },
    {
      name: "a place that a link in an untrusted project leads out to",
      input: edit("t-none", "link/x.txt", { escaped: ["link/x.txt"] }),
      expected: kept,
    },
    {
      name: "a call that brings no traits",
      input: { action: "Edit", resources: ["notes.txt"], agent: Agent.ID.make("t-none") },
      expected: kept,
    },
    {
      name: "a deny rule",
      input: edit("t-deny", "notes.txt"),
      expected: { default: "deny", "accept-edits": "deny", bypass: "deny", "dont-ask": "deny" },
    },
    {
      name: "an allow rule",
      input: edit("build", "notes.txt"),
      expected: { default: "allow", "accept-edits": "allow", bypass: "allow", "dont-ask": "allow" },
    },
  ]

  const server = Effect.fn("server")(function* () {
    const setup = yield* project({
      managed: { permissions: [rule("Edit", "managed.txt", "ask")] },
      beside: ["elsewhere"],
    })
    return setup
  })

  /** The agents every row names, the plugin hook that asks about `hooked.txt`, and the roots. */
  const arrange = Effect.fn("arrange")(function* (setup: Effect.Success<ReturnType<typeof server>>) {
    const plain = yield* roots(setup.location)
    const ruled = yield* roots(setup.location, [rule("Edit", "*", "ask")])
    yield* agentRules(plain.default, {
      "t-none": [],
      "t-posture": [postureRule(rule("Edit", "*", "ask"))],
      "t-explicit": [rule("Edit", "*", "ask")],
      "t-deny": [rule("Edit", "*", "deny")],
    })
    yield* inSession(
      plain.default,
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        yield* hooks.register("permission", "evaluate", (event) =>
          Effect.sync(() => {
            if (event.resources.includes("hooked.txt")) event.effect = "ask"
          }),
        )
      }),
    )
    return { plain, ruled }
  })

  for (const mode of MODES)
    it.live(
      `each source of an ask decides in ${mode} as the table says${mode === "default" ? " (the control)" : ""}`,
      () =>
        Effect.gen(function* () {
          const setup = yield* server()
          yield* Effect.gen(function* () {
            const sessions = yield* arrange(setup)
            const rows = table(path.join(setup.root, "elsewhere"))
            const actual: Record<string, Decision> = {}
            const expected: Record<string, Decision> = {}
            for (const row of rows) {
              const sessionID = (row.sessionRule ? sessions.ruled : sessions.plain)[mode]
              const decided = yield* decide({ ...row.input, sessionID } as TraitInput)
              actual[row.name] = decided.effect
              expected[row.name] = row.expected[mode]
              // A refusal in don't-ask creates no question; an ask creates exactly one.
              if (decided.effect !== "ask") expect(decided.pending).toBeUndefined()
            }
            expect(actual).toEqual(expected)
          }).pipe(Effect.provide(setup.stack))
        }),
    )

  it.live("a question carries the mode it was asked in", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const sessions = yield* arrange(setup)
        const bus = yield* Bus.Service
        const published: Permission.Request[] = []
        const unsubscribe = yield* bus.listen((event) =>
          event.type === Permission.Event.Asked.type
            ? Effect.sync(() => void published.push(event.data as Permission.Request))
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        for (const mode of ["default", "accept-edits", "bypass"] as const) {
          const decided = yield* decide({ ...edit("t-explicit", "notes.txt"), sessionID: sessions.plain[mode] })
          expect(decided.effect).toBe("ask")
          expect(modeOf(decided.pending!)).toBe(mode)
        }
        yield* until(Effect.sync(() => published.length === 3))
        expect(published.map(modeOf)).toEqual(["default", "accept-edits", "bypass"])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  test("the posture mark is the rule object's own, as the default-ask mark is", () => {
    const marked = postureRule(rule("Edit", "*", "ask"))
    expect(isPostureRule(marked)).toBe(true)
    // A rule with the same value that nobody marked is a rule someone wrote.
    expect(isPostureRule(rule("Edit", "*", "ask"))).toBe(false)
    expect(Agent.isDefaultAsk(marked)).toBe(false)
  })

  test.todo("safety checks sit between plan and the mode lift (permissions-4)")
})

describe("FU-M6-004: a root left in bypass after policy closed it lifts nothing", () => {
  // The revocation pass can miss a root that a create writes just after the pass listed the roots, so the root keeps
  // bypass on disk until the next policy change. The lift reads the root's mode in force at each check, which policy
  // decides at that check, so such a root lifts nothing. The row stands the pass's miss in for the race: the policy flips
  // and no `config.updated` reaches the Location, so no pass runs and the stored mode stays bypass. Mutation: lift by the
  // mode the root's row records (the second check reads allow).
  it.live("the next liftable ask after the flip is asked", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const root = yield* sessions.create({ location: setup.location, permissionMode: "bypass" })
        yield* agentRules(root.id, { "t-none": [] })
        const check = (resource: string) => ({
          action: "Edit",
          resources: [resource],
          agent: Agent.ID.make("t-none"),
          traits: editTraits,
          sessionID: root.id,
        })
        // The control: bypass lifts the fallthrough ask while policy allows it.
        expect((yield* decide(check("before.txt"))).effect).toBe("allow")
        const policy = yield* ManagedPolicy.Service
        yield* policy.set("file", { statements: [], restrictions: { disable_bypass_permissions: true } })
        expect((yield* sessions.get(root.id)).permissionMode).toBe("bypass")
        expect((yield* decide(check("after.txt"))).effect).toBe("ask")
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

/** Waits until the session's tools are registered, which their plugins do once they start. */
const ready = (sessionID: Session.ID, names: ReadonlyArray<string>) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      for (const name of new Set(names)) yield* waitForTool(registry, name).pipe(Effect.orDie)
    }),
  )

/** A path with forward slashes, as FileAccess spells the folder question's resource. */
const slashed = (place: string) => place.replaceAll("\\", "/")

type Setup = Effect.Success<ReturnType<typeof project>>

describe("permissions-7 T2: accept-edits allows edits only inside the working directories", () => {
  // Every row runs the real tool, so containment is decided on the places FileAccess and ShellGuard resolve (class 4).
  // The agent asks about every edit and command by a posture-marked rule, and the person's own rules let the folder
  // question for the two folders beside the project through, so an outside row reaches the edit's own question. Control:
  // the same rows in default ask. Mutation: decide containment with `startsWith` on the spelled path; the sibling-prefix
  // rows (`repo-other` beside `repo`) then run. A link in the project that leads to a folder that is not there (`dangling`)
  // is decided where it would land (class 4). Mutations: decide a file tool's place without its leads (the dangling Write
  // row is let through); decide the shell's places without where they really lead (the dangling shell rows run).
  type Row = {
    readonly name: string
    readonly tool: string
    readonly input: (setup: Setup) => unknown
    /** What accept-edits does with it. Default asks every row. */
    readonly accept: "ran" | "asked"
    /** A file to read first in the same session, as the edit tools need a file read before it is changed. */
    readonly read?: string
  }

  const fileRows: ReadonlyArray<Row> = [
    {
      name: "Write inside, relative",
      tool: "Write",
      input: () => ({ file_path: "w-rel.txt", content: "x" }),
      accept: "ran",
    },
    {
      name: "Write inside, absolute",
      tool: "Write",
      input: (setup) => ({ file_path: path.join(setup.repo, "w-abs.txt"), content: "x" }),
      accept: "ran",
    },
    {
      name: "Write inside through `..`",
      tool: "Write",
      input: () => ({ file_path: "sub/../w-dots.txt", content: "x" }),
      accept: "ran",
    },
    {
      name: "Write to a sibling folder whose name starts with the project's",
      tool: "Write",
      input: (setup) => ({ file_path: path.join(setup.root, "repo-other", "w.txt"), content: "x" }),
      accept: "asked",
    },
    {
      name: "Write outside through `..`",
      tool: "Write",
      input: () => ({ file_path: "../repo-other/w-up.txt", content: "x" }),
      accept: "asked",
    },
    {
      name: "Write through a link in the project that leads out",
      tool: "Write",
      input: () => ({ file_path: "out/w-link.txt", content: "x" }),
      accept: "asked",
    },
    {
      name: "Write through a link in the project that leads out to a folder that is not there",
      tool: "Write",
      input: () => ({ file_path: "dangling/w-dangling.txt", content: "x" }),
      accept: "asked",
    },
    {
      name: "Edit inside",
      tool: "Edit",
      input: () => ({ file_path: "edit.txt", old_string: "before", new_string: "after" }),
      read: "edit.txt",
      accept: "ran",
    },
    {
      name: "NotebookEdit inside",
      tool: "NotebookEdit",
      input: () => ({ notebook_path: "nb.ipynb", mode: "insert", source: "print(1)", cellType: "code" }),
      read: "nb.ipynb",
      accept: "ran",
    },
    {
      name: "Patch inside",
      tool: "Patch",
      input: () => ({ patchText: "*** Begin Patch\n*** Add File: patched.txt\n+x\n*** End Patch" }),
      accept: "ran",
    },
    {
      name: "Patch in the sibling folder",
      tool: "Patch",
      input: () => ({ patchText: "*** Begin Patch\n*** Add File: ../repo-other/patched.txt\n+x\n*** End Patch" }),
      accept: "asked",
    },
  ]
  const windowsRows: ReadonlyArray<Row> =
    process.platform === "win32"
      ? [
          {
            name: "Write inside, the project spelled in another case",
            tool: "Write",
            input: (setup) => ({ file_path: path.join(setup.repo.toUpperCase(), "w-case.txt"), content: "x" }),
            accept: "ran",
          },
        ]
      : []
  const shellRows: ReadonlyArray<Row> = [
    { name: "mkdir inside", tool: "Bash", input: () => ({ command: "mkdir made" }), accept: "ran" },
    { name: "touch inside", tool: "Bash", input: () => ({ command: "touch touched.txt" }), accept: "ran" },
    { name: "rm inside", tool: "Bash", input: () => ({ command: "rm gone.txt" }), accept: "ran" },
    { name: "rmdir inside", tool: "Bash", input: () => ({ command: "rmdir emptydir" }), accept: "ran" },
    { name: "mv inside", tool: "Bash", input: () => ({ command: "mv a.txt b.txt" }), accept: "ran" },
    { name: "cp inside", tool: "Bash", input: () => ({ command: "cp c.txt d.txt" }), accept: "ran" },
    { name: "sed inside", tool: "Bash", input: () => ({ command: "sed -i s/a/b/ s.txt" }), accept: "ran" },
    {
      name: "a list that mixes a file-system command with another",
      tool: "Bash",
      input: () => ({ command: "mkdir mixed && echo done" }),
      accept: "asked",
    },
    { name: "a command not on the list", tool: "Bash", input: () => ({ command: "ls" }), accept: "asked" },
    {
      name: "a file-system command whose argument is built when it runs",
      tool: "Bash",
      input: () => ({ command: "mkdir $(echo dynamic)" }),
      accept: "asked",
    },
    {
      name: "a command that cannot be parsed",
      tool: "Bash",
      input: () => ({ command: 'mkdir "unterminated' }),
      accept: "asked",
    },
    {
      name: "mkdir in the sibling folder",
      tool: "Bash",
      input: (setup) => ({ command: `mkdir ${slashed(path.join(setup.root, "repo-other", "made"))}` }),
      accept: "asked",
    },
    // A link in the project that leads out to a folder that is not there: each place is decided where it would land.
    {
      name: "touch through a dangling link",
      tool: "Bash",
      input: () => ({ command: "touch dangling/t" }),
      accept: "asked",
    },
    {
      name: "mkdir through a dangling link",
      tool: "Bash",
      input: () => ({ command: "mkdir dangling/m" }),
      accept: "asked",
    },
    {
      name: "cp through a dangling link",
      tool: "Bash",
      input: () => ({ command: "cp c.txt dangling/c" }),
      accept: "asked",
    },
  ]

  const server = Effect.fn("server")(function* (config?: Record<string, unknown>) {
    const setup = yield* project({ beside: ["repo-other", "elsewhere"], config })
    yield* Effect.promise(async () => {
      const repo = setup.repo
      await fs.writeFile(path.join(repo, "edit.txt"), "before\n")
      await fs.writeFile(
        path.join(repo, "nb.ipynb"),
        JSON.stringify({ cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 }),
      )
      for (const file of ["gone.txt", "a.txt", "c.txt", "s.txt"]) await fs.writeFile(path.join(repo, file), "a\n")
      await fs.mkdir(path.join(repo, "emptydir"))
      await fs.mkdir(path.join(repo, "sub"))
      await fs.mkdir(path.join(repo, "long folder name"))
      await fs.symlink(
        path.join(setup.root, "elsewhere"),
        path.join(repo, "out"),
        process.platform === "win32" ? "junction" : "dir",
      )
      await fs.symlink(
        path.join(setup.root, "elsewhere", "missing"),
        path.join(repo, "dangling"),
        process.platform === "win32" ? "junction" : "dir",
      )
    })
    return setup
  })

  /** The agent's rules: everything allowed, then a posture ask for every edit and command. */
  const arrange = Effect.fn("arrange")(function* (setup: Setup, sessionID: Session.ID) {
    const real = yield* Effect.promise(() => fs.realpath(setup.root))
    const beside = [setup.root, real].flatMap((root) =>
      ["repo-other", "elsewhere"].flatMap((folder) => [
        rule("external_directory", `${slashed(path.join(root, folder))}/*`, "allow"),
        rule("external_directory", path.join(root, folder, "*"), "allow"),
      ]),
    )
    yield* agentRules(sessionID, {
      build: [
        rule("*", "*", "allow"),
        Agent.defaultAsk(rule("external_directory", "*", "ask")),
        postureRule(rule("Edit", "*", "ask")),
        postureRule(rule("Bash", "*", "ask")),
        ...beside,
      ],
    })
  })

  /** Runs the rows in a new root started in `mode`, reading first where a row needs it, and reports each outcome. */
  const run = Effect.fn("run")(function* (setup: Setup, mode: "default" | "accept-edits", rows: ReadonlyArray<Row>) {
    const sessions = yield* Session.Service
    const created = yield* sessions.create({ location: setup.location, permissionMode: mode })
    yield* arrange(setup, created.id)
    yield* ready(created.id, ["Read", ...rows.map((row) => row.tool)])
    const outcomes: Record<string, Outcome> = {}
    for (const row of rows) {
      if (row.read) expect(kind(yield* callTool(created.id, build, "Read", { file_path: row.read }))).toBe("ran")
      outcomes[row.name] = yield* callTool(created.id, build, row.tool, row.input(setup))
    }
    return outcomes
  })

  const check = (rows: ReadonlyArray<Row>, defaults: Record<string, Outcome>, accepted: Record<string, Outcome>) => {
    // Default asks every row, and about the edit or the command itself: the person's rules let the folder question for
    // the folders beside the project through, so an outside row is decided by the edit's own question.
    expect(
      Object.fromEntries(
        rows.map((row) => {
          const outcome = defaults[row.name]!
          return [
            row.name,
            outcome.kind === "asked"
              ? outcome.request.action
              : outcome.kind === "refused"
                ? `refused: ${outcome.message}`
                : outcome.kind,
          ]
        }),
      ),
    ).toEqual(Object.fromEntries(rows.map((row) => [row.name, row.tool === "Bash" ? "Bash" : "Edit"])))
    expect(Object.fromEntries(rows.map((row) => [row.name, kind(accepted[row.name]!)]))).toEqual(
      Object.fromEntries(rows.map((row) => [row.name, row.accept])),
    )
  }

  it.live("the file tools, by every spelling of a place", () =>
    Effect.gen(function* () {
      const setup = yield* server()
      yield* Effect.gen(function* () {
        const short = shortName(setup.repo, "long folder name")
        const rows: ReadonlyArray<Row> = [
          ...fileRows,
          ...windowsRows,
          ...(short === undefined
            ? []
            : [
                {
                  name: "Write inside, through the 8.3 name of a folder",
                  tool: "Write",
                  input: () => ({ file_path: `${short}/w-short.txt`, content: "x" }),
                  accept: "ran" as const,
                },
              ]),
        ]
        // Default first: its rows ask and change nothing, so accept-edits meets the same files.
        const defaults = yield* run(setup, "default", rows)
        const accepted = yield* run(setup, "accept-edits", rows)
        check(rows, defaults, accepted)
        // What ran is on disk, and nothing reached the folders beside the project.
        expect(yield* Effect.promise(() => fs.readFile(path.join(setup.repo, "w-rel.txt"), "utf8"))).toBe("x")
        expect(yield* Effect.promise(() => fs.readFile(path.join(setup.repo, "edit.txt"), "utf8"))).toBe("after\n")
        expect(yield* Effect.promise(() => fs.readdir(path.join(setup.root, "repo-other")))).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(path.join(setup.root, "elsewhere")))).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  it.live("the shell's file-system commands, and nothing else", () =>
    Effect.gen(function* () {
      // The rows are bash commands, so the session's shell is bash on every platform: Git Bash on Windows, where the
      // tests' shell is otherwise PowerShell (test/preload.ts).
      const setup = yield* server({ shell: "bash" })
      yield* Effect.gen(function* () {
        const defaults = yield* run(setup, "default", shellRows)
        const accepted = yield* run(setup, "accept-edits", shellRows)
        check(shellRows, defaults, accepted)
        const listing = yield* Effect.promise(() => fs.readdir(setup.repo))
        expect(listing).toEqual(expect.arrayContaining(["made", "touched.txt", "b.txt", "d.txt"]))
        expect(listing).not.toContain("gone.txt")
        expect(listing).not.toContain("mixed")
        expect(yield* Effect.promise(() => fs.readFile(path.join(setup.repo, "s.txt"), "utf8"))).toBe("b\n")
        expect(yield* Effect.promise(() => fs.readdir(path.join(setup.root, "repo-other")))).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(path.join(setup.root, "elsewhere")))).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // PowerShell's four write cmdlets, when every argument can be read before the command runs.
  const powershell = Bun.which("pwsh") ? "pwsh" : process.platform === "win32" ? "powershell" : undefined
  const powershellRows: ReadonlyArray<Row> = [
    {
      name: "Set-Content inside",
      tool: "Bash",
      input: () => ({ command: "Set-Content -Path ps-set.txt -Value x" }),
      accept: "ran",
    },
    {
      name: "Add-Content inside",
      tool: "Bash",
      input: () => ({ command: "Add-Content -Path a.txt -Value x" }),
      accept: "ran",
    },
    {
      name: "Clear-Content inside",
      tool: "Bash",
      input: () => ({ command: "Clear-Content -Path c.txt" }),
      accept: "ran",
    },
    {
      name: "Remove-Item inside",
      tool: "Bash",
      input: () => ({ command: "Remove-Item -Path gone.txt" }),
      accept: "ran",
    },
    {
      name: "Remove-Item with an argument built when it runs",
      tool: "Bash",
      input: () => ({ command: "Remove-Item -Path $env:ORBIT_NO_SUCH_FILE" }),
      accept: "asked",
    },
    {
      name: "Set-Content in the sibling folder",
      tool: "Bash",
      input: (setup) => ({ command: `Set-Content -Path '${path.join(setup.root, "repo-other", "ps.txt")}' -Value x` }),
      accept: "asked",
    },
    {
      name: "New-Item, which is not one of the four",
      tool: "Bash",
      input: () => ({ command: "New-Item -Path ps-new.txt" }),
      accept: "asked",
    },
  ]
  if (powershell)
    it.live("PowerShell's write cmdlets with arguments read before they run", () =>
      Effect.gen(function* () {
        const setup = yield* server({ shell: powershell })
        yield* Effect.gen(function* () {
          const defaults = yield* run(setup, "default", powershellRows)
          const accepted = yield* run(setup, "accept-edits", powershellRows)
          check(powershellRows, defaults, accepted)
          const listing = yield* Effect.promise(() => fs.readdir(setup.repo))
          expect(listing).toContain("ps-set.txt")
          expect(listing).not.toContain("gone.txt")
          expect(listing).not.toContain("ps-new.txt")
        }).pipe(Effect.provide(setup.stack))
      }),
    )
})

/** Everything Permission publishes that a client sees, for the session's Location. */
const published = (sessionID: Session.ID) =>
  inSession(
    sessionID,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const events: Array<{ readonly type: string; readonly data: unknown }> = []
      const unsubscribe = yield* bus.listen((event) =>
        event.type === Permission.Event.Asked.type || event.type === Permission.Event.Replied.type
          ? Effect.sync(() => void events.push({ type: event.type, data: event.data }))
          : Effect.void,
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      return events
    }),
  )

describe("permissions-7 T3: don't-ask refuses what would be asked, after the hooks", () => {
  // A plugin's `permission.evaluate` hook allows every WebSearch. Don't-ask turns only what is still an ask after the hooks
  // and the managed layer into a refusal, as the reference turns its final ask into a deny after its pre-tool hooks: a
  // hook's allow that leaves no ask runs, a hook's allow does not lift an ask someone wrote (in default too), and a managed
  // ask binds after the hooks, over a call the rules leave to the hooks and over one they allow. Control: the same rows
  // in default. Mutations: convert before the hooks (the first row is then refused); refuse by what the rules give in
  // don't-ask instead of by what is still an ask (`result.effect === "ask"` read as `given === "ask"` in the don't-ask
  // line of `settle`: the row of a managed ask over a call the rules allow is left asking).
  type Row = {
    readonly name: string
    readonly input: Omit<TraitInput, "sessionID">
    readonly default: Decision
  }
  const search = (agent: string, query: string) => ({
    action: "WebSearch",
    resources: [query],
    agent: Agent.ID.make(agent),
    traits: { readOnly: true, requiresUserInteraction: false, mcp: false },
  })
  const rows: ReadonlyArray<Row> = [
    { name: "a hook's allow that leaves no ask", input: search("t-none", "orbit"), default: "allow" },
    { name: "a hook's allow over an ask someone wrote", input: search("t-explicit", "orbit"), default: "ask" },
    {
      name: "an ask no hook speaks to",
      input: { action: "Edit", resources: ["notes.txt"], agent: Agent.ID.make("t-none"), traits: editTraits },
      default: "ask",
    },
    { name: "a managed ask after a hook's allow", input: search("t-none", "managed-query"), default: "ask" },
    { name: "a managed ask over a call the rules allow", input: search("t-allow", "managed-query"), default: "ask" },
  ]

  it.live("each row in don't-ask and in default", () =>
    Effect.gen(function* () {
      const setup = yield* project({ managed: { permissions: [rule("WebSearch", "managed*", "ask")] } })
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        yield* agentRules(sessions.default, {
          "t-none": [],
          "t-explicit": [rule("WebSearch", "*", "ask")],
          "t-allow": [rule("WebSearch", "*", "allow")],
        })
        yield* inSession(
          sessions.default,
          Effect.gen(function* () {
            const hooks = yield* PluginHooks.Service
            yield* hooks.register("permission", "evaluate", (event) =>
              Effect.sync(() => {
                if (event.action === "WebSearch") event.effect = "allow"
              }),
            )
          }),
        )
        const events = yield* published(sessions.default)
        const defaults: Record<string, Decision> = {}
        const refusals: Record<string, Decision | string> = {}
        for (const row of rows) {
          defaults[row.name] = (yield* decide({ ...row.input, sessionID: sessions.default } as TraitInput)).effect
          const input = { ...row.input, sessionID: sessions["dont-ask"] } as TraitInput
          const asked = yield* decide(input)
          refusals[row.name] = asked.effect
          if (row.default === "allow") continue
          // A row that was not refused would wait on its question here, so only a refusal is asserted again.
          if (asked.effect !== "deny") {
            refusals[`${row.name}: why`] = `not refused: ${asked.effect}`
            continue
          }
          // `assert` refuses with Orbit's don't-ask text, which the model reads as the tool's output, and asks nobody.
          const refused = yield* inSession(
            input.sessionID,
            Permission.Service.use((permission) => permission.assert(input)).pipe(Effect.flip),
          )
          expect(refused).toBeInstanceOf(Permission.BlockedError)
          refusals[`${row.name}: why`] = refused.message
        }
        expect({ defaults, refusals }).toEqual({
          defaults: Object.fromEntries(rows.map((row) => [row.name, row.default])),
          refusals: Object.fromEntries(
            rows.flatMap((row) =>
              row.default === "allow"
                ? [[row.name, "allow"]]
                : [
                    [row.name, "deny"],
                    [`${row.name}: why`, expect.stringMatching(DONT_ASK)],
                  ],
            ),
          ),
        })
        // Nothing was asked in don't-ask.
        expect(
          events.filter(
            (event) =>
              event.type === Permission.Event.Asked.type &&
              (event.data as Permission.Request).sessionID === sessions["dont-ask"],
          ),
        ).toEqual([])
        expect(
          yield* inSession(
            sessions["dont-ask"],
            Permission.Service.use((permission) => permission.forSession(sessions["dont-ask"])),
          ),
        ).toEqual([])
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

describe("permissions-7 T3b: don't-ask refuses a call that would put its own question to a person", () => {
  // A tool that waits for a person (`requiresUserInteraction`) asks the person through a form of its own, so no rule,
  // grant, hook or mode answers it in the person's place: the reference returns an ask for such a tool before its allow
  // rules and keeps it in bypass, and its don't-ask transform refuses it. Each real tool runs through the registry in each
  // mode, from every source that allows it: the built-in allow, an allow someone wrote and a plugin hook's allow. Every
  // door reaches the refusal: a tool's own check (AskUserQuestion), the registry gate (ExitPlanMode, a plugin tool), an
  // inner call through Code Mode, and a form a tool shows only sometimes (WebSearch's consent, before any provider is
  // chosen, through `Permission.consult`). EnterPlanMode asks nobody, so it runs in don't-ask too. Controls: default,
  // accept-edits and bypass show the form. Mutations: drop `|| person` from the don't-ask line in `settle` (every
  // refused row but WebSearch's shows its form or runs); drop `!person` from its early return (the same rows); drop the
  // `consult` call before WebSearch's consent form (its row shows the form); give EnterPlanMode
  // `requiresUserInteraction` again (its don't-ask row is refused).
  type Row = {
    readonly name: string
    readonly agent: string
    readonly tool: string
    readonly input: unknown
    /** What it does in default, accept-edits and bypass; don't-ask refuses it unless `runs` says otherwise. */
    readonly shown: string
    readonly runs?: true
  }
  const question = {
    questions: [
      {
        question: "Which one?",
        header: "Pick",
        options: [
          { label: "A", description: "The first" },
          { label: "B", description: "The second" },
        ],
      },
    ],
  }
  const rows: ReadonlyArray<Row> = [
    {
      name: "AskUserQuestion under the built-in allow",
      agent: "build",
      tool: "AskUserQuestion",
      input: question,
      shown: "form: Questions",
    },
    {
      name: "AskUserQuestion under an allow someone wrote",
      agent: "t-written",
      tool: "AskUserQuestion",
      input: question,
      shown: "form: Questions",
    },
    {
      name: "AskUserQuestion that a plugin hook allows",
      agent: "t-hooked",
      tool: "AskUserQuestion",
      input: question,
      shown: "form: Questions",
    },
    {
      name: "ExitPlanMode through the registry gate",
      agent: "plan",
      tool: "ExitPlanMode",
      input: { plan: "# Plan" },
      shown: "form: Review plan",
    },
    { name: "a plugin tool that needs a person", agent: "build", tool: "marker_person", input: {}, shown: "ran" },
    {
      name: "a plugin tool that needs a person, through Code Mode",
      agent: "build",
      tool: "Execute",
      input: { code: "return await tools.marker_person_cm({})" },
      shown: "ran",
    },
    {
      name: "WebSearch before a provider is chosen",
      agent: "build",
      tool: "WebSearch",
      input: { query: "orbit" },
      shown: "form: Web Search",
    },
    {
      name: "EnterPlanMode, which asks nobody",
      agent: "build",
      tool: "EnterPlanMode",
      input: {},
      shown: "ran",
      runs: true,
    },
  ]
  const REFUSED = "refused for don't-ask"
  /** The outcome in one phrase; a Code Mode program completes with its inner call's refusal in its output. */
  const told = (outcome: Outcome) => {
    if (outcome.kind === "formed") return `form: ${outcome.title}`
    if (outcome.kind === "asked") return `asked about ${outcome.request.action}`
    const text = outcome.kind === "refused" ? outcome.message : JSON.stringify(outcome.execution.output ?? "")
    if (DONT_ASK.test(text)) return REFUSED
    return outcome.kind === "refused" ? `refused: ${text}` : "ran"
  }

  it.live("each tool that asks a person, in every mode", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        const ran: string[] = []
        const marker = (name: string, codemode: boolean) => ({
          name,
          description: `Records that ${name} ran`,
          input: Schema.Struct({}),
          output: Schema.String,
          traits: { requiresUserInteraction: true },
          ...(codemode ? {} : { options: { codemode } }),
          execute: () => Effect.sync(() => void ran.push(name)).pipe(Effect.as({ output: name })),
        })
        yield* agentRules(sessions.default, {
          "t-written": [rule("*", "*", "allow"), rule("AskUserQuestion", "*", "allow")],
          "t-hooked": [rule("*", "*", "allow")],
        })
        yield* inSession(
          sessions.default,
          Effect.gen(function* () {
            const hooks = yield* PluginHooks.Service
            yield* hooks.register("permission", "evaluate", (event) =>
              Effect.sync(() => {
                if (event.agent === "t-hooked") event.effect = "allow"
              }),
            )
            // A provider that is offered but not chosen, so the first search asks the person which may receive it.
            const websearch = yield* WebSearch.Service
            yield* websearch.transform((editor) =>
              editor.add({ id: WebSearch.ID.make("probe"), name: "Probe", execute: () => Effect.succeed([]) }),
            )
            const registry = yield* Tool.Service
            yield* registry.transform((editor) => {
              editor.add(marker("marker_person", false))
              editor.add(marker("marker_person_cm", true))
            })
            for (const name of [
              "AskUserQuestion",
              "ExitPlanMode",
              "EnterPlanMode",
              "marker_person",
              "Execute",
              "WebSearch",
            ])
              yield* waitForTool(registry, name).pipe(Effect.orDie)
            yield* waitForCodeModeTool(registry, "marker_person_cm").pipe(Effect.orDie)
          }),
        )
        const actual: Record<string, string> = {}
        const expected: Record<string, string> = {}
        for (const mode of MODES)
          for (const row of rows) {
            const key = `${mode}: ${row.name}`
            actual[key] = told(yield* callTool(sessions[mode], Agent.ID.make(row.agent), row.tool, row.input))
            expected[key] = mode === "dont-ask" && !row.runs ? REFUSED : row.shown
          }
        expect(actual).toEqual(expected)
        // In don't-ask nothing was put to the person, and no plugin tool that needs one ran.
        const left = yield* inSession(
          sessions["dont-ask"],
          Effect.gen(function* () {
            const forms = yield* Form.Service
            const permission = yield* Permission.Service
            return {
              forms: yield* forms.list({ sessionID: sessions["dont-ask"] }),
              questions: yield* permission.forSession(sessions["dont-ask"]),
            }
          }),
        )
        expect(left).toEqual({ forms: [], questions: [] })
        // Three modes run each marker once; don't-ask runs neither.
        expect(ran.toSorted()).toEqual([...Array(3).fill("marker_person"), ...Array(3).fill("marker_person_cm")])
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // `ask` and the `allowed` probe decide a call that needs a person as `assert` does, so a caller that checks first is
  // not told it may go on to a question don't-ask refuses. Control: the other modes allow it. Mutation: as above.
  it.live("ask and the allowed probe, in every mode", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        yield* agentsKnown(sessions.default, ["build"])
        const actual: Record<string, unknown> = {}
        for (const mode of MODES) {
          const input: TraitInput = {
            action: "AskUserQuestion",
            resources: ["*"],
            agent: build,
            sessionID: sessions[mode],
            traits: { readOnly: true, requiresUserInteraction: true, mcp: false },
          }
          actual[mode] = {
            ask: (yield* decide(input)).effect,
            allowed: yield* inSession(
              sessions[mode],
              Permission.Service.use((permission) => permission.allowed(input)),
            ),
          }
        }
        const shown = { ask: "allow", allowed: true }
        expect(actual).toEqual({
          default: shown,
          "accept-edits": shown,
          bypass: shown,
          "dont-ask": { ask: "deny", allowed: false },
        })
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A plugin hook that refuses a call that needs a person decides it in every mode, don't-ask included, and the model
  // reads the hook's own reason, as a refusal by a rule keeps its own. Control: default. Mutation: drop the deny from the
  // early return in `settle` (the don't-ask row reads the don't-ask text).
  it.live("a hook's refusal of a call that needs a person keeps its reason", () =>
    Effect.gen(function* () {
      const setup = yield* project()
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        yield* agentRules(sessions.default, { "t-refused": [rule("*", "*", "allow")] })
        yield* inSession(
          sessions.default,
          Effect.gen(function* () {
            const hooks = yield* PluginHooks.Service
            yield* hooks.register("permission", "evaluate", (event) =>
              Effect.sync(() => {
                if (event.agent !== "t-refused") return
                event.effect = "deny"
                event.message = "Refused by the review plugin"
              }),
            )
          }),
        )
        const reasons: Record<string, string> = {}
        for (const mode of ["default", "dont-ask"] as const) {
          const input: TraitInput = {
            action: "AskUserQuestion",
            resources: ["*"],
            agent: Agent.ID.make("t-refused"),
            sessionID: sessions[mode],
            traits: { readOnly: true, requiresUserInteraction: true, mcp: false },
          }
          const refused = yield* inSession(
            sessions[mode],
            Permission.Service.use((permission) => permission.assert(input)).pipe(Effect.flip),
          )
          reasons[mode] = refused.message
        }
        expect(reasons).toEqual({ default: "Refused by the review plugin", "dont-ask": "Refused by the review plugin" })
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

describe("permissions-7 T7: every tool door gets the transform", () => {
  // The transform is in Permission, so no door needs code of its own (class 12): a direct edit tool, a plugin tool that
  // the registry gate asks about, a program's inner call through Code Mode, and an MCP tool called directly and through
  // Code Mode are each refused in don't-ask with the don't-ask text, and nothing runs. The built-in edit tools are offered
  // directly and never through Code Mode, so the program reaches a plugin tool and an MCP tool. Control: the same calls
  // in default ask.
  const fixture = path.join(import.meta.dir, "..", "fixture", "mcp-traits.ts")
  const server = (codemode: boolean) => ({ type: "local", command: [process.execPath, fixture], codemode })

  const plugin = (ran: string[]) => (name: string, codemode?: false) => ({
    name,
    description: `Records that ${name} ran`,
    input: Schema.Struct({}),
    output: Schema.String,
    ...(codemode === false ? { options: { codemode } } : {}),
    execute: () => Effect.sync(() => void ran.push(name)).pipe(Effect.as({ output: name })),
  })

  type Door = { readonly name: string; readonly tool: string; readonly input: unknown }
  const doors: ReadonlyArray<Door> = [
    { name: "a direct edit tool", tool: "Write", input: { file_path: "door.txt", content: "x" } },
    { name: "a plugin tool the registry asks about", tool: "marker_direct", input: {} },
    {
      name: "a plugin tool through Code Mode",
      tool: "Execute",
      input: { code: "return await tools.marker_deferred({})" },
    },
    { name: "an MCP tool", tool: "direct_lookup", input: {} },
    {
      name: "an MCP tool through Code Mode",
      tool: "Execute",
      input: { code: "return await tools.deferred.lookup({})" },
    },
  ]

  /** A call through Code Mode completes with the inner call's refusal in its output; any other door is refused itself. */
  const refusal = (outcome: Outcome) =>
    outcome.kind === "refused"
      ? outcome.message
      : outcome.kind === "ran"
        ? JSON.stringify(outcome.execution.output)
        : outcome.kind === "asked"
          ? `asked about ${outcome.request.action}`
          : `showed the form ${outcome.title}`

  it.live("each door in don't-ask and in default", () =>
    Effect.gen(function* () {
      const setup = yield* project({ config: { mcp: { servers: { direct: server(false), deferred: server(true) } } } })
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        const ran: string[] = []
        const tool = plugin(ran)
        // Nothing is allowed but reading: every call asks unless a mode decides otherwise.
        yield* agentRules(sessions.default, { build: [rule("read", "*", "allow")] })
        yield* inSession(
          sessions.default,
          Effect.gen(function* () {
            const registry = yield* Tool.Service
            yield* registry.transform((editor) => {
              editor.add(tool("marker_direct", false))
              editor.add(tool("marker_deferred"))
            })
            for (const name of ["Write", "marker_direct", "Execute", "direct_lookup"])
              yield* waitForTool(registry, name).pipe(Effect.orDie)
            for (const name of ["marker_deferred", "deferred.lookup"])
              yield* waitForCodeModeTool(registry, name).pipe(Effect.orDie)
          }),
        )
        const defaults: Record<string, string> = {}
        const refusals: Record<string, string> = {}
        for (const door of doors) {
          const asked = yield* callTool(sessions.default, build, door.tool, door.input)
          defaults[door.name] = asked.kind === "asked" ? "asked" : refusal(asked)
          refusals[door.name] = refusal(yield* callTool(sessions["dont-ask"], build, door.tool, door.input))
        }
        expect(defaults).toEqual(Object.fromEntries(doors.map((door) => [door.name, "asked"])))
        expect(refusals).toEqual(Object.fromEntries(doors.map((door) => [door.name, expect.stringMatching(DONT_ASK)])))
        expect(ran).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(setup.repo))).not.toContain("door.txt")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // Bypass lifts the unwritten ask at every door, since each check a call makes brings its tool's traits (the registry
  // gate's and the tool's own), and a tool that needs a person keeps its question. Mutations: leave the call's traits off
  // the gate's check (the plugin tool asks); read every tool as needing nobody (the person's tool runs); mark an MCP call
  // as needing a person (the MCP tools ask).
  it.live("each door in bypass, and a tool that needs a person", () =>
    Effect.gen(function* () {
      const setup = yield* project({ config: { mcp: { servers: { direct: server(false), deferred: server(true) } } } })
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        const ran: string[] = []
        const tool = plugin(ran)
        yield* agentRules(sessions.bypass, { build: [rule("read", "*", "allow")] })
        yield* inSession(
          sessions.bypass,
          Effect.gen(function* () {
            const registry = yield* Tool.Service
            yield* registry.transform((editor) => {
              editor.add(tool("marker_direct", false))
              editor.add(tool("marker_deferred"))
              editor.add({ ...tool("marker_person", false), traits: { requiresUserInteraction: true } })
            })
            for (const name of ["Write", "marker_direct", "marker_person", "Execute", "direct_lookup"])
              yield* waitForTool(registry, name).pipe(Effect.orDie)
            for (const name of ["marker_deferred", "deferred.lookup"])
              yield* waitForCodeModeTool(registry, name).pipe(Effect.orDie)
          }),
        )
        const outcomes: Record<string, string> = {}
        for (const door of doors)
          outcomes[door.name] = kind(yield* callTool(sessions.bypass, build, door.tool, door.input))
        outcomes["a plugin tool that needs a person"] = kind(
          yield* callTool(sessions.bypass, build, "marker_person", {}),
        )
        expect(outcomes).toEqual({
          ...Object.fromEntries(doors.map((door) => [door.name, "ran"])),
          "a plugin tool that needs a person": "asked",
        })
        expect(ran).toEqual(["marker_direct", "marker_deferred"])
        expect(yield* Effect.promise(() => fs.readFile(path.join(setup.repo, "door.txt"), "utf8"))).toBe("x")
      }).pipe(Effect.provide(setup.stack))
    }),
  )

  // A person's command runs its `!` spans with no tool call behind them, so the span's checks bring the shell tool's
  // traits themselves: bypass lifts the folder question of a span that reads a folder beside the project, as it lifts the
  // same command through the shell tool, and default asks it. Mutation: leave the traits off the span's checks (the
  // bypass row asks).
  it.live("a person's command ! span in bypass and in default", () =>
    Effect.gen(function* () {
      const setup = yield* project({ beside: ["beside"] })
      // The command names the folder beside the repository, which is known only once the repository is made.
      const template = `Listing: !\`ls ${slashed(path.join(setup.root, "beside"))}\``
      yield* Effect.promise(() =>
        fs.writeFile(path.join(setup.repo, "orbit.json"), JSON.stringify({ commands: { probe: { template } } })),
      )
      yield* Effect.gen(function* () {
        const sessions = yield* roots(setup.location)
        const outcomes: Record<string, string> = {}
        for (const mode of ["bypass", "default"] as const) {
          yield* agentRules(sessions[mode], {
            build: [rule("*", "*", "allow"), Agent.defaultAsk(rule("external_directory", "*", "ask"))],
          })
          const permission = yield* inSession(sessions[mode], Permission.Service.use(Effect.succeed))
          const pending = permission.forSession(sessions[mode])
          const running = yield* inSession(
            sessions[mode],
            Session.Service.use((service) =>
              service.command({ sessionID: sessions[mode], command: "probe", text: "" }),
            ),
          ).pipe(Effect.exit, Effect.forkChild)
          yield* until(
            Effect.gen(function* () {
              if (running.pollUnsafe()) return true
              return (yield* pending).length > 0
            }),
          )
          const asked = yield* pending
          for (const request of asked) yield* permission.reply({ requestID: request.id, reply: "reject" })
          const exit = yield* Fiber.join(running)
          outcomes[mode] =
            asked.length > 0 ? `asked about ${asked[0]!.action}` : Exit.isSuccess(exit) ? "ran" : String(exit.cause)
        }
        expect(outcomes).toEqual({ bypass: "ran", default: "asked about external_directory" })
      }).pipe(Effect.provide(setup.stack))
    }),
  )
})

describe("permissions-7 T12: a child's check reads the root's mode at that moment", () => {
  // Forced timing. The only point inside one evaluation that can wait without a stand-in is a plugin's
  // `permission.evaluate` hook, which sits after the rules and the mode lift and before don't-ask. A child's check (an
  // ask nobody wrote, the fallthrough) is held there while its root selects a mode, then released: the stages after the
  // hold must read the mode then, as the reference reads its mode at each check, and decide the check by that one
  // reading, whichever mode the root started in. Don't-ask refuses what is still an ask once the hooks and a managed
  // allow have decided again under it, and asks nobody; bypass and accept-edits (an edit inside the project) lift it,
  // so nothing is left pending under a mode that would have allowed it; default asks about a check that bypass or
  // accept-edits lifted before the hold, so nothing runs under a mode that would have asked. The hooks are then handed
  // what the new mode gives: a hook that asks about the allow still asks, and its question names the mode it was asked
  // in, and a hook that refuses or answers the question decides it as it would any ask nobody wrote. The next check
  // agrees. Mutations: read the mode once when the evaluation starts (the don't-ask row asks); lift by the mode read
  // before the hooks only (the bypass and accept-edits rows leave a question pending, labelled with the new mode); lift
  // by the new reading without asking the hooks again (the row whose hook asks runs); take a hook's refusal of that
  // allow for an ask (the row whose hook refuses leaves a question pending); keep the allow the reading before the
  // hooks gave (every row begun in bypass or accept-edits runs); ask in default without handing the hooks the ask (the
  // rows whose hook refuses or answers the question ask); hand the hooks the new mode's answer after they refused (the
  // bypass row whose hook refuses a question runs); decide a managed ask's check by the hooks' answer to the new mode
  // (`bound ?` dropped in `settle`, so `outcome` decides it: the row held over a managed ask runs); let a managed allow
  // lift only what the hooks were handed before the hold (`handed === "ask"` read as `effect === "ask"` in `outcome`:
  // the row begun in bypass under a managed allow asks in default); refuse in don't-ask by what the rules give rather
  // than by what is still an ask once the hooks answered (`result.effect === "ask"` read as `given === "ask"` in the
  // don't-ask line of `settle`: the rows begun in bypass whose hook answers the question, or under a managed allow, are
  // refused, while the same rows begun in default run). A managed ask binds in every mode but don't-ask, which refuses
  // it; the hooks are handed the new mode's value under it as well, so only their refusal changes it (T12b). A managed
  // allow lifts the default ask the hooks are handed after the hold, as it lifts that ask when default was in force all
  // along. An allow that a managed allow gave the default ask is not kept when bypass is selected during the hold: a new
  // check in bypass hands the hooks the allow, so the held one is handed it too, and a hook that refuses what would run
  // refuses it (mutation: decide such an allow without reading the mode, `handed === "allow"` in `settle`'s reading
  // condition: that row runs).
  const rows = [
    { from: "default", mode: "dont-ask", hook: "", held: "refused", next: "deny" },
    { from: "default", mode: "bypass", hook: "", held: "ran", next: "allow" },
    { from: "default", mode: "accept-edits", hook: "", held: "ran", next: "allow" },
    { from: "default", mode: "bypass", hook: " that asks", held: "asked in bypass", next: "allow" },
    { from: "default", mode: "bypass", hook: " that refuses what would run", held: "refused", next: "allow" },
    { from: "bypass", mode: "default", hook: "", held: "asked in default", next: "ask" },
    { from: "bypass", mode: "dont-ask", hook: "", held: "refused", next: "deny" },
    { from: "accept-edits", mode: "default", hook: "", held: "asked in default", next: "ask" },
    { from: "bypass", mode: "default", hook: " that refuses a question", held: "refused", next: "ask" },
    { from: "bypass", mode: "default", hook: " that answers a question", held: "ran", next: "ask" },
    { from: "default", mode: "bypass", hook: " that refuses a question", held: "refused", next: "allow" },
    {
      from: "default",
      mode: "bypass",
      hook: " over a managed ask",
      managed: "ask",
      held: "asked in bypass",
      next: "allow",
    },
    { from: "bypass", mode: "default", hook: " under a managed allow", managed: "allow", held: "ran", next: "ask" },
    { from: "bypass", mode: "dont-ask", hook: " that answers a question", held: "ran", next: "deny" },
    { from: "default", mode: "dont-ask", hook: " that answers a question", held: "ran", next: "deny" },
    { from: "bypass", mode: "dont-ask", hook: " under a managed allow", managed: "allow", held: "ran", next: "deny" },
    { from: "default", mode: "dont-ask", hook: " under a managed allow", managed: "allow", held: "ran", next: "deny" },
    {
      from: "default",
      mode: "bypass",
      hook: " that refuses what would run, under a managed allow",
      managed: "allow",
      held: "refused",
      next: "allow",
    },
  ] as const
  for (const row of rows)
    it.live(`${row.mode} selected while a child's check begun in ${row.from} waits in a hook${row.hook}`, () =>
      Effect.gen(function* () {
        // A managed row gives the held file its effect in the managed layer; the next file has none.
        const setup = yield* project(
          "managed" in row ? { managed: { permissions: [rule("Edit", "held.txt", row.managed)] } } : {},
        )
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location: setup.location, permissionMode: row.from, allowBypass: true })
          const child = yield* sessions.create({ parentID: root.id })
          yield* agentRules(root.id, { "t-none": [] })
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          yield* inSession(
            root.id,
            Effect.gen(function* () {
              const hooks = yield* PluginHooks.Service
              yield* hooks.register("permission", "evaluate", (event) =>
                event.resources.includes("held.txt")
                  ? Deferred.succeed(entered, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(
                        Effect.sync(() => {
                          if (row.hook === " that asks") event.effect = "ask"
                          if (row.hook.startsWith(" that refuses what would run") && event.effect === "allow")
                            event.effect = "deny"
                          if (row.hook === " that refuses a question" && event.effect === "ask") event.effect = "deny"
                          if (row.hook === " that answers a question" && event.effect === "ask") event.effect = "allow"
                        }),
                      ),
                    )
                  : Effect.void,
              )
            }),
          )
          const check = (resource: string) => ({
            action: "Edit",
            resources: [resource],
            agent: Agent.ID.make("t-none"),
            traits: editTraits,
            sessionID: child.id,
          })
          const permission = yield* inSession(child.id, Permission.Service.use(Effect.succeed))
          const pending = permission.forSession(child.id)
          // The control: the child asks while its root is in default, and runs while bypass or accept-edits lifts it.
          expect((yield* decide(check("first.txt"))).effect).toBe(row.from === "default" ? "ask" : "allow")

          const held = yield* inSession(
            child.id,
            Permission.Service.use((permission) => permission.assert(check("held.txt"))),
          ).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(entered)
          yield* select(root.id, row.mode)
          yield* Deferred.succeed(release, undefined)
          // A check that asks instead would wait for a reply; it is seen as a pending question.
          yield* until(
            Effect.gen(function* () {
              if (held.pollUnsafe()) return true
              return (yield* pending).length > 0
            }),
          )
          const asked = yield* pending
          for (const request of asked) yield* permission.reply({ requestID: request.id, reply: "reject" })
          const exit = yield* Fiber.join(held)
          const outcome = asked.length > 0 ? `asked in ${asked[0]!.mode}` : Exit.isSuccess(exit) ? "ran" : "refused"
          expect({ outcome, questions: asked.length }).toEqual({
            outcome: row.held,
            questions: row.held.startsWith("asked") ? 1 : 0,
          })
          if (row.mode === "dont-ask" && Exit.isFailure(exit)) expect(String(exit.cause)).toMatch(DONT_ASK)
          if (row.hook.includes("refuses") && Exit.isFailure(exit))
            expect(String(exit.cause)).toContain("Permission.BlockedError")

          expect((yield* decide(check("next.txt"))).effect).toBe(row.next)
          if (row.mode !== "dont-ask") return
          yield* select(root.id, "bypass")
          expect((yield* decide(check("after.txt"))).effect).toBe("allow")
        }).pipe(Effect.provide(setup.stack))
      }),
    )
})

describe("permissions-7 T12b: a check held across several selections is decided by the mode after its last hook run", () => {
  // Forced timing. A child's check is held in a plugin's `permission.evaluate` hook on its first entry while its root
  // selects a mode, and again on each entry after that (the hooks decide again when the new mode gives them something
  // else) while the root selects the next one. Each selection is made while the hook waits, so every row hits the moment
  // between a hook run and the reading after it, every time. The check must be decided by the mode read after the hooks
  // last ran: a reading that disagrees with what they were handed sends them the new value, and the mode is read again.
  // Rows: an Edit by an agent with no rules (the fallthrough ask, which bypass lifts), and a call that needs a person
  // (AskUserQuestion under the built-in allow), which don't-ask refuses whatever allows it. The next check agrees.
  // A managed ask is held the same way, with a hook that refuses whatever it is handed as an allow: a new check in bypass
  // is refused, so the held check is handed bypass's allow too and refused. Mutations: decide by the reading taken before
  // the re-run (the recursive `settle` made a single re-run decided by `now`: the rows of two and three selections that
  // end in don't-ask run, and the mirror row asks); read the mode only for an ask or a lift (`!person` dropped from the
  // early return in `settle`: the person rows that end in don't-ask run); keep the hooks to what they were first handed
  // under a managed ask (`!bound &&` added to the re-run's condition: the managed row is asked in bypass).
  const rows = [
    { name: "an edit", from: "default", selections: ["bypass", "dont-ask"], held: "refused", next: "deny" },
    { name: "an edit", from: "bypass", selections: ["default", "bypass"], held: "ran", next: "allow" },
    { name: "an edit", from: "default", selections: ["bypass", "default"], held: "asked in default", next: "ask" },
    {
      name: "an edit",
      from: "default",
      selections: ["bypass", "default", "dont-ask"],
      held: "refused",
      next: "deny",
    },
    { name: "a call that needs a person", from: "default", selections: ["dont-ask"], held: "refused", next: "deny" },
    { name: "a call that needs a person", from: "bypass", selections: ["dont-ask"], held: "refused", next: "deny" },
    { name: "a call that needs a person", from: "dont-ask", selections: ["default"], held: "ran", next: "allow" },
    {
      name: "an edit under a managed ask, whose hook refuses what would run",
      from: "default",
      selections: ["bypass"],
      held: "refused",
      next: "deny",
    },
  ] as const
  for (const row of rows)
    it.live(`${row.name} begun in ${row.from}, held while the root selects ${row.selections.join(" then ")}`, () =>
      Effect.gen(function* () {
        // The managed row asks about every edit in the managed layer, and its hook refuses whatever it is handed as an
        // allow: a new check in bypass is refused, so the held one must be too.
        const managed = row.name.includes("managed")
        const setup = yield* project(managed ? { managed: { permissions: [rule("Edit", "*", "ask")] } } : {})
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location: setup.location, permissionMode: row.from, allowBypass: true })
          const child = yield* sessions.create({ parentID: root.id })
          yield* agentRules(root.id, { "t-none": [] })
          yield* agentsKnown(root.id, ["build", "t-none"])
          const holds = yield* Effect.forEach(row.selections, () =>
            Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() }),
          )
          const entries = { count: 0 }
          yield* inSession(
            root.id,
            Effect.gen(function* () {
              const hooks = yield* PluginHooks.Service
              yield* hooks.register("permission", "evaluate", (event) => {
                const refuse = Effect.sync(() => {
                  if (managed && event.effect === "allow") event.effect = "deny"
                })
                if (event.metadata?.held !== true) return refuse
                const hold = holds[entries.count++]
                if (hold === undefined) return refuse
                return Deferred.succeed(hold.entered, undefined).pipe(
                  Effect.andThen(Deferred.await(hold.release)),
                  Effect.andThen(refuse),
                )
              })
            }),
          )
          const check = (held: boolean): TraitInput =>
            row.name.startsWith("an edit")
              ? {
                  action: "Edit",
                  resources: [held ? "held.txt" : "next.txt"],
                  agent: Agent.ID.make("t-none"),
                  traits: editTraits,
                  sessionID: child.id,
                  metadata: { held },
                }
              : {
                  action: "AskUserQuestion",
                  resources: ["*"],
                  agent: build,
                  traits: { readOnly: true, requiresUserInteraction: true, mcp: false },
                  sessionID: child.id,
                  metadata: { held },
                }
          const permission = yield* inSession(child.id, Permission.Service.use(Effect.succeed))
          const pending = permission.forSession(child.id)
          const held = yield* inSession(
            child.id,
            Permission.Service.use((permission) => permission.assert(check(true))),
          ).pipe(Effect.exit, Effect.forkChild)
          const settled = Effect.gen(function* () {
            if (held.pollUnsafe()) return true
            return (yield* pending).length > 0
          })
          for (const [index, hold] of holds.entries()) {
            // A check decided without entering the hook again (a mutation) is not held for the next selection.
            yield* until(
              Effect.gen(function* () {
                return (yield* Deferred.isDone(hold.entered)) || (yield* settled)
              }),
            )
            if (!(yield* Deferred.isDone(hold.entered))) break
            yield* select(root.id, row.selections[index]!)
            yield* Deferred.succeed(hold.release, undefined)
          }
          yield* until(settled)
          const asked = yield* pending
          for (const request of asked) yield* permission.reply({ requestID: request.id, reply: "reject" })
          const exit = yield* Fiber.join(held)
          const outcome = asked.length > 0 ? `asked in ${asked[0]!.mode}` : Exit.isSuccess(exit) ? "ran" : "refused"
          expect({ outcome, held: entries.count >= row.selections.length }).toEqual({ outcome: row.held, held: true })
          if (outcome === "refused" && Exit.isFailure(exit))
            expect(String(exit.cause)).toMatch(
              row.selections.at(-1) === "dont-ask" ? DONT_ASK : /Permission denied: Edit/,
            )
          expect((yield* decide(check(false))).effect).toBe(row.next)
        }).pipe(Effect.provide(setup.stack))
      }),
    )
})
