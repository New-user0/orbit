import { describe, expect } from "bun:test"
import { Context, Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { WebFetchCache } from "../src/tool/webfetch-cache"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { it } from "./lib/effect"

const ttl = Duration.toMillis(Duration.minutes(15))
const page = (content: string) => ({ finalUrl: "https://example.com/", contentType: "text/plain", content, bytes: content.length, hops: [] })

describe("WebFetchCache", () => {
  it.effect("evicts the least recently used entry first, and a read makes an entry recent", () =>
    Effect.gen(function* () {
      const cache = WebFetchCache.make({ ttl, maxBytes: 10 })
      yield* cache.set("a", page("aaaa"))
      yield* cache.set("b", page("bbbb"))
      yield* cache.get("a")
      yield* cache.set("c", page("cccc"))

      expect(yield* cache.get("b")).toBeUndefined()
      expect((yield* cache.get("a"))?.content).toBe("aaaa")
      expect((yield* cache.get("c"))?.content).toBe("cccc")
    }),
  )

  it.effect("restarts the time to live when a key is replaced", () =>
    Effect.gen(function* () {
      const cache = WebFetchCache.make({ ttl, maxBytes: 100 })
      yield* cache.set("a", page("old"))
      yield* TestClock.adjust(Duration.minutes(10))
      yield* cache.set("a", page("new"))
      yield* TestClock.adjust(Duration.minutes(10))

      expect((yield* cache.get("a"))?.content).toBe("new")
    }),
  )

  it.effect("does not store an entry larger than the whole bound, and keeps the others", () =>
    Effect.gen(function* () {
      const cache = WebFetchCache.make({ ttl, maxBytes: 5 })
      yield* cache.set("small", page("abc"))
      yield* cache.set("huge", page("abcdefgh"))

      expect(yield* cache.get("huge")).toBeUndefined()
      expect((yield* cache.get("small"))?.content).toBe("abc")
    }),
  )

  it.effect("counts an empty page as one byte", () =>
    Effect.gen(function* () {
      const cache = WebFetchCache.make({ ttl, maxBytes: 2 })
      yield* cache.set("a", page(""))
      yield* cache.set("b", page(""))
      yield* cache.set("c", page(""))

      expect(yield* cache.get("a")).toBeUndefined()
      expect(yield* cache.get("b")).toBeDefined()
      expect(yield* cache.get("c")).toBeDefined()
    }),
  )

  it.effect("expires an entry at exactly 15 minutes, and not before", () =>
    Effect.gen(function* () {
      const cache = WebFetchCache.make({ ttl, maxBytes: 100 })
      yield* cache.set("a", page("a"))
      yield* TestClock.adjust(Duration.millis(ttl - 1))
      expect(yield* cache.get("a")).toBeDefined()
      yield* TestClock.adjust(Duration.millis(1))
      expect(yield* cache.get("a")).toBeUndefined()
    }),
  )
})

// One cache per server process (FU-M3-135): a global node that every Location's WebFetch shares, built afresh with each
// layer build, so no test file sees another's pages. Read by name, so this file typechecks before the node exists.
type Shared = {
  get(key: string): Effect.Effect<{ readonly content: string } | undefined>
  set(key: string, entry: ReturnType<typeof page>): Effect.Effect<void>
}
const shared: {
  readonly make: typeof WebFetchCache.make
  readonly node?: LayerNode.Graph<never, unknown>
  readonly Service?: Context.Key<unknown, Shared>
} = WebFetchCache

describe("WebFetchCache.node", () => {
  const caches = Effect.gen(function* () {
    expect(shared.node).toBeDefined()
    expect(shared.Service).toBeDefined()
    const node = shared.node
    const key = shared.Service
    if (node === undefined || key === undefined) return yield* Effect.die("WebFetchCache.node does not exist")
    const build = () => Layer.build(LayerNode.compile(node)).pipe(Effect.map((context) => Context.getUnsafe(context, key)))
    return { build, key, node }
  })

  it.effect("the node gives one cache per layer build", () =>
    Effect.gen(function* () {
      const { build, key, node } = yield* caches
      const first = yield* build()
      yield* first.set("a", page("first"))
      // Every reader of one build gets the same cache.
      const context = yield* Layer.build(LayerNode.compile(node))
      expect(Context.getUnsafe(context, key)).toBe(Context.getUnsafe(context, key))

      expect(yield* (yield* build()).get("a")).toBeUndefined()
      expect((yield* first.get("a"))?.content).toBe("first")
    }),
  )

  it.effect("keeps a page on the shared instance for 15 minutes", () =>
    Effect.gen(function* () {
      const cache = yield* (yield* caches).build()
      yield* cache.set("a", page("a"))
      yield* TestClock.adjust(Duration.millis(ttl - 1))
      expect(yield* cache.get("a")).toBeDefined()
      yield* TestClock.adjust(Duration.millis(1))
      expect(yield* cache.get("a")).toBeUndefined()
    }),
  )

  it.effect("bounds the shared instance at 50 MiB", () =>
    Effect.gen(function* () {
      const cache = yield* (yield* caches).build()
      yield* cache.set("small", page("abc"))
      yield* cache.set("huge", page("x".repeat(50 * 1024 * 1024 + 1)))

      expect(yield* cache.get("huge")).toBeUndefined()
      expect((yield* cache.get("small"))?.content).toBe("abc")

      // A page of exactly the bound is kept, and pushes out the rest to fit.
      yield* cache.set("full", page("x".repeat(50 * 1024 * 1024)))
      expect((yield* cache.get("full"))?.content.length).toBe(50 * 1024 * 1024)
      expect(yield* cache.get("small")).toBeUndefined()
    }),
  )
})
