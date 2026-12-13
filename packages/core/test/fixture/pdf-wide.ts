import { readFileSync } from "node:fs"
import { Effect } from "effect"
import { PDFDocument } from "pdf-lib"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { rawPdf } from "../lib/pdf"

// A process of its own for tool-read-pdf.test.ts, so that its peak memory is one load's and nothing else's. Arguments:
// "load" (the PDF child's load, the page count's parse and walks) or "parse" (the library's parse alone, the control),
// then how many numbers the one wide array holds. It builds a one-page PDF whose page names that array and a number
// written as an object of its own, collects garbage, loads it once and prints one line of JSON: the peak RSS in MiB
// before and after the load, and its outcome.
ProgramLookup.install()

const [mode, count] = process.argv.slice(2)
const bytes = rawPdf([
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Wide 4 0 R /Number 5 0 R >>",
  `[${"0 ".repeat(Number(count))}]`,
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
const outcome =
  mode === "load"
    ? await Effect.runPromise(
        PdfChild.load(bytes, "wide.pdf").pipe(
          Effect.map((loaded) => `pages:${loaded.pages.length}`),
          Effect.catchTag("Pdf.Error", (error) => Effect.succeed(`refused:${error.reason}`)),
        ),
      )
    : await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true }).then(
        (document) => `pages:${document.getPageCount()}`,
      )
console.log(JSON.stringify({ before, after: peak(), outcome }))
