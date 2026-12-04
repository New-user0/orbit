import { Effect, FileSystem, Scope } from "effect"
import { Command } from "effect/unstable/cli"
import { Commands, PrintLogs } from "../commands/commands"
import { Env } from "../env"
import { Spec } from "./spec"
import { Global } from "@orbit/util/global"
import { Network } from "@orbit/util/network"
import { Config } from "../config"
import { Npm } from "@orbit/util/npm"

export type Input<Value> =
  Value extends Spec.Node<infer _Name, infer Command, infer _Commands>
    ? Input<Command>
    : Value extends Command.Command<infer _Name, infer Input, infer _Context, infer _Error, infer _Requirements>
      ? Input
      : never

type RuntimeHandler = (
  input: unknown,
) => Effect.Effect<
  void,
  unknown,
  FileSystem.FileSystem | Global.Service | Npm.Service | Config.Service | Scope.Scope
>
type Loader<Node extends Spec.Any> = () => Promise<{
  default: (
    input: Input<Node>,
  ) => Effect.Effect<
    void,
    any,
    FileSystem.FileSystem | Global.Service | Npm.Service | Config.Service | Scope.Scope
  >
}>
type ProvidedCommand = Command.Command<
  string,
  unknown,
  unknown,
  unknown,
  FileSystem.FileSystem | Global.Service | Npm.Service | Config.Service | Scope.Scope
>

export type Handlers<Node extends Spec.Any> = keyof Node["commands"] extends never
  ? Loader<Node>
  : { readonly $?: Loader<Node> } & { readonly [Key in keyof Node["commands"]]: Handlers<Node["commands"][Key]> }

interface LazyHandler {
  readonly spec: Command.Command.Any
  readonly load: () => Promise<{ default: RuntimeHandler }>
}

type RuntimeHandlers =
  | (() => Promise<{ default: RuntimeHandler }>)
  | {
      readonly $?: () => Promise<{ default: RuntimeHandler }>
      readonly [key: string]: RuntimeHandlers | (() => Promise<{ default: RuntimeHandler }>) | undefined
    }

export function handler<const Node extends Spec.Any, Error, Requirements>(
  _node: Node,
  run: (input: Input<Node>) => Effect.Effect<void, Error, Requirements>,
) {
  return run
}

export function handlers<const Root extends Spec.Any>(root: Root, handlers: Handlers<Root>) {
  const result: LazyHandler[] = []

  function add(node: Spec.Any, value: RuntimeHandlers) {
    if (typeof value === "function") {
      result.push({ spec: node.spec, load: value as () => Promise<{ default: RuntimeHandler }> })
      for (const alias of node.aliases) result.push({ spec: alias.spec, load: value as () => Promise<{ default: RuntimeHandler }> })
      return
    }
    if (value.$) {
      result.push({ spec: node.spec, load: value.$ as () => Promise<{ default: RuntimeHandler }> })
      for (const alias of node.aliases) result.push({ spec: alias.spec, load: value.$ as () => Promise<{ default: RuntimeHandler }> })
    }
    for (const [name, child] of Object.entries(node.commands)) add(child, value[name] as RuntimeHandlers)
  }

  add(root, handlers as RuntimeHandlers)
  return result
}

export function run(
  commands: Spec.Any,
  handlers: ReadonlyArray<LazyHandler>,
  options: { readonly version: string },
  args: ReadonlyArray<string>,
) {
  // Class 8: an argument can be a message or the text of a command, and ORBIT_LOG_LEVEL defaults to INFO, whose lines
  // also reach a configured OTLP endpoint, so orb's own arguments are logged here, at Debug. The start and failure lines
  // in index.ts carry no `args` field; the failure line's cause is the error, which can name a folder or file passed.
  return Effect.logDebug("cli arguments", { args }).pipe(
    Effect.andThen(
      Command.runWith(provide(commands, handlers).pipe(Command.withGlobalFlags([PrintLogs])), options)(args),
    ),
  ) as Effect.Effect<void, unknown, Command.Environment>
}

function provide(node: Spec.Any, handlers: ReadonlyArray<LazyHandler>): ProvidedCommand {
  const handler = handlers.find((handler) => handler.spec === node.spec)
  const spec = handler
    ? node.spec.pipe(
        Command.withHandler((input) =>
          Effect.gen(function* () {
            if (yield* PrintLogs) process.env.ORBIT_PRINT_LOGS = "1"
            // Before the command reads a variable that names a file, a folder or a program, connects, or starts a
            // process that inherits one (class 3, class 10). See Env.located.
            const unlocated = Env.locate(process.env, process.cwd(), node.spec === Commands.commands.serve.spec)
            yield* Effect.forEach(
              unlocated,
              (item) => Effect.logWarning(`ignoring ${item.name}: not an absolute path`, { value: item.value }),
              { discard: true },
            )
            // Custom CA bundles and client certificates apply to every request the command makes.
            Network.install()
            const module = yield* Effect.promise(handler.load)
            return yield* module.default(input)
          }),
        ),
      )
    : node.spec
  if (!Object.keys(node.commands).length) return spec as ProvidedCommand
  const children = Object.values(node.commands)
  return spec.pipe(
    Command.withSubcommands([
      ...children.map((child) => provide(child, handlers)),
      ...children.flatMap((child) => child.aliases.map((alias) => provide(alias, handlers))),
    ]),
  ) as ProvidedCommand
}

export * as Runtime from "./runtime"
