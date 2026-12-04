// permissions-3-p1 4.4, ACP's rows (A3, A8): an ask that someone wrote offers no "always". Each row runs the real
// `orb acp` over a trusted folder and a scripted model, whose one tool call reaches the server's own permission check,
// and reads the options the editor is offered. The built-in `.env` ask and a configured `Bash git push *` ask carry no
// `save`, so ACP offers no "always"; the default question for a folder outside the project does (the control). Every
// row rejects, so nothing is read and nothing is pushed. Mutation: keep `save` on an explicit ask (both rows then offer
// "always"). The Bash row names the session shell, so it runs the same from any terminal; mutation: drop its `shell`
// (run with no SHELL set, as from PowerShell on Windows, the row then sees no question).
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { APPROVAL_ROW_LIMIT, approval } from "./approval-harness"

const offered = (permission: { options?: ReadonlyArray<{ optionId: string }> } | undefined) =>
  (permission?.options ?? []).map((option) => option.optionId)

test.concurrent(
  "a Read of .env, which every agent asks about by a built-in rule, offers no always (A3)",
  () =>
    approval(
      {
        tool: "Read",
        trusted: true,
        permissions: [],
        reply: "reject",
        setup: (root) => Bun.write(path.join(root, "workspace", ".env"), "TOKEN=acp-always-marker\n"),
        args: () => ({ file_path: ".env" }),
      },
      (run) => {
        expect(run.permissions).toHaveLength(1)
        expect(offered(run.permissions[0])).toContain("once")
        expect(offered(run.permissions[0])).not.toContain("always")
        expect(run.bodies.some((body) => body.includes("acp-always-marker"))).toBe(false)
      },
    ),
  APPROVAL_ROW_LIMIT,
)

test.concurrent(
  "a git push under the person's Bash git push * ask offers no always (A8)",
  () =>
    approval(
      {
        tool: "Bash",
        // Left to the host, the session offers the shell tool as PowerShell wherever no SHELL is set, and the call
        // would be refused as an unknown tool before any question is asked.
        shell: "bash",
        trusted: true,
        permissions: [{ action: "Bash", resource: "git push *", effect: "ask" }],
        reply: "reject",
        args: () => ({ command: "git push origin main", description: "Push the branch" }),
      },
      (run) => {
        expect(run.permissions).toHaveLength(1)
        expect(offered(run.permissions[0])).toContain("once")
        expect(offered(run.permissions[0])).not.toContain("always")
      },
    ),
  APPROVAL_ROW_LIMIT,
)

test.concurrent(
  "the default question for a folder outside the project offers always (control)",
  () =>
    approval(
      {
        tool: "Read",
        trusted: true,
        permissions: [],
        reply: "reject",
        setup: async (root) => {
          await fs.mkdir(path.join(root, "elsewhere"), { recursive: true })
          await Bun.write(path.join(root, "elsewhere", "notes.txt"), "notes\n")
        },
        args: (root) => ({ file_path: path.join(root, "elsewhere", "notes.txt") }),
      },
      (run) => {
        expect(run.permissions).toHaveLength(1)
        expect(offered(run.permissions[0])).toEqual(expect.arrayContaining(["once", "always"]))
      },
    ),
  APPROVAL_ROW_LIMIT,
)
