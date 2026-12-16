import { Effect, Logger } from "effect"
import { Pdf } from "@orbit/core/tool/pdf"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { ProgramLookup } from "@orbit/util/program-lookup"

// A child process for tests that must run under a deadline. Arguments: a PDF, then optionally the first and last page
// to cut. It reads the PDF as Read does, through the PDF child, and prints one line of JSON with the page count and the
// pages of the cut (counted by a second read), or the reason it was refused.
ProgramLookup.install()
const [file, first, last] = process.argv.slice(2)
const source = new Uint8Array(await Bun.file(file).arrayBuffer())
const program = Effect.gen(function* () {
  if (first === undefined) return { total: (yield* Pdf.read(source, "source.pdf")).total }
  const whole = yield* Pdf.read(source, "source.pdf", { first: Number(first), last: Number(last) })
  return { total: whole.total, cut: (yield* Pdf.read(whole.cut!, "cut.pdf")).total }
}).pipe(Effect.catchTag("Pdf.Error", (error) => Effect.succeed({ refused: error.reason })))
// The spawner logs each process it starts; the test reads this program's output, so nothing is logged.
console.log(
  JSON.stringify(
    await Effect.runPromise(
      program.pipe(Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)), Effect.provide(Logger.layer([]))),
    ),
  ),
)
