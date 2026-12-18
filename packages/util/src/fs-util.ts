import path, { dirname, isAbsolute, join, relative, sep } from "path"
import { realpathSync } from "fs"
import { lstat, readdir, realpath } from "fs/promises"
import { lookup } from "mime-types"
import { Context, Effect, FileSystem, Layer, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import { Glob } from "./glob.js"
import { LinkShare } from "./link-share.js"
import { fullyAbsolutePath } from "./path.js"
import { serviceUse } from "./effect/service-use.js"
import { makeGlobalNode } from "./effect/app-node.js"
import { filesystem } from "./effect/app-node-platform.js"

export namespace FSUtil {
  export class FileSystemError extends Schema.TaggedError<FileSystemError>()("FileSystemError", {
    method: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    override get message() {
      const detail = this.cause instanceof Error ? this.cause.message : this.cause && String(this.cause)
      return `Filesystem operation failed: ${this.method}${detail ? `: ${detail}` : ""}`
    }
  }

  export type Error = PlatformError | FileSystemError

  export interface DirEntry {
    readonly name: string
    readonly type: "file" | "directory" | "symlink" | "other"
  }

  export interface UpOptions {
    readonly targets: string[]
    readonly start: string
    readonly stop?: string
    readonly mode?: "all" | "first"
    /** Only match regular files or directories (following symlinks). By default any existing path matches. */
    readonly type?: "file" | "directory"
  }

  export interface Interface extends FileSystem.FileSystem {
    readonly isDir: (path: string) => Effect.Effect<boolean>
    readonly isFile: (path: string) => Effect.Effect<boolean>
    readonly existsSafe: (path: string) => Effect.Effect<boolean>
    readonly readFileStringSafe: (path: string) => Effect.Effect<string | undefined, Error>
    readonly readJson: (path: string) => Effect.Effect<unknown, Error>
    readonly writeJson: (path: string, data: unknown, mode?: number) => Effect.Effect<void, Error>
    readonly ensureDir: (path: string) => Effect.Effect<void, Error>
    readonly writeWithDirs: (path: string, content: string | Uint8Array, mode?: number) => Effect.Effect<void, Error>
    readonly readDirectoryEntries: (path: string) => Effect.Effect<DirEntry[], Error>
    readonly resolve: (path: string) => Effect.Effect<string>
    /**
     * The real path the system gives for `path` (`realpath` without the part-by-part walk): every link followed and, on
     * Windows, the case and 8.3 short names the disk uses. A path that is not there answers `undefined`; any other
     * failure, such as a name the disk refuses, is an error.
     */
    readonly real: (path: string) => Effect.Effect<string | undefined, Error>
    readonly findUp: (target: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly up: (options: UpOptions) => Effect.Effect<string[], Error>
    readonly globUp: (pattern: string, start: string, stop?: string) => Effect.Effect<string[], Error>
    readonly scan: (pattern: string, options?: Glob.Options) => Effect.Effect<string[], Error>
    readonly globMatch: (pattern: string, filepath: string) => boolean
  }

  export class Service extends Context.Service<Service, Interface>()("@orbit/FSUtil") {}

  export const use = serviceUse(Service)

  // Exported so simulation can wrap this layer and override the methods that
  // bypass the injected FileSystem (readDirectoryEntries, scan, globUp).
  export const layer = Layer.effect(
    Service,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const existsSafe = Effect.fn("FileSystem.existsSafe")(function* (path: string) {
        return yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
      })

      const readFileStringSafe = Effect.fn("FileSystem.readFileStringSafe")(function* (path: string) {
        return yield* fs.readFileString(path).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
          Effect.catchReason("PlatformError", "PermissionDenied", () => Effect.undefined),
        )
      })

      const isDir = Effect.fn("FileSystem.isDir")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "Directory"
      })

      const isFile = Effect.fn("FileSystem.isFile")(function* (path: string) {
        const info = yield* fs.stat(path).pipe(Effect.catch(() => Effect.void))
        return info?.type === "File"
      })

      const readDirectoryEntries = Effect.fn("FileSystem.readDirectoryEntries")(function* (dirPath: string) {
        return yield* Effect.tryPromise({
          try: async () => {
            const entries = await readdir(dirPath, { withFileTypes: true })
            return entries.map(
              (e): DirEntry => ({
                name: e.name,
                type: e.isDirectory() ? "directory" : e.isSymbolicLink() ? "symlink" : e.isFile() ? "file" : "other",
              }),
            )
          },
          catch: (cause) => new FileSystemError({ method: "readDirectoryEntries", cause }),
        })
      })

      const resolve = Effect.fn("FileSystem.resolve")(function* (input: string) {
        const resolved = path.resolve(windowsPath(input))
        const real = yield* fs.realPath(resolved).pipe(
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(resolved)),
          Effect.orDie,
        )
        return yield* Effect.promise(() => longNames(real))
      })

      const real = Effect.fn("FileSystem.real")(function* (file: string) {
        // Bun answers the asynchronous `realpath` from the system, as `realpathSync.native`, without blocking the thread.
        return yield* Effect.tryPromise({
          try: () => realpath(file),
          catch: (cause) => new FileSystemError({ method: "real", cause }),
        }).pipe(
          Effect.catchIf(
            (error) =>
              error.cause instanceof Error &&
              "code" in error.cause &&
              (error.cause.code === "ENOENT" || error.cause.code === "ENOTDIR"),
            () => Effect.succeed(undefined),
          ),
        )
      })

      const readJson = Effect.fn("FileSystem.readJson")(function* (path: string) {
        const text = yield* fs.readFileString(path)
        return yield* Effect.try({
          try: () => JSON.parse(text),
          catch: (cause) => new FileSystemError({ method: "readJson", cause }),
        })
      })

      const writeJson = Effect.fn("FileSystem.writeJson")(function* (path: string, data: unknown, mode?: number) {
        const content = JSON.stringify(data, null, 2)
        yield* fs.writeFileString(path, content)
        if (mode) yield* fs.chmod(path, mode)
      })

      const ensureDir = Effect.fn("FileSystem.ensureDir")(function* (path: string) {
        yield* fs.makeDirectory(path, { recursive: true }).pipe(
          // Bun on Windows can throw EEXIST here despite recursive mode.
          // https://github.com/oven-sh/bun/issues/21901
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            (error) => isDir(path).pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(error)))),
          ),
        )
      })

      const writeWithDirs = Effect.fn("FileSystem.writeWithDirs")(function* (
        path: string,
        content: string | Uint8Array,
        mode?: number,
      ) {
        const write = typeof content === "string" ? fs.writeFileString(path, content) : fs.writeFile(path, content)

        yield* write.pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () =>
              Effect.gen(function* () {
                yield* fs.makeDirectory(dirname(path), { recursive: true })
                yield* write
              }),
          ),
        )
        if (mode) yield* fs.chmod(path, mode)
      })

      const scan = Effect.fn("FileSystem.scan")(function* (pattern: string, options?: Glob.Options) {
        return yield* Effect.tryPromise({
          try: () => Glob.scan(pattern, options),
          catch: (cause) => new FileSystemError({ method: "glob", cause }),
        })
      })

      const up = Effect.fn("FileSystem.up")(function* (options: UpOptions) {
        const result: string[] = []
        // Links are read once for the whole walk, so each folder asks only about its own names.
        const reads: LinkShare.Reads = new Map()
        let current = options.start
        while (true) {
          for (const target of options.targets) {
            const search = join(current, target)
            // A marker that is a link to a share is not a marker: looking at it would connect to the share.
            if (yield* LinkShare.blocked(fs, search, reads)) continue
            const found =
              options.type === "file"
                ? yield* isFile(search)
                : options.type === "directory"
                  ? yield* isDir(search)
                  : yield* fs.exists(search)
            if (found) {
              result.push(search)
              if (options.mode === "first") return result
            }
          }
          if (options.stop !== undefined && relative(options.stop, current) === "") break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      const findUp = Effect.fn("FileSystem.findUp")((target: string, start: string, stop?: string) =>
        up({ targets: [target], start, stop }),
      )

      const globUp = Effect.fn("FileSystem.globUp")(function* (pattern: string, start: string, stop?: string) {
        const result: string[] = []
        let current = start
        while (true) {
          const matches = yield* scan(pattern, { cwd: current, absolute: true, include: "file", dot: true }).pipe(
            Effect.orElseSucceed(() => [] as string[]),
          )
          result.push(...matches)
          if (stop === current) break
          const parent = dirname(current)
          if (parent === current) break
          current = parent
        }
        return result
      })

      return Service.of({
        ...fs,
        existsSafe,
        readFileStringSafe,
        isDir,
        isFile,
        readDirectoryEntries,
        resolve,
        real,
        readJson,
        writeJson,
        ensureDir,
        writeWithDirs,
        findUp,
        up,
        globUp,
        scan,
        globMatch: Glob.match,
      })
    }),
  )

  export const node = makeGlobalNode({ service: Service, layer: layer, deps: [filesystem] })

  // Windows opens a file by its 8.3 short name too, and `realPath` gives such a name back as it was spelled. The
  // system's own answer (`realpath`, as `realpathSync.native`) has each part's long name, but it also turns a drive made
  // with `subst`, or one mapped to a share, into the folder or share behind it, and to the rules a mapped drive is an
  // ordinary path. So only a part with `~`, the one kind that can be a short name, takes a name from the system: the last
  // name of its own real path, under the drive and folders spelled above it. A path that is not there is given as it is
  // spelled, links and all, and the real path of a part below a link is under the link's target, whose names do not line
  // up with the parts spelled above it; the last name is the part's own wherever the link leads. A part that is a link
  // keeps its spelling, as its real path names its target, and so does a part that is not there.
  async function longNames(file: string) {
    if (process.platform !== "win32") return file
    const root = path.parse(file).root
    const parts = file.slice(root.length).split(sep).filter((part) => part !== "")
    if (!parts.some((part) => part.includes("~"))) return file
    return parts.reduce(async (above, part) => {
      const entry = join(await above, part)
      if (!part.includes("~") || (await lstat(entry).catch(() => undefined))?.isSymbolicLink()) return entry
      const system = await realpath(entry).catch(() => undefined)
      return system === undefined ? entry : join(await above, path.basename(system))
    }, Promise.resolve(root))
  }

  // Pure helpers that don't need Effect (path manipulation, sync operations)
  export function mimeType(p: string): string {
    return lookup(p) || "application/octet-stream"
  }

  export function normalizePath(p: string): string {
    if (process.platform !== "win32") return p
    const resolved = path.resolve(windowsPath(p))
    try {
      return realpathSync.native(resolved)
    } catch {
      return resolved
    }
  }

  export function normalizePathPattern(p: string): string {
    if (process.platform !== "win32") return p
    if (p === "*") return p
    const match = p.match(/^(.*)[\\/]\*$/)
    if (!match) return normalizePath(p)
    const dir = /^[A-Za-z]:$/.test(match[1]) ? match[1] + "\\" : match[1]
    return join(normalizePath(dir), "*")
  }

  export function resolve(p: string): string {
    const resolved = path.resolve(windowsPath(p))
    try {
      return normalizePath(realpathSync(resolved))
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return normalizePath(resolved)
      throw e
    }
  }

  export function windowsPath(p: string, platform: NodeJS.Platform = process.platform): string {
    if (platform !== "win32") return p
    return (
      p
        // A `\\?\` or `\\.\` prefix names the same file as the plain drive or share path, so it is written as that path.
        .replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, "\\\\")
        .replace(/^[\\/]{2}[?.][\\/]([a-zA-Z]):/, (_, drive) => `${drive.toUpperCase()}:`)
        .replace(/^\/([a-zA-Z]):(?:[\\/]|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
        .replace(/^\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
        .replace(/^\/cygdrive\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
        .replace(/^\/mnt\/([a-zA-Z])(?:\/|$)/, (_, drive) => `${drive.toUpperCase()}:/`)
    )
  }

  /**
   * Whether a path that a config names is read on Windows against what the reading process holds: rooted with no drive
   * (`\x`, `/x`), which is read on the drive of its working folder, or a drive with no root after it (`C:x`, `C:`), which
   * is read from its own folder on that drive. So the place such a path names depends on where the process started
   * (class 4), and each config path that loads, reads, watches or creates something is refused when it is one. A drive
   * path (`C:\x`), a share and a device path (`\\?\C:\x`) name their place, and off Windows no path is of this kind.
   */
  export function driveless(value: string, platform: NodeJS.Platform = process.platform) {
    return platform === "win32" && /^(?:[\\/](?![\\/])|[A-Za-z]:(?![\\/]))/.test(value)
  }

  /** Whether a path names the same place whichever process reads it (`fullyAbsolutePath` in `path.ts`). */
  export function fullyAbsolute(input: string, platform: NodeJS.Platform = process.platform) {
    return fullyAbsolutePath(input, platform)
  }

  /**
   * An absolute path as Windows opens it: a part that ends in one period loses it, and the last part loses every trailing
   * period and space. Bun's own file calls keep them, but a shell, ripgrep and `Bun.write` do not, so `cfg.` is `cfg` and
   * `.env.` is `.env`. A part of only periods and spaces is left alone. Elsewhere the path is returned as it is.
   */
  export function windowsTrim(p: string, platform: NodeJS.Platform = process.platform): string {
    if (platform !== "win32") return p
    const flavor = path.win32
    const root = flavor.parse(p).root
    const parts = p.slice(root.length).split(/[\\/]/)
    return (
      root +
      parts
        .map((part, index) => {
          if (/^[. ]*$/.test(part)) return part
          if (index === parts.length - 1) return part.replace(/[. ]+$/, "")
          return part.endsWith(".") && !part.endsWith("..") ? part.slice(0, -1) : part
        })
        .join(flavor.sep)
    )
  }

  /**
   * The place a path in a tool call names: a leading `~`, `~/` or, on Windows, `~\` is `home`, a Git Bash, Cygwin or WSL
   * drive spelling is that Windows drive, a `\\?\` or `\\.\` prefix is dropped, trailing periods and spaces go as Windows
   * drops them (`windowsTrim`), and anything else is resolved from `directory`. The tools resolve their paths with it
   * (FileAccess.resolvePath), and the ACP client, the terminal interface and Mini draw a call's paths with it, so a call
   * is not shown in one place while it acts in another.
   */
  export function resolveFrom(directory: string, input: string, home: string, platform: NodeJS.Platform = process.platform) {
    // The platform decides the spelling rules and the path flavor, so Windows semantics can be asked for on any host.
    const flavor = platform === "win32" ? path.win32 : path.posix
    const normalized = windowsPath(input, platform)
    return windowsTrim(
      flavor.resolve(
        directory,
        normalized === "~"
          ? home
          : normalized.startsWith("~/") || (platform === "win32" && normalized.startsWith("~\\"))
            ? flavor.join(home, normalized.slice(2))
            : normalized,
      ),
      platform,
    )
  }

  /**
   * A folder or file that a request, a plugin or a config names, resolved once against the folder it is relative to, so
   * that the folder a door checks and the folder it then acts in are one value (class 3). A name with a null byte, which
   * no file system takes, gives undefined. Otherwise it is `resolveFrom`'s answer (an empty name is `base`, `~` and `~/`
   * are the home folder, the Git Bash, Cygwin and WSL drive forms are that drive, an absolute path is normalized and a
   * relative one is read from `base`) in Unicode's composed form. `base` is a folder the door names, such as a session's
   * or a Location's, never the server process's own. So on Windows a name relative to a drive (`D:x`, `D:`), which Windows
   * reads from the reading process's own folder on that drive, is read from `base` only when `base` is on that drive, and
   * gives undefined on any other.
   */
  export function resolveNamed(base: string, input: string, home: string) {
    const drive = process.platform === "win32" ? /^[a-zA-Z]:(?![\\/])/.exec(windowsPath(input))?.[0] : undefined
    if (input.includes("\0") || (drive !== undefined && drive.toUpperCase() !== base.slice(0, 2).toUpperCase()))
      return undefined
    return resolveFrom(base, input, home).normalize("NFC")
  }

  export function overlaps(a: string, b: string) {
    return contains(a, b) || contains(b, a)
  }

  export function contains(parent: string, child: string) {
    const result = relative(parent, child)
    return result === "" || (!isAbsolute(result) && result !== ".." && !result.startsWith(`..${sep}`))
  }
}
