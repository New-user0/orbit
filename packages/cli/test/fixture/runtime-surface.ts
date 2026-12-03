// Prints, as JSON, the runtime that this Bun gives a script: its builtin modules, and each object that classifying it
// walks, with the names of its own members and those of its members, other than an owner, whose value is an object that
// the check follows. verify-externals.test.ts runs it in a process of its own, because the test runner adds globals.
//
// The walk has two parts. The first finds the objects the check follows, as the check finds them: from the global object
// and from each module of runtimeModules, through the members that the table gives an owner. The second walks what the
// check does not follow, from the objects of both parts, so that a loader there fails the test until the table says
// what it is: each module of inertModules (with its `default`), the `prototype` of each object it reaches that is a
// function, and, for each member that the table gives no owner and whose value is a function, that function when it
// has members of its own (a class's static members) and otherwise its `prototype`. A prototype that holds no member but
// its `constructor` is skipped. Each object is keyed by the key of the object it was found on and the member, and an
// object found twice keeps its first key. The walk reads only members that hold a value, never a getter, and does not
// walk an object that a member holds and that is not a function. It lists no member of the second part that holds a
// primitive value.
import { builtinModules } from "node:module"
import { inertModules, runtimeModules, runtimeSurface } from "../../script/runtime-surface"

// The table the walk follows: runtimeSurface, or the one in the JSON file the first argument names, which the test
// changes to show what the walk finds then.
const table: typeof runtimeSurface = process.argv[2] ? await Bun.file(process.argv[2]).json() : runtimeSurface

type Item = { key: string; path: string; value: object; module?: boolean }

const read = (value: object, member: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(value, member)
  return descriptor && "value" in descriptor ? (descriptor.value as unknown) : undefined
}
// The members that every function may have. A function with any other that is not a primitive has members of its own.
const functionMembers = new Set(["length", "name", "prototype", "caller", "arguments"])
const isObject = (value: unknown): value is object =>
  value !== null && (typeof value === "object" || typeof value === "function")
const primitive = (value: object, member: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(value, member)
  return descriptor !== undefined && "value" in descriptor && !isObject(descriptor.value)
}
// Bun gives these two of its own modules only without `node:`.
const bare = new Set(["undici", "ws"])
const load = async (name: string) => {
  const specifier = name.startsWith("bun") || bare.has(name) ? name : `node:${name}`
  return { path: `import("${specifier}")`, value: (await import(specifier)) as object }
}

const followed: Item[] = []
const queue: Item[] = [
  { key: "global", path: "globalThis", value: globalThis },
  ...(await Promise.all(Object.entries(runtimeModules).map(async ([name, key]) => ({ key, ...(await load(name)) })))),
]
while (queue.length > 0) {
  const item = queue.shift()!
  if (followed.some((seen) => seen.key === item.key && seen.value === item.value)) continue
  followed.push(item)
  for (const [member, kind] of Object.entries(table[item.key]?.members ?? {})) {
    if (typeof kind !== "object") continue
    const value = (item.value as Record<string, unknown>)[member]
    if (isObject(value)) queue.push({ key: kind.owner, path: `${item.path}.${member}`, value })
  }
}

// The objects the check does not follow. `bun:main` is the module that runs, which is this file here and the binary's
// own entry there.
const walked: Item[] = []
const reached = new Set<object>(followed.map((item) => item.value))
// Node's old stream and TLS modules warn when they load, and the test reads this process's errors. The flag is a
// member of `process` only while they load.
process.noDeprecation = true
const modules = await Promise.all(
  Object.keys(inertModules)
    .filter((name) => name !== "bun:main")
    .map(async (name) => ({ key: name, ...(await load(name)), module: true })),
)
delete process.noDeprecation
const pending: Item[] = [...followed.flatMap(found), ...modules]
while (pending.length > 0) {
  const item = pending.shift()!
  if (reached.has(item.value)) continue
  reached.add(item.value)
  walked.push(item)
  pending.push(...found(item))
}

// The objects that the second part of the walk takes from `item`.
function found(item: Item): Item[] {
  const members = table[item.key]?.members ?? {}
  return Object.getOwnPropertyNames(item.value).flatMap((member): Item[] => {
    const value = read(item.value, member)
    if (!isObject(value) || typeof members[member] === "object") return []
    const at = { key: `${item.key}.${member}`, path: `${item.path}.${member}` }
    if (item.module && member === "default") return [{ ...item, path: at.path, value, module: false }]
    if (member === "prototype") return typeof item.value === "function" ? prototypeOf(item, at.key, at.path) : []
    if (typeof value !== "function") return []
    if (Object.getOwnPropertyNames(value).some((name) => !functionMembers.has(name) && !primitive(value, name)))
      return [{ ...at, value }]
    return prototypeOf({ ...at, value }, `${at.key}.prototype`, `${at.path}.prototype`)
  })
}

// The prototype of the function `item` holds, unless it holds no member but its `constructor`, which is that function.
function prototypeOf(item: Item, key: string, path: string): Item[] {
  const value = read(item.value, "prototype")
  if (!isObject(value)) return []
  const empty = Object.getOwnPropertyNames(value).every(
    (name) => name === "constructor" && read(value, name) === item.value,
  )
  return empty ? [] : [{ key, path, value }]
}

// A member whose value is an object the check follows, and that the table does not give an owner, would reach that
// object without the check following it.
const owners = new Map(followed.map((item) => [item.value, item.key]))

console.log(
  JSON.stringify({
    builtins: builtinModules,
    objects: [
      ...followed.map((item) => ({ item, walked: false })),
      ...walked.map((item) => ({ item, walked: true })),
    ].map((entry) => {
      // A member of the second part that holds a number, a string or another primitive is data, and the names of the
      // numeric constants of node:constants differ by system.
      const members = Object.getOwnPropertyNames(entry.item.value).filter(
        (member) => !entry.walked || !primitive(entry.item.value, member),
      )
      const kinds = table[entry.item.key]?.members ?? {}
      return {
        key: entry.item.key,
        path: entry.item.path,
        walked: entry.walked,
        members,
        hidden: members.flatMap((member) => {
          const owner = member in kinds ? undefined : owners.get(read(entry.item.value, member) as object)
          return owner ? [`${member} (${owner})`] : []
        }),
      }
    }),
  }),
)
