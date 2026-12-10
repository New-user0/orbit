import { afterEach, expect, test } from "bun:test"
import { Orbit, type OrbitClient } from "@orbit/client"
import { WebSearch } from "@orbit/core/websearch"
import { WebSearchTool } from "@orbit/core/tool/plugin/websearch"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestLLM } from "../../ai/src/testing"
import { modeFiles, startModeServer, type ModeServer } from "../../server/test/fixture/mode-http"
import { run } from "../src/runner"
import { removeTree } from "../../core/test/fixture/remove-tree"

// clients-ux-52 T5 (FU-M3-106, FU-M3-109; §2a.2): a flow run is unattended, so the runner cancels every form of its own
// sessions at once, as it rejects their asks, and the node goes on with the tool's model-visible failure. The node's one
// tool call is a web search with no provider chosen yet, which opens the consent form. The server is the real one
// (`ServerFetch`, mode-http) with a scripted model, and the search providers answer in memory once one is chosen, so
// nothing leaves the machine.
//
// The forced moment: the run's first event stream ends once it is live, and the next one is held until the form is
// pending, so the form is published while no stream of the run is open. Only the list of pending forms the run reads when
// its stream goes live again can find it (clients-ux-19-p2's connect-then-list, which this unit extends to forms).
// Mutation: the runner hears only `permission.asked` and lists only pending asks. The form is then never cancelled, the
// node waits (a minute today, for good once the consent wait has no timeout), and the test fails at its own 5 s deadline.
// Control: a client that answers the form, as the TUI does, gets the search.

const DEADLINE = 5_000

const roots: string[] = []
const servers: ModeServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(roots.splice(0).map((root) => removeTree(root)))
})

async function start() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-forms-"))
  roots.push(root)
  await modeFiles(root)
  const searches: string[] = []
  const llm = await Effect.runPromise(
    TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done.", "text-done") }))),
  )
  // The model's first step searches the web; every later one (after the tool's answer) says it is done.
  await Effect.runPromise(llm.push(TestLLM.tool("call_search", "WebSearch", { query: "orbit release notes" })))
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
  return { root, server, client, searches }
}

/** Resolves with the first pending web search consent form in the server's folder. */
async function consentForm(client: OrbitClient, directory: string) {
  for (let tries = 0; tries < 400; tries++) {
    const forms = (await client.form.list({ location: { directory } })).data
    const form = forms.find((item) => item.metadata?.kind === "websearch.provider")
    if (form) return form
    await Bun.sleep(25)
  }
  throw new Error("no web search consent form was opened")
}

function within<T>(promise: Promise<T>, what: string) {
  return Promise.race([
    promise,
    Bun.sleep(DEADLINE).then(() => {
      throw new Error(`${what} took longer than ${DEADLINE} ms`)
    }),
  ])
}

const workflow = {
  name: "search",
  run: (ctx: Parameters<Parameters<typeof run>[0]["workflow"]["run"]>[0]) =>
    ctx.agent("search", { prompt: "Search the web for the release notes." }),
}

test("a form published before the listener subscribes is still cancelled at once", async () => {
  const started = await start()
  const held = Promise.withResolvers<void>()
  let streams = 0
  let opened = 0
  // The run's first stream ends as soon as it is live; its next one opens only once the test releases it.
  const client = {
    ...started.client,
    event: {
      ...started.client.event,
      subscribe: (options: { readonly signal: AbortSignal }) =>
        (async function* () {
          const index = ++streams
          if (index === 2) await held.promise
          opened++
          for await (const event of started.client.event.subscribe(options)) {
            yield event
            if (index === 1 && event.type === "server.connected") return
          }
        })(),
    },
  } as OrbitClient

  const result = run({
    client,
    workflow,
    file: path.join(started.server.repo, "search.ts"),
    directory: started.server.repo,
    trusted: false,
  })
  const form = await consentForm(started.client, started.server.repo)
  // The form is pending while the run has no stream that can carry it: its first ended once it was live (it hands on
  // nothing after `server.connected`), and its next one has not subscribed.
  expect(opened).toBe(1)
  held.resolve()

  const finished = await within(result, "the node after its consent form")
  expect(finished.status).toBe("succeeded")
  expect((await started.client.form.list({ location: { directory: started.server.repo } })).data).toEqual([])
  const node = finished.output as { readonly sessions: ReadonlyArray<string>; readonly text: string }
  expect(node.text).toBe("Done.")
  // The tool failed as model-visible output: the model was handed the declined text and went on.
  const messages = await started.client.message.list({ sessionID: node.sessions[0], limit: 200 })
  expect(JSON.stringify(messages)).toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
  expect(form.sessionID).toBe(node.sessions[0])
  expect(started.searches).toEqual([])
}, 30_000)

test("a form published while the listener is live is cancelled at once", async () => {
  const started = await start()
  const feed = await started.server.feed()
  const result = run({
    client: started.client,
    workflow,
    file: path.join(started.server.repo, "search.ts"),
    directory: started.server.repo,
    trusted: false,
  })
  // The run's own stream carries the form, so the form can be gone before a test could list it: the test reads the
  // server's events instead.
  await feed.until((events) => events.some((event) => event.type === "form.created"), "the consent form")
  const created = feed.events.find((event) => event.type === "form.created")?.data.form as { readonly id: string }

  const finished = await within(result, "the node after its consent form")
  feed.close()
  expect(finished.status).toBe("succeeded")
  expect(feed.events.filter((event) => event.type === "form.cancelled").map((event) => event.data.id)).toEqual([
    created.id,
  ])
  expect((await started.client.form.list({ location: { directory: started.server.repo } })).data).toEqual([])
  const node = finished.output as { readonly sessions: ReadonlyArray<string>; readonly text: string }
  const messages = await started.client.message.list({ sessionID: node.sessions[0], limit: 200 })
  expect(JSON.stringify(messages)).toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
  expect(started.searches).toEqual([])
}, 30_000)

test("a client that answers the consent form gets the search (control)", async () => {
  const started = await start()
  const session = await started.client.session.create({
    title: "search",
    location: { directory: started.server.repo },
  })
  await started.client.session.prompt({ sessionID: session.id, text: "Search the web for the release notes." })
  const form = await consentForm(started.client, started.server.repo)
  await started.client.session.form.reply({ sessionID: session.id, formID: form.id, answer: { choice: "allow" } })
  await within(started.client.session.wait({ sessionID: session.id }), "the session after its answered form")

  expect(started.searches).toEqual(["orbit release notes"])
  const messages = await started.client.message.list({ sessionID: session.id, limit: 200 })
  expect(JSON.stringify(messages)).not.toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
}, 30_000)
