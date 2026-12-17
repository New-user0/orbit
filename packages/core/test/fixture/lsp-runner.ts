import path from "path"
import { Document, Info } from "@orbit/schema/config"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Environment } from "@orbit/core/environment/index"
import { FileAccess } from "@orbit/core/file-access"
import { FileLedger } from "@orbit/core/file-ledger"
import { FileMutation } from "@orbit/core/file-mutation"
import { Formatter } from "@orbit/core/formatter"
import { Location } from "@orbit/core/location"
import { LspDiagnostics } from "@orbit/core/lsp/collector"
import { Lsp } from "@orbit/core/lsp/index"
import { LspPlugin } from "@orbit/core/lsp/plugin"
import { LspTool } from "@orbit/core/tool/plugin/lsp"
import { Permission } from "@orbit/core/permission"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { AbsolutePath } from "@orbit/core/schema"
import { SessionStore } from "@orbit/core/session/store"
import { Tool } from "@orbit/core/tool"
import { WriteTool } from "@orbit/core/tool/plugin/write"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Context, Effect, Layer, Schema } from "effect"
import { allowAllPermission } from "../lib/permission"
import { registerToolPlugin } from "../lib/tool"
import { tempGlobalLayer } from "./global"
import { location } from "./location"
import { tmpdirScoped } from "./tmpdir"

const server = path.join(import.meta.dir, "..", "fixtures", "lsp", "fake-server.ts")

type After = PluginHooks.Domains["tool"]["execute.after"]
type Side = {
  readonly lsp: Lsp.Interface
  readonly collector: LspDiagnostics.Interface
  readonly trust: WorkspaceTrust.Interface
  /** The fake server appends each document it is told to open. */
  readonly marker: string
  /** The fake server writes its process id here when it starts. */
  readonly pid: string
}

/**
 * The collector the runner's production reminder node reads (`makeLayer(true, collector.service)` in `lib/runner`). The
 * runner layer is built once per file, before a scenario builds its language server, so each scenario points it at the
 * real collector it built with `attach`.
 */
export const forwardingCollector = () => {
  const live = { current: undefined as LspDiagnostics.Interface | undefined }
  const target = () => {
    if (live.current === undefined) throw new Error("no collector attached to the runner")
    return live.current
  }
  const service: LspDiagnostics.Interface = {
    touch: (sessionID, files, delivered) => Effect.suspend(() => target().touch(sessionID, files, delivered)),
    drain: (sessionID) => Effect.suspend(() => target().drain(sessionID)),
    size: (sessionID) => Effect.suspend(() => target().size(sessionID)),
  }
  return { live, service }
}

/**
 * The language-server side of a runner scenario, over `directory` as the Location spells it: a real Lsp running the fake
 * server, the real collector, the real Write tool on the runner's own registry and the real LSP producer on the runner's
 * own hooks. `before` hooks are registered ahead of the producer, as a user plugin's are; `after` ones behind it, so a
 * test can act at the moment between a touch and the next step's drain. Nothing is trusted until `grants` says so.
 */
export const attach = Effect.fnUntraced(function* (input: {
  readonly collector: ReturnType<typeof forwardingCollector>
  readonly directory: string
  readonly flags?: ReadonlyArray<string>
  readonly grants?: ReadonlyArray<string>
  /** Registers the LSP tool on the runner's registry too. */
  readonly lspTool?: boolean
  readonly before?: (event: After) => Effect.Effect<void>
  readonly after?: (event: After, side: Side) => Effect.Effect<void>
}) {
  const registry = yield* Tool.Service
  const hooks = yield* PluginHooks.Service
  const bus = yield* Bus.Service
  const store = yield* SessionStore.Service
  const scratch = (yield* tmpdirScoped()).path
  const marker = path.join(scratch, "opened.txt")
  const pid = path.join(scratch, "pid.txt")
  yield* Effect.promise(() => Bun.write(marker, ""))
  const config = Config.testLayer([
    new Document({
      type: "document",
      info: Schema.decodeUnknownSync(Info)({
        lsp: {
          fake: {
            command: [process.execPath, server, `--marker=${marker}`, `--pid=${pid}`, ...(input.flags ?? [])],
            extensions: [".fake"],
          },
        },
      }),
    }),
  ])
  // Built with a memo map of its own: the scenario's map already holds nodes such as FileAccess built on the runner's
  // Location ("/project"), which a node built here must never reuse.
  const memo = yield* Layer.makeMemoMap
  const context = yield* Layer.buildWithMemoMap(
    AppNodeBuilder.build(
      LayerNode.group([
        Lsp.node,
        LspDiagnostics.node,
        WorkspaceTrust.node,
        FileAccess.node,
        FileLedger.node,
        FileMutation.node,
        Environment.node,
        Formatter.node,
        Permission.node,
        Location.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Bus.node.replace(Layer.succeed(Bus.Service, bus)),
        SessionStore.node.replace(Layer.succeed(SessionStore.Service, store)),
        Config.node.replace(config),
        Permission.node.replace(allowAllPermission),
        Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make(input.directory) })),
          ),
        ),
      ],
    ),
    memo,
    yield* Effect.scope,
  )
  const side: Side = {
    lsp: Context.get(context, Lsp.Service),
    collector: Context.get(context, LspDiagnostics.Service),
    trust: Context.get(context, WorkspaceTrust.Service),
    marker,
    pid,
  }
  input.collector.live.current = side.collector
  yield* Effect.forEach(input.grants ?? [], (folder) => side.trust.grant(folder, { persist: false, via: "test" }), {
    discard: true,
  })
  if (input.before) yield* hooks.register("tool", "execute.after", input.before)
  yield* registerToolPlugin(WriteTool.Plugin).pipe(
    Effect.provideService(Tool.Service, registry),
    Effect.provide(context),
  )
  if (input.lspTool)
    yield* registerToolPlugin(LspTool.Plugin).pipe(
      Effect.provideService(Tool.Service, registry),
      Effect.provide(context),
    )
  yield* registerToolPlugin(LspPlugin.Plugin, {}, (name, callback) => hooks.register("tool", name, callback)).pipe(
    Effect.provideService(Tool.Service, registry),
    Effect.provide(context),
  )
  const after = input.after
  if (after) yield* hooks.register("tool", "execute.after", (event) => after(event, side))
  return side
})
