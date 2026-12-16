import { describe, expect, test } from "bun:test"
import { Deferred, Duration, Effect, Fiber, Layer, Schedule, Schema, Stream } from "effect"
import { sql } from "drizzle-orm"
import { LanguageModel } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols"
import { TestLLM } from "@orbit/ai/testing"
import fs from "fs/promises"
import path from "path"
import { Money } from "@orbit/schema/money"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNodePlatform } from "@orbit/core/effect/app-node-platform"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { makeGlobalNode, makeLocationNode } from "@orbit/util/effect/app-node"
import { Database } from "@orbit/core/database/database"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Location } from "@orbit/core/location"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath } from "@orbit/core/schema"
import { Agent } from "@orbit/core/agent"
import { Job } from "@orbit/core/job"
import { KV } from "@orbit/core/kv"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionInbox } from "@orbit/core/session/inbox"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionStore } from "@orbit/core/session/store"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { PluginSupervisor } from "@orbit/core/plugin/supervisor"
import { Permission } from "@orbit/core/permission"
import { AgentInstructions } from "@orbit/core/agent/instructions"
import { SubagentTool } from "@orbit/core/tool/plugin/subagent"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { untrustedMessage } from "@orbit/util/trust-advice"
import { ShellTool } from "@orbit/core/tool/plugin/shell"
import { Shell } from "@orbit/core/shell"
import { ShellSelect } from "@orbit/core/shell/select"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { Environment } from "@orbit/core/environment/index"
import { FileAccess } from "@orbit/core/file-access"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ProjectTrust } from "@orbit/core/project-trust"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { FSUtil } from "@orbit/util/fs-util"
import { filesystem } from "@orbit/util/effect/app-node-platform"
import { WorkflowTool } from "@orbit/core/tool/plugin/workflow"
import type { Context } from "@orbit/plugin/effect/plugin"
import { Tool } from "@orbit/core/tool"
import { tmpdir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity, toolTraits } from "./lib/tool"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const childText = "child final response"
const completedOutput = (sessionID: Session.ID) =>
  `<subagent sessionID="${sessionID}" state="completed">\n${childText}\n</subagent>`
const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const overrideModel = Model.Ref.make({
  id: Model.ID.make("override"),
  providerID: Provider.ID.make("test"),
  variant: Model.VariantID.make("fast"),
})
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

/** Runs of the fake execution that wait, by Session title, until the test settles the deferred. */
const holds = new Map<string, Deferred.Deferred<void>>()
/** Sessions the fake execution reports as running, as a drain this process owns would be. */
const executing = new Set<Session.ID>()

/** Reads `read` every 20 ms until `done` holds for its value. */
const eventually = <A, E>(read: Effect.Effect<A, E>, done: (value: A) => boolean): Effect.Effect<A, E> =>
  read.pipe(
    Effect.flatMap((value) =>
      done(value) ? Effect.succeed(value) : Effect.sleep(Duration.millis(20)).pipe(Effect.andThen(eventually(read, done))),
    ),
  )

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const completed = new Set<Session.ID>()
      const complete = Effect.fn("SubagentTest.complete")(function* (sessionID: Session.ID) {
        if (completed.has(sessionID)) return
        const title = (yield* store.get(sessionID))?.title
        if (title?.includes("fail")) {
          yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
          return
        }
        // A Session whose title a test holds runs until the test releases it.
        const hold = title === undefined ? undefined : holds.get(title)
        if (hold) yield* Deferred.await(hold)
        completed.add(sessionID)
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
          text: childText,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens,
        })
      })
      return SessionExecution.Service.of({
        active: Effect.sync(() => new Set(executing)),
        isActive: (sessionID) => Effect.sync(() => executing.has(sessionID)),
        resume: complete,
        wake: () => Effect.void,
        hold: () => Effect.void,
        release: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const subagentPluginSupervisor = makeLocationNode({
  name: "test/subagent-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      // The session hooks are wired for real, so a hook these plugins register reaches the request.
      const session: Partial<Context["session"]> = {
        hook: (name, callback) => hooks.register("session", name, callback),
      }
      yield* registerToolPlugin(SubagentTool.Plugin, { session }, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(WorkflowTool.Plugin, { session }, (name, callback) => hooks.register("tool", name, callback))
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Session.node,
    Job.node,
    Tool.node,
    PluginHooks.node,
    SessionRunnerModel.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
])
const replacements = [
  SessionExecution.node.replace(executionNode),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements))
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(subagentPluginSupervisor)]),
)
const completionIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    LayerNodePlatform.llmClient.replace(TestLLM.testLayer({ fallback: TestLLM.text(childText, "completion") })),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, {
        resolve: () =>
          Effect.succeed(
            SessionRunnerModel.resolved(
              LanguageModel.make({ id: "child", provider: "test", route: OpenAIChat.route }),
              {
                capabilities: { tools: true, input: ["text"], output: ["text"] },
                cost: [],
                limit: { context: 200_000, output: 32_000 },
              },
            ),
          ),
      }),
    ),
  ]),
)

const withSubagent = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
        editor.models.update(overrideModel.providerID, overrideModel.id, (model) => {
          model.variants = [{ id: Model.VariantID.make("fast") }]
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("plain"), () => {})
      }),
    ).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        // The caller identity used by executeTool; subagent permission asserts against it.
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        })
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("fallback"), (agent) => {
          agent.mode = "subagent"
        })
        editor.update(Agent.ID.make("primary"), (agent) => {
          agent.mode = "primary"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

describe("SubagentTool", () => {
  completionIt.live("admits one durable completion across live delivery and restart replay", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            model: parentModel,
            title: "Completion recipient",
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect(yield* toolTraits(registry, "Agent")).toMatchObject({
            readOnly: false,
            concurrencySafe: true,
            interruptBehavior: "block",
          })
          expect(yield* toolTraits(registry, "Workflow")).toMatchObject({
            readOnly: false,
            concurrencySafe: false,
            interruptBehavior: "block",
          })
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* Deferred.make<Job.Background>()
          const notifications: SessionMessage.ID[] = []
          yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
            Effect.gen(function* () {
              if (event.data.sessionID !== parent.id || event.data.item.type !== "synthetic") return
              notifications.push(event.data.inboxID)
              const marker = (yield* jobs.pendingBackground).find((job) => job.notificationID === event.data.inboxID)
              // The marker must survive until admission commits, not merely until delivery starts.
              expect(marker?.status).toBe("completed")
              if (marker) yield* Deferred.succeed(admitted, marker)
            }),
          )

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-completion-replay",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review", background: true },
            },
          })
          const marker = yield* Deferred.await(admitted)
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* sessions.wait(parent.id)
          const messages = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(messages).toEqual([
            expect.objectContaining({
              id: marker.notificationID,
              description: "background review",
              text: `<subagent sessionID="${outputSessionID(result.metadata)}" state="completed" description="background review">\n${childText}\n</subagent>`,
              metadata: {
                source: "subagent",
                childID: outputSessionID(result.metadata),
                agent: "reviewer",
                state: "completed",
              },
            }),
          ])

          // Reproduce a crash after admission but before acknowledgment using the real persisted marker.
          const kv = yield* KV.Service
          yield* kv.set(`job.background/${marker.notificationID}`, marker)
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions
          yield* sessions.wait(parent.id)
          expect(notifications).toEqual([marker.notificationID])
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual(
            messages,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  for (const count of [0, 1, 5])
    it.live(`sends the static Agent and Workflow descriptions after the session hooks with ${count} startable agents`, () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const session = yield* (yield* Session.Service).create({
              location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            })
            yield* withSubagent(session.location)
            const locations = yield* LocationServiceMap.Service
            yield* Agent.Service.use((agents) =>
              agents.transform((editor) => {
                for (let index = 0; index < count; index++)
                  editor.update(Agent.ID.make(`helper${index}`), (agent) => {
                    agent.mode = "subagent"
                    agent.description = `Helper number ${index}`
                  })
              }),
            ).pipe(Effect.provide(locations.get(session.location)))
            const hooks = yield* PluginHooks.Service.pipe(Effect.provide(locations.get(session.location)))
            // The hook event is the request about to be sent; a hook that adds the list changes these descriptions.
            for (const name of ["context", "compaction", "generate"] as const) {
              const event = {
                sessionID: session.id,
                agent: toolIdentity.agent,
                model: parentModel,
                system: [],
                messages: [],
                tools: {
                  [SubagentTool.name]: { description: SubagentTool.description, input: { type: "object" } },
                  [WorkflowTool.name]: { description: WorkflowTool.description, input: { type: "object" } },
                },
                options: {},
              }
              yield* hooks.trigger("session", name, event as never)
              expect(event.tools[SubagentTool.name].description).toBe(SubagentTool.description)
              expect(event.tools[WorkflowTool.name].description).toBe(WorkflowTool.description)
              expect(JSON.stringify(event.tools)).not.toContain("Helper number")
            }
          }),
        ),
      ),
    )

  productionIt.live("registers globally while resolving agents from the caller location", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const session = yield* Session.Service
          const parent = yield* session.create({ location })
          yield* withSubagent(parent.location)

          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect((yield* registry.snapshot()).definitions.map((tool) => tool.name)).toContain(SubagentTool.name)
          // The agent list lives in `core/agent-guidance`: the definitions are the static module text, whatever agents exist.
          const definitions = (yield* registry.snapshot()).definitions
          expect(definitions.find((tool) => tool.name === SubagentTool.name)?.description).toBe(SubagentTool.description)
          expect(definitions.find((tool) => tool.name === WorkflowTool.name)?.description).toBe(WorkflowTool.description)
          expect(SubagentTool.description).toContain("roster of startable agents")
          expect(SubagentTool.name).toBe(AgentInstructions.NAME)
          expect(
            definitions
              .filter((tool) => tool.name === SubagentTool.name || tool.name === WorkflowTool.name)
              .map((tool) => tool.description)
              .join("\n"),
          ).not.toContain("- reviewer")
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-primary",
                name: SubagentTool.name,
                input: { agent: "primary", description: "primary", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: { type: "tool.execution", message: "Agent primary cannot run as a subagent" },
          })
        }),
      ),
    ),
  )

  // A child that names no model of its own takes the model the parent's turn is on (clients-ux-26 part 2), so a parent
  // turn that cannot be read (here the prompt that began it no longer decodes) fails the call and starts no child, rather
  // than guessing the Session's model. Control: the same call while the turn reads starts its child. A call whose agent
  // names its own model, or that names one itself, never reads the turn, so it starts its child however the turn reads,
  // and neither does a call that continues such a child or a child still running (mutation: reading the turn before the
  // call's model is known, or before the continuation knows the child inherits, fails these). A Session that is not
  // there has no turn to read, so asking for its fallback fails as not found.
  it.live("fails a call whose parent's turn cannot be read, and starts no child", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const database = yield* Database.Service
          const bus = yield* Bus.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (
            id: string,
            input: { agent: string; model?: string; sessionID?: Session.ID; background?: boolean } = {
              agent: "fallback",
            },
          ) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id,
                name: SubagentTool.name,
                input: { ...input, description: "review", prompt: "review this" },
              },
            })
          yield* sessions.prompt({ sessionID: parent.id, text: "Delegate", turn: { maxSteps: 5 }, resume: false })
          yield* SessionInbox.promote(database.db, bus, parent.id, "steer")

          expect(yield* call("call-readable")).toMatchObject({ status: "completed" })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)

          yield* database.db.run(
            sql`update session_message set data = json_set(data, '$.turn', json('{"maxSteps":0}')) where session_id = ${parent.id} and type = 'user'`,
          )
          // The failure carries the decode error as its cause, so the call reports that error.
          expect(yield* call("call-unreadable")).toEqual({
            status: "error",
            error: { type: "unknown", message: expect.stringContaining(`Failed to decode message`) },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          const own = yield* call("call-own-model", { agent: "reviewer" })
          expect(own).toMatchObject({ status: "completed" })
          const explicit = yield* call("call-explicit-model", { agent: "fallback", model: "test/override#fast" })
          expect(explicit).toMatchObject({ status: "completed" })
          const children = (yield* sessions.list({ parentID: parent.id })).data
          expect(children.map((child) => child.model?.id).toSorted()).toEqual([childModel.id, overrideModel.id, parentModel.id])
          expect(
            yield* call("call-continue-own", { agent: "reviewer", sessionID: outputSessionID(own.metadata) }),
          ).toMatchObject({ status: "completed" })
          const running = outputSessionID(explicit.metadata)
          const jobs = yield* Job.Service
          yield* jobs.start({ id: running, type: SubagentTool.name, run: Effect.never })
          expect(
            yield* call("call-continue-running", { agent: "fallback", sessionID: running, background: true }),
          ).toMatchObject({ status: "completed" })
          yield* jobs.cancel(running)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(3)
          expect(yield* sessions.turnFallback(Session.ID.create()).pipe(Effect.flip)).toBeInstanceOf(
            Session.NotFoundError,
          )
        }),
      ),
    ),
  )

  it.live("prevents subagents from launching subagents by default", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-nested-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("Subagent depth limit reached (1)"),
            },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  // A block of a later document hides only the keys it sets: the depth stands past a block about another key.
  for (const [name, local] of [
    ["allows nested subagents up to the configured depth", undefined],
    ["keeps the configured depth past a later block about another key", { experimental: { allow_local_fetch: false } }],
  ] as const)
  it.live(name, () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(dir.path, "orbit.json"), JSON.stringify({ experimental: { subagent_depth: 2 } })),
          )
          if (local)
            yield* Effect.promise(() => Bun.write(path.join(dir.path, "orbit.local.json"), JSON.stringify(local)))
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent", model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-configured-nested-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "nested", prompt: "should run" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            metadata: { status: "completed" },
            content: [{ type: "text", text: expect.stringContaining(childText) }],
          })
          expect(settled.metadata).toEqual({
            sessionID: outputSessionID(settled.metadata),
            status: "completed",
          })
          expect((yield* sessions.get(outputSessionID(settled.metadata))).parentID).toBe(parent.id)
        }),
      ),
    ),
  )

  it.live("runs a foreground child session and returns the final assistant text", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const progress: Tool.Metadata[] = []

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            progress: (update) => Effect.sync(() => progress.push(update)),
            call: {
              type: "tool-call",
              id: "call-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this", model: "", sessionID: "" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            metadata: { status: "completed" },
            content: [{ type: "text", text: expect.stringContaining(childText) }],
          })
          const child = yield* sessions.get(outputSessionID(settled.metadata))
          expect(settled.content).toEqual([{ type: "text", text: completedOutput(child.id) }])
          expect(settled.metadata).toEqual({ sessionID: child.id, status: "completed" })
          expect(progress[0]).toEqual({ sessionID: child.id, status: "running" })
          expect(child).toMatchObject({
            parentID: parent.id,
            location: parent.location,
            agent: "reviewer",
            model: childModel,
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "review this",
          )
          // The parent agent's words are marked, so a steer into the child is framed as the agent's, not the person's.
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.metadata).toEqual(
            { origin: "agent" },
          )

          const fallback = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-fallback",
              name: SubagentTool.name,
              input: { agent: "fallback", description: "fallback", prompt: "fallback" },
            },
          })
          const fallbackChild = yield* sessions.get(outputSessionID(fallback.metadata))
          expect(fallbackChild).toMatchObject({ parentID: parent.id, model: parentModel })
        }),
      ),
    ),
  )

  // clients-ux-21 part 2, FU-M2-023 (class 9): the model names a child session through the Agent call's description and
  // the agents its workflow script starts, and that title is stored on one line, with the escape that sets a terminal's
  // title, the one that clears a line, U+009B, the right-to-left override and the line break written out. Control: a
  // plain description is stored as it is. Mutation: publish the raw title in Session.create, and both rows fail.
  it.live("stores a child's title the model wrote written out, from an Agent call and a workflow agent", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const titles = (description: string, index: number) =>
            Effect.gen(function* () {
              const agent = yield* executeTool(registry, {
                sessionID: parent.id,
                ...toolIdentity,
                call: {
                  type: "tool-call",
                  id: `call-agent-title-${index}`,
                  name: SubagentTool.name,
                  input: { agent: "reviewer", description, prompt: "review this" },
                },
              })
              expect(agent.status).toBe("completed")
              const before = (yield* sessions.list({ parentID: parent.id })).data.map((session) => session.id)
              const workflow = yield* executeTool(registry, {
                sessionID: parent.id,
                ...toolIdentity,
                call: {
                  type: "tool-call",
                  id: `call-workflow-title-${index}`,
                  name: WorkflowTool.name,
                  input: {
                    description: "titled workflow",
                    script: `return await tools.agent(${JSON.stringify({ description, prompt: "work", agent: "reviewer" })})`,
                  },
                },
              })
              expect(workflow.status).toBe("completed")
              const started = (yield* sessions.list({ parentID: parent.id })).data.find(
                (session) => !before.includes(session.id),
              )
              return {
                agent: (yield* sessions.get(outputSessionID(agent.metadata))).title,
                workflow: started?.title,
              }
            })
          const written = "Check \\x1b]0;owned\\x07 \\x1b[2K\\x9b the \\u{202e}build\\nnow"
          expect(yield* titles("Check \x1b]0;owned\x07 \x1b[2K\x9b the ‮build\nnow", 0)).toEqual({
            agent: written,
            workflow: written,
          })
          expect(yield* titles("Plain review", 1)).toEqual({ agent: "Plain review", workflow: "Plain review" })
        }),
      ),
    ),
  )

  it.live("continues an existing child session", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const first = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-first",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this" },
            },
          })
          const childID = outputSessionID(first.metadata)
          const second = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-second",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue this",
                sessionID: childID,
                model: "",
              },
            },
          })

          expect(outputSessionID(second.metadata)).toBe(childID)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          expect((yield* sessions.get(childID)).title).toBe("review")
          expect(
            (yield* sessions.inbox(childID)).flatMap((message) =>
              message.type === "user" ? [message.payload.text] : [],
            ),
          ).toEqual(["review this", "continue this"])
          expect(second.content).toEqual([{ type: "text", text: completedOutput(childID) }])
        }),
      ),
    ),
  )

  // An idle child on a model of its own, continued for a parent that names no model, would move to the ref the
  // Location's default resolves to. Here no default resolves (the parent's own turn fails on that too), so the call
  // still runs the child and leaves it on its model. Mutation: letting that resolution fail the call.
  it.live("leaves a continued child on its model when the parent's default model does not resolve", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const runnerModels = yield* SessionRunnerModel.Service.pipe(Effect.provide(locations.get(parent.location)))
          const models = yield* Model.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect(yield* runnerModels.resolve(parent, models.available).pipe(Effect.flip)).toBeDefined()
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "review",
            agent: Agent.ID.make("fallback"),
            model: overrideModel,
          })

          const continued = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-no-default",
              name: SubagentTool.name,
              input: { agent: "fallback", description: "follow up", prompt: "continue this", sessionID: child.id },
            },
          })

          expect(continued).toMatchObject({ status: "completed" })
          expect(outputSessionID(continued.metadata)).toBe(child.id)
          expect((yield* sessions.get(child.id)).model).toEqual(overrideModel)
        }),
      ),
    ),
  )

  it.live("steers a running child session in the background", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "review",
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-running-subagent",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: "follow up",
                prompt: "continue while running",
                sessionID: child.id,
                background: true,
              },
            },
          })

          expect(result).toMatchObject({
            status: "completed",
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "continue while running",
          )
          expect((yield* jobs.get(child.id))?.status).toBe("running")
          yield* jobs.cancel(child.id)
        }),
      ),
    ),
  )

  // Continuing a child by its sessionID while it still runs only queues the prompt into its running turn, as the
  // reference does, so a child whose agent names no model keeps the model it runs on rather than taking the one the
  // parent's turn is on now. It runs while its subagent job does or while this process drains it. Control: an idle child
  // starts a new run, which inherits the parent's model again. Mutations: dropping the running check moves both running
  // cells; dropping either half of it moves that cell only.
  const runningCells = [
    { name: "a child whose job is running", job: true, execution: false, expected: childModel },
    { name: "a child this process is draining", job: false, execution: true, expected: childModel },
    { name: "an idle child (control)", job: false, execution: false, expected: parentModel },
  ] as const
  for (const cell of runningCells)
    it.live(`keeps the model of a child it continues while the child runs (${cell.name})`, () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel })
            const child = yield* sessions.create({
              parentID: parent.id,
              title: "running",
              agent: Agent.ID.make("fallback"),
              model: childModel,
            })
            yield* withSubagent(parent.location)
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
            const jobs = yield* Job.Service
            if (cell.job) yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })
            if (cell.execution) executing.add(child.id)

            const result = yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-continue-running",
                name: SubagentTool.name,
                input: {
                  agent: "fallback",
                  description: "follow up",
                  prompt: "continue while running",
                  sessionID: child.id,
                  background: true,
                },
              },
            }).pipe(Effect.ensuring(Effect.sync(() => executing.delete(child.id))))

            expect(result).toMatchObject({ status: "completed", metadata: { sessionID: child.id, status: "running" } })
            expect((yield* sessions.get(child.id)).model?.id).toBe(cell.expected.id)
            yield* jobs.cancel(child.id)
          }),
        ),
      ),
    )

  // A running child keeps its model even when the continuing call names one: the prompt only joins its running turn, as
  // the reference's follow-up carries none. A call that names another agent for it, here one that names a model, is
  // refused and changes nothing (the admission cells under Plan mode below hold the rest of that rule). Controls: the
  // same calls on an idle child switch it. Mutation: dropping the running check moves both running cells.
  const runningNamedCells = [
    {
      name: "an explicit model, running",
      running: true,
      input: { agent: "fallback", model: "test/override" },
      expected: { status: "completed", agent: "fallback", model: parentModel },
    },
    {
      name: "an explicit model, idle (control)",
      running: false,
      input: { agent: "fallback", model: "test/override" },
      expected: { status: "completed", agent: "fallback", model: overrideModel },
    },
    {
      name: "an agent that names a model, running",
      running: true,
      input: { agent: "reviewer" },
      expected: { status: "error", agent: "fallback", model: parentModel },
    },
    {
      name: "an agent that names a model, idle (control)",
      running: false,
      input: { agent: "reviewer" },
      expected: { status: "completed", agent: "reviewer", model: childModel },
    },
  ] as const
  for (const cell of runningNamedCells)
    it.live(`keeps the agent and model of a running child the call names others for (${cell.name})`, () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel })
            const child = yield* sessions.create({
              parentID: parent.id,
              title: "running",
              agent: Agent.ID.make("fallback"),
              model: parentModel,
            })
            yield* withSubagent(parent.location)
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
            const jobs = yield* Job.Service
            if (cell.running) yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })

            const result = yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-continue-named",
                name: SubagentTool.name,
                input: {
                  ...cell.input,
                  description: "follow up",
                  prompt: "continue with a model",
                  sessionID: child.id,
                  background: true,
                },
              },
            })

            expect(result.status).toBe(cell.expected.status)
            const continued = yield* sessions.get(child.id)
            expect(continued.agent).toBe(Agent.ID.make(cell.expected.agent))
            expect(continued.model?.id).toBe(cell.expected.model.id)
            yield* jobs.cancel(child.id)
          }),
        ),
      ),
    )

  it.live("rejects unrelated children and switches agents on continuation", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const otherParent = yield* sessions.create({ location, model: parentModel })
          const unrelated = yield* sessions.create({
            parentID: otherParent.id,
            title: "other review",
            agent: Agent.ID.make("reviewer"),
          })
          const switched = yield* sessions.create({
            parentID: parent.id,
            title: "fallback review",
            agent: Agent.ID.make("fallback"),
            model: parentModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (sessionID: Session.ID, id: string, agent = "reviewer") =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent, description: "follow up", prompt: "continue", sessionID },
              },
            })

          const missing = Session.ID.create()
          expect(yield* call(missing, "call-missing-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Subagent session not found: ${missing}`,
            },
          })
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-malformed-child-id",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "follow up", prompt: "continue", sessionID: "placeholder" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining('sessionID: Expected a string starting with "ses"') },
          })
          expect(yield* call(parent.id, "call-parent-id")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${parent.id} is not a child of the current session`,
            },
          })
          expect(yield* call(unrelated.id, "call-unrelated-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${unrelated.id} is not a child of the current session`,
            },
          })
          expect(yield* call(switched.id, "call-switched-child")).toMatchObject({
            status: "completed",
            metadata: { sessionID: switched.id, status: "completed" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "reviewer",
            model: childModel,
          })
          // Switching to an agent without a configured model keeps the child's current model.
          expect(yield* call(switched.id, "call-modelless-switch", "fallback")).toMatchObject({
            status: "completed",
            metadata: { sessionID: switched.id, status: "completed" },
          })
          expect(yield* sessions.get(switched.id)).toMatchObject({
            agent: "fallback",
            model: childModel,
          })
        }),
      ),
    ),
  )

  it.live("runs the child on an explicitly requested model", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (id: string, input: Record<string, unknown>) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: "review this", ...input },
              },
            })

          // The requested model beats the agent's configured model.
          const spawned = yield* call("call-override", { model: "test/override#fast", sessionID: "" })
          expect(spawned).toMatchObject({ status: "completed", metadata: { status: "completed" } })
          const child = yield* sessions.get(outputSessionID(spawned.metadata))
          expect(child).toMatchObject({ agent: "reviewer", model: overrideModel })

          // Continuing with a model switches the existing child even when the agent is unchanged.
          const continued = yield* call("call-override-continue", { sessionID: child.id, model: "test/override" })
          expect(continued).toMatchObject({ status: "completed", metadata: { sessionID: child.id } })
          expect((yield* sessions.get(child.id)).model).toEqual({
            id: overrideModel.id,
            providerID: overrideModel.providerID,
            variant: Model.VariantID.make("default"),
          })

          const failures = [
            ["not-a-ref", 'Invalid model "not-a-ref". Use "providerID/modelID" or "providerID/modelID#variant".'],
            ["test/missing", 'Model "test/missing" is not available. Use the models tool to see what is available.'],
            ["test/override#slow", 'Variant "slow" is not available for "test/override". Available: fast.'],
            ["test/plain#high", 'Model "test/plain" has no variants. Omit the variant.'],
          ] as const
          for (const [model, message] of failures) {
            expect(yield* call(`call-${model}`, { model })).toEqual({
              status: "error",
              error: { type: "tool.execution", message },
            })
          }
        }),
      ),
    ),
  )

  it.live("returns child runner failures as tool errors", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-subagent-failure",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "fail review", prompt: "please fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("No model is available for session"),
            },
          })
        }),
      ),
    ),
  )

  it.live("notifies once when background work completes", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id && event.data.item.type === "synthetic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-background-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "background review", prompt: "review", background: true },
            },
          })
          const childID = outputSessionID(settled.metadata)
          expect(settled.metadata).toMatchObject({
            status: "running",
          })
          expect(settled.metadata).toEqual({ sessionID: childID, status: "running" })
          expect(settled.content).toEqual([{ type: "text", text: expect.stringContaining(`Session ${childID}`) }])
          expect(settled.content).toEqual([
            { type: "text", text: expect.stringContaining("Take on work the subagent is not covering") },
          ])

          const admission = Array.from(yield* Fiber.join(admitted))[0]
          expect(admission?.data.item.type).toBe("synthetic")
          if (admission?.data.item.type !== "synthetic") return yield* Effect.die("Expected synthetic inbox item")
          expect(admission?.data.item.payload.text).toContain(`<subagent sessionID="${childID}" state="completed"`)
          expect(admission?.data.item.payload).toMatchObject({
            description: "background review",
            metadata: {
              source: "subagent",
              childID,
              agent: "reviewer",
              state: "completed",
            },
          })
          const database = yield* Database.Service
          yield* SessionInbox.promote(database.db, bus, parent.id, "steer")
          const synthetic = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(synthetic).toHaveLength(1)
          expect(synthetic[0]?.text).toContain(`<subagent sessionID="${childID}" state="completed"`)
          expect(synthetic[0]?.text).toContain(childText)
        }),
      ),
    ),
  )
})

describe("SubagentTool in Plan mode", () => {
  const plan = Agent.ID.make("plan")

  /** A project whose orbit.json holds `config`, opened as a Location. */
  const inProject = <A, E, R>(config: unknown, body: (location: Location.Ref) => Effect.Effect<A, E, R>) =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.promise(() => Bun.write(path.join(dir.path, "orbit.json"), JSON.stringify(config))).pipe(
          Effect.andThen(body(Location.Ref.make({ directory: AbsolutePath.make(dir.path) }))),
        ),
      ),
    )

  /** Waits for the built-in plugins, so the real agents and tools exist, and returns the Location's tool registry. */
  const activate = (location: Location.Ref) =>
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
      return yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
    })

  const call = (registry: Tool.Interface, sessionID: Session.ID, caller: Agent.ID, name: string, input: unknown) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      agent: caller,
      call: { type: "tool-call", id: `call-${caller}-${name}`, name, input },
    })

  const spawn = (registry: Tool.Interface, sessionID: Session.ID, caller: Agent.ID, agent: string) =>
    call(registry, sessionID, caller, SubagentTool.name, { agent, description: `${agent} task`, prompt: "do the task" })

  const refusal = (allowed: string, agent: string) => ({
    status: "error" as const,
    error: {
      type: "permission.rejected",
      message: `Plan mode only allows read-only subagents: ${allowed}. Agent ${agent} cannot be spawned until Plan mode ends.`,
    },
  })

  productionIt.live("admits only read-only subagents", () =>
    inProject({}, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, model: parentModel, agent: plan })
        const registry = yield* activate(parent.location)

        expect(yield* spawn(registry, parent.id, plan, "general")).toEqual(refusal("explore", "general"))
        // Primary and unknown agents get the same answer, which tells the model what it may use instead.
        expect(yield* spawn(registry, parent.id, plan, "build")).toEqual(refusal("explore", "build"))
        expect(yield* spawn(registry, parent.id, plan, "missing")).toEqual(refusal("explore", "missing"))
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)

        const explored = yield* spawn(registry, parent.id, plan, "explore")
        expect(explored).toMatchObject({ status: "completed", metadata: { status: "completed" } })
        expect(yield* sessions.get(outputSessionID(explored.metadata))).toMatchObject({
          parentID: parent.id,
          agent: "explore",
        })
      }),
    ),
  )

  productionIt.live("keeps the limit when config grants every permission", () =>
    inProject({ permissions: [{ action: "*", resource: "*", effect: "allow" }] }, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, model: parentModel, agent: plan })
        const registry = yield* activate(parent.location)
        const locations = yield* LocationServiceMap.Service
        const agents = yield* Agent.Service.pipe(Effect.provide(locations.get(parent.location)))
        const planAgent = yield* agents.get(plan)

        // The config rule lands after the Plan agent's own rules, so rules alone cannot hold the limit.
        expect(Permission.evaluate("edit", "src/index.ts", planAgent?.permissions ?? []).effect).toBe("allow")
        expect(yield* spawn(registry, parent.id, plan, "general")).toEqual(refusal("explore", "general"))
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        expect(yield* spawn(registry, parent.id, plan, "explore")).toMatchObject({ status: "completed" })
      }),
    ),
  )

  productionIt.live("changes nothing outside Plan mode", () =>
    inProject({ permissions: [{ action: "*", resource: "*", effect: "allow" }] }, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, model: parentModel })
        const registry = yield* activate(parent.location)

        yield* Effect.forEach(["general", "explore"], (agent) =>
          Effect.gen(function* () {
            const spawned = yield* spawn(registry, parent.id, toolIdentity.agent, agent)
            expect(spawned).toMatchObject({ status: "completed", metadata: { status: "completed" } })
            expect(yield* sessions.get(outputSessionID(spawned.metadata))).toMatchObject({ agent })
          }),
        )
      }),
    ),
  )

  productionIt.live("also admits plan when its mode lets it run as a subagent", () =>
    inProject({ agents: { plan: { mode: "all" } } }, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, model: parentModel, agent: plan })
        const registry = yield* activate(parent.location)

        expect(yield* spawn(registry, parent.id, plan, "general")).toEqual(refusal("explore, plan", "general"))
        const planned = yield* spawn(registry, parent.id, plan, "plan")
        expect(planned).toMatchObject({ status: "completed", metadata: { status: "completed" } })
        expect(yield* sessions.get(outputSessionID(planned.metadata))).toMatchObject({ agent: "plan" })
      }),
    ),
  )

  productionIt.live("applies the same limit to workflow agents", () =>
    inProject({}, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const parent = yield* sessions.create({ location, model: parentModel, agent: plan })
        const registry = yield* activate(parent.location)
        const run = (agent?: string) =>
          call(registry, parent.id, plan, "Workflow", {
            description: "plan workflow",
            script: `return await tools.agent({ description: "scan", prompt: "scan it"${agent ? `, agent: "${agent}"` : ""} })`,
          })

        // A workflow agent defaults to general, which Plan mode refuses.
        expect(yield* run()).toMatchObject({
          status: "error",
          error: { message: expect.stringContaining("Plan mode only allows read-only subagents: explore.") },
        })
        expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)

        expect(yield* run("explore")).toMatchObject({
          status: "completed",
          content: [{ type: "text", text: expect.stringContaining(childText) }],
        })
        // The brief is the child's first message, with nothing in front of it.
        const child = (yield* sessions.list({ parentID: parent.id })).data[0]
        expect((yield* sessions.inbox(child!.id)).find((message) => message.type === "user")?.payload.text).toBe(
          "scan it",
        )
        // A workflow agent's brief is the parent agent's words too, so it is marked like the Agent tool's.
        expect((yield* sessions.inbox(child!.id)).find((message) => message.type === "user")?.payload.metadata).toEqual({
          origin: "agent",
        })
      }),
    ),
    // A loaded Windows host needs more than the default limit.
    CORE_STALL_LIMIT,
  )

  // clients-ux-26 part 2, classes 8 and 12 (coordinator decision of 9 Dec, after review round 5): a call that continues
  // a running child reaches the child's own agent, so admission runs against that agent: Plan mode's limit and the
  // Agent permission's rules. A call that names another agent is refused with a typed error naming both, before anything
  // is checked, asked or queued, and the child is unchanged. An idle child is switched to the named agent, the one
  // admission checked. The Workflow tool's agents take no sessionID, so a script cannot continue a child: it starts a new
  // one. Mutations: admitting by the named agent alone (no running-agent check) lets every "mismatch" cell through, with
  // the prompt reaching the running child on its own agent; checking the named agent before the refusal leaves the ask
  // cell waiting on a question.
  const build = Agent.ID.make("build")
  const denyGeneral = {
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: SubagentTool.name, resource: "general", effect: "deny" },
    ],
  }
  // An ask rule for the named agent: a refusal that checked the named agent first would wait on this question.
  const askExplore = {
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: SubagentTool.name, resource: "explore", effect: "ask" },
    ],
  }
  const continueCells = [
    { name: "Plan mode, a running general child named explore", config: {}, caller: plan, child: "general", running: "job", named: "explore", expected: "mismatch" },
    { name: "Plan mode, a general child this process drains, named explore", config: {}, caller: plan, child: "general", running: "execution", named: "explore", expected: "mismatch" },
    { name: "Plan mode, a running general child named general", config: {}, caller: plan, child: "general", running: "job", named: "general", expected: "plan" },
    { name: "Plan mode, a running explore child named explore (control)", config: {}, caller: plan, child: "explore", running: "job", named: "explore", expected: "queued" },
    { name: "Plan mode, an idle general child named explore (control)", config: {}, caller: plan, child: "general", running: "none", named: "explore", expected: "switched" },
    { name: "a deny rule for general, a running general child named explore", config: denyGeneral, caller: build, child: "general", running: "job", named: "explore", expected: "mismatch" },
    { name: "a deny rule for general, a running general child named general", config: denyGeneral, caller: build, child: "general", running: "job", named: "general", expected: "denied" },
    { name: "a deny rule for general, a running explore child named explore (control)", config: denyGeneral, caller: build, child: "explore", running: "job", named: "explore", expected: "queued" },
    { name: "a deny rule for general, an idle general child named explore (control)", config: denyGeneral, caller: build, child: "general", running: "none", named: "explore", expected: "switched" },
    { name: "an ask rule for explore, a running general child named explore, asks nothing", config: askExplore, caller: build, child: "general", running: "job", named: "explore", expected: "mismatch" },
    { name: "the Workflow tool in Plan mode, a running general child passed by its sessionID", config: {}, caller: plan, child: "general", running: "job", named: "explore", expected: "workflow" },
  ] as const
  for (const cell of continueCells)
    productionIt.live(`admits a continued child by the agent that runs it (${cell.name})`, () =>
      inProject(cell.config, (location) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const jobs = yield* Job.Service
          const parent = yield* sessions.create({ location, model: parentModel, agent: cell.caller })
          const registry = yield* activate(parent.location)
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "continued",
            agent: Agent.ID.make(cell.child),
            model: parentModel,
          })
          if (cell.running === "job") yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })
          if (cell.running === "execution") executing.add(child.id)
          const prompt = `continue as ${cell.named}`

          const result = yield* (
            cell.expected === "workflow"
              ? call(registry, parent.id, cell.caller, "Workflow", {
                  description: "continue workflow",
                  script: `return await tools.agent({ description: "scan", prompt: "${prompt}", agent: "${cell.named}", sessionID: "${child.id}" })`,
                })
              : call(registry, parent.id, cell.caller, SubagentTool.name, {
                  agent: cell.named,
                  description: "follow up",
                  prompt,
                  sessionID: child.id,
                  background: true,
                })
          ).pipe(Effect.ensuring(Effect.sync(() => executing.delete(child.id))))

          const reached = (yield* sessions.inbox(child.id)).some(
            (message) => message.type === "user" && message.payload.text === prompt,
          )
          const continued = String((yield* sessions.get(child.id)).agent)
          yield* jobs.cancel(child.id)
          if (cell.expected === "mismatch")
            return expect({ result, reached, continued }).toEqual({
              result: {
                status: "error",
                error: {
                  type: "permission.rejected",
                  message: `Session ${child.id} is still running as agent ${cell.child}, so it cannot be continued as agent ${cell.named}. Continue it as ${cell.child}, or wait until it finishes.`,
                },
              },
              reached: false,
              continued: cell.child,
            })
          if (cell.expected === "plan")
            return expect({ result, reached, continued }).toEqual({
              result: refusal("explore", cell.named),
              reached: false,
              continued: cell.child,
            })
          if (cell.expected === "denied") {
            expect(result).toMatchObject({ status: "error", error: { type: "permission.rejected" } })
            return expect({ reached, continued }).toEqual({ reached: false, continued: cell.child })
          }
          if (cell.expected === "workflow") {
            const children = (yield* sessions.list({ parentID: parent.id })).data
            expect(children.map((item) => String(item.agent)).toSorted()).toEqual(["explore", "general"])
            return expect({ reached, continued }).toEqual({ reached: false, continued: cell.child })
          }
          expect(result).toMatchObject({ status: "completed", metadata: { sessionID: child.id, status: "running" } })
          expect({ reached, continued }).toEqual({
            reached: true,
            continued: cell.expected === "switched" ? cell.named : cell.child,
          })
        }),
      ),
    )

  // A child stored with no agent (one a client created under the parent) runs as the Location's default agent, so a
  // call that continues it while it runs is refused unless it names that agent. Mutation: reading the stored agent
  // instead of the one the runner selects admits the named agent and queues the prompt.
  productionIt.live("admits a continued child by the agent that runs it (a running child stored with no agent, named explore)", () =>
    inProject({}, (location) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const jobs = yield* Job.Service
        const parent = yield* sessions.create({ location, model: parentModel, agent: build })
        const registry = yield* activate(parent.location)
        const child = yield* sessions.create({ parentID: parent.id, title: "continued", model: parentModel })
        expect(child.agent).toBeUndefined()
        yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })
        const prompt = "continue as explore"

        const result = yield* call(registry, parent.id, build, SubagentTool.name, {
          agent: "explore",
          description: "follow up",
          prompt,
          sessionID: child.id,
          background: true,
        })

        const reached = (yield* sessions.inbox(child.id)).some(
          (message) => message.type === "user" && message.payload.text === prompt,
        )
        const agent = (yield* sessions.get(child.id)).agent
        yield* jobs.cancel(child.id)
        expect({ result, reached, agent }).toEqual({
          result: {
            status: "error",
            error: {
              type: "permission.rejected",
              message: `Session ${child.id} is still running as agent build, so it cannot be continued as agent explore. Continue it as build, or wait until it finishes.`,
            },
          },
          reached: false,
          agent: undefined,
        })
      }),
    ),
  )

  // Class 13. Every shell notice waiting in the child's inbox is withdrawn when its run ends, as the reference drops every
  // notification queued for the agent: the notice of a shell that was killed, and the notice of one that is not running
  // (`sh_elsewhere`, standing for a command that finished just before the run ended). Fails when only the killed shells'
  // notices go: the second stays. The controls stay: the person's own `!` command in the child, and a shell notice
  // waiting for the parent.
  it.live(
    "withdraws every waiting shell notice of the child when its run ends",
    () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel })
            yield* withSubagent(parent.location)
            const child = yield* sessions.create({
              parentID: parent.id,
              title: "done",
              agent: Agent.ID.make("reviewer"),
              model: childModel,
            })
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
            const shell = yield* Shell.Service.pipe(Effect.provide(locations.get(parent.location)))
            const childShell = yield* shell.create({
              shell: ShellSelect.resolve({ priority: "compat" }),
              command: process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60",
              timeout: 0,
              metadata: { sessionID: child.id },
            })
            const notice = (sessionID: Session.ID, shellID: string, origin?: string) =>
              sessions.synthetic({
                sessionID,
                text: `<shell id="${shellID}" state="waiting">`,
                metadata: { source: "shell", shellID, ...(origin ? { origin } : {}) },
                resume: false,
              })
            yield* notice(child.id, childShell.id)
            yield* notice(child.id, "sh_elsewhere")
            yield* notice(child.id, "sh_person", "user")
            yield* notice(parent.id, "sh_parent")

            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-child-notice",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "done", prompt: "work", sessionID: child.id },
              },
            })

            yield* shell.wait(childShell.id).pipe(Effect.timeout(Duration.seconds(15)))
            const waiting = (sessionID: Session.ID) =>
              sessions
                .inbox(sessionID)
                .pipe(
                  Effect.map((items) =>
                    items.flatMap((item) => (item.type === "synthetic" ? [String(item.payload.metadata?.shellID)] : [])),
                  ),
                )
            expect(yield* waiting(child.id)).toEqual(["sh_person"])
            expect(yield* waiting(parent.id)).toEqual(["sh_parent"])
          }),
        ),
      ),
    CORE_STALL_LIMIT,
  )
})

// shell-safety-6 (FU-M3-152): when the run that an Agent call started ends, by completing, by failing or in the
// background, every shell the child session still has running is killed, and none of them reports back to the child.
// The parent's shell is the control: it keeps running, and so does the person's own `!` command in the child.
describe("SubagentTool and the child's shells", () => {
  const idleCommand = process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60"

  const childShells = (input: { title: string; background: boolean }) =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const child = yield* sessions.create({
            parentID: parent.id,
            title: input.title,
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const shell = yield* Shell.Service.pipe(Effect.provide(locations.get(parent.location)))
          const selected = ShellSelect.resolve({ priority: "compat" })
          const start = (sessionID: Session.ID) =>
            shell.create({ shell: selected, command: idleCommand, timeout: 0, metadata: { sessionID } })
          const childShell = yield* start(child.id)
          const parentShell = yield* start(parent.id)
          // The person's own `!` command in the child, started through the door a client uses. `sleep` is also a
          // PowerShell alias, so the command runs in whatever shell the session resolves.
          const personCommand = "sleep 61"
          yield* sessions.shell({ sessionID: child.id, command: personCommand }).pipe(Effect.scoped, Effect.forkScoped)
          const personShell = yield* shell.list().pipe(
            Effect.map((running) =>
              running.find((info) => info.command === personCommand && info.metadata.sessionID === child.id),
            ),
            Effect.repeat({ until: (found) => found !== undefined, schedule: Schedule.spaced("20 millis") }),
            Effect.timeout(Duration.seconds(10)),
          )

          yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-child-shells",
              name: SubagentTool.name,
              input: {
                agent: "reviewer",
                description: input.title,
                prompt: "work",
                sessionID: child.id,
                ...(input.background ? { background: true } : {}),
              },
            },
          })

          // Fails on the base: nothing kills the child's shell, so the wait runs out.
          const ended = yield* shell.wait(childShell.id).pipe(Effect.timeout(Duration.seconds(15)))
          expect(ended.status).toBe("killed")
          expect((yield* shell.get(parentShell.id)).status).toBe("running")
          // Fails when the end of the run kills every command of the child, the person's own included. A background run
          // stops its commands one by one after the call returned, so the check waits a moment for a kill to land.
          const personEnded = yield* shell.wait(personShell!.id).pipe(Effect.timeoutOption(Duration.seconds(2)))
          expect(personEnded._tag).toBe("None")
          yield* shell.kill(parentShell.id)
          yield* shell.kill(personShell!.id)
        }),
      ),
    )

  it.live("kills the child's shells when its run ends: a foreground run", () => childShells({ title: "done", background: false }), CORE_STALL_LIMIT)
  it.live("kills the child's shells when its run ends: a failed run", () => childShells({ title: "fail", background: false }), CORE_STALL_LIMIT)
  it.live("kills the child's shells when its run ends: a background run", () => childShells({ title: "detached", background: true }), CORE_STALL_LIMIT)

  // shell-safety-6: with background tasks off, a call that still asks for a background run gets the subagent's final
  // response, as a foreground call does. Fails when the flag is read whatever the setting: the call returns `running`.
  it.live(
    "runs a background request in the foreground when background tasks are off",
    () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Bun.write(path.join(dir.path, "orbit.json"), JSON.stringify({ background_tasks: false })),
            )
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel })
            yield* withSubagent(parent.location)
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
            const settled = yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-background-off",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "review", prompt: "review", background: true },
              },
            })
            expect(settled.metadata).toMatchObject({ status: "completed" })
            expect(settled.content).toEqual([
              { type: "text", text: completedOutput(outputSessionID(settled.metadata)) },
            ])
          }),
        ),
      ),
    CORE_STALL_LIMIT,
  )
})

// shell-safety-6: with background tasks off, the session's move-to-background signal (Ctrl+B) leaves a running Agent or
// Workflow subagent in the foreground, as it leaves a shell command, so the call returns the subagent's reply. With them
// on (the control) the same signal moves it. Fails when a foreground subagent blocks on its job whatever the setting:
// the off rows are moved too.
describe("SubagentTool and the move-to-background signal", () => {
  const signalled = (input: { tool: "Agent" | "Workflow"; tasks: boolean }) =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          if (!input.tasks)
            yield* Effect.promise(() =>
              Bun.write(path.join(dir.path, "orbit.json"), JSON.stringify({ background_tasks: false })),
            )
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const jobs = yield* Job.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const title = `hold ${input.tool} ${input.tasks}`
          const release = yield* Deferred.make<void>()
          holds.set(title, release)

          const running = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call:
              input.tool === "Agent"
                ? {
                    type: "tool-call",
                    id: "call-signal",
                    name: SubagentTool.name,
                    input: { agent: "reviewer", description: title, prompt: "work" },
                  }
                : {
                    type: "tool-call",
                    id: "call-signal",
                    name: WorkflowTool.name,
                    input: {
                      description: "held workflow",
                      script: `return await tools.agent({ description: "${title}", prompt: "work", agent: "reviewer" })`,
                    },
                  },
          }).pipe(Effect.forkScoped({ startImmediately: true }))

          const child = (yield* eventually(sessions.list({ parentID: parent.id }), (page) => page.data.length > 0))
            .data[0]!
          yield* eventually(jobs.get(child.id), (job) => job?.status === "running")
          // Time for the call to start waiting on the job it just started.
          yield* Effect.sleep(Duration.millis(200))
          yield* sessions.background(parent.id)
          yield* Deferred.succeed(release, undefined)
          const result = yield* Fiber.join(running)
          holds.delete(title)
          return { result, child }
        }),
      ),
    )

  it.live(
    "moves an Agent subagent on the session signal when background tasks are on",
    () =>
      Effect.gen(function* () {
        const moved = yield* signalled({ tool: "Agent", tasks: true })
        expect(moved.result.metadata).toMatchObject({ status: "running" })
      }),
    CORE_STALL_LIMIT,
  )

  it.live(
    "keeps a subagent in the foreground on the session signal when background tasks are off",
    () =>
      Effect.gen(function* () {
        const kept = yield* signalled({ tool: "Agent", tasks: false })
        expect(kept.result.metadata).toMatchObject({ status: "completed" })
        expect(kept.result.content).toEqual([{ type: "text", text: completedOutput(kept.child.id) }])
      }),
    CORE_STALL_LIMIT,
  )

  it.live(
    "moves a Workflow subagent on the session signal when background tasks are on",
    () =>
      Effect.gen(function* () {
        const moved = yield* signalled({ tool: "Workflow", tasks: true })
        expect(moved.result).toMatchObject({
          status: "error",
          error: { message: expect.stringContaining("moved to the background") },
        })
      }),
    CORE_STALL_LIMIT,
  )

  it.live(
    "keeps a Workflow subagent in the foreground on the session signal when background tasks are off",
    () =>
      Effect.gen(function* () {
        const kept = yield* signalled({ tool: "Workflow", tasks: false })
        expect(kept.result).toMatchObject({
          status: "completed",
          content: [{ type: "text", text: expect.stringContaining(childText) }],
        })
      }),
    CORE_STALL_LIMIT,
  )
})

// shell-safety-6 (FU-M3-152): a background subagent that a restart resumes ends its child's shells when that run ends,
// as the run an Agent call starts does. The child's shell stands for one it started after the restart. Fails when the
// recovered run lacks `SubagentJob.endsShells`: the child's shell runs on and the wait runs out. The parent's shell is
// the control: it keeps running.
completionIt.live(
  "kills the child's shells when a subagent resumed after a restart ends",
  () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const jobs = yield* Job.Service
          const kv = yield* KV.Service
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "recovered",
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          const locations = yield* LocationServiceMap.Service
          const shell = yield* Shell.Service.pipe(Effect.provide(locations.get(parent.location)))
          const start = (sessionID: Session.ID) =>
            shell.create({
              shell: ShellSelect.resolve({ priority: "compat" }),
              command: process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60",
              timeout: 0,
              metadata: { sessionID },
            })
          const childShell = yield* start(child.id)
          const parentShell = yield* start(parent.id)

          // The marker a background subagent leaves when the server stops while it runs.
          const notificationID = SessionMessage.ID.create()
          yield* kv.set(`job.background/${notificationID}`, {
            id: child.id,
            notificationID,
            recovery: {
              kind: "subagent",
              parentSessionID: parent.id,
              childSessionID: child.id,
              agent: "reviewer",
              description: "recovered",
            },
            status: "running",
          })
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions

          const ended = yield* shell.wait(childShell.id).pipe(Effect.timeout(Duration.seconds(15)))
          expect(ended.status).toBe("killed")
          expect((yield* shell.get(parentShell.id)).status).toBe("running")
          yield* shell.kill(parentShell.id)
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* sessions.wait(parent.id)
        }),
      ),
    ),
  CORE_STALL_LIMIT,
)

const shellSubagentSupervisor = makeLocationNode({
  name: "test/subagent-shell-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const session: Partial<Context["session"]> = {
        hook: (name, callback) => hooks.register("session", name, callback),
      }
      yield* registerToolPlugin(SubagentTool.Plugin, { session }, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(ShellTool.Plugin, { session }, (name, callback) => hooks.register("tool", name, callback))
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Session.node,
    Job.node,
    Tool.node,
    PluginHooks.node,
    SessionRunnerModel.node,
    Environment.node,
    FileAccess.node,
    FSUtil.node,
    Location.node,
    ManagedPolicy.node,
    ProjectTrust.node,
    Shell.node,
    ShellSelect.node,
    PowerShellParse.node,
  ],
})
const shellSubagentIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, filesystem, FSUtil.node, SdkPlugins.node, ManagedPolicy.node]), [
    ...replacements,
    PluginSupervisor.node.replace(shellSubagentSupervisor),
  ]),
)

describe("SubagentTool and the child's shell notifications", () => {
  // Fails on the base: the child's background command is not killed, so the wait runs out. Once it is killed, its
  // completion must not reach the child, whose run has ended and which nothing would read.
  shellSubagentIt.live(
    "drops the child's shell notifications when its run ends",
    () =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
      ).pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel })
            yield* withSubagent(parent.location)
            const child = yield* sessions.create({
              parentID: parent.id,
              title: "child",
              agent: Agent.ID.make("reviewer"),
              model: childModel,
            })
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
            const shell = yield* Shell.Service.pipe(Effect.provide(locations.get(parent.location)))
            const bus = yield* Bus.Service
            const notified: string[] = []
            yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
              Stream.filter((event) => event.data.sessionID === child.id && event.data.item.type === "synthetic"),
              Stream.runForEach((event) =>
                Effect.sync(() => notified.push((event.data.item.payload as { text: string }).text)),
              ),
              Effect.forkScoped({ startImmediately: true }),
            )

            const started = yield* executeTool(registry, {
              sessionID: child.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-child-background-shell",
                name: "Bash",
                input: {
                  command: process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60",
                  run_in_background: true,
                },
              },
            })
            const shellID = started.status === "completed" ? started.metadata?.shellID : undefined
            if (typeof shellID !== "string") throw new Error("Expected a background shell")

            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-child-run",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "child", prompt: "work", sessionID: child.id },
              },
            })

            const ended = yield* shell.wait(Shell.ID.make(shellID)).pipe(Effect.timeout(Duration.seconds(15)))
            expect(ended.status).toBe("killed")
            yield* Effect.sleep(Duration.seconds(1))
            expect(notified.filter((text) => text.includes(`<shell id="${shellID}"`))).toEqual([])
          }),
        ),
      ),
    CORE_STALL_LIMIT,
  )
})

// sweep-m6-b-trust-2 (class 13): the Agent and Workflow tools answer every core refusal of a child, to make, continue or
// prompt it, with the same error. A folder whose trust ended names that folder and how to trust it; any other refusal
// gets the call site's own message. Mutations: answer every error with the untrusted message, and the fallback rows fail;
// or with the fallback, and the untrusted rows fail (as do the subagent and workflow rows of session-runner.test.ts).
test("a child core refused is answered with the untrusted folder, or else the call site's own message", () => {
  const parentID = Session.ID.make("ses_parent")
  const untrusted = new WorkspaceTrust.UntrustedError({ directory: AbsolutePath.make("/clone"), persistent: true })
  const missing = new Session.NotFoundError({ sessionID: parentID })
  const sites = [
    "Parent session not found: ses_parent",
    "Subagent session not found: ses_child",
    "Failed to prompt subagent: ses_child",
  ]
  expect(sites.flatMap((site) => [untrusted, missing].map((error) => SubagentTool.refused(site)(error)))).toEqual(
    sites.flatMap((site) => [
      expect.objectContaining({ message: untrustedMessage(untrusted), error: untrusted }),
      expect.objectContaining({ message: site, error: missing }),
    ]),
  )
})

// sweep-m6-b-trust-2, the prompt arm of each door (class 12, class 13): a revoke that lands after a child is made or its
// folder's trust is checked, but before its prompt, is refused by the prompt's own core gate, and the tool answers with
// the folder that is not trusted rather than a generic failure. The revoke is forced into that window by the call's
// progress report, which each door sends after the child is made and checked and before the prompt. Each refused row
// leaves its child with nothing admitted; each control (never revoked) completes. The Agent tool's create arm is the
// row revoked before the call: core refuses the child and none is made; its continue gate is the continued child's row
// revoked before the call, which leaves the child with nothing admitted. The failure is read where the model reads it
// and where a plugin's `tool` `execute.after` hook reads it, which gets the tool's own error before the error it carries
// is unwrapped. Mutations: map a door's prompt failure, the Agent tool's create failure or its continue gate's failure to
// the call site's fixed message for every error again, and the plugin reads "Failed to prompt subagent", "Parent session
// not found" or "Subagent session not found" (the Workflow row's model-facing error loses its "not trusted" too).
const trustIt = testEffect(
  AppNodeBuilder.build(LayerNode.group([nodes, WorkspaceTrust.node]), [
    ...replacements,
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
  ]),
)
describe("sweep-m6-b-trust-2 a revoke before a child's prompt", () => {
  const doors = [
    { name: "the Agent tool, a new child", tool: SubagentTool.name, continued: false, revoke: "before the prompt" },
    { name: "the Agent tool, a continued child", tool: SubagentTool.name, continued: true, revoke: "before the prompt" },
    { name: "the Workflow tool's agent", tool: WorkflowTool.name, continued: false, revoke: "before the prompt" },
    { name: "the Agent tool's create arm", tool: SubagentTool.name, continued: false, revoke: "before the call" },
    { name: "the Agent tool's continue gate", tool: SubagentTool.name, continued: true, revoke: "before the call" },
  ] as const
  for (const door of doors)
    for (const revoked of [true, false])
      trustIt.live(`${door.name} (${revoked ? `revoked ${door.revoke}` : "never revoked, control"})`, () =>
        Effect.acquireRelease(
          Effect.promise(() => tmpdir()),
          (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
        ).pipe(
          Effect.flatMap((dir) =>
            Effect.gen(function* () {
              const trust = yield* WorkspaceTrust.Service
              const sessions = yield* Session.Service
              const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(dir.path)))
              yield* trust.grant(directory, { persist: false, via: "test" })
              const parent = yield* sessions.create({ location: Location.Ref.make({ directory }), model: parentModel })
              yield* withSubagent(parent.location)
              const locations = yield* LocationServiceMap.Service
              const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
              const child = door.continued
                ? yield* sessions.create({ parentID: parent.id, title: "continued", agent: Agent.ID.make("reviewer") })
                : undefined
              const brief = { description: "child", prompt: "work", agent: "reviewer" }
              // What a plugin reads of the call's failure.
              const hooks = yield* PluginHooks.Service.pipe(Effect.provide(locations.get(parent.location)))
              const failures: string[] = []
              yield* hooks.register("tool", "execute.after", (event) =>
                Effect.sync(() => {
                  if (event.status === "error") failures.push(event.error.message)
                }),
              )
              const early = revoked && door.revoke === "before the call"
              if (early) yield* trust.revoke(directory)
              const result = yield* executeTool(registry, {
                sessionID: parent.id,
                ...toolIdentity,
                call: {
                  type: "tool-call",
                  id: "call-revoked-prompt",
                  name: door.tool,
                  input:
                    door.tool === WorkflowTool.name
                      ? { description: "flow", script: `return await tools.agent(${JSON.stringify(brief)})` }
                      : { ...brief, ...(child === undefined ? {} : { sessionID: child.id }) },
                },
                progress: () => (revoked && !early ? trust.revoke(directory).pipe(Effect.asVoid) : Effect.void),
              })
              const children = (yield* sessions.list({ parentID: parent.id })).data
              if (!revoked) return expect([result.status, failures]).toEqual(["completed", []])
              expect(failures).toEqual([expect.stringContaining(untrustedMessage({ directory, persistent: true }))])
              expect(result).toMatchObject({ status: "error", error: { message: expect.stringContaining("not trusted") } })
              if (early && !door.continued) return expect(children).toEqual([])
              expect(children).toHaveLength(1)
              expect(
                yield* Effect.forEach(children, (item) =>
                  Effect.all([sessions.inbox(item.id), sessions.messages({ sessionID: item.id })]),
                ),
              ).toEqual([[[], []]])
            }),
          ),
        ),
      )
})
