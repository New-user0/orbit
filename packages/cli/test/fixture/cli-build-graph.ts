// Builds the CLI's source graph the way script/build.ts does, with its own plugins, external names and splitting, and
// without `compile`, then posts what verifyExternals, verifySimulationGraph and verifyRuntimeRequires answered for it.
// verify-externals.test.ts runs it in a Worker with a deadline, because the bundle is large.
import path from "node:path"
import type { BunPlugin } from "bun"
import { buildExternal, buildPlugins } from "../../script/build-plugins"
import { verifyRuntimeRequires } from "../../script/runtime-requires"
import { verifyExternals, verifySimulationGraph } from "../../script/verify-artifact"

declare var self: Worker

const cli = path.resolve(import.meta.dir, "../..")

// The release build installs the native package of every platform first (`bun install --os="*" --cpu="*"`) and bundles
// each one. A test install holds only the package of this platform, so the others are bundled as empty modules here
// instead of failing the build: what each one imports is the same native library on every platform.
const otherPlatforms: BunPlugin = {
  name: "other-platform-packages",
  setup(build) {
    build.onResolve({ filter: /^@opentui\/core-/ }, (args) =>
      installed(args.path, args.resolveDir) ? undefined : { path: args.path, namespace: "other-platform-package" },
    )
    build.onLoad({ filter: /.*/, namespace: "other-platform-package" }, () => ({ contents: "", loader: "js" }))
  },
}

function installed(name: string, from: string) {
  try {
    Bun.resolveSync(name, from)
    return true
  } catch {
    return false
  }
}

self.onmessage = async (event: MessageEvent<{ outdir: string }>) => {
  const graph = buildPlugins({ os: process.platform, arch: process.arch })
  const result = await Bun.build({
    entrypoints: [path.join(cli, "src/index.ts")],
    tsconfig: path.join(cli, "tsconfig.json"),
    plugins: [otherPlatforms, ...graph.plugins],
    external: buildExternal,
    format: "esm",
    target: "bun",
    splitting: true,
    metafile: true,
    outdir: event.data.outdir,
  })
  if (!result.success) return postMessage({ error: result.logs.map(String).join("\n") })
  const checks = [
    () => verifyExternals(result.metafile!, buildExternal),
    () => verifySimulationGraph(graph.simulationInputs),
    () => verifyRuntimeRequires(graph.replacedRuntimeRequires),
  ]
  const errors = checks.flatMap((check) => {
    try {
      check()
      return []
    } catch (error) {
      return [String(error)]
    }
  })
  postMessage({ error: errors.length ? errors.join("\n") : undefined })
}
