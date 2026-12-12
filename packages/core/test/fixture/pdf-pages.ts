import { Effect, Logger, type Scope } from "effect"
import type { ChildProcessSpawner } from "effect/unstable/process"
import { Pdf } from "@orbit/core/tool/pdf"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { ProgramLookup } from "@orbit/util/program-lookup"

// The program that pdf-compiled.test.ts compiles into a binary and starts in a folder of its own. Arguments: a PDF, then
// the first and last page to cut from it. It reads the PDF the way Read does, through the PDF child, which in a compiled
// binary is this same binary started again: so it dispatches to the child first, as the CLI's entry does. It prints one
// line of JSON with the page count of the source and of the cut, each counted by a child.
//
// sweep-m6-b-pdf adds the child entry and `Pdf.read`. Until it does, the entry is imported by a name the type checker
// does not resolve (`as string`; the bundler sees the literal once the types are stripped, and bundles it) and
// `Pdf.read` is read by name, so the tree type-checks first.
type Read = (
  bytes: Uint8Array,
  resource: string,
  range?: { readonly first: number; readonly last: number },
) => Effect.Effect<
  { readonly total: number; readonly cut?: Uint8Array },
  unknown,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
>
const read = (Pdf as unknown as { readonly read: Read }).read

ProgramLookup.install()
const child: { readonly runIfChild: () => unknown } = await import("@orbit/core/tool/pdf-child" as string)
await child.runIfChild()

// With `--child-command` alone, it prints the program and arguments it would start the PDF child with, and nothing else.
if (process.argv[2] === "--child-command") {
  console.log(JSON.stringify(Pdf.childCommand()))
  process.exit(0)
}

const [file, first, last] = process.argv.slice(2)
const source = new Uint8Array(await Bun.file(file).arrayBuffer())
const program = Effect.gen(function* () {
  const whole = yield* read(source, "source.pdf", { first: Number(first), last: Number(last) })
  const cut = yield* read(whole.cut!, "cut.pdf")
  return { total: whole.total, cut: cut.total }
})
// The spawner logs each process it starts; the test reads this program's output, so nothing is logged.
console.log(
  JSON.stringify(
    await Effect.runPromise(
      program.pipe(
        Effect.scoped,
        Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
        Effect.provide(Logger.layer([])),
      ),
    ),
  ),
)
