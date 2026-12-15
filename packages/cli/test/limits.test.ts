// clients-ux-26 part 3: the limits of `orb run` and `orb -p` end to end. Each run is the real CLI (src/index.ts) on a
// private server, against a scripted model of its own (an Ollama model the catalog lists without a price, so its spend is
// priced at the fixed tier, $5 in and $25 out per million tokens: 10 tokens in and 2 out cost $0.0001 a request). The
// result line reads its `steps` and `cost` from the server's turn usage (D4, D11), so `steps` are the main session's and
// `cost` is what the limit counted, subagents included. One cell drives `runNonInteractivePrompt` in process with the real
// generated client, to answer the turn usage read as a server from before the route does.
import { afterEach, expect, mock, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Orbit, type EventSubscribeOutput, type SessionMessageInfo } from "@orbit/client/promise"
import { runNonInteractivePrompt } from "../src/run/noninteractive"
import { orb, parseLines, raw } from "./fixture/print-harness"
import { scriptedModel, type ScriptedReply } from "./fixture/scripted-model"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// A foreground subagent: its own step answers the next scripted reply, and its steps are its own session's.
const delegate: ScriptedReply = {
  tool: { name: "Agent", input: { agent: "general", description: "child work", prompt: "answer" } },
}

/**
 * Runs `run` with a scripted model and a home of its own. `config` is merged into the orbit.json that points the Ollama
 * provider at the model; `extra` names further models the server lists (`ollama/<name>`).
 */
async function own<T>(
  replies: ReadonlyArray<ScriptedReply>,
  run: (model: ReturnType<typeof scriptedModel>, home: string) => Promise<T>,
  options: { config?: (written: Record<string, any>) => Record<string, any>; extra?: string[] } = {},
) {
  const model = scriptedModel(replies, 32_768, undefined, options.extra ?? [])
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-limits-")))
  await model.configure(home)
  if (options.config) {
    const file = path.join(home, "config", "orbit.json")
    await Bun.write(file, JSON.stringify(options.config(await Bun.file(file).json())))
  }
  try {
    return await run(model, home)
  } finally {
    await model.stop()
    await removeTree(home)
  }
}

const printRun = (model: ReturnType<typeof scriptedModel>, home: string, args: string[], format = "json") =>
  orb(["-p", "--standalone", "--model", model.model, "--output-format", format, ...args], undefined, home)

const orbRun = (model: ReturnType<typeof scriptedModel>, home: string, args: string[], format = "result") =>
  orb(["run", "--standalone", "--model", model.model, "--format", format, ...args], undefined, home)

// The plan test (decision 7, D1, D11): `--max-turns` is `--max-steps`, a step is one response of the main session, and a
// subagent's steps are its own. Two responses of the main session that each started a subagent reach the limit of 2;
// the subagents' two responses do not count, and no third request of the main session is sent. Control: `--max-steps`
// gives the same. Mutations: drop the alias; count the subagents' steps in the result.
test(
  "max_steps after 2 calls",
  async () => {
    const replies = [delegate, "child one", delegate, "child two", "never sent"]
    for (const flag of ["--max-turns", "--max-steps"]) {
      await own(replies, async (model, home) => {
        const run = await printRun(model, home, [flag, "2", "work"])
        expect({ flag, code: run.code }).toEqual({ flag, code: 1 })
        // Two main responses and two subagent responses; the limit stopped the third main request.
        expect(model.steps).toHaveLength(4)
        const result = parseLines(run.stdout).at(-1)
        expect(result).toMatchObject({ type: "result", is_error: true, subtype: "error_max_steps", steps: 2 })
      })
    }
    await own(replies, async (model, home) => {
      const run = await orbRun(model, home, ["--max-turns", "2", "work"])
      expect(run.code).toBe(1)
      expect(model.steps).toHaveLength(4)
      expect(JSON.parse(run.stdout)).toMatchObject({ is_error: true, subtype: "error_max_steps", usage: { steps: 2 } })
    })
  },
  CLI_STALL_LIMIT,
)

// FU-M4-004 (D4): the result's cost is the figure the cost limit counted, spend outside the root session's responses
// included. The main session's first response ($0.0001) is below the limit of $0.00015; the title and the subagent it
// started each spend $0.0001 more (whichever lands first ends the turn: a subagent is refused once its parent's turn is
// spent), so the turn ends at the limit before a second main request. The root's own responses alone, which the result
// summed before, stay below the limit it reports reaching. Mutation: sum the root session's responses on the client.
test(
  "the result cost equals what the limit counted",
  async () => {
    const replies = [delegate, "child one", "never sent"]
    const limit = 0.00015
    const spentIn = (error: unknown) => Number(/\$(\d+\.\d+)\.?$/.exec(String(error))?.[1])
    await own(replies, async (model, home) => {
      const run = await printRun(model, home, ["--max-cost", String(limit), "work"])
      expect(run.code).toBe(1)
      // No second request of the main session: its next step found the turn spent.
      expect(model.steps.filter((step) => step.user.includes("work"))).toHaveLength(1)
      const result = parseLines(run.stdout).at(-1)!
      expect(result).toMatchObject({ is_error: true, subtype: "error_max_cost" })
      expect(Number(result.cost)).toBeGreaterThanOrEqual(limit)
      // The limit's own message names what it counted (to four places); the result reports at least that.
      expect(Number(result.cost)).toBeGreaterThanOrEqual(spentIn(result.error) - 0.00005)
    })
    await own(replies, async (model, home) => {
      const run = await orbRun(model, home, ["--max-cost", String(limit), "work"])
      expect(run.code).toBe(1)
      const result = JSON.parse(run.stdout)
      expect(result).toMatchObject({ is_error: true, subtype: "error_max_cost" })
      expect(result.usage.cost).toBeGreaterThanOrEqual(limit)
      expect(result.usage.cost).toBeGreaterThanOrEqual(spentIn(result.error) - 0.00005)
    })
  },
  CLI_STALL_LIMIT,
)

// FU-M2-077 (class 15): the help says what `--max-steps` counts, and the result description says `steps` is the main
// session's. Mutation: the old text ("model calls", "counts the steps of subagents").
test(
  "help says what --max-steps counts",
  async () => {
    const text =
      "Stop after this many steps of the main session; a step is one model response, and retries, continuations and subagents' steps do not count."
    for (const args of [["run", "--help"], ["--help"]]) {
      const help = await orb(args)
      const flat = help.stdout.replace(/\s+/g, " ")
      expect({ args, has: flat.includes(text) }).toEqual({ args, has: true })
      expect(flat).not.toContain("Stop after this many model calls")
      expect(flat).not.toContain("counts the steps of subagents")
    }
  },
  CLI_STALL_LIMIT,
)

// D12: a fallback equal to the explicit main model is a usage error before anything is sent, in both commands. Control:
// a different fallback runs. Mutation: drop the check.
test(
  "--fallback-model equal to --model is refused",
  async () => {
    await own(
      ["ok"],
      async (model, home) => {
        for (const run of [
          await printRun(model, home, ["--fallback-model", model.model, "hello"]),
          await orbRun(model, home, ["--fallback-model", model.model, "hello"]),
        ]) {
          expect(run.code).toBe(1)
          expect(`${run.stdout}${run.stderr}`).toContain("--fallback-model")
        }
        expect(model.requests).toHaveLength(0)

        const control = await printRun(model, home, ["--fallback-model", "ollama/other:1b", "hello"])
        expect({ code: control.code, stderr: control.code === 0 ? "" : control.stderr }).toEqual({ code: 0, stderr: "" })
        expect(model.steps.length).toBeGreaterThan(0)
      },
      { extra: ["other:1b"] },
    )
  },
  CLI_STALL_LIMIT,
)

// D12: `--fallback-model default` names the configured default `model`, and the prompt carries that model as its
// fallback. Control: the same model given by its ID. Mutation: pass `default` through as a model name.
test(
  "--fallback-model default names the default model",
  async () => {
    await own(
      ["ok"],
      async (model, home) => {
        // The control first, so a failure of `default` is the only difference.
        for (const fallback of ["ollama/other:1b", "default"]) {
          const run = await printRun(model, home, ["--fallback-model", fallback, "hello"])
          expect({ fallback, code: run.code, stderr: run.code === 0 ? "" : run.stderr }).toEqual({
            fallback,
            code: 0,
            stderr: "",
          })
          const sessionID = String(parseLines(run.stdout).at(-1)?.sessionID)
          const dump = await orb(["session", "export", sessionID, "--standalone"], undefined, home)
          expect(dump.code).toBe(0)
          const exported = JSON.parse(dump.stdout)
          const prompt = (exported.messages as Array<Record<string, any>>).find((message) => message.type === "user")
          expect({ fallback, model: prompt?.turn?.fallbackModel }).toEqual({
            fallback,
            model: expect.objectContaining({ providerID: "ollama", id: "other:1b" }),
          })
        }
      },
      { extra: ["other:1b"], config: (written) => ({ ...written, model: "ollama/other:1b" }) },
    )
  },
  CLI_STALL_LIMIT,
)

// D13: `--max-budget-usd` is accepted as an alias of `--max-cost`, in both commands. Mutation: drop the alias.
test(
  "--max-budget-usd is --max-cost",
  async () => {
    const replies = [delegate, "child one", "never sent"]
    for (const command of [printRun, orbRun]) {
      await own(replies, async (model, home) => {
        const run = await command(model, home, ["--max-budget-usd", "0.00015", "work"])
        expect(run.code).toBe(1)
        // The last line is the result; an unknown flag prints the help instead.
        expect(run.stdout.trim().split(/\r?\n/).at(-1)).toContain('"subtype":"error_max_cost"')
      })
    }
  },
  CLI_STALL_LIMIT,
)

// Class 9: a model ID that holds ESC ] 0 BEL, named by the refusal of a fallback equal to the model, reaches the terminal
// escaped in every format: no line holds a character that acts on a terminal. Mutation: print it with JSON.stringify,
// which leaves U+009B and U+202E as they are.
test(
  "a fallback model ID with ESC ] 0 BEL is printed escaped",
  async () => {
    const hostile = "ollama/evil\u001b]0;pwned\u0007\u009b2K‮name"
    await own(["ok"], async (model, home) => {
      const commands = [
        ...["text", "json", "stream-json"].map((format) => [
          "-p",
          "--standalone",
          "--model",
          hostile,
          "--fallback-model",
          hostile,
          "--output-format",
          format,
          "hello",
        ]),
        ["run", "--standalone", "--model", hostile, "--fallback-model", hostile, "--format", "result", "hello"],
      ]
      for (const command of commands) {
        const run = await orb(command, undefined, home)
        expect(run.code).toBe(1)
        const printed = `${run.stdout}${run.stderr}`
        expect(printed).toContain("--fallback-model")
        expect(printed).toContain("evil")
        for (const line of printed.split(/\r?\n/)) expect(line).not.toMatch(raw)
      }
      expect(model.requests).toHaveLength(0)
    })
  },
  CLI_STALL_LIMIT,
)

// D2: `orb stats --cost` says the cost is estimated when a model it counted has no price in the catalog, as the
// reference's cost summary says its costs may be inaccurate. Control: the same run on a model priced in config has no
// note. Mutation: drop the note.
test(
  "cost is marked estimated for an unpriced model in orb stats",
  async () => {
    for (const priced of [false, true]) {
      await own(
        ["ok"],
        async (model, home) => {
          const run = await printRun(model, home, ["hello"])
          expect(run.code).toBe(0)
          const stats = await orb(["stats", "--cost", "--all", "--standalone"], undefined, home)
          expect(stats.code).toBe(0)
          expect({ priced, estimated: /estimated/i.test(stats.stdout) }).toEqual({ priced, estimated: !priced })
        },
        priced
          ? {
              config: (written) => ({
                ...written,
                providers: {
                  ollama: { ...written.providers.ollama, models: { "scripted:1b": { cost: { input: 1, output: 2 } } } },
                },
              }),
            }
          : {},
      )
    }
  },
  CLI_STALL_LIMIT,
)

// The cells below drive `runNonInteractivePrompt` in process. The client is the real generated one; the routes the run
// reads are answered in process, and only the turn usage read goes through its fetch, which a server from before the
// route answers with 404 and no body.
type V2Event = EventSubscribeOutput
const location = { directory: "/work", workspaceID: "wrk_1" }

const turnEvents = (inboxID: string): V2Event[] => [
  {
    id: "evt_prompted",
    created: 0,
    type: "session.inbox.delivered",
    durable: { aggregateID: "ses_1", seq: 0, version: 1 },
    data: { sessionID: "ses_1", inboxID },
  },
  {
    id: "evt_step_started",
    created: 1,
    type: "session.step.started",
    durable: { aggregateID: "ses_1", seq: 1, version: 1 },
    data: {
      started: 1,
      sessionID: "ses_1",
      assistantMessageID: "msg_answer",
      agent: "build",
      model: { providerID: "test", id: "test-model" },
    },
  },
  {
    id: "evt_text_ended",
    created: 2,
    type: "session.text.ended",
    durable: { aggregateID: "ses_1", seq: 2, version: 1 },
    data: { sessionID: "ses_1", assistantMessageID: "msg_answer", ordinal: 0, text: "Done." },
  },
  {
    id: "evt_step_ended",
    created: 3,
    type: "session.step.ended",
    durable: { aggregateID: "ses_1", seq: 3, version: 1 },
    data: {
      sessionID: "ses_1",
      assistantMessageID: "msg_answer",
      finish: "stop",
      cost: 0.1,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  },
  {
    id: "evt_succeeded",
    created: 4,
    type: "session.execution.succeeded",
    durable: { aggregateID: "ses_1", seq: 4, version: 1 },
    data: { sessionID: "ses_1" },
  },
]

const answer: SessionMessageInfo = {
  id: "msg_answer",
  type: "assistant",
  agent: "build",
  model: { providerID: "test", id: "test-model" },
  content: [{ type: "text", text: "Done." }],
  finish: "stop",
  cost: 0.1,
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 2, completed: 3 },
}

/**
 * Runs one prompt in process against an older server. `history` is what the server projected after the prompt, oldest
 * first; `envelope` is `orb -p`'s output contract.
 */
async function olderServer(
  format: "default" | "json" | "stream-json" | "result",
  options: { envelope?: boolean; jsonSchema?: Record<string, unknown>; history?: SessionMessageInfo[] } = {},
) {
  const asked: string[] = []
  const sdk = Orbit.make({
    baseUrl: "https://orbit.test",
    fetch: (async (request: RequestInfo | URL) => {
      const url = new URL(request instanceof Request ? request.url : String(request))
      if (url.pathname === "/api/session/ses_1/turn/usage") {
        asked.push(`${url.pathname}?message=${url.searchParams.get("message")}`)
        return new Response(null, { status: 404 })
      }
      throw new Error(`unstubbed request: ${url}`)
    }) as unknown as typeof fetch,
  })
  const values: V2Event[] = [{ id: "evt_connected", type: "server.connected", data: {} } as V2Event]
  let wake: (() => void) | undefined
  const idle = Promise.withResolvers<void>()
  const stream = (async function* () {
    while (true) {
      const value = values.shift()
      if (!value) {
        await new Promise<void>((resolve) => (wake = resolve))
        continue
      }
      if (value.type === "session.execution.succeeded") setTimeout(idle.resolve, 0)
      yield value
    }
  })()
  let promptID = "msg_prompt"
  spyOn(sdk.event, "subscribe").mockImplementation(() => stream as never)
  spyOn(sdk.shell, "list").mockImplementation(async () => ({ data: [] }) as never)
  spyOn(sdk.permission, "list").mockImplementation(async () => [] as never)
  spyOn(sdk.session, "interrupt").mockImplementation(async () => undefined as never)
  spyOn(sdk.session.inbox, "cancel").mockImplementation(async () => undefined as never)
  spyOn(sdk.session.form, "list").mockImplementation(async () => [] as never)
  spyOn(sdk.form, "list").mockImplementation(
    async () => ({ location: { ...location, project: { id: "proj_1", directory: "/work" } }, data: [] }) as never,
  )
  spyOn(sdk.session, "wait").mockImplementation(() => idle.promise as never)
  spyOn(sdk.message, "list").mockImplementation(
    async () =>
      ({
        data: [
          { id: "msg_idle", type: "idle", outcome: "succeeded", time: { created: 5 } },
          ...(options.history ?? [answer]).toReversed(),
          { id: promptID, type: "user", text: "hello", time: { created: 1 } },
        ] satisfies SessionMessageInfo[],
        cursor: {},
      }) as never,
  )
  spyOn(sdk.session, "prompt").mockImplementation(async (request) => {
    promptID = request.id ?? "msg_prompt"
    values.push(...turnEvents(promptID))
    wake?.()
    return {
      id: promptID,
      sessionID: "ses_1",
      time: { created: 1 },
      type: "user",
      payload: { text: "hello", turn: request.turn },
      delivery: "steer",
    } as never
  })

  const stdout: string[] = []
  const stderr: string[] = []
  const exitCode = process.exitCode
  const stdoutWrite = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  try {
    const thrown = await runNonInteractivePrompt({
      client: sdk,
      sessionID: "ses_1",
      location,
      message: "hello",
      files: [],
      thinking: false,
      format,
      ...(options.envelope ? { envelope: { cwd: "/work", version: "test" } } : {}),
      ...(options.jsonSchema ? { jsonSchema: options.jsonSchema } : {}),
      turn: { maxSteps: 3 },
      attached: false,
      renderTool: () => Promise.resolve(),
      renderToolError: () => Promise.resolve(),
    }).then(
      () => undefined,
      (error: unknown) => error,
    )
    return { asked, promptID, stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode, thrown }
  } finally {
    process.exitCode = exitCode ?? 0
    stdoutWrite.mockRestore()
    stderrWrite.mockRestore()
  }
}

afterEach(() => {
  mock.restore()
  process.exitCode = 0
})

const lines = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))

// Classes 7 and 13: a run that prints a result line (`orb run --format result`, and `orb -p` with json or stream-json)
// reads the turn usage once its turn has ended. Against a server from before the route it cannot report what its limits
// counted, so it prints a JSON error and exits 1 instead of a figure of its own. Mutations: ignore the 404 and report
// the client's own sums; read it only for the result format, or only for the envelope's lines.
test(
  "an older server's 404 on turn usage prints a JSON error, exit 1",
  async () => {
    const result = await olderServer("result")
    expect(result.asked).toEqual([`/api/session/ses_1/turn/usage?message=${result.promptID}`])
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ type: "result", is_error: true })

    // `orb -p --output-format json` is the result format with the envelope; `stream-json` ends with the result line.
    for (const format of ["result", "stream-json"] as const) {
      const envelope = await olderServer(format, { envelope: true })
      expect({ format, asked: envelope.asked }).toEqual({
        format,
        asked: [`/api/session/ses_1/turn/usage?message=${envelope.promptID}`],
      })
      expect(envelope.exitCode).toBe(1)
      const printed = lines(envelope.stdout)
      expect(printed.filter((line) => line.type === "error")).toHaveLength(format === "stream-json" ? 1 : 0)
      expect(printed.at(-1)).toMatchObject({
        type: "result",
        is_error: true,
        error: expect.stringContaining("older than this client"),
      })
    }
  },
  CLI_STALL_LIMIT,
)

// Class 7: a run that prints no figure (`orb run --format json` and `stream-json`, the text format, and `orb -p`'s
// `--json-schema` text) does not read the turn usage, so a server one version behind does not fail it. Mutations: read
// it for every format but text; read it only for `lines`.
test(
  "a run that prints no figure does not read turn usage, and an older server does not fail it",
  async () => {
    const cells = [
      ["orb run --format json", "json", {}],
      ["orb run --format stream-json", "stream-json", {}],
      ["the text format", "default", {}],
      ["--json-schema text", "default", { envelope: true, jsonSchema: { type: "object" } }],
    ] as const
    for (const [name, format, options] of cells) {
      const run = await olderServer(format, options)
      expect({ name, asked: run.asked }).toEqual({ name, asked: [] })
      expect(`${run.stdout}${run.stderr}`).not.toContain("older than this client")
      if (format === "json" || format === "stream-json") {
        expect({ name, code: run.exitCode }).toEqual({ name, code: 0 })
        expect(lines(run.stdout).filter((line) => line.type === "error")).toEqual([])
      }
      if (format === "default" && !("jsonSchema" in options)) {
        expect({ name, code: run.exitCode }).toEqual({ name, code: 0 })
        expect(run.stdout).toContain("Done.")
      }
    }
  },
  CLI_STALL_LIMIT,
)

// FU-M4-201, the runner-notice delivery rule: only a notice the runner recorded (a synthetic message with no delivery)
// replaces a response, as the server reads it. A client's synthetic message whose metadata names an output-escalation
// notice and the response it replaces is shown as it was written: the response stays in the answer, and no line tells a
// program to drop it; its description prints as that of any other synthetic message that names a notice does. Control:
// the runner's notice drops the response and prints only the line that names it. Mutations: drop the delivery check in
// `reconcile`; print nothing for a client's message.
test(
  "a client's output-escalation message does not drop the response it names",
  async () => {
    const draft: SessionMessageInfo = {
      ...answer,
      id: "msg_draft",
      content: [{ type: "text", text: "Draft" }],
      finish: "length",
    }
    const notice = (delivery?: "steer" | "queue"): SessionMessageInfo => ({
      id: "msg_notice",
      type: "synthetic",
      text: "Answer again.",
      description: "Answer again from the start.",
      metadata: { notice: "output-escalation", replaces: "msg_draft" },
      ...(delivery ? { delivery } : {}),
      time: { created: 4 },
    })
    for (const delivery of [undefined, "steer", "queue"] as const) {
      const history = [draft, notice(delivery), answer]
      const kept = delivery !== undefined
      const text = await olderServer("default", { history })
      expect({ delivery, code: text.exitCode }).toEqual({ delivery, code: 0 })
      expect({ delivery, kept: text.stdout.includes("Draft") }).toEqual({ delivery, kept })
      expect(text.stdout).toContain("Done.")

      const json = await olderServer("json", { history })
      expect({ delivery, notices: lines(json.stdout).filter((line) => line.type === "notice") }).toEqual({
        delivery,
        notices: kept
          ? [
              {
                type: "notice",
                timestamp: expect.any(Number),
                sessionID: "ses_1",
                notice: "output-escalation",
                message: "Answer again from the start.",
              },
            ]
          : [
              {
                type: "notice",
                timestamp: expect.any(Number),
                sessionID: "ses_1",
                notice: "output-escalation",
                replaces: "msg_draft",
              },
            ],
      })
    }
  },
  CLI_STALL_LIMIT,
)
