// Node's resolver keeps no folder listings, so a package added to a plugin's node_modules is found without help and no
// folder is registered. The Bun side is fresh-resolve.bun.ts.

export function register(_folder: string): string | undefined {
  return undefined
}

export function unregister(_folder: string) {}

export function rescues(_file: string) {
  return false
}
