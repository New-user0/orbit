import { Effect, Layer } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { ShellAnalysis } from "@orbit/core/shell/analysis"
import { ShellGuard } from "@orbit/core/shell/guard"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { FSUtil } from "@orbit/util/fs-util"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { location } from "./location"
import { untrustedProjectNodes } from "./project-trust"
import type { recordedFileSystem } from "./recorded-fs"
import { permissionLayer } from "../lib/permission"

const win = process.platform === "win32"
export const noHost = PowerShellParse.Service.of({ parse: () => Effect.succeed({ valid: false, reason: "no-host" }) })

export const provide = (directory: string, trusted: boolean, recorded?: ReturnType<typeof recordedFileSystem>) =>
  Effect.provide(
    AppNodeBuilder.build(LayerNode.group([FileAccess.node, ProjectTrust.node, FSUtil.node, Location.node]), [
      Location.node.replace(
        Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
      ),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      ...(trusted ? [] : untrustedProjectNodes),
      ...(recorded ? [FSUtil.node.replace(recorded.layer)] : []),
    ]),
  )

export const context = (cwd: string, home: string, shell = "sh"): ShellAnalysis.Context => ({
  shell,
  platform: process.platform,
  path: win ? path.win32 : path.posix,
  home,
  cwd,
  env: {},
})

export const analyse = (command: string, ctx: ShellAnalysis.Context) =>
  ShellAnalysis.inspect(command, ctx, { nested: true }).pipe(Effect.provideService(PowerShellParse.Service, noHost))

// The facts of a command run in `cwd`, which is a folder of the project unless a row says otherwise.
export const facts = (command: string, options: { cwd: string; home?: string; writable?: string[]; shell?: string; loose?: string[] }) =>
  Effect.gen(function* () {
    const ctx = context(options.cwd, options.home ?? os.homedir(), options.shell)
    const access = yield* FileAccess.Service
    return yield* ShellGuard.facts({
      analysis: yield* analyse(command, ctx),
      text: command,
      ctx,
      cwd: yield* access.resolve({ path: options.cwd, kind: "directory" }),
      directories: [],
      loose: options.loose,
      writable: options.writable,
    })
  })

export const misses = "echo " + Array.from({ length: 1000 }, (_, i) => `zz*q${i}`).join(" ")

export async function fillListing(folder: string) {
  for (let batch = 0; batch < 100; batch++)
    await Promise.all(Array.from({ length: 100 }, (_, i) => fs.writeFile(path.join(folder, `f${batch}-${i}`), "")))
}
