// No FFI in Node or workerd: `null` says this runtime cannot hold the process ID, so the stop runs taskkill at once.
// `undefined` is left to a runtime that tried and could not open the handle.
export function openProcessHandle(_pid: number): (() => void) | null | undefined {
  return null
}
