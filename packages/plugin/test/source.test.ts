import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { folders, register, resolve, unregister } from "../src/fresh-resolve.bun"
import { createPluginSources } from "../src/source"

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

describe("the plugin sources register the folders they read", () => {
  test("until the last of two sources that read a folder is disposed", async () => {
    await using where = await plugins("a")
    const first = createPluginSources(async () => {})
    const second = createPluginSources(async () => {})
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
    const sources = createPluginSources(async () => {})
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
    const sources = createPluginSources(async () => {})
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
    const sources = createPluginSources(async () => {})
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
    const sources = createPluginSources(async () => {})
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
  const sources = createPluginSources(async () => {})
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
  const sources = createPluginSources(async () => {})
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
  const sources = createPluginSources(async (file) => {
    watched.push(file)
  })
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
  const sources = createPluginSources(async (file) => {
    watched.push(file)
  })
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

// The scan of a plugin's graph, through the sources' read. A package keeps its module across reads unless a name along
// its import chain was missed, its files are never watched, and an own file stays watched however the scan first
// reaches it.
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

  // A cycle inside a package misses no name, so its modules stay as they were (a cycle's back edge is not a miss).
  test("a package whose files import each other keeps its module", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {})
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

  // Each package below catches the failed import of a package that misses a name, so the first read loads a fallback and
  // its rejection cleanup never runs. Once the name is installed, every package along a chain to the miss must be read
  // again, or it keeps its fallback.
  const fallback = (specifier: string) =>
    `export default await import(${JSON.stringify(specifier)}).then((m) => m.default, () => "fallback")`
  const install = {
    "node_modules/dep/package.json": manifest,
    "node_modules/dep/index.js": 'export default "installed"',
  }

  // Two packages share a third. The second reaches it once its scan is done and must still count its miss.
  test("a package that reaches a missed name through a package already scanned reads the install", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {})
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
    const sources = createPluginSources(async () => {})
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
    })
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
    })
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
    })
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

  // The plugin names a file of its own by its package name before it imports the file by path: the file is still the
  // plugin's own, so it is watched and an edit to it is read.
  test("an own file the plugin also names by its package name reloads when it is edited", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    })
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

// `resolve` called on its own, as the loaders' scan calls it. Each row registers its own folder and gives it up.
describe("the fresh resolver", () => {
  test("answers as Bun does for a package Bun finds, wherever it is", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await mkdir(path.join(where.root, "node_modules", "dep"), { recursive: true })
    await writeFile(path.join(where.root, "node_modules", "dep", "package.json"), '{"main":"main.js"}')
    await writeFile(path.join(where.root, "node_modules", "dep", "main.js"), "")
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    expect(resolve("dep", path.join(folder, "index.ts"))).toBe(path.join(where.root, "node_modules", "dep", "main.js"))
  })

  // An importer can be gone by the time it is asked about (deleted after the scan read it): it has no real path to
  // place inside the folder, so Bun's own answer stands.
  test("leaves an importer that is not there to Bun", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    expect(resolve("dep", path.join(folder, "gone.ts"))).toBeUndefined()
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
    expect(resolve("dep", link)).toBeUndefined()
    // The control: the plugin's own file is rescued.
    expect(resolve("dep", path.join(folder, "index.ts"))).toBe(path.join(folder, "node_modules", "dep", "main.js"))
  })
})
