import { readFileSync } from "node:fs"
import { Effect, Stream } from "effect"
import { PDFDocument } from "pdf-lib"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { deepWidePdf, inPlaceValues, inheritedWidePdf, inheritingPdf, rawPdf } from "../lib/pdf"

// Measure one parse, load (parse and count) or cut (load and extract pages 1-20, the most one read asks for) per
// process. The next arguments select the shape and count. /Wide holds numbers ("array") or one-element arrays
// ("arrays"). The root's /Kids repeats one page ("repeats") or lists it followed by numbers ("numbers"), empty /Pages
// nodes ("nodes") or in-place /Page leaves ("pages"). The "deep" file is a chain of 999 /Pages nodes whose last lists
// that many in-place leaves. In the "inherit" file 20 pages inherit the root's in-place keys, and the /Wide of its
// /Resources holds one-element arrays. In the "inherited <kind>" files they inherit the root's /CropBox, a string, hex
// string, name or stream of that many random characters written in place. Report source bytes, peak RSS in MiB before
// and after, the outcome, and the wall and CPU time of the run in ms.
// "depth <leaves>" instead loads a one-level control and the 999-level file twice each, alternating in one process.
// Report the deep file's bytes, all four outcomes, each file's minimum CPU ms and their ratio (deep / shallow).
ProgramLookup.install()

const [mode, shape, countText] = process.argv.slice(2)
if (mode === "depth") {
  const leaves = Number(shape)
  const shallow = deepWidePdf(1, leaves)
  const deep = deepWidePdf(999, leaves)
  const measure = async (bytes: Uint8Array) => {
    Bun.gc(true)
    const start = process.cpuUsage()
    const outcome = await run(bytes)
    const cpu = process.cpuUsage(start)
    return { outcome, ms: (cpu.user + cpu.system) / 1000 }
  }
  const shallow1 = await measure(shallow)
  const deep1 = await measure(deep)
  const shallow2 = await measure(shallow)
  const deep2 = await measure(deep)
  const shallowCpu = Math.min(shallow1.ms, shallow2.ms)
  const deepCpu = Math.min(deep1.ms, deep2.ms)
  console.log(
    JSON.stringify({
      bytes: deep.length,
      shallow: [shallow1.outcome, shallow2.outcome],
      deep: [deep1.outcome, deep2.outcome],
      shallowCpu,
      deepCpu,
      ratio: deepCpu / shallowCpu,
    }),
  )
  process.exit(0)
}

const count = Number(countText)
const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Wide 4 0 R /Number 5 0 R >>"
const flat = (kids: string, wide = "", mediaBox = "") =>
  rawPdf([
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count 1${mediaBox} >>`,
    page,
    `[${wide}]`,
    "42",
  ])
const shapes: Record<string, () => Uint8Array> = {
  array: () => flat("3 0 R", "0 ".repeat(count)),
  arrays: () => flat("3 0 R", "[0]".repeat(count)),
  // Give an inherited map a real value to copy in the per-node allocation regression.
  nodes: () => flat(`3 0 R ${"<</Type/Pages/Parent 2 0 R/Kids[]>>".repeat(count)}`, "", " /MediaBox [0 0 100 100]"),
  pages: () => flat(`3 0 R ${"<</Type/Page/Parent 2 0 R>>".repeat(count)}`),
  numbers: () => flat(`3 0 R ${"0 ".repeat(count)}`),
  repeats: () => flat("3 0 R ".repeat(count)),
  deep: () => deepWidePdf(999, count),
  inherit: () => inheritedWidePdf(count),
  ...Object.fromEntries(
    Object.entries(inPlaceValues).map(([kind, value]) => [
      `inherited ${kind}`,
      () => inheritingPdf(`/MediaBox [0 0 100 100] /CropBox ${value(count)}`),
    ]),
  ),
}
const bytes = shapes[shape]?.()
if (bytes === undefined) throw new Error(`unknown shape ${shape}`)
// On Linux the peak that getrusage reports starts at the spawning process's own peak, because Bun spawns with a
// vfork-like clone that shares its memory until exec, and the test worker's peak can be above anything this process
// reaches. VmHWM is the peak of this process's memory alone. Both are in KiB.
const peak = () =>
  Math.round(
    (process.platform === "linux"
      ? Number(/^VmHWM:\s+(\d+) kB$/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1])
      : process.resourceUsage().maxRSS) / 1024,
  )
Bun.gc(true)
const before = peak()
const started = performance.now()
const cpuBefore = process.cpuUsage()
const outcome = await run(bytes)
const cpu = process.cpuUsage(cpuBefore)
const ms = Math.round(performance.now() - started)
console.log(
  JSON.stringify({ before, after: peak(), outcome, bytes: bytes.length, ms, cpu: Math.round((cpu.user + cpu.system) / 1000) }),
)

async function run(bytes: Uint8Array) {
  if (mode === "load" || mode === "depth")
    return Effect.runPromise(
      PdfChild.load(bytes, "wide.pdf").pipe(
        Effect.map((loaded) => `pages:${loaded.pages.nodes.length}`),
        Effect.catchTag("Pdf.Error", (error) => Effect.succeed(`refused:${error.reason}`)),
      ),
    )
  if (mode === "cut") {
    const lines = await Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, { first: 1, last: 20 }, PdfChild.load)))
    return lines[1] && "cut" in lines[1] ? "cut" : "refused"
  }
  // The control parses only: the library's own page walk would visit the page once per listing.
  await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true })
  return "parsed"
}
