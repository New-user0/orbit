import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Context, Deferred, Effect, Exit, Layer, Scope, Stream } from "effect"
import { LanguageModel, LLMClient } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols/openai-chat"
import { TestLLM } from "@orbit/ai/testing"
import { Permission } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Job } from "@orbit/core/job"
import { KV } from "@orbit/core/kv"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionStore } from "@orbit/core/session/store"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// permissions-5b T11, forced timing (D8): the mode is a durable fact of the session, so an execution that a restart
// recovers runs in the mode the session was left in. Each row holds the model's step on a Deferred that is never
// released, so the first server always stops in the middle of the step; a second server is then built over the same
// database file and recovers the claimed execution.

const it = testEffect(Layer.empty)

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "mode-restart", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

/** One server process over the files under `root`: the real Session, execution, restart recovery and Location services. */
const server = (root: string, llm: TestLLM.TestInterface) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionExecution.node,
      SessionRestart.node,
      Job.node,
      KV.node,
      ManagedSettings.node,
      ManagedPolicy.node,
      Instance.node,
    ]),
    [
      Database.node.replace(Database.configured({ path: path.join(root, "orbit.sqlite") })),
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          config: path.join(root, "config"),
          data: path.join(root, "data"),
          state: path.join(root, "state"),
          cache: path.join(root, "cache"),
        }),
      ),
      ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
      llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
      ),
    ],
  )

const rows: ReadonlyArray<{
  readonly name: string
  /** The selections made before the prompt, in order. */
  readonly selections: readonly Permission.Mode[]
  /** The person's own rule for edits, in their user config. */
  readonly editRule?: Permission.Effect
  /** The person's default agent; when set, the session has no agent of its own and runs as that default. */
  readonly defaultAgent?: string
  readonly stored: Permission.Mode
  readonly effective: Permission.Mode
  /** How the recovered execution's Write is decided, when the row asserts it. */
  readonly write?: "denied" | "asked"
}> = [
  // Plan is the plan agent, whose rules refuse an edit outside the plan folder.
  { name: "plan", selections: ["plan"], stored: "default", effective: "plan", write: "denied" },
  // Class 8: a session without an agent of its own runs as the configured default. Mutation: decide plan by the
  // session's own agent alone; the mode then resolves as default while the recovered execution still runs as plan.
  {
    name: "plan, as the default agent",
    selections: [],
    defaultAgent: "plan",
    stored: "default",
    effective: "plan",
    write: "denied",
  },
  {
    name: "default, after leaving plan",
    selections: ["plan", "default"],
    editRule: "ask",
    stored: "default",
    effective: "default",
    write: "asked",
  },
  // Mutation: keep the mode only in memory at select; this row reads default after the rebuild.
  { name: "accept-edits", selections: ["accept-edits"], stored: "accept-edits", effective: "accept-edits" },
]

describe("PermissionMode across a restart", () => {
  for (const row of rows)
    it.live(
      `a claimed execution resumes in its mode after a restart: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const root = (yield* tmpdirScoped()).path
          const repo = path.join(root, "repo")
          yield* repository(repo)
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(root, "managed"))
            await fs.mkdir(path.join(root, "config"))
            await fs.writeFile(
              path.join(root, "config", "orbit.json"),
              JSON.stringify({
                ...(row.editRule === undefined
                  ? {}
                  : { permissions: [{ action: "Edit", resource: "*", effect: row.editRule }] }),
                ...(row.defaultAgent === undefined ? {} : { default_agent: row.defaultAgent }),
              }),
            )
          })
          const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })
          const target = path.join(repo, "notes.txt")

          // The first server: the mode is selected, then the step is held until the server stops.
          const first = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          const held = yield* Deferred.make<void>()
          yield* first.push(Stream.fromEffect(Deferred.await(held)).pipe(Stream.flatMap(() => Stream.empty)))
          const before = yield* Scope.make()
          const running = yield* Layer.buildWithScope(server(root, first), before)
          const sessions = Context.get(running, Session.Service)
          const instances = Context.get(running, Instance.Service)
          const created = yield* sessions.create({
            location,
            ...(row.defaultAgent === undefined ? { agent: Agent.ID.make("build") } : {}),
          })
          const selecting = yield* instances.provide(created)(PermissionMode.Service.use(Effect.succeed))
          for (const mode of row.selections) yield* selecting.select({ sessionID: created.id, mode, source: "api" })
          yield* sessions.prompt({ sessionID: created.id, text: "Write notes.txt" })
          yield* first.wait(1)
          // Shutdown interruption keeps the execution claim, as a server that stops mid-step does.
          yield* Scope.close(before, Exit.void)

          // The second server, over the same database: the recovered execution asks the model again and writes.
          const second = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
          yield* second.push(TestLLM.tool("call-write", "Write", { file_path: target, content: "notes\n" }))
          yield* second.always(TestLLM.text("Done.", "text-done"))
          const after = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(after, Exit.void))
          const restarted = yield* Layer.buildWithScope(server(root, second), after)
          const again = Context.get(restarted, Session.Service)
          const bus = Context.get(restarted, Bus.Service)
          const reopened = yield* again.get(created.id)
          expect(reopened.permissionMode).toBe(row.stored)
          const modes = yield* Context.get(restarted, Instance.Service).provide(reopened)(
            PermissionMode.Service.use(Effect.succeed),
          )
          expect((yield* modes.resolve(created.id)).rootMode).toBe(row.effective)
          if (row.write === undefined) return

          const asked: Permission.Request[] = []
          const firstAsk = yield* Deferred.make<Permission.Request>()
          yield* bus.subscribe(Permission.Event.Asked).pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => asked.push(event.data)).pipe(Effect.andThen(Deferred.succeed(firstAsk, event.data))),
            ),
            Effect.forkScoped({ startImmediately: true }),
          )
          yield* Context.get(restarted, SessionRestart.Service).resumeSuspendedSessions
          if (row.write === "asked") {
            const request = yield* Deferred.await(firstAsk).pipe(Effect.timeout("30 seconds"))
            expect(request).toMatchObject({ sessionID: created.id, action: "Edit" })
            expect(
              yield* Effect.promise(() =>
                fs.access(target).then(
                  () => true,
                  () => false,
                ),
              ),
            ).toBe(false)
            return
          }
          // The model is asked again once the denied Write has its result; the session then goes idle.
          yield* second.wait(2).pipe(Effect.timeout("30 seconds"))
          yield* again.wait(created.id).pipe(Effect.timeout("30 seconds"))
          expect(asked).toEqual([])
          const messages = yield* again.messages({ sessionID: created.id, type: "assistant", order: "asc" })
          const write = messages
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.name === "Write")
          expect(write).toMatchObject({ type: "tool", state: { status: "error" } })
          expect(
            yield* Effect.promise(() =>
              fs.access(target).then(
                () => true,
                () => false,
              ),
            ),
          ).toBe(false)
        }),
      60_000,
    )
})
