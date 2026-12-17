import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Document, Info } from "@orbit/schema/config"
import { Tool } from "@orbit/schema/tool"
import { SessionMessage } from "@orbit/schema/session-message"
import { Effect, Layer, Schedule, Schema } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Credential } from "@orbit/core/credential"
import { LifecycleHooksPlugin } from "@orbit/core/config/plugin/lifecycle-hooks"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Environment } from "@orbit/core/environment/index"
import { Formatter } from "@orbit/core/formatter"
import { Integration } from "@orbit/core/integration"
import { Location } from "@orbit/core/location"
import { Model } from "@orbit/core/model"
import { LocationServiceMap } from "@orbit/core/location-services"
import { Plugin } from "@orbit/core/plugin"
import { PluginHooks } from "@orbit/core/plugin/hooks"
import { PluginHost } from "@orbit/core/plugin/host"
import { Provider } from "@orbit/core/provider"
import { make as makeAzure } from "@orbit/core/plugin/provider/azure"
import { VcsHgPlugin } from "@orbit/core/plugin/vcs/hg"
import { Project } from "@orbit/core/project"
import { ProjectTrust } from "@orbit/core/project-trust"
import { SdkPlugins } from "@orbit/core/plugin/sdk"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { Shell } from "@orbit/core/shell"
import { ShellSelect } from "@orbit/core/shell/select"
import { Vcs } from "@orbit/core/vcs"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { AppProcess } from "@orbit/util/process"
import { decoyKinds, decoyName as name, plant, row, withCurrentDirectoryOnPath } from "./fixture/decoy"
import { hostEnvironmentLayer } from "./fixture/environment"
import { tempGlobalLayer } from "./fixture/global"
import { location, tempLocationLayer } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { untrustedProjectNodes } from "./fixture/project-trust"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { PluginTestLayer } from "./plugin/fixture"
import { host } from "./plugin/host"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

// Class 10, for the surfaces that start a program by a name the user or a project chose: a configured formatter, a hook
// command run by the shell that ShellSelect resolves for hooks, and the shell tool. Windows looks in the working folder
// before PATH for a program started by its name, so each surface is run in a folder that holds decoys of every kind
// Windows runs (.exe, .bat, .cmd) named like the program, with NoDefaultCurrentDirectoryInExePath removed from this
// process. The real program, a compiled .exe in a folder of its own, is the control: when it is put on PATH it starts
// exactly once, which also shows that a decoy of the same kind can run, and the decoys of the folder still do not.

// Every shell Windows can offer, as ShellSelect resolves each; one that is not installed here is left out.
const shells = ["pwsh", "powershell", "bash", "cmd"].filter(
  (shell) =>
    process.platform === "win32" && ShellSelect.name(ShellSelect.resolve({ priority: "compat" }, shell)) === shell,
)

// The test compiles its decoy program, which takes longer on a slow disk.
const SLOW = CORE_STALL_LIMIT

describe.skipIf(process.platform !== "win32")("a program started by name, with decoys in the working folder", () => {
  describe("ShellSelect", () => {
    const it = testEffect(Layer.empty)
    it.live(
      "resolves each shell to a path outside a working folder that holds decoys of it",
      () =>
        Effect.gen(function* () {
          const folder = (yield* tmpdirScoped()).path
          yield* Effect.promise(() => plant(folder, "pwsh", "powershell", "bash", "cmd"))
          // The program that spawns looks in its own working folder first, so Orbit's own lookup runs from there too.
          yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              const before = process.cwd()
              process.chdir(folder)
              ShellSelect.resolve.reset()
              return before
            }),
            () =>
              withCurrentDirectoryOnPath(
                Effect.sync(() => {
                  expect(shells.length).toBeGreaterThan(0)
                  for (const shell of shells) {
                    const resolved = ShellSelect.resolve({ priority: "compat" }, shell)
                    expect(path.isAbsolute(resolved)).toBe(true)
                    expect(path.dirname(resolved).toLowerCase()).not.toBe(folder.toLowerCase())
                  }
                }),
              ),
            (before) =>
              Effect.sync(() => {
                process.chdir(before)
                ShellSelect.resolve.reset()
              }),
          )
        }),
      SLOW,
    )
  })

  describe("a configured formatter", () => {
    const it = testEffect(
      AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SdkPlugins.node, LocationServiceMap.node]), [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
      ]),
    )
    // FU-M3-382: without the .exe decoy the .bat and .cmd decoys stand alone, so the row reaches the lookup through
    // cmd.exe. FU-M4-001: a `#!` file of the folder that cross-spawn's own lookup found ran as a script.
    for (const [label, options] of [
      ["", {}],
      [" (no .exe decoy)", { exe: false }],
      ...decoyKinds.map((kind) => [` (${kind} alone)`, { kinds: [kind] }] as const),
    ] as const)
      it.live(
        `starts the program of PATH for the command head, and never one of the project's folder${label}`,
        () =>
          row(
            tmpdirScoped().pipe(Effect.map((tmp) => tmp.path)),
            (directory) =>
              Effect.gen(function* () {
                yield* Effect.promise(() =>
                  fs.writeFile(
                    path.join(directory, "orbit.json"),
                    JSON.stringify({ formatter: { probe: { command: [name, "$FILE"], extensions: [".decoy"] } } }),
                  ),
                )
                const file = path.join(directory, "test.decoy")
                yield* Effect.promise(() => fs.writeFile(file, "x"))
                yield* Effect.gen(function* () {
                  yield* (yield* Plugin.Service).awaitActivation
                  return yield* (yield* Formatter.Service).file(file)
                }).pipe(
                  Effect.scoped,
                  Effect.provide(
                    LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory) })),
                  ),
                )
              }),
            options,
          ),
        SLOW,
      )
  })

  describe("a hook command", () => {
    // The shared plugin fixture has no shell selection; hooks need it to pick the shell their commands run in.
    const it = testEffect(
      Layer.mergeAll(
        PluginTestLayer,
        Config.testLayer(),
        AppNodeBuilder.build(ShellSelect.node, [Location.node.replace(tempLocationLayer)]),
      ),
    )
    const base = {
      sessionID: Session.ID.make("ses_decoy_test"),
      agent: Agent.ID.make("build"),
      messageID: SessionMessage.ID.make("msg_decoy_test"),
      id: Tool.CallID.make("call_decoy_test"),
    }
    const document = new Document({
      type: "document",
      scope: "user",
      info: Schema.decodeUnknownSync(Info)({
        hooks: { PreToolUse: [{ matcher: "shell", hooks: [{ type: "command", command: `${name} x.js` }] }] },
      }),
    })

    for (const shell of shells)
      it.live(
        `run by ${shell} starts the program of PATH, and never one of the project's folder`,
        () =>
          Effect.gen(function* () {
            const config = yield* Config.Test
            const registry = yield* PluginHooks.Service
            const selection = yield* ShellSelect.Service
            yield* config.setEntries([document])
            yield* selection.transform((editor) => editor.configure(shell))
            yield* LifecycleHooksPlugin.Plugin.effect(yield* PluginHost.make(yield* Plugin.Service))
            yield* row(
              Location.Service.use((place) => Effect.succeed(place.directory)),
              () =>
                registry
                  .trigger("tool", "execute.before", { ...base, tool: "Bash", input: { command: "ls" } })
                  .pipe(Effect.ignore),
            )
          }),
        SLOW,
      )
  })

  describe("the shell tool", () => {
    const it = testEffect(Layer.empty)
    const harness = (directory: string) =>
      AppNodeBuilder.build(Shell.node, [
        Location.node.replace(
          Layer.succeed(
            Location.Service,
            Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
          ),
        ),
        Global.node.replace(tempGlobalLayer),
        Config.node.replace(Config.testLayer()),
        Environment.node.replace(hostEnvironmentLayer),
      ])

    for (const shell of shells)
      it.live(
        `run in ${shell} starts the program of PATH, and never one of the project's folder`,
        () =>
          row(tmpdirScoped().pipe(Effect.map((tmp) => tmp.path)), (directory) =>
            Effect.gen(function* () {
              const service = yield* Shell.Service
              const started = yield* service.create({
                shell: ShellSelect.resolve({ priority: "compat" }, shell),
                command: name,
                timeout: 0,
              })
              return yield* service.wait(started.id)
            }).pipe(Effect.scoped, Effect.provide(harness(directory))),
          ),
        SLOW,
      )
  })

  // FU-M4-001: the surfaces below start a program by a name that Orbit wrote, not one the user chose, and none of them
  // finds it with `which` first. Each kind of decoy is planted alone in the folder the program starts in.
  describe("hg, as the project root and the Mercurial provider start it", () => {
    const it = testEffect(Layer.empty)
    const hgFolder = tmpdirScoped().pipe(
      Effect.tap((tmp) => Effect.promise(() => fs.mkdir(path.join(tmp.path, ".hg")))),
      Effect.map((tmp) => tmp.path),
    )
    const projects = AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, Bus.node]), [
      WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
      Global.node.replace(tempGlobalLayer),
    ])
    const provider = (folder: string) =>
      AppNodeBuilder.build(
        LayerNode.group([Vcs.node, Bus.node, Location.node, ProjectTrust.node, AppProcess.node, FSUtil.node]),
        [
          ...untrustedProjectNodes,
          WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
          Location.node.replace(
            Layer.succeed(
              Location.Service,
              Location.Service.of(
                location(
                  { directory: AbsolutePath.make(folder) },
                  { vcs: { type: "hg", store: AbsolutePath.make(path.join(folder, ".hg")) } },
                ),
              ),
            ),
          ),
        ],
      )

    for (const kind of decoyKinds) {
      it.live(
        `the project root of a trusted folder never starts an hg of the folder (${kind})`,
        () =>
          row(
            hgFolder,
            (directory) =>
              Effect.gen(function* () {
                const project = yield* Project.Service
                return yield* project.resolve(AbsolutePath.make(directory))
              }).pipe(Effect.provide(projects)),
            { kinds: [kind], program: "hg", states: ["absent"] },
          ),
        SLOW,
      )

      it.live(
        `the Mercurial provider of a trusted folder never starts an hg of the folder (${kind})`,
        () =>
          row(
            hgFolder,
            (directory) =>
              Effect.gen(function* () {
                const vcs = yield* Vcs.Service
                const context = host()
                yield* VcsHgPlugin.Plugin.effect({
                  ...context,
                  vcs: { ...context.vcs, transform: vcs.transform, reload: vcs.reload },
                })
                // What the server's `vcs.get`, `vcs.status` and `vcs.diff` handlers ask.
                yield* vcs.info()
                yield* vcs.status()
                yield* vcs.diff("working")
              }).pipe(Effect.provide(provider(directory))),
            { kinds: [kind], program: "hg", states: ["absent"] },
          ),
        SLOW,
      )
    }
  })

  // The Azure CLI and an integration's command start in Orbit's own working folder, the folder it was opened in.
  describe("programs started in Orbit's working folder", () => {
    const it = testEffect(PluginTestLayer)
    const inside = <A, E, R>(directory: string, body: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          const before = process.cwd()
          process.chdir(directory)
          return before
        }),
        () => body,
        (before) => Effect.sync(() => process.chdir(before)),
      )
    const folder = tmpdirScoped().pipe(Effect.map((tmp) => tmp.path))

    for (const kind of decoyKinds) {
      it.live(
        `the Azure CLI is started from PATH, never from the working folder (${kind})`,
        () =>
          row(
            folder,
            (directory) =>
              inside(
                directory,
                Effect.gen(function* () {
                  const credentials = yield* Credential.Service
                  const plugin = yield* Plugin.Service
                  const hooks = yield* PluginHooks.Service
                  // An Azure CLI sign-in: a request to Azure asks `az` for a token of its audience.
                  yield* credentials.create({
                    integrationID: Integration.ID.make("azure"),
                    value: Credential.OAuth.make({
                      type: "oauth",
                      methodID: Integration.MethodID.make("azure-cli"),
                      access: "stored",
                      refresh: "azure-cli",
                      expires: Date.now() + 60 * 60_000,
                      metadata: { resourceName: "test-resource" },
                    }),
                  })
                  // Nothing listens on these, so discovery never reaches Azure.
                  yield* makeAzure({
                    resource: () => "http://127.0.0.1:1/openai",
                    management: "http://127.0.0.1:1",
                  }).effect(yield* PluginHost.make(plugin))
                  // The program on PATH answers no token, so the request fails; only what started matters.
                  yield* hooks
                    .trigger("session", "http.request", {
                      sessionID: Session.ID.make("ses_decoy_azure"),
                      agent: Agent.ID.make("build"),
                      model: Model.Ref.make({ providerID: Provider.ID.azure, id: Model.ID.make("gpt-5-mini") }),
                      kind: "primary" as const,
                      request: new Request("https://test-resource.openai.azure.com/openai/v1/responses"),
                    })
                    .pipe(Effect.exit)
                }),
              ),
            { kinds: [kind], program: "az", states: ["present"], runs: "some" },
          ),
        SLOW,
      )

      it.live(
        `an integration's command is started from PATH, never from the working folder (${kind})`,
        () =>
          row(
            folder,
            (directory) =>
              inside(
                directory,
                Effect.gen(function* () {
                  const integrations = yield* Integration.Service
                  const integrationID = Integration.ID.make("decoy-company")
                  const methodID = Integration.MethodID.make("login")
                  yield* integrations.transform((editor) =>
                    editor.method.update({
                      integrationID,
                      method: { id: methodID, type: "command", label: "Log in", command: [name, "login"] },
                    }),
                  )
                  const attempt = yield* integrations.command.connect({ integrationID, methodID })
                  // The attempt runs in the background; it ends once the program it started has exited.
                  yield* integrations.command.status({ integrationID, attemptID: attempt.attemptID }).pipe(
                    Effect.filterOrFail((status) => status.status !== "pending"),
                    Effect.retry({ times: 2_000, schedule: Schedule.spaced("5 millis") }),
                  )
                }),
              ),
            { kinds: [kind], states: ["present"] },
          ),
        SLOW,
      )
    }
  })
})
