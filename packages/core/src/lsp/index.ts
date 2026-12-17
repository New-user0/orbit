export * as Lsp from "./index.js"

import { isRecord } from "@orbit/ai/utils/record"
import { ConfigLSP } from "@orbit/schema/config/lsp"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Context, Effect, Layer, Schedule, Schema } from "effect"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import path from "path"
import { Config } from "../config.js"
import { ConfigEnv } from "../config/env.js"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { ProjectTrust } from "../project-trust.js"
import { RelativePath } from "../schema.js"
import { which } from "@orbit/util/which"
import { LspClient } from "./client.js"

/**
 * Language servers for the files a Location edits. Servers come from the `lsp` config and from built-in definitions
 * whose command is already on PATH; nothing is downloaded. Each server starts the first time a matching file needs
 * it and stops with the Location. `lsp: false` turns them all off. None starts while the Location's project is not
 * trusted: a language server reads the folder's own code, and several of them run it. A file outside the project is
 * served only when the folder that owns it is trusted too (`ProjectTrust.trustedAt`). Programs are found on PATH only.
 */

export type Diagnostic = LspClient.Diagnostic

/** Why language servers stay off for a file, in the words every answer about it uses. */
export const REFUSED = {
  untrusted: "Language servers stay off until this folder is trusted.",
  outside: "Language servers stay off for a file whose folder is not trusted.",
} as const

export type Refusal = keyof typeof REFUSED

/** `code` is the JSON-RPC error code when the server itself answered with an error. */
export class Error extends Schema.TaggedError<Error>()("Lsp.Error", {
  message: Schema.String,
  code: Schema.optionalKey(Schema.Number),
}) {}

// The server is still working out its project and asks the client to try again.
const CONTENT_MODIFIED = -32801
// Up to three silent retries, 0.5 s, 1 s and 2 s apart.
const retrySchedule = Schedule.max([Schedule.exponential("500 millis"), Schedule.recurs(3)])
// The paths one `git check-ignore` is asked about.
const IGNORE_BATCH = 50
// A server is only sent files up to this size.
const MAX_FILE_BYTES = 10_000_000

export interface Server {
  readonly id: string
  readonly command: readonly string[]
  readonly extensions: readonly string[]
  readonly env?: Record<string, string>
  readonly initialization?: Record<string, unknown>
}

export const BUILT_IN: readonly Server[] = [
  {
    id: "typescript",
    command: ["typescript-language-server", "--stdio"],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  },
  { id: "pyright", command: ["pyright-langserver", "--stdio"], extensions: [".py", ".pyi"] },
  { id: "gopls", command: ["gopls"], extensions: [".go"] },
  { id: "rust-analyzer", command: ["rust-analyzer"], extensions: [".rs"] },
]

export interface Interface {
  /**
   * Diagnostics for each file that has a language server, keyed by absolute path. With `save`, each server is also told
   * its file was saved; only edits that reached the disk say so, so a read-only query never does. With `background`, a
   * file whose server is not running yet is not waited for: the start, the read, the sync and the save go on in the
   * Location's scope and the file comes back with an empty list, to be read later through `current`. A server that is
   * already running is waited for briefly, as without it.
   */
  readonly diagnostics: (
    files: readonly string[],
    options?: { readonly save?: boolean; readonly background?: boolean },
  ) => Effect.Effect<Record<string, Diagnostic[]>>
  /**
   * `diagnostics` for one file, waited for, or why language servers stay off for it: this folder is not trusted, or the
   * folder that owns the file is not. `items` is unset when no language server handles the file.
   */
  readonly diagnose: (
    file: string,
  ) => Effect.Effect<{ readonly refused: Refusal } | { readonly items: Diagnostic[] | undefined }>
  /**
   * The last diagnostics each of these files was published, from servers that are still running, found by the file's
   * real path. It never starts a server, syncs a file or waits, and gives nothing while the folder is not trusted. Each
   * file's own folder is asked again, so a file whose folder was revoked since it was synced gives nothing.
   */
  readonly current: (files: readonly string[]) => Effect.Effect<Record<string, Diagnostic[]>>
  /** Sends a request about a file to its language server. The document is added to the params. */
  readonly request: (method: string, file: string, params: Record<string, unknown>) => Effect.Effect<unknown, Error>
  /**
   * Sends a request that names no document, such as a workspace symbol search. The file is opened first, so a
   * project-aware server loads the project it belongs to, and it chooses the server; the params go out as given.
   */
  readonly send: (method: string, file: string, params: Record<string, unknown>) => Effect.Effect<unknown, Error>
  /**
   * The files among these absolute paths that git ignores in the Location's repository. A tracked file is never
   * ignored. git is asked about 50 paths at a time, and a check that fails ignores nothing of its own 50 only. A
   * Location outside a repository, and any other failure, ignore nothing.
   */
  readonly ignored: (files: readonly string[]) => Effect.Effect<ReadonlySet<string>>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Lsp") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const location = yield* Location.Service
    const trust = yield* ProjectTrust.Service
    const spawner = yield* ChildProcessSpawner
    const git = yield* Git.Service
    const scope = yield* Effect.scope
    // One start attempt per server; a server that fails to start stays off until the Location reloads. A server that
    // exits after it started leaves both maps, so the next file that needs it starts a new one.
    const clients = new Map<string, Promise<LspClient.Client | undefined>>()
    // The servers that finished starting, so a read of what they published never starts or waits for one.
    // Each one keeps the extensions it was chosen for, so `current` answers without reading config or scanning PATH.
    const running = new Map<string, { readonly client: LspClient.Client; readonly extensions: readonly string[] }>()
    yield* Effect.addFinalizer(() =>
      Effect.promise(() =>
        Promise.all(
          [...clients.values()].map((pending) => pending.then((client) => client?.shutdown()).catch(() => undefined)),
        ),
      ),
    )

    const servers = Effect.fn("Lsp.servers")(function* () {
      const configured = Config.latest(yield* config.entries(), "lsp")
      if (configured === false) return []
      const overrides = typeof configured === "object" ? configured : {}
      const custom = Object.entries(overrides).flatMap(([id, entry]) =>
        Schema.is(ConfigLSP.Server)(entry) && !entry.disabled && entry.extensions
          ? [
              {
                id,
                command: entry.command,
                extensions: entry.extensions,
                env: entry.env,
                initialization: entry.initialization,
              },
            ]
          : [],
      )
      // A built-in starts from the path that `which` found on PATH, never from its bare name.
      const builtIn = BUILT_IN.filter((server) => !(server.id in overrides)).flatMap((server) => {
        const found = which(server.command[0]!)
        return found === null ? [] : [{ ...server, command: [found, ...server.command.slice(1)] }]
      })
      return [...custom, ...builtIn]
    })

    const serverFor = Effect.fnUntraced(function* (file: string) {
      return (yield* servers()).find((item) => item.extensions.includes(path.extname(file).toLowerCase()))
    })

    const start = Effect.fnUntraced(function* (server: Server) {
      const pending =
        clients.get(server.id) ??
        // The settings' `env` sits under the server's own variables.
        LspClient.start({
          ...server,
          env: ConfigEnv.applyTo(
            ConfigEnv.applyTo(
              {},
              location.workspaceID === undefined ? ConfigEnv.resolve(yield* config.entries()) : {},
            ),
            server.env ?? {},
          ),
          root: location.project.directory,
          spawner,
        })
          .then((started) => {
            running.set(server.id, { client: started, extensions: server.extensions })
            void started.exited.then(() => {
              if (running.get(server.id)?.client === started) running.delete(server.id)
              if (clients.get(server.id) === pending) clients.delete(server.id)
            })
            return started
          })
          .catch((error: unknown) => {
            console.warn(`language server ${server.id} failed to start`, error)
            return undefined
          })
      clients.set(server.id, pending)
      return yield* Effect.promise(() => pending)
    })

    const client = Effect.fnUntraced(function* (file: string) {
      const server = yield* serverFor(file)
      return server ? yield* start(server) : undefined
    })

    // Files that were refused, so that one the drain asks about at every step is reported once (class 7).
    const skipped = new Set<string>()

    // A server reads the configuration near the file it is told about, and several of them run it, so a file outside the
    // project needs its own folder to be trusted too. A refused file is skipped. An allowed one gives its real long
    // path, the key that what a server publishes for it is filed under, whichever spelling it was asked by. A file that
    // is not there keeps its own spelling. One whose real path the system refuses (a folder it may not read) is skipped
    // too, so it costs only itself and never the other files of a drain (class 7).
    const allowed = Effect.fnUntraced(function* (file: string) {
      if (!(yield* trust.trustedAt(file)))
        return yield* skip(file, "language server skipped a file whose folder is not trusted")
      return yield* fs.real(file).pipe(
        Effect.map((real) => FSUtil.normalizePath(real ?? path.resolve(file))),
        Effect.catch((error) => skip(file, "language server skipped a file whose real path cannot be read", { error })),
      )
    })

    const skip = Effect.fnUntraced(function* (file: string, message: string, detail: Record<string, unknown> = {}) {
      if (skipped.has(file)) return undefined
      skipped.add(file)
      yield* Effect.logWarning(message, { file, ...detail })
      return undefined
    })

    // Why language servers stay off for a file, or its real path when they may serve it.
    const refusal = Effect.fnUntraced(function* (file: string) {
      if (!(yield* trust.trusted())) return { refused: "untrusted" as const }
      const real = yield* allowed(file)
      return real === undefined ? { refused: "outside" as const } : { real }
    })

    // The one path every request takes, so `send` cannot drift from `request` on trust, size or retry.
    const ask = Effect.fnUntraced(function* (
      method: string,
      file: string,
      params: Record<string, unknown>,
      document: boolean,
    ) {
      const decided = yield* refusal(file)
      if (decided.refused !== undefined) return yield* new Error({ message: REFUSED[decided.refused] })
      const server = yield* serverFor(file)
      if (!server)
        return yield* new Error({ message: `No language server is available for ${path.basename(file)}.` })
      // The size and the read come before the server starts, so a file it would refuse never starts one.
      const size = yield* fs.stat(file).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.orElseSucceed(() => 0),
      )
      if (size > MAX_FILE_BYTES)
        return yield* new Error({
          message: `${path.basename(file)} is ${Math.ceil(size / 1_000_000)} MB; language servers are only sent files up to 10 MB.`,
        })
      const text = yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))
      if (text === undefined) return yield* new Error({ message: `Cannot read ${file}.` })
      const target = yield* start(server)
      if (!target) return yield* new Error({ message: `No language server is available for ${path.basename(file)}.` })
      const failed = (cause: unknown) =>
        new Error({
          message: `${target.id} could not answer: ${String(cause)}`,
          ...(isRecord(cause) && typeof cause.code === "number" ? { code: cause.code } : {}),
        })
      // The document is sent once. Only the request is retried, so a retry never sends the text again.
      const uri = yield* Effect.tryPromise({ try: () => target.open(file, text), catch: failed })
      return yield* Effect.tryPromise({
        try: () => target.send(method, document ? { textDocument: { uri }, ...params } : params),
        catch: failed,
      }).pipe(Effect.retry({ schedule: retrySchedule, while: (error) => error.code === CONTENT_MODIFIED }))
    })

    // Starts the file's server if needed, sends the file and waits briefly for what the server publishes. Unset when no
    // server handles the file or it cannot be read.
    const check = Effect.fnUntraced(function* (file: string, real: string, options?: { readonly save?: boolean }) {
      const target = yield* client(file)
      const text = target ? yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined)) : undefined
      if (!target || text === undefined) return undefined
      return yield* Effect.promise(() => target.diagnostics(file, text, { ...options, real }).catch(() => []))
    })

    // One file's diagnostics, or why language servers stay off for it.
    const diagnose = Effect.fnUntraced(function* (
      file: string,
      options?: { readonly save?: boolean; readonly background?: boolean },
    ) {
      const decided = yield* refusal(file)
      if (decided.refused !== undefined) return { refused: decided.refused }
      const server = options?.background ? yield* serverFor(file) : undefined
      if (server === undefined || running.has(server.id)) return { items: yield* check(file, decided.real, options) }
      // A cold start can take many seconds. It goes on in the Location's scope, which stops it with the Location, and
      // the caller reads the result later through `current`.
      yield* check(file, decided.real, options).pipe(Effect.ignoreCause, Effect.forkIn(scope))
      return { items: [] as Diagnostic[] }
    })

    return Service.of({
      diagnostics: Effect.fn("Lsp.diagnostics")(
        function* (files, options) {
          const found = yield* Effect.forEach(
            files,
            (file) =>
              diagnose(file, options).pipe(
                Effect.map((answer) =>
                  "items" in answer && answer.items !== undefined ? [[file, answer.items] as const] : [],
                ),
              ),
            { concurrency: "unbounded" },
          )
          return Object.fromEntries(found.flat())
        },
        Effect.orElseSucceed(() => ({})),
      ),
      diagnose: Effect.fn("Lsp.diagnose")(
        function* (file) {
          return yield* diagnose(file)
        },
        Effect.orElseSucceed(() => ({ items: undefined })),
      ),
      current: Effect.fn("Lsp.current")(
        function* (files) {
          if (!(yield* trust.trusted())) return {}
          const found = yield* Effect.forEach(files, (file) =>
            Effect.gen(function* () {
              // Asked now, not when the file was synced, so a revoke in between takes effect at this read.
              const real = yield* allowed(file)
              if (real === undefined) return []
              const extension = path.extname(file).toLowerCase()
              const items = [...running.values()]
                .filter((entry) => entry.extensions.includes(extension))
                .map((entry) => entry.client.current(real))
                .find((published) => published !== undefined)
              return items === undefined ? [] : [[file, items] as const]
            }),
            // Each file waits on the file system for its own decision, so the files of one step are asked together.
            { concurrency: "unbounded" },
          )
          return Object.fromEntries(found.flat())
        },
        Effect.orElseSucceed(() => ({})),
      ),
      request: Effect.fn("Lsp.request")(function* (method, file, params) {
        return yield* ask(method, file, params, true)
      }),
      send: Effect.fn("Lsp.send")(function* (method, file, params) {
        return yield* ask(method, file, params, false)
      }),
      ignored: Effect.fn("Lsp.ignored")(
        function* (files) {
          // git runs in this folder's repository, so the folder has to be trusted first, and it is the repository in the
          // project's folder, which the decision covers, never one above it or one that its `.git` names elsewhere.
          if (!(yield* trust.git(location.project.directory))) return new Set<string>()
          const repository = yield* git.repo.discover(location.project.directory).pipe(Effect.timeout("5 seconds"))
          if (!repository || files.length === 0) return new Set<string>()
          // git reports the real worktree, while results use the Location's own spelling (a junction, a link or a
          // subst drive). The worktree is re-spelled the way the Location spells it, so a path anywhere in the
          // repository, not only under the Location, is compared in its own spelling.
          const real = yield* fs.resolve(location.directory)
          const spelled = path.resolve(location.directory, path.relative(real, repository.worktree))
          // A path outside the worktree is not asked about: git would refuse the whole batch.
          const inside = files.flatMap((file) => {
            const within = path.relative(spelled, file)
            const relative = outside(within) ? path.relative(repository.worktree, file) : within
            return relative === "" || outside(relative)
              ? []
              : [{ file, relative: RelativePath.make(relative.split(path.sep).join("/")) }]
          })
          // Each check gets `IGNORE_BATCH` paths and its own time limit. A check that fails or runs out of time hides
          // nothing of its own batch, and the other batches still count: a path git refuses, such as one in a nested
          // repository, fails its whole check.
          const batches = Array.from({ length: Math.ceil(inside.length / IGNORE_BATCH) }, (_, index) =>
            inside.slice(index * IGNORE_BATCH, (index + 1) * IGNORE_BATCH),
          )
          const hidden = yield* Effect.forEach(batches, (batch) =>
            git.index.ignored({ repository, paths: batch.map((item) => item.relative), tracked: "keep" }).pipe(
              Effect.timeout("5 seconds"),
              Effect.map((answered) => batch.filter((item) => answered.has(item.relative)).map((item) => item.file)),
              Effect.catch((error) =>
                Effect.logDebug("git ignore check failed; showing every result of its batch", error).pipe(
                  Effect.as([]),
                ),
              ),
            ),
          )
          return new Set(hidden.flat())
        },
        // A check that fails shows every result. Defects and interruption still surface.
        Effect.catch((error) =>
          Effect.logDebug("git ignore check failed; showing every result", error).pipe(
            Effect.as(new Set<string>() as ReadonlySet<string>),
          ),
        ),
      ),
    })
  }),
)

// A relative path that leaves its base: `..` itself, `../x`, or another drive. A folder named `..cache` stays inside.
const outside = (relative: string) =>
  relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, FSUtil.node, Git.node, Location.node, ProjectTrust.node, CrossSpawnSpawner.node],
})
