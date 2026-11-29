// verify-externals.test.ts and cli-build-graph.ts read what sweep-m6-b-build adds to the build scripts through the
// module objects, typed here, so that they typecheck before those names exist and each test fails on its own.
import path from "node:path"
import type { BuildMetafile, BunPlugin } from "bun"

const artifact: {
  verifyArtifact: (target: string) => Promise<void>
  verifyExternals?: (metafile: BuildMetafile, external?: string[]) => void
  leftToRuntime?: readonly { name: string; reason: string }[]
} = await import("../../script/verify-artifact")

/** The names the build may leave to the runtime, each with the reason it loads no code from the folder. */
export const leftToRuntime = artifact.leftToRuntime ?? []

/** Fails when the build leaves a name to the runtime that is not a chunk, a built-in or in `leftToRuntime`. */
export function verifyExternals(metafile: BuildMetafile, external?: string[]) {
  if (!artifact.verifyExternals) throw new Error("script/verify-artifact.ts exports no verifyExternals")
  artifact.verifyExternals(metafile, external)
}

/** The plugin list and external names that script/build.ts builds the CLI with, for one target. */
export async function buildGraph(): Promise<{
  buildExternal: string[]
  buildPlugins: (target: { os: string; arch: string; abi?: "musl" }) => {
    plugins: BunPlugin[]
    simulationInputs: Set<string>
    replacedRuntimeRequires: Set<string>
  }
}> {
  return import(path.join(import.meta.dir, "../../script/build-plugins.ts"))
}
