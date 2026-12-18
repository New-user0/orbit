import { TextareaRenderable, TextAttributes } from "@opentui/core"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { useDialog, type DialogSize } from "./dialog"
import { Show, createEffect, createSignal, onMount, type JSX } from "solid-js"
import { Spinner } from "../component/spinner"
import { useConfig } from "../config"
import { useRenderer } from "@opentui/solid"
import { putOwn } from "../util/put"

export type DialogPromptProps = {
  title: string
  size?: DialogSize
  description?: () => JSX.Element
  placeholder?: string
  value?: string
  /** Rows of the text box; one by default. More turns on word wrap, and Shift+Enter or Alt+Enter starts a new line. */
  height?: number
  /** Hands the text to the person's editor and takes back what they saved. Bound to `dialog.prompt.editor` (Ctrl+G by default). */
  onEditor?: (value: string) => Promise<string | undefined>
  busy?: boolean
  busyText?: string
  onConfirm?: (value: string) => void
  onCancel?: () => void
}

export function DialogPrompt(props: DialogPromptProps) {
  const dialog = useDialog()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const shortcuts = Keymap.useShortcuts()
  const config = useConfig().data
  const [textareaTarget, setTextareaTarget] = createSignal<TextareaRenderable>()
  let textarea: TextareaRenderable

  function confirm() {
    if (props.busy) return
    props.onConfirm?.(textarea.plainText)
  }

  Keymap.createLayer(() => ({
    context: "dialog",
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && !props.busy,
    // Dialog form semantics must win over the global managed textarea input layer.
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.submit",
        title: "Submit dialog prompt",
        group: "Dialog",
        run: confirm,
      },
    ],
  }))

  Keymap.createLayer(() => ({
    context: "dialog",
    mode: "modal",
    target: textareaTarget,
    enabled: textareaTarget() !== undefined && props.onEditor !== undefined && !props.busy,
    priority: 1,
    commands: [
      {
        id: "dialog.prompt.editor",
        title: "Edit in your editor",
        group: "Dialog",
        run: async () => {
          const next = await props.onEditor?.(textarea.plainText).catch(() => undefined)
          if (next === undefined || textarea.isDestroyed) return
          putOwn(textarea, next)
          textarea.gotoBufferEnd()
          textarea.focus()
        },
      },
    ],
  }))

  Keymap.createLayer(() => ({
    context: "dialog",
    mode: "modal",
    enabled: props.onCancel !== undefined,
    priority: 1,
    commands: [
      {
        bind: "escape",
        title: "Back",
        group: "Dialog",
        run: () => {
          if (renderer.getSelection()) {
            renderer.clearSelection()
            return
          }
          if (!props.busy) props.onCancel?.()
        },
      },
    ],
  }))

  onMount(() => {
    dialog.setSize(props.size ?? "medium")
    setTimeout(() => {
      if (!textarea || textarea.isDestroyed) return
      if (props.busy) return
      textarea.focus()
    }, 1)
    textarea.gotoLineEnd()
  })

  createEffect(() => {
    if (!textarea || textarea.isDestroyed) return
    const traits = props.busy
      ? {
          suspend: true,
          status: "BUSY",
        }
      : {}
    textarea.traits = traits
    if (props.busy) {
      textarea.blur()
      return
    }
    textarea.focus()
  })

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
          {props.title}
        </text>
        <text
          fg={theme.text.muted}
          onMouseUp={() => {
            if (!props.busy) (props.onCancel ?? dialog.clear)()
          }}
        >
          esc
        </text>
      </box>
      <box gap={1}>
        {props.description?.()}
        <textarea
          height={props.height ?? 1}
          wrapMode={(props.height ?? 1) > 1 ? "word" : "none"}
          ref={(val: TextareaRenderable) => {
            textarea = val
            setTextareaTarget(val)
          }}
          initialValue={props.value}
          placeholder={props.placeholder ?? "Enter text"}
          placeholderColor={theme.text.muted}
          textColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
          focusedTextColor={props.busy ? theme.text.formfield.disabled : theme.text.formfield.base}
          cursorColor={props.busy ? theme.background.formfield.disabled : theme.text.base}
          cursorStyle={config.cursor}
        />
        <Show when={props.busy}>
          <Spinner color={theme.text.muted}>{props.busyText ?? "Working…"}</Spinner>
        </Show>
      </box>
      <box paddingBottom={1} gap={1} flexDirection="row">
        <Show when={!props.busy} fallback={<text fg={theme.text.muted}>processing…</text>}>
          <Show when={shortcuts.get("dialog.prompt.submit")}>
            <text fg={theme.text.base}>
              {shortcuts.get("dialog.prompt.submit")} <span style={{ fg: theme.text.muted }}>submit</span>
            </text>
          </Show>
          <Show when={props.onEditor && shortcuts.get("dialog.prompt.editor")}>
            <text fg={theme.text.base}>
              {shortcuts.get("dialog.prompt.editor")} <span style={{ fg: theme.text.muted }}>editor</span>
            </text>
          </Show>
        </Show>
      </box>
    </box>
  )
}
