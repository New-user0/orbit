import { Effect, Logger } from "effect"
import { Pdf } from "@orbit/core/tool/pdf"
import { runIfChild } from "@orbit/core/tool/pdf-child"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { ProgramLookup } from "@orbit/util/program-lookup"

// The program that pdf-compiled.test.ts compiles into a binary and starts in a folder of its own. Arguments: a PDF, then
// the first and last page to cut from it. It reads the PDF the way Read does, through the PDF child, which in a compiled
// binary is this same binary started again: so it dispatches to the child first, as the CLI's entry does. It prints one
// line of JSON with the page count of the source and of the cut, each counted by a child.
ProgramLookup.install()
await runIfChild()

const [file, first, last] = process.argv.slice(2)
const source = new Uint8Array(await Bun.file(file).arrayBuffer())
const program = Effect.gen(function* () {
  const read = yield* Pdf.read(source, "source.pdf", { first: Number(first), last: Number(last) })
  const cut = yield* Pdf.read(read.cut!, "cut.pdf")
  return { total: read.total, cut: cut.total }
})
// The spawner logs each process it starts; the test reads this program's output, so nothing is logged.
console.log(
  JSON.stringify(
    await Effect.runPromise(
      program.pipe(Effect.scoped, Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)), Effect.provide(Logger.layer([]))),
    ),
  ),
)
