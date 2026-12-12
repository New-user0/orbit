export * as DirectoryWatch from "./directory-watch.js"

import { lstatSync, readdirSync, watch, type Stats } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import path from "path"
import type { Subscription, Update } from "./watcher.js"

// The most entries a watch keeps to tell what changed while the system dropped its events. A folder with more is
// reported as changed as a whole when that happens, and is walked again only to tell whether it came under the limit.
const SNAPSHOT_LIMIT = 100_000
// How many entries of a folder are looked at together, so that a folder of many files lets the event loop run in between.
const BATCH = 256

type Watched = { close: () => void; on: (event: "error", listener: (error: unknown) => void) => unknown }

/** What the watch reads of the folder. None of them follows a link at the end of the path it is given. */
export type Reads = {
  readonly readdir: (folder: string) => Promise<string[]>
  readonly readdirSync: (folder: string) => string[]
  readonly lstat: (file: string) => Promise<Stats>
  readonly lstatSync: (file: string) => Stats | undefined
}

type Options = {
  /** The most entries to keep a snapshot of: a folder with more is not compared, and is reported as changed as a whole. */
  readonly limit?: number
  /** Awaited before each walk of the folder; a test holds a walk here to say what happens while it is under way. */
  readonly beforeWalk?: () => Promise<void>
  /** Bun's `fs.watch`; a test passes a watch of its own to say when the system drops its events. */
  readonly watch?: (
    directory: string,
    options: { recursive: true },
    listener: (event: string, name: string | null) => void,
  ) => Watched
  /** The reads of the folder; a test passes its own to see what the watch reads. */
  readonly reads?: Reads
}

/** The reads of the system, which a test wraps to see them. */
export const systemReads: Reads = {
  readdir: (folder) => readdir(folder),
  readdirSync: (folder) => readdirSync(folder),
  lstat: (file) => lstat(file),
  lstatSync: (file) => lstatSync(file, { throwIfNoEntry: false }),
}

const ABORTED = Symbol("aborted")
const OVER = Symbol("over")

/**
 * A recursive directory watch over Bun's fs.watch, reporting what a Parcel watch reports: create, update and delete of
 * files and folders, without the paths the ignore list names and without the changes of a folder's own entry.
 *
 * Windows keeps a bounded buffer of changes for a watch. Past it (an install, a checkout or a build in the folder) the
 * system drops them all and the watch gets one event with no name, so the watch compares the folder with what it knew and
 * reports the difference. The folder is walked in batches that let the event loop run, so a large folder does not stop the
 * process, and an event that comes while it is walked is reported as it comes: a change may then be reported twice (once by
 * its event and once by the comparison), never missed. A link (a symlink or a junction) is an entry like a file: the watch
 * never lists or looks at what it points to, which may be outside the folder, on another host, or the folder itself. A
 * folder with more entries than the limit is not compared: what the system drops is reported as a change of the folder as
 * a whole, and the folder is walked again, up to the limit, to tell whether it came under it. A folder that is removed
 * reports itself, on and on and never as an error, so it is reported once, and the watch closes and ends like the file
 * watches do.
 */
export function make(
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  end: (() => void) | undefined,
  options: Options = {},
): Subscription {
  const limit = options.limit ?? SNAPSHOT_LIMIT
  const reads = options.reads ?? systemReads
  // A path is ignored when the list names it, or something above it. Parcel's matcher takes `a/**` for `a` too, and Bun's
  // does not, so a pattern that ends in `/**` is also asked about a name below the path.
  const matchers = ignore.map((entry) => {
    if (/[*?{}[\]!()]/.test(entry)) {
      const glob = new Bun.Glob(entry)
      const below = entry.endsWith("/**")
      return (relative: string) => glob.match(relative) || (below && glob.match(`${relative}/_`))
    }
    const base = path.resolve(directory, entry)
    return (_relative: string, file: string) => {
      const inside = path.relative(base, file)
      return !inside.startsWith("..") && !path.isAbsolute(inside)
    }
  })
  const ignored = (file: string) => {
    const relative = path.relative(directory, file).split(path.sep).join("/")
    return matchers.some((matches) => matches(relative, file))
  }
  const same = (left: string, right: string) =>
    process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
  // What a path is now, without following a link at its end; nothing when it is not there. Windows answers EPERM, not
  // "not there", for a path that is being deleted while a handle on it is still open, so a read that fails is taken as
  // not there, as the walk takes it: thrown from the system's event, it would be an uncaught error of the process.
  const describe = (file: string) => {
    try {
      const info = reads.lstatSync(file)
      return info && signature(info)
    } catch {
      return undefined
    }
  }

  let closed = false
  // What the folder held when it was last looked at, and nothing while the first look is under way or while the folder is
  // over the limit (`over`).
  let snapshot: Tree | undefined
  let over = false
  // The first look, or a comparison, is under way. What changes while it is, is noted, and applied to what it found.
  let walking = false
  let log: Array<{ file: string; signature: string | undefined }> | undefined = []
  // The system dropped its changes again while the first look or a comparison was under way.
  let dropped = false
  // What each folder that events of this turn named lists (`listed`).
  let listings: Map<string, Set<string>> | undefined

  const emit = (update: Update) => {
    if (!closed) publish(update)
  }
  const note = (file: string, signature: string | undefined) => {
    if (snapshot) apply(snapshot, file, signature)
    log?.push({ file, signature })
  }

  const subscription = (options.watch ?? watch)(directory, { recursive: true }, (event, name) => {
    if (closed) return
    if (!name) return overflow()
    const file = path.resolve(directory, name)
    if (same(file, directory)) {
      emit({ path: directory, type: "delete" })
      stop()
      end?.()
      return
    }
    if (ignored(file)) return
    const known = describe(file)
    if (event === "change") {
      // A folder's own entry changes whenever something in it does, which Parcel does not report.
      if (known === undefined || known === "dir") return
      note(file, known)
      emit({ path: file, type: "update" })
      return
    }
    if (known === undefined || !listed(file)) {
      note(file, undefined)
      emit({ path: file, type: "delete" })
      return
    }
    note(file, known)
    emit({ path: file, type: "create" })
  })
  subscription.on("error", () => {})
  void look().then(() => {
    if (!closed && dropped) {
      dropped = false
      emit({ path: directory, type: "update" })
    }
  })

  // The system dropped its changes.
  function overflow() {
    // Too large to compare: the folder as a whole changed, and the walk that follows tells whether it still is.
    if (over) emit({ path: directory, type: "update" })
    // Under way: the first look reports the folder when it is over, a comparison walks again.
    if (walking) {
      dropped = true
      return
    }
    void compare()
  }

  // The first look. It ends in a snapshot, or in the note that the folder is over the limit.
  async function look() {
    walking = true
    const found = await scan()
    walking = false
    if (found === ABORTED || closed) return
    const pending = log ?? []
    log = undefined
    if (found === OVER) {
      over = true
      return
    }
    for (const item of pending) apply(found, item.file, item.signature)
    snapshot = found
  }

  async function compare() {
    walking = true
    log = []
    const previous = snapshot
    const found = await scan()
    walking = false
    if (found === ABORTED || closed) return
    const pending = log
    log = undefined
    over = found === OVER
    snapshot = found === OVER ? undefined : found
    if (found !== OVER) for (const item of pending) apply(found, item.file, item.signature)
    // Over the limit, or under it again: there is nothing to compare with, and the folder as a whole changed.
    if (found === OVER || !previous) emit({ path: directory, type: "update" })
    if (found !== OVER && previous) {
      for (const file of previous.entries.keys()) if (!found.entries.has(file)) emit({ path: file, type: "delete" })
      for (const file of found.entries.keys()) if (!previous.entries.has(file)) emit({ path: file, type: "create" })
      for (const [file, signature] of found.entries)
        if (previous.entries.has(file) && previous.entries.get(file) !== signature) emit({ path: file, type: "update" })
    }
    // The system dropped its changes once more while the folder was walked.
    if (dropped) {
      dropped = false
      void compare()
    }
  }

  async function scan(): Promise<Tree | typeof OVER | typeof ABORTED> {
    await options.beforeWalk?.()
    const found: Tree = { entries: new Map(), children: new Map() }
    const walk = async (folder: string): Promise<typeof OVER | typeof ABORTED | undefined> => {
      const names = await reads.readdir(folder).catch(() => [])
      for (let from = 0; from < names.length; from += BATCH) {
        const batch = names
          .slice(from, from + BATCH)
          .map((name) => path.join(folder, name))
          .filter((file) => !ignored(file))
        const signatures = await Promise.all(batch.map((file) => reads.lstat(file).then(signature, () => undefined)))
        if (closed) return ABORTED
        for (const [index, file] of batch.entries()) {
          const signature = signatures[index]
          if (signature === undefined) continue
          put(found, file, signature)
          if (found.entries.size > limit) return OVER
        }
        // Only a folder is walked into, and a link is never one.
        for (const [index, file] of batch.entries()) {
          if (signatures[index] !== "dir") continue
          const inside = await walk(file)
          if (inside) return inside
        }
      }
      return undefined
    }
    return (await walk(directory)) ?? found
  }

  // Whether the folder lists the name exactly: the system answers for a name in any case, and a case-only rename keeps one.
  // The system hands over many events in one turn, so a folder is listed once in a turn, not once for each of its
  // thousands of entries that an install or a build makes: the events of a turn are of changes made before it.
  function listed(file: string) {
    const folder = path.dirname(file)
    if (!listings) {
      listings = new Map()
      setImmediate(() => (listings = undefined))
    }
    const names = listings.get(folder) ?? new Set(list(folder))
    listings.set(folder, names)
    return names.has(path.basename(file))
  }

  function list(folder: string) {
    try {
      return reads.readdirSync(folder)
    } catch {
      return []
    }
  }

  // Closed once: Bun shares one watch among those of a path, and a second close of the same watch closes the one that was
  // made after it.
  function stop() {
    if (closed) return
    closed = true
    subscription.close()
  }

  return {
    unsubscribe: () => {
      stop()
      return Promise.resolve()
    },
    backend: "node",
  }
}

// "dir" for a folder, and size and time for anything else, a link too: lstat tells a link by its own entry.
function signature(info: Stats) {
  return info.isDirectory() ? "dir" : `${info.size}:${info.mtimeMs}`
}

// What the folder held: the signature of each entry, and the entries of each folder in it, so that the removal of a
// folder removes what was in it without looking at every entry, and the removal of a file looks at nothing else.
type Tree = { readonly entries: Map<string, string>; readonly children: Map<string, Set<string>> }

// A change that came while the folder was walked, or since, applied to what is known of it.
function apply(into: Tree, file: string, signature: string | undefined) {
  // A folder that is gone, or is now a file, no longer holds what it held.
  if (signature === undefined || (signature !== "dir" && into.children.has(file))) remove(into, file)
  if (signature !== undefined) put(into, file, signature)
}

function put(into: Tree, file: string, signature: string) {
  into.entries.set(file, signature)
  const parent = path.dirname(file)
  const siblings = into.children.get(parent)
  if (siblings) siblings.add(file)
  if (!siblings) into.children.set(parent, new Set([file]))
}

function remove(into: Tree, file: string) {
  into.entries.delete(file)
  into.children.get(path.dirname(file))?.delete(file)
  const inside = into.children.get(file)
  if (!inside) return
  into.children.delete(file)
  for (const child of inside) remove(into, child)
}
