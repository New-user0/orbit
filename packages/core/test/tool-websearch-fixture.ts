import { expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import type { HttpClientError } from "effect/unstable/http"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Permission } from "@orbit/core/permission"
import { KV } from "@orbit/core/kv"
import { Form } from "@orbit/core/form"
import { WebSearch } from "@orbit/core/websearch"
import { Session } from "@orbit/core/session"
import { toSessionError } from "@orbit/core/session/to-session-error"
import { Tool } from "@orbit/core/tool"
import { WebSearchTool } from "@orbit/core/tool/plugin/websearch"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Image } from "@orbit/core/image"
import { imagePassthrough } from "./lib/image"
import { permissionLayer } from "./lib/permission"
import { toolIdentity, registerToolPlugin } from "./lib/tool"
import { webSearchHost } from "./plugin/host"
import { TestWebSearch } from "./lib/websearch"

// The WebSearch tool over the test WebSearch service, shared by tool-websearch.test.ts and the rows it runs in a child
// process (tool-websearch-sessions.child.ts). Each runs under `testEffect(TestWebSearch.layer)`.

const webSearchToolNode = makeLocationNode({
  name: "test/websearch-tool-plugin",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const websearch = yield* WebSearch.Service
      yield* registerToolPlugin(WebSearchTool.Plugin, { websearch: webSearchHost(websearch) })
    }),
  ),
  deps: [Tool.node, Permission.node, WebSearch.node, Form.node],
})

export const sessionID = Session.ID.make("ses_websearch_test")
const providers = [
  { id: WebSearch.ID.make("exa"), name: "Exa" },
  { id: WebSearch.ID.make("parallel"), name: "Parallel" },
]

class Fixture {
  assertions: Permission.AssertInput[] = []
  events: string[] = []
  providerInputs: unknown[] = []
  formRequests: Form.CreateInput[] = []
  formResponse: Form.TerminalState = { status: "cancelled" }
  formResponses: Form.TerminalState[] = []
  formWait: Effect.Effect<void, Form.InvalidFormError> = Effect.void
  error: HttpClientError.HttpClientError | undefined
  results: readonly WebSearch.Result[] = [
    { url: "https://example.com", title: "Search results", content: "search results", time: {} },
  ]
}

// `realForm` keeps the real Form service, so a test answers, cancels or times out a form the way a client does.
// `loaded` false installs no provider, as on a machine where no search integration is set up.
const makeSetup = (realForm: boolean, loaded = true) =>
  Effect.gen(function* () {
    const fixture = new Fixture()
    const websearch = yield* TestWebSearch.Service
    const kv = yield* KV.Service
    yield* websearch.transform((editor) =>
      (loaded ? providers : []).forEach((provider) =>
        editor.add({
          ...provider,
          execute: (input) =>
            Effect.gen(function* () {
              fixture.events.push("query")
              fixture.providerInputs.push(input)
              if (fixture.error) return yield* fixture.error
              return fixture.results
            }),
        }),
      ),
    )
    const context = yield* Layer.build(
      AppNodeBuilder.build(LayerNode.group([Tool.node, webSearchToolNode, Form.node]), [
        Permission.node.replace(
          permissionLayer({
            assert: (input) =>
              Effect.sync(() => {
                fixture.events.push("permission")
                fixture.assertions.push(input)
              }),
          }),
        ),
        WebSearch.node.replace(Layer.succeed(WebSearch.Service, websearch)),
        ...(realForm
          ? []
          : [
              Form.node.replace(
                Layer.mock(Form.Service, {
                  ask: (input) =>
                    Effect.gen(function* () {
                      fixture.formRequests.push(input)
                      yield* fixture.formWait
                      return fixture.formResponses.shift() ?? fixture.formResponse
                    }),
                }),
              ),
            ]),
        Image.node.replace(imagePassthrough),
      ]),
    )
    return Object.assign(fixture, {
      websearch,
      kv,
      registry: Context.get(context, Tool.Service),
      forms: Context.get(context, Form.Service),
    })
  })
export const setup = makeSetup(false)
export const setupReal = makeSetup(true)
export const setupBare = makeSetup(true, false)

export const call = (id: string, query = "effect") =>
  ({ sessionID, ...toolIdentity, call: { type: "tool-call", id, name: "WebSearch", input: { query } } }) as const

// Waits until a consent form is pending, the way a client sees it.
export const pending = (
  fixture: Effect.Success<typeof setupReal>,
  exclude: readonly string[] = [],
  session = sessionID,
) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200; i++) {
      const form = (yield* fixture.forms.list({ sessionID: session })).find((item) => !exclude.includes(item.id))
      if (form) return form
      yield* Effect.yieldNow
    }
    return yield* Effect.die("no pending form")
  })

export const start = (fixture: Effect.Success<typeof setupReal>, id: string, progress: unknown[] = []) =>
  Effect.gen(function* () {
    const tools = yield* fixture.registry.snapshot()
    const fiber = yield* tools
      .execute({ ...call(id), progress: (metadata) => Effect.sync(() => progress.push(metadata)) })
      .pipe(Effect.flip, Effect.forkChild)
    return { fiber, form: yield* pending(fixture) }
  })

export const expectNothingHappened = (fixture: Effect.Success<typeof setupReal>, progress: unknown[] = []) =>
  Effect.gen(function* () {
    expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBeUndefined()
    expect(fixture.events.filter((event) => event === "query")).toHaveLength(0)
    expect(progress).toEqual([])
  })

export const expectNotEnabled = (error: Tool.Error) => {
  // The raw failure must already be the coded one: mapError may not wrap it as a generic execution failure.
  expect({ message: error.message, code: error.code, error: error.error }).toEqual({
    message: WebSearchTool.NOT_ENABLED,
    code: Tool.ErrorCode.WebSearchNotEnabled,
    error: undefined,
  })
  expect(toSessionError(error)).toEqual({ type: "websearch.not-enabled", message: WebSearchTool.NOT_ENABLED })
  expect(WebSearchTool.NOT_ENABLED).toContain("websearch")
  expect(WebSearchTool.NOT_ENABLED).toContain("do not change any Orbit config or settings file yourself")
  expect(WebSearchTool.NOT_ENABLED).toContain("some other way")
}
