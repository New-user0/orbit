import { expect, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Fiber } from "effect"
import { SessionMessage } from "@orbit/core/session/message"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { it } from "../../core/test/lib/effect"
import { scriptedSession } from "./fixture/scripted-session"

setDefaultTimeout(SERVER_STALL_LIMIT)

// clients-ux-21-p3, review round 3 (class 13): a Session interrupt that ends a prompt's admission while its
// UserPromptSubmit hook runs reaches the client as a typed error with a sentence, through every route that admits a
// prompt, and a request that names the same item again gets that answer without running the hook again. Before the fix
// the interruption reached the client as an empty 503, the answer for a server going away. Entry point: the real HTTP
// routes over the real Session. The hook writes a line to `runs` each time it runs, then waits for `release`, so the
// interrupt always lands while it runs. Mutations: `Session.interrupt` does not mark the admissions it ends (every row
// answers 503 with an empty body); drop the prompt route's mapping (the prompt rows answer 500 without the tag); the
// mapping swaps the session and message IDs (the prompt rows name the wrong Session and item).
const sentence = "The session was interrupted before the message was admitted, so it was not sent."

type Row = {
  readonly name: string
  readonly send: (sessionID: string, id: SessionMessage.ID) => { readonly url: string; readonly body: unknown }
  readonly answer: (
    sessionID: string,
    id: SessionMessage.ID,
  ) => { readonly status: number; readonly body: Record<string, unknown> }
  // Whether the same request is sent once more after the interrupt, with its item ID.
  readonly again: boolean
}

const rows: Row[] = [
  {
    name: "a prompt that names its item, and the same item sent again",
    send: (sessionID, id) => ({ url: `/api/session/${sessionID}/prompt`, body: { id, text: "Interrupted prompt" } }),
    answer: (sessionID, id) => ({
      status: 409,
      body: { _tag: "PromptInterruptedError", sessionID, messageID: id, message: sentence },
    }),
    again: true,
  },
  {
    name: "a prompt that names no item",
    send: (sessionID) => ({ url: `/api/session/${sessionID}/prompt`, body: { text: "Interrupted prompt" } }),
    // The server names the item it created.
    answer: (sessionID) => ({
      status: 409,
      body: { _tag: "PromptInterruptedError", sessionID, messageID: expect.stringMatching(/^msg_/), message: sentence },
    }),
    again: false,
  },
  {
    name: "a command, whose prompt is admitted the same way",
    send: (sessionID) => ({
      url: `/api/session/${sessionID}/command`,
      body: { name: "review", text: "src/a.ts", delivery: "steer" },
    }),
    answer: () => ({ status: 500, body: { _tag: "CommandExecutionError", command: "review", message: sentence } }),
    again: false,
  },
]

for (const row of rows)
  it.live(`a Session interrupt during admission answers ${row.name} with the typed interruption`, () =>
    Effect.gen(function* () {
      const root = yield* Effect.promise(async () =>
        fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "orbit-prompt-interrupted-")),
      )
      const runs = path.join(root, "hook-runs.txt")
      const release = path.join(root, "release")
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await Bun.write(release, "")
          await removeTree(root)
        }),
      )
      const project = path.join(root, "project")
      const hook = path.join(root, "hook.js")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(project, ".orbit"), { recursive: true })
        await Bun.write(
          hook,
          [
            'const fs = require("fs")',
            `fs.appendFileSync(${JSON.stringify(runs)}, "run\\n")`,
            `const wait = () => (fs.existsSync(${JSON.stringify(release)}) ? undefined : setTimeout(wait, 20))`,
            "wait()",
          ].join("\n"),
        )
        await Bun.write(
          path.join(project, ".orbit", "orbit.json"),
          JSON.stringify({
            commands: { review: { template: "Review $ARGUMENTS with care." } },
            hooks: {
              UserPromptSubmit: [
                { hooks: [{ type: "command", command: `"${forward(process.execPath)}" "${forward(hook)}"` }] },
              ],
            },
          }),
        )
      })
      const server = yield* scriptedSession(root, project, [])
      const post = (url: string, body: unknown) =>
        Effect.promise(async () => {
          const response = await server.handler(
            new Request(`http://orbit.local${url}`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          )
          const text = await response.text()
          return { status: response.status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) }
        })
      const hookRuns = Effect.promise(
        async () => (await fs.readFile(runs, "utf8").catch(() => "")).split("\n").filter(Boolean).length,
      )

      const id = SessionMessage.ID.create()
      const request = row.send(server.sessionID, id)
      const waiting = yield* post(request.url, request.body).pipe(Effect.forkChild)
      for (const deadline = Date.now() + 30_000; (yield* hookRuns) === 0 && Date.now() < deadline; )
        yield* Effect.sleep("20 millis")
      expect(yield* hookRuns).toBe(1)

      // The interrupt waits for the admissions it ends.
      expect((yield* post(`/api/session/${server.sessionID}/interrupt`, {})).status).toBeLessThan(300)

      const answer = row.answer(server.sessionID, id)
      expect(yield* Fiber.join(waiting)).toMatchObject(answer)
      if (row.again) expect(yield* post(request.url, request.body)).toMatchObject(answer)
      expect(yield* hookRuns).toBe(1)
      expect(yield* server.rows("user")).toEqual([])
      expect(yield* server.queued(id)).toBe(false)
    }),
  )

function forward(file: string) {
  return file.replaceAll("\\", "/")
}
