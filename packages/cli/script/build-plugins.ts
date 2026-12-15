import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import type { BuildConfig, BunPlugin, OnResolveCallback, OnResolveResult, PluginBuilder, PluginConstraints } from "bun"
import { runtimeRequires } from "./runtime-requires"

const solidPlugin = createSolidTransformPlugin()

/** The names the CLI build leaves external. Each one is also in `leftToRuntime`, which says why that is safe. */
export const buildExternal = ["node-gyp"]

/**
 * The plugins that build.ts bundles the CLI with for one target, and the sets they fill while the build runs, which
 * verifySimulationGraph and verifyRuntimeRequires check after it. `before` runs ahead of them (the test graph's
 * stand-in for the packages of other platforms) and is held to the same rule (`refuseExternals`).
 */
export function buildPlugins(target: { os: string; arch: string; abi?: "musl" }, before: BunPlugin[] = []) {
  const simulationInputs = new Set<string>()
  const replacedRuntimeRequires = new Set<string>()
  const simulationGraphPlugin: BunPlugin = {
    name: "orbit-simulation-graph",
    setup(build) {
      build.onLoad(
        { filter: /packages[/\\]simulation[/\\]src[/\\](frontend[/\\](simulation|server)|control-server)\.ts$/ },
        (args) => void simulationInputs.add(args.path),
      )
    },
  }
  const parcelWatcherPackage = `@parcel/watcher-${target.os}-${target.arch}${target.os === "linux" ? `-${target.abi ?? "glibc"}` : ""}`
  const parcelWatcherPlugin: BunPlugin = {
    name: "parcel-watcher-binding",
    setup(build) {
      build.onLoad({ filter: /filesystem[/\\]watcher-binding\.ts$/ }, () => ({
        contents: `export default () => require(${JSON.stringify(parcelWatcherPackage)})`,
        loader: "js",
      }))
    },
  }
  return {
    plugins: refuseExternals([
      ...before,
      solidPlugin,
      parcelWatcherPlugin,
      simulationGraphPlugin,
      runtimeRequires(replacedRuntimeRequires),
    ]),
    simulationInputs,
    replacedRuntimeRequires,
  }
}

/**
 * The plugins, each given a builder that fails the build on the ways a plugin can leave a name to the runtime without
 * the build's `external` option: an `onResolve` result marked `external`, and a change to `external` through `config`
 * or `initialOptions`, which Bun still reads after the plugins' `onStart` callbacks. The metafile records a static
 * import made external either way just as it records one that the bundler dropped, so verifyExternals, which is told
 * only of the `external` option, could not fail it. A name the build must leave external goes in `buildExternal`.
 */
export function refuseExternals(plugins: BunPlugin[]): BunPlugin[] {
  return plugins.map((plugin) => ({ ...plugin, setup: (build) => plugin.setup(refusing(build, plugin.name)) }))
}

// Bun's builder also holds the options as `initialOptions`, for plugins written for esbuild.
type Builder = PluginBuilder & { initialOptions: BuildConfig }

function refusing(build: PluginBuilder, plugin: string) {
  const refuse = (result: OnResolveResult | undefined | null) => {
    if (result?.external)
      throw new Error(`Build plugin ${plugin} leaves ${result.path} to the runtime: name it in buildExternal instead`)
    return result
  }
  const proxy: PluginBuilder = new Proxy(build as Builder, {
    get(target, key) {
      // A frozen copy: a plugin that changes the build's options fails where it does so, and Bun never sees the change.
      if (key === "config" || key === "initialOptions") return frozen(target[key])
      if (key === "onResolve")
        return (constraints: PluginConstraints, callback: OnResolveCallback) => {
          target.onResolve(constraints, (args) => {
            const result = callback(args)
            return result instanceof Promise ? result.then(refuse) : refuse(result)
          })
          return proxy
        }
      const value: unknown = target[key as keyof Builder]
      if (typeof value !== "function") return value
      // Each registration returns the builder, so a chained one goes through this proxy too.
      return (...args: unknown[]) => {
        const result = value.apply(target, args)
        return result === target ? proxy : result
      }
    },
  })
  return proxy
}

function frozen(options: BuildConfig) {
  return Object.freeze({ ...options, external: Object.freeze([...(options.external ?? [])]) })
}
