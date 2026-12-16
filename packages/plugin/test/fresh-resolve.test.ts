import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { folders, packageFolders, register, rescues, unregister } from "../src/fresh-resolve.bun"

async function layout() {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), "orbit-fresh-resolve-")))
  const plugin = path.join(root, "plugin")
  const outside = path.join(root, "outside")
  const link = path.join(root, "link")
  const type = process.platform === "win32" ? "junction" : "dir"
  await mkdir(plugin)
  await mkdir(outside)
  await symlink(outside, path.join(plugin, "escape"), type)
  await symlink(plugin, link, type)
  await Bun.write(path.join(plugin, "index.ts"), "")
  await Bun.write(path.join(outside, "index.ts"), "")
  return { root, plugin, link, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) }
}

describe("the registered folder of a local plugin", () => {
  test.each([
    { name: "inside", file: "plugin/index.ts", rescued: true },
    { name: "outside", file: "outside/index.ts", rescued: false },
    { name: "through a link out", file: "plugin/escape/index.ts", rescued: false },
    { name: "registered through a link", file: "plugin/index.ts", rescued: true, via: "link" },
    ...(process.platform === "win32"
      ? [{ name: "registered in another case", file: "plugin/index.ts", rescued: true, via: "upper" }]
      : []),
  ])("$name", async (row) => {
    await using where = await layout()
    const real = register(
      row.via === "link" ? where.link : row.via === "upper" ? where.plugin.toUpperCase() : where.plugin,
    )!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    expect(folders()).toContain(real)
    const file = path.join(where.root, row.file)
    expect(rescues(file)).toBe(row.rescued)
    expect(packageFolders("dep", file)).toEqual(row.rescued ? [path.join(where.plugin, "node_modules/dep")] : [])
  })

  test("nested package candidates run nearest first and stop at the registered folder", async () => {
    await using where = await layout()
    const real = register(where.plugin)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const folder = path.join(where.plugin, "node_modules/a")
    const file = path.join(folder, "index.js")
    await Bun.write(file, "")
    await Bun.write(path.join(folder, "package.json"), "{}")
    expect(packageFolders("@scope/dep/sub", file)).toEqual(
      [folder, path.dirname(folder), where.plugin].map((at) => path.join(at, "node_modules/@scope/dep")),
    )
    for (const name of ["..", "dep\\..\\..\\..\\evil", "@scope/../../../evil"])
      expect(packageFolders(name, file)).toEqual([])
  })

  // A registered folder can be the root of the file system: the walk ends there instead of asking for the root's parent,
  // which is the root again.
  test("a folder registered at the root of the file system ends the walk at the root", async () => {
    await using where = await layout()
    const top = path.parse(where.plugin).root
    const real = register(top)!
    using _registered = { [Symbol.dispose]: () => unregister(real) }
    const candidates = packageFolders("dep", path.join(where.plugin, "index.ts"))
    expect(candidates[0]).toBe(path.join(where.plugin, "node_modules", "dep"))
    expect(candidates.at(-1)).toBe(path.join(top, "node_modules", "dep"))
    expect(candidates).toHaveLength(path.relative(top, where.plugin).split(path.sep).length + 1)
  })
})
