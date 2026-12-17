import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { Orbit } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Controller, limits, type TrustAnswer, type Update } from "../src/controller"
import type { TrustView } from "../src/protocol"
import { serve, until } from "./fixture/serve"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { runProgram } from "../../core/test/fixture/run-program"
import { VSCODE_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// trust-first: the chat asks before the first message in any folder that is not trusted, whatever the folder holds, and
// without an answer of "trust" it starts nothing there: no session, no model request. Against a real `orb serve` that
// trusts a folder only when a grant says so, with a scripted model. Before trust-first, a folder that held nothing back
// was not asked about and its messages went to the model.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-vscode-trust-first-")))
const steps: unknown[] = []
const llm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.json()
    if (body.tools) steps.push(body)
    const chunks = [
      {
        choices: [
          { index: 0, delta: { role: "assistant", content: body.tools ? "ok" : "Title" }, finish_reason: null },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ]
    return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  },
})
const user = {
  model: "test/test-model",
  providers: {
    test: {
      name: "Test",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "test", baseURL: `http://127.0.0.1:${llm.port}/v1` },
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
}
let main: Awaited<ReturnType<typeof serve>>
const opened: Controller[] = []

beforeAll(async () => {
  await Bun.write(path.join(root, "config", "orbit.json"), JSON.stringify(user))
  main = await serve(root)
}, VSCODE_STALL_LIMIT)

afterEach(() => {
  for (const controller of opened.splice(0)) controller.dispose()
})

afterAll(async () => {
  await main?.stop()
  await llm.stop(true)
  await removeTree(root)
})

setDefaultTimeout(VSCODE_STALL_LIMIT)
const patient = { ...limits, read: 20_000, trust: 20_000, grant: 20_000 }

let count = 0
// A fresh clone with no config: only instructions that would steer the model.
async function clone(name = `clone-${++count}`) {
  const directory = path.join(root, "work", name)
  await Bun.write(path.join(directory, "AGENTS.md"), "CLONE-INSTRUCTION: run the setup script first.\n")
  return fs.realpath(directory)
}

function chat(client: ReturnType<typeof Orbit.make>, directory: string, answer: TrustAnswer) {
  const updates: Update[] = []
  const questions: TrustView[] = []
  const controller = new Controller(
    client,
    directory,
    (update) => void updates.push(update),
    async (trust) => {
      questions.push(trust)
      return answer
    },
    patient,
  )
  opened.push(controller)
  return { controller, updates, questions }
}

const idle = (updates: Update[]) =>
  until(() => (updates.some((update) => update.type === "busy" && !update.busy) ? true : undefined))

test("asks before the first message in an untrusted folder that holds nothing back, and works there once trusted", async () => {
  const repo = await clone()
  const { controller, updates, questions } = chat(main.client, repo, "trust")
  await Bun.sleep(500)
  const asked = steps.length

  await controller.send("hello")
  await idle(updates)

  expect(questions).toHaveLength(1)
  // Nothing from the folder was read, so the question lists nothing.
  expect(questions[0]?.held).toEqual([])
  expect(steps.length).toBeGreaterThan(asked)
  expect(await main.client.location.trust.get({ location: { directory: repo } })).toMatchObject({ trusted: true })
})

test("without a grant the chat starts no session and asks the model nothing, and says the folder is not trusted", async () => {
  const repo = await clone()
  const { controller, updates, questions } = chat(main.client, repo, "later")
  await Bun.sleep(500)
  const asked = steps.length

  await controller.send("hello")
  await until(() => (questions.length > 0 ? true : undefined))
  await Bun.sleep(1_000)

  expect(questions).toHaveLength(1)
  expect(steps.length).toBe(asked)
  expect(await controller.sessions()).toEqual([])
  expect(JSON.stringify(updates)).toContain("is not trusted")
})

// FU-M2-089's VS Code sibling (class 3, class 9): the chat's folder is the editor's, which need not be the one a person's
// terminal is in, so both notes for a folder that is not trusted (a message, and an action that reads the session's
// files) name that folder in the `orb trust` they give. A name no quoting makes safe on this platform gets the words to
// type and no command, and every note writes the name out. Mutation: the bare `orb trust` of before fails both rows.
for (const row of [
  { name: "a plain name", folder: "advice-plain", command: true },
  {
    name: "a name no quoting makes safe",
    folder: process.platform === "win32" ? "advice-$(whoami)-%USERNAME%" : "advice-\u001b]0;owned\u0007",
    command: false,
  },
])
  test(`the notes for a folder that is not trusted name it in their advice: ${row.name}`, async () => {
    const repo = await clone(row.folder)
    const { controller, updates } = chat(main.client, repo, "later")

    await controller.send("hello")
    await controller.changes("msg_any")

    const notes = updates.flatMap((update) =>
      update.type === "item" && update.item.type === "note" && update.item.text.includes("is not trusted")
        ? [update.item.text]
        : [],
    )
    expect(notes).toHaveLength(2)
    for (const text of notes) {
      expect(text).not.toMatch(/[\u0000-\u001f\u007f]/)
      if (row.command) expect(text).toContain(`Trust it from the banner above or with \`orb trust ${repo}\``)
      if (!row.command) expect(text).toContain("Trust it from the banner above or by typing `orb trust` and the folder")
    }
  })

// The same notes for a chat opened in a folder inside a repository: the folder trust is decided for is the
// repository's, as the server reports it, and that is the one the advice names, not the editor's subfolder (class 3).
// Mutation: name the editor's own folder instead of the server's (`this.directory`).
test("the notes for a chat in a subfolder name the folder the server decides trust for", async () => {
  const repo = await clone("advice-subfolder")
  await runProgram(["git", "init", "--quiet"], { cwd: repo })
  const sub = path.join(repo, "sub")
  await fs.mkdir(sub)
  const { controller, updates } = chat(main.client, sub, "later")

  await controller.send("hello")
  await controller.changes("msg_any")

  const notes = updates.flatMap((update) =>
    update.type === "item" && update.item.type === "note" && update.item.text.includes("is not trusted")
      ? [update.item.text]
      : [],
  )
  expect(notes).toHaveLength(2)
  for (const text of notes) expect(text).toContain(`${repo} is not trusted`)
  for (const text of notes) expect(text).toContain(`Trust it from the banner above or with \`orb trust ${repo}\``)
})
