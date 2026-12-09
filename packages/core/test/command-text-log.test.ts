import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Cause, Effect, Layer, Logger, References, Stream, type LogLevel } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Command } from "@orbit/core/command"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Formatter } from "@orbit/core/formatter"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { Pty } from "@orbit/core/pty"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { Shell } from "@orbit/core/shell"
import { ShellSandbox } from "@orbit/core/shell/sandbox"
import { ShellSelect } from "@orbit/core/shell/select"
import { SessionMessage } from "@orbit/schema/session-message"
import { Tool } from "@orbit/schema/tool"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Logging } from "@orbit/util/observability/logging"
import { AppProcess } from "@orbit/util/process"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

// Class 8: the arguments of a program Orbit starts, and the text of a command from config, can be a command that was
// declined or never runs, and ORBIT_LOG_LEVEL defaults to INFO, whose lines also reach a configured OTLP endpoint. Each
// row starts a program or a configured command with a marker in its arguments and writes the log through the real file
// logger. At Info no line holds the marker, and the line the row is about is there; at Debug the marker is there, which
// shows that it was in reach. The rows of the process layer also look through every string of the error or result value
// (its fields, message, stack and causes), so a caller that logs it in any shape cannot log the arguments.

// A program that is there but cannot start: text in a file that Windows takes for a program (.exe), and a file with no
// execute bit elsewhere. A missing program would not do on Windows, where cross-spawn hands a name it cannot find to
// cmd.exe, which starts and exits 1.
const unrunnable = (directory: string, name: string) =>
  Effect.promise(async () => {
    const file = path.join(directory, process.platform === "win32" ? `${name}.exe` : name)
    await fs.writeFile(file, "not a program", { mode: 0o644 })
    return file
  })

// Hooks and command spans start in the shell a row sets here, which cannot start.
const shell = { path: "" }
const withUnrunnableShell = <A, E, R>(directory: string, body: Effect.Effect<A, E, R>) =>
  unrunnable(directory, "bash").pipe(
    Effect.andThen((program) => Effect.sync(() => (shell.path = program))),
    Effect.andThen(body),
  )

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    ShellSelect.node.replace(
      Layer.succeed(
        ShellSelect.Service,
        ShellSelect.Service.of({
          resolve: () => Effect.sync(() => shell.path),
          list: () => Effect.succeed([]),
          transform: () => Effect.die("unused shell.transform"),
          reload: () => Effect.die("unused shell.reload"),
        }),
      ),
    ),
    offlineModels,
  ]),
)

const processes = LayerNode.compile(AppProcess.node)

/** Writes what the effect logs through the row's real file logger, at the row's level. */
type Capture = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

type Row = {
  readonly name: string
  /** The message of the line the row is about, which must be logged at Info, */
  readonly line: string
  /** and what that line says about the program instead of its arguments. */
  readonly shows: string
  /** Whether a line at Debug holds the marker; a row whose control is a race runs at Info only. */
  readonly debug: boolean | undefined
  /** False for a row refused before any program starts, which keeps the default limit; the others wait for a start. */
  readonly starts?: false
  /** Starts the program or command; what it returns (an error or a result) is searched for the marker. */
  readonly run: (
    marker: string,
    directory: string,
    capture: Capture,
  ) => Effect.Effect<unknown, unknown, LocationServiceMap.Service>
}

// A caller of the process layer that logs the error in each shape a log line takes: as a field, as its message, and as
// the cause of the line.
const logEveryShape = (error: unknown) =>
  Effect.logError("caller saw an error", { error }).pipe(
    Effect.andThen(Effect.logError("caller saw an error", { error: error instanceof Error ? error.message : error })),
    Effect.andThen(Effect.logError("caller saw an error", Cause.fail(error))),
    Effect.as(error),
  )

const processRow = (
  name: string,
  debug: boolean | undefined,
  shows: string,
  run: (marker: string, directory: string) => Effect.Effect<unknown, unknown, AppProcess.Service>,
): Row => ({
  name,
  line: "caller saw an error",
  shows,
  debug,
  run: (marker, directory, capture) =>
    capture(run(marker, directory).pipe(Effect.flatMap(logEveryShape))).pipe(Effect.provide(processes)),
})

// The config is written before the location starts, which reads it. The location's services are provided over the
// caller's context, so the logger goes inside them, around the body.
const inLocation = <A, E, R>(directory: string, config: unknown, capture: Capture, body: Effect.Effect<A, E, R>) =>
  Effect.promise(() => fs.writeFile(path.join(directory, "orbit.json"), JSON.stringify(config))).pipe(
    Effect.andThen(
      Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        return yield* capture(body)
      }).pipe(
        Effect.scoped,
        Effect.provide(LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      ),
    ),
  )

// A shell command the shell service refuses or cannot start; a caller logs the error in every shape.
const shellRow = (
  name: string,
  config: unknown,
  host: Partial<typeof ShellSandbox.host> | undefined,
  program: (directory: string) => Effect.Effect<string>,
): Row => ({
  name,
  line: "caller saw an error",
  // The shell, with -c and the command.
  shows: "(2 arguments)",
  // The shell starts in a fiber of the location's own, so even a start that is logged is not in this row's log.
  debug: false,
  run: (marker, directory, capture) =>
    program(directory).pipe(
      Effect.flatMap((shellPath) =>
        inLocation(
          directory,
          config,
          capture,
          Effect.gen(function* () {
            const shells = yield* Shell.Service
            return yield* logEveryShape(
              yield* Effect.flip(shells.create({ command: `echo ${marker}`, shell: shellPath })),
            )
          }),
        ),
      ),
      withSandboxHost(host),
    ),
})

const wsl1 = { platform: "linux", release: "4.4.0-19041-Microsoft", env: {}, interop: false } as const

// Stands in for another machine, as the shell tool's own sandbox tests do, and puts the real one back.
const withSandboxHost =
  (host: Partial<typeof ShellSandbox.host> | undefined) =>
  <A, E, R>(body: Effect.Effect<A, E, R>) => {
    if (host === undefined) return body
    const previous = { host: { ...ShellSandbox.host }, tool: ShellSandbox.TOOL.linux }
    return Effect.sync(() => {
      Object.assign(ShellSandbox.host, host)
      ShellSandbox.TOOL.linux = "orbit-command-text-missing-sandbox-tool"
    }).pipe(
      Effect.andThen(body),
      Effect.ensuring(
        Effect.sync(() => {
          Object.assign(ShellSandbox.host, previous.host)
          ShellSandbox.TOOL.linux = previous.tool
        }),
      ),
    )
  }

const formatOne = (directory: string, name: string, formatted: boolean) =>
  Effect.gen(function* () {
    const formatter = yield* Formatter.Service
    const file = path.join(directory, name)
    yield* Effect.promise(() => fs.writeFile(file, "x"))
    expect(yield* formatter.file(file)).toBe(formatted)
  })

const rows: ReadonlyArray<Row> = [
  processRow("spawner: a program that does not start", true, "(1 argument)", (marker, directory) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      const program = yield* unrunnable(directory, "program")
      return yield* Effect.flip(Effect.scoped(processes.spawn(ChildProcess.make(program, [marker]))))
    }),
  ),
  processRow("AppProcess.run: a program that does not start", true, "(1 argument)", (marker, directory) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      const program = yield* unrunnable(directory, "program")
      return yield* Effect.flip(processes.run(ChildProcess.make(program, [marker])))
    }),
  ),
  processRow("AppProcess.run: a program that times out", true, "(3 arguments): Timed out", (marker) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      return yield* Effect.flip(
        processes.run(ChildProcess.make(process.execPath, ["-e", "setTimeout(() => {}, 30000)", marker]), {
          timeout: "2 seconds",
        }),
      )
    }),
  ),
  // The abort and the start race, so whether the start logged its arguments at Debug is not certain.
  processRow("AppProcess.run: a run whose signal was aborted", undefined, "(3 arguments)", (marker) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      return yield* Effect.flip(
        processes.run(ChildProcess.make(process.execPath, ["-e", "setTimeout(() => {}, 30000)", marker]), {
          signal: AbortSignal.abort(),
        }),
      )
    }),
  ),
  // Refused before anything starts, so nothing logs the arguments even at Debug.
  {
    ...processRow("AppProcess.run: input for a piped command", false, "(3 arguments) | ", (marker) =>
      Effect.gen(function* () {
        const processes = yield* AppProcess.Service
        return yield* Effect.flip(
          processes.run(
            ChildProcess.make(process.execPath, ["-e", "0", marker]).pipe(
              ChildProcess.pipeTo(ChildProcess.make(process.execPath, ["-e", "0", marker])),
            ),
            { stdin: "input" },
          ),
        )
      }),
    ),
    starts: false,
  },
  processRow("AppProcess.runStream: a program that exits non-zero", true, "(exit 3)", (marker) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      return yield* Effect.flip(
        Stream.runDrain(
          processes.runStream(ChildProcess.make(process.execPath, ["-e", "process.exit(3)", marker]), {
            okExitCodes: [0],
          }),
        ),
      )
    }),
  ),
  processRow("AppProcess.requireSuccess: a result that exited non-zero", true, "(exit 3)", (marker) =>
    Effect.gen(function* () {
      const processes = yield* AppProcess.Service
      const result = yield* processes.run(ChildProcess.make(process.execPath, ["-e", "process.exit(3)", marker]))
      expect(result.exitCode).toBe(3)
      return [result, yield* Effect.flip(AppProcess.requireSuccess(result))]
    }),
  ),
  shellRow("shell: a shell that does not start", {}, undefined, (directory) => unrunnable(directory, "bash")),
  {
    ...shellRow(
      "shell: a sandbox whose tool is missing",
      { sandbox: { enabled: true } },
      { platform: "linux", release: "6.1.0", env: {}, interop: false },
      () => Effect.succeed(process.execPath),
    ),
    starts: false,
  },
  {
    ...shellRow("shell: a sandbox the machine cannot give", { sandbox: { enabled: true } }, wsl1, () =>
      Effect.succeed(process.execPath),
    ),
    starts: false,
  },
  {
    name: "formatter: the line for each file it formats",
    line: "formatting file",
    shows: "argc=4",
    debug: true,
    run: (marker, directory, capture) =>
      inLocation(
        directory,
        { formatter: { logged: { command: [process.execPath, "-e", "0", marker, "$FILE"], extensions: [".logged"] } } },
        capture,
        formatOne(directory, "a.logged", true),
      ),
  },
  {
    name: "formatter: a formatter that exits non-zero",
    line: "formatter exited unsuccessfully",
    shows: "argc=4",
    debug: true,
    run: (marker, directory, capture) =>
      inLocation(
        directory,
        {
          formatter: {
            failing: {
              command: [process.execPath, "-e", "process.exit(3)", marker, "$FILE"],
              extensions: [".failing"],
            },
          },
        },
        capture,
        formatOne(directory, "a.failing", false),
      ),
  },
  {
    name: "formatter: a formatter that does not start",
    line: "failed to format file",
    shows: "argc=2",
    debug: true,
    run: (marker, directory, capture) =>
      unrunnable(directory, "formatter").pipe(
        Effect.flatMap((program) =>
          inLocation(
            directory,
            { formatter: { unrunnable: { command: [program, marker, "$FILE"], extensions: [".unrunnable"] } } },
            capture,
            formatOne(directory, "a.unrunnable", false),
          ),
        ),
      ),
  },
  {
    name: "hooks: a hook that does not start",
    line: "hook failed to run",
    shows: "(2 arguments)",
    debug: true,
    run: (marker, directory, capture) =>
      withUnrunnableShell(
        directory,
        inLocation(
          directory,
          { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `echo ${marker}` }] }] } },
          capture,
          Effect.gen(function* () {
            const hooks = yield* PluginHooks.Service
            yield* hooks.trigger("tool", "execute.before", {
              sessionID: Session.ID.make("ses_command_text_log"),
              agent: Agent.ID.make("build"),
              messageID: SessionMessage.ID.make("msg_command_text_log"),
              id: Tool.CallID.make("call_command_text_log"),
              tool: "Bash",
              input: { command: "ls" },
            })
          }),
        ),
      ),
  },
  {
    // The span fails before it starts, so the command's own Debug line is the only one that can hold it.
    name: "commands: a shell span of a command template that never runs",
    line: "command execution failed",
    shows: "command=probe error=Error",
    debug: true,
    starts: false,
    run: (marker, directory, capture) =>
      withSandboxHost(wsl1)(
        inLocation(
          directory,
          { sandbox: { enabled: true }, commands: { probe: { template: `Status: !\`echo ${marker}\`` } } },
          capture,
          Effect.gen(function* () {
            const command = yield* Command.Service
            // The error names the span for the person who ran the command, so only the log is searched.
            yield* Effect.flip(
              command.execute({
                name: "probe",
                invocation: {
                  sessionID: Session.ID.make("ses_command_text_log"),
                  prompt: { text: "" },
                  delivery: "steer",
                },
              }),
            )
          }),
        ),
      ),
  },
  {
    name: "terminal: the line for each terminal it opens",
    line: "creating session",
    shows: "argc=3",
    debug: true,
    run: (marker, directory, capture) =>
      inLocation(
        directory,
        {},
        capture,
        Effect.gen(function* () {
          const pty = yield* Pty.Service
          const info = yield* pty.create({ command: process.execPath, args: ["-e", "0", marker] })
          yield* pty.remove(info.id).pipe(Effect.ignore)
        }),
      ),
  },
]

describe("command text in the log", () => {
  rows.forEach((row) =>
    (row.debug === undefined ? (["Info"] as const) : (["Info", "Debug"] as const)).forEach((level) =>
      it.live(
        `${row.name}: ${level === "Info" ? "no arguments at INFO" : "the arguments at Debug"}`,
        () =>
          Effect.gen(function* () {
            const directory = (yield* tmpdirScoped()).path
            const marker = `orbit-command-text-${crypto.randomUUID()}`
            const target = path.join(directory, "orbit.log")
            const value = yield* row.run(marker, directory, capture(level, target))
            const lines = (yield* Effect.promise(() => fs.readFile(target, "utf8"))).split("\n")
            expect(lines.some((line) => line.includes(`message="${row.line}"`) && line.includes(row.shows))).toBe(true)
            if (level === "Debug") {
              expect(lines.some((line) => line.includes(marker))).toBe(row.debug === true)
              return
            }
            expect(lines.filter((line) => line.includes(marker))).toEqual([])
            expect(strings(value).filter((text) => text.includes(marker))).toEqual([])
          }),
        row.starts === false ? undefined : CORE_STALL_LIMIT,
      ),
    ),
  )
})

// Only the real file logger, at the given level. Its scope closes with the body, which writes the file out.
function capture(level: LogLevel.LogLevel, target: string): Capture {
  return (body) =>
    body.pipe(
      Effect.provide(
        Logger.layer([Logging.fileLogger(target)], { mergeWithExisting: false }).pipe(
          Layer.provide(NodeFileSystem.layer),
          Layer.orDie,
        ),
      ),
      Effect.provideService(References.MinimumLogLevel, level),
    )
}

// Every string a value holds: its own data properties, enumerable or not, and an error's message, stack and text,
// through its causes.
function strings(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value === "string") return [value]
  if (value === null || typeof value !== "object" || seen.has(value) || ArrayBuffer.isView(value)) return []
  seen.add(value)
  const own = Object.values(Object.getOwnPropertyDescriptors(value)).flatMap((property) =>
    strings(property.value, seen),
  )
  return value instanceof Error ? [...own, value.message, String(value.stack), String(value)] : own
}
