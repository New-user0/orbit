export * as Watcher from "./watcher.js"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper.js"
import type ParcelWatcher from "@parcel/watcher"
import { FileSystem } from "@orbit/schema/filesystem"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Cause, Context, Effect, Layer, PubSub, RcMap, Schema, Stream } from "effect"
import { lazy } from "../util/lazy.js"
import { DirectoryWatch } from "./directory-watch.js"
import { existsSync, statSync, watch } from "node:fs"
import { lstat } from "node:fs/promises"
import path from "path"
import loadBinding from "./watcher-binding.js"

const SUBSCRIBE_TIMEOUT_MS = 10_000
// How long no folder must come into an inotify watch before it ends for them, so that a burst ends it once.
const FOLDERS_SETTLE_MS = 200
// How long a new folder watch waits for the ended watches of its path to close, within SUBSCRIBE_TIMEOUT_MS.
const SIBLINGS_WAIT_MS = 5_000
const ended = Symbol("orbit.watcher.ended")
export const Event = { Updated: FileSystem.Event.Changed }

/** The Parcel binding, loaded on first use; undefined where it cannot load. */
export const binding = lazy((): typeof ParcelWatcher | undefined => {
  try {
    return createWrapper(loadBinding()) as typeof ParcelWatcher
  } catch {
    return
  }
})

/** The Parcel backend of this platform. */
export function backend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

/** What a watch of a folder that holds a project leaves out: the dependencies and the repository, which change by the thousand. */
export const dependencyFolders = ["node_modules", ".git", "**/{node_modules,.git}/**"] as const

/**
 * What a watch of a plugin folder leaves out: the repository, every dependency folder below the top, and what the plugin's
 * own node_modules holds. That folder itself is watched: an install that makes it is a change of the plugin.
 */
export const pluginFolders = [".git", "**/.git/**", "node_modules/*", "node_modules/*/**", "*/**/node_modules/**"] as const

export const hasNativeBinding = () => !!binding()
export type Update = ParcelWatcher.Event

export type WatchInput =
  | { readonly path: string; readonly type: "file" }
  | { readonly path: string; readonly type: "entries"; readonly names: readonly string[] }
  | { readonly path: string; readonly type: "directory"; readonly ignore?: readonly string[] }

export type Subscription = {
  readonly unsubscribe: () => Promise<void>
  /** Backend name for logging, e.g. "node" or "fs-events". */
  readonly backend?: string
}

type Target = {
  readonly target: string
  readonly ignore: readonly string[]
} & (
  | { readonly type: "entries"; readonly names: readonly string[] }
  | { readonly type: "file" | "directory"; readonly names?: readonly string[] }
)

export interface NativeInterface {
  readonly subscribe: (
    input: Target & {
      readonly publish: (update: Update) => void
      /**
       * The watch ended on its own, after its last update, because its folder went away. The stream of every consumer
       * ends after that update. A consumer that watches again gets a native watch of its own, but nothing watches again
       * for a consumer: each one that keeps a record of what it watches forgets it when the stream ends.
       */
      readonly end?: () => void
    },
  ) => Effect.Effect<Subscription | undefined>
}

/** Uses fs.watch for immediate entries and Parcel for recursive directories. */
export class Native extends Context.Service<Native, NativeInterface>()("@orbit/Watcher/Native") {}

export interface Interface {
  /** onReady runs after native acquisition and listener registration, when the stream is consumed. */
  readonly subscribe: (input: WatchInput, onReady?: Effect.Effect<void>) => Effect.Effect<Stream.Stream<Update>>
}

/**
 * Runs `each` for every update of a watch, then `ended` once the watch ended after it told of something: its folder went
 * away, or (inotify) folders came into it. There its consumer watches again, and reads again once that watch is in place.
 * A watch that could not be made ends having told nothing, and runs nothing more, so it is not asked for again and again.
 */
export const follow = <E, R, E2, R2>(
  updates: Stream.Stream<Update>,
  each: (update: Update) => Effect.Effect<unknown, E, R>,
  ended: Effect.Effect<unknown, E2, R2>,
) =>
  Effect.suspend(() => {
    let heard = false
    return Stream.runForEach(updates, (update) => {
      heard = true
      return each(update)
    }).pipe(Effect.andThen(Effect.suspend(() => (heard ? Effect.asVoid(ended) : Effect.void))))
  })

export const Options = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
})
export type Options = typeof Options.Type

export class Service extends Context.Service<Service, Interface>()("@orbit/Watcher") {}

export interface TestInterface extends Interface {
  /** Delivers one update to every active watch whose target covers `update.path`. */
  readonly emit: (update: Update) => Effect.Effect<void>
  /** Delivers one update like `emit`, then ends every watch that got it, as a native watch does when its folder goes away. */
  readonly end: (update: Update) => Effect.Effect<void>
  /** Ends every watch whose target covers `path` without an update, as an inotify watch does after folders came into it. */
  readonly close: (path: string) => Effect.Effect<void>
  /** Returns every subscribe call observed so far, in order. */
  readonly subscriptions: () => Effect.Effect<readonly WatchInput[]>
}

export class Test extends Context.Service<Test, TestInterface>()("@orbit/Watcher/Test") {}

export const layer = (options?: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      if (options?.enabled === false) {
        return Service.of({ subscribe: () => Effect.succeed(Stream.empty) })
      }
      const native = yield* Native

      // Keys compare structurally (effect Equal), so equivalent watches share one entry.
      const watchers = yield* RcMap.make({
        lookup: (key: Target) =>
          Effect.gen(function* () {
            const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<Update | typeof ended>(), (pubsub) =>
              PubSub.shutdown(pubsub),
            )
            // The end can come before a consumer listens (while the native watch is being made, or before the consumer
            // has subscribed): it is kept here, and told to each consumer that comes after it (`subscribe`).
            const state = { ended: false }
            const subscription = yield* Effect.acquireRelease(
              native.subscribe({
                ...key,
                publish: (update) => PubSub.publishUnsafe(pubsub, update),
                // The update that told of the end is already queued, so every consumer reads it before its stream ends. The
                // entry leaves the map at once, so a consumer that watches again gets a native watch of its own.
                end: () => {
                  state.ended = true
                  PubSub.publishUnsafe(pubsub, ended)
                  Effect.runSync(RcMap.invalidate(watchers, key))
                },
              }),
              (subscription) =>
                subscription
                  ? Effect.promise(() => subscription.unsubscribe()).pipe(
                      Effect.ignoreCause,
                      Effect.andThen(Effect.logInfo("watcher stopped", { path: key.target, type: key.type })),
                    )
                  : Effect.void,
              // Native subscription may stay pending up to SUBSCRIBE_TIMEOUT_MS;
              // scope shutdown must not wait behind an uninterruptible acquisition.
              { interruptible: true },
            )
            if (!subscription) {
              // Unsupported backend: end subscriber streams instead of hanging them.
              yield* PubSub.shutdown(pubsub)
              return { pubsub, state }
            }
            yield* Effect.logInfo("watcher started", {
              path: key.target,
              type: key.type,
              backend: subscription.backend,
              ignores: key.ignore.length,
            })
            return { pubsub, state }
          }),
      })

      const subscribe = Effect.fnUntraced(function* (input: WatchInput, onReady: Effect.Effect<void> = Effect.void) {
        const target = path.resolve(input.path)
        const ignore = [...new Set(input.type === "directory" ? (input.ignore ?? []) : [])].toSorted()
        const names = [...new Set(input.type === "entries" ? input.names : [])].toSorted()
        yield* Effect.logInfo("watcher subscribe", {
          path: target,
          type: input.type,
          ignores: ignore.length,
        })
        return Stream.unwrap(
          Effect.gen(function* () {
            const entry = yield* RcMap.get(watchers, { type: input.type, target, ignore, names })
            const subscription = yield* PubSub.subscribe(entry.pubsub)
            if (yield* PubSub.isShutdown(entry.pubsub)) return Stream.empty
            yield* onReady
            // The watch ended before this consumer listened: the end is told as a change of the target, so the consumer
            // reads it again and watches again, as it does after any end it is told of.
            if (entry.state.ended) {
              const told: Update = { type: "update", path: target }
              return Stream.succeed(told)
            }
            return Stream.fromSubscription(subscription).pipe(Stream.takeWhile((item): item is Update => item !== ended))
          }),
        )
      })

      return Service.of({ subscribe })
    }),
  )

/** Real subscription lifecycle with in-memory, path-filtered event delivery. */
export const testLayer = Layer.effectContext(
  Effect.gen(function* () {
    const subscriptions: WatchInput[] = []
    const active = new Map<(update: Update) => void, (path: string) => boolean>()
    const ends = new Map<(update: Update) => void, () => void>()
    const native = Native.of({
      subscribe: (input) =>
        Effect.sync(() => {
          subscriptions.push(
            input.type === "file"
              ? { path: input.target, type: "file" }
              : input.type === "entries"
                ? { path: input.target, type: "entries", names: input.names }
                : input.ignore.length > 0
                  ? { path: input.target, type: "directory", ignore: input.ignore }
                  : { path: input.target, type: "directory" },
          )
          // Ignore entries resolve against the target like the parcel wrapper's
          // literal paths. Glob entries resolve to paths nothing lives under, so
          // they are inert here rather than compiled the way parcel compiles them.
          const ignored = input.ignore.map((entry) => path.resolve(input.target, entry))
          if (input.end) ends.set(input.publish, input.end)
          active.set(input.publish, (target) => {
            if (input.type === "file") return target === input.target
            if (input.type === "entries")
              return path.dirname(target) === input.target && input.names.includes(path.basename(target))
            return FSUtil.contains(input.target, target) && !ignored.some((entry) => FSUtil.contains(entry, target))
          })
          return {
            unsubscribe: () => {
              active.delete(input.publish)
              ends.delete(input.publish)
              return Promise.resolve()
            },
          }
        }),
    })
    const context = yield* Layer.build(layer().pipe(Layer.provide(Layer.succeed(Native, native))))
    const test = Test.of({
      subscribe: Context.get(context, Service).subscribe,
      emit: (update) =>
        Effect.sync(() => {
          const target = path.resolve(update.path)
          active.forEach((matches, publish) => {
            if (matches(target)) publish(update)
          })
        }),
      end: (update) =>
        Effect.sync(() => {
          const target = path.resolve(update.path)
          active.forEach((matches, publish) => {
            if (!matches(target)) return
            publish(update)
            ends.get(publish)?.()
          })
        }),
      close: (file) =>
        Effect.sync(() => {
          const target = path.resolve(file)
          active.forEach((matches, publish) => {
            if (matches(target)) ends.get(publish)?.()
          })
        }),
      subscriptions: () => Effect.sync(() => [...subscriptions]),
    })
    return Context.empty().pipe(Context.add(Service, test), Context.add(Test, test))
  }),
)

/**
 * Builds the native watches: Bun's fs.watch for files and entries, and for folders either Parcel's binding (a test passes
 * its own) or, where `directories` is "fs", Bun's own recursive watch too.
 */
export const makeNative = Effect.fnUntraced(function* (
  binding: () => Pick<typeof ParcelWatcher, "subscribe"> | undefined,
  backend: ParcelWatcher.BackendType | undefined,
  directories: DirectoryMode = "parcel",
) {
  const pool: Pool = { ending: undefined, paths: new Map() }
  return Native.of({
    subscribe: (input) => {
      if (input.type === "file" || input.type === "entries") {
        return Effect.sync(() => {
          const directory = input.type === "file" ? path.dirname(input.target) : input.target
          const names = new Set(input.type === "file" ? [path.basename(input.target)] : input.names)
          const identity = folderIdentity(directory)
          const subscription = watch(directory, { recursive: false }, (event, file) => {
            // Bun keeps one watch per path on Linux: while this one stays open after its folder was removed and made
            // again, a new watch of the path hears nothing. So a watch whose folder went away reports it, closes, and
            // ends, and its consumers watch again once it is closed. A removed folder names itself in the event; the
            // identity also catches one that was made again before the event was read. A child named like the folder
            // (a/a) gives the same event, and is told by being there; one that was removed is told from it by nothing, and
            // ends the watch for no loss, since the consumers watch again.
            const removed =
              event === "rename" &&
              ((file === path.basename(directory) && !(file && existsSync(path.join(directory, file)))) ||
                folderIdentity(directory) !== identity)
            if (!removed && file && !names.has(file)) return
            for (const name of removed || !file ? names : [file]) {
              input.publish({ path: path.join(directory, name), type: "update" })
            }
            if (!removed) return
            close()
            input.end?.()
          })
          // Bun shares one watch among those of a path, and a second close of the same watch closes the one that was made
          // after it: the watch that ended is closed once, here, and its consumers' release finds it closed.
          let closed = false
          const close = () => {
            if (closed) return
            closed = true
            subscription.close()
          }
          subscription.on("error", (error: unknown) =>
            Effect.runFork(Effect.logError("watcher callback failed", { path: directory, error })),
          )
          return { unsubscribe: () => Promise.resolve(close()), backend: "node" }
        })
      }
      if (directories === "fs") {
        return Effect.try({
          try: () => DirectoryWatch.make(input.target, input.ignore, input.publish, input.end),
          catch: (error) => error,
        }).pipe(
          Effect.catch((error) =>
            Effect.logError("failed to subscribe", { directory: input.target, error }).pipe(Effect.as(undefined)),
          ),
        )
      }
      return Effect.suspend(() =>
        subscribeDirectory(binding(), backend, pool, input.target, input.ignore, input.publish, input.end),
      )
    },
  })
})

/**
 * How folders are watched. Parcel's Windows backend returns from subscribe before the read of the folder is queued to its
 * thread, so a file written right after a watch is ready is lost for good, and ending one of its watches can crash the
 * process (parcel-bundler/watcher#262). Bun's recursive `fs.watch` is armed when it returns, so Windows uses it
 * (`directory-watch.ts`); Linux and macOS use Parcel.
 */
export type DirectoryMode = "parcel" | "fs"
export const directoryMode = (): DirectoryMode => (process.platform === "win32" ? "fs" : "parcel")

export const nativeLayer = Layer.effect(Native, makeNative(binding, backend(), directoryMode()))

export const nativeNode = makeGlobalNode({ service: Native, layer: nativeLayer, deps: [] })

export function configured(options?: Options) {
  return makeGlobalNode({ service: Service, layer: layer(options), deps: [nativeNode] })
}

export const node = configured()

// Every native watch that is still being ended. Parcel shares one backend among all the watches of a process and destroys
// it when the last one ends, so a watch of any folder that is made while the last one is being ended joins the backend
// that is going away and hears nothing for good. A subscribe waits for this, so an unsubscribe that never settles blocks
// every later directory subscribe of the process, each until its 10 s limit.
//
// Parcel also keeps what it read of a folder by its path, for every watch of the path whatever its ignore list: a watch made
// while another of the path is open reads nothing, and takes what that one read. `paths` holds the native watches of each
// path that are open: one that ended for folders that came into it ends the others of its path with it, and a new watch of
// the path waits until every one that ended is closed, so it reads the tree itself.
type Pool = { ending: Promise<unknown> | undefined; paths: Map<string, Set<Live>> }
type Live = { ended: boolean; readonly end: () => void; readonly closed: Promise<void>; readonly close: () => void }

function subscribeDirectory(
  native: Pick<typeof ParcelWatcher, "subscribe"> | undefined,
  backend: ParcelWatcher.BackendType | undefined,
  pool: Pool,
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  end: (() => void) | undefined,
): Effect.Effect<Subscription | undefined> {
  if (!native || !backend) {
    return Effect.logError("watcher backend not supported", { directory, platform: process.platform }).pipe(
      Effect.as(undefined),
    )
  }
  // Once: a watch ends when its folder is deleted, when the backend failed, or (inotify) after folders came into it.
  let over = false
  let settle: ReturnType<typeof setTimeout> | undefined
  const finish = () => {
    if (over) return
    over = true
    live.ended = true
    clearTimeout(settle)
    end?.()
  }
  let close = () => {}
  const closed = new Promise<void>((resolve) => (close = resolve))
  // An end that comes while the native subscribe is being made reaches the layer before any consumer listens; the layer
  // keeps it for them.
  const live: Live = { ended: false, end: finish, closed, close: () => close() }
  const siblings = () => pool.paths.get(directory) ?? new Set<Live>()
  // Folders came into the watch: every watch of the path ends, since they share what Parcel read of it.
  const folders = () => {
    finish()
    for (const other of siblings()) other.end()
  }
  const callback: ParcelWatcher.SubscribeCallback = (error, updates) => {
    if (error) Effect.runFork(Effect.logError("watcher callback failed", { error }))
    for (const update of updates) publish(update)
    // The watch is over when its folder is deleted or the backend failed: its consumers watch again, after it is ended.
    if (error || updates.some((update) => update.type === "delete" && update.path === directory)) return finish()
    // Parcel's inotify backend watches a folder made in the watch, or moved into it, only once it reads its create, and
    // never the folders inside it: what is written in them is not reported, for good. A new watch reads the whole tree,
    // so the watch ends once the folders stop coming (one end for an install or a checkout), and its consumers watch
    // again and read again once the new watch is in place. Parcel leaves out what the ignore list names.
    if (backend !== "inotify" || over) return
    for (const update of updates) {
      if (update.type !== "create") continue
      void lstat(update.path).then(
        (info) => {
          if (!info.isDirectory() || over) return
          clearTimeout(settle)
          settle = setTimeout(folders, FOLDERS_SETTLE_MS)
        },
        () => {},
      )
    }
  }
  const forget = () => {
    const set = siblings()
    set.delete(live)
    if (set.size === 0) pool.paths.delete(directory)
    live.close()
  }
  // The native subscribe, once it is asked for: what an interruption releases. One that is abandoned before it is asked for
  // is never asked for.
  let started: Promise<ParcelWatcher.AsyncSubscription> | undefined
  let abandoned = false
  const subscribe = () => {
    if (abandoned) return undefined
    pool.paths.set(directory, siblings().add(live))
    started = native.subscribe(directory, callback, { ignore: [...ignore], backend })
    // A subscribe that failed leaves nothing open.
    started.catch(forget)
    return started
  }
  // Every watch of the path that ended is closed first, so the new one reads the tree itself. That wait has a bound of its
  // own, inside the subscribe's limit, and is never part of `pool.ending`, which every later subscribe of the process waits
  // for: a watch that is never closed costs only the watches of its path, and only that long.
  const others = [...siblings()].filter((other) => other.ended).map((other) => other.closed)
  const siblingsClosed =
    others.length > 0
      ? Promise.race([Promise.all(others), new Promise((resolve) => setTimeout(resolve, SIBLINGS_WAIT_MS))])
      : undefined
  const waited = siblingsClosed || pool.ending ? Promise.all([pool.ending, siblingsClosed]) : undefined
  const pending = waited ? waited.then(subscribe) : Promise.resolve(subscribe())
  const release = (subscription: ParcelWatcher.AsyncSubscription) => {
    over = true
    live.ended = true
    clearTimeout(settle)
    return ending(pool, subscription.unsubscribe().finally(forget))
  }
  return Effect.promise(() => pending).pipe(
    // Not abandoned here: interruption is the only way to abandon it, and it does not reach this.
    Effect.map((subscription) => ({ unsubscribe: () => release(subscription!), backend })),
    // Interruption (including the timeout below) abandons the subscribe. A native subscribe that was asked for is released
    // once it resolves, and counted at once, so a watch made before it resolves waits for its end too; one that was not
    // asked for yet never is.
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        abandoned = true
        if (started) ending(pool, started.then(release)).catch(() => {})
        else forget()
      }),
    ),
    Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
    Effect.catchCause((cause) =>
      Effect.logError("failed to subscribe", {
        directory,
        cause: Cause.pretty(cause),
      }).pipe(Effect.as(undefined)),
    ),
  )
}

// Undefined when the folder cannot be read: a watch of a file or entries compares it to tell a folder that was made again.
function folderIdentity(directory: string) {
  try {
    const stat = statSync(directory, { bigint: true, throwIfNoEntry: false })
    return stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : undefined
  } catch {
    return undefined
  }
}

// Tracks the end of a native watch in the pool, and returns it. The pool forgets it once it and every end after it settled.
function ending<T>(pool: Pool, unsubscribed: Promise<T>) {
  const settled = Promise.all([pool.ending, unsubscribed.catch(() => {})]).then(() => {
    if (pool.ending === settled) pool.ending = undefined
  })
  pool.ending = settled
  return unsubscribed
}
