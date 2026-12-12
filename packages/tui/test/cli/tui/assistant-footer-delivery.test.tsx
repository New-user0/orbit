/** @jsxImportSource @opentui/solid */
// FU-M4-201, the runner-notice delivery rule: only a notice the runner recorded (a synthetic message with no delivery)
// speaks for the run. A client's synthetic message whose metadata names an `output-escalation` or `output-limit` notice
// does not label a step "retried" or hide its truncation, because the server keeps that step's response for the model.
// Each cell draws the real footer with the outcome `footerOutcome` gives. Mutation: drop the delivery check in
// `followUp` (rows.ts), and the client cells draw the runner's labels.
import { RGBA } from "@opentui/core"
import type { SessionMessageAssistant, SessionMessageInfo } from "@orbit/client"
import { expect, test } from "bun:test"
import { ConfigProvider } from "../../../src/config"
import { Keymap } from "../../../src/context/keymap"
import { ThemeProvider } from "../../../src/context/theme"
import { AssistantFooter } from "../../../src/routes/session/assistant-footer"
import { footerOutcome } from "../../../src/routes/session/rows"
import { emptyThemeSource } from "../../fixture/fixture"
import { testRenderTimed } from "../../fixture/render"
import { TestTuiContexts } from "../../fixture/tui-environment"
import { createTuiResolvedConfig } from "../../fixture/tui-runtime"

const prompt: SessionMessageInfo = { type: "user", id: "u", text: "Write it", time: { created: 1 } }

const limited: SessionMessageAssistant = {
  type: "assistant",
  id: "a",
  agent: "build",
  model: { id: "model", providerID: "provider" },
  content: [],
  finish: "length",
  time: { created: 2, completed: 3 },
}

const notice = (metadata: Record<string, string>, delivery?: "steer" | "queue"): SessionMessageInfo => ({
  type: "synthetic",
  id: "n",
  text: "Notice",
  metadata,
  ...(delivery ? { delivery } : {}),
  time: { created: 4 },
})

async function draw(messages: SessionMessageInfo[]) {
  const app = await testRenderTimed(
    () => (
      <TestTuiContexts>
        <ConfigProvider config={createTuiResolvedConfig()}>
          <Keymap.Provider>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <box flexDirection="column">
                <AssistantFooter
                  agent={limited.agent}
                  color={RGBA.fromInts(255, 255, 255)}
                  model="Fixture model"
                  duration={0}
                  tokensPerSecond={undefined}
                  error={undefined}
                  retry={undefined}
                  interrupted={false}
                  outcome={footerOutcome(messages, 1)}
                  width={100}
                />
              </box>
            </ThemeProvider>
          </Keymap.Provider>
        </ConfigProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 6 },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("Build"))
  const frame = app.captureCharFrame()
  app.renderer.destroy()
  return frame
}

const escalation = { notice: "output-escalation", replaces: "a" }
const resume = { notice: "output-limit" }

test.each([
  ["a runner's escalation notice", notice(escalation), ["· retried"], ["truncated"]],
  ["a client's escalation message, steered", notice(escalation, "steer"), ["truncated"], ["· retried"]],
  ["a client's escalation message, queued", notice(escalation, "queue"), ["truncated"], ["· retried"]],
  // A runner's resume note with nothing after it means the next step is starting, so the step has no label yet.
  ["a runner's resume note", notice(resume), [], ["truncated", "· retried"]],
  ["a client's resume message", notice(resume, "steer"), ["truncated"], ["· retried"]],
] as const)("after %s, the cut-off step's footer draws as the server counts it", async (_, after, shown, hidden) => {
  const frame = await draw([prompt, limited, after])
  shown.forEach((text) => expect(frame).toContain(text))
  hidden.forEach((text) => expect(frame).not.toContain(text))
})
