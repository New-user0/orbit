import type { PermissionMode, PermissionModeState } from "@orbit/client/promise"
import type { Plugin } from "@orbit/plugin/tui"
import { Permission } from "@orbit/schema/permission"
import { useTerminalDimensions } from "@opentui/solid"
import { createSignal, onCleanup } from "solid-js"
import { PromptMetadataRow } from "../../../component/prompt/metadata"
import { createModeController } from "../../../util/permission-mode"
import { StoryFooter } from "./footer"
import type { Story } from "./index"

function PermissionModeStory(props: { context: Plugin.Context }) {
  const theme = props.context.theme
  const dimensions = useTerminalDimensions()
  const [width, setWidth] = createSignal(120)
  const [bypass, setBypass] = createSignal(false)
  const [refuse, setRefuse] = createSignal(false)
  const [message, setMessage] = createSignal("")
  const [mode, setMode] = createSignal<PermissionMode>("default")
  const modes = Permission.Mode.literals
  const available = () => modes.filter((item) => item !== "bypass" || bypass())
  const fixture = (): PermissionModeState => ({
    root: "ses_story",
    mode: mode(),
    allow_bypass: bypass(),
    available: available(),
    unavailable: [],
  })
  const controller = createModeController({
    api: () => ({
      get: async () => fixture(),
      set: async (input) => {
        if (refuse()) {
          setRefuse(false)
          throw { _tag: "PermissionModeForbiddenError", mode: input.mode, reason: "managed", message: "Selection refused" }
        }
        return { ...fixture(), mode: input.mode }
      },
    }),
    change: (state) => {
      if (state !== "unknown") setMode(state.mode)
    },
    notify: setMessage,
  })
  void controller.open("ses_story")
  onCleanup(controller.close)

  const reset = () => {
    setMode("default")
    setWidth(120)
    setBypass(false)
    setRefuse(false)
    setMessage("")
    void controller.open("ses_story")
  }
  const controls = [
    { shortcut: "m", label: "mode", run: () => {
      setMode(modes[(modes.indexOf(mode()) + 1) % modes.length])
      void controller.refresh()
    } },
    { shortcut: "b", label: "bypass", run: () => {
      setBypass(!bypass())
      void controller.refresh()
    } },
    { shortcut: "n", label: "refuse next", run: () => setRefuse(!refuse()) },
    { shortcut: "shift+tab", label: "cycle", run: () => {
      setMessage("")
      controller.cycle()
    } },
    { shortcut: "w", label: "width", run: () => setWidth(width() === 40 ? 120 : 40) },
    { shortcut: "x", label: "reset", run: reset },
    { shortcut: "esc", label: "back", run: () => props.context.ui.router.navigate({ type: "plugin", name: "storybook" }) },
  ]
  props.context.keymap.layer(() => ({
    commands: controls.map((control) => ({
      bind: control.shortcut === "esc" ? "escape" : control.shortcut,
      title: control.label,
      group: "Storybook",
      run: control.run,
    })),
  }))
  const columns = () => Math.min(width(), dimensions().width)
  return (
    <box width={dimensions().width} height={dimensions().height} backgroundColor={theme.background.raised.base}>
      <box flexGrow={1} justifyContent="center">
        <box width={columns()} height={1} paddingLeft={1}>
          <PromptMetadataRow
            width={columns()}
            promptMode="normal"
            mode={mode()}
            agent={mode() === "plan" ? "Plan" : "Build"}
            model="Fixture model"
            provider="Provider"
            muted={false}
            highlight={theme.text.base}
            agentAlpha={1}
            modelAlpha={1}
            variantAlpha={1}
          />
        </box>
      </box>
      <StoryFooter
        context={props.context}
        title="storybook / permission mode"
        details={[mode(), `${columns()} columns`, `available ${available().join(", ")}`]}
        status={refuse() ? "Next selection will be refused" : message()}
        controls={controls}
      />
    </box>
  )
}

export const permissionModeStory: Story = {
  id: "permission-mode",
  title: "Permission mode",
  render: (context) => <PermissionModeStory context={context} />,
}
