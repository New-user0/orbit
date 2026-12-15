// clients-ux-3 C4 and C5 (FU-M3-368, FU-M2-090; class 4, class 7, class 12): the files a person names on the command
// line (`-f`, the `files` of a stream-json `user` line, a `--json-schema` file and, from clients-ux-3-p2, an
// `--append-system-prompt-file`) are read by one reader that resolves the
// name against the folder the run works in, refuses a share or device spelling before it touches anything, opens the
// file without blocking, checks the open handle is a regular file under the input's limit, and names the input and the
// reason in its error, never the file's contents. Nothing a file holds reaches a provider before the folder is trusted.
//
// Every row runs the real `orb -p` from source, started in the folder (fixture/source-run.ts), against a scripted model
// that records what it is asked.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { canLinkFile } from "../../core/test/fixture/symlink"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { scriptedModel, type ScriptedReply } from "./fixture/scripted-model"
import { ended, entry, sourceEnv, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const windows = process.platform === "win32"
const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-input-file-")))
const model = scriptedModel(["ok"])
const folder = path.join(home, "work", "inputs")
const outside = path.join(home, "outside")
// A file whose text must never be printed or sent by a refused input. It is also a valid schema, so a schema read that
// does not refuse it goes on to send it.
const MARKER = "MARKER-C4-CONTENT"
const markerSchema = JSON.stringify({
  type: "object",
  description: MARKER,
  properties: { answer: { type: "string" } },
  required: ["answer"],
})
const markerFile = path.join(outside, "marker.json")

beforeAll(async () => {
  await model.configure(home)
  await fs.mkdir(path.join(folder, "dir"), { recursive: true })
  await startable(folder)
  await Bun.write(markerFile, markerSchema)
  await Bun.write(path.join(folder, "regular.txt"), "REGULAR-CONTENT\n")
  await Bun.write(path.join(folder, "big.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, "a"))
  // A valid schema one byte over the 1 MiB schema limit: without the limit it would be accepted and sent.
  const padded = markerSchema.replace("{", "{" + " ".repeat(1024 * 1024 + 1 - markerSchema.length))
  await Bun.write(path.join(folder, "big-schema.json"), padded)
  if (!windows) {
    // On POSIX a backslash is an ordinary character of a file name, so each spelling names a real file in the folder,
    // holding the marker: an input that is resolved and read rather than refused sends it.
    for (const name of posixSpellings) await Bun.write(path.join(folder, name), markerSchema)
    const made = Bun.spawn(["mkfifo", path.join(folder, "pipe.fifo")])
    expect(await made.exited).toBe(0)
  }
  if (windowsLinks) {
    await fs.symlink(pipeName, path.join(folder, "pipe-link.json"), "file")
    await fs.symlink(markerShare, path.join(folder, "share-link.json"), "file")
  }
  await unopenable()
})

// A name whose open fails with a code other than "not found": on POSIX a link to itself (ELOOP); on Windows a stream
// name NTFS refuses on a file that is there (EINVAL), since a loop of links there is refused as a chain not followed to
// its end before anything opens it. A file that fails only for some accounts or while some process runs does not do:
// on the Windows CI runner the row sent the file both when its ACL denied reading to everyone (run 48187193781) and
// when a PowerShell process was to hold it open without sharing (run 48224258919). The test process opens the name
// first, so the rows start only from a name that fails as they need.
const locked = windows ? "locked.json:x:$INDEX_ALLOCATION" : "loop.json"
async function unopenable() {
  if (windows) await Bun.write(path.join(folder, "locked.json"), markerSchema)
  if (!windows) await fs.symlink(locked, path.join(folder, locked))
  const opened = await fs.open(path.join(folder, locked)).then(
    (handle) => handle.close().then(() => "opened"),
    (error: NodeJS.ErrnoException) => error.code,
  )
  expect(opened).toBe(windows ? "EINVAL" : "ELOOP")
}

afterAll(async () => {
  await model.stop()
  await removeTree(home)
})

const posixSpellings = ["\\\\.\\pipe\\x", "\\\\localhost\\share\\x", "\\\\?\\x"]

// A named pipe that records each connection, so the pipe row can say that nothing opened it.
const pipeName = `\\\\.\\pipe\\orbit-input-file-${process.pid}-${Date.now()}`
const connections: string[] = []
const pipeServer = windows
  ? await new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => {
        connections.push("connected")
        socket.destroy()
      })
      server.listen(pipeName, () => resolve(server))
    })
  : undefined
afterAll(() => pipeServer?.close())

// The marker file through the admin share of its drive: reading it goes through SMB to this machine.
const markerShare = `\\\\localhost\\${markerFile.slice(0, 1)}$\\${markerFile.slice(3)}`

// The share and device spellings of each platform. On Windows the share and the verbatim spelling name the marker file
// itself, so reading either would send it; the pipe spelling names the pipe above.
function spellings() {
  if (!windows) return posixSpellings.map((name) => [name, name] as const)
  return [
    ["\\\\.\\pipe\\…", pipeName],
    ["\\\\host\\share\\…", markerShare],
    ["\\\\?\\…", `\\\\?\\${markerFile}`],
  ] as const
}

// A local name that a file link a clone can ship turns into a share or a device (Windows only has such links). The
// links are read, never followed: the pipe counts no connection, and the marker that the share would serve is not read.
// Mutation: dropping the link check from readInputFile connects to the pipe and reads the marker through the share.
const windowsLinks = windows && canLinkFile
const linkedRows = [
  ["a local file link to a named pipe", "pipe-link.json"],
  ["a local file link to the admin share of the marker", "share-link.json"],
] as const

type Observed = { code: number | null; stdout: string; stderr: string }

const run = (args: string[], env: Record<string, string | undefined> = {}, ms = CLI_STALL_LIMIT - 10_000) =>
  startSlot(() =>
    ended(
      spawnIn(folder, home, ["-p", "--standalone", "--model", model.model, ...args], { env: { PWD: folder, ...env } }),
      `orb -p ${args.join(" ")}`,
      ms,
    ),
  )

// What every refused input shares: exit 1, the model is never asked, and nothing of the file is printed or sent.
function refused(result: Observed, before: number) {
  expect(result.code).toBe(1)
  expect(model.requests.length - before).toBe(0)
  expect(result.stdout + result.stderr).not.toContain(MARKER)
}

const inputs = [
  ["-f", (file: string) => ["-f", file, "read it"]],
  ["--json-schema", (file: string) => ["--json-schema", file, "answer"]],
  ["--append-system-prompt-file", (file: string) => ["--append-system-prompt-file", file, "answer"]],
] as const

// The append column (clients-ux-3-p2): before the flag exists, its rows end in the parser's own refusal, which also exits
// 1 and asks no model, so each row says that the refusal is the reader's and not the parser's.
function readerRefused(flag: string, result: Observed) {
  if (flag !== "--append-system-prompt-file") return
  expect(result.stdout + result.stderr).not.toContain("Unrecognized flag")
  expect(result.stdout + result.stderr).toContain("--append-system-prompt-file")
}

describe("CLI file inputs refuse anything but a regular file without blocking", () => {
  describe.each(inputs)("%s", (_flag, args) => {
    test("a directory is not a regular file", async () => {
      const before = model.requests.length
      const result = await run(args("dir"))
      refused(result, before)
      readerRefused(_flag, result)
      expect(result.stdout + result.stderr).toContain("dir")
      expect(result.stdout + result.stderr).toContain("is not a regular file")
    }, CLI_STALL_LIMIT)

    test("a file over the input's limit is refused", async () => {
      const before = model.requests.length
      // The schema's limit is 1 MiB; an attachment's 10 MiB and appended text's 4 MiB are both under big.txt.
      const name = _flag === "--json-schema" ? "big-schema.json" : "big.txt"
      const result = await run(args(name))
      refused(result, before)
      readerRefused(_flag, result)
      expect(result.stdout + result.stderr).toContain(name)
    }, CLI_STALL_LIMIT)

    test("a missing file is not found", async () => {
      const before = model.requests.length
      const result = await run(args("missing.txt"))
      refused(result, before)
      readerRefused(_flag, result)
      expect(result.stdout + result.stderr).toContain("missing.txt")
      expect(result.stdout + result.stderr).toMatch(/not found/i)
      // Appended text names the path it resolved (spec D4).
      if (_flag === "--append-system-prompt-file")
        expect(result.stdout + result.stderr).toContain(path.join(folder, "missing.txt"))
    }, CLI_STALL_LIMIT)

    test.each(spellings())(
      "the spelling %s is refused before anything is opened",
      async (_label, input) => {
        const before = model.requests.length
        const opened = connections.length
        const result = await run(args(input))
        refused(result, before)
        readerRefused(_flag, result)
        // Refused before any disk access, it cannot know whether the file is there.
        expect(result.stdout + result.stderr).not.toMatch(/not found|does not exist/i)
        expect(connections.length - opened).toBe(0)
      },
      CLI_STALL_LIMIT,
    )

    test.skipIf(!windowsLinks).each(linkedRows)(
      "%s is refused before it is opened",
      async (_label, name) => {
        const before = model.requests.length
        const opened = connections.length
        const result = await run(args(name))
        refused(result, before)
        readerRefused(_flag, result)
        expect(result.stdout + result.stderr).toContain(`${name} is a network or device path`)
        expect(connections.length - opened).toBe(0)
      },
      CLI_STALL_LIMIT,
    )

    // Any other failure to open is named by its code alone: the message of the error names the whole path, and can name
    // more than the input. Mutation: reporting the error's message prints the absolute path.
    test("a file that cannot be opened is refused by its reason alone", async () => {
      const before = model.requests.length
      const result = await run(args(locked))
      refused(result, before)
      readerRefused(_flag, result)
      expect(result.stdout + result.stderr).toContain(`${locked} could not be opened (${windows ? "EINVAL" : "ELOOP"})`)
      expect(result.stdout + result.stderr).not.toContain(path.join(folder, locked))
    }, CLI_STALL_LIMIT)

    // Forced timing: opening a FIFO that no process writes to blocks a reader that opens it the ordinary way, for ever.
    // The row runs `orb` in a child process and fails on its own deadline: five seconds beyond the time the same command
    // took to refuse a directory, which is the same path up to the open.
    test.skipIf(windows)(
      "a FIFO is refused at once",
      async () => {
        const started = Date.now()
        await run(args("dir"))
        const control = Date.now() - started
        const before = model.requests.length
        const result = await run(args("pipe.fifo"), {}, control + 5_000)
        refused(result, before)
        readerRefused(_flag, result)
        expect(result.stdout + result.stderr).toContain("pipe.fifo")
        expect(result.stdout + result.stderr).toContain("is not a regular file")
      },
      CLI_STALL_LIMIT,
    )

    test("control: a regular file of the same kind is read", async () => {
      const name = _flag === "--json-schema" ? "schema.json" : "regular.txt"
      await Bun.write(path.join(folder, "schema.json"), markerSchema.replace(MARKER, "SCHEMA-CONTROL"))
      const before = model.requests.length
      // A schema the model never answers fails the run, after the model was asked: what matters here is the request.
      await run(args(name))
      const sent = JSON.stringify(model.requests.slice(before).map((request) => request.body))
      expect(sent).toContain(_flag === "--json-schema" ? "SCHEMA-CONTROL" : "REGULAR-CONTENT")
    }, CLI_STALL_LIMIT)
  })

  // The `files` of a stream-json `user` line: one bad file costs only its own line, an error line, and the stream goes on.
  describe("stream-json user files", () => {
    const kinds = [
      ["a directory", "dir", "is not a regular file"],
      ["a file over the limit", "big.txt", "big.txt"],
      ["a missing file", "missing.txt", "not found"],
      ...(windows ? [] : [["a FIFO", "pipe.fifo", "is not a regular file"] as const]),
      ...spellings().map(([label, input]) => [`the spelling ${label}`, input, undefined] as const),
      ...(windowsLinks ? linkedRows.map(([label, input]) => [label, input, "is a network or device path"] as const) : []),
    ] as const

    test.each(kinds)(
      "%s is refused on its own line",
      async (_kind, input, reason) => {
        const opened = connections.length
        const stream = streamRun()
        try {
          // The stream is live once a first prompt has its result, so the deadline below measures only the bad file.
          stream.send({ type: "user", text: "warm up", files: ["regular.txt"] })
          await stream.until((line) => line.type === "result", 0, CLI_STALL_LIMIT - 10_000)
          const before = model.requests.length
          const from = stream.lines.length
          stream.send({ type: "user", text: "read it", files: [input] })
          // Forced timing for the FIFO: five seconds from the line that names it.
          const bad = await stream.until((line) => line.type === "error", from, 5_000)
          const text = JSON.stringify(bad.line)
          if (reason) expect(text.toLowerCase()).toContain(reason.toLowerCase())
          expect(text).not.toContain(MARKER)
          stream.end()
          const done = await stream.finish()
          expect(model.requests.length - before).toBe(0)
          expect(stream.raw.join("\n") + done.stderr).not.toContain(MARKER)
          expect(connections.length - opened).toBe(0)
        } finally {
          stream.kill()
        }
      },
      CLI_STALL_LIMIT,
    )
  })
})

// What `-f` makes of a file the shared reader read: a text file joins the message as text under its own name, never the
// path it was read from; an image keeps its image type even when its bytes are text, so the server attaches it by name
// rather than as a text file; a binary file that is valid UTF-8 is not sent as text. Mutations in run.ts: naming the
// attachment by its path puts the path in the heading; a type not taken from the name, or the image check dropped,
// sends the SVG as a text file; dropping the binary check sends the binary file as text.
test("control: -f sends a text file as text under its own name, an image as an image, and a binary file not as text", async () => {
  await Bun.write(path.join(folder, "logo.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
  await Bun.write(path.join(folder, "blob.bin"), new Uint8Array([0x41, 0x00, 0x42, 0x00]))
  const before = model.steps.length
  const result = await run(["-f", "regular.txt", "-f", "logo.svg", "-f", "blob.bin", "read it"])
  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  const sent = JSON.stringify(model.steps.slice(before).map((step) => step.body))
  expect(sent).toContain(JSON.stringify('<file name="regular.txt">\nREGULAR-CONTENT\n').slice(1, -1))
  expect(sent).toContain("Attached file: logo.svg")
  expect(sent).not.toContain('<file name=\\"logo.svg\\">')
  expect(sent).not.toContain("blob.bin")
}, CLI_STALL_LIMIT)

// C5. A clone that is not trusted ships `notes.md`, `schema.json` and `prompt.txt` as links to files outside it. `orb -p`
// stops at the trust answer: it exits 1, the model is never asked, and no part of the files it links to is printed. In a
// trusted folder the same links are followed (spec D6) and the request carries what they lead to.
describe.skipIf(!canLinkFile)("an untrusted clone's linked inputs reach no provider", () => {
  const SECRET = "SECRET-LINKED-C5"
  const SCHEMA_SECRET = "SECRET-SCHEMA-C5"
  const APPEND_SECRET = "SECRET-APPEND-C5"
  const handIn: ScriptedReply = { tool: { name: "StructuredOutput", input: { answer: "ok" } } }

  async function clone(name: string) {
    const directory = path.join(home, "work", name)
    await fs.mkdir(directory, { recursive: true })
    await startable(directory)
    await Bun.write(path.join(outside, `${name}-notes.md`), `${SECRET}\n`)
    await Bun.write(path.join(outside, `${name}-schema.json`), markerSchema.replace(MARKER, SCHEMA_SECRET))
    await fs.symlink(path.join(outside, `${name}-notes.md`), path.join(directory, "notes.md"))
    await fs.symlink(path.join(outside, `${name}-schema.json`), path.join(directory, "schema.json"))
    await Bun.write(path.join(outside, `${name}-prompt.txt`), `${APPEND_SECRET}\n`)
    await fs.symlink(path.join(outside, `${name}-prompt.txt`), path.join(directory, "prompt.txt"))
    return directory
  }

  const linked = (directory: string, own: ReturnType<typeof scriptedModel>, trust: string | undefined) =>
    startSlot(() =>
      ended(
        spawnIn(
          directory,
          home,
          [
            "-p",
            "--standalone",
            "--model",
            own.model,
            "-f",
            "notes.md",
            "--json-schema",
            "schema.json",
            "--append-system-prompt-file",
            "prompt.txt",
            "summarize",
          ],
          { env: { PWD: directory, ORBIT_TRUST_PROJECT: trust } },
        ),
        "orb -p with linked inputs",
        CLI_STALL_LIMIT - 10_000,
      ),
    )

  test("untrusted: exit 1, no model call, the linked text in neither stream", async () => {
    const directory = await clone("untrusted")
    const before = model.requests.length
    const result = await linked(directory, model, undefined)
    expect(result.code).toBe(1)
    expect(model.requests.length - before).toBe(0)
    expect(result.stdout + result.stderr).not.toContain(SECRET)
    expect(result.stdout + result.stderr).not.toContain(SCHEMA_SECRET)
    expect(result.stdout + result.stderr).not.toContain(APPEND_SECRET)
    // The trust answer stopped it, not the parser.
    expect(result.stdout + result.stderr).toContain("is not trusted")
  }, CLI_STALL_LIMIT)

  test("untrusted, stream-json files: exit 1, no model call, the linked text in neither stream", async () => {
    const directory = await clone("untrusted-stream")
    const before = model.requests.length
    const stream = streamRun(directory, { ORBIT_TRUST_PROJECT: undefined })
    try {
      stream.send({ type: "user", text: "summarize", files: ["notes.md"] })
      stream.end()
      const done = await stream.finish()
      expect(done.code).toBe(1)
      expect(model.requests.length - before).toBe(0)
      expect(stream.raw.join("\n") + done.stderr).not.toContain(SECRET)
    } finally {
      stream.kill()
    }
  }, CLI_STALL_LIMIT)

  // `--json-schema` is read before the trust answer, so a clone that ships `schema.json` as a link to a share or a pipe
  // must be refused by the reader itself: following the link would connect to a host the clone chose (its SMB server,
  // which would be sent the person's NTLM hash) before the person decided anything.
  test.skipIf(!windows).each([
    ["a named pipe", "untrusted-pipe", () => pipeName],
    ["the admin share of the marker", "untrusted-share", () => markerShare],
  ])(
    "untrusted: a --json-schema link to %s is refused before the trust answer, and nothing is opened",
    async (_label, name, target) => {
      const directory = path.join(home, "work", name)
      await fs.mkdir(directory, { recursive: true })
      await startable(directory)
      await fs.symlink(target(), path.join(directory, "schema.json"), "file")
      const before = model.requests.length
      const opened = connections.length
      const result = await startSlot(() =>
        ended(
          spawnIn(directory, home, ["-p", "--standalone", "--model", model.model, "--json-schema", "schema.json", "hi"], {
            env: { PWD: directory, ORBIT_TRUST_PROJECT: undefined },
          }),
          "orb -p --json-schema with a linked schema",
          CLI_STALL_LIMIT - 10_000,
        ),
      )
      refused(result, before)
      expect(result.stdout + result.stderr).toContain("--json-schema: schema.json is a network or device path")
      expect(connections.length - opened).toBe(0)
    },
    CLI_STALL_LIMIT,
  )

  test("control: in a trusted folder the links are followed and the request carries them", async () => {
    const directory = await clone("trusted")
    const own = scriptedModel([handIn, ""])
    await own.configure(home)
    try {
      const result = await linked(directory, own, "1")
      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
      const sent = JSON.stringify(own.requests.map((request) => request.body))
      expect(sent).toContain(SECRET)
      expect(sent).toContain(SCHEMA_SECRET)
      // Appended text joins the main thread's system prompt.
      expect(own.steps[0]?.system).toContain(APPEND_SECRET)
    } finally {
      await own.stop()
      // The shared config points at the shared model again for the rows after this one.
      await model.configure(home)
    }
  }, CLI_STALL_LIMIT)
})

// `orb -p` reading stream-json input in `directory`, as a controller drives it: it writes lines and reads the lines that
// come out, each wait with a deadline of its own.
function streamRun(directory = folder, env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      entry,
      "-p",
      "--standalone",
      "--model",
      model.model,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
    ],
    { cwd: directory, env: sourceEnv(home, { PWD: directory, ...env }), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  )
  const lines: Array<Record<string, unknown>> = []
  const raw: string[] = []
  const reading = (async () => {
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true })
      const parts = buffer.split("\n")
      buffer = parts.pop() ?? ""
      for (const part of parts.filter((item) => item.trim() !== "")) {
        raw.push(part)
        lines.push(JSON.parse(part))
      }
    }
  })()
  const stderr = new Response(child.stderr).text()
  return {
    lines,
    raw,
    send(value: unknown) {
      child.stdin.write(JSON.stringify(value) + "\n")
      child.stdin.flush()
    },
    end() {
      child.stdin.end()
    },
    async until(match: (line: Record<string, unknown>) => boolean, from: number, ms: number) {
      const deadline = Date.now() + ms
      while (true) {
        const index = lines.findIndex((line, at) => at >= from && match(line))
        if (index !== -1) return { line: lines[index]!, next: index + 1 }
        if (Date.now() > deadline) throw new Error(`No matching line in ${ms} ms. Lines: ${JSON.stringify(lines)}`)
        await Bun.sleep(50)
      }
    },
    async finish(ms = CLI_STALL_LIMIT - 10_000) {
      const late = Symbol("late")
      const code = await Promise.race([child.exited, Bun.sleep(ms).then(() => late)])
      if (code === late) throw new Error(`The run did not exit. Lines: ${JSON.stringify(lines)}`)
      await reading
      return { code, stderr: await stderr }
    },
    kill() {
      if (child.exitCode === null) child.kill("SIGKILL")
    },
  }
}
