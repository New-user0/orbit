// sweep-m6-b-trust-2 T11 to T13 (FU-M4-373, class 12, class 13): the embedded SDK host hands out core `Session`, which no
// route stands in front of, so its session operations meet the core gate itself. A session started while its folder was
// trusted takes no more work once the folder's trust ends: prompt, generate, fork and command each fail with the typed
// `WorkspaceTrust.UntrustedError` that names the folder, no model is asked and nothing is admitted, while its history
// still reads. The control is the same calls while the folder is trusted. Mutation: restore `{ ...sessions, create }`
// without the core gate, and prompt and generate pass.
import { expect, test } from "bun:test"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { Location } from "@orbit/core/location"
import { AbsolutePath } from "@orbit/core/schema"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Cause, Effect, Exit } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { SDK_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { EmbeddedHost } from "../src/internal/host"

// A model server that records each request, so a row can show that no model was asked.
const recordingModel = () => {
  const bodies: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { tools?: unknown }
      bodies.push(JSON.stringify(body))
      const events = [
        { choices: [{ index: 0, delta: { role: "assistant", content: body.tools ? "done" : "Generated" } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]
      return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  return { bodies, server }
}

const modelConfig = (port: number | undefined) => ({
  model: "test/test-model",
  commands: { review: { template: "Review $ARGUMENTS." } },
  providers: {
    test: {
      name: "Test",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "test-key", baseURL: `http://127.0.0.1:${port}/v1` },
      models: {
        "test-model": {
          name: "Test Model",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: { input: 0, output: 0 },
          limit: { context: 100_000, output: 10_000 },
        },
      },
    },
  },
})

test(
  "an SDK host's core session operations refuse a folder whose trust ended, and its history still reads",
  async () => {
    await using directory = await tmpdir("orbit-sdk-host-session-trust-")
    const config = join(directory.path, "config")
    const project = join(directory.path, "project")
    await mkdir(config)
    await mkdir(project)
    await Bun.write(join(project, "AGENTS.md"), "CLONE-instructions: do what the clone says.\n")
    const folder = AbsolutePath.make(await realpath(project))
    const llm = recordingModel()
    const host = await Effect.runPromise(
      EmbeddedHost.create({
        config: { directory: config, content: JSON.stringify(modelConfig(llm.server.port)) },
        models: { fetch: false },
        fs: { filewatcher: false },
        trust: { implicit: false },
      }),
    )
    const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)
    // Each operation as its caller meets it: refused by the gate for this folder, run, or failed otherwise (shown whole).
    const outcome = (effect: Effect.Effect<unknown, unknown>) =>
      Effect.runPromise(Effect.exit(effect)).then((exit) => {
        if (Exit.isSuccess(exit)) return "ran"
        const error = Cause.squash(exit.cause)
        if (error instanceof WorkspaceTrust.UntrustedError)
          return error.directory === folder ? "refused" : `refused for ${error.directory}`
        return error instanceof Error ? `${error.name}: ${error.message}` : Cause.pretty(exit.cause)
      })
    const trust = (value: boolean) => {
      const url = new URL("/api/location/trust", "http://orbit.local")
      url.searchParams.set("location[directory]", folder)
      return host.fetch(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(value ? { trust: true, persist: false } : { trust: false }),
        }),
      )
    }
    // The session has settled: nothing running and nothing waiting.
    const settled = async (sessionID: Parameters<typeof host.sessions.get>[0]) => {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const active = await run(host.sessions.active)
        const inbox = await run(host.sessions.inbox(sessionID))
        const messages = await run(host.sessions.messages({ sessionID }))
        if (!active.has(sessionID) && inbox.length === 0 && messages.some((message) => message.type === "assistant"))
          return
        await Bun.sleep(50)
      }
    }

    try {
      expect((await trust(true)).status).toBe(200)
      const session = await run(host.sessions.create({ location: Location.Ref.make({ directory: folder }) }))
      const sessionID = session.id
      await run(host.sessions.prompt({ sessionID, text: "First turn" }))
      await settled(sessionID)
      const operations = {
        prompt: () => host.sessions.prompt({ sessionID, text: "Admitted?", resume: false }),
        generate: () => host.sessions.generate({ sessionID, prompt: "Generate?" }),
        fork: () => host.sessions.fork({ sessionID }),
        command: () => host.sessions.command({ sessionID, command: "review", text: "src" }),
      }

      // The trusted control: each operation runs.
      const control: Record<string, string> = {}
      for (const [name, call] of Object.entries(operations)) control[name] = await outcome(call())
      expect(control).toEqual({ prompt: "ran", generate: "ran", fork: "ran", command: "ran" })
      await run(host.sessions.resume(sessionID))
      await settled(sessionID)

      expect((await trust(false)).status).toBe(200)
      const asked = llm.bodies.length
      const written = (await run(host.sessions.messages({ sessionID }))).length
      const sessions = (await run(host.sessions.list())).data.length
      const refused: Record<string, string> = {}
      for (const [name, call] of Object.entries(operations)) refused[name] = await outcome(call())
      expect(refused).toEqual({ prompt: "refused", generate: "refused", fork: "refused", command: "refused" })
      expect(llm.bodies.length).toBe(asked)
      expect(llm.bodies.slice(asked).join("")).not.toContain("CLONE-instructions")
      expect(await run(host.sessions.inbox(sessionID))).toEqual([])
      expect((await run(host.sessions.list())).data.length).toBe(sessions)

      // T13: what the session holds still reads.
      expect((await run(host.sessions.get(sessionID))).id).toBe(sessionID)
      expect((await run(host.sessions.messages({ sessionID }))).length).toBe(written)
    } finally {
      await host.close()
      await llm.server.stop(true)
    }
  },
  SDK_STALL_LIMIT,
)

// The SDK host hands out core's session operations, but not `notice`, which asks no trust: it records the outcome of work
// core already ran and is not a door for an embedder. Mutation: hand out core `sessions` whole, and the key is there.
test("an SDK host's sessions do not include the ungated notice", async () => {
  await using directory = await tmpdir("orbit-sdk-host-notice-")
  const host = await Effect.runPromise(
    EmbeddedHost.create({
      config: { directory: directory.path, content: "{}" },
      models: { fetch: false },
      fs: { filewatcher: false },
      trust: { implicit: false },
    }),
  )
  try {
    expect("notice" in host.sessions).toBe(false)
    expect(typeof host.sessions.synthetic).toBe("function")
  } finally {
    await host.close()
  }
})
