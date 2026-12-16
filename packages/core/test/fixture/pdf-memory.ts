import path from "node:path"
import { Effect, Layer } from "effect"
import { PDFDocument } from "pdf-lib"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Environment } from "@orbit/core/environment/index"
import { Location } from "@orbit/core/location"
import { AbsolutePath, PositiveInt } from "@orbit/core/schema"
import { ReadToolFileSystem } from "@orbit/core/tool/read-filesystem"
import { ProgramLookup } from "@orbit/util/program-lookup"
import { hostEnvironmentLayer } from "./environment"
import { location } from "./location"
import { flateBombPdf, makePdf, referencesPdf } from "../lib/pdf"

// A process of its own for tool-read-pdf.test.ts, so that what it measures is this process's heap and nothing else's,
// and so that a parse that runs away is stopped by the test's deadline. Arguments: "read" (the reader the Read tool
// calls, on the real host environment) or "load" (the library in this process, the control), then a folder to write
// the files in. It reads a warm-up PDF, collects garbage, reads the doubled-Flate file and the references file five
// times between them, collects garbage again, and prints one line of JSON: how far heapUsed grew in MiB and what each
// read answered.
ProgramLookup.install()

const [mode, folder] = process.argv.slice(2)
const MiB = 1024 * 1024
const files = {
  "warm.pdf": await makePdf(2),
  "bomb.pdf": flateBombPdf(256 * MiB),
  "references.pdf": referencesPdf(500_000),
}
await Promise.all(Object.entries(files).map(([name, bytes]) => Bun.write(path.join(folder, name), bytes)))
const reads: Array<[name: keyof typeof files, pages?: number]> = [
  ["bomb.pdf"],
  ["bomb.pdf", 1],
  ["references.pdf"],
  ["references.pdf", 1],
  ["references.pdf"],
]

const readerLayer = AppNodeBuilder.build(ReadToolFileSystem.node, [
  Environment.node.replace(hostEnvironmentLayer),
  Location.node.replace(
    Layer.succeed(Location.Service, Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(folder) })))),
  ),
])

const readOne = (name: string, pages?: number) =>
  Effect.gen(function* () {
    const service = yield* ReadToolFileSystem.Service
    return yield* service.read(
      AbsolutePath.make(path.join(folder, name)),
      name,
      pages === undefined ? {} : { pages: { first: PositiveInt.make(pages), last: PositiveInt.make(pages) } },
    )
  }).pipe(
    Effect.map((result) => result.content.type),
    Effect.catch((error) => Effect.succeed(`${error._tag}${"reason" in error ? `:${error.reason}` : ""}`)),
  )

const loadOne = (name: keyof typeof files) =>
  Effect.promise(() =>
    PDFDocument.load(files[name], { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true }).then(
      () => "loaded",
      () => "refused",
    ),
  )

const program = Effect.gen(function* () {
  const answer = (name: keyof typeof files, pages?: number) => (mode === "read" ? readOne(name, pages) : loadOne(name))
  yield* answer("warm.pdf")
  yield* answer("warm.pdf", 1)
  Bun.gc(true)
  const before = process.memoryUsage().heapUsed
  const outcomes = yield* Effect.forEach(reads, ([name, pages]) => answer(name, pages))
  Bun.gc(true)
  return { growth: Math.round((process.memoryUsage().heapUsed - before) / MiB), outcomes }
})

console.log(JSON.stringify(await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(readerLayer)))))
