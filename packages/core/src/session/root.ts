export * as SessionRoot from "./root.js"

import { Effect } from "effect"
import type { SessionSchema } from "./schema.js"

/** What the walk reads of a session: its ID and its parent's. */
export interface Link {
  readonly id: SessionSchema.ID
  readonly parent_id: SessionSchema.ID | null
}

// One line per session whose chain is broken, for the life of the process, so that a check at every tool call does not
// flood the log.
const broken = new Set<string>()

/**
 * The top-level session of `row`'s subagent chain, reached by following each parent with `find`. A subagent is admitted
 * only to `limit` levels below its root (`experimental.subagent_depth`), so a chain longer than that, one that loops, or
 * one whose parent is gone was not written by Orbit: the walk gives up on it with one log line (class 7), and `ended` is
 * false. `last` is the top-level session when `ended`, and otherwise the last session the walk reached; `chain` lists the
 * sessions walked, from `row` up.
 */
export const of = <Row extends Link>(
  row: Row,
  find: (sessionID: SessionSchema.ID) => Effect.Effect<Row | undefined>,
  limit: number,
) => climb(row, [row.id], find, limit)

const climb = <Row extends Link>(
  row: Row,
  chain: ReadonlyArray<SessionSchema.ID>,
  find: (sessionID: SessionSchema.ID) => Effect.Effect<Row | undefined>,
  limit: number,
): Effect.Effect<{ readonly last: Row; readonly ended: boolean; readonly chain: ReadonlyArray<SessionSchema.ID> }> =>
  Effect.gen(function* () {
    if (row.parent_id === null) return { last: row, ended: true, chain }
    const parent = chain.length > limit ? undefined : yield* find(row.parent_id)
    if (parent !== undefined) return yield* climb(parent, [...chain, parent.id], find, limit)
    if (!broken.has(chain[0]!)) {
      broken.add(chain[0]!)
      yield* Effect.logWarning("session parent chain does not reach a top-level session", {
        chain: chain.join(" > "),
        parent: row.parent_id,
      })
    }
    return { last: row, ended: false, chain }
  })
