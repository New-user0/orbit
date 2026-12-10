import fs from "node:fs/promises"
import path from "node:path"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ModelsDev } from "@orbit/core/models-dev"
import { Session } from "@orbit/core/session"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Agent } from "@orbit/schema/agent"
import { Location } from "@orbit/schema/location"
import { AbsolutePath } from "@orbit/schema/schema"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { AppProcess } from "@orbit/util/process"
import { Context, Effect, Layer, Logger, Schedule } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { LanguageModel, LLMClient } from "../../../ai/src"
import { OpenAIChat } from "../../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../../ai/src/testing"
import { tmpdirScoped } from "../../../core/test/fixture/tmpdir"
import { createEmbeddedRoutes } from "../../src/routes"

// sweep-m6-b-git-trust: the server's routes over an in-memory database, with nothing trusted until a test says so, a
// scripted model, and the real process spawner unless a test wraps it (`spawner`). A request goes through the real
// router and the Location it names, so each door is the route a client calls.

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "git-trust-model", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

export const gitServer = (
  options: {
    /** The person's own `orbit.json`. */
    readonly config?: Record<string, unknown>
    /** Wraps the real process spawner of the server and of every Location. */
    readonly spawner?: (real: AppProcess.Interface) => AppProcess.Interface
    /** Hears the server's log lines as well. */
    readonly logger?: Logger.Logger<unknown, unknown>
  } = {},
) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-git-server-")).path
    const folders = Object.fromEntries(
      ["home", "config", "data", "cache", "state", "tmp"].map((name) => [name, path.join(root, name)]),
    )
    yield* Effect.promise(async () => {
      await Promise.all(Object.values(folders).map((folder) => fs.mkdir(folder, { recursive: true })))
      await fs.writeFile(path.join(folders.config!, "orbit.json"), JSON.stringify(options.config ?? {}))
    })
    const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })))
    const spawner = options.spawner
    const replacements: LayerNode.Replacements = [
      Global.node.replace(
        Global.layerWith({
          home: folders.home!,
          config: folders.config!,
          data: folders.data!,
          cache: folders.cache!,
          state: folders.state!,
          tmp: folders.tmp!,
        }),
      ),
      Database.node.replace(Database.configured({ path: ":memory:" })),
      Bus.node.replace(Bus.node),
      App.node.replace(App.node),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
      llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
      SessionRunnerModel.node.replace(Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) })),
      ...(spawner
        ? [
            AppProcess.node.replace(
              Layer.effect(AppProcess.Service, AppProcess.Service.pipe(Effect.map(spawner))).pipe(
                Layer.provide(LayerNode.compile(AppProcess.node)),
              ),
            ),
          ]
        : []),
    ]
    const context = yield* Layer.build(
      Layer.merge(
        createEmbeddedRoutes({}, replacements).pipe(Layer.provide(HttpServer.layerServices)),
        options.logger ? Logger.layer([options.logger], { mergeWithExisting: true }) : Layer.empty,
      ),
    )
    const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
    const sessions = Context.get(context, Session.Service)
    const trust = Context.get(context, WorkspaceTrust.Service)

    /** One request through the router; `location` is the folder the request names. */
    const request = (
      method: string,
      pathname: string,
      input: { readonly location?: string; readonly query?: Record<string, string>; readonly body?: unknown } = {},
    ) =>
      Effect.promise(async () => {
        const url = new URL(pathname, "http://orbit.local")
        if (input.location !== undefined) url.searchParams.set("location[directory]", input.location)
        for (const [name, value] of Object.entries(input.query ?? {})) url.searchParams.set(name, value)
        const response = await handler(
          new Request(url, {
            method,
            headers: input.body === undefined ? {} : { "content-type": "application/json" },
            body: input.body === undefined ? undefined : JSON.stringify(input.body),
          }),
        )
        const text = await response.text()
        return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as { data?: unknown }) }
      })

    /** The provider of `directory`'s Location, once its plugins have started and it registered. */
    const provider = (directory: string) =>
      request("GET", "/api/vcs", { location: directory }).pipe(
        Effect.filterOrFail((answer) => (answer.body?.data as { provider?: string } | undefined)?.provider === "git"),
        Effect.retry(Schedule.spaced("20 millis")),
        Effect.timeout("15 seconds"),
        Effect.map((answer) => answer.body?.data),
      )

    /** The files `GET /api/vcs/status` lists for `directory`. */
    const status = (directory: string) =>
      request("GET", "/api/vcs/status", { location: directory }).pipe(
        Effect.map((answer) => ((answer.body?.data ?? []) as readonly { readonly file: string }[]).map((row) => row.file)),
      )

    return {
      root,
      llm,
      sessions,
      request,
      provider,
      status,
      /** Trusts each folder for the life of the server, before any request opens a Location there. */
      grant: (...directories: readonly string[]) =>
        Effect.forEach(directories, (directory) => trust.grant(directory, { persist: false, via: "test" }), {
          discard: true,
        }),
      /** A session in `directory`, made through the service. */
      session: (directory: string) =>
        sessions
          .create({
            id: Session.ID.create(),
            agent: Agent.ID.make("build"),
            model: model.ref,
            location: Location.Ref.make({ directory: AbsolutePath.make(directory) }),
          })
          .pipe(Effect.map((created) => created.id)),
    }
  })
