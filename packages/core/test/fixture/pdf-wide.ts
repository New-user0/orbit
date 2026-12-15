import { readFileSync } from "node:fs"
import { Effect, Stream } from "effect"
import { PDFDocument } from "pdf-lib"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { rawPdf } from "../lib/pdf"

// Measure one parse, load (parse and count) or cut (load and extract page one) per process. The next arguments
// select the shape and count. /Wide holds numbers ("array") or one-element arrays ("arrays"). The root's /Kids
// repeats one page ("repeats") or lists it followed by numbers ("numbers"), empty /Pages nodes ("nodes") or
// in-place /Page leaves ("pages"). Report source bytes, peak RSS in MiB before and after, and the outcome.
ProgramLookup.install()

const [mode, shape, countText] = process.argv.slice(2)
const count = Number(countText)
const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Wide 4 0 R /Number 5 0 R >>"
const shapes: Record<string, () => { kids: string; wide?: string }> = {
  array: () => ({ kids: "3 0 R", wide: "0 ".repeat(count) }),
  arrays: () => ({ kids: "3 0 R", wide: "[0]".repeat(count) }),
  nodes: () => ({ kids: `3 0 R ${"<</Type/Pages/Parent 2 0 R/Kids[]>>".repeat(count)}` }),
  pages: () => ({ kids: `3 0 R ${"<</Type/Page/Parent 2 0 R>>".repeat(count)}` }),
  numbers: () => ({ kids: `3 0 R ${"0 ".repeat(count)}` }),
  repeats: () => ({ kids: "3 0 R ".repeat(count) }),
}
const pdf = shapes[shape]?.()
if (pdf === undefined) throw new Error(`unknown shape ${shape}`)
// Give an inherited map a real value to copy in the per-node allocation regression.
const mediaBox = shape === "nodes" ? " /MediaBox [0 0 100 100]" : ""
const bytes = rawPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  `<< /Type /Pages /Kids [${pdf.kids}] /Count 1${mediaBox} >>`,
  page,
  `[${pdf.wide ?? ""}]`,
  "42",
])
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
const outcome = await run()
console.log(JSON.stringify({ before, after: peak(), outcome, bytes: bytes.length }))

async function run() {
  if (mode === "load")
    return Effect.runPromise(
      PdfChild.load(bytes, "wide.pdf").pipe(
        Effect.map((loaded) => `pages:${loaded.pages.nodes.length}`),
        Effect.catchTag("Pdf.Error", (error) => Effect.succeed(`refused:${error.reason}`)),
      ),
    )
  if (mode === "cut") {
    const lines = await Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, { first: 1, last: 1 }, PdfChild.load)))
    return lines[1] && "cut" in lines[1] ? "cut" : "refused"
  }
  // The control parses only: the library's own page walk would visit the page once per listing.
  await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true })
  return "parsed"
}
