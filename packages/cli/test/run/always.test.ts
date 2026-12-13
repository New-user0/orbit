// permissions-3-p1 4.4, the `orb run --format stream-json` rows (A5, A10): an ask that someone wrote offers no
// "always". Each row runs the real `orb run` as a child, against a real private server and a scripted model whose one
// tool call reaches the server's own permission check, and reads the `permission_request` line a controller is given:
// the built-in `.env` ask and a configured `Bash git push *` ask carry no `save`, so a controller has nothing an
// "always" reply could save; the default question for a folder outside the project does (the control). Every row ends
// its input, which rejects the question, so nothing is read and nothing is pushed. Mutation: keep `save` on an explicit
// ask (both rows then carry it). The Bash row names the session shell, so it runs the same from any terminal;
// mutation: drop its `shell` (run with no SHELL set, as from PowerShell on Windows, the row then sees no question).
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { controller, scripted } from "../fixture/stream-controller"
import { removeTree } from "../../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

/** Runs one tool call through `orb run` with the person's rules, and returns the request a controller is asked. */
async function requestOf(
  tool: { name: string; input: (root: string) => unknown; shell?: string },
  permissions: ReadonlyArray<{ action: string; resource: string; effect: "allow" | "ask" | "deny" }>,
) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-run-always-")))
  const workspace = path.join(root, "workspace")
  await fs.mkdir(workspace, { recursive: true })
  await fs.mkdir(path.join(root, "elsewhere"), { recursive: true })
  await Bun.write(path.join(workspace, ".env"), "TOKEN=run-always-marker\n")
  await Bun.write(path.join(root, "elsewhere", "notes.txt"), "notes\n")
  try {
    return await scripted([{ tool: { name: tool.name, input: tool.input(root) } }, "done"], async (own, home) => {
      // The person's own rules, and the session shell a shell row names, beside the provider that `configure` wrote.
      const config = path.join(home, "config", "orbit.json")
      await Bun.write(
        config,
        JSON.stringify({
          ...(await Bun.file(config).json()),
          ...(tool.shell === undefined ? {} : { shell: tool.shell }),
          permissions,
        }),
      )
      const run = controller(home, own, { workspace, print: false })
      run.send({ type: "user", text: "go" })
      const asked = await run.until((line) => line.type === "permission_request")
      run.end()
      await run.finish()
      expect(own.steps.some((step) => JSON.stringify(step.body).includes("run-always-marker"))).toBe(false)
      return asked.line.request as { action: string; save?: ReadonlyArray<string> }
    })
  } finally {
    await removeTree(root)
  }
}

test("a Read of .env, which every agent asks about by a built-in rule, carries nothing to save (A5)", async () => {
  const request = await requestOf({ name: "Read", input: () => ({ file_path: ".env" }) }, [])
  expect(request.action).toBe("Read")
  expect(request.save).toBeUndefined()
}, CLI_STALL_LIMIT)

test("a git push under the person's Bash git push * ask carries nothing to save (A10)", async () => {
  const request = await requestOf(
    // Left to the host, the session offers the shell tool as PowerShell wherever no SHELL is set, and the call would be
    // refused as an unknown tool before any question is asked.
    {
      name: "Bash",
      shell: "bash",
      input: () => ({ command: "git push origin main", description: "Push the branch" }),
    },
    [{ action: "Bash", resource: "git push *", effect: "ask" }],
  )
  expect(request.action).toBe("Bash")
  expect(request.save).toBeUndefined()
}, CLI_STALL_LIMIT)

test("the default question for a folder outside the project carries what to save (control)", async () => {
  const request = await requestOf(
    { name: "Read", input: (root) => ({ file_path: path.join(root, "elsewhere", "notes.txt") }) },
    [],
  )
  expect(request.action).toBe("external_directory")
  expect(request.save?.length).toBeGreaterThan(0)
}, CLI_STALL_LIMIT)
