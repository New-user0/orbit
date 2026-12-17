import { afterAll, beforeAll, expect, test } from "bun:test"
import { Orbit } from "@orbit/client"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { plain } from "@orbit/flow/plain"
import { isolatedEnv } from "../../cli/test/fixture/environment"
import { outgoing, place } from "../src/context"
import { Controller, limits, type Update } from "../src/controller"
import { createNoticeTracker } from "../src/notify"
import type { Item, ModeView } from "../src/protocol"
import { legacyToolName } from "../src/tool-name"
import { describe } from "../src/webview/present"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { serve } from "./fixture/serve"
import { VSCODE_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// A real `orb serve` with a scripted OpenAI-compatible model: a prompt that asks to "Create <name>.txt" gets a Write call
// for that file in the session's folder, and "Create OUT:<name>.txt" one for that file in `outside`, a folder beside
// every project of this file; every other step gets a reply. It answers by what it is asked, not by the order of the
// steps, so a row whose prompt did not go out (FU-M4-226) cannot hand its Write call to the next row. A prompt that
// carries a marker a test registered in `holds` waits at its first step until the test releases it (clients-ux-21 T9).
const steps: unknown[] = []
const hostileBody = "First line\nx‮y\x9bz"
const hostileFile = "gone-‮\x9b.txt"
const hostileLine = "refused ‮\x9b here"
const holds = new Map<string, { reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }>()
// clients-ux-21 part 4. `CUT-OFF`: the first attempt stops at the output limit with a draft, and the runner asks again at
// the model's maximum (an output-escalation notice that replaces the draft). `INCOMPLETE`: the first attempt's stream
// ends after some text with no finish reason, and the runner continues it in a new message.
const draft = "A draft that stopped at the output limit."
const whole = "The whole reply."
const cuts: Record<string, (attempt: number) => Response> = {
  "CUT-OFF": (attempt) =>
    attempt === 1
      ? sse([{ delta: { role: "assistant", content: draft } }], "length")
      : sse([{ delta: { content: whole } }], "stop"),
  // The same draft, then a Write call whose input the output limit cut off mid-stream.
  "CUT-TOOL": (attempt) =>
    attempt === 1
      ? sse(
          [
            { delta: { role: "assistant", content: draft } },
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_cut",
                    type: "function",
                    function: { name: "Write", arguments: '{"file_path":"cut.txt","content":"a long' },
                  },
                ],
              },
            },
          ],
          "length",
        )
      : sse([{ delta: { content: whole } }], "stop"),
  INCOMPLETE: (attempt) =>
    attempt === 1
      ? unfinished([{ delta: { role: "assistant", content: "Hello " } }])
      : sse([{ delta: { content: "world." } }], "stop"),
}
const attempts = new Map<string, number>()
const llm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const body = await request.json()
    if (!body.tools) return sse([{ delta: { content: "Title" } }], "stop")
    steps.push(body)
    const messages: Array<{ role: string; content?: unknown }> = body.messages
    const asked = messages.at(-1)?.role === "tool" ? "" : JSON.stringify(messages.at(-1)?.content ?? "")
    const marker = [...holds.keys()].find((key) => asked.includes(key))
    const held = marker === undefined ? undefined : holds.get(marker)
    if (marker !== undefined && held) {
      holds.delete(marker)
      held.reached.resolve()
      await held.release.promise
    }
    // clients-ux-21 part 4: a step whose history carries a marker of `cuts` is answered by the attempt it is: the first
    // ends as the marker says, and the next one finishes.
    const history = JSON.stringify(messages)
    const cut = Object.keys(cuts).find((key) => history.includes(key))
    if (cut !== undefined) {
      const attempt = (attempts.get(cut) ?? 0) + 1
      attempts.set(cut, attempt)
      return cuts[cut]?.(attempt) ?? sse([], "stop")
    }
    // clients-ux-21 part 2 (P2-T3): text a model wrote, a tool's failure and a provider's refusal, each carrying a
    // right-to-left override and a C1 control (U+009B starts an escape sequence on a terminal that takes 8-bit controls).
    if (asked.includes("BIDI-TEXT")) return sse([{ delta: { content: hostileBody } }], "stop")
    if (asked.includes("BIDI-TOOL")) return sse([call("Read", { file_path: hostileFile })], "tool_calls")
    if (asked.includes("PLAIN-TOOL")) return sse([call("Read", { file_path: "plain-tool.txt" })], "tool_calls")
    // The model's thinking, and a file whose text a tool reads back, carry the same characters.
    if (asked.includes("BIDI-THINK"))
      return sse([{ delta: { reasoning_content: hostileBody } }, { delta: { content: "Thought." } }], "stop")
    if (asked.includes("BIDI-READ")) return sse([call("Read", { file_path: "bidi-read.txt" })], "tool_calls")
    if (asked.includes("BIDI-FAIL"))
      return Response.json({ error: { message: hostileLine, type: "invalid_request_error" } }, { status: 400 })
    const named = /Create (OUT:)?([\w-]+\.txt)/.exec(asked)
    const file = named?.[1] ? path.join(outside, named[2] ?? "") : named?.[2]
    if (file)
      return sse(
        [
          {
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "Write", arguments: JSON.stringify({ file_path: file, content: "hi\n" }) },
                },
              ],
            },
          },
        ],
        "tool_calls",
      )
    return sse([{ delta: { content: "Wrote " } }, { delta: { content: "hello.txt." } }], "stop")
  },
})
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-vscode-"))
const workspace = path.join(root, "workspace")
const outside = path.join(root, "outside")
const server: { process?: ReturnType<typeof Bun.spawn>; url?: string } = {}

beforeAll(async () => {
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.mkdir(workspace, { recursive: true })
  await Bun.write(
    path.join(root, "config", "orbit.json"),
    JSON.stringify({
      model: "test/test-model",
      // Edits inside the workspace are allowed by default; ask, so the chat shows the approval with its diff. The read
      // rule and the policy decide the editor field's rows below.
      permissions: [
        { action: "edit", resource: "*", effect: "ask" },
        { action: "Read", resource: "secret/*", effect: "deny" },
      ],
      experimental: { policies: [{ action: "permission", resource: "Read:private/*", effect: "deny" }] },
      commands: { review: { template: "Review $ARGUMENTS with care. EXPANDED-BODY" } },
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
    }),
  )
  const child = Bun.spawn([process.execPath, "run", "src/index.ts", "serve", "--port", "0"], {
    cwd: path.join(import.meta.dir, "..", "..", "cli"),
    env: isolatedEnv(root, { ORBIT_PASSWORD: "secret", ORBIT_CONFIG: undefined, ORBIT_CONFIG_CONTENT: undefined }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  server.process = child
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let output = ""
  while (!server.url) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`orb serve exited: ${output}`)
    output += decoder.decode(chunk.value)
    server.url = /server listening on (\S+)/.exec(output)?.[1]
  }
  reader.releaseLock()
  // The first trust read of the workspace boots its location, which took longer than the controller's 2 s read limit on
  // a loaded runner, and the chat then dropped the row's prompt. The rows start once the server answers that read.
  await connect().location.trust.get({ location: { directory: workspace } })
}, VSCODE_STALL_LIMIT)

afterAll(async () => {
  server.process?.kill()
  await server.process?.exited
  // The servers of the mode rows (clients-ux-21), which keep files under `root` too.
  for (const running of await Promise.all(servers.values())) await running.stop()
  await llm.stop(true)
  await removeTree(root)
}, VSCODE_STALL_LIMIT)

test("a chat shows the reply, surfaces the edit with its patch, and applies it once approved", async () => {
  const client = Orbit.make({
    baseUrl: server.url ?? "",
    headers: { authorization: `Basic ${btoa("orbit:secret")}` },
  })
  const items = new Map<string, Item>()
  const busy: boolean[] = []
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
  )
  // The event stream must be connected before the prompt so no event is missed.
  await Bun.sleep(500)

  await controller.send("Create hello.txt containing hi")
  const permission = await until(() => [...items.values()].find((item) => item.type === "permission"))
  // The config's `edit * ask` is an ask that someone wrote, which an "always" could not lift, so nothing is offered to save.
  expect(permission).toMatchObject({ action: "Edit", status: "pending", canSave: false })
  if (permission?.type !== "permission") throw new Error("Expected a permission")
  expect(permission.files[0]?.patch).toContain("+hi")

  await controller.reply(permission.id, "once")
  await until(() => (busy.at(-1) === false ? true : undefined))

  expect(await Bun.file(path.join(workspace, "hello.txt")).text()).toBe("hi\n")
  const tool = [...items.values()].find((item) => item.type === "tool")
  expect(tool).toMatchObject({ name: "Write", status: "completed", input: { file_path: "hello.txt" } })
  expect([...items.values()].find((item) => item.type === "text")).toMatchObject({ text: "Wrote hello.txt." })
  expect(items.get(permission.id)).toMatchObject({ status: "once" })

  // History lists the session, and opening it in another chat replays the same transcript.
  const sessions = await controller.sessions()
  expect(sessions).toHaveLength(1)
  const replayed = new Map<string, Item>()
  const views: ModeView[] = []
  const other = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "item") replayed.set(update.item.id, update.item)
      if (update.type === "mode") views.push(update.view)
    },
    neverAsked,
  )
  await other.open(sessions[0]?.id ?? "")
  // Opening a session shows the mode the server reads for it.
  expect(views.at(-1)).toMatchObject({ mode: "default" })
  expect([...replayed.values()].map((item) => item.type)).toEqual(["user", "tool", "text"])
  expect([...replayed.values()].find((item) => item.type === "tool")).toMatchObject({
    name: "Write",
    status: "completed",
    input: { file_path: "hello.txt", content: "hi\n" },
  })
  other.dispose()
  controller.dispose()
}, VSCODE_STALL_LIMIT)

function connect() {
  return Orbit.make({ baseUrl: server.url ?? "", headers: { authorization: `Basic ${btoa("orbit:secret")}` } })
}

// A chat on a client; `until` ends when the reply has finished.
async function chat(client: ReturnType<typeof connect>) {
  const items = new Map<string, Item>()
  const logs: string[] = []
  const busy: boolean[] = []
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "log") return void logs.push(update.text)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
  )
  await Bun.sleep(500)
  return { controller, items, logs, busy }
}

// clients-ux-21 P3-T4, matrix row 24, FU-M4-083 (class 14): the stalled-route row. Trust reads have a wait of their own,
// `wait.trust`, beside `wait.read`, so a trust read that is slow under load does not refuse the send before the row
// reaches the route it stalls. Forced: every trust read is held 1 s while `wait.read` is 300 ms, and the stalled route is
// the prompt's, which only ends when the chat gives up on it. On the base the trust reads take `wait.read`, time out, and
// the message is refused as "the server's trust could not be reached" before any prompt goes out. Mutation: read trust
// with `wait.read` again.
test("a trust read slower than the read wait still reaches the stalled route, through wait.trust", async () => {
  const real = connect()
  const reached = Promise.withResolvers<void>()
  const client: typeof real = {
    ...real,
    location: {
      ...real.location,
      trust: {
        ...real.location.trust,
        get: async (...args: Parameters<typeof real.location.trust.get>) => {
          await held(1_000, args[1]?.signal)
          return real.location.trust.get(...args)
        },
      },
    } as typeof real.location,
    session: {
      ...real.session,
      prompt: (_input: unknown, options?: { signal?: AbortSignal }) => {
        reached.resolve()
        return new Promise<never>((_, reject) =>
          options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }),
        )
      },
    } as typeof real.session,
  }
  const logs: string[] = []
  // Built apart from the call, so the base, whose limits have no `trust`, still takes it.
  const wait = { ...limits, read: 300, grant: 10_000, trust: 10_000 }
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "log") logs.push(update.text)
    },
    neverAsked,
    wait,
  )

  void controller.send("Held trust")
  const arrived = await Promise.race([reached.promise.then(() => true), Bun.sleep(20_000).then(() => false)])

  expect(logs.filter((line) => line.includes("could not read workspace trust"))).toEqual([])
  expect(arrived).toBe(true)
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// FU-M4-083, the review's folder read: the review of a session's changes reads the trust of the chat's folder and of the
// session's folder, and both reads take `wait.trust` too. Forced as P3-T4: every trust read is held 1 s while
// `wait.read` is 300 ms. Mutation: read either folder's trust with `wait.read`, and the folders are refused as
// unavailable.
test("the folders of a review read trust through wait.trust", async () => {
  const real = connect()
  const client: typeof real = {
    ...real,
    location: {
      ...real.location,
      trust: {
        ...real.location.trust,
        get: async (...args: Parameters<typeof real.location.trust.get>) => {
          await held(1_000, args[1]?.signal)
          return real.location.trust.get(...args)
        },
      },
    } as typeof real.location,
  }
  const session = await real.session.create({ location: { directory: workspace } })
  const controller = new Controller(client, workspace, () => undefined, neverAsked, {
    ...limits,
    read: 300,
    trust: 10_000,
  })

  const folders = await controller.folders(session.id)

  expect(folders).not.toHaveProperty("refused")
  expect(folders).toHaveProperty("folders")
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// FU-M4-080 and the coordinator decision of 17 Dec (classes 7 and 13), forced: an answer that never comes is not an
// outcome, since the server goes on admitting the prompt (prompt-admission.test.ts drives that through a real hook). The
// chat sends the prompt again under the same ID until the server answers, and says meanwhile that the message is still
// being admitted. The stand-in leaves the first `silent` requests unanswered and hands the rest to the server. Rows:
// answered on the third request; Stop while no request is answered, after which nothing is sent again and the chat
// says it cannot tell (the one case left, as asking again would admit the prompt anew); and leaving the session, after
// which nothing is sent again or said. Mutations: a new ID on a retry; one retry and then "may or may not" (the first
// row); asking again after Stop; asking again after leaving.
function silent(count: number) {
  const real = connect()
  const prompts: Array<Parameters<typeof real.session.prompt>[0]> = []
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      prompt: (...args: Parameters<typeof real.session.prompt>) => {
        prompts.push(args[0])
        if (prompts.length > count) return real.session.prompt(...args)
        const signal = args[1]?.signal
        return new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        )
      },
    },
  }
  const items = new Map<string, Item>()
  const drawn: Item[] = []
  const logs: string[] = []
  const busy: boolean[] = []
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "log") return void logs.push(update.text)
      if (update.type === "remove") return void items.delete(update.id)
      if (update.type !== "item") return
      items.set(update.item.id, update.item)
      drawn.push(update.item)
    },
    neverAsked,
    { ...limits, read: 5_000, trust: 10_000, prompt: 300 },
  )
  const notes = () => [...items.values()].flatMap((item) => (item.type === "note" ? [item] : []))
  const admitting = () => drawn.some((item) => item.type === "note" && item.id.startsWith("admitting:"))
  return { real, controller, prompts, items, drawn, logs, busy, notes, admitting }
}

test("a prompt with no answer is sent again under the same ID until the server answers", async () => {
  const chat = silent(2)

  await chat.controller.send("No answer twice")

  const id = chat.prompts[0]?.id
  expect(id).toBeString()
  expect(chat.prompts.map((prompt) => prompt.id)).toEqual([id, id, id])
  expect(chat.drawn).toContainEqual(expect.objectContaining({ id: `admitting:${id}`, tone: "muted" }))
  expect(chat.notes()).toEqual([])
  expect([...chat.items.values()].find((item) => item.type === "user")).toMatchObject({ messageID: id })
  const sessionID = (await chat.controller.sessions())[0]?.id ?? ""
  const history = (await chat.real.message.list({ sessionID, limit: 50, order: "asc" })).data
  const pending = await chat.real.session.inbox.list({ sessionID })
  expect([...history, ...pending].filter((message) => message.id === id)).toHaveLength(1)
  expect(chat.logs.filter((line) => line.includes("not sent"))).toEqual([])
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

test("Stop while no request is answered sends nothing more and says the outcome is not known", async () => {
  const chat = silent(Number.POSITIVE_INFINITY)

  const sent = chat.controller.send("Stopped unanswered")
  await until(() => (chat.admitting() ? true : undefined))
  await chat.controller.stop()
  const asked = chat.prompts.length
  // A chat that went on asking would never end its send, so the count is read after a bounded wait first.
  await Promise.race([sent, Bun.sleep(5_000)])
  expect(chat.prompts.length).toBe(asked)
  await sent

  expect(chat.notes().map((note) => note.text)).toEqual([expect.stringContaining("Stopped. The Orbit service did not")])
  expect(chat.busy.at(-1)).toBe(false)
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

test("leaving the session while no request is answered sends nothing more and says nothing", async () => {
  const chat = silent(Number.POSITIVE_INFINITY)

  const sent = chat.controller.send("Left unanswered")
  await until(() => (chat.admitting() ? true : undefined))
  chat.controller.reset()
  const asked = chat.prompts.length
  const busy = chat.busy.length
  await Promise.race([sent, Bun.sleep(5_000)])
  expect(chat.prompts.length).toBe(asked)
  await sent

  // Starting over clears the chat's view itself (`Chat.reset` in extension.ts); nothing is drawn for the session it left.
  expect(chat.notes().filter((note) => note.tone === "error")).toEqual([])
  expect(chat.busy.length).toBe(busy)
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// Two messages sent one after the other are admitted side by side, and Stop belongs to the one still waiting: the first
// one's answer must not take Stop away from it. Forced: the first request is answered only once the second is waiting,
// and the second is never answered. Mutation: clear the prompt being admitted when any admission ends (the second is
// sent again after Stop, forever).
test("Stop after an earlier message is admitted still stops the message that is waiting", async () => {
  const real = connect()
  const prompts: string[] = []
  const first = Promise.withResolvers<void>()
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      prompt: async (...args: Parameters<typeof real.session.prompt>) => {
        prompts.push(args[0].text ?? "")
        if (args[0].text === "first") return first.promise.then(() => real.session.prompt(args[0]))
        const signal = args[1]?.signal
        return new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        )
      },
    },
  }
  const items = new Map<string, Item>()
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "remove") return void items.delete(update.id)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
    { ...limits, read: 5_000, trust: 10_000, prompt: 300 },
  )

  const sentFirst = controller.send("first")
  await until(() => (prompts.includes("first") ? true : undefined))
  const sentSecond = controller.send("second")
  await until(() => (prompts.includes("second") ? true : undefined))
  first.resolve()
  await sentFirst
  await controller.stop()
  const asked = prompts.length
  // A chat that went on asking would never end its send, so the count is read after a bounded wait first.
  await Promise.race([sentSecond, Bun.sleep(5_000)])
  expect(prompts.length).toBe(asked)
  await sentSecond

  // The first message's reply is stopped too, and says so in its own note.
  const notes = [...items.values()].flatMap((item) => (item.type === "note" ? [item.text] : []))
  expect(notes).toContainEqual(expect.stringContaining("Stopped. The Orbit service did not"))
  controller.dispose()
}, VSCODE_STALL_LIMIT)

test("a message with no editor context admits no synthetic message", async () => {
  const client = connect()
  const first = steps.length
  const { controller, busy } = await chat(client)

  await controller.send("Just a question")
  await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))

  const sessionID = (await controller.sessions())[0]?.id ?? ""
  const history = (await client.message.list({ sessionID, limit: 50, order: "asc" })).data
  expect(history.map((message) => message.type)).not.toContain("synthetic")
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// Review of m5-quality fix loop 1 (classes 3 and 8): the open file and its selection go as the prompt's editor field, so
// the server decides the file by the person's read rules and policies before the model is shown the selection, as it
// decides a mention. A file nothing denies is the control.
test.each([
  ["a file a Read rule denies", "secret/key.ts", false],
  ["a file a policy denies", "private/key.ts", false],
  ["a file nothing denies", "src/open.ts", true],
])(
  "the selection of %s reaches the model only when its read is allowed",
  async (_, file, kept) => {
    const client = connect()
    const first = steps.length
    const { controller, busy } = await chat(client)

    await controller.send("What is selected?", "1 line selected", {
      path: path.join(workspace, file),
      selection: { start: 1, end: 1, text: "SELECTED-MARKER" },
    })
    await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))

    const sent = JSON.stringify(steps[first])
    expect(sent).toContain("What is selected?")
    if (kept) expect(sent).toContain("SELECTED-MARKER")
    else expect(sent).not.toContain("SELECTED-MARKER")
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// clients-ux-21 part 3 (§2.3, §2a.2; FU-M4-35, -079, -080, -081). The editor's whole context, the open file with its
// selection and the problems VS Code reports in it, goes with the prompt in one request, in its `editor` field, so the
// server's read rules decide all of it and a failed or retried prompt leaves nothing behind. The rows send as the chat's
// `send` case does (`extension.ts`): the editor's state through `outgoing`, with both chips on, and what it returns to
// the controller. That one step changes with the case; extension-review.test.ts pins that the case hands `outgoing`'s
// result to the controller.
function fromEditor(controller: Controller, text: string, file: string, marker: string) {
  const sent = outgoing(
    { file: true, problems: true },
    {
      file: {
        file: place(workspace, file),
        path: file,
        language: "plaintext",
        selection: { startLine: 1, endLine: 1, text: `${marker}-SELECTION` },
      },
      problems: {
        file: place(workspace, file),
        diagnostics: [{ line: 1, column: 1, severity: "error", message: `${marker}-PROBLEM` }],
      },
    },
  )
  return controller.send(text, sent.shown, sent.editor)
}

// A client on the server above that writes down every synthetic admission the chat asks for.
function recording() {
  const real = connect()
  const synthetic: unknown[] = []
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      synthetic: (...args: Parameters<typeof real.session.synthetic>) => {
        synthetic.push(args[0])
        return real.session.synthetic(...args)
      },
    },
  }
  return { client, synthetic }
}

// P3-T1, matrix rows 20 and 21 (FU-M4-35, class 8): a file the person's read rules deny, and a path that names a share
// or a device, are dropped by the server with everything that goes with them: the selection, the file's name and its
// problems. No hidden synthetic message carries any of it past the read rules. That the share or device spelling is
// refused before any disk access is sweep-m6-a-tools' row (ownership row 56, core's session-prompt-editor.test.ts); here
// the VS Code door reaches it. Control: a file nothing denies sends its selection and its problems to the model, in the
// same request and with no synthetic message either. On the base the problems go as a synthetic message the read rules
// never see. Mutation: send the problems as a synthetic message again (rows 20 and 21 see the marker and the call).
// The fourth column is the name that must not reach the model with a dropped field; /dev/zero's is a common word.
test.each([
  ["a file a Read rule denies (row 20)", path.join(workspace, "secret", "secret.env"), "DENIED", "secret.env"],
  [
    "a share or device spelling (row 21)",
    process.platform === "win32" ? "\\\\host\\share\\device.env" : "/dev/zero",
    "DEVICE",
    process.platform === "win32" ? "device.env" : "DEVICE-PROBLEM",
  ],
  ["a file nothing denies (control)", path.join(workspace, "src", "allowed.ts"), "ALLOWED", undefined],
])(
  "editor context goes in the prompt's field and the read rules apply: %s",
  async (_, file, marker, hidden) => {
    const recorded = recording()
    const first = steps.length
    const { controller, busy } = await chat(recorded.client)

    await fromEditor(controller, `What is wrong? ${marker}`, file, marker)
    await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))

    expect(recorded.synthetic).toEqual([])
    const sent = JSON.stringify(steps[first])
    expect(sent).toContain(`What is wrong? ${marker}`)
    if (hidden === undefined) {
      expect(sent).toContain(`${marker}-SELECTION`)
      expect(sent).toContain(`${marker}-PROBLEM`)
    }
    if (hidden !== undefined) {
      expect(sent).not.toContain(`${marker}-SELECTION`)
      expect(sent).not.toContain(`${marker}-PROBLEM`)
      expect(sent).not.toContain(hidden)
    }
    const sessionID = (await controller.sessions())[0]?.id ?? ""
    const history = (await recorded.client.message.list({ sessionID, limit: 50, order: "asc" })).data
    expect(history.map((message) => message.type)).not.toContain("synthetic")
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// P3-T3, matrix row 23 (FU-M4-079, class 7): a prompt the server answers with an error admits nothing, so its context is
// not left waiting for the next message, which may be about another file. The stand-in turns the first prompt into one
// the server refuses (an editor field with an empty path fails decoding, 400); the person then sends again and the
// server accepts it. One user message holds the context, the model reads it once, and one log line says the first was
// not sent. On the base the first message's context was admitted on its own, with resume off, before the prompt failed,
// and goes to the model with the second's. Mutation: admit the context apart from the prompt again.
test("a failed prompt leaves no context behind", async () => {
  const recorded = recording()
  const real = recorded.client
  const prompts: unknown[] = []
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      prompt: (...args: Parameters<typeof real.session.prompt>) => {
        prompts.push(args[0])
        if (prompts.length === 1) return real.session.prompt({ ...args[0], editor: { path: "" } }, args[1])
        return real.session.prompt(...args)
      },
    },
  }
  const first = steps.length
  const { controller, busy, logs } = await chat(client)

  await fromEditor(controller, "First try FAILED-ONE", path.join(workspace, "src", "one.ts"), "FAILED-ONE")
  await fromEditor(controller, "Second try SENT-TWO", path.join(workspace, "src", "two.ts"), "SENT-TWO")
  await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))

  expect(prompts).toHaveLength(2)
  expect(recorded.synthetic).toEqual([])
  const sent = JSON.stringify(steps[first])
  expect(sent).not.toContain("FAILED-ONE")
  expect(sent.split("SENT-TWO-PROBLEM")).toHaveLength(2)
  const sessionID = (await controller.sessions())[0]?.id ?? ""
  const history = (await real.message.list({ sessionID, limit: 50, order: "asc" })).data
  expect(history.map((message) => message.type)).not.toContain("synthetic")
  const users = history.filter((message) => message.type === "user")
  expect(users.map((message) => message.text)).toEqual(["Second try SENT-TWO"])
  expect(users[0]).toMatchObject({ editor: { path: path.join(workspace, "src", "two.ts") } })
  expect(logs.filter((line) => line.includes("not sent"))).toHaveLength(1)
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// P3-T3, matrix row 23 (FU-M4-080, classes 7 and 14), forced: the server admits the first prompt but its answer never
// reaches the chat, which gives up on it at its time limit and sends the prompt again with the same client-chosen ID.
// The server keeps the first admission (V2 Session Core), so one user message stands, with the ID both requests carried,
// and the chat never says the message was not sent, because the server answered no error. The stand-in releases the
// held answer only once the first admission is done, so the retry is always the duplicate. On the base the prompt
// carries no ID and has no time limit, so it waits for the held answer for ever. Mutation: a new ID on the retry (two
// user messages).
test("a prompt whose answer is late is sent again with the same ID and admitted once", async () => {
  const real = connect()
  const prompts: Array<Parameters<typeof real.session.prompt>[0]> = []
  const client: typeof real = {
    ...real,
    session: {
      ...real.session,
      prompt: (...args: Parameters<typeof real.session.prompt>) => {
        prompts.push(args[0])
        if (prompts.length > 1) return real.session.prompt(...args)
        const admitted = real.session.prompt(args[0])
        const signal = args[1]?.signal
        return new Promise<never>((_, reject) =>
          signal?.addEventListener(
            "abort",
            () => void admitted.then(() => reject(signal.reason), () => reject(signal.reason)),
            { once: true },
          ),
        )
      },
    },
  }
  const items = new Map<string, Item>()
  const logs: string[] = []
  // Every limit of the chat is short, so the held answer is given up on soon, except the trust reads'.
  const wait = {
    ...limits,
    ...Object.fromEntries(Object.keys(limits).map((key) => [key, 1_000])),
    read: 5_000,
    trust: 10_000,
  }
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "log") return void logs.push(update.text)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
    wait,
  )

  void fromEditor(controller, "Late answer LATE-ONE", path.join(workspace, "src", "late.ts"), "LATE-ONE")
  await until(() => (prompts.length > 0 ? true : undefined))
  const id = prompts[0]?.id
  expect(id).toBeString()
  await until(() =>
    prompts.length > 1 && [...items.values()].some((item) => item.type === "user" && item.messageID === id)
      ? true
      : undefined,
  )

  expect(prompts.map((prompt) => prompt.id)).toEqual([id, id])
  const sessionID = (await controller.sessions())[0]?.id ?? ""
  const history = (await real.message.list({ sessionID, limit: 50, order: "asc" })).data
  const users = history.filter((message) => message.type === "user")
  expect(users.map((message) => [message.id, message.text])).toEqual([[String(id), "Late answer LATE-ONE"]])
  expect(logs.filter((line) => line.includes("not sent"))).toEqual([])
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// P3-T5, matrix row 25 (FU-M4-081, parity): reopening a session draws the muted line about the editor context under each
// user message whose stored `editor` field holds it, from that field, as it was drawn when the message was sent. Control:
// a message sent with no editor context gets no line. On the base `open()` draws no line at all. Mutation: drop the
// line in `open()`.
test("reopening draws the context line", async () => {
  const client = connect()
  const first = steps.length
  const { controller, items, busy } = await chat(client)
  await fromEditor(controller, "With context REOPEN", path.join(workspace, "src", "reopen.ts"), "REOPEN")
  await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))
  const live = [...items.values()].find((item) => item.type === "user")
  expect(live).toMatchObject({ context: "1 line selected in src/reopen.ts · 1 problem in src/reopen.ts" })
  const second = steps.length
  await controller.send("Without context")
  await until(() => (busy.at(-1) === false && steps.length > second ? true : undefined))
  const sessionID = (await controller.sessions())[0]?.id ?? ""

  const replayed = new Map<string, Item>()
  const other = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "item") replayed.set(update.item.id, update.item)
    },
    neverAsked,
  )
  await other.open(sessionID)
  const users = [...replayed.values()].flatMap((item) => (item.type === "user" ? [[item.text, item.context]] : []))
  expect(users).toEqual([
    ["With context REOPEN", live?.type === "user" ? live.context : "missing"],
    ["Without context", undefined],
  ])
  other.dispose()
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// P3-T5, matrix row 25, the denied rows (review round 1 of p3; coordinator decision of 17 Dec, parity): the live line is
// drawn from the field the server admitted, as the reopened one is, so a file the read rules deny (row 20) and a share
// or device spelling (row 21), whose whole field the server drops, get no line live or reopened. The allowed row above
// is the control. Before the fix the live chat drew the extension's own line, naming the selection and the problems the
// model never got. Mutation: draw the line from what was asked (`shown`) again.
test.each([
  ["a file a Read rule denies (row 20)", path.join(workspace, "secret", "secret.env")],
  ["a share or device spelling (row 21)", process.platform === "win32" ? "\\\\host\\share\\device.env" : "/dev/zero"],
])(
  "the live line equals the reopened line, and there is none, for %s",
  async (_, file) => {
    const client = connect()
    const first = steps.length
    const { controller, items, busy } = await chat(client)
    await fromEditor(controller, "Dropped context DROPPED", file, "DROPPED")
    await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))
    const live = [...items.values()].flatMap((item) => (item.type === "user" ? [[item.text, item.context]] : []))
    const sessionID = (await controller.sessions())[0]?.id ?? ""

    const replayed = new Map<string, Item>()
    const other = new Controller(
      client,
      workspace,
      (update) => {
        if (update.type === "item") replayed.set(update.item.id, update.item)
      },
      neverAsked,
    )
    await other.open(sessionID)
    const reopened = [...replayed.values()].flatMap((item) => (item.type === "user" ? [[item.text, item.context]] : []))
    expect(live).toEqual([["Dropped context DROPPED", undefined]])
    expect(reopened).toEqual(live)
    other.dispose()
    controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// Review of m5-quality fix loop 1: reopening a session draws a slash command's prompt as the command that was run, as
// the terminal UI does; its expansion is the model's. A plain prompt is drawn as its text (the control).
test("reopening a session shows a slash command's prompt as its command and a plain prompt as its text", async () => {
  const client = connect()
  const first = steps.length
  const { controller, busy } = await chat(client)
  await controller.send("Plain question")
  await until(() => (busy.at(-1) === false && steps.length > first ? true : undefined))
  const sessionID = (await controller.sessions())[0]?.id ?? ""

  await client.session.command({ sessionID, name: "review", text: "src/a.ts" })
  const answered = async () => {
    const history = (await client.message.list({ sessionID, limit: 50, order: "asc" })).data
    return history.at(-1)?.type === "assistant" && history.filter((message) => message.type === "user").length === 2
  }
  const deadline = Date.now() + 30_000
  while (!(await answered()) && Date.now() < deadline) await Bun.sleep(50)

  const replayed = new Map<string, Item>()
  const other = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "item") replayed.set(update.item.id, update.item)
    },
    neverAsked,
  )
  await other.open(sessionID)
  const users = [...replayed.values()].flatMap((item) => (item.type === "user" ? [item.text] : []))
  expect(users).toEqual(["Plain question", "/review src/a.ts"])
  expect(JSON.stringify([...replayed.values()])).not.toContain("EXPANDED-BODY")
  other.dispose()
  controller.dispose()
}, VSCODE_STALL_LIMIT)

// Waits `ms`, or rejects with the signal's reason once it aborts first, as a request held on the way does.
function held(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(signal.reason)
      },
      { once: true },
    )
  })
}

// The server of this file trusts every folder (ORBIT_TRUST_PROJECT in `isolatedEnv`), so nothing may ask about trust.
function neverAsked(): never {
  throw new Error("A trusted folder was asked about trust")
}

async function until<T>(read: () => T | undefined, timeout = 30_000): Promise<T | undefined> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await Bun.sleep(50)
  }
  return undefined
}

// One tool call from the scripted model.
function call(name: string, input: Record<string, unknown>) {
  return {
    delta: {
      role: "assistant",
      tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: JSON.stringify(input) } }],
    },
  }
}

function sse(deltas: Array<{ delta: Record<string, unknown> }>, finish: string) {
  const chunks = [
    ...deltas.map((item) => ({ choices: [{ index: 0, delta: item.delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ]
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
}

// A stream that ends after its deltas with no finish reason: the response was cut off on the way.
function unfinished(deltas: Array<{ delta: Record<string, unknown> }>) {
  const chunks = deltas.map((item) => ({ choices: [{ index: 0, delta: item.delta, finish_reason: null }] }))
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

// clients-ux-21 part 1: the permission-mode dropdown. Its rows run on servers of their own, started on first use, because
// the server above asks for every edit by a rule the person wrote, which no mode lifts, and one row needs the
// organization's managed settings. Both use the scripted model above and trust their folders, and each is told it runs
// in a sandbox, so a runner that tests as root still offers bypass to a session that was allowed it. Each folder is a git
// repository, so its project is that folder and `outside` is beside it.
//
// In M6 Orbit's default posture allows every edit in the project without a question (program decision 8; it flips in M7
// with permissions-8a), so the question a mode can change here is the folder question about `outside`: default and
// accept-edits ask it, bypass lifts it (permissions-7-p1).
type Logged = { readonly method: string; readonly path: string; readonly body: string }
type Served = Awaited<ReturnType<typeof serve>> & { readonly workspace: string }
const servers = new Map<string, Promise<Served>>()

function started(name: "mode" | "managed" | "recovery") {
  const existing = servers.get(name)
  if (existing) return existing
  const next = (async () => {
    const home = path.join(root, name)
    const folder = path.join(home, "workspace")
    await fs.mkdir(path.join(home, "config"), { recursive: true })
    await fs.mkdir(path.join(home, "managed"), { recursive: true })
    await fs.mkdir(folder, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    const init = Bun.spawn(["git", "init", "--quiet", folder], { stdout: "ignore", stderr: "ignore" })
    if ((await init.exited) !== 0) throw new Error("git init failed")
    await Bun.write(
      path.join(home, "config", "orbit.json"),
      JSON.stringify({
        model: "test/test-model",
        // The recovery rows (clients-ux-21 part 4) need the runner's own output cap below the model's limit, so a reply that
        // stops at it is asked again at the maximum.
        ...(name === "recovery" && { output_token_cap: 2_000 }),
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
      }),
    )
    if (name === "managed")
      await Bun.write(
        path.join(home, "managed", "managed-settings.json"),
        JSON.stringify({ managed: { disable_bypass_permissions: true } }),
      )
    const running = await serve(home, {
      ORBIT_TRUST_PROJECT: "1",
      ORBIT_SANDBOXED: "1",
      ORBIT_MANAGED_DIR: path.join(home, "managed"),
    })
    // As above: the rows start once the server answers the first trust read of the folder.
    await running.client.location.trust.get({ location: { directory: folder } })
    return { ...running, workspace: folder }
  })()
  servers.set(name, next)
  return next
}

/**
 * A chat on one of those servers whose client writes down every request it makes, so a row can see what was sent.
 * `allow` is the person's `orbit.allowDangerouslySkipPermissions`; `rewrite` may change an answer before the client reads
 * it; `folder` is the chat's folder when it is not the server's workspace. The chat is returned once the read of the mode
 * it starts in has answered, unless `early` asks for it at once (a row that holds that read on purpose).
 */
async function modeChat(
  name: "mode" | "managed" = "mode",
  allow = false,
  rewrite?: (request: Logged, response: Response) => Promise<Response>,
  folder?: string,
  early = false,
) {
  const running = await started(name)
  const requests: Logged[] = []
  // The server subscribes the stream before it sends `server.connected`, so once that frame arrives no event is missed.
  const stream = { connected: false }
  const client = Orbit.make({
    baseUrl: running.url,
    headers: { authorization: `Basic ${btoa("orbit:secret")}` },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const logged = {
        method: request.method,
        path: new URL(request.url).pathname,
        body: request.body ? await request.clone().text() : "",
      }
      requests.push(logged)
      const response = await fetch(request)
      const answered = rewrite ? await rewrite(logged, response) : response
      if (logged.path !== "/api/event" || !answered.body) return answered
      const decoder = new TextDecoder()
      const read = { text: "" }
      return new Response(
        answered.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, output) {
              if (!stream.connected) read.text += decoder.decode(chunk, { stream: true })
              if (read.text.includes('"server.connected"')) stream.connected = true
              output.enqueue(chunk)
            },
          }),
        ),
        { status: answered.status, headers: answered.headers },
      )
    }) as typeof fetch,
  })
  const items = new Map<string, Item>()
  const busy: boolean[] = []
  const views: ModeView[] = []
  const controller = new Controller(
    client,
    folder ?? running.workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "mode") return void views.push(update.view)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
    limits,
    { allowBypass: () => allow },
  )
  // The event stream must be connected before the first prompt so no event is missed.
  if ((await until(() => stream.connected || undefined)) !== true)
    throw new Error("The chat's event stream did not connect")
  // The first create asks for bypass (`allow_bypass`) and for the mode the button showed only from that read's answer, and
  // nothing orders the read before a row's first send: a first `config.effective` can be slow under load. Until it has
  // answered the button shows `reading`.
  if (
    !early &&
    (await until(() => (views.at(-1) === undefined || views.at(-1) === "reading" ? undefined : true))) !== true
  )
    throw new Error("The mode the chat starts in was not read")
  const session = async () => (await controller.sessions())[0]?.id ?? ""
  return {
    running,
    client,
    controller,
    requests,
    items,
    views,
    session,
    mark: () => busy.length,
    // The run that began after `from` has ended.
    settled: async (from: number) => {
      if ((await until(() => (busy.slice(from).includes(true) && busy.at(-1) === false ? true : undefined))) !== true)
        throw new Error("The run did not end")
    },
    state: async () => running.client.session.permissionMode.get({ sessionID: await session() }),
    permissions: () => [...items.values()].filter((item) => item.type === "permission"),
    last: () => views.at(-1),
  }
}

const modeOf = (view: ModeView | undefined) => (typeof view === "object" ? view.mode : view)
const exists = (file: string) => Bun.file(file).exists()
const posted = (requests: ReadonlyArray<Logged>, ending: string) =>
  requests.filter((request) => request.method === "POST" && request.path.endsWith(ending))

function hold(marker: string) {
  const held = { reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
  holds.set(marker, held)
  return held
}

// T9, rows 1 and 2 (control): prompt 1 finishes in default, then prompt 2 is admitted and its first step is held at the
// model. Both chats were allowed bypass by the person's setting. In the `dropdown` row the person picks Skip all prompts
// while it is held; the mode is read when the edit is decided, so prompt 2's Write beside the project runs without a
// card. The `control` row has the same history and no change, and asks. Mutation: post the view without calling `set`,
// and the dropdown row gets a card and no file. (The spec's row picks Accept edits, which in M6 changes no question a
// real server asks: see above.)
test.each([
  ["dropdown", "bypass"],
  ["control", undefined],
] as const)(
  "a queued prompt runs in the mode the dropdown just chose (%s)",
  async (row, chosen) => {
    const chat = await modeChat("mode", true)
    const first = chat.mark()
    await chat.controller.send("Say hello for T9")
    await chat.settled(first)
    expect(chat.permissions()).toEqual([])

    const held = hold(`HOLD-T9-${row}`)
    const second = chat.mark()
    await chat.controller.send(`Create OUT:t9-${row}.txt HOLD-T9-${row}`)
    await held.reached.promise
    if (chosen) await chat.controller.setMode(chosen)
    held.release.resolve()

    const file = path.join(outside, `t9-${row}.txt`)
    if (chosen) {
      await chat.settled(second)
      expect(await exists(file)).toBe(true)
      expect(chat.permissions()).toEqual([])
      expect((await chat.state()).mode).toBe("bypass")
      expect(modeOf(chat.last())).toBe("bypass")
      return chat.controller.dispose()
    }
    const card = await until(() => chat.permissions()[0])
    expect(card).toMatchObject({ status: "pending" })
    await chat.controller.reply(card?.id ?? "", "reject")
    await chat.settled(second)
    expect(await exists(file)).toBe(false)
    expect((await chat.state()).mode).toBe("default")
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T10, row 14: a mode picked before the chat has a session goes with the create, and no separate `set` is made. A create
// that asks for Plan names the plan agent too, which a server older than the permission modes needs (class 7); on this
// current server it starts in plan as before, and Ask first leaves it for build. Mutation: name build whatever the mode,
// and the plan row's create names build.
test.each([
  ["accept-edits", "build"],
  ["plan", "plan"],
] as const)(
  "a mode chosen before the first session is sent on create (%s)",
  async (mode, agent) => {
    const chat = await modeChat()
    await chat.controller.setMode(mode)
    const first = chat.mark()
    await chat.controller.send("Say hello for T10")
    await chat.settled(first)

    const created = posted(chat.requests, "/api/session")
    expect(created).toHaveLength(1)
    expect(JSON.parse(created[0]?.body ?? "{}")).toMatchObject({ permission_mode: mode, agent })
    expect(posted(chat.requests, "/permission-mode")).toEqual([])
    expect((await chat.state()).mode).toBe(mode)
    expect(modeOf(await until(() => chat.last()))).toBe(mode)
    const sessionID = await chat.session()
    expect((await chat.client.session.get({ sessionID })).agent).toBe(agent)
    await chat.controller.setMode("default")
    expect((await chat.client.session.get({ sessionID })).agent).toBe("build")
    expect(modeOf(chat.last())).toBe("default")
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T1, row 3: Plan is a mode like the others. Choosing it puts the root in plan on the server, as the plan agent, and Ask
// first leaves it for build. A change made elsewhere (here, straight through the API) reaches the view through
// `session.permission.mode.selected`. Control: another chat's session is unchanged, and its view never follows.
test("the dropdown sets the server's mode, and plan switches the agent", async () => {
  const chat = await modeChat()
  const other = await modeChat()
  const first = chat.mark()
  await chat.controller.send("Say hello for T1")
  await chat.settled(first)
  const sessionID = await chat.session()
  const otherFirst = other.mark()
  await other.controller.send("Say hello for T1 from the other chat")
  await other.settled(otherFirst)
  const otherID = (await other.controller.sessions()).find((session) => session.id !== sessionID)?.id ?? ""

  await chat.controller.setMode("plan")
  expect((await chat.running.client.session.permissionMode.get({ sessionID })).mode).toBe("plan")
  expect((await chat.client.session.get({ sessionID })).agent).toBe("plan")
  expect(modeOf(chat.last())).toBe("plan")

  await chat.controller.setMode("default")
  expect((await chat.running.client.session.permissionMode.get({ sessionID })).mode).toBe("default")
  expect((await chat.client.session.get({ sessionID })).agent).toBe("build")
  expect(modeOf(chat.last())).toBe("default")

  await chat.running.client.session.permissionMode.set({ sessionID, mode: "accept-edits" })
  expect(await until(() => (modeOf(chat.last()) === "accept-edits" ? true : undefined))).toBe(true)
  // Switching to the plan agent elsewhere is entering plan, and the view follows that too.
  await chat.running.client.session.switchAgent({ sessionID, agent: "plan" })
  expect(await until(() => (modeOf(chat.last()) === "plan" ? true : undefined))).toBe(true)

  expect((await chat.running.client.session.permissionMode.get({ sessionID: otherID })).mode).toBe("default")
  expect((await chat.client.session.get({ sessionID: otherID })).agent).toBe("build")
  expect(other.views.map(modeOf).filter((mode) => mode !== "default" && mode !== "reading")).toEqual([])

  // A new session starts on Ask first, read again once the chat starts over, and so does one after a choice that never
  // reached a session.
  const started = () => until(() => (modeOf(chat.last()) === "reading" ? undefined : modeOf(chat.last())))
  chat.controller.reset()
  expect(modeOf(chat.last())).toBe("reading")
  expect(await started()).toBe("default")
  await chat.controller.setMode("plan")
  expect(modeOf(chat.last())).toBe("plan")
  chat.controller.reset()
  expect(modeOf(chat.last())).toBe("reading")
  expect(await started()).toBe("default")
  chat.controller.dispose()
  other.controller.dispose()
}, VSCODE_STALL_LIMIT)

// Class 13: a mode chosen before the first session that the server refuses at the create costs that prompt: one error
// note with the server's sentence written out by `plain` (the answer here carries a U+202E the test adds to it) and the
// prompt's text to send again, as the trust notes give it, no session and no prompt, and the menu back on Ask first. The
// note names the mode the create asked for. The next prompt asks for no mode and runs. The 403 row is bypass, which the
// organization turned off after the chat read that bypass is available (the read's answer says it is, as it would if the
// managed file were written between the read and the send); the 400 row is auto, which nothing here can decide.
test.each([
  ["bypass", 403, "Skip all prompts"],
  ["auto", 400, "Auto"],
] as const)(
  "a mode refused at the create is a note, and the prompt waits for the person (%s)",
  async (mode, status, label) => {
    const added = "‮"
    const refused: number[] = []
    const chat = await modeChat("managed", true, async (request, response) => {
      if (request.path === "/api/config/effective") {
        const body = await response.json()
        return Response.json({ ...body, permissions: { ...body.permissions, bypass: true } })
      }
      if (request.method !== "POST" || !request.path.endsWith("/api/session") || response.ok) return response
      refused.push(response.status)
      const body = await response.json()
      return Response.json({ ...body, message: `${body.message}${added}` }, { status: response.status })
    })
    // The refused create falls back to the mode the chat starts in, so that read must have answered first: until it has,
    // the button rightly claims no mode and shows `reading`.
    expect(await until(() => (typeof chat.last() === "object" ? chat.last() : undefined))).toMatchObject({
      mode: "default",
    })
    await chat.controller.setMode(mode)
    expect(modeOf(chat.last())).toBe(mode)

    await chat.controller.send("Say hello for the refused create")
    expect(refused).toEqual([status])
    const created = posted(chat.requests, "/api/session")
    expect(created.map((request) => JSON.parse(request.body))).toEqual([
      expect.objectContaining({ permission_mode: mode, allow_bypass: true }),
    ])
    expect(posted(chat.requests, "/prompt")).toEqual([])
    const notes = () =>
      [...chat.items.values()].flatMap((item) => (item.type === "note" && item.tone === "error" ? [item.text] : []))
    expect(notes()).toEqual([expect.stringMatching(new RegExp(`^The message was not sent in ${label}: The `))])
    expect(notes()[0]).not.toContain(added)
    expect(notes()[0]).toContain(plain(added))
    // The webview cleared the input when it sent the prompt, so the note is the only place left with its text.
    expect(notes()[0]).toEndWith(` Send it again: ${JSON.stringify("Say hello for the refused create")}`)
    // The server's sentence is closed by one full stop, whether or not it ends with one.
    expect(notes()[0]).toMatch(/[^.]\. Send it again: /)
    expect(chat.last()).toEqual({
      mode: "default",
      available: ["default", "accept-edits", "plan", "bypass", "dont-ask"],
      allowBypass: true,
    })

    const first = chat.mark()
    await chat.controller.send("Say hello after the refused create")
    await chat.settled(first)
    expect(JSON.parse(posted(chat.requests, "/api/session")[1]?.body ?? "{}")).not.toHaveProperty("permission_mode")
    expect(posted(chat.requests, "/prompt")).toHaveLength(1)
    expect(notes()).toHaveLength(1)
    // Once the session exists, the menu offers what the server offers it, which leaves bypass out here.
    expect(chat.last()).toEqual({
      mode: "default",
      available: ["default", "accept-edits", "plan", "dont-ask"],
      allowBypass: false,
    })
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// Class 7: a starting mode the person's config names that the server cannot use (auto, which nothing runs in M6) starts the
// session in default, and the state's notice says why. The chat that created the session shows it once, as a muted note
// written out by `plain`, and not again when the mode is read after a change. Control: a folder that configures no
// starting mode shows nothing. Mutations: drop the note, and the first row has none; make it in every read, and the
// change adds a second.
test.each([
  ["a configured auto", { permission_mode: "auto" }, 1],
  ["no configured mode", {}, 0],
] as const)(
  "a starting mode the server could not use is said once (%s)",
  async (name, config, shown) => {
    const running = await started("mode")
    const folder = path.join(root, "mode", name.replaceAll(" ", "-"))
    await fs.mkdir(folder, { recursive: true })
    const init = Bun.spawn(["git", "init", "--quiet", folder], { stdout: "ignore", stderr: "ignore" })
    if ((await init.exited) !== 0) throw new Error("git init failed")
    await Bun.write(path.join(folder, "orbit.json"), JSON.stringify(config))
    await running.client.location.trust.get({ location: { directory: folder } })
    const chat = await modeChat("mode", false, undefined, folder)
    const first = chat.mark()
    await chat.controller.send(`Say hello for the notice (${name})`)
    await chat.settled(first)
    const notices = () =>
      [...chat.items.values()].flatMap((item) => (item.type === "note" && item.tone === "muted" ? [item.text] : []))
    const state = await chat.state()
    expect(state.mode).toBe("default")
    expect(notices()).toEqual(state.notice === undefined ? [] : [plain(state.notice)])
    expect(notices()).toHaveLength(shown)

    await chat.controller.setMode("accept-edits")
    const accepted = () => chat.views.filter((view) => modeOf(view) === "accept-edits").length
    expect(await until(() => (accepted() >= 2 ? true : undefined))).toBe(true)
    expect(notices()).toHaveLength(shown)
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// Class 8, before the first session (coordinator decision of 10 Dec, after review round 4): the button shows the mode the
// create will start in, as the server resolves the folder's configured permission_mode, and the first message runs in
// that mode. Each row is a trusted folder whose orbit.json names a mode, and nothing is chosen; the person's bypass
// setting is off. The message asks to write beside the project, the question each mode decides differently here:
// accept-edits and Ask first ask it (the card names the mode it was asked in), bypass writes without asking, and
// don't-ask refuses it without a card. The last row's read of the starting mode fails: the button says so and claims no
// mode, and the message is held with one note, since the session started in a mode the button did not show; sent again,
// it runs in that mode. Mutations: draw Ask first before the session whatever the server says, and the accept-edits,
// bypass and don't-ask rows draw it; send a message whose mode was not shown, and the failed row sends it at once.
test.each([
  ["accept-edits", "accept-edits", "ok", "asked"],
  ["bypass", "bypass", "ok", "written"],
  ["dont-ask", "dont-ask", "ok", "refused"],
  ["none", undefined, "ok", "asked"],
  ["a failed read", "accept-edits", "failed", "asked"],
] as const)(
  "before the first session the button shows the mode the chat starts in, and the message runs in it (%s)",
  async (name, configured, read, outcome) => {
    const running = await started("mode")
    const folder = path.join(root, "mode", `start-${name.replaceAll(" ", "-")}`)
    await fs.mkdir(folder, { recursive: true })
    const init = Bun.spawn(["git", "init", "--quiet", folder], { stdout: "ignore", stderr: "ignore" })
    if ((await init.exited) !== 0) throw new Error("git init failed")
    await Bun.write(path.join(folder, "orbit.json"), JSON.stringify(configured ? { permission_mode: configured } : {}))
    await running.client.location.trust.get({ location: { directory: folder } })
    const chat = await modeChat(
      "mode",
      false,
      async (request, response) =>
        read === "failed" && request.path === "/api/config/effective"
          ? Response.json({ message: "The config could not be read" }, { status: 500 })
          : response,
      folder,
    )
    const mode = configured ?? "default"
    const before = await until(() => {
      const view = chat.last()
      return view === undefined || view === "reading" ? undefined : view
    })
    if (read === "failed") expect(before).toBe("failed")
    else
      expect(before).toEqual({
        mode,
        available: ["default", "accept-edits", "plan", ...(mode === "bypass" ? ["bypass" as const] : []), "dont-ask"],
        allowBypass: mode === "bypass",
      })
    const notes = () =>
      [...chat.items.values()].flatMap((item) => (item.type === "note" && item.tone === "error" ? [item.text] : []))
    const file = path.join(outside, `start-${name.replaceAll(" ", "-")}.txt`)
    const text = `Create OUT:${path.basename(file)}`
    const first = chat.mark()
    await chat.controller.send(text)
    const created = posted(chat.requests, "/api/session")
    expect(created).toHaveLength(1)
    expect(JSON.parse(created[0]?.body ?? "{}")).not.toHaveProperty("permission_mode")
    // With the setting off the chat asked for nothing, and the server offers bypass only to the session it started in it.
    expect(await chat.state()).toMatchObject({ mode, allow_bypass: mode === "bypass" })
    if (read === "failed") {
      expect(posted(chat.requests, "/prompt")).toEqual([])
      expect(notes()).toEqual([
        `The message was not sent: The permission mode the chat starts in could not be read before the message was sent. Send it again to run it in Accept edits: ${JSON.stringify(text)}`,
      ])
      expect(modeOf(chat.last())).toBe(mode)
      await chat.controller.send(text)
    }
    if (read === "ok") expect(notes()).toEqual([])
    expect(posted(chat.requests, "/prompt")).toHaveLength(1)
    if (outcome === "asked") {
      const card = await until(() => chat.permissions()[0])
      expect(card).toMatchObject({ status: "pending", ...(mode !== "default" && { mode }) })
      await chat.controller.reply(card?.id ?? "", "reject")
    }
    await chat.settled(first)
    expect(await exists(file)).toBe(outcome === "written")
    if (outcome !== "asked") expect(chat.permissions()).toEqual([])
    expect(modeOf(chat.last())).toBe(mode)
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T3, row 5 and class 13: the organization turned bypass off, and the person's setting is on. A refusal is one error note
// with the server's sentence written out by `plain` (the answer here carries a U+202E the test adds to it), then the state
// is read again and the view stays where the server says. The 400 row (auto, which nothing here can decide) is the same.
test.each([
  ["bypass", 403],
  ["auto", 400],
] as const)(
  "a refused %s is a note and the view is read again",
  async (mode, status) => {
    const added = "‮"
    const refused: number[] = []
    const chat = await modeChat("managed", true, async (request, response) => {
      if (request.method !== "POST" || !request.path.endsWith("/permission-mode") || response.ok) return response
      refused.push(response.status)
      const body = await response.json()
      return Response.json({ ...body, message: `${body.message}${added}` }, { status: response.status })
    })
    const created = await chat.running.client.session.create({ location: { directory: chat.running.workspace } })
    await chat.controller.open(created.id)
    expect(modeOf(await until(() => chat.last()))).toBe("default")
    const before = chat.requests.length
    const shown = chat.views.length

    await chat.controller.setMode(mode)

    expect(refused).toEqual([status])
    const sent = chat.requests.slice(before)
    const set = sent.findIndex((request) => request.method === "POST" && request.path.endsWith("/permission-mode"))
    expect(JSON.parse(sent[set]?.body ?? "{}")).toMatchObject({
      mode,
      ...(mode === "bypass" ? { allow_bypass: true } : {}),
    })
    // The setting goes only with bypass.
    if (mode !== "bypass") expect(JSON.parse(sent[set]?.body ?? "{}")).not.toHaveProperty("allow_bypass")
    expect(
      sent.slice(set + 1).some((request) => request.method === "GET" && request.path.endsWith("/permission-mode")),
    ).toBe(true)
    const notes = [...chat.items.values()].flatMap((item) =>
      item.type === "note" && item.tone === "error" ? [item.text] : [],
    )
    expect(notes).toHaveLength(1)
    expect(notes[0]).not.toContain(added)
    expect(notes[0]).toContain(plain(added))
    // The refused mode is never drawn once the opened session's mode is known.
    expect(
      chat.views
        .slice(shown)
        .map(modeOf)
        .filter((value) => value !== "default"),
    ).toEqual([])
    expect((await chat.running.client.session.permissionMode.get({ sessionID: created.id })).mode).toBe("default")
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T5b, row 8: bypass is offered only to a session the person's own setting allowed it, and without the setting no request
// carries `allow_bypass` at all. The chat reads the state once its session exists. Control: with the setting, the create
// carries it and bypass is offered.
test.each([
  ["without the setting", false],
  ["with the setting", true],
] as const)(
  "bypass is offered only with the setting (%s)",
  async (_, allow) => {
    const chat = await modeChat("mode", allow)
    const first = chat.mark()
    await chat.controller.send("Say hello for T5b")
    await chat.settled(first)

    const view = await until(() => chat.last())
    if (typeof view !== "object") throw new Error("Expected the chat's view of the mode")
    expect(view.mode).toBe("default")
    expect(view.allowBypass).toBe(allow)
    expect(view.available.includes("bypass")).toBe(allow)
    // Choosing bypass all the same: the server refuses it to a session that was not allowed it, and the request does not
    // ask for it either.
    await chat.controller.setMode("bypass")
    expect((await chat.state()).mode).toBe(allow ? "bypass" : "default")
    expect(modeOf(chat.last())).toBe(allow ? "bypass" : "default")
    const carrying = chat.requests.filter((request) => request.body.includes("allow_bypass"))
    if (allow)
      expect(JSON.parse(posted(chat.requests, "/api/session")[0]?.body ?? "{}")).toMatchObject({ allow_bypass: true })
    if (!allow) expect(carrying).toEqual([])
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T5b with the setting, the documented limit (class 8): the chat asks for bypass only once the server has said it is
// available here, so a message sent while the button still reads "Reading mode…" starts a session that is never offered
// bypass, though the setting is on. The read of the mode the chat starts in is held until the create has gone. Control:
// the row above with the setting, whose read answered first. Mutation: send `allow_bypass` from the setting alone, and
// this create carries it and the session is offered bypass.
test("with the setting, a message sent before the mode is read starts a session without bypass", async () => {
  const created = Promise.withResolvers<void>()
  const chat = await modeChat(
    "mode",
    true,
    async (request, response) => {
      if (request.path === "/api/config/effective") await created.promise
      if (request.method === "POST" && request.path.endsWith("/api/session")) created.resolve()
      return response
    },
    undefined,
    true,
  )
  expect(chat.last()).toBe("reading")
  const first = chat.mark()
  await chat.controller.send("Say hello before the mode is read")
  await chat.settled(first)

  const create = JSON.parse(posted(chat.requests, "/api/session")[0]?.body ?? "{}")
  expect(create).not.toHaveProperty("allow_bypass")
  expect(create).not.toHaveProperty("permission_mode")
  expect(await chat.state()).toMatchObject({ mode: "default", allow_bypass: false })
  const view = await until(() => chat.last())
  if (typeof view !== "object") throw new Error("Expected the chat's view of the mode")
  expect(view.available.includes("bypass")).toBe(false)
  expect(view.allowBypass).toBe(false)
  expect(posted(chat.requests, "/prompt")).toHaveLength(1)
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// T6, row 9: in Accept edits the model's edit in the project is written with no card. A question the mode does not lift
// still reaches the person as a card, and the chat never answers it for them (no auto-accept): the folder question about
// `outside` is asked in accept-edits as in Ask first, the control. The accept-edits semantics are built
// (permissions-7-p1). (The spec's control is an edit in the project that Ask first asks about, which the M6 posture
// allows: see above.)
test.each([
  ["accept-edits, in the project", "accept-edits", "t6-accept.txt", false],
  ["accept-edits, beside the project", "accept-edits", "OUT:t6-accept-out.txt", true],
  ["default, beside the project", undefined, "OUT:t6-default-out.txt", true],
] as const)(
  "no card in accept-edits (%s)",
  async (_, chosen, name, asked) => {
    const chat = await modeChat()
    if (chosen) await chat.controller.setMode(chosen)
    const first = chat.mark()
    await chat.controller.send(`Create ${name}`)
    const file = name.startsWith("OUT:") ? path.join(outside, name.slice(4)) : path.join(chat.running.workspace, name)
    if (!asked) {
      await chat.settled(first)
      expect(await exists(file)).toBe(true)
      expect(chat.permissions()).toEqual([])
      expect((await chat.state()).mode).toBe("accept-edits")
      return chat.controller.dispose()
    }
    const card = await until(() => chat.permissions()[0])
    expect(card).toMatchObject({ status: "pending" })
    await Bun.sleep(500)
    expect(await exists(file)).toBe(false)
    await chat.controller.reply(card?.id ?? "", "reject")
    await chat.settled(first)
    expect(await exists(file)).toBe(false)
    expect((await chat.state()).mode).toBe(chosen ?? "default")
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// T6, row 11: with the person's setting on, choosing Plan sends `allow_bypass` with the create, and the server reads plan
// with bypass allowed. What Plan then does with an edit is permissions-7-p2's to pin (ownership row 12): this row pins only
// the door.
test("no card in accept-edits: Plan with the setting on sends allow_bypass, and the server reads plan with it", async () => {
  const chat = await modeChat("mode", true)
  await chat.controller.setMode("plan")
  const first = chat.mark()
  await chat.controller.send("Say hello for T6 in plan")
  await chat.settled(first)

  expect(JSON.parse(posted(chat.requests, "/api/session")[0]?.body ?? "{}")).toMatchObject({
    permission_mode: "plan",
    allow_bypass: true,
  })
  expect(await chat.state()).toMatchObject({ mode: "plan", allow_bypass: true })
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// clients-ux-21 part 4: replaced attempts, dropped streams and continued replies, on the `recovery` server. The chat writes
// down every update the controller sends and every request its client makes, and the test can cut its event stream the
// way a dropped connection does (the stream fails), after which the controller connects again.
//
// The controller's own update types are read through `kind`, so a row can look for updates the base does not send yet:
// `{ type: "remove", id }` takes an item away (FU-M2-024), and `{ type: "connection", state: "lost" }` says the stream
// dropped (FU-M3-086).
const kind = (update: Update): { readonly type: string; readonly id?: string; readonly state?: string } => update

async function recoveryChat() {
  const running = await started("recovery")
  const requests: Logged[] = []
  const updates: Update[] = []
  const streams: Array<{ connected: boolean; cut: (error: Error) => void }> = []
  const client = Orbit.make({
    baseUrl: running.url,
    headers: { authorization: `Basic ${btoa("orbit:secret")}` },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const at = new URL(request.url).pathname
      requests.push({ method: request.method, path: at, body: "" })
      const response = await fetch(request)
      if (at !== "/api/event" || !response.body) return response
      const decoder = new TextDecoder()
      const read = { text: "" }
      const stream = { connected: false, cut: (_: Error) => {} }
      streams.push(stream)
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            start(controller) {
              stream.cut = (error) => controller.error(error)
            },
            transform(chunk, output) {
              if (!stream.connected) read.text += decoder.decode(chunk, { stream: true })
              if (read.text.includes('"server.connected"')) stream.connected = true
              output.enqueue(chunk)
            },
          }),
        ),
        { status: response.status, headers: response.headers },
      )
    }) as typeof fetch,
  })
  const items = new Map<string, Item>()
  const controller = new Controller(
    client,
    running.workspace,
    (update) => {
      updates.push(update)
      const loose = kind(update)
      if (loose.type === "remove" && loose.id !== undefined) items.delete(loose.id)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
  )
  if ((await until(() => streams[0]?.connected || undefined)) !== true)
    throw new Error("The chat's event stream did not connect")
  const busy = () => updates.flatMap((update) => (update.type === "busy" ? [update.busy] : []))
  return {
    running,
    controller,
    requests,
    updates,
    items,
    busy,
    connected: () => streams.filter((stream) => stream.connected).length,
    cut: () => streams.at(-1)?.cut(new Error("The connection dropped")),
    texts: (map = items) => [...map.values()].flatMap((item) => (item.type === "text" ? [item.text] : [])),
    session: async () => (await controller.sessions())[0]?.id ?? "",
    // The run that began after `from` busy updates has ended.
    settled: async (from: number) => {
      const ended = () => busy().slice(from).includes(true) && busy().at(-1) === false
      if ((await until(() => (ended() ? true : undefined))) !== true) throw new Error("The run did not end")
    },
  }
}

// P4-T1, row 27 (FU-M2-024): the first attempt stops at the output limit with a draft, and the runner asks again at the
// model's maximum with an output-escalation notice that names the draft's message. The draft was drawn while it streamed;
// the notice takes it away, so the chat shows the whole reply once, live and when the session is opened again. Round 2:
// the whole attempt goes, also a Write call whose input the limit cut off, which the runner fails without running and
// whose card the chat drew live. Mutations: ignore `replaces` in the controller, and the draft stays beside the reply;
// take away only text and reasoning, and the failed card stays in the live chat.
test.each([
  ["a text draft", "CUT-OFF", []],
  ["a draft with a cut-off tool call", "CUT-TOOL", ["tool:call_cut"]],
])("a replaced attempt with %s is removed live and on open", async (_name, marker, cards) => {
  const chat = await recoveryChat()
  const first = chat.busy().length
  await chat.controller.send(`Write the ${marker} reply`)
  await chat.settled(first)

  // The server escalated: the draft's message is in the history, and the notice names it.
  const sessionID = await chat.session()
  const history = (await chat.running.client.message.list({ sessionID, limit: 50, order: "asc" })).data
  const notice = history.find(
    (message) => message.type === "synthetic" && message.metadata?.notice === "output-escalation",
  )
  const replaced = notice?.type === "synthetic" ? notice.metadata?.replaces : undefined
  expect(typeof replaced).toBe("string")
  const attempt = history.find((message) => message.id === replaced)
  expect(attempt).toMatchObject({ type: "assistant" })
  expect(
    attempt?.type === "assistant"
      ? attempt.content.flatMap((part) => (part.type === "tool" ? [`tool:${part.id}`] : []))
      : [],
  ).toEqual(cards)
  // The draft and its cards were drawn live before the notice arrived, so the row below tests a removal, not a draft
  // never drawn.
  expect(
    chat.updates.some((update) => update.type === "item" && update.item.type === "text" && update.item.text === draft),
  ).toBe(true)
  expect([
    ...new Set(
      chat.updates.flatMap((update) => (update.type === "item" && update.item.type === "tool" ? [update.item.id] : [])),
    ),
  ]).toEqual(cards)

  // Live: only the whole reply is left, and nothing of the replaced message.
  expect(chat.texts()).toEqual([whole])
  expect([...chat.items.keys()].filter((id) => id.includes(String(replaced)) || id.startsWith("tool:"))).toEqual([])

  // On open: the same.
  const reopened = new Map<string, Item>()
  const other = new Controller(
    chat.running.client,
    chat.running.workspace,
    (update) => {
      const loose = kind(update)
      if (loose.type === "remove" && loose.id !== undefined) reopened.delete(loose.id)
      if (update.type === "item") reopened.set(update.item.id, update.item)
    },
    neverAsked,
  )
  await other.open(sessionID)
  expect(chat.texts(reopened)).toEqual([whole])
  expect([...reopened.keys()].filter((id) => id.includes(String(replaced)) || id.startsWith("tool:"))).toEqual([])
  other.dispose()
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// P4-T3, row 29 (FU-M3-086), forced: the run is held at the model, so it is busy, when the event stream drops. A drop says
// the connection was lost, never that the run finished: no busy false and no "Orbit finished" notice. On reconnect the
// chat reads the session's real state (`session.active`), still busy, and the one notice comes when the run really ends.
// Mutations: emit busy false on the drop, and the drop gives a notice; read nothing on reconnect, and no read answers.
test("a dropped stream never says finished", async () => {
  const chat = await recoveryChat()
  const held = hold("STREAM-DROP")
  await chat.controller.send("Reply after the STREAM-DROP")
  await held.reached.promise

  const cut = chat.updates.length
  const asked = chat.requests.length
  chat.cut()
  // The controller connects again after a pause, and then reads whether the session is still running.
  if ((await until(() => (chat.connected() >= 2 ? true : undefined))) !== true)
    throw new Error("The chat did not connect again")
  expect(
    await until(
      () => chat.requests.slice(asked).some((request) => request.path === "/api/session/active") || undefined,
    ),
  ).toBe(true)
  // The read answers that the run still goes on.
  expect(
    await until(() => chat.updates.slice(cut).find((update) => update.type === "busy" && update.read === true)),
  ).toEqual({ type: "busy", busy: true, read: true })

  const during = chat.updates.slice(cut)
  // No busy false, so nothing that reads as the end of the run, while it is still held at the model.
  expect(during.filter((update) => update.type === "busy" && !update.busy)).toEqual([])
  expect(during.map(kind).filter((update) => update.type === "connection")).toEqual([
    { type: "connection", state: "lost" },
    { type: "connection", state: "open" },
  ])
  expect(chat.busy().at(-1)).toBe(true)
  // The notices the extension's chat would show for these updates: it gives the tracker each busy update's `read`.
  const tracker = createNoticeTracker()
  const notices = (updates: ReadonlyArray<Update>) =>
    updates
      .flatMap((update) => (update.type === "busy" ? [tracker.busy(update.busy, update.read)] : []))
      .filter(Boolean)
  expect(notices(chat.updates)).toEqual([])

  // The run ends after the reconnect: one busy false, and one notice.
  const mark = chat.busy().length
  const marked = chat.updates.length
  held.release.resolve()
  await chat.settled(0)
  expect(
    chat
      .busy()
      .slice(mark)
      .filter((busy) => !busy),
  ).toEqual([false])
  expect(notices(chat.updates.slice(marked))).toEqual(["done"])
  expect(chat.texts()).toEqual(["Wrote hello.txt."])
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// P4-T4, row 30 (FU-M2-025): the first attempt's stream ends after "Hello " with no finish reason, and the server
// continues the reply in a new message. The chat draws it as one reply with the joined text, and shows no error for the
// step that the continuation recovered from.
test("continue-synthetic recovery draws one reply", async () => {
  const chat = await recoveryChat()
  const first = chat.busy().length
  await chat.controller.send("Answer the INCOMPLETE question")
  await chat.settled(first)

  // The server continued: the cut attempt, its continue synthetic, and the continuation in a message of its own.
  const sessionID = await chat.session()
  const history = (await chat.running.client.message.list({ sessionID, limit: 50, order: "asc" })).data
  const kinds = history.map((message) => message.type)
  const start = kinds.indexOf("assistant")
  expect(kinds.slice(start, start + 3)).toEqual(["assistant", "synthetic", "assistant"])

  expect(chat.texts()).toEqual(["Hello world."])
  expect([...chat.items.values()].filter((item) => item.type === "note" && item.tone === "error")).toEqual([])
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// clients-ux-21 part 2: text from a model, a tool, a provider or a session's title reaches the chat written out (class 9).
// A chat on the server of this file whose event stream is known to be connected, so no event a row waits for is missed.
// `answer`, when given, answers each request in the server's place, as an older server would.
async function watched(answer: (request: Request) => Promise<Response> = fetch) {
  const stream = { connected: false }
  const client = Orbit.make({
    baseUrl: server.url ?? "",
    headers: { authorization: `Basic ${btoa("orbit:secret")}` },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      const response = await answer(request)
      if (new URL(request.url).pathname !== "/api/event" || !response.body) return response
      const decoder = new TextDecoder()
      const read = { text: "" }
      return new Response(
        response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, output) {
              if (!stream.connected) read.text += decoder.decode(chunk, { stream: true })
              if (read.text.includes('"server.connected"')) stream.connected = true
              output.enqueue(chunk)
            },
          }),
        ),
        { status: response.status, headers: response.headers },
      )
    }) as typeof fetch,
  })
  const items = new Map<string, Item>()
  const titles: string[] = []
  const busy: boolean[] = []
  const controller = new Controller(
    client,
    workspace,
    (update) => {
      if (update.type === "busy") return void busy.push(update.busy)
      if (update.type === "title") return void titles.push(update.title)
      if (update.type === "item") items.set(update.item.id, update.item)
    },
    neverAsked,
  )
  if ((await until(() => stream.connected || undefined)) !== true)
    throw new Error("The chat's event stream did not connect")
  return { client, controller, items, titles, busy }
}

// No raw character of the attack is left: each comes back as its written-out form.
function writtenOut(text: string | undefined) {
  expect(text).toBeDefined()
  expect(text).not.toContain("‮")
  expect(text).not.toContain("\x9b")
  expect(text).not.toContain("\x1b")
  expect(text).toContain("\\u{202e}")
}

// P2-T1, matrix row 15, FU-M2-023: a session's title is drawn written out when a session is opened and when it is renamed
// while open; the escape that sets a terminal's title and the right-to-left override come back as text. Control: a plain
// title is drawn as it is. Mutation: emit the title without `plain` at `open` or at `session.renamed`, and its entry fails.
test("titles are written out", async () => {
  const chat = await watched()
  const created = await chat.client.session.create({
    title: "Open \x1b]0;x\x07 ‮title",
    location: { directory: workspace },
  })
  await chat.controller.open(created.id)
  await chat.client.session.update({ sessionID: created.id, title: "Renamed \x1b]0;x\x07 ‮title" })
  await until(() => (chat.titles.length >= 2 ? true : undefined))
  await chat.client.session.update({ sessionID: created.id, title: "Plain title" })
  await until(() => (chat.titles.length >= 3 ? true : undefined))
  expect(chat.titles).toEqual([
    "Open \\x1b]0;x\\x07 \\u{202e}title",
    "Renamed \\x1b]0;x\\x07 \\u{202e}title",
    "Plain title",
  ])
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// The server of this file stores a title written out already, so these rows stand in for an older server, which stores
// and sends a title as it was given: the title of a session the chat opens and of a rename it hears of are drawn on one
// line, written out, and so is the reason a prompt was not admitted. Mutation: drop `plain` where the controller draws the
// opened session's title, the renamed one, or the refused prompt's note, and its row fails.
test("an older server's raw titles and a refused prompt's reason are written out", async () => {
  const raw = "Old \x1b]0;x\x07 ‮title\nnext"
  const opened = { id: "" }
  const chat = await watched(async (request) => {
    const url = new URL(request.url)
    if (request.method === "POST" && url.pathname === `/api/session/${opened.id}/prompt`)
      throw new Error(`refused ${raw}`)
    const response = await fetch(request)
    if (request.method !== "GET" || url.pathname !== `/api/session/${opened.id}`) return response
    const found = (await response.json()) as { data: Record<string, unknown> }
    return Response.json({ data: { ...found.data, title: raw } }, { status: response.status })
  })
  const created = await chat.client.session.create({ title: "Plain title", location: { directory: workspace } })
  opened.id = created.id
  await chat.controller.open(created.id)
  chat.controller.handle({
    type: "session.renamed",
    data: { sessionID: created.id, title: `Renamed ${raw}` },
  } as Parameters<Controller["handle"]>[0])
  expect(chat.titles).toEqual([
    "Old \\x1b]0;x\\x07 \\u{202e}title\\nnext",
    "Renamed Old \\x1b]0;x\\x07 \\u{202e}title\\nnext",
  ])
  await chat.controller.send("hello")
  const notes = [...chat.items.values()].flatMap((item) =>
    item.type === "note" && item.tone === "error" ? [item.text] : [],
  )
  expect(notes).toHaveLength(1)
  writtenOut(notes[0])
  expect(notes[0]).not.toContain("\n")
  chat.controller.dispose()
}, VSCODE_STALL_LIMIT)

// P2-T3, matrix row 17, FU-M2-083: text a model wrote keeps its line breaks and is written out; a tool's failure and a
// provider's refusal are written out. The live chat and a chat that opens the session later draw the same. Control: the
// model's line break stays a line break. Mutation: drop `body` where the controller builds a text item, or `plain` where it
// builds a tool's error or the run's failure note, and that row fails. The thinking and output rows close the other
// members of the class: drop `body` where the controller builds a reasoning item or a tool's output, and its row fails.
test.each([
  ["the model's text", "BIDI-TEXT"],
  ["the model's thinking", "BIDI-THINK"],
  ["a tool's output", "BIDI-READ"],
  ["a tool's failure", "BIDI-TOOL"],
  ["a provider's refusal", "BIDI-FAIL"],
] as const)(
  "notes, tool errors and model text are written out (%s)",
  async (name, marker) => {
    const chat = await watched()
    if (name === "a tool's output") await Bun.write(path.join(workspace, "bidi-read.txt"), hostileBody)
    const first = steps.length
    await chat.controller.send(`${marker} please`)
    await until(() => (chat.busy.at(-1) === false && steps.length > first ? true : undefined))
    const sessionID = (await chat.controller.sessions())[0]?.id ?? ""
    const drawn = (items: ReadonlyMap<string, Item>) => {
      const all = [...items.values()]
      if (name === "the model's text") return all.flatMap((item) => (item.type === "text" ? [item.text] : [])).at(-1)
      if (name === "the model's thinking")
        return all.flatMap((item) => (item.type === "reasoning" ? [item.text] : [])).at(-1)
      if (name === "a tool's output")
        return all.flatMap((item) => (item.type === "tool" && item.output ? [item.output] : [])).at(-1)
      if (name === "a tool's failure")
        return all.flatMap((item) => (item.type === "tool" ? [item.error ?? ""] : [])).at(-1)
      return all.flatMap((item) => (item.type === "note" && item.tone === "error" ? [item.text] : [])).at(-1)
    }
    const live = await until(() => drawn(chat.items))
    writtenOut(live)
    expect(live).toContain("\\x9b")
    if (name === "the model's text" || name === "the model's thinking")
      expect(live).toBe("First line\nx\\u{202e}y\\x9bz")
    // The file's two lines stay two lines.
    if (name === "a tool's output") expect(live).toMatch(/First line\n.*x\\u\{202e\}y\\x9bz/)

    // A run's failure is not part of the transcript a later chat replays.
    if (name === "a provider's refusal") return chat.controller.dispose()
    const replayed = new Map<string, Item>()
    const other = new Controller(
      chat.client,
      workspace,
      (update) => {
        if (update.type === "item") replayed.set(update.item.id, update.item)
      },
      neverAsked,
    )
    await other.open(sessionID)
    expect(drawn(replayed)).toBe(live)
    other.dispose()
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)

// FU-M2-083 (class 9): the row that says what a tool did names the file the model's Read call asked for, written out on
// one line, in the live chat and in a chat that opens the session later. Control: a plain file name is drawn as it is.
// Mutation: drop `plain` from the target in `describe`, and the hostile row fails.
test.each([
  ["a file name with a right-to-left override", "BIDI-TOOL", "gone-\\u{202e}\\x9b.txt"],
  ["a plain file name", "PLAIN-TOOL", "plain-tool.txt"],
] as const)(
  "the tool row draws the model's call written out (%s)",
  async (_, marker, target) => {
    const chat = await watched()
    const first = steps.length
    await chat.controller.send(`${marker} please`)
    await until(() => (chat.busy.at(-1) === false && steps.length > first ? true : undefined))
    const sessionID = (await chat.controller.sessions())[0]?.id ?? ""
    const row = (items: ReadonlyMap<string, Item>) =>
      [...items.values()]
        .flatMap((item) => (item.type === "tool" && legacyToolName(item.name) === "read" ? [item] : []))
        .map((item) => describe(item, path.basename(workspace)))
        .at(-1)
    expect(await until(() => row(chat.items))).toMatchObject({ verb: "Read", target })
    const replayed = new Map<string, Item>()
    const other = new Controller(
      chat.client,
      workspace,
      (update) => {
        if (update.type === "item") replayed.set(update.item.id, update.item)
      },
      neverAsked,
    )
    await other.open(sessionID)
    expect(row(replayed)).toMatchObject({ verb: "Read", target })
    other.dispose()
    chat.controller.dispose()
  },
  VSCODE_STALL_LIMIT,
)
