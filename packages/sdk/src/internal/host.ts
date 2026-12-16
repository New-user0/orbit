export * as EmbeddedHost from "./host"

import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { Location } from "@orbit/core/location"
import { Session } from "@orbit/core/session"
import { Workspace } from "@orbit/core/workspace"
import { WorkspaceDriver } from "@orbit/core/workspace/driver"
import { createEmbeddedRoutes } from "@orbit/server/routes"
import type { ServerOptions } from "@orbit/server/options"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { Context, Effect, Layer, ManagedRuntime, Scope } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/unstable/http"
import { context, layer, type LogOptions } from "../logging"
import { OwnedFetch } from "./fetch"
import { SdkInstances } from "./instances"

export interface CreateOptions<R = never> extends Omit<ServerOptions, "hostname" | "port" | "password"> {
  readonly log?: LogOptions
  readonly workspaceProviders?: Readonly<Record<string, WorkspaceDriver.Interface>>
  readonly instances?: SdkInstances.Options<R>
}

/** Host hooks for embedding orbit on a non-default runtime profile. */
export interface EmbedOptions {
  readonly overrides?: LayerNode.Replacements
}

export const create = Effect.fn("EmbeddedHost.create")(function* <R = never>(
  options: CreateOptions<R> = {},
  embed: EmbedOptions = {},
) {
  // The host runs in the process of whoever embeds it and starts programs by name in the folders it is pointed at.
  ProgramLookup.install()
  const { log, workspaceProviders, instances, ...server } = options
  const selector = instances ? SdkInstances.provide(instances, yield* Effect.context<R>()) : undefined
  const runtime = ManagedRuntime.make(
    createEmbeddedRoutes(
      {
        ...server,
        app: { ...server.app, name: server.app?.name ?? "sdk" },
        database: { path: ":memory:", ...server.database },
      },
      workspaceProviders
        ? [...(embed.overrides ?? []), WorkspaceDriver.node.replace(WorkspaceDriver.registryNode(workspaceProviders))]
        : embed.overrides,
      selector ? (replacements) => SdkInstances.node(selector, replacements) : undefined,
    ).pipe(Layer.provide(HttpServer.layerServices), Layer.provideMerge(layer(log))),
  )

  return yield* Effect.gen(function* () {
    const services = yield* runtime.contextEffect
    const restart = Context.get(services, SessionRestart.Service)
    // The undo of the runs a stopped host left armed comes before the host is returned, so no prompt runs in their
    // mode. The sweep is a no-op when nothing is suspended. ManagedRuntime owns the
    // fiber so the resume never delays startup but still stops with the host.
    yield* restart.revertRuns
    runtime.runFork(restart.resumeSuspendedSessions)
    const handler = HttpEffect.toWebHandlerWith<never, HttpServerRequest.HttpServerRequest | Scope.Scope>(
      context(services),
    )(Context.get(services, HttpRouter.HttpRouter).asHttpEffect())
    const transport = OwnedFetch.make(handler, runtime.dispose)
    // Core's own operations, past every route. Core `Session` refuses a folder that is not trusted for each one that
    // starts work, reads the folder or asks a model (trust-first, class 12). `notice`, which records the outcome of work
    // core already ran and asks no trust, is core's own and is not handed out.
    const { notice: _, ...sessions } = Context.get(services, Session.Service)
    const fs = Context.get(services, FSUtil.Service)
    // A create also checks what the `session.create` route checks before core does: the folder named is absolute and
    // one the disk takes, as this process's own folder is no base for it (class 3).
    const create = Effect.fn("EmbeddedHost.sessions.create")(function* (
      input: Parameters<Session.Interface["create"]>[0],
    ) {
      if (input.parentID === undefined)
        yield* Location.directory(input.location.directory).pipe(Effect.provideService(FSUtil.Service, fs))
      return yield* sessions.create(input)
    })

    return {
      runtime,
      fetch: transport.fetch,
      plugins: Context.get(services, SdkPlugins.Service),
      sessions: { ...sessions, create },
      workspace: Context.get(services, Workspace.Service),
      close: transport.close,
    }
  }).pipe(Effect.onError(() => runtime.disposeEffect))
})

export type Interface = Effect.Success<ReturnType<typeof create>>
