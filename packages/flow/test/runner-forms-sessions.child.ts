// Run by runner-forms.test.ts in a child `bun test`, which the parent kills at its deadline: a node's search beside
// another session's pending consent form must not hang, and a wait that blocked this process would also stop the
// deadline kept inside it.
import { afterEach, expect, test } from "bun:test"
import { WebSearchTool } from "../../core/src/tool/plugin/websearch"
import { Effect } from "effect"
import path from "node:path"
import { TestLLM } from "../../ai/src/testing"
import { run } from "../src/runner"
import { cleanup, consentForm, start, within, workflow } from "./runner-forms-fixture"

afterEach(cleanup)

// The node gets its own form, which the runner cancels at once, and the other session's form stays pending for whoever
// attends it.
test("another session's pending consent form does not hold a node's search", async () => {
  const started = await start()
  // The other session takes the web search `start` queued; the node's search is queued after its form is pending.
  const other = await started.client.session.create({ title: "other", location: { directory: started.server.repo } })
  await started.client.session.prompt({ sessionID: other.id, text: "Search the web for the release notes." })
  const held = await consentForm(started.client, started.server.repo)
  expect(held.sessionID).toBe(other.id)
  await Effect.runPromise(
    started.llm.push(TestLLM.tool("call_node_search", "WebSearch", { query: "orbit release notes" })),
  )

  const finished = await within(
    run({
      client: started.client,
      workflow,
      file: path.join(started.server.repo, "search.ts"),
      directory: started.server.repo,
      trusted: false,
    }),
    "the node beside another session's consent form",
  )
  expect(finished.status).toBe("succeeded")
  const node = finished.output as { readonly sessions: ReadonlyArray<string>; readonly text: string }
  const messages = await started.client.message.list({ sessionID: node.sessions[0], limit: 200 })
  expect(JSON.stringify(messages)).toContain(JSON.stringify(WebSearchTool.NOT_ENABLED).slice(1, -1))
  const pending = (await started.client.form.list({ location: { directory: started.server.repo } })).data
  expect(pending.map((item) => item.id)).toEqual([held.id])
  expect(started.searches).toEqual([])
  await started.client.session.form.cancel({ sessionID: other.id, formID: held.id })
  await within(started.client.session.wait({ sessionID: other.id }), "the other session after its cancelled form")
}, 30_000)
