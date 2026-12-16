export * as Pdf from "./pdf.js"

import os from "node:os"
import { fileURLToPath } from "node:url"
import { Cause, Effect, PlatformError, Queue, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { Mime } from "../mime.js"

/** What one read may return of a PDF, and the length above which a whole read must name pages. */
export const MAX_PAGES_PER_CALL = 20
export const MAX_WHOLE_PAGES = 10
/** How long the child may take to count the pages, from its start, and then to cut the range asked for. */
export const COUNT_DEADLINE = "10 seconds"
export const CUT_DEADLINE = "120 seconds"
/** The most the child may write: a base64 cut of the largest PDF a read sends, plus room for its count line. */
export const MAX_ANSWER_BYTES = Math.ceil((Mime.MAX_INGEST_BYTES * 4) / 3) + 1024

export class Error extends Schema.TaggedError<Error>()("Pdf.Error", {
  resource: Schema.String,
  reason: Schema.Literals(["encrypted", "corrupt", "unavailable", "timeout", "stopped", "unstarted"]),
}) {
  // Written here on purpose: the library's own text can echo bytes from the file.
  override get message() {
    if (this.reason === "encrypted")
      return `Cannot read ${this.resource}: the PDF is encrypted, and Read opens only PDFs without a password.`
    if (this.reason === "corrupt") return `Cannot read ${this.resource}: the file is not a well-formed PDF.`
    if (this.reason === "timeout") return `Cannot read ${this.resource}: the PDF took too long to read.`
    if (this.reason === "stopped") return `Cannot read ${this.resource}: the PDF reader stopped before it finished.`
    if (this.reason === "unstarted") return `Cannot read ${this.resource}: the PDF reader could not be started on this host.`
    return `Cannot read ${this.resource}: PDF support is missing from this build.`
  }
}

/** The child wrote more than MAX_ANSWER_BYTES. The reader turns it into its own size refusal. */
export class AnswerTooLarge extends Schema.TaggedError<AnswerTooLarge>()("Pdf.AnswerTooLarge", {
  resource: Schema.String,
}) {}

/**
 * The strict spellings of a page range: `N`, `N-M` and the open `N-`, 1-based, with surrounding whitespace allowed.
 * `last` is Infinity for `N-`. Anything else, including a number with trailing text, is undefined.
 */
export const parseRange = (text: string) => {
  const match = /^(\d+)(?:(-)(\d*))?$/.exec(text.trim())
  if (!match) return
  const first = Number(match[1])
  const last = match[2] === undefined ? first : match[3] === "" ? Infinity : Number(match[3])
  if (!Number.isSafeInteger(first) || first < 1 || last < first) return
  // Only the open `N-` may be Infinity; a written number must be exact, or arithmetic on it is not.
  if (last !== Infinity && !Number.isSafeInteger(last)) return
  return { first, last }
}

/** The request header the child reads before the bytes. An open range leaves `last` out. */
export const Header = Schema.Struct({ first: Schema.optionalKey(Schema.Number), last: Schema.optionalKey(Schema.Number) })

const Answer = Schema.Union([
  Schema.Struct({ total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  Schema.Struct({ cut: Schema.String }),
  Schema.Struct({ refused: Schema.Literals(["encrypted", "corrupt", "unavailable"]) }),
])
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Answer))

/**
 * Counts the pages of a PDF and, for a range, cuts them into a new PDF, in a child process that exits after this one
 * read (pdf-child.ts): what the library allocates for a hostile file, and the pool of references it never frees, go
 * with the child. The count must arrive within COUNT_DEADLINE of the start and the cut within CUT_DEADLINE of the
 * count. A missed deadline, a child that ends without the line it owes, or an answer past MAX_ANSWER_BYTES ends the
 * child, as does an interrupted read: the child lives in this call's scope. `cut` is absent for a whole read and for a
 * range that starts past the last page.
 */
export const read = Effect.fn("Pdf.read")(
  function* (bytes: Uint8Array, resource: string, range?: { readonly first: number; readonly last: number }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [program, ...args] = childCommand()
    const header =
      range === undefined ? {} : { first: range.first, ...(Number.isFinite(range.last) ? { last: range.last } : {}) }
    const handle = yield* spawner.spawn(
      ChildProcess.make(program, args, {
        // The child is given bytes, never a path, so it needs no folder of the project; and it is given only the
        // variable that sends it to the PDF entry, so nothing about the project reaches it.
        cwd: os.tmpdir(),
        env: { ORBIT_PDF_CHILD: "1" },
        extendEnv: false,
        stdin: Stream.make(new TextEncoder().encode(`${JSON.stringify(header)}\n`), bytes),
        stderr: "ignore",
      }),
    ).pipe(
      // A host that cannot start processes at all (one built without a process spawner) refuses every read here too.
      Effect.catch(() =>
        Effect.logWarning("The PDF reader could not be started").pipe(
          Effect.andThen(Effect.fail(new Error({ resource, reason: "unstarted" }))),
        ),
      ),
    )
    const lines = yield* Queue.unbounded<string, AnswerTooLarge | PlatformError.PlatformError | Cause.Done>()
    let received = 0
    yield* handle.stdout.pipe(
      Stream.tap((chunk) => {
        received += chunk.length
        return received > MAX_ANSWER_BYTES ? Effect.fail(new AnswerTooLarge({ resource })) : Effect.void
      }),
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runIntoQueue(lines),
      Effect.forkScoped,
    )
    const next = (deadline: typeof COUNT_DEADLINE | typeof CUT_DEADLINE) =>
      Queue.take(lines).pipe(
        Effect.flatMap((line) => Effect.fromOption(decodeAnswer(line))),
        Effect.catch((error): Effect.Effect<never, AnswerTooLarge | Error> =>
          error instanceof AnswerTooLarge
            ? Effect.logWarning("The PDF reader's answer passed its size limit, so the read was refused").pipe(
                Effect.andThen(Effect.fail(error)),
              )
            : stopped(resource),
        ),
        Effect.timeoutOrElse({
          duration: deadline,
          orElse: () =>
            Effect.logWarning("The PDF reader ran past its deadline and was stopped").pipe(
              Effect.andThen(Effect.fail(new Error({ resource, reason: "timeout" }))),
            ),
        }),
      )

    const count = yield* next(COUNT_DEADLINE)
    if ("refused" in count) return yield* refuse(resource, count.refused)
    if (!("total" in count)) return yield* stopped(resource)
    if (range === undefined || range.first > count.total) return { total: count.total }
    const cut = yield* next(CUT_DEADLINE)
    if ("refused" in cut) return yield* refuse(resource, cut.refused)
    if (!("cut" in cut)) return yield* stopped(resource)
    return { total: count.total, cut: new Uint8Array(Buffer.from(cut.cut, "base64")) }
  },
  Effect.scoped,
)

const stopped = (resource: string) =>
  Effect.logWarning("The PDF reader stopped before it answered").pipe(
    Effect.andThen(Effect.fail(new Error({ resource, reason: "stopped" }))),
  )

const refuse = (resource: string, reason: "encrypted" | "corrupt" | "unavailable") =>
  (reason === "unavailable" ? Effect.logError("PDF library failed to load") : Effect.void).pipe(
    Effect.andThen(Effect.fail(new Error({ resource, reason }))),
  )

/**
 * The program that runs the child. A compiled binary is started again with ORBIT_PDF_CHILD set, and its entry
 * dispatches to the child first. Under a runtime the child entry is found from this module's own URL, never from a
 * path the folder the process runs in could supply: in source this is tool/pdf.ts, and the runtime resolves
 * tool/pdf-child.js to the .ts beside it; in the published dist this module is tool/pdf.js or a chunk in chunks/, and
 * tool/pdf-child.js is one folder up from either.
 *
 * Bun reads the bunfig.toml of the folder a process starts in, and runs the preload it names, and it loads the .env
 * files of that folder into the process's environment. The child starts in the temporary folder, which on Linux every
 * user of the machine can write to, so under Bun it is given an empty config and no .env file.
 *
 * `runtime` is this process's: whether it is a compiled binary, and whether Bun runs it.
 */
export const childCommand = (
  runtime = { compiled: globalThis.Bun?.isStandaloneExecutable, bun: process.versions.bun !== undefined },
) => {
  if (runtime.compiled) return [process.execPath]
  const entry = fileURLToPath(new URL("../tool/pdf-child.js", import.meta.url))
  if (runtime.bun) return [process.execPath, `--config=${os.devNull}`, "--no-env-file", entry]
  return [process.execPath, entry]
}
