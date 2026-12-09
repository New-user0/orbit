export * as Wildcard from "./wildcard.js"

/** Whether `input` matches `pattern`, where `*` is any text and `?` one character. Case is ignored on Windows unless `ignoreCase` says. */
export function match(input: string, pattern: string, ignoreCase = process.platform === "win32") {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp("^" + escaped + "$", ignoreCase ? "si" : "s").test(normalized)
}
