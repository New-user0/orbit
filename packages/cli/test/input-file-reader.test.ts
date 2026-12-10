// clients-ux-3 §2.3 in process (class 4, class 7): the reader every CLI file input shares, the `--json-schema` file read
// and `-f` through `runNonInteractive`. input-file.test.ts pins each refusal through the real `orb -p` child; these rows
// call the same code in this process, where the test run records which of its lines ran.
import { afterAll, describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { readOutputSchema } from "../src/run/output-schema"
import { runNonInteractive } from "../src/run/run"
import { inputText, MissingInputError, readInputFile } from "../src/util/input-file"

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-input-reader-")))
// Text that a refusal must never print.
const MARKER = "MARKER-READER-CONTENT"
await Bun.write(path.join(home, "notes.txt"), `${MARKER}\n`)
await fs.mkdir(path.join(home, "dir"))
afterAll(() => removeTree(home))

describe("readInputFile", () => {
  test("reads a regular file named relative to the run's folder, not this process's", async () => {
    const read = await readInputFile("notes.txt", home, 1024)
    expect({ file: read.file, text: read.bytes.toString("utf8") }).toEqual({
      file: path.join(home, "notes.txt"),
      text: `${MARKER}\n`,
    })
  })

  test.each([
    ["missing.txt", "missing.txt was not found"],
    // A part of the path that is a file: ENOTDIR on POSIX, ENOENT on Windows, and "not found" on both.
    [path.join("notes.txt", "inner.txt"), `${path.join("notes.txt", "inner.txt")} was not found`],
  ])("%s is not found", async (name, message) => {
    await expect(readInputFile(name, home, 1024)).rejects.toThrow(message)
  })

  test.each(["\\\\.\\pipe\\orbit-reader", "\\\\host\\share\\notes.txt", "\\\\?\\C:\\notes.txt", "//host/share/notes.txt"])(
    "the spelling %s is refused before anything is opened",
    async (name) => {
      await expect(readInputFile(name, home, 1024)).rejects.toThrow(`${name} is a network or device path, which is not read`)
    },
  )

  test("a directory is refused, by the open on Windows and by its type elsewhere", async () => {
    const error = await readInputFile("dir", home, 1024).then(
      () => undefined,
      (error: Error) => error.message,
    )
    expect(error).toMatch(/^dir (is not a regular file|could not be opened \(E[A-Z]+\))$/)
  })

  test("a file over the limit is refused with its size, and its text is not read", async () => {
    const error = await readInputFile("notes.txt", home, 4).then(
      () => undefined,
      (error: Error) => error.message,
    )
    expect(error).toBe(`notes.txt is ${MARKER.length + 1} bytes, more than the 4 bytes it may have`)
  })

  // clients-ux-3-p2: an open that fails for any reason but "not found" names the code and is not a missing input, whose
  // error says where it looked (`--append-system-prompt-file`). The name is the one input-file.test.ts uses: a link to
  // itself on POSIX (ELOOP), a stream name NTFS refuses on a file that is there on Windows (EINVAL). Mutation: report
  // every failed open as not found.
  test("an open that fails for another reason names its code and is not a missing input", async () => {
    const windows = process.platform === "win32"
    const name = windows ? "locked.txt:x:$INDEX_ALLOCATION" : "loop.txt"
    if (windows) await Bun.write(path.join(home, "locked.txt"), `${MARKER}\n`)
    if (!windows) await fs.symlink(name, path.join(home, name))
    const error = await readInputFile(name, home, 1024).then(
      () => undefined,
      (error: Error) => error,
    )
    expect(error?.message).toBe(`${name} could not be opened (${windows ? "EINVAL" : "ELOOP"})`)
    expect(error).not.toBeInstanceOf(MissingInputError)
  })

  test("a missing input carries the path it was looked for at", async () => {
    const error = await readInputFile("absent.txt", home, 1024).then(
      () => undefined,
      (error: Error) => error,
    )
    expect(error).toBeInstanceOf(MissingInputError)
    expect(error instanceof MissingInputError ? error.file : undefined).toBe(path.join(home, "absent.txt"))
  })

  test("control: a file of exactly the limit is read", async () => {
    expect((await readInputFile("notes.txt", home, MARKER.length + 1)).bytes.length).toBe(MARKER.length + 1)
  })

  // A file that holds less than the size its handle reports is read to its end and no further: a Linux sysfs attribute
  // reports a page and holds a line, as a file cut short after its size was read does. Mutations: reading on past the
  // end never returns; keeping the whole buffer returns the page.
  test.skipIf(process.platform !== "linux")("a file shorter than its reported size is read to its end", async () => {
    const file = "/sys/devices/system/cpu/online"
    const text = await fs.readFile(file, "utf8")
    expect((await fs.stat(file)).size).toBeGreaterThan(text.length)
    expect((await readInputFile(file, home, 1024 * 1024)).bytes.toString("utf8")).toBe(text)
  })
})

describe("inputText", () => {
  test.each([
    ["UTF-8", Buffer.from("héllo", "utf8")],
    ["UTF-16 LE with a byte order mark", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("héllo", "utf16le")])],
    [
      "UTF-16 BE with a byte order mark",
      Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("héllo", "utf16le").swap16()]),
    ],
  ])("decodes %s", (_name, bytes) => {
    expect(inputText(bytes)).toBe("héllo")
  })
})

describe("readOutputSchema with a file", () => {
  test("reads the schema file through the shared reader, from the folder this process works in", async () => {
    const file = path.join(home, "schema.json")
    await Bun.write(file, JSON.stringify({ type: "object", properties: { answer: { type: "string" } } }))
    expect(await readOutputSchema(file)).toEqual({
      schema: { type: "object", properties: { answer: { type: "string" } } },
    })
  })

  // A relative schema name is read from the folder this process works in, never from the one PWD names (class 3).
  // Mutation: resolving it against PWD reads the other folder's schema.
  test("a relative schema name is read from this process's folder, not the one PWD names", async () => {
    const other = path.join(home, "pwd-other")
    await fs.mkdir(other)
    await Bun.write(path.join(home, "relative.json"), JSON.stringify({ type: "object", title: "here" }))
    await Bun.write(path.join(other, "relative.json"), JSON.stringify({ type: "object", title: "pwd" }))
    const cwd = process.cwd()
    const pwd = process.env.PWD
    process.chdir(home)
    process.env.PWD = other
    try {
      expect(await readOutputSchema("relative.json")).toEqual({ schema: { type: "object", title: "here" } })
    } finally {
      process.chdir(cwd)
      if (pwd === undefined) delete process.env.PWD
      else process.env.PWD = pwd
    }
  })

  test("a schema file that is missing or too large is refused under --json-schema", async () => {
    const large = path.join(home, "large.json")
    await Bun.write(large, `{"type":"object","description":"${"x".repeat(1024 * 1024)}"}`)
    expect(await readOutputSchema(path.join(home, "absent.json"))).toEqual({
      error: `--json-schema: ${path.join(home, "absent.json")} was not found`,
    })
    expect(await readOutputSchema(large)).toEqual({
      error: `--json-schema: ${large} is ${(await fs.stat(large)).size} bytes, more than the 1048576 bytes it may have`,
    })
  })
})

describe("-f through runNonInteractive", () => {
  // A server that answers nothing: a run that gets past its files reaches it, and one whose file is refused does not.
  const reached: string[] = []
  const stub = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      reached.push(new URL(request.url).pathname)
      return new Response("Not found", { status: 404 })
    },
  })
  afterAll(() => stub.stop(true))

  async function attach(file: string[]) {
    const stderr: string[] = []
    const exitCode = process.exitCode
    const isTTY = process.stdin.isTTY
    // A terminal on standard input means the run reads no piped message.
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true, writable: true })
    const stdoutWrite = spyOn(process.stdout, "write").mockImplementation(() => true)
    const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk))
      return true
    })
    const cwd = process.cwd()
    const before = reached.length
    process.chdir(home)
    try {
      await runNonInteractive({
        server: { endpoint: { url: `http://127.0.0.1:${stub.port}` } },
        message: ["hi"],
        file,
        format: "default",
      })
      return { stderr: stderr.join(""), reached: reached.length - before, exitCode: process.exitCode }
    } finally {
      process.chdir(cwd)
      process.exitCode = exitCode ?? 0
      Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true, writable: true })
      stdoutWrite.mockRestore()
      stderrWrite.mockRestore()
    }
  }

  test("a missing file is refused before the run reaches the server", async () => {
    const result = await attach(["notes.txt", "missing.txt"])
    expect(result.stderr).toContain("Cannot attach a file: missing.txt was not found")
    expect(result.stderr).not.toContain(MARKER)
    expect({ reached: result.reached, exitCode: result.exitCode }).toEqual({ reached: 0, exitCode: 1 })
  })

  test("control: an image, a text file and a binary file are read, and the run goes on to the server", async () => {
    await Bun.write(path.join(home, "pixel.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    await Bun.write(path.join(home, "blob.bin"), new Uint8Array([0x00, 0xff, 0x00, 0xfe]))
    const result = await attach(["pixel.png", "notes.txt", "blob.bin"])
    expect(result.stderr).not.toContain("Cannot attach")
    expect(result.reached).toBeGreaterThan(0)
  })
})
