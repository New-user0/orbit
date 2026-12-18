import { expect, test } from "bun:test"
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import type { TerminalColors } from "@opentui/core"
import { allThemes, hasTheme, getOrbitTheme, parseTheme, resolveTheme } from "../src/theme"
import { discoverThemes } from "../src/theme/discovery"
import { themeDirectories } from "../src/util/config-directories"
import { terminalMode } from "../src/theme/system"
import orbitSource from "../src/theme/assets/orbit.json" with { type: "json" }
import type { ThemeV1Json } from "@orbit/theme/tui/v1"
import { tmpdir } from "./fixture/fixture"

const orbitV1 = orbitSource as ThemeV1Json

test("rejects unrecognized theme structures", () => {
  expect(() => parseTheme({})).toThrow()
  expect(() => parseTheme({ version: 3 })).toThrow("Invalid theme")
})

test("registers orbit as a native V2 theme", () => {
  expect(allThemes().orbit).toBe(getOrbitTheme())
  expect(parseTheme(getOrbitTheme()).base).toBeDefined()
})

test("detects V1 themes from their theme field and caches migrations", () => {
  const unversioned = structuredClone(orbitV1)
  const explicit = { ...structuredClone(orbitV1), version: 1 }
  const first = parseTheme(unversioned, "unversioned")
  const second = parseTheme(explicit, "explicit")

  expect(first.base).toBeDefined()
  expect(second.base).toBeDefined()
  expect(parseTheme(unversioned, "unversioned")).toBe(first)
  expect(parseTheme(explicit, "explicit")).toBe(second)
})

test("decodes native V2 themes lazily once", () => {
  const source = {
    base: getOrbitTheme().base,
    light: { ...getOrbitTheme().light, categorical: ["red"] },
  } as const

  const document = parseTheme(source)
  expect(document.light?.categorical).toEqual(["red"])
  expect(parseTheme(source)).toBe(document)
})

test("rejects invalid V2 themes when parsing", () => {
  expect(() => parseTheme({ light: { categorical: [] } }, "invalid-v2")).toThrow(
    "Invalid theme: invalid-v2",
  )
})

test("rejects invalid V1 themes when parsing", () => {
  const source = structuredClone(orbitV1)
  source.defs = { ...source.defs, one: "two", two: "one" }
  source.theme.primary = "one"

  expect(() => parseTheme(source)).toThrow("Circular color reference")
})

test("replacement sources receive independent parse caches", () => {
  const first = structuredClone(orbitV1)
  const second = structuredClone(orbitV1)
  second.theme.primary = "#123456"

  const previous = parseTheme(first)
  const next = parseTheme(second)
  expect(next).not.toBe(previous)
  expect(parseTheme(second)).toBe(next)
})

test("hasTheme checks theme presence", () => {
  expect(hasTheme("missing-theme")).toBe(false)
  expect(hasTheme("orbit")).toBe(true)
})

test("resolveTheme rejects circular color refs", () => {
  const item = structuredClone(orbitV1)
  item.defs = { ...item.defs, one: "two", two: "one" }
  item.theme.primary = "one"
  expect(() => resolveTheme(item, "dark")).toThrow("Circular color reference")
})

test("resolveTheme preserves full theme numeric color and marker semantics", () => {
  const item = structuredClone(orbitV1)
  item.theme.primary = 6
  delete item.theme.selectedListItemText

  const theme = resolveTheme(item, "dark")
  expect(theme.primary.intent).toBe("rgb")
  expect(theme.selectedListItemText).toBe(theme.background)
  expect(theme._hasSelectedListItemText).toBe(false)
})

function terminalColors(defaultBackground: string | null, palette: Array<string | null> = []): TerminalColors {
  return {
    palette,
    defaultForeground: null,
    defaultBackground,
    cursorColor: null,
    mouseForeground: null,
    mouseBackground: null,
    tekForeground: null,
    tekBackground: null,
    highlightBackground: null,
    highlightForeground: null,
  }
}

test("terminalMode derives mode from refreshed background", () => {
  expect(terminalMode(terminalColors("#fbf1c7"))).toBe("light")
  expect(terminalMode(terminalColors("#1a1b26"))).toBe("dark")
})

test("terminalMode does not derive mode from ANSI slot zero", () => {
  expect(terminalMode(terminalColors(null, ["#000000"]))).toBeUndefined()
})

test("custom theme precedence follows directory order", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "project")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "custom.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, "themes", "custom.json"), JSON.stringify({ source: "project" }))

  await expect(discoverThemes([global, project])).resolves.toEqual({ custom: { source: "project" } })
})

test("theme directories include global config before project directories", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const project = path.join(tmp.path, "repo", "package")
  await mkdir(path.join(global, "themes"), { recursive: true })
  await mkdir(path.join(project, ".orbit", "themes"), { recursive: true })
  await writeFile(path.join(global, "themes", "global.json"), JSON.stringify({ source: "global" }))
  await writeFile(path.join(project, ".orbit", "themes", "project.json"), JSON.stringify({ source: "project" }))

  const home = path.join(tmp.path, "home")
  await expect(discoverThemes(await themeDirectories({ config: global, home, cwd: project, project: {} }))).resolves.toEqual({
    global: { source: "global" },
    project: { source: "project" },
  })
})

// Class 3 (D1 of sweep-m6-b-plugins-1): the folder the server decided trust for is where the walk starts whenever it holds
// the start folder, above or below the terminal UI's own root. Git and the server pass over the empty `inner/.git`, so a
// server naming `outer` widens the walk to its themes, and a server root below the walk's own narrows it to start there.
test("theme directories start at the folder the server decided for whenever it holds the start folder", async () => {
  await using tmp = await tmpdir()
  const global = path.join(tmp.path, "global")
  const home = path.join(tmp.path, "home")
  // The walk takes the start folder by its real path, so the folders are named by theirs.
  const outer = path.join(await realpath(tmp.path), "outer")
  const inner = path.join(outer, "inner")
  const app = path.join(inner, "app")
  await mkdir(path.join(outer, ".git"), { recursive: true })
  await mkdir(path.join(inner, ".git"), { recursive: true })
  for (const [folder, name] of [
    [outer, "outer"],
    [inner, "inner"],
    [app, "app"],
  ] as const) {
    await mkdir(path.join(folder, ".orbit", "themes"), { recursive: true })
    await writeFile(path.join(folder, ".orbit", "themes", `${name}.json`), JSON.stringify({ source: name }))
  }
  const found = async (decided?: string) =>
    Object.keys(await discoverThemes(await themeDirectories({ config: global, home, cwd: app, project: { decided } })))
  // The control: with no answer from the server the walk starts at the repository the start folder sits in.
  expect((await found()).sort()).toEqual(["app", "inner"])
  // A server root above that repository takes the walk up to it.
  expect((await found(outer)).sort()).toEqual(["app", "inner", "outer"])
  // One that does not hold the start folder is not an answer for it: the walk is the terminal UI's own.
  expect((await found(path.join(tmp.path, "elsewhere"))).sort()).toEqual(["app", "inner"])
  // A server root below it, such as the start folder itself, is where the walk starts.
  expect(await found(app)).toEqual(["app"])
})

// sweep-m6-a-tui-pickers (class 9, FU-M3-374): theme discovery runs when the terminal UI starts, on the `themes` folder
// a repository supplies, and a theme that does not parse is reported with one console line. A clone names that file and
// writes its text, which the parser's message quotes, so both are written out. The warning is read where it lands, on
// the stderr of a process that ran discovery, since the test does not replace `console.warn` (D4). The broken theme with
// a plain name is the control. Mutations: drop `plain` on the file's name, then on the message.
test("a theme file that does not parse is reported with its name written out", async () => {
  await using tmp = await tmpdir()
  await mkdir(path.join(tmp.path, "themes"))
  // NTFS refuses C0 controls in a name but takes a right-to-left override; the other systems take both.
  const name = process.platform === "win32" ? "bad\u202ename" : "bad\u001b]0;pwn\u0007\u202ename"
  await writeFile(path.join(tmp.path, "themes", `${name}.json`), '{"a": \u001b]0;pwn\u0007}')
  await writeFile(path.join(tmp.path, "themes", "plain.json"), "{,}")
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const { discoverThemes } = await import(process.env.DISCOVERY); await discoverThemes([process.env.THEMES])",
    ],
    {
      env: {
        ...process.env,
        DISCOVERY: Bun.pathToFileURL(path.join(import.meta.dir, "../src/theme/discovery.ts")).href,
        THEMES: tmp.path,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(code).toBe(0)
  const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith("Skipping "))
  expect(lines).toHaveLength(2)
  expect(stderr.replace(/\r?\n/g, "")).not.toMatch(/\p{C}/u)
  const hostile = lines.find((line) => line.includes("bad"))!
  expect(hostile).toContain("\\u{202e}name.json: ")
  if (process.platform !== "win32") expect(hostile).toContain("bad\\x1b]0;pwn\\x07\\u{202e}name.json")
  // The parser's message quotes the character it stopped at.
  expect(hostile).toContain("\\x1b")
  // The control: the plain file is named as it is.
  const plainFile = path.join(tmp.path, "themes", "plain.json")
  expect(lines.find((line) => line.includes("plain.json"))).toContain(`Skipping ${plainFile}: `)
})

// sweep-m6-a-tui-pickers (class 9, FU-M3-374): a `themes` folder that links to a network share is skipped with one line
// that names it, and the clone chose the name of the folder above it. Windows only: no other system has a share to link
// to, and `LinkShare.ofSync` answers nothing there. The link only needs to be read, so its target names a host that
// does not exist. Mutation: drop `plain` on the file in `skipShare`.
test.skipIf(process.platform !== "win32")("a themes folder that leads to a share is reported with its name written out", async () => {
  await using tmp = await tmpdir()
  const folder = path.join(tmp.path, "a‮b")
  await mkdir(folder)
  await symlink("\\\\nohost.invalid\\share\\themes", path.join(folder, "themes"), "dir")
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const { discoverThemes } = await import(process.env.DISCOVERY); await discoverThemes([process.env.THEMES])",
    ],
    {
      env: {
        ...process.env,
        DISCOVERY: Bun.pathToFileURL(path.join(import.meta.dir, "../src/theme/discovery.ts")).href,
        THEMES: folder,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(code).toBe(0)
  const lines = stderr.split(/\r?\n/).filter((line) => line.startsWith("Skipping "))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toBe(`Skipping ${tmp.path}${path.sep}a\\u{202e}b${path.sep}themes: it leads to a network share`)
})

// Class 9 and class 4 (sweep-m6-a-tui-pickers): a folder named by a share spelling, `\\?\UNC\host\share`, is skipped before
// anything is read, and the line names it written out. No mapped drive is involved: the spelling is read, not opened. Windows
// only, since no other system has one. Mutation: drop `plain` on the file in `skipShare`.
test.skipIf(process.platform !== "win32")("a themes folder named by a share spelling is skipped with its name written out", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      "const { discoverThemes } = await import(process.env.DISCOVERY); console.log(JSON.stringify(await discoverThemes([process.env.THEMES])))",
    ],
    {
      env: {
        ...process.env,
        DISCOVERY: Bun.pathToFileURL(path.join(import.meta.dir, "../src/theme/discovery.ts")).href,
        THEMES: "\\\\?\\UNC\\nohost.invalid\\a‮b",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  expect(code).toBe(0)
  expect(stdout.trim()).toBe("{}")
  expect(stderr.trim()).toBe("Skipping \\\\?\\UNC\\nohost.invalid\\a\\u{202e}b\\themes: it leads to a network share")
})
