// Prints, as JSON, the runtime that this Bun gives a script: its builtin modules, and for each object that an entry of
// runtimeSurface classifies, the names of its own members and those of its inert members whose value is an object with
// an entry. verify-externals.test.ts runs it in a process of its own, because the test runner adds globals of its own.
// The objects are found as the check finds them: from the global object and from each module of runtimeModules,
// through the members that the table gives an owner.
import { builtinModules } from "node:module"
import { runtimeModules, runtimeSurface } from "../../script/runtime-surface"

const reached: { key: string; path: string; value: object }[] = []
const queue: { key: string; path: string; value: object }[] = [
  { key: "global", path: "globalThis", value: globalThis },
  ...(await Promise.all(
    Object.entries(runtimeModules).map(async ([name, key]) => {
      const specifier = name.startsWith("bun") ? name : `node:${name}`
      return { key, path: `import("${specifier}")`, value: (await import(specifier)) as object }
    }),
  )),
]
while (queue.length > 0) {
  const item = queue.shift()!
  if (reached.some((seen) => seen.key === item.key && seen.value === item.value)) continue
  reached.push(item)
  for (const [member, kind] of Object.entries(runtimeSurface[item.key]?.members ?? {})) {
    if (typeof kind !== "object") continue
    const value = (item.value as Record<string, unknown>)[member]
    if (value !== null && (typeof value === "object" || typeof value === "function"))
      queue.push({ key: kind.owner, path: `${item.path}.${member}`, value })
  }
}

// An inert member whose value is an object that has an entry would reach that object without the check following it.
const owners = new Map(reached.map((item) => [item.value, item.key]))
const read = (value: object, member: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(value, member)
  return descriptor && "value" in descriptor ? descriptor.value : undefined
}

console.log(
  JSON.stringify({
    builtins: builtinModules,
    objects: reached.map((item) => {
      const members = Object.getOwnPropertyNames(item.value)
      const inert = members.filter((member) => !(member in (runtimeSurface[item.key]?.members ?? {})))
      return {
        key: item.key,
        path: item.path,
        members,
        hidden: inert.flatMap((member) => {
          const owner = owners.get(read(item.value, member))
          return owner ? [`${member} (${owner})`] : []
        }),
      }
    }),
  }),
)
