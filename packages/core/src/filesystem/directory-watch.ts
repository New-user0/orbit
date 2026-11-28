export * as DirectoryWatch from "./directory-watch.js"

import { readdirSync, statSync, watch } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "path"
import type { Subscription, Update } from "./watcher.js"

// The most entries a watch keeps to tell what changed while the system dropped its events. A folder with more is
// reported as changed as a whole when that happens, and is not walked again.
const SNAPSHOT_LIMIT = 100_000
// How many entries of a folder are looked at together, so that a folder of many files lets the event loop run in between.
const BATCH = 256

type Watched = { close: () => void; on: (event: "error", listener: (error: unknown) => void) => unknown }
type Options = {
  /** The most entries to keep a snapshot of: a folder with more is not walked, and is reported as changed as a whole. */
  readonly limit?: number
  /** Awaited before each walk of the folder; a test holds a walk here to say what happens while it is under way. */
  readonly beforeWalk?: () => Promise<void>
  /** Bun's `fs.watch`; a test passes a watch of its own to say when the system drops its events. */
  readonly watch?: (
    directory: string,
    options: { recursive: true },
    listener: (event: string, name: string | null) => void,
  ) => Watched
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
 * its event and once by the comparison), never missed. A folder with more entries than the limit is not walked, and what the
 * system drops is reported as a change of the folder as a whole. A folder that is removed reports itself, on and on and
 * never as an error, so it is reported once, and the watch closes and ends like the file watches do.
 */
export function make(
  directory: string,
  ignore: readonly string[],
  publish: (update: Update) => void,
  end: (() => void) | undefined,
  options: Options = {},
): Subscription {
  const limit = options.limit ?? SNAPSHOT_LIMIT
  // A path is ignored when the list names it, or something above it: the folder itself is ignored too, so a pattern for
  // what is below it is also asked about a name below the folder.
  const matchers = ignore.map((entry) => {
    if (/[*?{}[\]!()]/.test(entry)) {
      const glob = new Bun.Glob(entry)
      return (relative: string) => glob.match(relative) || glob.match(`${relative}/_`)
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

  let closed = false
  // What the folder held when it was last looked at, and nothing while the first look is under way. `over` is a folder that
  // held more than the limit: it is never walked again.
  let snapshot: Map<string, string> | undefined
  let over = false
  // The first look, or a comparison, is under way. What changes while it is, is noted, and applied to what it found.
  let walking = false
  let log: Array<{ file: string; signature: string | undefined }> | undefined = []
  // The system dropped its changes again while the first look or a comparison was under way.
  let dropped = false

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
    // Too large to compare, or no first look to compare with yet: whatever it was, the folder as a whole changed.
    if (over) return emit({ path: directory, type: "update" })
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
    if (found === OVER) {
      over = true
      log = undefined
      return
    }
    for (const item of log ?? []) apply(found, item.file, item.signature)
    log = undefined
    snapshot = found
  }

  async function compare() {
    walking = true
    log = []
    const previous = snapshot
    const found = await scan()
    walking = false
    if (found === ABORTED || closed) return
    if (found === OVER || !previous) {
      over = found === OVER
      log = undefined
      snapshot = found === OVER ? undefined : found
      return emit({ path: directory, type: "update" })
    }
    for (const item of log) apply(found, item.file, item.signature)
    log = undefined
    snapshot = found
    for (const file of previous.keys()) if (!found.has(file)) emit({ path: file, type: "delete" })
    for (const file of found.keys()) if (!previous.has(file)) emit({ path: file, type: "create" })
    for (const [file, signature] of found)
      if (previous.has(file) && previous.get(file) !== signature) emit({ path: file, type: "update" })
    // The system dropped its changes once more while the folder was walked.
    if (dropped) {
      dropped = false
      void compare()
    }
  }

  async function scan(): Promise<Map<string, string> | typeof OVER | typeof ABORTED> {
    await options.beforeWalk?.()
    const found = new Map<string, string>()
    const walk = async (folder: string): Promise<typeof OVER | typeof ABORTED | undefined> => {
      const items = await readdir(folder, { withFileTypes: true }).catch(() => [])
      for (let from = 0; from < items.length; from += BATCH) {
        const batch = items.slice(from, from + BATCH).filter((item) => !ignored(path.join(folder, item.name)))
        const signatures = await Promise.all(batch.map((item) => describeLater(path.join(folder, item.name))))
        if (closed) return ABORTED
        for (const [index, item] of batch.entries()) {
          const signature = signatures[index]
          if (signature === undefined) continue
          found.set(path.join(folder, item.name), signature)
          if (found.size > limit) return OVER
        }
        for (const [index, item] of batch.entries()) {
          if (signatures[index] !== "dir") continue
          const inside = await walk(path.join(folder, item.name))
          if (inside) return inside
        }
      }
      return undefined
    }
    return (await walk(directory)) ?? found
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

// What a path is now: "dir" for a folder, size and time for anything else, nothing when it is not there.
function describe(file: string) {
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info) return undefined
  return info.isDirectory() ? "dir" : `${info.size}:${info.mtimeMs}`
}

function describeLater(file: string) {
  return stat(file).then(
    (info) => (info.isDirectory() ? "dir" : `${info.size}:${info.mtimeMs}`),
    () => undefined,
  )
}

// A change that came while the folder was walked, applied to what the walk found.
function apply(into: Map<string, string>, file: string, signature: string | undefined) {
  if (signature !== undefined) return void into.set(file, signature)
  into.delete(file)
  for (const known of into.keys()) if (known.startsWith(file + path.sep)) into.delete(known)
}

// Whether the folder lists the name exactly: the system answers for a name in any case, and a case-only rename keeps one.
function listed(file: string) {
  try {
    return readdirSync(path.dirname(file)).includes(path.basename(file))
  } catch {
    return false
  }
}
