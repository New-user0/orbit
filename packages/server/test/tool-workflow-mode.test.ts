import { expect, test } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { Permission } from "@orbit/core/permission"
import { TestLLM } from "../../ai/src/testing"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, scriptedModel, startModeServer } from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// clients-ux-52-p2 T6 (§2.6 "the workflow tool", §5.0 row 16, class 12): the Workflow tool runs inside a session, with no
// flow runner, and the agents it starts are children of the caller, which follow the caller's permission mode
// (permissions-7). A model's call of the tool goes through the real session runner of a real server with a scripted
// model; the person's own config asks before every edit. Under a `dont-ask` caller, the child's Write is refused with
// the don't-ask reason, no ask is published, and the file is not written. Control: under a `default` caller, the same
// Write asks, on the child's session. Mutations: start the tool's children in default whatever the caller's mode, and the
// dont-ask row asks instead; start them in dont-ask, and the control is refused instead of asking.
for (const mode of ["dont-ask", "default"] as const)
  test(`the workflow tool's agents follow the caller's mode: a ${mode} caller`, async () => {
    await using tmp = await tmpdir("orbit-workflow-tool-mode-")
    const repo = await modeFiles(tmp.path, {
      user: { permissions: [{ action: "Edit", resource: "*", effect: "ask" }] },
    })
    const marker = path.join(repo, "marker.txt")
    const steps: TestLLM.Response[] = [
      TestLLM.tool("call-workflow", "Workflow", {
        description: "Write the marker",
        script: 'return await tools.agent({ description: "Write", prompt: "write the marker" })',
      }),
      TestLLM.tool("call-write", "Write", { file_path: marker, content: "written\n" }),
    ]
    const llm = await scriptedModel()
    let done = 0
    await Effect.runPromise(
      llm.serve((request) =>
        request.tools.length === 0
          ? TestLLM.text("Title", "text-title")
          : (steps.shift() ?? TestLLM.text("Done.", `text-done-${++done}`)),
      ),
    )
    const server = await startModeServer(tmp.path, { llm })
    try {
      const feed = await server.feed()
      const root = await createSession(server, { permission_mode: mode })
      const others = (type: string) =>
        feed.events.filter((event) => event.type === type && event.data.sessionID !== root)

      expect((await server.request("POST", `/api/session/${root}/prompt`, { text: "go" })).status).toBe(200)

      if (mode === "default") {
        await feed.until(() => others("permission.asked").length > 0, "the child's ask")
        const asked = others("permission.asked")[0]!
        expect(asked.data.sessionID).not.toBe(root)
        expect(
          (
            await server.request(
              "POST",
              `/api/session/${String(asked.data.sessionID)}/permission/${String(asked.data.id)}/reply`,
              { decision: "reject" },
            )
          ).status,
        ).toBeLessThan(300)
      }
      expect((await server.request("POST", `/api/experimental/session/${root}/wait`)).status).toBe(204)
      expect(await Bun.file(marker).exists()).toBe(false)
      if (mode === "default") return await feed.close()
      expect(others("permission.asked")).toEqual([])
      const failed = others("session.tool.failed")
      expect(failed.map((event) => JSON.stringify(event.data))).toEqual([
        expect.stringContaining(JSON.stringify(Permission.dontAskMessage("Edit")).slice(1, -1)),
      ])
      await feed.close()
    } finally {
      await server.close()
    }
  }, SERVER_STALL_LIMIT)
