export * as Wildcard from "./wildcard.js"

/**
 * Whether `input` matches `pattern`, where `*` is any text and `?` one character, and a pattern that ends in ` *` also
 * matches without it. A `\` on either side is a `/`. Case is ignored on Windows unless `ignoreCase` says.
 */
export function match(input: string, pattern: string, ignoreCase = process.platform === "win32") {
  const subject = input.replaceAll("\\", "/")
  const text = pattern.replaceAll("\\", "/")
  const flags = ignoreCase ? "si" : "s"
  return (text.endsWith(" *") && scan(subject, text.slice(0, -2), flags)) || scan(subject, text, flags)
}

// A pattern is matched without backtracking, since a rule's pattern and the path it is tested against can both come from
// a repository and the check runs on the event loop (class 7): a regular expression with a `.*` for each `*` tries every
// way of placing the parts, which for `*/*/*/*/*/*b` against a 240-character path takes seconds. The text between two
// `*`s has a fixed length (a `?` is one character), so the first place each part fits after the one before is the best
// one (`test/util/wildcard.test.ts` compares each result with the one expression's, and
// `test/permission/rules-deadline.test.ts` "permissions-3a test 10" times a deny of six `*` parts against a
// 400-character path). Each part is tested with the engine and the same flags, so a character matches what it matched
// in the one expression.
function scan(subject: string, pattern: string, flags: string) {
  const parts = pattern.split("*").map((part) => ({
    length: part.length,
    source: part.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "."),
  }))
  const at = (part: (typeof parts)[number], index: number) => {
    const regex = new RegExp(part.source, `${flags}y`)
    regex.lastIndex = index
    return regex.test(subject)
  }
  const first = parts[0]!
  if (parts.length === 1) return subject.length === first.length && at(first, 0)
  const last = parts.at(-1)!
  const end = parts.slice(1, -1).reduce((index, part) => {
    if (index === -1) return -1
    const regex = new RegExp(part.source, `${flags}g`)
    regex.lastIndex = index
    const found = regex.exec(subject)
    return found === null ? -1 : found.index + part.length
  }, at(first, 0) ? first.length : -1)
  return end !== -1 && subject.length - last.length >= end && at(last, subject.length - last.length)
}
