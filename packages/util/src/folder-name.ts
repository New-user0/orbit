export * as FolderName from "./folder-name.js"

import { LinkShare } from "./link-share.js"

// Every door that names a session working folder (`--add-dir`, ACP `additionalDirectories`, and the server's
// `WorkingDirectories`, which `PUT …/directories`, a create's `directories` and the SDK reach) asks these questions, so
// one spelling is refused the same way at each of them.

/** Why a name cannot be a working folder, read from the name alone. */
export type Refusal = "share" | "wildcard"

/**
 * Why `name` cannot be a working folder, read from its spelling alone, or undefined. On Windows a share or device
 * spelling (`\\host\share`, `\\.\`, `\\?\`, `\??\`, with either separator) connects to what it names when anything reads
 * it (classes 4 and 6). The server places an allow for each working folder as a wildcard rule, which reads `*` and `?` as
 * wildcards and, outside Windows, a `\` as a separator, so a folder named with one would allow the folders beside it.
 */
export const refusal = (name: string): Refusal | undefined => {
  if (process.platform === "win32" && LinkShare.isShare(name)) return "share"
  if (/[*?]/.test(name) || (process.platform !== "win32" && name.includes("\\"))) return "wildcard"
  return undefined
}

/**
 * `refusal` for a name as it was written and as `folder`, the absolute path it was read as, and then, on Windows, for
 * where the links on the way to `folder` lead. The links are read one part at a time and never followed
 * (`LinkShare.ofSync`), so a local name whose link leads to a share or a device is refused as one before a stat or a
 * realpath would follow the link and connect (class 4). A chain of links that does not end is refused the same way.
 */
export const refusalAt = (name: string, folder: string): Refusal | undefined =>
  refusal(name) ?? refusal(folder) ?? (LinkShare.ofSync(folder) === undefined ? undefined : "share")
