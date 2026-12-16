export * as ModelText from "./model-text.js"

import { DANGLING, heading, neutralize } from "@orbit/util/reminder-text"

declare const brand: unique symbol
export type Source =
  | "system_prompt"
  | "append_system_prompt"
  | "agent_prompt"
  | "output_style"
  | "config"
  | "skill"
  | "command"
  | "mcp"
  | "instruction"
  | "reference"
  | "entry"
  | "environment"
  | "memory"
  | "vcs"
  | "listing"
  | "session"
  | "tool_result"
  | "attachment"

/** Outside text, escaped once after its last fill and join. Only `block` makes one. */
export type Block<S extends Source = Source> = string & { readonly [brand]: S }

/**
 * A tag starting here either fits inside the block and is escaped, or crosses its end and loses its opening
 * bracket to DANGLING. The replacement contains no bracket, so joining blocks and Orbit text with no open
 * tails can leave only tags written wholly inside Orbit text.
 */
export function block<S extends Source>(source: S, text: string, shape: "text" | "line" = "text"): Block<S> {
  return (shape === "line" ? heading(text) : neutralize(text)).replace(DANGLING, "&lt;") as Block<S>
}
