import fs from "node:fs/promises"
import path from "node:path"
import { App } from "@orbit/core/app"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { ModelsDev } from "@orbit/core/models-dev"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Context, Effect, Layer, Logger, type Option, References } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/unstable/http"
import { LanguageModel, LLMClient } from "../../../ai/src"
import { OpenAIChat } from "../../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../../ai/src/testing"
import { createEmbeddedRoutes } from "../../src/routes"

// The server's routes, answered in memory, for the structured-output check rows of sweep-m6-b-runner-3 (FU-M3-216). Each
// prompt's steps are scripted by a marker it carries: a step request (one that offers tools) takes the next reply of the
// script of the marker its messages name last. Every action goes through the HTTP routes a client uses.
//
// The check of a costly schema runs in a Worker through the seam the unit adds to SessionOutput: `Service` (with `node`),
// whose `deadline` is how long a check may take and whose `run` is `WorkerDeadline.run` of @orbit/util/worker-deadline.
// The server here gets a counting layer around the real `run`: it counts the Workers, hears each one's `started` message
// and its termination, and sets the deadline the row asks for. Until the unit adds the seam it is read by name, so the
// tree type-checks, and `seam` is undefined.

/** The options of `WorkerDeadline.run`, as the counting layer passes them on. */
interface RunOptions {
  readonly deadline: number
  readonly decode: (reply: unknown) => Option.Option<unknown>
  readonly onStarted?: () => void
  readonly onTerminated?: () => void
}
type Run = (entry: string | URL, message: unknown, options: RunOptions) => Effect.Effect<unknown, unknown>
interface Check {
  readonly deadline: number
  readonly run: Run
  /** Whether the host can start a Worker; this server's host, Bun, can. */
  readonly available: () => boolean
}

const specifier = { output: "@orbit/core/session/output", helper: "@orbit/util/worker-deadline" }
const output: Record<string, unknown> = { ...(await import(specifier.output)) }
const helper: Record<string, unknown> = await import(specifier.helper).then(
  (module: Record<string, unknown>) => ({ ...module }),
  () => ({}),
)

/** The seam, or undefined while the unit has not added it. */
export const seam =
  output.Service !== undefined && output.node !== undefined && typeof helper.run === "function"
    ? {
        Service: output.Service as Context.Key<Check, Check>,
        node: output.node as { readonly replace: (layer: Layer.Layer<Check>) => LayerNode.Replacement },
        run: helper.run as Run,
      }
    : undefined

/** The model every Session runs on: tools and text, no price in the catalog. */
const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "output-check-model", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

/** One signal for each Worker, by the order the Workers started in. */
const signals = () => {
  const list: PromiseWithResolvers<void>[] = []
  const at = (index: number) => (list[index] ??= Promise.withResolvers<void>())
  return { at, resolved: () => list.length }
}

export const checkServer = Effect.fnUntraced(function* (input: {
  readonly root: string
  /** The replies of each marker's step requests, in order. */
  readonly scripts: Record<string, TestLLM.Response[]>
  /** The deadline of a check, in milliseconds, set through the seam. */
  readonly deadline: number
}) {
  const folders = Object.fromEntries(
    ["home", "config", "data", "cache", "state", "tmp", "project"].map((name) => [name, path.join(input.root, name)]),
  ) as Record<"home" | "config" | "data" | "cache" | "state" | "tmp" | "project", string>
  yield* Effect.promise(() => Promise.all(Object.values(folders).map((dir) => fs.mkdir(dir, { recursive: true }))))

  const started = signals()
  const terminated = signals()
  const workers = { count: 0 }
  const counting = seam
    ? [
        seam.node.replace(
          Layer.succeed(seam.Service, {
            available: () => true,
            deadline: input.deadline,
            run: (entry, message, options) =>
              Effect.suspend(() => {
                const index = workers.count++
                return seam.run(entry, message, {
                  ...options,
                  onStarted: () => {
                    options.onStarted?.()
                    started.at(index).resolve()
                  },
                  onTerminated: () => {
                    options.onTerminated?.()
                    terminated.at(index).resolve()
                  },
                })
              }),
          }),
        ),
      ]
    : []

  const warnings: { message: string; annotations: string }[] = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel !== "Warn") return
    warnings.push({
      message: JSON.stringify(entry.message),
      annotations: JSON.stringify(entry.fiber.getRef(References.CurrentLogAnnotations)),
    })
  })

  const llm = yield* TestLLM.Test.pipe(
    Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })),
  )
  const replacements: LayerNode.Replacements = [
    Global.node.replace(
      Global.layerWith({
        home: folders.home,
        config: folders.config,
        data: folders.data,
        cache: folders.cache,
        state: folders.state,
        tmp: folders.tmp,
      }),
    ),
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Bus.node.replace(Bus.node),
    App.node.replace(App.node),
    ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
    Watcher.node.replace(Watcher.configured({ enabled: false })),
    WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
    llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
    SessionRunnerModel.node.replace(
      Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
    ),
    ...counting,
  ]
  // The logger is given to the build as well as to the requests, so the drains the server forks log through it.
  const logging = Logger.layer([logger], { mergeWithExisting: true })
  const context = yield* Layer.build(
    Layer.merge(
      createEmbeddedRoutes({}, replacements).pipe(Layer.provide([HttpServer.layerServices, logging])),
      logging,
    ),
  )
  const handler = Context.get(context, HttpRouter.HttpRouter).asHttpEffect().pipe(HttpEffect.toWebHandlerWith(context))
  const markers = Object.keys(input.scripts)
  yield* llm.serve((request) => {
    if ((request.tools?.length ?? 0) === 0) return TestLLM.text("side", "side_text")
    // The marker named last is the one of the prompt being answered: a later prompt's request carries the earlier ones.
    const text = JSON.stringify(request.messages)
    const marker = markers
      .filter((name) => text.includes(name))
      .toSorted((left, right) => text.lastIndexOf(right) - text.lastIndexOf(left))[0]
    return (marker === undefined ? undefined : input.scripts[marker]!.shift()) ?? TestLLM.text("done", "text_done")
  })

  /** One request through the router, as a client sends it. */
  const request = async (method: string, pathname: string, body?: unknown) => {
    const response = await handler(
      new Request(new URL(pathname, "http://orbit.local"), {
        method,
        headers: body === undefined ? {} : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as { data?: unknown }) }
  }

  return {
    request,
    /** A new Session in the project folder, made through the route. */
    create: async () => {
      const created = await request("POST", "/api/session", { location: { directory: folders.project } })
      return (created.body?.data as { id: string }).id
    },
    prompt: (sessionID: string, body: Record<string, unknown>) =>
      request("POST", `/api/session/${sessionID}/prompt`, body),
    interrupt: (sessionID: string) => request("POST", `/api/session/${sessionID}/interrupt`),
    /** Resolves once the Session is idle, as a client waits for it. */
    idle: (sessionID: string) => request("POST", `/api/experimental/session/${sessionID}/wait`),
    messages: async (sessionID: string) =>
      (await request("GET", `/api/session/${sessionID}/message?order=asc&limit=200`)).body?.data as Message[],
    inbox: async (sessionID: string) =>
      (await request("GET", `/api/session/${sessionID}/inbox`)).body?.data as { id: string; delivery: string }[],
    /** The step requests made so far whose messages carry `marker`, each as its messages' JSON. */
    steps: (marker: string) =>
      Effect.runPromise(llm.requests()).then((all) =>
        all
          .filter((request) => (request.tools?.length ?? 0) > 0)
          .map((request) => JSON.stringify(request.messages))
          .filter((text) => text.includes(marker)),
      ),
    /** How many Workers the seam started. */
    workers: () => workers.count,
    /** Resolves when the Worker at `index` has posted `started`. */
    started: (index: number) => started.at(index).promise,
    /** Resolves when the Worker at `index` has stopped. */
    terminated: (index: number) => terminated.at(index).promise,
    /** The warning lines logged so far. */
    warnings: () => warnings,
  }
})

export interface Message {
  readonly id: string
  readonly type: string
  readonly text?: string
  /** How an idle message's busy period ended. */
  readonly outcome?: string
  readonly content?: ReadonlyArray<{
    readonly type: string
    readonly text?: string
    readonly name?: string
    readonly state?: { readonly status: string; readonly error?: { readonly type?: string; readonly message?: string } }
  }>
}

/** The hand-in calls of a Session's history, in order, each with how it ended. */
export const handIns = (messages: readonly Message[], name: string) =>
  messages.flatMap((message) =>
    message.type === "assistant"
      ? (message.content ?? []).flatMap((part) =>
          part.type === "tool" && part.name === name
            ? [{ status: part.state?.status, error: part.state?.error?.type, message: part.state?.error?.message }]
            : [],
        )
      : [],
  )

/**
 * A chain of `levels` two-way `anyOf` levels, each of whose alternatives refers to the next level, ending in a leaf that
 * requires `done`. An answer with `done` follows the first alternative of every level at once; `{}` fails the leaf, so a
 * check without a memo walks 2^levels paths (n = 20 took 2 s, n = 30 over 60 s at 0f2d5474).
 */
export const anyOfChain = (levels: number) => ({
  type: "object",
  $ref: "#/$defs/level0",
  $defs: Object.fromEntries([
    ...Array.from({ length: levels }, (_, index) => [
      `level${index}`,
      { anyOf: [{ $ref: `#/$defs/level${index + 1}` }, { $ref: `#/$defs/level${index + 1}` }] },
    ]),
    [`level${levels}`, { required: ["done"] }],
  ]),
})

/**
 * A pattern whose check backtracks: `^(a+)+$` against `a`s and a `!` doubles its cost with each `a`. Bun's regular
 * expressions give up one such match after a fixed amount of work and answer no match (about 0.4 s on a developer machine
 * whatever the length; a fast Windows runner finished one inside a 300 ms deadline in run 49820391309), so the answer
 * holds many such strings, and the check reads every item.
 */
export const backtracking = {
  type: "object",
  properties: { text: { type: "array", items: { type: "string", pattern: "^(a+)+$" } } },
  required: ["text"],
}

/** An answer to `backtracking` whose check costs about a hundred capped matches. */
export const backtrackingAnswer = { text: Array.from({ length: 100 }, () => `${"a".repeat(40)}!`) }
