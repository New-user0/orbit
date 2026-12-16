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

declare const orbitBrand: unique symbol
/** Orbit's own wording with only model text or numbers between its constant parts. */
export type Orbit = string & { readonly [orbitBrand]: true }
export type Text = Block | Orbit

export function orbit(strings: TemplateStringsArray, ...values: ReadonlyArray<Text | number>): Orbit {
  const result =
    values.reduce<string>((text, value, index) => text + strings[index].replace(DANGLING, "&lt;") + value, "") +
    strings[values.length]
  return result.replace(DANGLING, "&lt;") as Orbit
}

export function bundled(text: string): Orbit {
  return text.replace(DANGLING, "&lt;") as Orbit
}

export function join(parts: ReadonlyArray<Text>, separator: Orbit): Orbit {
  return parts.join(separator).replace(DANGLING, "&lt;") as Orbit
}
