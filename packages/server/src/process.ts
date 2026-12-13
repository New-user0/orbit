export * as ServerProcess from "./process"

import { NodeHttpServer } from "@effect/platform-node"
import { Bus } from "@orbit/core/bus"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { AbsolutePath } from "@orbit/core/schema"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionRetention } from "@orbit/core/session/retention"
import { InstallationEvent } from "@orbit/schema/installation-event"
import { hasPtyConnectTicketURL } from "@orbit/protocol/groups/pty"
import { hasPersistentPtyConnectTicketURL } from "@orbit/protocol/groups/persistent-pty"
import { isPairingConnectURL } from "@orbit/protocol/groups/server"
import { Global } from "@orbit/util/global"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { Cause, Context, Effect, Exit, Latch, Layer, Option, Ref, Schedule, Scope } from "effect"
import { HttpMiddleware, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { createServer } from "node:http"
import { ServerAuth } from "./auth"
import { isAllowedCorsOrigin } from "./cors"
import { authorizedRequest, unauthorizedResponse } from "./middleware/authorization"
import { withoutParentSpan } from "./request-tracing"
import { createRoutes } from "./routes"
import { ServerManaged } from "./managed"
import { ServerInfo } from "./server-info"
import { Status } from "./service-status"
import type { ServerOptions } from "./options"

export interface Lifecycle<E = never, R = never> {
  readonly onListen: (
    address: HttpServer.Address,
    shutdown: Effect.Effect<void>,
  ) => Effect.Effect<Effect.Effect<void>, E, R>
}

type App = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  unknown,
  HttpServerRequest.HttpServerRequest | Scope.Scope
>

export type Transform = (app: App) => App

const errorResponseLogger = HttpMiddleware.make((app) =>
  HttpMiddleware.logger(
    Effect.tap(app, (response) =>
      response.status < 400 ? HttpMiddleware.withLoggerDisabled(Effect.void) : Effect.void,
    ),
  ),
)

export const start = Effect.fn("ServerProcess.start")(function* <E, R>(
  options: ServerOptions,
  lifecycle?: Lifecycle<E, R>,
  transform?: Transform,
) {
  // The server starts programs by name in the folders it is pointed at, whoever started the process. See ProgramLookup.
  ProgramLookup.install()
  if (options.managed?.applyEnv) {
    yield* ServerManaged.applyEnvironment(options.managed.directory)
    // The managed files cannot name the variable, and this keeps the parent's own copy at 1 whatever happened.
    ProgramLookup.install()
  }
  const password = options.password
  if (!password) return yield* Effect.fail(new Error("Missing server password"))
  const hostname = options.hostname ?? "127.0.0.1"
  const port = Option.fromNullishOr(options.port)
  const shutdown = yield* Latch.make()
  const status = yield* Status.make()
  const bound = yield* listen({ hostname, port }, bind)
  const urls = () => {
    const address = bound.server.address()
    if (address === null || typeof address === "string") return []
    const host = address.family === "IPv6" ? `[${address.address}]` : address.address
    return ServerInfo.connectionURLs(`http://${host}:${address.port}`, hostname)
  }
  const application = yield* Ref.make(Option.none<App>())
  const app = dispatch(password, status, application, options.app?.version ?? "unknown", urls, Global.Path.tmp)
  // Request fibers may continue inbound trace context, but must not inherit the server startup parent.
  yield* bound.http
    .serve(
      (transform ? transform(app) : app).pipe(
        HttpMiddleware.compression(),
        HttpMiddleware.cors({ allowedOrigins: (origin) => isAllowedCorsOrigin(origin, options), maxAge: 86_400 }),
      ),
      errorResponseLogger,
    )
    .pipe(Effect.provide(NodeHttpServer.layerHttpServices), withoutParentSpan)
  if (lifecycle)
    yield* lifecycle.onListen(bound.http.address, shutdown.open.pipe(Effect.asVoid)).pipe(
      Effect.flatMap((cleanup) =>
        Effect.addFinalizer(() => Scope.close(bound.scope, Exit.void).pipe(Effect.andThen(cleanup))),
      ),
      Effect.uninterruptible,
    )

  const parentScope = yield* Scope.Scope
  const applicationScope = yield* Scope.fork(parentScope)
  yield* Effect.addFinalizer(() =>
    status.beginStopping.pipe(
      Effect.andThen(Ref.set(application, Option.none())),
      Effect.andThen(Effect.sync(() => bound.server.closeAllConnections())),
    ),
  )

  const boot = Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      createRoutes(
        {
          ...options,
          password,
        },
        urls,
      ).pipe(Layer.provideMerge(NodeHttpServer.layerHttpServices)),
      applicationScope,
    )
    const restart = Context.get(context, SessionRestart.Service)
    if (lifecycle) yield* installRestartContinuity(restart).pipe(Effect.provideService(Scope.Scope, applicationScope))
    // A server without the managed lifecycle never recovers, so it undoes the runs it armed when it stops, before its
    // services close, rather than leave them to the next busy period of another server on the same database.
    if (!lifecycle)
      yield* Effect.addFinalizer(() =>
        restart.revertOwnRuns.pipe(
          Effect.catchCause((cause) => Effect.logError("failed to undo this server's run-scoped modes", { cause })),
        ),
      ).pipe(Effect.provideService(Scope.Scope, applicationScope))
    if (options.retention !== false)
      yield* SessionRetention.schedule(retentionSetting(Context.get(context, LocationServiceMap.Service))).pipe(
        Effect.provideService(SessionRetention.Service, Context.get(context, SessionRetention.Service)),
        Effect.provideService(Scope.Scope, applicationScope),
      )
    yield* Ref.set(application, Option.some(Context.get(context, HttpRouter.HttpRouter).asHttpEffect()))
    yield* status.ready
    const bus = Context.get(context, Bus.Service)
    return {
      address: bound.http.address,
      shutdown: shutdown.await,
      updateAvailable: (version: string) =>
        bus.publish(InstallationEvent.UpdateAvailable, { version }).pipe(Effect.asVoid),
      updated: (version: string) => bus.publish(InstallationEvent.Updated, { version }).pipe(Effect.asVoid),
    }
  }).pipe(
    Effect.catchCause((cause) => {
      if (!lifecycle || Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      return status.fail.pipe(
        Effect.andThen(
          Scope.close(applicationScope, Exit.failCause(cause)).pipe(
            Effect.catchCause((cleanupCause) =>
              Effect.logError("failed to clean up background service boot", { cause: cleanupCause }),
            ),
          ),
        ),
        Effect.andThen(Effect.logError("background service boot failed", { cause })),
        Effect.andThen(Effect.never),
      )
    }),
  )
  if (!lifecycle) return yield* boot
  return yield* Effect.raceFirst(boot, shutdown.await.pipe(Effect.andThen(Effect.interrupt)))
})

/**
 * Binds with `open`: the port the caller names, or with none the first free one from 4096. Port 0 lets the system pick
 * one, yet a Windows runner refused its own pick as in use once (CI run 48515042403, Windows cli 5/6: "Failed to start
 * server. Is port 0 in use?", which Bun reports as EADDRINUSE without the system's own error), and a private server that
 * fails there fails the command that started it. So port 0 is asked for again on that refusal, a bounded number of
 * times, and on no other.
 */
export function listen<A, E, R>(
  options: { readonly hostname: string; readonly port: Option.Option<number> },
  open: (hostname: string, port: number) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  if (Option.isNone(options.port)) {
    const next = (port: number): Effect.Effect<A, E, R> =>
      open(options.hostname, port).pipe(
        Effect.catch((error) => (port < 65_535 && addressInUse(error) ? next(port + 1) : Effect.fail(error))),
      )
    return next(4096)
  }
  if (options.port.value !== 0) return open(options.hostname, options.port.value)
  return open(options.hostname, 0).pipe(
    Effect.retry({ while: addressInUse, times: ANY_PORT_RETRIES, schedule: Schedule.spaced("200 millis") }),
  )
}

// How many times port 0 is asked for again after the system refused its pick: up to 2 s in all.
const ANY_PORT_RETRIES = 10

function bind(hostname: string, port: number) {
  return Effect.gen(function* () {
    const parentScope = yield* Scope.Scope
    const serverScope = yield* Scope.fork(parentScope)
    const server = createServer()
    return yield* Effect.gen(function* () {
      const http = yield* NodeHttpServer.make(() => server, { port, host: hostname })
      yield* Effect.addFinalizer(() => Effect.sync(() => server.closeAllConnections()))
      return { http, server, scope: serverScope }
    }).pipe(
      Effect.provideService(Scope.Scope, serverScope),
      Effect.onError((cause) => Scope.close(serverScope, Exit.failCause(cause))),
    )
  })
}

function addressInUse(error: unknown) {
  if (typeof error !== "object" || error === null || !("cause" in error)) return false
  const cause = error.cause
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "EADDRINUSE"
}

function dispatch(
  password: string,
  status: Status.Interface,
  application: Ref.Ref<Option.Option<App>>,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
): App {
  const auth = ServerAuth.Config.of({ password: Option.some(password), username: "orbit" })
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = new URL(request.url, "http://localhost")
    const state = yield* status.current
    const app = yield* Ref.get(application)
    const ready = state.type === "ready" && Option.isSome(app)
    if (request.method === "GET" && url.pathname === "/api/info" && !ready) {
      if (!(yield* authorizedRequest(request, auth))) return unauthorizedResponse(request)
      return yield* infoResponse(status, version, urls, tmp)
    }
    if (
      !isPairingConnectURL(url) &&
      (!ready || (!hasPtyConnectTicketURL(url) && !hasPersistentPtyConnectTicketURL(url))) &&
      !(yield* authorizedRequest(request, auth))
    )
      return unauthorizedResponse(request)
    if (ready) return yield* app.value
    return unavailable(state)
  })
}

const infoResponse = Effect.fnUntraced(function* (
  status: Status.Interface,
  version: string,
  urls: () => ReadonlyArray<string>,
  tmp: string,
) {
  const state = yield* status.current
  return HttpServerResponse.jsonUnsafe(
    { version, pid: process.pid, urls: urls(), paths: { tmp } },
    {
      status: state.type === "ready" ? 200 : state.type === "failed" ? 500 : 503,
      headers: state.type === "starting" || state.type === "stopping" ? { "retry-after": "1" } : undefined,
    },
  )
})

function unavailable(status: Status.State) {
  if (status.type === "failed")
    return HttpServerResponse.jsonUnsafe(
      {
        code: "service_failed",
        message: "The background service could not start.",
        action: "Run `orb service restart` after checking the service logs.",
      },
      { status: 503 },
    )
  return HttpServerResponse.jsonUnsafe(
    { code: status.type === "stopping" ? "service_stopping" : "service_starting" },
    { status: 503, headers: { "retry-after": "1" } },
  )
}

/**
 * The retention period as the config of the folder the server runs in gives it: the folder a request without one of
 * its own is served in. Config that cannot be read fails that pass, which the schedule logs and skips.
 */
const retentionSetting = (locations: LocationServiceMap.Service["Service"]) =>
  SessionRetention.setting.pipe(
    Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(process.cwd()) }))),
    Effect.orDie,
  )

/**
 * The managed server owns restart continuity: at boot it resumes Sessions whose execution claim was
 * never released. Claims are written when execution starts (see SessionExecution), so recovery covers
 * graceful restarts and unclean deaths alike — no shutdown hook participates. The undo of the runs it left armed is
 * awaited, since the server admits requests once this returns; only the resume is forked.
 */
const installRestartContinuity = Effect.fnUntraced(function* (restart: SessionRestart.Interface) {
  yield* restart.revertRuns
  yield* Effect.forkScoped(restart.resumeSuspendedSessions)
})
