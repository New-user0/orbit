import { expect, test } from "bun:test"
import { mkdir, realpath, writeFile } from "node:fs/promises"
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
