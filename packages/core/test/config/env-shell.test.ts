import { expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Config } from "@orbit/core/config"
import { Environment } from "@orbit/core/environment/index"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { Shell } from "@orbit/core/shell"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { Document, Info } from "@orbit/schema/config"
import { WorkspaceID } from "@orbit/schema/workspace-id"
import { Global } from "@orbit/util/global"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { spellingEnv, withLookupVariable } from "../fixture/child-env"
import { hostEnvironmentLayer } from "../fixture/environment"
import { tempGlobalLayer } from "../fixture/global"
import { location } from "../fixture/location"
import { withoutPwshSettings } from "../fixture/pwsh-quiet"
import { it } from "../lib/effect"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const settings = (env: Record<string, string>, scope: Document["scope"]) =>
  new Document({ type: "document", scope, info: new Info({ env }) })

// The node replacement exposes only Config.Service, so the entries live in a variable the test can reach.
let entries: Document[] = []
const configLayer = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () => Effect.sync(() => entries),
    rejected: () => Effect.succeed([]),
    compatEnabled: () => Effect.succeed(Config.defaultCompat.enabled),
    compat: () => Effect.succeed(Config.defaultCompat),
    changes: () => Stream.never,
    notify: () => Effect.void,
  }),
)

const harness = (workspaceID?: WorkspaceID) =>
  AppNodeBuilder.build(LayerNode.group([Shell.node, PluginHooks.node]), [
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(
            Location.Ref.make({
              directory: AbsolutePath.make(process.cwd()),
              ...(workspaceID === undefined ? {} : { workspaceID }),
            }),
          ),
        ),
      ),
    ),
    Global.node.replace(tempGlobalLayer),
    Config.node.replace(configLayer),
    Environment.node.replace(hostEnvironmentLayer),
  ])

// Stops the command after the environment is decided, before anything starts.
const environmentIn = (program: string) =>
  Effect.gen(function* () {
    const shell = yield* Shell.Service
    let seen: Record<string, string | undefined> = {}
    yield* shell
      .create({ shell: program, command: "true", timeout: 0 }, (invocation) =>
        Effect.sync(() => {
          seen = invocation.env
        }).pipe(Effect.andThen(Effect.fail("stop"))),
      )
      .pipe(Effect.flip)
    return seen
  })
const environmentOf = environmentIn("sh")

it.live("starts a shell command with the settings' env over the process environment and under Orbit's variables", () =>
  Effect.gen(function* () {
    entries = [
      settings({ ZZ_ENV_A: "user", ZZ_ENV_B: "user", TERM: "dumb", ORBIT_TERMINAL: "0" }, "user"),
      settings({ ZZ_ENV_B: "managed" }, "managed"),
    ]

    const env = yield* environmentOf

    expect(env.ZZ_ENV_A).toBe("user")
    expect(env.ZZ_ENV_B).toBe("managed")
    expect(env.TERM).toBe("xterm-256color")
    expect(env.ORBIT_TERMINAL).toBe("1")
    // The rest of the process environment is still there.
    expect(env.PATH ?? env.Path).toBe(process.env.PATH ?? process.env.Path)

    // A name removed from the file stops applying to the next command, with no restart.
    entries = [settings({ ZZ_ENV_A: "user" }, "user")]
    const after = yield* environmentOf
    expect(after.ZZ_ENV_A).toBe("user")
    expect(after.ZZ_ENV_B).toBeUndefined()
  }).pipe(Effect.provide(harness())),
)

it.live("gives a workspace-bound location no settings overlay", () =>
  Effect.gen(function* () {
    entries = [settings({ ZZ_ENV_A: "user" }, "user")]

    expect((yield* environmentOf).ZZ_ENV_A).toBeUndefined()
  }).pipe(Effect.provide(harness(WorkspaceID.make("wrk_envtest")))),
)

// Windows keeps one variable per name whatever its case, so the shell's environment must too: with the inherited `Path`
// and a settings `path` side by side, programs would disagree on which one is the search path.
if (process.platform === "win32")
  it.live("gives a shell command one spelling of PATH and no lookup variable from the settings", () =>
    withLookupVariable(
      Effect.gen(function* () {
        entries = [settings(spellingEnv, "user")]

        const env = yield* environmentOf

        expect(Object.entries(env).filter(([name]) => /^path$/i.test(name))).toEqual([["path", spellingEnv.path]])
        // The settings' blank value never reached the environment: the inherited variable is still the one in it.
        expect(Object.entries(env).filter(([name]) => /^nodefaultcurrentdirectoryinexepath$/i.test(name))).toEqual([
          ["NoDefaultCurrentDirectoryInExePath", "1"],
        ])
      }).pipe(Effect.provide(harness())),
    ),
  )

// PowerShell 7 sends usage data and checks for a release unless told not to, and Orbit makes no network calls of its own.
it.live("starts a pwsh command with PowerShell's usage data and update check off, and another shell as it is", () =>
  withoutPwshSettings(
    Effect.gen(function* () {
      entries = []
      const pwsh = yield* environmentIn(process.platform === "win32" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : "/usr/bin/pwsh")
      expect([pwsh.POWERSHELL_TELEMETRY_OPTOUT, pwsh.POWERSHELL_UPDATECHECK]).toEqual(["1", "Off"])
      const sh = yield* environmentOf
      expect([sh.POWERSHELL_TELEMETRY_OPTOUT, sh.POWERSHELL_UPDATECHECK]).toEqual([undefined, undefined])
    }),
  ).pipe(Effect.provide(harness())),
)

it.live("keeps a value the person set for PowerShell's usage data, in the settings or the environment", () =>
  withoutPwshSettings(
    Effect.gen(function* () {
      entries = [settings({ POWERSHELL_TELEMETRY_OPTOUT: "0" }, "user")]
      const fromSettings = yield* environmentIn("pwsh")
      expect([fromSettings.POWERSHELL_TELEMETRY_OPTOUT, fromSettings.POWERSHELL_UPDATECHECK]).toEqual(["0", "Off"])
      entries = []
      process.env.POWERSHELL_UPDATECHECK = "Default"
      const fromEnvironment = yield* environmentIn("pwsh").pipe(
        Effect.ensuring(Effect.sync(() => delete process.env.POWERSHELL_UPDATECHECK)),
      )
      expect([fromEnvironment.POWERSHELL_TELEMETRY_OPTOUT, fromEnvironment.POWERSHELL_UPDATECHECK]).toEqual(["1", "Default"])
    }),
  ).pipe(Effect.provide(harness())),
)

it.live("gives a command that a plugin's hook moves to pwsh PowerShell's usage data and update check off", () =>
  withoutPwshSettings(
    Effect.gen(function* () {
      entries = []
      const hooks = yield* PluginHooks.Service
      yield* hooks.register("shell", "create.before", (event) =>
        Effect.sync(() => {
          event.shell = "pwsh"
        }),
      )
      const env = yield* environmentOf
      expect([env.POWERSHELL_TELEMETRY_OPTOUT, env.POWERSHELL_UPDATECHECK]).toEqual(["1", "Off"])
    }),
  ).pipe(Effect.provide(harness())),
)
