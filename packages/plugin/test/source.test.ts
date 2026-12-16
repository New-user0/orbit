import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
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
