// The text rules for Orbit's own reminder envelope, shared by the core that lowers messages and by the clients that
// send editor context. A client may not import core, so the rules that decide what can spell an envelope live here.

const separators = String.raw`[\s\-_\u00AD\u200B-\u200D\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]*`
export const TAG = new RegExp(`[<\uFF1C](?=${separators}(?:/${separators})?system${separators}(?:reminder|update))`, "gi")

// A bracket at the start of an unfinished tag can become live when another piece follows.
const prefix = (word: string) =>
  word.slice(0, -1).split("").reduceRight((rest, letter) => `(?:${letter}${rest})?`, "")
export const DANGLING = new RegExp(
  `[<\uFF1C](?=${separators}(?:/${separators})?(?:${prefix("system")}|system${separators}(?:${prefix("reminder")}|${prefix("update")}))$)`,
  "i",
)

/**
 * Escapes the ASCII or fullwidth opening bracket of a reminder or update tag, including closing tags and mixed case.
 * Spaces, underscores, dash variants and invisible separators can surround the slash or separate the words. The
 * words can also run together. Everything after the bracket stays as written.
 */
export const neutralize = (text: string) => text.replace(TAG, "&lt;")

/** Neutralizes a name or path that becomes a heading: line breaks and control characters go too. */
export const heading = (value: string) => neutralize(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim())

/**
 * A labelled block of outside text (a file, a tool, an editor). The fence is longer than any run of backticks inside,
 * so the content cannot close it, and look-alike tags in it are escaped.
 */
export const block = (label: string, content: string) => {
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${heading(label)}:\n${fence}\n${neutralize(content)}\n${fence}`
}

/**
 * The envelope around harness-written text. Bulk text from outside (a file's contents, a selection) follows as a
 * `block`. A short name or message from outside goes in `text` only after the caller has put it on one line and
 * escaped it (`heading`).
 */
export const envelope = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`
