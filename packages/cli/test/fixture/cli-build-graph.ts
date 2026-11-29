// Builds the CLI's source graph the way script/build.ts does, with its own plugins, external names and splitting, and
// without `compile`, then posts what verifyExternals, verifySimulationGraph and verifyRuntimeRequires answered for it.
// verify-externals.test.ts runs it in a Worker with a deadline, because the bundle is large.
import path from "node:path"
import type { BunPlugin } from "bun"
import { verifyRuntimeRequires } from "../../script/runtime-requires"
import { verifySimulationGraph } from "../../script/verify-artifact"
import { buildGraph, verifyExternals } from "./externals-api"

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

self.onmessage = (event: MessageEvent<{ outdir: string }>) =>
  check(event.data.outdir).then(
    (error) => postMessage({ error }),
    (error) => postMessage({ error: String(error) }),
  )

async function check(outdir: string) {
  const build = await buildGraph()
  const graph = build.buildPlugins({ os: process.platform, arch: process.arch })
  const result = await Bun.build({
    entrypoints: [path.join(cli, "src/index.ts")],
    tsconfig: path.join(cli, "tsconfig.json"),
    plugins: [otherPlatforms, ...graph.plugins],
    external: build.buildExternal,
    format: "esm",
    target: "bun",
    splitting: true,
    metafile: true,
    outdir,
  })
  if (!result.success) return result.logs.map(String).join("\n")
  const errors = [
    () => verifyExternals(result.metafile!, build.buildExternal),
    () => verifySimulationGraph(graph.simulationInputs),
    () => verifyRuntimeRequires(graph.replacedRuntimeRequires),
  ].flatMap((verify) => {
    try {
      verify()
      return []
    } catch (error) {
      return [String(error)]
    }
  })
  return errors.length ? errors.join("\n") : undefined
}

function installed(name: string, from: string) {
  try {
    Bun.resolveSync(name, from)
    return true
  } catch {
    return false
  }
}
