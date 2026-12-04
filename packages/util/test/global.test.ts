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
  const tmpOf = async (base: string) => {
    const module = pathToFileURL(path.join(import.meta.dir, "../src/global.ts")).href
    const root = path.dirname(base)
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
    return result.stdout.toString()
  }

  test("the temp root is private to the user", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-global-private-")))
    const real = path.join(root, "real-tmp")
    fs.mkdirSync(real)
    if (process.platform === "win32") {
      // The control: the temporary folder on Windows is the user's own, so the name stays.
      const tmp = await tmpOf(real)
      expect(path.basename(tmp)).toBe("orbit")
      expect(fs.statSync(tmp).isDirectory()).toBe(true)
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
})
