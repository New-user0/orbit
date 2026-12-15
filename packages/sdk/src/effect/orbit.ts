export * as Orbit from "./orbit"

import { Orbit, type OrbitClient } from "@orbit/client/effect"
import type { Session } from "@orbit/core/session"
import { InvalidRequestError, SessionNotFoundError, UntrustedFolderError } from "@orbit/protocol/errors"
import { moveFailures } from "@orbit/server/handlers/session-error"
import type { Workspace } from "@orbit/core/workspace"
import { Context, Effect, Layer } from "effect"
import type { Config, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/unstable/http"
import { EmbeddedHost } from "../internal/host"
import type { SdkInstances } from "../internal/instances"

export type { LogEntry, LogLevel, LogOptions, LogWriter } from "../logging"

export type CreateOptions<R = never> = EmbeddedHost.CreateOptions<R>
export type EmbedOptions = EmbeddedHost.EmbedOptions
export type InstanceOptions<R = never> = SdkInstances.Options<R>
export type InstanceConfiguration = SdkInstances.Configuration

export type Interface = Omit<OrbitClient, "plugin" | "workspace"> & {
  readonly sessions: Omit<OrbitClient["session"], "create" | "get" | "move"> & {
    readonly create: EmbeddedHost.Interface["sessions"]["create"]
    // The protocol's error, as the HTTP client gives it: an unknown session reads the same through either transport.
    readonly get: (input: { readonly sessionID: Session.ID }) => Effect.Effect<Session.Info, SessionNotFoundError>
    // The `session.move` route's errors, as the HTTP client gives them.
    readonly move: (
      input: Parameters<Session.Interface["move"]>[0],
    ) => Effect.Effect<void, SessionNotFoundError | InvalidRequestError | UntrustedFolderError>
  }
  readonly events: OrbitClient["event"]
  readonly workspace: {
    readonly create: Workspace.Interface["create"]
    readonly provision: (options: {
      readonly workspaceID: Workspace.ID
    }) => ReturnType<Workspace.Interface["provision"]>
    readonly destroy: (options: { readonly workspaceID: Workspace.ID }) => ReturnType<Workspace.Interface["destroy"]>
  }
  readonly plugin: EmbeddedHost.Interface["plugins"]["register"] & OrbitClient["plugin"]
}

export const create: <R = never>(
  options?: CreateOptions<R>,
  embed?: EmbedOptions,
) => Effect.Effect<Interface, Config.ConfigError | Error, Scope.Scope | R> = Effect.fn("Orbit.create")(function* <
  R = never,
>(options: CreateOptions<R> = {}, embed: EmbedOptions = {}) {
  const host = yield* Effect.acquireRelease(EmbeddedHost.create(options, embed), (host) => Effect.promise(host.close))
  const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
  const client = yield* Orbit.make({ baseUrl: "http://orbit.local" }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      // FetchHttpClient reads Fetch at request time; callers must not replace this host's in-process transport.
      HttpClient.transformResponse(httpClient, Effect.provideService(FetchHttpClient.Fetch, host.fetch)),
    ),
  )

  return {
    ...client,
    sessions: {
      ...client.session,
      create: host.sessions.create,
      get: (input: { readonly sessionID: Session.ID }) =>
        host.sessions.get(input.sessionID).pipe(
          Effect.catchTag("Session.NotFoundError", (error) =>
            Effect.fail(new SessionNotFoundError({ sessionID: error.sessionID, message: `Session not found: ${error.sessionID}` })),
          ),
        ),
      // Mapped by the function the `session.move` route maps with, so the two transports cannot drift apart.
      move: (input: Parameters<Session.Interface["move"]>[0]) => moveFailures(host.sessions.move(input)),
    },
    events: client.event,
    workspace: {
      create: host.workspace.create,
      provision: ({ workspaceID }: { readonly workspaceID: Workspace.ID }) => host.workspace.provision(workspaceID),
      destroy: ({ workspaceID }: { readonly workspaceID: Workspace.ID }) => host.workspace.destroy(workspaceID),
    },
    plugin: Object.assign(host.plugins.register, client.plugin),
  }
})

export class Service extends Context.Service<Service, Interface>()("@orbit/sdk/Orbit") {}

export const layer = <R = never>(
  options: CreateOptions<R> = {},
): Layer.Layer<Service, Config.ConfigError | Error, Exclude<R, Scope.Scope>> => Layer.effect(Service, create(options))
