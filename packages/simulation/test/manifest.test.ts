import { describe, expect, test } from "bun:test"
import { ConfigProvider, Effect, FileSystem, Layer } from "effect"
import os from "node:os"
import path from "node:path"
import { DriveManifest } from "../src/manifest"
import { ignoredXdg } from "../../util/test/fixture/xdg-spellings"

test("loads and validates a Drive manifest through Effect services", async () => {
  const manifest = await Effect.runPromise(
    DriveManifest.resolve().pipe(
      Effect.provide(
        Layer.merge(
          FileSystem.layerNoop({
            readFileString: () =>
              Effect.succeed(
                JSON.stringify({
                  endpoints: {
                    ui: "ws://127.0.0.1:41000",
                    backend: "ws://127.0.0.1:41050",
                  },
                  viewport: { cols: 120, rows: 50 },
                  recording: { timeline: "/tmp/drive/timeline.jsonl" },
                }),
              ),
          }),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ORBIT_DRIVE: "test-instance",
              DRIVE_REGISTRY_DIR: "/tmp/drive",
            }),
          ),
        ),
      ),
    ),
  )

  expect(manifest).toEqual({
    endpoints: {
      ui: "ws://127.0.0.1:41000",
      backend: "ws://127.0.0.1:41050",
    },
    viewport: { cols: 120, rows: 50 },
    recording: { timeline: "/tmp/drive/timeline.jsonl" },
  })
})

// Class 3: the registry is under XDG_STATE_HOME only when it is fully absolute. A relative one is ignored, as the XDG
// Base Directory spec says and Orbit's own state folder does, so it is the same file whichever folder Drive started in.
const home = path.join(os.homedir(), ".local", "state")
const absolute = path.join(os.tmpdir(), "orbit-xdg-state")
describe("the Drive registry ignores an XDG_STATE_HOME that is not fully absolute", () => {
  test.each([...[...ignoredXdg(), ""].map((spelling) => [spelling, home]), [absolute, absolute]])(
    "XDG_STATE_HOME %p puts it under %p",
    async (spelling, state) => {
      const read: string[] = []
      await Effect.runPromise(
        DriveManifest.resolve().pipe(
          Effect.flip,
          Effect.provide(
            Layer.merge(
              FileSystem.layerNoop({
                readFileString: (file) => {
                  read.push(file)
                  return Effect.succeed("{}")
                },
              }),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ ORBIT_DRIVE: "test-instance", XDG_STATE_HOME: spelling }),
              ),
            ),
          ),
        ),
      )
      expect(read).toEqual([path.join(state, "orbit-drive", "instances", "test-instance.json")])
    },
  )
})

test("reports schema-invalid manifests as typed decode failures", async () => {
  const error = await Effect.runPromise(
    DriveManifest.resolve().pipe(
      Effect.flip,
      Effect.provide(
        Layer.merge(
          FileSystem.layerNoop({
            readFileString: () =>
              Effect.succeed(
                JSON.stringify({
                  endpoints: {
                    ui: "https://example.com",
                    backend: "ws://127.0.0.1:41050",
                  },
                }),
              ),
          }),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ORBIT_DRIVE: "test-instance",
              DRIVE_REGISTRY_DIR: "/tmp/drive",
            }),
          ),
        ),
      ),
    ),
  )

  expect(error).toBeInstanceOf(DriveManifest.ResolveError)
  expect(error.reason).toBe("decode")
})
