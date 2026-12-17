import { describe, expect, test } from "bun:test"
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { replaceFile } from "@orbit/util/replace-file-plain"
import { Effect } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import {
  folders,
  packageFolders,
  RECHECK_LIMIT,
  recheck,
  refresh,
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
  const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const first = createPluginSources(async () => {}, unexpectedWarning, () => {})
    const second = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
  const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
  const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
  using _sources = { [Symbol.dispose]: sources.dispose }
  const helper = path.join(where.root, "a", "helper.cjs")
  await writeFile(path.join(where.root, "a", "index.ts"), 'export default require("./helper.cjs")')
  await writeFile(helper, 'module.exports = "before"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "before" })
  await writeFile(helper, 'module.exports = "after"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "after" })
})

// An own helper imported with a query is its own module to the loader, so the scan forgets that spelling too and an edit
// to the helper is read.
test("a helper imported with a query reloads when it is edited", async () => {
  await using where = await plugins("a")
  const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
  using _sources = { [Symbol.dispose]: sources.dispose }
  const helper = path.join(where.root, "a", "helper.ts")
  await writeFile(path.join(where.root, "a", "index.ts"), 'export { default } from "./helper.ts?query"')
  await writeFile(helper, 'export default "before"')
  expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "before" })
  await writeFile(helper, 'export default "after"')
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
  // A racing load must never see a half-written file. On Windows Bun's writeFile overwrites the old bytes
  // before truncating, so a shorter replacement can leave the old tail visible to the import.
  const replace = async (
    folder: string,
    files: Record<string, string>,
    write: (file: string, text: string) => Promise<void> = writeFile,
  ) => {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(folder, file)
      const temp = `${target}.tmp`
      mkdirSync(path.dirname(target), { recursive: true })
      await write(temp, text)
      await replaceFile(temp, target)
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "a" })
    expect(await recheck([], { warn: () => {} })).toEqual([])
    expect(starts()).toBe(before)
  })

  describe("a read compares its snapshots once its watches settle", () => {
    // The write can land while the loader reads the file. Bun's writeFile writes over the old bytes and truncates
    // after, so a shorter text is briefly followed by the old text's tail (`export default "after""`). Both texts have
    // one length, so every read sees one of them whole.
    const before = 'export default "start"'
    const after = 'export default "after"'
    const opt = { "node_modules/opt/package.json": '{"type":"module","main":"main.js"}' }
    const main = { "node_modules/opt/main.js": after }
    const rows = [
      { name: "V1 entry", target: "index.ts", files: { "index.ts": before }, write: { "index.ts": after } },
      {
        name: "V2 helper",
        target: "helper.ts",
        files: { "index.ts": 'export { default } from "./helper.ts"', "helper.ts": before },
        write: { "helper.ts": after },
      },
      {
        name: "V3 unresolved relative import",
        target: "missing",
        files: { "index.ts": fallback("./missing/x.ts"), "missing/other.ts": before },
        write: { "missing/x.ts": after },
      },
      {
        name: "V4 existing candidate",
        target: "node_modules/opt",
        files: { "index.ts": fallback("opt"), ...opt },
        write: main,
      },
      {
        name: "V5 absent candidate",
        target: "node_modules/opt",
        files: { "index.ts": fallback("opt") },
        write: { ...opt, ...main },
      },
    ]
    test.each(rows.flatMap((row) => [row, { ...row, name: `V0 quiet ${row.name}`, write: undefined }]))(
      "$name",
      async (row) => {
        await using where = await plugins("plugin")
        const folder = path.join(where.root, "plugin")
        await layout(folder, { "package.json": manifest, "node_modules/other/index.js": "export {}", ...row.files })
        let changes = 0
        const sources = createPluginSources(
          async (file) => {
            if (changes || file !== path.join(folder, row.target) || !row.write) return
            await new Promise<void>((resolve) => setImmediate(resolve))
            await replace(folder, row.write)
          },
          unexpectedWarning,
          () => changes++,
        )
        using _sources = { [Symbol.dispose]: sources.dispose }
        const first = await sources.read(where.entries[0]!)
        expect(changes).toBe(row.write ? 1 : 0)
        const next = await sources.read(where.entries[0]!)
        if (row.write) return expect(next.module).toMatchObject({ default: "after" })
        expect(next).toBe(first)
        expect(changes).toBe(0)
      },
    )

    // The marker appeared within 21.6 ms at most in 50 held writes on Windows with the core tests running alongside;
    // twice that, rounded up to 5 s, is the limit.
    const MARKER_LIMIT = 5_000
    // These rows need the new text shorter than the old one, so a write in place tears: `export default "after""`.
    const longer = 'export default "before"'
    test.each([
      { name: "the writer replaces the file whole", whole: true },
      { name: "the writer writes in place", whole: false },
    ])("V2 helper held mid-write while its import reads it: $name", async (row) => {
      await using where = await plugins("plugin")
      const folder = path.join(where.root, "plugin")
      const loaded = path.join(where.root, "loaded")
      await layout(folder, {
        "package.json": manifest,
        "helper.ts": longer,
        "index.ts": `import { writeFileSync } from "node:fs"
export default await import("./helper.ts").then((m) => m.default).finally(() => writeFileSync(${JSON.stringify(loaded)}, ""))`,
      })
      let watched = false
      let changes = 0
      const sources = createPluginSources(
        async (file) => {
          if (watched || file !== path.join(folder, "helper.ts")) return
          watched = true
          const held = async (target: string, text: string) => {
            // Bun's writeFile on Windows with the gap held open: the new bytes over the old ones, then the truncate.
            const fd = openSync(target, target === file ? "r+" : "w")
            writeSync(fd, text, 0)
            const marker = Promise.withResolvers<boolean>()
            const timeout = Promise.withResolvers<boolean>()
            const poll = setInterval(() => {
              if (existsSync(loaded)) marker.resolve(true)
            }, 5)
            const timer = setTimeout(() => timeout.resolve(false), MARKER_LIMIT)
            const found = await Promise.race([marker.promise, timeout.promise])
            clearInterval(poll)
            clearTimeout(timer)
            ftruncateSync(fd, Buffer.byteLength(text))
            closeSync(fd)
            if (!found)
              throw new Error("index.ts did not write its marker within 5 s: the import of helper.ts never settled")
          }
          if (row.whole) return replace(folder, { "helper.ts": after }, held)
          await held(file, after)
        },
        unexpectedWarning,
        () => changes++,
      )
      using _sources = { [Symbol.dispose]: sources.dispose }
      const first = sources.read(where.entries[0]!)
      if (row.whole) expect((await first).module).toMatchObject({ default: "before" })
      if (!row.whole) await expect(first).rejects.toThrow("Unterminated string literal")
      expect(watched).toBe(true)
      expect(changes).toBe(1)
      expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "after" })
    })
  })

  // A watch can fail (the loader interrupts it) while another of the read's watches is still arming. The read settles only
  // after every watch it started settled and the snapshots were compared, so the write the late watch missed is reported
  // before the read settles, whatever the failed watch made the read return.
  test("a read whose watch fails reports a change that a later watch missed before it settles", async () => {
    await using where = await plugins("plugin")
    const folder = path.join(where.root, "plugin")
    const loaded = path.join(folder, "loaded")
    await layout(folder, {
      "index.ts": `import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(loaded)}, "")
export { default } from "./helper.ts"`,
      "helper.ts": 'export default "before"',
    })
    const failed = Promise.withResolvers<void>()
    let changes = 0
    const sources = createPluginSources(
      async (file) => {
        if (file === path.join(folder, "index.ts")) {
          // Fail once the plugin was evaluated, so the read is already waiting on this watch.
          while (!(await Bun.file(loaded).exists())) await new Promise((resolve) => setTimeout(resolve, 5))
          await new Promise((resolve) => setTimeout(resolve, 20))
          failed.resolve()
          throw new Error("watch interrupted")
        }
        if (file !== path.join(folder, "helper.ts")) return
        await failed.promise
        await new Promise<void>((resolve) => setImmediate(resolve))
        await replace(folder, { "helper.ts": 'export default "after"' })
      },
      unexpectedWarning,
      () => changes++,
    )
    using _sources = { [Symbol.dispose]: sources.dispose }
    const seen = await sources.read(where.entries[0]!).then(
      () => changes,
      () => changes,
    )
    expect(seen).toBe(1)
  })

  test("C2 an own edit keeps an optional require's package and skips unchanged misses", async () => {
    await using where = await plugins("a")
    const entry = where.entries[0]!
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    let changes = 0
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => changes++)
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
    expect(changes).toBe(1)
    expect(await read()).toBe("installed")
  })

  test("an own importer with its own manifest skips the install target above the plugin", async () => {
    await using where = await plugins("plugin")
    const watched: string[] = []
    const sources = createPluginSources(async (file) => {
      watched.push(file)
    }, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, warn, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
      () => {},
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

  // The parent's own preload (through BUN_OPTIONS, which the child inherits) reports the environment the child ran with:
  // the folder's .env never reaches it, and it runs as Bun even when Orbit is a compiled binary (class 10).
  test("D5 the child ignores local preloads and environment files", async () => {
    await using where = await plugins("plugin")
    const marker = path.join(where.root, "marker")
    const seen = path.join(where.root, "seen.json")
    await layout(path.join(where.root, "plugin"), {
      "index.ts": fallback("dep"),
      "bunfig.toml": 'preload = ["./evil.ts"]',
      "evil.ts": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran")`,
      ".env": "PLUGIN_TEST=local",
      "probe.ts": `import { writeFileSync } from "node:fs"
        writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ env: process.env.PLUGIN_TEST ?? null, bun: process.env.BUN_BE_BUN ?? null }))`,
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    const before = starts()
    const read = () => Effect.promise(() => sources.read(where.entries[0]!))
    expect((await Effect.runPromise(withEnv({ BUN_OPTIONS: "--preload=./probe.ts" }, read))).module).toMatchObject({
      default: "fallback",
    })
    expect(starts()).toBe(before + 1)
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(await Bun.file(seen).json()).toEqual({ env: null, bun: "1" })
  })

  // A preload the parent hands the child through BUN_OPTIONS replaces what the child prints, so each row gives recheck
  // an answer a real child could give only by accident. An answer counts only as an absolute path of a file, and a
  // pass whose output does not decode to one answer per miss, or that exits non-zero, leaves every miss missing with one
  // warning (class 7).
  test.each([
    { name: "an absolute file", answer: (file: string) => file, found: true },
    { name: "a relative path", answer: () => path.relative(process.cwd(), path.join(import.meta.dir, "../package.json")) },
    { name: "a folder", answer: (file: string) => path.dirname(file) },
    { name: "a file that is not there", answer: (file: string) => `${file}.gone` },
    { name: "too few answers", answer: undefined, warned: true },
    { name: "a non-zero exit", answer: (file: string) => file, exit: true, warned: true },
  ])("recheck takes $name only as the child's answer allows", async (row) => {
    await using where = await plugins("a")
    const importer = fileURLToPath(where.entries[0]!)
    const folder = path.dirname(importer)
    await layout(folder, install)
    const file = path.join(folder, "node_modules/dep/index.js")
    await layout(folder, {
      "forge.ts": `const log = console.log
        console.log = () => log(${JSON.stringify(JSON.stringify(row.answer ? [row.answer(file)] : []))})
        ${row.exit ? "process.exitCode = 1" : ""}`,
    })
    const warnings: unknown[] = []
    const answers = await Effect.runPromise(
      withEnv({ BUN_OPTIONS: "--preload=./forge.ts" }, () =>
        Effect.promise(() =>
          recheck([{ specifier: "dep", importer, kind: "dynamic-import" }], {
            warn: (message, fields) => warnings.push({ message, fields }),
          }),
        ),
      ),
    )
    expect(answers).toEqual([row.found ? file : undefined])
    expect(answers).toHaveLength(1)
    expect(warnings).toEqual(
      row.warned ? [{ message: expect.any(String), fields: { count: 1, reason: "nonzero exit or invalid response" } }] : [],
    )
  })

  // A child's answer is used only when it is a file inside a package folder of the miss, by its real path (class 4).
  test("refresh takes an answer only inside a package folder of the miss", async () => {
    await using where = await plugins("a", "outside")
    const folder = path.join(where.root, "a")
    const importer = path.join(folder, "index.ts")
    await layout(folder, install)
    await layout(where.root, { "outside/node_modules/dep/index.js": 'export default "outside"' })
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const miss = { specifier: "dep", importer, kind: "dynamic-import" as const }
    expect(refresh(miss, path.join(where.root, "outside/node_modules/dep/index.js"))).toBe(false)
    expect(refresh(miss, path.join(folder, "node_modules/dep/index.js"))).toBe(true)
  })

  // The child's answer opens the folder listings to the parent's own resolver, and only the parent's own answer resolves
  // a miss: a file of the package that the import does not reach leaves the miss recorded, so it is asked about again.
  test("an answer the parent's resolver does not reach keeps the miss", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const entry = where.entries[0]!
    await layout(folder, { "index.ts": fallback("opt"), "node_modules/other/index.js": "export {}" })
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const graph: PackageGraph = { files: new Map(), misses: new Map() }
    const read = async () => (await (await prepareSource(entry, () => {}, graph, () => {})).load()) as { default: string }
    expect((await read()).default).toBe("fallback")
    const required = path.join(folder, "node_modules/opt/r.cjs")
    await layout(folder, {
      "node_modules/opt/package.json": '{"exports":{"require":"./r.cjs"}}',
      "node_modules/opt/r.cjs": 'module.exports = "installed"',
      "forge.ts": `const log = console.log
        console.log = () => log(${JSON.stringify(JSON.stringify([required]))})`,
    })
    const second = await Effect.runPromise(
      withEnv({ BUN_OPTIONS: "--preload=./forge.ts" }, () => Effect.promise(read)),
    )
    expect(second.default).toBe("fallback")
    expect([...graph.misses.values()].map((miss) => miss.specifier)).toEqual(["opt"])
  })

  // Only the packages inside the plugin's folder are scanned: a package Bun finds above it loads, and nothing of it is
  // read for the graph (class 4).
  test("a package found above the plugin folder loads but is never scanned", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(where.root, {
      "node_modules/up/package.json": manifest,
      "node_modules/up/index.js": fallback("dep"),
    })
    await layout(folder, { "index.ts": 'export { default } from "up"' })
    const real = register(folder)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const graph: PackageGraph = { files: new Map(), misses: new Map() }
    const prepared = await prepareSource(where.entries[0]!, () => {}, graph, unexpectedWarning)
    expect(await prepared.load()).toMatchObject({ default: "fallback" })
    expect([...graph.files.keys()]).toEqual([])
    expect(graph.misses.size).toBe(0)
  })

  // Bun can keep naming a package file after it was deleted, from what it read of the folder before. The scan skips a
  // file that is not there and leaves the import to the loader, which still holds the module it evaluated.
  test("a package file Bun still names after it was deleted is left to the loader", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "index.ts": 'export { default } from "kept"',
      "node_modules/kept/package.json": manifest,
      "node_modules/kept/index.js": 'export default "kept"',
    })
    const first = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _first = { [Symbol.dispose]: first.dispose }
    expect((await first.read(where.entries[0]!)).module).toMatchObject({ default: "kept" })
    await rm(path.join(folder, "node_modules/kept/index.js"))
    expect(Bun.resolveSync("kept", folder)).toBe(path.join(folder, "node_modules/kept/index.js"))
    const second = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _second = { [Symbol.dispose]: second.dispose }
    expect((await second.read(where.entries[0]!)).module).toMatchObject({ default: "kept" })
  })

  // A miss the child answered in one pass is not asked about again in the same read, even when the package that missed it
  // changed while the child ran and is scanned again. The forced moment: a preload rewrites the package at the child's
  // exit, after it answered.
  test("a miss checked in a read is not checked again when its package changes during the read", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const lib = path.join(folder, "node_modules/lib/index.js")
    const source = 'export default { one: await import("one").then((m) => m.default, () => "fallback"), two: await import("two").then((m) => m.default, () => "fallback") }'
    await layout(folder, {
      "index.ts": 'export { default } from "lib"',
      "node_modules/lib/package.json": manifest,
      "node_modules/lib/index.js": source,
      "node_modules/lib/touch.ts": `import { writeFileSync } from "node:fs"
        process.on("exit", () => writeFileSync(${JSON.stringify(lib)}, ${JSON.stringify(`${source}\n// changed`)}))`,
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: { one: "fallback", two: "fallback" } })
    await layout(folder, {
      "node_modules/one/package.json": manifest,
      "node_modules/one/index.js": 'export default "installed"',
      "node_modules/two/package.json": manifest,
    })
    const before = starts()
    const second = await Effect.runPromise(
      withEnv({ BUN_OPTIONS: "--preload=./touch.ts" }, () => Effect.promise(() => sources.read(where.entries[0]!))),
    )
    expect(second.module).toMatchObject({ default: { one: "installed", two: "fallback" } })
    expect(starts()).toBe(before + 1)
  })

  // The scan reads the imports the loader can evaluate: a dynamic import in code that never runs is not a miss. The
  // second scan, which finds require calls, keeps only those.
  test("an import in code that never runs starts no child", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "index.ts": 'if (false) await import("never-there")\nexport default "a"',
      "node_modules/other/index.js": "export {}",
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    const before = starts()
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "a" })
    expect(starts()).toBe(before)
  })

  // A require call is found however its name is spelled, also with an escape in the identifier, so the package it
  // misses is asked about once it is installed.
  test("a require spelled with an escape finds the package installed after it", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "index.ts": 'export default (() => { try { return \\u0072equire("dep").default } catch { return "fallback" } })()',
      "node_modules/other/index.js": "export {}",
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "fallback" })
    await layout(folder, install)
    expect((await sources.read(where.entries[0]!)).module).toMatchObject({ default: "installed" })
  })

  // Two misses can take their snapshots of one folder before and after a child ran: an own require of `b` recorded on an
  // earlier read, and an import of `b` by a package the child found. The forced moment: a preload writes `b` at the exit
  // of the first child of the read. The next read looks again, so the own require finds `b` (only `require` reaches it).
  test("V6 a folder two misses saw differently in one read is read again", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const b = path.join(folder, "node_modules/b")
    const writer = path.join(where.root, "write-b.ts")
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/index.js": "export {}",
      "index.ts": `const b = (() => { try { return require("b") } catch { return "fallback" } })()
        const a = await import("a").then((m) => m.default, () => "fallback")
        export default { a, b }`,
    })
    await layout(where.root, {
      "write-b.ts": `import { mkdirSync, writeFileSync } from "node:fs"
        process.on("exit", () => {
          mkdirSync(${JSON.stringify(b)}, { recursive: true })
          writeFileSync(${JSON.stringify(path.join(b, "package.json"))}, '{"exports":{"require":"./r.cjs"}}')
          writeFileSync(${JSON.stringify(path.join(b, "r.cjs"))}, 'module.exports = "installed"')
        })`,
    })
    let changes = 0
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => changes++)
    using _sources = { [Symbol.dispose]: sources.dispose }
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: { a: "fallback", b: "fallback" } })
    await layout(folder, {
      "node_modules/a/package.json": manifest,
      "node_modules/a/index.js": fallback("b"),
    })
    const preload = `--preload=${writer.replaceAll("\\", "/")}`
    expect(await Effect.runPromise(withEnv({ BUN_OPTIONS: preload }, () => Effect.promise(read)))).toMatchObject({
      default: { a: "fallback", b: "fallback" },
    })
    expect(changes).toBe(1)
    expect(await read()).toMatchObject({ default: { a: "fallback", b: "installed" } })
  })

  // The same, when the miss recorded first takes the newer snapshot. The forced moment: the loader's watch of the
  // plugin's helper, which the read sets up while it scans, writes `x` after the read decided which misses to ask about.
  test("V6 a folder two misses saw differently is read again whichever miss saw it first", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const helper = path.join(folder, "sub/helper.ts")
    const x = path.join(folder, "node_modules/x")
    let armed = false
    let changes = 0
    const sources = createPluginSources(async (file) => {
      if (!armed || file !== helper) return
      armed = false
      mkdirSync(x, { recursive: true })
      writeFileSync(path.join(x, "package.json"), '{"exports":{"require":"./r.cjs"}}')
      writeFileSync(path.join(x, "r.cjs"), 'module.exports = "installed"')
    }, unexpectedWarning, () => changes++)
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/index.js": "export {}",
      "sub/helper.ts": 'export const a = await import("x").then((m) => m.default, () => "fallback")',
      "index.ts": `import { a } from "./sub/helper.ts"
        const b = (() => { try { return require("x") } catch { return "fallback" } })()
        export default { a, b }`,
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: { a: "fallback", b: "fallback" } })
    // Only the helper's import watches sub/node_modules/x, so only that miss is asked about on the next read.
    await mkdir(path.join(folder, "sub/node_modules/x"), { recursive: true })
    armed = true
    expect(await read()).toMatchObject({ default: { a: "fallback", b: "fallback" } })
    expect(armed).toBe(false)
    expect(changes).toBe(1)
    expect(await read()).toMatchObject({ default: { a: "fallback", b: "installed" } })
  })

  // Two misses that watch one folder and saw it alike leave the read as it was: a read with nothing changed returns what
  // the last read loaded, and asks no child.
  test("two misses that saw a folder alike leave an unchanged read as it was", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/index.js": "export {}",
      "index.ts": `const b = (() => { try { return require("b") } catch { return "fallback" } })()
        export default [b, await import("b").then((m) => m.default, () => "fallback")]`,
    })
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    const first = await sources.read(where.entries[0]!)
    expect(first.module).toMatchObject({ default: ["fallback", "fallback"] })
    const before = starts()
    expect(await sources.read(where.entries[0]!)).toBe(first)
    expect(starts()).toBe(before)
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
          const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
          }, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
      }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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

  // One file can import a name and require it. Each kind is a miss of its own, so a package that only its require entry
  // reaches is found for the require even while the import still misses it.
  test("an own file that imports and requires one missing name finds the require-only install", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
    using _sources = { [Symbol.dispose]: sources.dispose }
    await layout(folder, {
      "package.json": '{"type":"module"}',
      "node_modules/other/index.js": "export {}",
      "index.ts": `const imported = await import("opt").then((m) => m.default, () => "fallback")
const required = (() => { try { return require("opt") } catch { return "fallback" } })()
export default { imported, required }`,
    })
    const read = async () => (await sources.read(where.entries[0]!)).module
    expect(await read()).toMatchObject({ default: { imported: "fallback", required: "fallback" } })
    await layout(folder, {
      "node_modules/opt/package.json": '{"exports":{"require":"./r.cjs"}}',
      "node_modules/opt/r.cjs": 'module.exports = "installed"',
    })
    expect(await read()).toMatchObject({ default: { imported: "fallback", required: "installed" } })
  })

  // An import is looked up with the import conditions, so the scan reads the entry the loader evaluates and not the
  // package's require entry.
  test("a package with an import and a require entry reads the install its import entry missed", async () => {
    await using where = await plugins("a")
    const folder = path.join(where.root, "a")
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
    }, unexpectedWarning, () => {})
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
    const sources = createPluginSources(async () => {}, unexpectedWarning, () => {})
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
