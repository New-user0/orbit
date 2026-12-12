import { expect, setDefaultTimeout } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { llmClient } from "@orbit/core/effect/app-node-platform"
import { SessionOutput } from "@orbit/core/session/output"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { makeDurableObjectStorage } from "../../core/test/fixture/durable-object-storage"
import { it } from "../../core/test/lib/effect"
import { LanguageModel, LLMClient } from "../../ai/src"
import { OpenAIChat } from "../../ai/src/protocols/openai-chat"
import { TestLLM } from "../../ai/src/testing"
import { ServerFetch } from "../src/fetch"
import { ServerWorkerd } from "../src/workerd"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// Covers the profile's replacement graph composing and the database booting
// through the injected Durable Object storage.
it.live("boots the workerd profile over durable object storage", () =>
  Effect.gen(function* () {
    const handler = yield* ServerWorkerd.create({
      storage: makeDurableObjectStorage(),
      password: "secret",
      app: { version: "workerd-test" },
      config: { content: "{}" },
    })

    const unauthorized = yield* Effect.promise(() => handler(new Request("http://orbit.local/api/info")))
    expect(unauthorized.status).toBe(401)

    const status = yield* Effect.promise(() =>
      handler(
        new Request("http://orbit.local/api/info", {
          headers: { authorization: `Basic ${btoa("orbit:secret")}` },
        }),
      ),
    )
    expect(status.status).toBe(200)

    const body: unknown = yield* Effect.promise(() => status.json())
    expect(body).toMatchObject({ version: "workerd-test" })
  }),
)

// sweep-m6-b-runner-3 (class 7 and 13): workerd has no Worker of any kind, so a structured-output schema with a `$ref`,
// `pattern` or `patternProperties`, whose check runs only in a Worker, is refused there. The profile's own replacement
// graph is booted as `create` boots it, with a scripted model added, and the prompt goes through the route a host uses.
// The turn fails with the typed error and its reason, which reaches the host on the session's log as
// `session.execution.failed`, and the model is never asked for an answer that could not be checked. A plain schema on
// the same server is still checked and accepted. Mutations: drop the profile's workerless check (the costly turn asks
// the model and its hand-in is accepted), or refuse every schema (the plain turn fails).
it.live("refuses a structured-output schema that needs a Worker, and checks a plain one", () =>
  Effect.gen(function* () {
    const llm = yield* TestLLM.Test.pipe(
      Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("side", "side_text") })),
    )
    const model = SessionRunnerModel.resolved(
      LanguageModel.make({ id: "workerd-output-model", provider: "test", route: OpenAIChat.route }),
      { capabilities: { tools: true, input: ["text"], output: ["text"] }, cost: [], limit: { context: 200_000, output: 8_192 } },
    )
    const options = {
      storage: makeDurableObjectStorage(),
      password: "secret",
      app: { version: "workerd-test" },
      config: { content: "{}" },
    }
    const handler = yield* ServerFetch.make(ServerWorkerd.serverOptions(options), {
      overrides: [
        ...ServerWorkerd.replacements(options),
        // The folder is trusted; trust is not what this row is about.
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: true })),
        llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, { resolve: () => Effect.succeed(model) }),
        ),
      ],
    })
    const asked: string[] = []
    yield* llm.serve((request) => {
      if ((request.tools?.length ?? 0) === 0) return TestLLM.text("side", "side_text")
      const text = JSON.stringify(request.messages)
      asked.push(text.includes("COSTLY") ? "costly" : "plain")
      return asked.filter((name) => name === asked.at(-1)).length === 1
        ? TestLLM.tool("answer", SessionOutput.NAME, { name: "Ada" })
        : TestLLM.stop()
    })
    const call = (method: string, pathname: string, body?: unknown) =>
      Effect.promise(() =>
        handler(
          new Request(new URL(pathname, "http://orbit.local"), {
            method,
            headers: {
              authorization: `Basic ${btoa("orbit:secret")}`,
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        ).then((response) => response.text()),
      )
    const turn = (marker: string, schema: Record<string, unknown>) =>
      Effect.gen(function* () {
        // workerd has no folders of its own; the Location is only a name, absolute on every platform.
        const created = JSON.parse(
          yield* call("POST", "/api/session", { location: { directory: path.resolve("/workspace") } }),
        )
        const id: string = created.data.id
        yield* call("POST", `/api/session/${id}/prompt`, { text: `${marker} answer`, turn: { output: { schema } } })
        yield* call("POST", `/api/experimental/session/${id}/wait`)
        // The durable log a host reads, as server-sent events: how each busy period ended.
        return (yield* call("GET", `/api/experimental/session/${id}/log`))
          .split("\n")
          .flatMap((line): { type: string; data: { error?: unknown } }[] =>
            line.startsWith("data: ") ? [JSON.parse(line.slice("data: ".length))] : [],
          )
          .flatMap((event): unknown[] =>
            event.type === "session.execution.failed"
              ? [{ failed: event.data.error }]
              : event.type === "session.execution.succeeded"
                ? ["succeeded"]
                : [],
          )
      })

    const costly = yield* turn("COSTLY", {
      type: "object",
      $defs: { name: { type: "string" } },
      properties: { name: { $ref: "#/$defs/name" } },
      required: ["name"],
    })
    const plain = yield* turn("PLAIN", {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    })

    expect({ costly, plain, asked }).toEqual({
      costly: [{ failed: { type: SessionOutput.UNSUPPORTED_HOST, message: SessionOutput.UNSUPPORTED_HOST_TEXT } }],
      plain: ["succeeded"],
      asked: ["plain", "plain"],
    })
    expect(SessionOutput.UNSUPPORTED_HOST_TEXT).toContain("this host cannot run the schema check in a worker")
  }),
)
