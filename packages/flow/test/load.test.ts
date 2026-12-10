import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ParsedSize } from "@orbit/util/parsed-size"
import {
  importsModule,
  loadSuite,
  loadWorkflow,
  suiteAgents,
  suiteCommands,
  suiteModels,
  workflowAgents,
  workflowApprovals,
  workflowCommands,
  workflowModels,
} from "../src/load"
import type { Context } from "../src/workflow"
import { removeTree } from "../../core/test/fixture/remove-tree"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-load-"))
// The top-level code of a module leaves this behind when the module is imported, as the code of any module can.
const marker = path.join(root, "imported.marker")

afterAll(() => removeTree(root))

const traced = (body: string) =>
  `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "imported")\n${body}\n`
const workflow = `export default { name: "traced", run: () => "done" }`
const suite = `export default { name: "traced", tasks: [] }`
const yaml = "name: data\nnodes:\n  - id: a\n    prompt: say ok\n"
const json = JSON.stringify({ name: "data", tasks: [] })

test("only YAML and JSON files are read as data, and every other file is imported as a module", () => {
  for (const file of [
    "flow.ts",
    "flow.js",
    "flow.mjs",
    "flow.cjs",
    "flow.mts",
    "flow.tsx",
    "FLOW.TS",
    "flow",
    "flow.yaml.ts",
  ])
    expect(importsModule(file)).toBe(true)
  for (const file of ["flow.yaml", "flow.yml", "FLOW.YAML", "suite.json", "SUITE.JSON", path.join("a.b", "suite.json")])
    expect(importsModule(file)).toBe(false)
})

test("loading a workflow or a suite imports the file exactly when importsModule says it does", async () => {
  // Each file has a name of its own: a module is imported once, and Bun takes `a.js` for the `a.ts` beside it.
  const files: ReadonlyArray<readonly [string, string, typeof loadWorkflow | typeof loadSuite]> = [
    ["ts-flow.ts", traced(workflow), loadWorkflow],
    ["js-flow.js", traced(workflow), loadWorkflow],
    ["mjs-flow.mjs", traced(workflow), loadWorkflow],
    ["yaml-flow.yaml", yaml, loadWorkflow],
    ["yml-flow.yml", yaml, loadWorkflow],
    ["ts-suite.ts", traced(suite), loadSuite],
    ["js-suite.js", traced(suite), loadSuite],
    ["json-suite.json", json, loadSuite],
    ["yaml-suite.yaml", "name: data\ntasks: []\n", loadSuite],
  ]

  for (const [name, source, load] of files) {
    const file = path.join(root, name)
    await Bun.write(file, source)
    await fs.rm(marker, { force: true })

    await load(file)

    expect({ name, imported: await Bun.file(marker).exists() }).toEqual({ name, imported: importsModule(file) })
  }
})

// A workflow with a node of every type: only the check node and the verify node that has checks start a command.
const everyType = [
  "name: commands",
  "nodes:",
  "  - id: plan",
  "    prompt: say ok",
  "  - id: tests",
  "    type: check",
  "    needs: [plan]",
  "    in: plan",
  "    command: npm test",
  "  - id: api",
  "    type: verify",
  "    prompt: build the api",
  "    checks:",
  "      - npm run build",
  "      - { command: npm run lint, timeout: 5000 }",
  "  - id: unchecked",
  "    type: verify",
  "    prompt: build the ui",
  "    checks: []",
  "  - id: unlisted",
  "    type: verify",
  "    prompt: build the docs",
  "  - id: crew",
  "    type: team",
  "    goal: ship it",
  "    members: { lead: { role: lead } }",
  "  - id: ask",
  "    type: gate",
  "    needs: [tests]",
  "    message: Go on?",
  "  - id: merge",
  "    type: merge",
  "    needs: [ask]",
  "    branches: [tests]",
  "",
]

test("workflowCommands lists the command of each check node and every entry of each verify node's checks", async () => {
  const file = path.join(root, "commands.yaml")
  await Bun.write(file, everyType.join("\n"))

  expect(await workflowCommands(file)).toEqual([
    { id: "tests", command: "npm test" },
    { id: "api", command: "npm run build" },
    { id: "api", command: "npm run lint" },
  ])
})

test("workflowCommands lists nothing for a workflow whose nodes start no command", async () => {
  const file = path.join(root, "quiet.yaml")
  await Bun.write(
    file,
    [
      "name: quiet",
      "nodes:",
      "  - id: plan",
      "    prompt: say ok",
      "  - id: unchecked",
      "    type: verify",
      "    prompt: build the ui",
      "    checks: []",
      "  - id: unlisted",
      "    type: verify",
      "    prompt: build the docs",
      "  - id: crew",
      "    type: team",
      "    goal: ship it",
      "    members: { lead: { role: lead } }",
      "  - id: ask",
      "    type: gate",
      "    needs: [plan]",
      "    message: Go on?",
      "  - id: merge",
      "    type: merge",
      "    needs: [ask]",
      "    branches: [plan]",
      "",
    ].join("\n"),
  )

  expect(await workflowCommands(file)).toEqual([])
})

test("a workflow that is not valid fails workflowCommands as it fails loadWorkflow, and no other node type starts a command", async () => {
  // The node types are a closed set, so a node that tries to name another way to run a command is not a workflow.
  const file = path.join(root, "shell.yaml")
  await Bun.write(file, "name: shell\nnodes:\n  - id: tests\n    type: shell\n    command: npm test\n")
  const problem = `${file} is not a valid workflow:\n- tests: unknown type shell`

  await expect(workflowCommands(file)).rejects.toThrow(problem)
  await expect(workflowApprovals(file)).rejects.toThrow(problem)
  await expect(workflowAgents(file)).rejects.toThrow(problem)
  await expect(loadWorkflow(file)).rejects.toThrow(problem)
})

// A workflow with a node of every type that also sets `permissions` on each of them: only an agent node, a verify node
// and a member of a team hand it to the runner.
const approving = [
  "name: approvals",
  "nodes:",
  "  - id: plan",
  "    prompt: say ok",
  "    permissions: auto",
  "  - id: default",
  "    prompt: say ok",
  "  - id: rejecting",
  "    prompt: say ok",
  "    permissions: reject",
  "  - id: api",
  "    type: verify",
  "    prompt: build the api",
  "    permissions: auto",
  "    checks: []",
  "  - id: ui",
  "    type: verify",
  "    prompt: build the ui",
  "    checks: []",
  "  - id: crew",
  "    type: team",
  "    goal: ship it",
  "    permissions: auto",
  "    members:",
  "      lead: { role: lead }",
  "      coder: { role: code, permissions: auto }",
  "      tester: { role: test, permissions: reject }",
  "  - id: tests",
  "    type: check",
  "    needs: [plan]",
  "    command: npm test",
  "    permissions: auto",
  "  - id: ask",
  "    type: gate",
  "    needs: [tests]",
  "    message: Go on?",
  "    permissions: auto",
  "  - id: merge",
  "    type: merge",
  "    needs: [ask]",
  "    branches: [tests]",
  "    permissions: auto",
  "",
]

test("workflowApprovals lists the agent and verify nodes and the team members that set permissions to auto", async () => {
  const file = path.join(root, "approvals.yaml")
  await Bun.write(file, approving.join("\n"))

  // The check, gate and merge nodes pass no `permissions` on, and neither does a team itself: only its members do.
  expect(await workflowApprovals(file)).toEqual([
    { id: "plan", permissions: "auto" },
    { id: "api", permissions: "auto" },
    { id: "crew/coder", permissions: "auto" },
  ])
})

test("workflowApprovals lists a template that can fill in as auto, because a reply can say it", async () => {
  const file = path.join(root, "templated.yaml")
  await Bun.write(
    file,
    [
      "name: templated",
      "nodes:",
      "  - id: plan",
      "    prompt: reply with the word auto",
      "  - id: later",
      "    needs: [plan]",
      "    prompt: go on",
      '    permissions: "{{plan.text}}"',
      "  - id: chosen",
      "    prompt: go on",
      '    permissions: "{{ input.permissions }}"',
      "  - id: crew",
      "    type: team",
      "    needs: [plan]",
      "    goal: ship it",
      "    members:",
      '      lead: { role: lead, permissions: "{{plan.text}}" }',
      "  - id: worded",
      "    needs: [plan]",
      '    prompt: "{{plan.text}} is the plan"',
      "",
    ].join("\n"),
  )

  // A template in the prompt is only text. One in `permissions` is what the node hands the runner.
  expect(await workflowApprovals(file)).toEqual([
    { id: "later", permissions: "{{plan.text}}" },
    { id: "chosen", permissions: "{{ input.permissions }}" },
    { id: "crew/lead", permissions: "{{plan.text}}" },
  ])
})

// A `permissions` with no template that is not exactly `reject` or `auto` fails the load and the listers alike, one line
// for each such node, so a file the runner would refuse is never listed as one that asks for less (class 7). `reject`
// is a policy, and asks for nothing. Mutation: drop the check from `validate`, and the listers list nothing and load it.
test("workflowApprovals and loadWorkflow fail on each value that is not a policy, and list nothing for reject", async () => {
  const file = path.join(root, "rejections.yaml")
  const values = ["AUTO", "' auto'", "yes", "true", "1", "[auto]", "{ policy: auto }", "''", "null", ""]
  await Bun.write(
    file,
    [
      "name: rejections",
      "nodes:",
      ...values.flatMap((value, index) => [`  - id: node${index}`, "    prompt: say ok", `    permissions: ${value}`]),
      "",
    ].join("\n"),
  )
  const reject = path.join(root, "reject.yaml")
  await Bun.write(reject, "name: reject\nnodes:\n  - id: work\n    prompt: say ok\n    permissions: reject\n")
  const shown = ['"AUTO"', '" auto"', '"yes"', "true", "1", '["auto"]', '{"policy":"auto"}', '""', "null", "null"]
  const problems = shown.map((value, index) => `- node${index}: permissions must be "reject" or "auto", not ${value}`)

  for (const read of [workflowApprovals, workflowAgents, workflowCommands, workflowModels, loadWorkflow])
    expect(await Promise.resolve(read(file)).catch((error: Error) => error.message)).toBe(
      [`${file} is not a valid workflow:`, ...problems].join("\n"),
    )
  expect(await workflowApprovals(reject)).toEqual([])
})

test("workflowApprovals takes the members of a team as validate does, and fails on none of them", async () => {
  const list = path.join(root, "member-list.yaml")
  const odd = path.join(root, "member-odd.yaml")
  const none = path.join(root, "member-none.yaml")
  // `validate` takes any object for the members, so a list works as members named by their position.
  await Bun.write(
    list,
    "name: list\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n      - { role: lead, permissions: auto }\n      - { role: code }\n",
  )
  // A member that is not an object has no `permissions` to hand on, and does not hide the members around it.
  await Bun.write(
    odd,
    "name: odd\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n      text: lead\n      empty:\n      number: 7\n      real: { role: code, permissions: auto }\n",
  )
  await Bun.write(none, "name: none\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n")

  expect(await workflowApprovals(list)).toEqual([{ id: "crew/0", permissions: "auto" }])
  expect(await workflowApprovals(odd)).toEqual([{ id: "crew/real", permissions: "auto" }])
  // The run fails when it reaches the team, with no one to lead it, before it asks anything.
  expect(await workflowApprovals(none)).toEqual([])
  await expect(loadWorkflow(none)).resolves.toMatchObject({ name: "none" })
})

test("every node that the workflow hands an auto to is one that workflowApprovals lists", async () => {
  const file = path.join(root, "handed.yaml")
  await Bun.write(
    file,
    [
      "name: handed",
      "nodes:",
      "  - id: plan",
      "    prompt: reply with the word auto",
      "  - id: literal",
      "    needs: [plan]",
      "    prompt: go on",
      "    permissions: auto",
      "  - id: filled",
      "    needs: [plan]",
      "    prompt: go on",
      '    permissions: "{{plan.text}}"',
      "  - id: verified",
      "    needs: [plan]",
      "    type: verify",
      "    prompt: go on",
      '    permissions: "{{plan.text}}"',
      "  - id: crew",
      "    needs: [plan]",
      "    type: team",
      "    goal: ship it",
      "    permissions: auto",
      "    members:",
      '      lead: { role: lead, permissions: "{{plan.text}}" }',
      "      coder: { role: code, permissions: auto }",
      "      tester: { role: test }",
      "  - id: refused",
      "    needs: [plan]",
      "    prompt: go on",
      "    permissions: reject",
      "  - id: tests",
      "    type: check",
      "    needs: [plan]",
      "    command: npm test",
      "    permissions: auto",
      "",
    ].join("\n"),
  )
  const handed: string[] = []
  // What each node of the file passes to the runner. Every agent replies with the word auto, so a template that names
  // one fills in as auto.
  const reply = (id: string) => ({ id, status: "succeeded", text: "auto", sessions: [], attempts: 1 })
  const ctx = {
    input: {},
    run: { id: "run", directory: root },
    agent: async (id: string, options: { readonly permissions?: unknown }) => {
      if (options.permissions === "auto") handed.push(id)
      return reply(id)
    },
    verify: async (id: string, options: { readonly permissions?: unknown }) => {
      if (options.permissions === "auto") handed.push(id)
      return reply(id)
    },
    // The runner reads the `permissions` of each member, and none of the team itself.
    team: async (id: string, options: { readonly members: Record<string, { readonly permissions?: unknown }> }) => {
      for (const [name, member] of Object.entries(options.members))
        if (member.permissions === "auto") handed.push(`${id}/${name}`)
      return reply(id)
    },
    check: async (id: string) => ({ id, command: "npm test", ok: true, code: 0, output: "" }),
  } as unknown as Context

  await (await loadWorkflow(file)).run(ctx)

  expect(handed.toSorted()).toEqual(["crew/coder", "crew/lead", "filled", "literal", "verified"])
  expect((await workflowApprovals(file)).map((item) => item.id)).toEqual(expect.arrayContaining(handed))
})

// A workflow with a node of every type that also sets `agent` on each of them: only an agent node, a verify node, the judge
// of a verify node and a member of a team hand one to the runner.
const choosing = [
  "name: agents",
  "nodes:",
  "  - id: plan",
  "    prompt: say ok",
  "    agent: plan",
  "  - id: default",
  "    prompt: say ok",
  "  - id: api",
  "    type: verify",
  "    prompt: build the api",
  "    agent: build",
  "    checks: []",
  "    judge: { agent: review, model: ollama/a, criteria: be strict }",
  "  - id: ui",
  "    type: verify",
  "    prompt: build the ui",
  "    checks: []",
  "    judge: true",
  "  - id: docs",
  "    type: verify",
  "    prompt: build the docs",
  "    agent: docs",
  "    checks: []",
  "    judge: { model: ollama/a }",
  "  - id: crew",
  "    type: team",
  "    goal: ship it",
  "    agent: ignored",
  "    members:",
  "      lead: { role: lead, agent: captain }",
  "      coder: { role: code }",
  "      tester: { role: test, agent: qa }",
  "  - id: tests",
  "    type: check",
  "    needs: [plan]",
  "    command: npm test",
  "    agent: ignored",
  "  - id: ask",
  "    type: gate",
  "    needs: [tests]",
  "    message: Go on?",
  "    agent: ignored",
  "  - id: merge",
  "    type: merge",
  "    needs: [ask]",
  "    branches: [tests]",
  "    agent: ignored",
  "",
]

test("workflowAgents lists the agent of each agent and verify node, of each verify node's judge and of each team member", async () => {
  const file = path.join(root, "agents.yaml")
  await Bun.write(file, choosing.join("\n"))

  // The check, gate and merge nodes pass no `agent` on, and neither does a team itself: only its members do. A judge that
  // is `true`, or that sets no agent, runs as the default agent.
  expect(await workflowAgents(file)).toEqual([
    { id: "plan", agent: "plan" },
    { id: "api", agent: "build" },
    { id: "api/judge", agent: "review" },
    { id: "docs", agent: "docs" },
    { id: "crew/lead", agent: "captain" },
    { id: "crew/tester", agent: "qa" },
  ])
})

test("workflowAgents lists a template, because it is filled in when the node starts and a reply can name an agent", async () => {
  const file = path.join(root, "agents-templated.yaml")
  await Bun.write(
    file,
    [
      "name: templated",
      "nodes:",
      "  - id: plan",
      "    prompt: reply with the name of an agent",
      "  - id: later",
      "    needs: [plan]",
      "    prompt: go on",
      '    agent: "{{plan.text}}"',
      "  - id: chosen",
      "    prompt: go on",
      '    agent: "{{ input.agent }}"',
      "  - id: reviewed",
      "    type: verify",
      "    needs: [plan]",
      "    prompt: go on",
      "    checks: []",
      '    judge: { agent: "{{plan.text}}" }',
      "  - id: crew",
      "    type: team",
      "    needs: [plan]",
      "    goal: ship it",
      "    members:",
      '      lead: { role: lead, agent: "{{plan.text}}" }',
      "  - id: worded",
      "    needs: [plan]",
      '    prompt: "{{plan.text}} is the plan"',
      "",
    ].join("\n"),
  )

  // A template in the prompt is only text. One in `agent` is what the node hands the runner.
  expect(await workflowAgents(file)).toEqual([
    { id: "later", agent: "{{plan.text}}" },
    { id: "chosen", agent: "{{ input.agent }}" },
    { id: "reviewed/judge", agent: "{{plan.text}}" },
    { id: "crew/lead", agent: "{{plan.text}}" },
  ])
})

test("workflowAgents lists nothing for a value that the runner does not send, and a value that is not text as it is sent", async () => {
  const file = path.join(root, "agents-values.yaml")
  await Bun.write(
    file,
    [
      "name: values",
      "nodes:",
      // The runner sends an agent to the server only when it is not falsy, and whatever it is when it is not.
      ...["''", "null", "false", "0", "true", "7", "[a, b]", "{ name: a }"].flatMap((value, index) => [
        `  - id: node${index}`,
        "    prompt: say ok",
        `    agent: ${value}`,
      ]),
      "  - id: unset",
      "    prompt: say ok",
      "    agent:",
      "",
    ].join("\n"),
  )

  expect(await workflowAgents(file)).toEqual([
    { id: "node4", agent: "true" },
    { id: "node5", agent: "7" },
    { id: "node6", agent: '["a","b"]' },
    { id: "node7", agent: '{"name":"a"}' },
  ])
})

test("workflowAgents takes the judge and the members of a team as the runner does, and fails on none of them", async () => {
  const list = path.join(root, "agents-member-list.yaml")
  const odd = path.join(root, "agents-member-odd.yaml")
  const none = path.join(root, "agents-member-none.yaml")
  const judges = path.join(root, "agents-judges.yaml")
  // `validate` takes any object for the members, so a list works as members named by their position.
  await Bun.write(
    list,
    "name: list\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n      - { role: lead, agent: captain }\n      - { role: code }\n",
  )
  // A member that is not an object has no `agent` to hand on, and does not hide the members around it.
  await Bun.write(
    odd,
    "name: odd\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n      text: lead\n      empty:\n      number: 7\n      real: { role: code, agent: coder }\n",
  )
  await Bun.write(none, "name: none\nnodes:\n  - id: crew\n    type: team\n    goal: ship it\n    members:\n")
  // The runner reads `agent` off whatever the judge is, so only an object that has one names an agent.
  await Bun.write(
    judges,
    [
      "name: judges",
      "nodes:",
      ...[
        "true",
        "false",
        "null",
        "review",
        "7",
        "[review]",
        "{ agent: '' }",
        "{ model: ollama/a }",
        "{ agent: review }",
      ].flatMap((value, index) => [
        `  - id: node${index}`,
        "    type: verify",
        "    prompt: say ok",
        "    checks: []",
        `    judge: ${value}`,
      ]),
      "",
    ].join("\n"),
  )

  expect(await workflowAgents(list)).toEqual([{ id: "crew/0", agent: "captain" }])
  expect(await workflowAgents(odd)).toEqual([{ id: "crew/real", agent: "coder" }])
  // The run fails when it reaches the team, with no one to lead it, before it asks anything.
  expect(await workflowAgents(none)).toEqual([])
  await expect(loadWorkflow(none)).resolves.toMatchObject({ name: "none" })
  expect(await workflowAgents(judges)).toEqual([{ id: "node8/judge", agent: "review" }])
})

test("every agent that the workflow hands the runner is one that workflowAgents lists", async () => {
  const file = path.join(root, "agents-handed.yaml")
  await Bun.write(
    file,
    [
      "name: handed",
      "nodes:",
      "  - id: plan",
      "    prompt: reply with the name of an agent",
      "    agent: planner",
      "  - id: filled",
      "    needs: [plan]",
      "    prompt: go on",
      '    agent: "{{plan.text}}"',
      "  - id: verified",
      "    needs: [plan]",
      "    type: verify",
      "    prompt: go on",
      "    agent: builder",
      "  - id: crew",
      "    needs: [plan]",
      "    type: team",
      "    goal: ship it",
      "    agent: ignored",
      "    members:",
      '      lead: { role: lead, agent: "{{plan.text}}" }',
      "      coder: { role: code, agent: coder }",
      "      tester: { role: test }",
      "  - id: unnamed",
      "    needs: [plan]",
      "    prompt: go on",
      "  - id: tests",
      "    type: check",
      "    needs: [plan]",
      "    command: npm test",
      "    agent: ignored",
      "",
    ].join("\n"),
  )
  const handed: string[] = []
  // What each node of the file passes to the runner. Every agent replies with a name, so a template that names one fills
  // in as that name.
  const reply = (id: string) => ({ id, status: "succeeded", text: "reviewer", sessions: [], attempts: 1 })
  const ctx = {
    input: {},
    run: { id: "run", directory: root },
    agent: async (id: string, options: { readonly agent?: unknown }) => {
      if (options.agent) handed.push(`${id}: ${String(options.agent)}`)
      return reply(id)
    },
    verify: async (id: string, options: { readonly agent?: unknown }) => {
      if (options.agent) handed.push(`${id}: ${String(options.agent)}`)
      return reply(id)
    },
    // The runner reads the `agent` of each member, and none of the team itself.
    team: async (id: string, options: { readonly members: Record<string, { readonly agent?: unknown }> }) => {
      for (const [name, member] of Object.entries(options.members))
        if (member.agent) handed.push(`${id}/${name}: ${String(member.agent)}`)
      return reply(id)
    },
    check: async (id: string) => ({ id, command: "npm test", ok: true, code: 0, output: "" }),
  } as unknown as Context

  await (await loadWorkflow(file)).run(ctx)

  expect(handed.toSorted()).toEqual([
    "crew/coder: coder",
    "crew/lead: reviewer",
    "filled: reviewer",
    "plan: planner",
    "verified: builder",
  ])
  // The listing has the value as written where the run has it filled in, and the same nodes.
  expect((await workflowAgents(file)).map((item) => item.id).toSorted()).toEqual(
    handed.map((item) => item.slice(0, item.indexOf(":"))).toSorted(),
  )
})

test("suiteCommands lists every entry of each task's checks in JSON and YAML suites", async () => {
  const json = path.join(root, "commands.json")
  const yaml = path.join(root, "commands-suite.yaml")
  await Bun.write(
    json,
    JSON.stringify({
      name: "commands",
      tasks: [
        { id: "pagination", prompt: "paginate", checks: ["npm test", { command: "npm run lint", timeout: 5000 }] },
        { id: "unchecked", prompt: "nothing to check", checks: [] },
        { id: "unlisted", prompt: "no checks key" },
        { id: "limits", prompt: "limit", checks: ["npm test -- limits"] },
      ],
    }),
  )
  await Bun.write(
    yaml,
    [
      "name: commands",
      "tasks:",
      "  - id: pagination",
      "    prompt: paginate",
      "    checks:",
      "      - npm test",
      "      - { command: npm run lint, timeout: 5000 }",
      "  - id: unchecked",
      "    prompt: nothing to check",
      "    checks: []",
      "  - id: limits",
      "    prompt: limit",
      "    checks: [npm test -- limits]",
      "",
    ].join("\n"),
  )
  const expected = [
    { id: "pagination", command: "npm test" },
    { id: "pagination", command: "npm run lint" },
    { id: "limits", command: "npm test -- limits" },
  ]

  expect(await suiteCommands(json)).toEqual(expected)
  expect(await suiteCommands(yaml)).toEqual(expected)
})

test("a check entry that is not written as a command is still counted, because the runner hands it to the shell", async () => {
  const file = path.join(root, "odd.json")
  await Bun.write(
    file,
    JSON.stringify({ name: "odd", tasks: [{ id: "odd", prompt: "odd", checks: [{ timeout: 1 }, null, 7] }] }),
  )

  expect((await suiteCommands(file)).map((item) => item.id)).toEqual(["odd", "odd", "odd"])
})

test("a task that is not an object lists nothing, and does not hide the commands of the tasks around it", async () => {
  const file = path.join(root, "odd-tasks.json")
  await Bun.write(
    file,
    JSON.stringify({
      name: "odd",
      tasks: [null, "task", 7, { id: "real", prompt: "real", checks: ["npm test"] }],
    }),
  )

  expect(await suiteCommands(file)).toEqual([{ id: "real", command: "npm test" }])
})

test("a suite that is not valid fails suiteCommands as it fails loadSuite", async () => {
  const file = path.join(root, "invalid-suite.json")
  await Bun.write(file, JSON.stringify({ name: "no tasks" }))
  const problem = `${file} must define { name, tasks: [{ id, prompt, checks }] }`

  await expect(suiteCommands(file)).rejects.toThrow(problem)
  await expect(suiteAgents(file)).rejects.toThrow(problem)
  await expect(loadSuite(file)).rejects.toThrow(problem)
})

test("suiteAgents lists the agent of each task's judge in JSON and YAML suites", async () => {
  const json = path.join(root, "agents.json")
  const yaml = path.join(root, "agents-suite.yaml")
  await Bun.write(
    json,
    JSON.stringify({
      name: "agents",
      tasks: [
        { id: "pagination", prompt: "paginate", checks: [], judge: { agent: "review", criteria: "strict" } },
        { id: "plain", prompt: "no judge", checks: [] },
        { id: "boolean", prompt: "any judge", checks: [], judge: true },
        { id: "default", prompt: "the default agent", checks: [], judge: { model: "ollama/a" } },
        // `evaluate` hands the node the task's `judge` and no agent of its own, so this chooses nothing.
        { id: "own", prompt: "its own agent", checks: [], agent: "build" },
        { id: "limits", prompt: "limit", checks: [], judge: { agent: "qa" } },
      ],
    }),
  )
  await Bun.write(
    yaml,
    [
      "name: agents",
      "tasks:",
      "  - id: pagination",
      "    prompt: paginate",
      "    checks: []",
      "    judge: { agent: review, criteria: strict }",
      "  - id: plain",
      "    prompt: no judge",
      "    checks: []",
      "  - id: boolean",
      "    prompt: any judge",
      "    checks: []",
      "    judge: true",
      "  - id: own",
      "    prompt: its own agent",
      "    checks: []",
      "    agent: build",
      "  - id: limits",
      "    prompt: limit",
      "    checks: []",
      "    judge: { agent: qa }",
      "",
    ].join("\n"),
  )
  const expected = [
    { id: "pagination/judge", agent: "review" },
    { id: "limits/judge", agent: "qa" },
  ]

  expect(await suiteAgents(json)).toEqual(expected)
  expect(await suiteAgents(yaml)).toEqual(expected)
})

test("a judge or a task that is not written as an object is read as the runner reads it, and does not hide the tasks around it", async () => {
  const file = path.join(root, "agents-odd.json")
  await Bun.write(
    file,
    JSON.stringify({
      name: "odd",
      tasks: [
        null,
        "task",
        7,
        { id: "null", prompt: "odd", checks: [], judge: null },
        { id: "text", prompt: "odd", checks: [], judge: "review" },
        { id: "list", prompt: "odd", checks: [], judge: ["review"] },
        { id: "number", prompt: "odd", checks: [], judge: 7 },
        { id: "empty", prompt: "odd", checks: [], judge: { agent: "" } },
        { id: "real", prompt: "real", checks: [], judge: { agent: "review" } },
        { prompt: "no id", checks: [], judge: { agent: "qa" } },
      ],
    }),
  )

  // A judge that names an agent counts whatever its task lacks, as the runner sends it all the same.
  const listed = await suiteAgents(file)
  expect(listed.map((item) => item.agent)).toEqual(["review", "qa"])
  expect(listed[0]).toEqual({ id: "real/judge", agent: "review" })
})

test("asking for the commands, approvals or agents of a module imports nothing and lists none, because its code can do anything once imported", async () => {
  const files: ReadonlyArray<
    readonly [
      string,
      string,
      (
        | typeof workflowCommands
        | typeof suiteCommands
        | typeof workflowApprovals
        | typeof workflowAgents
        | typeof suiteAgents
      ),
    ]
  > = [
    ["ask-flow.ts", traced(workflow), workflowCommands],
    ["ask-flow.js", traced(workflow), workflowCommands],
    ["ask-approvals.ts", traced(workflow), workflowApprovals],
    ["ask-approvals.mjs", traced(workflow), workflowApprovals],
    ["ask-agents.ts", traced(workflow), workflowAgents],
    ["ask-agents.mjs", traced(workflow), workflowAgents],
    ["ask-suite.ts", traced(suite), suiteCommands],
    ["ask-suite.mjs", traced(suite), suiteCommands],
    ["ask-suite-agents.ts", traced(suite), suiteAgents],
    ["ask-suite-agents.mjs", traced(suite), suiteAgents],
  ]

  for (const [name, source, commands] of files) {
    const file = path.join(root, name)
    await Bun.write(file, source)
    await fs.rm(marker, { force: true })

    expect(await commands(file)).toEqual([])
    expect({ name, imported: await Bun.file(marker).exists() }).toEqual({ name, imported: false })
  }
})

test("a JSON file is no workflow, as loadWorkflow cannot load one, so workflowCommands, workflowApprovals and workflowAgents list none for it", async () => {
  const file = path.join(root, "workflow.json")
  await Bun.write(
    file,
    JSON.stringify({
      name: "json",
      nodes: [
        { id: "tests", type: "check", command: "npm test" },
        { id: "plan", prompt: "say ok", permissions: "auto", agent: "build" },
      ],
    }),
  )

  expect(await workflowCommands(file)).toEqual([])
  expect(await workflowApprovals(file)).toEqual([])
  expect(await workflowAgents(file)).toEqual([])
  await expect(loadWorkflow(file)).rejects.toThrow("must export default { name, run(ctx) }")
})

// Class 7: YAML keeps an alias as one more reference to what its anchor names, and `validate` and the listers write a node
// out once for each, so a file of a few hundred bytes can stand for a million values, a file of 24 kilobytes for 20
// megabytes of text, and a node for itself. The parser lets each of these rows through: the refusal is `read`'s, before
// trust is asked. Mutation: deleting the `ParsedSize.within` check in `read` lets each row through to `validate` and the
// listers, which write it out (megabytes for each node) or fail on the node that holds itself with a message about a
// cyclic structure, so no row throws the refusal.
test("a workflow or suite whose aliases come to more than its text is refused by every reader before trust", async () => {
  // `a0` lists ten values and each later anchor lists the one before ten times, so `a5` stands for a million.
  const anchors = [
    `a0: &a0 [${Array(10).fill("x").join(", ")}]`,
    ...Array.from({ length: 5 }, (_, index) => `a${index + 1}: &a${index + 1} [${Array(10).fill(`*a${index}`).join(", ")}]`),
  ]
  const text = [`s: &s "${"y".repeat(20_000)}"`, `t: [${Array(1_000).fill("*s").join(", ")}]`]
  const workflowReaders = [loadWorkflow, workflowCommands, workflowApprovals, workflowAgents, workflowModels]
  const suiteReaders = [loadSuite, suiteCommands, suiteAgents, suiteModels]
  const files: ReadonlyArray<readonly [string, readonly string[], ReadonlyArray<(file: string) => Promise<unknown>>]> = [
    [
      "aliased-workflow.yaml",
      ["name: data", ...anchors, "nodes:", "  - id: a", "    prompt: say ok", "    agent: *a5"],
      workflowReaders,
    ],
    [
      "text-workflow.yaml",
      ["name: data", ...text, "nodes:", "  - id: a", "    prompt: say ok", "    agent: *s"],
      workflowReaders,
    ],
    ["itself-workflow.yaml", ["name: data", "nodes: &n", "  - id: a", "    prompt: say ok", "    agent: *n"], workflowReaders],
    ["aliased-suite.yaml", ["name: data", ...anchors, "tasks:", "  - id: t", "    prompt: say ok", "    checks: *a5"], suiteReaders],
  ]
  for (const [name, lines, readers] of files) {
    const file = path.join(root, name)
    await Bun.write(file, lines.join("\n") + "\n")
    for (const reader of readers) {
      const refused = await reader(file).then(
        () => "",
        (error: Error) => error.message,
      )
      expect({ name, reader: reader.name, refused }).toEqual({
        name,
        reader: reader.name,
        refused: expect.stringContaining(`${JSON.stringify(file)} comes to more than its text once its aliases are followed`),
      })
    }
  }
})

test("control: an anchor named in two places is read as written", async () => {
  const file = path.join(root, "anchor-twice.yaml")
  const lines = ["name: data", "ask: &ask say ok", "nodes:", "  - id: a", "    prompt: *ask", "  - id: b", "    prompt: *ask"]
  await Bun.write(file, lines.join("\n") + "\n")
  expect((await loadWorkflow(file)).name).toBe("data")
  expect(await workflowCommands(file)).toEqual([])
})

// The allowance grows with the text: a file that writes out more than `ParsedSize.MARGIN` without one alias is read by
// every reader. Mutation: measuring the value against the margin alone, without the length of the text, refuses both.
test("control: a workflow and a suite written out past the margin, without aliases, are read by every reader", async () => {
  const long = "y".repeat(2 * ParsedSize.MARGIN)
  const files: ReadonlyArray<readonly [string, string, ReadonlyArray<(file: string) => Promise<unknown>>]> = [
    [
      "long-workflow.yaml",
      `name: data\nnodes:\n  - id: a\n    prompt: ${long}\n`,
      [loadWorkflow, workflowCommands, workflowApprovals, workflowAgents, workflowModels],
    ],
    ["long-suite.yaml", `name: data\ntasks:\n  - id: t\n    prompt: ${long}\n`, [loadSuite, suiteCommands, suiteAgents, suiteModels]],
  ]
  for (const [name, text, readers] of files) {
    const file = path.join(root, name)
    await Bun.write(file, text)
    for (const reader of readers) {
      const failure = await reader(file).then(
        () => "",
        (error: Error) => error.message,
      )
      expect({ name, reader: reader.name, failure }).toEqual({ name, reader: reader.name, failure: "" })
    }
  }
  expect((await loadWorkflow(path.join(root, "long-workflow.yaml"))).name).toBe("data")
  expect((await loadSuite(path.join(root, "long-suite.yaml"))).name).toBe("data")
})
