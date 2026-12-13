import { Effect, Stream } from "effect"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { nested, pageNodes, rawPdf, widths } from "../lib/pdf"

// A child process for the generated page-tree row: it builds `cases` page trees from `seed`, each with up to four pages
// and some of the malformations below, and gives each to the PDF child's own answer, whole and for every page range.
// It prints one line of JSON: how many trees were counted and refused, per malformation, the longest one answer took,
// and every case where the count and the cut disagree. A tree is counted with the pages it was built with, or refused;
// a counted tree is cut, for every range, into exactly the pages of that range, in order (each page has a width of its own), and the cut holds
// no other page or page-tree node anywhere, whatever a page names; a refused tree is refused for a range too. A tree
// that holds a value nested in place deeper than the limit is refused; one whose only malformation is a value nested
// at most that deep is counted.
ProgramLookup.install()
const [seedText, casesText] = process.argv.slice(2)
const random = mulberry32(Number(seedText))
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]
const chance = (probability: number) => random() < probability
// The nested values draw from a stream of their own, so that the trees the seed makes are the ones it made before
// they were added, with a nested value added to some.
const nestingRandom = mulberry32(Number(seedText) ^ 0x5bd1e995)
const pickNesting = <T>(items: readonly T[]) => items[Math.floor(nestingRandom() * items.length)]

/** What can be wrong with a tree. The first group breaks the tree itself; the second adds objects beside it. */
const malformations = [
  "page-parent",
  "node-parent",
  "root-parent",
  "kids-loop",
  "listed-twice",
  "untyped-node",
  "dangling-kid",
  "annotation-to-detached-page",
  "referenced-chain",
  "unreferenced-chain",
  "reference-to-page",
  "referenced-plain-chain",
  "in-place-nesting",
] as const
type Malformation = (typeof malformations)[number]

interface TreeNode {
  readonly number: number
  readonly kind: "pages" | "page" | "untyped"
  readonly kids: TreeNode[]
  readonly parent?: TreeNode
  width?: number
  inherits?: boolean
  /** The /Parent entry as written, when a malformation replaced the right one. Empty: no /Parent at all. */
  parentEntry?: string
  /** Kids listed beside the tree's own, and entries added to the dictionary, by a malformation. */
  readonly extraKids: number[]
  extra: string
  untyped?: boolean
}

const report = {
  cases: 0,
  counted: 0,
  refused: 0,
  ranges: 0,
  slowestMs: 0,
  kinds: Object.fromEntries(malformations.map((kind) => [kind, { counted: 0, refused: 0 }])),
  /** For the trees with a nested value, by its depth: how many were counted and refused. */
  nesting: {} as Record<number, { counted: number; refused: number }>,
  mismatches: [] as unknown[],
}

for (let index = 0; index < Number(casesText); index++) {
  const built = build()
  const whole = await answer(built.bytes)
  report.cases++
  const counted = "total" in whole[0]
  built.kinds.forEach((kind) => report.kinds[kind][counted ? "counted" : "refused"]++)
  if (built.nesting > 0) {
    report.nesting[built.nesting] ??= { counted: 0, refused: 0 }
    report.nesting[built.nesting][counted ? "counted" : "refused"]++
    const alone = built.kinds.length === 1
    if (counted ? built.nesting > PdfChild.MAX_NESTING : alone && built.nesting <= PdfChild.MAX_NESTING)
      mismatch(index, built, { nesting: built.nesting, whole })
  }
  if (!counted) {
    report.refused++
    // A refused tree is refused whatever range is asked.
    for (const range of [{ first: 1, last: 1 }, { first: 1 }]) {
      const lines = await answer(built.bytes, range)
      if (JSON.stringify(lines) !== JSON.stringify(whole)) mismatch(index, built, { range, whole, lines })
    }
  }
  if (counted) {
    report.counted++
    const total = whole[0].total as number
    if (whole.length !== 1 || total !== built.widths.length) mismatch(index, built, { whole })
    for (let first = 1; first <= total; first++) {
      for (let last = first; last <= total; last++) {
        report.ranges++
        const lines = await answer(built.bytes, { first, last })
        const cut = lines[1]?.cut
        const bytes = typeof cut === "string" ? new Uint8Array(Buffer.from(cut, "base64")) : undefined
        const pages = bytes && (await widths(bytes))
        const nodes = bytes && (await pageNodes(bytes))
        const expected = built.widths.slice(first - 1, last)
        if (
          lines.length !== 2 ||
          lines[0].total !== total ||
          JSON.stringify(pages) !== JSON.stringify(expected) ||
          JSON.stringify(nodes) !== JSON.stringify({ leaves: expected.length, trees: 1 })
        )
          mismatch(index, built, { first, last, lines: lines.map((line) => Object.keys(line)), pages, expected, nodes })
      }
    }
    // Past the last page the child counts and cuts nothing.
    const past = await answer(built.bytes, { first: total + 1 })
    if (JSON.stringify(past) !== JSON.stringify([{ total }])) mismatch(index, built, { past })
  }
}
console.log(JSON.stringify(report))

/** One read's answer. Its time is the one a read's deadline bounds, so the slowest is kept. */
async function answer(bytes: Uint8Array, range?: { first: number; last?: number }) {
  const started = performance.now()
  const lines = (await Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, range, PdfChild.load)))) as Record<
    string,
    unknown
  >[]
  report.slowestMs = Math.max(report.slowestMs, performance.now() - started)
  return lines
}

function mismatch(index: number, built: ReturnType<typeof build>, detail: unknown) {
  if (report.mismatches.length < 10) report.mismatches.push({ index, kinds: built.kinds, detail })
}

/** One tree: its bytes, the widths of the pages it was built with, in order, and what is wrong with it. */
function build() {
  const objects: string[] = []
  const add = (body: string) => objects.push(body)
  const reserve = () => add("")
  add("<< /Type /Catalog /Pages 2 0 R >>")
  const nodes: TreeNode[] = []
  const make = (kind: TreeNode["kind"], parent?: TreeNode) => {
    const node: TreeNode = { number: reserve(), kind, kids: [], parent, extraKids: [], extra: "" }
    nodes.push(node)
    parent?.kids.push(node)
    return node
  }
  const root = make("pages")
  let pages = 0
  const grow = (node: TreeNode, depth: number) => {
    const count = Math.floor(random() * 4)
    for (let kid = 0; kid < count && pages < 4; kid++) {
      const kind = depth < 4 && chance(0.3) ? "pages" : chance(0.1) ? "untyped" : "page"
      const child = make(kind, node)
      if (kind === "page") pages++
      if (kind === "pages") grow(child, depth + 1)
    }
  }
  grow(root, 0)
  let width = 101
  const order = (node: TreeNode): TreeNode[] =>
    node.kind === "pages" ? node.kids.flatMap(order) : node.kind === "page" ? [node] : []
  order(root).forEach((page) => {
    // Some pages take their size from the node above them, which a cut page must keep.
    if (page.parent && chance(0.3)) {
      page.inherits = true
      page.parent.width ??= width++
      return
    }
    page.width = width++
  })
  const expected = order(root).map((page) => (page.inherits ? page.parent!.width! : page.width!))

  // A chain of `length` page-tree nodes outside the tree, each the /Parent of the one before; the last names `end`.
  const chain = (length: number, end: string) => {
    const first = objects.length + 1
    Array.from({ length }, (_, step) =>
      add(`<< /Type /Pages /Kids [] /Count 0 /Parent ${step + 1 === length ? end : `${first + step + 1} 0 R`} >>`),
    )
    return `${first} 0 R`
  }
  const chainLength = () => (chance(0.02) ? pick([5_000, 20_000]) : pick([1, 2, 10, 300]))
  const wrongParent = (node: TreeNode) =>
    pick([
      () => `${node.number} 0 R`,
      () => `${add("<< /Foo 1 >>")} 0 R`,
      () => `${objects.length + 50} 0 R`,
      () => "",
      () => `${add(`<< /Type /Pages /Kids [] /Count 0 /Parent ${root.number} 0 R >>`)} 0 R`,
      () => `${add("<< /Type /Pages /Kids [] /Count 0 >>")} 0 R`,
      () => chain(chainLength(), node.parent ? `${node.parent.number} 0 R` : `${root.number} 0 R`),
      () => `${pick(nodes).number} 0 R`,
    ])()

  const inner = nodes.filter((node) => node.kind === "pages" && node !== root)
  const leaves = nodes.filter((node) => node.kind === "page")
  // A malformation with nothing to apply to, such as a page's in a tree without pages, is left out.
  const applies = (kind: Malformation) =>
    (leaves.length > 0 ||
      !["page-parent", "annotation-to-detached-page", "referenced-chain", "reference-to-page", "referenced-plain-chain"].includes(
        kind,
      )) &&
    (inner.length > 0 || kind !== "node-parent") &&
    (nodes.length > 1 || kind !== "listed-twice")
  const kinds = malformations.filter((kind) => kind !== "in-place-nesting" && chance(0.12) && applies(kind))
  if (nestingRandom() < 0.12) kinds.push("in-place-nesting")
  // The depth of the deepest value nested in place, counted from the object that holds it; 0 when there is none.
  let nesting = 0
  kinds.forEach((kind) => {
    if (kind === "page-parent") {
      const page = pick(leaves)
      page.parentEntry = wrongParent(page)
    }
    if (kind === "node-parent") {
      const node = pick(inner)
      node.parentEntry = wrongParent(node)
    }
    if (kind === "root-parent") root.parentEntry = wrongParent(root) || `${root.number} 0 R`
    if (kind === "kids-loop") {
      const node = pick([root, ...inner])
      node.extraKids.push(pick([root, node]).number)
    }
    if (kind === "listed-twice") pick([root, ...inner]).extraKids.push(pick(nodes.slice(1)).number)
    if (kind === "untyped-node") pick([root, ...inner]).untyped = true
    if (kind === "dangling-kid") pick([root, ...inner]).extraKids.push(1_000_000)
    if (kind === "annotation-to-detached-page") {
      // A page outside the tree whose own /Parent loops, named by an annotation of a page in it.
      const detached = reserve()
      objects[detached - 1] = `<< /Type /Page /Parent ${pick([`${detached} 0 R`, chain(chainLength(), `${detached} 0 R`)])} /MediaBox [0 0 1 1] >>`
      const annotation = add(`<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /P ${detached} 0 R >>`)
      pick(leaves).extra += ` /Annots [${annotation} 0 R]`
    }
    if (kind === "referenced-chain")
      pick(leaves).extra += ` /PieceInfo << /Orbit << /Private ${chain(chainLength(), `${root.number} 0 R`)} >> >>`
    if (kind === "unreferenced-chain") chain(chainLength(), `${root.number} 0 R`)
    if (kind === "reference-to-page") {
      // A page of the tree names a page object, through one of the places a page can name one. A page of the range
      // must name its copy in the cut, and any other page or node must be left out.
      const target = pick([
        () => `${pick(nodes).number} 0 R`,
        () => `${add("<< /Type /Page /MediaBox [0 0 1 1] >>")} 0 R`,
        () => `${add(`<< /Type /Pages /Kids [${pick(leaves).number} 0 R] /Count 1 >>`)} 0 R`,
        () => "<< /Type /Page /MediaBox [0 0 1 1] >>",
      ])()
      pick(leaves).extra += pick([
        () => ` /OrbitRef << /P ${target} >>`,
        () => ` /Annots [${add(`<< /Type /Annot /Subtype /Text /Rect [0 0 1 1] /P ${target} >>`)} 0 R]`,
        () => ` /Annots [${add(`<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /Dest [${target} /Fit] >>`)} 0 R]`,
        () => ` /AA << /O << /S /GoTo /D [${target} /Fit] >> >>`,
        () =>
          ` /Resources << /XObject << /Fm ${add(`<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Length 3 /Orbit ${target} >>\nstream\nq Q\nendstream`)} 0 R >> >>`,
        () => ` /OrbitRef ${add(`<< /Next ${target} >>`)} 0 R`,
        () => ` /OrbitRef << /X ${add(`<< /Kids [${target}] >>`)} 0 R >>`,
      ])()
    }
    if (kind === "referenced-plain-chain") {
      // A chain of plain dictionaries, each naming the next: the cut copies all of it, in its loop, not on the stack.
      const length = chainLength()
      const first = objects.length + 1
      Array.from({ length }, (_, step) => add(step + 1 === length ? "<< /End true >>" : `<< /Next ${first + step + 1} 0 R >>`))
      pick(leaves).extra += ` /OrbitChain ${first} 0 R`
    }
    if (kind === "in-place-nesting") {
      // A value of arrays, dictionaries or both nested in place, from a few levels to past the limit, in a page, in a
      // page-tree node, in an object a page names, or in an object nothing names.
      nesting = pickNesting([2, 10, PdfChild.MAX_NESTING, PdfChild.MAX_NESTING + 1, 12_000])
      const value = nested(pickNesting(["array", "dict", "mixed"] as const), nesting - 1)
      const holder = pickNesting(leaves.length > 0 ? leaves : [root])
      pickNesting([
        () => (holder.extra += ` /OrbitDeep ${value}`),
        () => (pickNesting([root, ...inner]).extra += ` /OrbitDeep ${value}`),
        () => (holder.extra += ` /OrbitDeep ${add(`<< /Deep ${value} >>`)} 0 R`),
        () => add(`<< /Deep ${value} >>`),
      ])()
    }
  })

  nodes.forEach((node) => {
    const parent = node.parentEntry ?? (node.parent ? `${node.parent.number} 0 R` : "")
    const parentText = parent === "" ? "" : ` /Parent ${parent}`
    const size = node.width === undefined ? "" : ` /MediaBox [0 0 ${node.width} 200]`
    if (node.kind === "pages") {
      const kids = [...node.kids.map((kid) => kid.number), ...node.extraKids].map((kid) => `${kid} 0 R`)
      const type = node.untyped ? "" : "/Type /Pages "
      objects[node.number - 1] = `<< ${type}${parentText} /Kids [${kids.join(" ")}] /Count ${kids.length}${size}${node.extra} >>`
      return
    }
    if (node.kind === "page") {
      objects[node.number - 1] = `<< /Type /Page${parentText}${size}${node.extra} >>`
      return
    }
    objects[node.number - 1] = `<< /Foo 1${parentText} >>`
  })
  return { bytes: rawPdf(objects), widths: expected, kinds, nesting }
}

function mulberry32(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
