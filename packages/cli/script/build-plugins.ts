import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import type { BunPlugin } from "bun"
import { runtimeRequires } from "./runtime-requires"

const solidPlugin = createSolidTransformPlugin()

/** The names the CLI build leaves external. Each one is also in `leftToRuntime`, which says why that is safe. */
export const buildExternal = ["node-gyp"]

/**
 * The plugins that build.ts bundles the CLI with for one target, and the sets they fill while the build runs, which
 * verifySimulationGraph and verifyRuntimeRequires check after it.
 */
export function buildPlugins(target: { os: string; arch: string; abi?: "musl" }) {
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
    plugins: [solidPlugin, parcelWatcherPlugin, simulationGraphPlugin, runtimeRequires(replacedRuntimeRequires)],
    simulationInputs,
    replacedRuntimeRequires,
  }
}
