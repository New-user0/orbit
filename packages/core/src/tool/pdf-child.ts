export * as PdfChild from "./pdf-child.js"

import { ProgramLookup } from "@orbit/util/program-lookup"
import { Effect, Option, Schema, Stream } from "effect"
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
        const count = Stream.make({ total: loaded.pages })
        if (range === undefined || range.first > loaded.pages) return count
        const last = Math.min(range.last ?? loaded.pages, loaded.pages)
        return count.pipe(
          Stream.concat(
            Stream.fromEffect(
              cut(loaded, range.first, last).pipe(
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

export const load = Effect.fnUntraced(function* (bytes: Uint8Array, resource: string) {
  // The library is heavy and rarely needed, so it loads on first use. A failed import is a build defect, reported as an error.
  const { PDFDocument, PDFName, PDFPageTree, PDFPageLeaf, PDFDict } = yield* Effect.tryPromise({
    try: () => import("pdf-lib"),
    catch: () => new Pdf.Error({ resource, reason: "unavailable" }),
  })
  const document = yield* Effect.tryPromise({
    // Encryption detection stays on: the library cannot decrypt, and copying encrypted streams yields a broken file.
    // An invalid object anywhere in the file, even an unreferenced one, makes the file unreadable: a PDF the library
    // only half understands is refused instead of passed to a provider that may reject it for the whole session.
    try: () => PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true }),
    // The library's error classes compile to a prototype chain that `instanceof` cannot see, so its fixed wording
    // identifies encryption. Only the reason is kept; its text never reaches the model.
    catch: (cause) =>
      new Pdf.Error({
        resource,
        reason: cause instanceof globalThis.Error && cause.message.includes("is encrypted") ? "encrypted" : "corrupt",
      }),
  })
  // The walk is a guard only; the count comes from the library so that it counts what the library can cut. It runs before the library's recursive one can: that one visits a node once per time it is
  // listed, so a few KB of nodes that each list the same child twice make it visit 2^depth leaves and block the server.
  const pages = yield* Effect.try({
    try: () => {
      const visited = new Set<unknown>()
      const leaves: unknown[] = []
      const parentOf = (node: unknown) =>
        node instanceof PDFDict ? document.context.lookup(node.get(PDFName.of("Parent")) as never) : undefined
      const pending: unknown[] = [document.catalog.get(PDFName.of("Pages"))]
      while (pending.length > 0) {
        const entry = pending.pop()
        if (visited.has(entry)) throw new globalThis.Error("page tree node reached twice")
        visited.add(entry)
        const node = document.context.lookup(entry as never)
        if (node instanceof PDFPageTree) pending.push(...node.Kids().asArray())
        else if (!(node instanceof PDFDict)) throw new globalThis.Error("page tree entry is not a dictionary")
        // The library counts no page under a node it does not know as a page tree, and a viewer counts them all.
        else if (node.has(PDFName.of("Kids"))) throw new globalThis.Error("page tree node without its type")
        else if (node instanceof PDFPageLeaf) leaves.push(node)
      }
      // The library follows a page's /Parent chain when it copies the page: it never ends on a chain that loops, and it
      // fails on one that leaves the tree, so it would count a page it cannot cut. Each page's chain must therefore be
      // page-tree nodes up to the root, without coming back to itself. Each node is followed once: a node known to
      // reach the root ends every later chain that meets it.
      const reaches = new Set<unknown>([document.context.lookup(document.catalog.get(PDFName.of("Pages")))])
      leaves.forEach((leaf) => {
        const chain = new Set<unknown>()
        for (let node = parentOf(leaf); !reaches.has(node); node = parentOf(node)) {
          if (!(node instanceof PDFPageTree)) throw new globalThis.Error("page parent chain leaves the tree")
          if (chain.has(node)) throw new globalThis.Error("page parent chain loops")
          chain.add(node)
        }
        chain.forEach((node) => reaches.add(node))
      })
      return document.getPageCount()
    },
    catch: () => new Pdf.Error({ resource, reason: "corrupt" }),
  })
  return { PDFDocument, document, pages }
})

/** Copies pages `first` to `last` (1-based, inclusive, already within the document) into a new PDF. */
const cut = (loaded: Effect.Success<ReturnType<typeof load>>, first: number, last: number) =>
  Effect.tryPromise({
    try: async () => {
      // No producer or date stamp: the library's name would reach the model and the bytes would differ per run.
      const target = await loaded.PDFDocument.create({ updateMetadata: false })
      const pages = await target.copyPages(
        loaded.document,
        Array.from({ length: last - first + 1 }, (_, index) => first - 1 + index),
      )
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
