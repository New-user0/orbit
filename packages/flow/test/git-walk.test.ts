import { afterAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { Git } from "../src/git"
import { searchable, substituted, walk, walks } from "./fixture/git-pointers"

// sweep-m6-b-git-trust (classes 3, 6): flow's walk (`Git.pointer`, and `Git.holder` for the run store) stops where core's
// `GitLayout.nearest` stops, on the same table (`walks` in the shared fixture, which core's `git-layout-walk.test.ts`
// drives with git's own answer as the oracle): at a `.git` in any form but a directory that git passes over for sure, and
// at a folder that git may take for a bare repository. Before, it looked at a `.git` with `existsSync` and `statSync`,
// which follow a link, so a `.git` link to a share was opened and one that leads nowhere was passed over, and it took any
// `.git` directory with a `HEAD` file.
//
// Mutations (each fails the named rows): dropping the bare-folder step fails "a folder that is itself a git directory";
// taking a `.git` file only when its `HEAD` says so, or parsing it or a `commondir` as one line again, fails its
// two-line-break row; reading a `HEAD` link instead of stopping at it fails "a link to a file that names no ref"; letting
// a `HEAD` past 4 KiB be passed over fails both of its rows; dropping the `HEAD` text check fails "whose HEAD names no
// ref"; passing over a `commondir` that cannot be followed fails "names a place that is not there"; taking a missing
// `objects` for one fails "names a folder with no objects"; reading a `commondir` link with `stat` fails "whose commondir
// is a link that leads nowhere"; dropping the `objects` link check in `pointer` fails the `objects` link row. The
// `orb flow run` and `orb flow clean` rows S4, S5 and S7 of `git-pointer.test.ts` fail with the walk as it was.

const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-walk-"))
// The folders a row made unsearchable are made searchable again first, so that they can be removed, and the `subst`
// drives a test made are removed.
const subs: string[] = []
const releases: (() => Promise<void>)[] = []
afterAll(async () => {
  await Promise.all(subs.map(searchable))
  await Promise.all(releases.map((release) => release()))
  await removeTree(root)
})

let count = 0

describe("Git.pointer and Git.holder stop where core's walk stops", () => {
  for (const row of walks.filter((item) => item.when !== false))
    test(`${row.name}: ${row.stops ? "stops at the folder" : "goes on to the repository above"}`, async () => {
      const folder = path.join(root, `case-${++count}`)
      await fs.mkdir(folder, { recursive: true })
      const found = await walk(folder, row.fill)
      subs.push(found.sub)

      const led = await Git.pointer(found.sub, found.repo)

      expect(Git.holder(found.sub, found.repo)).toBe(row.stops ? found.sub : found.repo)
      if (!row.stops) return expect(led).toEqual({ places: [found.repo, path.join(found.repo, ".git")] })
      if (row.leads === "none") return expect(led).toMatchObject({ outside: expect.any(String) })
      if (row.leads === "own") return expect(led).toEqual({ places: [found.sub, path.join(found.sub, ".git")] })
      expect(led).toMatchObject({ places: expect.arrayContaining([path.join(found.other, ".git")]) })
    })

  // The walk reads a `commondir` too, to tell whether git passes over a `.git` directory. From a folder that git starts in
  // on another drive than its real path (a `subst` drive), `GitPointer.place` takes no relative pointer, so Orbit cannot
  // tell and the walk stops at the folder and refuses it, as core's `GitLayout.nearest` does (`git-layout.test.ts`). From
  // the real path the same text names a folder with no `objects`, which git passes over for the repository above.
  // Mutation: pass `takes` a `moved` of false in `nearest`; the walk from the `subst` drive then goes on to `repo`.
  test.skipIf(process.platform !== "win32")(
    "a .git directory whose commondir is relative, from a subst drive: stops at the folder; from its real path: goes on",
    async () => {
      const folder = path.join(root, `case-${++count}`)
      await fs.mkdir(folder, { recursive: true })
      const found = await walk(folder, async (entry) => {
        await fs.mkdir(path.join(path.dirname(entry), "shared", "refs"), { recursive: true })
        await fs.mkdir(entry)
        await fs.writeFile(path.join(entry, "HEAD"), "ref: refs/heads/main\n")
        await fs.writeFile(path.join(entry, "commondir"), "../shared\n")
      })
      const drive = await substituted(folder)
      releases.push(drive.release)
      const sub = `${drive.letter}:\\repo\\sub`
      const top = `${drive.letter}:\\repo`

      expect(Git.holder(sub, top)).toBe(found.sub)
      expect(await Git.pointer(sub, top)).toEqual({ outside: path.join(found.sub, ".git", "commondir") })
      expect(Git.holder(found.sub, found.repo)).toBe(found.repo)
    },
  )
})
