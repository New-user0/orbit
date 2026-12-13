export * as Ripgrep from "./ripgrep.js"

import { Context, Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { Entry, Match } from "@orbit/schema/filesystem"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { collectStream, waitForAbort } from "@orbit/util/process"
import { Environment } from "./environment/index.js"
import { NonNegativeInt, PositiveInt, RelativePath } from "./schema.js"
import { RipgrepBinary } from "./ripgrep/binary.js"

/**
 * Small core-owned ripgrep execution adapter. It deliberately exposes raw
 * process-oriented rows, not model text or permission behavior. Search maps
 * these rows into filesystem results; leaf tools own
 * presentation and permission prompts.
 */

const ERROR_BYTES = 8 * 1024
const MAX_SUBMATCHES = 100
/** Longest line text returned for a row; longer lines are cut to a window around the first match. */
export const MAX_LINE_COLUMNS = 500
const LINE_LEAD_COLUMNS = 100
/** Most characters one match record (a multiline match) keeps; later lines are summarized. */
export const MAX_RECORD_CHARS = 20_000
/** Most bytes of ripgrep's output one search reads. The rest is not read, and the caller is told (`onCapped`). */
export const MAX_OUTPUT_BYTES = 20 * 1024 * 1024
/** Version-control folders that no search or listing reaches into. */
export const VCS_DIRECTORIES = [".git", ".svn", ".hg", ".bzr", ".jj", ".sl"] as const
// A bare name excludes the folder and any file of that name (a worktree's `.git` pointer), at any depth.
const vcsGlobs = VCS_DIRECTORIES.map((dir) => `--glob=!**/${dir}`)

// ripgrep gives {bytes} (base64) instead of {text} for anything that is not valid UTF-8.
const RawText = Schema.Union([Schema.Struct({ text: Schema.String }), Schema.Struct({ bytes: Schema.String })])

const RawMatch = Schema.Struct({
  type: Schema.Literals(["match", "context"]),
  data: Schema.Struct({
    path: RawText,
    lines: RawText,
    line_number: PositiveInt,
    absolute_offset: NonNegativeInt,
    submatches: Schema.Array(
      Schema.Struct({
        start: NonNegativeInt,
        end: NonNegativeInt,
      }),
    ),
  }),
})
// The last record of a file. A `binary_offset` says ripgrep met a NUL byte in it after the rows it had already written.
const RawEnd = Schema.Struct({
  type: Schema.Literal("end"),
  data: Schema.Struct({ path: RawText, binary_offset: Schema.NullOr(NonNegativeInt) }),
})
const decodeJsonRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const decodeMatch = Schema.decodeUnknownOption(RawMatch)
const decodeEnd = Schema.decodeUnknownOption(RawEnd)

// What a content search reads from ripgrep, in the order it comes.
type GrepEvent =
  | { readonly kind: "row"; readonly row: GrepRow }
  | { readonly kind: "binary"; readonly path: string }
  | { readonly kind: "cut"; readonly path: string }
  | { readonly kind: "skipped" }

type GrepRow = {
  readonly path: string
  readonly line_number: number
  readonly absolute_offset: number
  readonly text: string
  readonly submatches: readonly Span[]
}

export class Error extends Schema.TaggedError<Error>()("Ripgrep.Error", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class InvalidPatternError extends Schema.TaggedError<InvalidPatternError>()("Ripgrep.InvalidPatternError", {
  pattern: Schema.String,
  message: Schema.String,
}) {}

export interface FindInput {
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  readonly exclude?: readonly string[]
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
  readonly onEntry?: (entry: Entry) => Effect.Effect<void>
}

export interface GlobInput {
  readonly cwd: string
  readonly pattern: string
  readonly limit: number
  /** Hidden files are listed unless this is `false`. */
  readonly hidden?: boolean
  readonly follow?: boolean
  readonly signal?: AbortSignal
}

export interface GrepInput<Row = never> {
  readonly cwd: string
  readonly pattern: string
  readonly file?: string
  readonly include?: string
  readonly literal?: boolean
  readonly caseSensitive?: boolean
  /** ripgrep file type, for example `ts` or `py`. */
  readonly type?: string
  /** Let patterns span lines. */
  readonly multiline?: boolean
  /** Lines of context before and after each match; context rows come back with no submatches. */
  readonly before?: number
  readonly after?: number
  /** Most results to read. With none, ripgrep's whole output is read, up to `MAX_OUTPUT_BYTES` of it. */
  readonly limit?: number
  readonly signal?: AbortSignal
  /** Told of each result as it arrives, so a caller that stops the search early keeps what it was told of. */
  readonly onRow?: (row: Row) => Effect.Effect<void>
  /** Told when ripgrep's output passed `MAX_OUTPUT_BYTES`: the results are then not all there is. */
  readonly onCapped?: () => Effect.Effect<void>
  /**
   * `grep` only. Told of each file that ripgrep matched and then took for binary. None of that file's rows is returned,
   * so no byte of it reaches the caller.
   */
  readonly onBinary?: (path: RelativePath) => Effect.Effect<void>
  /**
   * `grep` only. Told of each file that ripgrep was still writing when its output passed `MAX_OUTPUT_BYTES`. Its rows
   * read before the cut are returned, but its `end` record was not read, so whether ripgrep would have taken it for
   * binary is not known.
   */
  readonly onCut?: (path: RelativePath) => Effect.Effect<void>
  /** `grep` only. Told of each match or context record that could not be decoded; it is left out. */
  readonly onSkipped?: () => Effect.Effect<void>
}

export interface FileCount {
  readonly path: RelativePath
  readonly count: number
}

export interface Interface {
  readonly find: (input: FindInput) => Effect.Effect<readonly Entry[], Error>
  readonly glob: (input: GlobInput) => Effect.Effect<readonly Entry[], Error>
  /** Matching rows and their context rows: each file's together and in line order, the files in no set order. */
  readonly grep: (input: GrepInput<Match>) => Effect.Effect<readonly Match[], Error | InvalidPatternError>
  /** Paths of files with at least one match, in no set order. */
  readonly files: (input: GrepInput<RelativePath>) => Effect.Effect<readonly RelativePath[], Error | InvalidPatternError>
  /** The number of matching lines in each file, in no set order. */
  readonly count: (input: GrepInput<FileCount>) => Effect.Effect<readonly FileCount[], Error | InvalidPatternError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Ripgrep") {}

type Span = { readonly start: number; readonly end: number }

/**
 * ripgrep ignores `--max-columns` with `--json`, so long lines are cut here. `submatches` are in characters of `text`.
 * Every physical line of the record is measured on its own, so a multiline match of short lines comes back whole. The
 * line holding the first submatch gets a window that starts shortly before it; other long lines are cut from their
 * start. Submatches that start in a cut part are dropped, and one that runs into a cut ends there. A record past
 * MAX_RECORD_CHARS keeps its first lines and ends with a marker.
 */
export const clipLine = (text: string, submatches: readonly Span[]) => {
  const first = submatches[0]?.start ?? 0
  const isLowSurrogate = (line: string, index: number) => {
    const code = line.charCodeAt(index)
    return code >= 0xdc00 && code <= 0xdfff
  }
  // Pieces of the record that come through unchanged, with where they start in the output.
  const pieces: { from: number; to: number; at: number }[] = []
  let out = ""
  let position = 0
  let dropped = 0
  while (position < text.length) {
    if (out.length > MAX_RECORD_CHARS) {
      dropped = text.slice(position).split("\n").length - (text.endsWith("\n") ? 1 : 0)
      break
    }
    const newline = text.indexOf("\n", position)
    const lineEnd = newline < 0 ? text.length : newline + 1
    const separator = newline < 0 ? "" : newline > position && text[newline - 1] === "\r" ? "\r\n" : "\n"
    const line = text.slice(position, lineEnd - separator.length)
    if (line.length <= MAX_LINE_COLUMNS) {
      const last = pieces.at(-1)
      if (last && last.to === position && last.at + (last.to - last.from) === out.length) last.to = lineEnd
      else pieces.push({ from: position, to: lineEnd, at: out.length })
      out += line + separator
      position = lineEnd
      continue
    }
    const lead = first >= position && first < lineEnd ? Math.max(0, first - position - LINE_LEAD_COLUMNS) : 0
    // Never start or end inside a surrogate pair.
    const start = lead > 0 && isLowSurrogate(line, lead) ? lead - 1 : lead
    const limit = Math.min(line.length, start + MAX_LINE_COLUMNS)
    const end = limit < line.length && isLowSurrogate(line, limit) ? limit - 1 : limit
    out += start > 0 ? "…" : ""
    const last = pieces.at(-1)
    // A line cut only at its end continues the piece before it.
    if (start === 0 && last && last.to === position && last.at + (last.to - last.from) === out.length) last.to = position + end
    else pieces.push({ from: position + start, to: position + end, at: out.length })
    out += `${line.slice(start, end)}${end < line.length ? "…" : ""} [line truncated: ${line.length} chars]${separator}`
    position = lineEnd
  }
  if (dropped > 0) out += `${out.endsWith("\n") ? "" : "\n"}[match continues for ${dropped} more lines]\n`
  return {
    text: out,
    submatches: submatches.flatMap((submatch) => {
      const piece = pieces.find((candidate) => submatch.start >= candidate.from && submatch.start <= candidate.to)
      if (!piece) return []
      const start = piece.at + submatch.start - piece.from
      const end = piece.at + Math.min(submatch.end, piece.to) - piece.from
      return [{ text: out.slice(start, end), start, end }]
    }),
  }
}

/** Converts ripgrep's UTF-8 byte offsets (into the UTF-8 form of `text`) to character offsets. */
const toCharacters = (text: string, submatches: readonly Span[]) => {
  if (submatches.length === 0) return []
  if (Buffer.byteLength(text) === text.length) return submatches
  const wanted = [...new Set(submatches.flatMap((submatch) => [submatch.start, submatch.end]))].sort((x, y) => x - y)
  const characters = new Map<number, number>()
  let byte = 0
  let character = 0
  let next = 0
  for (const point of text) {
    while (next < wanted.length && wanted[next]! <= byte) characters.set(wanted[next++]!, character)
    if (next >= wanted.length) break
    byte += Buffer.byteLength(point)
    character += point.length
  }
  while (next < wanted.length) characters.set(wanted[next++]!, character)
  return submatches.map((submatch) => ({ start: characters.get(submatch.start)!, end: characters.get(submatch.end)! }))
}

/**
 * Text of a ripgrep field. Bytes that are not valid UTF-8 become U+FFFD. The submatch offsets count the raw bytes (a
 * U+FFFD is 3 bytes for a bad byte of 1), so they are converted by decoding the segments between them.
 */
const decodeText = (field: typeof RawText.Type, submatches: readonly Span[] = []) => {
  if ("text" in field) return { text: field.text, submatches: toCharacters(field.text, submatches) }
  const raw = Buffer.from(field.bytes, "base64")
  const bounds = [...new Set([0, raw.length, ...submatches.flatMap((x) => [x.start, x.end])])]
    .filter((offset) => offset <= raw.length)
    .sort((x, y) => x - y)
  const decoder = new TextDecoder()
  const characters = new Map<number, number>()
  const text = bounds.reduce((joined, offset, index) => {
    characters.set(offset, joined.length)
    return index === bounds.length - 1 ? joined : joined + decoder.decode(raw.subarray(offset, bounds[index + 1]))
  }, "")
  return {
    text,
    submatches: submatches.map((x) => ({
      start: characters.get(Math.min(x.start, raw.length))!,
      end: characters.get(Math.min(x.end, raw.length))!,
    })),
  }
}

const failure = (message: string, cause?: unknown) => new Error({ message, cause })

// Outside Windows a `\` is part of a file's name, which a clone chooses: the file `a\b.txt` is not `b.txt` in a folder
// `a` (class 9). Only Windows reads it as a separator.
const normalizePath = (value: string) =>
  process.platform === "win32"
    ? value
        .replace(/^(?:\.[\\/])+/u, "")
        .replace(/^[\\/]+/u, "")
        .replaceAll("\\", "/")
    : value.replace(/^(?:\.\/)+/u, "").replace(/^\/+/u, "")

/**
 * How ripgrep is asked to write its output, and where each record of it ends. A clone names its files as it likes, a
 * line break or a carriage return included, so no output that names a file is read by lines: a list of paths and a list
 * of counts are written with `--null`, and a search with `--json`, which writes a line break or a carriage return inside
 * a string as an escape (class 9). Every run takes one of these, so there is no reading by lines to fall back to.
 */
const framings = {
  // A path and a NUL.
  paths: { flag: "--null", end: /\0/g },
  // A path, a NUL, the count and a line break.
  counts: { flag: "--null", end: /\0\d+\n/g },
  // One JSON object and a line break.
  json: { flag: "--json", end: /\n/g },
} as const

/**
 * Splits ripgrep's text into records, each running to the last character of a match of `end` (a global pattern), that
 * character left out. Text after the last match is not a whole record, so it is never passed on.
 */
const splitRecords =
  (end: RegExp) =>
  <E>(text: Stream.Stream<string, E>) =>
    text.pipe(
      Stream.mapAccum(
        () => "",
        (rest, chunk): readonly [string, ReadonlyArray<string>] => {
          const buffer = rest + chunk
          const records: string[] = []
          let from = 0
          for (const match of buffer.matchAll(end)) {
            records.push(buffer.slice(from, match.index + match[0].length - 1))
            from = match.index + match[0].length
          }
          return [buffer.slice(from), records]
        },
      ),
    )

const isInvalidPattern = (stderr: string) =>
  stderr.includes("regex parse error") || stderr.includes("error parsing regex")

// ripgrep could not start its worker threads, as on a system out of processes or threads (EAGAIN).
const isThreadFailure = (stderr: string) => /failed to spawn thread|EAGAIN|os error 11\b/i.test(stderr)

class ThreadError extends Schema.TaggedError<ThreadError>()("Ripgrep.ThreadError", { message: Schema.String }) {}

/**
 * Holds each file's rows until its `end` record, then passes them on, or, when ripgrep took the file for binary, passes
 * on only its path. A record that does not decode is passed on as skipped, and so is a row whose file never ended in a
 * run that ripgrep finished. When the run was cut at `MAX_OUTPUT_BYTES` (`capped`), the files in progress never reach
 * their `end`: their rows were read whole and are passed on, and each such file is passed on as cut. Nothing in the rows
 * says whether the file is binary: ripgrep writes a NUL byte only in a line that holds one, and a search of a folder
 * stops a file at its first NUL without writing that line.
 */
const groupFiles = <E, R>(records: Stream.Stream<unknown, E, R>, capped: () => boolean) =>
  records.pipe(
    Stream.mapAccum(
      () => new Map<string, GrepRow[]>(),
      (held, json): readonly [Map<string, GrepRow[]>, ReadonlyArray<GrepEvent>] => {
        const type = typeof json === "object" && json !== null && "type" in json ? json.type : undefined
        if (type === "match" || type === "context") {
          const match = decodeMatch(json)
          if (Option.isNone(match)) return [held, [{ kind: "skipped" }]]
          const row = toRow(match.value)
          // Added in place: a file cut at the bound can hold tens of thousands of rows.
          const rows = held.get(row.path)
          if (rows) rows.push(row)
          else held.set(row.path, [row])
          return [held, []]
        }
        const end = type === "end" ? decodeEnd(json) : Option.none()
        if (Option.isNone(end)) return [held, []]
        const file = normalizePath(decodeText(end.value.data.path).text)
        const rows = held.get(file) ?? []
        held.delete(file)
        if (end.value.data.binary_offset !== null) return [held, [{ kind: "binary", path: file }]]
        return [held, rows.map((row) => ({ kind: "row", row }))]
      },
      {
        onHalt: (held): ReadonlyArray<GrepEvent> =>
          capped()
            ? [...held].flatMap(([path, rows]): ReadonlyArray<GrepEvent> => [
                ...rows.map((row) => ({ kind: "row" as const, row })),
                { kind: "cut", path },
              ])
            : [...held.values()].flat().map(() => ({ kind: "skipped" })),
      },
    ),
  )

const toRow = (match: typeof RawMatch.Type): GrepRow => {
  const lines = decodeText(match.data.lines, match.data.submatches.slice(0, MAX_SUBMATCHES))
  return {
    path: normalizePath(decodeText(match.data.path).text),
    line_number: match.data.line_number,
    absolute_offset: match.data.absolute_offset,
    text: lines.text,
    submatches: lines.submatches,
  }
}

const toMatch = (row: GrepRow) =>
  Match.make({
    entry: Entry.make({ path: RelativePath.make(row.path), type: "file" }),
    line: row.line_number,
    offset: row.absolute_offset,
    ...clipLine(row.text, row.submatches),
  })

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const binary = yield* RipgrepBinary.Service

    const run = <A>(input: {
      readonly cwd: string
      readonly args: string[]
      readonly limit?: number
      readonly signal?: AbortSignal
      /** How ripgrep writes its output. `run` passes the flag that asks for it. */
      readonly framing: keyof typeof framings
      /** Turns ripgrep's records into results. `capped` says, once the records end, whether the bound cut them short. */
      readonly parse: <E>(records: Stream.Stream<string, E>, capped: () => boolean) => Stream.Stream<A, E | Error>
      readonly pattern?: string
      readonly onItem?: (item: A) => Effect.Effect<void>
      readonly onCapped?: () => Effect.Effect<void>
    }) => {
      const attempt = (args: string[]) =>
        Effect.scoped(
          Effect.gen(function* () {
            // The lookup's message says where ripgrep was looked for and how to provide it, so it is the error shown.
            const filepath = yield* binary.filepath.pipe(Effect.mapError((cause) => failure(cause.message, cause)))
            // Hosted environments will resolve rg through their driver image; the spawner is the execution seam.
            const handle = yield* environment.spawner.spawn(
              ChildProcess.make(filepath, args, { cwd: input.cwd, extendEnv: true, stdin: "ignore" }),
            )
            const stderrFiber = yield* collectStream(handle.stderr, ERROR_BYTES).pipe(
              Effect.map((output) => output.buffer.toString("utf8")),
              Effect.forkScoped,
            )
            let observed = 0
            let read = 0
            const items = input.parse(
              Stream.decodeText(handle.stdout).pipe(
                splitRecords(framings[input.framing].end),
                Stream.filter((record) => record.length > 0),
                // Whole records only, so the last record read is never cut short.
                Stream.takeWhile((record) => (read += Buffer.byteLength(record) + 1) <= MAX_OUTPUT_BYTES),
              ),
              () => read > MAX_OUTPUT_BYTES,
            ).pipe(
              Stream.tap((row) => {
                if (!input.onItem || (input.limit !== undefined && observed++ >= input.limit)) return Effect.void
                return input.onItem(row)
              }),
            )
            const rows = yield* (input.limit === undefined ? items : Stream.take(items, input.limit + 1)).pipe(
              Stream.runCollect,
            )
            if (input.limit !== undefined && rows.length > input.limit) return rows.slice(0, input.limit)
            // ripgrep is stopped with the scope, so the rest of its output is never waited for.
            if (read > MAX_OUTPUT_BYTES) {
              if (input.onCapped) yield* input.onCapped()
              return rows
            }

            const code = yield* handle.exitCode
            const stderr = yield* Fiber.join(stderrFiber)
            if (input.pattern && code === 2 && isInvalidPattern(stderr)) {
              return yield* new InvalidPatternError({ pattern: input.pattern, message: stderr.trim() })
            }
            if (code !== 0 && code !== 1 && rows.length === 0 && isThreadFailure(stderr)) {
              return yield* new ThreadError({ message: stderr.trim() })
            }
            if (code !== 0 && code !== 1 && code !== 2) {
              return yield* failure(stderr.trim() || `ripgrep failed with code ${code}`)
            }
            return code === 1 ? [] : rows
          }),
        )
      // A ripgrep that could not start its threads is run once more with one thread, for this search only.
      const args = [framings[input.framing].flag, ...input.args]
      const program = attempt(args).pipe(
        Effect.catchTag("Ripgrep.ThreadError", () => attempt(["--threads=1", ...args])),
        Effect.catchTag("Ripgrep.ThreadError", (error) => Effect.fail(failure(error.message))),
      )
      const abortable = input.signal ? program.pipe(Effect.raceFirst(waitForAbort(input.signal))) : program
      return abortable.pipe(
        Effect.mapError((cause) =>
          cause instanceof Error || cause instanceof InvalidPatternError
            ? cause
            : failure("ripgrep execution failed", cause),
        ),
      )
    }

    const searchArgs = (input: GrepInput) => [
      "--no-config",
      "--hidden",
      "--no-messages",
      ...(input.literal ? ["--fixed-strings"] : []),
      ...(input.caseSensitive === false ? ["--ignore-case"] : []),
      ...(input.multiline ? ["--multiline", "--multiline-dotall"] : []),
      ...(input.type ? [`--type=${input.type}`] : []),
      ...(input.include ? [`--glob=${input.include}`] : []),
      ...vcsGlobs,
    ]

    return Service.of({
      glob: (input) =>
        run<string>({
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          framing: "paths",
          args: [
            "--no-config",
            "--files",
            // Oldest first, as a listing by modification time reads. Hidden files and files that .gitignore names are
            // listed: a search for a file by name is not a search of what a build leaves out.
            "--sort=modified",
            ...(input.hidden === false ? [] : ["--hidden"]),
            "--no-ignore",
            ...(input.follow ? ["--follow"] : []),
            `--glob=${input.pattern}`,
            // Positive globs override rg's hidden-file filter; exclude before applying the result limit.
            ...(input.hidden === false ? ["--glob=!**/.*"] : []),
            ...vcsGlobs,
            ".",
          ],
          parse: (records) => records.pipe(Stream.map(normalizePath)),
        }).pipe(
          Effect.map((result) =>
            result.map((relative) =>
              Entry.make({
                path: RelativePath.make(relative),
                type: "file",
              }),
            ),
          ),
          Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause))),
        ),
      find: (input) =>
        run<Entry>({
          cwd: input.cwd,
          limit: input.limit,
          signal: input.signal,
          framing: "paths",
          args: [
            "--no-config",
            "--files",
            ...(input.hidden ? ["--hidden"] : []),
            ...(input.follow ? ["--follow"] : []),
            ...(input.pattern === "*" ? [] : [`--glob=${input.pattern}`]),
            ...(input.exclude ?? []).map((pattern) => `--glob=!${pattern}`),
            ...vcsGlobs,
            ".",
          ],
          parse: (records) =>
            records.pipe(
              Stream.map((record) => Entry.make({ path: RelativePath.make(normalizePath(record)), type: "file" })),
            ),
          onItem: input.onEntry,
        }).pipe(Effect.catchTag("Ripgrep.InvalidPatternError", (cause) => Effect.fail(failure(cause.message, cause)))),
      grep: (input) => {
        let skipped = 0
        return run<GrepEvent>({
          ...input,
          // Context rows count toward the row limit too, so leave room for them around every match.
          limit: input.limit === undefined ? undefined : input.limit * (1 + (input.before ?? 0) + (input.after ?? 0)),
          framing: "json",
          args: [
            ...searchArgs(input),
            ...(input.before ? [`--before-context=${input.before}`] : []),
            ...(input.after ? [`--after-context=${input.after}`] : []),
            "--",
            input.pattern,
            input.file ?? ".",
          ],
          parse: (records, capped) =>
            groupFiles(
              records.pipe(
                Stream.mapEffect((record) =>
                  decodeJsonRecord(record).pipe(Effect.mapError((cause) => failure("Invalid ripgrep JSON output", cause))),
                ),
              ),
              capped,
            ),
          onItem: (event) => {
            if (event.kind === "row") return input.onRow ? input.onRow(toMatch(event.row)) : Effect.void
            if (event.kind === "binary")
              return input.onBinary ? input.onBinary(RelativePath.make(event.path)) : Effect.void
            if (event.kind === "cut") return input.onCut ? input.onCut(RelativePath.make(event.path)) : Effect.void
            // One record that cannot be decoded costs only itself.
            skipped++
            return input.onSkipped ? input.onSkipped() : Effect.void
          },
        }).pipe(
          Effect.map((events) => events.flatMap((event) => (event.kind === "row" ? [toMatch(event.row)] : []))),
          // One line for the search, however many records it skipped, and also for a search stopped at its deadline.
          Effect.ensuring(
            Effect.suspend(() =>
              skipped === 0
                ? Effect.void
                : Effect.logWarning("Skipped ripgrep records that could not be decoded", { skipped }),
            ),
          ),
        )
      },
      files: (input) =>
        run<RelativePath>({
          ...input,
          framing: "paths",
          args: [...searchArgs(input), "--files-with-matches", "--", input.pattern, input.file ?? "."],
          parse: (records) => records.pipe(Stream.map((record) => RelativePath.make(normalizePath(record)))),
          onItem: input.onRow,
        }),
      count: (input) =>
        run<FileCount>({
          ...input,
          // `--count` counts matching lines, not every match on them.
          framing: "counts",
          args: [...searchArgs(input), "--count", "--with-filename", "--", input.pattern, input.file ?? "."],
          parse: (records) =>
            records.pipe(
              Stream.map((record) => {
                const split = record.lastIndexOf("\0")
                return {
                  path: RelativePath.make(normalizePath(record.slice(0, split))),
                  count: Number(record.slice(split + 1)),
                }
              }),
            ),
          onItem: input.onRow,
        }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Environment.node, RipgrepBinary.node] })
