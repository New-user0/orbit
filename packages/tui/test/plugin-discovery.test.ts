import { expect, spyOn, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import path from "node:path"
import {
  discoverPluginTargets,
  localPluginDirectories,
  mergePluginTargets,
  trustedPluginDirectories,
} from "../src/plugin/discovery"
import { themeDirectories, within } from "../src/util/config-directories"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdir } from "./fixture/fixture"

/** The directories read, in order: the user's own, then the project's. */
async function listed(...input: Parameters<typeof trustedPluginDirectories>) {
  const directories = await trustedPluginDirectories(...input)
  return [...directories.own, ...directories.project]
}

test("deduplicates equivalent local plugin targets while retaining the final source", () => {
  const directory = "/project"
  const discovered = { entry: "/project/.orbit/plugins/example", install: true, optional: true }
  const server = { entry: "./.orbit/plugins/example", install: false, optional: true }

  expect(mergePluginTargets([discovered, server], directory)).toEqual([server])
})

test("preserves the first target position when a later source overrides it", () => {
  const first = { entry: "example", install: true, optional: true }
  const other = { entry: "other", install: true, optional: true }
  const configured = { entry: { package: "example", options: { enabled: true } }, install: true, optional: false }

  expect(mergePluginTargets([first, other, configured], "/project")).toEqual([configured, other])
})

test("a project's plugin directories wait for its folder to be trusted and the user's never do", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const app = path.join(project, "packages", "app")
  await mkdir(path.join(project, ".git"), { recursive: true })
  await mkdir(path.join(project, ".orbit", "plugins"), { recursive: true })
  await mkdir(path.join(app, ".orbit", "plugins"), { recursive: true })
  const found = await localPluginDirectories(app, {
    config: path.join(root.path, "config"),
    home: path.join(root.path, "home"),
  })

  expect(await listed(found, false)).toEqual([path.join(root.path, "config", "plugins")])
  expect(await listed(found, true)).toEqual([
    path.join(root.path, "config", "plugins"),
    path.join(project, ".orbit", "plugins"),
    path.join(app, ".orbit", "plugins"),
  ])
})

// Class 3: the terminal UI finds its project's root on its own, and here that is code, while the server decided the
// trust for the folder the terminal UI was started in, code/app (it rejects a marker the walk accepts). Nothing above the
// server's root is read (D7): the server's folder is the one the walk starts from.
test("a plugin directory above the folder the server decided the trust for is left out", async () => {
  await using root = await tmpdir()
  const code = path.join(root.path, "code")
  const app = path.join(code, "app")
  const ui = path.join(app, "packages", "ui")
  await mkdir(path.join(code, ".git"), { recursive: true })
  await Promise.all([code, app, ui].map((folder) => mkdir(path.join(folder, ".orbit", "plugins"), { recursive: true })))
  const global = path.join(root.path, "config", "plugins")
  const found = await localPluginDirectories(ui, { config: path.join(root.path, "config"), home: path.join(root.path, "h") })
  const all = [global, ...[code, app, ui].map((folder) => path.join(folder, ".orbit", "plugins"))]

  expect(await listed(found, true, app)).toEqual([
    global,
    path.join(app, ".orbit", "plugins"),
    path.join(ui, ".orbit", "plugins"),
  ])
  // The control: a server root that is the terminal UI's own leaves the walk as it is.
  expect(await listed(found, true, code)).toEqual(all)
  // A root that only starts with the same letters is not the server's answer for this folder, and nor is one that is not
  // above the start folder, such as the main checkout of a linked worktree: the walk is the terminal UI's own.
  expect(await listed(found, true, path.join(root.path, "code", "ap"))).toEqual(all)
  expect(await listed(found, true, path.join(root.path, "main"))).toEqual(all)
  // And an untrusted project loads none of its own.
  expect(await listed(found, false, app)).toEqual([global])
})

// Class 3, end to end on the disk: a `.git` file that names no repository is a marker to the terminal UI's walk, while the
// server takes the start folder as its project (core `project-git-trust.test.ts`, "stops at a .git file that is no
// good"). With that answer, neither the plugins nor the themes of the folder that holds the `.git` file are read.
test("a .git file that the server rejects does not widen the walk past the server's project", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const app = path.join(project, "app")
  await mkdir(path.join(project, ".orbit", "plugins"), { recursive: true })
  await mkdir(path.join(app, ".orbit", "plugins"), { recursive: true })
  await Bun.write(path.join(project, ".git"), "garbage\n")
  const folders = { config: path.join(root.path, "config"), home: path.join(root.path, "home") }

  const found = await localPluginDirectories(app, folders)
  // The terminal UI's own walk takes the folder with the `.git` file as the root.
  expect(found.root).toBe(project)
  expect(await listed(found, true, app)).toEqual([
    path.join(folders.config, "plugins"),
    path.join(app, ".orbit", "plugins"),
  ])
  const themes = await themeDirectories({ ...folders, cwd: app, project: { decided: app } })
  expect(themes).not.toContain(path.join(project, ".orbit"))
  expect(themes).toContain(path.join(app, ".orbit"))
  // The control: without the server's answer, the walk reaches the folder with the `.git` file.
  expect(await themeDirectories({ ...folders, cwd: app, project: {} })).toContain(path.join(project, ".orbit"))
})

// Class 3 (FU-M4-327), the other direction: git passes over a `.git` folder that holds no repository and takes the folder
// above it, and so does the server (core `project-git-trust.test.ts`, "uses the repository above a .git directory with
// no HEAD"). The terminal UI's own walk stops at the empty folder, so the project's folder is the one the server decided
// trust for whenever that folder holds the start folder (D1). Its plugins and themes are worked out from it.
test("a .git folder the server passes over does not hide the project's outer .orbit", async () => {
  await using root = await tmpdir()
  const clone = path.join(root.path, "clone")
  const sub = path.join(clone, "sub")
  await mkdir(clone, { recursive: true })
  await initRepo(clone)
  await mkdir(path.join(sub, ".git"), { recursive: true })
  await Promise.all(
    [clone, sub].flatMap((folder) =>
      ["plugins", "themes"].map((name) => mkdir(path.join(folder, ".orbit", name), { recursive: true })),
    ),
  )
  const folders = { config: path.join(root.path, "config"), home: path.join(root.path, "home") }
  const global = path.join(folders.config, "plugins")
  const found = await localPluginDirectories(sub, folders)

  // The server's project holds the start folder and lies above the empty `.git`: both `.orbit` folders are read.
  expect(await listed(found, true, clone)).toEqual([
    global,
    path.join(clone, ".orbit", "plugins"),
    path.join(sub, ".orbit", "plugins"),
  ])
  const themes = await themeDirectories({ ...folders, cwd: sub, project: { decided: clone } })
  expect(themes).toContain(path.join(clone, ".orbit"))
  expect(themes).toContain(path.join(sub, ".orbit"))

  // The controls. A server whose project is `sub` gives only `sub`'s. So do a folder that only starts with the same
  // letters as an ancestor, one that does not hold the start folder, and an older server that names no folder.
  for (const decided of [sub, path.join(clone, "su"), path.join(root.path, "main"), undefined]) {
    expect(await listed(found, true, decided)).toEqual([global, path.join(sub, ".orbit", "plugins")])
    const narrow = await themeDirectories({ ...folders, cwd: sub, project: decided === undefined ? {} : { decided } })
    expect(narrow).toContain(path.join(sub, ".orbit"))
    expect(narrow).not.toContain(path.join(clone, ".orbit"))
  }
  // And nothing of the project's before the grant.
  expect(await listed(found, false, clone)).toEqual([global])
})

// Class 1, row 3's stat cell: the walk before the grant asks what the project's `.git` and `.hg` markers are, and nothing
// of its `.orbit` folders, which wait for the grant (§2a step 2). Every question the walks ask of a folder goes through
// `present`, so a spy on it is the stat trace; the grant is the control that the trace sees the project's `.orbit`.
test("no project .orbit folder is stat-ed before the grant", async () => {
  await using root = await tmpdir()
  const clone = path.join(root.path, "clone")
  const sub = path.join(clone, "sub")
  await mkdir(clone, { recursive: true })
  await initRepo(clone)
  await mkdir(path.join(sub, ".git"), { recursive: true })
  await Promise.all([clone, sub].map((folder) => mkdir(path.join(folder, ".orbit", "plugins"), { recursive: true })))
  const project = [clone, sub].map((folder) => path.join(folder, ".orbit"))
  const stated = (calls: unknown[][]) =>
    calls.map((call) => String(call[0])).filter((file) => project.some((directory) => within(directory, file)))
  // The module itself is spied on, so the walks in discovery.ts are seen through their own import of `present`.
  const directories = await import("../src/util/config-directories")
  using present = spyOn(directories, "present")

  const found = await localPluginDirectories(sub, {
    config: path.join(root.path, "c"),
    home: path.join(root.path, "h"),
  })
  expect(await listed(found, false, clone)).toEqual([path.join(root.path, "c", "plugins")])
  // The control that the walk ran: it asked about the markers in the start folder.
  expect(present.mock.calls.map((call) => String(call[0]))).toContain(path.join(sub, ".git"))
  expect(stated(present.mock.calls)).toEqual([])

  await listed(found, true, clone)
  expect(stated(present.mock.calls)).toEqual([path.join(sub, ".orbit")])
})

test("plugin directories are the user's global config directory and the project's own .orbit directories", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  const app = path.join(project, "packages", "app")
  await mkdir(path.join(project, ".git"), { recursive: true })
  await mkdir(path.join(app, ".orbit"), { recursive: true })

  const found = await localPluginDirectories(app, {
    config: path.join(root.path, "config"),
    home: path.join(root.path, "home"),
  })
  // Before the grant, none of the project's folders is listed.
  expect(found).toEqual({
    global: [path.join(root.path, "config", "plugins")],
    own: path.join(root.path, "home", ".orbit"),
    root: project,
    start: app,
  })
  // The project's root is always watched, so a plugins directory created there later is seen; one further down only
  // when it exists, and packages has none.
  expect(await listed(found, true)).toEqual([
    path.join(root.path, "config", "plugins"),
    path.join(project, ".orbit", "plugins"),
    path.join(app, ".orbit", "plugins"),
  ])
})

test("the .orbit directory in the home directory is the user's own, even inside a project's walk", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  await mkdir(path.join(root.path, ".git"), { recursive: true })
  await mkdir(path.join(home, ".orbit"), { recursive: true })

  const found = await localPluginDirectories(home, { config: path.join(root.path, "config"), home })
  expect(found).toEqual({
    global: [path.join(root.path, "config", "plugins"), path.join(home, ".orbit", "plugins")],
    own: path.join(home, ".orbit"),
    root: root.path,
    start: home,
  })
  // It is never listed again as the project's.
  expect(await listed(found, true)).toEqual([
    path.join(root.path, "config", "plugins"),
    path.join(home, ".orbit", "plugins"),
    path.join(root.path, ".orbit", "plugins"),
  ])
  expect(await listed(found, false)).toEqual([...found.global])
})

// The control of the one folder of the walk looked at before the grant: the user's own `.orbit` is listed only when it is
// a folder, so a name that is not there, or that links to a share, is not read.
test("a home directory in a project's walk with no .orbit adds none of the user's", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  await mkdir(path.join(root.path, ".git"), { recursive: true })
  await mkdir(home, { recursive: true })

  const found = await localPluginDirectories(home, { config: path.join(root.path, "config"), home })
  expect(found.global).toEqual([path.join(root.path, "config", "plugins")])
})

// The terminal UI reads the home directory's `.orbit` plugins only where the project's walk passes through it, as it did
// before the project's folders waited for the grant: a project beside the home directory adds none of them, before or
// after the grant.
test("the home directory's .orbit plugins are not read for a project outside the home directory", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  const project = path.join(root.path, "project")
  await mkdir(path.join(home, ".orbit", "plugins"), { recursive: true })
  await mkdir(path.join(project, ".git"), { recursive: true })

  const found = await localPluginDirectories(project, { config: path.join(root.path, "config"), home })
  expect(found.global).toEqual([path.join(root.path, "config", "plugins")])
  expect(await listed(found, true)).toEqual([
    path.join(root.path, "config", "plugins"),
    path.join(project, ".orbit", "plugins"),
  ])
})

// Class 3, layout L with the home directory as the clone (a repository of dotfiles, say): git and the server pass over
// the empty `.git` in `proj` and name the home directory, while the terminal UI's own walk stops at `proj` and so looked
// at no home `.orbit` before the grant. Once trusted, the project's walk starts at the server's folder and passes the
// home directory, so its `.orbit` plugins are read, as the user's own, the same as where no empty `.git` is in the way
// (the oracle, `proj2`). The rows that keep the terminal UI's walk, and an untrusted folder, read none of them.
test("an empty .git below a home directory that is a repository does not hide its .orbit plugins once trusted", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  const proj = path.join(home, "proj")
  const oracle = path.join(home, "proj2")
  await mkdir(home, { recursive: true })
  await initRepo(home)
  await mkdir(path.join(home, ".orbit", "plugins", "mine"), { recursive: true })
  await mkdir(path.join(proj, ".git"), { recursive: true })
  await mkdir(oracle, { recursive: true })
  const folders = { config: path.join(root.path, "config"), home }
  const global = path.join(folders.config, "plugins")
  const mine = path.join(home, ".orbit", "plugins")

  const found = await localPluginDirectories(proj, folders)
  expect(found.root).toBe(proj)
  expect(found.global).toEqual([global])
  // The root's `.orbit` is the home directory's, so it is listed once, as the user's own, and `proj` has none.
  const expected = { own: [global, mine], project: [] }
  expect(await trustedPluginDirectories(found, true, home)).toEqual(expected)
  // The oracle, where the terminal UI's own walk reaches the home directory too, gives the same.
  expect(await trustedPluginDirectories(await localPluginDirectories(oracle, folders), true, home)).toEqual(expected)
  // The controls: the terminal UI's own walk (a server that names `proj`, or none), which keeps the root's own `.orbit`,
  // and an untrusted folder.
  for (const decided of [proj, undefined])
    expect(await trustedPluginDirectories(found, true, decided)).toEqual({
      own: [global],
      project: [path.join(proj, ".orbit", "plugins")],
    })
  expect(await trustedPluginDirectories(found, false, home)).toEqual({ own: [global], project: [] })
})

// The other half of the same check: a home directory whose `.orbit` is not a folder adds nothing once trusted either.
test("a home directory that is a repository with no .orbit adds none of the user's once trusted", async () => {
  await using root = await tmpdir()
  const home = path.join(root.path, "home")
  const proj = path.join(home, "proj")
  await mkdir(home, { recursive: true })
  await initRepo(home)
  await mkdir(path.join(proj, ".git"), { recursive: true })
  await Bun.write(path.join(home, ".orbit"), "not a folder\n")

  const found = await localPluginDirectories(proj, { config: path.join(root.path, "config"), home })
  expect((await trustedPluginDirectories(found, true, home)).own).toEqual([path.join(root.path, "config", "plugins")])
})

const windows = process.platform === "win32"

test("plugin discovery keeps a plain plugin beside a looping link and a dangling link", async () => {
  await using root = await tmpdir()
  const good = path.join(root.path, "good")
  const loop = path.join(root.path, "loop")
  const gone = path.join(root.path, "gone")
  await mkdir(good)
  await symlink(loop, loop, "junction")
  await symlink(path.join(root.path, "missing"), gone, "junction")

  expect(await discoverPluginTargets([root.path])).toEqual({
    targets: [good],
    skipped: [
      { path: gone, reason: "ENOENT" },
      { path: loop, reason: "ELOOP" },
    ],
  })
})

test("a plugin link to a file is not a plugin, and the folder beside it is", async () => {
  await using root = await tmpdir()
  const folder = path.join(root.path, "plugins")
  const good = path.join(folder, "good")
  await mkdir(good, { recursive: true })
  await Bun.write(path.join(root.path, "tui.ts"), "")
  await symlink(path.join(root.path, "tui.ts"), path.join(folder, "file"), "file")
  expect(await discoverPluginTargets([folder])).toEqual({ targets: [good], skipped: [] })
})

test("a plugin link past the system's stat limit costs only itself", async () => {
  await using root = await tmpdir()
  const folder = path.join(root.path, "plugins")
  const good = path.join(folder, "good")
  await mkdir(good, { recursive: true })
  // Windows follows 63 links in a stat. Stay below LinkShare's limit of 80 so the stat itself fails.
  const chain = Array.from({ length: 70 }, (_, index) => path.join(root.path, String(index)))
  for (const index of chain.keys()) await symlink(chain[index - 1] ?? good, chain[index], "junction")
  const long = path.join(folder, "long")
  await symlink(chain[chain.length - 1], long, "junction")
  expect(await discoverPluginTargets([folder])).toEqual({
    targets: [good],
    skipped: [{ path: long, reason: "ELOOP" }],
  })
})

test("an unreadable plugins folder costs only itself and a missing folder is silent", async () => {
  await using root = await tmpdir()
  const long = path.join(root.path, "x".repeat(33_000))
  const good = path.join(root.path, "good")
  await mkdir(good)
  expect(await discoverPluginTargets([long, path.join(root.path, "missing"), root.path])).toEqual({
    targets: [good],
    skipped: [{ path: long, reason: "ENAMETOOLONG" }],
  })
})

test.skipIf(!windows)("plugin discovery skips a plugins folder linked to a share", async () => {
  await using root = await tmpdir()
  const folder = path.join(root.path, "plugins")
  const made = await symlink("\\\\192.0.2.1\\share", folder, "dir").then(
    () => true,
    () => false,
  )
  if (!made) return
  const started = Date.now()
  const found = await discoverPluginTargets([folder])
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(found).toEqual({ targets: [], skipped: [{ path: folder, reason: "share" }] })
}, 60_000)

// The startup walk runs before any trust answer. A folder can ship `.git`, `.hg` or a `.orbit` as a link to a share, and a
// stat through it connects to a host the folder chose; a link that loops must cost only itself. Only Windows has links to
// shares, so those rows run there (they need the right to make a link, and skip without it).
for (const name of [".git", ".hg", ".orbit"])
  test(
    `${name} that is a link to a share is not followed by the startup walk`,
    async () => {
      if (!windows) return
      await using root = await tmpdir()
      const project = path.join(root.path, "project")
      const app = path.join(project, "app")
      await mkdir(app, { recursive: true })
      if (name !== ".git") await mkdir(path.join(project, ".git"))
      const made = await symlink("\\\\192.0.2.211\\share", path.join(name === ".orbit" ? app : project, name), "dir").then(
        () => true,
        () => false,
      )
      if (!made) return
      const started = Date.now()
      const found = await localPluginDirectories(app, {
        config: path.join(root.path, "c"),
        home: path.join(root.path, "h"),
      })
      // Nor is it followed by the walk of the project's folders after the grant.
      const trusted = await listed(found, true)
      // Followed, the link takes about 40 seconds to fail.
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(found.root).toBe(project)
      expect(trusted).not.toContain(path.join(app, ".orbit", "plugins"))
    },
    60_000,
  )

test("a .hg link that loops costs only itself", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  await mkdir(path.join(project, ".git"), { recursive: true })
  const made = await symlink(path.join(project, ".hg"), path.join(project, ".hg"), "dir").then(
    () => true,
    () => false,
  )
  if (!made) return
  const found = await localPluginDirectories(project, {
    config: path.join(root.path, "c"),
    home: path.join(root.path, "h"),
  })
  expect(found.root).toBe(project)
})

test("a plain .hg folder is still a repository marker", async () => {
  await using root = await tmpdir()
  const project = path.join(root.path, "project")
  await mkdir(path.join(project, ".hg"), { recursive: true })
  await mkdir(path.join(project, "app"))
  const found = await localPluginDirectories(path.join(project, "app"), {
    config: path.join(root.path, "c"),
    home: path.join(root.path, "h"),
  })
  expect(found.root).toBe(project)
})
