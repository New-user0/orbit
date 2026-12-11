import { expect, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, Layer, Logger } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { fileLogger } from "../src/observability/logging.js"
import { UTIL_STALL_LIMIT } from "../../core/test/fixture/runner-stall.js"

// A path that a clone chose, with a sequence that sets the window title in it, and a key with a right-to-left override:
// what a log line can carry when it names a repository's files (class 9). The plain path is the control, which a log
// line keeps bare. A value is bare only when it is printable ASCII with no space, `=`, `"`, `\` or backtick, so a name
// with a backtick in it is quoted too.
const hostile = "/x/\u001b]0;pwn\u0007/AGENTS.md"
const control = "/x/plain"
const fields = { path: hostile, "k\u202e": 1, tick: "a`b" }

// What a terminal or a reader would act on, once the line breaks between the log lines are taken out.
const acting = (text: string) => text.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))

// The value of `path=` on a line, read back as the JSON it was written as.
const pathValue = (line: string) => {
  const match = / path=("(?:[^"\\]|\\.)*")/.exec(line)
  return match ? JSON.parse(match[1]!) : undefined
}

const check = (text: string) => {
  const lines = text.trim().split(/\r?\n/)
  const written = lines.find((line) => line.includes("message=hostile"))
  const plain = lines.find((line) => line.includes("message=control"))
  expect(acting(text)).toEqual([])
  expect(written).toBeDefined()
  expect(pathValue(written!)).toBe(hostile)
  expect(written).toContain('"k\\u202e"=1')
  expect(written).toContain(' tick="a`b"')
  expect(plain).toContain(` path=${control}`)
}

test("a log value with control characters is written as JSON, in the file and on stderr", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-logging-test-"))
  await using _ = {
    async [Symbol.asyncDispose]() {
      await fs.rm(dir, { recursive: true, force: true })
    },
  }

  // The file logger, which writes the log file that every process shares.
  const file = path.join(dir, "orbit.log")
  await Effect.all([Effect.logInfo("hostile", fields), Effect.logInfo("control", { path: control })]).pipe(
    Effect.provide(Logger.layer([fileLogger(file, "run-a")]).pipe(Layer.provide(NodeFileSystem.layer), Layer.orDie)),
    Effect.scoped,
    Effect.runPromise,
  )
  check(await Bun.file(file).text())

  // The loggers of a process, with `--print-logs` set: the same lines reach stderr. In a child, because the stderr logger
  // writes to the stderr of the process it runs in.
  const module = pathToFileURL(path.join(import.meta.dir, "../src/observability/logging.ts")).href
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { NodeFileSystem } from "@effect/platform-node"
        import { Effect, Layer, Logger } from "effect"
        const { loggers } = await import(${JSON.stringify(module)})
        await Effect.all([
          Effect.logInfo("hostile", ${JSON.stringify(fields)}),
          Effect.logInfo("control", { path: ${JSON.stringify(control)} }),
        ]).pipe(
          Effect.provide(Logger.layer(loggers(true, "test")).pipe(Layer.provide(NodeFileSystem.layer), Layer.orDie)),
          Effect.scoped,
          Effect.runPromise,
        )
      `,
    ],
    {
      cwd: path.join(import.meta.dir, ".."),
      env: {
        ...process.env,
        ORBIT_PRINT_LOGS: "1",
        XDG_CACHE_HOME: path.join(dir, "cache"),
        XDG_CONFIG_HOME: path.join(dir, "config"),
        XDG_DATA_HOME: path.join(dir, "data"),
        XDG_STATE_HOME: path.join(dir, "state"),
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    },
  )
  const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  expect(exitCode).toBe(0)
  check(stderr)
}, UTIL_STALL_LIMIT)

// Where a value stops being bare: the first and last printable ASCII characters and every character next to the ones a
// line cannot hold bare (space, `"`, `=`, `\`, backtick, DEL and the first and last C0 and C1 controls).
test("a log value is bare only when it is printable ASCII without space, =, a quote, a backslash or a backtick", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-logging-test-"))
  await using _ = {
    async [Symbol.asyncDispose]() {
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
  const bare = { b1: "!#$%&'()*+,-./09:;<>?@AZ[]^_az{|}~", b2: "a-b_1.2/c:d@e" }
  // The value, and what the line holds for it: JSON, with DEL and the C1 controls as \uXXXX escapes.
  const quoted = {
    q1: ["a b", '"a b"'],
    q2: ["a=b", '"a=b"'],
    q3: ['a"b', '"a\\"b"'],
    q4: ["a\\b", '"a\\\\b"'],
    q5: ["a`b", '"a`b"'],
    q6: ["a\u007fb", '"a\\u007fb"'],
    q7: ["a\u001fb", '"a\\u001fb"'],
    // ESC starts the sequences that retitle or redraw a terminal, so it gets its own row beside the last C0 control.
    q12: ["a\u001bb", '"a\\u001bb"'],
    q8: ["a\u0080b", '"a\\u0080b"'],
    q9: ["a\u009fb", '"a\\u009fb"'],
    q10: ["a\u00e9b", '"a\u00e9b"'],
    q11: ["", '""'],
  } as const
  const file = path.join(dir, "orbit.log")
  const values = Object.fromEntries(Object.entries(quoted).map(([key, [value]]) => [key, value]))
  await Effect.logInfo("edge", { ...bare, ...values }).pipe(
    Effect.provide(Logger.layer([fileLogger(file, "run-b")]).pipe(Layer.provide(NodeFileSystem.layer), Layer.orDie)),
    Effect.scoped,
    Effect.runPromise,
  )
  const line = (await Bun.file(file).text()).trim()
  expect(Object.entries(bare).filter(([key, value]) => !line.includes(` ${key}=${value}`))).toEqual([])
  expect(Object.entries(quoted).filter(([key, [, written]]) => !line.includes(` ${key}=${written}`))).toEqual([])
})
