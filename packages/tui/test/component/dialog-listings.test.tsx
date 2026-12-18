import { expect, test } from "bun:test"
import { DialogAgent } from "../../src/component/dialog-agent"
import { DialogSkill } from "../../src/component/dialog-skill"
import { agent, renderLocal } from "../fixture/local"
import { createAppFixture, promptReady } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"

// Repository-supplied names and descriptions reach the pickers through `plain`: no control byte survives to the frame.
const hostile = "line\u001b]0;pwned\u0007 one\u202e\r\ntwo three"

test("the agent picker draws a hostile name and description without control characters", async () => {
  await using setup = await renderLocal({
    agents: [
      { ...agent("build"), description: hostile },
      { ...agent("ev\u001b[2Jil"), mode: "primary", description: "ok" },
    ],
  })
  setup.dialog.replace(() => <DialogAgent />)
  const frame = await setup.waitForFrame((frame) => frame.includes("Select agent"))
  expect(frame).toContain("one")
  expect(frame).toContain("build")
  expect(frame).toContain("ok")
  expect(frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
})

test("the skill picker draws a hostile name and description without control characters", async () => {
  await using setup = await renderLocal({
    fetch: async (url) => {
      if (url.pathname !== "/api/skill") return
      return json({
        location: { directory },
        data: [
          { id: "one", name: "sk\u001b[2Jill", description: hostile, path: "/x", content: "" },
          { id: "two", name: "zzgoodskill", description: "fine desc", path: "/y", content: "" },
        ],
      })
    },
  })
  setup.dialog.replace(() => <DialogSkill onSelect={() => {}} />)
  const frame = await setup.waitForFrame((frame) => frame.includes("Skills"))
  expect(frame).toContain("one")
  expect(frame).toContain("zzgoodskill")
  expect(frame).toContain("fine desc")
  expect(frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
})

// sweep-m6-a-tui-frames (class 9, FU-M2-002): dialogs the session screen opens draw stored and model text written out.
// Each frame holds a hostile record beside a plain one, the control. The hostile text adds a C1 CSI and a zero-width
// space to the set-title sequence and the right-to-left override.
const framed = "a\u001b]0;pwn\u0007b\u202ec\u009bd​e"
const framedWritten = ["\\x1b", "\\x07", "\\u{202e}", "\\x9b"]
// What strip-ansi leaves of program output: a lone BEL, BS and ESC, an override and a C1 CSI that starts nothing.
const leftover = "a\u0007b\u0008c\u001b\u202ed\u009b e"

const sessionInfo = {
  id: "ses_dialogs",
  title: "Dialog sinks",
  projectID: "project",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

function expectWrittenOut(frame: string, shown: string[]) {
  // No control or format character reaches a cell; only the line breaks between rows remain.
  expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
  for (const text of shown) expect(frame).toContain(text)
}

function execute(id: string, state: Record<string, unknown>) {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "test", id: "test" },
    content: [
      {
        type: "tool",
        id: `call-${id}`,
        name: "execute",
        state: { status: "completed", input: {}, content: [], metadata: {}, ...state },
        time: { created: 1, completed: 2 },
      },
    ],
    time: { created: 1, completed: 2 },
  }
}

async function sessionScreen(messages: unknown[]) {
  const setup = await createAppFixture({
    width: 110,
    height: 40,
    config: { animations: false, tabs: { mode: "off" }, session: { grouping: "none" } },
    args: { sessionID: sessionInfo.id },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [sessionInfo], cursor: {} })
      if (url.pathname === `/api/session/${sessionInfo.id}`) return json({ data: sessionInfo })
      if (url.pathname === `/api/session/${sessionInfo.id}/message`)
        return json({ data: messages.toReversed(), cursor: {} })
      if (/^\/api\/session\/[^/]+\/(inbox|permission)$/.test(url.pathname)) return json({ data: [], cursor: {} })
    },
  })
  await setup.waitForFrame((frame) => frame.includes("Run it"))
  await setup.waitForVisualIdle()
  return setup
}

// Click the first place `needle` is drawn.
async function click(setup: Awaited<ReturnType<typeof sessionScreen>>, needle: string) {
  const lines = setup.captureCharFrame().split("\n")
  const y = lines.findIndex((line) => line.includes(needle))
  if (y < 0) throw new Error(`${needle} is not on the screen`)
  await setup.mockMouse.click(lines[y].indexOf(needle) + 1, y)
}

const user = (id: string, text: string, created: number) => ({ id, type: "user", text, time: { created } })

test("execute details dialog writes out hostile code, output and error", async () => {
  // A result the tool printed as JSON, then its logs; the code holds a plain line, the control.
  {
    await using setup = await sessionScreen([
      user("user-0", "Run it", 0),
      execute("assistant-0", {
        input: { code: `const plaincode = 1\n${framed}` },
        content: [{ type: "text", text: `{"plainkey": "x\u202ey\u009b z"}\n\nLogs:\n${leftover}` }],
      }),
    ])
    await click(setup, "execute")
    const frame = await setup.waitForFrame((frame) => frame.includes("plaincode") && frame.includes("plainkey"))
    expectWrittenOut(frame, [...framedWritten, "const plaincode = 1", "plainkey", "x\\u{202e}y\\x9b z", "a\\x07b\\x08c\\x1b"])
  }
  // A failed run draws its error as the output.
  {
    await using setup = await sessionScreen([
      user("user-0", "Run it", 0),
      execute("assistant-0", {
        status: "error",
        input: { code: "const plaincode = 1" },
        error: { type: "unknown", message: `plainerror ${framed}` },
      }),
    ])
    await click(setup, "execute")
    const frame = await setup.waitForFrame((frame) => frame.includes("plainerror"))
    expectWrittenOut(frame, [...framedWritten, "plainerror"])
  }
})

test("timeline and fork lists write out a hostile stored prompt", async () => {
  // Each dialog is known by what only it draws: the timeline's title, the fork list's first option.
  for (const [command, title] of [
    ["/timeline", "Timeline"],
    ["/fork", "Full session"],
  ]) {
    await using setup = await sessionScreen([user("user-0", "Run it plainprompt", 0), user("user-1", framed, 1)])
    await setup.mockInput.typeText(command)
    await setup.waitForFrame((frame) => frame.includes(command))
    setup.mockInput.pressEnter()
    const frame = await setup.waitForFrame((frame) => frame.includes(title) && frame.includes("plainprompt"))
    expectWrittenOut(frame, [...framedWritten, "Run it plainprompt"])
  }
})

// sweep-m6-a-tui-pickers (class 9, FU-M4-227): `/output-style` lists a style that the config names and that is not built
// in by that name, and a config document a repository supplies can name one. The picker draws it written out, beside the
// built-in styles (the control), and choosing it saves the name as configured. Mutation: `title: current()` again.
test("/output-style draws a configured hostile style name written out", async () => {
  const style = "s\u001b]0;x\u0007\u202e"
  const saved: unknown[] = []
  await using setup = await createAppFixture({
    width: 110,
    height: 40,
    config: { animations: false },
    fetch: async (url, request) => {
      if (url.pathname === "/api/config") return json([{ type: "document", info: { output_style: style } }])
      if (url.pathname === "/api/experimental/config" && request.method === "PATCH") {
        saved.push(await request.json())
        return new Response(null, { status: 204 })
      }
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText("/output-style")
  await setup.waitForFrame((frame) => frame.includes("/output-style"))
  setup.mockInput.pressEnter()
  const frame = await setup.waitForFrame((frame) => frame.includes("From your output"))
  expectWrittenOut(frame, ["s\\x1b]0;x\\x07\\u{202e}"])
  for (const title of ["Default", "Explanatory", "Learning"]) expect(frame).toContain(title)
  // The style the config names is the current one, so the list opens on it.
  await Bun.sleep(50)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => saved.length === 1)
  expect(saved).toEqual([{ output_style: style }])
})
