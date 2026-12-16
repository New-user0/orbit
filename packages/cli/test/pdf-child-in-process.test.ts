// sweep-m6-b-pdf, the PDF child in process (class 10): a compiled orb reads a PDF by starting itself again with
// ORBIT_PDF_CHILD set, and its entry hands the request on stdin to the PDF child before anything else runs.
// verify-artifact.test.ts and core's pdf-compiled.test.ts pin that through the real binary; this row runs the same
// entry in this process, where the test run records which of its lines ran. The file runs in a module registry of its
// own (`--isolate`), so the entry is loaded here once.
import { expect, spyOn, test } from "bun:test"
import { Readable } from "node:stream"
import { makePdf, pageWidth, widths } from "../../core/test/lib/pdf"

// What `process.exit` was asked for, thrown so that the code after the call does not run in this process.
class Exit {
  constructor(readonly code: number | undefined) {}
}

test("started as the PDF child, the entry answers the request on stdin with the count and the cut, and exits 0", async () => {
  const stdin = Object.getOwnPropertyDescriptor(process, "stdin")
  const lookup = process.env.NoDefaultCurrentDirectoryInExePath
  const written: string[] = []
  Object.defineProperty(process, "stdin", {
    value: Readable.from([Buffer.from(`${JSON.stringify({ first: 2, last: 3 })}\n`), Buffer.from(await makePdf(4))]),
    configurable: true,
    writable: true,
  })
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    throw new Exit(code === undefined || code === null ? undefined : Number(code))
  })
  const write = spyOn(process.stdout, "write").mockImplementation((chunk, ...rest: unknown[]) => {
    written.push(String(chunk))
    const done = rest.find((item) => typeof item === "function")
    if (typeof done === "function") done()
    return true
  })
  process.env.ORBIT_PDF_CHILD = "1"
  try {
    const failure = await import("../src/index.ts").then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(failure).toEqual(new Exit(0))
  } finally {
    delete process.env.ORBIT_PDF_CHILD
    if (lookup === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath
    else process.env.NoDefaultCurrentDirectoryInExePath = lookup
    exit.mockRestore()
    write.mockRestore()
    if (stdin !== undefined) Object.defineProperty(process, "stdin", stdin)
  }

  const lines = written
    .join("")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { total?: number; cut?: string })
  expect(lines.map((line) => Object.keys(line))).toEqual([["total"], ["cut"]])
  expect(lines[0]).toEqual({ total: 4 })
  expect(await widths(new Uint8Array(Buffer.from(lines[1]!.cut!, "base64")))).toEqual([2, 3].map(pageWidth))
})
