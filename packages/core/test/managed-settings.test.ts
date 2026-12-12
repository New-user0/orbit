import path from "path"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { dlopen, FFIType } from "bun:ffi"
import { Effect, Fiber, Layer, Ref, Stream } from "effect"
import type { LLMRequest } from "@orbit/ai"
import { Event, type Document, type Info } from "@orbit/schema/config"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { ConfigNormalize } from "@orbit/core/config/normalize"
import { ConfigPluginSource } from "@orbit/core/config/plugin/source"
import { Credential } from "@orbit/core/credential"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Location } from "@orbit/core/location"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { AbsolutePath } from "@orbit/core/schema"
import { WellKnown } from "@orbit/core/wellknown"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { plain } from "@orbit/util/plain"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { location } from "./fixture/location"
import { lateNative } from "./fixture/native-watcher"
import { runProgram } from "./fixture/run-program"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { bash, decided } from "./lib/native-rules"
import { requestText, runner } from "./lib/permission-runner"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const it = testEffect(Layer.empty)

// The managed folder, the project and the global config folder live in one temp folder; the real /etc/orbit and
// %ProgramFiles%\Orbit are never read because the directory is always given.
const layers = (
  root: string,
  directory = path.join(root, "managed"),
  watcher: Layer.Layer<Watcher.Service> = Watcher.testLayer,
) =>
  Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node, ManagedPolicy.node, ManagedSettings.node]), [
      ManagedSettings.node.replace(ManagedSettings.configured({ directory })),
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, "project")) })),
        ),
      ),
      Global.node.replace(Global.layerWith({ config: path.join(root, "global"), home: path.join(root, "home") })),
      Credential.node.replace(emptyCredentialNode),
      WellKnown.node.replace(emptyWellknownNode),
      Watcher.node.replace(watcher),
    ]),
    Watcher.testLayer,
  )

const pluginLayers = (root: string) =>
  Layer.mergeAll(
    AppNodeBuilder.build(
      LayerNode.group([Config.node, Bus.node, ManagedPolicy.node, ManagedSettings.node, ConfigPluginSource.node]),
      [
        ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location({ directory: AbsolutePath.make(path.join(root, "project")) })),
          ),
        ),
        Global.node.replace(Global.layerWith({ config: path.join(root, "global"), home: path.join(root, "home") })),
        Credential.node.replace(emptyCredentialNode),
        WellKnown.node.replace(emptyWellknownNode),
        Watcher.node.replace(Watcher.testLayer),
      ],
    ),
    Watcher.testLayer,
  )

const reader = AppNodeBuilder.build(LayerNode.group([FSUtil.node]))

const write = (directory: string, files: Record<string, unknown>) =>
  Effect.promise(async () => {
    await Promise.all(
      Object.entries(files).map(async ([name, content]) => {
        const file = path.join(directory, name)
        await fs.mkdir(path.dirname(file), { recursive: true })
        await Bun.write(file, typeof content === "string" ? content : JSON.stringify(content))
      }),
    )
  })

const read = (directory: string) => ManagedSettings.read(directory).pipe(Effect.provide(reader))

const rule = (effect: "allow" | "deny" | "ask", resource: string) => ({ action: "Bash", resource, effect })
// A rule as the managed layer holds it: every rule a managed file gives carries the managed origin, with that file as its
// document (permissions-17 §2.6 "Per file").
const managedRule = <A extends object>(written: A, document: string) => ({
  ...written,
  origin: { source: "managed" as const, document },
})

// Follows keys through a decoded value without asserting its shape.
const field = (value: unknown, ...keys: string[]) =>
  keys.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null ? Object.fromEntries(Object.entries(current))[key] : undefined,
    value,
  )

describe("ManagedSettings.read", () => {
  it.live("applies the base file first and then the drop-ins by filename", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { shell: "base", output_style: "base" },
        // Written out of order on purpose: the filename decides, not the write order or the directory listing.
        "managed-settings.d/20-late.json": { shell: "late" },
        "managed-settings.d/10-early.json": { shell: "early", output_style: "early" },
        "managed-settings.d/notes.txt": { shell: "ignored" },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.sources.map((source) => path.relative(tmp.path, source).replaceAll("\\", "/"))).toEqual([
        "managed-settings.json",
        "managed-settings.d/10-early.json",
        "managed-settings.d/20-late.json",
      ])
      expect(snapshot.info.shell).toBe("late")
      expect(snapshot.info.output_style).toBe("early")
      expect(snapshot.diagnostics).toEqual([])
    }),
  )

  it.live("concatenates arrays, removes repeated strings and lets scalars take the last value", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          permissions: [rule("deny", "rm *")],
          shell: "one",
          managed: { mcp: { deny: ["a", "b"] }, disable_hooks: true, organization: "First" },
        },
        "managed-settings.d/10.json": {
          permissions: [rule("deny", "sudo *")],
          shell: "two",
          managed: { mcp: { deny: ["b", "c"] }, disable_hooks: false, organization: "Second" },
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.permissions).toEqual([
        managedRule(rule("deny", "rm *"), path.join(tmp.path, "managed-settings.json")),
        managedRule(rule("deny", "sudo *"), path.join(tmp.path, "managed-settings.d", "10.json")),
      ])
      expect(snapshot.info.shell).toBe("two")
      expect(snapshot.restrictions).toEqual({
        organization: "Second",
        disable_hooks: false,
        mcp: { deny: ["a", "b", "c"] },
      })
    }),
  )

  it.live("skips a malformed drop-in, reports it, and keeps the denies of its siblings", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { managed: { mcp: { deny: ["base"] } } },
        "managed-settings.d/10-broken.json": '{ "managed": { "mcp": { "deny": ["lost"] } ',
        "managed-settings.d/20-array.json": "[]",
        "managed-settings.d/30-ok.json": { managed: { mcp: { deny: ["ok"] } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.restrictions.mcp?.deny).toEqual(["base", "ok"])
      expect(snapshot.diagnostics.map((item) => [path.basename(item.source), item.path, item.kind]).toSorted()).toEqual(
        [
          ["10-broken.json", "$", "invalid"],
          ["20-array.json", "$", "invalid"],
        ],
      )
    }),
  )

  it.live("loses only the entry that does not decode, never the entries around it", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          managed: {
            mcp: { deny: ["before", 7, "after"], allow: "not-a-list" },
            network: { denied_domains: ["bad.example"] },
            disable_hooks: "yes",
            plugins: 3,
          },
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.restrictions).toEqual({
        mcp: { deny: ["before", "after"] },
        network: { denied_domains: ["bad.example"] },
      })
      expect(snapshot.diagnostics.map((item) => item.path).toSorted()).toEqual([
        "$.managed.disable_hooks",
        "$.managed.mcp.allow",
        "$.managed.mcp.deny.1",
        "$.managed.plugins",
      ])
    }),
  )

  it.live("reads managed_only, lets a later drop-in override it and keeps its siblings when it is bad", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { managed: { mcp: { managed_only: true, deny: ["a"] } } },
        "managed-settings.d/10-off.json": { managed: { mcp: { managed_only: false } } },
      })
      const merged = yield* read(tmp.path)
      expect(merged.restrictions.mcp).toEqual({ managed_only: false, deny: ["a"] })
      // The key is known, so it is not reported as an unknown one.
      expect(merged.diagnostics).toEqual([])

      const on = yield* tmpdirScoped()
      yield* write(on.path, { "managed-settings.json": { managed: { mcp: { managed_only: true } } } })
      expect((yield* read(on.path)).restrictions.mcp).toEqual({ managed_only: true })

      const bad = yield* tmpdirScoped()
      yield* write(bad.path, {
        "managed-settings.json": { managed: { mcp: { managed_only: "yes", deny: ["a"] } } },
      })
      const snapshot = yield* read(bad.path)
      expect(snapshot.restrictions.mcp).toEqual({ deny: ["a"] })
      expect(snapshot.diagnostics.map((item) => [item.path, item.kind])).toEqual([
        ["$.managed.mcp.managed_only", "invalid"],
      ])
    }),
  )

  it.live("hands the managed servers and their timeout to ManagedPolicy.current().mcp", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(path.join(tmp.path, "managed"), {
        "managed-settings.json": {
          managed: { mcp: { managed_only: true } },
          mcp: { timeout: { startup: 7 }, servers: { org: { type: "local", command: ["node", "org.js"] } } },
        },
      })
      yield* Effect.gen(function* () {
        yield* Config.Service
        const current = (yield* ManagedPolicy.Service).current()
        expect(current.restrictions.mcp).toEqual({ managed_only: true })
        expect(Object.keys(current.mcp.servers)).toEqual(["org"])
        expect(current.mcp.timeout?.startup).toBe(7)
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("reads allow_managed_domains_only, lets a later drop-in override it and keeps its siblings when it is bad", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { managed: { network: { allow_managed_domains_only: true, denied_domains: ["a.example"] } } },
        "managed-settings.d/10-off.json": { managed: { network: { allow_managed_domains_only: false } } },
      })
      const merged = yield* read(tmp.path)
      expect(merged.restrictions.network).toEqual({ allow_managed_domains_only: false, denied_domains: ["a.example"] })
      // The key is known, so it is not reported as an unknown one.
      expect(merged.diagnostics).toEqual([])

      const bad = yield* tmpdirScoped()
      yield* write(bad.path, {
        "managed-settings.json": { managed: { network: { allow_managed_domains_only: "yes", denied_domains: ["a.example"] } } },
      })
      const snapshot = yield* read(bad.path)
      expect(snapshot.restrictions.network).toEqual({ denied_domains: ["a.example"] })
      expect(snapshot.diagnostics.map((item) => [item.path, item.kind])).toEqual([
        ["$.managed.network.allow_managed_domains_only", "invalid"],
      ])
    }),
  )

  it.live("reaches ManagedPolicy.current().restrictions.network", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(path.join(tmp.path, "managed"), {
        "managed-settings.json": { managed: { network: { allow_managed_domains_only: true } } },
      })
      yield* Effect.gen(function* () {
        yield* Config.Service
        expect((yield* ManagedPolicy.Service).current().restrictions.network).toEqual({ allow_managed_domains_only: true })
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("drops each domain pattern that is not a host or a *.domain, and normalizes the rest", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const rejected = ["*", "*.com", "https://x.com", "x.com:443", "x.com/path", "*x.com", "a.*.com", "", ".x.com", "x y.com"]
      yield* write(tmp.path, {
        "managed-settings.json": {
          managed: {
            network: {
              denied_domains: [...rejected, "Example.COM.", "intranet", "*.Corp.Example", "bücher.example", "127.1"],
              allowed_domains: ["ok.example", "bad entry"],
            },
          },
        },
      })
      const snapshot = yield* read(tmp.path)
      expect(snapshot.restrictions.network).toEqual({
        denied_domains: ["example.com", "intranet", "*.corp.example", "xn--bcher-kva.example", "127.0.0.1"],
        allowed_domains: ["ok.example"],
      })
      // One diagnostic for each bad entry, and no other.
      expect(snapshot.diagnostics.map((item) => item.path).toSorted()).toEqual(
        [...rejected.keys()]
          .map((index) => `$.managed.network.denied_domains.${index}`)
          .concat("$.managed.network.allowed_domains.1")
          .toSorted(),
      )
      expect(snapshot.diagnostics.every((item) => item.kind === "invalid")).toBe(true)
    }),
  )

  it.live("reports a plugin selector whose * the matcher would never act on, and keeps the ones it understands", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          managed: { plugins: { block: ["*", "acme.*", "@corp/*", "@corp/*-tools", "a*b", "/opt/plugins/*", "C:/plugins/*"], allow: ["@scope/x*"] } },
        },
      })
      const snapshot = yield* read(tmp.path)
      expect(snapshot.restrictions.plugins).toEqual({ block: ["*", "acme.*", "@corp/*"], allow: [] })
      expect(snapshot.diagnostics.map((item) => [item.path, item.kind]).toSorted()).toEqual([
        ["$.managed.plugins.allow.0", "invalid"],
        ["$.managed.plugins.block.3", "invalid"],
        ["$.managed.plugins.block.4", "invalid"],
        ["$.managed.plugins.block.5", "invalid"],
        ["$.managed.plugins.block.6", "invalid"],
      ])
    }),
  )

  it.live("yields an empty snapshot for a missing directory and does not create it", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const missing = path.join(tmp.path, "not-there")

      const snapshot = yield* read(missing)

      expect(snapshot.sources).toEqual([])
      expect(snapshot.restrictions).toEqual({})
      expect(snapshot.diagnostics).toEqual([])
      expect(snapshot.info.shell).toBeUndefined()
      expect(
        yield* Effect.promise(() =>
          fs.stat(missing).then(
            () => true,
            () => false,
          ),
        ),
      ).toBe(false)
    }),
  )

  it.live("ignores managed.env with a diagnostic that points at the top-level env", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { managed: { env: { SECRET: "x" } } } })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.restrictions).toEqual({})
      expect(snapshot.diagnostics).toEqual([
        expect.objectContaining({
          path: "$.managed.env",
          kind: "unsupported",
          message: expect.stringContaining("env"),
        }),
      ])
    }),
  )

  it.live("keeps a top-level env without calling it an unknown key", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { env: { HTTPS_PROXY: "http://proxy.example", N: 5 } } })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.env).toEqual({ HTTPS_PROXY: "http://proxy.example", N: "5" })
      expect(snapshot.diagnostics).toEqual([])
    }),
  )

  it.live("applies the top-level env when managed.env is written too, and reports managed.env once", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { env: { A: "top" }, managed: { env: { A: "ignored", B: "ignored" } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.env).toEqual({ A: "top" })
      expect(snapshot.diagnostics).toEqual([
        expect.objectContaining({ path: "$.managed.env", kind: "unsupported", message: expect.stringContaining("top-level env") }),
      ])
    }),
  )

  it.live("merges env by name across the base file and a drop-in, the drop-in winning", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { env: { A: "base", ONLY_BASE: "b" } },
        "managed-settings.d/10-drop.json": { env: { A: "drop", ONLY_DROP: "d" } },
      })

      expect((yield* read(tmp.path)).info.env).toEqual({ A: "drop", ONLY_BASE: "b", ONLY_DROP: "d" })
    }),
  )

  it.live("reports a bad managed env entry at its own path and keeps its siblings", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { env: { GOOD: "1", BAD: { x: 1 }, "A=B": "x" } } })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.env).toEqual({ GOOD: "1" })
      expect(snapshot.diagnostics.map((item) => item.path).sort()).toEqual(["$.env.A=B", "$.env.BAD"])
    }),
  )

  it.live("substitutes variables per file", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "organization.txt": "Acme",
        "managed-settings.json": '{ // comment\n "managed": { "organization": "{file:organization.txt}" }, }',
      })

      expect((yield* read(tmp.path)).restrictions.organization).toBe("Acme")
    }),
  )
})

const secured = process.platform !== "win32" && process.getuid?.() !== 0
// Replaces the access list of `file` with the one that `sddl` describes, through advapi32 in this process. It is not
// set by an icacls child: on a loaded Windows runner (run 47176724257, core 1/3) the row's two icacls children and its
// whoami took it past its 5 s limit with one of them still running.
const accessList = (file: string, sddl: string) =>
  Effect.sync(() => {
    const advapi32 = dlopen("advapi32.dll", {
      ConvertStringSecurityDescriptorToSecurityDescriptorW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      SetFileSecurityW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    })
    const kernel32 = dlopen("kernel32.dll", { LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr } })
    const descriptor = new BigUint64Array(1)
    // SDDL_REVISION_1; the descriptor is allocated with LocalAlloc.
    const converted =
      advapi32.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        Buffer.from(`${sddl}\0`, "utf16le"),
        1,
        descriptor,
        null,
      ) !== 0
    // DACL_SECURITY_INFORMATION
    const set =
      converted &&
      advapi32.symbols.SetFileSecurityW(Buffer.from(`${file}\0`, "utf16le"), 4, descriptor[0]) !== 0
    if (converted) kernel32.symbols.LocalFree(descriptor[0])
    advapi32.close()
    kernel32.close()
    if (!set) throw new Error(`Could not set the access list of ${file} to ${sddl}`)
  })
// Locks the whole of `file` through a handle of this process until the scope ends. Windows checks a byte-range lock on
// every read through any other handle, this process's own included, whatever the account and however the reader opened
// the file, so no reader gets the file's bytes while it is held. It is taken in this process, not by a PowerShell child
// that holds it: on a loaded Windows runner that child alone once took the row past 15 s before it said it held the lock.
const lock = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const kernel32 = dlopen("kernel32.dll", {
        CreateFileW: {
          args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
          returns: FFIType.i64,
        },
        LockFileEx: {
          args: [FFIType.i64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr],
          returns: FFIType.i32,
        },
        CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
      })
      // GENERIC_READ, sharing reads and writes as a plain reader expects, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL.
      const handle = kernel32.symbols.CreateFileW(Buffer.from(`${file}\0`, "utf16le"), 0x80000000, 3, null, 3, 0x80, null)
      // INVALID_HANDLE_VALUE
      if (handle === -1n) {
        kernel32.close()
        throw new Error(`Could not open ${file} to lock it`)
      }
      // LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY over every byte from the offset of a zeroed OVERLAPPED.
      if (kernel32.symbols.LockFileEx(handle, 3, 0, 0xffffffff, 0xffffffff, new Uint8Array(32)) === 0) {
        kernel32.symbols.CloseHandle(handle)
        kernel32.close()
        throw new Error(`Could not lock ${file}`)
      }
      return { kernel32, handle }
    }),
    // Closing the handle releases its lock.
    (held) =>
      Effect.sync(() => {
        held.kernel32.symbols.CloseHandle(held.handle)
        held.kernel32.close()
      }),
  )
// Whether this account's backup privilege is enabled, which lets it open a file past an access list that denies it.
// The GitHub Windows runner's account has it enabled; a developer's account does not. It is read once, as the file
// loads, so that whoami starts outside the limit of the row.
const privileged =
  process.platform === "win32" &&
  (await runProgram([path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), "/priv"])).stdout
    .toString()
    .split(/\r?\n/)
    .some((line) => /^SeBackupPrivilege\s.*\sEnabled$/.test(line.trim()))
// What a plain read of `file` meets, with the call that failed: a lock fails the read, an access list or a file held
// with no sharing fails the open.
const attempt = (file: string) =>
  Effect.promise(() =>
    fs.readFile(file).then(
      () => "read",
      (error: NodeJS.ErrnoException) => `${error.code} ${error.syscall}`,
    ),
  )
const base = { managed: { mcp: { deny: ["x"] } } }

describe("ManagedSettings.read unreadable input", () => {
  const rows = [
    {
      name: "a file that cannot be read",
      skip: !secured,
      setup: (directory: string) =>
        write(directory, { "managed-settings.json": base }).pipe(
          Effect.andThen(Effect.promise(() => fs.chmod(path.join(directory, "managed-settings.json"), 0o000))),
        ),
      at: (directory: string) => path.join(directory, "managed-settings.json"),
      listed: true,
    },
    {
      name: "a drop-in that cannot be read",
      skip: !secured,
      setup: (directory: string) =>
        write(directory, { "managed-settings.d/10.json": base }).pipe(
          Effect.andThen(Effect.promise(() => fs.chmod(path.join(directory, "managed-settings.d", "10.json"), 0o000))),
        ),
      at: (directory: string) => path.join(directory, "managed-settings.d", "10.json"),
      listed: true,
    },
    {
      name: "a drop-in folder that cannot be listed",
      skip: !secured,
      setup: (directory: string) =>
        write(directory, { "managed-settings.d/10.json": base }).pipe(
          Effect.andThen(Effect.promise(() => fs.chmod(path.join(directory, "managed-settings.d"), 0o000))),
        ),
      at: (directory: string) => path.join(directory, "managed-settings.d"),
      listed: false,
    },
    {
      name: "a file this account cannot read",
      skip: process.platform !== "win32",
      setup: (directory: string) =>
        write(directory, { "managed-settings.json": base }).pipe(
          // Locked first: Windows checks the access list only when a file is opened, so the handle the lock is taken
          // through must be open before the deny below.
          Effect.andThen(lock(path.join(directory, "managed-settings.json"))),
          // The row is about a file this account cannot read, so each step must be seen to bind before the product
          // reads. The lock alone stops a plain read: the open succeeds and the read fails.
          Effect.tap(() =>
            attempt(path.join(directory, "managed-settings.json")).pipe(
              Effect.map((outcome) => expect(outcome).toBe("EBUSY read")),
            ),
          ),
          // Everyone is denied reading the file, ahead of an entry that allows them everything; the release allows
          // everything again, so that the temporary folder can be removed.
          Effect.andThen(
            Effect.acquireRelease(
              accessList(path.join(directory, "managed-settings.json"), "D:(D;;FR;;;WD)(A;;FA;;;WD)"),
              () => accessList(path.join(directory, "managed-settings.json"), "D:(A;;FA;;;WD)"),
            ),
          ),
          Effect.andThen(
            attempt(path.join(directory, "managed-settings.json")).pipe(
              Effect.map((outcome) =>
                // The access list refuses the open where it binds. An account with the backup privilege opens past it
                // and meets the lock.
                expect({ privileged, outcome }).toEqual({
                  privileged,
                  outcome: privileged ? "EBUSY read" : "EPERM open",
                }),
              ),
            ),
          ),
        ),
      at: (directory: string) => path.join(directory, "managed-settings.json"),
      listed: true,
    },
    {
      name: "managed-settings.d that is a file",
      skip: false,
      setup: (directory: string) => write(directory, { "managed-settings.d": "not a folder" }),
      at: (directory: string) => path.join(directory, "managed-settings.d"),
      listed: false,
    },
  ]

  rows
    .filter((row) => !row.skip)
    .forEach((row) =>
      it.live(`reports ${row.name} instead of treating it as missing`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          yield* row.setup(tmp.path)
          // Give the folder back its permissions so the temporary folder can be removed.
          yield* Effect.addFinalizer(() =>
            Effect.promise(() =>
              Promise.all(
                ["managed-settings.json", "managed-settings.d", "managed-settings.d/10.json"].map((name) =>
                  fs.chmod(path.join(tmp.path, name), 0o700).catch(() => undefined),
                ),
              ),
            ),
          )

          const snapshot = yield* read(tmp.path)

          expect(snapshot.diagnostics).toContainEqual(
            expect.objectContaining({ source: row.at(tmp.path), path: "$", kind: "invalid" }),
          )
          expect(snapshot.sources.includes(row.at(tmp.path))).toBe(row.listed)
        }),
        // The Windows row locks the file and sets its access list in this process and starts no program: at most
        // 0.016 s in 100 local runs beside six busy loops and two test workers, so the default 5 s limit holds it.
      ),
    )

  it.live("treats a missing drop-in folder as absent", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { shell: "x" } })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.sources).toHaveLength(1)
      expect(snapshot.diagnostics).toEqual([])
    }),
  )
})

describe("ManagedSettings.read unknown input", () => {
  it.live("reports a variable that cannot be resolved and skips only that file", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": '{ "managed": { "organization": "{file:missing.txt}" } }',
        "managed-settings.d/10.json": { managed: { mcp: { deny: ["kept"] } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.restrictions.mcp?.deny).toEqual(["kept"])
      expect(snapshot.diagnostics).toEqual([expect.objectContaining({ path: "$", kind: "invalid" })])
    }),
  )

  const unknownKeys: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
    ["a misspelled flag", { disable_bypass_permision: true }, "$.managed.disable_bypass_permision"],
    ["a misspelled section", { networks: {} }, "$.managed.networks"],
    ["a misspelled mcp list", { mcp: { denied: ["x"] } }, "$.managed.mcp.denied"],
    ["a misspelled plugins list", { plugins: { blocked: ["x"] } }, "$.managed.plugins.blocked"],
    ["a misspelled network list", { network: { denied_domain: ["x"] } }, "$.managed.network.denied_domain"],
  ]
  unknownKeys.forEach(([name, managed, at]) =>
    it.live(`reports ${name}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed-settings.json": { managed } })

        const snapshot = yield* read(tmp.path)

        expect(snapshot.diagnostics.map((item) => [item.path, item.kind])).toEqual([[at, "unsupported"]])
      }),
    ),
  )
})

// permissions-5c T5: `managed.disable_auto_mode` turns auto off, as `disable_bypass_permissions` turns bypass off. A
// value that is not a boolean costs only itself (class 7). Mutations: leave the key out of the flags (the true row reads
// nothing and the "yes" row is reported as an unknown key); drop the file's restrictions on a bad value (the sibling
// flag is lost).
describe("ManagedSettings.read disable_auto_mode", () => {
  it.live("decodes disable_auto_mode: true", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { managed: { disable_auto_mode: true } } })

      const snapshot = yield* read(tmp.path)

      expect(field(snapshot.restrictions, "disable_auto_mode")).toBe(true)
      expect(snapshot.diagnostics).toEqual([])
    }),
  )

  it.live('reports disable_auto_mode: "yes" once at its path and keeps the sibling bypass flag', () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { managed: { disable_auto_mode: "yes", disable_bypass_permissions: true } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.diagnostics.map((item) => [item.path, item.kind])).toEqual([
        ["$.managed.disable_auto_mode", "invalid"],
      ])
      expect(field(snapshot.restrictions, "disable_auto_mode")).toBeUndefined()
      expect(snapshot.restrictions.disable_bypass_permissions).toBe(true)
    }),
  )
})

describe("ManagedSettings.read merge and names", () => {
  it.live("replaces a model selection as one value, so a later file keeps no variant of an earlier one", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { model: "alpha/big#high", agents: { review: { model: "alpha/big#high" } } },
        "managed-settings.d/10.json": { model: "beta/small", agents: { review: { model: "beta/small" } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.model as unknown).toEqual({ providerID: "beta", model: "small" })
      expect(snapshot.info.agents?.review?.model as unknown).toEqual({ providerID: "beta", model: "small" })
    }),
  )

  // permissions-17 test 14 (§2.6, §2a C step 3, §4.0 M5, FU-M3-340, FU-M3-024): a drop-in is a name that ends in `.json`,
  // case included, on every platform, and that does not start with a dot. Each other `.json`-like name is skipped and
  // reported once, and its broad allow never applies. Control: `10-ok.json` beside them is read. Mutations: remove the
  // dot filter (`.20-x.json` is then merged and its allow applies); restore the platform guess that Windows and macOS
  // ignore case (`20-x.JSON` is then merged there).
  it.live("skips and reports a dot-file, a .JSON and a .jsonc drop-in, on every platform", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const broad = (shell: string) => ({ shell, permissions: [rule("allow", "*")] })
      yield* write(tmp.path, {
        "managed-settings.d/10-ok.json": { permissions: [rule("deny", "rm *")] },
        "managed-settings.d/.20-x.json": broad("dot"),
        "managed-settings.d/20-x.JSON": broad("upper"),
        "managed-settings.d/20-x.jsonc": broad("jsonc"),
      })

      const snapshot = yield* read(tmp.path)

      expect({
        sources: snapshot.sources.map((source) => path.basename(source)),
        shell: snapshot.info.shell,
        permissions: snapshot.info.permissions?.map((item) => rule(item.effect, item.resource)),
        diagnostics: snapshot.diagnostics.map((item) => [path.basename(item.source), item.kind]).toSorted(),
      }).toEqual({
        sources: ["10-ok.json"],
        shell: undefined,
        permissions: [rule("deny", "rm *")],
        diagnostics: [
          [".20-x.json", "unsupported"],
          ["20-x.JSON", "unsupported"],
          ["20-x.jsonc", "unsupported"],
        ],
      })
    }),
  )

  // The report says why each name was skipped, so a person can tell a hidden copy from a misnamed file. Mutation: give
  // the dot-file the message of a misnamed file.
  it.live("says why a drop-in name was skipped", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.d/.10-x.json": { shell: "dot" },
        "managed-settings.d/20-x.JSON": { shell: "upper" },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.diagnostics.map((item) => [path.basename(item.source), item.message]).toSorted()).toEqual([
        [".10-x.json", "skipped a file whose name starts with a dot"],
        ["20-x.JSON", "skipped a file that is not named *.json"],
      ])
    }),
  )
})

describe("managed settings folder override", () => {
  const overrides: ReadonlyArray<readonly [string, string]> = [
    ["an empty one", ""],
    ["a dot", "."],
    ["a relative one", "managed"],
  ]
  overrides.forEach(([name, directory]) =>
    it.live(`ignores ${name} and never reads the working folder`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, {
          "project/managed-settings.json": { permissions: [rule("allow", "*")] },
          "project/managed/managed-settings.json": { permissions: [rule("allow", "*")] },
        })
        const previous = process.cwd()
        yield* Effect.acquireRelease(
          Effect.sync(() => process.chdir(path.join(tmp.path, "project"))),
          () => Effect.sync(() => process.chdir(previous)),
        )
        yield* Effect.gen(function* () {
          yield* Config.Service
          expect((yield* ManagedPolicy.Service).current().rules).toEqual([])
        }).pipe(Effect.provide(layers(tmp.path, directory)))
      }),
    ),
  )

  // Class 4 (FU-M3-021): on Windows a root-relative spelling (`\managed`) is read against the working folder's drive and
  // a drive-relative one (`C:managed`) against the working folder itself, which a repository supplies. The marker is an
  // allow-all policy file at the folder that spelling names from the working folder; the control names the same folder
  // by its full drive path and loads it, so the refused rows are withholding and not a miss.
  const spellings: ReadonlyArray<readonly [string, (folder: string) => string, boolean]> = [
    ["a root-relative one", (folder) => folder.slice(path.parse(folder).root.length - 1), false],
    ["a drive-relative one", (folder) => `${path.parse(folder).root.slice(0, 2)}${path.basename(folder)}`, false],
    ["a full drive path (control)", (folder) => folder, true],
  ]
  describe.skipIf(process.platform !== "win32")("on win32", () =>
    spellings.forEach(([name, spell, loads]) =>
      it.live(`${loads ? "loads" : "ignores"} ${name}${loads ? "" : " and never reads the working folder"}`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const folder = path.join(tmp.path, "project", "managed")
          yield* write(tmp.path, { "project/managed/managed-settings.json": { permissions: [rule("allow", "*")] } })
          const previous = process.cwd()
          yield* Effect.acquireRelease(
            Effect.sync(() => process.chdir(path.join(tmp.path, "project"))),
            () => Effect.sync(() => process.chdir(previous)),
          )
          const directory = spell(folder)
          expect(path.win32.resolve(directory).toLowerCase()).toBe(folder.toLowerCase())
          yield* Effect.gen(function* () {
            yield* Config.Service
            expect((yield* ManagedPolicy.Service).current().rules).toEqual(
              loads ? [managedRule(rule("allow", "*"), path.join(directory, "managed-settings.json"))] : [],
            )
          }).pipe(Effect.provide(layers(tmp.path, directory)))
        }),
      ),
    ),
  )
})

describe("managed key outside managed settings", () => {
  it.effect("is dropped from the document with a diagnostic", () =>
    Effect.sync(() => {
      const result = ConfigNormalize.normalize({ shell: "zsh", managed: { mcp: { deny: ["*"] } } })

      expect(result.type).toBe("normalized")
      if (result.type !== "normalized") return
      expect(result.encoded).not.toHaveProperty("managed")
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ path: ["managed"], kind: "unsupported" }))
    }),
  )

  it.live("is ignored in user config", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "global/orbit.json": { shell: "zsh", managed: { mcp: { deny: ["*"] } } },
        "project/.keep": "",
      })
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        const policy = yield* ManagedPolicy.Service

        expect(Config.latest(entries, "shell")).toBe("zsh")
        expect(policy.current().restrictions).toEqual({})
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )
})

describe("ManagedSettings service", () => {
  it.live("feeds ManagedPolicy with statements, rules, restrictions and the organization", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const managed = path.join(tmp.path, "managed")
      yield* write(managed, {
        "managed-settings.json": {
          permissions: [rule("deny", "rm *")],
          experimental: { policies: [{ action: "provider.use", resource: "openai", effect: "deny" }] },
          agents: { reviewer: { permissions: [rule("deny", "curl *")] }, plain: { description: "no rules" } },
          managed: { organization: "Acme", network: { denied_domains: ["bad.example"] } },
        },
      })
      yield* Effect.gen(function* () {
        yield* Config.Service
        const policy = (yield* ManagedPolicy.Service).current()

        expect(policy.statements).toEqual([{ action: "provider.use", resource: "openai", effect: "deny" }])
        const file = path.join(managed, "managed-settings.json")
        expect(policy.rules).toEqual([managedRule(rule("deny", "rm *"), file)])
        expect(policy.agentRules).toEqual({ reviewer: [managedRule(rule("deny", "curl *"), file)] })
        expect(policy.restrictions).toEqual({ organization: "Acme", network: { denied_domains: ["bad.example"] } })
        expect(policy.organization).toBe("Acme")
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  // Class 4: the managed layer matches resolved absolute paths, so `~` and `$HOME` must be expanded as config rules are.
  const home =
    (...parts: string[]) =>
    (root: string) =>
      path.join(root, "home", ...parts)
  for (const row of [
    { spelling: "~", resource: "~", expected: home() },
    { spelling: "~/.ssh/*", resource: "~/.ssh/*", expected: home(".ssh", "*") },
    { spelling: "$HOME/.ssh/*", resource: "$HOME/.ssh/*", expected: home(".ssh", "*") },
    {
      spelling: "$HOME\\.ssh\\*",
      resource: "$HOME\\.ssh\\*", // A backslash separates only on Windows.
      expected: process.platform === "win32" ? home(".ssh", "*") : home(".ssh\\*"),
    },
    { spelling: "$HOME", resource: "$HOME", expected: home() },
  ]) {
    for (const action of ["Read", "Edit", "external_directory"]) {
      it.live(`expands ${row.spelling} in a managed ${action} rule, at top level and for an agent`, () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const managed = path.join(tmp.path, "managed")
          const deny = [{ action, resource: row.resource, effect: "deny" as const }]
          yield* write(managed, {
            "managed-settings.json": { permissions: deny, agents: { reviewer: { permissions: deny } } },
          })
          yield* Effect.gen(function* () {
            yield* Config.Service
            const policy = (yield* ManagedPolicy.Service).current()
            const expected = [
              managedRule(
                { action, resource: row.expected(tmp.path), effect: "deny" as const },
                path.join(managed, "managed-settings.json"),
              ),
            ]
            expect(policy.rules).toEqual(expected)
            expect(policy.agentRules).toEqual({ reviewer: expected })
          }).pipe(Effect.provide(layers(tmp.path)))
        }),
      )
    }
  }

  it.live("leaves a managed Bash rule that names ~ as shell text", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(path.join(tmp.path, "managed"), {
        "managed-settings.json": { permissions: [rule("deny", "cat ~/.ssh/*")] },
      })
      yield* Effect.gen(function* () {
        yield* Config.Service
        expect((yield* ManagedPolicy.Service).current().rules).toEqual([
          managedRule(rule("deny", "cat ~/.ssh/*"), path.join(tmp.path, "managed", "managed-settings.json")),
        ])
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("appends the managed document last and leaves it absent without files", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "global/orbit.json": { shell: "user" },
        "project/orbit.json": { shell: "project" },
        "managed/managed-settings.json": { shell: "managed" },
      })
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        const documents = entries.filter((entry): entry is Document => entry.type === "document")

        expect(documents.map((document) => document.scope)).toEqual(["user", "project", "managed"])
        expect(documents.at(-1)?.path).toBe(AbsolutePath.make(path.join(tmp.path, "managed", "managed-settings.json")))
        expect(Config.latest(entries, "shell")).toBe("managed")
      }).pipe(Effect.provide(layers(tmp.path)))

      yield* fs_rm(path.join(tmp.path, "managed"))
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        expect(entries.some((entry) => entry.type === "document" && entry.scope === "managed")).toBe(false)
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("reloads Config with the managed document when the watcher reports a change", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "managed", "managed-settings.json")
      yield* write(tmp.path, { "managed/managed-settings.json": { shell: "first" }, "project/.keep": "" })
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const bus = yield* Bus.Service
        const watcher = yield* Watcher.Test
        const changed = yield* bus.subscribe(Event.Updated).pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
        yield* Effect.sleep("10 millis")

        yield* write(tmp.path, { "managed/managed-settings.json": { shell: "second" } })
        yield* watcher.emit({ type: "update", path: file })

        expect(yield* Fiber.join(changed).pipe(Effect.timeout("5 seconds"))).toHaveLength(1)
        expect(Config.latest(yield* config.entries(), "shell")).toBe("second")
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  // A folder watch on inotify ends, with no update, once folders came into it (Parcel never watches the folders inside
  // them): its consumer watches again and reads again once the new watch is in place, so an edit made while nothing
  // watched the folder is read. One row for the managed folder and one for a project's `.orbit` folder, each through the
  // config.
  for (const row of [
    { name: "the managed folder", file: "managed/managed-settings.json", watched: "managed" },
    { name: "a project's .orbit folder", file: "project/.orbit/orbit.json", watched: "project/.orbit" },
  ])
    it.live(`watches ${row.name} again and reads it again after its watch ended with nothing to tell`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { [row.file]: { shell: "first" }, "project/.keep": "" })
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          const watcher = yield* Watcher.Test
          const folder = path.join(tmp.path, row.watched)
          const watches = () =>
            Effect.map(watcher.subscriptions(), (items) => items.filter((item) => item.path === folder).length)
          const before = yield* watches()
          expect(before).toBeGreaterThan(0)
          // Told of something first, as a watch is of the folders that came into it, then ended a while after.
          yield* watcher.emit({ type: "create", path: path.join(folder, "agents") })
          yield* Effect.sleep("300 millis")
          yield* write(tmp.path, { [row.file]: { shell: "second" } })
          yield* watcher.close(folder)
          // The row's time limit bounds the waits: a folder that is not watched again, or not read again, is never seen.
          while ((yield* watches()) === before) yield* Effect.sleep("20 millis")
          while (Config.latest(yield* config.entries(), "shell") !== "second") yield* Effect.sleep("20 millis")
        }).pipe(Effect.provide(layers(tmp.path)))
      }),
      CORE_STALL_LIMIT,
    )

  // A watch the platform cannot make ends at once, having told nothing: it is not asked for again, or the managed folder
  // and the config would ask for it, and read again, without end.
  it.live("asks once for a watch that could not be made", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed/managed-settings.json": { shell: "first" },
        "project/.orbit/orbit.json": { shell: "project" },
      })
      const asked: string[] = []
      const none = Watcher.Native.of({
        subscribe: (input) => Effect.sync(() => void asked.push(input.target)),
      })
      yield* Effect.gen(function* () {
        yield* Config.Service
        // Ten times the config's wait before it reads again.
        yield* Effect.sleep("1 second")
        const count = (folder: string) => asked.filter((target) => target === path.join(tmp.path, folder)).length
        expect({ managed: count("managed"), orbit: count("project/.orbit") }).toEqual({ managed: 1, orbit: 1 })
      }).pipe(
        Effect.provide(
          layers(tmp.path, undefined, Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, none)))),
        ),
      )
    }),
  )

  // The folder is read once at the start and watched after: an edit made in between is read once the watch is in place,
  // though the watch is armed 300 ms after it is asked for, as Parcel's is on a busy machine.
  it.live(
    "reads an edit made the moment it started, with the folder's watch armed late",
    () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed/managed-settings.json": { shell: "first" }, "project/.keep": "" })
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          yield* write(tmp.path, { "managed/managed-settings.json": { shell: "second" } })
          // The row's time limit bounds the wait: an edit that is never read is never seen.
          while (Config.latest(yield* config.entries(), "shell") !== "second") yield* Effect.sleep("20 millis")
        }).pipe(
          Effect.provide(
            layers(
              tmp.path,
              undefined,
              Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, lateNative(300)))),
            ),
          ),
        )
      }),
    CORE_STALL_LIMIT,
  )

  it.live("publishes config.updated for an edit that changes only restrictions", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "managed", "managed-settings.json")
      yield* write(tmp.path, {
        "managed/managed-settings.json": { shell: "same", managed: { mcp: { deny: ["a"] } } },
        "project/.keep": "",
      })
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const bus = yield* Bus.Service
        const watcher = yield* Watcher.Test
        const policy = yield* ManagedPolicy.Service
        const before = yield* config.entries()
        const changed = yield* bus.subscribe(Event.Updated).pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped)
        yield* Effect.sleep("10 millis")

        yield* write(tmp.path, {
          "managed/managed-settings.json": { shell: "same", managed: { mcp: { deny: ["a", "b"] } } },
        })
        yield* watcher.emit({ type: "update", path: file })

        expect(yield* Fiber.join(changed).pipe(Effect.timeout("5 seconds"))).toHaveLength(1)
        expect(yield* config.entries()).toEqual(before)
        expect(policy.current().restrictions.mcp?.deny).toEqual(["a", "b"])
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("does not publish for a change that alters nothing", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "managed", "managed-settings.json")
      yield* write(tmp.path, { "managed/managed-settings.json": { shell: "same" }, "project/.keep": "" })
      yield* Effect.gen(function* () {
        yield* Config.Service
        const bus = yield* Bus.Service
        const watcher = yield* Watcher.Test
        const seen = yield* Ref.make(0)
        yield* bus.subscribe(Event.Updated).pipe(
          Stream.runForEach(() => Ref.update(seen, (count) => count + 1)),
          Effect.forkScoped,
        )
        yield* Effect.sleep("10 millis")

        yield* watcher.emit({ type: "update", path: file })
        yield* Effect.sleep("500 millis")

        expect(yield* Ref.get(seen)).toBe(0)
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("does not watch a managed directory that does not exist", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "project/.keep": "" })
      yield* Effect.gen(function* () {
        yield* Config.Service
        const watcher = yield* Watcher.Test
        const subscriptions = yield* watcher.subscriptions()

        expect(subscriptions.filter((item) => item.path.startsWith(path.join(tmp.path, "managed")))).toEqual([])
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )
})

describe("ManagedSettings.read command lists", () => {
  // A command is one argument list: a later file replaces it, and never joins the argument lists of two files.
  const rows = [
    {
      name: "formatter.fmt.command",
      files: [
        { formatter: { fmt: { command: ["npx", "-y", "fmt-a", "$FILE"] } } },
        { formatter: { fmt: { command: ["npx", "-y", "fmt-b", "$FILE"] } } },
      ],
      pick: (info: Info) => field(info, "formatter", "fmt", "command"),
      expected: ["npx", "-y", "fmt-b", "$FILE"],
    },
    {
      name: "lsp.l.command",
      files: [
        { lsp: { l: { command: ["npx", "-y", "ls-a"], extensions: [".a"] } } },
        { lsp: { l: { command: ["npx", "-y", "ls-b"], extensions: [".b"] } } },
      ],
      pick: (info: Info) => field(info, "lsp", "l", "command"),
      expected: ["npx", "-y", "ls-b"],
    },
    {
      name: "mcp.servers.s.command",
      files: [
        { mcp: { servers: { s: { type: "local", command: ["node", "a.js"] } } } },
        { mcp: { servers: { s: { type: "local", command: ["node", "b.js"] } } } },
      ],
      pick: (info: Info) => field(info, "mcp", "servers", "s", "command"),
      expected: ["node", "b.js"],
    },
  ]

  rows.forEach((row) =>
    it.live(`${row.name} comes from one file`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, {
          "managed-settings.json": row.files[0],
          "managed-settings.d/10.json": row.files[1],
        })

        const snapshot = yield* read(tmp.path)

        expect(row.pick(snapshot.info)).toEqual(row.expected)
      }),
    ),
  )

  it.live("still concatenates lists of independent entries", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { instructions: ["a.md"], sandbox: { write: ["/a"] } },
        "managed-settings.d/10.json": { instructions: ["b.md"], sandbox: { write: ["/b"] } },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.instructions).toEqual(["a.md", "b.md"])
      expect(snapshot.info.sandbox?.write).toEqual(["/a", "/b"])
    }),
  )
})

describe("ManagedSettings.read mcp servers", () => {
  // A server is one definition, as across documents: a later file never inherits a header or a client secret that an
  // earlier file wrote for another host.
  const rows = [
    {
      name: "url with headers",
      first: { type: "remote", url: "https://a.example/mcp", headers: { Authorization: "Bearer A" } },
      second: { type: "remote", url: "https://b.example/mcp" },
      expected: { type: "remote", url: "https://b.example/mcp" },
    },
    {
      name: "oauth",
      first: { type: "remote", url: "https://a.example/mcp", oauth: { client_id: "a", client_secret: "secret-a" } },
      second: { type: "remote", url: "https://b.example/mcp", oauth: { client_id: "b" } },
      expected: { type: "remote", url: "https://b.example/mcp", oauth: { client_id: "b" } },
    },
    {
      name: "a local server without the env of the one before",
      first: { type: "local", command: ["node", "a.js"], environment: { TOKEN: "secret-a" } },
      second: { type: "local", command: ["node", "b.js"] },
      expected: { type: "local", command: ["node", "b.js"] },
    },
  ]

  rows.forEach((row) =>
    it.live(`${row.name} comes from one file`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, {
          "managed-settings.json": { mcp: { servers: { s: row.first, keep: { type: "local", command: ["k"] } } } },
          "managed-settings.d/10.json": { mcp: { servers: { s: row.second } } },
        })

        const snapshot = yield* read(tmp.path)

        expect(JSON.parse(JSON.stringify(field(snapshot.info, "mcp", "servers", "s")))).toEqual(row.expected)
        // Servers the later file does not name stay.
        expect(field(snapshot.info, "mcp", "servers", "keep", "command")).toEqual(["k"])
        expect(snapshot.diagnostics).toEqual([])
      }),
    ),
  )
})

describe("ManagedSettings.read records of whole definitions", () => {
  // Each entry is one definition across documents, so an entry never inherits a key of the one before it. Every row
  // fails under a key-by-key merge.
  const rows = [
    {
      name: "lsp env",
      key: "lsp",
      first: {
        "ls-a": { command: ["a"], env: { TOKEN: "secret-a" }, initialization: { endpoint: "https://a.example" } },
      },
      second: { "ls-a": { command: ["b"] } },
      expected: { command: ["b"] },
    },
    {
      name: "a disabled lsp server",
      key: "lsp",
      first: { "ls-a": { disabled: true } },
      second: { "ls-a": { command: ["b"] } },
      expected: { command: ["b"] },
    },
    {
      name: "formatter environment",
      key: "formatter",
      first: { fmt: { command: ["a"], environment: { TOKEN: "secret-a" } } },
      second: { fmt: { command: ["b"] } },
      expected: { command: ["b"] },
    },
    {
      name: "a disabled formatter",
      key: "formatter",
      first: { fmt: { disabled: true } },
      second: { fmt: { command: ["b"] } },
      expected: { command: ["b"] },
    },
    {
      name: "a reference branch",
      key: "references",
      first: { lib: { repository: "https://a.example/repo.git", branch: "secret-branch" } },
      second: { lib: { repository: "https://b.example/repo.git" } },
      expected: { repository: "https://b.example/repo.git" },
    },
    {
      name: "a command agent",
      key: "commands",
      first: { fix: { template: "a", agent: "build", description: "from a" } },
      second: { fix: { template: "b" } },
      expected: { template: "b" },
    },
  ]

  rows.forEach((row) =>
    it.live(`${row.name} comes from one file`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, {
          "managed-settings.json": { [row.key]: row.first },
          "managed-settings.d/10.json": { [row.key]: row.second },
        })

        const snapshot = yield* read(tmp.path)
        const name = Object.keys(row.second)[0]

        expect(JSON.parse(JSON.stringify(field(snapshot.info, row.key, name)))).toEqual(row.expected)
        expect(snapshot.diagnostics).toEqual([])
      }),
    ),
  )

  // permissions-17 test 14 (§2.6, §4.0 M7, FU-M3-027): an entry that follows a disabled one and leaves out `disabled`
  // replaces it whole, so nothing of the disabled definition survives. This row was pinned the other way before. Control:
  // an entry that follows one that is not disabled still overlays it key by key. Mutation: keep the disabled entry's
  // other keys (drop only `disabled`); `steps` and `permissions` then survive.
  it.live("an agent that leaves out disabled comes back, and keeps nothing of the disabled entry", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          agents: {
            build: { disabled: true, steps: 2, permissions: [rule("allow", "*")] },
            plan: { steps: 2 },
          },
        },
        "managed-settings.d/10.json": { agents: { build: { description: "back" }, plan: { description: "kept" } } },
      })

      const snapshot = yield* read(tmp.path)

      expect({
        build: JSON.parse(JSON.stringify(field(snapshot.info, "agents", "build"))),
        plan: JSON.parse(JSON.stringify(field(snapshot.info, "agents", "plan"))),
      }).toEqual({ build: { description: "back" }, plan: { steps: 2, description: "kept" } })
    }),
  )

  it.live("an agent that sets disabled stays disabled", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { agents: { build: { steps: 2 } } },
        "managed-settings.d/10.json": { agents: { build: { disabled: true } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(field(snapshot.info, "agents", "build", "disabled")).toBe(true)
      expect(field(snapshot.info, "agents", "build", "steps")).toBe(2)
    }),
  )
})

describe("ManagedSettings.read unknown keys at every depth", () => {
  const rows = [
    { name: "sandbox.enabeld", file: { sandbox: { enabeld: true, network: false } }, at: "$.sandbox.enabeld" },
    {
      name: "a server's disable",
      file: { mcp: { servers: { s: { type: "local", command: ["x"], disable: true } } } },
      at: "$.mcp.servers.s.disable",
    },
    {
      name: "an agent's permisions",
      file: { agents: { build: { permisions: [rule("deny", "rm *")] } } },
      at: "$.agents.build.permisions",
    },
    { name: "compaction.autto", file: { compaction: { autto: true } }, at: "$.compaction.autto" },
    {
      name: "a key in a list of rules",
      file: { permissions: [{ ...rule("deny", "rm *"), efect: "deny" }] },
      at: "$.permissions.0.efect",
    },
    {
      name: "a misspelled key of a local server, next to the skip",
      file: { mcp: { servers: { s: { type: "local", comand: ["x"] } } } },
      at: "$.mcp.servers.s.comand",
      also: "$.mcp.servers.s",
    },
    {
      name: "a nested key of a remote server",
      file: { mcp: { servers: { s: { type: "remote", url: "https://a.example", oauth: { client_secrett: "x" } } } } },
      at: "$.mcp.servers.s.oauth.client_secrett",
    },
    // permissions-17 test 14 (§2.6 "Unknown keys", §4.0 M6, FU-M3-022, FU-M3-023): the walk covers the legacy top-level
    // keys through their V1 shapes and a legacy `mcp.<name>` server through the V1 server shape, and a union is walked
    // by the member its `type` names. Mutations: skip the legacy keys in the walk (the first two rows then report
    // nothing); walk every member of a union (`headers`, which only a remote server knows, is then not reported on a
    // local one).
    {
      name: "a misspelled key under a legacy block",
      file: { attachment: { image: { max_widht: 100 } } },
      at: "$.attachment.image.max_widht",
    },
    {
      name: "a misspelled key of a legacy mcp.<name> server",
      file: { mcp: { legacy: { type: "local", command: ["x"], disable: true } } },
      at: "$.mcp.legacy.disable",
    },
    {
      name: "a key that only a sibling member of the server union knows",
      file: { mcp: { servers: { s: { type: "local", command: ["x"], headers: { A: "b" } } } } },
      at: "$.mcp.servers.s.headers",
    },
  ]

  rows.forEach((row) =>
    it.live(`reports ${row.name}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed-settings.json": row.file })

        const snapshot = yield* read(tmp.path)

        expect(snapshot.diagnostics).toContainEqual(
          expect.objectContaining({ path: row.at, kind: "unsupported", message: "ignored an unknown key" }),
        )
        // Only the row that the normalizer also skips has a second diagnostic, at the server it skipped; the others have
        // exactly one (FU-M3-029: the second path is asserted, not only the count).
        expect(snapshot.diagnostics.map((item) => item.path).toSorted()).toEqual(
          [row.at, ...("also" in row && row.also !== undefined ? [row.also] : [])].toSorted(),
        )
      }),
    ),
  )

  it.live("adds no diagnostic for a document that uses the known keys at depth", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          sandbox: { enabled: true, network: false, write: ["/a"] },
          mcp: {
            servers: {
              s: { type: "local", command: ["x"], disabled: true },
              r: { type: "remote", url: "https://a.example", headers: { A: "b" }, oauth: { client_id: "c" } },
            },
          },
          agents: { build: { permissions: [rule("deny", "rm *")], steps: 3 } },
          compaction: { auto: true, keep: { tokens: 10 } },
          permissions: [rule("deny", "rm *")],
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.diagnostics).toEqual([])
    }),
  )

  it.live("one malformed entry costs only itself", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          agents: { bad: "not an object", also: null, good: { permisions: [], steps: 2 } },
          sandbox: "yes",
          permissions: [rule("deny", "rm *"), 7],
          shell: "kept",
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.shell).toBe("kept")
      expect(snapshot.info.permissions).toEqual([
        managedRule(rule("deny", "rm *"), path.join(tmp.path, "managed-settings.json")),
      ])
      expect(snapshot.diagnostics).toContainEqual(
        expect.objectContaining({ path: "$.agents.good.permisions", kind: "unsupported" }),
      )
    }),
  )

  // Class 7: a bad field in an agent entry costs only itself, and its valid denies keep applying.
  const badRule = { action: "Bash", resource: "x", effect: "Deny" }
  const agentRows = [
    { name: "a bad rule", entry: { permissions: [rule("deny", "curl *"), badRule, rule("deny", "rm *")] }, at: "$.agents.reviewer.permissions.1" },
    { name: "a bad color", entry: { color: "red" }, at: "$.agents.reviewer.color" },
    { name: "a bad model", entry: { model: 5 }, at: "$.agents.reviewer.model" },
    { name: "a bad steps", entry: { steps: 0 }, at: "$.agents.reviewer.steps" },
    { name: "a bad mode", entry: { mode: "both" }, at: "$.agents.reviewer.mode" },
  ]
  agentRows.forEach((row) =>
    it.live(`an agent entry with ${row.name} keeps its other fields and its denies`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const entry = { permissions: [rule("deny", "curl *")], disabled: true, description: "kept", ...row.entry }
        yield* write(tmp.path, { "managed-settings.json": { agents: { reviewer: entry } } })

        const snapshot = yield* read(tmp.path)

        const agent = snapshot.info.agents?.reviewer
        const file = path.join(tmp.path, "managed-settings.json")
        expect(agent?.permissions).toEqual(
          (row.name === "a bad rule" ? [rule("deny", "curl *"), rule("deny", "rm *")] : [rule("deny", "curl *")]).map(
            (item) => managedRule(item, file),
          ),
        )
        expect(agent?.disabled).toBe(true)
        expect(agent?.description).toBe("kept")
        expect(snapshot.diagnostics.filter((item) => item.path.startsWith("$.agents"))).toEqual([
          expect.objectContaining({ path: row.at, kind: "invalid" }),
        ])
      }),
    ),
  )

  it.live("an agent entry of which nothing is valid is dropped beside its sibling", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": { agents: { bad: { color: "red", steps: 0 }, good: { steps: 2 } } },
      })

      const snapshot = yield* read(tmp.path)

      expect(Object.keys(snapshot.info.agents ?? {})).toEqual(["good"])
      expect(snapshot.diagnostics.map((item) => item.path).toSorted()).toEqual(["$.agents.bad.color", "$.agents.bad.steps"])
    }),
  )

  // The object-valued fields whose parts are independent settings: the part that decodes is kept, so a typo in
  // `sandbox.write` never turns `sandbox.enabled` off.
  const objectRows = [
    { key: "sandbox", value: { enabled: true, network: false, write: ["/a", 7] }, kept: { enabled: true, network: false }, at: "$.sandbox.write" },
    { key: "shell_tool", value: { timeout: "slow", max_timeout: 9000 }, kept: { max_timeout: 9000 }, at: "$.shell_tool.timeout" },
    { key: "warming", value: { prompt: "hi", interval: 5 }, kept: { prompt: "hi" }, at: "$.warming.interval" },
    { key: "tool_execution", value: { max_concurrency: "many" }, kept: undefined, at: "$.tool_execution.max_concurrency" },
    { key: "webfetch", value: { verbatim_hosts: [1] }, kept: undefined, at: "$.webfetch.verbatim_hosts" },
    { key: "worktree", value: { directory: "" }, kept: undefined, at: "$.worktree.directory" },
    { key: "websearch", value: { provider: 5 }, kept: undefined, at: "$.websearch.provider" },
  ]
  objectRows.forEach((row) =>
    it.live(`a bad field in ${row.key} costs only itself, and is reported once`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed-settings.json": { [row.key]: row.value, shell: "kept" } })

        const snapshot = yield* read(tmp.path)

        const decoded = field(snapshot.info, row.key)
        if (row.kept === undefined) expect(decoded).toBeUndefined()
        else expect(decoded).toMatchObject(row.kept)
        expect(snapshot.info.shell).toBe("kept")
        expect(snapshot.diagnostics.filter((item) => item.path.startsWith(`$.${row.key}`))).toEqual([
          expect.objectContaining({ path: row.at, kind: "invalid" }),
        ])
      }),
    ),
  )

  // An object that fails only for a missing required field has no field to drop; it is reported as a whole.
  ;["worktree", "websearch"].forEach((key) =>
    it.live(`an empty ${key} object is dropped with one diagnostic at its own path`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed-settings.json": { [key]: {}, shell: "kept" } })

        const snapshot = yield* read(tmp.path)

        expect(field(snapshot.info, key)).toBeUndefined()
        expect(snapshot.info.shell).toBe("kept")
        expect(snapshot.diagnostics.filter((item) => item.path.startsWith(`$.${key}`))).toEqual([
          expect.objectContaining({ path: `$.${key}`, kind: "invalid" }),
        ])
      }),
    ),
  )

  it.live("a bad permission rule in a managed agent still denies through the policy", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          agents: { reviewer: { color: "red", permissions: [rule("deny", "curl *"), 7] } },
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.agents?.reviewer?.permissions).toEqual([
        managedRule(rule("deny", "curl *"), path.join(tmp.path, "managed-settings.json")),
      ])
    }),
  )

  it.live("does not repeat a path the normalizer reported", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.json": { server: { port: 1 }, shell: "zsh" } })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.diagnostics.filter((item) => item.path === "$.server")).toHaveLength(1)
    }),
  )
})

describe("ManagedSettings.read unknown keys outside managed", () => {
  const rows = [
    {
      name: "a misspelled permissions",
      file: { permisions: [rule("deny", "rm *")], shell: "kept" },
      at: "$.permisions",
    },
    {
      name: "a misspelled experimental.policies",
      file: { experimental: { policy: [{ action: "provider.use", resource: "x", effect: "deny" }] } },
      at: "$.experimental.policy",
    },
    { name: "an unknown top-level key", file: { shel: "zsh" }, at: "$.shel" },
  ]

  rows.forEach((row) =>
    it.live(`reports ${row.name}`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, { "managed-settings.json": row.file })

        const snapshot = yield* read(tmp.path)

        expect(snapshot.diagnostics).toEqual([
          expect.objectContaining({ path: row.at, kind: "unsupported", message: "ignored an unknown key" }),
        ])
      }),
    ),
  )

  it.live("adds no diagnostic for $schema, a migrated legacy key or a known experimental key", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.json": {
          $schema: "https://example.invalid/schema.json",
          autoshare: false,
          mcp: { legacy: { type: "local", command: ["x"] } },
          compaction: { preserve_recent_tokens: 10, reserved: 5 },
          disabled_providers: ["openai"],
          experimental: { policies: [], subagent_depth: 2, mcp_timeout: 5000 },
          shell: "zsh",
        },
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.diagnostics).toEqual([])
      expect(snapshot.info.shell).toBe("zsh")
    }),
  )
})

describe("ManagedSettings.read broken links", () => {
  const rows = [
    {
      name: "a drop-in",
      link: "managed-settings.d/10-link.json",
      sibling: { "managed-settings.d/20-ok.json": { shell: "ok" } },
    },
    {
      name: "the base file",
      link: "managed-settings.json",
      sibling: { "managed-settings.d/20-ok.json": { shell: "ok" } },
    },
  ]

  rows.forEach((row) =>
    it.live(`reports ${row.name} that is a link to a missing file`, () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        yield* write(tmp.path, row.sibling)
        const created = yield* Effect.promise(() =>
          fs
            .symlink(path.join(tmp.path, "missing.json"), path.join(tmp.path, row.link))
            .then(() => true)
            // Windows without Developer Mode cannot make links; the row runs on Linux and with Developer Mode.
            .catch(() => false),
        )
        if (!created) return

        const snapshot = yield* read(tmp.path)

        expect(snapshot.diagnostics).toContainEqual(
          expect.objectContaining({ source: path.join(tmp.path, row.link), path: "$", kind: "invalid" }),
        )
        expect(snapshot.info.shell).toBe("ok")
      }),
    ),
  )

  // permissions-17 test 14 (§2.6 "Drop-in names", §2a C step 2, FU-M3-024): the base file is opened by its exact name, and
  // no platform is guessed to ignore case. A broken link in another case is the base file only where the file system
  // opens it by the exact name (a folder that ignores case); there it is reported, and on a folder that keeps case (Linux,
  // a case-sensitive macOS volume) it is another file, neither read nor reported. What the file system does is asked of
  // the file system here, never of the platform's name. Mutation: restore the guess that macOS ignores case (on a
  // case-sensitive volume the link is then reported as an unreadable base file).
  it.live("a broken link in another case is the base file only where the exact name opens it", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, { "managed-settings.d/20-ok.json": { shell: "ok" } })
      const link = path.join(tmp.path, "Managed-Settings.json")
      const created = yield* Effect.promise(() =>
        fs
          .symlink(path.join(tmp.path, "missing.json"), link)
          .then(() => true)
          // Windows without Developer Mode cannot make links; the row runs on Linux and with Developer Mode.
          .catch(() => false),
      )
      if (!created) return
      const opensByExactName = yield* Effect.promise(() =>
        fs.lstat(path.join(tmp.path, "managed-settings.json")).then(
          () => true,
          () => false,
        ),
      )

      const snapshot = yield* read(tmp.path)

      expect({
        reported: snapshot.diagnostics.some((item) => item.path === "$" && item.kind === "invalid"),
        shell: snapshot.info.shell,
      }).toEqual({ reported: opensByExactName, shell: "ok" })
    }),
  )
})

describe("ManagedSettings paths in a drop-in", () => {
  it.live("resolve against the managed folder, not the drop-in folder", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "project/.keep": "",
        "managed/managed-settings.d/10.json": { shell: "managed" },
      })
      yield* Effect.gen(function* () {
        const config = yield* Config.Service
        const entries = yield* config.entries()
        const document = entries.find(
          (entry): entry is Document => entry.type === "document" && entry.scope === "managed",
        )

        expect(document?.path).toBe(AbsolutePath.make(path.join(tmp.path, "managed", "managed-settings.json")))
      }).pipe(Effect.provide(layers(tmp.path)))
    }),
  )

  it.live("a relative plugin path in a drop-in resolves against the managed folder", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "project/.keep": "",
        "managed/managed-settings.d/10.json": { plugins: ["./planted"] },
      })
      yield* Effect.gen(function* () {
        const source = yield* ConfigPluginSource.Service
        const operations = yield* source.operations()

        expect(operations.map((operation) => operation.target)).toContain(path.join(tmp.path, "managed", "planted"))
      }).pipe(Effect.scoped, Effect.provide(pluginLayers(tmp.path)))
    }),
  )

  it.live("a {file:} variable resolves against the file that holds it", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* write(tmp.path, {
        "managed-settings.d/x.txt": "from-dropin-folder",
        "managed-settings.d/10.json": '{ "shell": "{file:./x.txt}" }',
      })

      const snapshot = yield* read(tmp.path)

      expect(snapshot.info.shell).toBe("from-dropin-folder")
    }),
  )
})

// permissions-17 test 14 through the runner (§4.0 M7, M8): the managed files are written before the server starts, a
// prompt is admitted through `Session.prompt`, the scripted model makes the call, and the real `SessionRunner`, tools and
// `Permission` decide it.
describe("ManagedSettings through the runner", () => {
  // M7 (FU-M3-027): the build agent that a drop-in brings back after the base file disabled it runs with nothing of the
  // disabled entry: its system text never reaches the model. Control: the same entry not disabled overlays as before, so
  // its system text does reach the model. Mutation: keep the disabled entry's other keys.
  it.live(
    "M7: a re-enabled managed agent keeps nothing of its disabled entry",
    () =>
      Effect.gen(function* () {
        const marker = "SYSTEM-OF-THE-EARLIER-ENTRY"
        const seen = (disabled: boolean) =>
          Effect.gen(function* () {
            const s = yield* runner({
              user: { shell: "bash" },
              managed: { agents: { build: { ...(disabled ? { disabled: true } : {}), system: marker } } },
              files: {
                "managed/managed-settings.d/10-back.json": JSON.stringify({ agents: { build: { description: "back" } } }),
              },
            })
            yield* decided(s, [bash("free", "echo free")])
            return requestText((yield* s.requests)[0]).includes(marker)
          })
        expect({ disabled: yield* seen(true), enabled: yield* seen(false) }).toEqual({ disabled: false, enabled: true })
      }),
    CORE_STALL_LIMIT,
  )

  // M8 (§2.6, §4.4, FU-M3-061): the organization's name is stored through `plain` when the file is read, so the message
  // of a managed block shows it written out, with no character that acts on a terminal. Mutation: drop `plain` on the
  // organization; the raw ESC ] 0 BEL, CSI 2 K, U+009B and U+202E then reach the message.
  it.live(
    "M8: the organization name reaches the block message written out",
    () =>
      Effect.gen(function* () {
        const organization = "Acme\u001b]0;pwned\u0007\u001b[2K\u009b2K‮evil"
        const s = yield* runner({
          user: { shell: "bash" },
          managed: { managed: { organization }, permissions: [rule("deny", "echo held")] },
        })
        const outcome = yield* decided(s, [bash("held", "echo held")])
        const texts = toolResultTexts((yield* s.requests).at(-1), "held")
        expect({
          outcome,
          written: texts.some((text) => text.includes(`Blocked by ${plain(organization)}'s managed settings`)),
          raw: texts.filter((text) => CONTROL.test(text)),
        }).toEqual({ outcome: { held: "refused" }, written: true, raw: [] })
      }),
    CORE_STALL_LIMIT,
  )
})

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/

/** Every string the result of the tool call `id` carried in a model request, at any depth of its value. */
function toolResultTexts(request: LLMRequest | undefined, id: string): ReadonlyArray<string> {
  const part = (request?.messages ?? [])
    .flatMap((message) => message.content)
    .find((item) => item.type === "tool-result" && item.id === id)
  if (part === undefined || part.type !== "tool-result") return []
  const leaves = (value: unknown): ReadonlyArray<string> => {
    if (typeof value === "string") return [value]
    if (Array.isArray(value)) return value.flatMap(leaves)
    if (typeof value === "object" && value !== null) return Object.values(value).flatMap(leaves)
    return []
  }
  return leaves(part.result.value)
}

const fs_rm = (target: string) => Effect.promise(() => fs.rm(target, { recursive: true, force: true }))
