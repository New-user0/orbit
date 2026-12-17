import { RGBA, TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, Show } from "solid-js"
import type { PermissionMode } from "@orbit/client/promise"
import { Keymap } from "../../context/keymap"
import { labels } from "../../util/permission-mode"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"
import { stringWidth } from "../../util/string-width"

// Vim's own wording for its mode indicators. Normal mode shows nothing: the block cursor is its cue.
export const VIM_INSERT_LABEL = "-- INSERT --"
export const VIM_VISUAL_LABEL = "-- VISUAL --"
export const VIM_VISUAL_LINE_LABEL = "-- VISUAL LINE --"

const VIM_LABELS = { insert: VIM_INSERT_LABEL, visual: VIM_VISUAL_LABEL, visual_line: VIM_VISUAL_LINE_LABEL }

export function PromptMetadataRow(props: {
  promptMode: "normal" | "shell"
  width?: number
  /** Show this vim mode's label first in the row. */
  vimMode?: "insert" | "visual" | "visual_line"
  agent?: string
  mode: PermissionMode | "unknown"
  model: string
  provider: string
  variant?: string
  muted: boolean
  highlight: RGBA
  agentAlpha: number
  modelAlpha: number
  variantAlpha: number
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const shortcut = Keymap.useShortcut("permission.mode.cycle")
  const width = () => props.width ?? dimensions().width
  const indicator = createMemo(() => {
    if (props.mode === "default" || props.mode === "unknown") return
    const item = labels[props.mode]
    const text = `${item.symbol} ${width() < 44 ? item.short : item.label} on`
    const key = shortcut()
    const hint = width() >= 100 && key ? ` (${key} to cycle)` : ""
    return { text, hint, cells: stringWidth(text + hint) + 1 }
  })
  const layout = createMemo(() => {
    if (props.promptMode === "shell") return { agent: props.agent ?? "Shell", model: "" }
    return promptMetadataLayout({
      // The label's width (and the gap after it) comes off the budget first, so the model name truncates, not the label.
      width: Math.max(
        0,
        width() -
          (width() < 44 ? 9 : 13) -
          (indicator()?.cells ?? 0) -
          (props.vimMode ? stringWidth(VIM_LABELS[props.vimMode]) + 1 : 0),
      ),
      terminalWidth: width(),
      agent: props.agent ?? "",
      model: props.model,
      provider: props.provider,
      variant: props.variant,
    })
  })

  return (
    <box flexDirection="row" gap={1} flexGrow={1} flexShrink={1} minWidth={0}>
      <Show when={props.vimMode && props.promptMode !== "shell"}>
        <text flexShrink={0} fg={theme.text.muted}>
          {props.vimMode ? VIM_LABELS[props.vimMode] : ""}
        </text>
      </Show>
      <Show
        when={(props.promptMode === "shell" || props.agent) && (layout().agent || layout().model)}
        fallback={<box height={1} />}
      >
        <Show when={layout().agent}>
          {(agent) => <text fg={fade(props.highlight, props.agentAlpha)}>{agent()}</text>}
        </Show>
        <Show when={props.promptMode === "normal" && layout().model}>
          <box flexDirection="row" gap={1} flexGrow={1} flexShrink={1} minWidth={0}>
            <Show when={layout().agent}>
              <text fg={fade(theme.text.muted, props.modelAlpha)}>·</text>
            </Show>
            <text
              flexShrink={1}
              minWidth={0}
              wrapMode="none"
              truncate
              fg={fade(props.muted ? theme.text.muted : theme.text.base, props.modelAlpha)}
            >
              {layout().model}
            </text>
            <Show when={layout().provider}>
              {(provider) => (
                <text flexShrink={0} fg={fade(theme.text.muted, props.modelAlpha)}>
                  {provider()}
                </text>
              )}
            </Show>
            <Show when={layout().variant}>
              {(variant) => (
                <>
                  <text fg={fade(theme.text.muted, props.variantAlpha)}>·</text>
                  <text
                    fg={fade(theme.text.feedback.warning.base, props.variantAlpha)}
                    attributes={TextAttributes.BOLD}
                  >
                    {variant()}
                  </text>
                </>
              )}
            </Show>
          </box>
        </Show>
      </Show>
      <Show when={indicator()}>
        {(item) => (
          <text flexShrink={0} fg={theme.text.base}>
            {item().text}
            <span style={{ fg: theme.text.muted }}>{item().hint}</span>
          </text>
        )}
      </Show>
    </box>
  )
}

function fade(color: RGBA, alpha: number) {
  return RGBA.fromValues(color.r, color.g, color.b, color.a * alpha)
}

type Layout = {
  agent?: string
  model: string
  provider?: string
  variant?: string
}

function promptMetadataLayout(input: {
  width: number
  terminalWidth: number
  agent: string
  model: string
  provider: string
  variant?: string
}) {
  const agent = input.terminalWidth < 44 ? undefined : input.agent
  const provider = input.terminalWidth < 44 ? "" : input.provider
  const candidates: Layout[] = [
    { agent, model: input.model, provider, variant: input.variant },
    {
      agent,
      model: input.model,
      provider: provider.split(" / ").at(-1) ?? provider,
      variant: input.variant,
    },
    { agent, model: input.model, variant: input.variant },
  ]
  const fit = candidates.find((candidate) => stringWidth(text(candidate)) <= input.width)
  if (fit) return fit

  const prefix = agent ? `${agent} · ` : ""
  const suffix = input.variant ? ` · ${input.variant}` : ""
  return {
    agent,
    model: Locale.truncateWidth(
      input.model,
      Math.max(9, input.width - stringWidth(prefix) - stringWidth(suffix)),
    ).replace(/\s+…$/, "…"),
    variant: input.variant,
  }
}

function text(input: Layout) {
  return [
    ...(input.agent ? [input.agent] : []),
    ...(input.model ? [...(input.agent ? ["·"] : []), input.model] : []),
    ...(input.provider ? [input.provider] : []),
    ...(input.variant ? ["·", input.variant] : []),
  ].join(" ")
}
