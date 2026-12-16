import { realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { FSUtil } from "@orbit/util/fs-util"
import { resolveModule } from "@orbit/util/runtime-import"
import { packageName } from "./source.package.js"

// Bun caches failed lookups, even when it saw only part of an install. For new or changed misses inside
// registered plugin folders, a fresh Bun process resolves a batch with the original import conditions.
// Only an entry inside a candidate package can refresh the loader's own listings (classes 1 and 4).

// The real path of each registered folder, with how many registrations hold it: two loaders can read the same plugin.
const registered = new Map<string, number>()

/** Registers a plugin folder by its real path, which it returns; `undefined` when the folder cannot be resolved. */
export function register(folder: string) {
  const real = realPath(folder)
  if (real !== undefined) registered.set(real, (registered.get(real) ?? 0) + 1)
  return real
}

/** Drops one registration of a folder, given as the real path `register` returned. */
export function unregister(folder: string) {
  const count = registered.get(folder) ?? 0
  if (count > 1) return void registered.set(folder, count - 1)
  registered.delete(folder)
}

export function folders() {
  return [...registered.keys()]
}

/** Matches STALL_LIMIT.plugin. Starting a program can wait out the 228 s disk stall in runner-stall.ts. */
export const RECHECK_LIMIT = 460_000

let children = 0

/** Number of recheck children started by this process. */
export function starts() {
  return children
}

export type Request = { specifier: string; importer: string; kind: Bun.ImportKind }
export type Warn = (message: string, fields: Record<string, unknown>) => void

// The leading import makes Bun evaluate -e as ESM. Bun.resolveSync uses the importer's node_modules here.
const script = `import { createRequire } from "node:module"
import { dirname } from "node:path"
const requests = await Bun.stdin.json()
console.log(JSON.stringify(requests.map(({ specifier, importer, kind }) => {
  try {
    return kind === "require-call" || kind === "require-resolve"
      ? createRequire(importer).resolve(specifier)
      : Bun.resolveSync(specifier, dirname(importer))
  } catch {
    return null
  }
})))`

/** Ask a fresh Bun for each missed package in order. A failed pass leaves all its requests missing. */
export async function recheck(misses: readonly Request[], options: { warn: Warn; limit?: number }) {
  if (!misses.length) return []
  const { AppProcess } = await import("@orbit/util/process")
  const { LayerNode } = await import("@orbit/util/effect/layer-node")
  const { Effect, Exit, Logger, Option, Schema } = await import("effect")
  const { ChildProcess } = await import("effect/unstable/process")
  // Ignore bunfig.toml preloads and .env files in the importer's folder (class 10).
  // Without --no-install a missing name can cause a registry request.
  const command = ChildProcess.make(
    process.execPath,
    [`--config=${os.devNull}`, "--no-env-file", "--no-install", "-e", script],
    {
      cwd: path.dirname(misses[0].importer),
      // A compiled executable must run the script as Bun.
      env: { BUN_BE_BUN: "1" },
      extendEnv: true,
    },
  )
  const result = await Effect.gen(function* () {
    const app = yield* AppProcess.Service
    children++
    return yield* app.run(command, {
      timeout: options.limit ?? RECHECK_LIMIT,
      stdin: JSON.stringify(misses.map(({ specifier, importer, kind }) => ({ specifier, importer, kind }))),
    })
  }).pipe(Effect.provide(LayerNode.compile(AppProcess.node)), Effect.provide(Logger.layer([])), Effect.runPromiseExit)

  const count = misses.length
  const decode = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Array(Schema.NullOr(Schema.String)).check(Schema.isLengthBetween(count, count))),
  )
  const answers =
    Exit.isSuccess(result) &&
    result.value.exitCode === 0 &&
    Option.getOrUndefined(decode(result.value.stdout.toString()))
  if (!answers) {
    const reason = Exit.isFailure(result) ? "spawn failed or timed out" : "nonzero exit or invalid response"
    options.warn("Plugin package recheck failed", { count, reason })
    return misses.map(() => undefined)
  }
  return answers.map((file) =>
    file && path.isAbsolute(file) && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined,
  )
}

/** Show Bun the installed entry and its manifest before retrying the bare name in this process. */
export function refresh({ specifier, importer }: Request, entry: string) {
  const candidates = packageFolders(specifier, importer)
  const real = realPath(entry)
  const index = candidates.findIndex((candidate) => {
    const folder = realPath(candidate)
    return folder && real && FSUtil.contains(folder, real)
  })
  if (index < 0) return false
  const from = path.dirname(importer)
  attempt(entry, from)
  attempt(path.join(candidates[index], "package.json"), from)
  // Bun can also cache the absence of node_modules itself. Refresh from the install down to the importer.
  for (const candidate of candidates.slice(0, index + 1).reverse()) {
    attempt(path.dirname(specifier.startsWith("@") ? path.dirname(candidate) : candidate), from)
  }
  return true
}

/** Both resolution and install watches follow these candidates, nearest first, even across package.json files. */
export function packageFolders(specifier: string, importer: string) {
  const name = packageName(specifier)
  if (name === undefined || !rescues(importer)) return []
  return walk(path.dirname(importer)).map((directory) => path.join(directory, "node_modules", name))
}

/** Whether the importer's real path is inside a registered plugin folder. */
export function rescues(file: string) {
  const real = realPath(file)
  return real !== undefined && folders().some((folder) => FSUtil.contains(folder, real))
}

// A folder and those above it, for as long as each is inside a registered folder by its real path. Bun keeps a listing
// by the folder as it spells it, so the folders keep the importer's spelling. A registered folder can be the root of
// the file system, where the walk ends at the root.
function walk(directory: string): string[] {
  if (!rescues(directory)) return []
  const parent = path.dirname(directory)
  return [directory, ...(parent === directory ? [] : walk(parent))]
}

// Bun's resolver, through the lookup the build holds for the plugins Orbit loads on purpose. A builtin module, which no
// loader asks about, has no file and gives `undefined`.
function attempt(specifier: string, from: string) {
  try {
    return fileURLToPath(resolveModule(specifier, from))
  } catch {
    return undefined
  }
}

function realPath(file: string) {
  try {
    return realpathSync.native(file)
  } catch {
    return undefined
  }
}
