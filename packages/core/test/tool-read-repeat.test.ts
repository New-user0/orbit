import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Layer, Schema } from "effect"
import { LanguageModel, LLM, LLMEvent } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols/openai-chat"
import { TestLLM } from "@orbit/ai/testing"
import { Agent } from "@orbit/core/agent"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Database } from "@orbit/core/database/database"
import { Environment } from "@orbit/core/environment/index"
import { FileAccess } from "@orbit/core/file-access"
import { FileLedger } from "@orbit/core/file-ledger"
import { Image } from "@orbit/core/image"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Project } from "@orbit/core/project"
import { ProjectTrust } from "@orbit/core/project-trust"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionInstructions } from "@orbit/core/session/instructions"
import { InstructionTriggers } from "@orbit/core/instruction-triggers"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionStep } from "@orbit/core/session/runner/step"
import { SessionStore } from "@orbit/core/session/store"
import { Snapshot } from "@orbit/core/snapshot"
import { Tool } from "@orbit/core/tool"
import { ToolOutput } from "@orbit/core/tool-output"
import { ReadTool } from "@orbit/core/tool/plugin/read"
import { ReadToolFileSystem } from "@orbit/core/tool/read-filesystem"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { globalProjectNode } from "./lib/project"
import { executeTool, registerToolPlugin } from "./lib/tool"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const readToolNode = makeLocationNode({
  name: "test/read-repeat-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(ReadTool.Plugin)),
  deps: [
    Config.node,
    Environment.node,
    FileLedger.node,
    Tool.node,
    ReadToolFileSystem.node,
    FileAccess.node,
    Image.node,
    Permission.node,
    SessionInstructions.node,
    InstructionTriggers.node,
    InstructionDiscovery.node,
    FSUtil.node,
    Location.node,
  ],
})

// The real read, ledger, bus and file system: only the permission prompt is replaced, and, where a test says so, the
// instruction-file loader.
const config = Config.testLayer()
const stack = (triggers?: Layer.Layer<InstructionTriggers.Service>) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      Location.node,
      FSUtil.node,
      FileAccess.node,
      ReadToolFileSystem.node,
      readToolNode,
      FileLedger.node,
      Tool.node,
      PluginHooks.node,
      ProjectTrust.node,
      SessionInstructions.node,
      InstructionTriggers.node,
      InstructionDiscovery.node,
      Global.node,
      Image.node,
    ]),
    [
      Project.node.replace(globalProjectNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Location.node.replace(tempLocationLayer),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      Config.node.replace(config),
      Image.node.replace(AppNodeBuilder.build(Image.node, [Config.node.replace(config)])),
      WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
      ...(triggers ? [InstructionTriggers.node.replace(triggers)] : []),
    ],
  )
const it = testEffect(stack())

const readCall = (
  sessionID: Session.ID,
  id: string,
  file: string,
  page: ReadToolFileSystem.PageInput = {},
): Parameters<Tool.Snapshot["execute"]>[0] => ({
  sessionID,
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_repeat"),
  call: { type: "tool-call", id, name: "Read", input: { file_path: file, ...page } },
})

const text = (result: unknown) => JSON.stringify(result)

describe("Read repeat stubs", () => {
  const setup = Effect.gen(function* () {
    const location = yield* Location.Service
    const file = path.join(location.directory, "notes.txt")
    yield* Effect.promise(() => fs.writeFile(file, "one\ntwo\nthree\n"))
    const session = yield* Session.Service
    const sessionID = (yield* session.create({ location: Location.Ref.make({ directory: location.directory }) })).id
    return { file, sessionID, registry: yield* Tool.Service, bus: yield* Bus.Service }
  })
  const unchanged = [{ type: "text", text: ReadTool.unchangedStub("notes.txt") }]

  it.live("answers an identical repeat read with the stub, and keeps the structured output", () =>
    Effect.gen(function* () {
      const { sessionID, registry } = yield* setup
      const first = yield* executeTool(registry, readCall(sessionID, "a", "notes.txt"))
      const second = yield* executeTool(registry, readCall(sessionID, "b", "notes.txt"))
      const third = yield* executeTool(registry, readCall(sessionID, "c", "notes.txt"))

      expect(first).toMatchObject({ status: "completed", metadata: { truncated: false } })
      expect(text(first)).toContain("1: one")
      expect(first).not.toHaveProperty("metadata.unchanged")
      expect(second).toMatchObject({
        status: "completed",
        content: unchanged,
        metadata: { truncated: false, unchanged: true },
        output: { type: "file", content: "one\ntwo\nthree\n" },
      })
      // A third identical read still gets the stub.
      expect(third).toMatchObject({ content: unchanged, metadata: { unchanged: true } })
    }),
  )

  it.live("gives full content for a different range, and again once the file changed", () =>
    Effect.gen(function* () {
      const { file, sessionID, registry } = yield* setup
      yield* executeTool(registry, readCall(sessionID, "a", "notes.txt"))

      const other = yield* executeTool(registry, readCall(sessionID, "b", "notes.txt", { offset: 2 }))
      expect(text(other)).toContain("2: two")
      expect(other).not.toHaveProperty("metadata.unchanged")
      const otherAgain = yield* executeTool(registry, readCall(sessionID, "c", "notes.txt", { offset: 2 }))
      expect(otherAgain).toMatchObject({ content: unchanged, metadata: { unchanged: true } })

      yield* Effect.promise(() => fs.writeFile(file, "one\nTWO\nthree\n"))
      const changed = yield* executeTool(registry, readCall(sessionID, "d", "notes.txt"))
      expect(text(changed)).toContain("2: TWO")
      expect(changed).not.toHaveProperty("metadata.unchanged")
    }),
  )

  // A stub needs the same offset and limit and the same text: another limit that shows the same lines is a new range, and
  // the same range of a changed file is new text. Each is checked right after a stub of that range, so nothing else
  // decides it.
  it.live("gives full content for another limit with the same lines, and for the same range of a changed file", () =>
    Effect.gen(function* () {
      const { file, sessionID, registry } = yield* setup
      yield* executeTool(registry, readCall(sessionID, "a", "notes.txt", { limit: 3 }))
      expect(yield* executeTool(registry, readCall(sessionID, "b", "notes.txt", { limit: 3 }))).toMatchObject({
        content: unchanged,
        metadata: { unchanged: true },
      })
      const wider = yield* executeTool(registry, readCall(sessionID, "c", "notes.txt", { limit: 10 }))
      expect(text(wider)).toContain("3: three")
      expect(wider).not.toHaveProperty("metadata.unchanged")
      expect(yield* executeTool(registry, readCall(sessionID, "d", "notes.txt", { limit: 10 }))).toMatchObject({
        content: unchanged,
        metadata: { unchanged: true },
      })

      yield* Effect.promise(() => fs.writeFile(file, "one\nTWO\nthree\n"))
      const changed = yield* executeTool(registry, readCall(sessionID, "e", "notes.txt", { limit: 10 }))
      expect(text(changed)).toContain("2: TWO")
      expect(changed).not.toHaveProperty("metadata.unchanged")
    }),
  )

  it.live("keeps the sessions apart", () =>
    Effect.gen(function* () {
      const { sessionID, registry } = yield* setup
      const session = yield* Session.Service
      const location = yield* Location.Service
      const other = (yield* session.create({ location: Location.Ref.make({ directory: location.directory }) })).id
      yield* executeTool(registry, readCall(sessionID, "a", "notes.txt"))
      expect(yield* executeTool(registry, readCall(other, "b", "notes.txt"))).not.toHaveProperty("metadata.unchanged")
    }),
  )

  it.live("gives full content after the session was compacted", () =>
    Effect.gen(function* () {
      const { sessionID, registry, bus } = yield* setup
      yield* executeTool(registry, readCall(sessionID, "a", "notes.txt"))
      expect(yield* executeTool(registry, readCall(sessionID, "b", "notes.txt"))).toMatchObject({ content: unchanged })

      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", recent: "" })
      yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "manual", text: "summary", recent: "" })

      const after = yield* executeTool(registry, readCall(sessionID, "c", "notes.txt"))
      expect(text(after)).toContain("1: one")
      expect(after).not.toHaveProperty("metadata.unchanged")
    }),
  )

  it.live(
    "Compaction.Ended clears marks and freshness, RevertEvent.Committed only the marks, Compaction.Failed nothing",
    () =>
      Effect.gen(function* () {
        const { file, sessionID, bus } = yield* setup
        const ledger = yield* FileLedger.Service
        yield* bus.publish(SessionEvent.Synthetic, { sessionID, text: "boundary", description: "boundary" })
        const store = yield* SessionStore.Service
        const boundary = (yield* store.context(sessionID)).filter((message) => message.type === "synthetic")[0]!.id
        const mark = () =>
          ledger
            .repeat(sessionID, file, "1:default", "digest")
            .pipe(Effect.tap(() => ledger.markRead(sessionID, file, "1:default", "digest")))

        yield* ledger.recordRead(sessionID, file, { mtimeMs: 1 })
        yield* mark()
        expect(yield* mark()).toBe(true)
        yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", recent: "" })
        yield* bus.publish(SessionEvent.Compaction.Failed, {
          sessionID,
          reason: "manual",
          error: { type: "compaction.failed", message: "failed" },
        })
        expect(yield* mark()).toBe(true)
        yield* ledger.assertFresh(sessionID, file, "notes.txt", { mtimeMs: 1, digest: "x" })

        yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID, revert: { messageID: boundary, files: [] } })
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: boundary })
        expect(yield* mark()).toBe(false)
        // The revert kept freshness: the file is still the one the session read.
        yield* ledger.assertFresh(sessionID, file, "notes.txt", { mtimeMs: 1, digest: "x" })

        expect(yield* mark()).toBe(true)
        yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual", recent: "" })
        yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "manual", text: "summary", recent: "" })
        expect(yield* mark()).toBe(false)
        // A completed compaction forgot the read itself, so the file has to be read again before it is changed.
        expect((yield* ledger.assertFresh(sessionID, file, "notes.txt").pipe(Effect.flip)).code).toBe("file.unread")
      }),
  )

  // context-memory-3: a clearing leaves old read results out of what the model is sent, so a repeat read must show the
  // text again. The marks hold the path the read resolved, which the result does not, so every mark of the session goes;
  // freshness stays, because the file did not change.
  it.live("Context.Cleared forgets the repeat-read marks and keeps freshness", () =>
    Effect.gen(function* () {
      const { file, sessionID, bus } = yield* setup
      const ledger = yield* FileLedger.Service
      const location = yield* Location.Service
      const other = (yield* (yield* Session.Service).create({
        location: Location.Ref.make({ directory: location.directory }),
      })).id
      const mark = (id: Session.ID) =>
        ledger
          .repeat(id, file, "1:default", "digest")
          .pipe(Effect.tap(() => ledger.markRead(id, file, "1:default", "digest")))

      yield* ledger.recordRead(sessionID, file, { mtimeMs: 1 })
      yield* mark(sessionID)
      yield* mark(other)
      expect(yield* mark(sessionID)).toBe(true)

      yield* bus.publish(SessionEvent.ContextCleared, {
        sessionID,
        trigger: "idle",
        tools: [{ assistantMessageID: SessionMessage.ID.make("msg_gone"), id: "call_gone" }],
      })

      expect(yield* mark(sessionID)).toBe(false)
      // Another session's marks are its own.
      expect(yield* mark(other)).toBe(true)
      // Freshness stays: an edit after a clearing needs no new read.
      yield* ledger.assertFresh(sessionID, file, "notes.txt", { mtimeMs: 1, digest: "x" })
    }),
  )

  it.live("never stubs a directory listing", () =>
    Effect.gen(function* () {
      const { sessionID, registry } = yield* setup
      const location = yield* Location.Service
      const first = yield* executeTool(registry, readCall(sessionID, "a", location.directory))
      const second = yield* executeTool(registry, readCall(sessionID, "b", location.directory))
      expect(first).toMatchObject({ status: "completed" })
      expect(second).not.toHaveProperty("metadata.unchanged")
      expect(text(second)).toContain("notes.txt")
    }),
  )

  // FU-M3-080 (a), forced: Read is cancelled when the person steers, and the instruction files near a file load inside
  // the call. A read stopped while they load returns nothing to the model, so it must leave no repeat-read mark: the next
  // identical read shows the text, not the stub. The loader waits on a Deferred, so the interrupt lands inside it every
  // time.
  const pages: ReadonlyArray<readonly [string, ReadToolFileSystem.PageInput, string]> = [
    ["the whole file", {}, "1: one"],
    ["a page", { offset: 2, limit: 1 }, "2: two"],
  ]
  // Its own runner: the layers of the suite's runner would be shared with the stack built here, real loader included.
  const alone = testEffect(Layer.empty)
  for (const [name, page, shown] of pages)
    for (const interrupted of [true, false])
      alone.live(
        interrupted
          ? `a read cancelled while its instruction files load leaves no mark, so the same read shows the text again (${name})`
          : `a read that completes leaves its mark, so the same read is the stub (${name}, control)`,
        () =>
          Effect.gen(function* () {
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const hold = { blocking: interrupted }
            const triggers = Layer.succeed(
              InstructionTriggers.Service,
              InstructionTriggers.Service.of({
                touched: () =>
                  hold.blocking
                    ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
                    : Effect.void,
              }),
            )
            yield* Effect.gen(function* () {
              const { sessionID, registry } = yield* setup
              const first = yield* executeTool(registry, readCall(sessionID, "a", "notes.txt", page)).pipe(
                Effect.forkChild,
              )
              if (interrupted) {
                yield* Deferred.await(entered)
                yield* Fiber.interrupt(first)
                yield* Deferred.succeed(release, undefined)
                hold.blocking = false
              }
              if (!interrupted) expect(yield* Fiber.join(first)).toMatchObject({ status: "completed" })

              const second = yield* executeTool(registry, readCall(sessionID, "b", "notes.txt", page))
              expect(second).toMatchObject({ status: "completed" })
              if (interrupted) {
                expect(text(second)).toContain(shown)
                expect(second.metadata?.unchanged).not.toBe(true)
                expect(JSON.stringify(second.content)).not.toContain(ReadTool.unchangedStub("notes.txt"))
              }
              if (!interrupted) expect(second).toMatchObject({ content: unchanged, metadata: { unchanged: true } })
            }).pipe(Effect.provide(stack(triggers)))
          }),
      )

  // FU-M3-080 (a), the step: Read stores its mark as its last step, but the registry runs the `execute.after` hooks
  // after that (a configured PostToolUse command, or a plugin's), and the step can still drop the result while one
  // runs. The step takes back the mark of every call whose result it does not publish, so the next identical read
  // shows the text. The hook waits on a Deferred, so each way of dropping the result lands inside it every time; in
  // the control the hook finishes, the step publishes the result, and the mark stays.
  const model = SessionRunnerModel.resolved(
    LanguageModel.make({ id: "test-model", provider: "test", route: OpenAIChat.route }),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      limit: { context: 100_000, output: 1_000 },
      cost: [],
    },
  )
  const stepLayers = Layer.merge(
    AppNodeBuilder.build(ToolOutput.node, []),
    Layer.mock(Snapshot.Service)({ capture: () => Effect.succeed(undefined), files: () => Effect.succeed([]) }),
  )
  interface Drop {
    readonly steer: Effect.Effect<unknown>
    readonly attempt: Fiber.Fiber<unknown, unknown>
    readonly fail: Effect.Effect<unknown>
    readonly release: Effect.Effect<unknown>
  }
  // Each way the step drops a result: a steer and a failed sibling cancel the call, a stopped turn interrupts it.
  const drops: ReadonlyArray<
    readonly [string, string | undefined, "sibling" | undefined, (drop: Drop) => Effect.Effect<unknown>]
  > = [
    ["a steer", "tool.cancelled", undefined, (drop) => drop.steer],
    ["a failed sibling", "tool.cancelled", "sibling", (drop) => drop.fail],
    ["a stopped turn", "aborted", undefined, (drop) => Fiber.interrupt(drop.attempt)],
    ["nothing", undefined, undefined, (drop) => drop.release],
  ]
  for (const [name, error, sibling, drop] of drops)
    alone.live(
      error
        ? `a read whose result ${name} drops while an execute.after hook runs leaves no mark, ` +
            "so the same read shows the text"
        : "a read whose result the step publishes after an execute.after hook keeps its mark, " +
            "so the same read is the stub (control)",
      () =>
        Effect.gen(function* () {
          const { sessionID, registry, bus } = yield* setup
          const hooks = yield* PluginHooks.Service
          const llm = yield* TestLLM.Test
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const fail = yield* Deferred.make<void>()
          const hold = { blocking: true }
          yield* hooks.register("tool", "execute.after", (event) =>
            event.tool === "Read" && hold.blocking
              ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
          )
          // A call beside the read that fails the way a timed-out shell does, once the row lets it.
          yield* registry.transform((editor) =>
            editor.add({
              name: "sibling",
              description: "Fail when the test lets it",
              input: Schema.Struct({}),
              output: Schema.Struct({}),
              options: { authorizes: true, codemode: false },
              traits: { concurrencySafe: true, cancelSiblingsOnFailure: true },
              execute: () =>
                Deferred.await(fail).pipe(Effect.as({ output: {}, content: "failed", metadata: { error: true } })),
            }),
          )
          const tools = yield* registry.snapshot()
          const steps = yield* SessionStep.make.pipe(Effect.provide(stepLayers))
          yield* llm.push(
            TestLLM.toolCalls(
              LLMEvent.toolCall({ id: "a", name: "Read", input: { file_path: "notes.txt" } }),
              ...(sibling ? [LLMEvent.toolCall({ id: "s", name: "sibling", input: {} })] : []),
            ),
          )
          const attempt = yield* steps
            .attempt({
              isLocationClosed: () => false,
              sessionID,
              assistantMessageID: SessionMessage.ID.create(),
              agent: Agent.ID.make("build"),
              model,
              prepared: {
                retry: () => Effect.void,
                escalation: false,
                request: LLM.request({ model: model.model, prompt: "Read the notes" }),
                options: {},
                executeTool: (call) => tools.execute(call),
                toolTraits: (call) => tools.traits({ call }),
                describeTool: (tool) => tools.describe(tool),
              },
              retry: () => Effect.succeed({ retry: false }),
              recoverContinuation: true,
              recoverOverflow: Effect.succeed(false),
            })
            .pipe(Effect.forkChild)
          yield* Deferred.await(entered)
          yield* drop({
            steer: bus.publish(SessionEvent.InboxEnqueued, {
              sessionID,
              inboxID: SessionMessage.ID.create(),
              item: { type: "user", payload: { text: "STEER" }, delivery: "steer" },
            }),
            attempt,
            fail: Deferred.succeed(fail, undefined),
            release: Deferred.succeed(release, undefined),
          })
          // The hook is left waiting: only the drop ends the call, and in the control only its release does.
          yield* Fiber.await(attempt)
          hold.blocking = false

          // The step published what this row says: the read's text, or the failure that replaced it.
          const store = yield* SessionStore.Service
          const first = (yield* store.context(sessionID))
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "a")
          expect(first).toMatchObject(
            error ? { state: { status: "error", error: { type: error } } } : { state: { status: "completed" } },
          )
          const second = yield* executeTool(registry, readCall(sessionID, "b", "notes.txt"))
          expect(second).toMatchObject({ status: "completed" })
          if (error) {
            expect(text(second)).toContain("1: one")
            expect(second.metadata?.unchanged).not.toBe(true)
          }
          if (!error) expect(second).toMatchObject({ content: unchanged, metadata: { unchanged: true } })
        }).pipe(Effect.provide(Layer.mergeAll(stack(), config, TestLLM.testLayer()))),
    )
})
