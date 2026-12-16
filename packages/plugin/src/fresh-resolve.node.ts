import type { Request, Warn } from "./fresh-resolve.bun.js"

// Node's resolver keeps no folder listings, so a package added to a plugin's node_modules is found without help and no
// folder is registered. The Bun side is fresh-resolve.bun.ts.

export function register(_folder: string): string | undefined {
  return undefined
}

export function unregister(_folder: string) {}

export function rescues(_file: string) {
  return false
}

export function starts() {
  return 0
}

export async function recheck(_misses: readonly Request[], _options: { warn: Warn; limit?: number }) {
  return []
}
