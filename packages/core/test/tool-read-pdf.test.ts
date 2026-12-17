import { beforeAll, describe, expect, spyOn, test } from "bun:test"
import path from "path"
import { Environment } from "@orbit/core/environment/index"
import { AbsolutePath, PositiveInt } from "@orbit/core/schema"
import { Pdf } from "@orbit/core/tool/pdf"
import { ReadToolFileSystem } from "@orbit/core/tool/read-filesystem"
import { PdfChild } from "@orbit/core/tool/pdf-child"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNodePlatform } from "@orbit/util/effect/app-node-platform"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Logger, PlatformError, Sink, Stream, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import {
  PDFArray,
  PDFBool,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFString,
  StandardFonts,
} from "pdf-lib"
import { Config } from "@orbit/core/config"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { FileAccess } from "@orbit/core/file-access"
import { FileLedger } from "@orbit/core/file-ledger"
import { Image } from "@orbit/core/image"
import { InstructionDiscovery } from "@orbit/core/instruction-discovery"
import { InstructionTriggers } from "@orbit/core/instruction-triggers"
import { Location } from "@orbit/core/location"
import { Workspace } from "@orbit/core/workspace"
import { EnvironmentUnavailable } from "@orbit/core/environment/unavailable"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { SessionInstructions } from "@orbit/core/session/instructions"
import { Tool } from "@orbit/core/tool"
import { ReadTool } from "@orbit/core/tool/plugin/read"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import fs from "node:fs/promises"
import os from "node:os"
import {
  deepWidePdf,
  encryptedPdf,
  heavyPagePdf,
  inPlaceValues,
  inheritedWidePdf,
  inheritingPdf,
  makePdf,
  nested,
  noise,
  pageNodes,
  pageTreePdf,
  pageWidth,
  rawPdf,
  strayInvalidObjectPdf,
  widths,
} from "./lib/pdf"
import { location } from "./fixture/location"
import { runProgram } from "./fixture/run-program"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const fixtureFile = (name: string) => path.join(import.meta.dir, "fixture", name)

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, LayerNodePlatform.filesystem])))
const fixture = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* files.makeTempDirectoryScoped()
  const environment = Environment.makeFiles(Environment.makeLocalDriver(spawner))
  const put = (name: string, bytes: Uint8Array | string) =>
    (typeof bytes === "string" ? files.writeFileString(path.join(directory, name), bytes) : files.writeFile(path.join(directory, name), bytes)).pipe(
      Effect.as(AbsolutePath.make(path.join(directory, name))),
    )
  const read = (name: string, page: ReadToolFileSystem.PageInput = {}) =>
    ReadToolFileSystem.read(environment, AbsolutePath.make(path.join(directory, name)), name, page).pipe(
      Effect.map((result) => result.content),
    )
  return { environment, put, read }
})
const decode = (content: ReadToolFileSystem.ReadResult["content"]) =>
  content.type === "file" ? new Uint8Array(Buffer.from(content.content, "base64")) : new Uint8Array()
const range = (first: number, last = first) => ({ pages: { first: PositiveInt.make(first), last: PositiveInt.make(last) } })
const MiB = 1024 * 1024

describe("Pdf.parseRange", () => {
  const cases: ReadonlyArray<readonly [string, { first: number; last: number } | undefined]> = [
    ["3", { first: 3, last: 3 }],
    ["1-5", { first: 1, last: 5 }],
    [" 3-7 ", { first: 3, last: 7 }],
    ["5-5", { first: 5, last: 5 }],
    ["4-", { first: 4, last: Infinity }],
    ["20-20", { first: 20, last: 20 }],
    ["9007199254740991-9007199254740993", undefined],
    ["9007199254740991-", { first: 9007199254740991, last: Infinity }],
    ["", undefined],
    ["   ", undefined],
    ["0", undefined],
    ["0-3", undefined],
    ["-5", undefined],
    ["5-3", undefined],
    ["3abc", undefined],
    ["1.5", undefined],
    ["1-5x", undefined],
    ["1 - 5", undefined],
    ["abc", undefined],
    ["1-2-3", undefined],
    ["99999999999999999999", undefined],
  ]
  test.each(cases)("%j", (text, expected) => {
    expect(Pdf.parseRange(text)).toEqual(expected)
  })
})

describe("ReadTool PDFs", () => {
  it.effect("returns a short PDF whole, byte for byte, with or without a range inside the threshold", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      const bytes = yield* Effect.promise(() => makePdf(5))
      yield* put("five.pdf", bytes)

      const whole = yield* read("five.pdf")
      expect(whole).toMatchObject({ type: "file", mime: "application/pdf", encoding: "base64" })
      expect(whole).not.toHaveProperty("pages")
      expect(decode(whole)).toEqual(bytes)

      const two = yield* read("five.pdf", range(2))
      expect(yield* Effect.promise(() => widths(decode(two)))).toEqual([pageWidth(2)])
    }),
  )

  it.effect("reads exactly 10 pages whole and refuses 11 and 15, naming the count", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("ten.pdf", yield* Effect.promise(() => makePdf(10)))
      yield* put("eleven.pdf", yield* Effect.promise(() => makePdf(11)))
      yield* put("fifteen.pdf", yield* Effect.promise(() => makePdf(15)))

      expect(yield* read("ten.pdf")).toMatchObject({ mime: "application/pdf" })
      const eleven = yield* read("eleven.pdf").pipe(Effect.flip)
      expect(eleven).toBeInstanceOf(ReadToolFileSystem.PdfPagesRequiredError)
      expect(eleven).toMatchObject({ pages: 11, resource: "eleven.pdf" })
      expect(eleven.message).toContain("runs to 11 pages")
      expect((yield* read("fifteen.pdf").pipe(Effect.flip)).message).toContain("runs to 15 pages")
    }),
  )

  it.effect("cuts the requested pages out of the source, in order", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("fifteen.pdf", yield* Effect.promise(() => makePdf(15)))

      const cases = [
        { page: range(3, 7), widths: [3, 4, 5, 6, 7], reported: { first: 3, last: 7, total: 15 } },
        { page: range(5), widths: [5], reported: { first: 5, last: 5, total: 15 } },
        // The last page is clamped to the document, and the report says so.
        { page: range(12, 20), widths: [12, 13, 14, 15], reported: { first: 12, last: 15, total: 15 } },
        { page: range(15, 15), widths: [15], reported: { first: 15, last: 15, total: 15 } },
        // The open `13-`, which reaches the reader as an infinite last page and the child as a range with no last.
        {
          page: { pages: { first: PositiveInt.make(13), last: Infinity as typeof PositiveInt.Type } },
          widths: [13, 14, 15],
          reported: { first: 13, last: 15, total: 15 },
        },
      ]
      for (const item of cases) {
        const content = yield* read("fifteen.pdf", item.page)
        expect(content).toMatchObject({ mime: "application/pdf", pages: item.reported })
        expect(yield* Effect.promise(() => widths(decode(content)))).toEqual(item.widths.map(pageWidth))
      }
    }),
  )

  it.effect("fails with the first page and the total when the start is past the end", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("fifteen.pdf", yield* Effect.promise(() => makePdf(15)))

      for (const first of [16, 40]) {
        const error = yield* read("fifteen.pdf", range(first, first + 4)).pipe(Effect.flip)
        expect(error).toBeInstanceOf(ReadToolFileSystem.PdfPageRangeError)
        expect(error).toMatchObject({ first, total: 15 })
        expect(error.message).toContain(`Page ${first}`)
        expect(error.message).toContain("15 pages")
      }
    }),
  )

  it.effect("checks the page count before the 20 MiB send cap, and lets a range reach a large short PDF", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("many.pdf", yield* Effect.promise(() => makePdf(15, 21 * MiB)))
      yield* put("few.pdf", yield* Effect.promise(() => makePdf(5, 21 * MiB)))

      expect(yield* read("many.pdf").pipe(Effect.flip)).toBeInstanceOf(ReadToolFileSystem.PdfPagesRequiredError)
      const large = yield* read("few.pdf").pipe(Effect.flip)
      expect(large).toBeInstanceOf(ReadToolFileSystem.MediaIngestLimitError)
      expect(large).toMatchObject({ maximumBytes: ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES })
      expect(large.message).toContain("pages argument")

      const part = yield* read("few.pdf", range(1))
      expect(decode(part).length).toBeLessThan(MiB)
      expect(yield* Effect.promise(() => widths(decode(part)))).toEqual([pageWidth(1)])
    }),
  )

  it.effect("refuses a cut above 20 MiB even when its source is under the source cap", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("heavy.pdf", yield* Effect.promise(() => heavyPagePdf(21 * MiB)))

      const error = yield* read("heavy.pdf", range(1)).pipe(Effect.flip)

      expect(error).toBeInstanceOf(ReadToolFileSystem.MediaIngestLimitError)
      expect(error).toMatchObject({ maximumBytes: ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES })
      expect(error.message).toContain("fewer pages")
    }),
  )

  it.effect("refuses a source above 32 MiB before reading it whole", () =>
    Effect.gen(function* () {
      const { environment, put } = yield* fixture
      const file = yield* put("huge.pdf", yield* Effect.promise(() => makePdf(1, 33 * MiB)))
      let wholeReads = 0
      const watched = {
        ...environment,
        read: (...args: Parameters<typeof environment.read>) => {
          if (args[1] === undefined) wholeReads++
          return environment.read(...args)
        },
      } as typeof environment

      const error = yield* ReadToolFileSystem.read(watched, file, "huge.pdf", range(1)).pipe(Effect.flip)

      expect(error).toBeInstanceOf(ReadToolFileSystem.MediaIngestLimitError)
      expect(error).toMatchObject({ maximumBytes: ReadToolFileSystem.MAX_PDF_SOURCE_BYTES })
      expect(wholeReads).toBe(0)
    }),
  )

  it.effect("maps a failed whole read to a readable PDF error", () =>
    Effect.gen(function* () {
      const { environment, put } = yield* fixture
      const file = yield* put("grew.pdf", yield* Effect.promise(() => makePdf(2)))
      const failing = {
        ...environment,
        read: (...args: Parameters<typeof environment.read>) =>
          args[1] === undefined
            ? Effect.fail(new Environment.Failed({ path: file, cause: "output exceeded the cap" }))
            : environment.read(...args),
      } as typeof environment

      const error = yield* ReadToolFileSystem.read(failing, file, "grew.pdf").pipe(Effect.flip)

      expect(error).toBeInstanceOf(ReadToolFileSystem.PdfSourceError)
      expect(error.message).toBe("The PDF could not be read in full: grew.pdf")
    }),
  )

  it.effect("fails closed on a corrupt PDF with and without a range, without echoing the file", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("broken.pdf", "%PDF-1.7\nSECRET-TOKEN this is not a document")

      for (const page of [{}, range(1)]) {
        const error = yield* read("broken.pdf", page).pipe(Effect.flip)
        expect(error).toBeInstanceOf(Pdf.Error)
        expect(error).toMatchObject({ reason: "corrupt" })
        expect(error.message).toBe("Cannot read broken.pdf: the file is not a well-formed PDF.")
      }
    }),
  )

  it.effect("refuses an encrypted PDF with and without a range", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("locked.pdf", encryptedPdf())

      for (const page of [{}, range(1)]) {
        const error = yield* read("locked.pdf", page).pipe(Effect.flip)
        expect(error).toBeInstanceOf(Pdf.Error)
        expect(error).toMatchObject({ reason: "encrypted" })
        expect(error.message).toContain("is encrypted")
      }
    }),
  )

  it.effect("ignores a range on files that are not PDFs, and detects PDFs by content", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("notes.txt", "one\ntwo\nthree\n")
      yield* put("fake.pdf", "just text\n")
      yield* put("real.bin", yield* Effect.promise(() => makePdf(2)))

      expect(yield* read("notes.txt", range(2))).toEqual(yield* read("notes.txt"))
      expect(yield* read("fake.pdf", range(1))).toMatchObject({ encoding: "utf8", content: "just text\n" })
      expect(yield* read("real.bin")).toMatchObject({ mime: "application/pdf", encoding: "base64" })
    }),
  )

  it.effect("ignores offset and limit for a PDF", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      const bytes = yield* Effect.promise(() => makePdf(3))
      yield* put("three.pdf", bytes)

      expect(decode((yield* read("three.pdf", { offset: 2, limit: 1 })))).toEqual(bytes)
    }),
  )
})

describe("PDF content is never evaluated", () => {
  // A script action and a font-program-shaped stream that would write a marker file if anything evaluated them. The
  // control runs the same script through `new Function`, which shows that the marker mechanism works here.
  it.effect("writes no marker when a hostile PDF is read whole or by range", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      const files = yield* FileSystem.FileSystem
      const directory = yield* files.makeTempDirectoryScoped()
      const marker = path.join(directory, "marker.txt")
      const script = `require("fs").writeFileSync(${JSON.stringify(marker)}, "evaluated")`
      const bytes = yield* Effect.promise(async () => {
        const document = await PDFDocument.create({ updateMetadata: false })
        document.addPage([100, 100])
        const action = document.context.obj({ S: "JavaScript", JS: PDFHexString.fromText(script) })
        const reference = document.context.register(action)
        document.catalog.set(PDFName.of("OpenAction"), reference)
        const [page] = document.getPages()
        page.node.set(
          PDFName.of("AA"),
          document.context.obj({ O: document.context.obj({ S: "JavaScript", JS: PDFString.of(script) }) }),
        )
        document.context.register(document.context.stream(script, { Type: "FontFile3", Subtype: "Type1C" }))
        return new Uint8Array(await document.save())
      })
      yield* put("hostile.pdf", bytes)

      const whole = yield* read("hostile.pdf")
      const part = yield* read("hostile.pdf", range(1))

      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
      // The copied page carries no script from the source.
      const copy = yield* Effect.promise(() => PDFDocument.load(decode(part)))
      expect(copy.catalog.get(PDFName.of("OpenAction"))).toBeUndefined()
      expect(Buffer.from(decode(part)).includes("JavaScript")).toBe(false)
      expect(decode(whole)).toEqual(bytes)

      new Function("require", script)(require)
      expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(true)
    }),
  )
})

describe("the PDF child's cut", () => {
  it.effect("stamps no producer or date, and gives the same bytes every run", () =>
    Effect.gen(function* () {
      const source = yield* Effect.promise(() => makePdf(4))
      const first = (yield* Pdf.read(source, "a.pdf", { first: 2, last: 3 })).cut!
      const second = (yield* Pdf.read(source, "a.pdf", { first: 2, last: 3 })).cut!

      expect(first).toEqual(second)
      // The info dictionary sits in a compressed object stream, so the bytes cannot show it: ask the document.
      const cut = yield* Effect.promise(() => PDFDocument.load(first, { updateMetadata: false }))
      expect([cut.getProducer(), cut.getCreator(), cut.getCreationDate(), cut.getModificationDate()]).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
      ])
    }),
  )
})

describe("a PDF whose few bytes would make the parser stall is read once per node, or refused", () => {
  const probe = fixtureFile("pdf-count.ts")
  const run = async (bytes: Uint8Array, ...range: number[]) => {
    const file = path.join(os.tmpdir(), `orbit-pdf-probe-${crypto.randomUUID()}.pdf`)
    await Bun.write(file, bytes)
    const child = Bun.spawn([process.execPath, probe, file, ...range.map(String)], { stdout: "pipe", stderr: "pipe" })
    // The deadline is the point: a parser that walks 2^depth nodes never answers.
    const timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
    clearTimeout(timer)
    await fs.rm(file, { force: true })
    return { code, result: code === 0 ? JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") : undefined }
  }

  // Coordinator addendum (13 Dec, after review round 6): a /Kids entry that names a node already reached is passed over
  // where it is read. The tree lists each level's next node twice, 40 levels down to one page: a walk per listing
  // would visit 2^40 leaves, and this one reads the second listing of each node and goes on.
  test("a page tree that lists a child twice at every level, read whole and by range", async () => {
    const shared = pageTreePdf(40, true)
    expect(shared.length).toBeLessThan(10_000)

    expect(await run(shared)).toEqual({ code: 0, result: { total: 1 } })
    expect(await run(shared, 1, 2)).toEqual({ code: 0, result: { total: 1, cut: 1 } })
  }, CORE_STALL_LIMIT)

  test("a page tree that lists itself as a child", async () => {
    const loop = rawPdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [2 0 R] /Count 1 >>",
    ])
    expect(await run(loop)).toEqual({ code: 0, result: { total: 0 } })
  })

  test("an in-place page in a shared /Kids array is counted and cut once", async () => {
    const source = rawPdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 1 >>",
      "<< /Type /Pages /Parent 2 0 R /Kids 5 0 R /Count 1 >>",
      "<< /Type /Pages /Parent 2 0 R /Kids 5 0 R /Count 1 >>",
      "[<< /Type /Page /Parent 3 0 R /MediaBox [0 0 100 100] >>]",
    ])
    expect(await run(source)).toEqual({ code: 0, result: { total: 1 } })
    expect(await run(source, 1, 2)).toEqual({ code: 0, result: { total: 1, cut: 1 } })
  }, CORE_STALL_LIMIT)

  test("control: a deep tree that lists every node once is read, whole and by range", async () => {
    const nested = pageTreePdf(40, false)

    expect(await run(nested)).toEqual({ code: 0, result: { total: 40 } })
    expect(await run(nested, 2, 4)).toEqual({ code: 0, result: { total: 40, cut: 3 } })
  }, CORE_STALL_LIMIT)

  // Coordinator addendum (13 Dec, after review round 6), class 7: one bad /Kids entry costs only itself. An entry that
  // names an object the file does not hold, one that is no dictionary, and one that names a node already reached (the
  // page again, or the root) is passed over where it is read; the page beside it is counted and cut, whole and by range.
  // Mutation: refuse such an entry (each row but the empty tree is refused).
  test("a page tree entry that is missing, not a dictionary or reached before is passed over", async () => {
    const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>"
    const rows = [
      { kids: "[]", total: 0 },
      { kids: "[9 0 R]", total: 0 },
      { kids: "[42]", total: 0 },
      { kids: "[2 0 R]", total: 0 },
      { kids: "[3 0 R 9 0 R]", total: 1 },
      { kids: "[42 3 0 R (text) [3 0 R] /Name]", total: 1 },
      { kids: "[3 0 R 3 0 R]", total: 1 },
      { kids: "[3 0 R 2 0 R]", total: 1 },
    ]
    for (const row of rows) {
      const bytes = rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids ${row.kids} /Count 1 >>`, page])
      expect({ kids: row.kids, ...(await run(bytes)) }).toEqual({ kids: row.kids, code: 0, result: { total: row.total } })
      if (row.total === 0) continue
      expect({ kids: row.kids, ...(await run(bytes, 1, 1)) }).toEqual({
        kids: row.kids,
        code: 0,
        result: { total: 1, cut: 1 },
      })
    }
  }, CORE_STALL_LIMIT)

  test("a root that is not a page tree is refused instead of counted as one page", async () => {
    const page = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>"
    const untypedRoot = rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Kids [3 0 R 4 0 R] /Count 2 >>", page, page])
    expect(await run(untypedRoot)).toEqual({ code: 0, result: { refused: "corrupt" } })
    expect(await run(untypedRoot, 1, 1)).toEqual({ code: 0, result: { refused: "corrupt" } })

    const pageRoot = rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", page])
    expect(await run(pageRoot)).toEqual({ code: 0, result: { refused: "corrupt" } })
  })

  // The parent walk checks pages only: an untyped kid is no page, so a missing or dangling /Parent on it refuses nothing.
  test("an untyped kid is not counted as a page, and its parent chain is not checked", async () => {
    for (const kid of ["<< /Parent 2 0 R >>", "<< /Foo 1 >>", "<< /Parent 9 0 R >>"]) {
      const tree = rawPdf([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
        kid,
      ])
      expect({ kid, ...(await run(tree)) }).toEqual({ kid, code: 0, result: { total: 1 } })
    }
  })
})

describe("what the strict parse refuses", () => {
  // Pinned on purpose: the parse fails closed, so one invalid object makes the whole file unreadable.
  it.effect("a PDF with one invalid object, even an unreferenced one", () =>
    Effect.gen(function* () {
      const error = yield* Pdf.read(strayInvalidObjectPdf(), "stray.pdf").pipe(Effect.flip)
      expect(error).toMatchObject({ reason: "corrupt" })
      const lenient = yield* Effect.promise(() =>
        PDFDocument.load(strayInvalidObjectPdf(), { throwOnInvalidObject: false }),
      )
      expect(lenient.getPageCount()).toBe(1)
    }),
  )
})

// sweep-m6-b-pdf (FU-M1-019, FU-M3-188): Read parses a PDF in a child process that exits after each read. The count line
// must arrive within 10 s of the spawn and the cut line within 120 s of the count; a deadline, a child that stops without
// the line it owes, an answer past the stdout bound and an interrupted Read each end the child and fail the Read with a
// typed refusal and one log line (spec §2a). Each row drives a Read tool call through the tool registry with the real
// reader, and wraps the host's spawner the reader starts the child through. The forced rows (P3 to P7) hold the
// child's answer with a fake or a wrapped handle and move the TestClock, so no deadline depends on load.
type Spawn = ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"]
type Wrap = (host: Spawn) => Spawn

const sessionID = Session.ID.make("ses_read_pdf_child")
const readToolNode = makeLocationNode({
  name: "test/read-tool-pdf-child",
  layer: Layer.effectDiscard(registerToolPlugin(ReadTool.Plugin)),
  deps: [
    Config.node,
    Environment.node,
    FileLedger.node,
    Tool.node,
    ReadToolFileSystem.node,
    FileAccess.node,
    Image.node,
    Permission.node,
    SessionInstructions.node,
    InstructionTriggers.node,
    InstructionDiscovery.node,
    FSUtil.node,
    Location.node,
  ],
})

// The PDF child is told apart by its entry (`pdf-child` in its argv under a runtime) or by the variable that dispatches
// a compiled binary to it.
const isPdfChild = (command: ChildProcess.Command): command is ChildProcess.StandardCommand =>
  command._tag === "StandardCommand" &&
  ([command.command, ...command.args].some((part) => part.includes("pdf-child")) ||
    command.options.env?.ORBIT_PDF_CHILD !== undefined)

/**
 * The Read tool's layer for one project folder. The host's own spawner, which the PDF child starts through, is wrapped
 * by `wrap`; the Environment is the real one. With `workspace`, the Location is placed on that memory-driver workspace,
 * as a Location on a workspace provider is: its files are the driver's, and its spawner refuses every spawn.
 */
const toolLayer = (directory: string, wrap: Wrap, workspace?: Environment.MemoryDriver) => {
  const spawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.gen(function* () {
      const host = yield* ChildProcessSpawner.ChildProcessSpawner
      return ChildProcessSpawner.make(wrap(host.spawn))
    }),
  ).pipe(Layer.provide(LayerNode.compile(CrossSpawnSpawner.node)))
  const config = Config.testLayer()
  return Layer.mergeAll(
    AppNodeBuilder.build(LayerNode.group([Tool.node, readToolNode]), [
      CrossSpawnSpawner.node.replace(spawner),
      Workspace.node.replace(
        Layer.succeed(
          Workspace.Service,
          Workspace.Service.of({
            create: () => Effect.die("not used"),
            provision: () => Effect.die("not used"),
            connect: () => (workspace === undefined ? Effect.die("no workspace") : Effect.succeed(workspace)),
            destroy: () => Effect.die("not used"),
          }),
        ),
      ),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      Config.node.replace(config),
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(
            location({
              directory: AbsolutePath.make(directory),
              workspaceID: workspace === undefined ? undefined : Workspace.ID.make("wrk_read_pdf"),
            }),
          ),
        ),
      ),
      Global.node.replace(Global.layerWith({ data: Global.Path.data })),
    ]),
    config,
  )
}

/**
 * Runs `body` with a Read tool whose PDF child is started through `wrap`, in a project folder of its own. The tool's
 * layer lives as long as `body`, so a child that only a layer's end would stop is still running when a Read returns.
 * `read` executes one Read call and records every log line it writes; `pdfLogs` lists the ones that name a PDF. With
 * `workspace`, the Location is placed on that memory-driver workspace, and `put` writes into it.
 */
const withReadTool = <A, E>(
  wrap: Wrap,
  body: (tool: {
    readonly directory: string
    readonly put: (name: string, bytes: Uint8Array) => Effect.Effect<void, unknown>
    readonly read: (name: string, pages?: string) => ReturnType<typeof executeTool>
    readonly pdfLogs: () => string[]
  }) => Effect.Effect<A, E, Scope.Scope | Tool.Service>,
  workspace?: Environment.MemoryDriver,
) =>
  Effect.gen(function* () {
    const files = yield* FileSystem.FileSystem
    const directory = yield* files.makeTempDirectoryScoped()
    const placed = workspace === undefined ? undefined : Environment.makeFiles(workspace)
    if (placed !== undefined) yield* placed.mkdir(directory)
    const lines: string[] = []
    const logger = Logger.make((entry) => {
      lines.push(Array.isArray(entry.message) ? entry.message.map(String).join(" ") : String(entry.message))
    })
    let calls = 0
    return yield* Effect.gen(function* () {
      const registry = yield* Tool.Service
      return yield* body({
        directory,
        put: (name, bytes) =>
          placed === undefined
            ? files.writeFile(path.join(directory, name), bytes)
            : placed.write(path.join(directory, name), bytes),
        read: (name, pages) =>
          executeTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `call-pdf-${++calls}`,
              name: "Read",
              input: { file_path: path.join(directory, name), ...(pages === undefined ? {} : { pages }) },
            },
          }).pipe(Effect.provide(Logger.layer([logger]))),
        pdfLogs: () => lines.filter((line) => /pdf/i.test(line)),
      })
    }).pipe(Effect.provide(toolLayer(directory, wrap, workspace)))
  })

const passThrough: Wrap = (host) => host
const recording =
  (spawns: ChildProcess.StandardCommand[]): Wrap =>
  (host) =>
  (command) => {
    if (isPdfChild(command)) spawns.push(command)
    return host(command)
  }
// Records what the real child writes to stdout, so a row can tell which answer lines it wrote and in what order.
const teeing =
  (spawns: ChildProcess.StandardCommand[], written: Uint8Array[]): Wrap =>
  (host) =>
  (command) => {
    if (!isPdfChild(command)) return host(command)
    spawns.push(command)
    return host(command).pipe(
      Effect.map((handle) =>
        ChildProcessSpawner.makeHandle({
          ...handle,
          stdout: handle.stdout.pipe(Stream.tap((chunk) => Effect.sync(() => written.push(chunk)))),
        }),
      ),
    )
  }
const answerLines = (written: Uint8Array[]) =>
  Buffer.concat(written)
    .toString("utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)

const line = (value: unknown) => new TextEncoder().encode(`${JSON.stringify(value)}\n`)

/** What happened to a fake child: `kill` calls, and whether the scope it was spawned in has closed. */
interface Ended {
  kills: number
  closed: boolean
}
/**
 * A spawn of the PDF child that starts no process: it signals `spawned`, marks `ended.closed` when the scope it was
 * spawned in closes (where a real spawner kills its child), and answers with the given stdout, stderr and exit code.
 */
const fakeChild =
  (
    spawned: Deferred.Deferred<void>,
    ended: Ended,
    answer: {
      readonly stdout: Stream.Stream<Uint8Array>
      readonly exitCode: Effect.Effect<number>
      readonly stderr?: Stream.Stream<Uint8Array>
    },
  ): Wrap =>
  (host) =>
  (command) => {
    if (!isPdfChild(command)) return host(command)
    return Effect.gen(function* () {
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ended.closed = true
        }),
      )
      yield* Deferred.succeed(spawned, undefined)
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(2_147_000_000),
        exitCode: answer.exitCode.pipe(Effect.map(ChildProcessSpawner.ExitCode)),
        isRunning: Effect.succeed(true),
        kill: () =>
          Effect.sync(() => {
            ended.kills++
          }),
        stdin: Sink.drain,
        stdout: answer.stdout,
        stderr: answer.stderr ?? Stream.empty,
        all: answer.stdout,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      })
    })
  }
/** A stdout that signals `pulled` when the reader first asks it for output, and never writes anything. */
const silentUntilPulled = (pulled: Deferred.Deferred<void>) =>
  Stream.unwrap(Deferred.succeed(pulled, undefined).pipe(Effect.as(Stream.never)))

/**
 * Waits for `signal`, and fails the row with what the Read answered if the Read ends first: before the fix the Read
 * starts no child, so it ends without ever reaching the moment a row forces.
 */
const awaitBeforeRead = <A, E>(
  signal: Deferred.Deferred<void>,
  read: Fiber.Fiber<A, E>,
  moment: string,
) =>
  Effect.raceFirst(
    Deferred.await(signal).pipe(Effect.as(moment)),
    Fiber.await(read).pipe(Effect.map((exit) => `the Read ended before ${moment}: ${JSON.stringify(exit)}`)),
  ).pipe(Effect.map((reached) => expect(reached).toBe(moment)))

// Lets the fibers that a released signal woke run up to their next real wait (a timer, a pull, a process), so that a
// deadline started right after the signal is registered on the TestClock before the row moves it.
const settle = Effect.forEach(Array.from({ length: 100 }), () => Effect.yieldNow, { discard: true })
// Yields until `fiber` is done, at most 10,000 times. A Read whose child starts no process ends without waiting on
// anything real once its deadline fires, so a Read still running after this has no deadline to end it.
const settleUntilDone = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < 10_000 && fiber.pollUnsafe() === undefined; turn++) yield* Effect.yieldNow
  })

/** The child entry's pure step, as P2 b reads it: today's load, and the answer lines it writes for one request. */
type Load = (bytes: Uint8Array, resource: string) => Effect.Effect<unknown, unknown>
interface ChildEntry {
  readonly load: Load
  readonly answer: (
    bytes: Uint8Array,
    range: { readonly first: number; readonly last: number } | undefined,
    load: Load,
  ) => Stream.Stream<Record<string, unknown>, unknown>
}

const MAX_CUT_LINE =Math.ceil((ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES * 4) / 3) + 1024
const killed = (ended: Ended) => ended.kills > 0 || ended.closed
// Before its deadline a Read is still waiting: not done, its child not ended, and nothing logged. A deadline that fires
// ends the child and logs at once, while the Read itself may still be waiting for a real child to close.
const running = { done: false, ended: false, logs: [] }

describe("Read parses a PDF in a child that exits after each read", () => {
  // P2 a, rows 1 and 2: one child per Read, whole and by range, with the same answer as before.
  it.effect("starts exactly one child for a whole read and one for a range read", () =>
    Effect.gen(function* () {
      const spawns: ChildProcess.StandardCommand[] = []
      const bytes = yield* Effect.promise(() => makePdf(5))
      yield* withReadTool(recording(spawns), (tool) =>
        Effect.gen(function* () {
          yield* tool.put("five.pdf", bytes)

          const whole = yield* tool.read("five.pdf")
          expect(whole).toMatchObject({ status: "completed", output: { type: "file", mime: "application/pdf" } })
          if (whole.status === "completed") expect(decode(whole.output as never)).toEqual(bytes)
          expect(spawns).toHaveLength(1)

          const part = yield* tool.read("five.pdf", "2-3")
          expect(part).toMatchObject({ status: "completed", output: { pages: { first: 2, last: 3, total: 5 } } })
          if (part.status === "completed")
            expect(yield* Effect.promise(() => widths(decode(part.output as never)))).toEqual([2, 3].map(pageWidth))
          expect(spawns).toHaveLength(2)
        }),
      )
    }),
  )

  // P2 b, supporting: the child's answer for a range comes from one load, the count line first and then the cut.
  // The child entry is this unit's to add, so it is read by name until it exists, and the tree type-checks before it does.
  test("the child's answer loads the document once for the count and the cut", async () => {
    const specifier = "@orbit/core/tool/pdf-child"
    const child: Partial<ChildEntry> = await import(specifier).then(
      (module: Partial<ChildEntry>) => ({ ...module }),
      () => ({}),
    )
    expect({ answer: typeof child.answer, load: typeof child.load }).toEqual({ answer: "function", load: "function" })
    const load = child.load!
    let loads = 0
    const counting: Load = (bytes, resource) => {
      loads++
      return load(bytes, resource)
    }
    const lines = await Effect.runPromise(Stream.runCollect(child.answer!(await makePdf(4), { first: 2, last: 3 }, counting)))

    expect(loads).toBe(1)
    expect(lines.map((item) => Object.keys(item))).toEqual([["total"], ["cut"]])
    expect(lines[0]).toEqual({ total: 4 })
    const cut = new Uint8Array(Buffer.from((lines[1] as { cut: string }).cut, "base64"))
    expect(await widths(cut)).toEqual([2, 3].map(pageWidth))
  })

  // Supporting: a range that starts past the last page gets the count line only, so the child exits without a cut the
  // reader would not use; an open range runs to the last page.
  test("the child answers only the count for a range past the end, and cuts an open range to the last page", async () => {
    const bytes = await makePdf(4)
    const answer = (range: { first: number; last?: number }) =>
      Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, range, PdfChild.load)))

    expect(await answer({ first: 5, last: 9 })).toEqual([{ total: 4 }])
    const open = await answer({ first: 3 })
    expect(open[0]).toEqual({ total: 4 })
    expect(await widths(new Uint8Array(Buffer.from((open[1] as { cut: string }).cut, "base64")))).toEqual(
      [3, 4].map(pageWidth),
    )

    // A document whose counted pages cannot be copied: the cut line is a refusal, not a child that dies.
    const uncopyable: typeof PdfChild.load = (source, resource) =>
      PdfChild.load(source, resource).pipe(
        Effect.map((loaded) => ({
          ...loaded,
          pages: { ...loaded.pages, nodes: loaded.pages.nodes.map(() => ({} as never)) },
        })),
      )
    expect(
      await Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, { first: 1, last: 2 }, uncopyable))),
    ).toEqual([{ total: 4 }, { refused: "corrupt" }])
  })

  // P3, row 3, forced: the child never writes its count line.
  it.effect("fails with timeout 10 s after the spawn when the count never comes, and ends the child", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const pulled = yield* Deferred.make<void>()
      const ended: Ended = { kills: 0, closed: false }
      yield* withReadTool(fakeChild(spawned, ended, { stdout: silentUntilPulled(pulled), exitCode: Effect.never }), (tool) =>
        Effect.gen(function* () {
          yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
          const read = yield* tool.read("three.pdf").pipe(Effect.forkChild)
          yield* awaitBeforeRead(pulled, read, "the reader waits for the count")
          yield* settle

          yield* TestClock.adjust("9999 millis")
          yield* settle
          expect({ done: read.pollUnsafe() !== undefined, ended: killed(ended), logs: tool.pdfLogs() }).toEqual(running)

          yield* TestClock.adjust("1 millis")
          yield* settleUntilDone(read)
          expect(read.pollUnsafe()).toBeDefined()
          const result = yield* Fiber.join(read)
          expect(result).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining("the PDF took too long to read") },
          })
          expect(killed(ended)).toBe(true)
          expect(tool.pdfLogs()).toHaveLength(1)
        }),
      )
    }),
  )

  // P4, row 4, forced: the real child counts, and a wrapper holds back everything it writes after its count line. The
  // count line itself is held for 5 s, so a cut deadline that starts at the spawn instead of at the count would end at
  // 120 s and fail the row at 124 s; one 10 s deadline for both phases would fail it at once.
  it.effect("gives the cut 120 s from the count line, then fails with timeout and ends the child", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const awaitingCut = yield* Deferred.make<void>()
      const ended: Ended = { kills: 0, closed: false }
      const holdAfterCount: Wrap = (host) => (command) => {
        if (!isPdfChild(command)) return host(command)
        return Effect.gen(function* () {
          const handle = yield* host(command)
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              ended.closed = true
            }),
          )
          // The whole of the child's stdout is read here, so it never blocks on a full pipe; only its first line is passed on.
          const received: Uint8Array[] = []
          const first = yield* Deferred.make<Uint8Array>()
          yield* Effect.forkScoped(
            handle.stdout.pipe(
              Stream.runForEach((chunk) => {
                received.push(chunk)
                const all = Buffer.concat(received)
                const end = all.indexOf(10)
                return end < 0 ? Effect.void : Deferred.succeed(first, all.subarray(0, end + 1)).pipe(Effect.asVoid)
              }),
              Effect.ignore,
            ),
          )
          yield* Deferred.succeed(spawned, undefined)
          const stdout = Stream.unwrap(
            Effect.gen(function* () {
              const count = yield* Deferred.await(first)
              yield* Deferred.await(release)
              return Stream.make(count).pipe(Stream.concat(silentUntilPulled(awaitingCut)))
            }),
          )
          return ChildProcessSpawner.makeHandle({
            ...handle,
            stdout,
            all: stdout,
            exitCode: Effect.never,
            kill: (options) =>
              Effect.sync(() => {
                ended.kills++
              }).pipe(Effect.andThen(handle.kill(options).pipe(Effect.ignore))),
          })
        })
      }
      yield* withReadTool(holdAfterCount, (tool) =>
        Effect.gen(function* () {
          yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
          const read = yield* tool.read("three.pdf", "1-2").pipe(Effect.forkChild)
          yield* awaitBeforeRead(spawned, read, "the child starts")
          yield* settle
          yield* TestClock.adjust("5 seconds")
          yield* settle
          expect({ done: read.pollUnsafe() !== undefined, ended: killed(ended), logs: tool.pdfLogs() }).toEqual(running)

          yield* Deferred.succeed(release, undefined)
          yield* awaitBeforeRead(awaitingCut, read, "the reader waits for the cut")
          yield* settle
          yield* TestClock.adjust("119 seconds")
          yield* settle
          expect({ done: read.pollUnsafe() !== undefined, ended: killed(ended), logs: tool.pdfLogs() }).toEqual(running)

          yield* TestClock.adjust("1 second")
          const result = yield* Fiber.join(read)
          expect(result).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining("the PDF took too long to read") },
          })
          expect(killed(ended)).toBe(true)
          expect(tool.pdfLogs()).toHaveLength(1)
        }),
      )
    }),
  )

  // P5 a, row 5: the child ends (137, as a kill by the system ends it) with no line. What it wrote to stderr never
  // reaches the error or the log.
  it.effect("fails with stopped when the child exits without its count line", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const ended: Ended = { kills: 0, closed: false }
      const stderr = Stream.make(new TextEncoder().encode("CHILD-STDERR-MARKER out of memory"))
      yield* withReadTool(fakeChild(spawned, ended, { stdout: Stream.empty, exitCode: Effect.succeed(137), stderr }), (tool) =>
        Effect.gen(function* () {
          yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
          const result = yield* tool.read("three.pdf")

          expect(yield* Deferred.isDone(spawned)).toBe(true)
          expect(result).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining("the PDF reader stopped before it finished") },
          })
          expect(JSON.stringify(result)).not.toContain("CHILD-STDERR-MARKER")
          expect(tool.pdfLogs()).toHaveLength(1)
          expect(tool.pdfLogs().join("\n")).not.toContain("CHILD-STDERR-MARKER")
        }),
      )
    }),
  )

  // Class 7, beside P5: the child cannot be started at all, because the system refuses the spawn or because the host
  // has no process spawner (the workerd profile puts EnvironmentUnavailable in the place of CrossSpawnSpawner). The
  // read fails as a reader that could not be started, not as one that stopped, with one log line, and the spawner's own
  // text reaches neither.
  it.effect("fails with unstarted when the child cannot be started, or the host can start no process", () =>
    Effect.gen(function* () {
      const hosts: Record<string, Wrap> = {
        refused: (host) => (command) =>
          isPdfChild(command)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "ChildProcess",
                  method: "spawn",
                  description: "SPAWN-ERROR-MARKER",
                }),
              )
            : host(command),
        "no spawner": () => EnvironmentUnavailable.spawner.spawn,
      }
      for (const [host, wrap] of Object.entries(hosts)) {
        for (const pages of [undefined, "1"]) {
          yield* withReadTool(wrap, (tool) =>
            Effect.gen(function* () {
              yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
              const result = yield* tool.read("three.pdf", pages)

              expect({ host, pages, result }).toMatchObject({
                result: {
                  status: "error",
                  error: { message: expect.stringContaining("the PDF reader could not be started on this host") },
                },
              })
              expect(JSON.stringify(result)).not.toContain("SPAWN-ERROR-MARKER")
              expect(JSON.stringify(result)).not.toContain("execution plane")
              expect({ host, pages, logs: tool.pdfLogs() }).toEqual({
                host,
                pages,
                logs: ["The PDF reader could not be started"],
              })
            }),
          )
        }
      }
    }),
  )

  // Coordinator decision (13 Dec): the PDF child is a process of this host, never of the Location's placement. A
  // Location placed on a memory-driver workspace reads the PDF's bytes through the driver, whose spawner refuses every
  // spawn, and the child that parses them starts through the host's spawner; the same PDF read by a local Location is
  // the control. Mutation: start the child through the Environment's spawner again, and the workspace rows fail.
  it.effect("a Location on a workspace reads a PDF whole and by range, as a local Location does", () =>
    Effect.gen(function* () {
      const bytes = yield* Effect.promise(() => makePdf(3))
      for (const placement of ["workspace", "local"]) {
        const spawns: ChildProcess.StandardCommand[] = []
        yield* withReadTool(
          recording(spawns),
          (tool) =>
            Effect.gen(function* () {
              yield* tool.put("doc.pdf", bytes)
              const whole = yield* tool.read("doc.pdf")
              expect({ placement, whole }).toMatchObject({ whole: { status: "completed", output: { type: "file" } } })
              if (whole.status === "completed") expect(decode(whole.output as never)).toEqual(bytes)

              const part = yield* tool.read("doc.pdf", "2-3")
              expect({ placement, part }).toMatchObject({
                part: { status: "completed", output: { pages: { first: 2, last: 3, total: 3 } } },
              })
              if (part.status === "completed")
                expect(yield* Effect.promise(() => widths(decode(part.output as never)))).toEqual([2, 3].map(pageWidth))
              expect({ placement, spawns: spawns.length }).toEqual({ placement, spawns: 2 })
            }),
          placement === "workspace" ? Environment.makeMemoryDriver() : undefined,
        )
      }
    }),
  )

  // P5 b, row 6: the count arrives, then the child exits 1 before the cut. No total is returned.
  it.effect("fails with stopped when the child exits after its count and before its cut", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const ended: Ended = { kills: 0, closed: false }
      yield* withReadTool(
        fakeChild(spawned, ended, { stdout: Stream.make(line({ total: 3 })), exitCode: Effect.succeed(1) }),
        (tool) =>
          Effect.gen(function* () {
            yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
            const result = yield* tool.read("three.pdf", "1")

            expect(yield* Deferred.isDone(spawned)).toBe(true)
            expect(result).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("the PDF reader stopped before it finished") },
            })
            expect(result).not.toHaveProperty("output")
            expect(tool.pdfLogs()).toHaveLength(1)
          }),
      )
    }),
  )

  // Class 7, supporting P5: a line that is not the answer the child owes at that point is a child that stopped, and a
  // refusal in the cut line is that refusal.
  it.effect("fails with stopped on a line that is not the answer owed, and with the refusal a cut line names", () =>
    Effect.gen(function* () {
      const cases = [
        { lines: [new TextEncoder().encode("not an answer\n")], pages: undefined, says: "stopped before it finished" },
        { lines: [line({ cut: "AA==" })], pages: undefined, says: "stopped before it finished" },
        { lines: [line({ total: 3 }), line({ total: 3 })], pages: "1", says: "stopped before it finished" },
        { lines: [line({ total: 3 }), line({ refused: "corrupt" })], pages: "1", says: "not a well-formed PDF" },
      ]
      for (const item of cases) {
        const spawned = yield* Deferred.make<void>()
        const ended: Ended = { kills: 0, closed: false }
        const child = fakeChild(spawned, ended, { stdout: Stream.fromIterable(item.lines), exitCode: Effect.succeed(0) })
        yield* withReadTool(child, (tool) =>
          Effect.gen(function* () {
            yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
            const result = yield* tool.read("three.pdf", item.pages)

            expect({ item, spawned: yield* Deferred.isDone(spawned), result }).toMatchObject({
              spawned: true,
              result: { status: "error", error: { message: expect.stringContaining(item.says) } },
            })
          }),
        )
      }
    }),
  )

  // P6, row 7, forced: the real child is held waiting for its input, and the Read is interrupted while it waits.
  it.effect("ends the real child within 5 s when the Read is interrupted", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      }
      let pid: number | undefined
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (pid !== undefined && alive(pid)) process.kill(pid)
        }),
      )
      // The child reads its request from stdin until the end, so a stdin that is open and never written holds it.
      const holdInput: Wrap = (host) => (command) => {
        if (!isPdfChild(command)) return host(command)
        return host(ChildProcess.make(command.command, command.args, { ...command.options, stdin: "pipe" })).pipe(
          Effect.map((handle) => {
            pid = handle.pid
            return ChildProcessSpawner.makeHandle({ ...handle, stdin: Sink.drain })
          }),
          Effect.tap(() => Deferred.succeed(spawned, undefined)),
        )
      }
      yield* withReadTool(holdInput, (tool) =>
        Effect.gen(function* () {
          yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
          const read = yield* tool.read("three.pdf").pipe(Effect.forkChild)
          yield* awaitBeforeRead(spawned, read, "the child starts")
          const child = pid!
          expect(alive(child)).toBe(true)

          yield* Fiber.interrupt(read)
          const gone = yield* Effect.promise(async () => {
            const deadline = Date.now() + 5_000
            while (Date.now() < deadline && alive(child)) await Bun.sleep(25)
            return !alive(child)
          })
          expect(gone).toBe(true)
        }),
      )
    }),
  )

  // P7, row 8: a cut line that runs past the stdout bound, refused with one log line. The fake child writes the bound
  // and 16 MiB more and then signals; a reader that checks as the output arrives has refused and stopped reading long
  // before.
  it.effect("refuses an answer longer than the stdout bound as too large, and ends the child", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>()
      const overrun = yield* Deferred.make<void>()
      const ended: Ended = { kills: 0, closed: false }
      const chunk = new Uint8Array(256 * 1024).fill(65)
      const chunks = Math.ceil((MAX_CUT_LINE + 16 * 1024 * 1024) / chunk.length)
      const stdout = Stream.make(line({ total: 1 })).pipe(
        Stream.concat(Stream.fromIterable(Array.from({ length: chunks }, () => chunk))),
        Stream.concat(Stream.unwrap(Deferred.succeed(overrun, undefined).pipe(Effect.as(Stream.never)))),
      )
      yield* withReadTool(fakeChild(spawned, ended, { stdout, exitCode: Effect.never }), (tool) =>
        Effect.gen(function* () {
          yield* tool.put("one.pdf", yield* Effect.promise(() => makePdf(1)))
          const read = yield* tool.read("one.pdf", "1").pipe(Effect.forkChild)
          yield* awaitBeforeRead(spawned, read, "the child starts")
          const first = yield* Effect.raceFirst(
            Fiber.join(read).pipe(Effect.map((result) => ({ refused: result }))),
            Deferred.await(overrun).pipe(Effect.as({ refused: "the reader read past the bound" })),
          )

          expect(first.refused).toMatchObject({
            status: "error",
            error: {
              message: expect.stringContaining(
                `Media exceeds ${ReadToolFileSystem.MAX_MEDIA_INGEST_BYTES} byte ingestion limit`,
              ),
            },
          })
          expect(killed(ended)).toBe(true)
          expect(tool.pdfLogs()).toHaveLength(1)
        }),
      )
    }),
  )

  // P8, rows 9 and 10: a page-tree node with /Kids but no /Type /Pages. The library counts none of its pages and a
  // viewer counts them all, so the read refuses it, whole and by range; the same tree typed as /Pages is one page.
  it.effect("refuses an untyped page-tree node that has kids, and reads the same tree typed", () =>
    Effect.gen(function* () {
      const page = "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 101 200] >>"
      const tree = (node: string) =>
        rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", node, page])
      yield* withReadTool(passThrough, (tool) =>
        Effect.gen(function* () {
          yield* tool.put("untyped.pdf", tree("<< /Parent 2 0 R /Kids [4 0 R] /Count 1 >>"))
          yield* tool.put("typed.pdf", tree("<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 >>"))

          for (const pages of [undefined, "1"]) {
            expect(yield* tool.read("untyped.pdf", pages)).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("the file is not a well-formed PDF") },
            })
          }
          expect(yield* tool.read("typed.pdf")).toMatchObject({ status: "completed", output: { type: "file" } })
          const part = yield* tool.read("typed.pdf", "1")
          expect(part).toMatchObject({ status: "completed", output: { pages: { first: 1, last: 1, total: 1 } } })
          if (part.status === "completed")
            expect(yield* Effect.promise(() => widths(decode(part.output as never)))).toEqual([101])
        }),
      )
    }),
  )

  // Review round 10, class 7: pages 1-20, the most one read asks for, inherit every inheritable key the root writes in
  // place. Each array or dictionary is copied once for the cut and every page names that copy by reference, which a
  // PDF reads as the value; /Rotate, a number, stays on each page. Mutation: set the source value on each page again,
  // so that each page gets a copy of its own (20 distinct values, none a reference, and a cut 20 times larger).
  it.effect("cuts pages 1-20 with one copy of each in-place value they inherit", () =>
    Effect.gen(function* () {
      const source = inheritedWidePdf(20_000)
      yield* withReadTool(passThrough, (tool) =>
        Effect.gen(function* () {
          yield* tool.put("inherit.pdf", source)
          const part = yield* tool.read("inherit.pdf", "1-20")
          expect(part).toMatchObject({ status: "completed", output: { pages: { first: 1, last: 20, total: 20 } } })
          if (part.status !== "completed") return
          const bytes = decode(part.output as never)
          const pages = (yield* Effect.promise(() => PDFDocument.load(bytes, { updateMetadata: false }))).getPages()
          const shared = (key: string) => {
            const values = [...new Set(pages.map((page) => page.node.get(PDFName.of(key))))]
            return { key, distinct: values.length, reference: values[0] instanceof PDFRef }
          }
          expect(["Resources", "MediaBox", "CropBox"].map(shared)).toEqual(
            ["Resources", "MediaBox", "CropBox"].map((key) => ({ key, distinct: 1, reference: true })),
          )
          expect(
            pages.map((page) => ({
              width: page.getWidth(),
              crop: page.getCropBox().width,
              rotate: page.getRotation().angle,
              direct: page.node.get(PDFName.of("Rotate")) instanceof PDFNumber,
              wide: page.node.Resources()?.lookup(PDFName.of("Wide"), PDFArray).size(),
            })),
          ).toEqual(Array.from({ length: 20 }, () => ({ width: 120, crop: 120, rotate: 90, direct: true, wide: 20_000 })))
          expect(bytes.length).toBeLessThan(source.length * 2)
        }),
      )
    }),
  )

  // Review round 11, class 7: whatever a page inherits, of any kind, the cut copies once for the whole range. Each kind
  // is written in place on the root under every inheritable key, so one row covers it under all four, and pages 1-20
  // are cut through Read. A reference names its one copy; a number, whose text is a few hundred bytes at most, stays
  // on each page; every other kind is registered once and each page names it by reference. A large value leaves the
  // cut under twice the source. Mutation: set a value that is neither an array nor a dictionary on each page again
  // (round 10's head); the stream, string, hex string, name and boolean rows fail (no reference, and a cut 20 times
  // larger).
  it.effect("cuts pages 1-20 with one copy of every kind of value they inherit, under each inheritable key", () =>
    Effect.gen(function* () {
      const large = 40_000
      const kinds = [
        { kind: "dictionary", value: `<< /Text <${noise(large, "hex")}> >>`, type: PDFDict },
        { kind: "array", value: `[<${noise(large, "hex")}>]`, type: PDFArray },
        { kind: "string", value: inPlaceValues.string(large), type: PDFString },
        { kind: "hex string", value: inPlaceValues["hex string"](large), type: PDFHexString },
        { kind: "name", value: inPlaceValues.name(large), type: PDFName },
        { kind: "stream", value: inPlaceValues.stream(large), type: PDFStream },
        { kind: "boolean", value: "true", type: PDFBool },
        { kind: "number", value: "90", type: PDFNumber },
        { kind: "reference", value: "23 0 R", objects: [`<${noise(large, "hex")}>`], type: PDFHexString },
      ]
      const keys = ["Resources", "MediaBox", "CropBox", "Rotate"]
      const results = yield* withReadTool(passThrough, (tool) =>
        Effect.forEach(kinds, (row) =>
          Effect.gen(function* () {
            const source = inheritingPdf(keys.map((key) => `/${key} ${row.value}`).join(" "), row.objects)
            const name = `inherit-${row.kind.replace(" ", "-")}.pdf`
            yield* tool.put(name, source)
            const part = yield* tool.read(name, "1-20")
            if (part.status !== "completed") return { kind: row.kind, status: part.status }
            const bytes = decode(part.output as never)
            const pages = (yield* Effect.promise(() => PDFDocument.load(bytes, { updateMetadata: false }))).getPages()
            const placed = keys.map((key) => {
              const values = pages.map((page) => page.node.get(PDFName.of(key)))
              return {
                key,
                distinct: new Set(values.map(String)).size,
                reference: values.every((value) => value instanceof PDFRef),
                type: pages.every((page) => page.node.lookup(PDFName.of(key)) instanceof row.type),
              }
            })
            const sized = row.value.length > large || row.objects !== undefined
            return { kind: row.kind, placed, small: !sized || bytes.length < source.length * 2 }
          }),
        ),
      )
      expect(results).toEqual(
        kinds.map((row) => ({
          kind: row.kind,
          placed: keys.map((key) => ({ key, distinct: 1, reference: row.kind !== "number", type: true })),
          small: true,
        })),
      )
    }),
  )

  // Review round 12, class 7: a page that holds an inheritable key as explicit null inherits it, as one that lacks the
  // key does. Each kind is written in place on the root under every inheritable key, page 1 holds all four as null, and
  // page 2's content streams take every object number the one-page cut gives out after its page (page 2 itself takes
  // the first). Read cuts page 1: each key must resolve to the root's value, and no content of page 2 rides along.
  // Mutation: fill the page before dropping the keys it inherits (round 11's head); every kind but the number gets
  // another page's stream, or null, in place of its value, and the stream's marker reaches the cut.
  it.effect("a page that holds an inheritable key as null inherits it, and the cut takes no other page's object", () =>
    Effect.gen(function* () {
      const kinds = [
        { kind: "dictionary", value: "<< /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>" },
        { kind: "array", value: "[0 0 150 200]" },
        { kind: "string", value: "(inherited)" },
        { kind: "hex string", value: "<696e686572697465>" },
        { kind: "name", value: "/Inherited" },
        { kind: "stream", value: "<< /Length 9 >>\nstream\ninherited\nendstream" },
        { kind: "boolean", value: "true" },
        { kind: "number", value: "90" },
        { kind: "reference", value: "25 0 R" },
      ]
      const keys = ["Resources", "MediaBox", "CropBox", "Rotate"]
      const marker = "SECRET-PAGE-TWO"
      const shown = (value: unknown) =>
        value instanceof PDFStream ? `stream ${Buffer.from(value.getContents()).toString()}` : String(value)
      const results = yield* withReadTool(passThrough, (tool) =>
        Effect.forEach(kinds, (row) =>
          Effect.gen(function* () {
            const source = rawPdf([
              "<< /Type /Catalog /Pages 2 0 R >>",
              `<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 ${keys.map((key) => `/${key} ${row.value}`).join(" ")} >>`,
              `<< /Type /Page /Parent 2 0 R ${keys.map((key) => `/${key} null`).join(" ")} >>`,
              `<< /Type /Page /Parent 2 0 R /Contents [${Array.from({ length: 20 }, (_, index) => `${index + 5} 0 R`).join(" ")}] >>`,
              ...Array.from({ length: 20 }, () => `<< /Length ${marker.length} >>\nstream\n${marker}\nendstream`),
              "<696e686572697465>",
            ])
            const name = `null-${row.kind.replace(" ", "-")}.pdf`
            yield* tool.put(name, source)
            const part = yield* tool.read(name, "1")
            if (part.status !== "completed") return { kind: row.kind, status: part.status }
            const bytes = decode(part.output as never)
            const root = (yield* Effect.promise(() => PDFDocument.load(source, { updateMetadata: false }))).catalog.Pages()
            const pages = (yield* Effect.promise(() => PDFDocument.load(bytes, { updateMetadata: false }))).getPages()
            return {
              kind: row.kind,
              pages: pages.length,
              values: keys.map((key) => ({
                key,
                held: root.lookup(PDFName.of(key)) !== undefined,
                same: shown(pages[0].node.lookup(PDFName.of(key))) === shown(root.lookup(PDFName.of(key))),
              })),
              marker: Buffer.from(bytes).includes(marker),
            }
          }),
        ),
      )
      expect(results).toEqual(
        kinds.map((row) => ({
          kind: row.kind,
          pages: 1,
          values: keys.map((key) => ({ key, held: true, same: true })),
          marker: false,
        })),
      )
    }),
  )

  // P9, row 12, and the coordinator decision of 13 Dec: every page and page-tree node must name as its /Parent the node
  // that lists it, and the root must name none. A page or a root whose chain loops, passes through a plain dictionary
  // or a node outside the tree, is missing or names a missing object is refused in the count line, before any cut,
  // whole and by range (FU-M3-188: each of these used to count and then fail the cut, or leave a page uncounted). The
  // control is the same page whose parent is the root. Mutations: drop the parent check (every refused row but the
  // plain-dictionary root is read); drop the root's (the three root rows are read).
  it.effect("refuses a page or a root whose parent is not the node that lists it at count time, before any cut", () =>
    Effect.gen(function* () {
      const tree = (page: string, ...rest: string[]) =>
        rawPdf([
          "<< /Type /Catalog /Pages 2 0 R >>",
          "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
          `<< /Type /Page ${page} /MediaBox [0 0 10 10] >>`,
          ...rest,
        ])
      const rooted = (root: string, ...rest: string[]) =>
        rawPdf([
          "<< /Type /Catalog /Pages 2 0 R >>",
          `<< ${root} /Kids [3 0 R] /Count 1 >>`,
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
          ...rest,
        ])
      // `length` page-tree nodes outside the tree from object 4 on, each the parent of the one before; the last one's
      // parent is the root.
      const detachedChain = (length: number) =>
        Array.from(
          { length },
          (_, step) => `<< /Type /Pages /Kids [] /Count 0 /Parent ${step + 1 === length ? 2 : 5 + step} 0 R >>`,
        )
      const refused = {
        // The root is its own parent; its parent is a plain dictionary, or a page-tree node outside the tree.
        "root-self.pdf": rooted("/Type /Pages /Parent 2 0 R"),
        "root-plain.pdf": rooted("/Type /Pages /Parent 4 0 R", "<< /Foo 1 >>"),
        "root-detached.pdf": rooted("/Type /Pages /Parent 4 0 R", "<< /Type /Pages /Kids [] /Count 0 >>"),
        // The root is a plain dictionary, or a page with no parent.
        "plain-root.pdf": rooted(""),
        "page-root.pdf": rawPdf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Page /MediaBox [0 0 10 10] >>"]),
        // The page's parent is a page-tree node outside the tree whose own parent is the root, and the same at the end
        // of 100,000 such nodes (about 9 MB): the library's climb up that chain overflowed its stack.
        "detached-up.pdf": tree("/Parent 4 0 R", ...detachedChain(1)),
        "detached-chain.pdf": tree("/Parent 4 0 R", ...detachedChain(100_000)),
        // The page is its own parent.
        "self.pdf": tree("/Parent 3 0 R"),
        // The page's parent is the root, but it is listed by a node below the root.
        "skips.pdf": rawPdf([
          "<< /Type /Catalog /Pages 2 0 R >>",
          "<< /Type /Pages /Kids [4 0 R] /Count 1 >>",
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>",
          "<< /Type /Pages /Parent 2 0 R /Kids [3 0 R] /Count 1 >>",
        ]),
        // A page and a node that are each other's parent.
        "pair.pdf": tree("/Parent 4 0 R", "<< /Type /Pages /Kids [3 0 R] /Count 1 /Parent 3 0 R >>"),
        // Two page-tree nodes that are each other's parent.
        "nodes.pdf": tree(
          "/Parent 4 0 R",
          "<< /Type /Pages /Kids [3 0 R] /Count 1 /Parent 5 0 R >>",
          "<< /Type /Pages /Kids [4 0 R] /Count 1 /Parent 4 0 R >>",
        ),
        // A plain dictionary, alone and with the root as its own parent.
        "plain.pdf": tree("/Parent 4 0 R", "<< /Foo 1 >>"),
        "plain-up.pdf": tree("/Parent 4 0 R", "<< /Parent 2 0 R >>"),
        // A page-tree node outside the tree, with no parent of its own.
        "detached.pdf": tree("/Parent 4 0 R", "<< /Type /Pages /Kids [] /Count 0 >>"),
        // No parent, and a parent that names an object the file does not hold.
        "orphan.pdf": tree(""),
        "dangling.pdf": tree("/Parent 9 0 R"),
      }
      for (const [name, bytes] of Object.entries({ ...refused, "rooted.pdf": tree("/Parent 2 0 R") })) {
        for (const pages of [undefined, "1"]) {
          const spawns: ChildProcess.StandardCommand[] = []
          const written: Uint8Array[] = []
          yield* withReadTool(teeing(spawns, written), (tool) =>
            Effect.gen(function* () {
              yield* tool.put(name, bytes)
              const result = yield* tool.read(name, pages)
              const lines = answerLines(written)

              expect(spawns).toHaveLength(1)
              if (name === "rooted.pdf") {
                expect({ name, pages, result }).toMatchObject({ result: { status: "completed" } })
                expect(lines[0]).toEqual({ total: 1 })
                expect(lines.slice(1).map((line) => Object.keys(line))).toEqual(pages === undefined ? [] : [["cut"]])
                return
              }
              expect({ name, pages, result }).toMatchObject({
                result: { status: "error", error: { message: expect.stringContaining("the file is not a well-formed PDF") } },
              })
              expect({ name, pages, lines }).toEqual({ name, pages, lines: [{ refused: "corrupt" }] })
            }),
          )
        }
      }
      // The child's own answer, run in this process, refuses each of them the same way, whole and by range.
      for (const [name, bytes] of Object.entries(refused)) {
        for (const range of [undefined, { first: 1 }]) {
          const lines = yield* Stream.runCollect(PdfChild.answer(bytes, range, PdfChild.load))
          expect({ name, range, lines }).toEqual({ name, range, lines: [{ refused: "corrupt" }] })
        }
      }
    }),
    CORE_STALL_LIMIT,
  )

  // Coordinator decision (13 Dec): the walk stops at a depth of its own. A page MAX_NESTING levels below the
  // root is read by range; one level further is refused, and the cut never runs. Mutation: drop the depth bound.
  it.effect("reads a page tree as deep as the walk goes, and refuses one level deeper", () =>
    Effect.gen(function* () {
      for (const depth of [PdfChild.MAX_NESTING, PdfChild.MAX_NESTING + 1]) {
        const written: Uint8Array[] = []
        yield* withReadTool(teeing([], written), (tool) =>
          Effect.gen(function* () {
            yield* tool.put("deep.pdf", pageTreePdf(depth, false))
            const result = yield* tool.read("deep.pdf", "1")
            if (depth === PdfChild.MAX_NESTING) {
              expect({ depth, result }).toMatchObject({ result: { status: "completed", output: { pages: { total: depth } } } })
              return
            }
            expect({ depth, lines: answerLines(written) }).toEqual({ depth, lines: [{ refused: "corrupt" }] })
          }),
        )
      }
    }),
    CORE_STALL_LIMIT,
  )

  // Coordinator decision (13 Dec, after review round 4), class 7: the same limit holds for arrays and dictionaries
  // written in place. A file that holds one nested deeper than MAX_NESTING, in any object, is refused in the count line,
  // whole and by range, and the cut never runs; one at the limit is counted, and a range is cut from it. Each place a
  // page reaches such a value from (in place, in arrays, dictionaries or both in turn; an object it names; a form
  // XObject's stream dictionary; what it inherits; an object inside an object stream) and an object no page names, at
  // the limit and one past it, plus the reviewer's file with 12,000 nested arrays in its first page: before, that was
  // counted, and every range that held the first page was refused. Mutation: drop the nesting check (every case one
  // past the limit and the reviewer's file are counted).
  it.effect("refuses a value nested deeper than the limit whole and by range, and cuts a range from one at the limit", () =>
    Effect.gen(function* () {
      const limit = PdfChild.MAX_NESTING
      // Two pages; the first holds `page`, the root holds `root`, and `rest` follows from object 5 on.
      const file = (page: string, root = "", ...rest: string[]) =>
        rawPdf([
          "<< /Type /Catalog /Pages 2 0 R >>",
          `<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2${root} >>`,
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 101 200]${page} >>`,
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 102 200] >>",
          ...rest,
        ])
      // An object stream that holds object 6.
      const objectStream = (body: string) => {
        const content = `6 0 ${body}`
        return `<< /Type /ObjStm /N 1 /First 4 /Length ${content.length} >>\nstream\n${content}\nendstream`
      }
      // Each case holds a value `depth` levels deep, counted from the object that holds it.
      const cases = {
        "page-array": (depth: number) => file(` /Deep ${nested("array", depth - 1)}`),
        "page-dict": (depth: number) => file(` /Deep ${nested("dict", depth - 1)}`),
        "page-mixed": (depth: number) => file(` /Deep ${nested("mixed", depth - 1)}`),
        "named-object": (depth: number) => file(" /Deep 5 0 R", "", nested("dict", depth)),
        "form-stream": (depth: number) =>
          file(
            " /Resources << /XObject << /Fm 5 0 R >> >>",
            "",
            `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Length 3 /Deep ${nested("array", depth - 1)} >>\nstream\nq Q\nendstream`,
          ),
        inherited: (depth: number) => file("", ` /Resources ${nested("dict", depth - 1)}`),
        "object-stream": (depth: number) => file(" /Deep 6 0 R", "", objectStream(nested("mixed", depth))),
        unnamed: (depth: number) => file("", "", nested("array", depth)),
      }
      const files = Object.entries(cases).flatMap(([name, make]) => [
        { name: `${name}-at.pdf`, bytes: make(limit), counted: true },
        { name: `${name}-past.pdf`, bytes: make(limit + 1), counted: false },
      ])
      files.push({ name: "reviewer.pdf", bytes: file(` /Deep ${nested("array", 12_000)}`), counted: false })
      for (const entry of files) {
        for (const pages of [undefined, "1"]) {
          const written: Uint8Array[] = []
          yield* withReadTool(teeing([], written), (tool) =>
            Effect.gen(function* () {
              yield* tool.put(entry.name, entry.bytes)
              const result = yield* tool.read(entry.name, pages)
              const lines = answerLines(written)
              if (!entry.counted) {
                expect({ name: entry.name, pages, result }).toMatchObject({
                  result: { status: "error", error: { message: expect.stringContaining("the file is not a well-formed PDF") } },
                })
                expect({ name: entry.name, pages, lines }).toEqual({ name: entry.name, pages, lines: [{ refused: "corrupt" }] })
                return
              }
              expect({ name: entry.name, pages, total: lines[0] }).toEqual({ name: entry.name, pages, total: { total: 2 } })
              if (pages === undefined) {
                expect({ name: entry.name, result }).toMatchObject({ result: { status: "completed", output: { type: "file" } } })
                return
              }
              expect({ name: entry.name, result }).toMatchObject({
                result: { status: "completed", output: { pages: { first: 1, last: 1, total: 2 } } },
              })
              if (result.status === "completed")
                expect({ name: entry.name, widths: yield* Effect.promise(() => widths(decode(result.output as never))) }).toEqual({
                  name: entry.name,
                  widths: [101],
                })
            }),
          )
        }
      }
      // The child's own answer, run in this process, gives the same lines, whole and for each range.
      for (const entry of files) {
        for (const range of [undefined, { first: 1, last: 1 }, { first: 1 }]) {
          const lines = yield* Stream.runCollect(PdfChild.answer(entry.bytes, range, PdfChild.load))
          const expected = !entry.counted ? [["refused"]] : range === undefined ? [["total"]] : [["total"], ["cut"]]
          expect({ name: entry.name, range, lines: lines.map((line) => Object.keys(line)) }).toEqual({
            name: entry.name,
            range,
            lines: expected,
          })
        }
      }
    }),
    CORE_STALL_LIMIT,
  )

  // Supporting, for the same decision: the cut fills the arrays and dictionaries it copies in its own loop, so a value
  // at the limit costs it no more call stack than a shallow one. Measured as the deepest call stack under which the cut
  // clones an array or a dictionary, for a page that holds a value nested 10 levels and one nested to the limit.
  // Mutation: copy the values in place recursively (the deep page's clones run thousands of frames deeper).
  test("the cut copies a value nested to the limit on no more call stack than a shallow one", async () => {
    const deepest = async (depth: number) => {
      const bytes = rawPdf([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 101 200] /Deep ${nested("mixed", depth - 1)} >>`,
      ])
      const frames: number[] = []
      const spies = [PDFArray.prototype, PDFDict.prototype].map((prototype) => {
        const clone = prototype.clone
        return spyOn(prototype, "clone").mockImplementation(function (this: never, ...args: never[]) {
          frames.push(new globalThis.Error().stack!.split("\n").length)
          return (clone as (...args: never[]) => never).apply(this, args)
        })
      })
      const limit = globalThis.Error.stackTraceLimit
      globalThis.Error.stackTraceLimit = Number.POSITIVE_INFINITY
      const lines = await Effect.runPromise(
        Stream.runCollect(PdfChild.answer(bytes, { first: 1 }, PdfChild.load)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              globalThis.Error.stackTraceLimit = limit
              spies.forEach((spy) => spy.mockRestore())
            }),
          ),
        ),
      )
      expect(lines.map((line) => Object.keys(line))).toEqual([["total"], ["cut"]])
      expect(frames.length).toBeGreaterThan(depth / 2)
      return Math.max(...frames)
    }
    const shallow = await deepest(10)
    const deep = await deepest(PdfChild.MAX_NESTING)
    expect({ shallow, deep: deep - shallow < 20 }).toEqual({ shallow, deep: true })
  })

  // Coordinator decision (13 Dec): the count and the cut share one walk. 2,000 page trees from a fixed seed, with loops,
  // nodes outside the tree, wrong parents and chains of up to 20,000 nodes, go through the child's own answer whole and
  // for every page range, in a child process with a deadline: a counted tree is cut, for every range, into exactly the
  // pages of that range in order (inherited sizes included) and holds no other page or page-tree node anywhere, and a
  // refused tree is refused for a range too. Both kinds must be common, and so must the counted trees that name a page
  // outside the tree, a page or node of the tree, a long chain of nodes or a long chain of plain dictionaries from a
  // page: those are the ones the library's own copy of a page cannot cut, or cuts with other pages in it. Mutations:
  // cut the pages the library's walk finds, with its copy (fixture's mismatches name the annotation and chain cases);
  // copy each reference where it is met (the 20,000-link plain chains overflow the stack); copy a page node written in
  // place (the cut holds a page it was not asked for). After review round 4, some trees also hold a value of arrays,
  // dictionaries or both nested in place, 2, 10, MAX_NESTING, one more, or 12,000 levels deep, in a page, a page-tree
  // node, an object a page names or one nothing names: past the limit the tree is refused, whatever else it holds, and
  // a tree that holds nothing else wrong is counted and cut at the limit. Mutation: drop the nesting check (the fixture's
  // mismatches name the trees one level past the limit and 12,000 deep). Every answer, the count and a cut together,
  // comes well within the count's own deadline: the time is one answer's, as one read gives it, not the sum of the up
  // to twelve answers a tree is asked for.
  test("for 2,000 generated page trees the count is the number of pages every range can cut", async () => {
    const result = await runProgram([process.execPath, fixtureFile("pdf-trees.ts"), "20261213", "2000"])
    expect(result.exitCode).toBe(0)
    const report = JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!)
    expect(report.mismatches).toEqual([])
    expect(report.cases).toBe(2000)
    expect(Math.min(report.counted, report.refused)).toBeGreaterThan(500)
    expect(report.ranges).toBeGreaterThan(2000)
    for (const kind of ["annotation-to-detached-page", "referenced-chain", "reference-to-page", "referenced-plain-chain"])
      expect({ kind, counted: report.kinds[kind].counted > 50 }).toEqual({ kind, counted: true })
    const limit = PdfChild.MAX_NESTING
    for (const depth of [2, 10, limit])
      expect({ depth, counted: report.nesting[depth].counted > 10 }).toEqual({ depth, counted: true })
    for (const depth of [limit + 1, 12_000])
      expect({ depth, ...report.nesting[depth], refused: report.nesting[depth].refused > 20 }).toEqual({
        depth,
        counted: 0,
        refused: true,
      })
    expect(report.slowestMs).toBeGreaterThan(0)
    expect(report.slowestMs).toBeLessThan(Duration.toMillis(Pdf.COUNT_DEADLINE))
  }, CORE_STALL_LIMIT)

  // Supporting, for the cut's copy: a page keeps what it inherits from the node above it; an annotation that names
  // another page of the range names that page's copy; a content stream keeps its bytes, and an object its dictionary
  // names is copied with it; a reference to an object the file does not hold is kept, not refused; and a cut page
  // brings no other page of the source along through its /Parent. Mutations: drop the inherited entries; leave the
  // pages' own references unmapped; copy a stream without following its dictionary; copy a missing object (the cut is
  // refused). The /Parent and every other way to name a page are the next row's.
  test("a cut page keeps what it inherits, links to the cut's own pages, and leaves the rest of the source behind", async () => {
    // Random bytes, so that the object streams of the cut cannot compress them away.
    const heavy = Buffer.from(crypto.getRandomValues(new Uint8Array(100_000))).toString("hex")
    const bytes = rawPdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 150 200] /Rotate 90 >>",
      "<< /Type /Page /Parent 2 0 R /Annots [6 0 R] /Contents 7 0 R >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 200] /Missing 99 0 R >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 130 200] /Heavy <${heavy}> >>`,
      "<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /Dest [4 0 R /Fit] >>",
      "<< /Length 9 /Extra 8 0 R >>\nstream\nBT ET q Q\nendstream",
      "<< /Marker 42 >>",
    ])
    const [count, line] = await Effect.runPromise(
      Stream.runCollect(PdfChild.answer(bytes, { first: 1, last: 2 }, PdfChild.load)),
    )
    expect(count).toEqual({ total: 3 })
    const cut = new Uint8Array(Buffer.from((line as { cut: string }).cut, "base64"))
    expect(await widths(cut)).toEqual([150, 120])
    expect(cut.length).toBeLessThan(10_000)
    const document = await PDFDocument.load(cut, { updateMetadata: false })
    const [first, second] = document.getPages()
    // A number the pages inherit, such as /Rotate, is written on each page itself.
    expect([first, second].map((page) => page.node.get(PDFName.of("Rotate")))).toEqual([
      PDFNumber.of(90),
      PDFNumber.of(90),
    ])
    const annotation = first.node.Annots()!.lookup(0, PDFDict)
    expect(annotation.lookup(PDFName.of("Dest"), PDFArray).get(0)).toBe(second.ref)
    const contents = first.node.lookup(PDFName.of("Contents"), PDFStream)
    expect(Buffer.from(contents.getContents()).toString("latin1")).toBe("BT ET q Q")
    expect(contents.dict.lookup(PDFName.of("Extra"), PDFDict).get(PDFName.of("Marker"))).toEqual(PDFNumber.of(42))
    expect(second.node.get(PDFName.of("Missing"))).toBeInstanceOf(PDFRef)
    expect(second.node.lookup(PDFName.of("Missing"))).toBeUndefined()
  })

  // Supporting, for the cut's copy, through Read: a page takes an attribute it does not hold from the nearest node above
  // it that holds one, however far up, and an explicit null in a page's dictionary, or in a dictionary written in it,
  // stays null. Mutations: look only at the node that lists the page (the root's MediaBox is lost); read a dictionary
  // entry without keeping its null (the cut is refused as corrupt).
  it.effect("a cut page inherits from any node above it, and keeps an explicit null", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put(
        "inherits.pdf",
        rawPdf([
          "<< /Type /Catalog /Pages 2 0 R >>",
          "<< /Type /Pages /Kids [3 0 R] /Count 2 /MediaBox [0 0 150 200] /Rotate 90 >>",
          "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R 5 0 R] /Count 2 /Rotate 180 >>",
          "<< /Type /Page /Parent 3 0 R /Kept null /Info << /Inner null >> >>",
          "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 120 200] /Rotate 270 >>",
        ]),
      )
      const content = yield* read("inherits.pdf", range(1, 2))
      expect(content).toMatchObject({ mime: "application/pdf", pages: { first: 1, last: 2, total: 2 } })
      const document = yield* Effect.promise(() => PDFDocument.load(decode(content), { updateMetadata: false }))
      const [first, second] = document.getPages()
      // The MediaBox comes from the root, past a node that holds none; the Rotate from the nearer node.
      expect(first.getWidth()).toBe(150)
      expect(first.getRotation().angle).toBe(180)
      expect(second.getWidth()).toBe(120)
      expect(second.getRotation().angle).toBe(270)
      expect(first.node.get(PDFName.of("Kept"), true)).toBe(PDFNull)
      expect(first.node.lookup(PDFName.of("Info"), PDFDict).get(PDFName.of("Inner"), true)).toBe(PDFNull)
    }),
  )

  // Coordinator decision (13 Dec, round 3): a cut holds the pages asked for and nothing of any other page. Every way a
  // copied page can name an object (a private dictionary, an annotation's page, a link, an action, a form XObject's
  // dictionary, an entry inherited from the root, a plain dictionary in between, an untyped node with kids) crossed
  // with every kind of page object it can name (a page of the tree outside the range, a page of the range, the page
  // itself, the root, an inner node, a page or a node outside the tree, a page written in place). The heavy pages are
  // 200 KB each. Each cell is read through Read and by the child's own answer in this process, with the same bytes; the
  // cut holds exactly its two pages and one page-tree node anywhere, and the spot that named the object holds null or
  // the copy of the range's page. Mutations: follow a reference to a page node (t1, t4, t5, t6, t8 fail); copy a page
  // node written in place (t7 fails); check for a page node before the range's own pages (t2, t3 fail).
  it.effect(
    "a cut holds only the pages asked for, whatever names another page",
    () =>
      Effect.gen(function* () {
        const { put, read } = yield* fixture
        const heavy = `<${Buffer.from(crypto.getRandomValues(new Uint8Array(100_000))).toString("hex")}>`
        const name = PDFName.of
        const surfaces: Record<
          string,
          {
            page?: (target: string) => string
            root?: (target: string) => string
            object?: (target: string) => string
            at: (node: PDFDict) => unknown
          }
        > = {
          "private dictionary": {
            page: (target) => `/PieceInfo << /X << /P ${target} >> >>`,
            at: (node) => node.lookup(name("PieceInfo"), PDFDict).lookup(name("X"), PDFDict).get(name("P"), true),
          },
          "annotation's page": {
            page: () => "/Annots [10 0 R]",
            object: (target) => `<< /Type /Annot /Subtype /Text /Rect [0 0 1 1] /P ${target} >>`,
            at: (node) => node.lookup(name("Annots"), PDFArray).lookup(0, PDFDict).get(name("P"), true),
          },
          "link destination": {
            page: () => "/Annots [10 0 R]",
            object: (target) => `<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /Dest [${target} /Fit] >>`,
            at: (node) => node.lookup(name("Annots"), PDFArray).lookup(0, PDFDict).lookup(name("Dest"), PDFArray).get(0),
          },
          "page action": {
            page: (target) => `/AA << /O << /S /GoTo /D [${target} /Fit] >> >>`,
            at: (node) => node.lookup(name("AA"), PDFDict).lookup(name("O"), PDFDict).lookup(name("D"), PDFArray).get(0),
          },
          "form XObject's dictionary": {
            page: () => "/Resources << /XObject << /Fm 10 0 R >> >>",
            object: (target) =>
              `<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Length 3 /Orbit ${target} >>\nstream\nq Q\nendstream`,
            at: (node) =>
              node
                .lookup(name("Resources"), PDFDict)
                .lookup(name("XObject"), PDFDict)
                .lookup(name("Fm"), PDFStream)
                .dict.get(name("Orbit"), true),
          },
          "entry inherited from the root": {
            root: (target) => `/Resources << /Orbit ${target} >>`,
            at: (node) => node.lookup(name("Resources"), PDFDict).get(name("Orbit"), true),
          },
          "plain dictionary between": {
            page: () => "/PieceInfo 10 0 R",
            object: (target) => `<< /Next ${target} >>`,
            at: (node) => node.lookup(name("PieceInfo"), PDFDict).get(name("Next"), true),
          },
          "untyped node with kids": {
            page: () => "/PieceInfo << /X 10 0 R >>",
            object: (target) => `<< /Kids [${target}] >>`,
            at: (node) =>
              node.lookup(name("PieceInfo"), PDFDict).lookup(name("X"), PDFDict).lookup(name("Kids"), PDFArray).get(0),
          },
        }
        // What each target is, and where it lands in a cut of pages 1 and 2: null, or that page of the cut.
        const targets: Record<string, { spelling: string; lands: "null" | number }> = {
          "a page of the tree outside the range": { spelling: "6 0 R", lands: "null" },
          "another page of the range": { spelling: "4 0 R", lands: 1 },
          "the page itself": { spelling: "3 0 R", lands: 0 },
          "the root": { spelling: "2 0 R", lands: "null" },
          "an inner node": { spelling: "5 0 R", lands: "null" },
          "a page outside the tree": { spelling: "7 0 R", lands: "null" },
          "a page written in place": { spelling: `<< /Type /Page /MediaBox [0 0 1 1] /Heavy ${heavy} >>`, lands: "null" },
          "a node outside the tree": { spelling: "8 0 R", lands: "null" },
        }
        const cells: unknown[] = []
        const expected: unknown[] = []
        for (const [surfaceName, surface] of Object.entries(surfaces)) {
          for (const [targetName, target] of Object.entries(targets)) {
            const cell = { surface: surfaceName, target: targetName }
            const bytes = rawPdf([
              "<< /Type /Catalog /Pages 2 0 R >>",
              `<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 ${surface.root?.(target.spelling) ?? ""} >>`,
              `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 101 200] ${surface.page?.(target.spelling) ?? ""} >>`,
              "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 102 200] >>",
              "<< /Type /Pages /Parent 2 0 R /Kids [6 0 R] /Count 1 >>",
              `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 103 200] /Heavy ${heavy} >>`,
              `<< /Type /Page /MediaBox [0 0 1 1] /Heavy ${heavy} >>`,
              "<< /Type /Pages /Kids [9 0 R] /Count 1 >>",
              `<< /Type /Page /Parent 8 0 R /MediaBox [0 0 1 1] /Heavy ${heavy} >>`,
              surface.object?.(target.spelling) ?? "<< >>",
            ])
            const lines = yield* Stream.runCollect(PdfChild.answer(bytes, { first: 1, last: 2 }, PdfChild.load))
            const cut = new Uint8Array(Buffer.from((lines[1] as { cut: string }).cut, "base64"))
            yield* put("cell.pdf", bytes)
            const viaRead = decode(yield* read("cell.pdf", range(1, 2)))
            const document = yield* Effect.promise(() => PDFDocument.load(cut, { updateMetadata: false }))
            const pages = document.getPages()
            const landed = surface.at(pages[0].node)
            cells.push({
              ...cell,
              count: lines[0],
              sameAsRead: Buffer.from(viaRead).equals(Buffer.from(cut)),
              widths: pages.map((page) => page.getWidth()),
              nodes: yield* Effect.promise(() => pageNodes(cut)),
              small: cut.length < 10_000,
              landed: landed === PDFNull ? "null" : pages.findIndex((page) => page.ref === landed),
            })
            expected.push({
              ...cell,
              count: { total: 3 },
              sameAsRead: true,
              widths: [101, 102],
              nodes: { leaves: 2, trees: 1 },
              small: true,
              landed: target.lands,
            })
          }
        }
        expect(cells).toHaveLength(64)
        expect(cells).toEqual(expected)
      }),
    CORE_STALL_LIMIT,
  )

  // Coordinator decision (13 Dec, round 3), the stream copy: a page drawn with pdf-lib in Helvetica, with a form XObject
  // made from a Courier page and an image whose soft mask is a stream of its own, cut on its own through Read and by the
  // child's answer in this process (the same bytes). The cut page's content streams are the source's byte for byte,
  // its font is Helvetica, the form's font is Courier and the form's content is the source's, and the image's soft mask
  // has the source's bytes. Mutation: copy a stream without following its dictionary (the form's font and the image's
  // mask name the cut's objects of the same numbers, which are other objects).
  it.effect("a cut page keeps its content, and its form XObject and image keep what their dictionaries name", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      const source = yield* Effect.promise(async () => {
        const form = await PDFDocument.create({ updateMetadata: false })
        form.addPage([60, 60]).drawText("form", { font: await form.embedFont(StandardFonts.Courier), size: 10 })
        const document = await PDFDocument.create({ updateMetadata: false })
        const helvetica = await document.embedFont(StandardFonts.Helvetica)
        // Saved first: a font is written into its document only when the document is saved.
        const [embedded] = await document.embedPdf(await form.save(), [0])
        document.addPage([101, 200]).drawText("one", { font: helvetica, size: 10 })
        const page = document.addPage([102, 200])
        page.drawText("two", { font: helvetica, size: 10 })
        page.drawPage(embedded, { x: 10, y: 10 })
        const gray = { Type: "XObject", Subtype: "Image", Width: 2, Height: 2, ColorSpace: "DeviceGray", BitsPerComponent: 8 }
        const mask = document.context.register(document.context.flateStream(new Uint8Array([0, 128, 255, 64]), gray))
        const image = document.context.flateStream(new Uint8Array([1, 2, 3, 4]), { ...gray, SMask: mask })
        page.node.setXObject(PDFName.of("Im"), document.context.register(image))
        return new Uint8Array(await document.save())
      })
      const lines = yield* Stream.runCollect(PdfChild.answer(source, { first: 2, last: 2 }, PdfChild.load))
      expect(lines[0]).toEqual({ total: 2 })
      const cut = new Uint8Array(Buffer.from((lines[1] as { cut: string }).cut, "base64"))
      yield* put("drawn.pdf", source)
      expect(Buffer.from(decode(yield* read("drawn.pdf", range(2)))).equals(Buffer.from(cut))).toBe(true)

      const [before, after] = yield* Effect.promise(() =>
        Promise.all([source, cut].map((bytes) => PDFDocument.load(bytes, { updateMetadata: false }))),
      )
      const hex = (stream: PDFStream) => Buffer.from(stream.getContents()).toString("hex")
      const fonts = (resources: PDFDict) =>
        resources
          .lookup(PDFName.of("Font"), PDFDict)
          .values()
          .map((font) => String(resources.context.lookup(font, PDFDict).get(PDFName.of("BaseFont"))))
      const drawn = (node: PDFDict) => {
        const contents = node.lookup(PDFName.of("Contents"))
        const resources = node.lookup(PDFName.of("Resources"), PDFDict)
        const objects = resources.lookup(PDFName.of("XObject"), PDFDict)
        const streams = objects.values().map((item) => objects.context.lookup(item, PDFStream))
        return {
          contents: (contents instanceof PDFArray ? contents.asArray() : [contents]).map((item) =>
            hex(node.context.lookup(item, PDFStream)),
          ),
          fonts: fonts(resources),
          forms: streams
            .filter((stream) => String(stream.dict.get(PDFName.of("Subtype"))) === "/Form")
            .map((form) => ({ contents: hex(form), fonts: fonts(form.dict.lookup(PDFName.of("Resources"), PDFDict)) })),
          mask: hex(objects.lookup(PDFName.of("Im"), PDFStream).dict.lookup(PDFName.of("SMask"), PDFStream)),
        }
      }
      const expected = drawn(before.getPages()[1].node)
      expect(expected.fonts).toEqual(["/Helvetica"])
      expect(expected.forms.map((form) => form.fonts)).toEqual([["/Courier"]])
      expect(drawn(after.getPages()[0].node)).toEqual(expected)
    }),
  )

  // P12, row 15: the child starts from an absolute program, in the temporary folder, and is given bytes, never a path.
  it.effect("starts the child from an absolute program in the temporary folder, with no project path", () =>
    Effect.gen(function* () {
      const spawns: ChildProcess.StandardCommand[] = []
      yield* withReadTool(recording(spawns), (tool) =>
        Effect.gen(function* () {
          yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
          expect(yield* tool.read("three.pdf", "1")).toMatchObject({ status: "completed" })

          expect(spawns).toHaveLength(1)
          const command = spawns[0]
          const real = yield* Effect.promise(() => fs.realpath(tool.directory))
          expect(path.isAbsolute(command.command)).toBe(true)
          expect(command.options.cwd).toBeDefined()
          expect(yield* Effect.promise(() => fs.realpath(command.options.cwd!))).toBe(
            yield* Effect.promise(() => fs.realpath(os.tmpdir())),
          )
          const spelled = [tool.directory, real, "three.pdf"].map((part) => part.toLowerCase())
          const argv = [command.command, ...command.args, ...Object.values(command.options.env ?? {})].map((part) =>
            String(part).toLowerCase(),
          )
          expect(argv.filter((part) => spelled.some((item) => part.includes(item)))).toEqual([])
          // Its environment is the variable that sends it to the PDF entry and nothing of this process's.
          expect({ env: command.options.env, extendEnv: command.options.extendEnv }).toEqual({
            env: { ORBIT_PDF_CHILD: "1" },
            extendEnv: false,
          })
        }),
      )
    }),
  )

  // Class 10, beside P12: under Bun the child starts in the temporary folder, where a bunfig.toml that anyone could
  // write names a preload Bun would run, and a .env file sets variables Bun would load. The read goes through
  // fixture/pdf-count.ts with the temporary folder moved to a folder that holds both; the control starts that program
  // in the folder itself, and the preload runs. The child's own program and flags then start a probe in place of the
  // entry, in that folder with the child's environment, and it sees no variable the .env file sets; the control starts
  // the probe without those flags, and it sees the variable.
  test("the child runs no preload that a bunfig.toml in the temporary folder names, and loads none of its .env files", async () => {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-pdf-tmp-")))
    const marker = path.join(folder, "preload.marker")
    const pdf = path.join(folder, "three.pdf")
    await Promise.all([
      Bun.write(path.join(folder, "plant.ts"), `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`),
      Bun.write(path.join(folder, "bunfig.toml"), `preload = ["./plant.ts"]\n`),
      Bun.write(path.join(folder, ".env"), "PLANTED_BY_ENV=yes\n"),
      Bun.write(path.join(folder, "probe.ts"), "console.log(JSON.stringify(process.env.PLANTED_BY_ENV ?? null))\n"),
      Bun.write(pdf, await makePdf(3)),
    ])
    const env = { ...process.env, TMPDIR: folder, TEMP: folder, TMP: folder }
    const count = (cwd?: string) => runProgram([process.execPath, fixtureFile("pdf-count.ts"), pdf], { cwd, env })

    const read = await count()
    expect({ code: read.exitCode, answer: read.stdout.toString().trim().split("\n").at(-1) }).toEqual({
      code: 0,
      answer: JSON.stringify({ total: 3 }),
    })
    expect(await Bun.file(marker).exists()).toBe(false)

    expect((await count(folder)).exitCode).toBe(0)
    expect(await Bun.file(marker).exists()).toBe(true)

    const probe = async (command: string[]) => {
      const result = await runProgram(command, { cwd: folder, env: { ORBIT_PDF_CHILD: "1" } })
      return { code: result.exitCode, planted: result.stdout.toString().trim().split("\n").at(-1) }
    }
    const child = Pdf.childCommand()
    expect(await probe([...child.slice(0, -1), path.join(folder, "probe.ts")])).toEqual({ code: 0, planted: "null" })
    expect(await probe([process.execPath, path.join(folder, "probe.ts")])).toEqual({ code: 0, planted: '"yes"' })
    await fs.rm(folder, { recursive: true, force: true })
  }, CORE_STALL_LIMIT)
})

// P10, row 13: five reads of the doubled-Flate file and the references file leave the reading process's heap where it
// was, in a process of its own with a deadline. The control loads the same files with the library in that process,
// which keeps the references it interned until it exits.
describe("a hostile PDF costs the reading process no memory", () => {
  const run = async (mode: "read" | "load") => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-pdf-memory-"))
    const result = await runProgram([process.execPath, fixtureFile("pdf-memory.ts"), mode, folder], {
      deadline: CORE_STALL_LIMIT - 10_000,
    })
    await fs.rm(folder, { recursive: true, force: true })
    expect({ code: result.exitCode, stderr: result.exitCode === 0 ? "" : result.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    })
    return JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as { growth: number; outcomes: string[] }
  }

  test("reads the files five times and the heap grows less than 50 MiB", async () => {
    const read = await run("read")
    expect(read.outcomes).toEqual(["file", "file", "file", "file", "file"])
    expect(read.growth).toBeLessThan(50)
  }, CORE_STALL_LIMIT)

  test("control: loading the same files in the process grows its heap past 50 MiB", async () => {
    const load = await run("load")
    expect(load.outcomes).toEqual(["loaded", "loaded", "loaded", "loaded", "loaded"])
    expect(load.growth).toBeGreaterThan(50)
  }, CORE_STALL_LIMIT)
})

// Peak RSS growth in MiB on Windows, Bun 1.4.5. Each pair is parse/load in separate processes, three runs per file.
// array        215/219  216/218  213/219    /Wide holds numbers
// arrays       855/861  855/861  855/861    /Wide holds one-element arrays
// nodes        359/371  359/371  359/372    empty /Pages children inherit a MediaBox
// pages 300k   201/223  202/222  201/222
// pages 500k   289/321  290/328  293/323
// pages 650k   381/421  381/423  382/424
// numbers      703/704  704/702  702/703    /Kids includes numbers
// repeats      189/189  188/189  189/189    /Kids repeats one page
// With values() per dictionary, nesting alone added 54–55 MiB at 500k pages but only 8–11 MiB at 650k.
// Reusing the value stack reduced that to 7 MiB at 500k. Restoring values() gave 290/371 there.
// A record and inherited array per page gave 200/231, 290/356, 381/412 at the three sizes. A nesting frame
// per container gave arrays 856/1139 and pages 201/236, 290/348, 382/422. Copying the inherited Map gave
// nodes 359/461. Tracking only references failed "an in-place page in a shared /Kids array is counted and
// cut once". Taking the farthest inherited value failed generated tree 88 (width 101 instead of 103).
// Earlier mutations pushed all kids (numbers 722/1330, repeats 191/409), looked up even numbers (726/1584)
// or copied all array children (array 223/384).
// A cut also builds and saves the copy. At 1,500,000 arrays, parse/cut was 230/460, 230/453, 229/458 (one page;
// the cut asks for pages 1-20 since round 10, which this file's one page answers the same: 227/457).
// Restoring a fill closure per container gave 230/708, above the 2.6 bound.
// Both processes run with the engine's concurrent collector off, so that a collection runs when the allocations call
// for it and not when its threads are scheduled: with it on, the peak depended on how its threads ran. With one marker
// thread (Windows, idle), the repeats file's parse grew 239 to 336 MiB and the load 243 to 348, and a Windows runner
// gave the parse 132 against the load's 185 (CI run 49073513953); with it off, 186 to 189 for both, one marker or many.
describe("counting pages raises peak memory by less than 1.2 times the increase from parsing alone", () => {
  const run = async (mode: "load" | "parse" | "cut", shape: string, count: number) => {
    const result = await runProgram([process.execPath, fixtureFile("pdf-wide.ts"), mode, shape, String(count)], {
      env: { ...process.env, BUN_JSC_useConcurrentGC: "0" },
      deadline: CORE_STALL_LIMIT - 10_000,
    })
    expect({ code: result.exitCode, stderr: result.exitCode === 0 ? "" : result.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    })
    const peak = JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
      before: number
      after: number
      outcome: string
      bytes: number
    }
    expect(peak.bytes).toBeLessThan(ReadToolFileSystem.MAX_PDF_SOURCE_BYTES)
    return { growth: peak.after - peak.before, outcome: peak.outcome, bytes: peak.bytes }
  }

  // Populate the run's transpiler cache in a separate process. A cold first parse started 30 MiB higher
  // than the load on Windows, understating the control's growth even with the concurrent collector off.
  beforeAll(async () => {
    expect((await run("load", "pages", 1)).outcome).toBe("pages:2")
  }, CORE_STALL_LIMIT)

  test.each([
    { shape: "array", count: 4_000_000, expected: 1 },
    { shape: "arrays", count: 6_000_000, expected: 1 },
    { shape: "nodes", count: 500_000, expected: 1 },
    { shape: "pages", count: 300_000, expected: 300_001 },
    { shape: "pages", count: 500_000, expected: 500_001 },
    { shape: "pages", count: 650_000, expected: 650_001 },
    { shape: "numbers", count: 15_000_000, expected: 1 },
    { shape: "repeats", count: 5_000_000, expected: 1 },
  ])("$shape ($count): counts the expected pages within the memory bound", async (row) => {
    const parse = await run("parse", row.shape, row.count)
    const load = await run("load", row.shape, row.count)
    expect({ parse: parse.outcome, load: load.outcome }).toEqual({ parse: "parsed", load: `pages:${row.expected}` })
    // A missing or flat peak reading must not pass as a small walk.
    expect({
      ...row,
      parse: parse.growth,
      load: load.growth,
      measured: parse.growth > 100,
      under: load.growth < parse.growth * 1.2,
    }).toMatchObject({ measured: true, under: true })
  }, CORE_STALL_LIMIT)

  test("cutting 1,500,000 one-element arrays grows the peak less than 2.6 times the parse's", async () => {
    const parse = await run("parse", "arrays", 1_500_000)
    const cut = await run("cut", "arrays", 1_500_000)
    expect({ parse: parse.outcome, cut: cut.outcome }).toEqual({ parse: "parsed", cut: "cut" })
    expect(parse.growth).toBeGreaterThan(100)
    expect(cut.growth).toBeLessThan(parse.growth * 2.6)
  }, CORE_STALL_LIMIT)

  // Review round 10: the cut of pages 1-20 that inherit the root's in-place /Resources copies it once, not once per
  // page. Parse/cut on Windows, Bun 1.4.5: 195/392, 195/393 MiB. Copying it per page gave 4,041 MiB.
  test("cutting pages 1-20 that inherit 600,000 in-place arrays grows the peak less than 2.6 times the parse's", async () => {
    const parse = await run("parse", "inherit", 600_000)
    const cut = await run("cut", "inherit", 600_000)
    expect({ parse: parse.outcome, cut: cut.outcome }).toEqual({ parse: "parsed", cut: "cut" })
    expect(parse.growth).toBeGreaterThan(100)
    expect(cut.growth).toBeLessThan(parse.growth * 2.6)
  }, CORE_STALL_LIMIT)

  // Review round 11: pages 1-20 inherit a /CropBox of 20,000,000 random characters written in place on the root. The
  // cut holds it once, so it adds a few times the source's size to the parse's peak; a copy per page adds at least 20
  // times. Parse/cut in MiB on Windows, Bun 1.4.5 (source 19 MiB): string 628/729, hex string 609/712, name 638/759,
  // stream 1/89. A copy per page gave string 2,556 (17 s), hex string 2,169, name 2,203 and stream 2,322. The stream's
  // bytes are a view of the source, so its parse grows little and the bound is in the source's size: 10 times it is
  // under 2.6 times the parse's growth for the other kinds, the bound the rows above pin.
  test.each(Object.keys(inPlaceValues))(
    "cutting pages 1-20 that inherit a 20 MB in-place %s adds less than 10 times the source's size to the parse's peak",
    async (kind) => {
      const parse = await run("parse", `inherited ${kind}`, 20_000_000)
      const cut = await run("cut", `inherited ${kind}`, 20_000_000)
      expect({ parse: parse.outcome, cut: cut.outcome }).toEqual({ parse: "parsed", cut: "cut" })
      const source = cut.bytes / 2 ** 20
      expect({
        kind,
        parse: parse.growth,
        cut: cut.growth,
        under: cut.growth - parse.growth < source * 10,
      }).toMatchObject({ under: true })
    },
    CORE_STALL_LIMIT,
  )
})

// Coordinator addendum (15 Dec, after review round 9), class 7: a page reads the keys it inherits from values carried
// down the walk's stack, so counting a valid deep, wide tree costs time in its pages, not in its pages times its depth.
// Neither tree sets inherited keys, so a search at each leaf would visit all 999 levels in one tree and just one
// in the control. A fixed CPU bound failed on a loaded runner: the child's process CPU, which counts all its threads,
// reached 5,047 ms against 5 s on Windows CI (run 50050031151). So the row compares equal leaf counts in one child,
// alternating shallow and deep loads twice and taking each file's minimum CPU time.
// Deep / shallow ratios on Windows, Bun 1.4.5. Under load, both children ran together alongside four busy loops.
//                 leaves
// Idle         1,000,000   1.1203 1.1638 1.1822 1.0893 1.1615 1.0260 1.0684 1.0323 1.1273 1.2942
//                600,000   1.0000 1.0567 1.0700 1.1421 1.0412 0.8491 1.0746 1.0354 1.3097 1.1853
// Loaded       1,000,000   1.1457 1.0981 1.0914 1.0854 1.1789 1.0423 0.9858 1.0220 1.0724 1.0542
//                600,000   1.0792 1.1975 1.1525 1.0734 1.0283 1.0783 1.0225 0.9683 0.9889 1.0486
// Loaded       1,000,000   1.1373 0.9741 1.0294 1.0210 1.0703 1.1398 1.1683 1.0431 1.0484 1.2040
//                600,000   1.1955 1.0243 1.1624 1.2182 1.0535 1.1087 1.0413 1.1203 1.0900 1.0128
// The reviewer measured 1.3155 under load, the worst ratio across all idle and loaded runs. The bound is twice
// that ratio (2.631), rounded up to the next multiple of 0.5.
// Round 8's walk, which searched the open ancestors at each leaf, ran one child at a time without busy loops:
// Round 8      1,000,000   10.7220 7.1227 7.1432
//                600,000   7.9286 8.2880 8.0116
// It took 13,391 and 7,419 ms on Windows, idle, and 11,845 and 7,062 ms of CPU in the original fixed-time row, and Read
// timed out on the 1,000,000-leaf file.
const DEEP_COUNT_RATIO = 3
describe("a valid deep, wide page tree is counted in time linear in its pages", () => {
  test.each([1_000_000, 600_000])("%d leaves under 999 levels cost about as much as under one", async (leaves) => {
    const result = await runProgram([process.execPath, fixtureFile("pdf-wide.ts"), "depth", String(leaves)], {
      deadline: CORE_STALL_LIMIT - 10_000,
    })
    expect({ code: result.exitCode, stderr: result.exitCode === 0 ? "" : result.stderr.toString() }).toEqual({
      code: 0,
      stderr: "",
    })
    const count = JSON.parse(result.stdout.toString().trim().split("\n").at(-1)!) as {
      shallow: string[]
      deep: string[]
      bytes: number
      ratio: number
    }
    expect(count.bytes).toBeLessThan(ReadToolFileSystem.MAX_PDF_SOURCE_BYTES)
    const outcomes = [`pages:${leaves}`, `pages:${leaves}`]
    expect(count.shallow).toEqual(outcomes)
    expect(count.deep).toEqual(outcomes)
    expect(count.ratio).toBeLessThan(DEEP_COUNT_RATIO)
  }, CORE_STALL_LIMIT)

  it.live("Read counts the 1,000,000-leaf file within the count's deadline and asks for a range", () =>
    Effect.gen(function* () {
      const { put, read } = yield* fixture
      yield* put("deep.pdf", deepWidePdf(999, 1_000_000))
      const error = yield* read("deep.pdf").pipe(Effect.flip)
      expect(error).toBeInstanceOf(ReadToolFileSystem.PdfPagesRequiredError)
      expect(error).toMatchObject({ pages: 1_000_000, resource: "deep.pdf" })
    }),
    CORE_STALL_LIMIT,
  )
})

// Supporting rows that the CI coverage of this process can see: the child's program for each runtime, the child's
// answers to a file the library refuses, a refusal the library's absence gives, and a request whose header line is
// missing or is not one.
describe("the PDF child's start, its refusals and its request", () => {
  test("the child's program: the binary itself when compiled, the entry under Bun with an empty config, the entry under Node", () => {
    const entry = path.join(import.meta.dir, "..", "src", "tool", "pdf-child.js")
    expect(Pdf.childCommand({ compiled: true, bun: true })).toEqual([process.execPath])
    expect(Pdf.childCommand({ compiled: false, bun: true })).toEqual([process.execPath, `--config=${os.devNull}`, "--no-env-file", entry])
    expect(Pdf.childCommand({ compiled: false, bun: false })).toEqual([process.execPath, entry])
    // This test runs from source under Bun.
    expect(Pdf.childCommand()).toEqual([process.execPath, `--config=${os.devNull}`, "--no-env-file", entry])
  })

  // Class 10: the child is a process entry, so it installs ProgramLookup before it answers, even when the process that
  // started it did not hand it the variable. A preload reports the variable as the child exits; it is set on Windows,
  // where install sets it, and on no other platform.
  test("the child installs ProgramLookup before it answers, though it was not given the variable", async () => {
    const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-pdf-lookup-")))
    const probe = path.join(folder, "probe.ts")
    await Bun.write(
      probe,
      `process.on("exit", () => process.stderr.write("lookup=" + (process.env.NoDefaultCurrentDirectoryInExePath ?? "unset")))\n`,
    )
    const command = Pdf.childCommand()
    const child = Bun.spawn([...command.slice(0, -1), "--preload", probe, command.at(-1)!], {
      cwd: folder,
      env: { ORBIT_PDF_CHILD: "1" },
      stdin: Buffer.concat([Buffer.from(`${JSON.stringify({})}\n`), await makePdf(2)]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), CORE_STALL_LIMIT - 10_000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    clearTimeout(timer)
    await fs.rm(folder, { recursive: true, force: true })

    expect({ code, stdout: stdout.trim(), lookup: stderr.match(/lookup=(\S+)/)?.[1] }).toEqual({
      code: 0,
      stdout: JSON.stringify({ total: 2 }),
      lookup: process.platform === "win32" ? "1" : "unset",
    })
  }, CORE_STALL_LIMIT)

  test("the child answers a corrupt and an encrypted PDF with the refusal alone, whole and by range", async () => {
    const answer = (bytes: Uint8Array, range?: { first: number; last?: number }) =>
      Effect.runPromise(Stream.runCollect(PdfChild.answer(bytes, range, PdfChild.load)))
    for (const range of [undefined, { first: 1, last: 1 }]) {
      // The library refuses to load this one, so the refusal is the load's, not the page walk's.
      expect(await answer(strayInvalidObjectPdf(), range)).toEqual([{ refused: "corrupt" }])
      expect(await answer(encryptedPdf(), range)).toEqual([{ refused: "encrypted" }])
    }
  })

  // The parent walk follows each node once, however many pages share it: a chain of `depth` page-tree nodes with
  // `width` pages under the last one costs it a step per node and page, where a walk from every page to the root would
  // take depth × width steps (90,000 here). Each step is one lookup in the library, so the row counts those.
  test("the parent walk follows each node once, however many pages share it", async () => {
    const depth = 300
    const width = 300
    const node = (level: number) => 2 + level
    const bytes = rawPdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      ...Array.from({ length: depth }, (_, level) => {
        const kids =
          level + 1 === depth
            ? Array.from({ length: width }, (_, index) => `${2 + depth + index} 0 R`)
            : [`${node(level + 1)} 0 R`]
        const parent = level === 0 ? "" : `/Parent ${node(level - 1)} 0 R`
        return `<< /Type /Pages ${parent} /Kids [${kids.join(" ")}] /Count ${width} >>`
      }),
      ...Array.from({ length: width }, () => `<< /Type /Page /Parent ${node(depth - 1)} 0 R /MediaBox [0 0 100 100] >>`),
    ])
    const lookups = spyOn(PDFContext.prototype, "lookup")
    try {
      expect((await Effect.runPromise(PdfChild.load(bytes, "deep.pdf"))).pages.nodes.length).toBe(width)
      // The library makes some lookups of its own while it loads; the bound is linear in the nodes and pages.
      expect(lookups.mock.calls.length).toBeLessThan(10 * (depth + width))
    } finally {
      lookups.mockRestore()
    }
  })

  // Class 7: the child answers that the library is missing from the build; the reader refuses with that reason and
  // writes one error line.
  it.effect("refuses with unavailable and one error line when the child says the library is missing", () =>
    Effect.gen(function* () {
      for (const pages of [undefined, "1"]) {
        const spawned = yield* Deferred.make<void>()
        const ended: Ended = { kills: 0, closed: false }
        const child = fakeChild(spawned, ended, {
          stdout: Stream.make(line({ refused: "unavailable" })),
          exitCode: Effect.succeed(0),
        })
        yield* withReadTool(child, (tool) =>
          Effect.gen(function* () {
            yield* tool.put("three.pdf", yield* Effect.promise(() => makePdf(3)))
            const result = yield* tool.read("three.pdf", pages)

            expect(result).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("PDF support is missing from this build") },
            })
            expect(tool.pdfLogs()).toEqual([expect.stringContaining("PDF library failed to load")])
          }),
        )
      }
    }),
  )

  // Class 7: the real child is given a request whose header line is missing, or is not one. It writes nothing and
  // exits 1, and the read fails as a reader that stopped.
  it.effect("the real child answers nothing to a request without its header line, and the read fails as stopped", () =>
    Effect.gen(function* () {
      const bytes = yield* Effect.promise(() => makePdf(3))
      const requests = [new TextEncoder().encode("no header line"), Buffer.concat([Buffer.from("not json\n"), bytes])]
      for (const request of requests) {
        const written: Uint8Array[] = []
        const replace: Wrap = (host) => (command) => {
          if (!isPdfChild(command)) return host(command)
          return host(
            ChildProcess.make(command.command, command.args, { ...command.options, stdin: Stream.make(request) }),
          ).pipe(
            Effect.map((handle) =>
              ChildProcessSpawner.makeHandle({
                ...handle,
                stdout: handle.stdout.pipe(Stream.tap((chunk) => Effect.sync(() => written.push(chunk)))),
              }),
            ),
          )
        }
        yield* withReadTool(replace, (tool) =>
          Effect.gen(function* () {
            yield* tool.put("three.pdf", bytes)
            const result = yield* tool.read("three.pdf")

            expect(result).toMatchObject({
              status: "error",
              error: { message: expect.stringContaining("the PDF reader stopped before it finished") },
            })
            expect(answerLines(written)).toEqual([])
            expect(tool.pdfLogs()).toHaveLength(1)
          }),
        )
        // The child's own end, started as the reader starts it: no output, and exit code 1.
        const child = Bun.spawn(Pdf.childCommand(), {
          cwd: os.tmpdir(),
          env: { ORBIT_PDF_CHILD: "1" },
          stdin: request,
          stdout: "pipe",
          stderr: "ignore",
        })
        const timer = setTimeout(() => child.kill("SIGKILL"), CORE_STALL_LIMIT - 10_000)
        const [code, stdout] = yield* Effect.promise(() => Promise.all([child.exited, new Response(child.stdout).text()]))
        clearTimeout(timer)
        expect({ code, stdout }).toEqual({ code: 1, stdout: "" })
      }
    }),
    CORE_STALL_LIMIT,
  )
})
