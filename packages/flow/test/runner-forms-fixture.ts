import { Orbit, type OrbitClient } from "@orbit/client"
import { WebSearch } from "../../core/src/websearch"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestLLM } from "../../ai/src/testing"
import { modeFiles, startModeServer, type ModeServer } from "../../server/test/fixture/mode-http"
import { run } from "../src/runner"
import { removeTree } from "../../core/test/fixture/remove-tree"

// The real server with a scripted model and in-memory search providers, shared by runner-forms.test.ts and the row it
// runs in a child process (runner-forms-sessions.child.ts). Each file passes `cleanup` to its `afterEach`.

const DEADLINE = 5_000

export const roots: string[] = []
export const servers: ModeServer[] = []

export async function cleanup() {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(roots.splice(0).map((root) => removeTree(root)))
}

export async function start(steps = [TestLLM.tool("call_search", "WebSearch", { query: "orbit release notes" })]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-forms-"))
  roots.push(root)
  await modeFiles(root)
  const searches: string[] = []
  const llm = await Effect.runPromise(
    TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done.", "text-done") }))),
  )
  // The model's first step searches the web (unless a row gives other first steps); every later one (after the tool's
  // answer) says it is done.
  await Effect.runPromise(llm.push(...steps))
  const server = await startModeServer(root, {
    llm,
    replace: [
      // Until a provider is chosen the real service answers (no provider: the tool opens the consent form); after that a
      // search is recorded and answered here instead of by a provider on the network.
      WebSearch.node.replace(
        WebSearch.node.mapLayer((layer) =>
          Layer.effect(
            WebSearch.Service,
            Effect.gen(function* () {
              const real = yield* WebSearch.Service
              return WebSearch.Service.of({
                ...real,
                query: (input, options) =>
                  real.default().pipe(
                    Effect.flatMap((provider) =>
                      provider === undefined
                        ? real.query(input, options)
                        : Effect.sync(() => {
                            searches.push(input.query)
                            return new WebSearch.Response({ providerID: provider.id, results: [] })
                          }),
                    ),
                  ),
              })
            }),
          ).pipe(Layer.provide(layer)),
        ),
      ),
    ],
  })
  servers.push(server)
  const client = Orbit.make({ baseUrl: "http://orbit.local", fetch: server.fetch })
  return { root, server, client, searches, llm }
}

/** Resolves with the first pending web search consent form in the server's folder. */
export async function consentForm(client: OrbitClient, directory: string) {
  for (let tries = 0; tries < 400; tries++) {
    const forms = (await client.form.list({ location: { directory } })).data
    const form = forms.find((item) => item.metadata?.kind === "websearch.provider")
    if (form) return form
    await Bun.sleep(25)
  }
  throw new Error("no web search consent form was opened")
}

export function within<T>(promise: Promise<T>, what: string) {
  return Promise.race([
    promise,
    Bun.sleep(DEADLINE).then(() => {
      throw new Error(`${what} took longer than ${DEADLINE} ms`)
    }),
  ])
}

export const workflow = {
  name: "search",
  run: (ctx: Parameters<Parameters<typeof run>[0]["workflow"]["run"]>[0]) =>
    ctx.agent("search", { prompt: "Search the web for the release notes." }),
}
