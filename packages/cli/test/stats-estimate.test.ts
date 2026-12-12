import { expect, test } from "bun:test"
import type { SessionStatsInfo } from "@orbit/client"
import { Effect } from "effect"
import { estimateOf } from "../src/commands/handlers/stats"

// Class 7 (an unknown price is not a known one): `orb stats --cost` says the cost is estimated when it counted a model
// that the catalog it reads has no price for. That covers a model the catalog does not list at all: one removed from
// config, or one listed only in another project's config while `orb stats --all` reads this folder's catalog. The server
// priced it at the default model's rate or a fixed one. Control: a model the catalog prices has no note, whatever else
// the catalog lists. Mutation: count only a model the catalog lists without a price.

const counted = (providerID: string, id: string, cost: number) =>
  ({
    models: [
      {
        model: { providerID, id },
        steps: 1,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        cost,
      },
    ],
  }) as unknown as SessionStatsInfo

const catalog = (...data: Array<{ providerID: string; id: string; cost: unknown[] }>) => ({
  model: { list: async () => ({ data }) },
})

const price = [{ input: 1, output: 2 }]

test.each([
  ["a counted model the catalog does not list", counted("local", "gone", 0.5), catalog(), "estimated"],
  [
    "a counted model listed only at another provider",
    counted("local", "tiny", 0.5),
    catalog({ providerID: "remote", id: "tiny", cost: price }),
    "estimated",
  ],
  [
    "a counted model beside a priced model of its provider",
    counted("local", "tiny", 0.5),
    catalog({ providerID: "local", id: "other", cost: price }),
    "estimated",
  ],
  [
    "a counted model the catalog prices",
    counted("local", "tiny", 0.5),
    catalog({ providerID: "local", id: "tiny", cost: price }),
    "none",
  ],
  ["a model that is not listed and spent nothing", counted("local", "gone", 0), catalog(), "none"],
] as const)("%s", async (_name, stats, client, expected) => {
  expect(await Effect.runPromise(estimateOf(client as never, stats))).toBe(expected)
})
