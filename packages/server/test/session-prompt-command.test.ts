import { expect, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Deferred, Effect, Stream } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { it } from "../../core/test/lib/effect"
import { scriptedSession } from "./fixture/scripted-session"

setDefaultTimeout(SERVER_STALL_LIMIT)

// clients-ux-21 P3-T6, matrix row 26 (FU-M4-35's related deviation; spec D5): the reference never drains a slash command
// in the middle of a turn, so a command's prompt never gets the note that says the person wrote after the task began.
// Orbit steers a command's prompt like any other, and the server already marks it as a command's (the `command` it
// records from the command it ran; no client input carries it), so the runner leaves the note out for it. Entry point:
// the real HTTP routes over a real runner, whose step boundary decides the note. The first step is held until the
// second message is admitted, and it answers with a Read call, so the second message is delivered at that step's
// boundary, mid-turn. Control: a steer the person typed, sent the same way through the prompt route, gets the note. On
// the base the command's prompt gets it too. Mutation: give the note to a user message that carries `command`.
const note = "after your current task had begun"

const midTurn = (send: (sessionID: string) => { readonly url: string; readonly body: unknown }, marker: string) =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(async () =>
      fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "orbit-prompt-command-")),
    )
    yield* Effect.addFinalizer(() => Effect.promise(() => removeTree(root)))
    const project = path.join(root, "project")
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(project, ".orbit"), { recursive: true })
      await Bun.write(path.join(project, "notes.txt"), "notes\n")
      await Bun.write(
        path.join(project, ".orbit", "orbit.json"),
        JSON.stringify({ commands: { review: { template: "Review $ARGUMENTS with care. COMMAND-EXPANSION" } } }),
      )
    })
    const gate = yield* Deferred.make<void>()
    const server = yield* scriptedSession(root, project, [
      Stream.fromEffect(Deferred.await(gate)).pipe(
        Stream.flatMap(() =>
          Stream.fromIterable(TestLLM.tool("call_read", "Read", { file_path: path.join(project, "notes.txt") })),
        ),
      ),
      TestLLM.text("done", "text_done"),
    ])
    const post = (url: string, body: unknown) =>
      Effect.promise(async () => {
        const response = await server.handler(
          new Request(`http://orbit.local${url}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        )
        return { status: response.status, text: await response.text() }
      })
    const until = <A>(read: Effect.Effect<A | undefined>) =>
      Effect.gen(function* () {
        const deadline = Date.now() + 30_000
        while (Date.now() < deadline) {
          const value = yield* read
          if (value !== undefined) return value
          yield* Effect.sleep("20 millis")
        }
        return yield* Effect.die(new Error("timed out waiting for the scripted session"))
      })

    expect((yield* post(`/api/session/${server.sessionID}/prompt`, { text: "Start the task" })).status).toBe(200)
    yield* until(server.stepRequests.pipe(Effect.map((all) => (all.length > 0 ? true : undefined))))
    const steer = send(server.sessionID)
    const answered = yield* post(steer.url, steer.body)
    // The prompt route answers 200 with the item, the command route 204.
    expect({ ok: answered.status === 200 || answered.status === 204, answered }).toMatchObject({ ok: true })
    yield* Deferred.succeed(gate, undefined)

    // The message as the model reads it, in the first request that holds it.
    return yield* until(
      server.stepRequests.pipe(
        Effect.map((all) =>
          all
            .flatMap((request) => request.messages)
            .map((message) => JSON.stringify(message))
            .find((message) => message.includes(marker)),
        ),
      ),
    )
  })

it.live("a command's prompt gets no mid-turn note", () =>
  Effect.gen(function* () {
    const message = yield* midTurn(
      (sessionID) => ({
        url: `/api/session/${sessionID}/command`,
        body: { name: "review", text: "src/a.ts", delivery: "steer" },
      }),
      "COMMAND-EXPANSION",
    )
    expect(message).toContain("Review src/a.ts with care.")
    expect(message).not.toContain(note)
  }),
)

it.live("a typed steer gets the mid-turn note (control)", () =>
  Effect.gen(function* () {
    const message = yield* midTurn(
      (sessionID) => ({
        url: `/api/session/${sessionID}/prompt`,
        body: { text: "Review src/a.ts with care. TYPED-STEER", delivery: "steer" },
      }),
      "TYPED-STEER",
    )
    expect(message).toContain(note)
  }),
)
