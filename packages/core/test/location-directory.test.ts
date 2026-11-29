import path from "path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { FSUtil } from "@orbit/util/fs-util"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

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
