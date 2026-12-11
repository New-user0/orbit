export * as Npm from "./npm.js"

import path from "path"
import { createHash, randomUUID } from "node:crypto"
import { Clock, Effect, Exit, Schema, Context, Layer, Option, FileSystem, Scope } from "effect"
import { FSUtil } from "./fs-util.js"
import { Global } from "./global.js"
import { EffectFlock } from "./effect-flock.js"
import { makeGlobalNode } from "./effect/app-node.js"
import { filesystem } from "./effect/app-node-platform.js"
import { LayerNode } from "./effect/layer-node.js"
import { makeRuntime } from "./effect/runtime.js"
import { NpmConfig } from "./npm-config.js"

export class InstallFailedError extends Schema.TaggedError<InstallFailedError>()("NpmInstallFailedError", {
  add: Schema.Array(Schema.String).pipe(Schema.optional),
  dir: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface Package {
  readonly directory: string
  readonly name: string
  readonly version?: string
  readonly revision?: string
}

export interface Interface {
  readonly add: (pkg: string) => Effect.Effect<Package, InstallFailedError | EffectFlock.LockError>
  readonly resolve: (pkg: string) => Effect.Effect<Package>
  readonly check: (pkg: string) => Effect.Effect<boolean, InstallFailedError>
  readonly update: (pkg: string) => Effect.Effect<Package, InstallFailedError | EffectFlock.LockError>
  readonly which: (pkg: string, bin?: string) => Effect.Effect<string | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Npm") {}

const illegal = process.platform === "win32" ? new Set(["<", ">", ":", '"', "|", "?", "*"]) : undefined

export function sanitize(pkg: string) {
  if (!illegal) return pkg
  return Array.from(pkg, (char) => (illegal.has(char) || char.charCodeAt(0) < 32 ? "_" : char)).join("")
}

export async function isRegistryPackage(pkg: string) {
  return (await parse(pkg))?.type === "registry"
}

/** The package name of a registry spec (a version, range or tag), without the version; undefined for any other spec. */
export async function registryName(pkg: string) {
  const target = await parse(pkg)
  return target?.type === "registry" ? target.name : undefined
}

export async function isInstallablePackage(pkg: string) {
  return (await parse(pkg)) !== undefined
}

export async function cacheKey(pkg: string) {
  return key(pkg, await parse(pkg))
}

type Target =
  | { readonly type: "registry"; readonly name: string; readonly spec: string; readonly mutable: boolean }
  | { readonly type: "git"; readonly name?: string; readonly slug: string; readonly mutable: boolean }

async function parse(pkg: string): Promise<Target | undefined> {
  const { default: npa } = await import("npm-package-arg")
  try {
    const result = npa(pkg)
    if (result.type === "git") {
      return {
        type: "git",
        ...(result.name ? { name: result.name } : {}),
        slug: gitSlug(pkg),
        mutable: !isCommit(result.gitCommittish),
      }
    }
    if (!result.name || !["version", "range", "tag"].includes(result.type)) return
    return {
      type: "registry",
      name: result.name,
      spec: result.raw === result.name ? "latest" : result.rawSpec,
      mutable: result.type !== "version",
    }
  } catch {
    return
  }
}

function key(pkg: string, target: Target | undefined) {
  if (target?.type === "git")
    return `git-${target.slug}-${createHash("sha256").update(pkg).digest("hex").slice(0, 12)}`
  if (target?.type === "registry") return sanitize(`${target.name}@${target.spec}`)
  return sanitize(pkg)
}

function gitSlug(pkg: string) {
  const target = (() => {
    try {
      return decodeURIComponent(pkg.split("#")[0])
    } catch {
      return pkg.split("#")[0]
    }
  })()
  return (
    target
      .replace(/\.git$/i, "")
      .split(/[/:\\]/)
      .at(-1)
      ?.replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repository"
  )
}

interface ArboristNode {
  name: string
  path: string
  realpath: string
  isLink: boolean
}

interface ArboristTree {
  edgesOut: Map<string, { to?: ArboristNode }>
  inventory: { values(): IterableIterator<ArboristNode> }
}

const PackageJson = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  version: Schema.optional(Schema.String),
})

const PackageLock = Schema.Struct({
  packages: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ resolved: Schema.optional(Schema.String) }))),
})

const retention = 7 * 24 * 60 * 60 * 1_000
const stagingRetention = 60 * 60 * 1_000

// How long an install that was interrupted may go on holding its folder's lock. Interrupting an install aborts its
// registry fetches, so npm's fetch timeout plays no part: what may go on is what the abort is not known to stop, a Git
// spec's clone and Arborist's extraction and writes into the staging folder. Ten minutes holds the clone of a large
// plugin repository over a slow link and the extraction of its dependencies; an install still running after it is
// stuck, not slow. Past it the lock is let go with one log line: each install stages in a folder of its own, so a later
// install never meets the files of the one still running.
export const SETTLE_LIMIT = 600_000

// How much longer than `settleLimit` an install waits for its folder's lock, so that one waiting behind an interrupted
// install is let in when `settle` lets go of the lock at the bound, rather than giving up first (EffectFlock's own wait
// is 300 s).
export const LOCK_MARGIN = 60_000

export interface ReifyInput {
  readonly dir: string
  readonly options: Record<string, unknown>
  readonly add: string[]
  readonly update?: boolean
}

// What runs an install, how long an interrupted one may hold its folder's lock, and how much longer than that an
// install waits for the lock: Arborist, `SETTLE_LIMIT` and `LOCK_MARGIN`. Only tests replace them (core's npm.test.ts,
// with an install that ignores the abort).
export const Runner = Context.Reference<{
  readonly reify: (input: ReifyInput, signal: AbortSignal) => Promise<unknown>
  readonly settleLimit: number
  readonly lockMargin: number
}>("@orbit/Npm/Runner", {
  defaultValue: () => ({ reify: arboristReify, settleLimit: SETTLE_LIMIT, lockMargin: LOCK_MARGIN }),
})

async function arboristReify(input: ReifyInput, signal: AbortSignal) {
  const { Arborist } = await import("@npmcli/arborist")
  // Arborist hands the signal to every registry fetch (pacote and npm-registry-fetch), which core's npm.test.ts pins.
  // pacote also passes its options, the signal among them, on to @npmcli/git, which passes them to
  // `child_process.spawn`; whether that stops a Git clone is not verified, and `SETTLE_LIMIT` bounds an install the
  // abort does not stop.
  const arborist = new Arborist({
    ...input.options,
    signal,
    path: input.dir,
    binLinks: true,
    progress: false,
    savePrefix: "",
    ignoreScripts: true,
  })
  return arborist.reify({ ...input.options, add: input.add, update: input.update, save: true, saveType: "prod" })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const afs = yield* FSUtil.Service
    const global = yield* Global.Service
    const fs = yield* FileSystem.FileSystem
    const flock = yield* EffectFlock.Service
    // The scope of the service: an interrupted install's lock is let go in a fiber of its own here (`settle`), which
    // the service's end also ends.
    const scope = yield* Scope.Scope
    const directory = (pkg: string, target: Target | undefined) => path.join(global.cache, "npm", key(pkg, target))
    const generations = Effect.fnUntraced(function* (dir: string) {
      return yield* fs.readDirectory(dir).pipe(
        Effect.orElseSucceed(() => [] as string[]),
        Effect.map((entries) =>
          entries
            .filter((entry) => /^\d+$/.test(entry))
            .toSorted((a, b) => Number(a) - Number(b)),
        ),
      )
    })
    const current = Effect.fnUntraced(function* (dir: string) {
      const latest = (yield* generations(dir)).at(-1)
      return latest ? path.join(dir, latest) : undefined
    })
    const mkdir = (dir: string) =>
      fs.makeDirectory(dir, { recursive: true }).pipe(
        Effect.mapError((cause) => new InstallFailedError({ dir, cause })),
      )
    const remove = (target: string, dir: string) =>
      fs.remove(target, { recursive: true, force: true }).pipe(
        Effect.mapError((cause) => new InstallFailedError({ dir, cause })),
      )
    const rename = (from: string, to: string, dir: string) =>
      fs.rename(from, to).pipe(Effect.mapError((cause) => new InstallFailedError({ dir, cause })))
    const installedName = Effect.fnUntraced(function* (pkg: string, dir: string, target?: Target) {
      if (target?.name) return target.name
      const manifest = yield* afs
        .readJson(path.join(dir, "package.json"))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)), Effect.option)
      if (Option.isSome(manifest)) {
        const name = Object.keys(manifest.value.dependencies ?? {})[0]
        if (name) return name
      }
      return pkg
    })
    const installedRevision = Effect.fnUntraced(function* (root: string, name: string, target: Target) {
      const dir = path.join(root, "node_modules", name)
      if (target.type === "registry") {
        const manifest = yield* afs
          .readJson(path.join(dir, "package.json"))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)), Effect.option)
        return Option.isSome(manifest) ? manifest.value.version : undefined
      }
      for (const file of [path.join(root, "package-lock.json"), path.join(root, "node_modules", ".package-lock.json")]) {
        const lock = yield* afs
          .readJson(file)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageLock)), Effect.option)
        const revision = gitRevision(
          Option.isSome(lock) ? lock.value.packages?.[`node_modules/${name}`]?.resolved : undefined,
        )
        if (revision) return revision
      }
    })
    const metadata = Effect.fnUntraced(function* (root: string, name: string, dir: string, target: Target | undefined) {
      const manifest = yield* afs
        .readJson(path.join(dir, "package.json"))
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(PackageJson)), Effect.option)
      const manifestVersion = Option.isSome(manifest) ? manifest.value.version : undefined
      const revision = target ? (yield* installedRevision(root, name, target)) ?? manifestVersion : undefined
      const version = target?.type === "git" ? revision : manifestVersion
      return {
        directory: dir,
        name,
        ...(version ? { version } : {}),
        ...(revision ? { revision } : {}),
      }
    })
    const reify = (
      input: { dir: string; config?: string; add?: string[]; update?: boolean },
      running: { settled?: Promise<void> },
    ) =>
      Effect.gen(function* () {
        const add = input.add ?? []
        const options = {
          ...(yield* NpmConfig.load(input.config ?? input.dir)),
          ...(input.update ? { preferOnline: true, noGitRevCache: true } : {}),
          // Audit reports are unused here, but Arborist waits for them before completing an install.
          audit: false,
        }
        const runner = yield* Runner
        // An interrupted install (a trust revoke, or the server's end, ends the activation that started it) aborts the
        // signal, which stops Arborist's fetches, and returns at once. It leaves behind what Arborist has yet to
        // settle, and the caller keeps the install folder's lock until then (`settle`), so a second install of the
        // package never runs beside the first one's fetches and writes (docs/known-failures.md, stall-228s).
        return yield* Effect.callback<ArboristTree, InstallFailedError>((resume, signal) => {
          const settling = runner.reify({ dir: input.dir, options, add, update: input.update }, signal)
          settling.then(
            // Arborist's own types know less of the tree than ArboristTree reads.
            (tree) => resume(Effect.succeed(tree as ArboristTree)),
            (cause) => resume(Effect.fail(new InstallFailedError({ cause, add, dir: input.dir }))),
          )
          return Effect.sync(() => {
            running.settled = settling.then(
              () => undefined,
              () => undefined,
            )
          })
        })
      }).pipe(
        Effect.withSpan("Npm.reify", {
          attributes: input,
        }),
      )

    // Waits, in a fiber of the service's scope, until the interrupted install's Arborist has settled or `settleLimit`
    // has passed, removes its staging folder and lets go of the folder's lock. The interrupter does not wait for it.
    const settle = (input: { settled: Promise<void>; staging: string; dir: string; lock: Scope.Closeable }) =>
      Effect.gen(function* () {
        const runner = yield* Runner
        const settled = yield* Effect.promise(() => input.settled).pipe(Effect.timeoutOption(runner.settleLimit))
        if (Option.isNone(settled))
          yield* Effect.logWarning(
            `An interrupted package install in ${input.dir} is still running after ${runner.settleLimit} ms; its lock is let go`,
          )
        yield* remove(input.staging, input.dir).pipe(Effect.ignore)
      }).pipe(Effect.ensuring(Scope.close(input.lock, Exit.void)), Effect.forkIn(scope), Effect.asVoid)

    const install = Effect.fnUntraced(function* (
      pkg: string,
      target: Target | undefined,
      dir: string,
      update: boolean,
    ) {
      // The folder's lock lives in a scope of its own: an install that ends or fails lets go of it with its own scope,
      // and one interrupted while Arborist still runs hands it to `settle`.
      const lock = yield* Scope.make()
      const running: { settled?: Promise<void>; staging?: string } = {}
      yield* Effect.addFinalizer(() =>
        running.settled === undefined || running.staging === undefined
          ? Scope.close(lock, Exit.void)
          : settle({ settled: running.settled, staging: running.staging, dir, lock }),
      )
      const runner = yield* Runner
      yield* flock
        .acquire(`npm-install:${dir}`, undefined, { timeoutMs: runner.settleLimit + runner.lockMargin })
        .pipe(Scope.provide(lock))
      const active = yield* current(dir)
      const name = yield* installedName(pkg, active ?? dir, target)
      if (active && !update && (yield* afs.existsSafe(path.join(active, "node_modules", name)))) {
        return yield* metadata(active, name, path.join(active, "node_modules", name), target)
      }

      yield* mkdir(dir)
      const startedAt = yield* Clock.currentTimeMillis
      // Arborist keys lockfile entries relative to the root's real path. When the cache
      // directory is reached through a symlink (macOS `/var` → `/private/var`, a linked
      // XDG cache), the keys become `../../…` paths that installedRevision never finds,
      // so Git checks report "not installed" and updates go undetected. Stage under the
      // resolved directory so the root path and real path agree.
      const root = yield* fs.realPath(dir).pipe(Effect.mapError((cause) => new InstallFailedError({ dir, cause })))
      const staging = path.join(root, `.staging-${startedAt}-${randomUUID()}`)
      running.staging = staging
      const staged = yield* Effect.gen(function* () {
        const tree = yield* reify({ dir: staging, config: dir, add: [pkg], update }, running)
        const installed = tree.edgesOut.values().next().value?.to
        const installedNameValue = installed?.name ?? (yield* installedName(pkg, staging, target))
        const result = yield* metadata(
          staging,
          installedNameValue,
          installed?.path ?? path.join(staging, "node_modules", installedNameValue),
          target,
        )
        if (!installed && !(yield* afs.isDir(result.directory)))
          return yield* new InstallFailedError({ add: [pkg], dir: staging })
        const links =
          process.platform === "win32"
            ? Array.from(tree.inventory.values()).filter(
                (node) => node.isLink && FSUtil.contains(staging, node.path) && FSUtil.contains(staging, node.realpath),
              )
            : []
        return { result, links }
      }).pipe(
        // An install interrupted while Arborist still runs leaves its staging folder to `settle`, which removes it once
        // Arborist has stopped writing there.
        Effect.onError(() => (running.settled === undefined ? remove(staging, dir).pipe(Effect.ignore) : Effect.void)),
      )

      if (active) {
        const activeEntry = yield* metadata(active, name, path.join(active, "node_modules", name), target)
        if (activeEntry.revision && activeEntry.revision === staged.result.revision) {
          yield* remove(staging, dir)
          return activeEntry
        }
      }

      const completedAt = yield* Clock.currentTimeMillis
      const newest = Number((yield* generations(dir)).at(-1) ?? 0)
      const generation = path.join(dir, String(Math.max(completedAt, newest + 1)))
      // Windows junctions use absolute targets, so rebase internal links before publishing the generation.
      if (staged.links.length > 0) {
        const { unlink, symlink } = yield* Effect.promise(() => import("node:fs/promises"))
        yield* Effect.forEach(
          staged.links,
          (link) =>
            Effect.tryPromise({
              try: async () => {
                await unlink(link.path)
                await symlink(path.join(generation, path.relative(staging, link.realpath)), link.path, "junction")
              },
              catch: (cause) => new InstallFailedError({ dir, cause }),
            }),
          { discard: true },
        ).pipe(Effect.onError(() => remove(staging, dir).pipe(Effect.ignore)))
      }
      yield* rename(staging, generation, dir)
      return { ...staged.result, directory: path.join(generation, "node_modules", staged.result.name) }
    })

    const collect = Effect.fnUntraced(function* (dir: string) {
      const now = yield* Clock.currentTimeMillis
      const completed = yield* generations(dir)
      const keep = new Set(completed.slice(-2))
      const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => [] as string[]))
      yield* Effect.forEach(
        entries,
        (name) => {
          const timestamp = /^\d+$/.test(name)
            ? Number(name)
            : Number(name.match(/^\.staging-(\d+)-/)?.[1] ?? Number.NaN)
          const maximumAge = name.startsWith(".staging-") ? stagingRetention : retention
          if (!Number.isFinite(timestamp) || keep.has(name) || now - timestamp <= maximumAge) return Effect.void
          return remove(path.join(dir, name), dir).pipe(
            Effect.catchCause((cause) => Effect.logWarning("failed to remove stale npm generation", { dir, name, cause })),
          )
        },
        { concurrency: "unbounded", discard: true },
      )
    })

    const add = Effect.fn("Npm.add")(function* (pkg: string) {
      const target = yield* Effect.promise(() => parse(pkg))
      const dir = directory(pkg, target)
      return yield* install(pkg, target, dir, false)
    }, Effect.scoped)

    const resolve = Effect.fn("Npm.resolve")(function* (pkg: string) {
      const target = yield* Effect.promise(() => parse(pkg))
      const root = directory(pkg, target)
      const generation = yield* current(root)
      const name = yield* installedName(pkg, generation ?? root, target)
      const dir = path.join(generation ?? root, "node_modules", name)
      if (!(yield* afs.existsSafe(dir))) return { directory: dir, name }
      return yield* metadata(generation ?? root, name, dir, target)
    })

    const check = Effect.fn("Npm.check")(function* (pkg: string) {
      const target = yield* Effect.promise(() => parse(pkg))
      const root = directory(pkg, target)
      if (!target)
        return yield* new InstallFailedError({
          dir: root,
          cause: new Error("Package checks only support registry and Git package specs"),
        })
      if (!target.mutable) return false
      const generation = yield* current(root)
      const name = yield* installedName(pkg, generation ?? root, target)
      const installed = generation ? yield* installedRevision(generation, name, target) : undefined
      if (!installed)
        return yield* new InstallFailedError({ dir: root, cause: new Error(`Package is not installed: ${pkg}`) })
      const { manifest, resolve } = yield* Effect.promise(() => import("pacote"))
      const options = { ...(yield* NpmConfig.load(root)), preferOnline: true, noGitRevCache: true, ignoreScripts: true }
      const available = yield* Effect.tryPromise({
        try: async () =>
          target.type === "git" ? gitRevision(await resolve(pkg, options)) : (await manifest(pkg, options)).version,
        catch: (cause) => new InstallFailedError({ dir: root, cause }),
      })
      if (!available)
        return yield* new InstallFailedError({ dir: root, cause: new Error(`Package revision not found: ${pkg}`) })
      return installed !== available
    })

    const update = Effect.fn("Npm.update")(function* (pkg: string) {
      const target = yield* Effect.promise(() => parse(pkg))
      const dir = directory(pkg, target)
      if (!target)
        return yield* new InstallFailedError({
          dir,
          cause: new Error("Package updates only support registry and Git package specs"),
        })
      if (!target.mutable) return yield* add(pkg)
      const installed = yield* install(pkg, target, dir, true)
      yield* collect(dir)
      return installed
    }, Effect.scoped)

    const which = Effect.fn("Npm.which")(function* (pkg: string, bin?: string) {
      const target = yield* Effect.promise(() => parse(pkg))
      const root = directory(pkg, target)

      const pick = Effect.fnUntraced(function* (dir: string) {
        const binDir = path.join(dir, "node_modules", ".bin")
        const files = yield* fs.readDirectory(binDir).pipe(Effect.orElseSucceed(() => [] as string[]))

        if (files.length === 0) return Option.none<string>()
        // Caller picked a specific bin (e.g. pyright exposes both `pyright` and
        // `pyright-langserver`); trust the hint if the package provides it.
        if (bin) return files.includes(bin) ? Option.some(path.join(binDir, bin)) : Option.none<string>()
        if (files.length === 1) return Option.some(path.join(binDir, files[0]))

        const packageName = target?.name ?? pkg
        const pkgJson = yield* afs.readJson(path.join(dir, "node_modules", packageName, "package.json")).pipe(Effect.option)

        if (Option.isSome(pkgJson)) {
          const parsed = pkgJson.value as { bin?: string | Record<string, string> }
          if (parsed?.bin) {
            const unscoped = packageName.startsWith("@") ? packageName.split("/")[1] : packageName
            const parsedBin = parsed.bin
            if (typeof parsedBin === "string") return Option.some(path.join(binDir, unscoped))
            const keys = Object.keys(parsedBin)
            const selected = parsedBin[unscoped] ? unscoped : keys[0]
            return selected ? Option.some(path.join(binDir, selected)) : Option.none<string>()
          }
        }

        return Option.some(path.join(binDir, files[0]))
      })

      return Option.getOrUndefined(
        yield* Effect.gen(function* () {
          const generation = yield* current(root)
          const selected = generation ? yield* pick(generation) : Option.none<string>()
          if (Option.isSome(selected)) return selected

          yield* add(pkg)

          const installed = yield* current(root)
          if (!installed) return Option.none<string>()
          return yield* pick(installed)
        }).pipe(
          Effect.scoped,
          Effect.orElseSucceed(() => Option.none<string>()),
        ),
      )
    })

    return Service.of({
      add,
      resolve,
      check,
      update,
      which,
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer: layer,
  deps: [FSUtil.node, Global.node, filesystem, EffectFlock.node],
})

const { runPromise } = makeRuntime(Service, LayerNode.compile(node))

export async function add(...args: Parameters<Interface["add"]>) {
  return runPromise((svc) => svc.add(...args))
}

export async function resolve(...args: Parameters<Interface["resolve"]>) {
  return runPromise((svc) => svc.resolve(...args))
}

export async function check(...args: Parameters<Interface["check"]>) {
  return runPromise((svc) => svc.check(...args))
}

export async function update(...args: Parameters<Interface["update"]>) {
  return runPromise((svc) => svc.update(...args))
}

export async function which(...args: Parameters<Interface["which"]>) {
  return runPromise((svc) => svc.which(...args))
}

function gitRevision(resolved: string | undefined) {
  return resolved?.match(/#([a-f0-9]{40}|[a-f0-9]{64})(?=::|$)/i)?.[1]
}

function isCommit(value: string | null | undefined) {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value ?? "")
}
