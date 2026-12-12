import { afterAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Git } from "../src/git"
import { which } from "@orbit/util/which"
import { shortName } from "../../core/test/fixture/short-name"
import { currentDirectoryOnPath, plant } from "../../core/test/fixture/decoy"
import { FLOW_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-git-"))

afterAll(() => fs.rm(root, { recursive: true, force: true }))

async function repository(name: string) {
  const directory = path.join(root, name)
  await fs.mkdir(directory, { recursive: true })
  await Bun.write(path.join(directory, "calc.py"), "x = 1\n")
  await Git.git(directory, ["init", "-q", "-b", "main"])
  await Git.git(directory, ["add", "-A"])
  await Git.git(directory, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"])
  return directory
}

test("agent commits leave out caches that tools generate", async () => {
  const directory = await repository("commit")
  await Bun.write(path.join(directory, "test_calc.py"), "def test(): pass\n")
  await Bun.write(path.join(directory, "__pycache__", "calc.cpython-311.pyc"), "cache")
  await Bun.write(path.join(directory, "pkg", "__pycache__", "mod.pyc"), "cache")
  await Bun.write(path.join(directory, ".pytest_cache", "v", "cache"), "cache")
  await Bun.write(path.join(directory, "node_modules", "left-pad", "index.js"), "cache")

  expect(await Git.commit(directory, "agent work")).toBe(true)

  const tracked = (await Git.git(directory, ["ls-files"])).stdout.split("\n")
  expect(tracked).toEqual(["calc.py", "test_calc.py"])
  expect(await Git.commit(directory, "nothing new")).toBe(false)
})

// A run ID comes from the run store, a file in the repository that a clone brings along, and becomes a folder to remove
// and a branch to delete, so a run named like a path must lead nowhere.
test("a run that is named like a path never takes clean or worktree out of .orbit/worktrees", async () => {
  const directory = await repository("traversal")
  const base = await Git.head(directory)
  // `../../../victim` from .orbit/worktrees is the folder beside the repository, and `../..` is the repository itself.
  const victim = path.join(root, "victim")
  await Bun.write(path.join(victim, "precious.txt"), "keep\n")
  await Bun.write(path.join(directory, ".orbit", "keep.txt"), "keep\n")
  const before = await fs.readdir(root)

  for (const run of ["../../../victim", "../..", "..", ".", "", "a/b", "*", "run?", "run\n"]) {
    await expect(Git.clean(directory, run)).rejects.toThrow("Not a run")
    await expect(Git.worktree(directory, run, "node", base)).rejects.toThrow("Not a run")
  }

  expect(await fs.readdir(victim)).toEqual(["precious.txt"])
  expect(await Bun.file(path.join(directory, ".orbit", "keep.txt")).text()).toBe("keep\n")
  expect(await Bun.file(path.join(directory, "calc.py")).text()).toBe("x = 1\n")
  expect(await fs.readdir(root)).toEqual(before)
})

test("a node named like a path stays inside the folder of its run, and a run is cleaned up with its branch", async () => {
  const directory = await repository("nodes")
  const base = await Git.head(directory)
  const run = "run_20260101000004_0a1b2c"
  const worktrees = path.join(directory, ".orbit", "worktrees")

  for (const node of ["..", ".", "...", ""])
    await expect(Git.worktree(directory, run, node, base)).rejects.toThrow("Not a node")
  expect(await fs.readdir(worktrees).catch(() => [])).toEqual([])

  const place = await Git.worktree(directory, run, "build/test", base)
  // What is not a plain name is made into one, as before.
  expect(place).toEqual({ directory: path.join(worktrees, run, "build-test"), branch: `orbit/${run}/build-test` })
  expect(await Git.clean(directory, run)).toEqual({ worktrees: 1, branches: 1 })
  expect(await fs.readdir(path.join(directory, ".orbit"))).not.toContain("worktrees")
})

// Git can fail one of several concurrent `worktree add` calls in a repository ("failed to read commondir"), a race that
// shows about once in a few hundred adds. The post-checkout hook runs inside each add, so a hook that is slow and logs
// when it starts and ends shows whether two adds overlapped.
//
// The four adds run one after another and each runs the hook, whose `sleep` the MSYS shell of Git for Windows starts
// with an emulated fork: a fork there now and then takes seconds. The row passed Bun's 5 s default on a Windows runner
// in run 46259966705 (about 2 s in the eleven runs before it), and its adds took up to 5.8 s in 250 runs on the
// development machine under load (one add 3.4 s; without the hook no add of 200 passed 0.4 s). Its limit is twice that
// worst time, rounded up to 5 s.
test("worktrees of parallel nodes are added one at a time", async () => {
  const directory = await repository("parallel")
  const base = await Git.head(directory)
  const log = path.join(directory, ".git", "adds.log")
  const hook = path.join(directory, ".git", "hooks", "post-checkout")
  await Bun.write(hook, `#!/bin/sh\necho start >> "${log.replaceAll("\\", "/")}"\nsleep 0.3\necho end >> "${log.replaceAll("\\", "/")}"\n`)
  await fs.chmod(hook, 0o755)
  const run = "run_20260101000006_0a1b2c"

  const places = await Promise.all(["a", "b", "c", "d"].map((node) => Git.worktree(directory, run, node, base)))

  expect((await Bun.file(log).text()).split(/\r?\n/).filter(Boolean)).toEqual(Array(4).fill(["start", "end"]).flat())
  expect(places.map((place) => place.branch).sort()).toEqual(["a", "b", "c", "d"].map((node) => `orbit/${run}/${node}`))
  for (const place of places) expect(await fs.stat(place.directory)).toBeTruthy()
}, FLOW_STALL_LIMIT)

// Git lists a worktree under the long name of each folder, in the case it has on disk, and the caller may spell the
// repository otherwise: a drive or folder name in other case, or the 8.3 short name of a folder (GitHub's Windows runner
// hands out a temporary folder under `C:\Users\RUNNER~1`). Compared as strings, the run's worktree is not found, it is
// left in place, and its branch cannot be deleted.
const LONG = "a folder with a long name"
// NTFS names the only folder of a fresh folder whose name is LONG this way, unless the volume makes no short names.
const SHORT = "AFOLDE~1"
const shortNames =
  process.platform === "win32" &&
  (await fs.mkdir(path.join(root, LONG), { recursive: true }).then(async () => {
    const real = await fs.realpath(path.join(root, LONG))
    return (await fs.realpath(path.join(root, SHORT)).catch(() => undefined)) === real
  }))

test.skipIf(process.platform !== "win32")(
  "a run is cleaned up with its branch whatever case or short name the repository path is spelled with",
  async () => {
    const spellings = [
      {
        name: "case",
        folder: path.join(root, "case"),
        spell: (directory: string) => directory.slice(0, 1).toLowerCase() + directory.slice(1).replace(/case$/, "CASE"),
      },
      ...(shortNames
        ? [
            {
              name: "short",
              folder: path.join(root, LONG, "short"),
              spell: (directory: string) => directory.replace(LONG, SHORT),
            },
            {
              name: "short-case",
              folder: path.join(root, LONG, "short-case"),
              spell: (directory: string) => directory.replace(LONG, SHORT).toUpperCase(),
            },
          ]
        : []),
    ]
    // Without short names on this volume, only the case row runs; GitHub's runner covers the short name through `root`.
    if (!shortNames) console.warn("8.3 short names are off on this volume: the short-name rows do not run")

    const results = await Promise.all(
      spellings.map(async (spelling, index) => {
        const directory = await repository(path.relative(root, spelling.folder))
        const run = `run_2026010100001${index}_0a1b2c`
        await Git.worktree(directory, run, "build", await Git.head(directory))
        const respelled = spelling.spell(directory)
        const cleaned = await Git.clean(respelled, run)
        const left = (await Git.git(directory, ["for-each-ref", "--format=%(refname:short)", `refs/heads/orbit/${run}/`]))
          .stdout
        const listed = (await Git.git(directory, ["worktree", "list", "--porcelain"])).stdout
          .split("\n")
          .filter((line) => line.startsWith("worktree ")).length
        return { name: spelling.name, respelled: respelled !== directory, cleaned, left, listed }
      }),
    )

    expect(results).toEqual(
      spellings.map((spelling) => ({
        name: spelling.name,
        respelled: true,
        cleaned: { worktrees: 1, branches: 1 },
        left: "",
        listed: 1,
      })),
    )
  },
)

// Git lists a worktree under the path it was added at. When the repository has since moved and its old path is a link to
// the new one, that path is not real, and the run's folder may be gone too: git lists such a worktree until it is pruned.
test("a run is cleaned up with its branch when git lists its worktree under a link or its folder is gone", async () => {
  const rows = [
    { name: "linked", link: true, gone: false },
    { name: "gone", link: false, gone: true },
    { name: "linked-gone", link: true, gone: true },
  ]

  // Git lists the long name of each folder, in the case it has on disk, whatever spelling of the temporary folder `root`
  // holds (on GitHub's Windows runner an 8.3 short name), so the control looks for that spelling.
  const longRoot = await fs.realpath(root)
  const fold = (file: string) =>
    process.platform === "win32" ? file.replaceAll("\\", "/").toLowerCase() : file.replaceAll("\\", "/")

  const results = await Promise.all(
    rows.map(async (row, index) => {
      const added = await repository(`moved-${row.name}`)
      const run = `run_2026010100002${index}_0a1b2c`
      await Git.worktree(added, run, "build", await Git.head(added))
      const directory = row.link ? `${added}-now` : added
      if (row.link) {
        await fs.rename(added, directory)
        await fs.symlink(directory, added, process.platform === "win32" ? "junction" : "dir")
      }
      if (row.gone) await fs.rm(path.join(directory, ".orbit", "worktrees", run), { recursive: true, force: true })
      const before = (await Git.git(directory, ["worktree", "list", "--porcelain"])).stdout
      const cleaned = await Git.clean(directory, run)
      const left = (await Git.git(directory, ["for-each-ref", "--format=%(refname:short)", `refs/heads/orbit/${run}/`]))
        .stdout
      const listed = (await Git.git(directory, ["worktree", "list", "--porcelain"])).stdout
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length
      // The control: git lists the worktree under the path it was added at, not under the repository's real path.
      const control = fold(before).includes(fold(`${path.join(longRoot, `moved-${row.name}`)}/.orbit/`))
      return { name: row.name, control, cleaned, left, listed }
    }),
  )

  expect(results).toEqual(
    rows.map((row) => ({
      name: row.name,
      control: true,
      cleaned: { worktrees: 1, branches: 1 },
      left: "",
      listed: 1,
    })),
  )
})

// A clone can ship .orbit, .orbit/worktrees or a run's folder as a link (or, on Windows, a person can find a junction
// there), and the run store names the run. Each row links one of them to a folder beside the repository that holds a
// person's own worktree, with work not committed, where the run's folder would be under the link. Clean removes nothing
// then: not the person's worktree, not the folder the link leads to, not the run's branch. The control row has no link
// and the run's own worktree in the same place, and clean removes it with its branch.
test("a run whose folder is reached through a link is left alone with everything it leads to", async () => {
  const run = "run_20260101000040_0a1b2c"
  const rows = [
    { name: "orbit", link: ".orbit" },
    { name: "worktrees", link: path.join(".orbit", "worktrees") },
    { name: "run", link: path.join(".orbit", "worktrees", run) },
    { name: "control", link: undefined },
  ]

  const results = await Promise.all(
    rows.map(async (row) => {
      const directory = await repository(path.join(`linked-${row.name}`, "repo"))
      const side = path.join(path.dirname(directory), "side")
      const branch = `orbit/${run}/build`
      const kept = (await Git.git(directory, ["branch", branch])).code
      if (row.link === undefined) {
        await Git.worktree(directory, run, "mine", await Git.head(directory))
        await Bun.write(path.join(directory, ".orbit", "worktrees", run, "mine", "uncommitted.txt"), "precious\n")
      }
      // Where the person's worktree is: under the folder the link leads to, at the path the run's folder has below it.
      const mine =
        row.link === undefined
          ? path.join(directory, ".orbit", "worktrees", run, "mine")
          : path.join(side, path.relative(path.join(directory, row.link), path.join(directory, ".orbit", "worktrees", run)), "mine")
      if (row.link !== undefined) {
        await Git.git(directory, ["worktree", "add", "-q", "-b", "mine", mine])
        await Bun.write(path.join(mine, "uncommitted.txt"), "precious\n")
        await fs.mkdir(path.dirname(path.join(directory, row.link)), { recursive: true })
        await fs.symlink(side, path.join(directory, row.link), process.platform === "win32" ? "junction" : "dir")
      }

      const cleaned = await Git.clean(directory, run)

      const branches = (await Git.git(directory, ["for-each-ref", "--format=%(refname:short)", `refs/heads/orbit/${run}/`]))
        .stdout.split("\n")
        .filter(Boolean)
      const listed = (await Git.git(directory, ["worktree", "list", "--porcelain"])).stdout
        .split("\n")
        .filter((line) => line.startsWith("worktree ")).length
      return {
        name: row.name,
        kept,
        cleaned,
        file: await fs.exists(path.join(mine, "uncommitted.txt")),
        side: await fs.exists(side),
        branches: branches.length,
        listed,
      }
    }),
  )

  // `refused` is the link as clean names it: under the repository's real path.
  const real = async (name: string, link: string) => path.join(await fs.realpath(path.join(root, `linked-${name}`, "repo")), link)
  expect(results).toEqual(
    await Promise.all(
      rows.map(async (row) =>
        row.link === undefined
          ? { name: row.name, kept: 0, cleaned: { worktrees: 1, branches: 2 }, file: false, side: false, branches: 0, listed: 1 }
          : {
              name: row.name,
              kept: 0,
              cleaned: { worktrees: 0, branches: 0, refused: await real(row.name, row.link) },
              file: true,
              side: true,
              branches: 1,
              listed: 2,
            },
      ),
    ),
  )
})

// A worktree can sit on a drive that is no longer there (a removed disk, or a `subst` drive that went away), and git
// lists it until it is pruned. Its path has no folder up to its drive that exists.
test.skipIf(process.platform !== "win32")("a worktree listed on a drive that is gone leaves a run's clean working", async () => {
  const letters = await Promise.all(
    [..."QRSTUVWXYZ"].map(async (letter) => ((await fs.stat(`${letter}:\\`).catch(() => undefined)) ? [] : [letter])),
  )
  const letter = letters.flat()[0]
  if (letter === undefined) throw new Error("every drive letter from Q to Z is in use")
  const directory = await repository("drive-gone")
  const run = "run_20260101000030_0a1b2c"
  await Git.worktree(directory, run, "build", await Git.head(directory))
  const admin = path.join(directory, ".git", "worktrees", "elsewhere")
  await Bun.write(path.join(admin, "gitdir"), `${letter}:/elsewhere/.git\n`)
  await Bun.write(path.join(admin, "commondir"), "../..\n")
  await Bun.write(path.join(admin, "HEAD"), `${await Git.head(directory)}\n`)
  // The control: git lists the worktree on the missing drive.
  expect((await Git.git(directory, ["worktree", "list", "--porcelain"])).stdout).toContain(`worktree ${letter}:/elsewhere`)

  expect(await Git.clean(directory, run)).toEqual({ worktrees: 1, branches: 1 })
  expect((await Git.git(directory, ["for-each-ref", "--format=%(refname:short)", `refs/heads/orbit/${run}/`])).stdout).toBe(
    "",
  )
})

test("a merge that would overwrite untracked files reports them and changes nothing", async () => {
  const directory = await repository("blocked")
  await Git.git(directory, ["checkout", "-q", "-b", "agent"])
  await Bun.write(path.join(directory, "notes.txt"), "from the agent\n")
  await Git.commit(directory, "agent work")
  await Git.git(directory, ["checkout", "-q", "main"])
  await Bun.write(path.join(directory, "notes.txt"), "mine\n")

  const outcome = await Git.merge(directory, "agent", "merge agent")

  expect(outcome).toEqual({ merged: false, files: [], blocked: ["notes.txt"] })
  expect(await Bun.file(path.join(directory, "notes.txt")).text()).toBe("mine\n")
  expect((await Git.git(directory, ["rev-list", "--count", "HEAD"])).stdout).toBe("1")
})

// Review of #118: the run store is found by two lookups, and in a folder with a stray empty `.git` directory they must
// name the same folder, or `orb flow run` writes one store and `orb flow ls` reads another. The server names the
// repository above as the project of such a folder, which is where `root` may look.
test("holder passes over a .git directory with no HEAD, as git does", async () => {
  const directory = await repository("stray")
  const inner = path.join(directory, "sub")
  await fs.mkdir(path.join(inner, ".git"), { recursive: true })

  expect(Git.holder(inner, directory)).toBe(await fs.realpath(directory))
  expect(await Git.root(inner, { directory, canonical: directory })).toEqual({ root: await fs.realpath(directory) })
})

// clients-ux-52 T9 (FU-M4-326, class 3): the read commands (`orb flow ls`, `show`, `cost`, `trace`, `watch`, `approve`)
// open the run store through `openStore`, found from the files with core's `GitLayout` rules, and a trusted run writes it
// where git says the repository is (`Git.root`). For every `.git` in `sub` that git passes over, git uses the repository
// above, so a reader must open the store the run wrote there. Each row runs a trusted run in `sub` and reads its run back
// through `openStore`. Mutation: the lookup taking the nearest `.git` that has a `HEAD` file again (the byte order mark,
// the `HEAD` that names no ref and the missing `objects` rows then open `sub/.orbit` and do not see the run).
const passedOver: ReadonlyArray<readonly [string, (git: string) => Promise<void>]> = [
  [
    "a HEAD that starts with a byte order mark",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "﻿ref: refs/heads/main\n")
    },
  ],
  [
    "a HEAD that names no ref",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "not a ref\n")
    },
  ],
  [
    "a HEAD that is a folder",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await fs.mkdir(path.join(git, "HEAD"), { recursive: true })
    },
  ],
  [
    "no objects folder",
    async (git) => {
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/main\n")
    },
  ],
  // A folder that cannot be searched stops git only outside Windows, and not for root, who may search any folder.
  ...(process.platform === "win32" || process.getuid?.() === 0
    ? []
    : [
        [
          "an objects folder that cannot be searched",
          async (git: string) => {
            await fs.mkdir(path.join(git, "objects"), { recursive: true })
            await fs.mkdir(path.join(git, "refs"), { recursive: true })
            await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/main\n")
            await fs.chmod(path.join(git, "objects"), 0o000)
          },
        ] as const,
      ]),
]

test.each(passedOver)("each read command opens the store a trusted run writes, past %s", async (shape, make) => {
  const directory = await repository(`passed-${shape.replace(/\W+/g, "-")}`)
  const inner = path.join(directory, "sub")
  await make(path.join(inner, ".git"))
  try {
    const project = { directory, canonical: directory }
    // Git itself uses the repository above for this shape.
    expect(await Git.root(inner, project)).toEqual({ root: await fs.realpath(directory) })
    const { openStore, run } = await import("../src/runner")
    const result = await run({
      workflow: { name: "passed-over", run: async () => "done" },
      file: path.join(inner, "w.ts"),
      directory: inner,
      trusted: true,
      project,
    })
    expect(result.status).toBe("succeeded")

    const store = await openStore(inner, directory)
    expect(store.runs().map((item) => item.id)).toContain(result.id)
    store.close()
    expect(await Bun.file(path.join(inner, ".orbit", "runs.db")).exists()).toBe(false)
  } finally {
    await fs.chmod(path.join(inner, ".git", "objects"), 0o755).catch(() => undefined)
  }
})

// The control: a `.git` in `sub` that git takes (a repository of its own) is where both the run and the readers keep the
// store.
test("each read command opens the store a trusted run writes in a repository of its own (control)", async () => {
  const directory = await repository("passed-control")
  const inner = path.join(directory, "sub")
  await fs.mkdir(inner, { recursive: true })
  await Bun.write(path.join(inner, "own.txt"), "own\n")
  await Git.git(inner, ["init", "-q", "-b", "main"])
  await Git.git(inner, ["add", "-A"])
  await Git.git(inner, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"])
  const project = { directory, canonical: directory }
  const { openStore, run } = await import("../src/runner")
  const result = await run({
    workflow: { name: "own", run: async () => "done" },
    file: path.join(inner, "w.ts"),
    directory: inner,
    trusted: true,
    project,
  })
  expect(result.status).toBe("succeeded")

  const store = await openStore(inner, directory)
  expect(store.runs().map((item) => item.id)).toContain(result.id)
  store.close()
  expect(await Bun.file(path.join(inner, ".orbit", "runs.db")).exists()).toBe(true)
})

// Class 3 and 4: the store lookup goes no higher than the folder whose trust was decided, and climbs the folders the
// start really lies in. A repository above that folder, or above the link the start was reached through, is not taken;
// the control is the same lookup bounded by the repository itself, which finds it.
test("holder looks no higher than the folder trust was decided for, and walks up from where the folder really is", async () => {
  const directory = await repository("bounded")
  const inner = path.join(directory, "inner")
  const elsewhere = path.join(root, "bounded-elsewhere", "start")
  await fs.mkdir(inner, { recursive: true })
  await fs.mkdir(elsewhere, { recursive: true })
  const link = path.join(directory, "into-elsewhere")
  await fs.symlink(elsewhere, link, process.platform === "win32" ? "junction" : "dir")

  // Bounded by the inner folder, the repository above it is not taken.
  expect(Git.holder(inner, inner)).toBeUndefined()
  // Reached through a link that sits in the repository, the start really lies outside it, so no `.git` is found.
  expect(Git.holder(link, directory)).toBeUndefined()
  // The control: bounded by the repository, it is found.
  expect(Git.holder(inner, directory)).toBe(await fs.realpath(directory))
  // And `openStore` takes the same bound: the store opens in the folder itself, not in the repository above.
  const { openStore } = await import("../src/runner")
  const store = await openStore(inner, inner)
  store.close()
  expect(await Bun.file(path.join(inner, ".orbit", "runs.db")).exists()).toBe(true)
  expect(await Bun.file(path.join(directory, ".orbit", "runs.db")).exists()).toBe(false)
})

// Class 3: on Windows a folder can be spelled with its 8.3 short name, as a temporary folder under a long user name is
// (`C:\Users\RUNNER~1\...`). The server names the project by its long real path, so the walk has to write the start in
// full too, or the start never lies within the bound and the run store above it is missed.
test.skipIf(process.platform !== "win32")("holder reads a start spelled with an 8.3 short name as the server does", async () => {
  const directory = await repository("short-name-repository")
  const inner = path.join(directory, "inner")
  await fs.mkdir(inner, { recursive: true })
  const short = shortName(root, "short-name-repository")
  // A volume with 8.3 names turned off has no short spelling to test.
  if (short === undefined) return
  const real = await fs.realpath(directory)

  expect(Git.holder(path.join(root, short, "inner"), real)).toBe(real)
})

// Class 10: Windows looks for a program started by its bare name in the working folder before PATH, unless the process
// that starts it has NoDefaultCurrentDirectoryInExePath, and a clone chooses what is in its folder. Git runs in the
// repository, so the flow finds git with the runner's `which` (absolute PATH entries only) and starts it by that full
// path: with no git on PATH nothing starts, and with the real one first on PATH (the trusted control) that one answers,
// while a `git.exe`, `git.bat` or `git.cmd` that the folder holds never runs.
test.skipIf(process.platform !== "win32")("windows: starts the git that which finds, by its full path", async () => {
  const directory = await repository("decoy-git")
  const real = which("git")
  if (!real) throw new Error("this test needs git on PATH")
  const ran = await plant(directory, "git")
  const batch = path.join(directory, "batch-ran.txt")
  await Promise.all(
    [".bat", ".cmd"].map((extension) =>
      fs.writeFile(path.join(directory, `git${extension}`), `@echo off\r\necho ran> "${batch}"\r\n`),
    ),
  )
  const empty = path.join(root, "decoy-git-empty-path")
  await fs.mkdir(empty, { recursive: true })
  const before = { PATH: process.env.PATH, Path: process.env.Path }
  using _ = currentDirectoryOnPath()
  const decoys = async () => [...(await ran()), ...((await Bun.file(batch).exists()) ? ["batch"] : [])]
  try {
    process.env.PATH = empty
    expect(await Git.root(directory)).toEqual({})
    expect(await decoys()).toEqual([])

    process.env.PATH = `${path.dirname(real)}${path.delimiter}${before.PATH ?? before.Path ?? ""}`
    expect(await Git.root(directory)).toEqual({ root: await fs.realpath(directory) })
    expect(await decoys()).toEqual([])
  } finally {
    process.env.PATH = before.PATH ?? before.Path
  }
})
