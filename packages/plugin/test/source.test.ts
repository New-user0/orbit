import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import {
  folders,
  packageFolders,
  RECHECK_LIMIT,
  recheck,
  register,
  rescues,
  starts,
  unregister,
} from "../src/fresh-resolve.bun"
import { installLater } from "./fixture/install-later"
import { Host } from "../src/host"
import { createPluginSources } from "../src/source"
import { type PackageGraph, prepareSource } from "../src/source.bun"

function unexpectedWarning(message: string) {
  throw new Error(message)
}

// The plugin sources of a loader. They register the folder of each plugin they read with the fresh resolver
// (FU-M5-024), and give it up when no read asks for it between two prunes or when they are disposed; a folder two sources
// read stays registered until both have given it up. The registry is process-wide, so each row looks only at its own
// folders.
async function plugins(...names: string[]) {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "orbit-source-registry-")))
  const entries = await Promise.all(
    names.map(async (name) => {
      await mkdir(path.join(root, name))
      await writeFile(path.join(root, name, "index.ts"), `export default ${JSON.stringify(name)}`)
      return pathToFileURL(path.join(root, name, "index.ts")).href
    }),
  )
  return {
    root,
    entries,
    registered: () =>
      folders()
        .filter((folder) => folder === root || folder.startsWith(root + path.sep))
        .map((folder) => path.basename(folder)),
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  }
}

test.each(installLater)("$name", async (row) => {
  await using where = await plugins("plugin")
  const folder = path.join(where.root, "plugin")
  const sources = createPluginSources(async () => {}, unexpectedWarning)
  using _sources = { [Symbol.dispose]: sources.dispose }
  const entry = pathToFileURL(await row.setup(folder)).href
  const read = async () => (await sources.read(entry)).module
  expect(await read()).toMatchObject({ default: { id: "fallback" } })
  for (const step of row.steps) {
    await step.write(folder)
    expect(await read()).toMatchObject({ default: { id: step.expected } })
  }
})

describe("the plugin sources register the folders they read", () => {
  test("until the last of two sources that read a folder is disposed", async () => {
    await using where = await plugins("a")
    const first = createPluginSources(async () => {}, unexpectedWarning)
    const second = createPluginSources(async () => {}, unexpectedWarning)
    await first.read(where.entries[0]!)
    await second.read(where.entries[0]!)
    expect(where.registered()).toEqual(["a"])
    first.dispose()
    expect(where.registered()).toEqual(["a"])
    second.dispose()
    expect(where.registered()).toEqual([])
  })

  // A dispose forgets what it gave up, so the next read registers the folder again and the next dispose gives it up.
  test("again by a read after a dispose", async () => {
    await using where = await plugins("a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    await sources.read(where.entries[0]!)
    sources.dispose()
    expect(where.registered()).toEqual([])
    await sources.read(where.entries[0]!)
    expect(where.registered()).toEqual(["a"])
    sources.dispose()
    expect(where.registered()).toEqual([])
  })

  test("until a prune finds that no read asked for the folder since the last prune", async () => {
    await using where = await plugins("a", "b")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    await sources.read(where.entries[0]!)
    await sources.read(where.entries[1]!)
    sources.prune()
    expect(where.registered().sort()).toEqual(["a", "b"])
    await sources.read(where.entries[0]!)
    sources.prune()
    expect(where.registered()).toEqual(["a"])
    // A plugin read again after it was given up is registered again.
    await sources.read(where.entries[1]!)
    expect(where.registered().sort()).toEqual(["a", "b"])
    sources.dispose()
    expect(where.registered()).toEqual([])
  })

  test("by the folder the loader names, or the entry's folder when it names none", async () => {
    await using where = await plugins("a", "b")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    await sources.read(where.entries[0]!)
    await sources.read(where.entries[1]!, where.root)
    expect(where.registered().sort()).toEqual(["a", path.basename(where.root)].sort())
    sources.dispose()
    expect(where.registered()).toEqual([])
  })

  // The folder can be gone by the time the plugin is read (the plugin was removed after its gates passed): nothing is
  // registered, and the read goes on to Bun's own answer. The read that missed it keeps nothing, so a read once the
  // folder is there again registers it.
  test("but not a folder that is not there, until a read finds it there", async () => {
    await using where = await plugins("a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const gone = path.join(where.root, "gone")
    const before = folders()
    expect((await sources.read(where.entries[0]!, gone)).module).toMatchObject({ default: "a" })
    expect(folders()).toEqual(before)
    expect(register(gone)).toBeUndefined()
    expect(folders()).toEqual(before)
    await mkdir(gone)
    await sources.read(where.entries[0]!, gone)
    expect(where.registered()).toEqual(["gone"])
  })
})

// The scan cannot read a script with a syntax error, so it leaves the file to the loader, which reports the error; the
// file is still watched, and the read once it is fixed loads it.
test("a script with a syntax error fails with the loader's error, and loads once it is fixed", async () => {
  await using where = await plugins("a")
  const sources = createPluginSources(async () => {}, unexpectedWarning)
  using _sources = { [Symbol.dispose]: sources.dispose }
  const entry = path.join(where.root, "a", "index.ts")
  await writeFile(entry, "export default {")
  await expect(sources.read(where.entries[0]!)).rejects.toThrow("Expected identifier but found end of file")
  await writeFile(entry, 'export default "fixed"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fixed" })
})

// The scan follows a require call as it follows an import, so a helper the plugin requires is watched and read again.
test("a helper loaded with require reloads when it is edited", async () => {
  await using where = await plugins("a")
  const sources = createPluginSources(async () => {}, unexpectedWarning)
  using _sources = { [Symbol.dispose]: sources.dispose }
  const helper = path.join(where.root, "a", "helper.cjs")
  await writeFile(path.join(where.root, "a", "index.ts"), 'export default require("./helper.cjs")')
  await writeFile(helper, 'module.exports = "before"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "before" })
  await writeFile(helper, 'module.exports = "after"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "after" })
})

// Only script files are scanned for imports: a text file the plugin imports is watched, but what it says is not read as
// imports, so a line in it that looks like an import of a missing package is not watched for.
test("a file that is not a script is watched but not scanned", async () => {
  await using where = await plugins("a")
  const folder = path.join(where.root, "a")
  const watched: string[] = []
  const sources = createPluginSources(
    async (file) => {
      watched.push(file)
    },
    () => {},
  )
  using _sources = { [Symbol.dispose]: sources.dispose }
  await writeFile(path.join(folder, "package.json"), '{"type":"module"}')
  await writeFile(path.join(folder, "note.txt"), 'import "absent"')
  await writeFile(path.join(folder, "index.ts"), 'export { default } from "./note.txt" with { type: "text" }')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: 'import "absent"' })
  expect(watched.sort()).toEqual([path.join(folder, "index.ts"), path.join(folder, "note.txt")].sort())
})

// A package added to the node_modules of a plugin whose first read missed it is present on the next read: it is not
// watched as a missing package.
test("a package found again is not watched as missing", async () => {
  await using where = await plugins("a")
  const folder = path.join(where.root, "a")
  const watched: string[] = []
  const sources = createPluginSources(
    async (file) => {
      watched.push(file)
    },
    () => {},
  )
  using _sources = { [Symbol.dispose]: sources.dispose }
  await writeFile(path.join(folder, "package.json"), '{"type":"module"}')
  await mkdir(path.join(folder, "node_modules", "other"), { recursive: true })
  await writeFile(path.join(folder, "node_modules", "other", "index.js"), "export {}")
  await writeFile(path.join(folder, "index.ts"), 'export { default } from "dep"')
  const dependency = path.join(folder, "node_modules", "dep")
  await expect(sources.read(where.entries[0]!)).rejects.toThrow("dep")
  expect(watched).toContain(dependency)

  await mkdir(dependency)
  await writeFile(path.join(dependency, "package.json"), '{"type":"module","main":"main.js"}')
  await writeFile(path.join(dependency, "main.js"), 'export default "installed"')
  watched.length = 0
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "installed" })
  expect(watched).toEqual([path.join(folder, "index.ts")])
})

describe("the scan of a plugin's graph", () => {
  const manifest = '{"type":"module","main":"index.js"}'
  const layout = async (folder: string, files: Record<string, string>) => {
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(folder, file)), { recursive: true })
      await writeFile(path.join(folder, file), text)
    }
  }
  const link = (target: string, at: string) => symlink(target, at, process.platform === "win32" ? "junction" : "dir")
  // Reads the plugin twice, with the entry changed between the reads, and returns what each read loaded.
  const twice = async (sources: ReturnType<typeof createPluginSources>, entry: string, source: string) => {
    const loaded = []
    for (const generation of [1, 2]) {
      await writeFile(fileURLToPath(entry), `${source}\nexport const generation = ${generation}`)
      loaded.push((await sources.read(entry)).module as { value: unknown; generation: number })
    }
    return loaded
  }

  const fallback = (specifier: string) =>
    `export default await import(${JSON.stringify(specifier)}).then((m) => m.default, () => "fallback")`
  const install = {
    "node_modules/dep/package.json": manifest,
    "node_modules/dep/index.js": 'export default "installed"',
  }

  test("C1 a read without misses and an empty batch start nothing", async () => {
    await using where = await plugins("a")
    const before = starts()
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "a" })
    expect(await recheck([], { warn: () => {} })).toEqual([])
    expect(starts()).toBe(before)
  })

  test("C2 an own edit keeps an optional require's package and skips unchanged misses", async () => {
    await using where = await plugins("a")
    const entry = where.entries[0]!
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(path.dirname(fileURLToPath(entry)), {
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'try { require("supports-color") } catch {} export default {}',
      "index.ts": 'export { default } from "lib"',
    })
    const before = starts()
    const first = (await sources.read(entry)).module as { default: object }
    expect(starts()).toBe(before + 1)
    await Bun.write(fileURLToPath(entry), 'export { default } from "lib"; export const edited = true')
    const second = (await sources.read(entry)).module as { default: object; edited: boolean }
    expect(second.edited).toBe(true)
    expect(second.default).toBe(first.default)
    expect(starts()).toBe(before + 1)
  })

  test.each([
    { name: "own file", folder: "" },
    { name: "package", folder: "node_modules/lib" },
  ])("an entry installed on child exit loads on the next read ($name)", async (row) => {
    await using where = await plugins("plugin")
    const folder = path.join(where.root, "plugin")
    const installed = path.join(folder, "node_modules/opt/main.js")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": manifest,
      "index.ts": row.folder ? 'export { default } from "lib"' : fallback("opt"),
      "node_modules/opt/package.json": '{"type":"module","main":"main.js"}',
      [path.join(row.folder, "finish.ts")]: `import { writeFileSync } from "node:fs"
        process.on("exit", () => writeFileSync(${JSON.stringify(installed)}, 'export default "installed"'))`,
    })
    if (row.folder) {
      await layout(path.join(folder, row.folder), { "package.json": manifest, "index.js": fallback("opt") })
    }
    const read = async () => ((await sources.read(where.entries[0]!)).module as { default: string }).default
    const first = await Effect.runPromise(withEnv({ BUN_OPTIONS: "--preload=./finish.ts" }, () => Effect.promise(read)))
    expect(first).toBe("fallback")
    expect(await Bun.file(installed).exists()).toBe(true)
    expect(await read()).toBe("installed")
  })

  test("an own importer with its own manifest skips the install target above the plugin", async () => {
    await using where = await plugins("plugin")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(where.root, {
      "package.json": manifest,
      "plugin/index.ts": 'export { default } from "./src/index.ts"',
      "plugin/src/package.json": manifest,
      "plugin/src/index.ts": fallback("opt"),
      "plugin/src/node_modules/other/index.js": "export {}",
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: "fallback" })
    expect(watched).toContain(path.join(where.root, "plugin/src/node_modules/opt"))
    expect(watched).not.toContain(path.join(where.root, "node_modules/opt"))
    await layout(where.root, {
      "plugin/src/node_modules/opt/package.json": manifest,
      "plugin/src/node_modules/opt/index.js": 'export default "installed"',
    })
    expect(await read()).toMatchObject({ default: "installed" })
  })

  test("an own miss watches only the package subtree until the import disappears", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const entry = where.entries[0]!
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": manifest,
      "index.ts": fallback("dep"),
      "node_modules/dep/package.json": '{"main":"lib/main.js"}',
      "node_modules/dep/lib/util.js": "",
      "node_modules/dep/lib/.git/HEAD": "",
      "node_modules/dep/node_modules/other/index.js": "",
    })
    const read = async () => (await sources.read(entry)).module
    expect(await read()).toMatchObject({ default: "fallback" })
    const before = starts()
    watched.length = 0
    await Bun.write(fileURLToPath(entry), `${fallback("dep")}\nexport const edited = true`)
    expect(await read()).toMatchObject({ default: "fallback", edited: true })
    expect(watched).toEqual([
      fileURLToPath(entry),
      path.join(folder, "node_modules/dep"),
      path.join(folder, "node_modules/dep/lib"),
    ])
    watched.length = 0
    await Bun.write(path.join(folder, "node_modules/dep/lib/main.js"), 'export default "unused"')
    await Bun.write(fileURLToPath(entry), 'export default "removed"')
    expect(await read()).toMatchObject({ default: "removed" })
    expect(watched).toEqual([fileURLToPath(entry)])
    expect(starts()).toBe(before)
  })

  test("an install that introduces a new miss starts another batch in the same read", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, { "index.ts": fallback("lib"), "node_modules/other/index.js": "" })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: "fallback" })
    const before = starts()
    await layout(folder, {
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": fallback("dep").replace("fallback", "partial"),
    })
    expect(await read()).toMatchObject({ default: "partial" })
    expect(starts()).toBe(before + 2)
    await layout(folder, install)
    expect(await read()).toMatchObject({ default: "installed" })
  })

  test("C3 three changed misses share one child", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const names = ["one", "two", "three"]
    await layout(folder, {
      "node_modules/other/index.js": "export {}",
      "index.ts": `export default await Promise.all([${names.map((name) => `import("${name}").then(m => m.default, () => null)`)}])`,
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: [null, null, null] })
    const before = starts()
    for (const name of names) {
      await layout(folder, {
        [`node_modules/${name}/package.json`]: manifest,
        [`node_modules/${name}/index.js`]: `export default "${name}"`,
      })
    }
    expect(await read()).toMatchObject({ default: names })
    expect(starts()).toBe(before + 1)
  })

  test("C4 a timeout warns once and a changed folder gets another check", async () => {
    await using where = await plugins("a")
    const entry = where.entries[0]!
    const importer = fileURLToPath(entry)
    const folder = path.dirname(importer)
    const warnings: unknown[] = []
    const warn = (message: string, fields: Record<string, unknown>) => warnings.push({ message, fields })
    const sources = createPluginSources(async () => {}, warn)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, { "index.ts": fallback("dep"), "node_modules/other/index.js": "export {}" })
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    await layout(folder, install)
    expect(await recheck([{ specifier: "dep", importer, kind: "dynamic-import" }], { warn, limit: 1 })).toEqual([
      undefined,
    ])
    expect(warnings).toEqual([
      { message: expect.any(String), fields: { count: 1, reason: expect.stringContaining("timed out") } },
    ])
    const before = starts()
    expect((await sources.read(entry)).module).toMatchObject({ default: "installed" })
    expect(starts()).toBe(before + 1)
    expect(warnings).toHaveLength(1)
  })

  test("C5 a missing working folder fails the entire batch with one warning", async () => {
    await using where = await plugins("a")
    const warnings: unknown[] = []
    const importer = path.join(where.root, "gone/index.ts")
    expect(
      await recheck(
        [
          { specifier: "dep", importer, kind: "dynamic-import" },
          { specifier: "other", importer, kind: "require-call" },
        ],
        { warn: (message, fields) => warnings.push({ message, fields }) },
      ),
    ).toEqual([undefined, undefined])
    expect(warnings).toEqual([{ message: expect.any(String), fields: { count: 2, reason: expect.any(String) } }])
  })

  test("C6 a builtin has no file and a miss leaves its siblings in order", async () => {
    await using where = await plugins("a")
    const importer = fileURLToPath(where.entries[0]!)
    const folder = path.dirname(importer)
    await layout(folder, install)
    expect(
      await recheck(
        [
          { specifier: "fs", importer, kind: "require-call" },
          { specifier: "absent", importer, kind: "dynamic-import" },
          { specifier: "dep", importer, kind: "require-resolve" },
        ],
        { warn: () => {} },
      ),
    ).toEqual([undefined, undefined, path.join(folder, "node_modules/dep/index.js")])
  })

  test("C7 the child gets the plugin stall limit", () => {
    expect(RECHECK_LIMIT).toBe(STALL_LIMIT.plugin)
  })

  test.each([
    { name: "D1 outside", from: "../outside", specifier: "evil" },
    { name: "D2 link out", from: "./escape", specifier: "evil" },
    ...["..", "a\\b", "@s/..", "dep\\..\\..\\..\\evil", "@s/../../../evil"].map((specifier) => ({
      name: `D3 refused name ${specifier}`,
      from: "",
      specifier,
    })),
  ])("$name starts no child and leaves the decoy alone", async (row) => {
    await using where = await plugins("plugin", "outside")
    const plugin = path.join(where.root, "plugin")
    await link(path.join(where.root, "outside"), path.join(plugin, "escape"))
    const entry = path.join(plugin, "index.ts")
    const marker = path.join(where.root, "marker")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(where.root, {
      "plugin/node_modules/other/index.js": "export {}",
      "outside/node_modules/other/index.js": "export {}",
    })
    const source = row.from ? `export { default } from "${row.from}/index.ts"` : fallback(row.specifier)
    if (row.from) await Bun.write(path.join(plugin, row.from, "index.ts"), fallback(row.specifier))
    await Bun.write(entry, source)
    const before = starts()
    const read = async () => (await sources.read(pathToFileURL(entry).href, plugin)).module
    expect(await read()).toMatchObject({ default: "fallback" })
    await layout(where.root, {
      "evil/package.json": manifest,
      "evil/index.js": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export default "evil"`,
    })
    await Bun.write(entry, `${source}\nexport const edited = true`)
    expect(await read()).toMatchObject({ default: "fallback", edited: true })
    expect(starts()).toBe(before)
    expect(await Bun.file(marker).exists()).toBe(false)
    await Host.load(pathToFileURL(path.join(where.root, "evil/index.js")).href)
    expect(await Bun.file(marker).text()).toBe("ran")
  })

  test("D4 a missing package without node_modules makes no registry request", async () => {
    await using where = await plugins("plugin")
    const requests: string[] = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        requests.push(request.url)
        return new Response("missing", { status: 404 })
      },
    })
    using cleanup = new DisposableStack()
    for (const key of ["BUN_CONFIG_REGISTRY", "NPM_CONFIG_REGISTRY"]) {
      const previous = process.env[key]
      cleanup.defer(() => {
        if (previous === undefined) return void delete process.env[key]
        process.env[key] = previous
      })
      process.env[key] = server.url.href
    }
    const warnings: string[] = []
    const sources = createPluginSources(
      async () => {},
      (message) => warnings.push(message),
    )
    using _sources = { [Symbol.dispose]: sources.dispose }
    const entry = where.entries[0]!
    await Bun.write(fileURLToPath(entry), fallback(`absent-${crypto.randomUUID()}`))
    const before = starts()
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    expect(starts()).toBe(before + 1)
    expect(requests).toEqual([])
    expect(warnings).toEqual([])
  })

  test("D5 the child ignores local preloads and environment files", async () => {
    await using where = await plugins("plugin")
    const marker = path.join(where.root, "marker")
    await layout(path.join(where.root, "plugin"), {
      "index.ts": fallback("dep"),
      "bunfig.toml": 'preload = ["./evil.ts"]',
      "evil.ts": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran")`,
      ".env": "PLUGIN_TEST=local",
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const before = starts()
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fallback" })
    expect(starts()).toBe(before + 1)
    expect(await Bun.file(marker).exists()).toBe(false)
  })

  const scans = (folder: string, entry: string) => {
    const real = register(folder)!
    const graph: PackageGraph = { files: new Map(), misses: new Map() }
    return {
      graph,
      async read() {
        const prepared = await prepareSource(
          entry,
          () => {},
          graph,
          () => {},
        )
        await prepared.load()
        return graph.files.get(path.join(folder, "node_modules/lib/index.js"))?.imports
      },
      [Symbol.dispose]: () => unregister(real),
    }
  }

  test("an entry edit reuses the scan of an unchanged package file", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'export { value } from "./leaf.js"',
      "node_modules/lib/leaf.js":
        'import("#unknown").catch(() => {}); export const value = await import("dep").catch(() => null)',
      "index.ts": 'export { value } from "lib"',
    })
    using scan = scans(folder, where.entries[0]!)
    const first = await scan.read()
    expect(first?.size).toBe(1)
    await writeFile(path.join(folder, "index.ts"), 'export { value } from "lib"; export const edited = true')
    expect(await scan.read()).toBe(first)
    expect(scan.graph.misses.size).toBe(1)
    await layout(folder, install)
    expect(await scan.read()).toBe(first)
    expect(scan.graph.misses.size).toBe(0)
  })

  test("a replacement forgets old imports and retains both new misses without another scan", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const file = path.join(folder, "node_modules/lib/index.js")
    await layout(folder, {
      "index.ts": 'export { default } from "lib"',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'import "./child.js"; export default await import("dep").catch(() => null)',
      "node_modules/lib/child.js": "export {}",
    })
    using scan = scans(folder, where.entries[0]!)
    expect((await scan.read())?.size).toBe(1)
    await writeFile(file, 'export default await Promise.allSettled([import("one"), import("two")])')
    await layout(folder, install)
    const updated = await scan.read()
    expect(updated?.size).toBe(0)
    expect([...scan.graph.misses.values()].filter((miss) => miss.importer === file)).toHaveLength(2)
    await layout(folder, {
      "node_modules/one/package.json": manifest,
      "node_modules/one/index.js": "export {}",
    })
    expect(await scan.read()).toBe(updated)
    expect(updated?.size).toBe(1)
  })

  test("an entry edit takes less than a quarter of the first read of a large package", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const files = Array.from({ length: 320 }, (_, index) => `part${index}.js`)
    const body = Array.from(
      { length: 120 },
      (_, index) => `export const value${index} = (input) => input + ${index}`,
    ).join("\n")
    await layout(folder, {
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": files.map((file) => `import "./${file}"`).join("\n"),
      ...Object.fromEntries(files.map((file) => [`node_modules/lib/${file}`, body])),
    })
    const read = async (generation: number) => {
      await writeFile(path.join(folder, "index.ts"), `import "lib"; export const generation = ${generation}`)
      const start = performance.now()
      const loaded = await sources.read(where.entries[0]!)
      const elapsed = performance.now() - start
      expect(loaded.module).toMatchObject({ generation })
      return elapsed
    }
    const first = await read(1)
    const fastest = Math.min(await read(2), await read(3), await read(4))
    expect(fastest).toBeLessThan(first / 4)
  })

  // A cycle inside a package misses no name, so its modules stay as they were (a cycle's back edge is not a miss).
  test("a package whose files import each other keeps its module", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/cycle/package.json": manifest,
      "node_modules/cycle/index.js": 'import { other } from "./other.js"\nexport const value = { other: () => other }',
      "node_modules/cycle/other.js": 'import { value } from "./index.js"\nexport const other = () => value',
    })
    const [first, second] = await twice(sources, where.entries[0]!, 'export { value } from "cycle"')
    expect(second!.generation).toBe(2)
    expect(second!.value).toBe(first!.value)
  })

  test("a recorded miss stops watching when its importer leaves the registered folder", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": fallback("dep"),
      "sub/index.ts": 'export { default } from "lib"',
    })
    const sub = path.join(folder, "sub")
    const entry = pathToFileURL(path.join(sub, "index.ts"))
    await sources.read(entry.href, folder)
    expect(watched).toContain(path.join(folder, "node_modules/lib/node_modules/dep"))
    sources.prune()
    sources.prune()
    watched.length = 0
    await writeFile(fileURLToPath(entry), 'export { default } from "lib"; export const edited = true')
    await sources.read(entry.href, sub)
    expect(watched).toEqual([fileURLToPath(entry)])
  })

  test("a failed load keeps every package module", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const source = 'import value from "lib"; import other from "lib/other.js"; export default { value, other }'
    await layout(folder, {
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'import inner from "./inner.js"; export default { inner }',
      "node_modules/lib/inner.js": 'export default { value: await import("dep").catch(() => null) }',
      "node_modules/lib/other.js": "export default {}",
      "index.ts": source,
    })
    const entry = where.entries[0]!
    const initial = (await Host.load(entry)) as { default: { value: { inner: object }; other: object } }
    const read = async () => ((await sources.read(entry)).module as typeof initial).default
    const first = await read()
    expect(first.value).toBe(initial.default.value)
    const inner = (await Host.load(new URL("./node_modules/lib/inner.js", entry).href)) as { default: object }
    expect(inner.default).toBe(first.value.inner)
    await writeFile(fileURLToPath(entry), 'import "lib"; import "lib/other.js"; throw Error("broken")')
    await expect(sources.read(entry)).rejects.toThrow("broken")
    await writeFile(fileURLToPath(entry), source)
    const next = await read()
    expect(next.value).toBe(first.value)
    expect(next.value.inner).toBe(first.value.inner)
    expect(next.other).toBe(first.other)
  })

  describe("a failed read keeps every package module that loaded", () => {
    const optional =
      'let c = null; try { c = require("supports-color") } catch {} export default { c, at: Math.random() }'
    const kinds = [
      { name: "plain", source: "export default { at: Math.random() }" },
      { name: "optional require", source: optional },
      {
        name: "optional import",
        source: 'const c = await import("missing-opt").catch(() => null); export default { c, at: Math.random() }',
      },
      { name: "dependant", source: 'import inner from "dbg"; export default { inner, at: Math.random() }' },
    ]
    const transitions = [
      { name: "own throw", source: 'throw Error("typo")' },
      { name: "own link", source: 'import "not-installed"' },
      { name: "package static", source: 'import "broken-static"' },
      { name: "package require", source: 'import "broken-require"' },
    ]
    for (const kind of kinds)
      for (const transition of transitions)
        test(`${kind.name} after ${transition.name}`, async () => {
          await using where = await plugins("a")
          const entry = where.entries[0]!
          const sources = createPluginSources(async () => {}, unexpectedWarning)
          using _sources = { [Symbol.dispose]: sources.dispose }
          const source = 'export { default } from "lib"'
          await layout(path.dirname(fileURLToPath(entry)), {
            "package.json": '{"type":"module"}',
            "index.ts": source,
            "node_modules/lib/package.json": manifest,
            "node_modules/lib/index.js": kind.source,
            "node_modules/dbg/package.json": manifest,
            "node_modules/dbg/index.js": optional,
            "node_modules/broken-static/package.json": manifest,
            "node_modules/broken-static/index.js": 'import "not-there"',
            "node_modules/broken-require/package.json": manifest,
            "node_modules/broken-require/index.js": 'require("not-there")',
          })
          const read = async () => ((await sources.read(entry)).module as { default: object }).default
          const first = await read()
          expect(first).toMatchObject({ at: expect.any(Number) })
          await writeFile(fileURLToPath(entry), `${source}\n${transition.source}`)
          await expect(sources.read(entry)).rejects.toThrow()
          await writeFile(fileURLToPath(entry), source)
          expect(await read()).toBe(first)
        })
  })

  const optionalRequire = 'let id = "fallback"; try { id = require("opt").default } catch {} export default { id }'
  const optionalImport = 'const id = await import("opt").then(m => m.default, () => "fallback"); export default { id }'

  test.each([
    { name: "own file, main.js", own: true, main: "main.js" },
    { name: "own file, lib/main.js", own: true, main: "lib/main.js" },
    { name: "package, main.js", own: false, main: "main.js" },
    { name: "package, lib/main.js", own: false, main: "lib/main.js" },
  ])("a read between package.json and the entry lets the next read load the package: $name", async (row) => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const entry = where.entries[0]!
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/package.json": manifest,
      "node_modules/other/index.js": "export {}",
      ...(row.own
        ? { "index.ts": fallback("opt") }
        : {
            "index.ts": 'export { default } from "lib"',
            "node_modules/lib/package.json": manifest,
            "node_modules/lib/index.js": fallback("opt"),
          }),
    })
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    await layout(folder, { "node_modules/opt/package.json": JSON.stringify({ type: "module", main: row.main }) })
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    await layout(folder, { [`node_modules/opt/${row.main}`]: 'export default "installed"' })
    expect((await sources.read(entry)).module).toMatchObject({ default: "installed" })
  })

  // The same half-installed read in this process covers a pattern, the
  // longest pattern prefix with a condition array, a condition whose array has no active target, and a require-only
  // export a require call asks for. Each install also writes the file a wrong pick would load.
  test.each<{ name: string; specifier: string; exports: unknown; files: Record<string, string>; source?: string }>([
    {
      name: "a pattern export",
      specifier: "opt/sub",
      exports: { "./*": "./lib/*.js" },
      files: { "lib/sub.js": 'export default "installed"', "sub.js": 'export default "unpatterned"' },
    },
    {
      name: "the longest pattern prefix with a condition array",
      specifier: "opt/lib/sub",
      exports: {
        "./*": "./other/*.js",
        "./lib/*": { import: [{ browser: "./web/*.js" }, { default: "./*.js", bun: "./bun/*.js" }] },
      },
      files: {
        "sub.js": 'export default "installed"',
        "other/lib/sub.js": 'export default "shorter prefix"',
        "web/sub.js": 'export default "browser"',
        "bun/sub.js": 'export default "later condition"',
      },
    },
    {
      name: "a condition array without an active target",
      specifier: "opt",
      exports: { ".": { bun: [{ browser: "./web.js" }], import: "./import.js" } },
      files: { "import.js": 'export default "installed"', "web.js": 'export default "browser"' },
    },
    {
      name: "a require-only export for a require call",
      specifier: "opt",
      source: 'let id = "fallback"; try { id = require("opt").default } catch {} export default id',
      exports: { require: "./require.js" },
      files: { "require.js": 'module.exports = { default: "installed" }' },
    },
  ])("a read between package.json and the entry lets the next read load the export: $name", async (row) => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const entry = where.entries[0]!
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/package.json": manifest,
      "node_modules/other/index.js": "export {}",
      "index.ts": row.source ?? fallback(row.specifier),
    })
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    await layout(folder, {
      "node_modules/opt/package.json": JSON.stringify({ type: "module", exports: row.exports }),
    })
    expect((await sources.read(entry)).module).toMatchObject({ default: "fallback" })
    await layout(
      folder,
      Object.fromEntries(Object.entries(row.files).map(([file, text]) => [`node_modules/opt/${file}`, text])),
    )
    expect((await sources.read(entry)).module).toMatchObject({ default: "installed" })
  })

  test("a failed read leaves a recorded miss to the recheck", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const entry = where.entries[0]!
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const source = 'export { default } from "lib"'
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "index.ts": source,
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": optionalRequire,
    })
    const read = async () => ((await sources.read(entry)).module as { default: object }).default
    const first = await read()
    expect(first).toEqual({ id: "fallback" })
    await writeFile(fileURLToPath(entry), `${source}\nthrow Error("typo")`)
    await expect(sources.read(entry)).rejects.toThrow("typo")
    await writeFile(fileURLToPath(entry), source)
    await layout(folder, {
      "node_modules/opt/package.json": manifest,
      "node_modules/opt/index.js": 'export default "installed"',
    })
    const next = await read()
    expect(next).not.toBe(first)
    expect(next).toEqual({ id: "installed" })
  })

  describe("a missing name is watched in every node_modules the resolver searches", () => {
    const stub = '{"type":"module"}'
    const dist = '{"main":"dist/index.js"}'
    const layouts = [
      {
        name: "I1 package root",
        pkg: "node_modules/a",
        files: {
          "node_modules/a/package.json": manifest,
          "node_modules/a/index.js": optionalRequire,
        },
      },
      {
        name: "I2 dist manifest",
        pkg: "node_modules/a",
        mid: "node_modules/a/dist",
        files: {
          "node_modules/a/package.json": dist,
          "node_modules/a/dist/package.json": stub,
          "node_modules/a/dist/index.js": optionalImport,
        },
      },
      {
        name: "I3 lib without a manifest",
        pkg: "node_modules/a",
        mid: "node_modules/a/lib",
        files: {
          "node_modules/a/package.json": '{"type":"module","main":"lib/x.js"}',
          "node_modules/a/lib/x.js": optionalRequire,
        },
      },
      {
        name: "I4 nested package",
        pkg: "node_modules/a/node_modules/b",
        mid: "node_modules/a",
        files: {
          "node_modules/a/package.json": manifest,
          "node_modules/a/index.js": 'export { default } from "b"',
          "node_modules/a/node_modules/b/package.json": dist,
          "node_modules/a/node_modules/b/dist/package.json": stub,
          "node_modules/a/node_modules/b/dist/index.js": optionalImport,
        },
      },
      {
        name: "I5 scoped package",
        pkg: "node_modules/@s/a",
        mid: "node_modules/@s/a/dist",
        files: {
          "index.ts": 'export { default } from "@s/a"',
          "node_modules/@s/a/package.json": dist,
          "node_modules/@s/a/dist/package.json": stub,
          "node_modules/@s/a/dist/index.js": optionalRequire,
        },
      },
      {
        name: "I6 own file",
        pkg: "src",
        entry: "src/index.ts",
        files: { "src/package.json": stub, "src/index.ts": optionalImport },
      },
    ] as const
    for (const row of layouts) {
      const places = { pkg: row.pkg, ...("mid" in row && { mid: row.mid }), root: "." }
      for (const [place, directory] of Object.entries(places))
        test(`${row.name} at L-${place}`, async () => {
          await using where = await plugins("plugin")
          const plugin = path.join(where.root, "plugin")
          const entry = pathToFileURL(path.join(plugin, "entry" in row ? row.entry : "index.ts")).href
          const watched: string[] = []
          const sources = createPluginSources(async (file) => {
            watched.push(file)
          }, unexpectedWarning)
          using _sources = { [Symbol.dispose]: sources.dispose }
          await layout(plugin, {
            "package.json": stub,
            "index.ts": 'export { default } from "a"',
            ...row.files,
          })
          const read = async () => (await sources.read(entry, plugin)).module
          expect(await read()).toMatchObject({ default: { id: "fallback" } })
          await layout(path.join(plugin, directory), {
            "node_modules/opt/package.json": '{"type":"module","main":"main.js"}',
            "node_modules/opt/main.js": 'export default "installed"',
          })
          expect(await read()).toMatchObject({ default: { id: "installed" } })
          for (const file of watched) {
            const relative = path.relative(plugin, file)
            expect(relative.startsWith("..")).toBe(false)
            expect(path.isAbsolute(relative)).toBe(false)
          }
        })
    }
  })

  // A plugin folder without a package.json of its own installs into the node_modules beside the package.json above it,
  // outside the registered folder. That node_modules is watched for a name an own file misses and for one a package of
  // the plugin misses, as it was before the fresh resolver.
  test("a missing name is also watched beside the package.json above a plugin folder that has none", async () => {
    await using where = await plugins("plugin")
    const plugin = path.join(where.root, "plugin")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(where.root, {
      "package.json": '{"type":"module"}',
      "plugin/index.ts": `${fallback("dep")}\nexport { default as a } from "a"`,
      "plugin/node_modules/a/package.json": manifest,
      "plugin/node_modules/a/index.js": optionalImport,
    })
    expect(await sources.read(where.entries[0]!, plugin)).toMatchObject({
      module: { default: "fallback", a: { id: "fallback" } },
    })
    expect(watched).toContain(path.join(where.root, "node_modules", "dep"))
    expect(watched).toContain(path.join(where.root, "node_modules", "opt"))
  })

  test("a deep importer finds a scoped install in a new ancestor node_modules", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "index.ts": 'export { default } from "lib"',
      "node_modules/lib/package.json": '{"type":"module","main":"dist/sub/index.js"}',
      "node_modules/lib/dist/sub/index.js": fallback("@scope/opt"),
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: "fallback" })
    await layout(folder, {
      "node_modules/lib/node_modules/@scope/opt/package.json": manifest,
      "node_modules/lib/node_modules/@scope/opt/index.js": 'export default "installed"',
    })
    expect(await read()).toMatchObject({ default: "installed" })
  })

  test("a require miss stays missing when only the import condition resolves", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'try { require("esm-only") } catch {} export const value = {}',
      "node_modules/esm-only/package.json": '{"exports":{"import":"./index.js"}}',
      "node_modules/esm-only/index.js": 'export { default } from "unused"',
    })
    const loaded = await twice(sources, where.entries[0]!, 'export { value } from "lib"')
    expect(loaded[1]!.value).toBe(loaded[0]!.value)
    await layout(folder, {
      "node_modules/unused/package.json": manifest,
      "node_modules/unused/index.js": "export default {}",
    })
    const next = (await sources.read(where.entries[0]!)).module as { value: object }
    expect(next.value).toBe(loaded[0]!.value)
  })

  test("a newly installed require target can miss another package through two query spellings", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "index.ts":
        'import one from "./node_modules/lib/index.js?one"; import two from "./node_modules/lib/index.js?two"; export default [one, two]',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js":
        'let value = "missing"; try { value = require("dual-entry") } catch {} export default value',
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: ["missing", "missing"] })
    await layout(folder, {
      "node_modules/dual-entry/package.json": '{"exports":{"import":"./import.js","require":"./require.cjs"}}',
      "node_modules/dual-entry/import.js": 'export default "unused"',
      "node_modules/dual-entry/require.cjs":
        'try { module.exports = require("dep").default } catch { module.exports = "fallback" }',
    })
    expect(await read()).toMatchObject({ default: ["fallback", "fallback"] })
    await layout(folder, install)
    expect(await read()).toMatchObject({ default: ["installed", "installed"] })
  })

  test.each(["mtime", "size"])(
    "a changed %s replaces a package file's imports and misses on eviction",
    async (field) => {
      await using where = await plugins("a")
      const folder = path.join(where.root, "a")
      const file = path.join(folder, "node_modules/lib/index.js")
      const watched: string[] = []
      const sources = createPluginSources(async (file) => {
        watched.push(file)
      }, unexpectedWarning)
      using _sources = { [Symbol.dispose]: sources.dispose }
      const before = `import "./child.js"; import("old").catch(() => {}); ${fallback("dep")}`
      await layout(folder, {
        "package.json": '{"type":"module"}',
        "index.ts": 'export { default } from "lib"; import "lib/child.js"',
        "node_modules/lib/package.json": manifest,
        "node_modules/lib/index.js": before,
        "node_modules/lib/child.js": fallback("unused"),
      })
      await utimes(file, 100, 100)
      const read = async () => (await sources.read(where.entries[0]!)).module
      expect(await read()).toMatchObject({ default: "fallback" })
      await layout(folder, install)
      const after = 'export default { value: await import("next").then(m => m.default, () => "fallback") }'
      await writeFile(file, after.padEnd(field === "mtime" ? before.length : 0))
      await utimes(file, 100, field === "mtime" ? 200 : 100)
      watched.length = 0
      const updated = (await read()) as { default: object }
      expect(updated.default).toEqual({ value: "fallback" })
      expect(watched).not.toContain(path.join(folder, "node_modules/old"))
      expect(watched).toContain(path.join(folder, "node_modules/next"))
      await layout(folder, {
        "node_modules/unused/package.json": manifest,
        "node_modules/unused/index.js": "export default {}",
      })
      expect(((await read()) as typeof updated).default).toBe(updated.default)
      await layout(folder, {
        "node_modules/next/package.json": manifest,
        "node_modules/next/index.js": 'export default "replacement"',
      })
      expect(await read()).toMatchObject({ default: { value: "replacement" } })
    },
  )

  // Two packages share a third. The second reaches it once its scan is done and must still count its miss.
  test("a package that reaches a missed name through a package already scanned reads the install", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/first/package.json": manifest,
      "node_modules/first/index.js": fallback("shared"),
      "node_modules/second/package.json": manifest,
      "node_modules/second/index.js": fallback("shared"),
      "node_modules/shared/package.json": manifest,
      "node_modules/shared/index.js": 'export { default } from "dep"',
      "index.ts": 'import first from "first"\nimport second from "second"\nexport default [first, second]',
    })
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: ["fallback", "fallback"] })
    await layout(folder, install)
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: ["installed", "installed"] })
  })

  // A package file imports a file of its own package that misses a name: the miss counts for the importer too.
  test("a package whose own file misses a name reads the install", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/outer/package.json": manifest,
      "node_modules/outer/index.js": fallback("./inner.js"),
      "node_modules/outer/inner.js": 'export { default } from "dep"',
      "index.ts": 'export { default } from "outer"',
    })
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fallback" })
    await layout(folder, install)
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "installed" })
  })

  // A package's import of a file that is not there is left to the loader: the package's folder is not watched.
  test("a package's missing file is not watched for", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/lazy/package.json": manifest,
      "node_modules/lazy/index.js": 'export const later = () => import("./gone.js")\nexport default "lazy"',
      "index.ts": 'export { default } from "lazy"',
    })
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "lazy" })
    expect(watched).toEqual([path.join(folder, "index.ts")])
  })

  // A package linked into node_modules from a folder of the plugin (a workspace) stays a package: the file it imports
  // beside it is neither watched nor read again, though neither path holds node_modules once the link is resolved.
  test("a package linked in from the plugin's folder stays a package", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "packages/lib/package.json": manifest,
      "packages/lib/index.js": 'export { value } from "./util.js"',
      "packages/lib/util.js": "export const value = {}",
    })
    await mkdir(path.join(folder, "node_modules"))
    await link(path.join(folder, "packages", "lib"), path.join(folder, "node_modules", "lib"))
    const [first, second] = await twice(
      sources,
      where.entries[0]!,
      'export { value } from "./node_modules/lib/index.js"',
    )
    expect(second!.value).toBe(first!.value)
    expect(watched.filter((file) => file !== path.join(folder, "index.ts"))).toEqual([])
  })

  // An own file's import through a link into node_modules reaches a package, which keeps its module and is not watched.
  test("a package reached through a link of the plugin's folder stays a package", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/vendor/package.json": manifest,
      "node_modules/vendor/index.js": "export const value = {}",
    })
    await link(path.join(folder, "node_modules", "vendor"), path.join(folder, "vendored"))
    const [first, second] = await twice(sources, where.entries[0]!, 'export { value } from "./vendored/index.js"')
    expect(second!.value).toBe(first!.value)
    expect(watched.filter((file) => file !== path.join(folder, "index.ts"))).toEqual([])
  })

  // A workspace package is linked into node_modules from a folder of the plugin, so its real path is outside
  // node_modules. Its later-installed dependency is found whether an own file or another package names it.
  test.each([
    ["an own file", 'export { default } from "workspace"'],
    ["a package", 'export { default } from "outer"'],
  ])("a workspace package that %s imports by name reads the install of what it missed", async (_, source) => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "packages/workspace/package.json": manifest,
      "packages/workspace/index.js": fallback("dep"),
      "node_modules/outer/package.json": manifest,
      "node_modules/outer/index.js": 'export { default } from "workspace"',
      "index.ts": source,
    })
    await link(path.join(folder, "packages", "workspace"), path.join(folder, "node_modules", "workspace"))
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fallback" })
    await layout(folder, install)
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "installed" })
  })

  // A package file replaced on disk is read again when a name it missed resolves. It stays the node its importers hold,
  // so the install of a name the new text misses evicts the package that imports it too.
  test("a replaced package file keeps the packages that import it", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const file = path.join(folder, "node_modules/lib/index.js")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "index.ts": 'export { default } from "outer"',
      "node_modules/outer/package.json": manifest,
      "node_modules/outer/index.js": 'import value from "lib"\nexport default { value }',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": fallback("dep"),
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: { value: "fallback" } })
    await writeFile(file, fallback("next").replace("fallback", "still missing"))
    await layout(folder, install)
    expect(await read()).toMatchObject({ default: { value: "still missing" } })
    await layout(folder, {
      "node_modules/next/package.json": manifest,
      "node_modules/next/index.js": 'export default "replacement"',
    })
    expect(await read()).toMatchObject({ default: { value: "replacement" } })
  })

  // A package keeps its module across reads, so a change to its file on disk keeps the scan of the module that stays
  // loaded until a name it missed resolves, whether the plugin names it by its package name or by a path.
  test.each([
    ["by name", 'export { default } from "lib"'],
    ["by path", 'export { default } from "./node_modules/lib/index.js"'],
  ])("a package file changed on disk keeps the scan of the loaded module, imported %s", async (_, source) => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "index.ts": source,
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": 'import "./child.js"\nexport default "lib"',
      "node_modules/lib/child.js": "export {}",
      "node_modules/lib/other.js": "export {}",
    })
    using scan = scans(folder, where.entries[0]!)
    const first = await scan.read()
    expect(first?.size).toBe(1)
    await writeFile(
      path.join(folder, "node_modules/lib/index.js"),
      'import "./child.js"\nimport "./other.js"\nexport default 1',
    )
    expect(await scan.read()).toBe(first)
    expect(first?.size).toBe(1)
  })

  // The scan reads a file's require calls on top of its imports, and records a name each misses once.
  test("a package file that requires one missing name and imports another records each miss once", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const file = path.join(folder, "node_modules/lib/index.js")
    await layout(folder, {
      "index.ts": 'export { default } from "lib"',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js":
        'try { require("one") } catch {}\nexport default await import("two").catch(() => null)',
    })
    using scan = scans(folder, where.entries[0]!)
    await scan.read()
    expect(
      [...scan.graph.misses.values()]
        .filter((miss) => miss.importer === file)
        .map((miss) => miss.specifier)
        .sort(),
    ).toEqual(["one", "two"])
  })

  // An import is looked up with the import conditions, so the scan reads the entry the loader evaluates and not the
  // package's require entry.
  test("a package with an import and a require entry reads the install its import entry missed", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "index.ts": 'export { default } from "dual"',
      "node_modules/dual/package.json": '{"exports":{"import":"./import.js","require":"./require.cjs"}}',
      "node_modules/dual/import.js": fallback("dep"),
      "node_modules/dual/require.cjs": 'module.exports = "require"',
    })
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fallback" })
    await layout(folder, install)
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "installed" })
  })

  // The plugin names a file of its own by its package name before it imports the file by path: the file is still the
  // plugin's own, so it is watched and an edit to it is read.
  test("an own file the plugin also names by its package name reloads when it is edited", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const helper = path.join(folder, "helper.ts")
    await layout(folder, {
      "package.json": '{"name":"self","type":"module","exports":{"./helper":"./helper.ts"}}',
      "helper.ts": 'export const value = "before"',
      "index.ts":
        'import { value as named } from "self/helper"\nimport { value } from "./helper.ts"\nexport default [named, value]',
    })
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: ["before", "before"] })
    expect(watched).toContain(helper)
    await writeFile(helper, 'export const value = "after"')
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: ["after", "after"] })
  })
})

describe("the fresh resolver", () => {
  test("a bad name or an unrescued importer has no package folders", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const file = path.join(folder, "index.ts")
    expect(packageFolders("dep", file)).toEqual([path.join(folder, "node_modules", "dep")])
    expect(packageFolders("dep/../../evil", file)).toEqual([])
    expect(packageFolders("dep", path.join(folder, "gone.ts"))).toEqual([])
  })

  test("answers as Bun does for a package Bun finds, wherever it is", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await mkdir(path.join(where.root, "node_modules", "dep"), { recursive: true })
    await writeFile(path.join(where.root, "node_modules", "dep", "package.json"), '{"main":"main.js"}')
    await writeFile(path.join(folder, "index.ts"), 'export { default } from "dep"')
    await writeFile(path.join(where.root, "node_modules", "dep", "main.js"), 'export default "above"')
    const sources = createPluginSources(async () => {}, unexpectedWarning)
    using _sources = { [Symbol.dispose]: sources.dispose }
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "above" })
  })

  // An importer can be gone by the time it is asked about (deleted after the scan read it): it has no real path to
  // place inside the folder, so Bun's own answer stands.
  test("leaves an importer that is not there to Bun", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    expect(rescues(path.join(folder, "gone.ts"))).toBe(false)
  })

  // The importer is a file of the plugin's folder that is a link to a file outside it: its real path decides (class 4).
  test("does not rescue an importer that is a link out of the registered folder", async () => {
    await using where = await plugins("a", "outside")
    const folder = path.join(where.root, "a")
    await mkdir(path.join(folder, "node_modules", "other"), { recursive: true })
    await writeFile(path.join(folder, "node_modules", "other", "index.js"), "")
    const link = path.join(folder, "link.ts")
    await symlink(path.join(where.root, "outside", "index.ts"), link, "file")
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    expect(() => Bun.resolveSync("dep", folder)).toThrow()
    await mkdir(path.join(folder, "node_modules", "dep"))
    await writeFile(path.join(folder, "node_modules", "dep", "package.json"), '{"main":"main.js"}')
    await writeFile(path.join(folder, "node_modules", "dep", "main.js"), "")
    expect(rescues(link)).toBe(false)
    // The control: the plugin's own file is rescued.
    expect(rescues(path.join(folder, "index.ts"))).toBe(true)
  })
})
