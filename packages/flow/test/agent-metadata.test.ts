import { afterEach, expect, test } from "bun:test"
import { Orbit } from "@orbit/client"
import { SessionEffort } from "../../core/src/session/effort"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { modeFiles, scriptedModel, startModeServer, type ModeServer } from "../../server/test/fixture/mode-http"
import { run } from "../src/runner"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { FLOW_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// clients-ux-52 T10 (FU-M4-146, §2.4): the text of a workflow step is not something the person typed in the session, so
// the runner sends a node's prompt as the workflow tool does, from an agent, and the effort keyword in it does not raise
// the reasoning effort. The server is the real one (`ServerFetch`, mode-http) with a scripted model, whose requests show
// whether the effort note was added. Mutation: `attempt` sends the prompt without `metadata: { origin: "agent" }`, and
// the node's request carries the note. Control: the same text prompted in a session by a person raises it.

const TEXT = "ultrathink about the release, then say ok."

const roots: string[] = []
const servers: ModeServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(roots.splice(0).map((root) => removeTree(root)))
})

async function start() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-origin-"))
  roots.push(root)
  await modeFiles(root)
  const llm = await scriptedModel()
  const server = await startModeServer(root, { llm })
  servers.push(server)
  const requests = async () => (await Effect.runPromise(llm.requests())).map((request) => JSON.stringify(request))
  return {
    server,
    client: Orbit.make({ baseUrl: "http://orbit.local", fetch: server.fetch }),
    requests,
    asked: () => Effect.runPromise(llm.wait(1)),
  }
}

test("node prompts carry origin agent, so the effort keyword in a step does not raise the effort", async () => {
  const started = await start()
  const result = await run({
    client: started.client,
    workflow: {
      name: "origin",
      run: (ctx) => ctx.agent("step", { prompt: TEXT }),
    },
    file: path.join(started.server.repo, "origin.ts"),
    directory: started.server.repo,
    trusted: false,
  })

  expect(result.status).toBe("succeeded")
  const requests = await started.requests()
  expect(requests.length).toBeGreaterThan(0)
  // The step reached the model, and without the note that a person's keyword adds.
  expect(requests.every((request) => request.includes("ultrathink about the release"))).toBe(true)
  expect(requests.filter((request) => request.includes(SessionEffort.note)).length).toBe(0)
}, FLOW_STALL_LIMIT)

test("the same text typed in a session raises the effort (control)", async () => {
  const started = await start()
  const session = await started.client.session.create({ title: "origin", location: { directory: started.server.repo } })
  await started.client.session.prompt({ sessionID: session.id, text: TEXT })
  // `session.wait` can answer before an execution took the prompt, so the model's first request is waited for first.
  await started.asked()
  await started.client.session.wait({ sessionID: session.id })

  const requests = await started.requests()
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every((request) => request.includes(SessionEffort.note))).toBe(true)
}, FLOW_STALL_LIMIT)
