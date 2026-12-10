import { describe, expect, test, setDefaultTimeout } from "bun:test"
import type { NewSessionResponse, SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk"
import fs from "node:fs/promises"
import path from "node:path"
import { currentValue, requireSelectOption, selectValues } from "./select-options"
import { createAcpFixture, expectOk, initialize } from "./subprocess"
import {
  buildAgent,
  ephemeralEvent,
  planAgent,
  reviewCommand,
  rpcError,
  secondModel,
  startSession,
  startWire,
  testModel,
  type Wire,
} from "./wire-fixture"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

describe("acp catalog and config options over the wire", () => {
  test("creates sessions from a catalog shared by concurrent callers in the same cwd", async () => {
    await using acp = await startWire()
    await acp.initialize()

    const first = await Promise.all([acp.newSession("/workspace"), acp.newSession("/workspace")])
    const other = await acp.newSession("/other")

    expect(currentValue(first[0], "model")).toBe("test/test-model")
    expect(currentValue(first[0], "mode")).toBe("build")
    expect(
      (["model", "default", "agent", "command"] as const).map((kind) =>
        acp.server.catalogReads.filter((read) => read.kind === kind).map((read) => read.directory),
      ),
    ).toEqual(Array.from({ length: 4 }, () => ["/workspace", "/other"]))
    expect(
      Object.fromEntries([...acp.server.sessions.values()].map((session) => [session.id, session.location.directory])),
    ).toEqual({
      [first[0].sessionId]: "/workspace",
      [first[1].sessionId]: "/workspace",
      [other.sessionId]: "/other",
    })
    await acp.until(() => acp.updates.filter((item) => commandNames(item)).length === 3, "commands for each session")
    expect(acp.updates.map(commandNames)).toEqual(Array.from({ length: 3 }, () => ["review", "compact"]))
  })

  test("follows server defaults and refreshes the catalog when location plugins finish activating", async () => {
    const configured = { ...buildAgent, id: "copilot-build", name: "copilot-build" }
    await using acp = await startSession()
    expect(currentValue(acp.session, "mode")).toBe("build")
    expect(currentValue(acp.session, "model")).toBe("test/test-model")

    const reads = agentReads(acp)
    acp.server.send(ephemeralEvent("agent.updated", {}, { directory: "/other" }))
    acp.server.catalog.agents = [configured, buildAgent, planAgent]
    acp.server.catalog.commands = [reviewCommand, { name: "ship", description: "Ship it" }]
    acp.server.send(ephemeralEvent("agent.updated", {}, { directory: "/workspace" }))

    const update = await acp.waitForUpdate((item) => item.update.sessionUpdate === "config_option_update")
    expect(update.update.sessionUpdate === "config_option_update" && modeOption(update.update.configOptions)).toEqual({
      currentValue: "copilot-build",
      options: ["copilot-build", "build", "plan"],
    })
    const commands = await acp.waitForUpdate((item) => commandNames(item)?.length === 3)
    expect(commandNames(commands)).toEqual(["review", "ship", "compact"])
    expect(agentReads(acp)).toBe(reads + 1)

    const second = await acp.newSession()
    expect(currentValue(second, "mode")).toBe("copilot-build")
  })

  test("defaults the mode to the first selectable agent the server lists", async () => {
    const configured = { ...buildAgent, id: "review", name: "Review", mode: "all" as const }
    await using acp = await startWire()
    acp.server.catalog.agents = [configured, buildAgent, planAgent]
    await acp.initialize()

    const session = await acp.newSession()

    expect(modeOption(session.configOptions ?? [])).toEqual({
      currentValue: "review",
      options: ["review", "build", "plan"],
    })
  })

  test("pushes config options on model.updated and commands on command.updated", async () => {
    await using acp = await startWire()
    acp.server.catalog.models = [testModel]
    await acp.initialize()
    const session = await acp.newSession()
    expect(selectValues(session.configOptions, "model")).toEqual(["test/test-model"])

    acp.server.catalog.models = [testModel, secondModel]
    acp.server.send(ephemeralEvent("model.updated", {}))
    const options = await acp.waitForUpdate((item) => item.update.sessionUpdate === "config_option_update")
    expect(
      options.update.sessionUpdate === "config_option_update" && selectValues(options.update.configOptions, "model"),
    ).toEqual(["test/second-model", "test/test-model"])

    acp.server.catalog.commands = [reviewCommand, { name: "ship", description: "Ship it" }]
    acp.server.send(ephemeralEvent("command.updated", {}, { directory: "/workspace" }))
    const commands = await acp.waitForUpdate((item) => commandNames(item)?.length === 3)
    expect(commands).toEqual({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "review", description: "Review changes" },
          { name: "ship", description: "Ship it" },
          { name: "compact", description: "Compact the session" },
        ],
      },
    })
    expect(acp.updates.filter((item) => item.update.sessionUpdate === "config_option_update")).toHaveLength(1)
  })

  test("reloads the catalog before rejecting a model or mode it has not seen", async () => {
    const configured = { ...planAgent, id: "copilot-build", name: "copilot-build" }
    await using acp = await startWire()
    acp.server.catalog.models = [testModel]
    await acp.initialize()
    const session = await acp.newSession()
    acp.server.catalog.models = [testModel, secondModel]
    acp.server.catalog.agents = [buildAgent, planAgent, configured]
    const set = (configId: string, value: string) =>
      acp.request("session/set_config_option", { sessionId: session.sessionId, configId, value })
    const initialModelReads = modelReads(acp)

    const model = await set("model", "test/second-model")
    const reloadedModelReads = modelReads(acp)
    const missingModel = await rpcError(set("model", "test/missing-model"))
    const missingModelReads = modelReads(acp)
    await acp.request("session/set_mode", { sessionId: session.sessionId, modeId: "copilot-build" })
    const reads = agentReads(acp)
    const missing = await rpcError(set("mode", "missing"))

    expect(currentValue(model, "model")).toBe("test/second-model")
    expect([reloadedModelReads, missingModelReads]).toEqual([initialModelReads + 1, initialModelReads + 2])
    expect(missingModel).toMatchObject({ code: -32602, data: { modelId: "test/missing-model" } })
    expect(acp.server.selections).toContainEqual({ sessionID: session.sessionId, agent: "copilot-build" })
    expect(missing).toMatchObject({ code: -32602, data: { mode: "missing" } })
    expect(agentReads(acp)).toBeGreaterThan(reads)
  })

  test.each([
    [
      "a sibling session closes",
      async (acp: Wire) => {
        const closed = await acp.newSession()
        const open = await acp.newSession()
        await acp.request("session/close", { sessionId: closed.sessionId })
        await initialCommands(acp, open.sessionId, 1)
        return open.sessionId
      },
    ],
    ...(["session/load", "session/resume"] as const).map(
      (method) =>
        [
          `${method} re-attaches the session`,
          async (acp: Wire) => {
            const session = await acp.newSession()
            const params = { cwd: "/workspace", sessionId: session.sessionId, mcpServers: [] }
            await acp.request(method, params)
            await acp.request(method, params)
            await initialCommands(acp, session.sessionId, 3)
            return session.sessionId
          },
        ] as const,
    ),
  ])("pushes exactly one update per catalog change after %s", async (_, setup) => {
    await using acp = await startWire()
    acp.server.catalog.models = [testModel]
    await acp.initialize()
    const sessionId = await setup(acp)
    const since = acp.updates.length

    await change(acp, sessionId, "config_option_update", () => {
      acp.server.catalog.models = [testModel, secondModel]
      acp.server.send(ephemeralEvent("model.updated", {}))
    })
    await change(acp, sessionId, "available_commands_update", () => {
      acp.server.catalog.commands = [reviewCommand, { name: "ship", description: "Ship it" }]
      acp.server.send(ephemeralEvent("command.updated", {}, { directory: "/workspace" }))
    })

    expect(updateKinds(acp, since)).toEqual([
      [sessionId, "config_option_update"],
      [sessionId, "available_commands_update"],
    ])
  })

  // The model routes answer once the Location's plugins are applied, so one read decides (FU-M5-021): a list with no
  // usable default refuses the session with a typed error, and the failure is not kept, so the next session reads again.
  test.each(["empty", "missing the default"])(
    "refuses a model list that is %s, and reads again for the next session",
    async (initial) => {
      await using acp = await startWire()
      acp.server.catalog.models = initial === "empty" ? [] : [secondModel]
      acp.server.catalog.defaultModel = testModel
      await acp.initialize()

      expect(await rpcError(acp.newSession())).toMatchObject({
        code: -32602,
        message: "Invalid params: No enabled model is configured for this folder",
        data: { reason: "models" },
      })
      expect(modelReads(acp)).toBe(1)
      acp.server.catalog.models = [testModel, secondModel]
      const session = await acp.newSession()

      const choices = selectValues(session.configOptions, "model")
      expect(choices).toContain("test/second-model")
      expect(choices).toContain("test/test-model")
      expect(currentValue(session, "model")).toBe("test/test-model")
      expect(modelReads(acp)).toBe(2)
    },
  )

  test("does not cache a failed catalog load", async () => {
    const failure = { pending: true }
    await using acp = await startWire({
      fetch(request) {
        if (request.path !== "/api/model" || !failure.pending) return undefined
        failure.pending = false
        return Response.json({ name: "ModelsNotReadyError", data: { message: "catalog is warming" } }, { status: 503 })
      },
    })
    await acp.initialize()

    expect(await rpcError(acp.newSession())).toMatchObject({ code: -32603 })
    expect(acp.server.sessions.size).toBe(0)
    const retried = await acp.newSession()

    expect(acp.server.sessions.has(retried.sessionId)).toBe(true)
    expect(modelReads(acp)).toBe(1)
  })

  test("switches model, effort, and mode against the warm catalog", async () => {
    await using acp = await startSession()
    const sessionId = acp.sessionId
    const set = (configId: string, value: string) =>
      acp.request("session/set_config_option", { sessionId, configId, value })

    const selectedModel = await set("model", "test/second-model")
    const selectedEffort = await set("effort", "medium")
    const selectedMode = await set("mode", "plan")
    await acp.request("session/set_mode", { sessionId, modeId: "build" })

    expect(currentValue(selectedModel, "model")).toBe("test/second-model")
    expect(currentValue(selectedModel, "effort")).toBe("default")
    expect(currentValue(selectedEffort, "effort")).toBe("medium")
    expect(currentValue(selectedMode, "mode")).toBe("plan")
    expect(acp.server.selections).toEqual([
      { sessionID: sessionId, model: { providerID: "test", id: secondModel.id } },
      { sessionID: sessionId, model: { providerID: "test", id: secondModel.id, variant: "medium" } },
      { sessionID: sessionId, agent: "plan" },
      { sessionID: sessionId, agent: "build" },
    ])
    expect(modelReads(acp)).toBe(1)

    expect(await rpcError(set("effort", "maximum"))).toMatchObject({ code: -32602, data: { effort: "maximum" } })
    expect(await rpcError(set("mode", "missing"))).toMatchObject({ code: -32602, data: { mode: "missing" } })
    expect(await rpcError(set("missing", "value"))).toMatchObject({ code: -32602, data: { configId: "missing" } })
    expect(await rpcError(set("model", "test/missing-model"))).toMatchObject({
      code: -32602,
      data: { modelId: "test/missing-model" },
    })
  })

  test("advertises and runs the built-in compact over a server command (https://orbit.invalid/issues/37229)", async () => {
    await using acp = await startSession()
    const advertised = await acp.waitForUpdate((item) => commandNames(item) !== undefined)

    acp.server.catalog.commands = [
      reviewCommand,
      { name: "compact", description: "Server compact" },
      { name: "ship", description: "Ship it" },
    ]
    acp.server.send(ephemeralEvent("command.updated", {}, { directory: "/workspace" }))
    const replaced = await acp.waitForUpdate((item) => item !== advertised && commandNames(item) !== undefined)
    const compacted = await acp.prompt(acp.sessionId, "/compact")

    expect([advertised, replaced].map((item) => item.update)).toEqual([
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "review", description: "Review changes" },
          { name: "compact", description: "Compact the session" },
        ],
      },
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "review", description: "Review changes" },
          { name: "ship", description: "Ship it" },
          { name: "compact", description: "Compact the session" },
        ],
      },
    ])
    expect(compacted.stopReason).toBe("end_turn")
    expect(acp.server.submissions.map((item) => item.kind)).toEqual(["compact"])
  })
})

// Class 13: a folder that has no enabled model, or no primary agent, cannot start a session, and `session/new` says so at
// once with a typed invalid-params error instead of an internal error after a wait (FU-M5-021). A real `orb acp` with its
// own server, in folders it trusts: the global config names no provider, and each folder brings its own. The control
// folder configures the fixture's provider and creates a session.
describe("orb acp refuses a folder it cannot start a session in", () => {
  test("a folder with no model is refused at once with a typed error", async () => {
    await using fixture = await createAcpFixture()
    const global = path.join(fixture.root, "config", "orbit.json")
    const verifier = await Bun.file(global).json()
    // Ollama, LM Studio and vLLM are asked at the fixture's model server, which has none of their routes, so one of them
    // running on its default port adds no models.
    const local = { settings: { baseURL: verifier.providers.test.settings.baseURL } }
    await Bun.write(
      global,
      JSON.stringify({ update: "disable", providers: { ollama: local, lmstudio: local, vllm: local } }),
    )
    const folder = async (name: string, config?: Record<string, unknown>) => {
      const directory = path.join(fixture.home, name)
      await fs.mkdir(directory, { recursive: true })
      if (config) await Bun.write(path.join(directory, "orbit.json"), JSON.stringify(config))
      return directory
    }
    const provider = { model: verifier.model, providers: verifier.providers }
    const control = await folder("control", provider)
    const rows = [
      {
        name: "no enabled model",
        cwd: await folder("no-model"),
        message: "No enabled model is configured for this folder",
      },
      {
        name: "no primary agent",
        cwd: await folder("no-agent", { ...provider, agents: { build: { disabled: true }, plan: { disabled: true } } }),
        message: "No primary agent is available",
      },
    ]
    const acp = fixture.spawn({ TACHYON_API_KEY: undefined, TACHYON_CHAT_COMPLETION_BASE_URL: undefined })
    await initialize(acp)

    const created = expectOk(await acp.request<NewSessionResponse>("session/new", { cwd: control, mcpServers: [] }))
    expect(created.sessionId).toBeString()

    // The first request in a folder also waits while the server builds that folder's Location (config, plugins), as the
    // control's does. Its worst time under CI-like load was 5.3 s on Windows (0.2 s on Linux in Docker), so its bound is
    // twice that, rounded up to 5 s. The repeat finds the Location built, so its time is the catalog's own (at most 86 ms
    // under the same load). The old catalog spent 5 s retrying on every request, so the repeat's 2 s bound is what tells
    // "at once" apart from a wait.
    const answers = []
    for (const row of rows) {
      for (const attempt of ["first", "repeat"] as const) {
        const started = performance.now()
        const response = await acp.request<NewSessionResponse>("session/new", { cwd: row.cwd, mcpServers: [] })
        answers.push({ row, attempt, response, elapsed: performance.now() - started })
      }
    }
    for (const answer of answers) {
      expect({
        name: answer.row.name,
        attempt: answer.attempt,
        result: answer.response.result,
        code: answer.response.error?.code,
      }).toEqual({ name: answer.row.name, attempt: answer.attempt, result: undefined, code: -32602 })
      expect(answer.response.error?.message).toContain(answer.row.message)
      expect(JSON.stringify(answer.response.error).toLowerCase()).not.toContain("internal error")
      expect(answer.elapsed).toBeLessThan(answer.attempt === "first" ? 15_000 : 2_000)
    }
  }, 120_000)

  // LM Studio needs no config: it is asked at its default port, and its models are what it answers. The catalog reads
  // the model list once, so the first `session/new` of a folder whose only model comes from LM Studio has to find it,
  // although LM Studio answers 300 ms after it is asked: the plugin's start waits for that first answer.
  test("a folder whose only model comes from a slow LM Studio creates a session on the first request", async () => {
    await using fixture = await createAcpFixture()
    const global = path.join(fixture.root, "config", "orbit.json")
    const verifier = await Bun.file(global).json()
    const asked = { count: 0 }
    using lmstudio = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (new URL(request.url).pathname !== "/api/v1/models") return new Response("Not found", { status: 404 })
        asked.count++
        await Bun.sleep(300)
        return Response.json({
          models: [
            { type: "llm", key: "slow-model", display_name: "Slow", loaded_instances: [], max_context_length: 8192 },
          ],
        })
      },
    })
    const local = { settings: { baseURL: verifier.providers.test.settings.baseURL } }
    await Bun.write(
      global,
      JSON.stringify({
        update: "disable",
        providers: { ollama: local, vllm: local, lmstudio: { settings: { baseURL: `${lmstudio.url.origin}/v1` } } },
      }),
    )
    const cwd = path.join(fixture.home, "lmstudio-only")
    await fs.mkdir(cwd, { recursive: true })
    const acp = fixture.spawn({ TACHYON_API_KEY: undefined, TACHYON_CHAT_COMPLETION_BASE_URL: undefined })
    await initialize(acp)

    const created = expectOk(await acp.request<NewSessionResponse>("session/new", { cwd, mcpServers: [] }))

    expect(currentValue(created, "model")).toBe("lmstudio/slow-model")
    expect(asked.count).toBeGreaterThan(0)
  }, 120_000)
})

// Each change waits on a catalog reload over HTTP, so a stray update for an earlier change lands before the next one.
async function change(acp: Wire, sessionId: string, kind: string, trigger: () => void) {
  const seen = acp.updates.filter((item) => item.sessionId === sessionId && item.update.sessionUpdate === kind).length
  trigger()
  await acp.until(
    () =>
      acp.updates.filter((item) => item.sessionId === sessionId && item.update.sessionUpdate === kind).length > seen,
    kind,
  )
}

// Each attach sends its commands after the response, so later counts start once every attach has sent them.
function initialCommands(acp: Wire, sessionId: string, attaches: number) {
  return acp.until(
    () => acp.updates.filter((item) => item.sessionId === sessionId && commandNames(item)).length === attaches,
    "initial commands",
  )
}

function updateKinds(acp: Wire, since: number) {
  return acp.updates.slice(since).map((item) => [item.sessionId, item.update.sessionUpdate])
}

function commandNames(item: SessionNotification) {
  if (item.update.sessionUpdate !== "available_commands_update") return undefined
  return item.update.availableCommands.map((command) => command.name)
}

function agentReads(acp: Wire) {
  return acp.server.catalogReads.filter((read) => read.kind === "agent").length
}

function modelReads(acp: Wire) {
  return acp.server.catalogReads.filter((read) => read.kind === "model").length
}

function modeOption(options: SessionConfigOption[]) {
  const mode = requireSelectOption(options, "mode")
  return { currentValue: mode.currentValue, options: selectValues(options, "mode") }
}
