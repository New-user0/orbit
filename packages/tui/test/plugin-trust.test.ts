import { describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { mkdir, rm, rmdir, symlink } from "node:fs/promises"
import path from "node:path"
import { finishOnExit, withPreload } from "../../plugin/test/fixture/install-later"
import { initRepo } from "../../core/test/fixture/git"
import { allThemes, setCustomThemes } from "../src/theme"
import { within } from "../src/util/config-directories"
import { createAppFixture, promptReady } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { json } from "./fixture/tui-client"
import { TUI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { folders } from "@orbit/plugin/fresh-resolve.bun"

// A project of its own, with a plugin whose setup and cleanup leave a trace the test can read. The trace is kept in the
// project unless a folder is named for it: a write into a folder the plugin loader watches reconciles the plugins by itself.
async function project(traces?: string) {
  const root = await tmpdir()
  const marks = path.join(traces ?? root.path, "marks.txt")
  const plugin = path.join(root.path, ".orbit", "plugins", "hello")
  await mkdir(path.join(root.path, ".git"), { recursive: true })
  await mkdir(plugin, { recursive: true })
  await Bun.write(path.join(plugin, "tui.ts"), marker(marks, "project.hello", "loaded"))
  return {
    path: root.path,
    // A file is read through a new handle each time, because a handle keeps what it first found.
    marks: async () => ((await Bun.file(marks).exists()) ? (await Bun.file(marks).text()).trim().split("\n") : []),
    [Symbol.asyncDispose]: () => root[Symbol.asyncDispose](),
  }
}

// A tui entry that writes `mark` to the trace when it is set up, and `unloaded` when it is taken down.
function marker(marks: string, id: string, mark: string) {
  return [
    'import { appendFileSync } from "node:fs"',
    "export default {",
    `  id: ${JSON.stringify(id)},`,
    "  setup() {",
    `    appendFileSync(${JSON.stringify(marks)}, ${JSON.stringify(`${mark}\n`)})`,
    `    return () => appendFileSync(${JSON.stringify(marks)}, "unloaded\\n")`,
    "  },",
    "}",
    "",
  ].join("\n")
}

// The terminal UI finds its project from the directory it was started in.
async function inside<T>(directory: string, run: () => Promise<T>) {
  const before = process.cwd()
  process.chdir(directory)
  try {
    return await run()
  } finally {
    process.chdir(before)
  }
}

function status(directory: string, trusted: boolean) {
  return { directory, trusted, persistent: true, ...(trusted ? { source: "saved" } : {}), withheld: [] }
}

test("a project's plugins load once its folder is trusted and unload when the trust is taken away", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  let trusted = false
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return json(status(fixture.path, trusted))
      },
    })
    const trust = (next: boolean) => {
      trusted = next
      setup.events.emit({
        id: `evt_trust_${next}`,
        created: 1,
        type: "trust.updated",
        data: { directory: fixture.path, trusted: next },
      })
    }
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    expect(await fixture.marks()).toEqual([])

    trust(true)
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])

    trust(false)
    await setup.waitFor(async () => (await fixture.marks()).length > 1, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded", "unloaded"])
  })
})

test("nothing is imported before the first answer, and a trusted folder's plugins load once with it", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        asked.resolve()
        return answer.promise.then(() => json(status(fixture.path, true)))
      },
    })
    // The startup screen stays up while the question is open, and nothing of the project has run.
    await asked.promise
    await setup.flush()
    expect(promptReady(setup.captureCharFrame())).toBe(false)
    expect(await fixture.marks()).toEqual([])

    answer.resolve()
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    expect(await fixture.marks()).toEqual(["loaded"])
  })
})

test("the project's plugins follow the trust of the folder they are found from, not that of the server's default folder", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  const asked: string[] = []
  let trusted = false
  await inside(fixture.path, async () => {
    const cwd = process.cwd()
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        const folder = url.searchParams.get("location[directory]") ?? ""
        asked.push(folder)
        // Every folder is trusted but the one the plugins are in, which is not the one the server calls its own.
        return json(status(folder, folder !== cwd || trusted))
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.flush()
    expect(asked).toContain(cwd)
    expect(await fixture.marks()).toEqual([])

    trusted = true
    setup.events.emit({ id: "evt_trust", created: 1, type: "trust.updated", data: { directory: cwd, trusted: true } })
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])
  })
})

test("a server that takes the first read and never answers does not hold the terminal UI up, and a later change asks again", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  let answering = false
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: async (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        if (answering) return json(status(fixture.path, true))
        // Silent until the terminal UI gives up on the request.
        await new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }))
        return new Response("gone", { status: 503 })
      },
    })
    await setup.ready
    // The terminal UI gives up on the read after two seconds, which takes more passes than the default allows.
    await setup.waitForFrame((frame) => promptReady(frame), { maxPasses: 600 })
    expect(await fixture.marks()).toEqual([])

    answering = true
    setup.events.emit({
      id: "evt_trust",
      created: 1,
      type: "trust.updated",
      data: { directory: fixture.path, trusted: true },
    })
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])
  })
}, TUI_STALL_LIMIT)

// D7 and class 3: the terminal UI looks for the project's root on its own and finds the repository around `sub`. The
// server, which could not open that repository, takes `sub` as its project. Nothing above the server's project is read,
// so the plugin around `sub` never loads, even once the folder that holds it is trusted too. The control is the first row
// of this file, where the server's project is the repository and the same plugin loads.
test("a plugin in a folder above the folder the server calls its project never loads", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  const sub = path.join(fixture.path, "sub")
  await mkdir(sub)
  await inside(sub, async () => {
    const cwd = process.cwd()
    const above = path.dirname(cwd)
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return json(status(cwd, true))
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.flush()
    // The folder in view is trusted, and no dialog asks about the one above it, but its plugin has not run.
    expect(await fixture.marks()).toEqual([])

    setup.events.emit({ id: "evt_trust", created: 1, type: "trust.updated", data: { directory: above, trusted: true } })
    await setup.flush()
    await Bun.sleep(500)
    expect(await fixture.marks()).toEqual([])
  })
}, TUI_STALL_LIMIT)

// Class 3: the folder the server decides trust for can change while the folder stays trusted, such as when the server
// stops taking the repository around `sub` as its project. The plugins are reconciled again with the new answer, so the
// plugin above the new project unloads. The control is the first answer, under which the same plugin loads. The trace is
// kept outside the project, so that only the new answer can start the reconcile, not the watcher seeing the trace written.
test("a project's plugins are reconciled again when the folder the server decides trust for changes", async () => {
  await using traces = await tmpdir()
  await using fixture = await project(traces.path)
  await using state = await tmpdir()
  const sub = path.join(fixture.path, "sub")
  await mkdir(sub)
  await inside(sub, async () => {
    const cwd = process.cwd()
    // First the repository around `sub`, where the plugin is.
    let decided = path.dirname(cwd)
    let reads = 0
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        reads++
        return json(status(decided, true))
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])
    // The start queues several reconciles, and each reads the status again. They finish first, so that none of them
    // can take up the new answer: the reconcile below is the one the new answer starts.
    for (let seen = -1; seen !== reads; ) {
      seen = reads
      await Bun.sleep(750)
    }

    const before = decided
    decided = cwd
    setup.events.emit({ id: "evt_trust", created: 1, type: "trust.updated", data: { directory: before, trusted: true } })
    // The answer is taken up within moments. The bound keeps the wait short of the event stream's idle timeout, whose
    // reconnect would reconcile the plugins by itself.
    const deadline = Date.now() + 2_500
    while ((await fixture.marks()).length < 2 && Date.now() < deadline) await Bun.sleep(50)
    expect(await fixture.marks()).toEqual(["loaded", "unloaded"])
  })
}, TUI_STALL_LIMIT)

test.each([
  ["has no trust route", () => new Response("not found", { status: 404 })],
  ["fails", () => new Response("unavailable", { status: 503 })],
])("a server that %s leaves the project's plugins off and does not hold the terminal UI up", async (_, respond) => {
  await using fixture = await project()
  await using state = await tmpdir()
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return respond()
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    expect(await fixture.marks()).toEqual([])
  })
})

test("a plugin planted while the server cannot answer is not imported on the answer from before, and the project's plugins wait", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  let answering = true
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        // The shared status keeps the last answer when a read fails, and that answer says trusted.
        return answering ? json(status(fixture.path, true)) : new Response("unavailable", { status: 503 })
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])

    // Reconciling that the first answer started has finished, so none is still holding an answer from before.
    await setup.flush()
    await Bun.sleep(500)
    answering = false
    const planted = path.join(fixture.path, ".orbit", "plugins", "planted")
    await mkdir(planted, { recursive: true })
    await Bun.write(
      path.join(planted, "tui.ts"),
      `import { appendFileSync } from "node:fs"\nexport default { id: "project.planted", setup() { appendFileSync(${JSON.stringify(path.join(fixture.path, "marks.txt"))}, "planted\\n") } }\n`,
    )
    // The read that reconciling makes fails, so nothing of the project is imported on the older answer: the plugin that
    // was loaded is unloaded with the rest, and the new one never runs.
    await setup.waitFor(async () => (await fixture.marks()).includes("unloaded"), { maxPasses: 400 })
    expect(await fixture.marks()).toEqual(["loaded", "unloaded"])
  })
}, TUI_STALL_LIMIT)

// D8: a server older than this client can still list a trusted project's plugins as changed since the grant; they load
// all the same.
test("a project's tui-only plugin is imported even while an older server reports its plugins as changed", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return json({
          ...status(fixture.path, true),
          changed: [{ path: path.join(fixture.path, ".orbit"), kinds: ["plugins"] }],
        })
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
    expect(await fixture.marks()).toEqual(["loaded"])
  })
}, TUI_STALL_LIMIT)

test("a project's tui entry that links out of its folder is not imported", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  const entry = path.join(fixture.path, ".orbit", "plugins", "hello", "tui.ts")
  const outside = `${fixture.path}-outside.ts`
  await Bun.write(outside, await Bun.file(entry).text())
  await rm(entry)
  const linked = await symlink(outside, entry, "file").then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "UNKNOWN") return false
      throw error
    },
  )
  if (!linked) return
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return json(status(fixture.path, true))
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    await Bun.sleep(500)
    expect(await fixture.marks()).toEqual([])
  })
  await rm(outside)
}, TUI_STALL_LIMIT)

// FU-M5-024 through the terminal UI's plugin loader: Bun keeps what it read of a node_modules for the life of the
// process, so a package added to one that already held another is found only by the fresh resolver, inside the folder
// the loader registered. The loader names the plugin's own folder, where its node_modules is, even when its tui entry is
// in a folder of its own, and registers nothing else. Once the folder's trust is taken away no generation reads the
// plugin, so its folder stops being rescued (class 1).
test("a project's plugin finds a package added to its node_modules, and its folder is given up when the trust is", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  const plugin = path.join(fixture.path, ".orbit", "plugins", "hello")
  const marks = path.join(fixture.path, "marks.txt")
  await rm(path.join(plugin, "tui.ts"))
  await Bun.write(path.join(plugin, "package.json"), '{"type":"module"}')
  await Bun.write(path.join(plugin, "node_modules", "other", "index.js"), "export {}")
  await Bun.write(
    path.join(plugin, "tui", "index.ts"),
    [
      'import { appendFileSync } from "node:fs"',
      'import value from "example"',
      "export default {",
      '  id: "project.hello",',
      "  setup() {",
      `    appendFileSync(${JSON.stringify(marks)}, value + "\\n")`,
      `    return () => appendFileSync(${JSON.stringify(marks)}, "unloaded\\n")`,
      "  },",
      "}",
      "",
    ].join("\n"),
  )
  const real = realpathSync.native(plugin)
  const registered = () => folders().filter((folder) => folder === real || folder.startsWith(real + path.sep))
  const failed: string[] = []
  // The folders registered as each reconciliation ends, which is after its reads and its prune and before a later one
  // can prune a folder this one read: only the plugin's folder is registered, never the folder of its entry.
  const ended: string[][] = []
  let trusted = true
  await inside(fixture.path, async () => {
    await using setup = await createAppFixture({
      state: state.path,
      fetch: (url, request) => {
        if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
        return json(status(fixture.path, trusted))
      },
      log: (_level, message, tags) => {
        if (message === "plugin operation failed" && tags.stage === "read") failed.push(String(tags.error))
        if (message === "plugin reconciliation completed") ended.push(registered())
      },
    })
    await setup.ready
    await setup.waitForFrame((frame) => promptReady(frame))
    // The first read misses the package, so Bun has looked in the node_modules that holds `other`. A read that fails has
    // set up its watches before it is logged.
    await setup.waitFor(() => failed.length > 0, { maxPasses: 200 })
    expect(failed[0]).toContain("example")
    expect(registered()).toEqual([real])
    expect(await fixture.marks()).toEqual([])

    // The whole install is written in one tick, the package.json last, so the watch notice finds it complete.
    const example = path.join(plugin, "node_modules", "example")
    mkdirSync(example, { recursive: true })
    writeFileSync(path.join(example, "index.js"), 'export default "installed"')
    writeFileSync(path.join(example, "package.json"), '{"type":"module","main":"index.js"}')
    await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 400 })
    expect(await fixture.marks()).toEqual(["installed"])
    expect(registered()).toEqual([real])

    trusted = false
    setup.events.emit({
      id: "evt_trust_false",
      created: 1,
      type: "trust.updated",
      data: { directory: fixture.path, trusted: false },
    })
    await setup.waitFor(async () => (await fixture.marks()).length > 1, { maxPasses: 400 })
    expect(await fixture.marks()).toEqual(["installed", "unloaded"])
    expect(registered()).toEqual([])
  })
  expect(ended.flat().filter((folder) => folder !== real)).toEqual([])
  expect(ended.some((items) => items.length > 0)).toBe(true)
}, TUI_STALL_LIMIT)

test("P1 PluginProvider retries a static import installed on child exit", async () => {
  await using traces = await tmpdir()
  await using fixture = await project(traces.path)
  await using state = await tmpdir()
  const plugin = path.join(fixture.path, ".orbit/plugins/hello")
  await Bun.write(path.join(plugin, "package.json"), '{"type":"module"}')
  await Bun.write(path.join(plugin, "node_modules/other/index.js"), "export {}")
  await Bun.write(
    path.join(plugin, "tui.ts"),
    `import { appendFileSync } from "node:fs"
     import id from "opt"
     export default {
       id,
       setup() { appendFileSync(${JSON.stringify(path.join(traces.path, "marks.txt"))}, id + "\\n") }
     }`,
  )
  const install = await finishOnExit(plugin)
  // Startup can queue another reconcile on its own. Observe the real watcher's notification before the failed read ends.
  const watch = await import("../src/plugin/watch")
  const create = watch.createSourceWatcher
  let changes = 0
  using _watch = spyOn(watch, "createSourceWatcher").mockImplementation((notify) => {
    const watcher = create(notify)
    return {
      ...watcher,
      changed() {
        changes++
        watcher.changed()
      },
    }
  })
  const failures: number[] = []
  await inside(fixture.path, async () => {
    await withPreload(install.preload, async () => {
      await using setup = await createAppFixture({
        state: state.path,
        log: (_level, message, tags) => {
          if (message === "plugin operation failed" && tags.stage === "read" && tags.target === plugin)
            failures.push(changes)
        },
        fetch: (url, request) => {
          if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
          return json(status(fixture.path, true))
        },
      })
      await setup.ready
      await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 200 })
      expect(failures[0]).toBe(1)
      expect(await fixture.marks()).toEqual(["installed"])
    })
  })
}, TUI_STALL_LIMIT)

// The terminal UI's loader gives a recheck that fails to its plugin log as one warning, and the miss stays watched, so
// the package installed after it loads. The forced moment: a preload the parent hands the child through BUN_OPTIONS
// makes the first child of the plugin's folder exit non-zero (class 7).
test("a project's plugin logs a failed recheck once and loads the package installed after it", async () => {
  await using fixture = await project()
  await using state = await tmpdir()
  await using scratch = await tmpdir()
  const plugin = path.join(fixture.path, ".orbit", "plugins", "hello")
  const marks = path.join(fixture.path, "marks.txt")
  const flag = path.join(scratch.path, "failed")
  const preload = path.join(scratch.path, "fail-once.ts")
  await Bun.write(path.join(plugin, "package.json"), '{"type":"module"}')
  await Bun.write(path.join(plugin, "node_modules", "other", "index.js"), "export {}")
  await Bun.write(
    path.join(plugin, "tui.ts"),
    [
      'import { appendFileSync } from "node:fs"',
      'import value from "example"',
      "export default {",
      '  id: "project.hello",',
      "  setup() {",
      `    appendFileSync(${JSON.stringify(marks)}, value + "\\n")`,
      "  },",
      "}",
      "",
    ].join("\n"),
  )
  await Bun.write(
    preload,
    [
      'import { existsSync, realpathSync, writeFileSync } from "node:fs"',
      `if (realpathSync.native(process.cwd()) === ${JSON.stringify(realpathSync.native(plugin))} && !existsSync(${JSON.stringify(flag)})) {`,
      `  writeFileSync(${JSON.stringify(flag)}, "")`,
      "  process.exit(3)",
      "}",
      "",
    ].join("\n"),
  )
  const warnings: string[] = []
  const previous = process.env.BUN_OPTIONS
  process.env.BUN_OPTIONS = `--preload=${preload.replaceAll("\\", "/")}`
  try {
    await inside(fixture.path, async () => {
      await using setup = await createAppFixture({
        state: state.path,
        log: (level, message) => {
          if (level === "warn" && message === "Plugin package recheck failed") warnings.push(message)
        },
      })
      await setup.ready
      await setup.waitForFrame((frame) => promptReady(frame))
      await setup.waitFor(() => warnings.length > 0, { maxPasses: 200 })
      expect(await Bun.file(flag).exists()).toBe(true)
      expect(await fixture.marks()).toEqual([])

      const example = path.join(plugin, "node_modules", "example")
      mkdirSync(example, { recursive: true })
      writeFileSync(path.join(example, "index.js"), 'export default "installed"')
      writeFileSync(path.join(example, "package.json"), '{"type":"module","main":"index.js"}')
      await setup.waitFor(async () => (await fixture.marks()).length > 0, { maxPasses: 400 })
      expect(await fixture.marks()).toEqual(["installed"])
    })
  } finally {
    if (previous === undefined) delete process.env.BUN_OPTIONS
    else process.env.BUN_OPTIONS = previous
  }
  expect(warnings).toEqual(["Plugin package recheck failed"])
}, TUI_STALL_LIMIT)

// Classes 3, 4, 7 and 12: Bun's resolver passes over a link that loops as if the entry were not there, so the terminal
// UI could import another entry of a folder that the server leaves out. Its loader asks `EntryLinks.escapes`, as the
// server does, for every local plugin folder before it reads or imports an entry. In each row the folder `hello` keeps a
// real tui entry that would load and a link the resolver could take as an entry, which loops (in the last row the link
// is the entry the resolver takes, and leads to a file outside the folder). The plugin `good` beside it is set up in the
// same reconcile, after every folder of it is resolved, so once its mark is written the loader has passed `hello`: a bad
// folder costs only itself. Each row's control leaves the link out, and `hello` loads; the last row's control puts a
// real file in the link's place. A real file is not the control of the others, because on Linux Bun's resolver finds no
// tui entry at all in a folder where a real `TUI.ts` sits beside `tui.js`.
describe("a plugin folder with a looping link named like a tui entry", () => {
  const rows: {
    name: string
    link: string
    files: string[]
    main?: string
    junction?: { link: string; to: string }
    global?: boolean
    outside?: boolean
  }[] = [
    { name: "a looping tui.ts beside tui.js, with no server entry,", link: "tui.ts", files: ["tui.js"] },
    { name: "a looping TUI.ts beside tui.js", link: "TUI.ts", files: ["tui.js"] },
    {
      name: "a looping tui/index.ts beside tui.ts and server.ts",
      link: "tui/index.ts",
      files: ["server.ts", "tui.ts"],
    },
    { name: "a looping tui/package.json beside tui.ts", link: "tui/package.json", files: ["tui.ts"] },
    {
      name: "a looping step of the main of tui/package.json beside tui.ts",
      link: "tui/lib/x.js",
      files: ["tui.ts"],
      main: "lib/x.js",
    },
    {
      name: "a tui folder linked to a folder with a looping index, beside tui.js,",
      link: "shelf/index.ts",
      files: ["tui.js"],
      junction: { link: "tui", to: "shelf" },
    },
    {
      name: "a global plugin's looping tui.ts beside tui.js and server.ts",
      link: "tui.ts",
      files: ["server.ts", "tui.js"],
      global: true,
    },
    {
      name: "a global plugin's tui.ts linked to a file outside its folder, beside server.ts,",
      link: "tui.ts",
      files: ["server.ts"],
      global: true,
      outside: true,
    },
  ]
  for (const row of rows)
    for (const linked of [true, false]) {
      const control = row.outside ? "loads with a real file in the link's place" : "loads without the link"
      test(`${row.name} ${linked ? "is not imported" : control}`, async () => {
        await using root = await tmpdir()
        await using state = await tmpdir()
        const project = path.join(root.path, "project")
        const global = path.join(root.path, "config")
        const marks = path.join(root.path, "marks.txt")
        const plugins = row.global ? path.join(global, "plugins") : path.join(project, ".orbit", "plugins")
        const plugin = path.join(plugins, "hello")
        const entry = path.join(plugin, row.link)
        await mkdir(path.join(project, ".git"), { recursive: true })
        await mkdir(path.dirname(entry), { recursive: true })
        await Bun.write(path.join(plugins, "good", "tui.ts"), marker(marks, "project.good", "good"))
        await Promise.all(
          row.files.map((file) => Bun.write(path.join(plugin, file), marker(marks, "project.hello", "loaded"))),
        )
        if (row.main !== undefined)
          await Bun.write(path.join(plugin, "tui", "package.json"), JSON.stringify({ main: row.main }))
        if (row.junction !== undefined)
          await symlink(path.join(plugin, row.junction.to), path.join(plugin, row.junction.link), "junction")
        // The link loops, or leads to a marker file outside the plugin's folder.
        const to = row.outside ? path.join(root.path, "outside.ts") : entry
        if (row.outside) await Bun.write(to, marker(marks, "project.hello", "loaded"))
        if (!linked && row.outside) await Bun.write(entry, marker(marks, "project.hello", "loaded"))
        const made =
          !linked ||
          (await symlink(to, entry, "file").then(
            () => true,
            (error: NodeJS.ErrnoException) => {
              if (error.code === "EPERM" || error.code === "UNKNOWN") return false
              throw error
            },
          ))
        if (!made) return
        const read = async () =>
          (await Bun.file(marks).exists()) ? (await Bun.file(marks).text()).trim().split("\n") : []
        await inside(project, async () => {
          await using setup = await createAppFixture({
            state: state.path,
            global,
            fetch: (url, request) => {
              if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
              return json(status(project, true))
            },
          })
          await setup.ready
          await setup.waitForFrame((frame) => promptReady(frame))
          // A folder left out is reported as a failed plugin, not passed over as one with no tui entry. The toast is
          // shown at the end of the reconcile that sets `good` up, and it stays 5 s, so it is looked for first.
          if (linked) await setup.waitForFrame((frame) => frame.includes("Plugin failed:"), { timeout: 10_000 })
          await setup.waitFor(async () => (await read()).includes("good"), { maxPasses: 200 })
          if (!linked) await setup.waitFor(async () => (await read()).includes("loaded"), { maxPasses: 200 })
          expect((await read()).toSorted()).toEqual(linked ? ["good"] : ["good", "loaded"])
        })
      }, TUI_STALL_LIMIT)
    }
})

// Classes 3, 4 and 12: an entry the resolver takes through a `main` that climbs out of the folder with `..` and no link.
// The server leaves out a folder when any entry it resolves (server, tui or rpc) leads out, and the terminal UI's loader
// asks `EntryLinks.escapes` of the same files, so it leaves the folder out too, whichever entry climbs and whether the
// folder is global or the project's. A server entry is never imported here, so a folder whose server entry climbs out
// would otherwise load its real tui.ts. `good` beside it is set up in the same reconcile, as in the rows above. Each
// row's control keeps `main` inside the folder, and `hello` loads.
describe("a plugin folder whose package.json main climbs out with ..", () => {
  const rows: { name: string; folder: "tui" | "server"; files: string[]; global: boolean }[] = [
    {
      name: "a global plugin's tui/package.json main beside server.ts",
      folder: "tui",
      files: ["server.ts"],
      global: true,
    },
    {
      name: "a project plugin's server/package.json main beside a real tui.ts",
      folder: "server",
      files: ["tui.ts"],
      global: false,
    },
    {
      name: "a global plugin's server/package.json main beside a real tui.ts",
      folder: "server",
      files: ["tui.ts"],
      global: true,
    },
  ]
  for (const row of rows)
    for (const climbs of [true, false]) {
      test(`${row.name} ${climbs ? "that leads out is not imported" : "that stays inside loads"}`, async () => {
        await using root = await tmpdir()
        await using state = await tmpdir()
        const project = path.join(root.path, "project")
        const global = path.join(root.path, "config")
        const marks = path.join(root.path, "marks.txt")
        const plugins = row.global ? path.join(global, "plugins") : path.join(project, ".orbit", "plugins")
        const plugin = path.join(plugins, "hello")
        const main = climbs ? "../../../outside/x.js" : "../lib/x.js"
        await mkdir(path.join(project, ".git"), { recursive: true })
        await Bun.write(path.join(plugins, "good", "tui.ts"), marker(marks, "project.good", "good"))
        await Promise.all(
          row.files.map((file) => Bun.write(path.join(plugin, file), marker(marks, "project.hello", "loaded"))),
        )
        await Bun.write(path.join(plugin, row.folder, "package.json"), JSON.stringify({ main }))
        // The file `main` names, outside the folder or inside it: a tui entry that marks, or a server entry.
        await Bun.write(
          path.resolve(plugin, row.folder, main),
          row.folder === "tui" ? marker(marks, "project.hello", "loaded") : "export default {}\n",
        )
        const read = async () =>
          (await Bun.file(marks).exists()) ? (await Bun.file(marks).text()).trim().split("\n") : []
        await inside(project, async () => {
          await using setup = await createAppFixture({
            state: state.path,
            global,
            fetch: (url, request) => {
              if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
              return json(status(project, true))
            },
          })
          await setup.ready
          await setup.waitForFrame((frame) => promptReady(frame))
          if (climbs) await setup.waitForFrame((frame) => frame.includes("Plugin failed:"), { timeout: 10_000 })
          await setup.waitFor(async () => (await read()).includes("good"), { maxPasses: 200 })
          if (!climbs) await setup.waitFor(async () => (await read()).includes("loaded"), { maxPasses: 200 })
          expect((await read()).toSorted()).toEqual(climbs ? ["good"] : ["good", "loaded"])
        })
      }, TUI_STALL_LIMIT)
    }
})

// Class 3 (FU-M4-327) and class 1, rows 1 to 4 of the outcome matrix. Layout L: git and the server pass over a `.git`
// folder that holds no repository, so the server names and trusts `clone` for a start in `clone/sub`, while the
// terminal UI's own walk stops at the empty `sub/.git`. `clone/.orbit` and `clone/sub/.orbit` each hold a marker plugin
// (`outer`, `inner`) and a theme. The project's plugin folders are worked out from the server's folder, and only once
// it is trusted: before the grant no watch or discovery names a folder of the project and nothing of it loads. The
// user's plugin `good` is the sentinel that a reconcile has run. The themes are kept in the theme module, which every
// app of this file shares, so each row starts with none.
describe("a plugin in the outer .orbit of the trusted project loads, and none loads before the grant", () => {
  async function layout(empty: boolean) {
    const root = await tmpdir()
    const clone = path.join(root.path, "clone")
    const sub = path.join(clone, "sub")
    const global = path.join(root.path, "config")
    const marks = path.join(root.path, "marks.txt")
    await mkdir(sub, { recursive: true })
    await initRepo(clone)
    if (empty) await mkdir(path.join(sub, ".git"), { recursive: true })
    await Bun.write(path.join(clone, ".orbit", "plugins", "hello", "tui.ts"), marker(marks, "project.outer", "outer"))
    await Bun.write(path.join(sub, ".orbit", "plugins", "hi", "tui.ts"), marker(marks, "project.inner", "inner"))
    await Bun.write(path.join(clone, ".orbit", "themes", "clone-outer-theme.json"), JSON.stringify({ base: "orbit" }))
    await Bun.write(path.join(sub, ".orbit", "themes", "clone-inner-theme.json"), JSON.stringify({ base: "orbit" }))
    await Bun.write(path.join(global, "plugins", "good", "tui.ts"), marker(marks, "user.good", "good"))
    return {
      clone,
      sub,
      global,
      marks: async () => ((await Bun.file(marks).exists()) ? (await Bun.file(marks).text()).trim().split("\n") : []),
      [Symbol.asyncDispose]: () => root[Symbol.asyncDispose](),
    }
  }

  // Rows 1 and 2, through the start of the app in a folder trusted before it starts: every mark of `expected` is set
  // up, and nothing else of the project is.
  for (const row of [
    { name: "row 1, the oracle: with no empty .git below the repository", empty: false },
    { name: "row 2, the control: with an empty .git in the start folder", empty: true },
  ])
    test(`${row.name}, trusted before the start, loads both folders' plugins and lists the outer theme`, async () => {
      setCustomThemes({})
      await using folders = await layout(row.empty)
      await using state = await tmpdir()
      // The reconciles that watched the start folder's plugins, which the base code reads too, and those that have
      // completed: once one of them completes, every plugin of its folders is set up.
      const reconciles = { start: new Set<unknown>(), completed: new Set<unknown>() }
      await inside(folders.sub, async () => {
        await using setup = await createAppFixture({
          state: state.path,
          global: folders.global,
          log: (_level, message, tags) => {
            if (message === "plugin reconciliation completed") reconciles.completed.add(tags.id)
            if (message !== "plugin operation started" || tags.stage !== "watch") return
            if ((tags.directories as string[]).includes(path.join(folders.sub, ".orbit", "plugins")))
              reconciles.start.add(tags.reconciliation)
          },
          fetch: (url, request) => {
            if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
            return json(status(folders.clone, true))
          },
        })
        await setup.ready
        await setup.waitForFrame((frame) => promptReady(frame))
        await setup.waitFor(() => [...reconciles.start].some((id) => reconciles.completed.has(id)), { maxPasses: 200 })
        expect([...new Set(await folders.marks())].filter((mark) => mark !== "unloaded").toSorted()).toEqual([
          "good",
          "inner",
          "outer",
        ])
        // One discovery reads every folder of the project and sets the themes it found at once.
        await setup.waitFor(() => Object.keys(allThemes()).includes("clone-inner-theme"), { maxPasses: 200 })
        expect(Object.keys(allThemes())).toContain("clone-outer-theme")
      })
    }, TUI_STALL_LIMIT)

  // Rows 3 and 4: untrusted at the start, nothing of the project is stat-ed, watched, discovered or imported; the grant
  // then loads the outer folder's plugin with no restart. The watch and the stat after the grant are the controls that
  // the traces are seen. Every question the walks ask of a folder goes through `present`, so a spy on the module is the
  // stat trace, and the app's walks see it through their own import.
  test("rows 3 and 4: nothing of the project is read before the grant, which loads the outer plugin", async () => {
    await using folders = await layout(true)
    await using state = await tmpdir()
    const directories = await import("../src/util/config-directories")
    using present = spyOn(directories, "present")
    const project = [folders.clone, folders.sub].map((folder) => path.join(folder, ".orbit"))
    const stated = () =>
      present.mock.calls
        .map((call) => String(call[0]))
        .filter((file) => project.some((folder) => within(folder, file)))
    const read: string[] = []
    // The reconciles that watched a folder of the project, and those that have completed.
    const reconciles = { project: new Set<unknown>(), completed: new Set<unknown>() }
    let trusted = false
    await inside(folders.sub, async () => {
      await using setup = await createAppFixture({
        state: state.path,
        global: folders.global,
        log: (_level, message, tags) => {
          if (message === "plugin reconciliation completed") reconciles.completed.add(tags.id)
          if (message !== "plugin operation started" || (tags.stage !== "watch" && tags.stage !== "discover")) return
          const directories = tags.directories as string[]
          read.push(...directories)
          if (directories.some((directory) => within(folders.clone, directory)))
            reconciles.project.add(tags.reconciliation)
        },
        fetch: (url, request) => {
          if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
          return json(status(folders.clone, trusted))
        },
      })
      await setup.ready
      await setup.waitForFrame((frame) => promptReady(frame))
      await setup.waitFor(async () => (await folders.marks()).includes("good"), { maxPasses: 200 })
      await setup.flush()
      await Bun.sleep(500)
      expect(await folders.marks()).toEqual(["good"])
      expect(read.length).toBeGreaterThan(0)
      expect(read.filter((directory) => within(folders.clone, directory))).toEqual([])
      // The walk ran (it asked about the start folder's markers) and asked nothing of the project's `.orbit` folders.
      expect(present.mock.calls.map((call) => String(call[0]))).toContain(path.join(folders.sub, ".git"))
      expect(stated()).toEqual([])

      trusted = true
      setup.events.emit({
        id: "evt_trust",
        created: 1,
        type: "trust.updated",
        data: { directory: folders.clone, trusted: true },
      })
      // The first reconcile that reads the project's folders has set up what it found once it completes.
      await setup.waitFor(() => [...reconciles.project].some((id) => reconciles.completed.has(id)), { maxPasses: 200 })
      expect(await folders.marks()).toContain("outer")
      expect(await folders.marks()).toContain("inner")
      expect(read).toContain(path.join(folders.clone, ".orbit", "plugins"))
      expect(stated()).toContain(path.join(folders.sub, ".orbit"))
    })
  }, TUI_STALL_LIMIT)
})

// Class 3, layout L with the home directory as the clone (a repository of dotfiles, say): the server names and trusts the
// home directory for a start in `home/proj`, whose `.git` is an empty folder that git and the server pass over and the
// terminal UI's own walk stops at. The plugin in the home directory's `.orbit` is the user's own wherever the project's
// walk passes through it, and that walk starts at the server's folder, so it loads as in the oracle, where no empty `.git`
// is in the way. `inner`, in `proj/.orbit`, is the sentinel that a reconcile read the project's folders.
describe("an empty .git below a home directory that is a repository does not hide its .orbit plugin", () => {
  for (const row of [
    { name: "the oracle: with no empty .git in the start folder", empty: false },
    { name: "the control: with an empty .git in the start folder", empty: true },
  ])
    test(`${row.name}, trusted before the start, loads the home directory's plugin`, async () => {
      await using root = await tmpdir()
      await using state = await tmpdir()
      const home = path.join(root.path, "home")
      const proj = path.join(home, "proj")
      const global = path.join(root.path, "config")
      const marks = path.join(root.path, "marks.txt")
      await mkdir(proj, { recursive: true })
      await initRepo(home)
      if (row.empty) await mkdir(path.join(proj, ".git"), { recursive: true })
      await Bun.write(path.join(home, ".orbit", "plugins", "mine", "tui.ts"), marker(marks, "user.mine", "mine"))
      await Bun.write(path.join(proj, ".orbit", "plugins", "hi", "tui.ts"), marker(marks, "project.inner", "inner"))
      await Bun.write(path.join(global, "plugins", "good", "tui.ts"), marker(marks, "user.good", "good"))
      const reconciles = { project: new Set<unknown>(), completed: new Set<unknown>() }
      await inside(proj, async () => {
        await using setup = await createAppFixture({
          state: state.path,
          global,
          home,
          log: (_level, message, tags) => {
            if (message === "plugin reconciliation completed") reconciles.completed.add(tags.id)
            if (message !== "plugin operation started" || tags.stage !== "watch") return
            if ((tags.directories as string[]).includes(path.join(proj, ".orbit", "plugins")))
              reconciles.project.add(tags.reconciliation)
          },
          fetch: (url, request) => {
            if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
            return json(status(home, true))
          },
        })
        await setup.ready
        await setup.waitForFrame((frame) => promptReady(frame))
        await setup.waitFor(() => [...reconciles.project].some((id) => reconciles.completed.has(id)), { maxPasses: 200 })
        const text = (await Bun.file(marks).exists()) ? await Bun.file(marks).text() : ""
        expect([...new Set(text.trim().split("\n"))].filter((mark) => mark !== "unloaded").toSorted()).toEqual([
          "good",
          "inner",
          "mine",
        ])
      })
    }, TUI_STALL_LIMIT)
})

// Classes 1, 3, 4, 6 and 7 (FU-M4-378): plugin links run through the real loader before and after
// the grant. Before it, nothing of the project is imported, the file outside is never read (each file outside writes
// `outside` or `helper` as soon as it is evaluated, before any setup) and no log line, a watch among them, names it.
// After it, a plugin folder or an entry that leads out of its folder is not imported (`discoverPluginTargets` and
// `EntryLinks.escapes`), and a helper that the plugin's own code imports loads from wherever the runtime resolves it,
// inside the project or out, as the server's loader does (D2). The rows that stay inside are the controls. A row whose
// link cannot be made here returns early. Only Windows runs the share rows.
describe("links in a project plugin, before and after the grant", () => {
  type Paths = { project: string; global: string; plugin: string; outside: string; marks: string }
  const plainPlugin = (at: Paths) =>
    Bun.write(path.join(at.plugin, "tui.ts"), marker(at.marks, "project.hello", "loaded"))
  // `unseen`: the outside folder is never watched or named in a log line, trusted or not (row 10). A helper row is not, as
  // a trusted plugin's helper outside the project is watched where it is (D2, plugin-source.test.ts).
  const rows: {
    name: string
    make: (at: Paths) => Promise<boolean>
    trusted: string[]
    unseen?: true
    skipped?: (at: Paths) => { path: string; reason: string }
    /** The user's config folder is the project's own `.orbit`, so its plugins folder is both the user's and the project's. */
    shared?: true
  }[] = [
    {
      name: "a plugin folder link that loops beside a plain plugin",
      make: async (at) => {
        await plainPlugin(at)
        const loop = path.join(path.dirname(at.plugin), "loop")
        return link(loop, loop, "dir")
      },
      trusted: ["good", "loaded"],
      skipped: (at) => ({ path: path.join(path.dirname(at.plugin), "loop"), reason: "ELOOP" }),
    },
    {
      name: "a dangling plugin folder link beside a plain plugin",
      make: async (at) => {
        await plainPlugin(at)
        return link(path.join(at.outside, "missing"), path.join(path.dirname(at.plugin), "gone"), "dir")
      },
      trusted: ["good", "loaded"],
      unseen: true,
      skipped: (at) => ({ path: path.join(path.dirname(at.plugin), "gone"), reason: "ENOENT" }),
    },
    {
      name: "a plugin folder link that loops among the user's own plugins",
      make: async (at) => {
        await plainPlugin(at)
        const loop = path.join(at.global, "plugins", "loop")
        return link(loop, loop, "dir")
      },
      trusted: ["good", "loaded"],
      skipped: (at) => ({ path: path.join(at.global, "plugins", "loop"), reason: "ELOOP" }),
    },
    {
      // Both discoveries of the reconcile report the link; it is still one log line.
      name: "a plugin folder link that loops in a plugins folder that is both the user's and the project's",
      make: async (at) => {
        await plainPlugin(at)
        const loop = path.join(path.dirname(at.plugin), "loop")
        return link(loop, loop, "dir")
      },
      trusted: ["good", "loaded"],
      skipped: (at) => ({ path: path.join(path.dirname(at.plugin), "loop"), reason: "ELOOP" }),
      shared: true,
    },
    {
      name: "a plugin folder link to a share beside a plain plugin",
      make: async (at) => {
        if (process.platform !== "win32") return false
        await plainPlugin(at)
        return link("\\\\192.0.2.1\\share", path.join(path.dirname(at.plugin), "remote"), "dir")
      },
      trusted: ["good", "loaded"],
      skipped: (at) => ({ path: path.join(path.dirname(at.plugin), "remote"), reason: "share" }),
    },
    {
      name: "a plugins folder linked to a share is never watched",
      make: async (at) => {
        if (process.platform !== "win32") return false
        await rmdir(path.dirname(at.plugin))
        return link("\\\\192.0.2.1\\share", path.dirname(at.plugin), "dir")
      },
      trusted: ["good"],
      skipped: (at) => ({ path: path.dirname(at.plugin), reason: "share" }),
    },
    {
      name: "a plugin folder linked out of the project",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "plug", "tui.ts"), outsider(at.marks))
        return link(path.join(at.outside, "plug"), at.plugin, "dir")
      },
      trusted: ["good"],
      unseen: true,
    },
    {
      name: "a plugin folder junction out of the project",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "plug", "tui.ts"), outsider(at.marks))
        return link(path.join(at.outside, "plug"), at.plugin, "junction")
      },
      trusted: ["good"],
      unseen: true,
    },
    {
      name: "a plugin folder linked to a folder that is not there",
      make: (at) => link(path.join(at.outside, "missing"), at.plugin, "dir"),
      trusted: ["good"],
      unseen: true,
    },
    {
      name: "a plugin folder linked to a folder that stays in the project",
      make: async (at) => {
        await Bun.write(path.join(at.project, "tools", "plug", "tui.ts"), marker(at.marks, "project.hello", "loaded"))
        return link(path.join(at.project, "tools", "plug"), at.plugin, "dir")
      },
      trusted: ["good", "loaded"],
    },
    {
      name: "a tui.ts linked out of the plugin's folder",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "tui.ts"), outsider(at.marks))
        await mkdir(at.plugin, { recursive: true })
        return link(path.join(at.outside, "tui.ts"), path.join(at.plugin, "tui.ts"), "file")
      },
      trusted: ["good"],
    },
    {
      name: "a tui/index.ts linked out of the plugin's folder",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "index.ts"), outsider(at.marks))
        await mkdir(path.join(at.plugin, "tui"), { recursive: true })
        return link(path.join(at.outside, "index.ts"), path.join(at.plugin, "tui", "index.ts"), "file")
      },
      trusted: ["good"],
    },
    {
      name: "a tui/package.json main that reaches out through a linked folder",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "lib", "x.js"), outsider(at.marks))
        await Bun.write(path.join(at.plugin, "tui", "package.json"), JSON.stringify({ main: "lib/x.js" }))
        return link(path.join(at.outside, "lib"), path.join(at.plugin, "tui", "lib"), "dir")
      },
      trusted: ["good"],
    },
    {
      name: "a looping tui.ts beside a real tui.js",
      make: async (at) => {
        await Bun.write(path.join(at.plugin, "tui.js"), marker(at.marks, "project.hello", "loaded"))
        return link(path.join(at.plugin, "tui.ts"), path.join(at.plugin, "tui.ts"), "file")
      },
      trusted: ["good"],
    },
    {
      name: "a helper imported by a relative path outside the project",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "helper.ts"), helper(at.marks))
        const spec = path.relative(at.plugin, path.join(at.outside, "helper.ts")).split(path.sep).join("/")
        await Bun.write(path.join(at.plugin, "tui.ts"), importer(at.marks, spec))
        return true
      },
      trusted: ["good", "helper", "loaded"],
    },
    {
      name: "a helper linked out of the project",
      make: async (at) => {
        await Bun.write(path.join(at.outside, "helper.ts"), helper(at.marks))
        await Bun.write(path.join(at.plugin, "tui.ts"), importer(at.marks, "./link"))
        return link(path.join(at.outside, "helper.ts"), path.join(at.plugin, "link.ts"), "file")
      },
      trusted: ["good", "helper", "loaded"],
    },
    {
      name: "a helper linked to a file that stays in the project",
      make: async (at) => {
        await Bun.write(path.join(at.project, "shared", "helper.ts"), helper(at.marks))
        await Bun.write(path.join(at.plugin, "tui.ts"), importer(at.marks, "./link"))
        return link(path.join(at.project, "shared", "helper.ts"), path.join(at.plugin, "link.ts"), "file")
      },
      trusted: ["good", "helper", "loaded"],
    },
    {
      name: "a plugin with no link",
      make: async (at) => {
        await plainPlugin(at)
        return true
      },
      trusted: ["good", "loaded"],
    },
  ]
  for (const row of rows)
    // Untrusted, a shared folder's plugins are the user's own and load, which is not what that row is about.
    for (const trusted of row.shared ? [true] : [false, true]) {
      const expected = trusted ? row.trusted : ["good"]
      test(`${row.name}, ${trusted ? "trusted" : "untrusted"}, sets up ${expected.join(" and ")}`, async () => {
        await using root = await tmpdir()
        await using state = await tmpdir()
        const project = path.join(root.path, "project")
        const global = row.shared ? path.join(project, ".orbit") : path.join(root.path, "config")
        const at = {
          project,
          global,
          plugin: path.join(project, ".orbit", "plugins", "hello"),
          outside: path.join(root.path, "outside"),
          marks: path.join(root.path, "marks.txt"),
        }
        await mkdir(path.join(project, ".git"), { recursive: true })
        await mkdir(at.outside, { recursive: true })
        await mkdir(path.dirname(at.plugin), { recursive: true })
        await Bun.write(path.join(global, "plugins", "good", "tui.ts"), marker(at.marks, "user.good", "good"))
        if (!(await row.make(at))) return
        const failures: unknown[] = []
        const read = async () =>
          (await Bun.file(at.marks).exists()) ? (await Bun.file(at.marks).text()).trim().split("\n") : []
        const logged: string[] = []
        const watched: string[] = []
        await inside(project, async () => {
          await using setup = await createAppFixture({
            state: state.path,
            global,
            log: (_level, message, tags) => {
              logged.push(
                `${message} ${JSON.stringify(tags, (_, value) => (value instanceof Error ? value.message : value))}`,
              )
              if (message === "plugin operation started" && tags.stage === "watch")
                watched.push(...(tags.directories as string[]))
              if (message === "plugin operation failed" && tags.stage === "discover") failures.push(tags.error)
            },
            fetch: (url, request) => {
              if (url.pathname !== "/api/location/trust" || request.method !== "GET") return undefined
              return json(status(project, trusted))
            },
          })
          await setup.ready
          await setup.waitForFrame((frame) => failures.length > 0 || promptReady(frame))
          expect(failures).toEqual([])
          // `good` is set up in the same reconcile as `hello`, after every folder of it is resolved and imported.
          await setup.waitFor(async () => (await read()).includes("good"), { maxPasses: 200 })
          await setup.waitFor(
            async () => {
              const seen = await read()
              return expected.every((mark) => seen.includes(mark))
            },
            { maxPasses: 200 },
          )
          await setup.flush()
          await Bun.sleep(500)
          expect([...new Set(await read())].filter((mark) => mark !== "unloaded").toSorted()).toEqual(expected)
          const skipped = row.skipped?.(at)
          if (skipped) {
            const lines = logged.filter((line) => line.includes(JSON.stringify(skipped.path)) && line.includes("skipped"))
            expect(watched).not.toContain(skipped.path)
            if (trusted || within(global, skipped.path)) {
              expect(lines).toHaveLength(1)
              expect(lines[0]).toContain(JSON.stringify(skipped.reason))
            }
            if (!trusted) {
              const folder = JSON.stringify(path.dirname(at.plugin)).slice(1, -1)
              expect(logged.filter((line) => line.includes(folder))).toEqual([])
            }
          }
          if (trusted && !row.unseen) return
          expect(watched.filter((directory) => within(at.outside, directory))).toEqual([])
          const spelled = JSON.stringify(at.outside).slice(1, -1)
          expect(logged.filter((line) => line.includes(spelled))).toEqual([])
          if (trusted) return
          expect(watched.filter((directory) => within(project, directory))).toEqual([])
        })
      }, TUI_STALL_LIMIT)
    }
})

// A link at `at` to `to`, or false where this system does not let the test make one.
function link(to: string, at: string, type: "file" | "dir" | "junction") {
  return symlink(to, at, type).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "UNKNOWN") return false
      throw error
    },
  )
}

// A tui entry outside the project's plugin folder, which writes `outside` as soon as it is evaluated, before any setup.
function outsider(marks: string) {
  return [
    'import { appendFileSync } from "node:fs"',
    `appendFileSync(${JSON.stringify(marks)}, "outside\\n")`,
    `export default { id: "project.hello", setup() { appendFileSync(${JSON.stringify(marks)}, "loaded\\n") } }`,
    "",
  ].join("\n")
}

// A helper module, which writes `helper` when it is evaluated.
function helper(marks: string) {
  return [
    'import { appendFileSync } from "node:fs"',
    `appendFileSync(${JSON.stringify(marks)}, "helper\\n")`,
    'export const value = "loaded"',
    "",
  ].join("\n")
}

// A tui entry that imports `spec` and writes what it exports when it is set up.
function importer(marks: string, spec: string) {
  return [
    'import { appendFileSync } from "node:fs"',
    `import { value } from ${JSON.stringify(spec)}`,
    `export default { id: "project.hello", setup() { appendFileSync(${JSON.stringify(marks)}, value + "\\n") } }`,
    "",
  ].join("\n")
}
