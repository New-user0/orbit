/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createTestRendererTimed } from "../fixture/render"
import { render } from "@opentui/solid"
import type { JSX } from "solid-js"
import { RunFormBody } from "../../src/mini/footer.form"
import { RejectField } from "../../src/mini/footer.permission"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type { MiniFormRequest } from "../../src/mini/types"
import { guardRendererText } from "../../src/util/renderer"

// sweep-m6-a-tui-frames, round 5 (class 9): a value Mini puts into its text area (a form field's default, the text of a
// reject reason put back) is drawn written out, beside a plain control, through the footer component the product draws.
const hostile = "a\u001b]0;pwn\u0007b‮c"
const written = "a\\x1b]0;pwn\\x07b\\u{202e}c"

const form = (value: string): MiniFormRequest => ({
  id: "frm_values",
  sessionID: "ses_values",
  title: "Deployment",
  fields: [{ key: "target", type: "string", title: "Target", default: value }],
})

const rows: { entry: string; draw: (value: string) => JSX.Element }[] = [
  {
    entry: "a form field's default (RunFormBody)",
    draw: (value) => (
      <RunFormBody
        request={form(value)}
        theme={RUN_THEME_FALLBACK.footer}
        onReply={() => {}}
        onCancel={() => {}}
      />
    ),
  },
  {
    entry: "a reject reason (RejectField)",
    draw: (value) => (
      <RejectField
        theme={RUN_THEME_FALLBACK.footer}
        text={value}
        disabled={false}
        onChange={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    ),
  },
]

async function frame(draw: () => JSX.Element, shown: string) {
  const app = await createTestRendererTimed({ width: 60, height: 14, kittyKeyboard: true })
  guardRendererText(app.renderer)
  await render(draw, app.renderer)
  try {
    return await app.waitForFrame((text) => text.includes(shown))
  } finally {
    app.renderer.destroy()
  }
}

test.each(rows)("Mini draws $entry written out, and a plain value unchanged", async (row) => {
  const hostileFrame = await frame(() => row.draw(hostile), written)
  expect(hostileFrame.split("\n").join("")).not.toMatch(/\p{C}/u)
  expect(hostileFrame).toContain(written)
  const plainFrame = await frame(() => row.draw("plainvalue"), "plainvalue")
  expect(plainFrame).toContain("plainvalue")
  expect(plainFrame).not.toContain("\\x1b")
})
