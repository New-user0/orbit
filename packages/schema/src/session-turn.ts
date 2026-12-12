export * as SessionTurn from "./session-turn.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { Money } from "./money.js"
import { NonNegativeInt, optional, PositiveInt } from "./schema.js"
import { TokenUsage } from "./token-usage.js"

/** The name of the tool that hands in the answer of a turn that asked for `output`; clients read the answer from its calls. */
export const OUTPUT_TOOL = "StructuredOutput"
/** The most attempts a turn may allow for a structured answer. */
export const MAX_OUTPUT_ATTEMPTS = 20
/** The attempts a turn allows for a structured answer when the prompt names none. */
export const DEFAULT_OUTPUT_ATTEMPTS = 5

export interface Output extends Schema.Schema.Type<typeof Output> {}
export const Output = Schema.Struct({
  schema: Schema.Record(Schema.String, Schema.Json).annotate({
    description:
      "A JSON Schema whose root declares type object. The server checks it when the prompt is admitted and refuses a schema it cannot enforce.",
  }),
  attempts: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_OUTPUT_ATTEMPTS)).pipe(optional),
}).annotate({
  identifier: "Session.Turn.Output",
  description:
    "Asks that the turn end with an answer shaped by a JSON Schema, handed in through a tool. `attempts` is how many responses may hand in a non-matching answer before the turn fails; it defaults to 5 and is at most 20.",
})

export interface Options extends Schema.Schema.Type<typeof Options> {}
export const Options = Schema.Struct({
  maxSteps: PositiveInt.pipe(optional),
  maxCost: Money.USD.check(Schema.isGreaterThan(0)).pipe(optional),
  maxTokens: PositiveInt.pipe(optional),
  fallbackModel: Model.Ref.pipe(optional),
  output: Output.pipe(optional),
}).annotate({
  identifier: "Session.Turn.Options",
  description:
    "Limits and a fallback model that a prompt asks for on the turn it belongs to. They are recorded with the prompt, and a field left out asks for nothing.",
})

/**
 * The `turn` field of a request body. A key that `Options` does not define is refused instead of dropped, because a
 * dropped key admits the prompt with fewer limits than it asked for: `max_steps` alone would read as no limit, and
 * `max_cost` beside a valid `maxSteps` would lose the cost limit. Options with nothing left in them also lift the limits
 * set earlier in the turn. Stored messages keep decoding with `Options`, which ignores keys that another version may
 * have added.
 */
export const RequestField = Options.pipe(optional, Schema.annotate({ parseOptions: { onExcessProperty: "error" } }))

export interface UsageInfo extends Schema.Schema.Type<typeof UsageInfo> {}
export const UsageInfo = Schema.Struct({
  steps: NonNegativeInt.annotate({
    description:
      "The main session's logical steps, which `maxSteps` counts: one per model response that ended, with a retry, a fallback retry and an output-limit continuation counted in the step they continue. A subagent's steps are its own.",
  }),
  cost: Money.USD.annotate({
    description:
      "What `maxCost` counts, in US dollars: the session's responses, its subagents' at any depth, and the title, compaction, side-query and generation spend recorded for them.",
  }),
  counted: NonNegativeInt.annotate({
    description:
      "The counted tokens: what `maxTokens` and `--max-tokens` count, over the same spend as `cost`, as limits have always counted them. It is the sum of `breakdown`'s `input`, `output`, `reasoning` and `cache.write`; tokens read from the cache are not counted.",
  }),
  breakdown: TokenUsage.Info.annotate({
    description:
      "The same spend's tokens by kind, as the records hold them, including `cache.read`, which `counted` does not count.",
  }),
}).annotate({
  identifier: "Session.Turn.Usage",
  description:
    "What the turn a prompt began has spent, as its limits count it. Spend is counted from the prompt that set the turn's limits, or from the prompt itself when the turn has none. It ends where the person's next turn begins: at the first later prompt that was queued, or the first later prompt delivered after an idle marker, a prompt steered into a wake-up included. A wake-up does not end it, so what a wake-up spends after the turn went idle counts here, and so does a prompt steered into the running turn, which joins it. A subagent's spend counts until the next turn's prompt was delivered.",
})
