/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { createTestRendererTimed } from "../fixture/render"
import { render } from "@opentui/solid"
import { createSignal } from "solid-js"
import { Keymap } from "../../src/context/keymap"
import { RunFooterView } from "../../src/mini/footer.view"
import { RejectField } from "../../src/mini/footer.permission"
import { resolveMiniSettings } from "../../src/mini/runtime.boot"
import { RUN_THEME_FALLBACK } from "../../src/mini/theme"
import type {
  FooterQueuedPrompt,
  FooterState,
  FooterView,
  MiniFormRequest,
  RunCommand,
  RunPrompt,
} from "../../src/mini/types"
import { guardRendererText } from "../../src/util/renderer"
import { createSession, sessionHistory, type SessionMessages } from "../../src/mini/session.shared"
import { DateTime } from "effect"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

// What Mini's prompt holds is what Enter sends (class 9, sweep-m6-a-tui-frames round 6). Text the person wrote is put back
// byte for byte; text code puts there from a source the person did not write is written out before it is put there. Each
// row draws the real footer with the renderer's guard installed first, as Mini's start does (runtime.lifecycle.ts).

// The person's own text: a right-to-left mark and a zero-width space, as text pasted from a right-to-left page holds.
const own = "shalom‏world​zero"

// What a folder or a server can choose, and how the prompt holds it.
const hostile = "zza\u001b]0;pwn\u0007b‮c​d"
const written = "zza\\x1b]0;pwn\\x07b\\u{202e}c\\u{200b}d"
const plainName = "zzplainname"
// A part of each name that is in the prompt whether or not it was written out.
const marker = (name: string) => (name === hostile ? "pwn" : "plainname")

const config = createTuiResolvedConfig({ animations: false })

async function footer(input: {
  history?: RunPrompt[]
  files?: string[]
  commands?: RunCommand[]
  /** What each send answers in turn; true after the list runs out. */
  answers?: boolean[]
  editor?: string
  view?: FooterView
  /** The session's pending prompts; undoing or deleting one takes it out of the list. */
  queued?: FooterQueuedPrompt[]
}) {
  const sent: RunPrompt[] = []
  const replies: unknown[] = []
  const answers = [...(input.answers ?? [])]
  const [state] = createSignal<FooterState>({
    phase: "idle",
    status: "",
    notice: "",
    model: "gpt-5",
    usage: undefined,
    first: false,
    interrupt: 0,
    exit: 0,
  })
  const [view, setView] = createSignal<FooterView>(input.view ?? { type: "prompt" })
  const [queued, setQueued] = createSignal(input.queued ?? [])
  const [miniSettings] = createSignal(resolveMiniSettings())
  const app = await createTestRendererTimed({ width: 100, height: 16, kittyKeyboard: true })
  guardRendererText(app.renderer)
  await render(
    () => (
      <Keymap.Provider config={config}>
        <RunFooterView
          directory={() => "/tmp/mini"}
          findFiles={async () => input.files ?? []}
          agents={() => []}
          references={() => []}
          commands={() => input.commands ?? []}
          providers={() => undefined}
          currentAgent={() => "Build"}
          currentAgentID={() => "build"}
          currentModel={() => undefined}
          variants={() => []}
          currentVariant={() => undefined}
          state={state}
          view={view}
          subagent={() => ({ tabs: [], details: {}, permissions: [], forms: [] })}
          queuedPrompts={queued}
          onQueuedPromptAction={async (action, inboxID) => {
            if (action === "cancel") setQueued((list) => list.filter((item) => item.messageID !== inboxID))
          }}
          theme={() => RUN_THEME_FALLBACK}
          tuiConfig={config}
          mono={false}
          miniSettings={miniSettings}
          onSubmit={(prompt) => {
            sent.push(structuredClone(prompt))
            return answers.shift() ?? true
          }}
          history={() => input.history ?? []}
          onPermissionReply={() => {}}
          onFormReply={(reply) => {
            replies.push(reply)
          }}
          onFormCancel={() => {}}
          onCycle={() => {}}
          onInterrupt={() => false}
          onEditorOpen={async () => input.editor}
          onInputClear={() => {}}
          onExit={() => {}}
          onAgentSelect={() => {}}
          onModelSelect={() => {}}
          onVariantSelect={() => {}}
          onRows={() => {}}
          onLayout={() => {}}
          onStatus={() => {}}
          onMiniSettingChange={() => {}}
        />
      </Keymap.Provider>
    ),
    app.renderer,
  )
  await app.renderOnce()
  return {
    app,
    sent,
    replies,
    setView,
    held: () => app.renderer.currentFocusedEditor?.plainText,
    async send() {
      const count = sent.length
      app.mockInput.pressEnter()
      await app.waitFor(() => sent.length > count)
      return sent[count]
    },
    [Symbol.dispose]() {
      app.renderer.currentFocusedEditor?.blur()
      app.renderer.destroy()
    },
  }
}

// The person's own text, put back by each path that puts it back, then sent. Mutation: write out the value a text area
// is given (the round 5 guard on `EditBuffer.setText`) and every row fails.
const ownRows: {
  path: string
  setup: Parameters<typeof footer>[0]
  put: (mini: Awaited<ReturnType<typeof footer>>) => Promise<void>
}[] = [
  {
    path: "history, the up arrow",
    setup: { history: [{ text: own, parts: [] }] },
    put: async (mini) => {
      mini.app.mockInput.pressKey("ARROW_UP")
    },
  },
  {
    path: "a send the session refused, put back",
    setup: { answers: [false] },
    put: async (mini) => {
      await mini.app.mockInput.pasteBracketedText(own)
      await mini.app.waitFor(() => mini.held() === own)
      const first = await mini.send()
      expect(first.text).toBe(own)
    },
  },
  {
    // The person's queued prompt, taken back out of the queue (`composer.replacePrompt`, which is `restore`, in
    // footer.view.tsx). Round 7: the census had missed this call.
    path: "a queued prompt, undone",
    setup: { queued: [{ messageID: "msg_queued", prompt: { messageID: "msg_queued", text: own, parts: [] }, delivery: "queue" }] },
    put: async (mini) => {
      mini.app.mockInput.pressKey("x", { ctrl: true })
      mini.app.mockInput.pressKey("q")
      await mini.app.waitForFrame((frame) => frame.includes("Pending prompts"))
      mini.app.mockInput.pressKey("u", { ctrl: true })
      await mini.app.waitForFrame((frame) => !frame.includes("Pending prompts"))
    },
  },
  {
    path: "the external editor's result (/editor)",
    setup: { editor: `${own}\n` },
    put: async (mini) => {
      await mini.app.mockInput.typeText("/editor")
      await mini.app.waitForFrame((frame) => frame.includes("compose in your external editor"))
      mini.app.mockInput.pressEnter()
    },
  },
]

test.each(ownRows)("Mini puts back $path as the person wrote it, and Enter sends it unchanged", async (row) => {
  using mini = await footer(row.setup)
  await row.put(mini)
  await mini.app.waitFor(() => mini.held()?.includes("zero") === true)
  expect(mini.held()).toBe(own)
  const sent = await mini.send()
  expect(sent.text).toBe(own)
})

// Text code puts in Mini's prompt from a list a folder or a server fills: written out, as the list draws it, and sent as
// drawn; the file part keeps its real path. Each row puts one hostile name and one plain name, the control. Mutation:
// drop the escape at the row's call site in footer.prompt.tsx and its hostile row fails.
const foreignRows: {
  site: string
  setup: (name: string) => Parameters<typeof footer>[0]
  type: string
  key: "TAB" | "RETURN"
  holds: (shown: string) => string
  /** Whether picking the item sends it at once, as a slash command does. */
  sendsAtOnce?: true
}[] = [
  {
    site: "an @-mention of a file",
    setup: (name) => ({ files: [`${name}.ts`] }),
    type: "@zz",
    key: "TAB",
    holds: (shown) => `@${shown}.ts `,
  },
  {
    site: "a folder's @-mention opened",
    setup: (name) => ({ files: [`${name}/`] }),
    type: "@zz",
    key: "TAB",
    holds: (shown) => `@${shown}/`,
  },
  {
    site: "a command picked from the / list",
    setup: (name) => ({ commands: [{ name, description: "a command" }] }),
    type: "/zz",
    key: "RETURN",
    holds: (shown) => `/${shown} `,
    sendsAtOnce: true,
  },
]

test.each(foreignRows)("Mini puts $site in the prompt written out, and sends what is drawn", async (row) => {
  for (const [name, shown] of [
    [hostile, written],
    [plainName, plainName],
  ] as const) {
    using mini = await footer(row.setup(name))
    await mini.app.mockInput.typeText(row.type)
    await mini.app.waitForFrame((frame) => frame.includes(marker(name)))
    mini.app.mockInput.pressKey(row.key)
    if (row.sendsAtOnce) {
      await mini.app.waitFor(() => mini.sent.length === 1)
      expect(mini.sent[0]?.text).toBe(row.holds(shown))
      continue
    }
    await mini.app.waitFor(() => mini.held()?.includes(marker(name)) === true)
    expect(mini.held()).toBe(row.holds(shown))
    const frame = await mini.app.waitForFrame((frame) => frame.includes(row.holds(shown).trimEnd()))
    expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
    if (row.holds(shown).endsWith("/")) continue
    const sent = await mini.send()
    expect(sent.text.trimEnd()).toBe(row.holds(shown).trimEnd())
    const part = sent.parts.find((item) => item.type === "file")
    expect(part?.type === "file" && decodeURIComponent(part.url)).toEndWith(`${name}.ts`)
  }
})

// A form field's default is the text of whoever asked, so Mini's form holds it written out (`formInitialValues`), and the
// answer sent is what it held. Mutation: keep a string default as it came in `formInitialValues` and the hostile row fails.
const form = (fields: MiniFormRequest["fields"]): MiniFormRequest => ({
  id: "frm_values",
  sessionID: "ses_values",
  title: "Deployment",
  fields,
})

test.each([
  [hostile, written],
  [plainName, plainName],
])("Mini's form holds a field's default %j written out and sends it as held", async (value, shown) => {
  using mini = await footer({
    view: { type: "form", request: form([{ key: "target", type: "string", title: "Target", default: value }]) },
  })
  await mini.app.waitFor(() => mini.held()?.includes(marker(value)) === true)
  expect(mini.held()).toBe(shown)
  const frame = await mini.app.waitForFrame((frame) => frame.includes(shown))
  expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
  mini.app.mockInput.pressEnter()
  await mini.app.waitFor(() => mini.replies.length === 1)
  expect(JSON.stringify(mini.replies[0])).toContain(JSON.stringify(shown))
})

// The person's own answer, put back in the form's field when the form comes back after a permission took its place
// (`area.setText(value)`), is kept as they wrote it.
test("Mini's form puts the person's own answer back as they wrote it", async () => {
  const request = form([{ key: "notes", type: "string", title: "Notes", required: true }])
  using mini = await footer({ view: { type: "form", request } })
  await mini.app.waitFor(() => mini.held() === "")
  await mini.app.mockInput.pasteBracketedText(own)
  await mini.app.waitFor(() => mini.held() === own)
  mini.setView({
    type: "permission",
    request: { id: "per_values", sessionID: "ses_values", action: "read", resources: ["src/index.ts"] },
  })
  await mini.app.waitForFrame((frame) => frame.includes("Permission required"))
  mini.setView({ type: "form", request })
  await mini.app.waitFor(() => mini.held()?.includes("zero") === true)
  expect(mini.held()).toBe(own)
  mini.app.mockInput.pressEnter()
  await mini.app.waitFor(() => mini.replies.length === 1)
  expect(JSON.stringify(mini.replies[0])).toContain(JSON.stringify(own))
})

// The person's own reject reason, put back in its field (`area.setText(props.text)`), is kept as they wrote it.
test("Mini's reject field puts the person's own reason back as they wrote it", async () => {
  const app = await createTestRendererTimed({ width: 60, height: 14, kittyKeyboard: true })
  guardRendererText(app.renderer)
  await render(
    () => (
      <RejectField
        theme={RUN_THEME_FALLBACK.footer}
        text={own}
        disabled={false}
        onChange={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    ),
    app.renderer,
  )
  try {
    await app.waitFor(() => app.renderer.currentFocusedEditor?.plainText.includes("zero") === true)
    expect(app.renderer.currentFocusedEditor?.plainText).toBe(own)
  } finally {
    app.renderer.destroy()
  }
})

// sweep-m6-a-tui-frames, re-plan round 9 (class 9): a resumed session's prompts seed Mini's history
// (`sessionHistory(createSession(...))`, as runtime.boot.ts does), and the up arrow puts one back with `putOwn`. An imported
// prompt was written out when the import stored it (SessionTransfer.escapeImported, which builds each imported row here),
// and a child session's prompt (`origin: "agent"`) is written out by `projectedPromptInput`, so the field holds and sends
// the written-out text; the person's own prompt comes back byte for byte (the control). Mutation: drop `bodyText` at the
// import (transfer.ts) or in `projectedPromptInput` (prompt/codec.ts) and that source's row fails.
const time = { created: DateTime.makeUnsafe(1) }
const here = {} as Parameters<typeof SessionTransfer.escapeImported>[1]
const imported = (text: string, command?: { name: string; arguments: string }) =>
  SessionTransfer.escapeImported({ id: SessionMessage.ID.create(), type: "user", text, command, time }, here)

test.each([
  ["an imported prompt", imported(hostile), written],
  ["an imported slash command", imported("EXPANDED", { name: "review", arguments: hostile }), `/review ${written}`],
  ["a subagent's prompt", { type: "user", text: hostile, metadata: { origin: "agent" } }, written],
  ["the person's own prompt (control)", { type: "user", text: own }, own],
])(
  "Mini's up arrow on a resumed session puts %s back as it should hold it, and sends that",
  async (_, stored, holds) => {
    const messages = [{ id: "msg_stored", ...stored, time: { created: 1 } }] as unknown as SessionMessages
    using mini = await footer({ history: sessionHistory(createSession(messages)) })
    mini.app.mockInput.pressKey("ARROW_UP")
    await mini.app.waitFor(() => /pwn|zero/.test(mini.held() ?? ""))
    expect(mini.held()).toBe(holds)
    const frame = await mini.app.waitForFrame((frame) => frame.includes(holds === own ? "world" : "pwn"))
    if (holds === own) expect(frame).not.toContain("\\u{")
    else expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
    const sent = await mini.send()
    expect(sent.text).toBe(holds)
  },
)
