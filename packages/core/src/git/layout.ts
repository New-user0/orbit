export * as GitLayout from "./layout.js"

import path from "path"
import { Effect } from "effect"
import { FSUtil } from "@orbit/util/fs-util"
import { GitPointer } from "@orbit/util/git-pointer"
import { LinkShare } from "@orbit/util/link-share"
import { AbsolutePath } from "../schema.js"

// Where a folder keeps its git directory and its remote, read from the files git writes and never by running git.
//
// A clone chooses every one of these files, and git applies the config of whatever directory it finds, which can name
// programs for it to run (class 1). Orbit finds the project of a folder before anyone has decided about the folder, so it
// reads these files itself and starts git only for a folder that is trusted. It follows nothing that git itself would not
// have written: the folder's own `.git` directory, or the entry that `git worktree add` made for a linked worktree. Every
// other `.git` is named and left alone, because what it points at is the clone's to choose (class 3, 4, 5).

/** A pointer file holds one path or one name, so a longer file is not git's. */
const POINTER_LIMIT = 4096

/** A `.git/config` is a few kilobytes. A clone can ship any size, and one URL is read from it. */
const CONFIG_LIMIT = 1024 * 1024

/** The one line that `git worktree add` and `git init --separate-git-dir` write into a `.git` file. */
const POINTER = /^gitdir: ([^\r\n]+)\r?\n?$/

/** A `.git` file as git reads one: `gitdir: ` and a path, with every line break at its end dropped. */
const GITFILE = /^gitdir: ([^\r\n]+)[\r\n]*$/

export interface Layout {
  /** The folder that holds `.git`. */
  readonly worktree: AbsolutePath
  /** The directory with this folder's `HEAD`: its own `.git`, or the entry that its repository keeps for a linked worktree. */
  readonly gitDirectory: AbsolutePath
  /** The directory with the refs, objects and config that every worktree of the repository shares. */
  readonly commonDirectory: AbsolutePath
  /** The main checkout when this folder is a linked worktree that its repository lists, and the folder itself otherwise. */
  readonly canonical: AbsolutePath
  /**
   * Whether `gitDirectory` is a place git itself made for this folder, which may be read. A `.git` that is a link, a
   * `.git` file that Orbit cannot match to a registered worktree (a submodule, a separate git directory, a forged one)
   * and a `.git` directory that names a `commondir` are named in the layout and not read further.
   */
  readonly verified: boolean
}

/**
 * The layout of the git directory in `folder`, or none when the folder holds no `.git` that git would take for one. It
 * reads at most three small files (the `HEAD` and `commondir` of a `.git` directory, or the `.git` pointer and the
 * `commondir` and `gitdir` of its entry) and starts no process. Each pointer is read by `GitPointer.place`, which takes
 * only a shape that names one place, and `start`, the folder git starts in as it is spelled, tells whether that folder
 * is on another drive than its real path (a `subst` drive), where a relative pointer is refused.
 */
export const locate = Effect.fn("GitLayout.locate")(function* (fs: FSUtil.Interface, folder: string, start = folder) {
  const resolved = yield* reader(fs, false).real(folder)
  if (resolved === undefined) return undefined
  const files = reader(fs, crossed(start, resolved))
  const here = AbsolutePath.make(resolved)
  const entry = path.join(here, ".git")
  const info = yield* files.stat(entry)
  if (info === undefined) return undefined
  // A link can lead to any repository, and git would follow it.
  if (yield* files.link(entry)) return unverified(here, entry)
  if (info.type === "Directory") return yield* ordinary(files, here, entry)
  if (info.type === "File") return yield* pointed(files, here, entry)
  return undefined
})

/**
 * The layout of the git directory that a git started in `directory` would take, looking in that folder and each one
 * above it up to `top` and never above (as `GIT_CEILING_DIRECTORIES` keeps git), or none when there is no such one. Like
 * `locate` it starts no process. At each folder git looks at `.git` first and, when it takes none, at the folder itself
 * as a bare repository; it goes on to the folder above only when it takes neither. So the walk stops at a `.git` in any
 * form but a directory that git passes over for sure (`takes`), and at a folder that git may take for a git directory.
 * Where `locate` cannot read what git would take (a `.git` link that is dangling or leads to a share, a `.git` file it
 * cannot parse, a `.git` directory or a folder that git may take but `locate` does not verify), it is named as an
 * unverified layout and judged by `leads`, never passed over: the repository above must not answer for a folder whose
 * own git directory git uses (class 3). `spelled` is the folder as it was opened, when `directory` is its real path or a
 * folder above it: a relative pointer is refused when that spelling is on another drive than its real path.
 */
export const nearest = Effect.fn("GitLayout.nearest")(function* (
  fs: FSUtil.Interface,
  directory: string,
  top: string,
  spelled: string = directory,
) {
  const start = yield* fs.resolve(directory)
  // `resolve` keeps the letter of a `subst` drive, so the drive is told from the real path the system gives, as `locate`
  // and flow's walk tell it (class 3).
  const files = reader(fs, crossed(spelled, (yield* reader(fs, false).real(start)) ?? start))
  const bound = yield* fs.resolve(top)
  const ceiling = path.dirname(bound)
  for (let folder = start; ceiling === bound || !same(folder, ceiling); folder = path.dirname(folder)) {
    const layout = yield* locate(fs, folder, spelled)
    if (layout) return layout
    const here = AbsolutePath.make(FSUtil.normalizePath(folder))
    const entry = path.join(here, ".git")
    // Git follows a link and takes the directory that a `.git` file names, or stops at a file it cannot read: neither
    // is passed over.
    if (yield* files.link(entry)) return unverified(here, entry)
    const info = yield* files.stat(entry)
    if (info !== undefined && (info.type !== "Directory" || (yield* takes(files, entry)))) return unverified(here, entry)
    if (yield* takes(files, here)) return unverified(here, here)
    if (path.dirname(folder) === folder) return undefined
  }
  return undefined
})

/**
 * The places that git reads from when it uses `layout`, all of them real paths, read from files and never by running
 * git. A verified layout names its own three directories. An unverified one is followed as git would follow it: a link
 * to where it leads, a `.git` file to the directory its `gitdir:` names, and a git directory on to the one its
 * `commondir` names, where git reads the shared config. Each pointer is parsed as git parses it, which drops every line
 * break at its end. None when a pointer names a share or a device (`\\host\share`, `//host/share`, `\\?\`, `\\.\`), which is
 * never opened, or a place that is not there or cannot be read, and none when the `objects` or `refs` that git looks for
 * there is a link that leads to a share or nowhere (class 4, class 6), and none when a pointer is not a shape that
 * `GitPointer.place` takes, or is relative while `start`, the folder git starts in as it is spelled, is on another drive
 * than its real path (class 3).
 */
export const leads = Effect.fn("GitLayout.leads")(function* (
  fs: FSUtil.Interface,
  layout: Layout,
  start: string = layout.worktree,
): Effect.fn.Return<readonly AbsolutePath[] | undefined> {
  if (layout.verified) return [layout.worktree, layout.gitDirectory, layout.commonDirectory]
  const files = reader(fs, crossed(start, layout.worktree))
  const entry = layout.gitDirectory
  if (yield* files.link(entry)) return yield* onward(files, layout.worktree, yield* files.real(entry))
  if ((yield* files.stat(entry))?.type === "Directory") return yield* onward(files, layout.worktree, entry)
  const named = GITFILE.exec((yield* files.text(entry, POINTER_LIMIT)) ?? "")?.[1]
  return yield* onward(files, layout.worktree, yield* follow(files, layout.worktree, named))
})

// The git directory a pointer reached, with the common directory that its `commondir` names when it has one.
const onward = Effect.fnUntraced(function* (files: Files, worktree: AbsolutePath, target: string | undefined) {
  if (target === undefined) return undefined
  const common = yield* commonOf(files, target)
  if (common === undefined) return undefined
  // Git asks whether it may search `objects` and `refs`, which follows a link; one that the reader cannot follow leads
  // to a share or nowhere.
  for (const name of ["objects", "refs"]) {
    const part = path.join(common, name)
    if ((yield* files.link(part)) && (yield* files.real(part)) === undefined) return undefined
  }
  if (common === target) return [worktree, AbsolutePath.make(target)]
  return [worktree, AbsolutePath.make(target), AbsolutePath.make(common)]
})

// The directory with the shared files of the git directory `directory`, as a real path: the one its `commondir` names,
// read as git reads it, or `directory` itself when it has none. None when its `commondir` cannot be read, or names a
// share, a device or a place that is not there. A `commondir` that is a link to a share answers as not there, but git
// would follow it, so a link counts as one.
const commonOf = Effect.fnUntraced(function* (files: Files, directory: string) {
  const commondir = path.join(directory, "commondir")
  if ((yield* files.stat(commondir)) === undefined && !(yield* files.link(commondir))) return directory
  return yield* follow(files, directory, trimmed(yield* files.text(commondir, POINTER_LIMIT)))
})

// Whether git may take `directory` for a git directory, as it decides at each folder it looks in: its `HEAD` names a ref
// under `refs/` or holds a commit ID, in its first 255 bytes, and the directory with its shared files (`commonOf`) has an
// `objects` and a `refs` that git may search. Only a shape that git passes over for sure answers no: no `HEAD`, a `HEAD`
// file that names no ref, and an `objects` or `refs` that is not there or is a folder that may not be searched. Anything
// that Orbit does not read as git does answers yes, which stops the walk where git might stop: a `HEAD` that is a link
// (git takes one to `refs/`) or past 4 KiB, a `commondir` that cannot be followed, and an `objects` or `refs` that is a
// link or not a folder (git for Windows does not ask whether it may search one).
const takes = Effect.fnUntraced(function* (files: Files, directory: string) {
  const head = path.join(directory, "HEAD")
  if (yield* files.link(head)) return true
  const info = yield* files.stat(head)
  if (info === undefined || info.type === "Directory") return false
  const start = (yield* files.bytes(head, POINTER_LIMIT))?.subarray(0, 255)
  if (start === undefined) return true
  if (!HEAD_TEXT.test(String.fromCharCode(...start))) return false
  const common = yield* commonOf(files, directory)
  if (common === undefined) return true
  for (const name of ["objects", "refs"]) {
    const part = path.join(common, name)
    if (yield* files.link(part)) continue
    const found = yield* files.stat(part)
    if (found === undefined) return false
    if (found.type === "Directory" && !(yield* files.searchable(part))) return false
  }
  return true
})

// The real path of the place that the text of a pointer names (`files.place`). The reader answers a path that a link on
// the way sends to a share as not there, before anything is opened.
const follow = Effect.fnUntraced(function* (files: Files, base: string, named: string | undefined) {
  const place = files.place(base, named)
  if (place === undefined) return undefined
  return yield* files.real(place)
})

/**
 * The URL that the shared config of a verified layout gives remote `name`, as written. It reads the text of one key and
 * does not apply `url.<base>.insteadOf`, follow an include or look at any other scope, which `git remote get-url` does.
 */
export const remote = Effect.fn("GitLayout.remote")(function* (fs: FSUtil.Interface, layout: Layout, name = "origin") {
  if (!layout.verified) return undefined
  const config = yield* reader(fs, false).text(path.join(layout.commonDirectory, "config"), CONFIG_LIMIT)
  return config === undefined ? undefined : remoteUrl(config, name)
})

/**
 * The first `url` of `[remote "<name>"]` in the text of a git config. The syntax is the one `git help config` gives for a
 * section header and a value (quotes, `#` and `;` comments, backslash escapes, a backslash at the end of a line); nothing
 * in the text is run, included or expanded. The deprecated `[remote.<name>]` header is not read.
 */
export function remoteUrl(config: string, name = "origin") {
  let inside = false
  // A byte order mark in front of the text, and a backslash that ends a line, are not part of any key or value.
  for (const raw of config.replace(/^\u{FEFF}/u, "").replace(/\\\r?\n/g, "").split(/\r?\n/)) {
    const header = SECTION.exec(raw)
    // A key can follow its header on the same line.
    const rest = header ? header[3]! : raw
    if (header) inside = header[1]!.toLowerCase() === "remote" && header[2]?.replace(/\\(.)/g, "$1") === name
    const entry = KEY.exec(rest)
    if (!inside || !entry || entry[1]!.toLowerCase() !== "url" || entry[2] === undefined) continue
    const url = unquote(entry[2])
    if (url) return url
  }
  return undefined
}

const SECTION = /^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/
const KEY = /^\s*([A-Za-z][A-Za-z0-9-]*)\s*(?:=(.*))?$/
const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", b: "\b" }

// A value as git reads it: a quote opens and closes a quoted span, a `#` or `;` outside one ends the line, and a backslash
// takes the character after it. Leading and trailing white space is not part of the value.
function unquote(value: string) {
  const out: string[] = []
  let quoted = false
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!
    if (char === "\\" && index + 1 < value.length) {
      const next = value[++index]!
      out.push(ESCAPES[next] ?? next)
      continue
    }
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && (char === "#" || char === ";")) break
    out.push(char)
  }
  return out.join("").trim()
}

const unverified = (here: AbsolutePath, entry: string): Layout => ({
  worktree: here,
  gitDirectory: AbsolutePath.make(entry),
  commonDirectory: AbsolutePath.make(entry),
  canonical: here,
  verified: false,
})

// Git takes a `.git` directory for a repository when its `HEAD` names a ref under `refs/` or holds a commit ID, and the
// directory with its shared files has `objects` and `refs`. It passes over any other `.git` directory and looks in the
// folder above, so a folder whose `.git` git would pass over must not stand for the repository: the person would be asked
// about this folder while git works in the one above (class 3). Where Orbit cannot match git exactly it is stricter, and
// the folder it names then lies above the one git uses: a `HEAD` that is a link, a `HEAD` past 4 KiB, and an `objects` or
// `refs` that is not a directory, or that cannot be searched, are passed over. `HEAD` is matched as bytes, as git reads
// it, so a byte order mark in front of `ref:` is not skipped the way a text decoder skips it.
const ordinary = Effect.fnUntraced(function* (files: Files, here: AbsolutePath, entry: string) {
  const head = path.join(entry, "HEAD")
  const start = (yield* files.bytes(head, POINTER_LIMIT))?.subarray(0, 255)
  if ((yield* files.link(head)) || !HEAD_TEXT.test(start === undefined ? "" : String.fromCharCode(...start)))
    return undefined
  // `commondir` moves refs, objects and config to another directory. `git worktree add` writes it into an entry under
  // `worktrees` and never into a `.git` directory, so one here is a layout that a clone forged for git to follow. Git
  // looks for `objects` and `refs` in the directory it names, which is read no further than that.
  const commondir = path.join(entry, "commondir")
  if ((yield* files.stat(commondir)) !== undefined) {
    const named = files.place(entry, line(yield* files.text(commondir, POINTER_LIMIT)))
    if (named === undefined || !(yield* shared(files, named))) return undefined
    return unverified(here, entry)
  }
  // A `commondir` that is a link the reader does not follow (it leads to a share, or nowhere) answers as not there, but
  // git would follow it: the layout is named and not read further (class 6).
  if (yield* files.link(commondir)) return unverified(here, entry)
  if (!(yield* shared(files, entry))) return undefined
  return {
    worktree: here,
    gitDirectory: AbsolutePath.make(entry),
    commonDirectory: AbsolutePath.make(entry),
    canonical: here,
    verified: true,
  } satisfies Layout
})

// What git reads of `HEAD`: its first 255 bytes, which start with `ref:`, any spaces, tabs or line breaks, and `refs/`, or
// with a commit ID (40 hex digits, which a 64-digit one starts with too).
const HEAD_TEXT = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/

// The directories that every git directory needs beside its `HEAD`. Git asks that it may search each of them (`access`
// with `X_OK`), which a folder whose mode is 000 does not allow.
const shared = Effect.fnUntraced(function* (files: Files, directory: string) {
  for (const name of ["objects", "refs"]) {
    const folder = path.join(directory, name)
    if ((yield* files.stat(folder))?.type !== "Directory" || !(yield* files.searchable(folder))) return false
  }
  return true
})

// A `.git` file is a pointer. An invalid one is not a repository, as for git. A valid one is a linked worktree only when its
// repository lists the folder.
const pointed = Effect.fnUntraced(function* (files: Files, here: AbsolutePath, entry: string) {
  const text = yield* files.text(entry, POINTER_LIMIT)
  const named = text === undefined ? undefined : POINTER.exec(text)?.[1]
  if (named === undefined) return undefined
  // A target that Orbit cannot match to this folder is named by the pointer only. Matching it reads the `commondir` and
  // `gitdir` files of the target, and nothing else there is opened.
  const target = files.place(here, named)
  return (target === undefined ? undefined : yield* linked(files, here, entry, target)) ?? unverified(here, entry)
})

// `git worktree add` makes a folder whose `.git` file names an entry `<common>/worktrees/<name>`. That entry's `commondir`
// file names `<common>`, and its `gitdir` file names this folder's `.git` back. A `.git` file can name any entry, and a forged
// entry can name any `commondir`, but only a repository that the folder was added to lists it, so the entry has to sit
// directly under the `worktrees` of the `commondir` it names, and name this very `.git` (class 3). The back-link's folder is
// resolved and `.git` joined to it, so a `.git` that is itself a link cannot stand for another folder's. The entry's own
// pointers are read against its real path, as git reads them, so a `..` in them climbs from where the entry really is.
const linked = Effect.fnUntraced(function* (files: Files, here: AbsolutePath, entry: string, target: string) {
  const base = yield* files.real(target)
  if (base === undefined) return undefined
  const common = files.place(base, line(yield* files.text(path.join(base, "commondir"), POINTER_LIMIT)))
  const back = files.place(base, line(yield* files.text(path.join(base, "gitdir"), POINTER_LIMIT)))
  if (common === undefined || back === undefined) return undefined
  const commonDirectory = yield* files.real(common)
  const listed = yield* files.real(path.dirname(back))
  if (commonDirectory === undefined || listed === undefined) return undefined
  if (!same(path.dirname(base), path.join(commonDirectory, "worktrees"))) return undefined
  if (!same(path.join(listed, path.basename(back)), entry)) return undefined
  return {
    worktree: here,
    gitDirectory: AbsolutePath.make(base),
    commonDirectory: AbsolutePath.make(commonDirectory),
    // The main checkout is the folder around a `.git`; the common directory of a bare repository is the checkout itself.
    canonical: AbsolutePath.make(same(path.basename(commonDirectory), ".git") ? path.dirname(commonDirectory) : commonDirectory),
    verified: true,
  } satisfies Layout
})

// The one line of a pointer file, or none for a file that is empty, has more lines, or was not read.
const line = (text: string | undefined) => (text === undefined ? undefined : /^([^\r\n]+)\r?\n?$/.exec(text)?.[1])

// A pointer file as git reads one: every line break at its end is dropped. A path with a line break inside it, which git
// would keep, is none, the stricter answer.
const trimmed = (text: string | undefined) => (text === undefined ? undefined : /^([^\r\n]+)[\r\n]*$/.exec(text)?.[1])

// Two real paths name the same place. `path.relative` ignores case on Windows, as the file system does.
const same = (left: string, right: string) => path.relative(left, right) === ""

// Whether `start`, the folder git starts in as it is spelled, is on another drive than `real`, the real path of it or of a
// folder above it.
const crossed = (start: string, real: string) => GitPointer.crossed(FSUtil.windowsPath(start), real)

type Files = ReturnType<typeof reader>

// What the reader asks of the disk. Every name is asked about a share and a link first, because a clone chooses the names
// and opening one that leads to a share connects to a host of its choosing (class 6). A name that is blocked, missing,
// too large or unreadable answers as not there, never as a failure (class 7). `moved` says that the folder git starts in
// is on another drive than its real path (`crossed`).
function reader(fs: FSUtil.Interface, moved: boolean) {
  // The place that the text of a pointer names against `base`, a real path, by the one reading that flow shares
  // (`GitPointer.place`), or none where Orbit cannot tell which place git reads.
  const place = (base: string, named: string | undefined) => GitPointer.place(base, named, moved)
  // The links on the way to each name are read once for every question of one call.
  const reads: LinkShare.Reads = new Map()
  const stat = Effect.fnUntraced(function* (file: string) {
    if (yield* LinkShare.blocked(fs, file, reads)) return undefined
    return yield* fs.stat(file).pipe(Effect.orElseSucceed(() => undefined))
  })
  const text = Effect.fnUntraced(function* (file: string, limit: number) {
    const info = yield* stat(file)
    if (info?.type !== "File" || Number(info.size) > limit) return undefined
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))
  })
  const bytes = Effect.fnUntraced(function* (file: string, limit: number) {
    const info = yield* stat(file)
    if (info?.type !== "File" || Number(info.size) > limit) return undefined
    return yield* fs.readFile(file).pipe(Effect.orElseSucceed(() => undefined))
  })
  // Whether a name can be looked up in a directory, which is what searching it means: `.` is a name in every directory,
  // so asking for it looks inside without opening any name that a clone chose. Called only for a directory that `stat`
  // found, after the share check.
  const searchable = (directory: string) =>
    fs.stat(`${directory}${path.sep}.`).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
  // The real path, as the trust store spells it, so that two answers about one place agree.
  const real = Effect.fnUntraced(function* (file: string) {
    if (yield* LinkShare.blocked(fs, file, reads)) return undefined
    return yield* fs.realPath(file).pipe(Effect.map(FSUtil.normalizePath), Effect.orElseSucceed(() => undefined))
  })
  const link = (file: string) => fs.readLink(file).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
  return { stat, text, bytes, searchable, real, link, place }
}
