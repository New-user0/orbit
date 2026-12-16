export * as PdfChild from "./pdf-child.js"

import { ProgramLookup } from "@orbit/util/program-lookup"
import { Effect, Option, Schema, Stream } from "effect"
import type { PDFArray, PDFDict, PDFName, PDFObject, PDFPageLeaf, PDFPageTree, PDFRef } from "pdf-lib"
import { Pdf } from "./pdf.js"

// The PDF child that Pdf.read starts once per read. It takes a header line ({ first?, last? }) and the PDF's bytes on
// stdin, writes one JSON line with the page count ({ total }) or a refusal ({ refused }) as soon as it knows, then for
// a range one line with the cut ({ cut }, base64), and exits. It is given bytes only, so it opens no file.
//
// A runtime starts this module as its entry; a compiled binary starts itself, and its entry calls `runIfChild` before
// anything else. Either way ORBIT_PDF_CHILD is set, and only then does the module answer.

/** In a process started as the PDF child, answers the one request on stdin and exits; anywhere else does nothing. */
export const runIfChild = () => (started ??= process.env.ORBIT_PDF_CHILD === undefined ? Promise.resolve() : serve())
let started: Promise<void> | undefined

/** The answer lines for one request, in the order they are written. The count and the cut come from one `load`. */
export const answer = (
  bytes: Uint8Array,
  range: { readonly first: number; readonly last?: number } | undefined,
  read: typeof load,
) =>
  Stream.unwrap(
    read(bytes, "the PDF").pipe(
      Effect.map((loaded) => {
        const total = loaded.pages.nodes.length
        const count = Stream.make({ total })
        if (range === undefined || range.first > total) return count
        return count.pipe(
          Stream.concat(
            Stream.fromEffect(
              cut(loaded, range.first, range.last).pipe(
                Effect.map((pdf) => ({ cut: Buffer.from(pdf).toString("base64") })),
                Effect.catchTag("Pdf.Error", (error) => Effect.succeed({ refused: error.reason })),
              ),
            ),
          ),
        )
      }),
      Effect.catchTag("Pdf.Error", (error) => Effect.succeed(Stream.make({ refused: error.reason }))),
    ),
  )

/**
 * The one nesting limit of every walk over a PDF's objects: the levels of the page tree below its root, and the arrays
 * and dictionaries written in place inside one object. A file with anything deeper is refused whole, by the count and
 * so for every range. Real files nest a few levels. Orbit's own walks keep a stack of their own, but the library's
 * parse and its save of a cut go down nested values on the call stack. The smallest stack measured is Bun's on Windows
 * (13 Dec, in the child): the parse fails past about 13,000 nested dictionaries, and the save of a cut past about
 * 13,000 dictionaries, 16,000 alternating arrays and dictionaries, and 20,000 arrays. This limit stays far below them.
 */
export const MAX_NESTING = 1_000

// No copy-free public access in lockfile-pinned pdf-lib 1.17.1. Losing this field breaks every valid PDF read.
function dictionary(holder: PDFDict): ReadonlyMap<PDFName, PDFObject> {
  return holder["dict"]
}

export const load = Effect.fnUntraced(function* (bytes: Uint8Array, resource: string) {
  // The library is heavy and rarely needed, so it loads on first use. A failed import is a build defect, reported as an error.
  const library = yield* Effect.tryPromise({
    try: () => import("pdf-lib"),
    catch: () => new Pdf.Error({ resource, reason: "unavailable" }),
  })
  const document = yield* Effect.tryPromise({
    // Encryption detection stays on: the library cannot decrypt, and copying encrypted streams yields a broken file.
    // An invalid object anywhere in the file, even an unreferenced one, makes the file unreadable: a PDF the library
    // only half understands is refused instead of passed to a provider that may reject it for the whole session.
    try: () =>
      library.PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true }),
    // The library's error classes compile to a prototype chain that `instanceof` cannot see, so its fixed wording
    // identifies encryption. Only the reason is kept; its text never reaches the model.
    catch: (cause) =>
      new Pdf.Error({
        resource,
        reason: cause instanceof globalThis.Error && cause.message.includes("is encrypted") ? "encrypted" : "corrupt",
      }),
  })
  const pages = yield* Effect.try({
    try: () => {
      const { PDFName, PDFPageTree, PDFPageLeaf, PDFDict, PDFArray, PDFStream, PDFRef } = library
      // Validate every indirect object, including stream dictionaries and objects no page names. Parallel stacks
      // reuse one slot per open level, so top counts the containers already open and no node needs a frame.
      // The current dictionary owns the tail of values. Popping it restores its parent's end index.
      const holders = new Array<PDFArray | PDFDict | undefined>(MAX_NESTING)
      const next = new Array<number>(MAX_NESTING + 1)
      const start = new Array<number>(MAX_NESTING)
      const values: PDFObject[] = []
      const append = (value: PDFObject) => values.push(value)
      let top = 0
      // All leaves seen here bound the output size, including detached ones. Never size arrays from /Count.
      let capacity = 0
      const open = (value: PDFObject) => {
        const holder = value instanceof PDFStream ? value.dict : value
        if (!(holder instanceof PDFDict || holder instanceof PDFArray)) return
        if (top === MAX_NESTING) throw new globalThis.Error("object nested too deep")
        if (holder instanceof PDFPageLeaf) capacity++
        holders[top] = holder
        start[top] = values.length
        next[top] = holder instanceof PDFArray ? 0 : values.length
        if (holder instanceof PDFDict) dictionary(holder).forEach(append)
        top++
      }
      document.context.enumerateIndirectObjects().forEach((pair) => {
        open(pair[1])
        while (top > 0) {
          const slot = top - 1
          const holder = holders[slot]!
          if (next[slot] === (holder instanceof PDFArray ? holder.size() : values.length)) {
            if (holder instanceof PDFDict) values.length = start[slot]
            holders[--top] = undefined
            continue
          }
          const index = next[slot]++
          open(holder instanceof PDFArray ? holder.get(index) : values[index])
        }
      })

      // Count and cut share this descent. The root occupies slot zero, so top is the next child's depth.
      // The document holds the entries alive. One visited set skips repeats before lookup, even across branches.
      const inheritable = PDFPageLeaf.InheritableEntries.map((key) => PDFName.of(key))
      const kidsKey = PDFName.of("Kids")
      const visited = new WeakSet<PDFObject>()
      const pageEntries = new Array<PDFObject>(capacity)
      const pageNodes = new Array<PDFPageLeaf>(capacity)
      const inherited = new Array<PDFObject | undefined>(capacity * inheritable.length)
      let count = 0
      const entries = new Array<PDFObject | undefined>(MAX_NESTING + 1)
      // The nearest value of each inherited key at every open level, carried down as each node opens, so a page reads
      // what it inherits from its own level's slots instead of searching the levels above it.
      const nearest = new Array<PDFObject | undefined>((MAX_NESTING + 1) * inheritable.length)
      const shared = new Array<boolean>(MAX_NESTING + 1)
      const kids = new Array<PDFArray | undefined>(MAX_NESTING + 1)
      // pdf-lib builds an argument array per lookup. Read direct kids in place and compare the interned /Parent
      // reference with the entry that opened the node, without resolving either again.
      const resolve = (entry: PDFObject | undefined) =>
        entry instanceof PDFRef ? document.context.lookup(entry) : entry
      const enter = (node: PDFPageTree, entry: PDFObject) => {
        const children = node.get(kidsKey)
        shared[top] = children instanceof PDFRef
        entries[top] = entry
        for (let index = 0; index < inheritable.length; index++)
          nearest[top * inheritable.length + index] =
            node.get(inheritable[index]) ?? (top === 0 ? undefined : nearest[(top - 1) * inheritable.length + index])
        kids[top] = children instanceof PDFArray ? children : node.Kids()
        next[top] = 0
        top++
      }
      const rootEntry = document.catalog.get(PDFName.of("Pages"))
      const root = resolve(rootEntry)
      if (!(root instanceof PDFPageTree) || rootEntry === undefined)
        throw new globalThis.Error("root is not a page tree")
      if (root.has(PDFName.Parent)) throw new globalThis.Error("root names a parent")
      visited.add(rootEntry)
      enter(root, rootEntry)
      while (top > 0) {
        const slot = top - 1
        const children = kids[slot]!
        if (next[slot] === children.size()) {
          top--
          entries[top] = undefined
          kids[top] = undefined
          continue
        }
        const entry = children.get(next[slot]++)
        // An in-place dictionary can recur only when two nodes reference the same /Kids array.
        const canRepeat = entry instanceof PDFRef || shared[slot]
        if (canRepeat && visited.has(entry)) continue
        const node = resolve(entry)
        if (!(node instanceof PDFDict)) continue
        if (canRepeat) visited.add(entry)
        if (top > MAX_NESTING) throw new globalThis.Error("page tree too deep")
        if ((node instanceof PDFPageTree || node instanceof PDFPageLeaf) && node.get(PDFName.Parent) !== entries[slot])
          throw new globalThis.Error("page tree parent is not the node that lists it")
        if (node instanceof PDFPageTree) {
          enter(node, entry)
          continue
        }
        if (node.has(kidsKey)) throw new globalThis.Error("page tree node without its type")
        if (!(node instanceof PDFPageLeaf)) continue
        pageEntries[count] = entry
        pageNodes[count] = node
        // Reserve every key's slot, even for a page with its own value.
        for (let index = 0; index < inheritable.length; index++)
          inherited[count * inheritable.length + index] = node.has(inheritable[index])
            ? undefined
            : nearest[slot * inheritable.length + index]
        count++
      }
      pageEntries.length = count
      pageNodes.length = count
      inherited.length = count * inheritable.length
      return { entries: pageEntries, nodes: pageNodes, inherited }
    },
    catch: () => new Pdf.Error({ resource, reason: "corrupt" }),
  })
  return { document, pages }
})

/**
 * Copy the counted pages in the requested range with their inherited attributes. Give each selected page its
 * reference before filling any copy. Other pages and page-tree nodes become null even in annotations or streams.
 * A missing object keeps a dangling reference, which reads as null.
 */
const cut = (loaded: Effect.Success<ReturnType<typeof load>>, first: number, last: number | undefined) =>
  Effect.tryPromise({
    try: async () => {
      // `load` imported the library already, so this import is the same module, at no cost.
      const {
        PDFDocument,
        PDFPage,
        PDFName,
        PDFRef,
        PDFDict,
        PDFPageLeaf,
        PDFPageTree,
        PDFArray,
        PDFStream,
        PDFNull,
        PDFNumber,
      } = await import("pdf-lib")
      // No producer or date stamp: the library's name would reach the model and the bytes would differ per run.
      const target = await PDFDocument.create({ updateMetadata: false })
      const copies = new Map<PDFRef, PDFRef>()
      // The parallel stacks grow past the nesting limit for chains of indirect references. A reference needs only
      // its slot. Dictionary copies share a stack of keys, just as the nesting check shares a stack of values.
      const pending = new Array<PDFRef | PDFArray | PDFDict | undefined>(MAX_NESTING)
      const keys: PDFName[] = []
      const append = (_value: PDFObject, key: PDFName) => keys.push(key)
      const next = new Array<number>(MAX_NESTING)
      const start = new Array<number>(MAX_NESTING)
      let top = 0
      const fill = (value: PDFDict | PDFArray) => {
        pending[top] = value
        start[top] = keys.length
        next[top] = value instanceof PDFArray ? 0 : keys.length
        if (value instanceof PDFDict) dictionary(value).forEach(append)
        top++
      }
      const isPage = (value: PDFObject | undefined) => value instanceof PDFPageLeaf || value instanceof PDFPageTree
      // The value the cut holds in place of `value`. An array or dictionary is copied one level here and its values
      // later, as a reference's object is, so neither nesting nor a chain of references costs any call stack.
      const copy = (value: PDFObject): PDFObject => {
        if (value instanceof PDFRef) {
          const known = copies.get(value)
          if (known !== undefined) return known
          if (isPage(loaded.document.context.lookup(value))) return PDFNull
          const ref = target.context.nextRef()
          copies.set(value, ref)
          pending[top++] = value
          return ref
        }
        if (isPage(value)) return PDFNull
        if (value instanceof PDFStream) {
          const stream = value.clone(target.context)
          fill(stream.dict)
          return stream
        }
        if (value instanceof PDFDict || value instanceof PDFArray) {
          const shallow = value.clone(target.context)
          fill(shallow)
          return shallow
        }
        return value.clone()
      }
      // The pages' own references are given out first, so an object that names one of them names its copy.
      const from = first - 1
      const refs = loaded.pages.entries.slice(from, last).map((entry) => {
        const ref = target.context.nextRef()
        if (entry instanceof PDFRef) copies.set(entry, ref)
        return ref
      })
      const inheritable = PDFPageLeaf.InheritableEntries.map((key) => PDFName.of(key))
      // Every page below a node inherits the same source value, of any type. Each is copied once for the whole cut,
      // and every page gets what that one copy gave: a reference is copied once anyway, and a number, whose text is a
      // few hundred bytes at most, stays in place, as /Rotate usually is. Anything else is registered once and each
      // page names it by reference, which a PDF reads as the value itself, so no value grows with the range's pages.
      const placed = new Map<PDFObject, PDFObject>()
      const inherit = (value: PDFObject) => {
        const known =
          placed.get(value) ??
          (value instanceof PDFRef || value instanceof PDFNumber ? copy(value) : target.context.register(copy(value)))
        placed.set(value, known)
        return known
      }
      const pages = refs.map((ref, offset) => {
        const page = from + offset
        const node = loaded.pages.nodes[page].clone(target.context)
        // A page that holds an inherited key as explicit null still lists it. Drop each such key before the fill takes
        // the node's keys, and set it after, so the fill never reads the target's value as a source reference.
        inheritable.forEach((key, index) => {
          if (loaded.pages.inherited[page * inheritable.length + index] !== undefined) node.delete(key)
        })
        fill(node)
        inheritable.forEach((key, index) => {
          const value = loaded.pages.inherited[page * inheritable.length + index]
          if (value !== undefined) node.set(key, inherit(value))
        })
        target.context.assign(ref, node)
        return PDFPage.of(node, ref, target)
      })
      while (top > 0) {
        const slot = top - 1
        const item = pending[slot]!
        if (item instanceof PDFRef) {
          pending[--top] = undefined
          const object = loaded.document.context.lookup(item)
          if (object !== undefined) target.context.assign(copies.get(item)!, copy(object))
          continue
        }
        if (next[slot] === (item instanceof PDFArray ? item.size() : keys.length)) {
          if (item instanceof PDFDict) keys.length = start[slot]
          pending[--top] = undefined
          continue
        }
        const index = next[slot]++
        if (item instanceof PDFArray) {
          item.set(index, copy(item.get(index)))
          continue
        }
        const key = keys[index]
        // Preserve explicit PDF nulls, which get otherwise reports as absent.
        item.set(key, copy(item.get(key, true)!))
      }
      pages.forEach((page) => target.addPage(page))
      return await target.save()
    },
    catch: () => new Pdf.Error({ resource: "the PDF", reason: "corrupt" }),
  })

const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(Pdf.Header))

async function serve() {
  // First: this process starts in the temporary folder, and on Windows a program it started by name would be looked for
  // there before PATH. It starts none, but every Orbit process entry installs this before anything else.
  ProgramLookup.install()
  const input = Buffer.concat(await Array.fromAsync(process.stdin as AsyncIterable<Uint8Array>))
  const end = input.indexOf(10)
  const header = end < 0 ? Option.none() : decodeHeader(input.subarray(0, end).toString("utf8"))
  // A request without its header line is not one the reader wrote; ending without an answer reports it as stopped.
  if (Option.isNone(header)) return process.exit(1)
  const range = header.value.first === undefined ? undefined : { first: header.value.first, last: header.value.last }
  await Effect.runPromise(
    Stream.runForEach(answer(new Uint8Array(input.subarray(end + 1)), range, load), (line) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) =>
            process.stdout.write(`${JSON.stringify(line)}\n`, (error) => (error ? reject(error) : resolve())),
          ),
      ),
    ),
  )
  process.exit(0)
}

// Started by a runtime as its entry, the module answers on its own. The compiled binary's entry calls it as well, and
// both calls share the one answer.
void runIfChild()
