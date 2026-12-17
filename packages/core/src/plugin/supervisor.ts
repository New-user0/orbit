export * as PluginSupervisor from "./supervisor.js"

import { Event } from "@orbit/schema/config"
import { Cause, Deferred, Effect, Fiber, Layer, Queue, Stream } from "effect"
import path from "path"
import { realpath } from "node:fs/promises"
import { ConfigPluginSource } from "../config/plugin/source.js"
import { ConfigVariable } from "../config/variable.js"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Bus } from "../bus.js"
import { Npm } from "@orbit/util/npm"
import { Plugin } from "../plugin.js"
import { InstancePlugins } from "./instance.js"
import { PluginInternal } from "./internal.js"
import { PluginModule } from "./module.js"
import { SdkPlugins } from "./sdk.js"
import { PluginUpdate } from "./update.js"
import { Watcher } from "../filesystem/watcher.js"
import { ManagedPolicy } from "../managed-policy.js"
import { FSUtil } from "@orbit/util/fs-util"
import { PluginRestriction } from "@orbit/plugin/restriction"
import { plain } from "@orbit/util/plain"

/** What the organization restricts, read when a generation is resolved. */
interface Managed {
  readonly restrictions: PluginRestriction.Restrictions
  /** What a target is checked as: the real path of a local one, the package name of a registry spec. */
  readonly identify: (target: string) => Effect.Effect<Required<Pick<PluginRestriction.Subject, "target" | "verified">>>
  readonly message: string
}

function blockedFailure(target: string, message: string) {
  return {
    source: pluginSource(target),
    state: { status: "failed" as const, error: message },
    features: { server: true as const },
  }
}

const resolve = Effect.fn("PluginSupervisor.resolve")(function* (
  modules: Effect.Success<ReturnType<typeof PluginModule.make>>,
  pre: readonly Plugin.Generation[],
  post: readonly Plugin.Generation[],
  operations: readonly ConfigPluginSource.Operation[],
  install: boolean,
  running: ReadonlyMap<string, Plugin.Generation>,
  managed: Managed,
) {
  const matches = (selector: string, target: string) =>
    selector === "*" || (selector.endsWith(".*") ? target.startsWith(selector.slice(0, -1)) : selector === target)
  const definitions = [...pre, ...post]
  const enabled = new Set(definitions.map((plugin) => plugin.id))
  const packages = new Map<string, Plugin.Generation>()
  const pending = new Set<string>()
  const failures = new Map<
    string,
    Plugin.Info & { readonly state: Extract<Plugin.State, { readonly status: "failed" }> }
  >()
  const plugins = () => [...definitions, ...packages.values()]

  for (const operation of operations) {
    if (operation.type === "remove") {
      if (operation.target === "*") failures.clear()
      plugins()
        .filter((plugin) => matches(operation.target, plugin.id) && !PluginInternal.guarded.has(plugin.id))
        .forEach((plugin) => enabled.delete(plugin.id))
      continue
    }

    const matched = plugins().filter((plugin) => matches(operation.target, plugin.id))
    const selectsPlugins =
      matched.length > 0 ||
      operation.target === "*" ||
      operation.target.endsWith(".*") ||
      operation.target.startsWith("orbit.")
    if (selectsPlugins) {
      matched.forEach((plugin) => enabled.add(plugin.id))
      continue
    }

    // A rooted path with no drive is read against the working folder's drive, so it names another plugin wherever the
    // process starts (class 4). It is reported and never resolved, checked or imported.
    if (ConfigVariable.driveless(operation.target)) {
      failures.set(operation.target, {
        source: pluginSource(operation.target),
        state: {
          status: "failed",
          error: `Plugin path ${plain(operation.target)} names no drive; write it with the drive letter`,
        },
        features: { server: true },
      })
      continue
    }

    // Before anything is downloaded, imported or read: an external plugin is checked by what it is, and never reaches
    // `modules.load` when the organization blocks it or leaves it off its allow list. It is reported, not dropped, and a
    // copy that was running is not kept.
    const identity = yield* managed.identify(operation.target)
    if (!PluginRestriction.check(managed.restrictions, identity).allowed) {
      failures.set(operation.target, blockedFailure(operation.target, managed.message))
      continue
    }

    const plugin = yield* modules.load(operation, { install }).pipe(
      Effect.catchCause((cause) => {
        const ref = `err_${crypto.randomUUID().slice(0, 8)}`
        const error = Cause.squash(cause)
        return Effect.logWarning("failed to load plugin", { target: operation.target, ref, cause }).pipe(
          Effect.as({ error: error instanceof PluginModule.LoadError ? error.message : "Plugin failed to load", ref }),
        )
      }),
    )
    if ("pending" in plugin) {
      pending.add(operation.target)
      continue
    }
    if ("error" in plugin) {
      failures.set(operation.target, {
        source: pluginSource(operation.target),
        state: { status: "failed", error: plugin.error, ref: plugin.ref },
        features: { server: true },
      })
      // The new revision never became a generation, so the one already running keeps its place.
      const retained = packages.get(operation.target) ?? running.get(operation.target)
      if (!retained) continue
      // An ID the organization blocked after the old revision started does not stay active because the new one failed.
      if (!PluginRestriction.check({ block: managed.restrictions.block }, { id: retained.id }).allowed) {
        failures.set(operation.target, blockedFailure(operation.target, managed.message))
        continue
      }
      packages.set(operation.target, retained)
      enabled.add(retained.id)
      continue
    }
    // A plugin's ID is known only once its module is imported, so this stops its setup but not its top-level code. To
    // stop code from running at all, block the target.
    if (!PluginRestriction.check({ block: managed.restrictions.block }, { id: plugin.id }).allowed) {
      failures.set(operation.target, blockedFailure(operation.target, managed.message))
      continue
    }
    failures.delete(operation.target)
    const previous = packages.get(operation.target)
    if (previous) enabled.delete(previous.id)
    packages.set(operation.target, plugin)
    enabled.add(plugin.id)
  }

  const ordered = [
    ...pre.filter((plugin) => enabled.has(plugin.id)),
    ...[...packages.values()].filter((plugin) => enabled.has(plugin.id)),
    ...post.filter((plugin) => enabled.has(plugin.id)),
  ]
  // Registry activation dies on a duplicate ID, which would drop the whole generation including builtins.
  // Keep the first occurrence in boot order and report later ones like any other plugin setup failure.
  const duplicate = (plugin: Plugin.Generation, index: number) =>
    ordered.findIndex((other) => other.id === plugin.id) !== index
  return {
    plugins: ordered.filter((plugin, index) => !duplicate(plugin, index)),
    packages: new Map([...packages].filter(([, plugin]) => enabled.has(plugin.id))),
    failures: [
      ...failures.values(),
      ...ordered.filter(duplicate).map((plugin) => ({
        id: Plugin.ID.make(plugin.id),
        source: plugin.source ?? { type: "builtin" as const },
        state: { status: "failed" as const, error: `Duplicate plugin ID: ${plugin.id}` },
        features: { server: true as const, ...plugin.features },
      })),
    ],
    pending: [...pending],
  }
})

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* Plugin.Service
    const sdk = yield* SdkPlugins.Service
    const instance = yield* InstancePlugins.Service
    const sources = yield* ConfigPluginSource.Service
    const modules = yield* PluginModule.make()
    const bus = yield* Bus.Service
    const updates = yield* PluginUpdate.Service
    const policy = yield* ManagedPolicy.Service
    const internal = yield* PluginInternal.list()
    let release: Effect.Effect<void> | undefined = yield* registry.hold()
    yield* Effect.addFinalizer(() => release ?? Effect.void)
    // Built-ins capture services from this layer; unload them before those services close.
    yield* Effect.addFinalizer(registry.close)
    let packages = new Set<string>()
    // Last generation handed to the registry per target; a failed reload keeps it in place.
    let running = new Map<string, Plugin.Generation>()
    let outdated = new Set<string>()
    const updating = new Set<string>()
    let generation = 0
    let observed = 0
    let installing: Fiber.Fiber<void> | undefined

    // The callers waiting until the activation for change `target` has applied what is available locally, and the
    // newest change applied that far.
    let waiting: { readonly target: number; readonly done: Deferred.Deferred<void> }[] = []
    let applied = -1
    const until = (target: number) =>
      Effect.suspend(() => {
        if (applied >= target) return Effect.void
        return Effect.gen(function* () {
          const done = yield* Deferred.make<void>()
          waiting.push({ target, done })
          yield* Deferred.await(done)
        })
      })
    const answer = (target: number) =>
      Effect.suspend(() => {
        applied = Math.max(applied, target)
        const due = waiting.filter((item) => item.target <= target)
        waiting = waiting.filter((item) => item.target > target)
        return Effect.forEach(due, (item) => Deferred.succeed(item.done, undefined), { discard: true })
      })

    const activate = Effect.fn("PluginSupervisor.activate")(function* (target: number) {
      const current = ++generation
      // Combine internal plugins with host-contributed plugins in boot order.
      // Instance-bound plugins come last: later activation can override earlier
      // container writes, so the instance's explicit choices win over globals.
      const pre = [
        ...internal.pre.map((plugin) => ({ ...plugin, revision: "internal", source: { type: "builtin" as const } })),
        ...sdk.all(),
        ...instance.all(),
      ]
      const post = internal.post.map((plugin) => ({
        ...plugin,
        revision: "internal",
        source: { type: "builtin" as const },
      }))
      const operations = yield* sources.operations()
      const org = policy.current()
      const unresolved: string[] = []
      const managed: Managed = {
        restrictions: yield* Effect.promise(() =>
          // The native realpath expands Windows 8.3 short names, which is what the terminal UI's check does too.
          PluginRestriction.real(org.restrictions.plugins ?? {}, (file) => realpath(file), (file) => unresolved.push(file)),
        ),
        identify: (target) =>
          path.isAbsolute(target)
            ? Effect.promise(() => realpath(target)).pipe(
                Effect.map((real) => ({ target: real, verified: true })),
                // An unresolvable path is one unverified entry (refused under an allow list), not a failed activation.
                Effect.catchCause(() =>
                  Effect.logWarning("plugin path could not be resolved; checking it as written", { target }).pipe(
                    Effect.as({ target, verified: false }),
                  ),
                ),
              )
            : Effect.promise(() => PluginRestriction.identify(target)),
        message:
          org.organization === undefined
            ? "Blocked by managed settings"
            : `Blocked by ${org.organization}'s managed settings`,
      }
      yield* Effect.forEach(unresolved, (file) =>
        Effect.logWarning("managed plugin selector could not be resolved; using it as written", { file }),
      )
      // Activate everything available locally before waiting on missing package installs.
      const immediate = yield* resolve(modules, pre, post, operations, false, running, managed)
      // Every local plugin this activation keeps was read by the resolve above, so the folders of the others stop being
      // rescued (class 1).
      yield* modules.prune()
      const source = (source: Plugin.Source) =>
        source.type === "package"
          ? {
              ...source,
              ...(outdated.has(source.target) ? { outdated: true as const } : {}),
              ...(updating.has(source.target) ? { updating: true as const } : {}),
            }
          : source
      const apply = (resolved: typeof immediate) =>
        registry.activate(
          resolved.plugins.map((plugin) => (plugin.source ? { ...plugin, source: source(plugin.source) } : plugin)),
          resolved.failures.map((failure) => ({ ...failure, source: source(failure.source) })),
        )
      yield* apply(immediate)
      // What is available locally now applies. A package that still has to be installed can take as long as its
      // registry does, so a caller of `refresh` (a trust grant, which a client waits on with a limit) gets its answer
      // here and the package applies when it arrives.
      yield* answer(target)
      const settle = (resolved: typeof immediate) =>
        Effect.gen(function* () {
          running = resolved.packages
          const targets = new Set(
            [...resolved.plugins, ...resolved.failures].flatMap((plugin) =>
              plugin.source?.type === "package" ? [plugin.source.target] : [],
            ),
          )
          packages = targets
          yield* Effect.forEach(
            targets,
            (target) => updates.check(target).pipe(Effect.map((available) => [target, available] as const)),
            { concurrency: "unbounded" },
          ).pipe(
            Effect.flatMap((checked) => {
              if (current !== generation) return Effect.void
              const next = new Set(checked.flatMap(([target, available]) => (available ? [target] : [])))
              if (next.size === outdated.size && [...next].every((target) => outdated.has(target))) return Effect.void
              outdated = next
              return apply(resolved)
            }),
            Effect.forkScoped({ startImmediately: true }),
          )
        })
      if (immediate.pending.length === 0) {
        // An install that an earlier activation started has nothing left to bring.
        if (installing) yield* Fiber.interrupt(installing)
        return yield* settle(immediate)
      }
      // The install runs beside the consumer, so a change that follows (a revoke after a grant, a second grant) is taken
      // up and answered while it waits, and readiness stays held until it ends. One install runs at a time: an
      // activation that finds one under way leaves it to finish, and an install that a newer activation outdated applies
      // nothing (it would bring back plugins the newer one dropped) and asks for another activation, which reads what it
      // installed.
      if (installing) return
      const installed = yield* registry.hold()
      installing = yield* resolve(modules, pre, post, operations, true, running, managed).pipe(
        Effect.flatMap((resolved) =>
          current === generation ? apply(resolved).pipe(Effect.andThen(settle(resolved))) : notify,
        ),
        Effect.catchCause((cause) => Effect.logError("failed to install plugins", { cause })),
        Effect.ensuring(
          Effect.sync(() => {
            installing = undefined
          }).pipe(Effect.andThen(installed)),
        ),
        // Not started at once, so `installing` names it before it can end.
        Effect.forkScoped,
      )
    })
    // Start source consumers before activation, without an extra merge/debounce boundary delaying them.
    // Each source owns its upstream subscriptions; the queue retains the latest observed request.
    const triggers = yield* Queue.sliding<number>(1)
    // Make accepted work visible to awaitActivation before coalescing the burst.
    const notify = Effect.gen(function* () {
      observed++
      if (!release) release = yield* registry.hold()
      yield* Queue.offer(triggers, observed)
    })
    const watch = <A>(stream: Stream.Stream<A>) =>
      stream.pipe(
        Stream.runForEach(() => notify),
        Effect.forkScoped({ startImmediately: true }),
      )
    yield* registry.supervise({
      // Every activation the consumer takes up from here on reads the sources after this request was made.
      refresh: Effect.suspend(() => {
        const target = observed + 1
        return notify.pipe(Effect.andThen(until(target)))
      }),
      applied: Effect.suspend(() => until(observed)),
    })
    yield* watch(sources.changes())
    yield* watch(modules.changes())
    yield* watch(Stream.fromEffectRepeat(Effect.sleep("24 hours")))
    yield* watch(bus.subscribe([Event.Updated, SdkPlugins.Updated]))
    yield* watch(
      updates.changes().pipe(
        Stream.filter((update) => packages.has(update.target)),
        Stream.tap((update) =>
          Effect.sync(() => {
            update.outdated ? outdated.add(update.target) : outdated.delete(update.target)
            update.updating ? updating.add(update.target) : updating.delete(update.target)
          }),
        ),
      ),
    )
    // Run initial activation immediately; debounce only later requests. One consumer serializes both.
    yield* Stream.concat(Stream.succeed(0), Stream.fromQueue(triggers).pipe(Stream.debounce("100 millis"))).pipe(
      Stream.runForEach((target) =>
        Effect.gen(function* () {
          yield* activate(target).pipe(
            Effect.catchCause((cause) => Effect.logError("failed to reload plugins", { cause })),
          )
          // An activation that failed before it applied anything still answers its callers: they read what is running.
          yield* answer(target)
          if (observed !== target) return
          const settled = release
          release = undefined
          if (settled) yield* settled
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
)

const nodeDeps = [
  Plugin.node,
  SdkPlugins.node,
  InstancePlugins.node,
  ConfigPluginSource.node,
  PluginUpdate.node,
  Bus.node,
  Npm.node,
  ManagedPolicy.node,
  FSUtil.node,
  Watcher.node,
  PluginInternal.requirements,
] as const

function pluginSource(target: string): Plugin.Source {
  if (path.isAbsolute(target)) return { type: "local", path: target }
  return { type: "package", target }
}

export const node = makeLocationNode({ name: "plugin-supervisor", layer, deps: nodeDeps })
