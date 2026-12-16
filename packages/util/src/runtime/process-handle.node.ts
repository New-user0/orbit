// Node and workerd have no Bun FFI, so callers stop only the child through the runtime's handle.
export function openProcessHandle(_pid: number): (() => void) | undefined {
  return undefined
}
