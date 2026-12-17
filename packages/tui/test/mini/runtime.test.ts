import { createFetch } from "../fixture/tui-client"
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { Orbit } from "@orbit/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import type { LifecycleInput } from "../../src/mini/runtime.lifecycle"
import type { FooterEvent, MiniHost } from "../../src/mini/types"
import { catalogModel, catalogProvider, stubCatalogLists } from "./fixture/catalog"
import { createFooterApiFixture } from "./fixture/footer-api"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { modeServer } from "../fixture/permission-mode"

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function ok<T>(data: T) {
  return Promise.resolve(data)
}

function host(): MiniHost {
  return {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write() {} },
    stderr: { write() {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: {
      sigint: { subscribe: () => () => {} },
      sigusr2: { subscribe: () => () => {} },
    },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async () => undefined,
      saveVariant: async () => {},
    },
  }
}

function footer(events: FooterEvent[] = []) {
  return createFooterApiFixture({ events }).api
}

afterEach(() => {
  mock.restore()
})

describe("run interactive runtime", () => {
  test("resolves the default model reactively without blocking catalog startup", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const events: FooterEvent[] = []
    const ui = createFooterApiFixture({ events })
    const api = ui.api
    const selected = defer<Awaited<ReturnType<typeof sdk.model.default>>>()
    const catalogLoaded = defer<void>()
    const defaultModelReloaded = defer<void>()
    const modelShown = defer<void>()
    const turnStarted = defer<void>()
    const model = catalogModel({
      id: "resolved",
      providerID: "test",
      name: "Resolved Model",
      variants: ["low", "high"],
    })
    let lifecycle!: LifecycleInput
    let turnAgent: string | undefined
    let turnModel: { providerID: string; modelID: string } | undefined
    let refreshCatalog: (() => Promise<unknown>) | undefined
    stubCatalogLists(sdk, {
      providers: [catalogProvider("test", "Test Provider")],
      models: [model],
    })
    let defaultModelCalls = 0
    const defaultModel = spyOn(sdk.model, "default").mockImplementation(() => {
      defaultModelCalls++
      if (defaultModelCalls === 2) defaultModelReloaded.resolve()
      return selected.promise
    })
    const emit = api.event.bind(api)
    api.event = (event) => {
      emit(event)
      if (event.type === "model") modelShown.resolve()
    }

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            refreshCatalog = () => Promise.resolve(input.onCatalogRefresh?.())
            await refreshCatalog()
            catalogLoaded.resolve()
            return {
              runPromptTurn: async (input) => {
                turnAgent = input.agent
                turnModel = input.model
                turnStarted.resolve()
                api.close()
              },
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    await catalogLoaded.promise
    expect(events.some((event) => event.type === "model")).toBe(false)
    await refreshCatalog?.()
    expect(defaultModel).toHaveBeenCalledTimes(1)
    selected.resolve({
      location: { directory: "/tmp" },
      data: model,
    })
    await defaultModelReloaded.promise
    await modelShown.promise
    expect(events).toContainEqual({
      type: "model",
      model: "Resolved Model · Test Provider",
      selection: { providerID: "test", modelID: "resolved" },
    })
    expect(lifecycle.onCycleVariant?.()).toMatchObject({ status: "variant low", variant: "low" })
    lifecycle.onAgentSelect?.("review")
    await ui.promptReady
    expect(ui.submit("hello")).toBe(true)
    await turnStarted.promise
    expect(turnAgent).toBe("review")
    expect(turnModel).toEqual({ providerID: "test", modelID: "resolved" })
    await task
  })

  test("hands the transport's events to the lifecycle's attention observer", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const api = footer()
    const observed: string[] = []
    stubCatalogLists(sdk)
    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          observe: (event) => observed.push(event.type),
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            input.onEvent?.({
              id: "evt_1",
              created: 0,
              type: "permission.asked",
              data: { id: "per_1", sessionID: "ses_root", action: "read", resources: [] },
            } as Parameters<NonNullable<typeof input.onEvent>>[0])
            api.close()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )
    await task
    expect(observed).toEqual(["permission.asked"])
  })

  test("routes form responses to their owners with global location and local settlement", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const api = footer()
    const streamStarted = defer<void>()
    let lifecycle!: LifecycleInput
    const settled: Array<{ sessionID: string; formID: string }> = []
    stubCatalogLists(sdk)
    const reply = spyOn(sdk.session.form, "reply").mockImplementation(() => ok(undefined))

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: { providerID: "test", modelID: "model" },
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async () => {
            streamStarted.resolve()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              settleForm: (sessionID: string, formID: string) => settled.push({ sessionID, formID }),
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )
    await streamStarted.promise

    await lifecycle.onFormReply({
      sessionID: "global",
      formID: "frm_global",
      answer: { value: "yes" },
      location: { directory: "/remote work" },
    })
    expect(reply).toHaveBeenCalledWith(
      {
        sessionID: "global",
        formID: "frm_global",
        answer: { value: "yes" },
        location: { directory: "/remote work" },
      },
      {
        headers: {
          "x-orbit-directory": "%2Fremote%20work",
        },
      },
    )
    expect(settled).toEqual([{ sessionID: "global", formID: "frm_global" }])

    reply.mockImplementationOnce(() => Promise.reject({ _tag: "FormInvalidAnswerError", message: "Invalid answer" }))
    await expect(
      lifecycle.onFormReply({ sessionID: "ses_child", formID: "frm_invalid", answer: { value: 3 } }),
    ).rejects.toEqual({ _tag: "FormInvalidAnswerError", message: "Invalid answer" })
    expect(settled.some((item) => item.formID === "frm_invalid")).toBe(false)

    api.close()
    await task
  })

  // clients-ux-27: the lifecycle's away-summary request reaches the recap route for Mini's session, with its signal, and
  // the session's running state read by the transport reaches the lifecycle.
  test("asks the recap route for its own session and hands the lifecycle its running state", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const api = footer()
    const streamStarted = defer<void>()
    let lifecycle!: LifecycleInput
    let onActive: ((active: boolean) => void) | undefined
    const running: boolean[] = []
    stubCatalogLists(sdk)
    const recap = spyOn(sdk.session, "recap").mockImplementation(() => ok({ recorded: true }))

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: { providerID: "test", modelID: "model" },
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
            setRunning: (active) => running.push(active),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            onActive = input.onActive
            streamStarted.resolve()
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              settleForm: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )
    await streamStarted.promise

    const signal = new AbortController().signal
    await lifecycle.recap?.(signal)
    expect(recap).toHaveBeenCalledWith({ sessionID: "ses_root" }, { signal })
    onActive?.(true)
    expect(running).toEqual([true])

    api.close()
    await task
  })

  // clients-ux-37: the lifecycle's next-prompt request reaches the suggestion route for the session it names, with its
  // signal, and hands back the route's answer.
  test("asks the suggestion route for the session the lifecycle names", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const api = footer()
    const lifecycleStarted = defer<void>()
    let lifecycle!: LifecycleInput
    stubCatalogLists(sdk)
    const answer = { suggestion: "run the tests" }
    const suggestion = spyOn(sdk.session.assist, "suggestion").mockImplementation(() => ok(answer))

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: { providerID: "test", modelID: "model" },
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async (input) => {
          lifecycle = input
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async () => ({
            runPromptTurn: async () => {},
            admitPromptTurn: async () => {},
            waitForIdle: async () => {},
            interruptActiveTurn: async () => {},
            selectSubagent: () => {},
            replayOnResize: async () => false,
            close: async () => {},
          }),
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )
    await lifecycleStarted.promise

    const signal = new AbortController().signal
    expect(await lifecycle.suggestion?.("ses_next", signal)).toBe(answer)
    expect(suggestion).toHaveBeenCalledWith({ sessionID: "ses_next" }, { signal })

    api.close()
    await task
  })

  test("sends the text after /compact to the compact route as its instructions", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const ui = createFooterApiFixture()
    stubCatalogLists(sdk)
    const compacted = defer<void>()
    const compact = spyOn(sdk.session, "compact").mockImplementation(() => {
      compacted.resolve()
      return ok({ id: "inb_1" } as never)
    })

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: { providerID: "test", modelID: "model" },
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: { providerID: "test", modelID: "model" },
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
          setRunning: () => {},
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async () => ({
            runPromptTurn: async () => {},
            admitPromptTurn: async () => {},
            waitForIdle: async () => {},
            interruptActiveTurn: async () => {},
            selectSubagent: () => {},
            settleForm: () => {},
            replayOnResize: async () => false,
            close: async () => {},
          }),
          formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
        }),
      },
    )
    await ui.promptReady
    ui.submit("/compact focus on tests")
    await compacted.promise

    expect(compact).toHaveBeenCalledTimes(1)
    expect(compact.mock.calls[0]?.[0]).toEqual({ sessionID: "ses_root", instructions: "focus on tests" })

    ui.api.close()
    await task
  })

  test("resolves the deferred session only after first paint", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const api = footer()
    let resolved = 0
    api.idle = () => painted.promise
    stubCatalogLists(sdk)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => {
          resolved++
          api.close()
          return {
            sessionID: "ses-deferred",
            sessionTitle: "Deferred",
            location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
            agent: "build",
            model: { providerID: "openai", modelID: "gpt-5" },
            variant: undefined,
            resume: false,
          }
        },
        agent: "build",
        model: { providerID: "openai", modelID: "gpt-5" },
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async () => {
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
      },
    )

    await lifecycleStarted.promise
    expect(resolved).toBe(0)
    painted.resolve()
    await task
    expect(resolved).toBe(1)
  })

  test("restores deferred session history and model after first paint", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const events: FooterEvent[] = []
    const titles: Array<string | undefined> = []
    const api = footer(events)
    api.idle = () => painted.promise
    const event = api.event
    api.event = (value) => {
      event(value)
      if (value.type === "model") api.close()
    }
    spyOn(sdk.session, "get").mockImplementation(
      () =>
        ok({
          id: "ses-resume",
          projectID: "pro-1",
          title: "Resume",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, updated: 1 },
          location: { directory: "/tmp" },
          model: { providerID: "openai", id: "gpt-5", variant: "high" },
        }) as never,
    )
    spyOn(sdk.message, "list").mockImplementation(
      () =>
        ok({
          data: [{ id: "msg-user", type: "user", text: "previous prompt", time: { created: 1 } }],
          cursor: {},
        }) as never,
    )
    stubCatalogLists(sdk, {
      providers: [catalogProvider("openai", "OpenAI")],
      models: [
        catalogModel({
          id: "gpt-5",
          providerID: "openai",
          name: "Little Frank",
          variants: ["high"],
        }),
      ],
    })

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses-resume",
          sessionTitle: "Resume",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "review",
          model: { providerID: "openai", modelID: "gpt-5" },
          variant: "high",
          resume: true,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async () => {
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: (title) => titles.push(title),
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
      },
    )

    await lifecycleStarted.promise
    expect(sdk.session.get).not.toHaveBeenCalled()
    painted.resolve()
    await task

    expect(events).toContainEqual({
      type: "history",
      history: [{ text: "previous prompt", parts: [] }],
    })
    expect(events).toContainEqual({ type: "agent", agent: "review" })
    expect(titles).toEqual(["Resume"])
    expect(events).toContainEqual({
      type: "model",
      model: "Little Frank · OpenAI · high",
      selection: { providerID: "openai", modelID: "gpt-5" },
    })
  })

  test("aborts deferred resume history on close and uses the cached exit title", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const painted = defer<void>()
    const readsStarted = defer<void>()
    const api = footer()
    api.idle = () => painted.promise
    let reads = 0
    let aborted = 0
    let closedTitle: string | undefined
    const pending = (signal: AbortSignal | undefined) =>
      new Promise<never>((_resolve, reject) => {
        reads++
        if (reads === 2) readsStarted.resolve()
        signal?.addEventListener(
          "abort",
          () => {
            aborted++
            reject(new Error("resume history aborted"))
          },
          { once: true },
        )
      })
    const messages = spyOn(sdk.message, "list").mockImplementation(
      (_request, options) => pending(options?.signal) as never,
    )
    const session = spyOn(sdk.session, "get").mockImplementation(
      (_request, options) => pending(options?.signal) as never,
    )
    stubCatalogLists(sdk)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses-resume-abort",
          sessionTitle: "Cached title",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: true,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
        thinking: false,
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: async (input) => {
            closedTitle = input.sessionTitle
          },
        }),
      },
    )

    painted.resolve()
    await readsStarted.promise
    api.close()
    await task

    expect(aborted).toBe(2)
    expect(messages).toHaveBeenCalledWith(
      { sessionID: "ses-resume-abort", limit: 200, order: "desc" },
      { signal: expect.any(AbortSignal) },
    )
    expect(session).toHaveBeenCalledTimes(1)
    expect(session).toHaveBeenCalledWith({ sessionID: "ses-resume-abort" }, { signal: expect.any(AbortSignal) })
    expect(closedTitle).toBe("Cached title")
  })

  test("adopts deferred target placement and supplied TUI config", async () => {
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch().fetch })
    const lifecycleStarted = defer<void>()
    const painted = defer<void>()
    const api = footer()
    api.idle = () => painted.promise
    let targets = 0
    let getDirectory: (() => string) | undefined
    let findFiles: ((query: string) => Promise<string[]>) | undefined
    let transportLocation: unknown
    let runtimeConfig: LifecycleInput["tuiConfig"] | undefined
    const tuiConfig = createTuiResolvedConfig({ keybinds: { "variant.cycle": "ctrl+g" } })
    const catalogs = stubCatalogLists(sdk, {
      location: { directory: "/session", workspaceID: "work-1" },
    })
    const fileFind = spyOn(sdk.file, "find").mockResolvedValue({
      location: {
        directory: "/session",
        workspaceID: "work-1",
        project: { id: "pro-1", directory: "/session", canonical: "/session" },
      },
      data: [{ path: "src/index.ts", type: "file" }],
    } as never)

    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/launch",
        target: async () => {
          targets++
          return {
            sessionID: "ses-target",
            location: {
              directory: "/session",
              workspaceID: "work-1",
              project: { id: "location-project", directory: "/session", canonical: "/session" },
            },
            agent: "review",
            model: { providerID: "openai", modelID: "gpt-5" },
            variant: "high",
            resume: false,
          }
        },
        agent: undefined,
        model: undefined,
        variant: undefined,
        files: [],
        tuiConfig,
      },
      {
        createRuntimeLifecycle: async (input) => {
          getDirectory = input.getDirectory
          findFiles = input.findFiles
          runtimeConfig = input.tuiConfig
          lifecycleStarted.resolve()
          return {
            footer: api,
            onResize: () => () => {},
            refreshTheme: () => {},
            setTitle: () => {},
            resetForReplay: () => Promise.resolve(),
            close: () => Promise.resolve(),
          }
        },
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            transportLocation = input.location
            await findFiles?.("index")
            setTimeout(() => input.footer.close(), 0)
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )

    await lifecycleStarted.promise
    expect(targets).toBe(0)
    expect(getDirectory?.()).toBe("/launch")
    painted.resolve()
    await task

    const query = { location: { directory: "/session" } }
    expect(getDirectory?.()).toBe("/session")
    if (!runtimeConfig) throw new Error("runtime lifecycle did not receive TUI config")
    expect(await runtimeConfig).toBe(tuiConfig)
    expect(transportLocation).toMatchObject({ directory: "/session", workspaceID: "work-1" })
    expect(catalogs.provider).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.model).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.agent).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.reference).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(catalogs.command).toHaveBeenCalledWith(query, { signal: expect.any(AbortSignal) })
    expect(fileFind).toHaveBeenCalledWith({ query: "index", type: "file", ...query })
  })

  // clients-ux-20 (§2a.2, §2.5, §2.9): Mini's status line shows what the server says. The transport hands the runtime each
  // mode event, reconnect and config change; the runtime reads the mode again for an event of the session in view (or
  // with no session), never for another session's. A `session.agent.selected` of the session in view names the agent,
  // and a session /new creates is read as well. Mutations: drop the read on an event; read on another session's event;
  // drop the agent event or take another session's; drop the read after /new.
  test("follows the server's mode and agent for the session in view, and after /new", async () => {
    const server = modeServer({ sessions: ["ses_root", "ses_new"], mode: "accept-edits" })
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch(server.handle).fetch })
    stubCatalogLists(sdk)
    const ui = createFooterApiFixture()
    const transport = defer<{
      refresh: (sessionID?: string) => void
      event: (type: string, data: Record<string, unknown>) => void
    }>()
    const location = { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } }
    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location,
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        createSession: async () => ({ sessionID: "ses_new", location, agent: "build", model: undefined, variant: undefined }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async (input) => {
            transport.resolve({
              refresh: (sessionID) => input.onModeRefresh?.(sessionID),
              event: (type, data) =>
                input.onEvent?.({ id: "evt_1", created: 0, type, data } as Parameters<NonNullable<typeof input.onEvent>>[0]),
            })
            return {
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }
          },
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )
    const shown = () =>
      ui.events.flatMap((event) =>
        event.type === "stream.patch" && event.patch.permissionMode !== undefined ? [event.patch.permissionMode] : [],
      ).at(-1)
    const until = async (label: string) => {
      const started = Date.now()
      while (shown() !== label) {
        if (Date.now() - started > 10_000) throw new Error(`the status line never showed "${label}" (last "${shown()}")`)
        await Bun.sleep(5)
      }
    }
    const reads = (id: string) =>
      server.requests.filter((request) => request.method === "GET" && request.path === `/api/session/${id}/permission-mode`)
        .length
    try {
      const events = await transport.promise
      await until("accept edits on")
      expect(reads("ses_root")).toBe(1)

      // A mode event of the session in view reads it again.
      server.select("ses_root", "plan")
      events.refresh("ses_root")
      await until("plan mode on")

      // Another session's event reads nothing. The held read is the one that follows: were the other event read, its
      // read would be held instead and the status would never change.
      const before = reads("ses_root")
      const held = server.holdNextGet()
      events.refresh("ses_other")
      server.select("ses_root", "dont-ask")
      events.refresh("ses_root")
      await held.reached
      held.release()
      await until("don't ask on")
      // A reconnect or a config change (no session) reads it again too, after every read before it.
      server.select("ses_root", "default")
      events.refresh()
      await until("")
      expect(reads("ses_root") - before).toBe(2)

      // The agent follows `session.agent.selected` of the session in view only.
      const from = ui.events.length
      events.event("session.agent.selected", { sessionID: "ses_other", agent: "review", previous: "build" })
      events.event("session.agent.selected", { sessionID: "ses_root", agent: "plan", previous: "build" })
      expect(ui.events.slice(from).filter((event) => event.type === "agent")).toEqual([{ type: "agent", agent: "plan" }])

      // A session /new creates is read: its mode is shown.
      server.select("ses_new", "plan")
      await ui.promptReady
      ui.submit("/new")
      await until("plan mode on")
      expect(reads("ses_new")).toBe(1)
    } finally {
      ui.api.close()
      await task
    }
  })

  // clients-ux-20 (§2.9, a test gate row): a mode read still in flight when Mini ends draws nothing after it. Mutation:
  // leave the mode reads running when Mini ends.
  test("draws no mode after it ends", async () => {
    const server = modeServer({ mode: "plan" })
    const held = server.holdNextGet()
    const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch(server.handle).fetch })
    stubCatalogLists(sdk)
    const ui = createFooterApiFixture()
    const task = runInteractiveDeferredMode(
      {
        host: host(),
        sdk,
        directory: "/tmp",
        target: async () => ({
          sessionID: "ses_root",
          location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => ({
          footer: ui.api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }),
        streamTransport: Promise.resolve({
          createSessionTransport: async () => ({
            runPromptTurn: async () => {},
            admitPromptTurn: async () => {},
            waitForIdle: async () => {},
            interruptActiveTurn: async () => {},
            selectSubagent: () => {},
            replayOnResize: async () => false,
            close: async () => {},
          }),
          formatUnknownError: (error: unknown) => String(error),
        }),
      },
    )
    await held.reached
    ui.api.close()
    await task
    const ended = ui.events.length
    held.release()
    await Bun.sleep(200)
    expect(
      ui.events.slice(ended).filter((event) => event.type === "stream.patch" && event.patch.permissionMode !== undefined),
    ).toEqual([])
  })

  // clients-ux-20 (§2.9, §2a.1 step 7, class 9, a test gate row): a refused selection is one status line in Mini, with the
  // server's message through `plain`. The last row is a newer server's refusal whose message is not a string (class 7,
  // redesign round 3, B8): the generic line stands for it. Mutation: drop the line; hand the message to `plain`
  // undecoded (the last row throws, and no line is shown).
  for (const row of [
    { message: "marker-refused\nnext", shown: "marker-refused\\nnext" },
    { message: 42 as unknown as string, shown: "The server refused this permission mode." },
  ])
    test(`shows a refused selection as one status line: a ${typeof row.message} message`, async () => {
      const server = modeServer()
      const sdk = Orbit.make({ baseUrl: "https://orbit.test", fetch: createFetch(server.handle).fetch })
      stubCatalogLists(sdk)
      const ui = createFooterApiFixture()
      const lifecycle = defer<LifecycleInput>()
      const task = runInteractiveDeferredMode(
        {
          host: host(),
          sdk,
          directory: "/tmp",
          target: async () => ({
            sessionID: "ses_root",
            location: { directory: "/tmp", project: { id: "pro-1", directory: "/tmp", canonical: "/tmp" } },
            agent: "build",
            model: undefined,
            variant: undefined,
            resume: false,
          }),
          agent: "build",
          model: undefined,
          variant: undefined,
          files: [],
        },
        {
          createRuntimeLifecycle: async (input) => {
            lifecycle.resolve(input)
            return {
              footer: ui.api,
              onResize: () => () => {},
              refreshTheme: () => {},
              setTitle: () => {},
              resetForReplay: () => Promise.resolve(),
              close: () => Promise.resolve(),
            }
          },
          streamTransport: Promise.resolve({
            createSessionTransport: async () => ({
              runPromptTurn: async () => {},
              admitPromptTurn: async () => {},
              waitForIdle: async () => {},
              interruptActiveTurn: async () => {},
              selectSubagent: () => {},
              replayOnResize: async () => false,
              close: async () => {},
            }),
            formatUnknownError: (error: unknown) => String(error),
          }),
        },
      )
      const notices = () => ui.events.flatMap((event) => (event.type === "notice" ? [event.message] : []))
      try {
        const input = await lifecycle.promise
        const started = Date.now()
        while (server.gets() === 0 || !ui.events.some((event) => event.type === "stream.patch" && event.patch.permissionMode === "")) {
          if (Date.now() - started > 10_000) throw new Error("Mini never read the mode")
          await Bun.sleep(5)
        }
        server.refuseNextSet({ status: 403, tag: "PermissionModeForbiddenError", reason: "managed", message: row.message })
        input.onCycleMode?.()
        while (notices().length === 0) {
          if (Date.now() - started > 10_000) throw new Error("Mini never showed the refusal")
          await Bun.sleep(5)
        }
        expect(notices()).toEqual([row.shown])
      } finally {
        ui.api.close()
        await task
      }
    })
})
