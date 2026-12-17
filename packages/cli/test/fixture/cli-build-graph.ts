// Builds the CLI's source graph the way script/build.ts does, with its own plugins, external names and splitting, and
// without `compile`, then posts what verifyExternals, verifyRuntimeLookups, verifySimulationGraph and
// verifyRuntimeRequires answered for it, and each entry of lookupsInDependencies that holds no lookup of the graph. verify-externals.test.ts runs it in a Worker with a deadline, because the
// bundle is large. The output folder comes as the last of the Worker's `argv`, which the Worker holds from its start: a
// message posted to it before its module has set a handler would be dropped, and the row would wait out its deadline.
import path from "node:path"
import type { BunPlugin } from "bun"
import { buildExternal, buildPlugins } from "../../script/build-plugins"
import { lookupsInDependencies, verifyRuntimeRequires } from "../../script/runtime-requires"
import { verifyRuntimeLookups } from "../../script/runtime-lookups"
import { verifyExternals, verifySimulationGraph } from "../../script/verify-artifact"

const cli = path.resolve(import.meta.dir, "../..")

// The release build installs the native package of every platform first (`bun install --os="*" --cpu="*"`) and bundles
// each one. A test install holds only the package of this platform, so the others are bundled as an empty file here
// instead of failing the build: what each one imports is the same native library on every platform. The empty module
// is a file in the output folder, because verifyRuntimeLookups fails an input it cannot read. It runs ahead of the
// release plugins and through the same `refuseExternals` as they do.
const otherPlatforms = (empty: string): BunPlugin => ({
  name: "other-platform-packages",
  setup(build) {
    build.onResolve({ filter: /^@opentui\/core-/ }, (args) =>
      installed(args.path, args.resolveDir) ? undefined : { path: empty },
    )
  },
})

// The answer also lists the inputs of the bundle, so a row can check that a file the binary needs is bundled.
check(process.argv.at(-1)!).then(
  (answer) => postMessage(answer),
  (error) => postMessage({ error: String(error) }),
)

async function check(outdir: string) {
  const empty = path.join(outdir, "other-platform-package.js")
  await Bun.write(empty, "")
  const graph = buildPlugins({ os: process.platform, arch: process.arch }, [otherPlatforms(empty)])
  const result = await Bun.build({
    entrypoints: [path.join(cli, "src/index.ts")],
    tsconfig: path.join(cli, "tsconfig.json"),
    plugins: graph.plugins,
    external: buildExternal,
    format: "esm",
    target: "bun",
    splitting: true,
    metafile: true,
    outdir: path.join(outdir, "out"),
  })
  if (!result.success) return { error: result.logs.map(String).join("\n") }
  const errors = (
    await Promise.all(
      [
        async () => verifyExternals(result.metafile!, buildExternal),
        // Every entry of the table holds a lookup of the graph, so an entry stays only while its lookup does.
        async () => {
          const held = await verifyRuntimeLookups(result.metafile!)
          const unused = lookupsInDependencies.filter((entry) => !held.has(entry))
          if (unused.length > 0)
            throw new Error(`No input holds: ${unused.map((entry) => `${entry.lookup} (${entry.input})`).join(", ")}`)
        },
        async () => verifySimulationGraph(graph.simulationInputs),
        async () => verifyRuntimeRequires(graph.replacedRuntimeRequires),
      ].map((verify) =>
        verify().then(
          () => [],
          (error: unknown) => [String(error)],
        ),
      ),
    )
  ).flat()
  return { error: errors.length ? errors.join("\n") : undefined, inputs: Object.keys(result.metafile!.inputs) }
}

function installed(name: string, from: string) {
  try {
    Bun.resolveSync(name, from)
    return true
  } catch {
    return false
  }
}
