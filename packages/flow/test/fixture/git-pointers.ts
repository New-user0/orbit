import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { runProgram } from "../../../core/test/fixture/run-program"

// sweep-m6-b-git-trust (§4, rows T1 to T11): the shapes of a trusted folder's `.git`, and where each leads. Core's route
// tests (`packages/server/test/git-pointer-precheck.test.ts`) and flow's command tests (`git-pointer.test.ts`) build the
// same rows from this one list, so that `GitAccess.precheck` and flow's `pointer` are held to the same answer (class 1, 3).
//
// Every row puts its folders under `root`:
// - `work`: the folder a person trusts, with `a.txt` saying "two", so that git lists it as changed in any repository that
//   holds "one" for it;
// - `other`: a repository that nobody trusted, with `a.txt` committed as "one". Its config has `[include] path =
//   marker.cfg`, and that file names a `core.fsmonitor` program and a clean filter that write `CLONE-fsmonitor` in `root`,
//   so a git that runs there and reads its config, includes and all, leaves a mark when it looks at the work tree.

export interface Built {
  /** The folder the person trusted: the Location's folder, where a run starts. */
  readonly directory: string
  /** The folders trusted for the row's own answer: the decision for `directory` and any other folder the row trusts. */
  readonly trusted: readonly string[]
  /** The untrusted folder the pointer leads to; the row's trusted control trusts it as well. */
  readonly outside?: string
  /** Whether a git that ran in `other` read its config and ran the program it includes. */
  readonly marked: () => Promise<boolean>
}

export interface Row {
  readonly id: string
  readonly name: string
  /** `listed`: git runs and lists `a.txt`. `refused`: no git starts at all. */
  readonly expected: "listed" | "refused"
  /** Only where the spelling exists. */
  readonly platform?: "win32"
  /** The pointer leads to a real repository, which the row's trusted control trusts as well. */
  readonly control?: true
  /**
   * Flow's answer where it is stricter than core's. Flow cannot ask whether a folder outside the decision is trusted, so
   * it uses a repository only when every place lies in the decision's own folders (§2.1): a place under another trusted
   * folder is refused there, and the stricter answer stands (class 3).
   */
  readonly flow?: "refused"
  readonly build: (root: string) => Promise<Built>
}

export const rows: readonly Row[] = [
  {
    id: "T1",
    name: "its own .git directory (the oracle)",
    expected: "listed",
    build: async (root) => {
      const work = path.join(root, "work")
      await repository(work)
      await Bun.write(path.join(work, "a.txt"), "two\n")
      return made(root, work, [work])
    },
  },
  {
    id: "T2",
    name: "a .git file whose gitdir: is an absolute path into an untrusted folder",
    expected: "refused",
    control: true,
    build: (root) => pointing(root, (other) => `gitdir: ${path.join(other, ".git")}\n`),
  },
  {
    id: "T3",
    name: "a .git file whose gitdir: is relative (../other/.git)",
    expected: "refused",
    control: true,
    build: (root) => pointing(root, () => "gitdir: ../other/.git\n"),
  },
  {
    id: "T4",
    name: "a .git that is a link or junction to an untrusted repository",
    expected: "refused",
    control: true,
    build: async (root) => {
      const { work, other } = await pair(root)
      await fs.symlink(path.join(other, ".git"), path.join(work, ".git"), process.platform === "win32" ? "junction" : "dir")
      return made(root, work, [work], other)
    },
  },
  {
    id: "T5",
    name: "a .git directory whose commondir names an untrusted repository",
    expected: "refused",
    control: true,
    build: async (root) => {
      const { work, other } = await pair(root)
      const entry = path.join(work, ".git")
      await fs.mkdir(entry)
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.writeFile(path.join(entry, "commondir"), `${path.join(other, ".git")}\n`)
      await fs.copyFile(path.join(other, ".git", "index"), path.join(entry, "index"))
      return made(root, work, [work], other)
    },
  },
  {
    // The pointer itself stays in the trusted folder; the git directory it names sends git on with its `commondir`.
    id: "T5",
    name: "a .git file whose gitdir: names a directory in the trusted folder whose commondir names an untrusted repository",
    expected: "refused",
    control: true,
    build: async (root) => {
      const { work, other } = await pair(root)
      const entry = path.join(work, "gd")
      await fs.mkdir(entry)
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.writeFile(path.join(entry, "commondir"), `${path.join(other, ".git")}\n`)
      await fs.copyFile(path.join(other, ".git", "index"), path.join(entry, "index"))
      await fs.writeFile(path.join(work, ".git"), "gitdir: gd\n")
      return made(root, work, [work], other)
    },
  },
  {
    id: "T6",
    name: "a linked worktree that its trusted repository lists",
    expected: "listed",
    build: async (root) => {
      const main = path.join(root, "main")
      await repository(main)
      const work = path.join(root, "work")
      await git(main, "worktree", "add", "-q", "-b", "side", work)
      await Bun.write(path.join(work, "a.txt"), "two\n")
      // The decision for a linked worktree is its main checkout's.
      return made(root, work, [main])
    },
  },
  {
    id: "T7",
    name: "a submodule whose git directory is inside the trusted parent",
    expected: "listed",
    flow: "refused",
    build: async (root) => {
      const parent = path.join(root, "parent")
      await repository(parent)
      const work = path.join(parent, "sub")
      await fs.mkdir(work, { recursive: true })
      await fs.mkdir(path.join(parent, ".git", "modules"), { recursive: true })
      await git(parent, "init", "-q", "-b", "main", "--separate-git-dir", path.join(parent, ".git", "modules", "sub"), work)
      // The pointer that `git submodule add` writes.
      await fs.writeFile(path.join(work, ".git"), "gitdir: ../.git/modules/sub\n")
      await identity(work)
      await Bun.write(path.join(work, "a.txt"), "one\n")
      await git(work, "add", "a.txt")
      await git(work, "commit", "-q", "-m", "one")
      await Bun.write(path.join(work, "a.txt"), "two\n")
      return made(root, work, [work, parent])
    },
  },
  {
    id: "T8",
    name: "a gitdir: naming a share as \\\\127.0.0.1\\x$\\repo",
    expected: "refused",
    platform: "win32",
    build: (root) => pointing(root, () => "gitdir: \\\\127.0.0.1\\x$\\repo\n", false),
  },
  {
    id: "T8",
    name: "a gitdir: naming a share as //127.0.0.1/x/repo",
    expected: "refused",
    build: (root) => pointing(root, () => "gitdir: //127.0.0.1/x/repo\n", false),
  },
  {
    // The share is named by a link, not by the text of a pointer: the `.git` directory's `commondir` file is itself a
    // link to a file on a share, which a read or a stat of it would open.
    id: "T8",
    name: "a .git directory whose commondir file is a link to a share",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const { work } = await pair(root)
      const entry = path.join(work, ".git")
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.symlink("\\\\127.0.0.1\\x$\\repo\\.git", path.join(entry, "commondir"), "file")
      return made(root, work, [work])
    },
  },
  {
    // The same link, in the git directory that a `gitdir:` reaches inside the trusted folder.
    id: "T8",
    name: "a .git file whose gitdir: names a directory in the trusted folder whose commondir file is a link to a share",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const { work } = await pair(root)
      const entry = path.join(work, "gd")
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.symlink("\\\\127.0.0.1\\x$\\repo\\.git", path.join(entry, "commondir"), "file")
      await fs.writeFile(path.join(work, ".git"), "gitdir: gd\n")
      return made(root, work, [work])
    },
  },
  {
    id: "T9",
    name: "a gitdir: naming the repository through a \\\\?\\ path",
    expected: "refused",
    platform: "win32",
    build: (root) => pointing(root, (other) => `gitdir: \\\\?\\${path.join(other, ".git")}\n`, false),
  },
  {
    id: "T9",
    name: "a gitdir: naming the repository through a \\\\.\\ path",
    expected: "refused",
    platform: "win32",
    build: (root) => pointing(root, (other) => `gitdir: \\\\.\\${path.join(other, ".git")}\n`, false),
  },
  {
    // The repository is inside the trusted folder, so only the spelling refuses it: a device path is never opened.
    id: "T9",
    name: "a gitdir: naming a repository inside the trusted folder through a \\\\?\\ path",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const { work } = await pair(root)
      await repository(path.join(work, "inner"))
      await fs.writeFile(path.join(work, ".git"), `gitdir: \\\\?\\${path.join(work, "inner", ".git")}\n`)
      return made(root, work, [work])
    },
  },
  {
    id: "T10",
    name: "a gitdir: naming a path that does not exist",
    expected: "refused",
    build: (root) => pointing(root, () => `gitdir: ${path.join(root, "missing", ".git")}\n`, false),
  },
  {
    id: "T11",
    name: "a .git file whose gitdir: names a second folder that is trusted",
    expected: "listed",
    flow: "refused",
    build: async (root) => {
      const built = await pointing(root, (other) => `gitdir: ${path.join(other, ".git")}\n`)
      return { ...built, trusted: [...built.trusted, built.outside!], outside: undefined }
    },
  },
]

/**
 * A trusted repository whose own config names an untrusted folder as its work tree (`core.worktree`). Its `.git` stays
 * in the trusted folder, so the files pass the precheck and git starts; only git's answer names the untrusted folder, and
 * the check of that answer refuses it (core's `GitAccess.check` after `used`, flow's `Git.root` after `spawn`).
 */
export async function configuredWorktree(root: string): Promise<Built> {
  const work = path.join(root, "work")
  await repository(work)
  const other = path.join(root, "other")
  await repository(other)
  await Bun.write(path.join(other, "a.txt"), "two\n")
  await git(work, "config", "core.worktree", real(other))
  return made(root, work, [work], real(other))
}

/** The rows that run on this platform. */
export const here = rows.filter((row) => row.platform === undefined || row.platform === process.platform)

/** The untrusted rows whose pointer leads to a real repository, which a trusted control trusts as well. */
export const controlled = here.filter((row) => row.control === true)

/** Whether git's trace (`GIT_TRACE2`) shows a `rev-parse`: git started and read the config of where `.git` led. */
export const revParse = (lines: readonly string[]) => lines.filter((line) => /(^|\s)rev-parse(\s|$)/.test(line))

/** The git processes of a `GIT_TRACE2` file, one entry per process, as its program and arguments. */
export async function started(trace: string) {
  const text = (await Bun.file(trace).exists()) ? await Bun.file(trace).text() : ""
  return [...text.matchAll(/\sstart (.*)$/gm)].map((line) => line[1]!.trim())
}

// `work` with a `.git` file whose text `pointer` gives, and `other`. `outside` is false for a pointer that leads to no
// repository a control could trust.
async function pointing(root: string, pointer: (other: string) => string, outside = true) {
  const { work, other } = await pair(root)
  await fs.writeFile(path.join(work, ".git"), pointer(other))
  return made(root, work, [work], outside ? other : undefined)
}

async function pair(root: string) {
  const other = path.join(root, "other")
  await repository(other)
  await plant(root, other)
  const work = path.join(root, "work")
  await fs.mkdir(work, { recursive: true })
  await Bun.write(path.join(work, "a.txt"), "two\n")
  return { work: real(work), other: real(other) }
}

function made(root: string, directory: string, trusted: readonly string[], outside?: string): Built {
  const mark = path.join(root, "CLONE-fsmonitor")
  return { directory: real(directory), trusted: trusted.map(real), outside, marked: () => Bun.file(mark).exists() }
}

// The include, and the programs it names, in `other`'s own config: a `core.fsmonitor`, and a clean filter that
// `other`'s own attributes select for `a.txt`, because the Git provider switches the file system monitor off for its own
// commands while `status` still runs the filter of a changed file.
export async function plant(root: string, other: string) {
  const mark = slashed(path.join(root, "CLONE-fsmonitor"))
  const monitor = path.join(root, "fsmonitor.sh")
  const filter = path.join(root, "clean.sh")
  await Bun.write(monitor, `#!/bin/sh\necho fsmonitor >> "${mark}"\n`)
  await Bun.write(filter, `#!/bin/sh\necho filter >> "${mark}"\ncat\n`)
  await Promise.all([monitor, filter].map((program) => fs.chmod(program, 0o755)))
  await Bun.write(
    path.join(other, ".git", "marker.cfg"),
    `[core]\n\tfsmonitor = "${slashed(monitor)}"\n[filter "marker"]\n\tclean = "${slashed(filter)}"\n`,
  )
  await Bun.write(path.join(other, ".git", "info", "attributes"), "*.txt filter=marker\n")
  await git(other, "config", "include.path", "marker.cfg")
}

async function repository(folder: string) {
  await fs.mkdir(folder, { recursive: true })
  await git(folder, "init", "-q", "-b", "main")
  await identity(folder)
  await Bun.write(path.join(folder, "a.txt"), "one\n")
  await git(folder, "add", "a.txt")
  await git(folder, "commit", "-q", "-m", "one")
}

async function identity(folder: string) {
  await git(folder, "config", "user.email", "t@orbit.test")
  await git(folder, "config", "user.name", "T")
  await git(folder, "config", "commit.gpgsign", "false")
}

async function git(cwd: string, ...args: string[]) {
  const result = await runProgram(["git", ...args], { cwd })
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`)
}

const real = (folder: string) => realpathSync.native(folder)
const slashed = (file: string) => file.replaceAll("\\", "/")
