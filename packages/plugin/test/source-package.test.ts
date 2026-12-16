import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { missingPackageTarget } from "../src/source.package"

// A plugin that imports a package it does not have watches `<folder>/node_modules/<name>` for the install. The name is
// joined into that path, so a specifier that is not a package name (a part that is `.` or `..`, a backslash, an empty
// part) names no folder to watch: joined, `dep\..\..\..\evil` would watch, and list, a folder beside the plugin on
// Windows (class 5).
describe("the folder a missing package is watched for", () => {
  test.each([
    { specifier: "dep", expected: ["node_modules", "dep"] },
    { specifier: "dep/sub/path.js", expected: ["node_modules", "dep"] },
    { specifier: "@scope/dep", expected: ["node_modules", "@scope", "dep"] },
    { specifier: "@scope/dep/sub", expected: ["node_modules", "@scope", "dep"] },
    { specifier: "dep\\..\\..\\..\\evil", expected: undefined },
    { specifier: "@scope/../../../evil", expected: undefined },
    { specifier: "@scope/.", expected: undefined },
    { specifier: "dep/./sub", expected: undefined },
    { specifier: "dep/../../evil", expected: undefined },
    { specifier: "..", expected: undefined },
    { specifier: ".hidden", expected: undefined },
    { specifier: "dep//sub", expected: undefined },
    { specifier: "@scope", expected: undefined },
    { specifier: "@/dep", expected: undefined },
    { specifier: "#internal", expected: undefined },
    { specifier: "node:fs", expected: undefined },
    { specifier: "https://example.com/dep.js", expected: undefined },
  ])("$specifier", async ({ specifier, expected }) => {
    const root = await mkdtemp(path.join(tmpdir(), "orbit-missing-package-"))
    await using _root = { [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) }
    const plugin = path.join(root, "plugin")
    await mkdir(plugin)
    await writeFile(path.join(plugin, "package.json"), "{}")
    expect(missingPackageTarget(specifier, path.join(plugin, "index.ts"))).toBe(
      expected === undefined ? undefined : path.join(plugin, ...expected),
    )
  })
})
