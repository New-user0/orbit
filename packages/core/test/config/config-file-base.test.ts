import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { ConfigDiscovery } from "@orbit/core/config/discovery"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Effect, Layer, Logger } from "effect"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// The one owner of the explicit config file is discovery, which every server and SDK host goes through. A file named
// there that is not absolute would be read from this process's working folder, which is not the person's, so it is not
// used, with one log line, and the rest of the config still loads (owner, 2026-10-22: "one resolver, an explicit base,
// never `process.cwd()` on the server"; class 3, class 7; FU-M4-376). The CLI makes a person's value absolute against
// the folder they started `orb` in before any server sees it: packages/cli/test/config-file-base.test.ts.
const it = testEffect(Layer.empty)

const windows = process.platform === "win32"
const ignored = /ignoring ORBIT_CONFIG\b/

describe("ORBIT_CONFIG is read from the folder orb started in, and a server never reads one from its own folder", () => {
  it.live("the core config sources take only an absolute explicit file", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("orbit-config-file-base-")).path
      const home = path.join(root, "home")
      const spellings = [
        { name: "bare", value: "cfg.json" },
        { name: "dot", value: "./cfg.json" },
        { name: "parent", value: `..${path.sep}cfg.json` },
        { name: "tilde", value: "~/cfg.json" },
        { name: "root relative", value: "\\cfg.json", runs: windows },
        { name: "drive relative", value: `${root.slice(0, 2)}cfg.json`, runs: windows },
      ].filter((row) => row.runs !== false)

      const discover = (file: string) =>
        Effect.gen(function* () {
          const lines: unknown[] = []
          const logger = Logger.make((entry) => {
            const message = Array.isArray(entry.message) ? entry.message.join(" ") : String(entry.message)
            if (ignored.test(message)) lines.push(message)
          })
          const sources = yield* ConfigDiscovery.discover({ file }).pipe(
            Effect.provide(Logger.layer([logger])),
            Effect.provide(
              Layer.succeed(
                Location.Service,
                Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, "project")) })),
              ),
            ),
            Effect.provide(
              AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node]), [
                Global.node.replace(Global.layerWith({ home, config: path.join(home, "config") })),
              ]),
            ),
          )
          return { explicit: sources.explicit, lines: lines.length }
        })

      // The control: an absolute file is the explicit source, and nothing is logged.
      const absolute = path.join(root, "cfg.json")
      expect(yield* discover(absolute)).toEqual({ explicit: AbsolutePath.make(absolute), lines: 0 })
      // An empty value names no file, as an unset one does: no source and no line.
      expect(yield* discover("")).toEqual({ explicit: undefined, lines: 0 })
      const answers = yield* Effect.forEach(spellings, (row) =>
        discover(row.value).pipe(Effect.map((answer) => ({ row: row.name, ...answer }))),
      )
      expect(answers).toEqual(spellings.map((row) => ({ row: row.name, explicit: undefined, lines: 1 })))
    }),
  )
})
