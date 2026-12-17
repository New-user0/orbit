import { expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { substDrive } from "./fixture/subst-drive"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

// The subst rows of lsp-reminder.test.ts and file-access-spelling.test.ts run in parallel workers, and each takes a
// letter through `substDrive`. Forced timing: a drive made from a folder that is then removed looks free to a look at
// the letter and is still taken, as a letter that another worker takes between a look and its `subst` is. The marker
// file read through the drive is the oracle. Mutation: pick the first letter that `fs.stat` does not find, as the rows
// did before.
;(process.platform === "win32" ? it.live : it.live.skip)(
  "takes a drive letter only by making the drive, so a letter taken under a look is passed over",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const gone = path.join(root, "gone")
      const kept = path.join(root, "kept")
      yield* Effect.promise(() => fs.mkdir(gone))
      yield* Effect.promise(() => fs.mkdir(kept))
      yield* Effect.promise(() => Bun.write(path.join(kept, "marker.txt"), "kept"))
      const taken = yield* substDrive(gone)
      yield* Effect.promise(() => fs.rm(gone, { recursive: true }))
      // The control: the taken letter looks free.
      expect(
        yield* Effect.promise(() =>
          fs.stat(`${taken}\\`).then(
            () => "found",
            () => "missing",
          ),
        ),
      ).toBe("missing")
      const drive = yield* substDrive(kept)
      expect(drive).not.toBe(taken)
      expect(yield* Effect.promise(() => Bun.file(`${drive}\\marker.txt`).text())).toBe("kept")
    }),
  CORE_STALL_LIMIT,
)
