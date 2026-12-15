import { deflateSync } from "node:zlib"
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPageLeaf, PDFPageTree, PDFStream, type PDFObject } from "pdf-lib"

/** Page `n` (1-based) is `100 + n` points wide, so a test can tell which source page landed where. */
export const pageWidth = (page: number) => 100 + page

/**
 * A PDF of `pages` pages. `padding` adds an unreferenced stream of that many bytes, which makes the file large
 * without making any page larger: a copy of some pages leaves it behind.
 */
export const makePdf = async (pages: number, padding = 0) => {
  const document = await PDFDocument.create({ updateMetadata: false })
  Array.from({ length: pages }, (_, index) => document.addPage([pageWidth(index + 1), 200]))
  if (padding > 0) document.context.register(document.context.stream(new Uint8Array(padding)))
  return new Uint8Array(await document.save())
}

/** Page widths of a PDF, in order. */
export const widths = async (bytes: Uint8Array) =>
  (await PDFDocument.load(bytes, { updateMetadata: false })).getPages().map((page) => page.getWidth())

/**
 * How many page leaves and page-tree nodes a PDF holds anywhere: every object of the file, and every dictionary
 * written in place inside one, a stream's dictionary included, whether or not the page tree lists it.
 */
export const pageNodes = async (bytes: Uint8Array) => {
  const document = await PDFDocument.load(bytes, { updateMetadata: false })
  const found = { leaves: 0, trees: 0 }
  const pending: PDFObject[] = document.context.enumerateIndirectObjects().map(([, object]) => object)
  for (let object = pending.pop(); object !== undefined; object = pending.pop()) {
    if (object instanceof PDFPageLeaf) found.leaves++
    if (object instanceof PDFPageTree) found.trees++
    if (object instanceof PDFDict) pending.push(...object.values())
    if (object instanceof PDFArray) pending.push(...object.asArray())
    if (object instanceof PDFStream) pending.push(...object.dict.values())
  }
  return found
}

/** A hand-written PDF from object bodies, numbered from 1 in order; object 1 must be the catalog. */
export const rawPdf = (objects: string[], trailer = "") => {
  let text = "%PDF-1.4\n"
  const offsets = objects.map((object, index) => {
    const offset = text.length
    text += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = text.length
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  text += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  text += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(text)
}

/** A well-formed one-page PDF whose trailer names an encryption dictionary. */
export const encryptedPdf = () =>
  rawPdf(
    [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
      "<< /Filter /Standard /V 1 /R 2 /O (aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa) /U (bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb) /P -4 >>",
    ],
    "/Encrypt 4 0 R /ID [<00112233445566778899aabbccddeeff> <00112233445566778899aabbccddeeff>]",
  )

/** A one-page PDF plus an object after the pages that is not a valid object and that nothing refers to. */
export const strayInvalidObjectPdf = () =>
  rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
    "<< /Unclosed [ ( >>",
  ])

/**
 * A page tree `depth` levels deep. With `shared`, every level lists the next level twice, so a walk that visits a node
 * once per listing reaches 2^depth leaves; without it each level lists the next level and one page of its own.
 */
export const pageTreePdf = (depth: number, shared: boolean) => {
  // Objects: 1 catalog, then one Pages node per level, then one page per level (the last one closes the chain).
  const node = (level: number) => 2 + level
  const leaf = (level: number) => 2 + depth + level
  return rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    ...Array.from({ length: depth }, (_, level) => {
      const last = level + 1 === depth
      const next = last ? `${leaf(level)} 0 R` : `${node(level + 1)} 0 R`
      const kids = shared ? [next, next] : last ? [next] : [next, `${leaf(level)} 0 R`]
      const parent = level === 0 ? "" : ` /Parent ${node(level - 1)} 0 R`
      return `<< /Type /Pages${parent} /Kids [${kids.join(" ")}] /Count ${kids.length} >>`
    }),
    ...Array.from(
      { length: depth },
      (_, level) => `<< /Type /Page /Parent ${node(level)} 0 R /MediaBox [0 0 ${101 + level} 200] >>`,
    ),
  ])
}

/**
 * A valid PDF whose page tree is a chain of `levels` /Pages nodes, the root first and each the only node its parent
 * lists, the last of which lists `leaves` pages written in place. No node sets a key that a page inherits.
 */
export const deepWidePdf = (levels: number, leaves: number) =>
  rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    ...Array.from({ length: levels }, (_, level) => {
      const parent = level === 0 ? "" : ` /Parent ${level + 1} 0 R`
      const kids = level + 1 === levels ? `<</Type/Page/Parent ${level + 2} 0 R>>`.repeat(leaves) : `${level + 3} 0 R`
      return `<< /Type /Pages${parent} /Kids [${kids}] >>`
    }),
  ])

/**
 * 20 pages that inherit from the root what `entries` writes there in place (for example `/CropBox (...)`). `objects`
 * follow the pages, numbered from 23.
 */
export const inheritingPdf = (entries: string, objects: string[] = []) =>
  rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${Array.from({ length: 20 }, (_, index) => `${index + 3} 0 R`).join(" ")}] /Count 20 ` +
      `${entries} >>`,
    ...Array.from({ length: 20 }, () => "<< /Type /Page /Parent 2 0 R >>"),
    ...objects,
  ])

/**
 * 20 pages that inherit every inheritable key from the root, written there in place: a /MediaBox and a /CropBox
 * 120 wide, /Rotate 90, and /Resources whose /Wide holds `arrays` one-element arrays.
 */
export const inheritedWidePdf = (arrays: number) =>
  inheritingPdf(
    `/MediaBox [0 0 120 100] /CropBox [0 0 120 100] /Rotate 90 /Resources << /Wide [${"[0]".repeat(arrays)}] >>`,
  )

/**
 * `length` characters of random text in `encoding`'s alphabet, which neither the cut's object streams nor any other
 * compression can shorten: the random block repeats only farther apart than Flate's 32 KiB window.
 */
export const noise = (length: number, encoding: "hex" | "base64url") => {
  const block = Buffer.from(crypto.getRandomValues(new Uint8Array(48 * 1024))).toString(encoding)
  return block.repeat(Math.ceil(length / block.length)).slice(0, length)
}

/**
 * A value of `length` random characters written in place, for each kind a PDF can hold that is not a number, a
 * reference, an array or a dictionary, a stream included.
 */
export const inPlaceValues = {
  string: (length: number) => `(${noise(length, "base64url")})`,
  "hex string": (length: number) => `<${noise(length, "hex")}>`,
  name: (length: number) => `/${noise(length, "base64url")}`,
  stream: (length: number) => `<< /Length ${length} >>\nstream\n${noise(length, "base64url")}\nendstream`,
}

/**
 * A value written in place, `depth` levels of arrays or dictionaries deep: all arrays, all dictionaries, or both in
 * turn with an array outermost.
 */
export const nested = (kind: "array" | "dict" | "mixed", depth: number) => {
  const dicts = Array.from({ length: depth }, (_, level) => kind === "dict" || (kind === "mixed" && level % 2 === 1))
  return (
    dicts.map((dict) => (dict ? "<< /A " : "[")).join("") +
    "1" +
    dicts
      .toReversed()
      .map((dict) => (dict ? " >>" : "]"))
      .join("")
  )
}

/** A one-page PDF whose page content is a stream of `bytes` bytes. */
export const heavyPagePdf = async (bytes: number) => {
  const document = await PDFDocument.create({ updateMetadata: false })
  const page = document.addPage([100, 100])
  page.node.set(PDFName.of("Contents"), document.context.register(document.context.stream(new Uint8Array(bytes))))
  return new Uint8Array(await document.save())
}

/** `rawPdf` for object bodies that hold binary bytes: each body is written byte for byte. */
export const binaryPdf = (objects: Array<string | Uint8Array>) => {
  const latin1 = (text: string) => Buffer.from(text, "latin1")
  const head = latin1("%PDF-1.7\n")
  const bodies = objects.map((object, index) =>
    Buffer.concat([
      latin1(`${index + 1} 0 obj\n`),
      typeof object === "string" ? latin1(object) : object,
      latin1("\nendobj\n"),
    ]),
  )
  const offsets = bodies.map((_, index) => head.length + bodies.slice(0, index).reduce((sum, body) => sum + body.length, 0))
  const xref = head.length + bodies.reduce((sum, body) => sum + body.length, 0)
  const tail =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new Uint8Array(Buffer.concat([head, ...bodies, latin1(tail)]))
}

const onePage = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
]

/**
 * A one-page PDF of about a kilobyte plus an object stream behind `[/FlateDecode /FlateDecode]` that inflates to
 * `inflated` bytes. The library inflates object streams whole when it loads a file (the Known gap's doubled Flate).
 */
export const flateBombPdf = (inflated: number) => {
  const outer = deflateSync(deflateSync(Buffer.alloc(inflated), { level: 9 }), { level: 9 })
  return binaryPdf([
    ...onePage,
    Buffer.concat([
      Buffer.from(
        `<< /Type /ObjStm /N 0 /First 0 /Length ${outer.length} /Filter [/FlateDecode /FlateDecode] >>\nstream\n`,
        "latin1",
      ),
      outer,
      Buffer.from("\nendstream", "latin1"),
    ]),
  ])
}

/**
 * A one-page PDF plus an unreferenced array of `count` distinct references. The library interns every distinct
 * reference in a module-global pool that is never cleared, so a process that loads it keeps that memory until it exits.
 */
export const referencesPdf = (count: number) =>
  binaryPdf([...onePage, `[${Array.from({ length: count }, (_, index) => `${1_000_000 + index} 0 R`).join(" ")}]`])
