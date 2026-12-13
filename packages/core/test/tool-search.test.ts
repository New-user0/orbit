import { describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Deferred, Effect, Fiber, Layer, Logger, PlatformError, type Scope, Sink, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { SandboxPlatform } from "@orbit/util/sandbox-platform"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Environment } from "@orbit/core/environment/index"
import { FileSystem } from "@orbit/core/filesystem"
import { FileSystemSearch } from "@orbit/core/filesystem/search"
import { Location } from "@orbit/core/location"
import { FileAccess } from "@orbit/core/file-access"
import { Permission } from "@orbit/core/permission"
import { Ripgrep } from "@orbit/core/ripgrep"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { GlobTool } from "@orbit/core/tool/plugin/glob"
import { GrepTool } from "@orbit/core/tool/plugin/grep"
import { Tool } from "@orbit/core/tool"
import { Token } from "@orbit/core/util/token"
import { Global } from "@orbit/util/global"
import { FSUtil } from "@orbit/util/fs-util"
import { location } from "./fixture/location"
import { untrustedProjectNodes } from "./fixture/project-trust"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { calls, done, rule, runner, slashed } from "./lib/permission-runner"
import { executeTool, registerToolPlugin, toolIdentity, toolTraits, type ToolExecution } from "./lib/tool"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { hostEnvironmentLayer } from "./fixture/environment"

const globToolNode = makeLocationNode({
  name: "test/glob-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(GlobTool.Plugin)),
  deps: [Tool.node, Environment.node, Ripgrep.node, Location.node, FileAccess.node, Permission.node],
})
const grepToolNode = makeLocationNode({
  name: "test/grep-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(GrepTool.Plugin)),
  deps: [Tool.node, Environment.node, Ripgrep.node, Location.node, FileAccess.node, Permission.node],
})
const sessionID = Session.ID.make("ses_search_tool_test")

const withTools = <A, E, R>(
  directory: string,
  body: (registry: Tool.Interface) => Effect.Effect<A, E, R>,
  assertions?: Permission.AssertInput[],
  trusted = true,
  // The person's rules, decided as Permission decides them: a deny refuses the call, and anything else lets it through.
  rules: Permission.Ruleset = [],
  // More replacements, such as an Environment whose spawner or files a forced row wraps.
  replace: LayerNode.Replacements = [],
) =>
  Effect.gen(function* () {
    const registry = yield* Tool.Service
    expect(yield* toolTraits(registry, "Glob")).toMatchObject({
      readOnly: true,
      concurrencySafe: true,
      destructive: false,
      interruptBehavior: "cancel",
    })
    expect(yield* toolTraits(registry, "Grep")).toMatchObject({
      readOnly: true,
      concurrencySafe: true,
      destructive: false,
      interruptBehavior: "cancel",
    })
    return yield* body(registry)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([Tool.node, globToolNode, grepToolNode]), [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
        Permission.node.replace(
          permissionLayer({
            // A deny of the person's rules, decided without a question.
            check: (input) =>
              Effect.succeed(
                input.resources.some((resource) => Permission.evaluate(input.action, resource, rules).effect === "deny")
                  ? { effect: "deny" as const, stage: "floor" as const }
                  : { effect: "allow" as const, stage: "allow" as const },
              ),
            assert: (input) =>
              Effect.sync(() => {
                assertions?.push(input)
              }).pipe(
                Effect.andThen(
                  input.resources.some(
                    (resource) => Permission.evaluate(input.action, resource, rules).effect === "deny",
                  )
                    ? Effect.fail(
                        new Permission.BlockedError({ rules, permission: input.action, resources: input.resources }),
                      )
                    : Effect.void,
                ),
              ),
          }),
        ),
        ...(trusted ? [] : untrustedProjectNodes),
        ...replace,
      ]),
    ),
  )

const call = (name: "Glob" | "Grep", input: unknown) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id: `call-${name}`, name, input },
})

describe("search tools", () => {
  for (const hidden of [undefined, false, true]) {
    for (const limit of hidden === false ? [1, 10] : [10]) {
      it.live(`glob honors hidden=${hidden} before limit=${limit}`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* Effect.promise(() =>
            Promise.all(
              ["src/visible.ts", ".hidden.ts", "src/.hidden.ts", ".hidden/nested.ts", ".git/config.ts"].map((file) =>
                Bun.write(path.join(tmp.path, file), "needle\n"),
              ),
            ),
          )
          yield* withTools(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call("Glob", { pattern: "**/*.ts", limit, ...(hidden === undefined ? {} : { hidden }) }),
              )
              // Hidden files are listed unless the call says `hidden: false`.
              const expected =
                hidden === false
                  ? ["src/visible.ts"]
                  : [".hidden.ts", ".hidden/nested.ts", "src/.hidden.ts", "src/visible.ts"]

              expect(result.status).toBe("completed")
              expect(result.output).toHaveLength(expected.length)
              expect(result.output).toEqual(
                expect.arrayContaining(expected.map((file) => ({ path: path.normalize(file), type: "file" }))),
              )
              expect(result.metadata).toEqual({ count: expected.length, truncated: false })
              expect(result.content).toHaveLength(1)
              expect(result.content?.[0]?.type === "text" ? result.content[0].text.split("\n").sort() : []).toEqual(
                expected.map((file) => path.join(tmp.path, file)).sort(),
              )
            }),
          )
        }),
      )
    }
  }

  // tool-runtime-8: a Grep result above 20,000 characters is saved behind the wrapper, as the reference declares.
  it.live("declares 20,000 characters as Grep's result limit", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          expect((yield* toolTraits(registry, "Grep", { pattern: "needle" })).maxResultChars).toBe(20_000)
        }),
      )
    }),
  )

  it.live("bounds omitted glob and grep limits", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Promise.all(
              Array.from({ length: FileSystem.DEFAULT_GREP_LIMIT + 10 }, (_, index) =>
                fs.writeFile(path.join(tmp.path, `${index}.txt`), "needle\n"),
              ),
            ),
          )
          yield* withTools(tmp.path, (registry) =>
            Effect.gen(function* () {
              const glob = yield* executeTool(registry, call("Glob", { pattern: "*" }))
              const grep = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle" }))

              expect(glob.metadata).toEqual({ count: FileSystem.DEFAULT_SEARCH_LIMIT, truncated: true })
              expect(grep.metadata).toEqual({ matches: FileSystem.DEFAULT_GREP_LIMIT, truncated: true })
              expect(glob.content).toHaveLength(1)
              expect(grep.content).toHaveLength(1)
              const globText = glob.content?.[0]?.type === "text" ? glob.content[0].text : ""
              const grepText = grep.content?.[0]?.type === "text" ? grep.content[0].text : ""
              expect(globText.split("\n")).toHaveLength(FileSystem.DEFAULT_SEARCH_LIMIT + 2)
              expect(globText).toEndWith(
                `(The list stops at ${FileSystem.DEFAULT_SEARCH_LIMIT} results. Search a narrower folder or use a tighter pattern to see the rest.)`,
              )
              expect(FileSystem.DEFAULT_GREP_LIMIT).toBe(250)
              expect(grepText).toStartWith("Found 250 matches\n")
              expect(grepText).toContain("showing matches 1-250. Use `offset: 250`")
            }),
          )
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ), CORE_STALL_LIMIT,
  )

  it.live("pages context-heavy grep results by token budget with no gaps or repeats", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const filler = "x".repeat(300)
      const lines = Array.from({ length: 60 * 60 }, (_, index) => (index % 60 === 0 ? `needle ${index}` : filler))
      yield* Effect.promise(() => Bun.write(path.join(tmp.path, "big.txt"), lines.join("\n") + "\n"))
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const seen: number[] = []
          let offset = 0
          let pages = 0
          while (true) {
            const result = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle", context: 20, offset }))
            const text = result.content?.[0]?.type === "text" ? result.content[0].text : ""
            const found = (result.output as { line: number; submatches: unknown[] }[])
              .filter((row) => row.submatches.length > 0)
              .map((row) => row.line)
            expect(found.length).toBeGreaterThan(0)
            expect(text.length).toBeLessThan(100_000 + 1_000)
            seen.push(...found)
            pages++
            if (!(result.metadata as { truncated: boolean }).truncated) break
            offset += found.length
            expect(text).toContain(`showing matches ${offset - found.length + 1}-${offset}`)
            expect(text).toContain(`offset: ${offset}`)
          }
          expect(pages).toBeGreaterThan(1)
          expect(seen).toEqual(Array.from({ length: 60 }, (_, index) => index * 60 + 1))
        }),
      )
    }), CORE_STALL_LIMIT,
  )

  for (const outputMode of ["content", "count"] as const) {
    it.live(`${outputMode} pages across many folders in path order with no gaps or repeats`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const names = Array.from({ length: 8 }, (_, d) => d).flatMap((d) =>
          Array.from({ length: 40 }, (_, f) => `d${d}/f${String(f).padStart(2, "0")}.txt`),
        )
        yield* Effect.promise(() =>
          Promise.all(names.map((name) => Bun.write(path.join(tmp.path, name), "needle\n"))),
        )
        yield* withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const tail = (file: string) => file.replaceAll("\\", "/").split("/").slice(-2).join("/")
            const paths = (result: { output?: unknown }) =>
              outputMode === "content"
                ? (result.output as { entry: { path: string } }[]).map((row) => tail(row.entry.path))
                : (result.output as { counts: { path: string }[] }).counts.map((row) => tail(row.path))
            const seen: string[] = []
            let first: string[] = []
            let offset = 0
            while (true) {
              const result = yield* executeTool(
                registry,
                call("Grep", { pattern: "needle", outputMode, offset, ...(outputMode === "count" ? { limit: 250 } : {}) }),
              )
              const page = paths(result)
              if (offset === 0) first = page
              seen.push(...page)
              if (!(result.metadata as { truncated: boolean }).truncated) break
              offset += page.length
            }
            expect(first).toEqual(names.toSorted().slice(0, 250))
            expect(seen).toEqual(names.toSorted())
          }),
        )
      }), CORE_STALL_LIMIT,
    )
  }

  for (const outputMode of ["files_with_matches", "count"] as const) {
    it.live(`${outputMode} names the exact next offset and paging from it neither skips nor repeats`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const limit = 4
        const names = Array.from({ length: limit + 5 }, (_, index) => `f${index}.txt`)
        yield* Effect.promise(() =>
          Promise.all(names.map((name) => Bun.write(path.join(tmp.path, name), "needle\n"))),
        )
        yield* withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const page = (offset: number) =>
              executeTool(registry, call("Grep", { pattern: "needle", outputMode, limit, offset }))
            const names1 = (result: { output?: unknown }) => {
              const output = result.output as { files?: string[]; counts?: { path: string }[] }
              return output.files ?? output.counts!.map((row) => row.path)
            }
            const seen: string[] = []
            let offset = 0
            const first = yield* page(0)
            const text = first.content?.[0]?.type === "text" ? first.content[0].text : ""
            expect(text).toContain(`offset: ${limit}`)
            expect(text).not.toContain(`offset: ${limit + 1}`)
            while (true) {
              const result = yield* page(offset)
              seen.push(...names1(result))
              if (!(result.metadata as { truncated: boolean }).truncated) break
              offset += limit
            }
            expect(seen.toSorted()).toEqual(names.toSorted())
            expect(seen).toHaveLength(names.length)
            // Paging from the noted offset returns the next full page.
            expect(names1(yield* page(limit))).toEqual(seen.slice(limit, limit * 2))
          }),
        )
      }), CORE_STALL_LIMIT,
    )
  }

  it.live("reports a match longer than the clipping window as one match", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(tmp.path, "min.js"), `import ${"a, ".repeat(400)}b from "x"\n`),
          Bun.write(path.join(tmp.path, "fn.js"), `function big() {\n${"  call()\n".repeat(200)}}\n`),
        ]),
      )
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = (result: { content?: readonly { type: string; text?: string }[] }) =>
            result.content?.[0]?.type === "text" ? (result.content[0].text ?? "") : ""
          const single = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "import.*from", path: "min.js" }))
          expect(text(single)).toContain("Found 1 matches")
          expect(single.metadata).toMatchObject({ matches: 1 })
          const multi = yield* executeTool(
            registry,
            call("Grep", { outputMode: "content", pattern: "function \\w+\\(\\) \\{.*?\\n\\}", multiline: true, path: "fn.js" }),
          )
          expect(text(multi)).toContain("Found 1 matches")
          expect(multi.metadata).toMatchObject({ matches: 1 })
        }),
      )
    }),
  )

  it.live("excludes version-control folders from grep and from glob with hidden", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const dirs = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"]
      yield* Effect.promise(() =>
        Promise.all(
          ["src/visible.ts", ...dirs.map((dir) => `${dir}/nested/inner.ts`)].map((file) =>
            Bun.write(path.join(tmp.path, file), "needle\n"),
          ),
        ),
      )
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const grep = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "files_with_matches" }))
          expect(grep.output).toEqual({ files: [path.normalize("src/visible.ts")] })
          const glob = yield* executeTool(registry, call("Glob", { pattern: "**/*.ts", hidden: true }))
          expect(glob.output).toEqual([{ path: path.normalize("src/visible.ts"), type: "file" }])
        }),
      )
    }),
  )

  for (const [name, prefix] of [
    ["ASCII", "a"],
    ["two-byte", "é"],
    ["astral", "\u{1F600}"],
  ] as const) {
    it.live(`clips a long ${name} line around the first match with offsets into the clipped text`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const line = prefix.repeat(3_000) + "needle" + prefix.repeat(2_000)
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "long.txt"), line + "\n"))
        yield* withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle" }))
            const rows = result.output as { text: string; submatches: { text: string; start: number; end: number }[] }[]
            expect(rows).toHaveLength(1)
            const row = rows[0]!
            expect(row.text.length).toBeGreaterThan(500)
            expect(row.text.length).toBeLessThan(560)
            expect(row.text).toContain("[line truncated: ")
            expect(row.text).toContain(`${line.length} chars]`)
            expect(row.submatches).toHaveLength(1)
            expect(row.text.slice(row.submatches[0]!.start, row.submatches[0]!.end)).toBe("needle")
            expect(row.text.includes("�")).toBe(false)
          }),
        )
      }),
    )
  }

  it.live("returns a multiline match of short lines whole and budgets a huge one", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fields = Array.from({ length: 30 }, (_, index) => `  field_${index}: Some<${"x".repeat(30)}>,`)
      const record = `struct S {\n${fields.join("\n")}\n}`
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(tmp.path, "s.rs"), `${record}\n`),
          Bun.write(path.join(tmp.path, "big.txt"), `start\n${"line of text\n".repeat(20_000)}end\n`),
        ]),
      )
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = (result: { content?: readonly { type: string; text?: string }[] }) =>
            result.content?.[0]?.type === "text" ? (result.content[0].text ?? "") : ""
          const struct = yield* executeTool(
            registry,
            call("Grep", { outputMode: "content", pattern: "struct S \\{.*?\\n\\}", multiline: true, path: "s.rs" }),
          )
          expect(text(struct)).toContain("field_29: Some<")
          expect(text(struct)).not.toContain("[line truncated")
          const big = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "start.*end", multiline: true, path: "big.txt" }))
          expect(text(big)).toContain("[match continues for")
          expect(Token.estimate(text(big))).toBeLessThanOrEqual(GrepTool.MAX_OUTPUT_TOKENS)
        }),
      )
    }),
  )

  it.live("finds matches next to files that are not valid UTF-8", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(path.join(tmp.path, "a-latin.txt"), Buffer.from([...Buffer.from("ab "), 0xff, ...Buffer.from(" needle\n")])),
          Bun.write(path.join(tmp.path, "b-clean.txt"), "clean needle\n"),
        ]),
      )
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle" }))
          expect(result.content?.[0]?.type === "text" ? result.content[0].text : "").toContain("Found 2 matches")
        }),
      )
    }),
  )

  it.live("rejects an empty grep pattern", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            expect(yield* executeTool(registry, call("Grep", { pattern: "" }))).toEqual({
              status: "error",
              error: {
                type: "tool.input-invalid",
                message:
                  'Invalid arguments for tool "Grep":\n- pattern: Pattern must not be empty\n\nArguments provided:\n{\n  "pattern": ""\n}\n\nUpdate the arguments and call the tool again.',
              },
            })
          }),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("handles explicit grep file and directory paths", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.promise(() =>
          Promise.all([
            fs.writeFile(path.join(tmp.path, "target.txt"), "needle\n"),
            fs.writeFile(path.join(tmp.path, "other.txt"), "needle\n"),
          ]),
        ).pipe(
          Effect.andThen(
            withTools(tmp.path, (registry) =>
              Effect.gen(function* () {
                const file = yield* executeTool(registry, call("Grep", { outputMode: "content", path: "target.txt", pattern: "needle" }))
                expect(file).toMatchObject({
                  status: "completed",
                  output: [{ entry: { path: "target.txt" }, line: 1, text: "needle\n" }],
                  metadata: { matches: 1, truncated: false },
                })

                const directory = yield* executeTool(registry, call("Grep", { outputMode: "content", path: ".", pattern: "needle" }))
                expect(directory).toMatchObject({
                  status: "completed",
                  metadata: { matches: 2, truncated: false },
                })
                if (directory.status !== "completed") return
                expect(directory.output).toEqual(
                  expect.arrayContaining([
                    expect.objectContaining({ entry: expect.objectContaining({ path: "target.txt" }) }),
                    expect.objectContaining({ entry: expect.objectContaining({ path: "other.txt" }) }),
                  ]),
                )
              }),
            ),
          ),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ), CORE_STALL_LIMIT,
  )

  it.live("reports no grep matches", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.promise(() => fs.writeFile(path.join(tmp.path, "file.txt"), "haystack\n")).pipe(
          Effect.andThen(withTools(tmp.path, (registry) => executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle" })))),
          Effect.tap((result) =>
            Effect.sync(() => {
              expect(result).toMatchObject({
                status: "completed",
                content: [{ type: "text", text: "No matches found" }],
                metadata: { matches: 0, truncated: false },
              })
            }),
          ),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("reports invalid grep regex details", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call("Grep", { pattern: "[" }))
            expect(result).toMatchObject({
              status: "error",
              error: { type: "tool.execution" },
            })
            if (result.status !== "error" || !result.error) return
            expect(result.error.message).toStartWith("Invalid regex pattern:")
            expect(result.error.message).toContain("unclosed character class")
          }),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  it.live("requires external_directory approval for external grep files and directories", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        const assertions: Permission.AssertInput[] = []
        return Effect.promise(() => fs.writeFile(path.join(outside.path, "outside.txt"), "needle\n")).pipe(
          Effect.andThen(
            withTools(
              active.path,
              (registry) =>
                Effect.gen(function* () {
                  const directory = yield* executeTool(
                    registry,
                    call("Grep", { path: outside.path, pattern: "needle" }),
                  )
                  const file = yield* executeTool(
                    registry,
                    call("Grep", { path: path.join(outside.path, "outside.txt"), pattern: "needle" }),
                  )
                  expect(directory.status).toBe("completed")
                  expect(file.status).toBe("completed")
                }),
              assertions,
            ),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              expect(assertions.map((input) => input.action)).toEqual([
                "external_directory",
                "Read",
                "Grep",
                "external_directory",
                "Read",
                "Grep",
              ])
              expect(assertions[0]?.resources).toEqual([path.join(outside.path, "*").replaceAll("\\", "/")])
              expect(assertions[1]?.resources).toEqual([outside.path.replaceAll("\\", "/")])
              expect(assertions[3]?.resources).toEqual([path.join(outside.path, "*").replaceAll("\\", "/")])
              expect(assertions[4]?.resources).toEqual([path.join(outside.path, "outside.txt").replaceAll("\\", "/")])
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ), CORE_STALL_LIMIT,
  )

  for (const name of ["Glob", "Grep"] as const) {
    it.live(`${name} reports a missing search path`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) =>
          withTools(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call(name, { path: "missing", pattern: name === "Glob" ? "*" : "needle" }),
              )
              expect(result).toEqual({
                status: "error",
                error: { type: "tool.execution", message: "Search path does not exist: missing" },
              })
            }),
          ),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  for (const name of ["Glob", "Grep"] as const) {
    it.live(`${name} tells the model that a device path is a device`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) =>
          withTools(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call(name, { path: process.platform === "win32" ? "NUL" : "/dev/zero", pattern: "x" }),
              )
              expect(result).toMatchObject({
                status: "error",
                error: { type: "file.device", message: expect.stringContaining("is a device or stream") },
              })
            }),
          ),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
    )
  }

  it.live("reports a file used as the glob search path", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.promise(() => fs.writeFile(path.join(tmp.path, "file.txt"), "content\n")).pipe(
          Effect.andThen(
            withTools(tmp.path, (registry) => executeTool(registry, call("Glob", { path: "file.txt", pattern: "*" }))),
          ),
          Effect.tap((result) =>
            Effect.sync(() => {
              expect(result).toEqual({
                status: "error",
                error: { type: "tool.execution", message: "Search path is not a directory: file.txt" },
              })
            }),
          ),
        ),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ), CORE_STALL_LIMIT,
  )

  it.live("requires external_directory approval for an explicit external glob path", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        const assertions: Permission.AssertInput[] = []
        return Effect.promise(() => fs.writeFile(path.join(outside.path, "outside.txt"), "outside\n")).pipe(
          Effect.andThen(
            withTools(
              active.path,
              (registry) => executeTool(registry, call("Glob", { path: outside.path, pattern: "*.txt" })),
              assertions,
            ),
          ),
          Effect.tap((result) =>
            Effect.sync(() => {
              expect(result.status).toBe("completed")
              expect(assertions.map((input) => input.action)).toEqual(["external_directory", "Read", "Glob"])
              expect(assertions[0]?.resources).toEqual([path.join(outside.path, "*").replaceAll("\\", "/")])
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  // A client shows the searched folder from the request, so the request names it as resolved here, whatever spelling
  // the call used: `~` is the home folder (class 8, approval display).
  for (const name of ["Glob", "Grep"] as const)
    it.live(`${name} names the resolved folder on its approval for each path spelling`, () =>
      Effect.acquireUseRelease(
        Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
        ([active, outside]) => {
          const rows = [
            { path: `~/${path.relative(Global.Path.home, outside.path)}`, searches: outside.path },
            { path: `../${path.basename(outside.path)}`, searches: outside.path },
            { path: outside.path, searches: outside.path },
            { path: "src", searches: path.join(active.path, "src") },
            ...(process.platform === "win32"
              ? [
                  {
                    path: `/${outside.path[0]!.toLowerCase()}${outside.path.slice(2).replaceAll("\\", "/")}`,
                    searches: outside.path,
                  },
                ]
              : []),
          ]
          return Effect.promise(() => fs.mkdir(path.join(active.path, "src"))).pipe(
            Effect.andThen(
              Effect.forEach(rows, (row) => {
                const assertions: Permission.AssertInput[] = []
                return withTools(
                  active.path,
                  (registry) => executeTool(registry, call(name, { path: row.path, pattern: "needle" })),
                  assertions,
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() =>
                      expect([row.path, assertions.find((item) => item.action === name)?.metadata?.path]).toEqual([
                        row.path,
                        row.searches,
                      ]),
                    ),
                  ),
                )
              }),
            ),
          )
        },
        ([active, outside]) =>
          Effect.promise(() =>
            Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
          ),
      ), CORE_STALL_LIMIT,
    )

  // A repository that is not trusted ships its links: a search through one asks about the real folder, marked as one a
  // link leads to so that only the person's own rules decide it, and its own approval names that folder. A trusted
  // project's link is its own (class 4, class 8).
  for (const name of ["Glob", "Grep"] as const)
    for (const trusted of [false, true])
      it.live(
        `${name} through a link in ${trusted ? "a trusted project asks about the folder it leads to" : "an untrusted project names the real folder"}`,
        () =>
          Effect.acquireUseRelease(
            Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
            ([active, outside]) => {
              const assertions: Permission.AssertInput[] = []
              return Effect.promise(async () => {
                await fs.writeFile(path.join(outside.path, "outside.txt"), "needle\n")
                await fs.symlink(outside.path, path.join(active.path, "linked"), "junction")
              }).pipe(
                Effect.andThen(
                  withTools(
                    active.path,
                    (registry) =>
                      executeTool(
                        registry,
                        call(name, { path: "linked", pattern: name === "Glob" ? "*.txt" : "needle" }),
                      ),
                    assertions,
                    trusted,
                  ),
                ),
                Effect.tap((result) =>
                  Effect.sync(() => {
                    const real = FSUtil.resolve(outside.path)
                    const folder = path.join(real, "*").replaceAll("\\", "/")
                    expect(result.status).toBe("completed")
                    expect(assertions.map((item) => item.action)).toEqual(
                      ["external_directory", "Read", name],
                    )
                    expect(assertions[0]).toMatchObject({ resources: [folder] })
                    // Only a project that is not trusted marks the folder as one a link leads to.
                    if (trusted) expect(assertions[0]).not.toHaveProperty("escaped")
                    else expect(assertions[0]).toMatchObject({ escaped: [folder] })
                    expect(assertions.find((item) => item.action === name)?.metadata?.path).toBe(real)
                  }),
                ),
              )
            },
            ([active, outside]) =>
              Effect.promise(() =>
                Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
              ),
          ),
      )

  // A search reads what it searches, so the person's Read rules for its path decide it as they decide a Read of that
  // path: a Read deny of `*.env` covers Grep of `.env`, whose own rules key on the pattern, and a Read deny of a folder
  // covers a Glob of it. A Read ask asks about the path; other paths are the controls (class 8).
  const readRule = (resource: string, effect: "deny" | "ask"): Permission.Ruleset => [
    { action: "*", resource: "*", effect: "allow" },
    { action: "Read", resource, effect },
  ]
  const readRows = [
    { name: "Grep", input: { path: ".env", pattern: "API_KEY" }, rules: readRule("*.env", "deny"), expect: "denied" },
    { name: "Grep", input: { path: ".env", pattern: "API_KEY" }, rules: readRule("*.env", "ask"), expect: "asked" },
    { name: "Grep", input: { path: "README.md", pattern: "readme" }, rules: readRule("*.env", "deny"), expect: "done" },
    { name: "Glob", input: { path: "secrets", pattern: "*" }, rules: readRule("secrets", "deny"), expect: "denied" },
    { name: "Glob", input: { path: "secrets", pattern: "*" }, rules: readRule("secrets", "ask"), expect: "asked" },
    { name: "Glob", input: { path: "src", pattern: "*" }, rules: readRule("secrets", "deny"), expect: "done" },
  ] as const
  for (const row of readRows)
    it.live(
      `${row.name} of ${row.input.path} under a Read ${row.rules[1]!.effect} of ${row.rules[1]!.resource} is ${row.expect}`,
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) => {
            const assertions: Permission.AssertInput[] = []
            return Effect.promise(async () => {
              await fs.writeFile(path.join(tmp.path, ".env"), "API_KEY=SECRET-MARKER\n")
              await fs.writeFile(path.join(tmp.path, "README.md"), "readme\n")
              await fs.mkdir(path.join(tmp.path, "secrets"))
              await fs.writeFile(path.join(tmp.path, "secrets", "key.pem"), "key\n")
              await fs.mkdir(path.join(tmp.path, "src"))
              await fs.writeFile(path.join(tmp.path, "src", "a.ts"), "a\n")
            }).pipe(
              Effect.andThen(
                withTools(
                  tmp.path,
                  (registry) => executeTool(registry, call(row.name, row.input)),
                  assertions,
                  true,
                  row.rules,
                ),
              ),
              Effect.tap((result) =>
                Effect.sync(() => {
                  const read = assertions.filter((item) => item.action === "Read")
                  expect(read.map((item) => item.resources)).toEqual([[row.input.path]])
                  if (row.expect === "denied") {
                    expect(result.status).toBe("error")
                    expect(assertions.map((item) => item.action)).toEqual(["Read"])
                    expect(JSON.stringify(result)).not.toContain("SECRET-MARKER")
                    expect(JSON.stringify(result)).not.toContain("key.pem")
                  }
                  if (row.expect === "asked") {
                    expect(Permission.evaluate("Read", row.input.path, row.rules).effect).toBe("ask")
                    expect(result.status).toBe("completed")
                  }
                  if (row.expect === "done") expect(result.status).toBe("completed")
                }),
              ),
            )
          },
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
        ), CORE_STALL_LIMIT,
    )

  it.live("globs through an in-location external symlink after asking about the folder it leads to", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => Promise.all([tmpdir(), tmpdir()])),
      ([active, outside]) => {
        if (process.platform === "win32") return Effect.void
        const assertions: Permission.AssertInput[] = []
        return Effect.promise(async () => {
          await fs.writeFile(path.join(outside.path, "outside.txt"), "outside\n")
          await fs.symlink(outside.path, path.join(active.path, "linked"))
        }).pipe(
          Effect.andThen(
            withTools(
              active.path,
              (registry) => executeTool(registry, call("Glob", { path: "linked", pattern: "*.txt" })),
              assertions,
            ),
          ),
          Effect.tap((result) =>
            Effect.sync(() => {
              expect(result.status).toBe("completed")
              expect(assertions.map((input) => input.action)).toEqual(["external_directory", "Read", "Glob"])
              expect(result).toMatchObject({
                output: [{ path: path.join("linked", "outside.txt"), type: "file" }],
                content: [{ type: "text", text: path.join(active.path, "linked", "outside.txt") }],
              })
            }),
          ),
        )
      },
      ([active, outside]) =>
        Effect.promise(() =>
          Promise.all([active[Symbol.asyncDispose](), outside[Symbol.asyncDispose]()]).then(() => undefined),
        ),
    ),
  )

  it.live("grep lists files, counts matches, pages, and shows context", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        await Bun.write(path.join(tmp.path, "a.ts"), "one\nneedle a1\ntwo\nthree\nfour\nneedle a2\nfive\n")
        await Bun.write(path.join(tmp.path, "b.py"), "needle b1\n")
        await Bun.write(path.join(tmp.path, "c.ts"), "nothing here\n")
        // Oldest first, so files_with_matches lists b.py before a.ts.
        await fs.utimes(path.join(tmp.path, "a.ts"), new Date(1_000_000), new Date(1_000_000))
        await fs.utimes(path.join(tmp.path, "b.py"), new Date(2_000_000), new Date(2_000_000))
      })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const text = (result: { content?: readonly { type: string; text?: string }[] }) =>
            result.content?.[0]?.type === "text" ? (result.content[0].text ?? "") : ""

          const files = yield* executeTool(
            registry,
            call("Grep", { pattern: "needle", outputMode: "files_with_matches" }),
          )
          expect(files.output).toEqual({ files: ["b.py", "a.ts"] })
          expect(files.metadata).toEqual({ matches: 2, truncated: false })

          const counts = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "count" }))
          expect(counts.output).toEqual({
            counts: expect.arrayContaining([
              { path: "a.ts", count: 2 },
              { path: "b.py", count: 1 },
            ]),
          })
          expect(counts.metadata).toEqual({ matches: 3, truncated: false })

          const typed = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle", type: "py" }))
          expect(typed.metadata).toEqual({ matches: 1, truncated: false })

          const paged = yield* executeTool(
            registry,
            call("Grep", { outputMode: "content", pattern: "needle", path: "a.ts", offset: 1, limit: 1 }),
          )
          expect(paged.metadata).toEqual({ matches: 1, truncated: false })
          expect(text(paged)).toContain("Line 6: needle a2")
          // The match line, not "a1" alone: the random temporary folder in the result's path can hold those letters.
          expect(text(paged)).not.toContain("needle a1")

          const context = yield* executeTool(registry, call("Grep", { outputMode: "content", pattern: "needle", path: "a.ts", context: 1 }))
          expect(context.metadata).toEqual({ matches: 2, truncated: false })
          expect(text(context)).toContain(
            [
              "  Line 1- one",
              "  Line 2: needle a1",
              "  Line 3- two",
              "  --",
              "  Line 5- four",
              "  Line 6: needle a2",
              "  Line 7- five",
            ].join("\n"),
          )

          const multiline = yield* executeTool(
            registry,
            call("Grep", { outputMode: "content", pattern: "two.three", path: "a.ts", multiline: true }),
          )
          expect(multiline.metadata).toEqual({ matches: 1, truncated: false })
        }),
      )
    }), CORE_STALL_LIMIT,
  )

  it.live("glob lists the oldest files first", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        for (const [file, time] of [
          ["old.ts", 1_000_000],
          ["new.ts", 3_000_000],
          ["middle.ts", 2_000_000],
        ] as const) {
          await Bun.write(path.join(tmp.path, file), "x\n")
          await fs.utimes(path.join(tmp.path, file), new Date(time), new Date(time))
        }
      })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call("Glob", { pattern: "**/*.ts" }))
          expect(result.output).toEqual([
            { path: "old.ts", type: "file" },
            { path: "middle.ts", type: "file" },
            { path: "new.ts", type: "file" },
          ])
        }),
      )
    }),
  )

  // FU-M3-305: the listing includes what .gitignore names, and leaves out what the person's Read rules deny.
  it.live("glob lists a file that .gitignore names, and a hidden one", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(tmp.path, ".git"))
        await Bun.write(path.join(tmp.path, ".gitignore"), "ignored.ts\nbuild/\n")
        await Bun.write(path.join(tmp.path, "ignored.ts"), "x\n")
        // A file inside an ignored folder is only listed when the search itself ignores no ignore file.
        await Bun.write(path.join(tmp.path, "build", "inside.ts"), "x\n")
        await Bun.write(path.join(tmp.path, ".dotfile.ts"), "x\n")
        await Bun.write(path.join(tmp.path, "plain.ts"), "x\n")
      })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call("Glob", { pattern: "**/*.ts" }))
          expect((result.output as ReadonlyArray<{ path: string }>).map((entry) => entry.path).sort()).toEqual([
            ".dotfile.ts",
            path.join("build", "inside.ts"),
            "ignored.ts",
            "plain.ts",
          ])
        }),
      )
    }),
  )

  for (const row of [
    { name: "a Read deny leaves a denied file unlisted", rules: readRuleForGlob("*.env", "deny"), listed: false },
    { name: "a Read ask leaves it listed", rules: readRuleForGlob("*.env", "ask"), listed: true },
    { name: "no rule leaves it listed (control)", rules: [] as Permission.Ruleset, listed: true },
  ] as const)
    it.live(`glob: ${row.name}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* Effect.promise(async () => {
          await Bun.write(path.join(tmp.path, ".env"), "API_KEY=SECRET-MARKER\n")
          await Bun.write(path.join(tmp.path, "notes.md"), "notes\n")
        })
        const assertions: Permission.AssertInput[] = []
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(registry, call("Glob", { pattern: "*" }))
              const names = (result.output as ReadonlyArray<{ path: string }>).map((entry) => entry.path).sort()
              expect(names).toEqual(row.listed ? [".env", "notes.md"] : ["notes.md"])
              expect(JSON.stringify(result)).not.toContain("SECRET-MARKER")
              // Nobody is asked about the files that are left out: the one question is the search folder's own.
              expect(assertions.filter((item) => item.action === "Read").map((item) => item.resources)).toEqual([["."]])
            }),
          assertions,
          true,
          row.rules,
        )
      }),
    )

  it.live("glob fills the limit with readable files when a denied one is among the first", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        for (const [file, time] of [
          ["a.env", 1_000_000],
          ["b.env", 2_000_000],
          ["c.ts", 3_000_000],
          ["d.ts", 4_000_000],
        ] as const) {
          await Bun.write(path.join(tmp.path, file), "x\n")
          await fs.utimes(path.join(tmp.path, file), new Date(time), new Date(time))
        }
      })
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call("Glob", { pattern: "*", limit: 2 }))
            expect(result.output).toEqual([
              { path: "c.ts", type: "file" },
              { path: "d.ts", type: "file" },
            ])
            expect(result.metadata).toEqual({ count: 2, truncated: false })
          }),
        undefined,
        true,
        readRuleForGlob("*.env", "deny"),
      )
    }),
  )
})

function readRuleForGlob(resource: string, effect: "deny" | "ask"): Permission.Ruleset {
  return [
    { action: "*", resource: "*", effect: "allow" },
    { action: "Read", resource, effect },
  ]
}

// permissions-3-p2 test 16, §4.0 G10 (FU-M2-129, class 8 approval display): the question Glob puts to the person names
// the folder it searches as resolved, in `metadata.root` as in `metadata.path`, never the call's spelling. Driven
// through the runner: a prompt admitted through `Session.prompt`, the real `SessionRunner`, registry and `Permission`, and
// a scripted model that calls Glob with a spelling that climbs out and back in. The person's `Glob * ask` makes the call
// ask. Mutation: restore `root: searchPath ?? "."` (the question then names `./src/../src`).
describe("permissions-3-p2: Glob's question names the resolved folder", () => {
  it.live(
    "Glob metadata root is the resolved place",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          files: { "repo/src/a.ts": "a\n" },
          user: { permissions: [rule("Glob", "*", "ask")] },
        })
        yield* s.push(calls({ id: "glob", name: "Glob", input: { path: "./src/../src", pattern: "*.ts" } }), done())
        yield* s.sessions.prompt({ sessionID: s.sessionID, text: "list" })
        const request = yield* s.asked
        expect(request.action).toBe("Glob")
        expect(request.metadata?.root).not.toBe("./src/../src")
        expect(request.metadata?.root).toBe(request.metadata?.path)
        expect(slashed(String(request.metadata?.path))).toEndWith("src")
        yield* s.permission.reply({ requestID: request.id, reply: "reject" })
        yield* s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"))
      }),
    CORE_STALL_LIMIT,
  )
})

// sweep-m6-b-grep (FU-M3-073, FU-M3-072, FU-M3-075): Grep follows the reference's defaults, runs ripgrep in parallel and
// sorts in process, and never reads an incomplete or unreadable search as "no matches". Every row is a Grep call through
// the tool registry with the real ripgrep binary. A forced row wraps the Environment's spawner (or its files): it passes
// ripgrep's real output and then holds the stream open, or answers with a failure, and the deadline is reached with
// `TestClock`, so no row waits for real time or load to hit the moment it tests (class 7).
describe("sweep-m6-b-grep", () => {
  const text = (result: ToolExecution) =>
    result.status === "completed"
      ? result.content?.[0]?.type === "text"
        ? result.content[0].text
        : ""
      : (result.error?.message ?? "")
  /** Every string in a value, however deep. */
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.flatMap(strings)
        : typeof value === "object" && value !== null
          ? Object.values(value).flatMap(strings)
          : []
  // C0 controls but tab and line breaks, DEL and the right-to-left override: what a binary file can carry to a terminal.
  const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‮]/
  const isRipgrep = (command: ChildProcess.Command) =>
    command._tag === "StandardCommand" && /^rg(\.exe)?$/i.test(path.basename(command.command))

  /** The host environment with its spawner, its files or both wrapped for a forced row. */
  const environmentWith = (wrap: {
    readonly spawn?: (
      command: ChildProcess.Command,
      host: Environment.Interface,
    ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError, Scope.Scope>
    readonly files?: (files: Environment.Files) => Partial<Environment.Files>
  }) =>
    Environment.node.replace(
      Layer.effect(
        Environment.Service,
        Effect.gen(function* () {
          const host = yield* Environment.Service
          return Environment.Service.of({
            ...host,
            files: { ...host.files, ...wrap.files?.(host.files) },
            spawner: wrap.spawn
              ? ChildProcessSpawner.make((command) => wrap.spawn!(command, host))
              : host.spawner,
          })
        }),
      ).pipe(Layer.provide(hostEnvironmentLayer)),
    )

  const fakeHandle = (input: {
    readonly stdout: Stream.Stream<Uint8Array>
    readonly stderr?: Stream.Stream<Uint8Array>
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>
  }) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: input.exitCode,
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      stdout: input.stdout,
      stderr: input.stderr ?? Stream.empty,
      all: input.stdout,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    })

  /**
   * Ripgrep really runs, and every line it writes is passed on; then its output stays open and it never exits, as a
   * search of a large tree does at its deadline. `ended` is done once the last real line was passed on, and `killed` once
   * the call let go of the process.
   */
  const heldOpen = (ended: Deferred.Deferred<void>, killed: Deferred.Deferred<void>) =>
    environmentWith({
      spawn: (command, host) =>
        Effect.gen(function* () {
          const handle = yield* host.spawner.spawn(command)
          if (!isRipgrep(command)) return handle
          yield* Effect.addFinalizer(() => Deferred.succeed(killed, undefined))
          return ChildProcessSpawner.makeHandle({
            ...handle,
            stdout: handle.stdout.pipe(
              Stream.concat(Stream.fromEffect(Deferred.succeed(ended, undefined)).pipe(Stream.drain)),
              Stream.concat(Stream.never),
            ),
            exitCode: Effect.never,
          })
        }),
    })

  /** A ripgrep that writes nothing and never exits; `spawned` is done once it was started. */
  const silent = (spawned: Deferred.Deferred<void>) =>
    environmentWith({
      spawn: (command, host) =>
        isRipgrep(command)
          ? Deferred.succeed(spawned, undefined).pipe(
              Effect.as(fakeHandle({ stdout: Stream.never, exitCode: Effect.never })),
            )
          : host.spawner.spawn(command),
    })

  /** Ripgrep really runs, and each JSON line it writes is passed through `edit` first. */
  const rewritten = (edit: (record: { type: string; data: Record<string, unknown> }) => unknown) =>
    environmentWith({
      spawn: (command, host) =>
        Effect.gen(function* () {
          const handle = yield* host.spawner.spawn(command)
          if (!isRipgrep(command)) return handle
          const stdout = handle.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.map((line) => `${line.trim() === "" ? line : JSON.stringify(edit(JSON.parse(line)))}\n`),
            Stream.encodeText,
          )
          return ChildProcessSpawner.makeHandle({ ...handle, stdout, all: stdout })
        }),
    })

  // The deadline Grep keeps on this machine: 60 s where the WSL check says WSL, 20 s elsewhere.
  const kind = SandboxPlatform.platform({ platform: process.platform, release: os.release(), env: process.env })
  const deadline = kind === "wsl1" || kind === "wsl2" ? 60 : 20
  // A real pause, for the fibers a clock move woke to finish their work.
  const settle = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  const write = (root: string, files: Record<string, string | Uint8Array>) =>
    Effect.promise(async () => {
      for (const [file, body] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
        await Bun.write(path.join(root, file), body)
      }
    })
  const touch = (root: string, times: ReadonlyArray<readonly [string, number]>) =>
    Effect.promise(async () => {
      for (const [file, seconds] of times)
        await fs.utimes(path.join(root, file), new Date(seconds * 1_000), new Date(seconds * 1_000))
    })

  // T1, rows 1 and 2 (D1): a call that names no mode lists the matching files, as the reference's default does. The
  // control names content and gets the lines. Mutation: default back to content.
  it.live("T1: a Grep call with no outputMode lists the matching files", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "needle a\n", "b.txt": "needle b\n", "c.txt": "haystack\n" })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const files = yield* executeTool(registry, call("Grep", { pattern: "needle" }))
          expect(files.status).toBe("completed")
          expect((files.output as { files?: string[] }).files?.toSorted()).toEqual(["a.txt", "b.txt"])
          expect(text(files)).toStartWith("Found 2 files")

          const content = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
          expect(content.status).toBe("completed")
          expect(content.output).toHaveLength(2)
          expect(text(content)).toStartWith("Found 2 matches")
          expect(text(content)).toContain("Line 1: needle a")
        }),
      )
    }),
  )

  // T2, row 3 (D2): count counts matching lines, as ripgrep's `--count` does, not every occurrence. Mutation:
  // `--count-matches`.
  it.live("T2: count counts matching lines, not occurrences", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "count.txt": "needle needle\nneedle\nhaystack\n" })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "count" }))
          expect(result.output).toEqual({ counts: [{ path: "count.txt", count: 2 }] })
          expect(text(result)).toMatch(/\b2 matching lines in 1 file\b/)
        }),
      )
    }),
  )

  // T3, rows 4 to 7 (D3): `limit: 0` lifts the cap in every mode; content still pages by its token budget. The omitted
  // limit stays 250 and a negative one is refused at decode. Mutation: treat 0 as the default.
  it.live(
    "T3: limit 0 returns every result from the offset on",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, {
          ...Object.fromEntries(
            Array.from({ length: 300 }, (_, index) => [`files/f${String(index).padStart(3, "0")}.txt`, "needle\n"]),
          ),
          "many.txt": "needle\n".repeat(300),
        })
        yield* withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const grep = (input: Record<string, unknown>) =>
              executeTool(registry, call("Grep", { pattern: "needle", ...input }))
            const listed = (result: ToolExecution) => {
              const output = result.output as { files?: string[]; counts?: unknown[] } | undefined
              return output?.files ?? output?.counts ?? []
            }
            for (const outputMode of ["files_with_matches", "count"] as const) {
              const all = yield* grep({ path: "files", outputMode, limit: 0 })
              expect({ outputMode, status: all.status, found: listed(all).length }).toEqual({
                outputMode,
                status: "completed",
                found: 300,
              })
              expect(all.metadata).toMatchObject({ truncated: false })
              expect(text(all)).not.toContain("Results are truncated")
              const rest = yield* grep({ path: "files", outputMode, offset: 10, limit: 0 })
              expect({ outputMode, found: listed(rest).length }).toEqual({ outputMode, found: 290 })
              expect(text(rest)).not.toContain("Results are truncated")
            }

            const content = yield* grep({ path: "many.txt", outputMode: "content", limit: 0 })
            expect(content.status).toBe("completed")
            expect(content.metadata).toMatchObject({ matches: 300, truncated: false })
            expect(text(content)).toStartWith("Found 300 matches")
            expect(text(content)).not.toContain("Results are truncated")

            // Controls: the omitted limit is 250, and a negative one is refused at decode.
            const omitted = yield* grep({ path: "files", outputMode: "files_with_matches" })
            expect(listed(omitted)).toHaveLength(250)
            expect(omitted.metadata).toMatchObject({ truncated: true })
            const negative = yield* grep({ limit: -1 })
            expect(negative.status).toBe("error")
            expect(negative.error?.type).toBe("tool.input-invalid")
          }),
        )
      }),
    CORE_STALL_LIMIT,
  )

  // T4, rows 8 and 9 (D4): `context` wins over `before` and `after`. The control gives `before` alone. Mutations: restore
  // `before ?? context`; with `limit: 0`, drop the context rows after the page's first offset.
  it.live("T4: context wins over before and after", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "ctx.txt": "l1\nl2\nl3\nl4\nneedle\nl6\nl7\nl8\nl9\n" })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const lines = (input: Record<string, unknown>) =>
            executeTool(
              registry,
              call("Grep", { pattern: "needle", path: "ctx.txt", outputMode: "content", ...input }),
            ).pipe(Effect.map((result) => (result.output as { line: number }[]).map((row) => row.line)))
          expect(yield* lines({ context: 1, before: 3 })).toEqual([4, 5, 6])
          expect(yield* lines({ context: 1, after: 3 })).toEqual([4, 5, 6])
          expect(yield* lines({ before: 2 })).toEqual([3, 4, 5])
          // With no cap a match keeps its context rows too.
          expect(yield* lines({ context: 1, limit: 0 })).toEqual([4, 5, 6])
        }),
      )
    }),
  )

  // T6, row 11 (D5): files mode stats each found file through the Environment's files and lists the newest first, by
  // path on a tie, and a file whose stat fails as time 0. Ripgrep's lines are handed on in descending path order, so
  // neither its own order nor the folder's can put the tied files in place, and the newest file that can be read is not
  // first by path. Mutations: drop the tie-break; sort by path alone; fail the batch on a stat error.
  it.live("T6: files mode lists the newest first, ties by path, a failed stat last", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"]
      yield* write(tmp.path, Object.fromEntries(names.map((name) => [name, "needle\n"])))
      yield* touch(tmp.path, [
        ["a.txt", 3_000],
        ["b.txt", 3_000],
        ["c.txt", 3_000],
        ["d.txt", 1_000],
        ["e.txt", 5_000],
        ["f.txt", 4_000],
      ])
      const reversed = environmentWith({
        spawn: (command, host) =>
          Effect.gen(function* () {
            const handle = yield* host.spawner.spawn(command)
            if (!isRipgrep(command)) return handle
            // Files mode writes each path and a NUL.
            const records = (yield* handle.stdout.pipe(Stream.decodeText, Stream.runCollect)).join("").split("\0")
            const stdout = Stream.make(
              new TextEncoder().encode(
                records
                  .filter((record) => record !== "")
                  .toSorted()
                  .toReversed()
                  .map((record) => `${record}\0`)
                  .join(""),
              ),
            )
            return ChildProcessSpawner.makeHandle({ ...handle, stdout, all: stdout })
          }),
        // The newest file's stat fails, so it sorts as time 0, after the oldest.
        files: (files) => ({
          stat: (file) =>
            path.basename(file) === "e.txt"
              ? Effect.fail(new Environment.Failed({ path: file, cause: new Error("stat refused") }))
              : files.stat(file),
        }),
      })
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(
              registry,
              call("Grep", { pattern: "needle", outputMode: "files_with_matches" }),
            )
            expect(result.status).toBe("completed")
            expect(result.output).toEqual({ files: ["f.txt", "a.txt", "b.txt", "c.txt", "d.txt", "e.txt"] })
          }),
        undefined,
        true,
        [],
        [reversed],
      )
    }),
  )

  // T7, row 13 (D7), forced: every row has arrived and ripgrep is still running when the deadline passes. The call
  // returns those rows, says the search may be incomplete, and lets ripgrep go. Mutation: restore fail-on-timeout.
  for (const outputMode of ["content", "files_with_matches", "count"] as const)
    it.effect(`T7: ${outputMode}: a search that reaches its deadline returns the rows that arrived`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "a.txt": "needle a\n", "b.txt": "needle b\n", "c.txt": "needle c\n" })
        const ended = yield* Deferred.make<void>()
        const killed = yield* Deferred.make<void>()
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const fiber = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode })).pipe(
                Effect.forkChild,
              )
              yield* Deferred.await(ended)
              // Past this deadline, and past every deadline Grep has had.
              yield* TestClock.adjust("61 seconds")
              const result = yield* Fiber.join(fiber)
              expect({ outputMode, status: result.status, text: text(result) }).toMatchObject({
                outputMode,
                status: "completed",
              })
              for (const file of ["a.txt", "b.txt", "c.txt"]) expect(text(result)).toContain(file)
              expect(text(result)).toMatch(
                /\(The search stopped after \d+ seconds and may be incomplete\. Narrow the path or pattern\.\)/,
              )
              expect(result.metadata).toMatchObject({ truncated: true, incomplete: true })
              expect(yield* Deferred.isDone(killed)).toBe(true)
            }),
          undefined,
          true,
          [],
          [heldOpen(ended, killed)],
        )
      }),
    )

  // T8, row 14 (D7), forced: nothing has arrived when the deadline passes. The call fails with the typed timeout and
  // never reads as "No matches found". Mutation: return `[]` on timeout.
  for (const outputMode of ["content", "files_with_matches", "count"] as const)
    it.effect(`T8: ${outputMode}: a search with nothing found by its deadline fails`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "a.txt": "needle a\n" })
        const spawned = yield* Deferred.make<void>()
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const fiber = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode })).pipe(
                Effect.forkChild,
              )
              yield* Deferred.await(spawned)
              yield* TestClock.adjust("61 seconds")
              const result = yield* Fiber.join(fiber)
              expect({ outputMode, status: result.status }).toEqual({ outputMode, status: "error" })
              expect(text(result)).toMatch(/timed out after \d+ seconds/)
              expect(JSON.stringify(result)).not.toContain("No matches found")
            }),
          undefined,
          true,
          [],
          [silent(spawned)],
        )
      }),
    )

  // T14, row 21 (D8), forced: Grep's deadline is 20 s (60 s where the WSL check says WSL), counted on the clock the call
  // runs on. One second short of it the call is still waiting; at it, the call fails with the timeout. Mutation: 30 s.
  it.effect("T14: Grep's deadline is 20 seconds, 60 under WSL", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "needle a\n" })
      const spawned = yield* Deferred.make<void>()
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const fiber = yield* executeTool(
              registry,
              call("Grep", { pattern: "needle", outputMode: "content" }),
            ).pipe(Effect.forkChild)
            yield* Deferred.await(spawned)
            yield* TestClock.adjust(`${deadline - 1} seconds`)
            yield* settle(200)
            expect(fiber.pollUnsafe()).toBeUndefined()
            yield* TestClock.adjust("1 second")
            // Once the deadline fired the call has only its error left to map; the real bound turns a call that is still
            // waiting into a readable failure rather than a hang.
            const result = yield* Fiber.join(fiber).pipe(
              Effect.raceFirst(settle(10_000).pipe(Effect.as("still waiting" as const))),
            )
            expect(result === "still waiting" ? result : result.status).toBe("error")
            if (result !== "still waiting") expect(text(result)).toContain(`timed out after ${deadline} seconds`)
          }),
        undefined,
        true,
        [],
        [silent(spawned)],
      )
    }),
  )

  // T14, the duration choice on its own (D8): 60 s on WSL 1 and WSL 2, 20 s on every other kind of system. Glob keeps its
  // 30 s. The choice is `FileSystem.grepTimeoutMs`. Mutation: 30 s.
  it.live("T14: the deadline for each kind of system", () =>
    Effect.sync(() => {
      expect(
        (["linux", "darwin", "win32", "wsl1", "wsl2", undefined] as const).map((each) => [
          each,
          FileSystem.grepTimeoutMs(each),
        ]),
      ).toEqual([
        ["linux", 20_000],
        ["darwin", 20_000],
        ["win32", 20_000],
        ["wsl1", 60_000],
        ["wsl2", 60_000],
        [undefined, 20_000],
      ])
      expect(FileSystem.DEFAULT_SEARCH_TIMEOUT_MS).toBe(30_000)
    }),
  )

  // T9, row 12 (D6): a ripgrep that cannot start its threads is run once more with one thread, for this call only; a
  // second failure fails the call. Each start after the failures it is given runs the real ripgrep, so a retry that
  // never stops would succeed on its third start and still fail the row. Mutations: no retry; retry forever.
  const EAGAIN = "rg: failed to spawn thread: Resource temporarily unavailable (os error 11) EAGAIN\n"
  const oneThread = (args: ReadonlyArray<string>) =>
    args.some((arg, index) => (arg === "-j" || arg === "--threads") && args[index + 1] === "1") ||
    args.includes("-j1") ||
    args.includes("--threads=1")
  for (const failures of [1, 2])
    it.live(
      `T9: ${failures === 1 ? "a ripgrep that cannot start its threads is run again with one" : "a second thread failure fails the call"}`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* write(tmp.path, { "a.txt": "needle a\n" })
          const starts: string[][] = []
          const failing = environmentWith({
            spawn: (command, host) =>
              Effect.gen(function* () {
                if (!isRipgrep(command) || command._tag !== "StandardCommand") return yield* host.spawner.spawn(command)
                starts.push([...command.args])
                if (starts.length > failures) return yield* host.spawner.spawn(command)
                return fakeHandle({
                  stdout: Stream.empty,
                  stderr: Stream.make(new TextEncoder().encode(EAGAIN)),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(2)),
                })
              }),
          })
          yield* withTools(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
                expect(starts.map(oneThread)).toEqual([false, true])
                if (failures === 1) {
                  expect(result.status).toBe("completed")
                  expect(text(result)).toContain("Line 1: needle a")
                  return
                }
                expect(result.status).toBe("error")
                expect(JSON.stringify(result)).not.toContain("No matches found")
              }),
            undefined,
            true,
            [],
            [failing],
          )
        }),
    )

  // T10, row 15 (D10): when every match and context record ripgrep writes fails to decode, the call fails and says the
  // output could not be read; it never says "No matches found". Mutation: return `[]`.
  it.live("T10: a search whose every record fails to decode fails", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "l1\nneedle a\nl3\n", "b.txt": "needle b\n" })
      const broken = rewritten((record) =>
        record.type === "match" || record.type === "context"
          ? { ...record, data: { ...record.data, line_number: 0 } }
          : record,
      )
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(
              registry,
              call("Grep", { pattern: "needle", outputMode: "content", context: 1 }),
            )
            expect(result.status).toBe("error")
            expect(text(result)).toMatch(/could not be read/)
            expect(JSON.stringify(result)).not.toContain("No matches found")
          }),
        undefined,
        true,
        [],
        [broken],
      )
    }),
  )

  // T11, row 16 (D10): a record that fails to decode costs only itself, and the page says how many were left out, an
  // empty page past the last match too, and the call logs one line for them. Mutations: drop the count; drop it from an
  // empty page; log a line per skipped record.
  it.live("T11: records that fail to decode are counted under the page", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "needle one\nneedle two\nneedle three\n" })
      const broken = rewritten((record) =>
        record.type === "match" && record.data.line_number !== 1
          ? { ...record, data: { ...record.data, line_number: 0 } }
          : record,
      )
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const warnings: unknown[] = []
            const logger = Logger.make((entry) => {
              const [message, fields] = Array.isArray(entry.message) ? entry.message : [entry.message]
              if (message === "Skipped ripgrep records that could not be decoded") warnings.push(fields)
            })
            const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" })).pipe(
              Effect.provide(Logger.layer([logger])),
            )
            // One log line for the call, however many records it skipped.
            expect(warnings).toEqual([{ skipped: 2 }])
            expect(result.status).toBe("completed")
            expect(text(result)).toContain("Line 1: needle one")
            expect(text(result)).not.toContain("needle two")
            expect(text(result)).toContain("(2 results could not be read and are not shown.)")
            // A page past the last match still says that results were left out.
            const past = yield* executeTool(
              registry,
              call("Grep", { pattern: "needle", outputMode: "content", offset: 5 }),
            )
            expect(past.status).toBe("completed")
            expect(text(past)).toContain("(2 results could not be read and are not shown.)")
          }),
        undefined,
        true,
        [],
        [broken],
      )
    }),
  )

  // T12, rows 17 to 19 (D9, class 9): a binary file named as the path shows one line and none of its bytes. The control
  // is a text file with an escape and no NUL, whose lines are kept; a binary file in a searched folder is skipped, as
  // ripgrep skips it. Mutation: ignore `binary_offset`.
  it.live("T12: a binary file named as the path shows one line and none of its bytes", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const encode = (value: string) => new TextEncoder().encode(value)
      yield* write(tmp.path, {
        "bin.dat": new Uint8Array([...encode("needle one\u001b[31m\u0007\n"), 0, ...encode("‮ BINLINE needle two\n")]),
        "text.txt": "needle \u001b[1mESCLINE\n",
        "folder/skipped.dat": new Uint8Array([0, 0, ...encode("needle BINSKIP\n")]),
        "folder/ok.txt": "needle OKLINE\n",
      })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const grep = (target: string) =>
            executeTool(registry, call("Grep", { pattern: "needle", path: target, outputMode: "content" }))
          const named = yield* grep("bin.dat")
          expect(named.status).toBe("completed")
          expect(text(named)).toContain(`${path.join(tmp.path, "bin.dat")}: binary file matches`)
          expect(strings(named).filter((value) => CONTROL.test(value))).toEqual([])
          expect(JSON.stringify(named)).not.toContain("BINLINE")
          expect(JSON.stringify(named)).not.toContain("needle one")

          const plain = yield* grep("text.txt")
          expect(text(plain)).toContain("  Line 1: needle \\x1b[1mESCLINE")
          expect(CONTROL.test(text(plain))).toBe(false)
          expect(text(plain)).not.toContain("binary file matches")

          const folder = yield* grep("folder")
          expect(text(folder)).toContain("OKLINE")
          expect(JSON.stringify(folder)).not.toContain("skipped.dat")
          expect(JSON.stringify(folder)).not.toContain("BINSKIP")
        }),
      )
    }),
  )

  // A gap between two rows of one file is marked `--` only on a page that shows context rows; without them every row is
  // a match and a gap says nothing. Mutation: mark every gap.
  it.live("a gap between rows of one file is marked only when context rows are shown", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "needle 1\nx\nx\nx\nneedle 5\n" })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const grep = (extra: Record<string, number>) =>
            executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content", ...extra }))
          const bare = yield* grep({})
          expect(text(bare)).toBe(
            ["Found 2 matches", `${path.join(tmp.path, "a.txt")}:`, "  Line 1: needle 1", "  Line 5: needle 5"].join(
              "\n",
            ),
          )
          const context = yield* grep({ context: 1 })
          expect(text(context)).toBe(
            [
              "Found 2 matches",
              `${path.join(tmp.path, "a.txt")}:`,
              "  Line 1: needle 1",
              "  Line 2- x",
              "  --",
              "  Line 4- x",
              "  Line 5: needle 5",
            ].join("\n"),
          )
        }),
      )
    }),
  )

  // D9 in a searched folder: ripgrep writes the rows of a file whose NUL comes after its first buffer, and only then
  // takes the file for binary. Those rows are dropped too, and the file's one line sits in path order between the other
  // files, each set apart by a blank line. Mutations: ignore `binary_offset`; no blank line before the binary line or
  // after it.
  it.live("T12: a file found binary after its first rows shows one line among the other files", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const encode = (value: string) => new TextEncoder().encode(value)
      yield* write(tmp.path, {
        "a.txt": "needle early\n",
        "late.dat": new Uint8Array([
          ...encode(`needle LATELINE\u001b[31m\n${"x".repeat(200_000)}\n`),
          0,
          ...encode("needle after\n"),
        ]),
        "z.txt": "needle last\n",
      })
      yield* withTools(tmp.path, (registry) =>
        Effect.gen(function* () {
          const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
          expect(result.status).toBe("completed")
          expect(text(result)).toBe(
            [
              "Found 3 matches",
              `${path.join(tmp.path, "a.txt")}:`,
              "  Line 1: needle early",
              "",
              `${path.join(tmp.path, "late.dat")}: binary file matches`,
              "",
              `${path.join(tmp.path, "z.txt")}:`,
              "  Line 1: needle last",
            ].join("\n"),
          )
          expect(JSON.stringify(result)).not.toContain("LATELINE")
          expect(strings(result).filter((value) => CONTROL.test(value))).toEqual([])
        }),
      )
    }),
  )

  // Coordinator decision of 13 Dec, the review's probe through the real ripgrep (class 9). big.dat holds a NUL on a line
  // that does not match and then 200,000 matching lines that carry an escape, a bell and a right-to-left override, so
  // ripgrep's output passes 20 MB before the file's `end` record and no row it writes holds the NUL. Named as the path,
  // and in a searched folder where its NUL comes after the bound, its lines are shown with those characters written out,
  // under a note that the file was cut. small.dat, the first 200 bytes of big.dat, reaches its `end` and is one binary
  // line. A text file keeps its tab, writes out its escape and a lone carriage return, a context line is written out as
  // a matching one is, and a multiline match in a CRLF file keeps its line break. Mutations: show a line's text as read, or only for files ripgrep did not take for binary;
  // trust the NUL check alone (big.dat then shows its lines unwritten); write out tabs too; keep the CR of a CRLF. These
  // rows, and the others that read 20 MB, run under the test clock, which holds Grep's deadline, so a loaded machine that
  // reads the output slowly never reaches it.
  const encoded = (value: string) => new TextEncoder().encode(value)
  const probeLine = "needle \u001b[31mRED\u0007 \u202e ESCLINE\n"
  const big = (head: Uint8Array, tail: Uint8Array) =>
    new Uint8Array([...head, ...encoded(probeLine.repeat(200_000)), ...tail])
  const earlyNul = big(new Uint8Array([...encoded("header\n"), 0, ...encoded("\n")]), new Uint8Array())
  const probeShown = "needle \\x1b[31mRED\\x07 \\u{202e} ESCLINE"
  const cutNote = (file: string) =>
    `(${file} was cut at ripgrep's 20 MB output bound before ripgrep finished reading it, so it may be a binary file.)`
  for (const row of [
    {
      name: "big.dat named as the path",
      file: "big.dat",
      body: earlyNul,
      args: { path: "big.dat", limit: 2 },
      shown: (root: string) => [`${path.join(root, "big.dat")}:`, `  Line 3: ${probeShown}`, `  Line 4: ${probeShown}`],
      note: (root: string) => cutNote(path.join(root, "big.dat")),
    },
    {
      name: "a folder whose file's NUL comes after the bound",
      file: "dir/late.dat",
      body: big(new Uint8Array(), new Uint8Array([0, ...encoded("needle after\n")])),
      args: { path: "dir", limit: 2 },
      shown: (root: string) => [`${path.join(root, "dir", "late.dat")}:`, `  Line 1: ${probeShown}`, `  Line 2: ${probeShown}`],
      note: (root: string) => cutNote(path.join(root, "dir", "late.dat")),
    },
    {
      name: "small.dat, which ripgrep ends as binary",
      file: "small.dat",
      body: earlyNul.slice(0, 200),
      args: { path: "small.dat" },
      shown: (root: string) => [`${path.join(root, "small.dat")}: binary file matches`],
      note: undefined,
    },
    {
      name: "a text file with a tab, an escape and a carriage return",
      file: "tab.txt",
      body: "needle\tTABBED \u001b[1mBOLD\rCR\n",
      args: { path: "tab.txt" },
      shown: (root: string) => [`${path.join(root, "tab.txt")}:`, "  Line 1: needle\tTABBED \\x1b[1mBOLD\\x0dCR"],
      note: undefined,
    },
    {
      name: "a context line",
      file: "ctx.txt",
      body: "before \u001b[2mCTX\u202e\nneedle\n",
      args: { path: "ctx.txt", context: 1 },
      shown: (root: string) => [`${path.join(root, "ctx.txt")}:`, "  Line 1- before \\x1b[2mCTX\\u{202e}", "  Line 2: needle"],
      note: undefined,
    },
    {
      name: "a multiline match in a CRLF file",
      file: "crlf.txt",
      body: "needle one\r\nneedle two\r\n",
      args: { path: "crlf.txt", pattern: "one\\r?\\nneedle", multiline: true },
      shown: (root: string) => [`${path.join(root, "crlf.txt")}:`, "  Line 1: needle one\nneedle two"],
      note: undefined,
    },
  ])
    it.effect(
      `every line Grep shows is written out: ${row.name}`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* write(tmp.path, { [row.file]: row.body })
          yield* withTools(tmp.path, (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call("Grep", { pattern: "needle", outputMode: "content", ...row.args }),
              )
              expect({ status: result.status, text: text(result).slice(0, 300) }).toMatchObject({ status: "completed" })
              const shown = text(result)
              expect(shown).toContain(row.shown(tmp.path).join("\n"))
              if (row.note) expect(shown).toContain(row.note(tmp.path))
              else expect(shown).not.toContain("was cut at")
              expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/)
              expect(strings(result.metadata).filter((value) => CONTROL.test(value))).toEqual([])
            }),
          )
        }),
      CORE_STALL_LIMIT,
    )

  // Class 9, file names: a clone names its files as it likes, so the name Grep shows is written out in every mode, in
  // the heading of a file's lines and in a binary file's line too. Mutation: show a name as read, in any one mode.
  for (const row of [
    { outputMode: "files_with_matches", body: "needle\n", shown: (name: string) => name },
    { outputMode: "count", body: "needle\n", shown: (name: string) => `${name}: 1` },
    { outputMode: "content", body: "needle\n", shown: (name: string) => `${name}:\n  Line 1: needle` },
    {
      outputMode: "content",
      body: new Uint8Array([...encoded("needle\n"), 0]),
      shown: (name: string) => `${name}: binary file matches`,
    },
  ] as const)
    it.live(`a file's name is written out: ${row.outputMode}${typeof row.body === "string" ? "" : ", binary"}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "a\u202etxt.dat": row.body })
        yield* withTools(tmp.path, (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(
              registry,
              call("Grep", { pattern: "needle", outputMode: row.outputMode, path: "a\u202etxt.dat" }),
            )
            expect({ status: result.status, text: text(result) }).toMatchObject({ status: "completed" })
            expect(text(result)).toContain(row.shown(`${path.join(tmp.path, "a")}\\u{202e}txt.dat`))
            expect(text(result)).not.toContain("\u202e")
          }),
        )
      }),
    )

  // Class 9 with class 8, every reader of a ripgrep file list (coordinator decision of 13 Dec, after review round 4): a
  // clone names its files as it likes. The folder `notes\nsrc` holding `auth.ts`, the file `a\rb.txt`, the file
  // `a<ESC>[2Jb<U+202E>.txt` and, outside Windows, the file `c\d.txt` are one row each, whatever the caller, and every
  // name is written out: never the made-up rows `notes`, `src/auth.ts`, `a`, `b.txt` or `c/d.txt`, and never a raw
  // carriage return, escape or right-to-left override. A Read deny of `notes*` is decided on the whole name, so that file
  // is left out and `src/auth.ts` is not shown in its place. The callers are Grep in each mode (files mode is the call
  // that names no mode) and Glob, each called through the registry. On Linux and macOS ripgrep really runs on those
  // files; Windows cannot hold the names, so the forced runner, on every platform, answers as ripgrep does for the
  // arguments it was given: with `--null`, each path and a NUL (with `--count`, a path, a NUL, the count and a line
  // break); with `--json`, a match and an end record for each; with neither, a line for each. Mutations: read one
  // caller's records by lines again (Glob, files, count); drop `--null`; show Glob's names as read; read `\` as a
  // separator outside Windows.
  const hostileNames = [
    "a\rb.txt",
    "notes\nsrc/auth.ts",
    "a\u001b[2Jb\u202e.txt",
    ...(process.platform === "win32" ? [] : ["c\\d.txt"]),
  ]
  /** A name as Orbit shows it: each character that `progress` writes out, written out. */
  const writtenOut = (name: string) =>
    name.replace("\r", "\\x0d").replace("\n", "\\n").replace("\u001b", "\\x1b").replace("\u202e", "\\u{202e}")
  const hostileOutput = environmentWith({
    spawn: (command, host) => {
      if (!isRipgrep(command) || command._tag !== "StandardCommand") return host.spawner.spawn(command)
      const args = command.args
      const nul = args.includes("--null")
      const output = hostileNames
        .map((name) => `./${name}`)
        .map((name) => {
          if (args.includes("--json"))
            return [
              {
                type: "match",
                data: {
                  path: { text: name },
                  lines: { text: "needle\n" },
                  line_number: 1,
                  absolute_offset: 0,
                  submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
                },
              },
              { type: "end", data: { path: { text: name }, binary_offset: null, stats: {} } },
            ]
              .map((record) => `${JSON.stringify(record)}\n`)
              .join("")
          if (args.includes("--count")) return nul ? `${name}\u00001\n` : `${name}:1\n`
          return nul ? `${name}\0` : `${name}\n`
        })
        .join("")
      return Effect.succeed(
        fakeHandle({
          stdout: Stream.make(new TextEncoder().encode(output)),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        }),
      )
    },
  })
  const listers = [
    { tool: "Grep", mode: "files_with_matches", input: { pattern: "needle" }, suffix: "" },
    { tool: "Grep", mode: "count", input: { pattern: "needle", outputMode: "count" }, suffix: ": 1" },
    { tool: "Grep", mode: "content", input: { pattern: "needle", outputMode: "content" }, suffix: ":" },
    { tool: "Glob", mode: "", input: { pattern: "**/*" }, suffix: "" },
  ] as const
  for (const row of listers.flatMap((lister) =>
    (process.platform === "win32" ? (["forced"] as const) : (["ripgrep", "forced"] as const)).flatMap((runner) =>
      [false, true].map((denied) => ({ ...lister, runner, denied })),
    ),
  ))
    it.live(
      `a clone's file name is one row, written out: ${row.tool}${row.mode ? ` ${row.mode}` : ""}, ${row.runner}${row.denied ? ", Read deny" : ""}`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          if (row.runner === "ripgrep")
            yield* write(tmp.path, {
              ...Object.fromEntries(hostileNames.map((name) => [name, "needle\n"])),
              // What a made-up row would name, real but not a match; Glob would list it, so it has none.
              ...(row.tool === "Grep" ? { "src/auth.ts": "haystack\n", "c/d.txt": "haystack\n" } : {}),
            })
          const kept = hostileNames
            .filter((name) => !(row.denied && name.startsWith("notes")))
            .map((name) => path.join(name))
            .toSorted()
          yield* withTools(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(registry, call(row.tool, row.input))
                expect({ status: result.status, text: text(result) }).toMatchObject({ status: "completed" })
                const output = result.output as
                  | { files: string[] }
                  | { counts: { path: string; count: number }[] }
                  | ({ path: string } | { entry: { path: string } })[]
                expect(
                  Array.isArray(output)
                    ? output.map((item) => ("entry" in item ? item.entry.path : item.path)).toSorted()
                    : "files" in output
                      ? output.files.toSorted()
                      : output.counts.map((item) => `${item.path} (${item.count})`).toSorted(),
                ).toEqual(row.mode === "count" ? kept.map((name) => `${name} (1)`) : kept)
                const lines = text(result).split("\n")
                expect(lines.filter((line) => line.startsWith(tmp.path)).toSorted()).toEqual(
                  kept.map((name) => `${writtenOut(path.join(tmp.path, name))}${row.suffix}`).toSorted(),
                )
                expect(text(result)).not.toMatch(/[\r\u001b\u202e]/)
                for (const made of ["notes", "a", "b.txt", path.join("src", "auth.ts"), path.join("c", "d.txt")])
                  expect(lines).not.toContain(`${path.join(tmp.path, made)}${row.suffix}`)
                if (row.denied) expect(text(result)).not.toContain("auth.ts")
              }),
            undefined,
            true,
            row.denied
              ? [
                  { action: "*", resource: "*", effect: "allow" },
                  { action: "Read", resource: "notes*", effect: "deny" },
                ]
              : [],
            row.runner === "forced" ? [hostileOutput] : [],
          )
        }),
    )

  // The same names reach the person's own @ picker through the file search the server's `fs.find` answers from, which
  // reads `ripgrep.find` (the fff index is off, as on Windows). Each name is one entry, whole: a search for `auth` finds
  // only the file under `notes\nsrc`, and one for `txt` only the whole `.txt` names, never `src/auth.ts`, `b.txt` or
  // `c/d.txt`. The picker draws them through `plain` (packages/tui/test/prompt/autocomplete-hostile.test.tsx). The
  // picker is the person's own listing, so no Read rule applies to it. Mutations: read `find`'s records by lines; drop
  // `--null`.
  for (const runner of process.platform === "win32" ? (["forced"] as const) : (["ripgrep", "forced"] as const))
    it.live(`a clone's file name is one row: the file picker's find, ${runner}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        if (runner === "ripgrep")
          yield* write(tmp.path, Object.fromEntries(hostileNames.map((name) => [name, "needle\n"])))
        const found = yield* Effect.gen(function* () {
          const search = yield* FileSystemSearch.Service
          return {
            auth: (yield* search.find({ query: "auth", type: "file", limit: 50 })).map((entry) => String(entry.path)),
            txt: (yield* search.find({ query: "txt", type: "file", limit: 50 })).map((entry) => String(entry.path)).toSorted(),
          }
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(FileSystemSearch.configured({ fff: false }), [
              Location.node.replace(
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(tmp.path) })),
                ),
              ),
              ...(runner === "forced" ? [hostileOutput] : []),
            ]),
          ),
        )
        expect(found).toEqual({
          auth: ["notes\nsrc/auth.ts"],
          txt: hostileNames.filter((name) => name.endsWith(".txt")).toSorted(),
        })
      }),
    )

  // T15, row 22 (row 27 of m6-ownership, class 8), forced: the rows a deadline keeps go through the Read-deny filter
  // before they are sorted and paged, so the denied file's rows are absent and the page of 2 holds the 2 readable files.
  // The denied file sorts first in every mode. Mutation: filter after the sort and the page (the page then holds 1).
  for (const outputMode of ["content", "files_with_matches", "count"] as const)
    it.effect(`T15: ${outputMode}: the rows a deadline keeps leave out a file under a Read deny`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "a.s1": "needle a\n", "b.txt": "needle b\n", "c.txt": "needle c\n" })
        yield* touch(tmp.path, [
          ["a.s1", 3_000],
          ["b.txt", 2_000],
          ["c.txt", 1_000],
        ])
        const ended = yield* Deferred.make<void>()
        const killed = yield* Deferred.make<void>()
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const fiber = yield* executeTool(
                registry,
                call("Grep", { pattern: "needle", outputMode, limit: 2 }),
              ).pipe(Effect.forkChild)
              yield* Deferred.await(ended)
              yield* TestClock.adjust("61 seconds")
              const result = yield* Fiber.join(fiber)
              expect({ outputMode, status: result.status, text: text(result) }).toMatchObject({
                outputMode,
                status: "completed",
              })
              expect({
                outputMode,
                shown: ["a.s1", "b.txt", "c.txt"].filter((file) => JSON.stringify(result.output).includes(file)),
              }).toEqual({ outputMode, shown: ["b.txt", "c.txt"] })
              expect(result.metadata).toMatchObject({ incomplete: true })
              expect(text(result)).toContain("may be incomplete")
            }),
          undefined,
          true,
          readRuleForGlob("*.s1", "deny"),
          [heldOpen(ended, killed)],
        )
      }),
    )

  // D9 and D10 together: a file's rows wait for its `end` record, which says whether the file was binary, so rows whose
  // file never ends are not shown. ripgrep's run ends without one here (its `end` records are dropped), so the rows it
  // wrote could not be read, and the call says so rather than "No matches found". Mutation: drop held rows silently at
  // the end of the run.
  it.live("T10: rows whose file never ends are not shown, and count as unreadable", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "a.txt": "needle a\n", "b.txt": "needle b\n" })
      const unended = environmentWith({
        spawn: (command, host) =>
          Effect.gen(function* () {
            const handle = yield* host.spawner.spawn(command)
            if (!isRipgrep(command)) return handle
            const stdout = handle.stdout.pipe(
              Stream.decodeText,
              Stream.splitLines,
              Stream.filter((line) => !line.startsWith('{"type":"end"')),
              Stream.map((line) => `${line}\n`),
              Stream.encodeText,
            )
            return ChildProcessSpawner.makeHandle({ ...handle, stdout, all: stdout })
          }),
      })
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
            expect(result.status).toBe("error")
            expect(text(result)).toMatch(/could not be read/)
            expect(JSON.stringify(result)).not.toContain("needle a")
          }),
        undefined,
        true,
        [],
        [unended],
      )
    }),
  )

  /** ripgrep's JSON record for one matching line, the match at its start. */
  const matchRecord = (file: string, line: number, body: string) =>
    JSON.stringify({
      type: "match",
      data: {
        path: { text: file },
        lines: { text: `${body}\n` },
        line_number: line,
        absolute_offset: 0,
        submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
      },
    })
  const endRecord = (file: string) =>
    JSON.stringify({ type: "end", data: { path: { text: file }, binary_offset: null, stats: {} } })
  /**
   * A ripgrep that writes `records`, one a line, then keeps its output open and never exits, as one still writing past
   * the output bound does.
   */
  const writing = (records: ReadonlyArray<string>) =>
    environmentWith({
      spawn: (command, host) =>
        isRipgrep(command)
          ? Effect.succeed(
              fakeHandle({
                // In chunks of a thousand records, as a pipe hands over many lines at a time.
                stdout: Stream.fromIterable(
                  Array.from({ length: Math.ceil(records.length / 1_000) }, (_, index) =>
                    new TextEncoder().encode(records.slice(index * 1_000, (index + 1) * 1_000).join("\n") + "\n"),
                  ),
                ).pipe(Stream.concat(Stream.never)),
                exitCode: Effect.never,
              }),
            )
          : host.spawner.spawn(command),
    })
  /**
   * Rows of `file` whose JSON passes the output bound, so the file is cut before its `end` record. Row `special.line`
   * holds `special.body`.
   */
  const pastTheBound = (file = "big.log", special?: { readonly line: number; readonly body: string }) => {
    const body = (line: number) => (line === special?.line ? special.body : `needle ${line} ${"x".repeat(200)}`)
    const count = Math.ceil(Ripgrep.MAX_OUTPUT_BYTES / matchRecord(file, 1, body(2)).length) + 100
    return Array.from({ length: count }, (_, index) => matchRecord(file, index + 1, body(index + 1)))
  }

  // Spec 2a, steps 2 and 10, at the output bound: the file ripgrep was writing when its output passed 20 MB never
  // reaches its `end` record, but the rows read before the cut are whole, so they are the page, under the truncated
  // note, and none of them counts as a record that could not be decoded. In a folder run the file ripgrep had ended
  // keeps its place too. Mutation: count held rows as skipped on a capped halt (the call fails, or the folder page says
  // results could not be read).
  for (const folder of [false, true])
    it.effect(
      `a content search cut at the output bound ${folder ? "mid-file in a folder " : ""}shows the rows it read`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const records = [
            ...(folder ? [matchRecord("a.txt", 1, "needle a"), endRecord("a.txt")] : []),
            ...pastTheBound(),
          ]
          yield* withTools(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
                expect({ status: result.status, text: text(result).slice(0, 200) }).toMatchObject({
                  status: "completed",
                })
                expect(text(result)).toStartWith("Found 250 matches")
                expect(text(result)).toContain(`${path.join(tmp.path, "big.log")}:\n  Line 1: needle 1`)
                if (folder) expect(text(result)).toContain(`${path.join(tmp.path, "a.txt")}:\n  Line 1: needle a`)
                expect(text(result)).toContain(
                  "(Results are truncated: showing matches 1-250. Use `offset: 250` to see more, or narrow the path or pattern.)",
                )
                expect(text(result)).not.toContain("could not be read")
                expect(result.metadata).toMatchObject({ matches: 250, truncated: true })
              }),
            undefined,
            true,
            [],
            [writing(records)],
          )
        }),
      CORE_STALL_LIMIT,
    )

  // The cut note names only a cut file the page shows. Here a.txt's 240 long rows pass the page's token budget before
  // the 250 matches the page asks for run out, so the page ends inside a.txt while the matches it covers reach big.log,
  // the file the bound cut: the page shows no row of big.log and no note for it. The page that starts at big.log shows
  // its rows under the note. Mutation: note every cut file among the page's matches rather than the rows it shows.
  it.effect(
    "a page that ends before the file the output bound cut has no note for that file",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const records = [
          ...Array.from({ length: 240 }, (_, index) => matchRecord("a.txt", index + 1, `needle a ${"y".repeat(450)}`)),
          endRecord("a.txt"),
          ...pastTheBound(),
        ]
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const first = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
              expect({ status: first.status, text: text(first).slice(0, 200) }).toMatchObject({ status: "completed" })
              expect(text(first)).toStartWith(`Found `)
              expect(text(first)).toContain(`${path.join(tmp.path, "a.txt")}:\n  Line 1: needle a`)
              expect(text(first)).toMatch(/\(Results are truncated: showing matches 1-\d+\. /)
              expect(text(first)).not.toContain("big.log")
              expect(text(first)).not.toContain("was cut at")
              const later = yield* executeTool(
                registry,
                call("Grep", { pattern: "needle", outputMode: "content", offset: 240 }),
              )
              expect(later.status).toBe("completed")
              expect(text(later)).toContain(`${path.join(tmp.path, "big.log")}:\n  Line 1: needle 1`)
              expect(text(later)).toContain(
                `(${path.join(tmp.path, "big.log")} was cut at ripgrep's 20 MB output bound before ripgrep finished reading it, so it may be a binary file.)`,
              )
              expect(text(later)).not.toContain("a.txt")
            }),
          undefined,
          true,
          [],
          [writing(records)],
        )
      }),
    CORE_STALL_LIMIT,
  )

  // Coordinator decision of 13 Dec (class 9): the file ripgrep was writing when its output passed the bound has no `end`
  // record, so whether it is binary is not known, and a NUL in a row is no sign of it either way: ripgrep writes a NUL
  // only in a line that holds one, and a folder search stops a file at its first NUL without writing that line. Wherever
  // its NUL is, or with none, the file's lines are shown with their control and format characters written out, under a
  // note that the file was cut and may be binary. The file's name holds a right-to-left override, written out in its
  // heading and its note. Mutations: trust the NUL check (a binary line for the first two rows); drop the note; show a
  // row's text, or the file's name, as read.
  for (const row of [
    { name: "a NUL in the first row", line: 1, body: "needle \u0000 BINROW \u001b[31m", shown: "needle \\x00 BINROW \\x1b[31m" },
    { name: "a NUL in a later row", line: 3, body: "needle \u0000 BINROW \u0007", shown: "needle \\x00 BINROW \\x07" },
    {
      name: "no NUL in any row",
      line: 2,
      body: "needle ESCROW \u001b[31m\u0007 \u202e \u009b",
      shown: "needle ESCROW \\x1b[31m\\x07 \\u{202e} \\x9b",
    },
  ])
    it.effect(
      `a file cut at the output bound with ${row.name} shows its lines written out, as a file that may be binary`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const shownName = `${path.join(tmp.path, "big")}\\u{202e}.log`
          yield* withTools(
            tmp.path,
            (registry) =>
              Effect.gen(function* () {
                const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
                expect(result.status).toBe("completed")
                const shown = text(result)
                expect(shown).toStartWith(`Found 250 matches\n${shownName}:\n`)
                expect(shown).toContain(`\n  Line ${row.line}: ${row.shown}\n`)
                expect(shown).toContain(
                  `(${shownName} was cut at ripgrep's 20 MB output bound before ripgrep finished reading it, so it may be a binary file.)`,
                )
                expect(shown).not.toContain("binary file matches")
                expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/)
              }),
            undefined,
            true,
            [],
            [writing(pastTheBound("big\u202e.log", row))],
          )
        }),
      CORE_STALL_LIMIT,
    )

  // Spec 2a, step 10: one record longer than the bound is never read, so nothing is kept, yet ripgrep wrote a record:
  // the page is the stopped note alone and never "No matches found". Mutation: head the empty capped page with "No
  // matches found".
  it.effect(
    "a content search whose one record passes the output bound never reads as no matches",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" }))
              expect(result.status).toBe("completed")
              expect(text(result)).toBe(
                "(Results are truncated: the search stopped early because ripgrep wrote more than 20 MB. Narrow the path or pattern to see more.)",
              )
              expect(result.metadata).toMatchObject({ matches: 0, truncated: true })
            }),
          undefined,
          true,
          [],
          [writing([matchRecord("huge.min.js", 1, `needle ${"x".repeat(Ripgrep.MAX_OUTPUT_BYTES)}`)])],
        )
      }),
    CORE_STALL_LIMIT,
  )

  // Spec 2a, step 10: a page past the last row of a run cut at the bound is empty, and it still says both that the
  // search stopped early and that a record could not be read. Mutation: the empty capped page keeps the stopped note
  // and drops the others.
  it.effect(
    "an empty page of a search cut at the output bound keeps the note of records that could not be read",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const unreadable = JSON.stringify({ type: "match", data: { path: { text: "b.txt" }, line_number: 0 } })
        yield* withTools(
          tmp.path,
          (registry) =>
            Effect.gen(function* () {
              const result = yield* executeTool(
                registry,
                call("Grep", { pattern: "needle", outputMode: "content", offset: 5 }),
              )
              expect(result.status).toBe("completed")
              expect(text(result)).toBe(
                [
                  "(Results are truncated: the search stopped early because ripgrep wrote more than 20 MB. Narrow the path or pattern to see more.)",
                  "(1 result could not be read and is not shown.)",
                ].join("\n"),
              )
              expect(result.metadata).toMatchObject({ matches: 0, truncated: true })
            }),
          undefined,
          true,
          [],
          [
            writing([
              matchRecord("a.txt", 1, "needle a"),
              endRecord("a.txt"),
              unreadable,
              matchRecord("huge.min.js", 1, `needle ${"x".repeat(Ripgrep.MAX_OUTPUT_BYTES)}`),
            ]),
          ],
        )
      }),
    CORE_STALL_LIMIT,
  )

  // Forced: a record that fails to decode arrives, then the deadline passes while ripgrep is still running. The page
  // keeps the good row under the incomplete and skipped notes, and the call still logs its one line with the count, as
  // a search that ran to its end does. Mutation: log only when the search ends on its own (`tap` for `ensuring`).
  it.effect("a search stopped at its deadline still logs the records it skipped", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const ended = yield* Deferred.make<void>()
      const unreadable = JSON.stringify({ type: "match", data: { path: { text: "b.txt" }, line_number: 0 } })
      const stalled = environmentWith({
        spawn: (command, host) =>
          isRipgrep(command)
            ? Effect.succeed(
                fakeHandle({
                  stdout: Stream.make(
                    new TextEncoder().encode(
                      [matchRecord("a.txt", 1, "needle a"), endRecord("a.txt"), unreadable].join("\n") + "\n",
                    ),
                  ).pipe(
                    Stream.concat(Stream.fromEffect(Deferred.succeed(ended, undefined)).pipe(Stream.drain)),
                    Stream.concat(Stream.never),
                  ),
                  exitCode: Effect.never,
                }),
              )
            : host.spawner.spawn(command),
      })
      yield* withTools(
        tmp.path,
        (registry) =>
          Effect.gen(function* () {
            const warnings: unknown[] = []
            const logger = Logger.make((entry) => {
              const [message, fields] = Array.isArray(entry.message) ? entry.message : [entry.message]
              if (message === "Skipped ripgrep records that could not be decoded") warnings.push(fields)
            })
            const fiber = yield* executeTool(registry, call("Grep", { pattern: "needle", outputMode: "content" })).pipe(
              Effect.provide(Logger.layer([logger])),
              Effect.forkChild,
            )
            yield* Deferred.await(ended)
            yield* TestClock.adjust("61 seconds")
            const result = yield* Fiber.join(fiber)
            expect(result.status).toBe("completed")
            expect(text(result)).toContain("Line 1: needle a")
            expect(text(result)).toContain("(1 result could not be read and is not shown.)")
            expect(result.metadata).toMatchObject({ incomplete: true })
            expect(warnings).toEqual([{ skipped: 1 }])
          }),
        undefined,
        true,
        [],
        [stalled],
      )
    }),
  )
})
