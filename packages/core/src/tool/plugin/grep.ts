export * as GrepTool from "./grep.js"

import type { Context } from "@orbit/plugin/effect/plugin"
import { ToolFailure } from "@orbit/ai"
import { Tool } from "../../tool.js"
import { Effect, Schema } from "effect"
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
    description: `Maximum number of matching lines, files, or counts to return (default: ${FileSystem.DEFAULT_GREP_LIMIT})`,
  }),
  offset: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Number of results to skip before returning `limit` results, for paging (default: 0).",
  }),
  outputMode: Schema.optionalKey(Schema.Literals(["content", "files_with_matches", "count"])).annotate({
    description:
      '"content" returns matching lines (default), "files_with_matches" returns only file paths, most recently modified first, and "count" returns the number of matches per file.',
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
    description: 'Lines of context to show before each match. Overrides `context`. Only for "content" mode.',
  }),
  after: Schema.optionalKey(ContextLines).annotate({
    description: 'Lines of context to show after each match. Overrides `context`. Only for "content" mode.',
  }),
})

const Matches = Schema.Array(FileSystem.Match)
export const Output = Schema.Union([
  Matches,
  Schema.Struct({ files: Schema.Array(RelativePath) }),
  Schema.Struct({ counts: Schema.Array(Schema.Struct({ path: RelativePath, count: NonNegativeInt })) }),
])
type EncodedOutput = typeof Matches.Encoded

const pageContent = (lines: string[], note: string | undefined) =>
  [...lines, ...(note === undefined ? [] : ["", note])].join("\n")

/**
 * The note under an empty page of a search that stopped at the fetch cap while ripgrep still had more. No result that
 * was kept reaches the page, so there is no offset to name.
 */
const stopped =
  "(Results are truncated: the search stopped early because most of what it found is in files that Read rules leave out. Narrow the path or pattern to see more.)"

/** The note under a files or count page that is not the end of the search: the offset that continues it, if any. */
const truncation = (next: number | undefined) =>
  next === undefined
    ? stopped
    : `(Results are truncated. Use \`offset: ${next}\` to see more, or narrow the path or pattern.)`

/**
 * Format raw search matches into concise model content. Context rows carry no submatches and print with a `-`
 * separator; a gap between rows of the same file prints as `--`.
 */
export const toModelContent = (matches: EncodedOutput, note?: string) => {
  const found = matches.filter((match) => match.submatches.length > 0).length
  const lines = found === 0 ? ["No matches found"] : [`Found ${found} matches`]
  let current = ""
  let previous = 0
  for (const match of matches) {
    if (current !== match.entry.path) {
      if (current) lines.push("")
      current = match.entry.path
      lines.push(`${match.entry.path}:`)
    } else if (match.line > previous + 1 && matches.some((row) => row.submatches.length === 0)) lines.push("  --")
    previous = match.line
    lines.push(`  Line ${match.line}${match.submatches.length === 0 ? "-" : ":"} ${match.text.replace(/\r?\n$/, "")}`)
  }
  if (note) lines.push("", note)
  return lines.join("\n")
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

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { authorizes: true, codemode: false },
          traits: { readOnly: true, concurrencySafe: true, interruptBehavior: "cancel", maxResultChars: 20_000 },
          description: `Search file contents using ripgrep's regular expression syntax or literal text matching. Use it to locate specific code, symbols, or text patterns, and narrow searches with \`path\` or \`include\`. Returns matching file paths, line numbers, and line previews. A page holds up to ${FileSystem.DEFAULT_GREP_LIMIT} matches by default and stops earlier when its text would pass about ${MAX_OUTPUT_TOKENS.toLocaleString("en-US")} tokens; when results are truncated the note gives the \`offset\` that continues the search. Lines longer than ${Ripgrep.MAX_LINE_COLUMNS} characters are clipped around the first match.`,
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
                limit: offset + limit + 1,
              }
              const timeout = <A, E>(effect: Effect.Effect<A, E>) =>
                effect.pipe(
                  Effect.timeoutOrElse({
                    duration: FileSystem.DEFAULT_SEARCH_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ToolFailure({
                          message: `Search timed out after ${FileSystem.DEFAULT_SEARCH_TIMEOUT_MS / 1_000} seconds. Search a narrower folder or use a tighter pattern.`,
                        }),
                      ),
                  }),
                )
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
              // Ripgrep is asked again, for twice as many, while the rows left in hold fewer results than the page and
              // the one result after it, its last answer was full (`rowsPer` rows for each result it was asked for), and
              // the cap, counted past the page, is not reached. A search that stops at the cap while ripgrep's answer was
              // full is `capped`: the rows left in are not all there is, so the page is never shown as the end of the
              // search. The one timeout covers every fetch and every check.
              const gather = <A, E>(
                fetch: (limit: number) => Effect.Effect<readonly A[], E>,
                fileOf: (row: A) => string,
                results: (rows: readonly A[]) => number,
                rowsPer = 1,
              ) => {
                const loop = (fetched: number): Effect.Effect<{ rows: readonly A[]; capped: boolean }, E> =>
                  fetch(fetched).pipe(
                    Effect.flatMap((found) =>
                      readable(found, fileOf).pipe(
                        Effect.flatMap((kept) =>
                          results(kept) >= search.limit || found.length < fetched * rowsPer
                            ? Effect.succeed({ rows: kept, capped: false })
                            : fetched >= search.limit + SearchFilter.MAX_FETCH
                              ? Effect.succeed({ rows: kept, capped: true })
                              : loop(fetched * 2),
                        ),
                      ),
                    ),
                  )
                return timeout(loop(search.limit))
              }
              if (input.outputMode === "files_with_matches") {
                const found = yield* gather(
                  (fetched) => ripgrep.files({ ...search, limit: fetched }),
                  (file) => file,
                  (rows) => rows.length,
                )
                const files = found.rows.map(relative)
                const page = files.slice(offset, offset + limit)
                const truncated = files.length > offset + limit || found.capped
                return {
                  output: { files: page },
                  content: pageContent(
                    page.length === 0
                      ? ["No files found"]
                      : [`Found ${page.length} files`, ...page.map((file) => path.resolve(location.directory, file))],
                    truncated ? truncation(page.length === 0 ? undefined : offset + page.length) : undefined,
                  ),
                  metadata: { matches: page.length, truncated },
                }
              }
              if (input.outputMode === "count") {
                const found = yield* gather(
                  (fetched) => ripgrep.count({ ...search, limit: fetched }),
                  (row) => row.path,
                  (rows) => rows.length,
                )
                const counts = found.rows.map((row) => ({
                  path: relative(row.path),
                  count: row.count,
                }))
                const page = counts.slice(offset, offset + limit)
                const truncated = counts.length > offset + limit || found.capped
                const total = page.reduce((sum, row) => sum + row.count, 0)
                return {
                  output: { counts: page },
                  content: pageContent(
                    page.length === 0
                      ? ["No matches found"]
                      : [
                          `Found ${total} matches in ${page.length} files`,
                          ...page.map((row) => `${path.resolve(location.directory, row.path)}: ${row.count}`),
                        ],
                    truncated ? truncation(page.length === 0 ? undefined : offset + page.length) : undefined,
                  ),
                  metadata: { matches: total, truncated },
                }
              }
              const before = input.before ?? input.context
              const after = input.after ?? input.context
              const found = yield* gather(
                (fetched) => ripgrep.grep({ ...search, before, after, limit: fetched }),
                (match) => match.entry.path,
                (rows) => rows.filter((row) => row.submatches.length > 0).length,
                // Ripgrep is given room for the context rows of every match.
                1 + (before ?? 0) + (after ?? 0),
              )
              const rows = found.rows.map((match) =>
                FileSystem.Match.make({
                  ...match,
                  entry: FileSystem.Entry.make({ ...match.entry, path: relative(match.entry.path) }),
                }),
              )
              // Page by matches, keeping each match's surrounding context rows with it.
              const ordinals = rows.reduce<number[]>(
                (all, row) => [...all, (all.at(-1) ?? -1) + (row.submatches.length > 0 ? 1 : 0)],
                [],
              )
              const matches = rows.filter((row, index) => {
                const ordinal = ordinals[index]!
                if (row.submatches.length > 0) return ordinal >= offset && ordinal < offset + limit
                // A context row belongs to the next match before it, or the previous one after it.
                return ordinal + 1 >= offset && ordinal < offset + limit
              })
              const total = (ordinals.at(-1) ?? -1) + 1
              const absolute = matches.map((match) => ({
                ...match,
                entry: { ...match.entry, path: path.resolve(location.directory, match.entry.path) },
              }))
              // Each match's group runs to the next match row, so it keeps its trailing context.
              const cuts = matches.flatMap((row, index) => (row.submatches.length > 0 ? [index] : [])).slice(1)
              cuts.push(matches.length)
              const note = (shown: number) =>
                `(Results are truncated: showing matches ${offset + 1}-${offset + shown}. Use \`offset: ${offset + shown}\` to see more, or narrow the path or pattern.)`
              const render = (count: number) => {
                const rendered = absolute.slice(0, cuts[count - 1] ?? 0)
                const more = count < cuts.length || total > offset + limit || found.capped
                return toModelContent(rendered, more ? note(count) : undefined)
              }
              // The largest number of matches whose rendered text fits the page budget; always at least one, so
              // paging advances.
              const fits = (count: number) => Token.estimate(render(count)) <= MAX_OUTPUT_TOKENS
              const count = fits(cuts.length) ? cuts.length : largest(cuts.length, fits)
              const kept = absolute.slice(0, cuts[count - 1] ?? 0)
              const truncated = count < cuts.length || total > offset + limit || found.capped
              return {
                output: matches.slice(0, kept.length),
                content: matches.length === 0 ? toModelContent([], found.capped ? stopped : undefined) : render(count),
                metadata: { matches: kept.filter((row) => row.submatches.length > 0).length, truncated },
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
