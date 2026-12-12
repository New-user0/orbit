import type { ModelInfo } from "@orbit/client"
import type { SessionCost } from "@orbit/schema/session-cost"
import { TokenUsage } from "@orbit/schema/token-usage"
import { Locale } from "./locale"

type Tokens = SessionCost.Row["tokens"]

/** Spend below this is rounding, not a figure to show. */
const EPSILON = 0.00005

/** Cents above $0.50 and four places below it, as the reference prints it. A price that is not known reads "unknown". */
export const money = (value: number) => `$${value > 0.5 ? value.toFixed(2) : value.toFixed(4)}`
export const price = (value: number | undefined, partial = false, estimated: Estimate = false) =>
  value === undefined
    ? "unknown"
    : `${money(value)}${partial ? " + unpriced" : ""}${estimated === "maybe" ? " (may be estimated)" : estimated ? " (estimated)" : ""}`

/**
 * Whether a cost is an estimate: true when the catalog has no price for a model that was counted, so the server priced
 * it at the default model's rate or a fixed one; "maybe" when no catalog was read to tell, as `orb stats` says it.
 */
export type Estimate = boolean | "maybe"

/** One model's tokens on one line, as `/cost` shows them in the dialog and in `orb run`. */
export const usageLine = (tokens: Tokens) =>
  [
    `in ${Locale.number(tokens.input)}`,
    `out ${Locale.number(tokens.output)}`,
    `from cache ${Locale.number(tokens.cache.read)}`,
    `to cache ${Locale.number(tokens.cache.write)}`,
    ...(tokens.reasoning > 0 ? [`reasoning ${Locale.number(tokens.reasoning)}`] : []),
  ].join(" · ")

/**
 * The session's counted tokens, as `/cost` shows them in the dialog and in `orb run`: the figure a token limit counts
 * (`TokenUsage.counted`), so cache reads, which the model lines show, are left out.
 */
export const countedLine = (value: number) =>
  `${Locale.number(value)} (what --max-tokens counts)`

/** What /cost shows under the tokens heading when no model has answered yet: a line of zeros, as the reference prints. */
export const NO_USAGE = usageLine({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })

/** Lines the edit tools added and removed, as `/cost` shows them. */
export const lineChanges = (lines: { readonly added: number; readonly removed: number }) =>
  `+${lines.added} / -${lines.removed} lines`

/** A model the catalog has no price for is `undefined`, never zero: the server records $0 for it, which is not a free model. */
export type ModelCost = {
  providerID: string
  modelID: string
  name: string
  tokens: Tokens
  /** The sum of the recorded costs; undefined when every response of this model was unpriced. */
  cost: number | undefined
  /** Responses that used tokens but whose model has no price. */
  unpriced: number
  /**
   * Whether the cost is an estimate: the catalog lists the model without a price, or does not list it, so the server
   * priced its tokens at the default model's rate, or at a fixed rate, rather than at the model's own. "maybe" when no
   * catalog was read.
   */
  estimated: Estimate
}

/**
 * What /cost shows, from the server's summary of the whole session and its subagents. The catalog step stays here: a
 * response is unpriced when the server recorded no cost for it, or recorded $0 for a model the catalog lists without a
 * price (the catalog lists no entry for it; a free model's entry has zero rates). A model the catalog does not list
 * keeps its recorded $0.
 */
export function costSummary(info: SessionCost.Info, models: ReadonlyArray<ModelInfo> | undefined) {
  const rows = info.rows
    .map((row): ModelCost => {
      const listed = models?.find((model) => model.providerID === row.providerID && model.id === row.modelID)
      const unpriced = row.unrecorded + (listed?.cost.length === 0 ? row.zero : 0)
      return {
        providerID: row.providerID,
        modelID: row.modelID,
        name: listed?.name ?? row.modelID,
        tokens: row.tokens,
        cost: unpriced >= row.responses ? undefined : row.cost,
        unpriced,
        // Only spend above $0 can be an estimate. A model the catalog does not list (removed from config, or listed only
        // in another project's) has no price of its own here either (class 7: an unknown price is not a known one).
        estimated: row.cost > 0 && (models === undefined ? "maybe" : !listed || listed.cost.length === 0),
      }
    })
    .toSorted((left, right) => (right.cost ?? -1) - (left.cost ?? -1))
  const priced = rows.some((row) => row.cost !== undefined)
  // Everything was unpriced and nothing is recorded: the cost is unknown, not zero. A recorded amount above zero is
  // known even when no row is priced (for example title generation on a priced model).
  const unknown = !priced && rows.length > 0 && info.cost === 0

  return {
    cost: unknown ? undefined : info.cost,
    subagents: info.subagents > EPSILON ? info.subagents : undefined,
    partial: rows.some((row) => row.unpriced > 0) && (priced || info.cost > 0),
    /** Some of the cost was priced without the model's own price, so the total is an estimate; "maybe" with no catalog. */
    estimated: rows.find((row) => row.estimated)?.estimated ?? false,
    wall: info.wall,
    api: info.api,
    lines: info.lines,
    /** What a token limit counts over every model's tokens: the per-model lines' kinds but cache reads. */
    counted: rows.reduce((sum, row) => sum + TokenUsage.counted(row.tokens), 0),
    models: rows,
    /** Spend the rows do not itemize: responses a rewind removed, and records from before they named a model. */
    other: info.other,
  }
}

export type CostSummary = ReturnType<typeof costSummary>
