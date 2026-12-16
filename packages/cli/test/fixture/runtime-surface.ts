// Prints, as JSON, the runtime that this Bun gives a script: its builtin modules, and each object that classifying it
// walks, with the names of its members and those of its members that hold a value another member classifies as more
// than inert. verify-externals.test.ts runs it in a process of its own, because the test runner adds globals.
//
// The walk has two parts. The first finds the objects the check follows, as the check finds them: from the global object
// and from each module of runtimeModules, through the members that the table gives an owner. The second walks
// everything else that these objects and each module of inertModules reach, so that a loader anywhere fails the test
// until the table says what it is. From each object it takes every own member, named by a string or by a symbol
// (`[Symbol.iterator]`), and the value it holds or its getter returns, and the object's prototype (`[[Prototype]]`). It
// walks every value that is an object or a function, except where a member is a loader or an owned loader, which the
// check denies wherever it is read, or an owner, which the first part follows. A function whose only members are the
// ones every function has is walked through its `prototype` and its own prototype (the class it extends) instead, and
// a `prototype` that holds no member but its `constructor` through its own prototype. A getter of a prototype is not
// called: it reads the state of an instance, which a prototype is not. A getter that throws gives nothing. A module of
// bannedModules is not walked, because the check fails it wherever it is named. Each object is keyed by the key of the
// object it was found on and the member, and an object found twice keeps its first key. A member of the second part
// that holds a number, a string or another primitive is data and is not listed; a getter is listed whatever it returns.
// The members of `process` that `machineData` names hold what differs by machine and by run (the standard streams and
// the build options), so the walk does not go into their values, wherever it finds them. Last, it lists the members of
// the runtime's `require`, a loader that the walk does not go into, which the table classifies in `requireSurface`.
import { builtinModules, createRequire } from "node:module"
import { bannedModules, inertModules, machineData, runtimeModules, runtimeSurface } from "../../script/runtime-surface"

// The table the walk follows: runtimeSurface, or the one in the JSON file the first argument names, which the test
// changes to show what the walk finds then. The second argument names a module that the test imports first, which
// plants a member in the runtime to show that the walk finds it.
const table: typeof runtimeSurface = process.argv[2] ? await Bun.file(process.argv[2]).json() : runtimeSurface
if (process.argv[3]) await import(process.argv[3])

type Item = { key: string; path: string; value: object; module?: boolean; inherited?: boolean }
type Member = { name: string; value: unknown; accessor: boolean; symbol: boolean }

const isObject = (value: unknown): value is object =>
  value !== null && (typeof value === "object" || typeof value === "function")
// The members that every function may have. A function with any other that is not a primitive has members of its own.
const functionMembers = new Set(["length", "name", "prototype", "caller", "arguments"])
// Bun gives these two of its own modules only without `node:`.
const bare = new Set(["undici", "ws"])
const load = async (name: string) => {
  const specifier = name.startsWith("bun") || bare.has(name) ? name : `node:${name}`
  return { path: `import("${specifier}")`, value: (await import(specifier)) as object }
}

// Each member of `value`, with what it holds, read once, so that a getter that builds a new object each time it runs
// gives the walk one object.
const lists = new Map<object, Member[]>()
function membersOf(value: object) {
  const known = lists.get(value)
  if (known) return known
  const prototype = isPrototype(value)
  // oxlint-disable-next-line no-restricted-globals -- The walk lists the members named by symbols, which only reflection gives.
  const list = Reflect.ownKeys(value).map((key): Member => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    const symbol = typeof key === "symbol"
    const name = symbol ? `[${key.description ?? ""}]` : key
    if ("value" in descriptor) return { name, value: descriptor.value, accessor: false, symbol }
    const got = descriptor.get && !prototype ? read(descriptor.get, value) : undefined
    return { name, value: got, accessor: true, symbol }
  })
  lists.set(value, list)
  return list
}

function read(getter: () => unknown, value: object) {
  try {
    return getter.call(value)
  } catch {
    return undefined
  }
}

// What the table's entry for `key` classifies `name` as, other than inert. A member's name can be one of an object's own
// (`constructor`), so the entry is asked for its own members only.
function kindOf(key: string, name: string) {
  const members = table[key]?.members
  return members && Object.hasOwn(members, name) ? members[name] : undefined
}

// A prototype is the `prototype` of the function its `constructor` holds.
function isPrototype(value: object) {
  const constructor = Object.getOwnPropertyDescriptor(value, "constructor")
  return (
    constructor !== undefined &&
    "value" in constructor &&
    typeof constructor.value === "function" &&
    Object.getOwnPropertyDescriptor(constructor.value, "prototype")?.value === value
  )
}

const followed: Item[] = []
const queue: Item[] = [
  { key: "global", path: "globalThis", value: globalThis },
  ...(await Promise.all(Object.entries(runtimeModules).map(async ([name, key]) => ({ key, ...(await load(name)) })))),
]
// Read after the modules load: reading a stream adds members to `process`, which `node:process` would then list.
const machine = new Set<unknown>(machineData.map((name) => process[name]))
while (queue.length > 0) {
  const item = queue.shift()!
  if (followed.some((seen) => seen.key === item.key && seen.value === item.value)) continue
  followed.push(item)
  for (const member of membersOf(item.value)) {
    const kind = kindOf(item.key, member.name)
    if (typeof kind === "object" && isObject(member.value))
      queue.push({ key: kind.owner, path: `${item.path}.${member.name}`, value: member.value })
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
const banned = await Promise.all(Object.keys(bannedModules).map(async (name) => ({ name, ...(await load(name)) })))
delete process.noDeprecation
// An object that a member names is keyed by that member before any object that holds it as its prototype, so a key
// says where code reads the object.
const first: Item[] = [...followed.flatMap(found), ...modules]
const pending = first.filter((item) => !item.inherited)
const inherited = first.filter((item) => item.inherited)
while (pending.length > 0 || inherited.length > 0) {
  const item = pending.shift() ?? inherited.shift()!
  if (reached.has(item.value)) continue
  reached.add(item.value)
  walked.push(item)
  for (const next of found(item)) (next.inherited ? inherited : pending).push(next)
}

// The objects that the second part of the walk takes from `item`.
function found(item: Item): Item[] {
  const members = membersOf(item.value).flatMap((member): Item[] => {
    const kind = kindOf(item.key, member.name)
    if (!isObject(member.value) || typeof kind === "object" || kind === "loader" || kind === "owned loader") return []
    const at = { key: `${item.key}.${member.name}`, path: `${item.path}.${member.name}` }
    if (machine.has(member.value)) return []
    if (item.module && member.name === "default")
      return [{ ...item, path: at.path, value: member.value, module: false }]
    if (member.name === "prototype" && typeof item.value === "function") return prototypeOf(item, at.key, at.path)
    const value = member.value
    if (
      typeof value === "function" &&
      membersOf(value).every((other) => functionMembers.has(other.name) || (!other.accessor && !isObject(other.value)))
    )
      return [...prototypeOf({ ...at, value }, `${at.key}.prototype`, `${at.path}.prototype`), ...parentOf(at, value)]
    return [{ ...at, value }]
  })
  return [...members, ...parentOf(item, item.value)]
}

// The prototype of the function `item` holds, or, when that holds no member but its `constructor`, which is that
// function, the prototype that it extends.
function prototypeOf(item: Item, key: string, path: string): Item[] {
  const value = membersOf(item.value).find((member) => member.name === "prototype" && !member.accessor)?.value
  if (!isObject(value)) return []
  const empty = membersOf(value).every((member) => member.name === "constructor" && member.value === item.value)
  return empty ? parentOf({ key, path }, value) : [{ key, path, value }]
}

// The object that `value` inherits from, keyed under `item`.
function parentOf(item: { key: string; path: string }, value: object): Item[] {
  const parent = Object.getPrototypeOf(value) as unknown
  return isObject(parent)
    ? [{ key: `${item.key}.[[Prototype]]`, path: `${item.path}.[[Prototype]]`, value: parent, inherited: true }]
    : []
}

// What each value that a member classifies as more than inert is: an owner the check follows, a loader or an owned
// loader that it denies, code from a string, a program, or a module of bannedModules, which it fails wherever it is
// named. A member that holds such a value under another name or kind reaches it without the check knowing.
const classified = new Map<unknown, string>()
for (const module of banned) {
  classified.set(module.value, `banned ${module.name}`)
  for (const member of membersOf(module.value))
    if (isObject(member.value)) classified.set(member.value, `banned ${module.name}`)
}
// The constructors that compile a function from a string: `Function`, and the ones that async and generator functions
// inherit, which only their prototypes name.
for (const made of [function () {}, async function () {}, function* () {}, async function* () {}])
  classified.set(made.constructor, `string ${made.constructor.name}`)
for (const item of [...followed, ...walked]) {
  for (const member of membersOf(item.value)) {
    const kind = kindOf(item.key, member.name)
    if (kind === undefined || !isObject(member.value) || classified.has(member.value)) continue
    classified.set(member.value, typeof kind === "object" ? kind.owner : `${kind} ${item.key}.${member.name}`)
  }
}
for (const item of followed) classified.set(item.value, item.key)

// The runtime's `require`, which the walk does not go into because it is a loader: each member of what `createRequire`
// returns, of the free `require` and of `import.meta.require`, and of their prototypes before Function.prototype, with
// what the table classifies its value as (a getter is read from the function), once for each name and kind.
const requires = [createRequire(import.meta.url), require, import.meta.require] as unknown as Record<
  PropertyKey,
  unknown
>[]
const requireMembers = [
  ...new Map(
    requires.flatMap((loader) =>
      chainOf(loader).flatMap((value) =>
        // oxlint-disable-next-line no-restricted-globals -- The walk lists the members named by symbols, which only reflection gives.
        Reflect.ownKeys(value).map((key) => {
          const name = typeof key === "symbol" ? `[${key.description ?? ""}]` : key
          const kind = classified.get(read(() => loader[key], loader)) ?? null
          return [`${name} ${kind}`, { name, kind }] as const
        }),
      ),
    ),
  ).values(),
]

// `value` and the objects it inherits from, before Function.prototype.
function chainOf(value: object | null): object[] {
  return value === null || value === Function.prototype ? [] : [value, ...chainOf(Object.getPrototypeOf(value))]
}

console.log(
  JSON.stringify({
    builtins: builtinModules,
    require: requireMembers,
    objects: [
      ...followed.map((item) => ({ item, walked: false })),
      ...walked.map((item) => ({ item, walked: true })),
    ].map((entry) => {
      const members = membersOf(entry.item.value).filter(
        (member) => member.accessor || isObject(member.value) || (!entry.walked && !member.symbol),
      )
      return {
        key: entry.item.key,
        path: entry.item.path,
        walked: entry.walked,
        members: members.map((member) => member.name),
        hidden: members.flatMap((member) => {
          const kind = kindOf(entry.item.key, member.name) ? undefined : classified.get(member.value)
          return kind && member.value !== entry.item.value ? [`${member.name} (${kind})`] : []
        }),
      }
    }),
  }),
)
