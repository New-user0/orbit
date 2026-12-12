export * as GrepTool from "./grep.js"

import type { Context } from "@orbit/plugin/effect/plugin"
import { ToolFailure } from "@orbit/ai"
import { progress } from "@orbit/util/plain"
import { SandboxPlatform } from "@orbit/util/sandbox-platform"
import { Tool } from "../../tool.js"
import { Effect, Schema } from "effect"
import os from "os"
import path from "path"
import { Environment } from "../../environment/index.js"
import { FileSystem } from "../../filesystem.js"
import { Location } from "../../location.js"
import { FileAccess } from "../../file-access.js"
import { Permission } from "../../permission.js"
import { SearchFilter } from "./search-filter.js"
import { Ripgrep } from "../../ripgrep.js"
import { Token } from "../../util/token.js"
import { NonNegativeInt, RelativePath } from "../../schema.js"

export const name = "Grep"

/** A content page stops before its rendered text would pass this many estimated tokens. */
export const MAX_OUTPUT_TOKENS = 25_000

const ContextLines = NonNegativeInt.check(Schema.isLessThanOrEqualTo(20))

export const Input = Schema.Struct({
  pattern: FileSystem.GrepInput.fields.pattern
    .check(Schema.isMinLength(1, { message: "Pattern must not be empty" }))
    .annotate({
      description: "Regular expression or literal text to match in file contents.",
    }),
  path: Schema.optionalKey(RelativePath).annotate({
    description: "File or directory to search. Defaults to the current working directory.",
  }),
  include: FileSystem.GrepInput.fields.include.annotate({
    description: 'Glob pattern to filter files (for example, "*.js" or "*.{ts,tsx}")',
  }),
  literal: FileSystem.GrepInput.fields.literal.annotate({
    description: "Treat `pattern` as exact text instead of a regular expression (default: false).",
  }),
  caseSensitive: FileSystem.GrepInput.fields.caseSensitive.annotate({
    description: "Use case-sensitive matching (default: true).",
  }),
  limit: FileSystem.GrepInput.fields.limit.annotate({
    description: `Maximum number of matches, files, or counts to return (default: ${FileSystem.DEFAULT_GREP_LIMIT}). 0 returns every result from \`offset\` on.`,
  }),
  offset: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Number of results to skip before returning `limit` results, for paging (default: 0).",
  }),
  outputMode: Schema.optionalKey(Schema.Literals(["content", "files_with_matches", "count"])).annotate({
    description:
      '"files_with_matches" returns only file paths, most recently modified first (default), "content" returns matching lines, and "count" returns the number of matching lines per file.',
  }),
  type: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_+-]+$/))).annotate({
    description:
      'ripgrep file type to search, for example "ts", "py", or "rust". For a type ripgrep already knows, this is quicker than an `include` glob.',
  }),
  multiline: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Let the pattern span lines, with `.` matching newlines (default: false).",
  }),
  context: Schema.optionalKey(ContextLines).annotate({
    description: 'Lines of context to show before and after each match. Only for "content" mode.',
  }),
  before: Schema.optionalKey(ContextLines).annotate({
    description: 'Lines of context to show before each match. Ignored when `context` is set. Only for "content" mode.',
  }),
  after: Schema.optionalKey(ContextLines).annotate({
    description: 'Lines of context to show after each match. Ignored when `context` is set. Only for "content" mode.',
  }),
})

/** A file that ripgrep matched and then took for binary. It stands for the file, and holds none of the file's bytes. */
const BinaryFile = Schema.Struct({ entry: FileSystem.Entry, binary: Schema.Literal(true) })
const Matches = Schema.Array(Schema.Union([FileSystem.Match, BinaryFile]))
export const Output = Schema.Union([
  Matches,
  Schema.Struct({ files: Schema.Array(RelativePath) }),
  Schema.Struct({ counts: Schema.Array(Schema.Struct({ path: RelativePath, count: NonNegativeInt })) }),
])
type EncodedOutput = typeof Matches.Encoded
type ContentRow = typeof Matches.Type[number]

/** A match row, or the one row that stands for a binary file. */
const isResult = (row: EncodedOutput[number]) => "binary" in row || row.submatches.length > 0

const pageContent = (lines: string[], notes: ReadonlyArray<string>) =>
  [...lines, ...(notes.length === 0 ? [] : ["", ...notes])].join("\n")

/** The note under an empty files or count page of a search whose output passed ripgrep's bound. */
const stopped = `(Results are truncated: the search stopped early because ripgrep wrote more than ${Ripgrep.MAX_OUTPUT_BYTES / 1024 / 1024} MB. Narrow the path or pattern to see more.)`

/** The note under a files or count page that is not the end of the search: the offset that continues it, if any. */
const truncation = (next: number | undefined) =>
  next === undefined
    ? stopped
    : `(Results are truncated. Use \`offset: ${next}\` to see more, or narrow the path or pattern.)`

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/**
 * A searched file's line as the model, ACP, VS Code and a transcript are given it, whatever ripgrep took the file for:
 * every character `progress` writes out is written out, so an escape sequence, a bell or a right-to-left override shows
 * as text and does not act on a terminal or reorder the line (class 9). Tabs stay, and so do the line breaks a multiline
 * match spans; a carriage return before one is dropped, and any other is written out.
 */
const written = (text: string) =>
  text
    .replace(/\r\n/g, "\n")
    .split(/([\t\n])/)
    .map((part) => (part === "\t" || part === "\n" ? part : progress(part)))
    .join("")

/**
 * Format raw search matches into concise model content. Context rows carry no submatches and print with a `-`
 * separator; a gap between rows of the same file prints as `--`. A binary file prints as one line with its path.
 */
export const toModelContent = (matches: EncodedOutput, notes: ReadonlyArray<string> = []) => {
  const found = matches.filter(isResult).length
  const lines = found === 0 ? ["No matches found"] : [`Found ${found} matches`]
  const context = matches.some((row) => !isResult(row))
  let current = ""
  let previous = 0
  for (const match of matches) {
    if ("binary" in match) {
      if (lines.length > 1) lines.push("")
      lines.push(`${progress(match.entry.path)}: binary file matches`)
      current = ""
      continue
    }
    if (current !== match.entry.path) {
      if (lines.length > 1) lines.push("")
      current = match.entry.path
      lines.push(`${progress(match.entry.path)}:`)
    } else if (match.line > previous + 1 && context) lines.push("  --")
    previous = match.line
    lines.push(
      `  Line ${match.line}${match.submatches.length === 0 ? "-" : ":"} ${written(match.text.replace(/\r?\n$/, ""))}`,
    )
  }
  return pageContent(lines, notes)
}

/** Grep leaf that defaults its filesystem root to the active Location. */
export const Plugin = {
  id: "orbit.tool.grep",
  effect: Effect.fn("GrepTool.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    const ripgrep = yield* Ripgrep.Service
    const location = yield* Location.Service
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const deadline = FileSystem.grepTimeoutMs(
      SandboxPlatform.platform({ platform: process.platform, release: os.release(), env: process.env }),
    )

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { authorizes: true, codemode: false },
          traits: { readOnly: true, concurrencySafe: true, interruptBehavior: "cancel", maxResultChars: 20_000 },
          description: `Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with \`path\` or \`include\`. By default it lists the files that match, most recently modified first; set \`outputMode\` to "content" for the matching lines with their line numbers, or to "count" for the number of matching lines in each file. A page holds up to ${FileSystem.DEFAULT_GREP_LIMIT} results by default (\`limit: 0\` lifts that), and a content page stops earlier when its text would pass about ${MAX_OUTPUT_TOKENS.toLocaleString("en-US")} tokens; when results are truncated the note gives the \`offset\` that continues the search. Lines longer than ${Ripgrep.MAX_LINE_COLUMNS} characters are clipped around the first match. A search still running after ${deadline / 1_000} seconds is stopped and returns what it found, marked as possibly incomplete.`,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const source = { type: "tool" as const, messageID: context.messageID, id: context.id }
              // A search reads what it searches, so the person's Read rules for that path decide it as they decide a
              // Read of it: a Read deny of `*.env` covers a search of `.env`. The pattern is asked about below.
              const target = yield* access.authorizeRead(input.path ?? ".", context)
              yield* permission.assert({
                action: name,
                resources: [input.pattern],
                save: ["*"],
                metadata: {
                  root: ".",
                  // The searched place as resolved here, so a client shows it rather than the input's spelling, and the
                  // real place when a link in an untrusted project leads there.
                  path: target.place,
                  include: input.include,
                  literal: input.literal,
                  caseSensitive: input.caseSensitive,
                  limit: input.limit,
                },
                sessionID: context.sessionID,
                agent: context.agent,
                source,
              })
              const root = target.absolute
              const type = yield* Environment.typeFollowing(environment.files, root).pipe(
                Effect.catchTag("Environment.NotFound", () =>
                  Effect.fail(new ToolFailure({ message: `Search path does not exist: ${input.path ?? "."}` })),
                ),
              )
              const cwd = type === "directory" ? root : path.dirname(root)
              const limit = input.limit ?? FileSystem.DEFAULT_GREP_LIMIT
              const offset = input.offset ?? 0
              // A limit of 0 lifts the cap: the page runs to the last result.
              const end = limit === 0 ? Infinity : offset + limit
              const relative = (file: string) =>
                RelativePath.make(path.relative(location.directory, path.resolve(cwd, file)))
              const search = {
                cwd,
                pattern: input.pattern,
                file: type === "file" ? path.basename(root) : undefined,
                include: input.include,
                literal: input.literal,
                caseSensitive: input.caseSensitive,
                type: input.type,
                multiline: input.multiline,
              }
              // ripgrep runs once, in parallel, with no bound but the size of its output, so every result is collected
              // and then sorted here: the same search pages the same order on every call. Each result is kept as it
              // arrives, so a search that reaches its deadline is stopped and answers with what it had found.
              const collect = <Row, E>(
                run: (report: {
                  readonly onRow: (row: Row) => Effect.Effect<void>
                  readonly onCapped: () => Effect.Effect<void>
                  readonly onBinary: (file: RelativePath) => Effect.Effect<void>
                  readonly onSkipped: () => Effect.Effect<void>
                  readonly onCut: (file: RelativePath) => Effect.Effect<void>
                }) => Effect.Effect<readonly Row[], E>,
              ) =>
                Effect.gen(function* () {
                  const arrived: Row[] = []
                  const found = { capped: false, skipped: 0, binary: [] as RelativePath[], cut: [] as RelativePath[] }
                  const done = yield* run({
                    onRow: (row) => Effect.sync(() => void arrived.push(row)),
                    onCapped: () => Effect.sync(() => void (found.capped = true)),
                    onBinary: (file) => Effect.sync(() => void found.binary.push(file)),
                    onSkipped: () => Effect.sync(() => void found.skipped++),
                    onCut: (file) => Effect.sync(() => void found.cut.push(file)),
                  }).pipe(
                    Effect.map((rows) => ({ rows, incomplete: false })),
                    Effect.timeoutOrElse({
                      duration: deadline,
                      orElse: () => Effect.succeed({ rows: arrived as readonly Row[], incomplete: true }),
                    }),
                  )
                  return { ...found, ...done }
                })
              // A file that a Read of it would be refused is left out before anything is sorted, counted or paged, so
              // its rows never take a place on a page. A file searched by name was decided as the root, with its leads.
              const readable = SearchFilter.make({
                permission,
                directory: location.directory,
                cwd,
                // Where the folder really is when a link leads there: in a trusted project its `leads`, and in an
                // untrusted one the `place` the link leads out to, which has no `leads` (class 4).
                lead: type === "directory" ? FileAccess.realPlace(target) : undefined,
                context,
              })
              // A search stopped at its deadline with nothing left in has not shown that nothing matches.
              const timedOut = new ToolFailure({
                message: `Search timed out after ${deadline / 1_000} seconds. Search a narrower folder or use a tighter pattern.`,
              })
              const incomplete = `(The search stopped after ${deadline / 1_000} seconds and may be incomplete. Narrow the path or pattern.)`
              const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
              const metadata = (matches: number, truncated: boolean, stopped: boolean) => ({
                matches,
                truncated,
                ...(stopped ? { incomplete: true } : {}),
              })

              const outputMode = input.outputMode ?? "files_with_matches"
              if (outputMode === "files_with_matches") {
                const found = yield* collect<RelativePath, Ripgrep.Error | Ripgrep.InvalidPatternError>((report) =>
                  ripgrep.files({ ...search, ...report }),
                )
                const kept = yield* readable(found.rows, (file) => file)
                if (found.incomplete && kept.length === 0) return yield* timedOut
                // Newest first and by path on a tie. A file whose time cannot be read sorts as the oldest.
                const times = new Map(
                  yield* Effect.forEach(
                    [...new Set(kept)],
                    (file) =>
                      environment.files.stat(path.resolve(cwd, file)).pipe(
                        Effect.map((info) => [file, info.mtimeMs] as const),
                        Effect.catch(() => Effect.succeed([file, 0] as const)),
                      ),
                    { concurrency: 16 },
                  ),
                )
                const files = kept
                  .toSorted((a, b) => (times.get(b) ?? 0) - (times.get(a) ?? 0) || byPath(a, b))
                  .map(relative)
                const page = files.slice(offset, end)
                const more = files.length > offset + page.length || found.capped
                return {
                  output: { files: page },
                  content: pageContent(
                    page.length === 0
                      ? ["No files found"]
                      : [
                          `Found ${page.length} files`,
                          ...page.map((file) => progress(path.resolve(location.directory, file))),
                        ],
                    [
                      ...(more ? [truncation(page.length === 0 ? undefined : offset + page.length)] : []),
                      ...(found.incomplete ? [incomplete] : []),
                    ],
                  ),
                  metadata: metadata(page.length, more || found.incomplete, found.incomplete),
                }
              }
              if (outputMode === "count") {
                const found = yield* collect<Ripgrep.FileCount, Ripgrep.Error | Ripgrep.InvalidPatternError>(
                  (report) => ripgrep.count({ ...search, ...report }),
                )
                const kept = yield* readable(found.rows, (row) => row.path)
                if (found.incomplete && kept.length === 0) return yield* timedOut
                const counts = kept
                  .toSorted((a, b) => byPath(a.path, b.path))
                  .map((row) => ({ path: relative(row.path), count: row.count }))
                const page = counts.slice(offset, end)
                const more = counts.length > offset + page.length || found.capped
                const total = page.reduce((sum, row) => sum + row.count, 0)
                return {
                  output: { counts: page },
                  content: pageContent(
                    page.length === 0
                      ? ["No matches found"]
                      : [
                          `Found ${plural(total, "matching line", "matching lines")} in ${plural(page.length, "file", "files")}`,
                          ...page.map((row) => `${progress(path.resolve(location.directory, row.path))}: ${row.count}`),
                        ],
                    [
                      ...(more ? [truncation(page.length === 0 ? undefined : offset + page.length)] : []),
                      ...(found.incomplete ? [incomplete] : []),
                    ],
                  ),
                  metadata: metadata(total, more || found.incomplete, found.incomplete),
                }
              }
              // `context` wins over the one-sided counts.
              const before = input.context ?? input.before
              const after = input.context ?? input.after
              const found = yield* collect<FileSystem.Match, Ripgrep.Error | Ripgrep.InvalidPatternError>((report) =>
                ripgrep.grep({ ...search, ...report, before, after }),
              )
              const kept = yield* readable(
                [
                  ...found.rows,
                  ...found.binary.map((file) => ({
                    entry: FileSystem.Entry.make({ path: file, type: "file" }),
                    binary: true as const,
                  })),
                ],
                (row) => row.entry.path,
              )
              if (found.incomplete && kept.length === 0) return yield* timedOut
              // Records were written and none could be read: that is not a search that found nothing (class 7).
              if (kept.length === 0 && found.skipped > 0)
                return yield* new ToolFailure({
                  message: `The search output could not be read: ripgrep wrote ${plural(found.skipped, "result", "results")} that could not be decoded. Search again, or narrow the path or pattern.`,
                })
              // By path, and each file's rows in the order ripgrep wrote them, which is line order.
              const rows: ContentRow[] = kept
                .toSorted((a, b) => byPath(a.entry.path, b.entry.path))
                .map((row) => ({ ...row, entry: FileSystem.Entry.make({ ...row.entry, path: relative(row.entry.path) }) }))
              // Page by matches, keeping each match's surrounding context rows with it.
              // Counted in one pass: with no cap, a search can hold tens of thousands of rows.
              let counted = -1
              const ordinals = rows.map((row) => (counted += isResult(row) ? 1 : 0))
              const matches = rows.filter((row, index) => {
                const ordinal = ordinals[index]!
                if (isResult(row)) return ordinal >= offset && ordinal < end
                // A context row belongs to the next match before it, or the previous one after it.
                return ordinal + 1 >= offset && ordinal < end
              })
              const total = (ordinals.at(-1) ?? -1) + 1
              const absolute = matches.map((match) => ({
                ...match,
                entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
              }))
              // Each match's group runs to the next match row, so it keeps its trailing context.
              const cuts = matches.flatMap((row, index) => (isResult(row) ? [index] : [])).slice(1)
              cuts.push(matches.length)
              const notes = [
                ...(found.incomplete ? [incomplete] : []),
                ...(found.skipped > 0
                  ? [
                      `(${plural(found.skipped, "result", "results")} could not be read and ${found.skipped === 1 ? "is" : "are"} not shown.)`,
                    ]
                  : []),
              ]
              // A file the output bound cut has no `end` record, so whether ripgrep would have taken it for binary is not
              // known: its lines are shown, written out as every line is, under a note that says so.
              const cut = new Set(found.cut.map((file) => path.resolve(location.directory, relative(file))))
              const cutNotes = (rendered: ReadonlyArray<EncodedOutput[number]>) =>
                [...new Set(rendered.map((row) => row.entry.path))]
                  .filter((file) => cut.has(file))
                  .map(
                    (file) =>
                      `(${progress(file)} was cut at ripgrep's ${Ripgrep.MAX_OUTPUT_BYTES / 1024 / 1024} MB output bound before ripgrep finished reading it, so it may be a binary file.)`,
                  )
              const note = (shown: number) =>
                `(Results are truncated: showing matches ${offset + 1}-${offset + shown}. Use \`offset: ${offset + shown}\` to see more, or narrow the path or pattern.)`
              const render = (count: number) => {
                const rendered = absolute.slice(0, cuts[count - 1] ?? 0)
                const more = count < cuts.length || total > end || found.capped
                return toModelContent(rendered, [...(more ? [note(count)] : []), ...cutNotes(rendered), ...notes])
              }
              // The largest number of matches whose rendered text fits the page budget; always at least one, so
              // paging advances.
              const fits = (count: number) => Token.estimate(render(count)) <= MAX_OUTPUT_TOKENS
              const count = fits(cuts.length) ? cuts.length : largest(cuts.length, fits)
              const shown = absolute.slice(0, cuts[count - 1] ?? 0)
              const truncated = count < cuts.length || total > end || found.capped || found.incomplete
              return {
                output: matches.slice(0, shown.length),
                // A run cut at the bound wrote records, so an empty page of it is never "No matches found" (2a, 10).
                content:
                  matches.length === 0
                    ? found.capped
                      ? [stopped, ...notes].join("\n")
                      : toModelContent([], notes)
                    : render(count),
                metadata: metadata(shown.filter(isResult).length, truncated, found.incomplete),
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure
                  ? error
                  : error instanceof FileAccess.DeviceError
                    ? new ToolFailure({ message: error.message, code: Tool.ErrorCode.FileDevice })
                    : error instanceof Ripgrep.InvalidPatternError
                      ? new ToolFailure({ message: `Invalid regex pattern: ${error.message}` })
                      : new ToolFailure({ message: `Unable to grep for ${input.pattern}`, error }),
              ),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

/** Binary search for the largest count in 1..max that fits, assuming fit is monotonic; 1 when nothing fits. */
const largest = (max: number, fits: (count: number) => boolean) => {
  let low = 1
  let high = max - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (fits(middle)) low = middle
    else high = middle - 1
  }
  return low
}
