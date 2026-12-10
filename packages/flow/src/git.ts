export * as Git from "./git.js"

import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { appendFile, lstat, readdir, readFile, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { GitPointer } from "@orbit/util/git-pointer"
import { GitSubmodules } from "@orbit/util/git-submodules"
import { LinkShare } from "@orbit/util/link-share"
import { which } from "@orbit/util/which"

// Worktrees give each agent its own checkout and branch, so agents running in parallel never touch the same files.
// They live under .orbit/worktrees/<run>/<node> and branch from the commit the run started at.

/**
 * Runs git in `directory`. Git looks for the repository there and in the folders above it up to `top` (`directory` when not
 * given), and never above (`GIT_CEILING_DIRECTORIES`): a `.git` that git passes over would otherwise hand the command, with
 * the config of the repository above, to a folder that nobody was asked about (class 1, class 3). A folder above `top`
 * whose path holds the list separator cannot be given to git that way, and git is then not started.
 */
export async function git(directory: string, args: ReadonlyArray<string>, top = directory) {
  const result = await spawn(directory, args, top)
  return { code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

// `git`, with the output as git wrote it.
async function spawn(directory: string, args: ReadonlyArray<string>, top: string) {
  // Without git, every directory is simply not a repository: runs still work, without worktrees or merges. Git starts in
  // the repository, and Windows looks for a bare program name in the working folder first, so it is found with the
  // runner's `which` and started by that full path (class 10).
  const program = which("git")
  if (!program) return { code: 127, stdout: "", stderr: "git is not installed or not on PATH" }
  const bound = path.resolve(top)
  const above = path.dirname(bound)
  if (above.includes(path.delimiter))
    return { code: 1, stdout: "", stderr: "git was not started: the folder above the repository cannot be its ceiling" }
  // Worktrees nest deep under .orbit/worktrees; on Windows that passes the 260-character path limit without this.
  const options = process.platform === "win32" ? ["-c", "core.longpaths=true"] : []
  const child = Bun.spawn([program, ...GitSubmodules.skip([...options, ...args])], {
    cwd: directory,
    env: {
      ...process.env,
      [GitSubmodules.VARIABLE]: "all",
      ...(above === bound ? {} : { GIT_CEILING_DIRECTORIES: above }),
    },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

async function ok(directory: string, args: ReadonlyArray<string>) {
  const result = await git(directory, args)
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`)
  return result.stdout
}

/** The folders that the trust decision for a run's folder covers, as the server resolved its project. */
export interface Project {
  /** The project's folder: git looks for a repository no further up than it. */
  readonly directory: string
  /** The project's main checkout, which is the project's folder unless that is a linked worktree. */
  readonly canonical: string
}

/**
 * The repository that git uses in `directory`, a folder that is trusted: `root` is its work tree, or `outside` names the
 * part of it (work tree, git directory or common directory) that lies outside `directory` and the project's folders, and
 * neither is set outside a repository. Git follows what a folder's `.git` names (a `gitdir:` pointer, a link, a
 * `commondir`) and reads the config of the directory it lands in, includes and all, as soon as it starts, then applies
 * its hooks. So where the `.git` leads is first read from the files (`pointer`), and git is not started unless every
 * place is inside the folders that the decision covers. Then git is asked which directories it uses (`rev-parse`, which
 * starts no program that a config names), and its answer is judged the same way (class 1, class 3). Without `project`,
 * git looks only in `directory`.
 */
export async function root(
  directory: string,
  project: Project = { directory, canonical: directory },
): Promise<{ readonly root?: string; readonly outside?: string }> {
  const real = (file: string) => realpath(file).catch(() => undefined)
  const folders = await Promise.all([directory, project.directory, project.canonical].map(real))
  const inside = (place: string) => folders.some((folder) => folder !== undefined && within(folder, place))
  const led = await pointer(directory, project.directory)
  if (led === undefined) return {}
  if ("outside" in led) return led
  const away = led.places.find((place) => !inside(place))
  if (away !== undefined) return { outside: away }
  const result = await spawn(
    directory,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
    project.directory,
  )
  // One path a line, in the order asked, and nothing trimmed: a path with a line break in it gives more lines and is not
  // taken apart, and a name that ends in a space keeps it.
  const lines = result.stdout.replace(/\n$/, "").split("\n")
  if (result.code !== 0 || lines.length !== 3) return {}
  const places = await Promise.all(lines.map((line) => real(process.platform === "win32" ? line.replace(/\r$/, "") : line)))
  const outside = lines.find((line, index) => {
    const place = places[index]
    return place === undefined || !inside(place)
  })
  return outside === undefined ? { root: places[0] } : { outside }
}

/**
 * Where the git directory nearest to `directory` (`nearest`, no higher than `top`) leads, read from files with no
 * process, as core's `GitAccess.precheck` reads it: `places` are the real paths git would read from (the folder, the git
 * directory that a link or a `gitdir:` line reaches or the `.git` directory or bare folder itself, and the directory its
 * `commondir` names), and `outside` names a pointer that leads to a share or a device (never opened), to a place that is
 * not there, or that cannot be read, or an `objects` or `refs` there that is a link to a share or to nowhere. Each
 * pointer is parsed as git parses it, which drops every line break at its end. Undefined outside a repository.
 */
export async function pointer(
  directory: string,
  top: string,
): Promise<{ readonly places: readonly string[] } | { readonly outside: string } | undefined> {
  const found = nearest(directory, top)
  if (found === undefined) return undefined
  // `lstat` takes a link for a link, so a directory here is the git directory itself. A `.git` gone since `nearest` saw
  // it reads as a pointer that names nothing. A link is followed to where it leads (`reach`), as core's `GitLayout.leads`
  // follows it: its own path is no pointer text, so it is never read by `GitPointer.place`, which would refuse a folder
  // whose name it does not take (class 3).
  const info = quietly(() => lstatSync(found.entry))
  const target = info?.isDirectory()
    ? found.entry
    : info?.isSymbolicLink()
      ? reach(found.entry)
      : follow(found.folder, GITFILE.exec(small(found.entry) ?? "")?.[1], found.moved)
  if (target === undefined) return { outside: found.entry }
  const common = shared(target, found.moved)
  if (common === undefined) return { outside: path.join(target, "commondir") }
  // Git asks whether it may search `objects` and `refs`, which follows a link.
  const part = ["objects", "refs"]
    .map((name) => path.join(common, name))
    .find((item) => quietly(() => lstatSync(item))?.isSymbolicLink() && reach(item) === undefined)
  if (part !== undefined) return { outside: part }
  return { places: common === target ? [found.folder, target] : [found.folder, target, common] }
}

/**
 * The folder that holds the git directory nearest to `directory` (`nearest`), found with `lstat` and no process, or
 * undefined outside a repository. The commands that only read the run store use it: starting git in a folder applies the
 * config that the folder ships, which can name programs to run or shares to open, and these commands run before anyone
 * is asked about it. The walk starts from where `directory` really is and goes no higher than `top`, the folder whose
 * trust was decided (the project's folder as the server resolved it), so a store above that folder is never opened
 * (class 3, class 4).
 */
export function holder(directory: string, top: string) {
  return nearest(directory, top)?.folder
}

// The first git directory that git started in `directory` would take, as core's `GitLayout.nearest` finds it: at each
// folder up to `top`, a `.git` in any form but a directory that git passes over for sure (`takes`), and else the folder
// itself when git may take it for a bare repository. A `.git` link is never followed to decide this, so a link to a
// share is not opened and a link that leads nowhere is not passed over (class 3, class 6). `entry` is the `.git`, or the
// folder for a bare repository, and `moved` says that `directory`, as git is started in it, is on another drive than its
// real path (a `subst` drive), where `GitPointer.place` refuses a relative pointer.
function nearest(directory: string, top: string) {
  const start = realOr(directory)
  const bound = realOr(top)
  const moved = GitPointer.crossed(directory, start)
  for (let folder = start; within(bound, folder); folder = path.dirname(folder)) {
    const entry = path.join(folder, ".git")
    const info = quietly(() => lstatSync(entry))
    if (info !== undefined && (!info.isDirectory() || takes(entry, moved))) return { folder, entry, moved }
    if (takes(folder, moved)) return { folder, entry: folder, moved }
    if (path.dirname(folder) === folder) return undefined
  }
  return undefined
}

// Whether git may take `directory` for a git directory, by the rule of core's `GitLayout` (`takes`): only a shape that git
// passes over for sure answers no, which is no `HEAD`, a `HEAD` file that names no ref in its first 255 bytes, and an
// `objects` or `refs` that is not there or is a folder that may not be searched, where the shared files are. A `HEAD`
// that is a link or past 4 KiB, a `commondir` that cannot be followed, and an `objects` or `refs` that is a link or not a
// folder answer yes.
function takes(directory: string, moved: boolean) {
  const head = path.join(directory, "HEAD")
  const info = quietly(() => lstatSync(head))
  if (info === undefined || info.isDirectory()) return false
  if (info.isSymbolicLink()) return true
  const start = info.size > POINTER_LIMIT ? undefined : quietly(() => readFileSync(head))?.subarray(0, 255)
  if (start === undefined) return true
  if (!HEAD_TEXT.test(String.fromCharCode(...start))) return false
  const common = shared(directory, moved)
  if (common === undefined) return true
  return ["objects", "refs"].every((name) => {
    const part = path.join(common, name)
    const found = quietly(() => lstatSync(part))
    if (found === undefined) return false
    return !found.isDirectory() || quietly(() => statSync(`${part}${path.sep}.`)) !== undefined
  })
}

// The directory with the shared files of the git directory `directory`, as a real path: the one its `commondir` names,
// read as git reads it, or `directory` itself when it has none. Undefined when its `commondir` cannot be read, or names
// a share, a device or a place that is not there; a `commondir` that is a link to a share is not opened (class 6).
function shared(directory: string, moved: boolean) {
  const commondir = path.join(directory, "commondir")
  if (quietly(() => lstatSync(commondir)) === undefined) return directory
  if (LinkShare.ofSync(commondir) !== undefined) return undefined
  return follow(directory, /^([^\r\n]+)[\r\n]*$/.exec(small(commondir) ?? "")?.[1], moved)
}

// The real path that the text of a pointer names against `base`, a real path, by the one reading that core's `GitLayout`
// shares (`GitPointer.place`), which takes only a shape that names one place.
function follow(base: string, named: string | undefined, moved: boolean) {
  const target = GitPointer.place(base, named, moved)
  return target === undefined ? undefined : reach(target)
}

// The real path of `file`, where the links on the way to it lead, as core's reader answers it (`files.real`), or
// undefined where a link on the way sends it to a share, which is refused before it is opened (class 6), or nowhere.
function reach(file: string) {
  if (LinkShare.ofSync(file) !== undefined) return undefined
  return quietly(() => realpathSync.native(file))
}

// A pointer file holds one path, so a file past 4 KiB is not git's.
function small(file: string) {
  const info = quietly(() => statSync(file))
  if (info === undefined || !info.isFile() || info.size > POINTER_LIMIT) return undefined
  return quietly(() => readFileSync(file, "utf8"))
}

const POINTER_LIMIT = 4096

// A `.git` file as git reads one: `gitdir: ` and a path, with every line break at its end dropped.
const GITFILE = /^gitdir: ([^\r\n]+)[\r\n]*$/

// What git reads of `HEAD`: its first 255 bytes, which start with `ref:`, any spaces, tabs or line breaks, and `refs/`, or
// with a commit ID.
const HEAD_TEXT = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/

// A question of the disk that fails (not there, not allowed, not a folder) answers as nothing.
function quietly<A>(ask: () => A) {
  try {
    return ask()
  } catch {
    return undefined
  }
}

// The real path of a folder, or its resolved spelling when it is not there. `native` writes a Windows 8.3 short name
// (`RUNNER~1`) in full, as the server's `realpath` does; the other one keeps it, and the start then never lies within
// a bound the server named.
function realOr(directory: string) {
  const resolved = path.resolve(directory)
  return existsSync(resolved) ? realpathSync.native(resolved) : resolved
}

export const head = (directory: string) => ok(directory, ["rev-parse", "HEAD"])

export function branch(run: string, node: string) {
  return `orbit/${run}/${node.replace(/[^a-zA-Z0-9._-]+/g, "-")}`
}

// A run ID is a folder under .orbit/worktrees and part of a branch name, and git reads the branch name as a pattern. The
// runner makes `run_<timestamp>_<hex>`, but an ID can also come from a run store, which a repository can ship, so it is
// one plain name or it is not a run: no separator that leads out of the folder (`../..`), no `.` or `..`, and no
// character that a pattern or a file system treats as more than itself.
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function runFolder(repository: string, run: string) {
  if (!PLAIN_NAME.test(run)) throw new Error(`Not a run: ${JSON.stringify(run)}`)
  return path.join(repository, ".orbit", "worktrees", run)
}

/** Create (or reuse, on resume) the worktree for a node, branching from `base`. */
export async function worktree(repository: string, run: string, node: string, base: string) {
  const segment = node.replace(/[^a-zA-Z0-9._-]+/g, "-")
  // A node named `.` or `..`, or with no name, would be the run's folder or the one that holds every run's.
  if (/^\.*$/.test(segment)) throw new Error(`Not a node: ${JSON.stringify(node)}`)
  const directory = path.join(runFolder(repository, run), segment)
  const name = branch(run, node)
  if (existsSync(directory)) return { directory, branch: name }
  // Parallel nodes of one run add worktrees to the same repository, and git can fail one of several concurrent adds
  // with "failed to read .git/worktrees/<sibling>/commondir". The adds of a repository therefore run one at a time.
  const previous = adding.get(repository) ?? Promise.resolve()
  const add = previous.then(async () => {
    const exists = (await git(repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])).code === 0
    await ok(repository, ["worktree", "add", ...(exists ? [directory, name] : ["-b", name, directory, base])])
  })
  // The chain goes on after a failed add; each caller still sees its own result.
  adding.set(
    repository,
    add.catch(() => undefined),
  )
  await add
  return { directory, branch: name }
}

const adding = new Map<string, Promise<void>>()

/** Commit whatever the agent changed in its worktree; returns false when nothing changed. */
// Caches that tools such as pytest create as a side effect. An agent committing them would put them on its branch,
// and the merge would then collide with the user's own untracked copies.
const GENERATED = ["__pycache__", "*.pyc", ".pytest_cache", ".mypy_cache", ".ruff_cache", "node_modules", ".DS_Store"]

export async function commit(directory: string, message: string) {
  // `git add` takes no switch that keeps it out of a submodule (`GitSubmodules`), so each gitlink of the index is left
  // out by name.
  const gitlinks = (await ok(directory, ["ls-files", "--stage", "-z"]))
    .split("\0")
    .flatMap((entry) =>
      entry.startsWith("160000 ") ? [`:(exclude,literal)${entry.slice(entry.indexOf("\t") + 1)}`] : [],
    )
  await ok(directory, [
    "add",
    "-A",
    "--",
    ".",
    ...GENERATED.map((pattern) => `:(exclude,glob)**/${pattern}/**`),
    ...GENERATED.map((pattern) => `:(exclude,glob)**/${pattern}`),
    ...gitlinks,
  ])
  if ((await git(directory, ["diff", "--cached", "--quiet"])).code === 0) return false
  await ok(directory, ["-c", "user.name=Orbit", "-c", "user.email=orbit@localhost", "commit", "-q", "-m", message])
  return true
}

/** Tracked files with uncommitted changes; a merge into the checkout would refuse to overwrite them. */
export async function dirty(repository: string) {
  return (await ok(repository, ["diff", "--name-only", "HEAD"])).split("\n").filter(Boolean)
}

/** Merge `name` into the checkout at `repository`; on conflict, abort and report the conflicting files. */
export async function merge(repository: string, name: string, message: string) {
  // Before it merges, git saves the work tree with a `git stash create` of its own, which takes no switch.
  const result = await git(repository, [
    ...GitSubmodules.pinned(await submodules(repository)),
    "-c",
    "user.name=Orbit",
    "-c",
    "user.email=orbit@localhost",
    "merge",
    "--no-ff",
    "-m",
    message,
    name,
  ])
  if (result.code === 0) return { merged: true as const }
  // Git refuses before touching anything when the merge would overwrite local files; nothing to abort.
  const blocked = [...(result.stderr + "\n" + result.stdout).matchAll(/^\t(.+)$/gm)].map((match) => match[1].trim())
  if (/would be overwritten by merge/.test(result.stderr))
    return { merged: false as const, files: [], blocked: blocked.length > 0 ? blocked : ["local files"] }
  const files = (await git(repository, ["diff", "--name-only", "--diff-filter=U"])).stdout.split("\n").filter(Boolean)
  await git(repository, ["merge", "--abort"])
  // An aborted merge can leave a file behind on Windows (line-ending conversion under core.autocrlf, or a file that
  // was briefly locked). Merges only start in a clean checkout, so anything still changed came from this merge.
  const left = await dirty(repository)
  if (left.length > 0) await git(repository, ["checkout", "HEAD", "--", ...left])
  if (files.length === 0) throw new Error(`git merge ${name} failed: ${result.stderr || result.stdout}`)
  return { merged: false as const, files, blocked: [] }
}

// The names that `.gitmodules` gives the submodules of the checkout at `repository`, read from where git reads it to
// compare the work tree: the file in the work tree, else the one in the index, else the one in HEAD.
async function submodules(repository: string) {
  const sources = existsSync(path.join(repository, ".gitmodules"))
    ? [["--file", ".gitmodules"]]
    : [
        ["--blob", ":.gitmodules"],
        ["--blob", "HEAD:.gitmodules"],
      ]
  for (const source of sources) {
    const listed = await spawn(
      repository,
      ["config", ...source, "-z", "--name-only", "--get-regexp", "^submodule\\..*\\.path$"],
      repository,
    )
    // 1: the file names no submodule. Anything else: there is no such file, and the next source is read.
    if (listed.code === 0 || listed.code === 1)
      return listed.stdout
        .split("\0")
        .filter(Boolean)
        .map((key) => key.slice("submodule.".length, -".path".length))
  }
  return []
}

/** Keep run data and worktrees out of the user's status without touching their tracked .gitignore. */
export async function exclude(repository: string) {
  const file = path.join(
    await ok(repository, ["rev-parse", "--git-common-dir"]).then((dir) => path.resolve(repository, dir)),
    "info",
    "exclude",
  )
  const current = await readFile(file, "utf8").catch(() => "")
  if (current.split("\n").includes(".orbit/")) return
  await appendFile(file, `${current.endsWith("\n") || current === "" ? "" : "\n"}.orbit/\n`)
}

/** What a worktree changed since `base`, for a reviewer; cut at `limit` characters. */
export async function diff(directory: string, base: string, limit = 40_000) {
  const text = await ok(directory, [
    "diff",
    base,
    "--",
    ".",
    ...GENERATED.map((pattern) => `:(exclude,glob)**/${pattern}/**`),
  ])
  return text.length > limit ? `${text.slice(0, limit)}\n… diff cut at ${limit} characters` : text
}

// Whether `candidate` is a folder under `folder`, judged the way the platform compares paths: a drive letter or a folder
// name that differs only in case is the same place on Windows, which a string prefix test misses.
function inside(folder: string, candidate: string) {
  const relative = path.relative(folder, candidate)
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}

/**
 * Whether `worktree`, a folder that a run store names as a node's worktree, is one of the worktrees that runs make in
 * `repository`: its real path lies below the repository's own `.orbit/worktrees`, taken from the repository's real path
 * without following `.orbit` or `.orbit/worktrees`. The store is a file that a clone ships, so a path it names may lead
 * anywhere, and a check, a reviewer and a diff would run there with that folder's config (class 3, class 5). A link in
 * `.orbit` itself makes no worktree its own, as `clean` refuses to work through one.
 */
export async function owns(repository: string, worktree: string) {
  const [top, place] = await Promise.all(
    [realpath(repository), realpath(worktree)].map((item) => item.catch(() => undefined)),
  )
  return top !== undefined && place !== undefined && inside(path.join(top, ".orbit", "worktrees"), place)
}

// Whether `candidate` is `folder` or inside it, compared as `inside` compares.
function within(folder: string, candidate: string) {
  return path.relative(folder, candidate) === "" || inside(folder, candidate)
}

/**
 * Remove a run's worktrees and branches; returns how many of each went. When `.orbit`, `.orbit/worktrees` or the run's
 * folder is a link, it removes nothing and returns that path as `refused`.
 */
export async function clean(repository: string, run: string) {
  // Git lists a worktree under the long name of each folder in the case it has on disk, and `repository` may spell a
  // folder with other case or by its 8.3 short name, so the repository is taken by its real path and each listed worktree
  // too (class 4). The run's folder is then named under the repository and never resolved: a clone can ship any of the
  // three folders as a link, which would make a folder outside .orbit/worktrees, and a person's own worktrees in it, the
  // run's to remove by force.
  const folder = runFolder(await real(repository), run)
  const parts = [path.dirname(path.dirname(folder)), path.dirname(folder), folder]
  const links = await Promise.all(parts.map((part) => lstat(part).then((stat) => stat.isSymbolicLink(), () => false)))
  const refused = parts.find((_, index) => links[index])
  if (refused !== undefined) return { worktrees: 0, branches: 0, refused }
  const listed = (
    await Promise.all(
      (await ok(repository, ["worktree", "list", "--porcelain"]))
        .split("\n")
        .flatMap((line) => (line.startsWith("worktree ") ? [path.resolve(line.slice("worktree ".length))] : []))
        .map(async (directory) => ({ directory, inside: inside(folder, await real(directory)) })),
    )
  ).flatMap((entry) => (entry.inside ? [entry.directory] : []))
  for (const directory of listed) await ok(repository, ["worktree", "remove", "--force", directory])
  await ok(repository, ["worktree", "prune"])
  await rm(folder, { recursive: true, force: true })
  const parent = path.dirname(folder)
  if ((await readdir(parent).catch(() => [])).length === 0) await rm(parent, { recursive: true, force: true })
  const branches = (await ok(repository, ["for-each-ref", "--format=%(refname:short)", `refs/heads/orbit/${run}/`]))
    .split("\n")
    .filter(Boolean)
  if (branches.length > 0) await ok(repository, ["branch", "-D", ...branches])
  return { worktrees: listed.length, branches: branches.length }
}

// The real path of `file`: of the nearest folder up from it that exists, followed by the rest as written. Git keeps
// listing a worktree whose folder was deleted until it is pruned.
async function real(file: string): Promise<string> {
  const found = await realpath(file).catch(() => undefined)
  if (found !== undefined) return found
  const parent = path.dirname(file)
  if (parent === file) return file
  return path.join(await real(parent), path.basename(file))
}
