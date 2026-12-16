import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Bun keeps what it read of a node_modules for the life of the process, so a package added to one it has already looked
// in is not found by a later import (FU-M5-024). The fallback resolver of a local plugin finds it, and only for an
// importer whose real path is inside a folder the loader registered once the plugin passed its trust and restriction
// gates (classes 1, 4 and 10). The resolver's cache and its registry are process-wide, so each row runs in a child
// `bun` of its own, with a deadline: the child registers the folder, looks the package up once while it is missing,
// installs it, and asks the fallback.
const module = path.join(import.meta.dir, "..", "src", "fresh-resolve.bun.ts")
const child = `
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { register, resolve } from ${JSON.stringify(module)}
const row = JSON.parse(process.argv[2])
register(row.folder)
const dir = path.dirname(realpathSync.native(row.importer))
function native(name) {
  try {
    return Bun.resolveSync(name, dir)
  } catch {
    return null
  }
}
// The first look, from the folder the import will look from.
if (native(row.specifier)) {
  console.log(JSON.stringify({ error: "found before the install" }))
  process.exit(1)
}
function write(files) {
  for (const file of Object.keys(files)) {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, files[file])
  }
}
const check = () => resolve(row.specifier, row.importer, row.kind) ?? null
const result = {}
if (row.midway) {
  write(row.midway)
  result.midway = check()
  native(row.specifier)
}
write(row.install)
const resolved = check()
if (row.hidden) result.visible = native(row.hidden)
const imported = row.load
  ? await import(row.importer).then((module) => module.default, (error) => String(error))
  : undefined
console.log(JSON.stringify({ ...result, resolved: resolved && realpathSync.native(resolved), imported }))
`

type Layout = {
  root: string
  plugin: string
}

type Row = {
  name: string
  // The folder handed to `register`, the importer handed to `resolve` (and imported), the specifier, and the files the
  // install writes, all from the layout.
  folder: (layout: Layout) => string
  importer: (layout: Layout) => string
  specifier: string
  kind?: Bun.ImportKind
  // A failed recheck must not reveal even this present file to Bun's cached lookup.
  hidden?: string
  midway?: (layout: Layout) => Record<string, string>
  install: (layout: Layout) => Record<string, string>
  // Files the layout holds before the child starts, beside those every layout holds.
  before?: (layout: Layout) => Record<string, string>
  load?: boolean
  // The real path `resolve` returns, or null when the fallback leaves the native error as it was.
  resolved: (layout: Layout) => string | null
  imported?: string | RegExp
  platform?: NodeJS.Platform
}

// Every layout holds a plugin folder whose node_modules already holds another package, an importer of the package in
// it, a folder outside it laid out the same way, a link in the plugin folder that leads to that outside folder, and a
// link beside the plugin folder that leads to it.
async function layout(): Promise<Layout & AsyncDisposable> {
  const root = await mkdtemp(path.join(tmpdir(), "orbit-fresh-resolve-"))
  const plugin = path.join(root, "plugin")
  const files = {
    [path.join(plugin, "package.json")]: JSON.stringify({ name: "p", type: "module", main: "main.js" }),
    [path.join(plugin, "main.js")]: 'export default "plugin main"',
    [path.join(plugin, "node_modules", "other", "index.js")]: "export {}",
    [path.join(root, "outside", "package.json")]: JSON.stringify({ name: "o", type: "module" }),
    [path.join(root, "outside", "node_modules", "other", "index.js")]: "export {}",
  }
  await Promise.all(
    Object.entries(files).map(async ([file, text]) => {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    }),
  )
  const type = process.platform === "win32" ? "junction" : "dir"
  await symlink(path.join(root, "outside"), path.join(plugin, "escape"), type)
  await symlink(plugin, path.join(root, "link"), type)
  return { root, plugin, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) }
}

const dep = (folder: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([file, text]) => [path.join(folder, "node_modules", file), text]))

// A package beside the plugin folder, which a name holding `..` or a backslash reaches when it is joined into the
// plugin's node_modules. Bun's own lookup joins it too, but it kept the old listing from the first look.
const evil = (where: Layout) => ({
  [path.join(where.root, "evil", "package.json")]: JSON.stringify({ name: "evil", type: "module", main: "evil.js" }),
  [path.join(where.root, "evil", "evil.js")]: 'export default "evil"',
})

const main = (folder: string) =>
  dep(folder, {
    "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
    "dep/main.js": 'export default "installed"',
  })

const run = async (row: Row) => {
  await using where = await layout()
  await Promise.all(
    Object.entries(row.before?.(where) ?? {}).map(async ([file, text]) => {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, text)
    }),
  )
  const importerFile = row.importer(where)
  await mkdir(path.dirname(importerFile), { recursive: true })
  const specifier = JSON.stringify(row.specifier)
  await writeFile(
    importerFile,
    row.kind === "require-call"
      ? `export default require(${specifier}).default`
      : `export { default } from ${specifier}`,
  )
  const script = path.join(where.root, "child.ts")
  await writeFile(script, child)
  const input = JSON.stringify({
    folder: row.folder(where),
    importer: importerFile,
    specifier: row.specifier,
    kind: row.kind,
    hidden: row.hidden,
    midway: row.midway?.(where),
    install: row.install(where),
    load: row.load ?? false,
  })
  const proc = Bun.spawn([process.execPath, script, input], {
    cwd: where.root,
    stdout: "pipe",
    stderr: "pipe",
    // The deadline of the row, 10 s inside the package's stall limit (docs/known-failures.md, stall-limits-packages): a
    // resolver that loops is killed, and the row fails on its exit.
    timeout: STALL_LIMIT.plugin - 10_000,
  })
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect({ exit, stderr: exit === 0 ? "" : stderr }).toEqual({ exit: 0, stderr: "" })
  const result = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")
  if (row.midway) expect(result.midway).toBeNull()
  if (row.hidden) expect(result.visible).toBeNull()
  const expected = row.resolved(where)
  expect(result.resolved).toBe(expected === null ? null : realpathSync.native(expected))
  if (row.imported instanceof RegExp) expect(String(result.imported)).toMatch(row.imported)
  else if (row.imported !== undefined) expect(result.imported).toBe(row.imported)
}

const rows = (items: Row[]) => items.filter((row) => !row.platform || row.platform === process.platform)

describe("the fresh resolver of a local plugin", () => {
  const local = {
    folder: (where: Layout) => where.plugin,
    importer: (where: Layout) => path.join(where.plugin, "index.ts"),
    specifier: "dep",
  }
  test.each(
    rows([
      ...[
        { specifier: "dep", main: "main.js" },
        { specifier: "dep", main: "lib/main.js" },
        { specifier: "@scope/dep", main: "main.js" },
      ].map(
        (item): Row => ({
          ...local,
          name: `${item.specifier} with ${item.main} written after package.json`,
          specifier: item.specifier,
          midway: (where) =>
            dep(where.plugin, {
              [`${item.specifier}/package.json`]: JSON.stringify({ type: "module", main: item.main }),
            }),
          install: (where) => dep(where.plugin, { [`${item.specifier}/${item.main}`]: 'export default "installed"' }),
          load: true,
          resolved: (where) => path.join(where.plugin, "node_modules", item.specifier, item.main),
          imported: "installed",
        }),
      ),
      {
        ...local,
        name: "the first native look already saw the half-installed package",
        before: (where) => dep(where.plugin, { "dep/package.json": '{"type":"module","main":"main.js"}' }),
        install: (where) => dep(where.plugin, { "dep/main.js": 'export default "installed"' }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "main.js"),
        imported: "installed",
      },
      {
        ...local,
        name: "a half-installed package stays missing",
        hidden: "dep/package.json",
        midway: (where) => dep(where.plugin, { "dep/package.json": '{"type":"module","main":"main.js"}' }),
        install: () => ({}),
        resolved: () => null,
      },
      {
        ...local,
        name: "a main outside the package is refused",
        install: (where) => ({
          ...evil(where),
          ...dep(where.plugin, { "dep/package.json": '{"main":"../../../evil/evil.js"}' }),
        }),
        resolved: () => null,
      },
      {
        ...local,
        name: "a pattern export matches the requested subpath",
        specifier: "dep/sub",
        midway: (where) =>
          dep(where.plugin, { "dep/package.json": '{"type":"module","exports":{"./*":"./lib/*.js"}}' }),
        install: (where) => dep(where.plugin, { "dep/lib/sub.js": 'export default "sub"' }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "lib", "sub.js"),
        imported: "sub",
      },
      {
        ...local,
        name: "the longest pattern prefix uses nested conditions in declaration order",
        specifier: "dep/lib/sub",
        midway: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({
              type: "module",
              exports: {
                "./*": "./other/*.js",
                "./lib/*": { import: [{ browser: "./web/*.js" }, { default: "./*.js", bun: "./bun/*.js" }] },
              },
            }),
          }),
        install: (where) => dep(where.plugin, { "dep/sub.js": 'export default "sub"' }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "sub.js"),
        imported: "sub",
      },
      {
        ...local,
        name: "the next active condition wins when a nested map has no active target",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({
              type: "module",
              exports: { ".": { bun: { browser: "./web.js" }, import: "./import.js" } },
            }),
            "dep/import.js": 'export default "import"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "import.js"),
        imported: "import",
      },
      {
        ...local,
        name: "a subpath without exports finds the folder index",
        specifier: "dep/lib",
        midway: (where) => dep(where.plugin, { "dep/package.json": '{"type":"module"}' }),
        install: (where) => dep(where.plugin, { "dep/lib/index.ts": 'export default "lib"' }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "lib", "index.ts"),
        imported: "lib",
      },
      {
        ...local,
        name: "a require call finds a require-only export",
        kind: "require-call",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": '{"type":"module","exports":{"require":"./require.js"}}',
            "dep/require.js": 'export default "required"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "require.js"),
        imported: "required",
      },
      {
        ...local,
        name: "an unmatched export blocks main",
        hidden: "dep/sub",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": '{"exports":{"./sub":"./sub.js"},"main":"main.js"}',
            "dep/main.js": 'export default "hidden"',
            "dep/sub.js": 'export default "sub"',
          }),
        resolved: () => null,
      },
    ]),
  )("rechecks a missing package: $name", run)

  test.each(
    rows([
      {
        name: "an importer inside the registered folder is rescued",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) => main(where.plugin),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "main.js"),
        imported: "installed",
      },
      {
        // The control: the same install beside a folder nothing registered stays unfound, as Bun leaves it.
        name: "an importer outside the registered folder is not rescued",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.root, "outside", "index.ts"),
        specifier: "dep",
        install: (where) => main(path.join(where.root, "outside")),
        load: true,
        resolved: () => null,
        imported: /Cannot find package 'dep'/,
      },
      {
        name: "a folder registered through a link or junction rescues the importers of its real folder",
        folder: (where) => path.join(where.root, "link"),
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) => main(where.plugin),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "main.js"),
        imported: "installed",
      },
      {
        name: "an importer whose real path leaves the registered folder through a link is not rescued",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "escape", "index.ts"),
        specifier: "dep",
        install: (where) => main(path.join(where.root, "outside")),
        load: true,
        resolved: () => null,
        imported: /Cannot find package 'dep'/,
      },
      {
        // The package is added both to the node_modules of the importer's own package, which Bun has looked in, and to
        // the plugin's: the nearer one is found, as Bun would find it.
        name: "an importer in the plugin's node_modules finds the nearest copy of a package added to two",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "node_modules", "a", "index.js"),
        before: (where) => ({
          [path.join(where.plugin, "node_modules", "a", "package.json")]: JSON.stringify({ name: "a", type: "module" }),
          [path.join(where.plugin, "node_modules", "a", "node_modules", "other", "index.js")]: "export {}",
        }),
        specifier: "dep",
        install: (where) => ({
          ...main(where.plugin),
          ...dep(path.join(where.plugin, "node_modules", "a"), {
            "dep/package.json": JSON.stringify({ name: "dep", type: "module", main: "main.js" }),
            "dep/main.js": 'export default "nearest"',
          }),
        }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "a", "node_modules", "dep", "main.js"),
        imported: "nearest",
      },
      {
        // A nearer folder of the name that holds no package.json (an install still writing it) is passed over, as Bun
        // passes it over, for the package further up that has one.
        name: "a nearer folder of the name without a package.json is passed over for the package above it",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "node_modules", "a", "index.js"),
        before: (where) => ({
          [path.join(where.plugin, "node_modules", "a", "package.json")]: JSON.stringify({ name: "a", type: "module" }),
          [path.join(where.plugin, "node_modules", "a", "node_modules", "dep", "README.md")]: "not yet installed",
        }),
        specifier: "dep",
        install: (where) => main(where.plugin),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "main.js"),
        imported: "installed",
      },
      {
        name: "a folder registered in another case rescues the importers of its real folder",
        platform: "win32",
        folder: (where) => where.plugin.toUpperCase(),
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) => main(where.plugin),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "main.js"),
        imported: "installed",
      },
      {
        // The walk up from the importer ends at the root of the file system, the last folder it looks in, and a name in
        // none of them keeps the native error.
        name: "a folder registered at the root of the file system ends the walk at the root",
        folder: (where) => path.parse(where.root).root,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "orbit-fresh-resolve-absent",
        install: () => ({}),
        resolved: () => null,
      },
    ]),
  )("rescues only importers inside a registered folder: $name", run)

  test.each(
    rows([
      {
        name: "a scoped package by its main",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "@scope/dep",
        install: (where) =>
          dep(where.plugin, {
            "@scope/dep/package.json": JSON.stringify({ name: "@scope/dep", type: "module", main: "lib/main.js" }),
            "@scope/dep/lib/main.js": 'export default "scoped"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "@scope", "dep", "lib", "main.js"),
        imported: "scoped",
      },
      {
        name: "a subpath of the exports",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep/sub",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({
              name: "dep",
              type: "module",
              exports: { ".": "./main.js", "./sub": "./lib/sub.js" },
            }),
            "dep/main.js": 'export default "main"',
            "dep/lib/sub.js": 'export default "sub"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "lib", "sub.js"),
        imported: "sub",
      },
      {
        name: "the bun condition of the exports before import and default",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({
              name: "dep",
              type: "module",
              exports: { ".": { bun: "./bun.js", import: "./import.js", default: "./default.js" } },
              main: "main.js",
            }),
            "dep/bun.js": 'export default "bun"',
            "dep/import.js": 'export default "import"',
            "dep/default.js": 'export default "default"',
            "dep/main.js": 'export default "main"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "bun.js"),
        imported: "bun",
      },
      {
        name: "the index when there is no main and no exports",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({ name: "dep", type: "module" }),
            "dep/index.js": 'export default "index"',
          }),
        load: true,
        resolved: (where) => path.join(where.plugin, "node_modules", "dep", "index.js"),
        imported: "index",
      },
      {
        name: "a package with no main, no exports and no index keeps the native error",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({ name: "dep", type: "module" }),
            "dep/lib.js": 'export default "unreachable"',
          }),
        load: true,
        resolved: () => null,
        imported: /Cannot find (package|module) 'dep'/,
      },
      {
        name: "a package whose exports is not an object keeps the native error",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) =>
          dep(where.plugin, {
            "dep/package.json": JSON.stringify({ name: "dep", type: "module", exports: 42 }),
            "dep/lib.js": 'export default "unreachable"',
          }),
        load: true,
        resolved: () => null,
        imported: /Cannot find (package|module) 'dep'/,
      },
      {
        name: "a package.json that is not JSON keeps the native error",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep",
        install: (where) =>
          dep(where.plugin, { "dep/package.json": "{", "dep/lib.js": 'export default "unreachable"' }),
        load: true,
        resolved: () => null,
        imported: /dep/,
      },
      {
        // Joined into node_modules, `..` names the plugin's own package.json, whose main is there.
        name: "the name .. is refused before any join",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "..",
        install: () => ({}),
        resolved: () => null,
      },
      {
        // Joined into node_modules on Windows, the name leads to the package beside the plugin folder.
        name: "a name holding a backslash is refused before any join",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "dep\\..\\..\\..\\evil",
        install: evil,
        resolved: () => null,
      },
      {
        name: "a scoped name holding .. is refused before any join",
        folder: (where) => where.plugin,
        importer: (where) => path.join(where.plugin, "index.ts"),
        specifier: "@scope/../../../evil",
        install: evil,
        resolved: () => null,
      },
    ]),
  )("chooses the entry from exports, main and index, and refuses a name that is not a package name: $name", run)
})

// The fresh read stands in for Bun's own lookup once Bun has kept a stale listing, so for a package that was missing
// at the first look it must pick the file Bun picks in a process that never looked. One child lays each row out twice:
// in the registered folder after a native miss, where `resolve` answers, and in a control folder Bun has never seen,
// where Bun answers. A row whose stale lookup still finds the package would compare Bun with Bun, so it fails.
const agree = `
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { register, resolve } from ${JSON.stringify(module)}
const rows = JSON.parse(process.argv[2])
function look(specifier, folder, kind) {
  try {
    return kind === "require-call"
      ? createRequire(path.join(folder, "index.js")).resolve(specifier)
      : Bun.resolveSync(specifier, folder)
  } catch {
    return null
  }
}
function write(folder, files) {
  for (const file of Object.keys(files)) {
    const at = path.join(folder, "node_modules", file)
    mkdirSync(path.dirname(at), { recursive: true })
    writeFileSync(at, files[file])
  }
}
const relative = (folder, file) => file && path.relative(folder, file).replaceAll("\\\\", "/")
console.log(JSON.stringify(rows.map((row) => {
  write(row.stale, { "other/index.js": "export {}" })
  writeFileSync(path.join(row.stale, "index.js"), "")
  write(row.control, { "other/index.js": "export {}" })
  register(row.stale)
  look(row.specifier, row.stale, row.kind)
  write(row.stale, row.files)
  const stale = look(row.specifier, row.stale, row.kind)
  const fresh = resolve(row.specifier, path.join(row.stale, "index.js"), row.kind) ?? null
  write(row.control, row.files)
  return { stale, fresh: relative(row.stale, fresh), bun: relative(row.control, look(row.specifier, row.control, row.kind)) }
})))
`

type Agreement = {
  name: string
  specifier: string
  kind?: Bun.ImportKind
  // Files under node_modules, the package's own under `opt/`.
  files: Record<string, string>
  // The file both pick, under node_modules, or null when Bun finds nothing.
  picks: string | null
  // What Bun picks where the fresh read, which answers only from the package's folder, differs.
  bun?: string
}

const pkg = (manifest: unknown, files: Record<string, string>) => ({
  "opt/package.json": typeof manifest === "string" ? manifest : JSON.stringify(manifest),
  ...Object.fromEntries(Object.entries(files).map(([file, text]) => [`opt/${file}`, text])),
})

const agreements: Agreement[] = [
  {
    name: "a manifest that is an array",
    specifier: "opt",
    files: pkg("[]", { "index.js": "" }),
    picks: "opt/index.js",
  },
  { name: "a manifest that is null", specifier: "opt", files: pkg("null", { "index.js": "" }), picks: "opt/index.js" },
  {
    name: "a main that is not a string",
    specifier: "opt",
    files: pkg({ main: 5 }, { "5.js": "", "index.js": "" }),
    picks: "opt/index.js",
  },
  {
    // Bun looks for a file of the name before the package folder; the fresh read answers only from the package.
    name: "no main, beside a file named for the package",
    specifier: "opt",
    files: { ...pkg({}, { "index.js": "" }), "opt.js": "" },
    picks: "opt/index.js",
    bun: "opt.js",
  },
  {
    name: "an absolute main",
    specifier: "opt",
    files: pkg({ main: "/abs.js" }, { "abs.js": "", "index.js": "" }),
    picks: "opt/index.js",
  },
  {
    name: "exports mixing subpaths and conditions",
    specifier: "opt",
    files: pkg({ exports: { ".": "./a.js", import: "./b.js" } }, { "a.js": "", "b.js": "" }),
    picks: null,
  },
  {
    name: "a subpath of a string export",
    specifier: "opt/sub",
    files: pkg({ exports: "./a.js" }, { "a.js": "", "sub.js": "" }),
    picks: null,
  },
  {
    name: "a pattern with two stars",
    specifier: "opt/a/1/b/*",
    files: pkg({ exports: { "./a/*/b/*": "./x.js" } }, { "x.js": "" }),
    picks: "opt/x.js",
  },
  {
    name: "the longer of two patterns with the same prefix",
    specifier: "opt/lib/a.js",
    files: pkg({ exports: { "./lib/*": "./x/*", "./lib/*.js": "./y/*.js" } }, { "x/a.js": "", "y/a.js": "" }),
    picks: "opt/y/a.js",
  },
  {
    name: "a subpath no longer than the pattern",
    specifier: "opt/lib/.js",
    files: pkg({ exports: { "./lib/*.js": "./y/*.js" } }, { "y/.js": "" }),
    picks: null,
  },
  {
    name: "a subpath the pattern's prefix and suffix overlap in",
    specifier: "opt/a",
    files: pkg({ exports: { "./a*a": "./y/*.js" } }, { "y/.js": "" }),
    picks: null,
  },
  {
    name: "a subpath outside the pattern's prefix",
    specifier: "opt/other/x",
    files: pkg({ exports: { "./lib/*": "./lib/*.js" } }, { "lib/r/x.js": "" }),
    picks: null,
  },
  {
    name: "a subpath that ends with a subpath without a star",
    specifier: "opt/x./a",
    files: pkg({ exports: { "./a": "./a.js" } }, { "a.js": "" }),
    picks: null,
  },
  {
    name: "a subpath outside the pattern's suffix",
    specifier: "opt/a/y",
    files: pkg({ exports: { "./*/x": "./*.js" } }, { "a.js": "" }),
    picks: null,
  },
  {
    name: "a pattern with a suffix",
    specifier: "opt/a.js",
    files: pkg({ exports: { "./*.js": "./dist/*.js" } }, { "dist/a.js": "", "dist/a.js.js": "" }),
    picks: "opt/dist/a.js",
  },
  {
    name: "a target without ./",
    specifier: "opt",
    files: pkg({ exports: "x.js" }, { "x.js": "" }),
    picks: null,
  },
  {
    name: "a target through ..",
    specifier: "opt",
    files: pkg({ exports: "./a/../b.js" }, { "a/index.js": "", "b.js": "" }),
    picks: null,
  },
  {
    name: "a target through .",
    specifier: "opt",
    files: pkg({ exports: "./a/./b.js" }, { "a/b.js": "" }),
    picks: null,
  },
]

describe("the fresh read of a package missing at the first look", () => {
  test("picks what Bun picks in a process that never looked", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orbit-fresh-agree-"))
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) }
    const script = path.join(root, "child.ts")
    await writeFile(script, agree)
    const input = agreements.map((row, index) => ({
      ...row,
      stale: path.join(root, `stale-${index}`),
      control: path.join(root, `control-${index}`),
    }))
    const proc = Bun.spawn([process.execPath, script, JSON.stringify(input)], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: STALL_LIMIT.plugin - 10_000,
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect({ exit, stderr: exit === 0 ? "" : stderr }).toEqual({ exit: 0, stderr: "" })
    const results = JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]")
    expect(agreements.map((row, index) => ({ name: row.name, ...results[index] }))).toEqual(
      agreements.map((row) => ({
        name: row.name,
        stale: null,
        fresh: row.picks && `node_modules/${row.picks}`,
        bun: `node_modules/${row.bun ?? row.picks}`.replace("node_modules/null", "") || null,
      })),
    )
  })
})
