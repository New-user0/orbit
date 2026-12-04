import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "@orbit/core/bus"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { PermissionMode } from "@orbit/core/permission/mode"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Context, Effect, Exit, Layer, Scope } from "effect"
import { LanguageModel, LLMClient } from "../../../ai/src"
import { OpenAIChat } from "../../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../../ai/src/testing"
import { ServerFetch } from "../../src/fetch"

// clients-ux-18: the server of the permission-mode API tests. It is the real server (`ServerFetch.make`, the entry an
// embedder and the managed process share: startup recovery first, then the routes) over files under one folder, answered
// in memory, with a scripted model. Two servers built in turn over the same folder are a restart. The process the root
// guard reads (`host`) is an object the test may change between checks, and each server records its run selections as a
// process of its own.

/** The server's own process, as the root guard reads it at each check. */
export interface ModeHost {
  platform: NodeJS.Platform
  uid: number | undefined
  env: Record<string, string | undefined>
}

/** One event as a client reads it from `GET /api/event`. */
export interface FeedEvent {
  readonly type: string
  readonly data: Record<string, unknown>
}

export interface Answer {
  readonly status: number
  readonly body: Record<string, unknown> & { readonly data?: Record<string, unknown> }
}

const model = SessionRunnerModel.resolved(
  LanguageModel.make({ id: "mode-http", provider: "test", route: OpenAIChat.route }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 8_192 },
  },
)

/**
 * A git repository at `<root>/repo` with `project` as its `orbit.json`, the person's own config at
 * `<root>/config/orbit.json`, and the organization's managed settings in `<root>/managed` when `managed` is given.
 */
export async function modeFiles(
  root: string,
  input: {
    readonly user?: Record<string, unknown>
    readonly project?: Record<string, unknown>
    readonly managed?: Record<string, unknown>
  } = {},
) {
  const repo = path.join(root, "repo")
  await Promise.all(["repo", "config", "managed"].map((name) => fs.mkdir(path.join(root, name), { recursive: true })))
  const init = Bun.spawn(["git", "init", "--quiet", repo], { stdout: "ignore", stderr: "ignore" })
  if ((await init.exited) !== 0) throw new Error("git init failed")
  await Bun.write(path.join(root, "config", "orbit.json"), JSON.stringify(input.user ?? {}))
  if (input.project) await Bun.write(path.join(repo, "orbit.json"), JSON.stringify(input.project))
  if (input.managed)
    await Bun.write(path.join(root, "managed", "managed-settings.json"), JSON.stringify({ managed: input.managed }))
  return repo
}

/** A scripted model, answering in order what the test pushes and then `Done.`. */
export const scriptedModel = () =>
  Effect.runPromise(
    TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done.", "text-done") }))),
  )

/** A server over the files under `root` (see `modeFiles`). Close it with `close`. */
export async function startModeServer(
  root: string,
  options: {
    readonly llm?: TestLLM.TestInterface
    readonly host?: ModeHost
    readonly trusted?: boolean
    readonly replace?: LayerNode.Replacements
  } = {},
) {
  const llm = options.llm ?? (await scriptedModel())
  const host: ModeHost = options.host ?? { platform: process.platform, uid: 1000, env: {} }
  const captured: { policy?: ManagedPolicy.Interface; bus?: Bus.Interface } = {}
  const trap: { next?: ManagedPolicy.State } = {}
  const scope = Scope.makeUnsafe()
  const handler = await Effect.runPromise(
    ServerFetch.make(
      {
        app: { version: "test-version" },
        database: { path: path.join(root, "orbit.sqlite") },
        config: { directory: path.join(root, "config") },
        managed: { directory: path.join(root, "managed") },
        fs: { filewatcher: false },
        models: { fetch: false },
        trust: { implicit: options.trusted ?? true },
      },
      {
        overrides: [
          Global.node.replace(
            Global.layerWith({
              home: path.join(root, "home"),
              config: path.join(root, "config"),
              data: path.join(root, "data"),
              cache: path.join(root, "cache"),
              state: path.join(root, "state"),
              tmp: path.join(root, "tmp"),
            }),
          ),
          Bus.node.replace(
            Bus.configured({}).mapLayer((layer) =>
              Layer.tap(layer, (context) =>
                Effect.sync(() => {
                  captured.bus = Context.get(context, Bus.Service)
                }),
              ),
            ),
          ),
          // The managed policy the server reads. A flip the test arms happens right after the next read, so the reader
          // holds what policy said a moment before it changed: the window between a check and the write after it.
          ManagedPolicy.node.replace(
            ManagedPolicy.node.mapLayer((layer) =>
              Layer.effect(
                ManagedPolicy.Service,
                Effect.gen(function* () {
                  const real = yield* ManagedPolicy.Service
                  captured.policy = real
                  return ManagedPolicy.Service.of({
                    current: () => {
                      const read = real.current()
                      const flip = trap.next
                      if (flip === undefined) return read
                      trap.next = undefined
                      Effect.runSync(real.set("file", flip))
                      return read
                    },
                    set: real.set,
                  })
                }),
              ).pipe(Layer.provide(layer)),
            ),
          ),
          llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
          SessionRunnerModel.node.replace(
            Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
          ),
          PermissionMode.probeNode.replace(Layer.succeed(PermissionMode.Probe, PermissionMode.Probe.of(host))),
          // Each server is a process of its own, as a restart is.
          PermissionMode.bootNode.replace(
            Layer.succeed(PermissionMode.Boot, PermissionMode.Boot.of({ id: crypto.randomUUID() })),
          ),
          ...(options.replace ?? []),
        ],
      },
    ).pipe(Scope.provide(scope)),
  )
  const request = async (method: string, pathname: string, body?: unknown): Promise<Answer> => {
    const response = await handler(
      new Request(new URL(pathname, "http://orbit.local"), {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    )
    const text = await response.text()
    return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Answer["body"]) }
  }
  const required = <A>(value: A | undefined, name: string) => {
    if (value === undefined) throw new Error(`the server built no ${name}`)
    return value
  }
  return {
    root,
    repo: path.join(root, "repo"),
    llm,
    host,
    request,
    /** The server as a `fetch`, for a generated client: `Orbit.make({ baseUrl: "http://orbit.local", fetch })`. */
    fetch: ((input: string | URL | Request, init?: RequestInit) =>
      handler(new Request(input, init))) as typeof globalThis.fetch,
    /** The managed policy the server reads, to flip as a reload of the managed settings would. */
    policy: () => required(captured.policy, "managed policy"),
    /** Sets the managed file source to `state` right after the next read of the policy, by any reader. */
    flipAfterNextRead: (state: ManagedPolicy.State) => {
      trap.next = state
    },
    /** Whether the armed flip has happened. */
    flipped: () => trap.next === undefined,
    bus: () => required(captured.bus, "bus"),
    /** Subscribes to `GET /api/event` now and collects every event from then on. */
    feed: async () => {
      const response = await handler(new Request(new URL("/api/event", "http://orbit.local")))
      if (!response.ok || !response.body) throw new Error(`event stream failed (${response.status})`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const events: FeedEvent[] = []
      const waiters = new Set<() => void>()
      const pump = async () => {
        let pending = ""
        while (true) {
          const chunk = await reader.read().catch(() => ({ done: true as const, value: undefined }))
          if (chunk.done) return
          pending += decoder.decode(chunk.value, { stream: true })
          const frames = pending.split("\n\n")
          pending = frames.pop() ?? ""
          for (const frame of frames) {
            const data = frame
              .split("\n")
              .find((line) => line.startsWith("data: "))
              ?.slice(6)
            if (data) events.push(JSON.parse(data) as FeedEvent)
          }
          for (const wake of waiters) wake()
        }
      }
      void pump()
      /** Waits until `check` holds over the events so far; fails naming `what` after 20 s. */
      const until = (check: (events: readonly FeedEvent[]) => boolean, what: string) =>
        new Promise<void>((resolve, reject) => {
          if (check(events)) return resolve()
          const timer = setTimeout(() => {
            waiters.delete(wake)
            reject(new Error(`${what} never reached the event stream`))
          }, 20_000)
          const wake = () => {
            if (!check(events)) return
            clearTimeout(timer)
            waiters.delete(wake)
            resolve()
          }
          waiters.add(wake)
        })
      await until((events) => events.some((event) => event.type === "server.connected"), "server.connected")
      return {
        events,
        until,
        /** The mode selections published for `sessionID`, in order. */
        modes: (sessionID: string) =>
          events.filter(
            (event) => event.type === "session.permission.mode.selected" && event.data.sessionID === sessionID,
          ),
        close: () => reader.cancel().catch(() => undefined),
      }
    },
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}

export type ModeServer = Awaited<ReturnType<typeof startModeServer>>
export type Feed = Awaited<ReturnType<ModeServer["feed"]>>

/** Creates a top-level session over HTTP in the server's repository and returns its ID. */
export async function createSession(server: ModeServer, fields: Record<string, unknown> = {}) {
  const created = await server.request("POST", "/api/session", {
    location: { directory: server.repo },
    title: "permission mode",
    ...fields,
  })
  if (created.status !== 200)
    throw new Error(`session.create answered ${created.status}: ${JSON.stringify(created.body)}`)
  return String(created.body.data?.id)
}

export const modeOf = (server: ModeServer, sessionID: string) =>
  server.request("GET", `/api/session/${sessionID}/permission-mode`)

export const selectMode = (server: ModeServer, sessionID: string, payload: Record<string, unknown>) =>
  server.request("POST", `/api/session/${sessionID}/permission-mode`, payload)

/**
 * Proves that nothing was published for `sessionID` by a request already answered: a selection on `barrier` (another
 * session) is waited for on the same stream, which delivers in publish order, so a selection for `sessionID` made before
 * it would be listed first.
 */
export async function noModeEvent(server: ModeServer, feed: Feed, sessionID: string, barrier: string) {
  const before = feed.modes(barrier).length
  const set = await selectMode(server, barrier, { mode: before % 2 === 0 ? "accept-edits" : "default" })
  if (set.status !== 200) throw new Error(`the barrier selection answered ${set.status}: ${JSON.stringify(set.body)}`)
  await feed.until(() => feed.modes(barrier).length > before, "the barrier selection")
  return feed.modes(sessionID)
}
