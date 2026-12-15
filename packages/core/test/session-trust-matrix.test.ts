import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Duration, Effect, Layer } from "effect"
import { LanguageModel, type LLMRequest } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols/openai-chat"
import { TestLLM } from "@orbit/ai/testing"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNodePlatform } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Job } from "@orbit/core/job"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { ID, Model } from "@orbit/core/model"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { untrustedMessage } from "@orbit/util/trust-advice"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// sweep-m6-b-trust-2, the coordinator's matrix of 13 Dec (class 12, class 13): every door that hands a child or a
// command's prompt to core `Session`, crossed with every moment a folder's trust can end around it. Each refused cell
// shows the person and the model one refusal: the folder, written out, and how to trust it, which is
// `WorkspaceTrust.UntrustedError`'s own message, and nothing it refused has changed: no child made, no agent or model
// switched, no model asked. Work admitted before the revoke waits in the inbox, as a drain never starts in a folder
// that is not trusted.
//
// Entry points, all production: the parent's model calls the Agent tool (new, continued as another agent, background)
// or the Workflow tool through the real runner; `Session.command` runs a command of the folder's config that switches
// the agent and model and prompts in the thread, or that starts a subagent.
//
// Moments, each forced by a hook the call itself passes, never by timing:
// - before: the folder is revoked before the call: while the parent's model request that asks for the tool is held, or
//   before `Session.command`.
// - inside: revoked while the call runs, after its first gate and before admission, by the `permission.evaluate` hook of
//   the call's own question (the Agent tool's admission ask, the command template's shell span ask), which a person can
//   hold open for as long as they take.
// - admitted: revoked by the `session.prompt` hook, which runs after the prompt's trust read and before it is admitted,
//   so the prompt is admitted and the refusal comes from the job's `Session.resume` (or, for a prompt in the thread,
//   nothing runs until the folder is trusted).
// - never revoked: the control.
//
// Mutations, each run against this table: give `WorkspaceTrust.UntrustedError` no message of its own (the job's failure
// then reads as the bare tag, and `Session.command` refuses with ""), and 17 refused cells fail; map every failure
// inside a command to `Command.ExecutionError` again (`Command.execute`), and both command rows inside fail; switch
// before the prompt's own trust read in `Session.prompt`, and the continue and command-prompt rows inside record the
// switched agent; drop the continued child's `switchTo`, or a command's, and their admitted and control rows keep the
// old agent; answer a tool's refusal with the call site's own message, and the Workflow rows before and inside lose the
// folder; drop `Session.command`'s own gate, and both command rows before expand the template and ask for its shell span;
// cancel a session's waiting inbox when `Session.resume` refuses it, and the admitted subagent command's child holds
// nothing (`held`), as the admitted Agent and Workflow rows' children do (`waiting`).

const llmLayer = TestLLM.testLayer({ fallback: TestLLM.text("Unexpected request", "matrix-unexpected") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Session.node,
        LocationServiceMap.node,
        Global.node,
        WorkspaceTrust.node,
        Job.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.llmClient.replace(llmLayer),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Model.node.replace(
          Layer.mock(Model.Service, {
            get: (providerID, id) =>
              Effect.succeed(
                Model.Info.make({
                  ...Model.Info.default(providerID, id),
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                }),
              ),
            all: () => Effect.succeed([]),
            available: () => Effect.succeed([]),
            default: () => Effect.undefined,
            small: () => Effect.undefined,
          }),
        ),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            resolve: (session) =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: session.model?.id ?? "parent", provider: "test", route: OpenAIChat.route }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  ),
)

const entries = [
  "Agent spawn",
  "Agent continue",
  "Workflow",
  "Agent background",
  "command inner prompt",
  "command subagent create",
] as const
const moments = ["before", "inside", "admitted", "never revoked"] as const
type Entry = (typeof entries)[number]
type Moment = (typeof moments)[number]

const parentModel = Model.Ref.make({ id: ID.make("parent"), providerID: Provider.ID.make("test") })
// What each brief says, so the served model can tell the requests apart and the rows can count them.
const brief = "Inspect the module"
const again = "Look again at the module"
const inner = "Carry on with the plan"
const review = "Review the change"

const texts = (request: LLMRequest) =>
  request.messages.flatMap((message) =>
    message.role === "user" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
  )
const asks = (request: LLMRequest, text: string) => texts(request).some((item) => item.includes(text))

/** What a cell observed: where the refusal showed, what was made, switched and asked, and what waits. */
type Observed = {
  /** The text the refusal reached a person or the model as: a command's error, the tool's error or the notice. */
  readonly refusal: string | undefined
  /** The tag of the error `Session.command` failed with. */
  readonly typed?: string
  /** Questions a command's template shell span asked: none once the command's own gate refused it. */
  readonly spans?: number
  /** Children made by the call. */
  readonly children: number
  /** The agent and model of the session the call could switch: the continued child, or the command's session. */
  readonly agent: string | undefined
  readonly model: string | undefined
  /** Model requests for the work the call hands over. */
  readonly asked: number
  /** Items waiting in the inbox of the session the call handed work to. */
  readonly waiting: number
  /** Items waiting in the inbox of the child a command made: its prompt, until a drain consumes it. */
  readonly held?: number
}

describe("sweep-m6-b-trust-2 the refusal of a folder whose trust ended, at every door and moment", () => {
  for (const entry of entries)
    for (const moment of moments)
      it.live(
        `${entry}, ${moment}`,
        () =>
          Effect.gen(function* () {
            const cell = yield* run(entry, moment)
            expect(cell.observed).toEqual(expected(entry, moment, cell.directory))
          }),
        CORE_STALL_LIMIT,
      )
})

const run = Effect.fnUntraced(function* (entry: Entry, moment: Moment) {
  const trust = yield* WorkspaceTrust.Service
  const sessions = yield* Session.Service
  const llm = yield* TestLLM.Test
  const global = yield* Global.Service
  const locations = yield* LocationServiceMap.Service
  const tmp = yield* tmpdirScoped()
  const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
  const command = entry === "command inner prompt" || entry === "command subagent create"
  // The person's own config has a primary agent a command can switch to; the folder's config has the two commands, each
  // with a shell span, whose question is where a revoke inside the call lands.
  yield* Effect.promise(async () => {
    await Bun.write(
      path.join(global.config, "orbit.json"),
      JSON.stringify({ agents: { switched: { mode: "primary", description: "Switched to by a command" } } }),
    )
    await Bun.write(
      path.join(directory, "orbit.json"),
      JSON.stringify({
        commands: {
          inner: { template: `${inner}: !\`printf span\``, agent: "switched", model: "test/switched" },
          sub: { template: `${review}: !\`printf span\``, subagent: true, agent: "general", description: "Review" },
        },
      }),
    )
  })
  yield* trust.grant(directory, { persist: false, via: "test" })
  const parent = yield* sessions.create({
    location: { directory },
    title: "Delegating session",
    agent: Agent.ID.make("build"),
    model: parentModel,
  })
  const continued: { id?: Session.ID } = {}
  yield* llm.serve((request) => {
    if (asks(request, again)) return TestLLM.text("Child again", "child-again")
    if (asks(request, brief) || asks(request, review)) return TestLLM.text("Child done", "child-done")
    const history = JSON.stringify(request.messages)
    if (command || history.includes("call-entry")) return TestLLM.text("Parent done", "parent-done")
    if (continued.id !== undefined)
      return TestLLM.tool("call-entry", "Agent", {
        agent: "explore",
        description: "Child task",
        prompt: again,
        sessionID: continued.id,
      })
    if (history.includes("call-first")) return TestLLM.text("First done", "first-done")
    if (entry === "Agent continue")
      return TestLLM.tool("call-first", "Agent", { agent: "general", description: "Child task", prompt: brief })
    if (entry === "Workflow")
      return TestLLM.tool("call-entry", "Workflow", {
        description: "Child workflow",
        script: `return await tools.agent({ description: "Child task", prompt: "${brief}" })`,
      })
    return TestLLM.tool("call-entry", "Agent", {
      agent: "general",
      description: "Child task",
      prompt: brief,
      ...(entry === "Agent background" ? { background: true } : {}),
    })
  })
  const said = (text: string) =>
    sessions
      .messages({ sessionID: parent.id })
      .pipe(
        Effect.map((messages) =>
          messages.some(
            (message) =>
              message.type === "assistant" &&
              message.content.some((part) => part.type === "text" && part.text === text),
          ),
        ),
      )

  // A continued child is made first, in a turn of a trusted folder, as `general` on the parent's model.
  if (entry === "Agent continue") {
    yield* sessions.prompt({ sessionID: parent.id, text: "Delegate" })
    yield* until(said("First done"), (done) => done)
    yield* sessions.wait(parent.id)
    continued.id = (yield* sessions.list({ parentID: parent.id })).data[0]?.id
    if (continued.id === undefined) return yield* Effect.die(new Error("Expected the child of the first turn"))
  }
  const asked = (yield* llm.requests()).length

  // The hooks the call passes, armed for this cell's moment; each revokes once.
  const armed = { inside: moment === "inside", admitted: moment === "admitted" }
  const revoke = trust.revoke(directory).pipe(Effect.asVoid)
  const hooks = yield* PluginHooks.Service.pipe(Effect.provide(locations.get(parent.location)))
  const spans = { asked: 0 }
  yield* hooks.register("permission", "evaluate", (event) => {
    if (command && event.sessionID === parent.id) spans.asked++
    if (!armed.inside || (command ? event.sessionID !== parent.id : event.action !== "Agent")) return Effect.void
    armed.inside = false
    return revoke
  })
  yield* hooks.register("session", "prompt", (event) => {
    const own = entry === "command inner prompt" ? event.sessionID === parent.id : event.sessionID !== parent.id
    if (!armed.admitted || !own) return Effect.void
    armed.admitted = false
    return revoke
  })

  const typed = command
    ? yield* Effect.gen(function* () {
        if (moment === "before") yield* revoke
        const name = entry === "command inner prompt" ? "inner" : "sub"
        const ran = yield* sessions
          .command({ sessionID: parent.id, command: name, text: "" })
          .pipe(Effect.flip, Effect.option)
        return ran._tag === "None" ? undefined : ran.value
      })
    : yield* Effect.gen(function* () {
        const gate = moment === "before" ? yield* llm.gate() : undefined
        yield* sessions.prompt({ sessionID: parent.id, text: "Delegate" })
        if (gate !== undefined) {
          yield* gate.started
          yield* revoke
          yield* gate.release
        }
        return undefined
      })
  // The parent's turn ends with its answer to the call; a command's prompt in a folder never revoked is answered too. A
  // child's outcome that comes back as a notice is read once it is there: delivered into the history by a drain in a
  // folder never revoked (so the wait below covers that drain), anywhere once the folder's trust ended. Work refused or
  // waiting for the folder to be trusted asks nothing more.
  const notified = entry === "Agent background" || entry === "command subagent create"
  if (!command || (entry === "command inner prompt" && moment === "never revoked"))
    yield* until(said("Parent done"), (done) => done)
  const noticed =
    notified && (moment === "admitted" || moment === "never revoked")
      ? yield* notice(sessions, parent.id, moment === "never revoked")
      : undefined
  yield* sessions.wait(parent.id)

  const children = (yield* sessions.list({ parentID: parent.id })).data
  const child = continued.id ?? children[0]?.id
  const changed = command
    ? yield* sessions.get(parent.id)
    : child === undefined
      ? undefined
      : yield* sessions.get(child)
  const tool = (yield* sessions.messages({ sessionID: parent.id }))
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .find((part) => part.type === "tool" && part.id === "call-entry")
  const failed = tool?.type === "tool" && tool.state.status === "error" ? tool.state.error.message : undefined
  // A command hands its work to its own session (a subagent command's outcome comes back to it as a notice).
  const handed = command ? parent.id : child
  const observed: Observed = {
    refusal: moment === "never revoked" ? undefined : (typed?.message ?? failed ?? noticed),
    ...(typed === undefined ? {} : { typed: typed._tag }),
    ...(command ? { spans: spans.asked, held: child === undefined ? 0 : (yield* sessions.inbox(child)).length } : {}),
    children: children.length - (continued.id === undefined ? 0 : 1),
    agent: changed?.agent,
    model: changed?.model?.id,
    asked: (yield* llm.requests())
      .slice(asked)
      .filter((request) => [again, brief, review, inner].some((text) => asks(request, text))).length,
    waiting: handed === undefined ? 0 : (yield* sessions.inbox(handed)).length,
  }
  return { directory, observed }
})

/** Reads `read` every 20 ms until `done` holds for its value. */
const until = <A, E>(read: Effect.Effect<A, E>, done: (value: A) => boolean): Effect.Effect<A, E> =>
  read.pipe(
    Effect.flatMap((value) =>
      done(value) ? Effect.succeed(value) : Effect.sleep(Duration.millis(20)).pipe(Effect.andThen(until(read, done))),
    ),
  )

/**
 * The parent's notice of a child's outcome, read until it is there: in the history once a drain `delivered` it, or also
 * in the inbox, where it waits while the folder is not trusted.
 */
const notice = (sessions: Session.Interface, parentID: Session.ID, delivered: boolean) =>
  until(
    Effect.gen(function* () {
      const waiting = delivered
        ? []
        : (yield* sessions.inbox(parentID)).flatMap((item) => (item.type === "synthetic" ? [item.payload.text] : []))
      const history = (yield* sessions.messages({ sessionID: parentID })).flatMap((message) =>
        message.type === "synthetic" ? [message.text] : [],
      )
      return [...waiting, ...history].find((text) => text.startsWith("<subagent "))
    }),
    (text) => text !== undefined,
  )

/** What each cell must show. `refusal` is the folder's refusal, word for word, wherever it reached. */
function expected(entry: Entry, moment: Moment, directory: string): Observed {
  const refusal = expect.stringContaining(untrustedMessage({ directory, persistent: true }))
  const typed = "WorkspaceTrust.UntrustedError"
  // The call is refused before anything is admitted: nothing made, switched, asked or waiting.
  const nothing = { refusal, children: 0, asked: 0, waiting: 0 }
  const child = { agent: "general", model: "parent" }
  const kept = { agent: "build", model: "parent" }
  const cells: Record<Entry, Record<Moment, Observed>> = {
    "Agent spawn": {
      before: { ...nothing, agent: undefined, model: undefined },
      inside: { ...nothing, agent: undefined, model: undefined },
      // Admitted under a trusted read, so the child holds its prompt; the job's resume is refused.
      admitted: { refusal, children: 1, ...child, asked: 0, waiting: 1 },
      "never revoked": { refusal: undefined, children: 1, ...child, asked: 1, waiting: 0 },
    },
    "Agent continue": {
      // The child keeps the agent and model of its first turn.
      before: { ...nothing, ...child },
      inside: { ...nothing, ...child },
      // The switch and the prompt were decided by one trusted read: the child is switched and holds its prompt.
      admitted: { refusal, children: 0, agent: "explore", model: "parent", asked: 0, waiting: 1 },
      "never revoked": { refusal: undefined, children: 0, agent: "explore", model: "parent", asked: 1, waiting: 0 },
    },
    Workflow: {
      before: { ...nothing, agent: undefined, model: undefined },
      inside: { ...nothing, agent: undefined, model: undefined },
      admitted: { refusal, children: 1, ...child, asked: 0, waiting: 1 },
      "never revoked": { refusal: undefined, children: 1, ...child, asked: 1, waiting: 0 },
    },
    "Agent background": {
      before: { ...nothing, agent: undefined, model: undefined },
      inside: { ...nothing, agent: undefined, model: undefined },
      // The call returns at once; the refusal reaches the parent as the child's notice.
      admitted: { refusal, children: 1, ...child, asked: 0, waiting: 1 },
      "never revoked": { refusal: undefined, children: 1, ...child, asked: 1, waiting: 0 },
    },
    // Refused before its template is expanded, a command asks no question for its shell span; once past its gate, it asks
    // one.
    "command inner prompt": {
      before: { ...nothing, typed, ...kept, spans: 0, held: 0 },
      inside: { ...nothing, typed, ...kept, spans: 1, held: 0 },
      // Admitted under a trusted read: the command ran, the session is switched and the prompt waits.
      admitted: {
        refusal: undefined,
        children: 0,
        agent: "switched",
        model: "switched",
        asked: 0,
        waiting: 1,
        spans: 1,
        held: 0,
      },
      "never revoked": {
        refusal: undefined,
        children: 0,
        agent: "switched",
        model: "switched",
        asked: 1,
        waiting: 0,
        spans: 1,
        held: 0,
      },
    },
    "command subagent create": {
      before: { ...nothing, typed, ...kept, spans: 0, held: 0 },
      inside: { ...nothing, typed, ...kept, spans: 1, held: 0 },
      // The command ran and made the child, which holds its prompt; the job's resume is refused and the notice waits in
      // the parent's inbox.
      admitted: { refusal, children: 1, ...kept, asked: 0, waiting: 1, spans: 1, held: 1 },
      // The child's drain consumed its prompt.
      "never revoked": { refusal: undefined, children: 1, ...kept, asked: 1, waiting: 0, spans: 1, held: 0 },
    },
  }
  return cells[entry][moment]
}

// sweep-m6-b-trust-2: `Session.prompt`'s `switchTo`, through which a command and a continued child switch with their
// prompt, records a switch only for what differs from the session, as each caller did before it switched itself: a
// command or a continuation that names the session's own agent or model adds no switch to its history. Mutation: switch
// the agent whatever it is, and the rows that name the session's own agent record an `agent-switched`.
describe("sweep-m6-b-trust-2 a switch that moves with a prompt", () => {
  const rows = [
    { name: "the session's own agent and model", agent: "build", model: parentModel, switched: [] },
    { name: "another agent", agent: "plan", model: parentModel, switched: ["agent-switched"] },
    {
      name: "another model",
      agent: "build",
      model: Model.Ref.make({ id: ID.make("other"), providerID: Provider.ID.make("test") }),
      switched: ["model-switched"],
    },
  ] as const
  for (const row of rows)
    it.live(`records a switch only for what differs: ${row.name}`, () =>
      Effect.gen(function* () {
        const trust = yield* WorkspaceTrust.Service
        const sessions = yield* Session.Service
        const tmp = yield* tmpdirScoped()
        const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
        yield* trust.grant(directory, { persist: false, via: "test" })
        const session = yield* sessions.create({
          location: { directory },
          agent: Agent.ID.make("build"),
          model: parentModel,
        })
        yield* sessions.prompt({
          sessionID: session.id,
          text: "Go on",
          resume: false,
          switchTo: { agent: Agent.ID.make(row.agent), model: row.model },
        })
        const history = yield* sessions.messages({ sessionID: session.id })
        expect(
          history.flatMap((message) =>
            message.type === "agent-switched" || message.type === "model-switched" ? [message.type] : [],
          ),
        ).toEqual([...row.switched])
        expect(yield* sessions.get(session.id)).toMatchObject({ agent: row.agent, model: row.model })
      }),
    )
})
