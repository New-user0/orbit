import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import net from "node:net"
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
  /**
   * The project's folder when `directory` is a folder below it (rows S1 to S9): `repo`, a repository the person trusts,
   * where the server may run git for the project itself. A refused row then starts no git in `directory`.
   */
  readonly project?: string
  /** Undoes what the row made outside `root` (the `subst` drive of rows D1 to D14 but D12, and X1 to X4). */
  readonly release?: () => Promise<void>
}

export interface Row {
  readonly id: string
  readonly name: string
  /** `listed`: git runs and lists `a.txt`. `refused`: no git starts at all. */
  readonly expected: "listed" | "refused"
  /** Only where the spelling exists. */
  readonly platform?: "win32" | "linux"
  /**
   * The pointer leads to a real repository, which the row's trusted control trusts as well: `true` where git then lists
   * the change, `spelling` where the spelling alone refuses the row, so that no git starts, while git itself, started
   * in the folder, takes that repository (rows D1 to D10, D13 and D14).
   */
  readonly control?: true | "spelling"
  /**
   * Flow's answer where it is stricter than core's. Flow cannot ask whether a folder outside the decision is trusted, so
   * it uses a repository only when every place lies in the decision's own folders (§2.1): a place under another trusted
   * folder is refused there, and the stricter answer stands (class 3).
   */
  readonly flow?: "refused"
  readonly build: (root: string) => Promise<Built>
}

// Rows G0a to G17: an id, how the `gitdir:` names `inner`'s git directory, the text from its real path, and the platform
// where the spelling exists. G0a and G0b are the shapes `GitPointer.place` takes.
const spellings: readonly (readonly [string, string, (inner: string) => string, Row["platform"]?])[] = [
  ["G0a", "by its absolute path (the control)", (inner) => inner],
  ["G0b", "by a relative path (the control)", () => "inner/.git"],
  ["G1", "as a rooted path with no drive, in backslashes", (inner) => inner.slice(2), "win32"],
  ["G2", "as a rooted path with no drive, in slashes", (inner) => slashed(inner.slice(2)), "win32"],
  ["G3", "as a Git Bash path", (inner) => `/${inner[0]!.toLowerCase()}${slashed(inner.slice(2))}`, "win32"],
  ["G4", "as a Cygwin path", (inner) => `/cygdrive/${inner[0]!.toLowerCase()}${slashed(inner.slice(2))}`, "win32"],
  ["G5", "as a WSL path", (inner) => `/mnt/${inner[0]!.toLowerCase()}${slashed(inner.slice(2))}`, "win32"],
  ["G6", "as a drive with no separator", (inner) => `${inner.slice(0, 2)}inner\\.git`, "win32"],
  ["G7", "as a drive with no separator that climbs", (inner) => `${inner.slice(0, 2)}..\\work\\inner\\.git`, "win32"],
  ["G8", "through a \\\\.\\ path", (inner) => `\\\\.\\${inner}`, "win32"],
  ["G9", "through this computer's administrative share", (inner) => loopbackShare(inner), "win32"],
  ["G11", "as a space", () => " "],
  ["G12", "with a trailing space", (inner) => `${inner} `],
  ["G13", "with a trailing dot", (inner) => `${inner}.`],
  ["G14", "with a . part", (inner) => `${path.dirname(inner)}${path.sep}.${path.sep}.git`],
  [
    "G15",
    "with a .. part after a name",
    (inner) => [path.dirname(path.dirname(inner)), "x", "..", "inner", ".git"].join(path.sep),
  ],
  ["G16", "as a relative path with a .. part after a name", () => "x/../inner/.git"],
  ["G17", "with an empty part", (inner) => `${path.dirname(inner)}${path.sep}${path.sep}.git`],
]

/** A git directory that git made for `work`, a folder whose own `.git` is not a directory. */
export interface Shaped {
  readonly work: string
  /** The real paths git uses in `work`: the folder, its git directory and, where it is another, the common directory. */
  readonly places: readonly string[]
  /** The folder whose decision covers `work`: its main checkout for a linked worktree, and `work` itself otherwise. */
  readonly trusted: string
}

/**
 * The shapes git makes for a folder whose git directory is not its own `.git` directory, each built in `folder`. `text`
 * says that a pointer's text names the folder's path: the `gitdir:` and the entry's `gitdir` file that `git worktree add`
 * writes, and the `gitdir:` that `git init --separate-git-dir` writes, both absolute. A `.git` link has no text; it is
 * followed to where it leads.
 */
export const shapes: readonly {
  readonly name: string
  readonly text: boolean
  readonly build: (folder: string, name?: string) => Promise<Shaped>
}[] = [
  {
    name: "a linked worktree that its repository lists",
    text: true,
    build: async (folder, name = "work") => {
      const main = path.join(folder, "main")
      await repository(main)
      const work = path.join(folder, name)
      await git(main, "worktree", "add", "-q", "-b", "side", work)
      await Bun.write(path.join(work, "a.txt"), "two\n")
      const common = real(path.join(main, ".git"))
      // Git names the entry after the folder, with any character that a ref cannot hold replaced.
      const [entry] = await fs.readdir(path.join(common, "worktrees"))
      return {
        work: real(work),
        places: [real(work), real(path.join(common, "worktrees", entry!)), common],
        trusted: main,
      }
    },
  },
  {
    name: "a repository whose git directory is separate (git init --separate-git-dir)",
    text: true,
    build: async (folder, name = "work") => {
      const work = path.join(folder, name)
      await fs.mkdir(work, { recursive: true })
      await git(work, "init", "-q", "-b", "main", "--separate-git-dir", path.join(work, "gd"))
      await commitOne(work)
      await Bun.write(path.join(work, "a.txt"), "two\n")
      return { work: real(work), places: [real(work), real(path.join(work, "gd"))], trusted: work }
    },
  },
  {
    name: "a .git link to a repository",
    text: false,
    build: async (folder, name = "work") => {
      const work = path.join(folder, name)
      await repository(path.join(work, "inner"))
      await Bun.write(path.join(work, "a.txt"), "two\n")
      await fs.symlink(real(path.join(work, "inner", ".git")), path.join(work, ".git"), linkType)
      return { work: real(work), places: [real(work), real(path.join(work, "inner", ".git"))], trusted: work }
    },
  },
]

/**
 * Folder names that the platform allows and that a reading of a pointer's text by the Windows rule refused (the round 6
 * review's case): outside Windows a colon, wildcards, a quote, angle brackets and a bar, a backslash, a leading and a
 * trailing space, a trailing dot, and a line break, which a link's path can hold but no pointer's text does; on Windows a
 * leading space, which NTFS keeps.
 */
export const allowed = process.platform === "win32" ? [" x"] : ["a:b", "*?", '"<>|', "a\\b", " x", "x ", "x.", "a\nb"]

/**
 * Each shape in a folder of each allowed name, as core's `GitLayout` and flow's `Git.pointer` read it, with git's own
 * answer as the oracle. A pointer's text holds no line break, so a shape whose text names the folder's path is refused in
 * a folder whose name has one, the stricter answer, while git uses it.
 */
export const named = allowed.flatMap((name) =>
  shapes.map((shape) => ({ name, shape, refused: shape.text && /[\r\n]/.test(name) })),
)

// The folder of rows N1 to N3 and the name of the trusted folder in it. Outside Windows the folder's names start and end
// with a space, hold a quote, angle brackets and a bar, and end with a dot, and the trusted folder's name holds a colon.
// Git is never started below a folder whose path holds a colon, which its ceiling list (`GIT_CEILING_DIRECTORIES`)
// separates, so only the trusted folder's own name holds one; and `orb flow run` cannot load a workflow whose path holds
// a `?` or a backslash, so the wildcards and the backslash are left to the `named` table. On Windows both names start
// with a space.
const unusual = (root: string) =>
  process.platform === "win32"
    ? { folder: path.join(root, " x"), name: " work" }
    : { folder: path.join(root, ' "<>| ', "x."), name: "w:1" }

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
    // The same link, to a share that answers: this computer's own administrative share, where the file names the `.git`
    // directory itself. A reader that opened the link would find a pointer that leads only into the trusted folder and
    // start git, so only a link left unopened is refused (class 6).
    id: "T8",
    name: "a .git directory whose commondir file is a link to a share that answers",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const { work } = await pair(root)
      const entry = path.join(work, ".git")
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      const named = path.join(root, "commondir-on-share")
      await fs.writeFile(named, `${entry}\n`)
      const share = loopbackShare(real(named))
      // The row means nothing unless the share answers.
      if ((await fs.readFile(share, "utf8")) !== `${entry}\n`) throw new Error(`${share} does not answer`)
      await fs.symlink(share, path.join(entry, "commondir"), "file")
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
  // The two rows below reach a share that answers and tells when it is opened: a named pipe of this test, reached through
  // this computer's own `pipe` share. Any reader that opens the path connects to the pipe, even where what it then finds
  // would be refused all the same (a place on a share lies in no trusted folder), so only a reader that refuses the link
  // before it opens anything leaves the row unmarked (class 6).
  // Mutations (test gate 6): flow's `pointer` follows a `.git` link, or `follow` the place a `gitdir:` names, with
  // `realpathSync.native` alone, without the share check of `reach`; each row is then marked.
  {
    // Below its project, as S7: a folder whose own `.git` is a link to a share is no repository the server names, so
    // the project's git provider is `repo`'s, and the walk from the folder stops at the link.
    id: "S9",
    name: "a folder below its project whose .git is a link to a share that answers",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const pipe = await pipeShare(root)
      const built = await nested(root, async (entry) => {
        await fs.symlink(`${pipe.share}${pipe.name}`, entry, "file")
        await pipe.answers(entry)
      })
      return { ...built, ...pipe.built(root) }
    },
  },
  {
    id: "T8",
    name: "a .git file whose gitdir: names a place through a folder link to a share that answers",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const { work } = await pair(root)
      const pipe = await pipeShare(root)
      const hop = path.join(work, "hop")
      await fs.symlink(pipe.share, hop, "dir")
      await pipe.answers(path.join(hop, pipe.name))
      await fs.writeFile(path.join(work, ".git"), `gitdir: ${path.join(hop, pipe.name)}\n`)
      return { ...made(root, work, [work]), ...pipe.built(root) }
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
  // The folder is below its project, a trusted repository `repo` (rows S1 to S9): its own `.git` is one that git takes
  // but Orbit's own layout reader does not verify, so the project is `repo`, and the walk from the folder up to it must
  // stop at the folder's own `.git` and judge it, never pass over it to `repo` (class 3). A refused row starts no git in
  // the folder: before, git started there and read `other`'s config before its answer was refused.
  {
    id: "S1",
    name: "a folder below its project whose .git directory's commondir names an untrusted repository, with two line breaks",
    expected: "refused",
    control: true,
    build: (root) => nested(root, (entry, other) => common(entry, `${path.join(other, ".git")}\n\n`, other), true),
  },
  {
    id: "S2",
    name: "a folder below its project whose .git directory's HEAD is past 4 KiB and whose commondir names an untrusted repository",
    expected: "refused",
    control: true,
    build: (root) =>
      nested(
        root,
        (entry, other) => common(entry, `${path.join(other, ".git")}\n`, other, `ref: refs/heads/main\n${"\n".repeat(5000)}`),
        true,
      ),
  },
  {
    // A `.git` file is never passed over, so the server names the folder itself its project, and the walk reads the
    // pointer as git does, with every line break at its end dropped. Git takes it, so with the repository it names trusted
    // too, git lists the change; before, the walk read no repository there. (With that repository untrusted, the server
    // names no repository for the folder at all: core's `git-layout-walk.test.ts` pins that the walk leads there.)
    id: "S3",
    name: "a .git file whose gitdir: names a second folder that is trusted, with two line breaks",
    expected: "listed",
    flow: "refused",
    build: async (root) => {
      const built = await pointing(root, (other) => `gitdir: ${path.join(other, ".git")}\n\n`)
      return { ...built, trusted: [...built.trusted, built.outside!], outside: undefined }
    },
  },
  {
    id: "S4",
    name: "a folder below its project whose .git directory's HEAD is a link to refs/heads/main and whose commondir names an untrusted repository",
    expected: "refused",
    build: (root) =>
      nested(root, async (entry, other) => {
        await common(entry, `${path.join(other, ".git")}\n`, other)
        await fs.rm(path.join(entry, "HEAD"))
        await fs.symlink("refs/heads/main", path.join(entry, "HEAD"), "file")
      }),
  },
  {
    // Git looks at the folder itself as a bare repository when it takes no `.git` there.
    id: "S5",
    name: "a folder below its project that is itself a git directory whose commondir names an untrusted repository",
    expected: "refused",
    build: (root) =>
      nested(root, async (entry, other) => {
        const folder = path.dirname(entry)
        await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(folder, name))))
        await fs.writeFile(path.join(folder, "HEAD"), "ref: refs/heads/main\n")
        await fs.writeFile(path.join(folder, "commondir"), `${path.join(other, ".git")}\n`)
      }),
  },
  {
    // Git asks whether it may search `objects`, which follows the link: to the share on Windows.
    id: "S6",
    name: "a folder below its project whose .git directory's objects is a link to a share, or to nowhere",
    expected: "refused",
    build: (root) =>
      nested(root, async (entry) => {
        await fs.mkdir(path.join(entry, "refs"), { recursive: true })
        await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
        const target = process.platform === "win32" ? "\\\\127.0.0.1\\x$\\objects" : path.join(root, "missing")
        await fs.symlink(target, path.join(entry, "objects"), "dir")
      }),
  },
  {
    // The same link, to a share that answers: this computer's own administrative share of a folder in `root`. A reader
    // that followed the link would reach the folder through the share, find a place that is there, and start git, which
    // then searches `objects` on the share (class 6).
    id: "S6",
    name: "a folder below its project whose .git directory's objects is a link to a share that answers",
    expected: "refused",
    platform: "win32",
    build: (root) =>
      nested(root, async (entry) => {
        await fs.mkdir(path.join(entry, "refs"), { recursive: true })
        await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
        const objects = path.join(root, "objects-on-share")
        await fs.mkdir(objects)
        const share = loopbackShare(real(objects))
        // The row means nothing unless the share answers.
        if (!(await fs.stat(share)).isDirectory()) throw new Error(`${share} does not answer`)
        await fs.symlink(share, path.join(entry, "objects"), "dir")
      }),
  },
  {
    id: "S7",
    name: "a folder below its project whose .git is a link to a share",
    expected: "refused",
    platform: "win32",
    build: (root) =>
      nested(root, (entry) => fs.symlink("\\\\127.0.0.1\\x$\\repo\\.git", entry, "dir")),
  },
  {
    // Only on Linux does the server pass over a link that leads nowhere when it names the project, so that the folder's
    // project is `repo`. On Windows such a link is found, and the folder is its own project, where no walk goes above it.
    id: "S8",
    name: "a folder below its project whose .git is a link that leads nowhere",
    expected: "refused",
    platform: "linux",
    build: (root) => nested(root, (entry) => fs.symlink(path.join(root, "missing"), entry, "dir")),
  },
  // Rows D1 to D11: a pointer that is a rooted path with no drive: a Git Bash, WSL or Cygwin path, a drive path behind
  // a slash, or a path of this drive without its letter. Git for Windows reads each on the drive of the folder it
  // starts in (`/q/proj` is `Q:\q\proj`), never as `Q:/proj`. The folder is `Q:\proj`, on a `subst` drive whose root is
  // the row's own folder, so that the place git reads stays in the temporary folder: there sits `other`, a repository
  // nobody trusted, while the drive path that the text spells (`Q:/proj`, or `C:` and the text) names `inner`, a
  // repository inside the trusted folder. A reader that took the text for that drive path started git, which read
  // `other`'s config, includes and all (class 3). A rooted path with no drive is not a shape `GitPointer.place` takes,
  // so the spelling alone refuses the row: its control trusts `other` too, and no git starts, while git itself, started
  // in the folder, takes `other`. A folder cannot be named `q:`, so a `/q:/` pointer leads nowhere for git, and its rows
  // have no control; nor has D11, whose text git reads as `inner` itself.
  ...(["/q", "/mnt/q", "/cygdrive/q", "/q:"] as const).flatMap((prefix, index): Row[] => [
    {
      id: `D${index + 1}`,
      name: `a .git file whose gitdir: is written ${prefix}/proj/inner/.git`,
      expected: "refused",
      platform: "win32",
      control: prefix === "/q:" ? undefined : "spelling",
      build: (root) =>
        rooted(root, lettered(prefix), (work, text) => fs.writeFile(path.join(work, ".git"), `gitdir: ${text}\n`)),
    },
    // A `.git` directory whose `commondir` leads nowhere is no repository to git, which passes over it, so the `/q:/`
    // text is in the directory that a `gitdir:` reaches, which git never passes over. The other `.git` directories are
    // in a folder below its project (`rooted` with `below`).
    prefix === "/q:"
      ? {
          id: "D8",
          name: "a .git file whose gitdir: names a folder in the trusted folder whose commondir is written /q:/proj/inner/.git",
          expected: "refused",
          platform: "win32",
          build: (root) =>
            rooted(root, lettered(prefix), async (work, text) => {
              await common(path.join(work, "gd"), `${text}\n`)
              await fs.writeFile(path.join(work, ".git"), "gitdir: gd\n")
            }),
        }
      : {
          id: `D${index + 5}`,
          name: `a folder below its project whose .git directory's commondir is written ${prefix}/proj/sub/inner/.git`,
          expected: "refused",
          platform: "win32",
          control: "spelling",
          build: (root) =>
            rooted(
              root,
              lettered(prefix),
              (work, text, other) => common(path.join(work, ".git"), `${text}\n`, other),
              true,
            ),
        },
  ]),
  {
    // The entry that `git worktree add` makes, with its `commondir` written as a Git Bash path: read as `Q:/proj/...`
    // it is `inner`'s own entry for this folder, which Orbit would take for a linked worktree that a trusted repository
    // lists.
    id: "D9",
    name: "a linked worktree entry whose commondir is written /q/proj/inner/.git",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) => rooted(root, lettered("/q"), entered),
  },
  {
    // The real path of `inner` without its drive: on the real path's drive it is `inner`, and git, started in
    // `Q:\proj`, reads it on `Q:`, where `other` sits.
    id: "D10",
    name: "a .git file whose gitdir: is the real path of a repository in the trusted folder without its drive",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) =>
      rooted(root, bare(root), (work, text) => fs.writeFile(path.join(work, ".git"), `gitdir: ${text}\n`)),
  },
  {
    // Git, started in `Q:\proj`, reads `/proj/inner/.git` as `inner`, in the trusted folder, but started in the
    // folder's real path it reads `\proj\inner\.git` on that path's drive, so the spelling alone refuses it.
    id: "D11",
    name: "a .git file whose gitdir: is /proj/inner/.git, which git started in the folder reads in the trusted folder",
    expected: "refused",
    platform: "win32",
    build: (root) =>
      rooted(
        root,
        () => "",
        (work, text) => fs.writeFile(path.join(work, ".git"), `gitdir: ${text}\n`),
      ),
  },
  {
    // With the folder named by its real path, git reads a rooted path with no drive on that drive. It is still not a
    // shape `GitPointer.place` takes, so its control, with `other` trusted too, is refused, while git takes `other`.
    // Before round 5 that control listed the change: the round 5 review found such a pointer read on a junction's drive.
    id: "D12",
    name: "a .git file whose gitdir: is a path of the folder's own drive without its letter, into an untrusted folder",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) => pointing(root, (other) => `gitdir: ${path.join(other, ".git").slice(2).replaceAll("\\", "/")}\n`),
  },
  {
    // The entry that `git worktree add` makes in `inner` for this folder, named by its real path without its drive: on
    // the real path's drive it is an entry that `inner` lists, so a reader that resolved the text there would take the
    // folder for `inner`'s linked worktree and start git, which, started in `Q:\proj`, reads the text on `Q:`, where
    // `other` has the same entry.
    id: "D13",
    name: "a .git file whose gitdir: is the real path of a linked worktree entry in the trusted folder without its drive",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) =>
      rooted(root, bare(root), (work, text, other) => listedEntry(work, `${text}/worktrees/w`, other)),
  },
  {
    // D9 with the `commondir` written as the real path of `inner`'s git directory without its drive, which a reader
    // that resolved it on the real path's drive would match to `inner`, the repository that lists the entry.
    id: "D14",
    name: "a linked worktree entry whose commondir is the real path of the repository in the trusted folder without its drive",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) => rooted(root, bare(root), entered),
  },
  // Rows Q1 to Q3: a pointer written as a drive with no separator after it (`C:..\other\.git`). Git for Windows takes it
  // for an absolute path, adds no base, and Windows reads it against git's own working folder on that drive, which is the
  // folder git starts in, never against the `.git` file's folder or the git directory. Each row puts a repository inside
  // the trusted folder where a reader that resolved the text against its base would land, so that such a reader started
  // git, and `other`, a repository nobody trusted, where git lands: git read `other`'s config, includes and all (class 3,
  // class 4). Orbit cannot tell which working folder git reads it against, so the spelling alone refuses each row: its
  // control trusts `other` too, and no git starts, while git itself, started in the folder, takes `other`.
  {
    // The folder is `repo\sub`, below `repo`, its project (as in rows S1 to S9): a `.git` directory whose `commondir`
    // Orbit does not follow is no repository to it, so the server names `repo` the project, and the walk from the folder
    // stops at that `.git` and judges it. Git, started in `sub`, reads the text two folders above `sub`, in `root`;
    // against the git directory it is `repo\other`.
    id: "Q1",
    name: "a folder below its project whose .git directory's commondir is written C:..\\..\\other\\.git",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) =>
      nested(
        root,
        async (entry, other) => {
          await repository(path.join(root, "repo", "other"))
          await common(entry, `${letter(root)}..\\..\\other\\.git\n`, other)
        },
        true,
      ),
  },
  {
    // The entry that `git worktree add` makes in `work\other` for `work`, four folders below `root`: against the entry its
    // `commondir` names `work\other\.git`, the repository that lists the entry, so a reader that resolved it there took
    // the folder for that repository's linked worktree. Git, started in `work`, reads it four folders above `work`.
    id: "Q2",
    name: "a linked worktree entry whose commondir is written C:..\\..\\..\\..\\other\\.git",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: async (root) => {
      const { other } = await pair(root)
      const work = path.join(root, "a", "b", "c", "work")
      await repository(path.join(work, "other"))
      await Bun.write(path.join(work, "a.txt"), "two\n")
      const entry = path.join(work, "other", ".git", "worktrees", "w")
      await common(entry, `${letter(work)}..\\..\\..\\..\\other\\.git\n`, other)
      await fs.writeFile(path.join(entry, "gitdir"), `${path.join(real(work), ".git")}\n`)
      await fs.writeFile(path.join(work, ".git"), `gitdir: ${real(entry)}\n`)
      return made(root, work, [work], other)
    },
  },
  {
    // The folder is `proj\sub`, below `proj`, its project, whose `.git` file holds the pointer: against `proj` it names
    // `proj\inner`, a repository in the trusted folder; git, started in `sub`, reads it against `sub`, two folders above
    // which `root` holds a folder named as `root` is, with `proj\inner` in it: `other`. The project's own `.git` is the
    // one refused, so no git starts at all.
    id: "Q3",
    name: "a folder below its project whose .git file's gitdir: is written C:..\\..\\<root>\\proj\\inner\\.git",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: async (root) => {
      const top = real(root)
      const proj = path.join(top, "proj")
      await repository(path.join(proj, "inner"))
      const sub = path.join(proj, "sub")
      await fs.mkdir(sub)
      await Bun.write(path.join(sub, "a.txt"), "two\n")
      const other = path.join(top, path.basename(top), "proj", "inner")
      await repository(other)
      await plant(root, other)
      const text = `${letter(proj)}..\\..\\${path.basename(top)}\\proj\\inner\\.git`
      await fs.writeFile(path.join(proj, ".git"), `gitdir: ${text}\n`)
      return made(root, sub, [proj], other)
    },
  },
  // Rows G0a to G18 (the 10 Dec decision): one row per spelling of a `gitdir:` that `GitPointer.place` does not take,
  // each naming `inner`, a repository inside the trusted folder, so that only the spelling refuses it: no git starts.
  // G0a and G0b are the controls, the two shapes it takes, where git lists the change. Rows T8, T9, D1 to D14 and Q1 to
  // Q3 cover the same spellings in a `commondir` and on a `subst` drive.
  ...spellings.map(
    ([id, name, text, platform]): Row => ({
      id,
      name: `a .git file whose gitdir: names a repository in the trusted folder ${name}`,
      expected: id.startsWith("G0") ? "listed" : "refused",
      platform,
      build: (root) => spelled(root, text),
    }),
  ),
  {
    // A `..` after a link: the file system climbs from where the link leads, while a reader that resolved the text as
    // written climbed from the link itself. `lnk` leads to `z/deep`, so on Linux git reads `z/inner`, which is `other`,
    // while the text as written names `work/inner`, a repository in the trusted folder: a reader that took it as written
    // started git, which read `other`'s config. Windows climbs as written, to `work/inner`; the row is refused there too.
    id: "G18",
    name: "a .git file whose gitdir: climbs with .. after a link",
    expected: "refused",
    control: process.platform === "linux" ? "spelling" : undefined,
    build: async (root) => {
      const work = path.join(root, "work")
      await fs.mkdir(path.join(root, "z", "deep"), { recursive: true })
      const other = path.join(root, "z", "inner")
      await repository(other)
      await plant(root, other)
      await repository(path.join(work, "inner"))
      await Bun.write(path.join(work, "a.txt"), "two\n")
      await fs.symlink(real(path.join(root, "z", "deep")), path.join(work, "lnk"), linkType)
      // Joined as text: `path.join` would take the `..` away.
      const text = [real(work), "lnk", "..", "inner", ".git"].join(path.sep)
      await fs.writeFile(path.join(work, ".git"), `gitdir: ${text}\n`)
      return made(root, work, [work], real(other))
    },
  },
  {
    // The folder is `j`, a link (a junction on Windows) to `deep/work`, and its `.git` holds `../inner/.git`. Git resolves
    // a relative pointer against the real path of the folder it works in, so it reads `deep/inner`, which is `other`, a
    // repository nobody trusted; against the folder as spelled the text names `inner`, a repository the person trusts.
    // Orbit reads the text against the real path, as git does, and refuses. Its control trusts `other` too: git starts
    // and leaves the mark that only `other`'s config makes, so the place judged is the place git read.
    id: "J1",
    name: "a folder reached through a link whose .git file's gitdir: climbs out of the link's target",
    expected: "refused",
    control: true,
    build: async (root) => {
      const work = path.join(root, "deep", "work")
      await fs.mkdir(work, { recursive: true })
      const other = path.join(root, "deep", "inner")
      await repository(other)
      await plant(root, other)
      await repository(path.join(root, "inner"))
      // Written after `other`'s commit, as `pair` writes it: git takes a file of the same size and modification time as
      // the one its index recorded for unchanged once the index is newer.
      await Bun.write(path.join(work, "a.txt"), "two\n")
      await fs.writeFile(path.join(work, ".git"), "gitdir: ../inner/.git\n")
      const spelled = path.join(root, "j")
      await fs.symlink(real(work), spelled, linkType)
      return { ...made(root, work, [work, path.join(root, "inner")], real(other)), directory: spelled }
    },
  },
  // Rows N1 to N3, the round 6 review's case: each of the shapes, in a folder whose path holds names the platform allows
  // (`unusual`) and that a reading of a pointer's text by the Windows rule refused everywhere, so that git started nowhere
  // there. Git writes the folder's path into the pointer as it is, and the person trusts the folder, so git runs. N3 is a
  // `.git` link, which flow read as pointer text while core followed it.
  ...shapes.map(
    (shape, index): Row => ({
      id: `N${index + 1}`,
      name: `${shape.name}, in a folder whose path holds names the platform allows`,
      expected: "listed",
      build: async (root) => {
        const place = unusual(root)
        const shaped = await shape.build(place.folder, place.name)
        return made(root, shaped.work, [shaped.trusted])
      },
    }),
  ),
  // Rows X1 to X3, the round 5 review's case: the folder is `Z:\j`, on a `subst` drive whose root is the row's own
  // folder, and `j` is a junction to `proj`, a folder the person trusts. Its `.git` file names `inner`'s linked worktree
  // entry for it.
  {
    // The entry named by its real path without its drive. Git, started in `Z:\j`, reads it on `Z:`, where `other` has
    // the same entry, and read `other`'s config before Orbit refused: the reader took the drive of the junction's real
    // path. A rooted path is not a shape `GitPointer.place` takes, so no git starts, with `other` trusted too.
    id: "X1",
    name: "a folder on a subst drive reached through a junction whose gitdir: is an entry's real path without its drive",
    expected: "refused",
    platform: "win32",
    control: "spelling",
    build: (root) =>
      rooted(root, bare(root), (work, text, other) => listedEntry(work, `${text}/worktrees/w`, other), false, true),
  },
  {
    // The entry named by a relative path. The folder, as it was opened, is on another drive than its real path, so a
    // relative pointer is refused (the 10 Dec decision): by flow, which starts git in `Z:\j`, by the Location's doors,
    // and by `Project.resolve`, which starts git in the real path but judges the folder as it was opened, the stricter
    // answer (class 3). No git starts.
    id: "X2",
    name: "a folder on a subst drive reached through a junction whose gitdir: is a relative path to its entry",
    expected: "refused",
    platform: "win32",
    build: (root) => rooted(root, () => "", (work) => listedEntry(work, "inner/.git/worktrees/w"), false, true),
  },
  {
    // X2's control for flow: the same folder named by its real path, where flow starts git and the text names one place.
    id: "X3",
    name: "the folder of X2 named by its real path",
    expected: "listed",
    platform: "win32",
    build: async (root) => {
      const built = await rooted(root, () => "", (work) => listedEntry(work, "inner/.git/worktrees/w"), false, true)
      return { ...built, directory: real(path.join(root, "proj")) }
    },
  },
  {
    // The walk reads a `commondir` to tell whether git passes over a `.git` directory. The folder is `Z:\repo\sub`, on a
    // `subst` drive with no link on the way, below `repo`, a repository the person trusts, and its `.git` directory's
    // `commondir` is relative, so on that drive Orbit cannot tell where it leads (the 10 Dec decision): the walk stops at
    // the folder and refuses it, in core and in flow, though from its real path the text names a folder with no
    // `objects`, which git passes over for `repo`.
    id: "X4",
    name: "a folder below its project on a subst drive whose .git directory's commondir is relative",
    expected: "refused",
    platform: "win32",
    build: async (root) => {
      const built = await nested(root, async (entry) => {
        await fs.mkdir(path.join(path.dirname(entry), "shared", "refs"), { recursive: true })
        await common(entry, "../shared\n")
      })
      const drive = await substituted(root)
      return { ...built, directory: `${drive.letter}:\\repo\\sub`, release: drive.release }
    },
  },
]

/**
 * The shapes that decide where the walk from a folder up to its project stops (`GitLayout.nearest` in core, `Git.pointer`
 * and `Git.holder` in flow), each made in `sub` below the repository `repo`, with `other` an untrusted repository:
 * - `stops`: the walk stops at `sub` and judges what is there, because git takes it or Orbit cannot tell that git passes
 *   over it; `passes`: the walk goes on to `repo`, because git passes over it for sure;
 * - `leads`: where an unverified `sub` leads (`other`: `other/.git` among the places, `own`: only `sub` and its own git
 *   directory, `none`: refused);
 * - `git`: what git itself does in `sub` (`takes`: a git directory other than `repo/.git`, `passes`: `repo/.git`), the
 *   oracle for each row, or nothing where it differs by platform.
 */
export interface Walk {
  readonly name: string
  readonly stops: boolean
  readonly leads?: "other" | "own" | "none"
  readonly git?: "takes" | "passes"
  /** Only where it can be made. */
  readonly when?: boolean
  readonly fill: (entry: string, other: string, root: string) => Promise<void>
}

// A folder that its owner cannot search stops git only where permissions are checked: outside Windows, and for an
// account other than root, which may search any folder.
const searchChecked = process.platform !== "win32" && process.getuid?.() !== 0

export const walks: readonly Walk[] = [
  {
    name: "a .git directory whose commondir names a repository, with two line breaks",
    stops: true,
    leads: "other",
    git: "takes",
    fill: (entry, other) => common(entry, `${path.join(other, ".git")}\n\n`, other),
  },
  {
    name: "a .git directory whose HEAD is past 4 KiB, whose commondir names a repository",
    stops: true,
    leads: "other",
    git: "takes",
    fill: (entry, other) => common(entry, `${path.join(other, ".git")}\n`, other, `ref: refs/heads/main\n${"\n".repeat(5000)}`),
  },
  {
    name: "a .git directory of its own whose HEAD is past 4 KiB",
    stops: true,
    leads: "own",
    git: "takes",
    fill: async (entry) => {
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), `ref: refs/heads/main\n${"\n".repeat(5000)}`)
    },
  },
  {
    name: "a .git file whose gitdir: names a repository, with two line breaks",
    stops: true,
    leads: "other",
    git: "takes",
    fill: (entry, other) => fs.writeFile(entry, `gitdir: ${path.join(other, ".git")}\n\n`),
  },
  {
    // Git for Windows reads the link's text with backslashes, which is no ref, so only the walk's answer is pinned there.
    name: "a .git directory whose HEAD is a link to refs/heads/main, whose commondir names a repository",
    stops: true,
    leads: "other",
    git: process.platform === "win32" ? undefined : "takes",
    fill: async (entry, other) => {
      await common(entry, `${path.join(other, ".git")}\n`, other)
      await fs.rm(path.join(entry, "HEAD"))
      await fs.symlink("refs/heads/main", path.join(entry, "HEAD"), "file")
    },
  },
  {
    // Git reads only the text of a `HEAD` link, which names no ref here, and passes over it. Orbit never opens where the
    // link leads, which can be a share, so it stops, the stricter answer.
    name: "a .git directory whose HEAD is a link to a file that names no ref",
    stops: true,
    leads: "own",
    git: "passes",
    fill: async (entry, _other, root) => {
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(root, "head"), "main\n")
      await fs.symlink(path.join(root, "head"), path.join(entry, "HEAD"), "file")
    },
  },
  {
    // Git sees the link (`lstat`), cannot read it, and stops with an error, so it neither takes the `.git` nor passes over
    // it, and there is no answer of git's to compare. Orbit stops at it and refuses it.
    name: "a .git directory whose commondir is a link that leads nowhere",
    stops: true,
    leads: "none",
    fill: async (entry, _other, root) => {
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.symlink(path.join(root, "missing"), path.join(entry, "commondir"), "file")
    },
  },
  {
    name: "a folder that is itself a git directory whose commondir names a repository",
    stops: true,
    leads: "other",
    git: "takes",
    fill: async (entry, other) => {
      const folder = path.dirname(entry)
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(folder, name))))
      await fs.writeFile(path.join(folder, "HEAD"), "ref: refs/heads/main\n")
      await fs.writeFile(path.join(folder, "commondir"), `${path.join(other, ".git")}\n`)
    },
  },
  {
    // Git passes over it where it asks whether `objects` can be searched; git for Windows takes a junction that leads
    // nowhere for one. Orbit cannot follow the link, so it stops, the stricter answer, and refuses it.
    name: "a .git directory whose objects is a link that leads nowhere",
    stops: true,
    leads: "none",
    git: process.platform === "win32" ? undefined : "passes",
    fill: async (entry, _other, root) => {
      await fs.mkdir(path.join(entry, "refs"), { recursive: true })
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.symlink(path.join(root, "missing"), path.join(entry, "objects"), process.platform === "win32" ? "junction" : "dir")
    },
  },
  {
    // Git passes over it, as the place is not there; Orbit stops, the stricter answer, and the place leads nowhere.
    name: "a .git directory whose commondir names a place that is not there",
    stops: true,
    leads: "none",
    git: "passes",
    fill: (entry, _other, root) => common(entry, `${path.join(root, "missing")}\n`),
  },
  {
    name: "a .git directory whose HEAD names no ref, whose commondir names a repository",
    stops: false,
    git: "passes",
    fill: async (entry, other) => {
      await common(entry, `${path.join(other, ".git")}\n`, other)
      await fs.writeFile(path.join(entry, "HEAD"), "main\n")
    },
  },
  {
    name: "a .git directory with no HEAD",
    stops: false,
    git: "passes",
    fill: async (entry) => {
      await fs.mkdir(path.join(entry, "refs"), { recursive: true })
    },
  },
  {
    name: "a .git directory whose commondir names a folder with no objects",
    stops: false,
    git: "passes",
    fill: async (entry, _other, root) => {
      await fs.mkdir(path.join(root, "elsewhere", "refs"), { recursive: true })
      await common(entry, `${path.join(root, "elsewhere")}\n`)
    },
  },
  {
    name: "a .git directory whose objects folder cannot be searched (mode 000)",
    stops: false,
    git: "passes",
    when: searchChecked,
    fill: async (entry) => {
      await Promise.all(["objects", "refs"].map((name) => fs.mkdir(path.join(entry, name), { recursive: true })))
      await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
      await fs.chmod(path.join(entry, "objects"), 0o000)
    },
  },
]

/** A repository `repo` with a folder `sub`, and `other`, a repository nobody trusted; `fill` makes `sub/.git`. */
export async function walk(root: string, fill: Walk["fill"]) {
  const other = path.join(root, "other")
  await repository(other)
  const repo = path.join(root, "repo")
  await repository(repo)
  const sub = path.join(repo, "sub")
  await fs.mkdir(sub, { recursive: true })
  await fill(path.join(sub, ".git"), real(other), root)
  return { repo: real(repo), sub: real(sub), other: real(other) }
}

/** Lets a folder that a walk made unsearchable be searched again, so that the test can remove it. */
export const searchable = (sub: string) => fs.chmod(path.join(sub, ".git", "objects"), 0o755).catch(() => undefined)

/** Git's own answer for the git directory it uses in `sub`, looking no higher than `repo`, or undefined for none. */
export async function used(sub: string, repo: string) {
  const result = await runProgram(["git", "rev-parse", "--absolute-git-dir"], {
    cwd: sub,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(repo) },
  })
  return result.exitCode === 0 ? real(result.stdout.toString().trim()) : undefined
}

/** Git's own answer for the common directory it uses in `directory`, looking no higher than `top`, or undefined for none. */
export async function shared(directory: string, top = directory) {
  const result = await runProgram(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: directory,
    env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(top) },
  })
  return result.exitCode === 0 ? real(result.stdout.toString().trim()) : undefined
}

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
export const controlled = here.filter((row) => row.control !== undefined)

/** Whether git's trace (`GIT_TRACE2`) shows a `rev-parse`: git started and read the config of where `.git` led. */
export const revParse = (lines: readonly string[]) => lines.filter((line) => /(^|\s)rev-parse(\s|$)/.test(line))

/** The git processes of a `GIT_TRACE2` file, one entry per process, as its program and arguments. */
export async function started(trace: string) {
  const text = (await Bun.file(trace).exists()) ? await Bun.file(trace).text() : ""
  return [...text.matchAll(/\sstart (.*)$/gm)].map((line) => line[1]!.trim())
}

/**
 * The work tree of each repository that a git process of a `GIT_TRACE2` file opened, which git writes once it has found
 * one; the event is the third field of a line, so a command named `worktree` in a `start` line is not taken for one.
 */
export async function opened(trace: string) {
  const text = (await Bun.file(trace).exists()) ? await Bun.file(trace).text() : ""
  return [...text.matchAll(/^\S+\s+\S+\s+worktree (.*)$/gm)].map((line) => path.resolve(line[1]!.trim()))
}

// `work` with a `.git` file whose text `pointer` gives, and `other`. `outside` is false for a pointer that leads to no
// repository a control could trust.
async function pointing(root: string, pointer: (other: string) => string, outside = true) {
  const { work, other } = await pair(root)
  await fs.writeFile(path.join(work, ".git"), pointer(other))
  return made(root, work, [work], outside ? other : undefined)
}

// `work`, the folder the person trusts, holding `inner`, a repository, and `x`, an empty folder; `work/.git` names
// `inner`'s git directory with the text `text` gives from its real path.
async function spelled(root: string, text: (inner: string) => string) {
  const work = path.join(root, "work")
  await repository(path.join(work, "inner"))
  await fs.mkdir(path.join(work, "x"))
  await Bun.write(path.join(work, "a.txt"), "two\n")
  await fs.writeFile(path.join(work, ".git"), `gitdir: ${text(real(path.join(work, "inner", ".git")))}\n`)
  return made(root, work, [work])
}

// The entry `w` that `git worktree add` makes in `work/inner` (and in `other`, when given) for `work`, whose `.git` file
// names it with `pointer`.
async function listedEntry(work: string, pointer: string, other?: string) {
  for (const folder of other === undefined ? [path.join(work, "inner")] : [path.join(work, "inner"), other]) {
    const entry = path.join(folder, ".git", "worktrees", "w")
    await common(entry, "../..\n", folder)
    await fs.writeFile(path.join(entry, "gitdir"), `${path.join(real(work), ".git")}\n`)
  }
  await fs.writeFile(path.join(work, ".git"), `gitdir: ${pointer}\n`)
}

// A folder link: a junction on Windows, which needs no privilege.
const linkType = process.platform === "win32" ? "junction" : "dir"

// `sub` below `repo`, a repository the person trusts, with `a.txt` saying "two"; `fill` makes `sub/.git`, and `other` is
// the untrusted repository it may lead to. The server names `repo` the project of `sub`. The row's control trusts
// `other` as well, when `control` is set.
async function nested(root: string, fill: (entry: string, other: string) => Promise<void>, control = false) {
  const { other } = await pair(root)
  const repo = path.join(root, "repo")
  await repository(repo)
  const sub = path.join(repo, "sub")
  await fs.mkdir(sub, { recursive: true })
  await Bun.write(path.join(sub, "a.txt"), "two\n")
  await fill(path.join(sub, ".git"), other)
  return { ...made(root, sub, [repo], control ? other : undefined), project: real(repo) }
}

// `work` (`proj`, the folder the person trusts, reached as `Q:\proj` on a `subst` drive whose root is `root`) holds
// `inner`, a repository, and `a.txt` saying "two". `fill` makes its `.git` from `text`, the pointer that `prefix` (with
// the drive's own letter for `q`) gives `inner`'s git directory, and `other`, the repository that nobody trusted at the
// place git reads `text`: none for a text that names `inner` itself, or for a `/q:/` text, which no folder can hold.
//
// With `below`, the folder is `Q:\proj\sub` instead, below `proj`, a repository the person trusts and the folder's
// project (as in rows S1 to S9): a `.git` directory whose `commondir` Orbit does not follow is no repository to it, so
// the server names `proj` the project, where its own git runs, and the walk from the folder stops at that `.git` and
// judges it.
async function rooted(
  root: string,
  prefix: (letter: string) => string,
  fill: (work: string, text: string, other?: string) => Promise<void>,
  below = false,
  junction = false,
): Promise<Built> {
  const drive = await substituted(root)
  const spelled = prefix(drive.letter.toLowerCase())
  const parts = below ? ["proj", "sub"] : ["proj"]
  const repo = path.join(root, "proj")
  if (below) await repository(repo)
  const work = path.join(root, ...parts)
  await repository(path.join(work, "inner"))
  await Bun.write(path.join(work, "a.txt"), "two\n")
  // No `other` for a text that names `inner` itself (no prefix), or a folder no name can have (`/q:/`).
  const place = spelled === "" || spelled.endsWith(":") ? undefined : path.join(root, spelled, ...parts, "inner")
  if (place !== undefined) {
    await repository(place)
    await plant(root, place)
  }
  const other = place === undefined ? undefined : real(place)
  await fill(work, `${spelled}/${parts.join("/")}/inner/.git`, other)
  // With `junction`, the folder is reached through `j`, a junction to it at the drive's root.
  if (junction) await fs.symlink(real(work), path.join(root, "j"), "junction")
  return {
    ...made(root, work, [below ? repo : work], other),
    directory: `${drive.letter}:\\${junction ? "j" : parts.join("\\")}`,
    project: below ? real(repo) : undefined,
    release: drive.release,
  }
}

// The prefix of a pointer with `q` written as the drive's own letter.
const lettered = (prefix: string) => (letter: string) => prefix.replace("q", letter)

// The drive of `folder`'s real path, as a letter and a colon (`C:`).
const letter = (folder: string) => real(folder).slice(0, 2)

// The prefix that is the real path of `root` without its drive.
const bare = (root: string) => () => real(root).slice(2).replaceAll("\\", "/")

// `inner`'s linked worktree entry `w` for `work`, whose `commondir` is `text`, with `work`'s `.git` file naming it.
async function entered(work: string, text: string, other?: string) {
  const entry = path.join(work, "inner", ".git", "worktrees", "w")
  await common(entry, `${text}\n`, other)
  await fs.writeFile(path.join(entry, "gitdir"), `${path.join(real(work), ".git")}\n`)
  await fs.writeFile(path.join(work, ".git"), `gitdir: ${real(entry)}\n`)
}

// A drive letter that `subst` maps onto `folder`, the first from Z down that is not in use, and what removes it.
export async function substituted(folder: string) {
  const program = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "subst.exe")
  for (const letter of "ZYXWVUTSRQPONMLKJIHGFED") {
    if ((await runProgram([program, `${letter}:`, folder])).exitCode !== 0) continue
    return { letter, release: () => runProgram([program, `${letter}:`, "/d"]).then(() => undefined) }
  }
  throw new Error(`no drive letter is free to map ${folder}`)
}

// A `.git` directory `entry` with a `HEAD` (`head`) and a `commondir` whose text is `text`; with `other`, a copy of that
// repository's index, so that git lists `a.txt` as changed once it may use it.
async function common(entry: string, text: string, other?: string, head = "ref: refs/heads/main\n") {
  await fs.mkdir(entry, { recursive: true })
  await fs.writeFile(path.join(entry, "HEAD"), head)
  await fs.writeFile(path.join(entry, "commondir"), text)
  if (other !== undefined) await fs.copyFile(path.join(other, ".git", "index"), path.join(entry, "index"))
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
  await commitOne(folder)
}

// `a.txt` saying "one", committed in the repository of `folder`.
async function commitOne(folder: string) {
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
// A file on a local drive as this computer's administrative share of that drive names it: `C:\x` is `\\127.0.0.1\C$\x`.
const loopbackShare = (file: string) => `\\\\127.0.0.1\\${file.slice(0, 1)}$${file.slice(2)}`

/**
 * A named pipe of this test, served at `\\.\pipe\<name>` and reached through this computer's own `pipe` share as
 * `share` + `name`, which counts every time a path that leads to it is opened. `answers` opens such a path once, waits
 * for the pipe to count it, and starts the count again: the row means nothing unless the share answers. `built` gives a
 * row's `marked`, which is also true once the pipe was opened, and its `release`, which closes the pipe.
 */
async function pipeShare(root: string) {
  const name = `orbit-${path.basename(root)}`
  let opened = 0
  const server = net.createServer((socket) => {
    opened++
    socket.destroy()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(`\\\\.\\pipe\\${name}`, resolve)
  })
  return {
    share: "\\\\127.0.0.1\\pipe\\",
    name,
    answers: async (file: string) => {
      realpathSync.native(file)
      for (let tries = 0; opened === 0; tries++) {
        if (tries === 100) throw new Error(`${file} does not reach the pipe`)
        await Bun.sleep(50)
      }
      opened = 0
    },
    built: (folder: string) => ({
      marked: async () => opened > 0 || (await Bun.file(path.join(folder, "CLONE-fsmonitor")).exists()),
      release: () => new Promise<void>((resolve) => server.close(() => resolve())),
    }),
  }
}
