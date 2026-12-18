import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { Duration, Effect, Layer, LayerMap, Logger } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Bus } from "@orbit/core/bus"
import { ConfigVariable } from "@orbit/core/config/variable"
import { Database } from "@orbit/core/database/database"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Location } from "@orbit/core/location"
import { Plugin } from "@orbit/core/plugin"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { Provider } from "@orbit/core/provider"
import { Reference } from "@orbit/core/reference"
import { RepositoryCache } from "@orbit/core/repository-cache"
import { AbsolutePath } from "@orbit/core/schema"
import { Skill } from "@orbit/core/skill"
import { FSUtil } from "@orbit/util/fs-util"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { plain } from "@orbit/util/plain"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// Class 4 (the FU-M4-214 class). On Windows `\x` and `/x` count as absolute but name no drive, so the file or folder a
// config names that way depends on the drive of the working folder. Every config path that loads, reads or lists
// something is held to one rule, `ConfigVariable.driveless`: a provider package, a plugin, a skill folder, a reference
// and a `{file:}` value. Each row plants what the path names on the drive the test then works from, so that the rooted
// spelling, read against the working folder's drive, would find it, and asserts that nothing of it is loaded and that the
// refusal names the path. The drive spelling of the same place is the control, and so is the device spelling (`\\?\C:\x`)
// where the surface accepts one. Mutation: each surface's `ConfigVariable.driveless` check removed (it goes back to
// `path.isAbsolute`) loads the rooted rows, and the marker or the listing shows it.

describe("ConfigVariable.driveless", () => {
  const rows = [
    ["\\pkg\\x.js", true, false],
    ["/pkg/x.js", true, false],
    ["C:\\pkg\\x.js", false, false],
    ["C:/pkg/x.js", false, false],
    ["\\\\host\\share\\x.js", false, false],
    ["//host/share/x.js", false, false],
    ["\\\\?\\C:\\pkg\\x.js", false, false],
    ["./x.js", false, false],
    ["x.js", false, false],
    ["", false, false],
  ] as const
  test.each(rows)("%j is driveless on win32: %p, elsewhere: %p", (value, win32, posix) => {
    expect(ConfigVariable.driveless(value, "win32")).toBe(win32)
    expect(ConfigVariable.driveless(value, "linux")).toBe(posix)
    expect(ConfigVariable.driveless(value, "darwin")).toBe(posix)
  })
})

// A row that reads a reference as git clones nothing: the clone fails, and the reference is listed all the same.
const cache = RepositoryCache.node.replace(
  Layer.succeed(RepositoryCache.Service, { ensure: () => Effect.die("no clone in this test") }),
)

// The locations the plugin rows boot: the real config, plugin, skill and reference plugins, with a test watcher.
const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const watcher = yield* Watcher.Test
    const map = yield* LayerMap.make((ref: Location.Ref) => Instance.layer(ref, { replacements: bindings }), {
      idleTimeToLive: Duration.infinity,
    })
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      cache,
      Watcher.node.replace(Layer.succeed(Watcher.Service, watcher)),
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
).pipe(Layer.provide(Watcher.testLayer))

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node, FSUtil.node]),
    [Global.node.replace(tempGlobalLayer), offlineModels, cache, LocationServiceMap.node.replace(instances)],
  ).pipe(Layer.provideMerge(Watcher.testLayer)),
)

// Off Windows a rooted path is a full path, and a `{file:}` value names it as before.
;(process.platform === "win32" ? it.live.skip : it.live)(
  "a {file:} value with a rooted path reads it off Windows",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const file = path.join(directory.path, "value.txt")
      yield* Effect.promise(() => Bun.write(file, "read"))
      const text = yield* ConfigVariable.substitute({
        type: "path",
        path: path.join(directory.path, "orbit.json"),
        text: `{"shell":"{file:${file}}"}`,
      })
      expect(text).toBe(`{"shell":"read"}`)
    }),
)

describe.skipIf(process.platform !== "win32")("a rooted config path with no drive is refused on Windows", () => {
  // The spellings of one place: rooted with a backslash and with a slash (refused), and with its drive or as a device
  // path (controls).
  const spellings = (place: string) => {
    const rooted = place.slice(path.parse(place).root.length - 1)
    return {
      back: rooted,
      forward: rooted.replaceAll("\\", "/"),
      drive: place,
      device: `\\\\?\\${place}`,
    }
  }
  type Spelling = keyof ReturnType<typeof spellings>

  // Works from the folder, so that a rooted path is read against the drive it is on. Restores the working folder after.
  const within = <A, E, R>(directory: string, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const before = process.cwd()
        process.chdir(directory)
        return before
      }),
      () => body,
      (before) => Effect.sync(() => process.chdir(before)),
    )

  const marked = (marker: string, name: string) =>
    `import fs from "node:fs"\nfs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}\n`)})\n`

  const ran = (marker: string) =>
    Effect.promise(async () =>
      (await Bun.file(marker).exists()) ? (await Bun.file(marker).text()).split("\n").filter(Boolean).toSorted() : [],
    )

  it.live("provider package: the rooted spellings fail with a LoadError naming the path and import nothing", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const marker = path.join(directory.path, "ran.txt")
      const specs = Object.fromEntries(
        yield* Effect.forEach(["back", "forward", "drive", "device"] as const, (spelling) =>
          Effect.promise(async () => {
            const file = path.join(directory.path, `provider-${spelling}.mjs`)
            await Bun.write(file, `${marked(marker, spelling)}export const model = () => ({})\n`)
            return [spelling, spellings(file)[spelling]] as const
          }),
        ),
      ) as Record<Spelling, string>
      const outcomes = yield* within(
        directory.path,
        Effect.forEach(Object.entries(specs), ([spelling, spec]) =>
          Provider.loadPackage(spec).pipe(
            Effect.match({
              onFailure: (error) => [spelling, { refused: String(error.cause).includes(plain(spec)) }] as const,
              onSuccess: (loaded) => [spelling, { loaded: typeof loaded.model }] as const,
            }),
          ),
        ),
      )
      expect(Object.fromEntries(outcomes)).toEqual({
        back: { refused: true },
        forward: { refused: true },
        drive: { loaded: "function" },
        device: { loaded: "function" },
      })
      expect(yield* ran(marker)).toEqual(["device", "drive"])
    }),
  )

  it.live("{file:} value: the rooted spellings fail the config naming the path and read nothing", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const file = path.join(directory.path, "value.txt")
      yield* Effect.promise(() => Bun.write(file, "read"))
      const config = path.join(directory.path, "orbit.json")
      const outcomes = yield* within(
        directory.path,
        Effect.forEach(Object.entries(spellings(file)), ([spelling, spec]) =>
          ConfigVariable.substitute({ type: "path", path: config, text: `{"shell":"{file:${spec}}"}` }).pipe(
            Effect.match({
              onFailure: (error) => [spelling, { refused: error.data.path === config, message: error.data.message }],
              onSuccess: (text) => [spelling, { text }],
            }),
          ),
        ),
      )
      expect(Object.fromEntries(outcomes)).toEqual({
        back: {
          refused: true,
          message: `bad file reference: ${plain(`{file:${spellings(file).back}}`)} names no drive; write its path with the drive letter`,
        },
        forward: {
          refused: true,
          message: `bad file reference: ${plain(`{file:${spellings(file).forward}}`)} names no drive; write its path with the drive letter`,
        },
        drive: { text: `{"shell":"read"}` },
        device: { text: `{"shell":"read"}` },
      })
    }),
  )

  // Class 9: a config's text is the clone's, so the refusal names the value through `plain`, and an escape sequence in it
  // never reaches the terminal. Mutation: the token written into the message as it is.
  it.live("{file:} value: a rooted value that holds a control character is named through plain", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const config = path.join(directory.path, "orbit.json")
      const token = "{file:\\value\u001b]0;owned\u0007.txt}"
      const error = yield* ConfigVariable.substitute({ type: "path", path: config, text: `{"shell":"${token}"}` }).pipe(
        Effect.flip,
      )
      expect(error.data.message).toBe(
        `bad file reference: ${plain(token)} names no drive; write its path with the drive letter`,
      )
      expect(error.data.message).not.toContain("\u001b")
    }),
  )

  // One location whose config names a plugin, a skill folder and a reference in each spelling. A plugin writes a marker
  // when it is imported and a skill folder holds one skill, so what loaded shows in the marker and the listings. A refused
  // plugin is reported as failed with its path, and a refused skill folder or reference is left out with a warning that
  // names it.
  it.live(
    "plugin, skill folder and reference: the rooted spellings load nothing and are reported by path",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const project = path.join(directory.path, "project")
        const marker = path.join(directory.path, "ran.txt")
        const all = ["back", "forward", "drive", "device"] as const
        // A rooted plugin path that holds an escape sequence, which the failure names through `plain` (class 9).
        const hostile = "\\plugins\\hostile\u001b]0;owned\u0007"
        const places = yield* Effect.forEach(all, (spelling) =>
          Effect.promise(async () => {
            const plugin = path.join(directory.path, "plugins", spelling)
            await Bun.write(
              path.join(plugin, "index.ts"),
              `${marked(marker, `plugin ${spelling}`)}export default { id: "plugin-${spelling}", async setup() {} }\n`,
            )
            const skills = path.join(directory.path, "skills", spelling)
            await Bun.write(
              path.join(skills, `skill-${spelling}`, "SKILL.md"),
              `---\nname: skill-${spelling}\ndescription: Planted\n---\n# skill-${spelling}\n`,
            )
            const reference = path.join(directory.path, "references", spelling)
            await fs.mkdir(reference, { recursive: true })
            return {
              spelling,
              plugin: spellings(plugin)[spelling],
              skills: spellings(skills)[spelling],
              reference: spellings(reference)[spelling],
            }
          }),
        )
        // The string form of `\x`, in a folder of its own so that only it can bring its warning. A string without a
        // drive letter, `.`, `/` or `~` in front reads as a git repository, so this one was dropped with no warning.
        const stringBack = spellings(path.join(directory.path, "references", "string-back")).back
        yield* Effect.promise(() =>
          fs.mkdir(path.join(directory.path, "references", "string-back"), { recursive: true }),
        )
        yield* Effect.promise(() =>
          Bun.write(
            path.join(project, ".orbit", "orbit.json"),
            JSON.stringify({
              // The plugin source scan and the skill scan read no device path, so only references have a device control.
              plugins: [...places.filter((place) => place.spelling !== "device").map((place) => place.plugin), hostile],
              skills: places.filter((place) => place.spelling !== "device").map((place) => place.skills),
              // The object form of each spelling, and the string forms of `/x` and `\x`. The string form of a drive
              // path is pinned in the row below.
              references: Object.fromEntries([
                ...places.map((place) => [`ref-${place.spelling}`, { path: place.reference }]),
                ["ref-string", places.find((place) => place.spelling === "forward")!.reference],
                ["ref-string-back", stringBack],
              ]),
            }),
          ),
        )
        const warnings: string[] = []
        const locations = yield* LocationServiceMap.Service
        const state = yield* within(
          directory.path,
          Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.awaitActivation
            const inventory = yield* plugins.list()
            const skills = yield* Skill.Service
            const references = yield* Reference.Service
            return {
              inventory,
              skills: (yield* skills.list()).map((skill) => String(skill.id)).filter((id) => id.startsWith("skill-")),
              references: (yield* references.list()).map((item) => item.name).toSorted(),
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(project) }))),
            Effect.provide(
              Logger.layer([
                Logger.make((entry) => {
                  const text = JSON.stringify([entry.message])
                  if (text.includes("names no drive")) warnings.push(text)
                }),
              ]),
            ),
          ),
        )

        expect(yield* ran(marker)).toEqual(["plugin drive"])
        const failed = state.inventory.flatMap((item) =>
          item.state.status === "failed" ? [{ source: item.source, error: item.state.error }] : [],
        )
        expect(failed.filter((item) => item.error.includes("hostile"))).toEqual([
          {
            source: { type: "local" as const, path: hostile },
            error: `Plugin path ${plain(hostile)} names no drive; write it with the drive letter`,
          },
        ])
        expect(failed.some((item) => item.error.includes("\u001b"))).toBe(false)
        expect(
          failed.filter((item) => !item.error.includes("hostile")).toSorted((a, b) => a.error.localeCompare(b.error)),
        ).toEqual(
          places
            .filter((place) => place.spelling === "back" || place.spelling === "forward")
            .map((place) => ({
              source: { type: "local" as const, path: place.plugin },
              error: `Plugin path ${plain(place.plugin)} names no drive; write it with the drive letter`,
            }))
            .toSorted((a, b) => a.error.localeCompare(b.error)),
        )
        expect(
          state.inventory.flatMap((item) =>
            item.state.status === "active" && item.id?.startsWith("plugin-") ? [String(item.id)] : [],
          ),
        ).toEqual(["plugin-drive"])
        expect(state.skills).toEqual(["skill-drive"])
        expect(state.references).toEqual(["ref-device", "ref-drive"])
        for (const place of places.filter((place) => place.spelling === "back" || place.spelling === "forward")) {
          expect(warnings.some((line) => line.includes(JSON.stringify(place.skills).slice(1, -1)))).toBe(true)
          expect(warnings.some((line) => line.includes(JSON.stringify(place.reference).slice(1, -1)))).toBe(true)
        }
        expect(warnings.some((line) => line.includes(JSON.stringify(stringBack).slice(1, -1)))).toBe(true)
      }),
    { timeout: CORE_STALL_LIMIT },
  )
})

// Class 4, the coordinator's decision of 18 Dec. On Windows a string reference that starts with a drive letter is a local
// path, as git reads it, and loads like the object form `{ path }`. A drive with no root after it (`C:docs`) is read
// against the config's folder, or that drive's own working folder when the config is on another drive, so it is left out
// with the warning a rooted path with no drive gets, in the string and the object form. Off Windows the same strings are
// read as before: `c:/docs` and `C:docs` as git repositories, `C:\docs` as nothing, and the object forms as paths in the
// config's folder. Mutations: the drive-letter clause dropped from `local()` reads the Windows
// strings as git (`ref-back` left out, `ref-forward` and `ref-relative` git); the drive-relative check dropped loads
// `ref-relative` and `ref-relative-object`.
it.live(
  "a string reference with a drive letter is local on Windows, and one relative to its drive is left out",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const project = path.join(directory.path, "project")
      const docs = path.join(directory.path, "docs")
      yield* Effect.promise(() => fs.mkdir(docs, { recursive: true }))
      const windows = process.platform === "win32"
      const strings = windows
        ? {
            back: docs,
            forward: `${docs[0].toLowerCase()}${docs.slice(1).replaceAll("\\", "/")}`,
            relative: `${docs.slice(0, 2)}docs`,
          }
        : { back: "C:\\docs", forward: "c:/docs", relative: "C:docs" }
      yield* Effect.promise(() =>
        Bun.write(
          path.join(project, ".orbit", "orbit.json"),
          JSON.stringify({
            references: {
              "ref-back": strings.back,
              "ref-forward": strings.forward,
              "ref-relative": strings.relative,
              "ref-object": { path: strings.back },
              "ref-relative-object": { path: strings.relative },
            },
          }),
        ),
      )
      const warnings: string[] = []
      const locations = yield* LocationServiceMap.Service
      const listed = yield* Effect.gen(function* () {
        const plugins = yield* Plugin.Service
        yield* plugins.awaitActivation
        const references = yield* Reference.Service
        return (yield* references.list())
          .map((item) =>
            item.source.type === "local"
              ? { name: item.name, local: String(item.path) }
              : { name: item.name, git: item.source.repository },
          )
          .toSorted((a, b) => a.name.localeCompare(b.name))
      }).pipe(
        Effect.scoped,
        Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(project) }))),
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              const text = JSON.stringify(entry.message)
              if (text.includes("reference not added")) warnings.push(text)
            }),
          ]),
        ),
      )

      if (windows) {
        expect(listed).toEqual([
          { name: "ref-back", local: docs },
          { name: "ref-forward", local: strings.forward },
          { name: "ref-object", local: docs },
        ])
        expect(warnings.length).toBeGreaterThan(0)
        expect(new Set(warnings)).toEqual(
          new Set([
            JSON.stringify([
              "reference not added: its path names no drive, or no root after its drive; write it in full with the drive letter, as C:\\docs",
              { path: strings.relative },
            ]),
          ]),
        )
        return
      }
      expect(listed).toEqual([
        { name: "ref-forward", git: "c:/docs" },
        { name: "ref-object", local: path.join(project, ".orbit", "C:\\docs") },
        { name: "ref-relative", git: "C:docs" },
        { name: "ref-relative-object", local: path.join(project, ".orbit", "C:docs") },
      ])
      expect(warnings).toEqual([])
    }),
  { timeout: CORE_STALL_LIMIT },
)
