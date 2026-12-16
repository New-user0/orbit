import type { PluginInfo } from "@orbit/client"
import type { Plugin } from "@orbit/plugin/tui"
import type { MarkdownCodeBlockRenderer, MarkdownOptions } from "@opentui/core"
import {
  batch,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  useContext,
  type ParentProps,
} from "solid-js"
import path from "path"
import { realpath, stat } from "fs/promises"
import { PluginRestriction } from "@orbit/plugin/restriction"
import { fileURLToPath } from "url"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Effect, Logger } from "effect"
import type { Page } from "@orbit/plugin/tui/context"
import { EntryLinks } from "@orbit/plugin/entry-links"
import { Host } from "@orbit/plugin/host"
import { resolveSlots, type Claim } from "./structure"
import { createStore, produce, reconcile as reconcileStore, unwrap } from "solid-js/store"
import { isDeepEqual } from "remeda"
import "#runtime-plugin-support"
import { useConfig } from "../config"
import { useTuiLifecycle } from "../context/runtime"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useTrust } from "../context/trust"
import { errorMessage } from "../util/error"
import { pluginTrust } from "../util/trust"
import { createPluginContext, usePluginHost, type Dispose, type RegisteredSlot, type SlotRender } from "./api"
import { createSourceWatcher } from "./watch"
import {
  discoverPluginTargets,
  localSource,
  mergePluginTargets,
  pluginRoot,
  trustedPluginDirectories,
  type PluginDirectories,
} from "./discovery"
import { createPluginSources } from "./source"
import { isMissingPath } from "../util/config-directories"
import { createMarkdownRenderer } from "./markdown"
import { useLog, type LogTags } from "../context/log"

export interface PackageSource {
  readonly prepare: (spec: string, install?: boolean) => Promise<Host.Target>
}

type State =
  | { readonly target: string; readonly id: string; readonly status: "active" | "inactive" }
  | { readonly target: string; readonly status: "unsupported" }
  | { readonly target: string; readonly id?: string; readonly status: "failed"; readonly error: string }

type RegisteredPlugin = {
  readonly id: string
  readonly source: "builtin" | "external"
  readonly active: boolean
}

type Value = {
  readonly ready: () => boolean
  readonly list: () => ReadonlyArray<State>
  readonly server: () => readonly PluginInfo[]
  readonly registered: () => ReadonlyArray<RegisteredPlugin>
  readonly route: (id: string, name: string) => Page["render"] | undefined
  readonly slots: {
    // A mounted <Slot> instance registers its path; the disposer unregisters.
    readonly register: (path: string) => () => void
    readonly resolved: () => ReturnType<typeof resolveSlots<SlotRender>>
  }
  readonly markdown: () => MarkdownOptions["renderNode"]
  readonly activate: (id: string) => Promise<boolean>
  readonly deactivate: (id: string) => Promise<boolean>
}

type Registration = {
  plugin: Plugin.Definition
  source: RegisteredPlugin["source"]
  target?: string
  version: string
  options?: Readonly<Record<string, any>>
  active: boolean
  routes: Record<string, Page>
  slots: Record<string, RegisteredSlot>
  markdown: Record<string, MarkdownCodeBlockRenderer>
  cleanups: Dispose[]
}

// One entry of the desired plugin generation produced by the resolve phase.
type Desired = Pick<Registration, "plugin" | "source" | "target" | "version" | "options"> & { enabled: boolean }
type Trace = <T>(stage: string, tags: LogTags, task: () => Promise<T>) => Promise<T>

const PluginContext = createContext<Value>()

export function PluginProvider(props: ParentProps<{ packages: PackageSource; directories: PluginDirectories }>) {
  const host = usePluginHost()
  const log = useLog({ component: "plugin" })
  const config = useConfig()
  const lifecycle = useTuiLifecycle()
  const client = useClient()
  const data = useData()
  const trust = useTrust()
  const [serverPlugins, setServerPlugins] = createSignal<readonly PluginInfo[]>([])
  const serverTuiPlugins = createMemo(() =>
    serverPlugins().filter(
      (plugin): plugin is PluginInfo & { readonly source: { readonly type: "package" } | { readonly type: "local" } } =>
        plugin.state.status === "active" &&
        plugin.features.tui === true &&
        (plugin.source.type === "package" || plugin.source.type === "local"),
    ),
  )
  // What the server says the organization restricts. A server that does not report it, or a read that fails, leaves no
  // external plugin to load: built-in plugins still do. Undefined until the first answer, so nothing imports before it.
  const [restrictions, setRestrictions] = createSignal<
    | { readonly allow?: readonly string[]; readonly block?: readonly string[]; readonly organization?: string }
    | "unreadable"
    | undefined
  >(undefined)
  // The skip is logged once per change of the answer, not once per plugin on every reconcile.
  let skippedLogged = false
  const syncRestrictions = () =>
    client.api.config
      .effective({ location: data.location.default() })
      .then(async (effective) => {
        if (effective.plugins === undefined)
          log.warn("the server does not report plugin restrictions, so no external plugin will load")
        skippedLogged = false
        // Absolute selectors are made real once per answer, so one written through a link meets the real path of a target.
        setRestrictions(
          effective.plugins === undefined
            ? "unreadable"
            : {
                ...(await PluginRestriction.real(effective.plugins, (file) => realpath(file).catch(() => file))),
                ...(effective.plugins.organization === undefined ? {} : { organization: effective.plugins.organization }),
              },
        )
      })
      .catch((error) => {
        log.warn("failed to read the plugin restrictions, so no external plugin will load", { error })
        setRestrictions("unreadable")
      })
  const directory = config.path ? path.dirname(config.path) : process.cwd()
  const [store, setStore] = createStore({
    ready: false,
    states: [] as ReadonlyArray<State>,
    registrations: {} as Record<string, Registration>,
  })
  // One save can emit several watch events. Remember setup failures so those
  // events do not repeatedly tear down and restore the last good generation.
  const setupFailures = new Map<string, { version: string; options: Registration["options"]; error: string }>()
  let operationID = 0
  const trace: Trace = (stage, tags, task) => {
    const id = ++operationID
    const started = Date.now()
    log.debug("plugin operation started", { id, stage, ...tags })
    const stalled = setTimeout(
      () => log.warn("plugin operation stalled", { id, stage, elapsedMs: Date.now() - started, ...tags }),
      5_000,
    )
    return task()
      .then(
        (value) => {
          log.debug("plugin operation completed", { id, stage, durationMs: Date.now() - started, ...tags })
          return value
        },
        (error) => {
          log.warn("plugin operation failed", {
            id,
            stage,
            durationMs: Date.now() - started,
            error: errorMessage(error),
            ...tags,
          })
          throw error
        },
      )
      .finally(() => clearTimeout(stalled))
  }
  const markdown = createMarkdownRenderer(() =>
    Object.values(store.registrations).flatMap((registration) => (registration.active ? [registration.markdown] : [])),
  )
  const clearContributions = (id: string) => {
    setStore("registrations", id, "routes", reconcileStore({}))
    setStore("registrations", id, "slots", reconcileStore({}))
    setStore("registrations", id, "markdown", reconcileStore({}))
  }

  const activate = async (id: string) => {
    const item = store.registrations[id]
    if (!item) return false
    await deactivate(id)
    batch(() => {
      clearContributions(id)
      setStore("registrations", id, "cleanups", [])
    })
    const owned: Dispose[] = []
    const context = createPluginContext({
      host,
      id,
      options: item.options,
      owned,
      registry: {
        has: (kind, name) => Boolean(store.registrations[id]?.[kind][name]),
        set: (
          kind: "routes" | "slots" | "markdown",
          name: string,
          value: Page | RegisteredSlot | MarkdownCodeBlockRenderer,
        ) => setStore("registrations", id, kind, name, () => value),
        remove: (kind, name) =>
          setStore(
            "registrations",
            produce((registrations) => {
              if (!registrations[id]) return
              delete registrations[id][kind][name]
            }),
          ),
        active: () => Boolean(store.registrations[id]?.active),
      },
    })
    const cleanup = await trace("setup", { plugin: id, target: item.target }, () =>
      setup(item.plugin, context, owned),
    ).catch((error) => {
      clearContributions(id)
      if (item.target)
        setupFailures.set(item.target, {
          version: item.version,
          options: snapshotOptions(item.options),
          error: errorMessage(error),
        })
      throw error
    })
    if (cleanup) owned.push(async () => cleanup())
    if (item.target && sameGeneration(setupFailures.get(item.target), item)) setupFailures.delete(item.target)
    batch(() => {
      setStore("registrations", id, "cleanups", owned)
      setStore("registrations", id, "active", true)
      setStore("states", (items) =>
        items.map((state) =>
          "id" in state && state.id === id ? { target: state.target, id, status: "active" } : state,
        ),
      )
    })
    return true
  }

  const deactivate = async (id: string) => {
    const item = store.registrations[id]
    if (!item?.active) return false
    const cleanups = [...item.cleanups]
    batch(() => {
      setStore("registrations", id, "active", false)
      setStore("registrations", id, "cleanups", [])
    })
    await trace("cleanup", { plugin: id, target: item.target, cleanups: cleanups.length }, () =>
      disposeAll(cleanups),
    ).finally(() =>
      batch(() => {
        if (store.registrations[id]) {
          clearContributions(id)
        }
        setStore("states", (items) =>
          items.map((state) =>
            "id" in state && state.id === id ? { target: state.target, id, status: "inactive" } : state,
          ),
        )
      }),
    )
    return true
  }

  // Cleanup failures must not stop a swap or teardown, but they should not
  // vanish either: the old generation may still own listeners or intervals.
  const deactivateNoisily = (id: string) =>
    deactivate(id).catch((error) =>
      host.toast.show({ variant: "error", title: "Plugin", message: `${id}: cleanup failed: ${errorMessage(error)}` }),
    )

  // Every lifecycle mutation — reconciles, manual dialog toggles, shutdown —
  // is serialized through one chain so generations can never interleave.
  let loading = Promise.resolve()
  const enqueue = <T,>(task: () => Promise<T>) => {
    const result = loading.catch(() => undefined).then(task)
    loading = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  // Hot-reload local plugin sources: watch the discovery directory and any
  // local entrypoints (see watch.ts for the mechanics), debounced into a
  // serialized reconcile so bursts of events rebuild the generation once.
  let pending: ReturnType<typeof setTimeout> | undefined
  const watcher = createSourceWatcher(() => {
    clearTimeout(pending)
    pending = setTimeout(() => {
      // Observe failures immediately: a plugin cleanup that throws would
      // otherwise surface as an unhandled rejection until the next trigger.
      void enqueue(reconcile).catch(() => undefined)
    }, 100)
  })
  const stopWatching = () => {
    clearTimeout(pending)
    watcher.dispose()
  }
  const sources = createPluginSources(watcher.wait, (message, fields) => log.warn(message, fields), watcher.changed)
  onCleanup(stopWatching)

  // Rebuild the plugin generation as resolve → compare → swap, mirroring the
  // core plugin registry: fold the ordered entries into a desired end state
  // (importing only new or changed sources, before anything running is
  // touched), no-op when the generation is unchanged, and restart only the
  // plugins that differ. Membership or order changes rebuild the whole
  // generation to preserve slot-order semantics.
  // Package resolution failures would otherwise retry a full npm install on
  // every watch event; remember them until the configuration changes.
  const npmFailures = new Map<string, string>()
  // Startup can reconcile several times. Warn once while the same path keeps failing for the same reason.
  let previousSkips = new Map<string, string>()
  let reconciliationID = 0
  const reconcile = async () => {
    const id = ++reconciliationID
    const started = Date.now()
    log.info("plugin reconciliation started", { id })
    // The plugins of a project import into this process, so they are read only while its folder is trusted, and never
    // from a folder above the project's root. Nothing else here depends on the trust: the user's directories and config
    // load either way, and the server's own list already leaves out what the folder keeps. The status is read again
    // first, so that a revoke made since is seen before anything is imported.
    // The decision is made from the answer of that read itself: the shared status may still hold an older one when the
    // read failed, timed out, or was overtaken by a newer read. With no answer, the project's plugins are left out.
    const read = await trust.startup.refresh()
    if (read === undefined) log.warn("project plugins left out: workspace trust could not be read", { id })
    const startup = pluginTrust(read)
    // The project's plugin folders are worked out from the folder the server decided trust for, and only once it is
    // trusted, so a grant made while the terminal UI runs reads them with no restart.
    const listed = await trustedPluginDirectories(props.directories, startup.trusted, startup.root)
    const directories = [...listed.own, ...listed.project]
    const watched = directories.filter((directory) => LinkShare.ofSync(directory) === undefined)
    await trace("watch", { reconciliation: id, directories: watched }, () =>
      Promise.all(watched.map(watcher.wait)).then(() => undefined),
    )
    const discovered = await trace("discover", { reconciliation: id, directories }, () =>
      Promise.all([
        discoverPluginTargets(listed.own),
        discoverPluginTargets(listed.project, pluginRoot(props.directories, startup.root)),
      ]),
    )
    const skipped = new Map<string, string>()
    for (const item of discovered.flatMap((result) => result.skipped)) {
      if (previousSkips.get(item.path) !== item.reason && !skipped.has(item.path))
        log.warn("plugin entry skipped", item)
      skipped.set(item.path, item.reason)
    }
    previousSkips = skipped
    // Discovery admits TUI-only plugins while server inventory carries combined plugins.
    // Their overlap is intentional; explicit configuration remains the final authority.
    const entries = mergePluginTargets(
      [
        ...discovered
          .flatMap((result) => result.targets)
          .map((entry) => ({
            entry,
            install: true,
            optional: true,
          })),
        ...serverTuiPlugins().map((plugin) => ({
          entry: plugin.source.type === "package" ? plugin.source.target : path.dirname(plugin.source.path),
          install: false,
          optional: true,
        })),
        ...(config.data.plugins ?? []).map((entry) => ({ entry, install: true, optional: false })),
      ],
      directory,
    )

    // Resolve: fold entries into one desired generation. A source that fails
    // to import keeps its running previous version and only reports failure.
    const { builtins } = await import("./builtins")
    const desired = new Map<string, Desired>()
    for (const plugin of builtins)
      desired.set(plugin.id, { plugin, source: "builtin", version: "builtin", enabled: true })
    const failures: State[] = []
    for (const source of entries) {
      const entry = source.entry
      const target = typeof entry === "string" ? entry : entry.package
      if (target.startsWith("-")) {
        for (const item of desired.values()) if (matches(target.slice(1), item.plugin.id)) item.enabled = false
        continue
      }

      const selected = [...desired.values()].filter((item) => matches(target, item.plugin.id))
      if (selected.length || target === "*" || target.endsWith(".*") || target.startsWith("orbit.")) {
        for (const item of selected) item.enabled = true
        continue
      }

      const options = typeof entry === "string" ? undefined : entry.options
      const local = localSource(target, directory)
      // The organization's plugin lists are checked in this process, before anything is read, watched, installed or
      // imported: the server's check cannot stop a plugin that only this process loads. Both the trust gate above and
      // this one must pass.
      const limits = restrictions()
      if (limits === undefined || limits === "unreadable") {
        if (!skippedLogged) {
          skippedLogged = true
          log.warn("skipped the external plugins because the plugin restrictions could not be read")
        }
        continue
      }
      const identity = await (local
        ? realpath(fileURLToPath(local)).then(
            (real) => ({ target: real, verified: true }),
            () => ({ target: fileURLToPath(local), verified: false }),
          )
        : PluginRestriction.identify(target))
      if (!PluginRestriction.check(limits, identity).allowed) {
        failures.push({ target, status: "failed", error: managedMessage(limits.organization) })
        continue
      }
      if (
        local &&
        (await stat(local).then(
          (info) => info.isFile(),
          (error) => (isMissingPath(error) ? false : Promise.reject(error)),
        ))
      )
        continue
      // Watch even when the resolve below fails so fixing a broken plugin reloads it.
      if (local) await watcher.add(fileURLToPath(local))
      const previous = Object.values(store.registrations).find((registration) => registration.target === target)
      const memo = local ? undefined : npmFailures.get(target)
      const resolved = memo
        ? { status: "failed" as const, error: memo }
        : await resolvePlugin(
            target,
            local,
            options,
            previous,
            props.packages,
            source.install,
            sources.read,
            trace,
            id,
          ).catch((error) => ({
            status: "failed" as const,
            error: errorMessage(error),
          }))
      if (resolved.status === "unsupported") {
        if (source.optional) continue
        failures.push({ target, status: "unsupported" })
        continue
      }
      if (resolved.status === "failed") {
        if (!local && !previous) npmFailures.set(target, resolved.error)
        failures.push({
          target,
          id: previous?.plugin.id,
          status: "failed",
          error: previous?.active ? `${resolved.error} (previous version still active)` : resolved.error,
        })
        // A copy whose ID the organization has blocked since it started is not kept running by a failed reload.
        if (previous && PluginRestriction.check({ block: limits.block }, { id: previous.plugin.id }).allowed)
          desired.set(previous.plugin.id, toDesired(previous))
        continue
      }
      // An ID is known only once the module is imported, so this stops setup but not the module's top-level code. To
      // stop code from running at all, block the target. Checked for an unchanged plugin too, so a new block takes it down.
      if (!PluginRestriction.check({ block: limits.block }, { id: resolved.plugin.id }).allowed) {
        failures.push({ target, id: resolved.plugin.id, status: "failed", error: managedMessage(limits.organization) })
        continue
      }
      const setupFailure = setupFailures.get(target)
      if (setupFailure && sameGeneration(setupFailure, { version: resolved.version, options }) && previous) {
        failures.push({
          target,
          id: previous.plugin.id,
          status: "failed",
          error: previous.active ? `${setupFailure.error} (previous version still active)` : setupFailure.error,
        })
        desired.set(previous.plugin.id, toDesired(previous))
        continue
      }
      setupFailures.delete(target)
      desired.set(resolved.plugin.id, {
        plugin: resolved.plugin,
        source: "external",
        target,
        version: resolved.version,
        options,
        enabled: true,
      })
    }
    // Every local plugin this generation keeps was read above, so the folders of the others stop being rescued (class 1).
    sources.prune()

    // Compare: unchanged plugins are never touched, and a fully unchanged
    // generation is a no-op, so spurious watch events cost nothing.
    const currentIds = Object.keys(store.registrations)
    const desiredIds = [...desired.keys()]
    const structural =
      currentIds.length !== desiredIds.length || currentIds.some((id, index) => desiredIds[index] !== id)
    if (structural) {
      await Promise.all(
        Object.entries(store.registrations)
          .filter(([, registration]) => registration.active)
          .map(([id]) => deactivateNoisily(id)),
      )
      setStore("registrations", reconcileStore({}))
    }
    const changed = structural
      ? desiredIds
      : desiredIds.filter((id) => {
          const registration = store.registrations[id]!
          const item = desired.get(id)!
          // enabled derives from config directives alone, so config wins over
          // manual dialog toggles on every reconcile — the same semantics
          // config saves had before hot reload existed, just more frequent.
          return !sameGeneration(registration, item) || registration.active !== item.enabled
        })

    // Swap: cleanup failures surface as a toast, never propagate, so one
    // broken plugin cannot take the rest of the generation down.
    const errors = new Map<string, string>()
    for (const id of changed) {
      const item = desired.get(id)!
      const registration = store.registrations[id]
      const replaced = !registration || !sameGeneration(registration, item)
      // Snapshot the running version before it is overwritten: an import
      // failure keeps last-good in the resolve phase, and a setup failure
      // must not cost the previous version either.
      const fallback = replaced && registration ? toDesired(registration) : undefined
      if (replaced) {
        if (registration) await deactivateNoisily(id)
        // In-place replacement keeps the registration's key position, which
        // slot ordering (mode "replace" takes the last one) depends on.
        setStore("registrations", id, toRegistration(item))
      }
      if (!item.enabled) {
        await deactivateNoisily(id)
        continue
      }
      const error = await activate(id).then(() => undefined, errorMessage)
      if (!error) continue
      errors.set(id, error)
      if (!fallback) continue
      setStore("registrations", id, toRegistration(fallback))
      if (!fallback.enabled) continue
      const restored = await activate(id).then(
        () => true,
        () => false,
      )
      if (restored) errors.set(id, `${error} (previous version still active)`)
    }

    const failedTargets = new Set(failures.map((failure) => failure.target))
    const states: State[] = [
      ...[...desired.values()].flatMap((item): State[] => {
        if (item.target === undefined) return []
        // A failed reload keeps this item running; the failure entry covers it.
        if (failedTargets.has(item.target)) return []
        const error = errors.get(item.plugin.id)
        if (error) return [{ target: item.target, id: item.plugin.id, status: "failed", error }]
        const status = store.registrations[item.plugin.id]?.active ? "active" : "inactive"
        return [{ target: item.target, id: item.plugin.id, status }]
      }),
      ...failures,
    ]
    // Surface newly failing plugins; repeated reconciles stay silent.
    for (const state of states)
      if (
        state.status === "failed" &&
        !store.states.some(
          (prev) => prev.status === "failed" && prev.target === state.target && prev.error === state.error,
        )
      )
        host.toast.show({
          variant: "error",
          title: `Plugin failed: ${state.target}`,
          message: "Run /plugins to view details.",
          action: { label: "Open plugins", run: () => host.keymap.dispatch("plugins.list") },
        })
    setStore("states", reconcileStore(states))
    log.info("plugin reconciliation completed", { id, durationMs: Date.now() - started, plugins: desired.size })
  }
  const slotItems = new WeakMap<SlotRender, Claim<SlotRender>>()
  // The mounted slot tree: path -> live <Slot> instance count. Reference
  // counted because the same path can be mounted several times (one composer
  // footer per session tab); a path exists while any instance is mounted.
  const [mounted, setMounted] = createStore<Record<string, number>>({})
  const registerSlot = (slotPath: string) => {
    setMounted(slotPath, (count) => (count ?? 0) + 1)
    return () =>
      setMounted(
        produce((counts) => {
          const count = counts[slotPath]
          if (count && count > 1) counts[slotPath] = count - 1
          else delete counts[slotPath]
        }),
      )
  }
  // Claims come back in enable order: registration-store key order across
  // plugins (generations preserve key positions in place), then registration
  // order within one plugin. The resolver's last-wins rules depend on it.
  const claims = createMemo(() =>
    Object.entries(store.registrations).flatMap(([id, registration]) =>
      Object.entries(registration.active ? registration.slots : {}).map(([key, slot]) => {
        // Rows downstream diff by reference; a stable claim per render
        // function keeps untouched plugins' slot rows (and their state)
        // alive across other plugins' reloads.
        const cached = slotItems.get(slot.render)
        if (cached) return cached
        // Placements are immutable once registered; unwrap the store proxy
        // so resolver reads don't subscribe tracked scopes.
        const item = { key: `${id}/${key}`, plugin: id, placement: unwrap(slot.placement), render: slot.render }
        slotItems.set(slot.render, item)
        return item
      }),
    ),
  )
  // Object.keys tracks the store's keys node only: refcount changes on an
  // already-mounted path (a second tab's composer) skip re-resolution.
  const resolved = createMemo(() => resolveSlots({ paths: new Set(Object.keys(mounted)), claims: claims() }))
  createEffect(
    on(
      // Nothing is imported until the trust status is known, so no project plugin loads in the moment it takes to ask.
      () =>
        trust.startup.settled() && restrictions() !== undefined
          ? JSON.stringify([
              serverTuiPlugins(),
              config.data.plugins ?? [],
              trust.startup.trusted(),
              trust.startup.root(),
              restrictions(),
            ])
          : undefined,
      (key) => {
        if (key === undefined) return
        npmFailures.clear()
        void enqueue(reconcile).then(
          () => setStore("ready", true),
          () => setStore("ready", true),
        )
      },
    ),
  )
  const syncServerPlugins = () =>
    client.api.plugin
      .list({ location: data.location.default() })
      .then((response) => {
        const failed = response.data.filter(
          (plugin) =>
            plugin.state.status === "failed" &&
            !serverPlugins().some(
              (previous) =>
                serverPluginName(previous) === serverPluginName(plugin) && isDeepEqual(previous.state, plugin.state),
            ),
        )
        setServerPlugins(response.data)
        const first = failed[0]
        if (!first) return
        host.toast.show({
          variant: "error",
          title: failed.length === 1 ? `Plugin failed: ${serverPluginName(first)}` : `${failed.length} plugins failed`,
          message:
            (failed.length > 1 ? `${failed.map(serverPluginName).join(", ")}\n` : "") + "Run /plugins to view details.",
          action: { label: "Open plugins", run: () => host.keymap.dispatch("plugins.list") },
        })
      })
      .catch(() => undefined)
  createEffect(
    on(
      () => JSON.stringify(data.location.default()),
      () => void syncServerPlugins(),
    ),
  )
  createEffect(
    on(
      () => JSON.stringify(data.location.default()),
      () => void syncRestrictions(),
    ),
  )
  onCleanup(client.event.on("plugin.updated", syncServerPlugins))
  onCleanup(client.event.on("server.connected", syncServerPlugins))
  onCleanup(client.event.on("server.connected", syncRestrictions))
  onCleanup(client.event.on("config.updated", syncRestrictions))
  onMount(() => {
    let disposing: Promise<void> | undefined
    const dispose = () => {
      if (disposing) return disposing
      stopWatching()
      disposing = loading
        .catch(() => undefined)
        .then(() =>
          Promise.all(
            Object.entries(store.registrations)
              .filter(([, registration]) => registration.active)
              .map(([id]) => deactivate(id).catch(() => undefined)),
          ),
        )
        .then(() => setStore("registrations", reconcileStore({})))
        .finally(sources.dispose)
      return disposing
    }
    const unregister = lifecycle.add(dispose)
    onCleanup(() => {
      unregister()
      void dispose()
    })
  })

  return (
    <PluginContext.Provider
      value={{
        ready: () => store.ready,
        list: () => store.states,
        server: serverPlugins,
        registered: () =>
          Object.entries(store.registrations).map(([id, plugin]) => ({
            id,
            source: plugin.source,
            active: plugin.active,
          })),
        route: (id, name) => store.registrations[id]?.routes[name]?.render,
        slots: { register: registerSlot, resolved },
        markdown,
        // Manual dialog toggles join the same chain as reconciles so a
        // toggle mid-reload cannot mix registrations across generations.
        activate: (id) => enqueue(() => activate(id)),
        deactivate: (id) => enqueue(() => deactivate(id)),
      }}
    >
      {props.children}
    </PluginContext.Provider>
  )
}

function serverPluginName(plugin: PluginInfo) {
  return (
    plugin.id ??
    (plugin.source.type === "package"
      ? plugin.source.target
      : plugin.source.type === "local"
        ? plugin.source.path
        : plugin.source.type)
  )
}

async function disposeAll(cleanups: Dispose[]) {
  const failures: unknown[] = []
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch((error) => failures.push(error))
  if (failures.length) throw failures[0]
}

async function setup(plugin: Plugin.Definition, context: Plugin.Context, owned: Dispose[]) {
  try {
    return await plugin.setup(context)
  } catch (error) {
    await disposeAll(owned).catch(() => undefined)
    throw error
  }
}

const managedMessage = (organization?: string) =>
  organization === undefined ? "Blocked by managed settings" : `Blocked by ${organization}'s managed settings`

function matches(selector: string, id: string) {
  return selector === "*" || selector === id || (selector.endsWith(".*") && id.startsWith(selector.slice(0, -1)))
}

async function resolvePlugin(
  spec: string,
  local: URL | undefined,
  options: Readonly<Record<string, any>> | undefined,
  previous: Registration | undefined,
  packages: PackageSource,
  install: boolean,
  readSource: ReturnType<typeof createPluginSources>["read"],
  trace: Trace,
  reconciliation: number,
) {
  // Package entrypoints never change within a session, so a loaded previous
  // version needs no re-resolution (which could otherwise hit npm).
  if (!local && previous && sameOptions(previous.options, options))
    return { status: "unchanged" as const, plugin: previous.plugin, version: previous.version }
  const target = local
    ? { directory: fileURLToPath(local) }
    : await trace("prepare", { reconciliation, target: spec, install }, () => packages.prepare(spec, install))
  const resolved = Host.resolve(target)
  const entrypoint = resolved.tui
  if (!entrypoint) return { status: "unsupported" as const }
  // Every entry the resolver took (server and rpc too, which this process never imports) must stay in the folder, and
  // so must each link the resolver passes over because it loops: the server asks the same of the same files, so a
  // folder it leaves out, global or project, is left out here before an entry is read (classes 3, 4 and 12). The tui
  // entry is among those files, so what a link leads out of a project's folder to is refused here as well.
  if (
    local &&
    (await linkEscapes(
      fileURLToPath(local),
      Object.values(resolved)
        .filter((entry) => entry !== undefined)
        .map((entry) => fileURLToPath(entry)),
    ))
  )
    throw new Error(`Plugin entry loops or leads out of its folder: ${spec}`)
  // Content remains stable across the several mtimes one save may expose to
  // filesystem watchers, while the generation keeps reverted modules fresh.
  let source = local
    ? await trace("read", { reconciliation, target: spec, entrypoint }, () =>
        readSource(entrypoint, fileURLToPath(local)),
      )
    : {
        version: entrypoint,
        module: await trace("load", { reconciliation, target: spec, entrypoint }, () => Host.load(entrypoint)),
      }
  while (true) {
    const version = source.version
    if (previous && previous.version === version && sameOptions(previous.options, options))
      return { status: "unchanged" as const, plugin: previous.plugin, version }
    const mod = source.module
    if (local) {
      const observed = await readSource(entrypoint, fileURLToPath(local))
      // In-place saves can change the file between hashing and import. Retry
      // so setup always runs under the generation of the imported bytes.
      if (version !== observed.version) {
        source = observed
        continue
      }
    }
    if (typeof mod !== "object" || mod === null || !("default" in mod) || !isPlugin(mod.default))
      throw new Error(`Invalid V2 TUI plugin module: ${spec}`)
    return { status: "loaded" as const, plugin: mod.default, version }
  }
}

const linkEscapes = (directory: string, files: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    return yield* EntryLinks.escapes(fs, directory, files)
  }).pipe(Effect.provide(LayerNode.compile(FSUtil.node)), Effect.provide(Logger.layer([])), Effect.runPromise)

function toRegistration(item: Desired): Registration {
  return {
    plugin: item.plugin,
    source: item.source,
    target: item.target,
    version: item.version,
    options: snapshotOptions(item.options),
    active: false,
    routes: {},
    slots: {},
    markdown: {},
    cleanups: [],
  }
}

function toDesired(item: Registration): Desired {
  return {
    plugin: item.plugin,
    source: item.source,
    target: item.target,
    version: item.version,
    options: item.options,
    enabled: item.active,
  }
}

function sameOptions(a: Registration["options"], b: Registration["options"]) {
  return isDeepEqual(a ?? null, b ?? null)
}

function sameGeneration(
  a: Pick<Registration, "version" | "options"> | undefined,
  b: Pick<Registration, "version" | "options">,
) {
  return a?.version === b.version && sameOptions(a.options, b.options)
}

function snapshotOptions(options: Registration["options"]) {
  return options ? structuredClone(unwrap(options)) : undefined
}

function isPlugin(value: unknown): value is Plugin.Definition {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    "setup" in value &&
    typeof value.setup === "function"
  )
}

export function usePlugin() {
  const value = useContext(PluginContext)
  if (!value) throw new Error("PluginProvider is missing")
  return value
}
