import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { LanguageModel, LLMClient } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols/openai-chat"
import type { TestLLM } from "@orbit/ai/testing"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { Instance } from "@orbit/core/instance"
import { Job } from "@orbit/core/job"
import { KV } from "@orbit/core/kv"
import { Location } from "@orbit/core/location"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ManagedSettings } from "@orbit/core/managed-settings"
import { PermissionMode } from "@orbit/core/permission/mode"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionExecution } from "@orbit/core/session/execution"
import { SessionRestart } from "@orbit/core/session/execution/restart"
import { SessionProjector } from "@orbit/core/session/projector"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionStore } from "@orbit/core/session/store"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { repository } from "./git"
import { offlineModels } from "./models"

// The servers of the durable permission mode's timing tests (permissions-5b T11, T14 to T17): the real Session,
// execution, restart recovery and Location services over files under one folder, with a scripted model.

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "mode-server", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

/**
 * A git repository at `<root>/repo` and the person's own config at `<root>/config/orbit.json`, which a server built by
 * `modeServer(root, …)` reads. Returns the repository's Location.
 */
export const modeServerFiles = Effect.fn("modeServerFiles")(function* (root: string, config: Record<string, unknown>) {
  const repo = path.join(root, "repo")
  yield* repository(repo)
  yield* Effect.promise(async () => {
    await fs.mkdir(path.join(root, "managed"))
    await fs.mkdir(path.join(root, "config"))
    await fs.writeFile(path.join(root, "config", "orbit.json"), JSON.stringify(config))
  })
  return Location.Ref.make({ directory: AbsolutePath.make(repo) })
})

/**
 * One server process over the files under `root`. Two built in turn over the same `root` are a restart. Like the
 * server's application group, its group does not list the managed settings: they are read when a service in it depends
 * on them, or else with the first Location. `host`, when given, is the process the root guard reads, read at each check.
 * `boot` is which process the server's run selections record (`PermissionMode.Boot`): one of its own by default, or,
 * with "process", the process that builds it, as a shipped server records it. `replace` adds replacements, for the
 * server's services and for each Location's.
 */
export const modeServer = (
  root: string,
  llm: TestLLM.TestInterface,
  options: {
    readonly host?: PermissionMode.Process
    readonly boot?: "own" | "process"
    readonly replace?: LayerNode.Replacements
  } = {},
) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      SessionExecution.node,
      SessionRestart.node,
      Job.node,
      KV.node,
      ManagedPolicy.node,
      Instance.node,
      // Listed so that a test can pass the undo of a run what the server passes it.
      PermissionMode.probeNode,
      PermissionMode.bootNode,
      LocationServiceMap.node,
      // Listed so that a test can grant a folder in the store without opening a Location there.
      WorkspaceTrust.node,
    ]),
    [
      Database.node.replace(Database.configured({ path: path.join(root, "orbit.sqlite") })),
      Bus.node.replace(Bus.configured({ persist: true })),
      Global.node.replace(
        Global.layerWith({
          home: path.join(root, "home"),
          config: path.join(root, "config"),
          data: path.join(root, "data"),
          state: path.join(root, "state"),
          cache: path.join(root, "cache"),
        }),
      ),
      ManagedSettings.node.replace(ManagedSettings.configured({ directory: path.join(root, "managed") })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      offlineModels,
      llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
      ),
      // Each server is a process of its own, as a restart or a second server on the same database is.
      ...(options.boot === "process"
        ? []
        : [
            PermissionMode.bootNode.replace(
              Layer.succeed(PermissionMode.Boot, PermissionMode.Boot.of({ id: crypto.randomUUID() })),
            ),
          ]),
      ...(options.host === undefined
        ? []
        : [
            PermissionMode.probeNode.replace(
              Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(options.host)),
            ),
          ]),
      ...(options.replace ?? []),
    ],
  )
