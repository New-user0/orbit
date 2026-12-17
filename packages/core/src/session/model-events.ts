export * as ModelEvents from "./model-events.js"

import { SessionEvent } from "./event.js"
import type { ModelText } from "./model-text.js"

export const synthetic = (data: Omit<SessionEvent.Synthetic["data"], "text"> & { text: ModelText.Text }) =>
  [SessionEvent.Synthetic, data] as const

export const instructionsUpdated = (
  data: Omit<SessionEvent.InstructionsUpdated["data"], "text"> & { text?: ModelText.Text },
) => [SessionEvent.InstructionsUpdated, data] as const
