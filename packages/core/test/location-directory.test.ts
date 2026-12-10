import path from "path"
import { expect, setDefaultTimeout } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { FSUtil } from "@orbit/util/fs-util"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const it = testEffect(AppNodeBuilder.build(FSUtil.node))

// A folder that is not there yet is a valid name for a Location, as a session can be made for a folder before it is
// created; only a name that is not absolute, or one the disk refuses, is refused (class 3, class 7; FU-M4-376). The
// doors are in packages/server/test/location-directory.test.ts and packages/core/test/plugin/host-location.test.ts.
it.live("Location.directory takes an absolute folder that is not there yet, spelled as it was given", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-location-directory-")).path
    const missing = path.join(root, "not-yet", "repo")
    expect(yield* Location.directory(missing)).toBe(AbsolutePath.make(missing))
    expect(yield* Location.directory(root)).toBe(AbsolutePath.make(root))
    const refused = yield* Effect.flip(Location.directory(path.join("not-yet", "repo")))
    expect({ tag: refused._tag, reason: refused.reason }).toEqual({
      tag: "Location.InvalidDirectoryError",
      reason: "not an absolute path",
    })
  }),
)

// How long a name the disk takes depends on the platform, and a name it takes that is not there passes (class 7). Linux
// and macOS refuse a part longer than 255 bytes and a whole name longer than a few thousand. Windows reads a name only up
// to its first part that is not there, and refuses it only when it is longer than 32,767 characters by the end of that
// part.
it.live("Location.directory refuses a long name only where this platform's file system does", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-location-length-")).path
    const windows = process.platform === "win32"
    // A name of exactly `length` characters in parts no file system refuses, none of which is there.
    const parts = (length: number) =>
      path.join(root, ...Array.from({ length: Math.ceil(length / 200) }, () => "a".repeat(199))).slice(0, length)
    const rows = [
      { name: "a part of 300 characters", directory: path.join(root, "a".repeat(300)), taken: windows },
      { name: "5,000 characters in short parts", directory: parts(5_000), taken: windows },
      { name: "40,000 characters in short parts", directory: parts(40_000), taken: windows },
      { name: "a part that ends past 32,767 characters", directory: path.join(root, "a".repeat(40_000)), taken: false },
      { name: "a short part below it", directory: path.join(root, "a".repeat(40_000), "b"), taken: false },
    ]
    const answers = yield* Effect.forEach(rows, (row) =>
      Location.directory(row.directory).pipe(
        Effect.as("taken"),
        Effect.catchTag("Location.InvalidDirectoryError", (error) => Effect.succeed(error.reason)),
        Effect.map((answer) => ({ name: row.name, answer })),
      ),
    )
    expect(answers).toEqual(
      rows.map((row) => ({ name: row.name, answer: row.taken ? "taken" : "not a name a file system takes" })),
    )
  }),
)
