import { describe, expect } from "bun:test"
import { Effect, Logger } from "effect"
import { SessionRoot } from "@orbit/core/session/root"
import { SessionSchema } from "@orbit/core/session/schema"
import { it } from "./lib/effect"

// permissions-6-p1: the one walk from a session to the top-level session of its subagent chain (`SessionRoot.of`),
// lifted out of the permission mode so that the mode and the working directories read one root. The mode's own rows in
// `test/permission/mode.test.ts` pin what it makes of a walk; these pin the walk.

const id = (name: string) => SessionSchema.ID.make(`ses_root_walk_${name}`)

/** A store of rows by ID, as the walk reads it. */
const rows = (links: Record<string, string | null>) => {
  const table = new Map(
    Object.entries(links).map(([name, parent]) => [
      id(name),
      { id: id(name), parent_id: parent === null ? null : id(parent) },
    ]),
  )
  return (sessionID: SessionSchema.ID) => Effect.sync(() => table.get(sessionID))
}

/** Runs `effect` and gives back what it gave, with every log line it wrote. */
const logged = <A>(effect: Effect.Effect<A>) =>
  Effect.gen(function* () {
    const lines: string[] = []
    const value = yield* effect.pipe(
      Effect.provide(Logger.layer([Logger.make((entry) => void lines.push(JSON.stringify(entry.message)))])),
    )
    return { value, lines }
  })

describe("SessionRoot.of", () => {
  // A chain within the depth limit reaches its root. Control for the rows below. Mutation: stop at the first parent (the
  // grandchild's walk ends at the child).
  it.live("reaches the top-level session of a chain within the limit", () =>
    Effect.gen(function* () {
      const find = rows({ root: null, child: "root", grandchild: "child" })
      const start = (yield* find(id("grandchild")))!
      const result = yield* logged(SessionRoot.of(start, find, 2))
      expect({ last: result.value.last.id, ended: result.value.ended, chain: result.value.chain }).toEqual({
        last: id("root"),
        ended: true,
        chain: [id("grandchild"), id("child"), id("root")],
      })
      expect(result.lines).toEqual([])
    }),
  )

  // A chain longer than the limit, one whose parent is gone and one that loops were not written by Orbit: each walk gives
  // up, and each session it started from is logged once however often it is walked (class 7). Mutations: log at every
  // walk (the loop is logged twice); drop the limit (the long chain ends).
  it.live("gives up on a chain that is too long, broken or a loop, with one line for each", () =>
    Effect.gen(function* () {
      const find = rows({ root: null, child: "root", grandchild: "child", orphan: "gone", a: "b", b: "a" })
      const walk = (name: string) =>
        Effect.gen(function* () {
          const result = yield* SessionRoot.of((yield* find(id(name)))!, find, 1)
          return { last: result.last.id, ended: result.ended }
        })
      const result = yield* logged(
        Effect.gen(function* () {
          return {
            long: yield* walk("grandchild"),
            orphan: yield* walk("orphan"),
            loop: yield* walk("a"),
            again: yield* walk("a"),
          }
        }),
      )
      expect(result.value).toEqual({
        long: { last: id("child"), ended: false },
        orphan: { last: id("orphan"), ended: false },
        loop: { last: id("b"), ended: false },
        again: { last: id("b"), ended: false },
      })
      expect({
        long: result.lines.filter((line) => line.includes(id("grandchild"))).length,
        orphan: result.lines.filter((line) => line.includes(id("orphan"))).length,
        loop: result.lines.filter((line) => line.includes(`${id("a")} > `)).length,
      }).toEqual({ long: 1, orphan: 1, loop: 1 })
    }),
  )
})
