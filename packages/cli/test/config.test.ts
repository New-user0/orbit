import { NodeFileSystem } from "@effect/platform-node"
import { Flock } from "@orbit/util/flock"
import { Global } from "@orbit/util/global"
import { Effect, FileSystem, Logger, Option, Schema } from "effect"
import { expect, test } from "bun:test"
import { parse } from "jsonc-parser"
import { existsSync } from "node:fs"
import path from "path"
import { Config } from "../src/config"
import { sharedTranspilerCache } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

function run<A, E>(directory: string, effect: Effect.Effect<A, E, Config.Service>) {
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(Config.layer),
      Effect.provide(Global.layerWith({ config: directory, state: directory })),
      Effect.provide(NodeFileSystem.layer),
    ),
  )
}

test("generates reusable keybind schemas and preserves descriptions and numeric constraints", () => {
  const document = Schema.toJsonSchemaDocument(Config.Info)
  expect(document).toHaveProperty(["definitions", "TuiKeybind.BindingValue"])
  expect(document).toHaveProperty(["schema", "properties", "keybinds", "anyOf", 0, "properties", "app.exit"], {
    anyOf: [{ $ref: "#/$defs/TuiKeybind.BindingValue" }, { type: "null" }],
    description: "Exit the application",
  })
  expect(document).toHaveProperty(["schema", "properties", "scroll", "anyOf", 0, "properties", "speed", "anyOf", 0], {
    type: "number",
    minimum: 0.001,
  })
  expect(document).toHaveProperty(
    ["schema", "properties", "attention", "anyOf", 0, "properties", "volume", "anyOf", 0],
    { type: "number", minimum: 0, maximum: 1 },
  )
})

test("includes the published schema when creating cli.json", async () => {
  await using directory = await tmpdir()

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        draft.animations = false
      })
    }),
  )

  expect(config).toEqual({ $schema: "https://orbit.invalid/v2/cli.json", animations: false })
  expect(await Bun.file(path.join(directory.path, "cli.json")).json()).toEqual(config)
})

test("preserves the schema in an existing cli.json", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ $schema: "https://orbit.invalid/v2/cli.json", animations: true }))

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        draft.animations = false
      })
    }),
  )

  expect(config).toEqual({ $schema: "https://orbit.invalid/v2/cli.json", animations: false })
  expect(await Bun.file(file).json()).toEqual(config)
})

// clients-ux-27, class 8: when the away summary runs is a spend choice, so it comes from the person's own cli.json and
// never from the folder Orbit starts in. The project's marker files set a value that would show if they were read.
test("session.recap.after_minutes is read from the person's cli.json and from no project folder", async () => {
  await using config = await tmpdir()
  await using project = await tmpdir()
  await Bun.write(path.join(config.path, "cli.json"), JSON.stringify({ session: { recap: { after_minutes: 7 } } }))
  await Bun.write(path.join(project.path, "cli.json"), JSON.stringify({ session: { recap: { after_minutes: 0.001 } } }))
  await Bun.write(
    path.join(project.path, ".orbit", "cli.json"),
    JSON.stringify({ session: { recap: { after_minutes: 0.001 } } }),
  )
  const cwd = process.cwd()
  process.chdir(project.path)
  try {
    const read = await run(
      config.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        return yield* service.get()
      }),
    )
    expect(read.session?.recap?.after_minutes).toBe(7)
  } finally {
    process.chdir(cwd)
  }
})

// clients-ux-37 part 2, class 8: asking the model for a next-prompt suggestion spends tokens, so the switch comes from the
// person's own cli.json and never from the folder Orbit starts in.
test("prompt.suggestions is read from the person's cli.json and from no project folder", async () => {
  await using config = await tmpdir()
  await using empty = await tmpdir()
  await using project = await tmpdir()
  await Bun.write(path.join(config.path, "cli.json"), JSON.stringify({ prompt: { suggestions: true } }))
  await Bun.write(path.join(project.path, "cli.json"), JSON.stringify({ prompt: { suggestions: true } }))
  await Bun.write(path.join(project.path, ".orbit", "cli.json"), JSON.stringify({ prompt: { suggestions: true } }))
  const cwd = process.cwd()
  process.chdir(project.path)
  try {
    const read = (directory: string) =>
      run(
        directory,
        Effect.gen(function* () {
          const service = yield* Config.Service
          return yield* service.get()
        }),
      )
    expect((await read(config.path)).prompt?.suggestions).toBe(true)
    expect((await read(empty.path)).prompt?.suggestions).toBeUndefined()
  } finally {
    process.chdir(cwd)
  }
})

test("merges inline CLI config content over the global config", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  const previous = process.env.ORBIT_CLI_CONFIG_CONTENT
  await Bun.write(
    file,
    JSON.stringify({
      tabs: { mode: "on", scope: "global" },
      keybinds: { "app.exit": "ctrl+q" },
      plugins: ["global"],
      animations: true,
    }),
  )
  process.env.ORBIT_CLI_CONFIG_CONTENT = JSON.stringify({
    tabs: { enabled: false },
    keybinds: { "help.show": false },
    plugins: ["inline"],
    animations: false,
  })

  try {
    const result = await run(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        const loaded = yield* service.get()
        const updated = yield* service.update((draft) => {
          draft.animations = true
          draft.mouse = false
        })
        return { loaded, updated }
      }),
    )

    expect(result.loaded.tabs).toEqual({ mode: "off", scope: "global" })
    expect(result.loaded.keybinds).toEqual({ "app.exit": "ctrl+q", "help.show": false })
    expect(result.loaded.plugins).toEqual(["inline"])
    expect(result.updated).toMatchObject({ animations: false, mouse: false })
    expect(await Bun.file(file).json()).toMatchObject({ animations: true, mouse: false })
  } finally {
    if (previous === undefined) delete process.env.ORBIT_CLI_CONFIG_CONTENT
    else process.env.ORBIT_CLI_CONFIG_CONTENT = previous
  }
})

test("reads the legacy tabs toggle without rewriting it", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, JSON.stringify({ tabs: { enabled: false } }))

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      expect((yield* service.get()).tabs).toEqual({ mode: "off" })
      return yield* service.update((draft) => {
        draft.animations = false
      })
    }),
  )

  expect(config.tabs).toEqual({ mode: "off" })
  expect(await Bun.file(file).json()).toEqual({ tabs: { enabled: false }, animations: false })
})

test("migrates tui and kv config into cli.json", async () => {
  await using directory = await tmpdir()
  await Bun.write(
    path.join(directory.path, "tui.json"),
    JSON.stringify({
      theme: "legacy",
      keybinds: {
        leader: "ctrl+o",
        app_exit: "ctrl+q",
        app_heap_snapshot: "ctrl+h",
        input_paste: { key: "ctrl+v", preventDefault: false },
        session_delete: false,
        "dialog.select.next": "ctrl+n",
      },
      leader_timeout: 500,
      scroll_speed: 2,
      scroll_acceleration: { enabled: true },
      diff_style: "stacked",
      mouse: false,
    }),
  )
  await Bun.write(
    path.join(directory.path, "kv.json"),
    JSON.stringify({
      theme_mode_lock: "light",
      attention_sound_pack: "custom.pack",
      diff_wrap_mode: "none",
      diff_viewer_show_file_tree: false,
      diff_viewer_single_patch: true,
      diff_viewer_view: "split",
      terminal_title_enabled: false,
      file_context_enabled: false,
      paste_summary_enabled: false,
      sidebar: "hide",
      scrollbar_visible: true,
      thinking_mode: "show",
      exploration_grouping: false,
      dismissed_getting_started: true,
      animations_enabled: false,
      skipped_version: "9.9.9",
      which_key_layout: "overlay",
    }),
  )

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config).toMatchObject({
    $schema: "https://orbit.invalid/v2/cli.json",
    theme: { name: "legacy", mode: "light" },
    keybinds: {
      leader: "ctrl+o",
      "app.exit": "ctrl+q",
      "prompt.paste": { key: "ctrl+v", preventDefault: false },
      "session.delete": false,
      "dialog.select.next": "ctrl+n",
    },
    leader: { timeout: 500 },
    scroll: { speed: 2, acceleration: true },
    attention: { sound_pack: "custom.pack" },
    diffs: { wrap: "none", tree: false, single: true, view: "split" },
    terminal: { title: false },
    prompt: { editor: false, paste: "full" },
    session: { sidebar: "hide", scrollbar: true, thinking: "show", grouping: "none" },
    animations: false,
    mouse: false,
  })
  expect(config).not.toHaveProperty("skipped_version")
  expect(config).not.toHaveProperty("which_key")
  expect(config).not.toHaveProperty("hints")
  expect((await Bun.file(path.join(directory.path, "cli.json")).json()).keybinds).toEqual({
    leader: "ctrl+o",
    "app.exit": "ctrl+q",
    "prompt.paste": { key: "ctrl+v", preventDefault: false },
    "session.delete": false,
    "dialog.select.next": "ctrl+n",
  })
  expect(await Bun.file(path.join(directory.path, "cli.json")).exists()).toBe(true)
  expect(await Bun.file(path.join(directory.path, "tui.json")).exists()).toBe(true)
  expect(await Bun.file(path.join(directory.path, "kv.json")).exists()).toBe(true)
})

test("migrates before the first update and does not remigrate afterward", async () => {
  await using directory = await tmpdir()
  await Bun.write(path.join(directory.path, "tui.json"), JSON.stringify({ theme: "legacy" }))

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      yield* service.update((draft) => {
        draft.animations = false
        draft.mouse = false
      })
      yield* Effect.promise(() =>
        Bun.write(path.join(directory.path, "tui.json"), JSON.stringify({ theme: "changed" })),
      )
      return yield* service.get()
    }),
  )

  expect(config).toEqual({
    $schema: "https://orbit.invalid/v2/cli.json",
    theme: { name: "legacy" },
    animations: false,
    mouse: false,
  })
  expect(await Bun.file(path.join(directory.path, "cli.json")).json()).toEqual({
    $schema: "https://orbit.invalid/v2/cli.json",
    theme: { name: "legacy" },
    animations: false,
    mouse: false,
  })
})

test("preserves legacy cursor settings", async () => {
  await using directory = await tmpdir()
  await Bun.write(
    path.join(directory.path, "tui.json"),
    JSON.stringify({ cursor: { style: "underline", blinking: false } }),
  )

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config.cursor).toEqual({ style: "underline", blinking: false })
  expect((await Bun.file(path.join(directory.path, "cli.json")).json()).cursor).toEqual({
    style: "underline",
    blinking: false,
  })
})

test("migrates legacy keybind names in an existing cli.json", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    `{
  // Preserve this comment
  "keybinds": {
    // Session list shortcut
    "session_list": "ctrl+l",
    "app_heap_snapshot": "ctrl+h",
    // Legacy delete shortcut
    "session_delete": "ctrl+d",
    // Canonical delete shortcut
    "session.delete": "ctrl+x",
    "app.heap_snapshot": "ctrl+shift+h"
  }
}
`,
  )

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config.keybinds).toEqual({
    "session.list": "ctrl+l",
    "session.delete": "ctrl+x",
  })
  const text = await Bun.file(file).text()
  expect(text).toContain("// Preserve this comment")
  expect(text).toContain("// Session list shortcut")
  expect(text).toContain("// Legacy delete shortcut")
  expect(text).toContain("// Canonical delete shortcut")
  expect(parse(text).keybinds).toEqual({
    "session.list": "ctrl+l",
    "session.delete": "ctrl+x",
  })
})

test("migrates copy_on_select in an existing cli.json", async () => {
  for (const item of [
    { legacy: true, expected: "select" },
    { legacy: false, expected: "manual" },
    { legacy: true, copy: "manual", expected: "manual" },
  ] as const) {
    await using directory = await tmpdir()
    const file = path.join(directory.path, "cli.json")
    await Bun.write(
      file,
      `{
  // Preserve this comment
  "terminal": {
    ${item.copy === undefined ? "" : `"copy": ${JSON.stringify(item.copy)},`}
    "copy_on_select": ${item.legacy}
  }
}
`,
    )

    const config = await run(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        return yield* service.get()
      }),
    )

    expect(config.terminal).toEqual({ copy: item.expected })
    const text = await Bun.file(file).text()
    expect(text).toContain("// Preserve this comment")
    expect(text).not.toContain("copy_on_select")
    expect(parse(text).terminal).toEqual({ copy: item.expected })
  }
})

test("uses migrated keybinds when persistence fails", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, `{"keybinds":{"session_list":"ctrl+l"}}`)
  const node = await Effect.runPromise(FileSystem.FileSystem.pipe(Effect.provide(NodeFileSystem.layer)))
  const fs = new Proxy(node, {
    get(target, property, receiver) {
      if (property === "rename") return () => Effect.die(new Error("read-only config"))
      // oxlint-disable-next-line no-restricted-globals -- Proxy forwarding requires receiver-aware property access.
      return Reflect.get(target, property, receiver)
    },
  })

  const config = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }).pipe(
      Effect.provide(Config.layer),
      Effect.provide(Global.layerWith({ config: directory.path, state: directory.path })),
      Effect.provideService(FileSystem.FileSystem, fs),
    ),
  )

  expect(config.keybinds).toEqual({ "session.list": "ctrl+l" })
  expect(await Bun.file(file).json()).toEqual({ keybinds: { session_list: "ctrl+l" } })
  expect(await Array.fromAsync(new Bun.Glob("*.tmp").scan(directory.path))).toEqual([])
})

test("preserves the effective value when migrating duplicate legacy keybinds", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, `{"keybinds":{"session_delete":"ctrl+a","session_delete":"ctrl+b"}}`)

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config.keybinds).toEqual({ "session.delete": "ctrl+b" })
  expect(parse(await Bun.file(file).text()).keybinds).toEqual({ "session.delete": "ctrl+b" })
})

test("migrates and updates the effective duplicate top-level keybinds", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, `{"keybinds":{"session_delete":"first"},"keybinds":{"session_delete":"last"}}`)

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      expect((yield* service.get()).keybinds).toEqual({ "session.delete": "last" })
      return yield* service.update((draft) => {
        draft.keybinds = { ...draft.keybinds, "session.delete": "changed" }
      })
    }),
  )

  expect(config.keybinds).toEqual({ "session.delete": "changed" })
  expect(parse(await Bun.file(file).text()).keybinds).toEqual({ "session.delete": "changed" })
})

test("serializes migration and updates across processes", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  const started = path.join(directory.path, "started")
  const release = path.join(directory.path, "release")
  const migrateReady = path.join(directory.path, "migrate-ready")
  const updateReady = path.join(directory.path, "update-ready")
  await Bun.write(file, `{"keybinds":{"session_delete":"ctrl+d"}}`)
  const worker = path.join(import.meta.dir, "fixture/config-concurrency.ts")
  // Both children load the config module from source. With the test's own environment each wrote into the home: Bun's
  // transpiler cache (about 9 MB from cold) and Orbit's cache folder, under XDG_CACHE_HOME or the home's .cache, which on
  // a Windows runner is on C:, the system disk the test folders were moved off for its stalls. There the row took 3.7 to
  // 23 s and then past its 30 s (Windows cli 3/6 of run 47352319948). They keep their caches in the row's folder and
  // share the run's transpiler cache.
  const childEnv = {
    ...process.env,
    XDG_CACHE_HOME: path.join(directory.path, "cache"),
    XDG_DATA_HOME: path.join(directory.path, "data"),
    ...sharedTranspilerCache(),
  }
  const migrate = Bun.spawn([process.execPath, worker, "migrate", directory.path, started, release, migrateReady], {
    env: childEnv,
    stdout: "ignore",
    stderr: "pipe",
  })

  try {
    await waitForFile(started, migrate)
    const update = Bun.spawn([process.execPath, worker, "update", directory.path, started, release, updateReady], {
      env: childEnv,
      stdout: "ignore",
      stderr: "pipe",
    })
    try {
      await waitForFile(updateReady, update)
      await Bun.write(release, "")
      const [migrateCode, updateCode] = await Promise.all([migrate.exited, update.exited])
      expect(await new Response(migrate.stderr).text()).toBe("")
      expect(await new Response(update.stderr).text()).toBe("")
      expect([migrateCode, updateCode]).toEqual([0, 0])
      expect(await Bun.file(file).json()).toEqual({ keybinds: { "session.delete": "ctrl+d" }, mouse: false })
      // The children kept Orbit's cache folder in the row's folder, not in the home.
      expect(existsSync(path.join(directory.path, "cache", "orbit"))).toBe(true)
    } finally {
      update.kill()
      await update.exited
    }
  } finally {
    await Bun.write(release, "")
    migrate.kill()
    await migrate.exited
  }
})

test("config reads remain interruptible while waiting for the file lock", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  const locks = path.join(directory.path, "locks")
  const held = await Flock.acquire(file, { dir: locks })

  try {
    const service = await Effect.runPromise(
      Config.Service.pipe(
        Effect.provide(Config.layer),
        Effect.provide(Global.layerWith({ config: directory.path, state: directory.path })),
        Effect.provide(NodeFileSystem.layer),
      ),
    )
    const result = Effect.runPromise(service.get().pipe(Effect.timeoutOption("50 millis")))
    expect(await Promise.race([result, Bun.sleep(250).then(() => "blocked" as const)])).toEqual(Option.none())
  } finally {
    await held.release()
  }
})

test("updates effective duplicate canonical keybinds", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    `{"keybinds":{"session.delete":"first","session.delete":"last","orbit.settings":"off","orbit.settings":"on"}}`,
  )

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      expect((yield* service.get()).keybinds).toEqual({ "session.delete": "last", "orbit.settings": "on" })
      return yield* service.update((draft) => {
        draft.keybinds = { ...draft.keybinds, "session.delete": "changed", "orbit.settings": "changed" }
      })
    }),
  )

  expect(config.keybinds).toEqual({ "session.delete": "changed", "orbit.settings": "changed" })
  expect(parse(await Bun.file(file).text()).keybinds).toEqual({
    "session.delete": "changed",
    "orbit.settings": "changed",
  })
})

test("removes orphaned keybinds without deleting trailing comments", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(
    file,
    `{
  "keybinds": {
    "app_heap_snapshot": "ctrl+h" /* Keep legacy explanation */,
    "app.heap_snapshot": "ctrl+shift+h" /* Keep canonical explanation */,
  },
}
`,
  )

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config.keybinds).toEqual({})
  const text = await Bun.file(file).text()
  expect(text).toContain("/* Keep legacy explanation */")
  expect(text).toContain("/* Keep canonical explanation */")
  expect(parse(text).keybinds).toEqual({})
})

test("updates a config draft while preserving JSONC comments", async () => {
  await using directory = await tmpdir()
  await Bun.write(path.join(directory.path, "cli.json"), '{\n  // Keep this comment\n  "animations": true\n}\n')

  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        draft.prompt = { paste: "compact" }
        draft.mini = {
          thinking: "hide",
          shell_output: "hide",
          turn_summary: "hide",
          splash: "hide",
          work_spinner: "block-low-comet",
          mono: true,
        }
      })
    }),
  )

  expect(config).toEqual({
    animations: true,
    prompt: { paste: "compact" },
    mini: {
      thinking: "hide",
      shell_output: "hide",
      turn_summary: "hide",
      splash: "hide",
      work_spinner: "block-low-comet",
      mono: true,
    },
  })
  expect(await Bun.file(path.join(directory.path, "cli.json")).text()).toContain("// Keep this comment")
})

// FU-M3-069, class 7, D3: cli.json decoded all or nothing, so one bad value dropped every setting. Each top-level key now
// costs only itself, and the warning names the key, never the value. Each row runs from the file and again from
// ORBIT_CLI_CONFIG_CONTENT. An unknown key is dropped as it was, with no claim about a warning.
test("one bad value drops only its own setting", async () => {
  const rows = [
    {
      name: "a nested value out of range",
      config: { theme: { name: "kept" }, attention: { volume: 2 } },
      dropped: "attention",
    },
    {
      name: "a top-level value of the wrong type",
      config: { theme: { name: "kept" }, animations: "marker-value" },
      dropped: "animations",
    },
    { name: "an unknown key", config: { theme: { name: "kept" }, nope: "marker-value" }, dropped: undefined },
  ]
  for (const row of rows) {
    for (const source of ["file", "ORBIT_CLI_CONFIG_CONTENT"] as const) {
      await using directory = await tmpdir()
      if (source === "file") await Bun.write(path.join(directory.path, "cli.json"), JSON.stringify(row.config))
      const read = await withContent(source === "file" ? undefined : JSON.stringify(row.config), () =>
        runLogged(
          directory.path,
          Effect.gen(function* () {
            const service = yield* Config.Service
            return yield* service.get()
          }),
        ),
      )
      expect({ row: row.name, source, config: read.value }).toEqual({
        row: row.name,
        source,
        config: { theme: { name: "kept" } },
      })
      if (!row.dropped) continue
      expect({ row: row.name, source, warnings: read.warnings.length }).toEqual({ row: row.name, source, warnings: 1 })
      expect(read.warnings[0]).toContain(row.dropped)
      expect(read.warnings[0]).not.toContain("marker-value")
    }
  }
})

// clients-ux-20 (§2.7, §5.0 row 12, row 81 of the M6 ownership table): `session.permissions` is retired and its value is
// ignored, so a bad value of it costs only itself: the other `session` settings and the rest of cli.json apply, from the
// file and from ORBIT_CLI_CONFIG_CONTENT. Mutation: keep the old literal schema for the retired key, and the whole
// `session` key is dropped with it.
test("one bad value drops only its own setting: a retired session.permissions of the wrong type", async () => {
  const config = { theme: { name: "kept" }, session: { permissions: 42, thinking: "hide" } }
  for (const source of ["file", "ORBIT_CLI_CONFIG_CONTENT"] as const) {
    await using directory = await tmpdir()
    if (source === "file") await Bun.write(path.join(directory.path, "cli.json"), JSON.stringify(config))
    const read = await withContent(source === "file" ? undefined : JSON.stringify(config), () =>
      runLogged(
        directory.path,
        Effect.gen(function* () {
          const service = yield* Config.Service
          return yield* service.get()
        }),
      ),
    )
    expect({ source, theme: read.value.theme, thinking: read.value.session?.thinking }).toEqual({
      source,
      theme: { name: "kept" },
      thinking: "hide",
    })
  }
})

// clients-ux-20-p2 (§2.8, §5.0 row 26, row 81 of the M6 ownership table, class 7): `session.bypass_accepted` records that
// the person accepted the bypass warning, in their own cli.json. `true` is kept; a value of another type costs only itself
// (it reads as not accepted) and the other `session` settings and the rest of cli.json apply, from the file and from
// ORBIT_CLI_CONFIG_CONTENT. Mutations: leave the key out of the schema (the accepted row loses it, so the warning asks on
// every start); type it as a plain boolean in the `session` struct (the bad row drops the whole `session` key).
test("one bad value drops only its own setting: session.bypass_accepted", async () => {
  const rows = [
    { name: "accepted", value: true, accepted: true },
    { name: "a string", value: "yes", accepted: undefined },
    { name: "a number", value: 1, accepted: undefined },
  ]
  for (const row of rows) {
    const config = { theme: { name: "kept" }, session: { bypass_accepted: row.value, thinking: "hide" } }
    for (const source of ["file", "ORBIT_CLI_CONFIG_CONTENT"] as const) {
      await using directory = await tmpdir()
      if (source === "file") await Bun.write(path.join(directory.path, "cli.json"), JSON.stringify(config))
      const read = await withContent(source === "file" ? undefined : JSON.stringify(config), () =>
        runLogged(
          directory.path,
          Effect.gen(function* () {
            const service = yield* Config.Service
            return yield* service.get()
          }),
        ),
      )
      const session = read.value.session as { thinking?: string; bypass_accepted?: unknown } | undefined
      expect({
        row: row.name,
        source,
        theme: read.value.theme,
        thinking: session?.thinking,
        accepted: session?.bypass_accepted,
      }).toEqual({ row: row.name, source, theme: { name: "kept" }, thinking: "hide", accepted: row.accepted })
    }
  }
})

test("one bad value drops only its own setting: a valid file decodes whole, and one that is not JSON gives the defaults", async () => {
  await using valid = await tmpdir()
  const whole = { theme: { name: "kept" }, attention: { volume: 0.5 }, animations: false }
  await Bun.write(path.join(valid.path, "cli.json"), JSON.stringify(whole))
  await using broken = await tmpdir()
  await Bun.write(path.join(broken.path, "cli.json"), '{ "theme": { "name": "kept" ')
  const get = Effect.gen(function* () {
    const service = yield* Config.Service
    return yield* service.get()
  })

  expect(await run(valid.path, get)).toEqual(whole)
  expect(await run(broken.path, get)).toEqual({})
})

for (const row of [
  { key: "terminal", legacy: { copy_on_select: false }, migrated: { copy: "manual" } },
  { key: "keybinds", legacy: { session_list: "ctrl+l" }, migrated: { "session.list": "ctrl+l" } },
]) {
  test(`migrates ${row.key} beside an invalid attention setting`, async () => {
    await using directory = await tmpdir()
    const file = path.join(directory.path, "cli.json")
    const attention = { volume: 2 }
    await Bun.write(file, JSON.stringify({ [row.key]: row.legacy, attention }))
    const read = await runLogged(
      directory.path,
      Effect.gen(function* () {
        const service = yield* Config.Service
        return yield* service.get()
      }),
    )

    expect(read.value).toEqual({ [row.key]: row.migrated })
    expect(await Bun.file(file).json()).toEqual({ [row.key]: row.migrated, attention })
    expect(read.warnings).toHaveLength(1)
    expect(read.warnings[0]).toContain("attention")
  })
}

test("leaves the file unchanged when the migrated terminal setting is invalid", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  const text = JSON.stringify({ terminal: { copy_on_select: false, title: "x" } })
  await Bun.write(file, text)
  const config = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.get()
    }),
  )

  expect(config).toEqual({})
  expect(await Bun.file(file).text()).toBe(text)
})

test("an update succeeds beside a bad key it does not touch, and fails on a bad value it writes", async () => {
  await using beside = await tmpdir()
  const besideFile = path.join(beside.path, "cli.json")
  await Bun.write(besideFile, JSON.stringify({ attention: { volume: 2 }, animations: true }))
  const updated = await run(
    beside.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        draft.animations = false
      })
    }),
  )
  expect(updated).toEqual({ animations: false })
  expect(await Bun.file(besideFile).json()).toEqual({ attention: { volume: 2 }, animations: false })

  await using writes = await tmpdir()
  const writesFile = path.join(writes.path, "cli.json")
  await Bun.write(writesFile, JSON.stringify({ animations: true }))
  const failed = await run(
    writes.path,
    Effect.flip(
      Effect.gen(function* () {
        const service = yield* Config.Service
        return yield* service.update((draft) => {
          draft.attention = { volume: 5 }
        })
      }),
    ),
  )
  expect(failed.message).toBe("Failed to update CLI config")
  expect(failed.cause).toEqual(new Error("Invalid CLI config update"))
  expect(await Bun.file(writesFile).json()).toEqual({ animations: true })
})

const invalidAttention = `{
  "attention": {
    "volume": 2,
    // Keep my notification settings
    "notifications": true,
    "sound_pack": "mine"
  }
}
`

test("an update inside invalid attention fails without overwriting its siblings", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, invalidAttention)
  const failed = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* Effect.flip(
        service.update((draft) => {
          draft.attention ??= {}
          draft.attention.sound = true
        }),
      )
    }),
  )

  expect(failed.cause).toEqual(new Error("Invalid CLI config update"))
  expect(await Bun.file(file).text()).toBe(invalidAttention)
})

test("an update repairing attention.volume preserves its siblings", async () => {
  await using directory = await tmpdir()
  const file = path.join(directory.path, "cli.json")
  await Bun.write(file, invalidAttention)
  const updated = await run(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        draft.attention ??= {}
        draft.attention.volume = 1
      })
    }),
  )

  expect(updated).toEqual({ attention: { volume: 1, notifications: true, sound_pack: "mine" } })
  const text = await Bun.file(file).text()
  expect(parse(text)).toEqual(updated)
  expect(text).toContain("// Keep my notification settings")
})

// An update never writes into a cli.json that does not parse: an empty file or half-written one is refused and kept as it
// is, since an edit of it would read as the whole file and drop what it held. Mutation: skip the check, and the update
// writes a new file over the unreadable one.
test("an update of a cli.json that does not parse is refused and leaves the file as it is", async () => {
  for (const content of ["", '{ "animations": ']) {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "cli.json")
    await Bun.write(file, content)
    const failed = await run(
      tmp.path,
      Effect.flip(
        Effect.gen(function* () {
          const service = yield* Config.Service
          return yield* service.update((draft) => {
            draft.animations = false
          })
        }),
      ),
    )
    expect(failed.message).toBe("Failed to update CLI config")
    expect(failed.cause).toEqual(new Error("Invalid CLI config update"))
    expect(await Bun.file(file).text()).toBe(content)
  }
})

test("an update beside a bad key warns once, naming the key and not its value", async () => {
  await using directory = await tmpdir()
  await Bun.write(path.join(directory.path, "cli.json"), JSON.stringify({ attention: { volume: 2 }, animations: true }))
  const read = await runLogged(
    directory.path,
    Effect.gen(function* () {
      const service = yield* Config.Service
      return yield* service.update((draft) => {
        // Reads the saved value: an update built on anything but the file's own settings flips it the wrong way.
        draft.animations = !draft.animations
      })
    }),
  )

  expect(read.value).toEqual({ animations: false })
  expect(read.warnings).toHaveLength(1)
  expect(read.warnings[0]).toContain("attention")
})

// Runs the effect as `run` does and keeps the text of each warning it logged, building the layer included.
async function runLogged<A, E>(directory: string, effect: Effect.Effect<A, E, Config.Service>) {
  const warnings: string[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push(JSON.stringify(entry.message))
  })
  const value = await Effect.runPromise(
    effect.pipe(
      Effect.provide(Config.layer),
      Effect.provide(Global.layerWith({ config: directory, state: directory })),
      Effect.provide(NodeFileSystem.layer),
      Effect.provide(Logger.layer([logger])),
    ),
  )
  return { value, warnings }
}

// Runs `body` with ORBIT_CLI_CONFIG_CONTENT set to `content`, or unset when it is undefined, and puts the old value back.
async function withContent<A>(content: string | undefined, body: () => Promise<A>) {
  const previous = process.env.ORBIT_CLI_CONFIG_CONTENT
  if (content === undefined) delete process.env.ORBIT_CLI_CONFIG_CONTENT
  else process.env.ORBIT_CLI_CONFIG_CONTENT = content
  try {
    return await body()
  } finally {
    if (previous === undefined) delete process.env.ORBIT_CLI_CONFIG_CONTENT
    else process.env.ORBIT_CLI_CONFIG_CONTENT = previous
  }
}

// Waits for the file a child writes once it has got that far, for as long as the row's limit allows: a fixed five
// seconds here was shorter than a loaded Windows runner took to start the child and load the config (Windows cli 3/6 of
// run 45771612425). A child that exits first fails the row with its exit code and what it wrote to stderr.
async function waitForFile(file: string, child: { exited: Promise<number>; stderr: ReadableStream<Uint8Array> }) {
  const state = { exited: false }
  const exited = child.exited.then(() => {
    state.exited = true
  })
  while (!state.exited && !(await Bun.file(file).exists())) await Promise.race([Bun.sleep(10), exited])
  if (await Bun.file(file).exists()) return
  throw new Error(
    `the child exited with ${await child.exited} before it wrote ${file}: ${await new Response(child.stderr).text()}`,
  )
}
