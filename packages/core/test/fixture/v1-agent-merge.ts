// A frozen copy of how the base (0bee4e53) turned a v1 agent's `tools` map and `permission` object into rules: the v1
// decoder lays `permission` over the map with `Object.assign` (write, edit and patch are one key), so a key both name
// keeps the map's place and takes the `permission` value, and the other `permission` keys follow in their written
// order; the migration then converts that one object in its key order. Every door that reads a v1 agent must decide
// every call as these rules do. Do not change this file to follow the product: it is the reference the product is
// compared with.

export type V1Effect = "allow" | "ask" | "deny"
export type V1Permission = V1Effect | Record<string, V1Effect | Record<string, V1Effect>>

export function baseRules(tools: Record<string, boolean>, permission: V1Permission) {
  const merged: Record<string, V1Effect | Record<string, V1Effect>> = {}
  Object.entries(tools).forEach(([tool, enabled]) => {
    merged[tool === "write" || tool === "edit" || tool === "patch" ? "edit" : tool] = enabled ? "allow" : "deny"
  })
  Object.assign(merged, typeof permission === "string" ? { "*": permission } : permission)
  return Object.entries(merged).flatMap(([key, rule]) => {
    const action =
      key === "write" || key === "patch" ? "edit" : key === "task" ? "subagent" : key === "bash" ? "shell" : key
    if (typeof rule === "string") return [{ action, resource: "*", effect: rule }]
    return Object.entries(rule).map(([resource, effect]) => ({ action, resource, effect }))
  })
}

/** A seeded generator (mulberry32), so a failing case is found again from its seed and index. */
export function seeded(seed: number) {
  const state = { value: seed >>> 0 }
  const next = () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const mixed = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const out = mixed ^ (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61))
    return ((out ^ (out >>> 14)) >>> 0) / 4294967296
  }
  const int = (below: number) => Math.floor(next() * below)
  const pick = <T>(items: readonly T[]) => items[int(items.length)]!
  // Up to `most` distinct items in a random order.
  const some = <T>(items: readonly T[], most: number) =>
    items
      .map((item) => ({ item, key: next() }))
      .toSorted((a, b) => a.key - b.key)
      .slice(0, int(most + 1))
      .map((entry) => entry.item)
  return { int, pick, some }
}
