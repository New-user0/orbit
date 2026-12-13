import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { PDFDocument } from "pdf-lib"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { rawPdf } from "../lib/pdf"

// A process of its own for tool-read-pdf.test.ts, so that its peak memory is one load's and nothing else's. Arguments:
// "load" (the PDF child's load, the page count's parse and walks) or "parse" (the library's parse alone, the control),
// then the shape of the one-page PDF, then a count. "array": the page names an array of that many numbers and a number
// written as an object of its own. "numbers": the root's /Kids lists the page and then that many numbers. "repeats": the
// root's /Kids lists the page that many times. It builds the PDF, collects garbage, parses or loads it once and prints
// one line of JSON: the peak RSS in MiB before and after, and the outcome.
ProgramLookup.install()

const [mode, shape, count] = process.argv.slice(2)
const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Wide 4 0 R /Number 5 0 R >>"
const kids = {
  array: "3 0 R",
  numbers: `3 0 R ${"0 ".repeat(Number(count))}`,
  repeats: "3 0 R ".repeat(Number(count)),
}[shape]
if (kids === undefined) throw new Error(`unknown shape ${shape}`)
const bytes = rawPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  `<< /Type /Pages /Kids [${kids}] /Count 1 >>`,
  page,
  shape === "array" ? `[${"0 ".repeat(Number(count))}]` : "[]",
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
// The control parses only: the library's own page walk would visit the page once per listing.
const outcome =
  mode === "load"
    ? await Effect.runPromise(
        PdfChild.load(bytes, "wide.pdf").pipe(
          Effect.map((loaded) => `pages:${loaded.pages.length}`),
          Effect.catchTag("Pdf.Error", (error) => Effect.succeed(`refused:${error.reason}`)),
        ),
      )
    : await PDFDocument.load(bytes, {
        ignoreEncryption: false,
        updateMetadata: false,
        throwOnInvalidObject: true,
      }).then(() => "parsed")
console.log(JSON.stringify({ before, after: peak(), outcome }))
