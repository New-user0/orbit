import path from "path"
import fs from "fs"
import os from "os"
import { Context, Effect, Layer } from "effect"
// XDG on runtimes with a home directory; one tmp-rooted directory on workerd.
// The variants resolve through the `workerd` bundle condition, like the
// native-module stubs, so no runtime sniffing happens here.
import { roots } from "#global-roots"
import { Flock } from "./flock.js"
import { makeGlobalNode } from "./effect/app-node.js"

const app = "orbit"
const { data, cache, config, state, tmp } = roots(app)

const paths = {
  get home() {
    return process.env.ORBIT_TEST_HOME ?? os.homedir()
  },
  data,
  bin: path.join(cache, "bin"),
  log: path.join(data, "log"),
  repos: path.join(data, "repos"),
  cache,
  config,
  state,
  tmp,
}

export const Path = paths

Flock.setGlobal({ state })

export class Service extends Context.Service<Service, Interface>()("@orbit/Global") {}

export interface Interface {
  readonly home: string
  readonly data: string
  readonly cache: string
  readonly config: string
  readonly state: string
  readonly tmp: string
  readonly bin: string
  readonly log: string
  readonly repos: string
}

export function make(input: Partial<Interface> = {}): Interface {
  // The acquired service canonicalizes the base of default tmp; use it instead of Path.tmp for path comparisons.
  return {
    home: Path.home,
    data: Path.data,
    cache: Path.cache,
    config: Path.config,
    state: Path.state,
    tmp: input.tmp ?? Path.tmp,
    bin: Path.bin,
    log: Path.log,
    repos: Path.repos,
    ...input,
  }
}

const acquire = (input: Partial<Interface>) =>
  Effect.gen(function* () {
    const service = Service.of(make(input))
    // The temporary folder is made closed to other users, because the sessions' scratchpads live under it. Off Windows
    // its name is known to every user of the shared temporary folder, so another user can put a file, a link (one that
    // leads nowhere too) or a folder of their own there first. Whatever stands there, Orbit starts: every use of the
    // folder asks `ownFolder` first and refuses anything but this user's own folder, so here it only says so, once.
    yield* Effect.promise(() =>
      Promise.all(
        [service.data, service.config, service.state, service.log, service.bin, service.repos].map((directory) =>
          fs.promises.mkdir(directory, { recursive: true }),
        ),
      ),
    )
    const own = yield* Effect.promise(() =>
      fs.promises
        .mkdir(service.tmp, { recursive: true, mode: 0o700 })
        .then(() => ownFolder(service.tmp))
        // A folder that cannot be made, or looked at, is not this user's own either.
        .catch(() => false),
    )
    if (own !== true)
      yield* Effect.logWarning("Orbit's temporary folder is not this user's own folder, so nothing is kept there", {
        folder: service.tmp,
      })
    if (input.tmp !== undefined) return service
    // Only the shared base is resolved through links, as macOS reaches /tmp through one. Orbit's own folder under it is
    // taken by its name, so a link that another user put at that name is not adopted as the folder (class 4). A base
    // that cannot be resolved keeps its spelling.
    const base = yield* Effect.promise(() =>
      fs.promises.realpath(path.dirname(service.tmp)).catch(() => path.dirname(service.tmp)),
    )
    return Service.of({ ...service, tmp: path.join(base, path.basename(service.tmp)) })
  })

/**
 * Whether `folder` is this user's own folder. `lstat` shows a link (a junction too) as a link and never as a folder, so a
 * link there is not followed and counts against it. Off Windows the folder must also belong to this user, because every
 * user shares the system's temporary folder and another user can put a folder there first (class 4). Undefined when it
 * is not there.
 */
export const ownFolder = (folder: string) =>
  fs.promises.lstat(folder).then(
    (found) => found.isDirectory() && (process.platform === "win32" || found.uid === process.getuid!()),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined
      throw error
    },
  )

const layer = Layer.effect(
  Service,
  Effect.suspend(() => acquire({ config: process.env.ORBIT_CONFIG_DIR ?? Path.config })),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [] })

export const layerWith = (input: Partial<Interface>) => Layer.effect(Service, acquire(input))

export * as Global from "./global.js"
