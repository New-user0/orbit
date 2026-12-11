# Orbit Flow

Orbit has two ways to run several agents on one task:

- **The `workflow` tool**, used by the agent itself during a chat. You ask for something ("write tests for this
  repo", "add CSV export with a review"); the agent decides how to split it and writes a short orchestration
  program, for example a writer, then a reviewer and a bug hunter in parallel, then a fixer. Each subagent works in
  its own child session, and only the program's result returns to the main agent, which keeps its context for
  planning and reviewing the outcome.
- **`orb flow`**, for workflows you write and keep in the repository, run from the command line with worktrees,
  merging, a run log and resume. The rest of this page describes `orb flow`.

## The workflow tool

The main agent calls `workflow` with a `description` and a `script`. The script runs in Orbit's confined
JavaScript interpreter: no imports, timers, filesystem or network; all real work happens in the subagents.

```js
const draft = await tools.agent({ description: "Write CSV export", prompt: "Add CSV export to src/report.ts ..." })
const [review, bugs] = await Promise.all([
  tools.agent({ description: "Review export", prompt: `Review this change. Do not edit files.\n${draft}` }),
  tools.agent({
    description: "Hunt export bugs",
    prompt: "Find bugs in the CSV export in src/report.ts. Do not edit files.",
  }),
])
const fix = await tools.agent({ description: "Fix findings", prompt: `Fix these findings:\n${review}\n${bugs}` })
return { review, bugs, fix }
```

- `tools.agent({ description, prompt, agent?, model?, phase? })` runs one subagent (default `general`) and returns
  its final reply; it throws if the subagent fails. `phase` names the stage it belongs to (such as Discover, Build or
  Verify); the TUI and VS Code group agents by phase.
- At most 4 subagents run at once, and one workflow starts at most 24.
- Subagents cannot start workflows or subagents of their own, unless `experimental.subagent_depth` allows nesting.
- The tool follows the `subagent` permission: denying `subagent` for an agent also hides `workflow`, and the
  permission is checked for each subagent type the script uses.
- Interrupting the main session stops every running subagent. In the TUI and VS Code, the workflow shows a card
  with each phase's progress and a row per subagent (model, tokens, time); click one to open its session. The
  agents chip by the prompt, or `/map` in the TUI, opens the agent map of the session and every agent under it.

Orbit Flow runs workflows of several agents as one recorded, resumable run. A workflow is a plain TypeScript or
JavaScript file whose default export has a `name` and an async `run(ctx)`. It needs no imports, so it runs under the
compiled `orb` as well as from source.

```ts
// .orbit/workflows/feature.ts
export default {
  name: "feature",
  async run(ctx) {
    const plan = await ctx.agent("plan", {
      prompt: `Write a short plan for: ${ctx.input.task}`,
      agent: "plan",
      worktree: false,
    })
    const [api, ui, tests] = await ctx.parallel([
      () => ctx.agent("api", { prompt: `Implement the API part of this plan:\n${plan.text}` }),
      () => ctx.agent("ui", { prompt: `Implement the UI part of this plan:\n${plan.text}` }),
      () =>
        ctx.agent("tests", {
          prompt: `Write tests for this plan:\n${plan.text}`,
          model: "ollama/qwen3:8b",
          retry: { fallbackModels: ["tachyon/gpt-5.4"] },
          onError: "continue",
        }),
    ])
    return ctx.merge("merge", [api, ui, tests])
  },
}
```

```sh
orb flow run .orbit/workflows/feature.ts --model tachyon/claude-opus-4-5@20251101 --input task="add CSV export"
orb flow ls
orb flow show <run>
orb flow resume <run>
orb flow approve <run> <gate> [--reject] [--note "..."]
orb flow cost <run>
orb flow clean [<run>]
orb flow watch [<run>]
orb flow replay <run> [--file <workflow>]
orb flow trace <run> [--format otlp] [--otlp <collector url>]
orb eval <suite> --models a,b
```

`orb flow run`, `orb flow resume` and `orb eval` stop, before they do any work, in a folder that is not trusted and
whose own config holds something back, such as hooks or plugins. They also stop, even where the folder holds no config
at all, when the workflow or suite brings code, commands, approvals or agents that a run would carry out:

- **A TypeScript or JavaScript workflow or suite**, because loading one runs the code in it. `orb flow replay` stops
  for a workflow module as well.
- **A YAML workflow, or a YAML or JSON suite, that defines shell commands:** a `check` node, a `verify` node's
  `checks`, or a suite task's `checks`. A run executes them through the platform shell with no permission step in
  front of them, and a fresh clone can bring such a file. The refusal lists the commands it found. A file that defines
  none, such as a `verify` node whose `checks` are empty, runs as before. `orb flow replay` is not stopped for commands,
  because a replay answers every check from the recording and runs none.
- **A YAML workflow that sets `permissions: auto`** on an agent or verify node, or on a member of a team. A run with
  `--auto` then starts that node's session in the bypass permission mode, which lets through the questions that no rule wrote, so
  the file would choose bypass for you; see [Permissions](#permissions). The refusal lists each such node, a team
  member as `team/member`, with the value as written. A value that is a template, such as `{{plan.text}}`,
  counts as well, because it is filled in when the node starts and an agent's reply can say `auto`. `--auto` is your
  own flag, so it is not held up, and neither is `orb flow replay`, which calls no model. A suite cannot set
  `permissions`.
- **A YAML workflow, or a YAML or JSON suite, that names an agent:** the `agent` of an agent or verify node, of a
  verify node's `judge` or of a member of a team, or the `agent` of a suite task's `judge`. It runs that node as one of
  your agents, and an agent's own rules decide over Orbit's built-in ones and over the question no rule wrote, so the
  file could pick an agent whose rules allow what your other agents are asked about; see [Permissions](#permissions). The refusal lists each one with the agent as written, a
  `judge` as `node/judge` and a team member as `team/member`. A value that is a template, such as `{{plan.text}}`,
  counts as well, because it is filled in when the node starts. A file that names none runs as before, and `orb flow replay`
  is not stopped, because a replay answers every node from the recording and opens no session.

`orb flow resume`, `orb eval --resume` and `orb flow replay` also stop in any folder that is not trusted, before they
read its run store, whatever the folder holds and whatever the file defines. They go on from a run that the store
records, and a clone can ship a store with any run in it, naming for instance the folder that a resumed verify node's
reviewer works in. Where the list above says that `orb flow replay` is not stopped, it is about what the file defines;
the folder that the replay runs in has to be trusted all the same.

The folder that holds the file is asked as well, after the folder you run in, because the file is all that a run takes
from it. A workflow or suite file that lies in another project than the one you run in, as in
`orb flow run ../examples/review.ts`, or that the run store names for `orb flow resume`, needs that project trusted too
before its module is imported or its commands, approvals or agents are carried out, whatever config the project holds.
The folders of one git repository share a decision, so a workflow in a folder of the repository you run in needs
nothing more. The refusal names the folder and gives `orb trust <folder>` for it, and `--trust` trusts both folders for
the run. A home directory is never trusted for good, so a file kept in one needs `--trust` on every run.

Run `orb trust` in the folder to trust it for good, or pass `--trust` to trust it for that run alone; see
[upgrading](upgrading.md).

A server older than workspace trust, such as a background service that was started before an upgrade and not restarted,
cannot say whether the folder is trusted. Where the check is only for held-back config, as it is for `orb run` and
`orb loop`, the command goes ahead with a warning on stderr, because such a server applies a folder's config without
asking. `orb flow run`, `orb flow resume`, `orb flow replay` and `orb eval` stop instead when they would import a
module, run shell commands, approve actions or run a node as an agent that a file names, because this process would do
that itself, and they say so. Restart the server (`orb service restart` for the background service), or pass
`--standalone`, or `--trust`, which also trusts the folder for the run. Both start a current private server.

## Writing `orb flow` workflows

## The context

| Call                                                            | Does                                                                                                                                                                                                            |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.agent(id, options)`                                        | Runs one agent in a fresh session and returns `{ status, text, model, branch, sessions, attempts, usage, error }`.                                                                                              |
| `ctx.parallel(tasks, { concurrency })`                          | Runs `() => Promise` tasks concurrently (default 4 at a time); results keep the task order. Every task settles before a failure is raised.                                                                      |
| `ctx.merge(id, results)`                                        | Merges the branches of succeeded worktree agents into your checkout in order. On a conflict it aborts that merge, leaves the checkout clean, and returns `{ status: "conflict", conflict: { branch, files } }`. |
| `ctx.input`                                                     | Values from `--input key=value` (repeatable) or `--input '{"json": true}'`.                                                                                                                                     |
| `ctx.gate(id, { message })`                                     | Waits for a person; returns `{ approved, note }`. See [Gates](#gates).                                                                                                                                          |
| `ctx.verify(id, { prompt, checks, judge, maxIterations, ... })` | An agent whose work must pass checks and a reviewer, retried with feedback. See [Verify loops](#verify-loops).                                                                                                  |
| `ctx.check(id, { command, in? })`                               | Runs a shell command (in an agent's worktree with `in`) and returns `{ ok, code, output }`. See [Verify loops](#verify-loops).                                                                                  |
| `ctx.team(id, { goal, members, lead?, maxRounds? })`            | Agents that work in one worktree and talk through messages and a board until the lead finishes. See [Teams](#teams).                                                                                            |
| `ctx.map(items, fn, { concurrency })`                           | Runs `fn(item, index)` for every item, at most `concurrency` (default 4) at a time; results keep the item order.                                                                                                |
| `ctx.log(message)`                                              | Prints and records a line in the run.                                                                                                                                                                           |

Agent options: `prompt`, `model` (`provider/model`; defaults to `--model`, which a resumed run keeps), `agent`, `worktree`, `retry`, `onError`, `permissions`,
`timeout` (milliseconds per attempt).

Node ids must be unique within a run and the workflow must call them in the same way each time: same input, same
ids. That is what lets a resumed run line up with its recording.

## YAML workflows

A `.yaml` or `.yml` file describes the same nodes as a graph, with no code:

```yaml
name: feature
budget: { maxTokens: 400000 }
nodes:
  - id: plan
    prompt: "Write a short plan for: {{input.task}}"
    worktree: false
  - id: api
    needs: [plan]
    prompt: "Implement the API part of this plan:\n{{plan.text}}"
  - id: ui
    needs: [plan]
    prompt: "Implement the UI part of this plan:\n{{plan.text}}"
  - id: tests
    type: verify
    needs: [api]
    prompt: "Write tests for the API change."
    checks: ["npm test"]
  - id: approve
    type: gate
    needs: [tests, ui]
    message: "Merge the API, UI and tests?"
  - id: merge
    type: merge
    needs: [approve]
    branches: [api, ui, tests]
output: merge
```

- `type` is `agent` (the default), `verify`, `team`, `check`, `gate` or `merge`. Other keys are that node's options,
  as in TypeScript. `check` takes `command` and `in` (a node id), and `merge` takes `branches` (node ids).
- A node starts as soon as every node in `needs` has finished, so independent branches run in parallel.
- `{{input.key}}` is the run's `--input`; `{{node.field}}` is a field of an upstream node's result, such as
  `{{plan.text}}` or `{{tests.review}}`. Objects are inserted as JSON.
- A rejected gate skips every node that depends on it.
- The output is the result of the `output` node, or every node's result by id.
- The file is checked before anything runs: unique ids, known types, required options, `needs` that exist, no
  cycles, and templates, `in` and `branches` naming only upstream nodes.
- A `check` node, and a `verify` node that has `checks`, run shell commands. In a folder that is not trusted, a
  workflow that has one is not run until the folder is trusted or `--trust` is passed, and the refusal lists the
  commands; see the note under the `orb flow` commands above.
- `permissions: auto` on an agent node, a verify node or a member of a team runs that node's session in the bypass
  permission mode in a run with `--auto`; see [Permissions](#permissions). A workflow that sets it is not run in a folder that is not trusted
  either, and the refusal lists the nodes.
- `agent` on an agent node, a verify node, the `judge` of a verify node or a member of a team runs it as one of your
  agents, with that agent's rules. A workflow that names one is not run in a folder that is not trusted either, and the
  refusal lists the nodes; see [Permissions](#permissions).

Eval suites can be YAML or JSON as well.

## Worktrees

In a git repository each agent runs in its own worktree, `.orbit/worktrees/<run>/<node>`, on branch
`orbit/<run>/<node>`, created from the commit the run started at. Parallel agents never edit the same files. When
the agent succeeds, its changes are committed to that branch. `.orbit/` is added to `.git/info/exclude`, so neither
the worktrees nor the run store show up in `git status`. Pass `worktree: false` for agents that only read or plan;
they run in the checkout itself. Branches and worktrees are kept after the run for inspection; remove them with
`git worktree remove` and `git branch -D`.

## Failures, retries and fallback

Each agent node retries according to `retry`:

| Field            | Default                                                                       |
| ---------------- | ----------------------------------------------------------------------------- |
| `maxAttempts`    | 2 per model                                                                   |
| `retryOn`        | `rate-limit`, `transient`, `timeout`                                          |
| `backoff`        | `{ initial: 1000, factor: 2, max: 30000 }`                                    |
| `fallbackModels` | none: models tried in order once the attempts on the previous model are spent |

Error classes are `rate-limit`, `transient`, `timeout`, `auth`, `quota`, `content`, `invalid`, `permission` and
`unknown`. A `permission` failure stops the node without trying fallback models.

Across runs, a model whose last 3 attempts in this repository all failed with `rate-limit`, `transient` or `timeout`
within the last minute is skipped, and the node moves on to its fallback models. One success closes the breaker
again.

With `onError: "fail"` (the default) a failed node fails the run, after its parallel siblings finish. With
`onError: "continue"` it returns a result with `status: "failed"` and the workflow decides what to do.

## Permissions

A run is unattended. When an agent asks to do something that needs approval, the run rejects it and tells the agent
to continue without it (`permissions: "reject"`, the default). The run never approves a request itself.

Pass `--auto` on `orb flow run`, `orb flow resume` or `orb eval` to start in the bypass permission mode the sessions of
the nodes that set `permissions: "auto"` and of those that set no `permissions`. A node that sets `"reject"` stays in
the default mode. Without `--auto` no node starts in bypass, whatever the file says: a node that sets `"auto"` runs in
the default mode, its requests are rejected, and the run ends with one line on stderr that names each such node that
ran a session in default in that run (not one a resume reuses from an earlier run) and says to run with `--auto`. Bypass lets through the questions that no rule wrote, such as the one
for a folder outside the project. A request that bypass still asks about, such as one that your own `ask` rules lead
to, reaches the run and is rejected, and the agent is told that the action needs permission even though
the node skips permission prompts. Rules you configured as `deny` stay denied either way. The judge of a verify node
never runs in bypass.

The server can refuse bypass: its settings or its organization's policy can turn it off, and a server that runs as root
outside Windows without `ORBIT_SANDBOXED=1` refuses it as well. A run with `--auto` in which a node would start in bypass
reads before its first node whether the server would refuse it, so that a root server stops the run before any node
runs. A workflow module or an eval suite cannot be read before it runs, so any run of one with `--auto` reads it. What
the run does for each refusal is in the table under [When the server refuses bypass](#when-the-server-refuses-bypass).

`permissions` is exactly `"reject"` or `"auto"`. Any other value (another word, another case, an empty string, a
number, a list, or `permissions:` with nothing after it) fails with one line that names the node and the value, as soon
as the value is known. A value without a template fails the load of the file, so nothing runs, and the trust check of a
folder that is not trusted fails with the same line. A template that names only the run's input, such as
`{{input.mode}}`, is filled in and checked before the first node starts. A template that names a node, such as
`{{plan.text}}`, is checked when its node starts: that node opens no session, the run fails, and no node starts after
it.

The run hears the requests of its nodes' sessions, and of the subagents they start, on the server's event stream. It
starts no node before that stream is live. When the stream ends during the run, the run opens it again and rejects
whatever was asked in between. A resumed run that continues a team member's session first rejects what the killed run
left waiting on that session or on one of its subagents, so the member's next turn does not wait for an answer
forever.

A node's own `reject` wins over `--auto`, and a node's own `auto` takes effect only with `--auto`. In a run with
`--auto`, a node that is set to `auto` gets done, without asking, whatever only the questions nobody wrote would have
stopped. So a workflow file that you did not write chooses which of its nodes your `--auto` puts in bypass,
and a folder that is not trusted is stopped from running one that sets `permissions: "auto"` on an agent or
verify node, or on a member of a team, until the folder is trusted or `--trust` is passed. The refusal lists each such
node, a team member as `team/member`. A `permissions` that is a template, such as `{{plan.text}}`, is listed as well,
because it is filled in when the node starts and an agent's reply can say `auto`. `--auto` is your own flag and nothing
the folder brings, so it is not held up. See the note under the `orb flow` commands above.

The commands of `check` nodes and of `checks` are not agent actions, so no permission rule is asked about them. A folder
that is not trusted is stopped from running them instead; see the same note.

Which agent runs a node decides which rules apply to it, and a file can choose. The `agent` of a node, of a team member
and of a `judge`, in a workflow or in a suite task, names one of your agents. An agent's own rules (its
`agents.<id>.permissions` entries) come after Orbit's built-in rules for that agent, and the last of them that matches
wins, so they can allow what a built-in rule asks about, such as reading a `.env` file. An allow among them also lifts
the question no rule wrote, such as the one for a folder outside the project. A deny or an ask in your top-level
`permissions` holds whichever agent runs. So if you gave an agent rules that allow what your other agents are asked
about, a workflow or suite that names it gets those actions done without asking, and the run's rejection of what is
asked never comes into play. With Orbit's default rules every agent allows the same, so nothing changes unless you gave
one agent wider rules than the rest.

That is a choice that the file makes for you, as `permissions: "auto"` is, so a folder that is not trusted is stopped
from running a YAML workflow or a YAML or JSON suite that names an agent, until the folder is trusted or `--trust` is
passed. The refusal lists each node with the agent it names as written, a `judge` as `node/judge` and a team member as
`team/member`. An `agent` that is a template, such as `{{plan.text}}`, is listed as well, because it is filled in when
the node starts and an agent's reply can name one. A TypeScript or JavaScript workflow is stopped whatever it names,
because loading it runs its code. `orb flow replay` is not stopped for it, because it opens no session, though it needs
its folder trusted as every command that goes on from the run store does. A suite task's own
`agent` chooses nothing, because an eval runs each task as a verify node and passes on only the task's `judge`. See the
note under the `orb flow` commands above.

In a folder that you trust, the file still chooses. If some of your agents have wider rules than the rest, look at the
`agent` and `judge` entries of a workflow or suite that you did not write before you trust the folder that holds it.

### When the server refuses bypass

Each row is how the server answers for an `auto` node of a run with `--auto`: the read before the first node
(`config.effective`, whose `permissions.bypass_reason` says why bypass is off) and the create of the node's session in
bypass. `orb flow run`, `orb flow resume` and `orb eval` print the run's lines on stderr. The test "the refusal table in
docs/flow.md" in `packages/flow/test/permissions.test.ts` drives the runner with every answer of every row and checks
each row against what the run did; the last column names the other tests that pin the row.

| Case | The server answers | The run | Pinned by |
| --- | --- | --- | --- |
| Bypass allowed | The read gives no reason, and the create starts the session in bypass. | Starts the node's session in bypass, and says once a run that its `auto` nodes skip permission prompts. | `packages/flow/test/permissions.test.ts` "the server starts it in bypass"; `packages/cli/test/flow.test.ts` "control: no policy" |
| Policy | The create is refused with a 403 `managed`, as the server's settings or its organization's policy turn bypass off. The read gives `managed`, or fails. | Starts the node's session again in default, prints the managed notice once a run, and rejects the node's asks with feedback that names the policy. | `packages/flow/test/permissions.test.ts` "policy turns bypass off", "policy keeps every auto node out of bypass"; `packages/cli/test/flow.test.ts` "managed disable_bypass_permissions" |
| A 403 whose reason this build does not know | The create is refused with a 403 whose reason this build does not know, as a newer server's can be. The read gives that reason. | Starts the node's session again in default, prints the managed notice once a run, and rejects the node's asks with feedback that names the policy. | `packages/flow/test/permissions.test.ts` "a 403 gives a reason this build does not know", "a reason this build does not know, with auto"; `packages/cli/test/flow.test.ts` "a reason this build does not know" |
| Root | The read gives `environment`: the server runs as root outside Windows without `ORBIT_SANDBOXED=1`. | Stops before its first node, with no session, and prints one line that names `ORBIT_SANDBOXED=1`. The command exits with status 1, and `orb eval --format json` also prints the error of type `environment` on stdout. | `packages/flow/test/permissions.test.ts` "the root guard, with auto", "a file-written auto with --auto"; `packages/cli/test/flow.test.ts` "the root guard stops the run before its first node", "the root guard stops the eval with a typed JSON error" |
| A 400 | The read gives no reason, and the create is refused with a 400, whatever its reason: `environment`, `unsupported`, `managed` or one this build does not know. | Runs the nodes before it, and fails the node with the server's reason. | `packages/flow/test/permissions.test.ts` "the server runs as root outside a sandbox", "a refusal that is not the 403 names managed" |
| A 403 for a reason that is not policy | The read gives no reason, and the create is refused with a 403 `not_allowed`, `environment` or `unsupported`. | Runs the nodes before it, and fails the node with the server's reason. | `packages/flow/test/permissions.test.ts` "the session was not given bypass", "a 403 names the root guard's reason", "a 403 names the reason a mode is not supported" |
| An older server | The read gives no `bypass_reason`, as a server too old to give one does, or fails, so a root server refuses only at the create, with a 400 `environment`. | Runs the nodes before it, and fails the node with the server's reason. | `packages/flow/test/permissions.test.ts` "a server too old to give a reason, with auto", "a read that fails, with auto" |
| A timeout | The read, or the create, does not answer. | Waits for the answer: neither call has a deadline, and a node's `timeout` counts only from its prompt. | `packages/flow/test/permissions.test.ts` "the refusal table in docs/flow.md" |

## Resume

Every run is an append-only event log in `.orbit/runs.db` at the repository root. `orb flow resume <run>` runs the
same workflow file again. A node that already succeeded with the same prompt, model, agent, worktree setting and
fallback models returns its recorded result without calling a model; everything else runs. A resumed worktree
node starts from the same base commit as the original run. The log is a file that a clone can bring, so a resume
runs only in a folder that is trusted, or with `--trust`.

## Gates

`ctx.gate(id, { message })` pauses the run for a decision. The first time the workflow reaches it, the run records
the question, lets running siblings finish, and stops with status `waiting` (exit code 2):

```js
const plan = await ctx.agent("plan", { prompt: "...", worktree: false })
const decision = await ctx.gate("approve-plan", { message: `Implement this plan?\n${plan.text}` })
if (!decision.approved) return { stopped: decision.note }
```

```sh
orb flow show <run>                          # ? approve-plan  waiting: Implement this plan? ...
orb flow approve <run> approve-plan --note "skip the UI part"
orb flow resume <run>
```

On resume, finished nodes return their recorded results, and the gate returns the decision: `{ approved: true,
note: "skip the UI part" }`. `--reject` returns `approved: false`; the workflow decides what that means. A gate can
be decided once.

## Budgets and cost

A budget limits a whole run: `--max-cost <dollars>` and `--max-tokens <n>` on `orb flow run` or `orb flow resume`,
or a default in the workflow:

```js
export default { name: "feature", budget: { maxCost: 2, maxTokens: 500000 }, async run(ctx) { ... } }
```

Spend is checked before every agent attempt, including retries and resumed runs. When the run has reached its
budget, it pauses at the gate `budget` instead of failing: approve it to continue with no budget for the rest of
the run, or reject it to stop the run. An attempt already running is not cut off, so a run can end slightly over.

`orb flow cost <run>` lists attempts, input and output tokens and cost by node and model, with a total.

Cost is what the session reports. Providers that do not return prices, such as Tachyon, are priced from the model's
`cost` in `orbit.json`, in US dollars per million tokens:

```jsonc
{
  "providers": {
    "tachyon": {
      "models": {
        "claude-opus-4-5@20251101": { "cost": { "input": 15, "output": 75 } },
      },
    },
  },
}
```

Without a price, cost shows as $0 and only `--max-tokens` limits the run.

## Verify loops

`ctx.verify` is an agent with a definition of done:

```js
const work = await ctx.verify("export", {
  prompt: "Add CSV export to src/report.ts.",
  checks: ["npm test", "npm run lint"],
  judge: { model: "tachyon/gpt-5.4", criteria: "Quoting of commas and newlines must follow RFC 4180." },
  maxIterations: 3,
})
```

Each iteration:

1. The author agent works in the node's worktree. From the second iteration, its prompt adds what failed last time.
   Its earlier changes are still there.
2. The checks run in that worktree in order, stopping at the first failure. A check passes when it exits 0. Commands
   run through `sh -c`, or `cmd /c` on Windows, with a 10-minute default timeout.
3. If they pass and `judge` is set, a reviewer gets the task and the diff since the run started. It must start its
   reply with `APPROVED`; anything else is a list of problems for the next iteration. The reviewer makes no changes.
   It uses the author's model unless `judge.model` names another, and a different model catches different mistakes.

The result is an agent result with `verified`, `iterations`, the last `checks` and the last `review`. It merges like
any other. After `maxIterations` without passing, the node fails, or returns `status: "failed"` with
`onError: "continue"`. Agent options such as `model`, `retry` and `permissions` apply to the author.

`ctx.check(id, { command, in })` runs one command on its own, for example to gate a merge:

```js
const tests = await ctx.check("tests", { command: "npm test", in: work })
if (!tests.ok) return { failed: tests.output }
```

Checks run again on resume. Agents and reviewers whose input has not changed are reused.

## Evals

`orb eval <suite>` runs every task of a suite on every model and scores whether the work passed its checks:

```js
// .orbit/evals/api.ts
export default {
  name: "api",
  models: ["tachyon/claude-opus-4-5@20251101", "ollama/qwen3.8:27b"],
  tasks: [
    { id: "pagination", prompt: "Add cursor pagination to GET /items.", checks: ["npm test -- items"] },
    {
      id: "rate-limit",
      prompt: "Limit POST /items to 10 per minute per user.",
      checks: ["npm test -- limits"],
      maxIterations: 2,
    },
  ],
}
```

```sh
orb eval .orbit/evals/api.ts                       # the suite's models
orb eval .orbit/evals/api.ts --models ollama/a,ollama/b --format json
```

- Each task is a verify node in its own worktree from the current commit. Models never see each other's work, and
  the checkout is not changed.
- `maxIterations` defaults to 1, which scores first-try success. Tasks can set `judge` like a verify node. A `judge`'s
  `agent` runs as one of your agents with its rules, so in a folder that is not trusted `orb eval` stops for a JSON or
  YAML suite whose tasks name one, and lists them as `task/judge`; see [Permissions](#permissions).
- The `checks` are shell commands, so in a folder that is not trusted `orb eval` stops for a JSON or YAML suite whose
  tasks have any, and lists them. It stops for a TypeScript or JavaScript suite whatever it holds, because importing it
  runs its code. Run `orb trust` once, or pass `--trust` for one run. Nearly every suite has `checks`, so in practice a
  suite needs the trust.
- `--concurrency n` runs n tasks at once (default 1).
- The report has passed tasks, pass rate, tokens, cost and time per model, and a task-by-model grid.
- An eval is a run like any other: `orb flow show` and `orb flow cost` work on it, and `orb eval <suite> --resume
<run>` finishes an interrupted one with the same models.

## Teams

`ctx.team` puts several agents in one worktree with roles, a lead, messages and a shared board:

```js
const result = await ctx.team("csv-export", {
  goal: "Add CSV export to the report page, with tests, reviewed.",
  members: {
    lead: { role: "Plan the work, assign it, check results, and decide when it is done." },
    coder: { role: "Implement what the lead assigns." },
    tester: { role: "Write and run tests for what the coder built; report failures to the coder." },
    reviewer: { role: "Review the changes for correctness and style. Do not edit files.", model: "tachyon/gpt-5.4" },
  },
  maxRounds: 8,
})
return ctx.merge("merge", [result])
```

How it runs:

- The first member leads, unless `lead` names another. It starts alone with the goal.
- Members talk with tags in their replies, which works with any model:
  - `<message to="coder">…</message>` to one member, or `to="all"`;
  - `<note key="plan">…</note>` to write the shared board;
  - the lead finishes with `<done>summary</done>`.
- In each round, every member with new messages takes one turn, one at a time, in the order they are listed. Their
  edits never collide. Each turn brings the messages that arrived and the whole board.
- Each member keeps its own session, so it remembers its earlier turns. Members may use different models.
- The team stops when the lead finishes (`done: true`), after `maxRounds` (default 8), or when nobody has anything
  pending even after the lead is asked to finish or hand out more work. Those last two fail the node, unless
  `onError: "continue"`.
- The result has `done`, `summary`, `rounds`, `turns`, every `messages` entry and the `board`, plus `branch` and
  `usage` like an agent result. Changes are committed to the team's branch, so `ctx.merge` takes the result.
- `orb flow show <run>` lists each turn (`csv-export/coder#3`) and the conversation. On resume, turns that already
  ran are reused, and the team carries on from there in the same sessions.

## Watching, replay and VS Code

`orb flow watch [<run>]` redraws a run's nodes and team conversation every second until it stops; without a run it
watches the newest.

`orb flow replay <run>` re-runs a finished run as a new run from its recorded results: no model calls, worktrees or
merges. Every node returns what the recording holds for its id. It connects to a server only to ask whether the folder
is trusted, before it reads the run store, and whether the folder that holds a workflow module is, before it loads the
module. It takes `--standalone`, `--server` and `--trust` as `orb flow run` does, and stops in a folder that is not
trusted. Uses:

- **Debugging a workflow's logic:** pass an edited copy with `--file`. Nodes whose inputs changed are reported
  (`~ node: its inputs differ from the recording`) and still return the recorded result. A node the recording lacks
  stops the replay (`Replay diverged`), because the replay cannot invent a model's answer.
- **Reproducing a run exactly:** the replay compares its output with the recorded one and exits with code 1 if they
  differ.

In the terminal UI, `/runs` (or **Orbit Flow runs** in the command palette) lists the runs of the current
directory. Selecting a run lists its nodes, with gates waiting for a decision at the top. Selecting a waiting gate
approves or rejects it, with or without a note. Then continue the run with `orb flow resume <run>`.

The VS Code extension has a **Runs** view: runs of the open folder with their nodes, updated live. Gates can be
approved or rejected there with a note, and runs resumed, watched and cleaned up.

## Traces

`orb flow trace <run>` prints a timeline of the run, its nodes and every model attempt, with start times and
durations. `--format otlp` prints the same spans as OpenTelemetry (OTLP/HTTP JSON), with `gen_ai.request.model`
and `gen_ai.usage.*` attributes on attempts. `--otlp http://collector:4318` sends them to that collector. Orbit
sends traces nowhere unless you give that flag.

## Cleaning up

Worktrees and branches stay after a run for inspection. `orb flow clean` removes them for every run that is not
running or waiting; `orb flow clean <run>` for one run. The run history in `.orbit/runs.db` stays.

`.orbit/runs.db` is a file in the repository, so a clone brings one of its own, and `orb flow` does not trust what it
says. It lists and acts on a run only when its ID has the shape that Orbit makes (`run_`, a timestamp of 14 digits, `_`
and 6 hexadecimal digits), so a row that names a path such as `../..` is not a run and `orb flow clean` never removes
anything outside `.orbit/worktrees`. `orb flow ls`, `show`, `watch`, `cost` and `trace` write control characters in the
names and messages it holds out as `\x1b`, so an escape sequence in a workflow's name cannot act on your terminal. The
`/runs` dialog of the terminal UI does the same, as the terminal UI writes text to the terminal as it is.

A workflow or a suite is a file in the repository as well, and a clone brings its own. `orb flow run`, `resume` and
`replay` and `orb eval` write the control characters in what such a file says out in the same way: in the progress they
print on standard error as the run goes (which is also where a line that a workflow passes to `ctx.log` appears), in the
gates a run waits at, in the failure of an eval or a replay, and in the task table of an eval. So does the failure of
any `orb` command, which keeps the line breaks of its message and writes out the rest. That covers the problems of an
invalid workflow, which lists its node IDs and types, and the file that the run store names for a run you resume or
replay. The title of each session that a run opens, `<workflow name> · <node>`, stays in your session database, and
the message of the commit that records a node's work, `orbit <run>: <node>`, stays in your repository, where `git log`
prints it as it is, so both are written out as well, and `orb session list` writes out whatever a title holds.

The JSON that these commands print for programs (`--format json` and `--format otlp`, and the result of `orb flow run`,
`resume` and `replay`) keeps every character. `JSON.stringify` escapes only U+0000 to U+001F, so DEL, the C1 controls
(U+009B and U+009D act like `ESC [` and `ESC ]` on a terminal that takes 8-bit controls) and format characters such as
a right-to-left override are written as `\u009b` or `\u202e`. `JSON.parse` turns them back into the same text.
