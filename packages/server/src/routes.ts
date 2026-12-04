import { Database } from "@orbit/core/database/database"
import { V1Migration } from "@orbit/core/database/v1-migration"
import { App } from "@orbit/core/app"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Node } from "@orbit/util/effect/app-node"
import { httpClient } from "@orbit/util/effect/app-node-platform"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { EventLogger } from "@orbit/core/event-logger"
import { FileSystemSearch } from "@orbit/core/filesystem/search"
import { Credential } from "@orbit/core/credential"
import { Config } from "@orbit/core/config"
import { PermissionMode } from "@orbit/core/permission/mode"
import { PermissionSaved } from "@orbit/core/permission/saved"
import { PtyTicket } from "@orbit/core/pty/ticket"
import { PersistentPty } from "@orbit/core/persistent-pty"
import { Project } from "@orbit/core/project"
import { Worktree } from "@orbit/core/worktree"
import { Session } from "@orbit/core/session"
import { Instance } from "@orbit/core/instance/service"
import { SessionRecap } from "@orbit/core/session/recap"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { SessionAssist } from "@orbit/core/session/assist"
import { ShellSelect } from "@orbit/core/shell/select"
import { Job } from "@orbit/core/job"
import { Mcp } from "@orbit/core/mcp/index"
import { Global } from "@orbit/util/global"
import { FSUtil } from "@orbit/util/fs-util"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { LocationActivity } from "@orbit/core/location-activity"
import { ModelsDev } from "@orbit/core/models-dev"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionRetention } from "@orbit/core/session/retention"
import { PluginUpdate } from "@orbit/core/plugin/update"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { WellKnown } from "@orbit/core/wellknown"
import { Workspace } from "@orbit/core/workspace"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { HttpRouter } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Context, Effect, Layer, Option } from "effect"
import { Api } from "./api"
import { ServerAuth } from "./auth"
import { CorsConfig } from "./cors"
import { handlers } from "./handlers"
import { authorizationLayer } from "./middleware/authorization"
import { schemaErrorLayer } from "./middleware/schema-error"
import { PtyEnvironment } from "./pty-environment"
import { ServerPairing } from "./pairing"
import { layer } from "./location"
import { formLocationLayer } from "./middleware/form-location"
import { sessionLocationLayer } from "./middleware/session-location"
import { ServerInfo } from "./server-info"
import type { ServerOptions } from "./options"

const applicationServiceNodes = [
  Global.node,
  // The effective-settings handler reports what the managed policy leaves open.
  ManagedPolicy.node,
  // The same reading of the server's own process that session creation's root guard uses, so the effective-settings
  // handler reports bypass as creation decides it.
  PermissionMode.probeNode,
  Database.node,
  Bus.node,
  EventLogger.node,
  httpClient,
  Job.node,
  Project.node,
  Worktree.node,
  Session.node,
  Instance.node,
  SessionTransfer.node,
  SessionRecap.node,
  SessionAssist.node,
  SdkPlugins.node,
  PluginUpdate.node,
  PermissionSaved.node,
  PtyTicket.node,
  PersistentPty.node,
  Credential.node,
  WellKnown.node,
  PtyEnvironment.node,
  ServerPairing.node,
  LocationServiceMap.node,
  LocationActivity.node,
  SessionRestart.node,
  SessionRetention.node,
  Workspace.node,
  // Listing grants needs no location, so the handler reads the store the locations share.
  WorkspaceTrust.node,
  // Every door that names a Location asks the disk whether it takes the name before a Location is built for it.
  FSUtil.node,
] as const
const applicationServices = LayerNode.group(applicationServiceNodes)

export function createRoutes(
  options: ServerOptions = {},
  serviceURLs: () => ReadonlyArray<string> = () => [],
  overrides: LayerNode.Replacements = [],
) {
  return makeRoutes(
    options.password
      ? ServerAuth.Config.configLayer({ password: Option.some(options.password) })
      : ServerAuth.Config.layer,
    options,
    serviceURLs,
    overrides,
  )
}

type InstanceNode = (
  replacements: () => LayerNode.Replacements,
) => LayerNode.Provider<Instance.Service, never, typeof Node.tags.values.global>

export function createEmbeddedRoutes(
  options: ServerOptions = {},
  overrides: LayerNode.Replacements = [],
  instances?: InstanceNode,
) {
  return makeRoutes(ServerAuth.Config.configLayer({ password: Option.none() }), options, () => [], overrides, instances)
}

function makeRoutes<AuthError, AuthServices>(
  auth: Layer.Layer<ServerAuth.Config, AuthError, AuthServices>,
  options: ServerOptions,
  serviceURLs: () => ReadonlyArray<string>,
  // Runtime-profile replacements (e.g. workerd) applied after the standard set, so later entries win.
  overrides: LayerNode.Replacements,
  instances?: InstanceNode,
) {
  const standard: LayerNode.Replacements = [
    Database.node.replace(Database.configured(options.database)),
    PersistentPty.node.replace(PersistentPty.configured(options.pty)),
    Bus.node.replace(Bus.configured({ persist: options.events?.persist })),
    App.node.replace(App.configured(options.app)),
    ModelsDev.node.replace(ModelsDev.configured(options.models)),
    Watcher.node.replace(Watcher.configured({ enabled: options.fs?.filewatcher })),
    FileSystemSearch.node.replace(FileSystemSearch.configured({ fff: options.fs?.fff })),
    Global.node.replace(Global.layerWith(options.config?.directory ? { config: options.config.directory } : {})),
    Config.node.replace(
      Config.configured({
        project: options.config?.project,
        file: options.config?.file,
        content: options.config?.content,
      }),
    ),
    ManagedSettings.node.replace(ManagedSettings.configured({ directory: options.managed?.directory })),
    // A host that does not ask for implicit trust trusts nothing on its own, whatever its environment holds.
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: options.trust?.implicit ?? false })),
    InstructionDiscovery.node.replace(InstructionDiscovery.configured({ project: options.config?.project })),
    ShellSelect.node.replace(ShellSelect.configured({ gitbash: options.windows?.gitbash })),
    Mcp.node.replace(
      Mcp.configured({
        clientInfo: {
          name: options.app?.name ?? "orbit",
          version: options.app?.version ?? "unknown",
        },
      }),
    ),
  ]
  const build = (overrides: LayerNode.Replacements) => {
    const replacements: LayerNode.Replacements = [
      ...standard,
      // Private instances resolve this list lazily so they inherit the complete host graph, including the selector.
      ...(instances ? [Instance.node.replace(instances(() => replacements))] : []),
      ...overrides,
    ]
    return AppNodeBuilder.build(applicationServices, replacements)
  }
  const serviceLayer = options.simulation
    ? Layer.unwrap(
        Effect.gen(function* () {
          const { simulationReplacements } = yield* Effect.promise(() => import("@orbit/simulation/backend"))
          const simulation = yield* simulationReplacements({ version: App.make(options.app).version })
          return build([...overrides, ...simulation])
        }),
      )
    : build(overrides)
  return serviceLayer.pipe(
    Layer.flatMap((context) => {
      const services = Layer.succeedContext(context)
      const requestServices = Layer.merge(
        Layer.succeedContext(
          Context.pick(
            Database.Service,
            Credential.Service,
            ManagedPolicy.Service,
            PermissionSaved.Service,
            PluginUpdate.Service,
            Project.Service,
            WellKnown.Service,
          )(context),
        ),
        ServerInfo.layer(serviceURLs, Context.get(context, Global.Service).tmp, options.app),
      )
      const api = HttpApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(handlers.pipe(Layer.provide(services), Layer.provide(Layer.succeed(CorsConfig, options)))),
        Layer.provide(formLocationLayer),
        Layer.provide(sessionLocationLayer),
        Layer.provide(layer),
        Layer.provide(authorizationLayer),
        Layer.provide(schemaErrorLayer),
        Layer.provide(auth),
        HttpRouter.provideRequest(requestServices),
        Layer.provideMerge(services),
        Layer.provideMerge(HttpRouter.layer),
      )
      return Layer.merge(api, V1Migration.layer.pipe(Layer.provide(services)))
    }),
  )
}
