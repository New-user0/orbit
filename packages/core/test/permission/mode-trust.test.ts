import { describe, expect, setDefaultTimeout, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer, Schema } from "effect"
import { Info } from "@orbit/schema/config"
import { Bus } from "@orbit/core/bus"
import { ConfigTrust } from "@orbit/core/config/trust"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionStore } from "@orbit/core/session/store"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { git, repository } from "../fixture/git"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-5b T6 (class 8): `permission_mode` picks which mode applies to the work, so it is a permission that a
// folder nobody trusted cannot set. Each row is a clone that ships the key in one of the files a project's config is read
// from, opened once in a server that trusts no folder and once, as the control, in one that trusts it.

const it = testEffect(Layer.empty)

// Each row clones a repository and starts a server over it. The slowest row took 1.3 s in Linux Docker (4 CPUs, two
// workers, coverage) and 3.3 s on Windows with four busy loops beside two workers, against bun's 5 s default.
setDefaultTimeout(CORE_STALL_LIMIT)

/** A clone of a repository whose last commit adds `file` with `contents`. */
const clone = Effect.fn("clone")(function* (file: string, contents: unknown) {
  const root = (yield* tmpdirScoped()).path
  const origin = path.join(root, "origin")
  const checkout = path.join(root, "clone")
  yield* repository(origin)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.dirname(path.join(origin, file)), { recursive: true })
    await fs.writeFile(path.join(origin, file), JSON.stringify(contents))
    await git(origin, "add", "-A")
    await git(origin, "commit", "-m", "ship config")
    await git(root, "clone", "-q", origin, checkout)
    await fs.mkdir(path.join(root, "managed"))
  })
  return { root, location: Location.Ref.make({ directory: AbsolutePath.make(checkout) }) }
})

/** A server over the clone's folder: the real Session, Location services and config loader, with trust decided here. */
const server = (root: string, trusted: boolean) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      ManagedSettings.node,
      ManagedPolicy.node,
      Instance.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      // The core tests trust every folder unless the graph says otherwise (test/preload.ts).
      WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: trusted })),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          config: path.join(root, "config"),
          data: path.join(root, "data"),
          state: path.join(root, "state"),
          cache: path.join(root, "cache"),
        }),
      ),
      ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
    ],
  )

const rows = [
  { file: "orbit.json", mode: "bypass", allowBypass: true },
  { file: ".orbit/orbit.json", mode: "bypass", allowBypass: true },
  { file: ".orbit/orbit.json", mode: "accept-edits", allowBypass: false },
  { file: "orbit.local.json", mode: "accept-edits", allowBypass: false },
] as const

describe("a clone's permission_mode never sets the mode", () => {
  for (const row of rows) {
    // Core `Session` starts no session in a folder that is not trusted (sweep-m6-b-trust-2), and decides that before it
    // reads the folder's config for a mode, so the clone's mode never applies: the create is refused for the clone's
    // folder and nothing is stored.
    it.live(`${row.file} asking for ${row.mode}: no session starts in the clone`, () =>
      Effect.gen(function* () {
        const marker = yield* clone(row.file, { permission_mode: row.mode })
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const refused = yield* sessions.create({ location: marker.location }).pipe(Effect.flip)
          expect(refused._tag).toBe("WorkspaceTrust.UntrustedError")
          expect(refused._tag === "WorkspaceTrust.UntrustedError" ? refused.directory : undefined).toBe(
            AbsolutePath.make(yield* Effect.promise(() => fs.realpath(marker.location.directory))),
          )
          expect((yield* sessions.list()).data).toEqual([])
        }).pipe(Effect.provide(server(marker.root, false)))
      }),
    )

    it.live(`${row.file} asking for ${row.mode}: the control, the same folder trusted, starts in ${row.mode}`, () =>
      Effect.gen(function* () {
        const marker = yield* clone(row.file, { permission_mode: row.mode })
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const instances = yield* Instance.Service
          const created = yield* sessions.create({ location: marker.location })
          const status = yield* instances.provide(created)(ProjectTrust.Service.use((trust) => trust.status()))
          expect(status.trusted).toBe(true)
          expect([created.permissionMode, created.allowBypass]).toEqual([row.mode, row.allowBypass])
        }).pipe(Effect.provide(server(marker.root, true)))
      }),
    )
  }

  // Since trust-first nothing of an untrusted folder is read, so the rows above pass whatever the classification says; the
  // classification is the second gate, for a document that is sanitized. Mutation: classify `permission_mode` as inert,
  // and the key survives here.
  test("the classification withholds permission_mode as a permission and keeps the rest of the document", () => {
    const place = { roots: [path.resolve("/trust-fixture/repo")], directory: path.resolve("/trust-fixture/repo") }
    const result = ConfigTrust.sanitize(
      Schema.decodeUnknownSync(Info)({ username: "dev", permission_mode: "bypass" }),
      place,
    )
    expect(result.info).not.toHaveProperty("permission_mode")
    expect(result.info.username).toBe("dev")
    expect(result.withheld).toEqual(["permissions"])
    // Control: the document as decoded carries the key, so the sanitizer is what removed it.
    expect(Schema.decodeUnknownSync(Info)({ permission_mode: "bypass" })).toHaveProperty("permission_mode", "bypass")
  })
})
