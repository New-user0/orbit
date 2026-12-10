import { expect, test, setDefaultTimeout } from "bun:test"
import { createTestRendererTimed } from "./fixture/render"
import { InputRenderable } from "@opentui/core"
import { Effect, FileSystem } from "effect"
import { Global } from "@orbit/util/global"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { TUI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(TUI_STALL_LIMIT)

test.each([70, 120])(
  "/compact renders before model setup, suppresses repeat gestures, and toasts rollback at %i columns",
  async (width) => {
    await using state = await tmpdir()
    const setup = await createTestRendererTimed({ width, height: 30, useThread: false, kittyKeyboard: true })
    setup.renderer.start()
    const ready = Promise.withResolvers<void>()
    const model = Promise.withResolvers<Response>()
    const modelRequested = Promise.withResolvers<void>()
    const events = createEventStream()
    const mutations: string[] = []
    const sessionID = "ses_compact"
    const location = { directory, project: { id: "project", directory, canonical: directory } }
    const calls = createFetch(async (url) => {
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "Compact fixture",
            model: { providerID: "demo", id: "model" },
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === `/api/session/${sessionID}/model`) {
        mutations.push("model")
        modelRequested.resolve()
        return model.promise
      }
      if (url.pathname === `/api/session/${sessionID}/compact`) {
        mutations.push("compact")
        return json({ data: {} })
      }
      return undefined
    }, events)
    const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({ animations: false }), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
        args: { sessionID },
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    try {
      await ready.promise
      await setup.waitForFrame((frame) => frame.includes("Demo Model"))
      await setup.mockInput.typeText("/compact")
      setup.mockInput.pressEnter()
      const frame = await setup.waitForFrame((frame) => frame.includes("Compaction queued"))
      expect(frame).not.toContain("/compact")
      await setup.mockInput.typeText("/compact")
      await setup.waitForFrame((frame) => frame.includes("/compact"))
      setup.mockInput.pressEnter()
      // The line is cleared just before the command runs, so the repeat has been handled once it is gone.
      await setup.waitForFrame((frame) => !frame.includes("/compact"))
      expect(setup.captureCharFrame().match(/Compaction queued/g)).toHaveLength(1)
      await modelRequested.promise
      expect(mutations).toEqual(["model"])

      model.resolve(json({ message: "Model setup failed" }, { status: 400 }))
      const rejected = await setup.waitForFrame((frame) => frame.includes("Model setup failed"))
      expect(rejected).not.toContain("Compaction queued")
      expect(mutations).toEqual(["model"])
    } finally {
      model.resolve(new Response(null, { status: 204 }))
      setup.renderer.destroy()
      await task
      await server.stop()
    }
  },
)

test.each(["first", "second"])(
  "a following prompt commits its selected model after prompt and compaction setup (cached: %s)",
  async (initial) => {
    await using state = await tmpdir()
    const setup = await createTestRendererTimed({ width: 100, height: 30, useThread: false, kittyKeyboard: true })
    setup.renderer.start()
    const ready = Promise.withResolvers<void>()
    const first = Promise.withResolvers<void>()
    const firstRequested = Promise.withResolvers<void>()
    const secondRequested = Promise.withResolvers<string>()
    const events = createEventStream()
    const sessionID = "ses_model_order"
    const location = { directory, project: { id: "project", directory, canonical: directory } }
    const session = {
      id: sessionID,
      projectID: "project",
      title: "Model ordering fixture",
      agent: "build",
      model: { providerID: "demo", id: initial },
      location: { directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0, updated: 0 },
    }
    const mutations: string[] = []
    const calls = createFetch(async (url, request) => {
      if (url.pathname === `/api/session/${sessionID}`) return json({ data: session })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: ["first", "second"].map((id) => ({
            id,
            providerID: "demo",
            name: `${id} model`,
            variants: [],
            cost: [],
            time: { released: 0 },
          })),
        })
      if (url.pathname === `/api/session/${sessionID}/model`) {
        session.model = (await request.json()).model
        mutations.push(`model:${session.model.id}`)
        // Delay SSE so local selection must not rely on the cached server model.
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${sessionID}/compact`) {
        mutations.push(`compact:${session.model.id}`)
        return json({
          data: {
            id: (await request.json()).id,
            sessionID,
            type: "compaction",
            time: { created: 10 },
            payload: {},
            delivery: "steer",
          },
        })
      }
      if (url.pathname === `/api/session/${sessionID}/prompt`) {
        const body = await request.json()
        mutations.push(`prompt:${body.text}:${session.model.id}`)
        if (body.text === "First prompt") {
          firstRequested.resolve()
          await first.promise
        }
        if (body.text === "Second prompt") secondRequested.resolve(session.model.id)
        return json({
          data: {
            id: body.id,
            sessionID,
            type: "user",
            time: { created: 10 },
            payload: { text: body.text },
            delivery: "steer",
          },
        })
      }
      return undefined
    }, events)
    const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
    const { run } = await import("../src/app")
    const task = Effect.runPromise(
      run({
        app: { name: "test", version: "test", channel: "test" },
        server: { endpoint: { url: server.url.toString() } },
        config: { get: async () => ({ animations: false }), update: async () => ({}) },
        packages: { prepare: async () => ({ directory: "" }) },
        terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
        args: { sessionID },
        log: () => {},
      }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
    )
    const selectModel = async (id: string) => {
      await setup.mockInput.typeText("/models")
      setup.mockInput.pressEnter()
      await setup.waitForFrame(
        (frame) => frame.includes("Select model") && setup.renderer.currentFocusedRenderable instanceof InputRenderable,
      )
      await setup.mockInput.typeText(id)
      await setup.renderOnce()
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes(`${id} model`) && !frame.includes("Select model"))
    }
    try {
      await ready.promise
      await setup.waitForFrame((frame) => frame.includes(`${initial} model`))
      await setup.mockInput.typeText("First prompt")
      setup.mockInput.pressEnter()
      await firstRequested.promise
      const submitted = mutations.length
      if (initial !== "first") await selectModel("first")
      await setup.mockInput.typeText("/compact")
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.includes("Compaction queued"))
      await selectModel("second")
      await setup.mockInput.typeText("Second prompt")
      setup.mockInput.pressEnter()
      await setup.waitForFrame((frame) => frame.split("\n").slice(0, 20).join("\n").includes("Second prompt"))
      expect(mutations).toHaveLength(submitted)
      first.resolve()
      expect(await secondRequested.promise).toBe("second")
      expect(mutations.slice(-4)).toEqual([
        "model:first",
        "compact:first",
        "model:second",
        "prompt:Second prompt:second",
      ])
    } finally {
      first.resolve()
      setup.renderer.destroy()
      await task
      await server.stop()
    }
  },
)

// context-memory-2 part 2 (class 12): `/compact <text>` is a compaction with instructions, not a prompt.
async function compactApp(width: number, serverCommands: Array<{ name: string; description: string }> = []) {
  const state = await tmpdir()
  const setup = await createTestRendererTimed({ width, height: 30, useThread: false, kittyKeyboard: true })
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const events = createEventStream()
  const sessionID = "ses_compact_text"
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const compacts: Array<Record<string, unknown>> = []
  const prompts: unknown[] = []
  const commandCalls: unknown[] = []
  const hold = { first: undefined as PromiseWithResolvers<void> | undefined }
  const calls = createFetch(async (url, request) => {
    if (url.pathname === `/api/session/${sessionID}`)
      return json({
        data: {
          id: sessionID,
          projectID: "project",
          title: "Compact text fixture",
          agent: "build",
          model: { providerID: "demo", id: "model" },
          location: { directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 0, updated: 0 },
        },
      })
    if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
    if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
      return json({ data: [] })
    if (url.pathname === "/api/agent")
      return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
    if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
    if (url.pathname === "/api/model")
      return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
    if (url.pathname === "/api/command") return json({ location, data: serverCommands })
    if (url.pathname === `/api/session/${sessionID}/model`) return new Response(null, { status: 204 })
    if (url.pathname === `/api/session/${sessionID}/command`) {
      commandCalls.push(await request.json())
      return new Response(null, { status: 204 })
    }
    if (url.pathname === `/api/session/${sessionID}/prompt`) {
      prompts.push(await request.json())
      return json({ data: {} })
    }
    if (url.pathname === `/api/session/${sessionID}/compact`) {
      const body = (await request.json()) as Record<string, unknown>
      compacts.push(body)
      if (compacts.length === 1 && hold.first) await hold.first.promise
      return json({
        data: {
          id: body.id,
          sessionID,
          type: "compaction",
          time: { created: 10 },
          payload: typeof body.instructions === "string" ? { instructions: body.instructions } : {},
          delivery: "steer",
        },
      })
    }
    return undefined
  }, events)
  const server = Bun.serve({ port: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: { get: async () => ({ animations: false }), update: async () => ({}) },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      args: { sessionID },
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  await ready.promise
  await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  return {
    setup,
    compacts,
    prompts,
    commandCalls,
    hold,
    async submit(text: string) {
      await setup.mockInput.typeText(text)
      await setup.waitForFrame((frame) => frame.includes(text))
      setup.mockInput.pressEnter()
      // The line is cleared just before the command runs, so the command has been handled once it is gone.
      await setup.waitForFrame((frame) => !frame.includes(text))
    },
    async close() {
      hold.first?.resolve()
      setup.renderer.destroy()
      await task
      await server.stop()
      await state[Symbol.asyncDispose]()
    },
  }
}

// The forced case of that run: a request that comes after 6 s is still waited for.
test("the wait for a compaction request is not cut short before the row's own limit", async () => {
  const arrived = { done: false }
  setTimeout(() => (arrived.done = true), 6_000)
  await waitUntil(() => arrived.done)
  expect(arrived.done).toBe(true)
})

test.each([70, 120])("/compact with text sends its instructions and no prompt at %i columns", async (width) => {
  const app = await compactApp(width)
  try {
    await app.submit("/compact focus on tests")
    await Bun.sleep(0)
    await waitUntil(() => app.compacts.length === 1)
    expect(app.compacts[0]).toMatchObject({ instructions: "focus on tests" })
    expect(app.prompts).toEqual([])
    const frame = await app.setup.waitForFrame((frame) => frame.includes("Compaction queued"))
    // The text is not left in the prompt, and the command is not sent as a message.
    expect(frame).not.toContain("focus on tests")

    // The bare control carries no instructions key.
    // A bare /compact is coalesced onto a request that is still in flight (the client has not yet read the first
    // answer), so it is pressed again until a second request goes out.
    while (app.compacts.length < 2) {
      await app.submit("/compact")
      await Bun.sleep(50)
    }
    expect(app.compacts[1]).not.toHaveProperty("instructions")
    expect(app.prompts).toEqual([])
  } finally {
    await app.close()
  }
})

// The forced case of the second press in the row above: a loaded runner reads the first answer late on its own, so here the
// answer is held until the test lets it go. A bare /compact pressed meanwhile adds no request of its own (the client
// coalesces it onto the one in flight), so the row presses again after the answer, and that press goes out with no
// instructions and no prompt. A row that pressed once and waited would wait for ever, which is what failed on a loaded runner.
test("a bare /compact pressed again after a held first answer is sent without instructions", async () => {
  const app = await compactApp(120)
  try {
    app.hold.first = Promise.withResolvers<void>()
    await app.submit("/compact")
    await waitUntil(() => app.compacts.length === 1)
    await app.submit("/compact")
    app.hold.first.resolve()
    while (app.compacts.length < 2) {
      await app.submit("/compact")
      await Bun.sleep(50)
    }
    expect(app.compacts[1]).not.toHaveProperty("instructions")
    expect(app.prompts).toEqual([])
  } finally {
    await app.close()
  }
})

test("a /compact with instructions is sent while a bare one is in flight", async () => {
  const app = await compactApp(100)
  try {
    app.hold.first = Promise.withResolvers<void>()
    await app.submit("/compact")
    await waitUntil(() => app.compacts.length === 1)
    await app.submit("/compact keep the db notes")
    // It is sent after the first request on the admission chain, never dropped onto it.
    app.hold.first.resolve()
    await waitUntil(() => app.compacts.length === 2)
    expect(app.compacts[0]).not.toHaveProperty("instructions")
    expect(app.compacts[1]).toMatchObject({ instructions: "keep the db notes" })
    expect(app.prompts).toEqual([])
  } finally {
    await app.close()
  }
})

test("Tab at the command list fills in /compact for text, and the text then goes as instructions", async () => {
  const app = await compactApp(100)
  try {
    await app.setup.mockInput.typeText("/compact")
    await app.setup.waitForFrame((frame) => frame.includes("Compact session"))
    app.setup.mockInput.pressTab()
    // Nothing ran: Tab only filled in the name.
    await app.setup.waitForFrame((frame) => frame.includes("/compact "))
    expect(app.compacts).toEqual([])
    await app.submit("keep the schema notes")
    await waitUntil(() => app.compacts.length === 1)
    expect(app.compacts[0]).toMatchObject({ instructions: "keep the schema notes" })
    expect(app.prompts).toEqual([])
  } finally {
    await app.close()
  }
})

test("/compact with text cannot be queued: it warns and sends nothing", async () => {
  const app = await compactApp(100)
  try {
    await app.setup.mockInput.typeText("/compact focus on tests")
    await app.setup.waitForFrame((frame) => frame.includes("focus on tests"))
    // The queue gesture is the leader key, then Enter.
    app.setup.mockInput.pressKey("x", { ctrl: true })
    app.setup.mockInput.pressEnter()
    await app.setup.waitForFrame((frame) => frame.includes("This prompt cannot be queued"))
    expect(app.compacts).toEqual([])
    expect(app.prompts).toEqual([])
  } finally {
    await app.close()
  }
})

test("a location command named compact keeps its place when typed with text", async () => {
  const app = await compactApp(100, [{ name: "compact", description: "Project compact command" }])
  try {
    await app.submit("/compact focus on tests")
    await waitUntil(() => app.commandCalls.length === 1)
    expect(app.commandCalls[0]).toMatchObject({ name: "compact" })
    expect(app.compacts).toEqual([])
  } finally {
    await app.close()
  }
})


// The wait lasts as long as the row may run (the package's --timeout of 30 s). Its own 5 s deadline ran out first on a
// loaded Windows runner, when the request came 5.9 s after the submit (run 45902385785), though the row had time left.
const rowLimit = 30_000

async function waitUntil(done: () => boolean) {
  const deadline = Date.now() + rowLimit
  while (!done()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the compaction request")
    await Bun.sleep(20)
  }
}
