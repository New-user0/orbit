import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Context, Effect, Layer } from "effect"
import { runProgram } from "../../core/test/fixture/run-program.js"
import { Global } from "../src/global.js"

describe("global", () => {
  test("importing the module does not create directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-import-"))
    const directories = ["data", "cache", "config", "state", "tmp"].map((directory) => path.join(root, directory))
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const result = await runProgram(
      [process.execPath, "-e", `const { Global } = await import(${JSON.stringify(module)}); void Global.Path.tmp`],
      {
        env: {
          ...process.env,
          XDG_DATA_HOME: directories[0],
          XDG_CACHE_HOME: directories[1],
          XDG_CONFIG_HOME: directories[2],
          XDG_STATE_HOME: directories[3],
          // As below: Windows reads TEMP and TMP, so the check of the tmp folder holds there too.
          TMPDIR: directories[4],
          TEMP: directories[4],
          TMP: directories[4],
        },
      },
    )

    expect(result.exitCode, result.stderr.toString()).toBe(0)
    // The temporary folder carries the user's ID off Windows, so both names are checked.
    const names = ["orbit", ...(process.platform === "win32" ? [] : [`orbit-${process.getuid!()}`])]
    directories.forEach((directory) =>
      names.forEach((name) => expect(fs.existsSync(path.join(directory, name))).toBe(false)),
    )
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("building layerWith creates service directories and preserves an explicit tmp", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-layer-"))
    const directories = {
      data: path.join(root, "data"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      log: path.join(root, "log"),
      bin: path.join(root, "bin"),
      repos: path.join(root, "repos"),
      tmp: path.join(root, "nested", "..", "tmp"),
    }

    const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith(directories))))

    Object.values(directories).forEach((directory) => expect(fs.statSync(directory).isDirectory()).toBe(true))
    expect(Context.get(context, Global.Service).tmp).toBe(directories.tmp)
    fs.rmSync(root, { recursive: true, force: true })
  })

  // An explicit tmp is the caller's choice and is used as given: not even its base is resolved through a link, which only
  // the default under the shared temporary folder needs.
  test("an explicit tmp under a link is taken as given", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-explicit-")))
    const real = path.join(root, "real")
    const linked = path.join(root, "linked")
    fs.mkdirSync(real)
    fs.symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir")
    const tmp = path.join(linked, "tmp")
    const directories = Object.fromEntries(
      ["data", "config", "state", "log", "bin", "repos"].map((name) => [name, path.join(root, name)]),
    )

    const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith({ ...directories, tmp }))))

    expect(Context.get(context, Global.Service).tmp).toBe(tmp)
    expect(fs.statSync(path.join(real, "tmp")).isDirectory()).toBe(true)
    fs.rmSync(root, { recursive: true, force: true })
  })

  test("building a layer with default tmp creates and canonicalizes it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-layer-"))
    const directories = ["data", "cache", "config", "state", "tmp"].map((directory) => path.join(root, directory))
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const result = await runProgram(
      [
        process.execPath,
        "-e",
        `
          import { Context, Effect, Layer } from "effect"
          const { Global } = await import(${JSON.stringify(module)})
          const context = await Effect.runPromise(Effect.scoped(Layer.build(Global.layerWith({}))))
          process.stdout.write(Context.get(context, Global.Service).tmp)
        `,
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          XDG_DATA_HOME: directories[0],
          XDG_CACHE_HOME: directories[1],
          XDG_CONFIG_HOME: directories[2],
          XDG_STATE_HOME: directories[3],
          // os.tmpdir() reads TMPDIR on POSIX, and TEMP, then TMP, on Windows.
          TMPDIR: directories[4],
          TEMP: directories[4],
          TMP: directories[4],
        },
      },
    )

    expect(result.exitCode, result.stderr.toString()).toBe(0)
    // Only the base is resolved; the folder under it carries the user's ID off Windows.
    const tmp = process.platform === "win32" ? "orbit" : `orbit-${process.getuid!()}`
    expect(result.stdout.toString()).toBe(path.join(fs.realpathSync(directories[4]), tmp))
    const created = [
      path.join(directories[0], "orbit"),
      path.join(directories[1], "orbit", "bin"),
      path.join(directories[2], "orbit"),
      path.join(directories[3], "orbit"),
      path.join(directories[0], "orbit", "log"),
      path.join(directories[0], "orbit", "repos"),
      path.join(directories[4], tmp),
    ]
    created.forEach((directory) => expect(fs.statSync(directory).isDirectory()).toBe(true))
    fs.rmSync(root, { recursive: true, force: true })
  })

  // FU-M4-070 (classes 3 and 4): on Linux and macOS every user shares the temporary folder, so Orbit's folder there is
  // named for the user and closed to the others, and only the shared base is resolved through links. A link that another
  // user plants where Orbit's folder goes is not taken for it. Windows keeps `orbit`, under a temporary folder that is
  // the user's own.
  // The service's tmp, built in a process whose temporary folder is `base`, and the warnings it logged.
  const started = async (base: string, root = path.dirname(base)) => {
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const result = await runProgram(
      [
        process.execPath,
        "-e",
        `
          import { Context, Effect, Layer, Logger } from "effect"
          const { Global } = await import(${JSON.stringify(module)})
          const warned = []
          const logger = Logger.make((entry) => {
            if (entry.logLevel === "Warn") warned.push([entry.message].flat())
          })
          const context = await Effect.runPromise(
            Effect.scoped(Layer.build(Global.layerWith({}))).pipe(
              Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
            ),
          )
          process.stdout.write(JSON.stringify({ tmp: Context.get(context, Global.Service).tmp, warned }))
        `,
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env: {
          ...process.env,
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_STATE_HOME: path.join(root, "state"),
          TMPDIR: base,
          TEMP: base,
          TMP: base,
        },
      },
    )
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return JSON.parse(result.stdout.toString()) as { tmp: string; warned: unknown[][] }
  }
  const tmpOf = async (base: string) => (await started(base)).tmp

  test("the temp root is private to the user", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-private-")))
    const real = path.join(root, "real-tmp")
    fs.mkdirSync(real)
    if (process.platform === "win32") {
      // The control: the temporary folder on Windows is the user's own, so the name stays.
      const tmp = await tmpOf(real)
      expect(path.basename(tmp)).toBe("orbit")
      expect(fs.statSync(tmp).isDirectory()).toBe(true)
      // A base reached through a junction is resolved too, and the folder under it keeps its name.
      const junction = path.join(root, "tmp-junction")
      fs.symlinkSync(real, junction, "junction")
      expect(await tmpOf(junction)).toBe(path.join(real, "orbit"))
      fs.rmSync(root, { recursive: true, force: true })
      return
    }
    // The base is reached through a link, as /tmp is on macOS: the base is resolved, and the folder under it is named.
    const base = path.join(root, "tmp-link")
    fs.symlinkSync(real, base, "dir")
    const tmp = await tmpOf(base)
    expect(tmp).toBe(path.join(real, `orbit-${process.getuid!()}`))
    expect(fs.lstatSync(tmp).isDirectory()).toBe(true)
    expect(fs.statSync(tmp).mode & 0o777).toBe(0o700)
    fs.rmSync(root, { recursive: true, force: true })
  })

  test.skipIf(process.platform === "win32")("a link at the per-user root is not adopted as the root", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-planted-")))
    const base = path.join(root, "tmp")
    const elsewhere = path.join(root, "elsewhere")
    fs.mkdirSync(base)
    fs.mkdirSync(elsewhere)
    // Another user's links, at the name Orbit used to share and at the name of this user's folder.
    fs.symlinkSync(elsewhere, path.join(base, "orbit"), "dir")
    fs.symlinkSync(elsewhere, path.join(base, `orbit-${process.getuid!()}`), "dir")
    const tmp = await tmpOf(base)
    expect(tmp).not.toBe(elsewhere)
    expect(tmp).toBe(path.join(base, `orbit-${process.getuid!()}`))
    fs.rmSync(root, { recursive: true, force: true })
  })

  // FU-M4-070 (class 4), the start: the name of Orbit's temporary folder is known to every user of the shared temporary
  // folder, so whatever another user puts there first (a file, a link to a folder, a file or nowhere, a link to itself)
  // must cost only that folder, which every use refuses (`ownFolder`), and never stop Orbit from starting. So must a
  // temporary folder that cannot be made at all, which also keeps its spelling, as its base cannot be resolved. Each row
  // starts, keeps the per-user name, leaves what stands there as it is, and logs one warning that names the folder; the
  // control, with nothing there, makes the folder and warns of nothing. Windows gives every user a temporary folder of
  // their own, but the same rows hold there, with a junction for a link to a folder; a junction cannot lead to a file,
  // so the links to a file and to itself are POSIX rows. Mutations: letting a failure to make or look at the folder end
  // the layer, as before, fails the file and the folder that cannot be made; dropping the warning fails every row but
  // the control; taking the folder for this user's own without `ownFolder` fails the links.
  const name = process.platform === "win32" ? "orbit" : `orbit-${process.getuid!()}`
  const linkType = process.platform === "win32" ? "junction" : "dir"
  const plants = [
    { name: "nothing", posix: false, plant: () => {} },
    { name: "a file", posix: false, plant: (at: string) => fs.writeFileSync(at, "another user's") },
    { name: "a link to a folder", posix: false, plant: (at: string, root: string) => fs.symlinkSync(root, at, linkType) },
    {
      name: "a link that leads nowhere",
      posix: false,
      plant: (at: string, root: string) => fs.symlinkSync(path.join(root, "missing"), at, linkType),
    },
    {
      name: "a link to a file",
      posix: true,
      plant: (at: string, root: string) => {
        fs.writeFileSync(path.join(root, "a-file"), "another user's")
        fs.symlinkSync(path.join(root, "a-file"), at, "file")
      },
    },
    { name: "a link to itself", posix: true, plant: (at: string) => fs.symlinkSync(at, at, "file") },
  ]
  for (const row of plants)
    test.skipIf(row.posix && process.platform === "win32")(
      `starts with ${row.name} at the temporary folder's name`,
      async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-start-")))
        const base = path.join(root, "tmp")
        fs.mkdirSync(base)
        const at = path.join(base, name)
        row.plant(at, root)
        const before = row.name === "nothing" ? undefined : fs.lstatSync(at)
        const result = await started(base)
        expect(result.tmp).toBe(at)
        if (before === undefined) {
          expect(result.warned).toEqual([])
          expect(fs.lstatSync(at).isDirectory()).toBe(true)
          fs.rmSync(root, { recursive: true, force: true })
          return
        }
        expect(result.warned).toHaveLength(1)
        expect(JSON.stringify(result.warned)).toContain(JSON.stringify(at))
        const after = fs.lstatSync(at)
        expect([after.isFile(), after.isSymbolicLink(), after.ino]).toEqual([
          before.isFile(),
          before.isSymbolicLink(),
          before.ino,
        ])
        expect(fs.readdirSync(root).toSorted()).toEqual(
          ["a-file", "cache", "config", "data", "state", "tmp"].filter(
            (entry) => entry !== "a-file" || row.name === "a link to a file",
          ),
        )
        fs.rmSync(root, { recursive: true, force: true })
      },
    )

  // FU-M4-070 (class 4), the mode: making the temporary folder with mode 0700 does nothing to a folder that is already
  // there, so a folder of this user's own at its name that other users may list, enter or write in would hold the
  // scratchpads and the staged files where they can reach them. Orbit closes it to them when it starts: the folder is
  // 0700 after the start, is the user's own (`ownFolder`), and one warning names it. The control is the same folder at
  // 0700, which is left as it is and logs nothing. Windows has no such mode, so the rows run off Windows. Mutation:
  // dropping the `chmod` from the layer fails every row but the control.
  for (const mode of [0o755, 0o750, 0o711, 0o707, 0o770, 0o777, 0o700])
    test.skipIf(process.platform === "win32")(
      `a folder of the user's own at mode ${mode.toString(8)} ${mode === 0o700 ? "is left as it is" : "is closed to other users"}`,
      async () => {
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-mode-")))
        const base = path.join(root, "tmp")
        fs.mkdirSync(base)
        const at = path.join(base, name)
        fs.mkdirSync(at)
        fs.chmodSync(at, mode)
        const before = fs.lstatSync(at).ino
        const result = await started(base)
        expect(result.tmp).toBe(at)
        expect(fs.lstatSync(at).mode & 0o777).toBe(0o700)
        expect(fs.lstatSync(at).ino).toBe(before)
        expect(await Global.ownFolder(at)).toBe(true)
        expect(result.warned).toHaveLength(mode === 0o700 ? 0 : 1)
        if (mode !== 0o700) expect(JSON.stringify(result.warned)).toContain(JSON.stringify(at))
        fs.rmSync(root, { recursive: true, force: true })
      },
    )

  test("starts when the temporary folder cannot be made, keeping its spelling", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-unmade-")))
    fs.writeFileSync(path.join(root, "in-the-way"), "not a folder")
    const base = path.join(root, "in-the-way", "tmp")
    const result = await started(base, root)
    expect(result.tmp).toBe(path.join(base, name))
    expect(result.warned).toHaveLength(1)
    expect(JSON.stringify(result.warned)).toContain(JSON.stringify(path.join(base, name)))
    expect(fs.readFileSync(path.join(root, "in-the-way"), "utf8")).toBe("not a folder")
    fs.rmSync(root, { recursive: true, force: true })
  })
})
