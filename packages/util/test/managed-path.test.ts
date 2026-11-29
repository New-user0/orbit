import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { ManagedPath } from "../src/managed-path.js"

describe("ManagedPath.directory", () => {
  test.each([
    ["linux", {}, "/etc/orbit"],
    ["freebsd", {}, "/etc/orbit"],
    ["darwin", {}, "/Library/Application Support/Orbit"],
    // The reference names the literal folder and reads no variable for it (D1: FU-M3-020, FU-M3-021).
    ["win32", { ProgramFiles: "D:\\Apps" }, "C:\\Program Files\\Orbit"],
    ["win32", { ProgramFiles: "\\Apps" }, "C:\\Program Files\\Orbit"],
    ["win32", {}, "C:\\Program Files\\Orbit"],
    ["win32", { ProgramFiles: "" }, "C:\\Program Files\\Orbit"],
    ["win32", { ProgramFiles: "." }, "C:\\Program Files\\Orbit"],
    ["win32", { ProgramFiles: "apps" }, "C:\\Program Files\\Orbit"],
    // A standard user can write under ProgramData, so it is never the default, whatever the variable says.
    ["win32", { ProgramData: "C:\\ProgramData", ProgramFiles: "" }, "C:\\Program Files\\Orbit"],
    ["win32", { ProgramData: "D:\\Data" }, "C:\\Program Files\\Orbit"],
  ] as const)("%s %j resolves to %s", (platform, env, expected) => {
    expect(ManagedPath.directory(platform, env)).toBe(expected)
  })

  test.each(["linux", "darwin"] as const)("ORBIT_MANAGED_DIR overrides %s", (platform) => {
    expect(ManagedPath.directory(platform, { ORBIT_MANAGED_DIR: "/tmp/managed", ProgramFiles: "D:\\Apps" })).toBe(
      "/tmp/managed",
    )
  })

  test("ORBIT_MANAGED_DIR overrides win32 with a drive path", () => {
    expect(ManagedPath.directory("win32", { ORBIT_MANAGED_DIR: "D:\\managed", ProgramFiles: "D:\\Apps" })).toBe(
      "D:\\managed",
    )
  })

  test("an empty override is ignored", () => {
    expect(ManagedPath.directory("linux", { ORBIT_MANAGED_DIR: "" })).toBe("/etc/orbit")
  })

  test.each(["linux", "darwin"] as const)("a relative override is ignored on %s", (platform) => {
    expect(ManagedPath.directory(platform, { ORBIT_MANAGED_DIR: "." })).toBe(
      platform === "linux" ? "/etc/orbit" : "/Library/Application Support/Orbit",
    )
    expect(ManagedPath.directory(platform, { ORBIT_MANAGED_DIR: "managed" })).not.toBe("managed")
  })

  test("a relative override is ignored on win32", () => {
    expect(ManagedPath.directory("win32", { ORBIT_MANAGED_DIR: "managed", ProgramFiles: "D:\\Apps" })).toBe(
      "C:\\Program Files\\Orbit",
    )
  })

  // Class 4 (FU-M3-021): on Windows only a drive path names one folder. A root-relative (`\managed`, `/tmp/managed`) or
  // drive-relative (`C:managed`) spelling is read against the working folder's drive or folder, which a repository
  // supplies, and a share or device spelling connects before anything is decided: each is refused. The default is the
  // literal folder, and ProgramFiles is not read, as the reference reads no variable for it (D1, FU-M3-020).
  describe("accepts only a drive path on win32, and reads no ProgramFiles", () => {
    const win32 = [
      ["D:\\managed", true],
      ["D:/managed", true],
      ["\\managed", false],
      ["/tmp/managed", false],
      ["C:managed", false],
      ["\\\\host\\share\\m", false],
      ["//host/share/m", false],
      ["\\\\?\\C:\\m", false],
      ["\\\\.\\C:\\m", false],
      [".", false],
      ["managed", false],
      ["", false],
    ] as const
    const posix = [
      ["/tmp/managed", true],
      ["//host/share/m", false],
      [".", false],
      ["managed", false],
      ["", false],
    ] as const
    // `ManagedPath.absolute(platform, value)` is the export this unit adds; it is typed as optional here so the file
    // type-checks before the export exists. The builder replaces this with `ManagedPath.absolute`.
    const managed: {
      readonly directory: typeof ManagedPath.directory
      readonly absolute?: (platform: NodeJS.Platform, value: string) => boolean
    } = ManagedPath

    test.each(win32)("absolute on win32: %j is %p", (value, expected) => {
      expect(managed.absolute?.("win32", value)).toBe(expected)
    })

    test.each(posix)("absolute on posix: %j is %p", (value, expected) => {
      expect(managed.absolute?.("linux", value)).toBe(expected)
      expect(managed.absolute?.("darwin", value)).toBe(expected)
    })

    test.each(win32)("directory on win32 with ORBIT_MANAGED_DIR %j (accepted: %p)", (value, accepted) => {
      expect(ManagedPath.directory("win32", { ORBIT_MANAGED_DIR: value, ProgramFiles: "D:\\Apps" })).toBe(
        accepted ? value : "C:\\Program Files\\Orbit",
      )
    })

    test.each(posix)("directory on linux with ORBIT_MANAGED_DIR %j (accepted: %p)", (value, accepted) => {
      expect(ManagedPath.directory("linux", { ORBIT_MANAGED_DIR: value })).toBe(accepted ? value : "/etc/orbit")
    })

    test.each(["D:\\Apps", "\\Apps", "E:/Programs", undefined])(
      "directory on win32 with ProgramFiles %j is the literal folder",
      (ProgramFiles) => {
        expect(ManagedPath.directory("win32", { ProgramFiles })).toBe("C:\\Program Files\\Orbit")
      },
    )
  })

  test("override reads the variable of the environment it is given", () => {
    expect(ManagedPath.override({ ORBIT_MANAGED_DIR: "/tmp/managed" })).toBe("/tmp/managed")
    expect(ManagedPath.override({})).toBeUndefined()
  })

  test("override reads the process environment when it is given none", () => {
    const before = process.env.ORBIT_MANAGED_DIR
    process.env.ORBIT_MANAGED_DIR = "/tmp/from-process"
    try {
      expect(ManagedPath.override()).toBe("/tmp/from-process")
      expect(ManagedPath.override(process.env)).toBe("/tmp/from-process")
    } finally {
      if (before === undefined) delete process.env.ORBIT_MANAGED_DIR
      else process.env.ORBIT_MANAGED_DIR = before
    }
  })

  test("asking for a missing folder does not create it", () => {
    const missing = "/definitely/not/here/orbit-managed"
    expect(ManagedPath.directory("linux", { ORBIT_MANAGED_DIR: missing })).toBe(missing)
    expect(existsSync(missing)).toBe(false)
  })
})
