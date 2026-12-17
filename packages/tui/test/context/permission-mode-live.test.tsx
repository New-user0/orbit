// clients-ux-20 T16 (§5.0 rows 1 and 2): the terminal UI's Shift+Tab against a real Orbit server (`ServerFetch.make` with
// a scripted model, `server/test/fixture/mode-http.ts`), so the runner's outcome is observed and not the client's guess.
// Prompt 1 has finished in default; prompt 2 is admitted and the model holds its first step. A press in the terminal UI
// selects accept-edits on the server, and when the model is released prompt 2's Edit runs with no permission prompt
// drawn. The control is the same history with no press, the oracle: the Edit asks, and the prompt is drawn. The
// person's config gives the build agent the reference's default posture (an edit asks), which a mode can lift.
// Mutation: draw the new indicator without sending the selection, and row 1 fails: the edit asks.
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Stream } from "effect"
import type { LLMEvent } from "../../../ai/src"
import { TestLLM } from "../../../ai/src/testing"
import { tmpdir } from "../../../core/test/fixture/tmpdir"
import { createSession, modeFiles, modeOf, startModeServer } from "../../../server/test/fixture/mode-http"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import { createAppFixture } from "../fixture/app"

const posture = {
  user: { plugins: [{ package: path.join(import.meta.dir, "../../../server/test/fixture/posture-plugin") }] },
}

const held = (release: Deferred.Deferred<void>, events: ReadonlyArray<LLMEvent>) =>
  Stream.fromEffect(Deferred.await(release)).pipe(Stream.flatMap(() => Stream.fromIterable(events)))

for (const pressed of [true, false])
  test(`a queued prompt runs in the mode the ring just chose: ${pressed ? "Shift+Tab selects accept-edits" : "control, no press"}`, async () => {
    await using tmp = await tmpdir("orbit-tui-mode-live-")
    await modeFiles(tmp.path, posture)
    const server = await startModeServer(tmp.path)
    await using state = await tmpdir("orbit-tui-mode-live-state-")
    try {
      const sessionID = await createSession(server)
      const file = path.join(server.repo, "notes.txt")
      const prompt = async (text: string) =>
        expect((await server.request("POST", `/api/session/${sessionID}/prompt`, { text })).status).toBe(200)
      const idle = async () =>
        expect((await server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)

      // Prompt 1 finishes in default.
      await prompt("first")
      await idle()

      // The terminal UI views the session; every request about it, and the event stream, reach the real server.
      await using setup = await createAppFixture({
        state: state.path,
        width: 120,
        height: 30,
        config: { animations: false, mouse: false, tabs: { mode: "off" }, session: { sidebar: "hide" } } as never,
        args: { sessionID },
        fetch: (url, request) =>
          url.pathname === "/api/event" ||
          url.pathname.startsWith(`/api/session/${sessionID}`) ||
          url.pathname.startsWith("/api/permission")
            ? server.fetch(new Request(new URL(`${url.pathname}${url.search}`, "http://orbit.local"), request))
            : undefined,
      })
      await setup.ready
      const until = async (found: (frame: string) => boolean, what: string) => {
        const started = Date.now()
        while (true) {
          await setup.renderOnce()
          const frame = setup.captureCharFrame()
          if (found(frame)) return frame
          if (Date.now() - started > 20_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
          await Bun.sleep(10)
        }
      }
      await until((frame) => frame.includes("›"), "the prompt")

      // Prompt 2 is admitted and its first step is held by the model.
      const release = Effect.runSync(Deferred.make<void>())
      await Effect.runPromise(
        server.llm.push(held(release, TestLLM.tool("call-write", "Write", { file_path: file, content: "written\n" }))),
      )
      await prompt("second")
      await Effect.runPromise(server.llm.wait(2))

      if (pressed) {
        setup.mockInput.pressTab({ shift: true })
        await setup.renderOnce()
        // The press reaches the server before the model is released.
        const started = Date.now()
        while ((await modeOf(server, sessionID)).body.data?.mode !== "accept-edits") {
          if (Date.now() - started > 20_000) throw new Error("the press never selected accept-edits on the server")
          await Bun.sleep(20)
        }
      }
      Effect.runSync(Deferred.succeed(release, undefined))

      if (!pressed) {
        await until((frame) => frame.includes("Allow once"), "the edit's permission prompt")
        expect(await Bun.file(file).exists()).toBe(false)
        return
      }
      await idle()
      expect(await fs.readFile(file, "utf8")).toBe("written\n")
      const frame = await until(() => true, "a frame")
      expect(frame).not.toContain("Allow once")
      expect(frame).toContain("accept edits on")
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "accept-edits" })
    } finally {
      await server.close()
    }
  }, TUI_STALL_LIMIT)
