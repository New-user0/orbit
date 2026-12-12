import { describe, expect, test } from "bun:test"
import path from "path"
import { Cause, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { TestClock } from "effect/testing"
import { Agent } from "@orbit/core/agent"
import { Form } from "@orbit/core/form"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { SessionMessage } from "@orbit/core/session/message"
import { WebSearch } from "@orbit/core/websearch"
import { toSessionError } from "@orbit/core/session/to-session-error"
import { Tool } from "@orbit/core/tool"
import { WebSearchTool } from "@orbit/core/tool/plugin/websearch"
import { ToolOutput } from "@orbit/core/tool-output"
import { testEffect } from "./lib/effect"
import { toolIdentity, executeTool, toolDefinitions, toolTraits, waitForTool } from "./lib/tool"
import { agentsKnown, DONT_ASK, inSession, project } from "./lib/permission-mode-transform"
import { TestWebSearch } from "./lib/websearch"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { runProgram } from "./fixture/run-program"
import {
  call,
  expectNotEnabled,
  expectNothingHappened,
  pending,
  sessionID,
  setup,
  setupBare,
  setupReal,
  start,
} from "./tool-websearch-fixture"

const it = testEffect(TestWebSearch.layer)
const real = testEffect(Layer.empty)

describe("WebSearchTool registration", () => {
  it.effect("asserts permission before delegating to WebSearch", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const registry = fixture.registry
      yield* fixture.websearch.select(WebSearch.ID.make("exa"))

      expect(yield* toolTraits(registry, "WebSearch", { query: "effect" })).toMatchObject({
        readOnly: true,
        concurrencySafe: true,
        openWorld: true,
        interruptBehavior: "cancel",
      })
      expect((yield* toolDefinitions(registry)).map((tool) => tool.name)).toEqual(["WebSearch", "Execute"])
      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-search",
            name: "WebSearch",
            input: { query: "effect typescript" },
          },
        }),
      ).toMatchObject({
        status: "completed",
        content: [
          {
            type: "text",
            text: `${WebSearchTool.SOURCES_REMINDER}

## [Search results](https://example.com)\n\nsearch results`,
          },
        ],
      })
      expect(fixture.assertions).toMatchObject([
        {
          sessionID,
          action: "WebSearch",
          resources: ["effect typescript"],
          save: ["*"],
          metadata: { query: "effect typescript" },
        },
      ])
      expect(fixture.websearch.queries).toEqual([
        {
          query: "effect typescript",
          providerID: undefined,
        },
      ])
      expect(fixture.events).toEqual(["permission", "query"])
      expect(fixture.websearch.sessionIDs).toEqual([sessionID])
    }),
  )

  it.effect("keeps normalized results in structured output", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select(WebSearch.ID.make("parallel"))
      fixture.results = [
        {
          url: "https://effect.website",
          title: "Effect",
          content: "parallel results",
          time: { published: Date.parse("2026-07-25T00:00:00.000Z") },
        },
      ]
      const registry = fixture.registry

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-parallel", name: "WebSearch", input: { query: "effect layers" } },
        }),
      ).toEqual({
        status: "completed",
        output: {
          provider: "parallel",
          results: [
            {
              url: "https://effect.website",
              title: "Effect",
              content: "parallel results",
              time: { published: Date.parse("2026-07-25T00:00:00.000Z") },
            },
          ],
        },
        content: [
          {
            type: "text",
            text: `${WebSearchTool.SOURCES_REMINDER}

## [Effect](https://effect.website)\nPublished: 2026-07-25T00:00:00.000Z\n\nparallel results`,
          },
        ],
        metadata: { provider: "parallel" },
      })
    }),
  )

  it.effect("keeps only results from allowed domains and drops blocked ones", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select(WebSearch.ID.make("parallel"))
      fixture.results = ["https://docs.python.org/3/", "https://blog.python.org/x", "https://spam.example.com/"].map(
        (url) => ({ url, title: url, content: "", time: {} }),
      )
      const search = (input: Record<string, unknown>) =>
        executeTool(fixture.registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-domains", name: "WebSearch", input: { query: "python", ...input } },
        }).pipe(
          Effect.map((result) => (result.output as { results: { url: string }[] }).results.map((item) => item.url)),
        )

      expect(yield* search({ allowed_domains: ["python.org"] })).toEqual([
        "https://docs.python.org/3/",
        "https://blog.python.org/x",
      ])
      expect(yield* search({ blocked_domains: ["example.com"] })).toEqual([
        "https://docs.python.org/3/",
        "https://blog.python.org/x",
      ])
      // Domains filter the results only; the provider and the recorded query see just the query.
      expect(fixture.providerInputs).toEqual([{ query: "python" }, { query: "python" }])
      expect(fixture.websearch.queries).toEqual([
        { query: "python", providerID: undefined },
        { query: "python", providerID: undefined },
      ])

      // The model sees only `content`, so the filter must hold there too.
      const filtered = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-domains-content",
          name: "WebSearch",
          input: { query: "python", blocked_domains: ["blog.python.org", "example.com"] },
        },
      })
      const text = (filtered.content?.[0] as { text: string }).text
      expect(text.startsWith(WebSearchTool.SOURCES_REMINDER)).toBe(true)
      expect(text).toContain("https://docs.python.org/3/")
      expect(text).not.toContain("blog.python.org")
      expect(text).not.toContain("spam.example.com")

      const empty = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: "call-domains-empty",
          name: "WebSearch",
          input: { query: "python", allowed_domains: ["nowhere.test"] },
        },
      })
      expect(empty.content).toEqual([{ type: "text", text: WebSearchTool.NO_RESULTS }])
      expect((empty.output as { results: unknown[] }).results).toEqual([])
    }),
  )

  // Refused before permission, a form or a provider: nothing about the call leaves the machine or reaches the person.
  const refusals: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
    ["an empty query", { query: "" }, "tool.input-invalid"],
    ["a one-character query", { query: "x" }, "tool.input-invalid"],
    ["both domain lists", { query: "python", allowed_domains: ["a.test"], blocked_domains: ["b.test"] }, "websearch.invalid"],
  ]
  for (const [label, input, type] of refusals)
    it.effect(`refuses ${label} with ${type} before permission, a form or a provider`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup
        yield* fixture.websearch.select(WebSearch.ID.make("parallel"))
        const result = yield* executeTool(fixture.registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-refused", name: "WebSearch", input },
        })
        expect(result).toMatchObject({ status: "error", error: { type } })
        expect(fixture.events).toEqual([])
        expect(fixture.formRequests).toEqual([])
        expect(fixture.websearch.queries).toEqual([])
      }),
    )

  it.effect("accepts a query of 2 characters and one domain list", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select(WebSearch.ID.make("parallel"))
      const result = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-short", name: "WebSearch", input: { query: "go", allowed_domains: ["example.com"] } },
      })
      expect(result.status).toBe("completed")
    }),
  )

  it.effect("requires a Sources section in the description and starts results with a reminder", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select(WebSearch.ID.make("exa"))
      const definition = (yield* toolDefinitions(fixture.registry)).find((tool) => tool.name === "WebSearch")
      expect(definition?.description).toContain('"Sources:" list')
      expect(definition?.description).toContain("allowed_domains")
      expect(definition?.description).toContain("blocked_domains")
      expect(definition?.description).toContain(String(new Date().getFullYear()))
      const result = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-sources", name: "WebSearch", input: { query: "effect" } },
      })
      expect(result.content).toMatchObject([{ type: "text" }])
      const text = (result.content?.[0] as { text: string }).text
      expect(text.startsWith(WebSearchTool.SOURCES_REMINDER)).toBe(true)
      expect(WebSearchTool.SOURCES_REMINDER).toContain('"Sources:"')
      expect(definition?.description).toContain('"Sources:"')

      // An oversized result reaches the model as the head of its text in the saved-result wrapper, so the reminder must
      // lead it.
      fixture.results = Array.from({ length: 30 }, (_, i) => ({
        url: `https://example.com/${i}`,
        title: `Result ${i}`,
        content: "line\n".repeat(20),
        time: {},
      }))
      const large = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-large", name: "WebSearch", input: { query: "effect" } },
      })
      const head = ToolOutput.preview((large.content?.[0] as { text: string }).text)
      expect(head.more).toBe(true)
      expect(head.text).toContain("A reply that relies on these results")
    }),
  )

  it.effect("uses the concise no-results fallback", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select(WebSearch.ID.make("exa"))
      fixture.results = []
      const registry = fixture.registry

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-empty", name: "WebSearch", input: { query: "nothing" } },
        }),
      ).toMatchObject({
        status: "completed",
        content: [{ type: "text", text: WebSearchTool.NO_RESULTS }],
      })
      expect(WebSearchTool.NO_RESULTS).not.toContain("Sources")
    }),
  )

  it.effect("asks once and uses the default provider when web search is first enabled", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      fixture.formResponse = { status: "answered", answer: { choice: "allow" } }
      const registry = fixture.registry

      const first = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-enable", name: "WebSearch", input: { query: "effect" } },
      })
      expect(first.status).toBe("completed")
      expect(["exa", "parallel"]).toContain(first.metadata?.provider)
      expect(fixture.websearch.sessionIDs).toEqual([sessionID, sessionID])
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe("random")
      expect(fixture.websearch.queries).toHaveLength(2)
      expect(fixture.formRequests).toEqual([
        {
          sessionID,
          title: "Web Search",
          metadata: { kind: "websearch.provider" },
          fields: [
            {
              key: "choice",
              description: "Allow Orbit to search the web for up-to-date information?",
              type: "string",
              required: true,
              custom: false,
              options: [
                {
                  value: "allow",
                  label: "Allow search via Exa, Parallel",
                },
                {
                  value: "choose",
                  label: "Choose another provider",
                },
                { value: "disable", label: "Disable web search" },
              ],
            },
          ],
        },
      ])

      const second = yield* executeTool(registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-enabled", name: "WebSearch", input: { query: "effect schema" } },
      })
      expect(second.status).toBe("completed")
      expect(["exa", "parallel"]).toContain(second.metadata?.provider)
      expect(second.metadata?.provider).toBe(first.metadata?.provider)
      expect(fixture.formRequests).toHaveLength(1)
      expect(fixture.websearch.queries).toHaveLength(3)
    }),
  )

  it.effect("honors automatic consent when the configured provider is unavailable", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.transform((editor) => editor.default.set(WebSearch.ID.make("missing")))
      fixture.formResponse = { status: "answered", answer: { choice: "allow" } }
      const result = yield* executeTool(fixture.registry, {
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-missing", name: "WebSearch", input: { query: "effect" } },
      })
      expect(result.status).toBe("completed")
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe("random")
      expect(result.metadata?.provider).toBe(
        (yield* fixture.websearch.query({ query: "next" }, { sessionID })).providerID,
      )
      expect(fixture.formRequests).toHaveLength(1)
    }),
  )

  it.effect("asks a second form when choosing another provider", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      fixture.formResponses.push(
        { status: "answered", answer: { choice: "choose" } },
        { status: "answered", answer: { provider: "parallel" } },
      )
      const registry = fixture.registry

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-choose", name: "WebSearch", input: { query: "effect" } },
        }),
      ).toMatchObject({ status: "completed", metadata: { provider: "parallel" } })
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe(WebSearch.ID.make("parallel"))
      expect(fixture.websearch.queries).toHaveLength(2)
      expect(fixture.websearch.queries[1]?.providerID).toBe(WebSearch.ID.make("parallel"))
      expect(fixture.formRequests[1]).toEqual({
        sessionID,
        title: "Choose a web search provider",
        metadata: { kind: "websearch.provider" },
        fields: [
          {
            key: "provider",
            description: "Choose a provider for web search.",
            type: "string",
            required: true,
            custom: false,
            options: [
              { value: "exa", label: "Exa" },
              { value: "parallel", label: "Parallel" },
            ],
          },
        ],
      })
    }),
  )

  it.effect("shares provider consent across concurrent searches", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      fixture.formResponse = { status: "answered", answer: { choice: "allow" } }
      fixture.formWait = fixture.websearch.wait(5)
      const registry = fixture.registry

      const results = yield* Effect.all(
        Array.from({ length: 5 }, (_, index) =>
          executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `call-concurrent-${index}`,
              name: "WebSearch",
              input: { query: `effect ${index}` },
            },
          }),
        ),
        { concurrency: "unbounded" },
      )

      expect(results.every((item) => item.status === "completed")).toBe(true)
      expect(fixture.formRequests).toHaveLength(1)
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe("random")
    }),
  )

  it.effect("persists the choice to disable web search", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      fixture.formResponse = { status: "answered", answer: { choice: "disable" } }
      const registry = fixture.registry

      expect(
        yield* executeTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "call-disable", name: "WebSearch", input: { query: "effect" } },
        }),
      ).toMatchObject({ status: "error", error: { type: "websearch.not-enabled" } })
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe(false)
      expect(yield* fixture.websearch.default().pipe(Effect.flip)).toBeInstanceOf(WebSearch.DisabledError)
      expect(fixture.websearch.queries).toHaveLength(1)
    }),
  )

  it.effect("keeps provider progress, output, and metadata accurate across automatic failover", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select("random")
      const first = (yield* fixture.websearch.query({ query: "seed" }, { sessionID })).providerID
      yield* fixture.websearch.transform((editor) =>
        editor.add({
          id: first,
          name: first,
          execute: () => Effect.fail(TestWebSearch.httpError()),
        }),
      )
      const progress: Tool.Metadata[] = []
      const tools = yield* fixture.registry.snapshot()
      const result = yield* tools.execute({
        sessionID,
        ...toolIdentity,
        call: { type: "tool-call", id: "call-failover", name: "WebSearch", input: { query: "effect" } },
        progress: (metadata) =>
          Effect.sync(() => {
            progress.push(metadata)
          }),
      })
      const replacement = WebSearch.ID.make(first === "exa" ? "parallel" : "exa")
      expect(progress).toEqual([{ provider: first }, { provider: replacement }])
      expect(result).toMatchObject({
        output: { provider: replacement, results: fixture.results },
        metadata: { provider: replacement },
      })
      expect(fixture.formRequests).toEqual([])
      expect((yield* fixture.websearch.query({ query: "next" }, { sessionID })).providerID).toBe(replacement)
    }),
  )

  it.effect("does not reopen consent when all automatic providers are cooling down", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      yield* fixture.websearch.select("random")
      fixture.error = TestWebSearch.httpError()
      const tools = yield* fixture.registry.snapshot()
      yield* Effect.forEach(["first", "cooling"], (query) =>
        Effect.gen(function* () {
          const error = yield* tools
            .execute({
              sessionID,
              ...toolIdentity,
              call: { type: "tool-call", id: `call-${query}`, name: "WebSearch", input: { query } },
            })
            .pipe(Effect.flip)
          expect(toSessionError(error)).toEqual({
            type: "tool.execution",
            message: "Web search rate limited (HTTP 429)",
          })
          expect(error.metadata).toMatchObject({ provider: expect.stringMatching(/^(exa|parallel)$/) })
        }),
      )
      expect(fixture.events.filter((event) => event === "query")).toHaveLength(2)
      expect(fixture.formRequests).toEqual([])
    }),
  )

  it.effect("reports safe HTTP failures with the attempted provider", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      const registry = fixture.registry
      const tools = yield* registry.snapshot()
      yield* fixture.websearch.select(WebSearch.ID.make("exa"))

      yield* Effect.forEach(
        [
          { status: 403, message: "Web search request failed (HTTP 403)" },
          { status: 429, message: "Web search rate limited (HTTP 429)" },
          { status: 401, message: "Web search authentication failed (HTTP 401)" },
        ],
        ({ status, message }, index) =>
          Effect.gen(function* () {
            fixture.error = TestWebSearch.httpError(status, undefined, "https://mcp.exa.ai/mcp?exaApiKey=secret")
            const progress: Tool.Metadata[] = []
            const error = yield* tools
              .execute({
                sessionID,
                ...toolIdentity,
                call: {
                  type: "tool-call",
                  id: `call-http-${index}`,
                  name: "WebSearch",
                  input: { query: "effect" },
                },
                progress: (metadata) => Effect.sync(() => progress.push(metadata)),
              })
              .pipe(Effect.flip)

            const sessionError = toSessionError(error)
            expect(sessionError).toEqual({ type: "tool.execution", message })
            expect(sessionError.message).not.toContain("secret")
            expect(error.metadata).toEqual({ provider: "exa" })
            expect(progress).toEqual([{ provider: "exa" }])
          }),
        { discard: true },
      )
    }),
  )
})

describe("WebSearchTool consent stays a user decision", () => {
  it.effect("fails not-enabled when the first form is cancelled, with or without a message", () =>
    Effect.gen(function* () {
      for (const options of [undefined, { message: "no thanks" }]) {
        const fixture = yield* setupReal
        const progress: unknown[] = []
        const started = yield* start(fixture, "call-cancel", progress)
        yield* fixture.forms.cancel(started.form.id, options)
        expectNotEnabled(yield* Fiber.join(started.fiber))
        yield* expectNothingHappened(fixture, progress)
      }
    }),
  )

  it.effect("fails not-enabled when the provider form is cancelled after choosing another provider", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const progress: unknown[] = []
      const started = yield* start(fixture, "call-choose", progress)
      yield* fixture.forms.reply({ id: started.form.id, answer: { choice: "choose" } })
      yield* fixture.forms.cancel((yield* pending(fixture, [started.form.id])).id)
      expectNotEnabled(yield* Fiber.join(started.fiber))
      yield* expectNothingHappened(fixture, progress)
    }),
  )

  it.effect("fails not-enabled when the form service closes while the form is pending", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const started = yield* start(fixture, "call-close")
      yield* fixture.forms.close
      expectNotEnabled(yield* Fiber.join(started.fiber))
      yield* expectNothingHappened(fixture)
    }),
  )

  it.effect("fails not-enabled when the form cannot be created", () =>
    Effect.gen(function* () {
      const fixture = yield* setup
      fixture.formWait = Effect.fail(new Form.InvalidFormError({ message: "refused" }))
      const tools = yield* fixture.registry.snapshot()
      expectNotEnabled(yield* tools.execute(call("call-invalid")).pipe(Effect.flip))
      yield* expectNothingHappened(fixture)
    }),
  )

  it.effect("keeps an interrupt an interrupt and cancels the form", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const tools = yield* fixture.registry.snapshot()
      const fiber = yield* tools.execute(call("call-interrupt")).pipe(Effect.forkChild)
      const form = yield* pending(fixture)
      yield* Fiber.interrupt(fiber)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
      expect(yield* fixture.forms.state(form.id)).toMatchObject({ status: "cancelled" })
      yield* expectNothingHappened(fixture)
    }),
  )

  it.effect("asks again on the next call, because a cancel is not remembered", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const first = yield* start(fixture, "call-first")
      yield* fixture.forms.cancel(first.form.id)
      expectNotEnabled(yield* Fiber.join(first.fiber))
      const second = yield* start(fixture, "call-second")
      expect(second.form.id).not.toBe(first.form.id)
      yield* fixture.forms.cancel(second.form.id)
      expectNotEnabled(yield* Fiber.join(second.fiber))
      yield* expectNothingHappened(fixture)
    }),
  )

  it.effect("fails both concurrent calls when the form is cancelled", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const tools = yield* fixture.registry.snapshot()
      const fibers = yield* Effect.forEach(["a", "b"], (id) =>
        tools.execute(call(`call-${id}`, `query ${id}`)).pipe(Effect.flip, Effect.forkChild),
      )
      const first = yield* pending(fixture)
      yield* fixture.forms.cancel(first.id)
      const second = yield* pending(fixture, [first.id])
      yield* fixture.forms.cancel(second.id)
      yield* Effect.forEach(fibers, (fiber) => Fiber.join(fiber).pipe(Effect.map(expectNotEnabled)))
      yield* expectNothingHappened(fixture)
    }),
  )

  it.effect("still stores and queries when the user allows", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const tools = yield* fixture.registry.snapshot()
      const fiber = yield* tools.execute(call("call-allow")).pipe(Effect.forkChild)
      const form = yield* pending(fixture)
      yield* fixture.forms.reply({ id: form.id, answer: { choice: "allow" } })
      yield* Fiber.join(fiber)
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe("random")
      expect(fixture.events.filter((event) => event === "query")).toHaveLength(1)
    }),
  )

  // clients-ux-52 T11 (FU-M3-109, D5): an interactive client shows the consent form until the person answers it, as the
  // reference waits; only unattended doors (`orb run`, stream-json, flow and eval) refuse it, and they cancel it at once.
  // The client here answers after 70 s of fake time. Mutation: the one-minute timeout on the consent wait, which cancels
  // the form first, so the answer is refused as already settled and nothing is searched.
  it.effect(
    "an interactive consent form waits",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        const tools = yield* fixture.registry.snapshot()
        const fiber = yield* tools.execute(call("call-wait")).pipe(Effect.forkChild)
        const form = yield* pending(fixture)
        yield* TestClock.adjust("70 seconds")
        expect(yield* fixture.forms.state(form.id)).toMatchObject({ status: "pending" })
        const replied = yield* fixture.forms.reply({ id: form.id, answer: { choice: "allow" } }).pipe(Effect.exit)
        expect(Exit.isSuccess(replied)).toBe(true)
        yield* Fiber.join(fiber).pipe(Effect.timeout("200 millis"), TestClock.withLive, Effect.orDie)
        expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe("random")
        expect(fixture.events.filter((event) => event === "query")).toHaveLength(1)
      }),
    CORE_STALL_LIMIT,
  )

  // Now that a shown form has no time limit, a form one session leaves open must not hold another session's search: each
  // session waits only on its own form, which its own client (or a flow run, which cancels it at once) settles. The row
  // (tool-websearch-sessions.child.ts) runs in a child process that is killed at a deadline, so neither session's wait
  // can hang this run, even one that blocks its process. Mutation: one consent wait for the whole process (a single
  // module semaphore, as before, or `RcMap.get(selections, "all")`), and B's call waits on A's form and never opens one,
  // so the child's `pending` for B finds none and the child fails.
  test(
    "a session's pending consent form does not hold another session's search",
    async () => {
      const child = await runProgram([process.execPath, "test", "./test/tool-websearch-sessions.child.ts"], {
        cwd: path.join(import.meta.dir, ".."),
        deadline: CORE_STALL_LIMIT - 10_000,
      })
      const log = child.stdout.toString() + child.stderr.toString()
      expect({ code: child.exitCode, passed: /\b1 pass\b/.test(log), log: child.success ? "" : log }).toEqual({
        code: 0,
        passed: true,
        log: "",
      })
    },
    CORE_STALL_LIMIT,
  )

  it.effect("still stores false when the user disables", () =>
    Effect.gen(function* () {
      const fixture = yield* setupReal
      const started = yield* start(fixture, "call-disable-real")
      yield* fixture.forms.reply({ id: started.form.id, answer: { choice: "disable" } })
      yield* Fiber.join(started.fiber)
      expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe(false)
      expect(fixture.events.filter((event) => event === "query")).toHaveLength(0)
    }),
  )
})

// sweep-m6-b-web-tools T1 (FU-M3-107, class 13). Every refusal before a search is sent reaches each client as
// `websearch.not-enabled`, with a fixed text that never repeats the model's query (marker `marker-q-7f3`), and the raw
// failure is already coded, so no layer has to unwrap it. A don't-ask root refuses before any form with the refusal of
// `Permission.consult` as it is. A search that was sent and failed keeps `tool.execution` and its HTTP text. Each row is
// a WebSearch call through the tool registry with the real Form service; Permission allows the query as the default
// rules do, and the don't-ask row runs the real Permission and mode services over a real repository. Mutations: drop the
// `DisabledError` mapping (the Disable rows fail); rewrap a `BlockedError` (the don't-ask row fails).
describe("WebSearchTool refusals", () => {
  const marker = "marker-q-7f3"
  // Read by name, so this file typechecks before the fixed text exists.
  const texts: { readonly NOT_ENABLED: string; readonly DISABLED?: string } = WebSearchTool
  type Fixture = Effect.Success<typeof setupReal>
  const refusal = (fixture: Fixture, id: string) =>
    fixture.registry.snapshot().pipe(
      Effect.flatMap((tools) => tools.execute(call(id, marker))),
      Effect.flip,
      Effect.map((error) => ({ error, session: toSessionError(error) })),
    )
  const expectFixed = (failure: Effect.Success<ReturnType<typeof refusal>>) => {
    expect({ code: failure.error.code, type: failure.session.type }).toEqual({
      code: Tool.ErrorCode.WebSearchNotEnabled,
      type: "websearch.not-enabled",
    })
    expect(failure.error.message).not.toContain(marker)
    expect(failure.session.message).not.toContain(marker)
  }

  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: the consent form answered Disable",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        const fiber = yield* refusal(fixture, "call-disable").pipe(Effect.forkChild)
        yield* fixture.forms.reply({ id: (yield* pending(fixture)).id, answer: { choice: "disable" } })
        const failure = yield* Fiber.join(fiber)
        expectFixed(failure)
        expect(texts.DISABLED).toBeDefined()
        expect(failure.session.message).toBe(texts.DISABLED ?? "")
        expect(texts.DISABLED).toContain("websearch")
        expect(yield* fixture.kv.get(WebSearch.ProviderKey)).toBe(false)
        expect(fixture.events.filter((event) => event === "query")).toHaveLength(0)
      }),
  )

  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: a call after Disable was stored",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        yield* fixture.websearch.select(false)
        const failure = yield* refusal(fixture, "call-disabled")
        expectFixed(failure)
        expect(failure.session.message).toBe(texts.DISABLED ?? "")
        expect(yield* fixture.forms.list({ sessionID })).toEqual([])
        expect(fixture.events.filter((event) => event === "query")).toHaveLength(0)
      }),
  )

  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: no search provider loaded",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupBare
        const failure = yield* refusal(fixture, "call-bare")
        expectFixed(failure)
        expect(failure.session.message).toBe(WebSearchTool.UNAVAILABLE)
        expect(yield* fixture.forms.list({ sessionID })).toEqual([])
      }),
  )

  // The provider was offered when the forms were built and is gone by the time the search runs.
  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: the chosen provider is gone before the search",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        const scope = yield* Scope.make()
        yield* fixture.websearch
          .transform((editor) =>
            editor.add({ id: WebSearch.ID.make("gone"), name: "Gone", execute: () => Effect.succeed([]) }),
          )
          .pipe(Effect.provideService(Scope.Scope, scope))
        const fiber = yield* refusal(fixture, "call-gone").pipe(Effect.forkChild)
        const first = yield* pending(fixture)
        yield* fixture.forms.reply({ id: first.id, answer: { choice: "choose" } })
        const second = yield* pending(fixture, [first.id])
        yield* Scope.close(scope, Exit.void)
        yield* fixture.forms.reply({ id: second.id, answer: { provider: "gone" } })
        const failure = yield* Fiber.join(fiber)
        expectFixed(failure)
        expect(failure.session.message).toBe(WebSearchTool.UNAVAILABLE)
        expect(failure.session.message).not.toContain("gone")
        expect(fixture.events.filter((event) => event === "query")).toHaveLength(0)
      }),
  )

  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: control, the consent form cancelled",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        const fiber = yield* refusal(fixture, "call-cancel").pipe(Effect.forkChild)
        yield* fixture.forms.cancel((yield* pending(fixture)).id)
        const failure = yield* Fiber.join(fiber)
        expectNotEnabled(failure.error)
        expectFixed(failure)
      }),
  )

  it.effect(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: control, HTTP 429 from the provider",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupReal
        yield* fixture.websearch.select(WebSearch.ID.make("exa"))
        fixture.error = TestWebSearch.httpError(429)
        const failure = yield* refusal(fixture, "call-429")
        expect(failure.error.code).toBeUndefined()
        expect(failure.session).toEqual({ type: "tool.execution", message: "Web search rate limited (HTTP 429)" })
        expect(fixture.events.filter((event) => event === "query")).toHaveLength(1)
      }),
  )

  // A root session in don't-ask, before any provider is chosen: `Permission.consult` refuses before the consent form,
  // and that refusal reaches the client as it is, with its own type and text.
  real.live(
    "fails every refusal as websearch.not-enabled with fixed text that never repeats the query: a don't-ask root keeps its own refusal",
    () =>
      Effect.gen(function* () {
        const setup = yield* project()
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const root = (yield* sessions.create({ location: setup.location, permissionMode: "dont-ask" })).id
          yield* agentsKnown(root, ["build"])
          const queried: string[] = []
          const failure = yield* inSession(
            root,
            Effect.gen(function* () {
              // A provider that is offered but not chosen, so the first search would ask the person which may receive it.
              const websearch = yield* WebSearch.Service
              yield* websearch.transform((editor) =>
                editor.add({
                  id: WebSearch.ID.make("probe"),
                  name: "Probe",
                  execute: (input) => Effect.sync(() => void queried.push(input.query)).pipe(Effect.as([])),
                }),
              )
              const registry = yield* Tool.Service
              yield* waitForTool(registry, "WebSearch").pipe(Effect.orDie)
              const tools = yield* registry.snapshot(undefined, root)
              const error = yield* tools
                .execute({
                  sessionID: root,
                  agent: Agent.ID.make("build"),
                  messageID: SessionMessage.ID.make("msg_websearch_refusal"),
                  call: { type: "tool-call", id: "call-dont-ask", name: "WebSearch", input: { query: marker } },
                })
                .pipe(Effect.flip)
              const forms = yield* Form.Service
              return { error, forms: yield* forms.list({ sessionID: root }) }
            }),
          )
          expect(failure.forms).toEqual([])
          expect(queried).toEqual([])
          expect(failure.error.error).toBeInstanceOf(Permission.BlockedError)
          expect(failure.error.message).toBe(Permission.dontAskMessage("WebSearch"))
          expect(failure.error.message).toMatch(DONT_ASK)
          expect(failure.error.message).not.toContain(marker)
          expect(toSessionError(failure.error)).toEqual({
            type: "permission.rejected",
            message: Permission.dontAskMessage("WebSearch"),
          })
        }).pipe(Effect.provide(setup.stack))
      }),
    CORE_STALL_LIMIT,
  )
})
