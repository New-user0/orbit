import type { LaunchMode } from "../util/permission-mode"
import { createSignal, mergeProps } from "solid-js"
import { createSimpleContext } from "./helper"

export interface Args {
  model?: string
  agent?: string
  prompt?: string
  continue?: boolean
  sessionID?: string
  newSessionID?: string
  fork?: boolean
  /** Open the session list with this text typed into its search (`--resume`); an empty value shows the whole list. */
  resume?: string
  mode?: LaunchMode
}

export const { use: useArgs, provider: ArgsProvider } = createSimpleContext({
  name: "Args",
  init: (props: Args) => {
    // The first new session created from home takes this ID; later ones mint their own.
    let pending = props.newSessionID
    let homePrompt = props.sessionID || props.continue ? undefined : props.prompt
    // Whether the session `-s` opens or forks, or the one picked in `--resume`'s list, has yet to come into view or to
    // fail: a home screen shown meanwhile is one the launch passes through, not the one it works in. `--continue` starts
    // on a session route, never on home.
    const [opening, setOpening] = createSignal(Boolean(props.sessionID) || props.resume !== undefined)
    return mergeProps(props, {
      opening,
      /** The session the launch opens came into view, or will not, or home is where the launch now works. */
      opened() {
        setOpening(false)
      },
      takeHomePrompt() {
        const prompt = homePrompt
        homePrompt = undefined
        return prompt
      },
      takeNewSessionID() {
        const id = pending
        pending = undefined
        return id
      },
      restoreNewSessionID(id: string) {
        pending ??= id
      },
    })
  },
})
