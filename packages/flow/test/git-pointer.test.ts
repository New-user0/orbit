import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "../../cli/test/fixture/environment"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { FLOW_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { configuredWorktree, here, opened, revParse, rows, started, type Row } from "./fixture/git-pointers"

// sweep-m6-b-git-trust, FU-M4-344, rows T12 and T13 (classes 1, 3, 12): `orb flow run` and `orb flow clean` ask flow's
// `Git.root` which repository git uses, and it must refuse the same pointers as core's `GitAccess.precheck` before git
// starts: the rows are the ones core's route test (`packages/server/test/git-pointer-precheck.test.ts`) drives. Each
// command runs as a person runs it, with a server of its own and the folder trusted with `--trust`, so the server's own
// git and the command's are both in git's trace (`GIT_TRACE2`, which every git process the command starts inherits): a
// refused row starts no `rev-parse` at all, and a listed one uses the repository. Where a place of the repository lies in a
// second trusted folder (T7, T11, S3), flow cannot ask that folder's trust and refuses, the stricter answer (class 3). A
// workflow that calls no model is run from the trusted folder itself. In rows S1 to S9 the folder lies below its project,
// a trusted repository where the server's own git runs, so a refused row there opens no repository whose work tree is
// the folder, and the run says that it does not use git.
//
// Mutations: call `spawn` before `pointer` in `Git.root`; the refused rows then show the command's own `rev-parse` line.
// Walk from the folder as `holder` walked before (`existsSync` and `statSync`, any `.git` directory with a `HEAD`); the
// `orb flow run` and `orb flow clean` rows S4, S5 and S7 then go on to git. Drop the share check on a `commondir` link in
// `Git.pointer`; the T8 row whose link leads to a share that answers then reads it and starts git. Drop the check in
// `follow` that no link on the way leads to a share; the S6 row whose `objects` link leads to a share that answers then
// starts git.
// Set `moved` to false in `nearest` (no refusal of a relative pointer when the folder git starts in is on another drive
// than its real path); X2 then starts git.
// Read a part by the Windows rule outside Windows in `GitPointer.place`, or ban a leading space on Windows, and send a
// `.git` link's path through it again (the round 6 review's case); N1 to N3, each a trusted repository in a folder whose
// name the platform allows, then say that git is not used.

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-pointer-"))
afterAll(() => removeTree(root))

// What a row made outside its folder (the `subst` drive of rows D1 to D14 but D12, and X1 to X4), undone when its
// test ends.
const releases: (() => Promise<void>)[] = []
afterEach(() => Promise.all(releases.splice(0).map((release) => release())))

// Git names the work tree it opened by its real path, which a `subst` drive's folder is not (rows D1 to D14, X1 to X4).
const real = (folder: string) => realpathSync.native(folder)

let count = 0
const SLOW = FLOW_STALL_LIMIT

/** `orb` with `args` in `directory`, with every git it starts traced; a server with no folder trusted unless granted. */
async function orb(directory: string, args: readonly string[]) {
  const trace = path.join(root, `trace-${++count}.txt`)
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
    cwd: path.join(import.meta.dir, "..", "..", "cli"),
    env: isolatedEnv(root, {
      USERPROFILE: root,
      ORBIT_DEV_DIRECTORY: directory,
      ORBIT_TRUST_PROJECT: undefined,
      ORBIT_CONFIG: undefined,
      ORBIT_CONFIG_CONTENT: undefined,
      GIT_TRACE2: trace,
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr, git: await started(trace), worktrees: await opened(trace) }
}

async function build(row: Row) {
  const folder = path.join(root, `case-${++count}`)
  await fs.mkdir(folder, { recursive: true })
  const built = await row.build(folder)
  if (built.release !== undefined) releases.push(built.release)
  // The decision for the folder is granted by `--trust`; another folder that the row trusts is granted first.
  for (const other of built.trusted.filter((item) => item !== built.directory))
    expect((await orb(other, ["trust", "--standalone", other])).code).toBe(0)
  const workflow = path.join(built.directory, "noop.ts")
  await Bun.write(workflow, `export default { name: "noop", async run() { return "ok" } }\n`)
  return { built, workflow }
}

describe("Git.root refuses the same pointers as core, without starting git", () => {
  for (const row of here) {
    test(
      `T12 ${row.id}: orb flow run where ${row.name}: ${row.expected}`,
      async () => {
        const { built, workflow } = await build(row)

        const result = await orb(built.directory, ["flow", "run", "--standalone", "--trust", workflow])

        expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
        if (row.expected === "refused") {
          // A folder below its project (S1 to S9): the server's own question runs git in `repo`, and no git opens a
          // repository whose work tree is the folder. Any other row starts no git at all.
          if (built.project === undefined) expect(revParse(result.git)).toEqual([])
          expect(
            result.worktrees.filter((worktree) => path.relative(real(built.directory), worktree) === ""),
          ).toEqual([])
          expect(await built.marked()).toBe(false)
          // The run says that it does not use git, as for any repository outside the trusted folder.
          expect(result.stdout + result.stderr).toContain("git is not used")
          return
        }
        // Core uses the repository, so the server's git is in the trace; flow is stricter and says it does not.
        if (row.flow === "refused") {
          expect(result.stdout + result.stderr).toContain("git is not used")
          return
        }
        expect(revParse(result.git).length).toBeGreaterThan(0)
        expect(result.stdout + result.stderr).not.toContain("git is not used")
      },
      SLOW,
    )
  }

  test(
    "T13: orb flow clean where the .git file names an untrusted repository (T2) refuses before any git",
    async () => {
      const { built } = await build(rows.find((row) => row.id === "T2")!)

      const result = await orb(built.directory, ["flow", "clean", "--standalone", "--trust"])

      expect(result.code).toBe(1)
      expect(result.stderr).toContain("does not use git here")
      expect(revParse(result.git)).toEqual([])
      expect(await built.marked()).toBe(false)
    },
    SLOW,
  )

  // The folder lies below its trusted project: `orb flow clean` stops at the folder's own `.git`, or the folder itself as
  // a bare repository, before any git opens it.
  for (const row of here.filter((item) => item.id.startsWith("S") && item.expected === "refused"))
    test(
      `T13 ${row.id}: orb flow clean where ${row.name} refuses before any git opens the folder`,
      async () => {
        const { built } = await build(row)

        const result = await orb(built.directory, ["flow", "clean", "--standalone", "--trust"])

        expect(result.code).toBe(1)
        expect(result.stderr).toContain("does not use git here")
        expect(
          result.worktrees.filter((worktree) => path.relative(real(built.directory), worktree) === ""),
        ).toEqual([])
        expect(await built.marked()).toBe(false)
      },
      SLOW,
    )

  // §2a, step 6: once the files pass, git's own answer is judged too. The repository's config names an untrusted work tree
  // (`core.worktree`), which only git's answer shows, so git is asked and the run does not use it.
  // Mutation: let `Git.root` return git's work tree without judging its answer; the run then uses git.
  test(
    "T12: orb flow run where the repository's config names an untrusted work tree judges git's answer and refuses it",
    async () => {
      const folder = path.join(root, `case-${++count}`)
      await fs.mkdir(folder, { recursive: true })
      const built = await configuredWorktree(folder)
      const workflow = path.join(built.directory, "noop.ts")
      await Bun.write(workflow, `export default { name: "noop", async run() { return "ok" } }\n`)

      const result = await orb(built.directory, ["flow", "run", "--standalone", "--trust", workflow])

      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
      expect(revParse(result.git).length).toBeGreaterThan(0)
      expect(result.stdout + result.stderr).toContain("git is not used")
    },
    SLOW,
  )

  // With no `.git` up to the project's folder there is no repository, and `Git.pointer` says so before any git starts.
  // Mutation: let `Git.root` go on to `spawn` when `pointer` finds no `.git`; its `rev-parse` is then in the trace.
  test(
    "orb flow run in a trusted folder outside any repository starts no git",
    async () => {
      const directory = path.join(root, `case-${++count}`)
      await fs.mkdir(directory, { recursive: true })
      const workflow = path.join(directory, "noop.ts")
      await Bun.write(workflow, `export default { name: "noop", async run() { return "ok" } }\n`)

      const result = await orb(directory, ["flow", "run", "--standalone", "--trust", workflow])

      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
      expect(revParse(result.git)).toEqual([])
    },
    SLOW,
  )
})
