export * as ConfigWorktreePlugin from "./worktree.js"

import { define } from "@orbit/plugin/effect/plugin"
import type { Document, Entry } from "@orbit/schema/config"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect } from "effect"
import path from "path"
import { Config } from "../../config.js"
import { Global } from "@orbit/util/global"
import { Location } from "../../location.js"
import { AbsolutePath } from "../../schema.js"
import { WorktreeStrategies } from "../../worktree/strategies.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "orbit.config.worktree",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const worktrees = yield* WorktreeStrategies.Service
    const loaded = yield* ConfigEntryObserver.observe(
      config,
      ctx.event,
      config.entries().pipe(Effect.flatMap(warnDriveless), Effect.andThen(worktrees.reload())),
    )
    yield* warnDriveless(loaded.entries)
    yield* worktrees.transform((editor) => {
      for (const entry of loaded.entries) {
        if (entry.type !== "document" || !entry.info.worktree) continue
        const directory = entry.info.worktree.directory
        if (FSUtil.driveless(directory)) continue
        editor.configure({
          directory: AbsolutePath.make(
            directory.startsWith("~/")
              ? path.join(global.home, directory.slice(2))
              : path.resolve(location.project.canonical, directory),
          ),
        })
      }
    })
  }),
})

// A folder with no drive, or no root after its drive, is another folder wherever the process starts (class 4). It is left
// out, so new worktrees keep the folder an earlier document or the default names, with a warning each time the config
// is read.
const warnDriveless = (entries: readonly Entry[]) =>
  Effect.forEach(
    entries
      .filter((entry): entry is Document => entry.type === "document")
      .flatMap((doc) => (doc.info.worktree && FSUtil.driveless(doc.info.worktree.directory) ? [doc.info.worktree.directory] : [])),
    (directory) =>
      Effect.logWarning(
        "worktree folder not used: its path names no drive, or no root after its drive; write it in full with the drive letter",
        { path: directory },
      ),
    { discard: true },
  )
