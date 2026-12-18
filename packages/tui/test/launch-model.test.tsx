import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { conversation, listHeading, rewindApp, session, sessionID, withShell } from "./fixture/rewind"
import { json } from "./fixture/tui-client"

const location = {
  directory: "/tmp/orbit/packages/tui",
  project: { id: "project", directory: "/tmp/orbit", canonical: "/tmp/orbit" },
}

// Both models have variants, so a model lost to the default one shows in the footer and in the request.
async function launch(
  args: { model?: string; sessionID?: string; continue?: boolean; prompt?: string; fork?: boolean },
  options: { agentModel?: string; stored?: string } = {},
) {
  const sent: { path: string; body: unknown }[] = []
  const stored = {
    id: "ses_resumed",
    projectID: "project",
    title: "Resumed",
    agent: "build",
    model: { providerID: "demo", id: options.stored ?? "first" },
    location: { directory: location.directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const setup = await createAppFixture({
    args,
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [
            {
              id: "build",
              mode: "primary",
              hidden: false,
              permissions: [],
              ...(options.agentModel && { model: { providerID: "demo", id: options.agentModel } }),
            },
          ],
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: ["first", "second"].map((id) => ({
            id,
            providerID: "demo",
            name: `Demo ${id}`,
            variants: [{ id: "low" }, { id: "high" }],
          })),
        })
      if (request.method === "GET" && url.pathname === "/api/session") return json({ data: [stored], cursor: {} })
      if (url.pathname === "/api/session/ses_resumed") return json({ data: stored })
      if (url.pathname === "/api/session/ses_forked") return json({ data: { ...stored, id: "ses_forked", title: "Forked" } })
      if (request.method === "POST" && url.pathname === "/api/session/ses_resumed/fork") {
        sent.push({ path: url.pathname, body: await request.json().catch(() => undefined) })
        return json({ data: { ...stored, id: "ses_forked", title: "Forked" } })
      }
      if (request.method === "POST" && url.pathname === "/api/session") {
        const record: { id?: string } = await request.json()
        sent.push({ path: url.pathname, body: record })
        return json({
          data: {
            ...record,
            location: { directory: location.directory },
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (request.method !== "GET" && /^\/api\/session\//.test(url.pathname)) {
        sent.push({ path: url.pathname, body: await request.json().catch(() => undefined) })
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })
  return { setup, sent }
}

test.each([
  { model: "demo/second", variant: undefined },
  { model: "demo/second#high", variant: "high" },
  { model: "demo/second#missing", variant: undefined },
])("--model $model selects that model and its variant", async (row) => {
  const run = await launch({ model: row.model })
  await using setup = run.setup
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo second"))
  if (row.variant) await setup.waitForFrame((frame) => frame.includes(`· ${row.variant}`))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => run.sent.some((item) => item.path.endsWith("/prompt")))
  const bodies = JSON.stringify(run.sent.map((item) => item.body))
  expect(bodies).toContain('"id":"second"')
  expect(bodies).not.toContain('"id":"first"')
  expect(bodies.includes('"variant":"high"')).toBe(row.variant === "high")
})

// The person's launch model beats the agent's model and a resumed session's stored model until they pick another.
test.each([
  { name: "agent model, control", args: {}, agentModel: "first", shown: "Demo first", id: "first" },
  { name: "agent model", args: { model: "demo/second#high" }, agentModel: "first", shown: "Demo second", id: "second" },
  { name: "-s, control", args: { sessionID: "ses_resumed" }, shown: "Demo first", id: "first" },
  {
    name: "-s / -r <id>",
    args: { sessionID: "ses_resumed", model: "demo/second#high" },
    shown: "Demo second",
    id: "second",
  },
  { name: "-c", args: { continue: true, model: "demo/second#high" }, shown: "Demo second", id: "second" },
])("--model against a stored choice: $name", async (row) => {
  const run = await launch(row.args, { agentModel: row.agentModel })
  await using setup = run.setup
  await setup.ready
  // A resumed session draws its title in the tab rail; wait for it so the footer is the session's, not home's.
  if (row.args.sessionID || row.args.continue) await setup.waitForFrame((frame) => frame.includes("Resumed"))
  await setup.waitForFrame((frame) => frame.includes(row.shown))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => run.sent.some((item) => item.path.endsWith("/prompt")))
  const bodies = JSON.stringify(run.sent.map((item) => item.body))
  expect(bodies).toContain(`"id":"${row.id}"`)
  expect(bodies).not.toContain(`"id":"${row.id === "first" ? "second" : "first"}"`)
  expect(bodies.includes('"variant":"high"')).toBe(row.args.model?.endsWith("#high") === true)
})

// A launch's prompt (`orb -s <id> "text"`, `-c`, and each with `--fork`) goes to the session the launch opens: the route
// carries it as `initialPrompt`, the session's input is seeded with it and the launch sends it. The fork rows send it to
// the forked session, not the one forked. Mutation: navigate with the old key `prompt` at app.tsx's four launch routes
// and the row of that route never sends.
test.each([
  { name: "-s", args: { sessionID: "ses_resumed" }, session: "ses_resumed" },
  { name: "-c", args: { continue: true }, session: "ses_resumed" },
  { name: "-c --fork", args: { continue: true, fork: true }, session: "ses_forked" },
  { name: "-s --fork", args: { sessionID: "ses_resumed", fork: true }, session: "ses_forked" },
])("a launch prompt with $name goes to the session the launch opens", async (row) => {
  const run = await launch({ ...row.args, prompt: "fix the build" })
  await using setup = run.setup
  await setup.ready
  await setup.waitFor(() => run.sent.some((item) => item.path === `/api/session/${row.session}/prompt`))
  const sent = run.sent.find((item) => item.path === `/api/session/${row.session}/prompt`)
  expect(JSON.stringify(sent?.body)).toContain("fix the build")
  expect(run.sent.some((item) => item.path.endsWith("/fork"))).toBe(row.args.fork === true)
})

// /fork from a prompt opens the forked session with that prompt in its input: the dialog navigates with the route's
// `initialPrompt` and the session seeds its input from it. Mutation: navigate with the old key `prompt` (dialog-fork.tsx)
// and the forked session's input stays empty.
test("forking from a prompt puts that prompt in the forked session's input", async () => {
  await using state = await tmpdir()
  const forked = { ...session, id: "ses_forked", title: "Forked from the parser" }
  const forks: unknown[] = []
  await using setup = await rewindApp({
    state: state.path,
    answer: (request) => {
      if (request.path === `/api/session/${sessionID}/fork`) {
        forks.push(request.body)
        return json({ data: forked })
      }
      if (request.path === "/api/session/ses_forked") return json({ data: forked })
      if (/^\/api\/session\/ses_forked\/(message|inbox|permission)$/.test(request.path))
        return json({ data: [], cursor: {} })
      return undefined
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Renamed it."))
  await setup.mockInput.typeText("/fork")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Fork session") && frame.includes("Full session"))
  // Down from "Full session": the newest prompt, then "Rename the helper".
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.currentFocusedEditor?.plainText === "Rename the helper")
  expect(forks).toEqual([{ before: "msg_0003" }])
})

// A conversation rewind to a command the person ran with `!` puts the command back in the input, in shell mode, so
// sending it runs it again. Mutation: refill the shell row as a plain prompt (routes/session/index.tsx refill) and the
// input is not in shell mode.
test("a conversation rewind to a shell row puts the command back in the input in shell mode", async () => {
  await using state = await tmpdir()
  await using setup = await rewindApp({ state: state.path, messages: withShell("ls -la") })
  await setup.waitForFrame((frame) => frame.includes("Renamed it."))
  await setup.mockInput.typeText("/rewind")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
  setup.mockInput.pressArrow("up")
  setup.mockInput.pressArrow("up")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Conversation only"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.currentFocusedEditor?.plainText === "ls -la")
  const frame = await setup.waitForFrame((frame) => !frame.includes(listHeading) && frame.includes("ls -la"))
  // Shell mode marks the input row with `!`.
  expect(frame).toContain("│ ! ls -la")
})

// A conversation rewind puts the prompt back in the input as the person gave it: a user prompt as its text, a skill as the
// command that activates it, a shell row as its command in shell mode (routes/session/index.tsx refill). Mutation: refill
// nothing, or a shell row as a plain prompt, and the row fails.
test.each([
  {
    name: "a prompt",
    messages: conversation.map((message) => (message.id === "msg_0005" ? { ...message, text: "Fix the title" } : message)),
    shown: "Fix the title",
    shell: false,
  },
  {
    name: "a skill",
    messages: [
      ...conversation.slice(0, 4),
      { id: "msg_0004s", type: "skill", skill: "skl_deploy", name: "deploys", text: "SKILL", time: { created: Date.now() - 30 * 60_000 } },
      ...conversation.slice(4),
    ],
    shown: "/deploys ",
    shell: false,
  },
  { name: "a shell row", messages: [...withShell("ls -la")], shown: "ls -la", shell: true },
])("a conversation rewind to $name puts it back in the input", async (row) => {
  await using state = await tmpdir()
  await using setup = await rewindApp({ state: state.path, messages: [...row.messages], guard: true })
  await setup.waitForFrame((frame) => frame.includes("Renamed it."))
  await setup.mockInput.typeText("/rewind")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes(listHeading) && frame.includes("(current)"))
  // Up from "(current)": the newest prompt (and a row before it), as the list orders them.
  setup.mockInput.pressArrow("up")
  if (row.name !== "a prompt") setup.mockInput.pressArrow("up")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Conversation only"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.currentFocusedEditor?.plainText === row.shown)
  const frame = await setup.waitForFrame((frame) => !frame.includes(listHeading))
  // Shell mode marks the input row with `!`.
  expect(frame.includes(`│ ! ${row.shown}`)).toBe(row.shell)
})
