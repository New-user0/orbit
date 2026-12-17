import path from "path"
import { DevicePath } from "@orbit/core/device-path"
import { FSUtil } from "@orbit/util/fs-util"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { LinkShare } from "@orbit/util/link-share"
import { Effect, Layer } from "effect"

// The file system every service in the layout uses, recording the string arguments of each call. A call that names a
// share or a device is recorded and then answered as for a missing file, so it never reaches a host or opens a device;
// `links` answers `readLink` for the paths it names, as a link to a share would.
export const recording = () => {
  const state = { calls: [] as string[][], links: new Map<string, string>(), missing: "" }
  const layer = Layer.effect(
    FSUtil.Service,
    FSUtil.Service.pipe(
      Effect.map((real) =>
        FSUtil.Service.of(
          Object.fromEntries(
            Object.entries(real).map(([name, value]) => [
              name,
              typeof value !== "function"
                ? value
                : (...args: unknown[]) => {
                    state.calls.push(args.filter((arg): arg is string => typeof arg === "string"))
                    const link =
                      name === "readLink" && typeof args[0] === "string" ? state.links.get(args[0]) : undefined
                    if (link !== undefined) return Effect.succeed(link)
                    return value.apply(
                      real,
                      args.map((arg) => (typeof arg === "string" && reaches(arg) ? state.missing : arg)),
                    )
                  },
            ]),
          ) as unknown as FSUtil.Interface,
        ),
      ),
    ),
  ).pipe(Layer.provide(LayerNode.compile(FSUtil.node)))
  return { state, layer }
}

// A share or device spelling, and on POSIX anything in `/dev`.
export const reaches = (file: string) =>
  LinkShare.isShare(file) ||
  (path.isAbsolute(file) && DevicePath.blocked(file)) ||
  (process.platform !== "win32" && (file === "/dev" || file.startsWith("/dev/")))
