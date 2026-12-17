import { Plugin } from "@orbit/plugin/tui"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, For, type JSX } from "solid-js"
import { StoryFooter } from "./footer"
import { mermanLayoutsStory } from "./merman-layouts"
import { sessionTabsStory } from "./session-tabs"
import { sessionLocationMissingStory } from "./session-location-missing"
import { oneCellSpinnerStory } from "./one-cell-spinner"
import { dialogTrustStory } from "./dialog-trust"
import { trustIndicatorStory } from "./trust-indicator"
import { historySearchStory } from "./history-search"
import { costStory } from "./cost"
import { contextStory } from "./context"
import { assistantFooterStory } from "./assistant-footer"
import { agentCreateStory } from "./agent-create"
import { ideStory } from "./ide"
import { todosStory } from "./todos"
import { permissionModeStory } from "./permission-mode"
import { rewindStory } from "./rewind"

/**
 * A story is a full-screen, fixture-driven simulation of a real production component. Stories own
 * their entire screen (including any footer) and should bind escape back to the storybook index.
 */
export type Story = {
  id: string
  title: string
  render: (context: Plugin.Context) => JSX.Element
}

const stories: Story[] = [
  mermanLayoutsStory,
  sessionTabsStory,
  sessionLocationMissingStory,
  oneCellSpinnerStory,
  dialogTrustStory,
  trustIndicatorStory,
  historySearchStory,
  costStory,
  contextStory,
  assistantFooterStory,
  ideStory,
  todosStory,
  agentCreateStory,
  rewindStory,
  permissionModeStory,
]

// One key per story, drawn in front of its title: the digits, then the letters but `j` and `k`, which move the
// selection. A key of two strokes would share its first with another ("1" and "10"), which a layer cannot bind.
const KEYS = [..."123456789abcdefghilmnopqrstuvwxyz"]

function Commands(props: { context: Plugin.Context }) {
  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "app.storybook",
        title: "Open storybook",
        group: "Debug",
        palette: true,
        run() {
          props.context.ui.router.navigate({ type: "plugin", name: "storybook" })
          props.context.ui.dialog.clear()
        },
      },
      ...stories.map((story) => ({
        id: `app.storybook.${story.id}`,
        title: `Storybook: ${story.title}`,
        group: "Debug",
        palette: true as const,
        run() {
          props.context.ui.router.navigate({ type: "plugin", name: "storybook", data: { story: story.id } })
          props.context.ui.dialog.clear()
        },
      })),
    ],
  }))
  return null
}

function StorybookIndex(props: { context: Plugin.Context }) {
  const dimensions = useTerminalDimensions()
  const theme = props.context.theme
  const [selected, setSelected] = createSignal(0)
  const open = (story: Story) =>
    props.context.ui.router.navigate({ type: "plugin", name: "storybook", data: { story: story.id } })

  props.context.keymap.layer(() => ({
    commands: [
      {
        bind: "escape",
        title: "Back home",
        group: "Storybook",
        run() {
          props.context.ui.router.navigate({ type: "home" })
        },
      },
      {
        bind: "up,k",
        title: "Previous story",
        group: "Storybook",
        run: () => setSelected((current) => (current + stories.length - 1) % stories.length),
      },
      {
        bind: "down,j",
        title: "Next story",
        group: "Storybook",
        run: () => setSelected((current) => (current + 1) % stories.length),
      },
      {
        bind: "return",
        title: "Open story",
        group: "Storybook",
        run: () => open(stories[selected()]),
      },
      ...stories.map((story, index) => ({
        bind: KEYS[index],
        title: `Open ${story.title}`,
        group: "Storybook",
        run: () => open(story),
      })),
    ],
  }))

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
    >
      <box paddingTop={2} paddingLeft={2} flexDirection="column">
        <text fg={theme.text.base}>storybook</text>
        <text fg={theme.text.muted}>fixture-driven simulations of production components</text>
        <box height={1} />
        <For each={stories}>
          {(story, index) => (
            <text fg={index() === selected() ? theme.text.base : theme.text.muted}>
              {index() === selected() ? "› " : "  "}
              {KEYS[index()]} {story.title}
            </text>
          )}
        </For>
      </box>
      <box flexGrow={1} />
      <StoryFooter
        context={props.context}
        title="storybook"
        controls={[
          { shortcut: "↑/↓", label: "select" },
          { shortcut: "enter", label: "open" },
          { shortcut: "esc", label: "home" },
        ]}
      />
    </box>
  )
}

export default Plugin.define({
  id: "orbit.storybook",
  setup(context) {
    context.ui.router.register({
      name: "storybook",
      render: (input) => {
        const story = stories.find((story) => story.id === input.data?.story)
        if (story) return story.render(context)
        return <StorybookIndex context={context} />
      },
    })
    context.ui.slot({ append: "app", render: () => <Commands context={context} /> })
  },
})
