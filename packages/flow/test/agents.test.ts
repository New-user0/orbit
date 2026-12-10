import { afterAll, expect, test } from "bun:test"
import type { OrbitClient } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { evaluate } from "../src/eval"
import { Git } from "../src/git"
import { loadWorkflow, suiteAgents, workflowAgents, workflowApprovals } from "../src/load"
import { run } from "../src/runner"
import { removeTree } from "../../core/test/fixture/remove-tree"

// Before anything runs, a caller asks which agents a workflow or suite names (`workflowAgents`, `suiteAgents`), and the
// runner sends an agent to the server for each session it opens. These run the real runner against a client that only
// records the agent of every session it is asked to create, and hold the two to each other: every agent that is sent is
// one that the file was listed with, so a file cannot choose one that the gate did not name. The same client records the
// title of each session, and can write a file as an agent does, so that the last two tests hold what the runner leaves
// behind from the text of a file, a session title and a commit message, to what a terminal can show.

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-agents-"))

afterAll(() => removeTree(root))

// A client that opens sessions and answers each prompt by what it asks: a reviewer approves, a team's lead hands work to
// `coder` and finishes once nobody has anything pending, and everyone else says ok. `sent` is the agent of every session
// it was asked to open, in order, and nothing for a session that asked for none. `titles` is the title of every one. When
// `edit` is given, each prompt calls it with the directory of its session, as an agent that writes a file does.
function recording(edit?: (directory: string) => Promise<unknown>) {
  const sent: string[] = []
  const titles: string[] = []
  // The permission fields of every create, with the title of its session (clients-ux-19-p2).
  const modes: Array<{ readonly title: string; readonly mode?: unknown; readonly allowBypass?: unknown }> = []
  const directories = new Map<string, string>()
  const prompts = new Map<string, string>()
  let sessions = 0
  let replies = 0
  const reply = (prompt: string) => {
    if (prompt.includes("Review a change another agent made")) return "APPROVED"
    if (prompt.includes("You lead.")) return '<message to="coder">go</message>'
    if (prompt.includes("Nobody on the team has anything pending")) return "<done>finished</done>"
    return "ok"
  }
  const client = {
    config: { effective: async () => ({ permissions: { bypass: true } }) },
    session: {
      create: async (input: {
        readonly agent?: string
        readonly title: string
        readonly location: { readonly directory: string }
        readonly permission_mode?: unknown
        readonly allow_bypass?: unknown
      }) => {
        titles.push(input.title)
        modes.push({ title: input.title, mode: input.permission_mode, allowBypass: input.allow_bypass })
        if (input.agent !== undefined) sent.push(input.agent)
        const id = `ses_${++sessions}`
        directories.set(id, input.location.directory)
        return { id }
      },
      prompt: async (input: { readonly sessionID: string; readonly text: string }) => {
        prompts.set(input.sessionID, input.text)
        await edit?.(directories.get(input.sessionID) ?? "")
      },
      wait: async () => ({}),
      get: async () => undefined,
    },
    // Every call answers with a message of its own, so a session that continues sees the reply to its latest prompt as new.
    shell: { list: async () => ({ data: [] }) },
    message: {
      list: async (input: { readonly sessionID: string }) => ({
        data: [
          {
            id: `msg_${replies++}`,
            type: "assistant",
            content: [{ type: "text", text: reply(prompts.get(input.sessionID) ?? "") }],
            tokens: {},
            cost: 0,
          },
        ],
      }),
    },
    model: { list: async () => ({ data: [{ providerID: "ollama", id: "a" }] }) },
    // The stream opens as the server's does, with `server.connected`, and stays open until the run stops listening.
    event: {
      subscribe: async function* (options?: { readonly signal?: AbortSignal }) {
        yield { type: "server.connected", data: {} }
        const signal = options?.signal
        if (signal && !signal.aborted)
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
      },
    },
    permission: { request: { list: async () => ({ data: [] }) }, reply: async () => {} },
  } as unknown as OrbitClient
  return { client, sent, titles, modes }
}

// The node a session belongs to, from the title the runner gives it: `<workflow> · <node>`, where an attempt of a verify
// node ends in `#<iteration>` and a team member's turn in `#<turn>`. A judge keeps `.judge`, so it is never its node.
const nodeOf = (title: string) => title.slice(title.indexOf(" · ") + 3).replace(/#\d+$/, "")

test("every agent that a run of a workflow sends to the server is one that workflowAgents listed", async () => {
  const file = path.join(root, "workflow.yaml")
  await Bun.write(
    file,
    [
      "name: roles",
      "nodes:",
      "  - id: planned",
      "    prompt: say ok",
      "    agent: planner",
      "  - id: unnamed",
      "    prompt: say ok",
      "  - id: author",
      "    type: verify",
      "    needs: [planned]",
      "    prompt: say ok",
      "    agent: builder",
      "    checks: []",
      "    judge: { agent: reviewer }",
      "  - id: crew",
      "    type: team",
      "    needs: [author]",
      "    goal: say ok",
      "    members:",
      "      lead: { role: lead, agent: captain }",
      "      coder: { role: code, agent: coder }",
      "      tester: { role: test, agent: tester }",
      "",
    ].join("\n"),
  )
  const { client, sent } = recording()

  const result = await run({ client, trusted: true, workflow: await loadWorkflow(file), file, directory: root })
  const listed = (await workflowAgents(file)).map((item) => item.agent)

  expect(result).toMatchObject({ status: "succeeded" })
  // A node, the author of a verify node and its judge, and the members of a team that took a turn: the lead, which hands
  // the work to the coder. The tester never took one, so no session was opened for it.
  expect(sent.toSorted()).toEqual(["builder", "captain", "coder", "planner", "reviewer"])
  // The file is listed with every agent that it names, those that were never asked included.
  expect(listed.toSorted()).toEqual(["builder", "captain", "coder", "planner", "reviewer", "tester"])
  for (const agent of sent) expect(listed).toContain(agent)
}, 20_000)

test("every agent that an eval sends to the server is one that suiteAgents listed, and a task's own agent is neither", async () => {
  const file = path.join(root, "suite.json")
  const suite = {
    name: "judged",
    models: ["ollama/a"],
    tasks: [
      { id: "reviewed", prompt: "say ok", checks: [], judge: { agent: "reviewer" } },
      // `evaluate` hands the verify node of a task its `judge` and no agent of its own, so this one chooses nothing.
      { id: "own", prompt: "say ok", checks: [], agent: "captain" },
      { id: "plain", prompt: "say ok", checks: [], judge: true },
    ],
  }
  await Bun.write(file, JSON.stringify(suite))
  const { client, sent } = recording()

  const result = await evaluate({ client, trusted: true, suite, file, directory: root })
  const listed = (await suiteAgents(file)).map((item) => item.agent)

  expect(result.scores?.map((score) => [score.task, score.passed])).toEqual([
    ["reviewed", true],
    ["own", true],
    ["plain", true],
  ])
  expect(sent).toEqual(["reviewer"])
  expect(listed).toEqual(["reviewer"])
})

// The title stays in the user's session database, and `orb session list` and the terminal UI show it, so what a clone's
// workflow puts in its name and node IDs must not reach a session as it is.
test("the title of every session that a run opens has the control characters of the name and node IDs written out", async () => {
  // A set-title sequence, one that erases the line, a right-to-left override and a C1 control sequence introducer.
  const evil = "\u001b]0;pwned\u0007\u001b[2K\u{202e}\u009b"
  const shown = "\\x1b]0;pwned\\x07\\x1b[2K\\u{202e}\\x9b"
  const file = path.join(root, "titles.yaml")
  await Bun.write(
    file,
    [
      `name: ${JSON.stringify(`flow${evil}`)}`,
      "nodes:",
      `  - id: ${JSON.stringify(`plan${evil}`)}`,
      "    prompt: say ok",
      `  - id: ${JSON.stringify(`crew${evil}`)}`,
      "    type: team",
      `    needs: [${JSON.stringify(`plan${evil}`)}]`,
      "    goal: say ok",
      "    members:",
      `      ${JSON.stringify(`lead${evil}`)}: { role: lead }`,
      "",
    ].join("\n"),
  )
  const { client, titles } = recording()

  const result = await run({ client, trusted: true, workflow: await loadWorkflow(file), file, directory: root })

  expect(result).toMatchObject({ status: "succeeded" })
  // The agent node opens one session, and the member of the team a session for its first turn.
  expect(titles[0]).toBe(`flow${shown} · plan${shown}`)
  expect(titles[1]).toBe(`flow${shown} · crew${shown}/lead${shown}#1`)
  expect(titles.filter((title) => /\p{C}/u.test(title))).toEqual([])
}, 10_000)

// The runner commits what an agent or a team changed in its worktree, with a message that names the node. That message
// stays in the user's repository, and `git log` prints it as it is.
test("the commit that records the work of an agent and of a team has the control characters of the node ID written out", async () => {
  const directory = path.join(root, "commits")
  await Bun.write(path.join(directory, "readme.md"), "fixture\n")
  for (const args of [
    ["init", "-q", "-b", "main"],
    ["add", "-A"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"],
  ])
    await Git.git(directory, args)
  const evil = "\u001b]0;pwned\u0007\u001b[2K\u{202e}\u009b"
  const shown = "\\x1b]0;pwned\\x07\\x1b[2K\\u{202e}\\x9b"
  const file = path.join(root, "commits.yaml")
  await Bun.write(
    file,
    [
      "name: commits",
      "nodes:",
      `  - id: ${JSON.stringify(`work${evil}`)}`,
      "    prompt: say ok",
      `  - id: ${JSON.stringify(`crew${evil}`)}`,
      "    type: team",
      `    needs: [${JSON.stringify(`work${evil}`)}]`,
      "    goal: say ok",
      "    members:",
      "      lead: { role: lead }",
      "",
    ].join("\n"),
  )
  // Each agent writes a file in its own worktree, so there is a change to commit.
  const { client } = recording((worktree) => Bun.write(path.join(worktree, "out.txt"), "x\n"))

  const result = await run({ client, trusted: true, workflow: await loadWorkflow(file), file, directory })

  expect(result).toMatchObject({ status: "succeeded" })
  const subjects = (await Git.git(directory, ["log", "--all", "--format=%s"])).stdout.split(/\r?\n/)
  expect(subjects).toContain(`orbit ${result.id}: work${shown}`)
  expect(subjects).toContain(`orbit ${result.id}: crew${shown}`)
  expect(subjects.filter((subject) => /\p{C}/u.test(subject))).toEqual([])
})

// clients-ux-19-p2, P2-T3 (§5.0 row 25, class 2): the runner creates a node's session in the bypass permission mode only
// for a node that `workflowApprovals` lists, the list the command's trust gate reads before the file is loaded. A node
// the lister does not name (no `permissions`, a judge, a member without `auto`) is never created in bypass, and every
// node it does name is, with `allow_bypass`, so the comparison cannot pass by creating nothing in bypass. Mutation: give
// every node session bypass, or none, and the row fails.
test("a node the lister does not name is never created in bypass, and every node it names is", async () => {
  const file = path.join(root, "bypass.yaml")
  await Bun.write(
    file,
    [
      "name: bypass",
      "nodes:",
      "  - id: open",
      "    prompt: say ok",
      "    worktree: false",
      "    permissions: auto",
      "  - id: closed",
      "    prompt: say ok",
      "    worktree: false",
      "  - id: checked",
      "    type: verify",
      "    prompt: say ok",
      "    worktree: false",
      "    permissions: auto",
      "    checks: []",
      "    judge: true",
      "  - id: crew",
      "    type: team",
      "    needs: [open, closed, checked]",
      "    goal: say ok",
      "    worktree: false",
      "    members:",
      "      lead: { role: lead, permissions: auto }",
      "      coder: { role: code }",
      "",
    ].join("\n"),
  )
  const { client, modes } = recording()

  const result = await run({ client, trusted: true, workflow: await loadWorkflow(file), file, directory: root })
  const listed = (await workflowApprovals(file)).map((item) => item.id)

  expect(result).toMatchObject({ status: "succeeded" })
  expect(listed.toSorted()).toEqual(["checked", "crew/lead", "open"])
  const bypass = modes.filter((item) => item.mode === "bypass")
  expect([...new Set(bypass.map((item) => nodeOf(item.title)))].toSorted()).toEqual(listed.toSorted())
  expect(bypass.map((item) => item.allowBypass)).toEqual(bypass.map(() => true))
  // The nodes the lister does not name, the judge of `checked` among them, still ran, each in a session of its own.
  expect(
    modes
      .filter((item) => item.mode !== "bypass")
      .map((item) => nodeOf(item.title))
      .toSorted(),
  ).toEqual(["checked#1.judge", "closed", "crew/coder"])
}, 20_000)

// The same for an eval (class 12, the `orb eval --auto` door): the command hands the run `permissions: auto`, and each
// task runs as a verify node of it, so each task's session is created in bypass, while its judge, which always rejects,
// is not. Mutation: leave the run's default out of the create, and the task rows fail.
test("an eval run with permissions auto creates its task sessions in bypass and its judges not", async () => {
  const file = path.join(root, "bypass-suite.json")
  const suite = {
    name: "bypass",
    models: ["ollama/a"],
    tasks: [
      { id: "judged", prompt: "say ok", checks: [], judge: true },
      { id: "plain", prompt: "say ok", checks: [] },
    ],
  }
  await Bun.write(file, JSON.stringify(suite))
  const { client, modes } = recording()

  const result = await evaluate({ client, trusted: true, suite, file, directory: root, permissions: "auto" })

  expect(result.scores?.map((score) => [score.task, score.passed])).toEqual([
    ["judged", true],
    ["plain", true],
  ])
  const byNode = modes.map((item) => ({ node: nodeOf(item.title), mode: item.mode, allowBypass: item.allowBypass }))
  expect(
    byNode
      .filter((item) => item.mode === "bypass")
      .map((item) => item.node)
      .toSorted(),
  ).toEqual(["ollama/a.judged", "ollama/a.plain"])
  expect(byNode.filter((item) => item.mode === "bypass").every((item) => item.allowBypass === true)).toBe(true)
  expect(byNode.filter((item) => item.mode !== "bypass").map((item) => item.node)).toEqual(["ollama/a.judged#1.judge"])
})
