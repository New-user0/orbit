import { afterEach, expect, test } from "bun:test"
import { Orbit, type OrbitClient } from "@orbit/client"
import { WebSearchTool } from "../../core/src/tool/plugin/websearch"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { TestLLM } from "../../ai/src/testing"
import { modeFiles, startModeServer } from "../../server/test/fixture/mode-http"
import { run } from "../src/runner"
import { runProgram } from "../../core/test/fixture/run-program"
import { FLOW_STALL_LIMIT, stallLimit } from "../../core/test/fixture/runner-stall"
import { cleanup, consentForm, roots, servers, start, within, workflow } from "./runner-forms-fixture"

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

afterEach(cleanup)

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
}, FLOW_STALL_LIMIT)

// The consent form is cancelled with no message, so the tool answers as it does to a person who declined; only a question
// gets the message that tells the model to go on. Mutation: every form cancelled with the question's message.
test("a form published while the listener is live is cancelled at once", async () => {
  const started = await start()
  const feed = await started.server.feed()
  const cancels: unknown[] = []
  const client = {
    ...started.client,
    session: {
      ...started.client.session,
      form: {
        ...started.client.session.form,
        cancel: (input: Parameters<OrbitClient["session"]["form"]["cancel"]>[0]) => {
          cancels.push(input)
          return started.client.session.form.cancel(input)
        },
      },
    },
  } as OrbitClient
  const result = run({
    client,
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
  // The stream and a sweep can both hear the form, so the cancel may be asked for more than once, each time the same.
  expect(cancels).toContainEqual({ sessionID: node.sessions[0], formID: created.id })
  expect(
    cancels.filter((input) => !Bun.deepEquals(input, { sessionID: node.sessions[0], formID: created.id })),
  ).toEqual([])
  const messages = await started.client.message.list({ sessionID: node.sessions[0], limit: 200 })
  expect(JSON.stringify(messages)).toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
  expect(started.searches).toEqual([])
}, FLOW_STALL_LIMIT)

// A cancel that fails (here because the form is already settled, as when a person answered it first) changes nothing: the
// run keeps the stream it hears its sessions on. The run goes on for longer after its node than the runner waits before
// it opens a stream again. Mutation: `cancelForm` without its `catch`, and the failure ends the stream, which the runner
// then opens a second time.
test("a cancel that fails leaves the run's stream open", async () => {
  const started = await start()
  let streams = 0
  let failed = 0
  const client = {
    ...started.client,
    event: {
      ...started.client.event,
      subscribe: (options: Parameters<OrbitClient["event"]["subscribe"]>[0]) => {
        streams++
        return started.client.event.subscribe(options)
      },
    },
    session: {
      ...started.client.session,
      form: {
        ...started.client.session.form,
        cancel: async (input: Parameters<OrbitClient["session"]["form"]["cancel"]>[0]) => {
          await started.client.session.form.cancel(input)
          return started.client.session.form.cancel(input).catch((error: unknown) => {
            failed++
            throw error
          })
        },
      },
    },
  } as OrbitClient

  // No deadline of its own: what this row checks does not depend on how long the node takes.
  const finished = await run({
    client,
    workflow: {
      name: "search",
      run: async (ctx) => {
        const output = await ctx.agent("search", { prompt: "Search the web for the release notes." })
        await Bun.sleep(2_000)
        return output
      },
    },
    file: path.join(started.server.repo, "search.ts"),
    directory: started.server.repo,
    trusted: false,
  })
  expect(finished.status).toBe("succeeded")
  expect(failed).toBeGreaterThan(0)
  expect(streams).toBe(1)
}, FLOW_STALL_LIMIT)

// A question form gets a message that tells the model to go on without an answer, so the question tool fails as output
// the model reads instead of ending the step. Mutation: cancel every form without a message, and the model is handed
// the tool's bare cancellation instead.
test("a question a node asks is cancelled at once with a message that lets the model go on", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-question-"))
  roots.push(root)
  await modeFiles(root)
  const llm = await Effect.runPromise(
    TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done.", "text-done") }))),
  )
  await Effect.runPromise(
    llm.push(
      TestLLM.tool("call_question", "AskUserQuestion", {
        questions: [
          {
            question: "Which branch?",
            header: "Branch",
            options: [
              { label: "main", description: "The default branch" },
              { label: "next", description: "The release branch" },
            ],
          },
        ],
      }),
    ),
  )
  const server = await startModeServer(root, { llm })
  servers.push(server)
  const client = Orbit.make({ baseUrl: "http://orbit.local", fetch: server.fetch })
  const feed = await server.feed()
  const finished = await within(
    run({
      client,
      workflow: { name: "ask", run: (ctx) => ctx.agent("ask", { prompt: "Ask which branch to use." }) },
      file: path.join(server.repo, "ask.ts"),
      directory: server.repo,
      trusted: false,
    }),
    "the node after its question",
  )
  feed.close()
  expect(finished.status).toBe("succeeded")
  expect(feed.events.filter((event) => event.type === "form.cancelled")).toHaveLength(1)
  const node = finished.output as { readonly sessions: ReadonlyArray<string>; readonly text: string }
  expect(node.text).toBe("Done.")
  const messages = JSON.stringify(await client.message.list({ sessionID: node.sessions[0], limit: 200 }))
  expect(messages).toContain("nobody can answer this question")
}, FLOW_STALL_LIMIT)

// The run cancels only the forms of its own sessions and their subagents: a form that another session in the same folder
// opens while the run listens is left for whoever attends that session. The other session opens it between the run's two
// nodes, once the run's stream is live, and the run gets a second to hear it before its second node starts. Correct code
// never cancels it, however long that takes. Mutation: `hearForm` without the `owner` walk, and the form is cancelled.
test("a form of a session the run does not own is left pending", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-other-"))
  roots.push(root)
  await modeFiles(root)
  const llm = await Effect.runPromise(
    TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer({ fallback: TestLLM.text("Done.", "text-done") }))),
  )
  const server = await startModeServer(root, { llm })
  servers.push(server)
  const client = Orbit.make({ baseUrl: "http://orbit.local", fetch: server.fetch })
  const others: { session: string; form: string }[] = []

  const finished = await run({
    client,
    workflow: {
      name: "two",
      run: async (ctx) => {
        await ctx.agent("first", { prompt: "Say done." })
        await Effect.runPromise(llm.push(TestLLM.tool("call_other", "WebSearch", { query: "orbit release notes" })))
        const other = await client.session.create({ title: "other", location: { directory: server.repo } })
        await client.session.prompt({ sessionID: other.id, text: "Search the web for the release notes." })
        others.push({ session: other.id, form: (await consentForm(client, server.repo)).id })
        await Bun.sleep(1_000)
        return ctx.agent("second", { prompt: "Say done." })
      },
    },
    file: path.join(server.repo, "two.ts"),
    directory: server.repo,
    trusted: false,
  })
  expect(finished.status).toBe("succeeded")
  const pending = (await client.form.list({ location: { directory: server.repo } })).data
  expect(pending.map((item) => item.id)).toEqual(others.map((item) => item.form))
  await client.session.form.cancel({ sessionID: others[0].session, formID: others[0].form })
  await client.session.wait({ sessionID: others[0].session })
}, FLOW_STALL_LIMIT)

// A form a subagent of the node opens is the run's too: `hearForm` walks the form's session up to the node's, as `hear`
// does for an ask, and cancels it at once. The node starts a subagent through the Agent tool, and the subagent's one
// tool call is the web search that opens the consent form, in the subagent's session. Mutation: `hearForm` that cancels
// only a form of a session the run adopted (`policies.get(form.sessionID)`, no parent walk), and the subagent's form
// waits for good, so the node fails its 5 s deadline.
test("a form a node's subagent opens is cancelled at once", async () => {
  // The node's first step starts the subagent, whose first step searches.
  const started = await start([
    TestLLM.tool("call_agent", "Agent", {
      agent: "general",
      description: "Search the release notes",
      prompt: "Search the web for the release notes.",
    }),
    TestLLM.tool("call_search", "WebSearch", { query: "orbit release notes" }),
  ])
  const feed = await started.server.feed()
  const finished = await within(
    run({
      client: started.client,
      workflow: {
        name: "delegate",
        run: (ctx) => ctx.agent("delegate", { prompt: "Have a subagent search the web for the release notes." }),
      },
      file: path.join(started.server.repo, "delegate.ts"),
      directory: started.server.repo,
      trusted: false,
    }),
    "the node after its subagent's consent form",
  )
  feed.close()
  expect(finished.status).toBe("succeeded")
  const node = finished.output as { readonly sessions: ReadonlyArray<string>; readonly text: string }
  expect(node.text).toBe("Done.")
  const created = feed.events
    .filter((event) => event.type === "form.created")
    .map((event) => event.data.form as { readonly id: string; readonly sessionID: string })
  expect(created).toHaveLength(1)
  // The form is the subagent's, not the node's own.
  expect(created[0].sessionID).not.toBe(node.sessions[0])
  expect((await started.client.session.get({ sessionID: created[0].sessionID })).parentID).toBe(node.sessions[0])
  expect(feed.events.filter((event) => event.type === "form.cancelled").map((event) => event.data.id)).toEqual([
    created[0].id,
  ])
  expect((await started.client.form.list({ location: { directory: started.server.repo } })).data).toEqual([])
  const messages = await started.client.message.list({ sessionID: created[0].sessionID, limit: 200 })
  expect(JSON.stringify(messages)).toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
  expect(started.searches).toEqual([])
}, FLOW_STALL_LIMIT)

// A consent form another session leaves open does not hold the node's search: the node gets its own form, which the
// runner cancels at once, and the other session's form stays pending for whoever attends it. Two sessions searching at
// once must not hang, so the row (runner-forms-sessions.child.ts) runs in a child process that is killed at a deadline,
// which holds even for a wait that blocks its process. Mutation: one consent wait for the whole process in the WebSearch
// tool (`providerSelectionLock`, a single semaphore, or `RcMap.get(selections, "all")`), and the node's search waits for
// the other session's form, so it never opens one the runner could cancel and the child's node fails its 5 s deadline.
// Starting the child is a program start, which a stalled Windows runner holds, so the row takes the stall limit of its
// own slowest time, 82.53 s in the Windows JUnit of the ten green runs 48769052246 to 48803840195, above flow's slowest
// row (core's test/fixture/runner-stall.ts), and the deadline stays under it, as core's program-start rows do.
const CONSENT_ROW_LIMIT = stallLimit(82.53)
test(
  "another session's pending consent form does not hold a node's search",
  async () => {
    const child = await runProgram([process.execPath, "test", "./test/runner-forms-sessions.child.ts"], {
      cwd: path.join(import.meta.dir, ".."),
      deadline: CONSENT_ROW_LIMIT - 10_000,
    })
    const log = child.stdout.toString() + child.stderr.toString()
    expect({ code: child.exitCode, passed: /\b1 pass\b/.test(log), log: child.success ? "" : log }).toEqual({
      code: 0,
      passed: true,
      log: "",
    })
  },
  CONSENT_ROW_LIMIT,
)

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
}, FLOW_STALL_LIMIT)
