export * as PdfChild from "./pdf-child.js"

import { ProgramLookup } from "@orbit/util/program-lookup"
import { Effect, Option, Schema, Stream } from "effect"
import type { PDFArray, PDFDict, PDFName, PDFObject, PDFPageLeaf, PDFPageTree, PDFRef, PDFStream } from "pdf-lib"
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
        const total = loaded.pages.length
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
  // The count and the cut share these walks: what they accept is what a range can cut, and what they refuse is refused
  // whole. Both keep a stack of their own, so nothing a file nests costs call stack, and both stop at MAX_NESTING. A
  // frame on either stack is a value and the index of the next child to read, and each step reads one child: no walk
  // puts every child of a value on its stack before it looks at the first, so a wide array costs it one frame.
  const pages = yield* Effect.try({
    try: () => {
      const { PDFName, PDFPageTree, PDFPageLeaf, PDFDict, PDFArray, PDFStream, PDFRef } = library
      // First every object the file holds, a stream's dictionary included, down through the arrays and dictionaries
      // written in place in it. A page can name any object, and the cut copies what it names, so the depth of each
      // object counts, not only of those a page reaches. The library gives a dictionary's values only as one array, so
      // a dictionary's frame reads that array, and an array's frame reads the array itself.
      const values: {
        readonly child: (index: number) => PDFObject
        readonly size: number
        next: number
        depth: number
      }[] = []
      const open = (value: PDFObject, depth: number) => {
        const holder = value instanceof PDFStream ? value.dict : value
        if (!(holder instanceof PDFDict || holder instanceof PDFArray)) return
        if (depth > MAX_NESTING) throw new globalThis.Error("object nested too deep")
        if (holder instanceof PDFArray)
          return values.push({ child: (index) => holder.get(index), size: holder.size(), next: 0, depth })
        const children = holder.values()
        return values.push({ child: (index) => children[index], size: children.length, next: 0, depth })
      }
      document.context.enumerateIndirectObjects().forEach(([, object]) => {
        open(object, 1)
        for (let frame = values.at(-1); frame !== undefined; frame = values.at(-1)) {
          if (frame.next === frame.size) {
            values.pop()
            continue
          }
          open(frame.child(frame.next++), frame.depth + 1)
        }
      })
      // Then the page tree, down from the root through /Kids: the pages it finds are the pages counted, and the only
      // ones `cut` copies. Each node is entered once. A /Kids entry that names a node already reached, or that is no
      // dictionary (a number, a reference to an object the file does not hold), is passed over where it is read and
      // costs the walk nothing. The library's own walk visits a node once per time it is listed, so a few KB of nodes
      // that each list the same child twice would make it visit 2^depth leaves.
      const inheritable = PDFPageLeaf.InheritableEntries.map((key) => PDFName.of(key))
      // Kept by entry: the library gives each object one reference, so an entry names one node, and a reference already
      // reached is passed over before it is looked up.
      const visited = new Set<PDFObject>()
      const found: { entry: PDFObject; node: PDFPageLeaf; inherited: Inherited }[] = []
      const frames: { node: PDFPageTree; kids: PDFArray; next: number; depth: number; inherited: Inherited }[] = []
      const enter = (node: PDFPageTree, depth: number, above: Inherited) => {
        const inherited = new Map(above)
        inheritable.forEach((key) => {
          const value = node.get(key)
          if (value !== undefined) inherited.set(key, value)
        })
        frames.push({ node, kids: node.Kids(), next: 0, depth, inherited })
      }
      // Each node and page names as its /Parent the node that lists it, and the root names none.
      const rootEntry = document.catalog.get(PDFName.of("Pages"))
      const root = document.context.lookup(rootEntry)
      if (!(root instanceof PDFPageTree) || rootEntry === undefined)
        throw new globalThis.Error("root is not a page tree")
      if (root.has(PDFName.of("Parent"))) throw new globalThis.Error("root names a parent")
      visited.add(rootEntry)
      enter(root, 0, new Map())
      for (let frame = frames.at(-1); frame !== undefined; frame = frames.at(-1)) {
        if (frame.next === frame.kids.size()) {
          frames.pop()
          continue
        }
        const entry = frame.kids.get(frame.next++)
        if (visited.has(entry)) continue
        // Only a reference is looked up: the library's lookup builds an array on every call, which for each of
        // millions of numbers in /Kids came to more memory than the parse of the file.
        const node = entry instanceof PDFRef ? document.context.lookup(entry) : entry
        if (!(node instanceof PDFDict)) continue
        visited.add(entry)
        if (frame.depth + 1 > MAX_NESTING) throw new globalThis.Error("page tree too deep")
        // A chain that loops, passes through a plain dictionary or a node outside the tree, or is missing, is refused,
        // so the tree read here is also the one a reader that follows /Parent up from a page finds.
        const listed = document.context.lookup(node.get(PDFName.of("Parent"))) === frame.node
        if ((node instanceof PDFPageTree || node instanceof PDFPageLeaf) && !listed)
          throw new globalThis.Error("page tree parent is not the node that lists it")
        if (node instanceof PDFPageTree) {
          enter(node, frame.depth + 1, frame.inherited)
          continue
        }
        // The library counts no page under a node it does not know as a page tree, and a viewer counts them all.
        if (node.has(PDFName.of("Kids"))) throw new globalThis.Error("page tree node without its type")
        if (node instanceof PDFPageLeaf) found.push({ entry, node, inherited: frame.inherited })
      }
      return found
    },
    catch: () => new Pdf.Error({ resource, reason: "corrupt" }),
  })
  return { document, pages }
})

/** What a page takes from the page-tree nodes above it, the nearest first, as the walk carried it down. */
type Inherited = Map<PDFName, PDFObject>

/**
 * Copies pages `first` (1-based, already within the document) to `last` (inclusive; to the walk's last page when it is
 * left out or past the end) of the walk into a new PDF. A page is copied with what it inherits. Every object a copy
 * refers to is copied once, and every array and dictionary written in place is filled, later, one value at a time, by
 * the loop below rather than inside the copy that met it, so a long chain of references or deep nesting costs no call
 * stack. A reference to
 * one of the range's pages names its copy, and every other page or page-tree node the copy meets, named by a reference
 * or written in place (the page's own /Parent, a link, an annotation's page, a form's private entry), is written as
 * null: the cut holds the range's pages and nothing of any other. A reference to an object the file does not hold is
 * kept as it is: it reads as null.
 */
const cut = (loaded: Effect.Success<ReturnType<typeof load>>, first: number, last: number | undefined) =>
  Effect.tryPromise({
    try: async () => {
      // `load` imported the library already, so this import is the same module, at no cost.
      const { PDFDocument, PDFPage, PDFRef, PDFDict, PDFPageLeaf, PDFPageTree, PDFArray, PDFStream, PDFNull } =
        await import("pdf-lib")
      // No producer or date stamp: the library's name would reach the model and the bytes would differ per run.
      const target = await PDFDocument.create({ updateMetadata: false })
      const copies = new Map<PDFRef, PDFRef>()
      // The work left: a source object to copy into its reference in the cut, or a copied array or dictionary whose
      // values from `next` on are still the source's, filled one value at a time.
      const pending: (PDFRef | { readonly fill: (index: number) => void; readonly size: number; next: number })[] = []
      const fill = (value: PDFDict | PDFArray) => {
        if (value instanceof PDFArray)
          return pending.push({
            fill: (index) => value.set(index, copy(value.get(index))),
            size: value.size(),
            next: 0,
          })
        const entries = value.entries()
        return pending.push({
          fill: (index) => value.set(entries[index][0], copy(entries[index][1])),
          size: entries.length,
          next: 0,
        })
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
          pending.push(value)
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
      const pages = loaded.pages
        .slice(first - 1, last)
        .map((page) => {
          const ref = target.context.nextRef()
          if (page.entry instanceof PDFRef) copies.set(page.entry, ref)
          return { page, ref }
        })
        .map(({ page, ref }) => {
          // The page itself, which `copy` would write as null; its /Parent becomes null, and `addPage` names the cut's.
          const node = page.node.clone(target.context)
          page.inherited.forEach((value, key) => {
            if (!node.has(key)) node.set(key, value)
          })
          fill(node)
          target.context.assign(ref, node)
          return PDFPage.of(node, ref, target)
        })
      for (let item = pending.at(-1); item !== undefined; item = pending.at(-1)) {
        if (item instanceof PDFRef) {
          pending.pop()
          const object = loaded.document.context.lookup(item)
          if (object !== undefined) target.context.assign(copies.get(item)!, copy(object))
          continue
        }
        if (item.next === item.size) {
          pending.pop()
          continue
        }
        item.fill(item.next++)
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
