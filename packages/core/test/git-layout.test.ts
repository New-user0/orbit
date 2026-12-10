import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { realpathSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Git } from "@orbit/core/git"
import { GitLayout } from "@orbit/core/git/layout"
import { AbsolutePath } from "@orbit/core/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { git, repository } from "./fixture/git"
import { runProgram } from "./fixture/run-program"
import { type Found, folders, forgeries } from "./fixture/git-forged"
import { searchable, shapes } from "./fixture/git-passed-over"
import { recordedFileSystem, sharesTouched } from "./fixture/recorded-fs"
import { canLinkFile } from "./fixture/symlink"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// The layout of a folder's git directory, read from files (class 1, 3, 4, 5, 6, 7). Git is the oracle where git makes the
// layout (a repository, a linked worktree, a bare repository's worktree): the answer has to be the one `git rev-parse` and
// `git worktree list` give. Where a clone makes the layout, the answer has to say that nothing was verified, and what the clone
// points at is read no further than the pointer and the `commondir` and `gitdir` files of the entry it names.
const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, Git.node])))

const abs = AbsolutePath.make
const SLOW = CORE_STALL_LIMIT

/** What git says about the folder, in the terms of a layout: where git makes it, the layout has to be this. */
const oracle = (folder: string) =>
  Effect.gen(function* () {
    const service = yield* Git.Service
    const repo = yield* service.repo.discover(abs(folder))
    if (!repo) return yield* Effect.die(new Error(`git finds no repository in ${folder}`))
    const main =
      repo.gitDirectory === repo.commonDirectory ? repo.worktree : (yield* service.worktree.list(repo))[0]?.directory
    return {
      worktree: repo.worktree,
      gitDirectory: repo.gitDirectory,
      commonDirectory: repo.commonDirectory,
      canonical: main ?? repo.worktree,
      verified: true,
    } satisfies GitLayout.Layout
  })

const locate = (folder: string) =>
  Effect.gen(function* () {
    return yield* GitLayout.locate(yield* FSUtil.Service, folder)
  })

// The path as the file system spells it (`native` also expands a short Windows name), which is how git and Orbit spell it.
const real = (file: string) => Effect.sync(() => realpathSync.native(file))

describe("GitLayout.locate, where git makes the layout", () => {
  it.live("reads a repository as git does", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* repository(path.join(root, "repo"))

      const layout = yield* locate(path.join(root, "repo"))

      expect(layout).toEqual(yield* oracle(path.join(root, "repo")))
      expect(layout?.canonical).toBe(layout?.worktree)
    }),
  )

  it.live("reads a linked worktree as git does, with the main checkout as its canonical folder", () =>
    Effect.gen(function* () {
      const found = yield* folders

      const layout = yield* locate(found.linked)

      expect(layout).toEqual(yield* oracle(found.linked))
      expect(layout?.canonical).toBe(found.victim)
      expect(layout?.gitDirectory).not.toBe(layout?.commonDirectory)
    }),
  )

  it.live("reads a worktree of a bare repository, whose canonical folder is the bare repository", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* repository(path.join(root, "source"))
      yield* Effect.promise(async () => {
        await git(root, "clone", "--bare", path.join(root, "source"), path.join(root, "bare.git"))
        await git(path.join(root, "bare.git"), "worktree", "add", "--detach", path.join(root, "checkout"), "HEAD")
      })

      const layout = yield* locate(path.join(root, "checkout"))

      expect(layout).toEqual(yield* oracle(path.join(root, "checkout")))
      expect(path.basename(layout?.canonical ?? "")).toBe("bare.git")
    }),
  )

  // A file of git's own that is spelled another way is still the same file: a pointer that ends in a line break of either
  // kind, one that names the entry by a relative path, and (on Windows) a back-link in another case.
  const respelled: ReadonlyArray<readonly [string, (found: Found) => Promise<void>]> = [
    ["a pointer that ends in a CRLF", async (found) => rewrite(path.join(found.linked, ".git"), (text) => text.replace(/\n$/, "\r\n"))],
    ["a pointer with no line break", async (found) => rewrite(path.join(found.linked, ".git"), (text) => text.replace(/\n$/, ""))],
    [
      "a pointer that names the entry by a relative path",
      async (found) =>
        fs.writeFile(path.join(found.linked, ".git"), `gitdir: ${path.relative(found.linked, found.entry)}\n`),
    ],
    [
      "a back-link in upper case",
      async (found) => (process.platform === "win32" ? rewrite(path.join(found.entry, "gitdir"), (text) => text.toUpperCase()) : undefined),
    ],
    // Git reads the entry's `commondir` (`../..`) against the entry's real path, so it climbs from the repository's
    // `worktrees` folder, not from the link. Mutation: read the entry's pointers against the path the `gitdir:` spells
    // (`base = target` in `linked`); the climb then ends beside the link, and the worktree is not verified.
    [
      "a pointer that names the entry through a link to the repository's worktrees folder",
      async (found) => {
        const link = path.join(found.root, "entries")
        await fs.symlink(path.dirname(found.entry), link, process.platform === "win32" ? "junction" : "dir")
        await fs.writeFile(path.join(found.linked, ".git"), `gitdir: ${path.join(link, path.basename(found.entry))}\n`)
      },
    ],
  ]
  const rewrite = async (file: string, change: (text: string) => string) =>
    fs.writeFile(file, change(await Bun.file(file).text()))

  for (const [name, change] of respelled)
    it.live(
      `still verifies a linked worktree with ${name}`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(() => change(found))

          expect(yield* locate(found.linked)).toMatchObject({ verified: true, canonical: found.victim })
        }),
      SLOW,
    )

  it.live("finds no repository in a folder without a .git, or whose .git has no HEAD", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(root, "plain"))
        await fs.mkdir(path.join(root, "empty", ".git"), { recursive: true })
        await fs.mkdir(path.join(root, "headless", ".git", "HEAD"), { recursive: true })
      })

      expect(yield* locate(path.join(root, "plain"))).toBeUndefined()
      expect(yield* locate(path.join(root, "empty"))).toBeUndefined()
      expect(yield* locate(path.join(root, "headless"))).toBeUndefined()
      expect(yield* locate(path.join(root, "missing"))).toBeUndefined()
    }),
  )

  // A `HEAD` that git takes in each of its spellings: a detached commit, and a ref after no space or after a tab.
  it.live("reads a repository whose HEAD is detached, or names its ref after no space or a tab, as git does", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const folder = path.join(root, "repo")
      yield* repository(folder)
      const commit = (yield* Effect.promise(() => runProgram(["git", "rev-parse", "HEAD"], { cwd: folder }))).stdout
        .toString()
        .trim()

      for (const text of [`${commit}\n`, "ref:refs/heads/main\n", "ref:\trefs/heads/main\n"]) {
        yield* Effect.promise(() => fs.writeFile(path.join(folder, ".git", "HEAD"), text))
        expect(yield* locate(folder)).toEqual(yield* oracle(folder))
      }
    }),
  )

  // Where Orbit cannot match what git does, it passes over a `.git` that git might take, so that the folder it names lies
  // above the one git uses and a grant of it covers that one: a `HEAD` past 4 KiB (git reads its first 255 bytes) and a
  // `HEAD` that is a link (git takes one whose target starts with `refs/`). The link row needs an account that can link
  // a file. Mutation: dropping the link check fails the link row, and reading `HEAD` with no limit the long one.
  it.live("passes over a .git whose HEAD is over 4 KiB", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const folder = path.join(root, "repo")
      yield* repository(folder)
      yield* Effect.promise(() => fs.writeFile(path.join(folder, ".git", "HEAD"), `ref: refs/heads/main\n${" ".repeat(5000)}`))

      expect(yield* locate(folder)).toBeUndefined()
    }),
  )

  ;(canLinkFile ? it.live : it.live.skip)("passes over a .git whose HEAD is a link", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const folder = path.join(root, "repo")
      yield* repository(folder)
      yield* Effect.promise(async () => {
        await fs.rename(path.join(folder, ".git", "HEAD"), path.join(root, "HEAD"))
        await fs.symlink(path.join(root, "HEAD"), path.join(folder, ".git", "HEAD"), "file")
      })

      expect(yield* locate(folder)).toBeUndefined()
    }),
  )

  // Git passes over these and looks in the folder above, which here holds no repository (git-passed-over.test.ts has the
  // rows where it does). Mutation: taking any `.git` directory with a `HEAD` file for a repository fails every row, and
  // matching `HEAD` as decoded text, which drops a byte order mark, fails the byte order mark row.
  for (const [name, fill] of shapes)
    it.live(`finds no repository for ${name}, as git finds none`, () =>
      Effect.gen(function* () {
        const root = (yield* tmpdirScoped()).path
        const folder = path.join(root, "folder")
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(folder, ".git"), { recursive: true })
          await fs.mkdir(path.join(root, "elsewhere"))
          await fill(path.join(folder, ".git"), path.join(root, "elsewhere"))
        })
        yield* searchable(path.join(folder, ".git"))

        expect((yield* Effect.promise(() => runProgram(["git", "rev-parse", "--git-dir"], { cwd: folder }))).exitCode).not.toBe(0)
        expect(yield* locate(folder)).toBeUndefined()
      }),
    )
})

// What a clone ships is a layout that no git of the user made. The folder is its own canonical folder in every row, so that
// it never borrows the decision of a repository that it names, and the layout says it was not verified, so that nothing
// is read from the directory it names beyond its `commondir` and `gitdir` files. Git itself still follows some of these (the oracle is not asked, because the answer is the refusal).
describe("GitLayout.locate, where a clone makes the layout", () => {
  for (const [name, make] of forgeries)
    it.live(
      `names the folder itself, verified by nothing, for ${name}`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(() => make(found))

          const layout = yield* locate(found.crafted)

          expect(layout).toMatchObject({ verified: false, worktree: found.crafted, canonical: found.crafted })
          // The git directory it names is its own `.git`, which is never opened, and never the victim's.
          expect(layout?.gitDirectory).toBe(abs(path.join(found.crafted, ".git")))
          expect(layout?.commonDirectory).toBe(abs(path.join(found.crafted, ".git")))
          expect(yield* GitLayout.remote(yield* FSUtil.Service, layout!)).toBeUndefined()
        }),
      SLOW,
    )

  // What is read, pinned for every forgery: the recorder lists each file the layout reads. Only the pointer and the
  // `commondir` and `gitdir` of the entry it names may be read, wherever that entry is, and nothing in the victim's
  // repository but those two files of its own worktree entry. A `.git` directory of the folder's own has its `HEAD` read
  // too. Mutation: `linked` also reading `<target>/HEAD` fails every row whose pointer names an entry.
  for (const [name, make] of forgeries)
    it.live(
      `reads only the pointer and the commondir and gitdir of the entry it names, for ${name}`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(() => make(found))
          const recorder = recordedFileSystem()

          yield* Effect.gen(function* () {
            return yield* GitLayout.locate(yield* FSUtil.Service, found.crafted)
          }).pipe(Effect.provide(recorder.layer))

          const read = recorder.calls
            .flatMap((call) => (call.startsWith("readFileString ") ? [call.slice(15)] : []))
            .filter((file) => file !== path.join(found.crafted, ".git", "HEAD"))
          expect(read.map((file) => path.basename(file)).filter((file) => ![".git", "commondir", "gitdir"].includes(file))).toEqual([])
          const victims = read.filter((file) => !path.relative(found.victim, file).startsWith(".."))
          expect(victims.filter((file) => path.dirname(file) !== found.entry)).toEqual([])
        }),
      SLOW,
    )

  // `git submodule add` and `git clone --separate-git-dir` write a `.git` file that no worktree entry lists. Git follows it, and
  // Orbit does not read what it names until the folder is trusted.
  it.live("does not verify a submodule or a separate git directory, though git makes both", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      yield* repository(path.join(root, "source"), "git@example.test:owner/sub.git")
      yield* repository(path.join(root, "super"))
      yield* Effect.promise(async () => {
        await git(path.join(root, "super"), "-c", "protocol.file.allow=always", "submodule", "add", path.join(root, "source"), "sub")
        await git(root, "clone", "-q", "--separate-git-dir", path.join(root, "elsewhere"), path.join(root, "source"), path.join(root, "separate"))
      })

      for (const folder of [path.join(root, "super", "sub"), path.join(root, "separate")]) {
        const layout = yield* locate(folder)
        expect(layout).toMatchObject({ verified: false, worktree: yield* real(folder) })
        expect(layout?.canonical).toBe(layout?.worktree)
        // Git does find a repository there.
        expect(yield* oracle(folder)).toBeDefined()
        expect(yield* GitLayout.remote(yield* FSUtil.Service, layout!)).toBeUndefined()
      }
    }),
    SLOW,
  )

  const invalid: ReadonlyArray<readonly [string, string]> = [
    ["an empty file", ""],
    ["a file with no gitdir prefix", "../elsewhere\n"],
    ["a file with a second line", "gitdir: ../elsewhere\nsecond\n"],
    ["a file that names nothing", "gitdir: \n"],
    ["a file of 5,000 bytes", `gitdir: ${"a".repeat(5000)}\n`],
  ]
  for (const [name, text] of invalid)
    it.live(
      `finds no repository for ${name}, as git does not`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(() => fs.writeFile(path.join(found.crafted, ".git"), text))

          expect(yield* locate(found.crafted)).toBeUndefined()
        }),
      SLOW,
    )

  // A name that is a share or a device is not looked at: opening it connects to a host that the clone chose. The recorder
  // sees every path that the file system is asked about. On Windows the spelling alone refuses it, so it is not read as a
  // local path either (`hosted`). Outside Windows a backslash is part of a name (the round 6 review's case), so a spelling
  // with backslashes names a folder of that name below the folder, which is a local path and reaches no host, and only a
  // path outside the folder counts; the spelling with slashes is refused there too. Mutation: dropping the share check
  // of the reader's `place` reads `//evil.test/share/x` as `/evil.test/share/x` off Windows, and the other spellings as
  // folders below the base on Windows.
  const shares = ["\\\\evil.test\\share\\x", "//evil.test/share/x", "\\\\?\\UNC\\evil.test\\share\\x", "\\\\.\\pipe\\x"]
  const hosted = (folder: string, target: string, touched: readonly string[]) =>
    touched.filter(
      (file) =>
        file.includes("evil.test") &&
        (process.platform === "win32" || !target.includes("\\") || !file.startsWith(`${folder}${path.sep}`)),
    )
  for (const target of shares)
    it.live(
      `never touches a share that a .git file names (${target})`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(() => fs.writeFile(path.join(found.crafted, ".git"), `gitdir: ${target}\n`))
          const recorder = recordedFileSystem()

          const layout = yield* Effect.gen(function* () {
            return yield* GitLayout.locate(yield* FSUtil.Service, found.crafted)
          }).pipe(Effect.provide(recorder.layer))

          expect(layout).toMatchObject({ verified: false, canonical: found.crafted })
          expect(sharesTouched(recorder.touched)).toEqual([])
          expect(hosted(found.crafted, target, recorder.touched)).toEqual([])
        }),
      SLOW,
    )

  // A `.git` directory's `commondir` is where git looks for `objects` and `refs`, so it is asked about too. A share is not
  // looked at, and the `.git` counts as not a repository, which is the stricter answer: the folder above is named.
  // Mutation: asking `fs.stat` for `objects` and `refs` past the share check fails every row.
  for (const target of shares)
    it.live(
      `never touches a share that a .git directory's commondir names (${target})`,
      () =>
        Effect.gen(function* () {
          const found = yield* folders
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(found.crafted, ".git"))
            await fs.writeFile(path.join(found.crafted, ".git", "HEAD"), "ref: refs/heads/main\n")
            await fs.writeFile(path.join(found.crafted, ".git", "commondir"), `${target}\n`)
          })
          const recorder = recordedFileSystem()

          const layout = yield* Effect.gen(function* () {
            return yield* GitLayout.locate(yield* FSUtil.Service, found.crafted)
          }).pipe(Effect.provide(recorder.layer))

          expect(layout).toBeUndefined()
          expect(sharesTouched(recorder.touched)).toEqual([])
          expect(hosted(found.crafted, target, recorder.touched)).toEqual([])
        }),
      SLOW,
    )
})

// sweep-m6-b-git-trust (class 3, 4; the 10 Dec decision): a pointer is read by `GitPointer.place`, which takes no rooted
// path with no drive (a real path without its drive letter), from any folder, and no relative path from a folder that
// git starts in on another drive than its real path (a `subst` drive). `locate` then verifies nothing from the text: a
// linked worktree whose `gitdir:`, entry `commondir` or entry `gitdir` is spelled so is not one its repository lists, and
// a `.git` directory whose `commondir` is spelled so is no repository. Each relative row's control reads the same files
// through the folder's real path, where the text names one place and the worktree is verified. Mutations: accept a
// rooted path with no drive in `GitPointer.place` fails the rooted rows from the real path; drop `crossed` from
// `locate` (`reader(fs, false)`) fails the relative rows from the `subst` drive.
const onWindows = describe.skipIf(process.platform !== "win32")
onWindows("GitLayout.locate, a rooted pointer, or a relative one on a subst drive", () => {
  // `proj` holds `inner`, a repository, and is reached as `spelled` on a `subst` drive whose root is the row's folder.
  const made = Effect.gen(function* () {
    const root = (yield* tmpdirScoped()).path
    yield* repository(path.join(root, "proj", "inner"))
    const drive = yield* substituted(root)
    const inner = yield* real(path.join(root, "proj", "inner", ".git"))
    return { spelled: `${drive}proj`, work: yield* real(path.join(root, "proj")), inner }
  })

  // `inner`'s linked worktree entry `w`, which names `work`'s `.git` back unless `gitdir` says otherwise, and `work`'s
  // `.git` file naming it with `pointer`.
  const listed = async (
    folders: Folders,
    texts: { readonly pointer?: string; readonly commondir?: string; readonly gitdir?: string },
  ) => {
    const entry = path.join(folders.inner, "worktrees", "w")
    await fs.mkdir(entry, { recursive: true })
    await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
    await fs.writeFile(path.join(entry, "commondir"), `${texts.commondir ?? "../.."}\n`)
    await fs.writeFile(path.join(entry, "gitdir"), `${texts.gitdir ?? path.join(folders.work, ".git")}\n`)
    await fs.writeFile(path.join(folders.work, ".git"), `gitdir: ${texts.pointer ?? entry}\n`)
  }

  // Each row: its name, the files, and whether the folder named by its real path is a verified linked worktree.
  const rows: readonly (readonly [string, (folders: Folders) => Promise<void>, boolean])[] = [
    [
      "a .git file whose gitdir: is the entry without its drive",
      (folders) => listed(folders, { pointer: bare(path.join(folders.inner, "worktrees", "w")) }),
      false,
    ],
    [
      "an entry whose commondir is the repository without its drive",
      (folders) => listed(folders, { commondir: bare(folders.inner) }),
      false,
    ],
    [
      "an entry whose gitdir names the folder's .git without its drive",
      (folders) => listed(folders, { gitdir: bare(path.join(folders.work, ".git")) }),
      false,
    ],
    [
      "a .git file whose gitdir: is relative",
      (folders) => listed(folders, { pointer: "inner/.git/worktrees/w" }),
      true,
    ],
    // `git worktree add` writes the entry's `commondir` as `../..`, which is relative.
    ["an entry as git writes it, whose commondir is relative", (folders) => listed(folders, {}), true],
  ]
  for (const [name, fill, verified] of rows)
    it.live(
      `verifies no linked worktree from the subst drive for ${name}; from its real path: ${verified}`,
      () =>
        Effect.gen(function* () {
          const folders = yield* made
          yield* Effect.promise(() => fill(folders))

          expect(yield* locate(folders.spelled)).toMatchObject({ worktree: folders.work, verified: false })
          expect(yield* locate(folders.work)).toMatchObject(
            verified
              ? { worktree: folders.work, verified: true, canonical: path.dirname(folders.inner) }
              : { worktree: folders.work, verified: false },
          )
        }),
      SLOW,
    )

  it.live("finds no repository for a .git directory whose commondir is the repository without its drive", () =>
    Effect.gen(function* () {
      const folders = yield* made
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(folders.work, ".git"))
        await fs.writeFile(path.join(folders.work, ".git", "HEAD"), "ref: refs/heads/main\n")
        await fs.writeFile(path.join(folders.work, ".git", "commondir"), `${bare(folders.inner)}\n`)
      })

      expect(yield* locate(folders.spelled)).toBeUndefined()
      expect(yield* locate(folders.work)).toBeUndefined()
    }),
    SLOW,
  )

  // The walk of `GitAccess.precheck` (`GitLayout.nearest`) reads a `commondir` too, to tell whether git passes over a
  // `.git` directory. From a folder on a `subst` drive a relative one names no place Orbit can tell, so the walk stops at
  // the folder and `leads` refuses it; from the real path the same text names a folder with no `objects`, which git
  // passes over for the repository above. Flow's walk is held to the same row (`git-walk.test.ts`). Mutation: drop
  // `crossed` from `nearest` (`reader(fs, false)`); the walk from the `subst` drive then goes on to the repository above.
  it.live(
    "stops the walk at a .git directory whose commondir is relative, from the subst drive; goes on from its real path",
    () =>
      Effect.gen(function* () {
        const files = yield* FSUtil.Service
        const root = (yield* tmpdirScoped()).path
        const sub = path.join(root, "proj", "sub")
        yield* repository(path.join(root, "proj"))
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(sub, "shared", "refs"), { recursive: true })
          await fs.mkdir(path.join(sub, ".git"))
          await fs.writeFile(path.join(sub, ".git", "HEAD"), "ref: refs/heads/main\n")
          await fs.writeFile(path.join(sub, ".git", "commondir"), "../shared\n")
        })
        const drive = yield* substituted(root)
        const spelled = `${drive}proj\\sub`
        const work = yield* real(sub)
        const proj = yield* real(path.join(root, "proj"))

        const moved = yield* GitLayout.nearest(files, spelled, `${drive}proj`)

        expect(moved).toMatchObject({ worktree: work, verified: false })
        expect(yield* GitLayout.leads(files, moved!, spelled)).toBeUndefined()
        expect(yield* GitLayout.nearest(files, work, proj)).toMatchObject({ worktree: proj, verified: true })
      }),
    SLOW,
  )
})

interface Folders {
  readonly spelled: string
  readonly work: string
  readonly inner: string
}

// A real path without its drive letter, as a rooted path with no drive, in forward slashes.
const bare = (file: string) => file.slice(2).replaceAll("\\", "/")

// A drive letter that `subst` maps onto `folder` for the rest of the test, the first from Z down that `subst` takes, so
// that two tests that run at once never share one. subst.exe is started by its full path (class 10).
const subst = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "subst.exe")
const substituted = (folder: string) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      for (const letter of "ZYXWVUTSRQPONMLKJIHGFED")
        if ((await runProgram([subst, `${letter}:`, folder], { deadline: CORE_STALL_LIMIT - 10_000 })).exitCode === 0)
          return `${letter}:\\`
      throw new Error(`no drive letter is free to map ${folder}`)
    }),
    (drive) => Effect.promise(() => runProgram([subst, drive.slice(0, 2), "/d"], { deadline: CORE_STALL_LIMIT - 10_000 })),
  )

// sweep-m6-b-git-trust (classes 3, 4, 6): the walk of `GitAccess.precheck` stops at a `.git` link that leads nowhere, as
// git stops to look at it, so the repository above never answers for the folder. A link that `locate` cannot read is
// still named. Mutation: dropping the link step of `GitLayout.nearest` makes the walk answer with the repository above.
describe("GitLayout.nearest", () => {
  it.live("stops at a .git link that leads nowhere, which leads to no place, and finds the repository above without it", () =>
    Effect.gen(function* () {
      const files = yield* FSUtil.Service
      const root = (yield* tmpdirScoped()).path
      const sub = path.join(root, "repo", "sub")
      yield* repository(path.join(root, "repo"))
      yield* Effect.promise(async () => {
        await fs.mkdir(sub, { recursive: true })
        await fs.symlink(path.join(root, "missing"), path.join(sub, ".git"), process.platform === "win32" ? "junction" : "dir")
      })
      const top = yield* real(path.join(root, "repo"))

      const dangling = yield* GitLayout.nearest(files, sub, top)

      expect(dangling).toMatchObject({ worktree: yield* real(sub), verified: false })
      expect(yield* GitLayout.leads(files, dangling!)).toBeUndefined()

      yield* Effect.promise(() => fs.rm(path.join(sub, ".git")))
      expect(yield* GitLayout.nearest(files, sub, top)).toMatchObject({ worktree: top, verified: true })
    }),
  )

  // Mutation: walking past `top` finds the repository above the folder a decision covers.
  it.live("looks no higher than top, as the ceiling keeps git", () =>
    Effect.gen(function* () {
      const files = yield* FSUtil.Service
      const root = (yield* tmpdirScoped()).path
      const deeper = path.join(root, "repo", "sub", "deeper")
      yield* repository(path.join(root, "repo"))
      yield* Effect.promise(() => fs.mkdir(deeper, { recursive: true }))

      expect(yield* GitLayout.nearest(files, deeper, path.join(root, "repo", "sub"))).toBeUndefined()
      expect(yield* GitLayout.nearest(files, deeper, path.join(root, "repo"))).toMatchObject({
        worktree: yield* real(path.join(root, "repo")),
        verified: true,
      })
    }),
  )

  // A `top` that is the filesystem root has no folder above it to stop before, so the walk ends at the root itself. The
  // temporary folder has no `.git` above it on the machines the tests run on.
  // Mutation: dropping the stop at the root walks the root for good (each step reads the disk, so the event loop runs),
  // and the test's own timeout ends it.
  it.live("walks up to the filesystem root and stops there when top is the root", () =>
    Effect.gen(function* () {
      const files = yield* FSUtil.Service
      const deeper = path.join((yield* tmpdirScoped()).path, "sub", "deeper")
      yield* Effect.promise(() => fs.mkdir(deeper, { recursive: true }))

      const found = yield* GitLayout.nearest(files, deeper, path.parse(deeper).root)

      expect(found).toBeUndefined()
    }),
  )
})

describe("GitLayout.remote", () => {
  it.live("reads the origin of a repository and of its linked worktree", () =>
    Effect.gen(function* () {
      const found = yield* folders
      const fsutil = yield* FSUtil.Service

      for (const folder of [found.victim, found.linked]) {
        const layout = yield* locate(folder)
        expect(yield* GitLayout.remote(fsutil, layout!)).toBe("git@example.test:victim/repo.git")
      }
    }),
  )

  it.live("reads another remote by its name, and none for a name that is not there", () =>
    Effect.gen(function* () {
      const found = yield* folders
      yield* Effect.promise(() => git(found.victim, "remote", "add", "upstream", "https://example.test/up/repo.git"))
      const layout = yield* locate(found.victim)
      const fsutil = yield* FSUtil.Service

      expect(yield* GitLayout.remote(fsutil, layout!, "upstream")).toBe("https://example.test/up/repo.git")
      expect(yield* GitLayout.remote(fsutil, layout!, "nothing")).toBeUndefined()
    }),
  )

  it.live("follows no include, which git does", () =>
    Effect.gen(function* () {
      const found = yield* folders
      const included = path.join(found.root, "included.config")
      yield* Effect.promise(async () => {
        await git(found.crafted, "init", "-b", "main")
        await Bun.write(included, '[remote "origin"]\n\turl = https://example.test/included/repo.git\n')
        await git(found.crafted, "config", "include.path", included)
      })
      const layout = yield* locate(found.crafted)

      expect(layout?.verified).toBe(true)
      expect(yield* GitLayout.remote(yield* FSUtil.Service, layout!)).toBeUndefined()
      // Git reads it, so a plain `git remote get-url` finds the URL that the reader does not.
      const service = yield* Git.Service
      const repo = yield* service.repo.discover(abs(found.crafted))
      expect(yield* service.remote.get(repo!)).toBe("https://example.test/included/repo.git")
    }),
  )

  it.live("reads no config past the limit", () =>
    Effect.gen(function* () {
      const found = yield* folders
      yield* Effect.promise(() =>
        fs.appendFile(path.join(found.victim, ".git", "config"), `# ${"x".repeat(1024 * 1024)}\n`),
      )
      const layout = yield* locate(found.victim)

      expect(layout?.verified).toBe(true)
      expect(yield* GitLayout.remote(yield* FSUtil.Service, layout!)).toBeUndefined()
    }),
  )
})

// The text of a config, as git reads it. Each row is a spelling that a hand-edited or tool-written file can hold.
describe("GitLayout.remoteUrl", () => {
  const rows: ReadonlyArray<readonly [string, string, string | undefined, string?]> = [
    ["a tab-indented key", '[remote "origin"]\n\turl = https://example.test/a/b.git\n', "https://example.test/a/b.git"],
    ["spaces", '[remote "origin"]\n    url=https://example.test/a/b.git   \n', "https://example.test/a/b.git"],
    ["CRLF line breaks", '[remote "origin"]\r\n\turl = https://example.test/a/b.git\r\n', "https://example.test/a/b.git"],
    ["a byte order mark", '\u{FEFF}[remote "origin"]\n\turl = https://example.test/a/b.git\n', "https://example.test/a/b.git"],
    ["a key in upper case", '[Remote "origin"]\n\tURL = https://example.test/a/b.git\n', "https://example.test/a/b.git"],
    ["a quoted value", '[remote "origin"]\n\turl = "https://example.test/a b/c.git"\n', "https://example.test/a b/c.git"],
    ["an escaped quote in a value", '[remote "origin"]\n\turl = "https://example.test/\\"q\\".git"\n', 'https://example.test/"q".git'],
    ["a comment after the value", '[remote "origin"]\n\turl = https://example.test/a.git # mirror\n', "https://example.test/a.git"],
    ["a semicolon comment", '[remote "origin"]\n\turl = https://example.test/a.git ; mirror\n', "https://example.test/a.git"],
    ["a comment mark inside quotes", '[remote "origin"]\n\turl = "https://example.test/a#b.git"\n', "https://example.test/a#b.git"],
    ["a key on the line of its header", '[remote "origin"] url = https://example.test/a.git\n', "https://example.test/a.git"],
    ["a value that continues on the next line", '[remote "origin"]\n\turl = https://example.test/\\\n\ta.git\n', "https://example.test/\ta.git"],
    [
      "another remote first",
      '[remote "upstream"]\n\turl = https://example.test/up.git\n[remote "origin"]\n\turl = https://example.test/o.git\n',
      "https://example.test/o.git",
    ],
    [
      "two urls, the first of which counts",
      '[remote "origin"]\n\turl = https://example.test/first.git\n\turl = https://example.test/second.git\n',
      "https://example.test/first.git",
    ],
    [
      "the header twice",
      '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.test/a.git\n',
      "https://example.test/a.git",
    ],
    ["a subsection with an escaped quote", '[remote "or\\"igin"]\n\turl = https://example.test/a.git\n', "https://example.test/a.git", 'or"igin'],
    ["no url", '[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n', undefined],
    ["an empty url", '[remote "origin"]\n\turl =\n', undefined],
    ["a url key with no value", '[remote "origin"]\n\turl\n', undefined],
    ["a url in another section", '[branch "origin"]\n\turl = https://example.test/a.git\n', undefined],
    ["a url under the include section", '[include]\n\turl = https://example.test/a.git\n', undefined],
    ["a url under a url section", '[url "https://example.test/x/"]\n\tinsteadOf = https://example.test/y/\n', undefined],
    [
      "a rewrite rule, which is not applied",
      '[url "git@example.test:"]\n\tinsteadOf = https://example.test/\n[remote "origin"]\n\turl = https://example.test/a/b.git\n',
      "https://example.test/a/b.git",
    ],
    ["the url before any section", "url = https://example.test/a.git\n", undefined],
    ["a header that is not closed", '[remote "origin"\n\turl = https://example.test/a.git\n', undefined],
    ["a commented url", '[remote "origin"]\n\t# url = https://example.test/a.git\n', undefined],
    ["the deprecated header", '[remote.origin]\n\turl = https://example.test/a.git\n', undefined],
    ["a remote of another name", '[remote "mirror"]\n\turl = https://example.test/a.git\n', undefined],
    ["an empty file", "", undefined],
  ]
  for (const [name, config, expected, remote] of rows)
    test(`reads ${name}`, () => {
      expect(GitLayout.remoteUrl(config, remote ?? "origin")).toBe(expected)
    })

  // The parser is a loop over text that a clone writes, and a loop that never ends blocks the event loop, where no test
  // timeout reaches it. So the hostile texts run in a process of their own, with a deadline that kills it.
  test("answers hostile text in bounded time", async () => {
    const module = path.join(import.meta.dir, "../src/git/layout.ts")
    const size = 1024 * 1024
    const hostile = [
      "[".repeat(size),
      '[remote "'.repeat(size / 9),
      "\\\n".repeat(size / 2),
      `[remote "origin"]\nurl = ${'"'.repeat(size)}`,
      `[remote "origin"]\nurl = ${"\\".repeat(size)}`,
      `[${" ".repeat(size)}remote "origin"]`,
      `[remote "origin"]\n${"url\n".repeat(size / 4)}`,
      `[remote "${"\\".repeat(size)}`,
    ]
    const script = `import { GitLayout } from ${JSON.stringify(module)}
const texts = JSON.parse(await Bun.stdin.text())
for (const text of texts) GitLayout.remoteUrl(text)
console.log("done", texts.length)`
    const child = Bun.spawn([process.execPath, "-e", script], { stdin: new Blob([JSON.stringify(hostile)]), stdout: "pipe", stderr: "pipe" })
    const deadline = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
    const [out] = await Promise.all([new Response(child.stdout).text(), child.exited])
    clearTimeout(deadline)
    expect(out.trim()).toBe(`done ${hostile.length}`)
  }, CORE_STALL_LIMIT)
})

// sweep-m6-b-git-trust (class 3, 4; the 9 and 10 Dec decisions): every place where git reads a path from a file reads it
// with `GitPointer.place`, which takes a closed list of shapes. The table puts each spelling it does not take at each such
// place, naming a git directory inside the folder, so that only the spelling refuses it: the walk of `GitAccess.precheck`
// (`nearest`, then `leads`) finds no place git may read, and a linked worktree is not verified. Each surface's control
// names the same git directory by its absolute path. The route and command rows (`git-pointer-precheck.test.ts`,
// flow's `git-pointer.test.ts`) drive the `gitdir:` surface through `GET /api/vcs/status` and `orb flow run`.
// Mutation: read any one surface's text with `path.resolve(base, named)` instead of `files.place`; its rows then name the
// git directory.
describe("every surface reads its pointer with GitPointer.place", () => {
  const sep = path.sep
  const spellings: readonly (readonly [string, (target: string) => string, boolean?])[] = [
    ["a \\\\?\\ path", (target) => `\\\\?\\${target}`],
    ["a trailing space", (target) => `${target} `],
    ["a trailing dot", (target) => `${target}.`],
    ["a . part", (target) => `${path.dirname(target)}${sep}.${sep}${path.basename(target)}`],
    ["a .. part after a name", (target) => `${path.dirname(target)}${sep}x${sep}..${sep}${path.basename(target)}`],
    ["an empty part", (target) => `${path.dirname(target)}${sep}${sep}${path.basename(target)}`],
    ["empty text", () => ""],
    ["a space", () => " "],
    ["a rooted path with no drive", (target) => target.slice(2), true],
    ["a Git Bash path", (target) => `/${target[0]!.toLowerCase()}${target.slice(2).replaceAll("\\", "/")}`, true],
    ["a drive with no separator", (target) => `${target.slice(0, 2)}${target.slice(3)}`, true],
    ["a UNC share", (target) => `\\\\127.0.0.1\\${target[0]}$${target.slice(2)}`, true],
  ]
  const here = spellings.filter((row) => !row[2] || process.platform === "win32")

  // A git directory that git takes: a `HEAD` naming a branch, `objects` and `refs`.
  const gitDirectory = async (directory: string) => {
    await fs.mkdir(path.join(directory, "objects"), { recursive: true })
    await fs.mkdir(path.join(directory, "refs"), { recursive: true })
    await fs.writeFile(path.join(directory, "HEAD"), "ref: refs/heads/main\n")
  }

  // A linked worktree entry `w` in `inner` for `work`, with its `commondir` and `gitdir` texts.
  const entered = async (work: string, inner: string, commondir: string, gitdir: string) => {
    const entry = path.join(inner, "worktrees", "w")
    await fs.mkdir(entry, { recursive: true })
    await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
    await fs.writeFile(path.join(entry, "commondir"), `${commondir}\n`)
    await fs.writeFile(path.join(entry, "gitdir"), `${gitdir}\n`)
    await fs.writeFile(path.join(work, ".git"), `gitdir: ${entry}\n`)
  }

  // Each surface: its name, the files it makes in `work` with `text` from a real path, and what the table judges: the
  // places the walk leads to, or whether the linked worktree is verified.
  type Fill = (work: string, inner: string, text: (target: string) => string) => Promise<void>
  const surfaces: readonly (readonly [string, Fill, "places" | "verified"])[] = [
    [
      "the gitdir: of a .git file",
      (work, inner, text) => fs.writeFile(path.join(work, ".git"), `gitdir: ${text(inner)}\n`),
      "places",
    ],
    [
      "the commondir of a .git directory",
      async (work, inner, text) => {
        await gitDirectory(path.join(work, ".git"))
        await fs.writeFile(path.join(work, ".git", "commondir"), `${text(inner)}\n`)
      },
      "places",
    ],
    [
      "the commondir of the git directory a gitdir: reaches",
      async (work, inner, text) => {
        await fs.mkdir(path.join(work, "gd"))
        await fs.writeFile(path.join(work, "gd", "HEAD"), "ref: refs/heads/main\n")
        await fs.writeFile(path.join(work, "gd", "commondir"), `${text(inner)}\n`)
        await fs.writeFile(path.join(work, ".git"), "gitdir: gd\n")
      },
      "places",
    ],
    [
      "the commondir of a linked worktree entry",
      (work, inner, text) => entered(work, inner, text(inner), path.join(work, ".git")),
      "places",
    ],
    [
      "the gitdir of a linked worktree entry",
      (work, inner, text) => entered(work, inner, "../..", text(path.join(work, ".git"))),
      "verified",
    ],
  ]

  // What the precheck's walk finds for `work`: the layout, and the places it leads to.
  const judged = (fill: (work: string, inner: string) => Promise<void>) =>
    Effect.gen(function* () {
      const work = yield* real((yield* tmpdirScoped()).path)
      const inner = path.join(work, "inner", ".git")
      yield* Effect.promise(async () => {
        await gitDirectory(inner)
        await fill(work, inner)
      })
      const files = yield* FSUtil.Service
      const layout = yield* GitLayout.nearest(files, work, work)
      const places = layout === undefined ? undefined : yield* GitLayout.leads(files, layout, work)
      return { inner, layout, places: places?.map(String) }
    })

  for (const [surface, fill, judge] of surfaces) {
    it.live(`${surface}, named by its absolute path (the control): leads to it`, () =>
      Effect.gen(function* () {
        const found = yield* judged((work, inner) => fill(work, inner, (target) => target))

        if (judge === "verified") expect(found.layout?.verified).toBe(true)
        if (judge === "places") expect(found.places).toContain(found.inner)
      }),
    )
    for (const [spelling, text] of here)
      it.live(`${surface}, written as ${spelling}: leads nowhere`, () =>
        Effect.gen(function* () {
          const found = yield* judged((work, inner) => fill(work, inner, text))

          if (judge === "verified") expect(found.layout?.verified).toBe(false)
          if (judge === "places") expect(found.places).toBeUndefined()
        }),
      )
  }
})
