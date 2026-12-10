// shell-safety-6: the shell tool's output cap. The tool declares a 30,000-character result limit; a foreground result
// that did not fit keeps the head of its output as stored content, and the step marks it with a saved copy of the whole
// output file in the session's tool-output folder (a hard link, or a copy, cut to 64 MB), which the model sees through
// the standard wrapper. A failing command is never saved. `timeout` takes a decimal string. `background_tasks: false`
// keeps every command in the foreground. Each test names what it does on the base; the class of a security row is in
// its comment (docs/untrusted-repositories.md).
import fs from "fs/promises"
import os from "os"
import path from "path"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { DateTime, Deferred, Duration, Effect, Fiber, Layer, Scope, Stream } from "effect"
import { Money } from "@orbit/schema/money"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { makeGlobalNode, makeLocationNode } from "@orbit/util/effect/app-node"
import { filesystem } from "@orbit/util/effect/app-node-platform"
import { Database } from "@orbit/core/database/database"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { ConfigTrust } from "@orbit/core/config/trust"
import { Environment } from "@orbit/core/environment/index"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Location } from "@orbit/core/location"
import { FileAccess } from "@orbit/core/file-access"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath } from "@orbit/core/schema"
import { Agent } from "@orbit/core/agent"
import { Job } from "@orbit/core/job"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionMessage } from "@orbit/core/session/message"
import { toLLMMessages } from "@orbit/core/session/runner/to-llm-message"
import { SessionStore } from "@orbit/core/session/store"
import { Permission } from "@orbit/core/permission"
import { ProjectTrust } from "@orbit/core/project-trust"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { PluginSupervisor } from "@orbit/core/plugin/supervisor"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { Shell } from "@orbit/core/shell"
import { ShellResult } from "@orbit/core/shell/result"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { ShellSelect } from "@orbit/core/shell/select"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ShellTool } from "@orbit/core/tool/plugin/shell"
import { SubagentTool } from "@orbit/core/tool/plugin/subagent"
import { ToolOutput } from "@orbit/core/tool-output"
import { Tool } from "@orbit/core/tool"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { ID } from "@orbit/schema/shell"
import { tmpdir } from "./fixture/tmpdir"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { it, testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, executeTool, registerToolPlugin, toolDefinitions, toolTraits } from "./lib/tool"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const sessionID = Session.ID.make("ses_shell_output_cap")
const sessionModel = Model.Ref.make({ id: Model.ID.make("test"), providerID: Provider.ID.make("test") })

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const complete = Effect.fn("ShellOutputCapTest.complete")(function* (id: Session.ID) {
        const session = yield* store.get(id)
        if (!session) return
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID: id,
          assistantMessageID,
          agent: session.agent ?? Agent.ID.make("code"),
          model: sessionModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID: id,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        })
      })
      return SessionExecution.Service.of({
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        hold: () => Effect.void,
        release: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (id) => complete(id).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, SessionStore.node],
})

const shellPluginSupervisor = makeLocationNode({
  name: "test/shell-output-cap-plugins",
  layer: Layer.effectDiscard(registerToolPlugin(ShellTool.Plugin)),
  deps: [
    Config.node,
    Environment.node,
    FileAccess.node,
    FSUtil.node,
    Location.node,
    ManagedPolicy.node,
    Permission.node,
    ProjectTrust.node,
    Session.node,
    Job.node,
    Shell.node,
    ShellSelect.node,
    PowerShellParse.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  filesystem,
  FSUtil.node,
  Global.node,
  SdkPlugins.node,
  ManagedPolicy.node,
])
const replacements = [
  SessionExecution.node.replace(executionNode),
  Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const shellIt = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(shellPluginSupervisor)]),
)
// Every built-in plugin, for what the context hooks advertise.
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements))
// A project that nothing trusts, where the core tests would otherwise trust every folder.
const untrustedIt = testEffect(
  AppNodeBuilder.build(nodes, [
    ...replacements,
    PluginSupervisor.node.replace(shellPluginSupervisor),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
  ]),
)

const isWindows = process.platform === "win32"
const helloCommand = isWindows ? "[Console]::Out.Write('hello')" : "printf hello"
// The end marker is assembled as the command runs, so the command text itself never contains it.
const overflowCommand = (bytes: number) =>
  isWindows
    ? `[Console]::Out.Write('output-start' + ('x' * ${bytes}) + 'output-' + 'end')`
    : `printf output-start; head -c ${bytes} /dev/zero | tr '\\0' 'x'; printf 'output-''end'`
const overflowBytes = (bytes: number) => "output-start".length + bytes + "output-end".length
const startThenWait = isWindows ? "[Console]::Out.Write('start'); Start-Sleep -Seconds 30" : "printf start; sleep 30"
const startThenDone = isWindows
  ? "[Console]::Out.Write('start'); Start-Sleep -Seconds 1; [Console]::Out.Write('done')"
  : "printf start; sleep 1; printf done"
const floodCommand = isWindows
  ? "while ($true) { [Console]::Out.Write('x' * 10000); Start-Sleep -Milliseconds 10 }"
  : "line=$(head -c 10000 /dev/zero | tr '\\0' 'x'); while :; do printf '%s' \"$line\"; sleep 0.01; done"

const call = (
  input: Record<string, unknown>,
  id = "call-cap",
  messageID: SessionMessage.ID = SessionMessage.ID.create(),
) => ({
  sessionID,
  ...toolIdentity,
  messageID,
  call: { type: "tool-call" as const, id, name: "Bash", input },
})

const text = (result: { content?: ReadonlyArray<{ type: string; text?: string }> }) =>
  (result.content ?? []).map((part) => part.text ?? "").join("\n")

/** A session in a scratch folder whose orbit.json holds `config`. */
const inFolder = <A, E, R>(
  config: object | undefined,
  body: (registry: Tool.Interface, folder: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        if (config) yield* Effect.promise(() => Bun.write(path.join(tmp.path, "orbit.json"), JSON.stringify(config)))
        const sessions = yield* Session.Service
        const location = Location.Ref.make({ directory: AbsolutePath.make(tmp.path) })
        yield* sessions.create({ id: sessionID, title: "shell output cap", location, model: sessionModel })
        const locations = yield* LocationServiceMap.Service
        return yield* Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          yield* plugins.awaitActivation
          return yield* body(yield* Tool.Service, tmp.path)
        }).pipe(Effect.provide(locations.get(location)), Effect.ensuring(locations.invalidate(location)))
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

/** Executes the call and settles it as the step does, with the limit the tool declares. */
const settled = (registry: Tool.Interface, input: ReturnType<typeof call>) =>
  Effect.gen(function* () {
    const traits = yield* toolTraits(registry, "Bash", input.call.input)
    const tools = yield* registry.snapshot()
    const result = yield* tools.execute(input)
    const toolOutput = yield* ToolOutput.Service
    const outcome = yield* toolOutput.settle({
      sessionID: input.sessionID,
      messageID: input.messageID,
      callID: input.call.id,
      tool: "Bash",
      limit: ToolOutput.threshold(traits.maxResultChars, undefined),
      result,
    })
    const persisted = outcome.metadata?.persisted as (ToolOutput.Persisted & { parts?: number }) | undefined
    return {
      outcome,
      persisted,
      saved: persisted === undefined ? undefined : path.join(toolOutput.root, persisted.session, persisted.name),
      root: toolOutput.root,
    }
  })

/** The text the model is sent for a settled outcome, lowered as a request lowers it from the stored result. */
const lowered = (outcome: Tool.NormalizedResult, root: string) => {
  const created = DateTime.makeUnsafe(0)
  const part = toLLMMessages(
    [
      SessionMessage.Assistant.make({
        id: SessionMessage.ID.make("msg_lowered"),
        type: "assistant",
        agent: Agent.defaultID,
        model: sessionModel,
        content: [
          SessionMessage.AssistantTool.make({
            type: "tool",
            id: "call-cap",
            name: "Bash",
            state: { status: "completed", input: {}, content: outcome.content, metadata: outcome.metadata } as never,
            time: { created, completed: created },
          }),
        ],
        time: { created, completed: created },
      }),
    ],
    sessionModel,
    undefined,
    [],
    { toolOutput: root },
  ).flatMap((message) => (message.role === "tool" ? message.content : []))[0]
  if (part?.type !== "tool-result" || typeof part.result.value !== "string")
    throw new Error("Expected a text tool result")
  return part.result.value
}

// Output that opens with more blank lines than the head holds: the 31,000 line breaks fill the 30,000-byte head, the
// marker lies past it, and the head is blank once trimmed.
const blankHeadCommand = (tail: string) =>
  isWindows
    ? `[Console]::Out.Write(([string][char]10 * 31000) + 'tail-' + 'marker')${tail ? `; ${tail}` : ""}`
    : `head -c 31000 /dev/zero | tr '\\0' '\\n'; printf 'tail-''marker'${tail ? `; ${tail}` : ""}`
const blankHeadBytes = 31_000 + "tail-marker".length

describe("ShellTool output cap", () => {
  // Fails on the base, which declares `Infinity` and bounds its own tail.
  shellIt.live("declares a 30,000-character result limit", () =>
    inFolder(undefined, (registry) =>
      Effect.gen(function* () {
        expect((yield* toolTraits(registry, "Bash", { command: helloCommand })).maxResultChars).toBe(30_000)
      }),
    ),
  )

  // Class 4 control. Fails on the base: the tail is stored and nothing is saved.
  shellIt.live(
    "saves output that does not fit and sends the head",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(registry, call({ command: overflowCommand(40_000) }))
          const head = text(result.outcome)
          expect(head).toStartWith("output-start")
          expect(head).not.toContain("output-end")
          expect(head.length).toBeLessThanOrEqual(30_000)
          expect(result.persisted).toMatchObject({
            session: sessionID,
            parts: 1,
            size: overflowBytes(40_000),
            format: 1,
          })
          const saved = yield* Effect.promise(() => fs.readFile(result.saved ?? "", "utf8"))
          expect(saved).toStartWith("output-start")
          expect(saved).toEndWith("output-end")
          expect(saved.length).toBe(overflowBytes(40_000))
          // A hard link of the kept shell file, which is on the same volume.
          expect((yield* Effect.promise(() => fs.stat(result.saved ?? ""))).nlink).toBe(2)
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // The head that stands for output that did not fit starts at its first line that is not blank and keeps no trailing
  // space, so the wrapper's preview opens on the output itself; the saved copy keeps every byte. Fails when the head is
  // sent untrimmed: it then starts with the blank lines and ends in the spaces the 30,000-byte cut fell inside.
  shellIt.live(
    "starts the saved head at its first line that is not blank",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const command = isWindows
            ? "[Console]::Out.Write([string][char]10 + '  ' + [string][char]10 + 'output-start' + ('x' * 29000) + (' ' * 2000) + 'output-' + 'end')"
            : "printf '\\n  \\n'; printf output-start; head -c 29000 /dev/zero | tr '\\0' 'x'; head -c 2000 /dev/zero | tr '\\0' ' '; printf 'output-''end'"
          const result = yield* settled(registry, call({ command }))
          expect(text(result.outcome)).toBe(`output-start${"x".repeat(29_000)}`)
          expect(result.persisted).toMatchObject({
            parts: 1,
            size: 4 + "output-start".length + 31_000 + "output-end".length,
          })
          const saved = yield* Effect.promise(() => fs.readFile(result.saved ?? "", "utf8"))
          expect(saved).toStartWith("\n  \noutput-start")
          expect(saved).toEndWith(`${" ".repeat(2_000)}output-end`)
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 7: output that did not fit is never reported as no output, even when its head is blank once trimmed. The model
  // gets the wrapper with the saved file's size and path. Fails when settling reads a blank head as an empty result
  // before it takes the offered file: the model is told the command printed nothing and nothing is saved.
  shellIt.live(
    "saves output whose head is blank and sends the wrapper",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(registry, call({ command: blankHeadCommand("") }))
          expect(result.persisted).toMatchObject({ session: sessionID, parts: 1, size: blankHeadBytes })
          expect(text(result.outcome)).not.toContain("ran and gave nothing back")
          const saved = yield* Effect.promise(() => fs.readFile(result.saved ?? "", "utf8"))
          expect(saved).toEndWith("\ntail-marker")
          expect(saved.length).toBe(blankHeadBytes)
          const shown = lowered(result.outcome, result.root)
          expect(shown).toStartWith("<saved-output>")
          expect(shown).toContain(`For more than its beginning, see the saved file: ${result.saved}`)
          expect(shown).toEndWith("</saved-output>")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 7: the saved copy stands for the output, and the notes after it follow the wrapper. Fails when a blank head
  // drops its part: `parts: 1` then names the timeout note, which is shown as the preview inside the wrapper.
  shellIt.live(
    "keeps a blank head's part so the timeout note follows the wrapper",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const wait = isWindows ? "Start-Sleep -Seconds 30" : "sleep 30"
          const result = yield* settled(registry, call({ command: blankHeadCommand(wait), timeout: 3_000 }))
          expect(result.outcome.metadata).toMatchObject({ timeout: true })
          expect(result.persisted).toMatchObject({ parts: 1, size: blankHeadBytes })
          expect(result.outcome.content[0]).toEqual({ type: "text", text: "" })
          const shown = lowered(result.outcome, result.root)
          const closed = shown.indexOf("</saved-output>")
          expect(shown).toStartWith("<saved-output>")
          expect(closed).toBeGreaterThan(0)
          expect(shown.slice(0, closed)).not.toContain("exceeded timeout")
          expect(shown.slice(closed)).toContain("Command exceeded timeout of 3000 ms")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // The control for the small case, which passes on the base.
  shellIt.live(
    "sends output that fits whole",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(registry, call({ command: helloCommand }))
          expect(result.persisted).toBeUndefined()
          expect(text(result.outcome)).toBe("hello")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Fails on the base, which stores the uncut tail. PowerShell's exit codes are not judged, so this runs where the shell
  // is a POSIX one (Linux CI and the Docker gate).
  if (!isWindows)
    shellIt.live(
      "never saves a failing command's output",
      () =>
        inFolder(undefined, (registry) =>
          Effect.gen(function* () {
            const result = yield* settled(registry, call({ command: `${overflowCommand(40_000)}; exit 3` }))
            expect(result.persisted).toBeUndefined()
            const shown = text(result.outcome)
            expect(shown).toStartWith("output-start")
            expect(shown).not.toContain("output-end")
            expect(shown).toContain("characters cut from the middle")
            expect(shown.length).toBeLessThan(11_000)
            expect(result.outcome.metadata?.error).toBe(true)
          }),
        ),
      { timeout: CORE_STALL_LIMIT },
    )

  // Fails on the base, whose `timeout` is an integer schema that refuses every string.
  shellIt.live(
    "accepts a timeout written as a decimal string",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const accepted = yield* executeTool(registry, call({ command: helloCommand, timeout: "5000" }))
          expect(accepted.status).toBe("completed")
          if (accepted.status === "completed") expect(text(accepted)).toBe("hello")
          // Only a plain decimal literal is read as a number: each of these is a number to `Number`, and each is refused.
          for (const timeout of ["5s", "", " 5000", "0x10", "1e3"]) {
            const refused = yield* executeTool(registry, call({ command: helloCommand, timeout }))
            expect({ timeout, refused }).toMatchObject({
              timeout,
              refused: { status: "error", error: { type: "tool.input-invalid" } },
            })
          }
          // The model is still told the timeout is a number.
          const definition = (yield* toolDefinitions(registry)).find((tool) => tool.name === "Bash")
          expect(definition?.inputSchema).toHaveProperty("properties.timeout.type", "integer")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 4. Fails on the base only through the head check: nothing is saved there either.
  shellIt.live(
    "refuses a linked session folder and sends the head whole",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (outside) =>
          inFolder(undefined, (registry) =>
            Effect.gen(function* () {
              const toolOutput = yield* ToolOutput.Service
              yield* Effect.promise(() => fs.mkdir(toolOutput.root, { recursive: true }))
              yield* Effect.promise(() => fs.symlink(outside.path, path.join(toolOutput.root, sessionID), "junction"))
              const result = yield* settled(registry, call({ command: overflowCommand(40_000) }))
              expect(result.persisted).toBeUndefined()
              expect(text(result.outcome)).toStartWith("output-start")
              expect(text(result.outcome)).not.toContain("output-end")
              expect(yield* Effect.promise(() => fs.readdir(outside.path))).toEqual([])
            }),
          ),
        (outside) => Effect.promise(() => outside[Symbol.asyncDispose]()),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 5. `msg_tool_test` has an underscore, so it cannot name a file. Fails on the base only through the head check.
  shellIt.live(
    "saves nothing for a message ID that cannot name a file",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(
            registry,
            call({ command: overflowCommand(40_000) }, "call-cap", toolIdentity.messageID),
          )
          expect(result.persisted).toBeUndefined()
          expect(text(result.outcome)).toStartWith("output-start")
          expect(text(result.outcome)).not.toContain("output-end")
          expect(yield* Effect.promise(() => fs.readdir(result.root).catch(() => []))).toEqual([])
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 5. Fails on the base, which saves nothing.
  shellIt.live(
    "reduces a hostile call ID to one segment",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(registry, call({ command: overflowCommand(40_000) }, "../../escape"))
          expect(result.persisted?.name).not.toMatch(/[\\/]/)
          expect(path.dirname(result.saved ?? "")).toBe(path.join(result.root, sessionID))
          expect(yield* Effect.promise(() => fs.readdir(path.dirname(result.root)))).not.toContain("escape")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 4. Fails on the base, which saves nothing. The copy is cut to 64 MB; the marker keeps the original size.
  shellIt.live(
    "truncates a saved copy to 64 MB and keeps the original size",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const bytes = 64 * 1024 * 1024 + 1_000
          const result = yield* settled(registry, call({ command: overflowCommand(bytes) }))
          expect(result.persisted?.size).toBe(overflowBytes(bytes))
          expect((yield* Effect.promise(() => fs.stat(result.saved ?? ""))).size).toBe(64 * 1024 * 1024)
          // The size shown is the one before the cut, so the wrapper may not say that all of it was saved.
          const shown = lowered(result.outcome, result.root).split("\n")[1]
          expect(shown).toContain("For more than its beginning, see the saved file:")
          expect(shown).not.toMatch(/\ball of it\b|\bfull output\b/i)
        }),
      ),
    { timeout: 180_000 },
  )

  // A replay of the same call keeps the copy saved first: the link onto that name fails, and so does the copy after it.
  // Fails when the copy's refusal of an existing name is taken for a failure, which sends the head whole.
  shellIt.live(
    "keeps the first saved copy when the same call is settled again",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const messageID = SessionMessage.ID.create()
          const first = yield* settled(registry, call({ command: overflowCommand(40_000) }, "call-replay", messageID))
          const second = yield* settled(registry, call({ command: overflowCommand(45_000) }, "call-replay", messageID))
          expect(first.persisted?.parts).toBe(1)
          expect(second.persisted?.name).toBe(first.persisted?.name ?? "")
          expect((yield* Effect.promise(() => fs.stat(second.saved ?? ""))).size).toBe(overflowBytes(40_000))
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 7: neither a link nor a copy can be made in a session folder nobody may write to, so the head goes whole and
  // nothing is marked. Fails when a failed copy is ignored, which marks a file that is not there. Permissions do not
  // bind root, and Windows has no mode bits, so this runs on Linux as a person who is not root (CI and the Docker gate).
  if (!isWindows && process.getuid?.() !== 0)
    shellIt.live(
      "sends the head whole when the saved copy cannot be made",
      () =>
        inFolder(undefined, (registry) =>
          Effect.gen(function* () {
            const toolOutput = yield* ToolOutput.Service
            const folder = path.join(toolOutput.root, sessionID)
            yield* Effect.promise(() => fs.mkdir(folder, { recursive: true }))
            yield* Effect.promise(() => fs.chmod(folder, 0o500))
            const result = yield* settled(registry, call({ command: overflowCommand(40_000) })).pipe(
              Effect.ensuring(Effect.promise(() => fs.chmod(folder, 0o700))),
            )
            expect(result.persisted).toBeUndefined()
            expect(text(result.outcome)).toStartWith("output-start")
            expect(text(result.outcome)).not.toContain("output-end")
            expect(yield* Effect.promise(() => fs.readdir(folder))).toEqual([])
          }),
        ),
      { timeout: CORE_STALL_LIMIT },
    )

  // Fails on the base, which always writes "When output is large ..." without a number.
  const advertised = (config: object | undefined) =>
    inFolder(config, () =>
      Effect.gen(function* () {
        const hooks = yield* PluginHooks.Service
        const event = yield* hooks.trigger("session", "context", {
          sessionID,
          model: sessionModel,
          system: [],
          messages: [],
          options: {},
          agent: toolIdentity.agent,
          tools: {
            Bash: {
              description: "",
              input: {
                type: "object",
                properties: { timeout: { type: "integer" }, run_in_background: { type: "boolean" } },
              },
            },
            Agent: {
              description: SubagentTool.description,
              input: { type: "object", properties: { prompt: { type: "string" }, background: { type: "boolean" } } },
            },
          },
        } as never)
        const shell = event.tools.Bash ?? event.tools.PowerShell
        return {
          shell: {
            description: shell?.description ?? "",
            properties: Object.keys((shell?.input as { properties: object }).properties),
          },
          agent: {
            description: event.tools.Agent?.description ?? "",
            properties: Object.keys((event.tools.Agent?.input as { properties: object }).properties),
          },
        }
      }),
    )

  // Every built-in plugin starts in each folder, which a loaded Windows host does not finish within the default limit.
  productionIt.live(
    "states the head limit in the description",
    () =>
      Effect.gen(function* () {
        expect((yield* advertised(undefined)).shell.description).toMatch(/30,?000/)
        expect((yield* advertised({ tool_output: { max_bytes: 1_000 } })).shell.description).toMatch(/\b1,?000\b/)
      }),
    { timeout: CORE_STALL_LIMIT },
  )

  // Fails on the base, which has no `background_tasks`. The defaults are the control.
  productionIt.live(
    "hides background parameters and guidance when background tasks are off",
    () =>
      Effect.gen(function* () {
        const defaults = yield* advertised(undefined)
        expect(defaults.shell.properties).toContain("run_in_background")
        expect(defaults.agent.properties).toContain("background")
        const off = yield* advertised({ background_tasks: false })
        expect(off.shell.properties).not.toContain("run_in_background")
        expect(off.shell.description).not.toMatch(/background/i)
        // The foreground-only timeout sentence names the default and the maximum in their own places.
        expect(off.shell.description).toContain(
          "The timeout is optional and given in milliseconds. Without one, a command gets 120000 ms (2 minutes); no timeout may be longer than 600000 ms (10 minutes). A command still running at its timeout is stopped.",
        )
        expect(off.agent.properties).not.toContain("background")
        expect(off.agent.description).not.toMatch(/background/i)
      }),
    { timeout: CORE_STALL_LIMIT },
  )

  // Fails on the base, which moves the command to the background at its deadline.
  shellIt.live(
    "kills a command at its timeout when background tasks are off",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: startThenWait, timeout: 1_000 }))
          expect(result.status).toBe("completed")
          if (result.status !== "completed") return
          expect(result.metadata).toMatchObject({ timeout: true })
          expect(result.metadata?.status).not.toBe("running")
          expect(text(result)).toContain("Command exceeded timeout of 1000 ms")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Fails on the base, which returns at once with a running background command.
  shellIt.live(
    "runs a background request in the foreground when background tasks are off",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: helloCommand, run_in_background: true }))
          expect(result.status).toBe("completed")
          if (result.status !== "completed") return
          expect(result.metadata?.status).not.toBe("running")
          expect(text(result)).toBe("hello")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Fails on the base, where the session's signal moves the command and the call returns the background notice.
  shellIt.live(
    "keeps a command in the foreground on the session signal when background tasks are off",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          const scope = yield* Scope.Scope
          const started = yield* Deferred.make<void>()
          const running = yield* executeTool(registry, {
            ...call({ command: startThenDone }),
            progress: (update) =>
              typeof update.shellID === "string" ? Deferred.succeed(started, undefined) : Effect.void,
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
          yield* Deferred.await(started)
          yield* Effect.sleep(Duration.millis(200))
          yield* jobs.backgroundAll({ sessionID })
          const result = yield* Fiber.join(running)
          expect(result.status).toBe("completed")
          if (result.status !== "completed") return
          expect(result.metadata?.status).not.toBe("running")
          expect(text(result)).toContain("done")
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // With background tasks off no command can leave the foreground, so its job carries no restart record and the call's
  // wait releases it into the 25-entry history of finished jobs, where later calls push it out. Fails when the job keeps
  // a restart record, which leaves every finished job held for good.
  shellIt.live(
    "releases each command's job when background tasks are off",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const jobs = yield* Job.Service
          // A command's job is named by its shell ID, which the call reports as progress.
          const shellIDs: string[] = []
          yield* Effect.forEach(
            Array.from({ length: 26 }, (_, index) => index),
            (index) =>
              executeTool(registry, {
                ...call({ command: helloCommand }, `call-release-${index}`),
                progress: (update) =>
                  Effect.sync(() => {
                    if (typeof update.shellID === "string" && shellIDs[index] === undefined)
                      shellIDs[index] = update.shellID
                  }),
              }),
            { discard: true },
          )
          expect(typeof shellIDs[0]).toBe("string")
          expect(yield* jobs.get(String(shellIDs[0]))).toBeUndefined()
          expect(yield* jobs.get(String(shellIDs[25]))).toBeDefined()
        }),
      ),
    { timeout: 120_000 },
  )

  // Class 8, the trusted control is "kills a command at its timeout ...". This passes on the base, where nothing reads the
  // key; it pins that the key stays withheld.
  untrustedIt.live(
    "withholds background_tasks in an untrusted folder",
    () =>
      inFolder({ background_tasks: false }, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call({ command: startThenWait, timeout: 1_000 }))
          expect(result.status).toBe("completed")
          if (result.status !== "completed") return
          expect(result.metadata?.status).toBe("running")
          const shell = yield* Shell.Service
          if (typeof result.metadata?.shellID === "string") yield* shell.kill(ID.make(result.metadata.shellID))
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 8 control. Fails on the base, where `max_bytes` bounds the tail.
  shellIt.live(
    "reads the configured head limit",
    () =>
      inFolder({ tool_output: { max_bytes: 1_000 } }, (registry) =>
        Effect.gen(function* () {
          const shown = text(yield* executeTool(registry, call({ command: overflowCommand(40_000) })))
          expect(shown).toStartWith("output-start")
          expect(shown.length).toBeLessThanOrEqual(1_000)
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 8. The repository's 1,000 is withheld, so the head is the default 30,000. Fails on the base through the head check.
  untrustedIt.live(
    "withholds the head limit in an untrusted folder",
    () =>
      inFolder({ tool_output: { max_bytes: 1_000 } }, (registry) =>
        Effect.gen(function* () {
          const shown = text(yield* executeTool(registry, call({ command: overflowCommand(40_000) })))
          expect(shown).toStartWith("output-start")
          expect(shown).not.toContain("output-end")
          expect(shown.length).toBeGreaterThan(29_000)
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

  // Class 8. Fails on the base, which has no such key.
  shellIt.live("classifies background_tasks as withheld", () =>
    Effect.sync(() => {
      expect(ConfigTrust.classification.info).toHaveProperty("background_tasks", { type: "withhold", kind: "settings" })
    }),
  )

  // Class 12, a moved command. Fails on the base, whose notification carries the tail.
  shellIt.live(
    "notifies a background command's head and names its file",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const bus = yield* Bus.Service
          const delivered = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
            Stream.map((event) => (event.data.item.payload as { text: string }).text),
            Stream.filter((text) => text.includes('state="completed"')),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(
            registry,
            call({ command: overflowCommand(40_000), run_in_background: true }),
          )
          if (result.status !== "completed" || typeof result.metadata?.shellID !== "string")
            throw new Error("Expected a background command")
          const shell = yield* Shell.Service
          const file = (yield* shell.get(ID.make(result.metadata.shellID))).file
          const notice = Array.from(yield* Fiber.join(delivered))[0] ?? ""
          expect(notice).toContain("output-start")
          expect(notice).not.toContain("output-end")
          expect(notice).toContain(file)
          // The job's output is what a restart delivers in place of this notice (`SessionRestart`), so it names the file
          // too. Fails when the job's run reports the head alone.
          const jobs = yield* Job.Service
          const output = (yield* jobs.get(result.metadata.shellID))?.output ?? ""
          expect(output).toContain("output-start")
          expect(output).toContain(ShellResult.savedNotice(file))
        }),
      ),
    { timeout: CORE_STALL_LIMIT },
  )
})

// A folder on another volume than the test's temporary folder, where the machine has one: tmpfs on Linux, or on Windows
// the folder ORBIT_TEST_OTHER_VOLUME names (Windows CI keeps the temporary folder on D:, or on a virtual disk stored on
// D: when D: is ReFS, and names the runner's own temporary folder on C:) or else the drive of the checkout (its ignored
// `tmp` folder).
const otherVolume = await (async () => {
  const device = (await fs.stat(os.tmpdir())).dev
  const candidate = isWindows
    ? (process.env.ORBIT_TEST_OTHER_VOLUME ?? path.join(import.meta.dir, "..", "tmp"))
    : "/dev/shm"
  if (isWindows) await fs.mkdir(candidate, { recursive: true })
  const stat = await fs.stat(candidate).catch(() => undefined)
  return stat?.isDirectory() && stat.dev !== device ? candidate : undefined
})()

/** The temporary data folder of `tempGlobalLayer`, with its `shell` folder linked to a folder on `volume`. */
const linkedShellGlobal = (volume: string) =>
  Layer.unwrap(
    Effect.acquireRelease(
      Effect.promise(async () => {
        const tmp = await tmpdir()
        const shells = await fs.mkdtemp(path.join(volume, "orbit-core-volume-"))
        await fs.mkdir(path.join(tmp.path, "data"), { recursive: true })
        await fs.symlink(shells, path.join(tmp.path, "data", Shell.DIRECTORY), "junction")
        return { tmp, shells }
      }),
      (made) =>
        Effect.promise(async () => {
          await made.tmp[Symbol.asyncDispose]()
          await fs.rm(made.shells, { recursive: true, force: true })
        }),
    ).pipe(
      Effect.map((made) => {
        const data = path.join(made.tmp.path, "data")
        return Global.layerWith({
          data,
          cache: path.join(made.tmp.path, "cache"),
          config: path.join(made.tmp.path, "config"),
          state: path.join(made.tmp.path, "state"),
          tmp: path.join(made.tmp.path, "tmp"),
          bin: path.join(made.tmp.path, "cache", "bin"),
          log: path.join(data, "log"),
          repos: path.join(data, "repos"),
        })
      }),
    ),
  )

// The shell file is on another volume than the session's tool-output folder, so no hard link can be made and the saved
// copy is a copy. Fails when a failed link saves nothing, which sends the head whole. Runs where the machine has a second
// volume: Linux CI, the Docker gate and Windows CI (ORBIT_TEST_OTHER_VOLUME names a folder on C:, and the temporary
// folder is on D: or on the virtual disk stored on it).
if (otherVolume !== undefined)
  it.live(
    "copies the output to the session's folder when the shell file is on another volume",
    () =>
      inFolder(undefined, (registry) =>
        Effect.gen(function* () {
          const result = yield* settled(registry, call({ command: overflowCommand(40_000) }))
          expect(text(result.outcome)).toStartWith("output-start")
          expect(result.persisted).toMatchObject({ parts: 1, size: overflowBytes(40_000) })
          const saved = yield* Effect.promise(() => fs.readFile(result.saved ?? "", "utf8"))
          expect(saved).toStartWith("output-start")
          expect(saved).toEndWith("output-end")
          // A copy, not a link: the shell's own file is on the other volume.
          expect((yield* Effect.promise(() => fs.stat(result.saved ?? ""))).nlink).toBe(1)
        }),
      ).pipe(
        Effect.provide(
          AppNodeBuilder.build(nodes, [
            SessionExecution.node.replace(executionNode),
            Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
            Global.node.replace(linkedShellGlobal(otherVolume)),
            offlineModels,
            PluginSupervisor.node.replace(shellPluginSupervisor),
          ]),
        ),
      ),
    { timeout: CORE_STALL_LIMIT },
  )

// FU-M3-152, class 12: a moved command is watched. Fails on the base, which has no `Shell.nodeWith` (and no watchdog).
// The harness is built inside the test, with a background limit of 256 KiB checked every 50 ms.
it.live(
  "kills a moved command whose output passes the limit",
  () =>
    inFolder(undefined, (registry) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const delivered = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
          Stream.filter((event) => event.data.sessionID === sessionID && event.data.item.type === "synthetic"),
          Stream.map((event) => (event.data.item.payload as { text: string }).text),
          Stream.filter((text) => !text.includes('state="waiting"')),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* executeTool(registry, call({ command: floodCommand, run_in_background: true }))
        const notice = Array.from(yield* Fiber.join(delivered).pipe(Effect.timeout(Duration.seconds(30))))[0] ?? ""
        expect(notice).toContain("to its output file, so Orbit ended it.")
      }),
    ).pipe(
      Effect.provide(
        AppNodeBuilder.build(nodes, [
          ...replacements,
          PluginSupervisor.node.replace(shellPluginSupervisor),
          Shell.node.replace(Shell.nodeWith({ backgroundLimit: 256 * 1024, watchInterval: Duration.millis(50) })),
        ]),
      ),
    ),
  { timeout: CORE_STALL_LIMIT },
)
