// The lexical device check runs before any file system call (resolving a path stats every part of it, and a stat of a
// device can block), so an external device path touches nothing. Deleting that check leaves the check after resolve,
// which refuses the same names, but only after the stats: this pins the order (class 14, class 15).
import { describe, expect, setDefaultTimeout } from "bun:test"
import { existsSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { Tool } from "@orbit/core/tool"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { location } from "./fixture/location"
import { untrustedProjectNodes } from "./fixture/project-trust"
import { recordedFileSystem } from "./fixture/recorded-fs"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

describe("FileAccess.authorizeRead device order", () => {
  for (const trusted of [true, false])
    it.live(`refuses a device before any file system call (${trusted ? "trusted" : "untrusted"})`, () =>
      Effect.gen(function* () {
        const project = (yield* tmpdirScoped()).path
        const device = process.platform === "win32" ? "C:\\Windows\\COM1" : "/dev/zero"
        const recorded = recordedFileSystem()
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          recorded.touched.length = 0
          const error = yield* access
            .authorizeRead(device, {
              ...toolIdentity,
              sessionID: Session.ID.make("ses_device_order"),
              id: Tool.CallID.make("call-device-order"),
            })
            .pipe(Effect.flip)
          expect(error).toBeInstanceOf(FileAccess.DeviceError)
          expect(recorded.touched).toEqual([])
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node, ProjectTrust.node]), [
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                ),
              ),
              Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
              ...(trusted ? [] : untrustedProjectNodes),
              FSUtil.node.replace(recorded.layer),
            ]),
          ),
        )
      }).pipe(Effect.scoped),
    )

  // FU-M3-078: `/proc/kmsg` is a regular file to `stat` but blocks a read until the kernel writes. A link in the project
  // to it is refused by what the link really leads to, before a question is asked or the file is opened, at the door
  // every file tool takes (Read maps the refusal to `file.device`, pinned in tool-read.test.ts).
  const kmsg = process.platform === "linux" && existsSync("/proc/kmsg")
  for (const [name, leads, refused] of [
    ["refuses a link to /proc/kmsg with file.device before anything is asked", "/proc/kmsg", true],
    ["reads a link to a regular file (control)", "plain.txt", false],
  ] as const)
    (kmsg ? it.live : it.live.skip)(name, () =>
      Effect.gen(function* () {
        const project = (yield* tmpdirScoped()).path
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(project, "plain.txt"), "plain\n")
          await fs.symlink(path.isAbsolute(leads) ? leads : path.join(project, leads), path.join(project, "k"))
        })
        const recorded = recordedFileSystem()
        const asked: Permission.AssertInput[] = []
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          recorded.calls.length = 0
          const outcome = yield* access
            .authorizeRead(path.join(project, "k"), {
              ...toolIdentity,
              sessionID: Session.ID.make("ses_device_link"),
              id: Tool.CallID.make("call-device-link"),
            })
            .pipe(
              Effect.as("read" as const),
              Effect.catchTag("FileAccess.DeviceError", () => Effect.succeed("device" as const)),
            )
          expect(outcome).toBe(refused ? "device" : "read")
          // A regular file is asked about; the device never reaches the question.
          expect(asked.map((item) => item.action)).toEqual(refused ? [] : ["Read"])
          // Resolving the link stats it; nothing reads what it leads to.
          expect(
            recorded.calls.filter((call) => /^(read|open|stream)/i.test(call) && !/^readLink/i.test(call)),
          ).toEqual([])
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node, ProjectTrust.node]), [
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(project) })),
                ),
              ),
              Permission.node.replace(
                permissionLayer({ assert: (input) => Effect.sync(() => void asked.push(input)) }),
              ),
              FSUtil.node.replace(recorded.layer),
            ]),
          ),
        )
      }).pipe(Effect.scoped),
    )
})
