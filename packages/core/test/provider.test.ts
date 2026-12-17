import { describe, expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect } from "effect"
import { Provider } from "@orbit/core/provider"
import { plain } from "@orbit/util/plain"
import { tmpdir } from "./fixture/tmpdir"

describe("Provider", () => {
  test("loads bundled native provider entrypoints", async () => {
    const packages = [
      "@orbit/ai/providers/baseten",
      "@orbit/ai/providers/cerebras",
      "@orbit/ai/providers/cloudflare-ai-gateway",
      "@orbit/ai/providers/cloudflare-workers-ai",
      "@orbit/ai/providers/deepinfra",
      "@orbit/ai/providers/deepseek",
      "@orbit/ai/providers/fireworks",
      "@orbit/ai/providers/google-vertex",
      "@orbit/ai/providers/google-vertex/gemini",
      "@orbit/ai/providers/google-vertex/chat",
      "@orbit/ai/providers/google-vertex/responses",
      "@orbit/ai/providers/google-vertex/messages",
      "@orbit/ai/providers/groq",
      "@orbit/ai/providers/mistral",
      "@orbit/ai/providers/togetherai",
    ]

    for (const specifier of packages) {
      const loaded = await Effect.runPromise(Provider.loadPackage(specifier))
      expect(loaded.model).toBeFunction()
    }
  })

  // provider-compiled.test.ts covers the same specifiers inside a compiled binary, where a name is never looked up.
  test("loads a package from a file: URL and reports a name that is neither built in nor installed", async () => {
    await using directory = await tmpdir()
    const file = path.join(directory.path, "provider.mjs")
    await Bun.write(file, "export const model = () => ({})\n")

    const loaded = await Effect.runPromise(Provider.loadPackage(pathToFileURL(file).href))
    expect(loaded.model).toBeFunction()

    const missing = await Effect.runPromise(
      Provider.loadPackage("orbit-provider-that-is-not-installed").pipe(Effect.flip),
    )
    expect(String(missing.cause)).toBe("Error: Provider package orbit-provider-that-is-not-installed is not installed")
  })

  test("loads a package given as a plain absolute file path, and refuses a relative one", async () => {
    await using directory = await tmpdir()
    const file = path.join(directory.path, "provider-absolute.mjs")
    await Bun.write(file, "export const model = () => ({})\n")

    expect((await Effect.runPromise(Provider.loadPackage(file))).model).toBeFunction()
    // The file: URL of the same file is the same package.
    expect(await Effect.runPromise(Provider.loadPackage(file))).toBe(
      await Effect.runPromise(Provider.loadPackage(pathToFileURL(file).href)),
    )

    for (const relative of [
      "./provider-absolute.mjs",
      `.${path.sep}provider-absolute.mjs`,
      "../provider-absolute.mjs",
    ]) {
      const refused = await Effect.runPromise(Provider.loadPackage(relative).pipe(Effect.flip))
      expect(refused._tag).toBe("Provider.LoadError")
    }
  })

  // Class 4 (FU-M4-214). On Windows `\pkg\x.js` and `/pkg/x.js` are rooted but name no drive, so what they load depends
  // on the drive of the working folder. The rows put a provider that writes a marker where that drive's root would put
  // it, by working in the folder of the file. Only the error is asserted, not the import, because the dev runtime imports
  // an absolute path itself; the marker shows that nothing of the file ran. The drive form of the same folder is the
  // control.
  test.skipIf(process.platform !== "win32")("a rooted provider path with no drive is refused on Windows", async () => {
    await using directory = await tmpdir()
    const marker = path.join(directory.path, "ran.txt")
    const source = (name: string) =>
      `import fs from "node:fs"\nfs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}\n`)})\nexport const model = () => ({})\n`
    await Bun.write(path.join(directory.path, "rooted-back.mjs"), source("rooted-back"))
    await Bun.write(path.join(directory.path, "rooted-forward.mjs"), source("rooted-forward"))
    await Bun.write(path.join(directory.path, "control.mjs"), source("control"))
    const rooted = directory.path.slice(path.parse(directory.path).root.length - 1)
    const before = process.cwd()
    process.chdir(directory.path)
    try {
      for (const specifier of [
        path.join(rooted, "rooted-back.mjs"),
        path.join(rooted, "rooted-forward.mjs").replaceAll("\\", "/"),
      ]) {
        const refused = await Effect.runPromise(Provider.loadPackage(specifier).pipe(Effect.flip))
        expect({ specifier, tag: refused._tag, package: refused.package }).toEqual({
          specifier,
          tag: "Provider.LoadError",
          package: specifier,
        })
        expect(String(refused.cause)).toContain(specifier)
      }
      expect(await Bun.file(marker).exists()).toBe(false)

      // The error names the specifier as `plain` writes it, so an escape sequence or a right-to-left override in the
      // config's text cannot act on the terminal that shows the error (class 9).
      const hostile = "\\pkg\x1b[2J\u202ex.mjs"
      const escaped = await Effect.runPromise(Provider.loadPackage(hostile).pipe(Effect.flip))
      expect({ tag: escaped._tag, controls: /[\x1b\u202e]/.test(String(escaped.cause)) }).toEqual({
        tag: "Provider.LoadError",
        controls: false,
      })
      expect(String(escaped.cause)).toContain(plain(hostile))

      expect(
        (await Effect.runPromise(Provider.loadPackage(path.join(directory.path, "control.mjs")))).model,
      ).toBeFunction()
      expect(await Bun.file(marker).text()).toBe("control\n")

      // A path that starts with two slashes is not rooted on the current drive: a device path naming the drive loads.
      await Bun.write(path.join(directory.path, "device.mjs"), source("device"))
      expect(
        (await Effect.runPromise(Provider.loadPackage(`\\\\?\\${path.join(directory.path, "device.mjs")}`))).model,
      ).toBeFunction()
      expect(await Bun.file(marker).text()).toBe("control\ndevice\n")
    } finally {
      process.chdir(before)
    }
  })

  test("passes flat settings to native packages without Core settings", () => {
    expect(
      Provider.nativeSettings({
        apiKey: "secret",
        reasoningEffort: "high",
        chunkTimeout: 1000,
        compaction: { type: "native" },
        transport: "websocket",
      }),
    ).toEqual({
      apiKey: "secret",
      reasoningEffort: "high",
    })
  })

  test("inherits shared and loose settings without provider-only policies", () => {
    expect(
      Provider.modelSettings({
        timeout: 60_000,
        chunkTimeout: 30_000,
        transport: "websocket",
        compaction: { type: "native" },
        reasoningEffort: "high",
      }),
    ).toEqual({
      compaction: { type: "native" },
      reasoningEffort: "high",
    })
  })

  describe("timeouts", () => {
    test("leaves timeout and chunkTimeout unset so a route default can apply, and defaults headerTimeout", () => {
      const resolved = Provider.timeouts({})

      expect(resolved.timeout).toBeUndefined()
      expect(resolved.chunkTimeout).toBeUndefined()
      expect(resolved.headerTimeout).toBe(300_000)
    })

    test("returns configured values, including false to disable a limit", () => {
      expect(Provider.timeouts({ timeout: 1_000, headerTimeout: 2_000, chunkTimeout: 3_000 })).toEqual({
        timeout: 1_000,
        headerTimeout: 2_000,
        chunkTimeout: 3_000,
      })
      expect(Provider.timeouts({ timeout: false, headerTimeout: false, chunkTimeout: false })).toEqual({
        timeout: false,
        headerTimeout: false,
        chunkTimeout: false,
      })
    })

    test("drops invalid values instead of replacing them with a default chunk limit", () => {
      for (const invalid of [0, -5, "soon", null, {}, Number.NaN]) {
        const resolved = Provider.timeouts({ timeout: invalid, headerTimeout: invalid, chunkTimeout: invalid })

        expect(resolved.timeout).toBeUndefined()
        expect(resolved.chunkTimeout).toBeUndefined()
        expect(resolved.headerTimeout).toBe(300_000)
      }
    })
  })
})
