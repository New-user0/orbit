export function getFilename(path: string | undefined) {
  if (!path) return ""
  const trimmed = path.replace(/[/\\]+$/, "")
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return trimmed.slice(index + 1)
}

export function getDirectory(path: string | undefined) {
  if (!path) return ""
  const trimmed = path.replace(/[/\\]+$/, "")
  const parts = trimmed.split(/[/\\]/)
  return parts.slice(0, parts.length - 1).join("/") + "/"
}

export function getFilenameTruncated(path: string | undefined, maxLength = 20) {
  const filename = getFilename(path)
  if (filename.length <= maxLength) return filename
  const lastDot = filename.lastIndexOf(".")
  const extension = lastDot <= 0 ? "" : filename.slice(lastDot)
  const available = maxLength - extension.length - 1
  if (available <= 0) return filename.slice(0, maxLength - 1) + "…"
  return filename.slice(0, available) + "…" + extension
}

export function truncateMiddle(text: string, maxLength = 20) {
  if (text.length <= maxLength) return text
  const available = maxLength - 1
  const start = Math.ceil(available / 2)
  const end = Math.floor(available / 2)
  return text.slice(0, start) + "…" + text.slice(-end)
}

/**
 * Whether a path names the same place whichever process reads it. On Linux and macOS that is a path that starts with
 * `/`. On Windows it is a drive letter with a separator (`C:\x`, `C:/x`) or a share (`\\server\share`). Windows also
 * calls a path that starts at the root of the reader's drive (`\x`) or at the reader's folder on a drive (`C:x`)
 * absolute, and those are not. Neither are the `\\?\` and `\\.\` device forms, nor the Git Bash form `/c/x`, which
 * the reader cannot tell from a path of another system. It is here, with no imports, so that the global folders and
 * the editor bridge can use it without loading `FSUtil`.
 */
export function fullyAbsolutePath(input: string, platform: NodeJS.Platform = process.platform) {
  if (platform !== "win32") return input.startsWith("/")
  return /^[a-zA-Z]:[\\/]/.test(input) || /^[\\/]{2}(?![?.][\\/])[^\\/]+[\\/][^\\/]/.test(input)
}

/**
 * The folder an XDG base variable (`XDG_DATA_HOME`, `XDG_RUNTIME_DIR` and the rest) names, or undefined when it is
 * unset, empty or not fully absolute. The XDG Base Directory spec calls a relative value invalid and says to ignore it,
 * and Orbit's processes start in different folders (the service in the home folder, `orb` where the person started it,
 * a terminal UI in the project), so one read as typed would be a different folder in each (class 3).
 */
export function xdgBase(value: string | undefined, platform: NodeJS.Platform = process.platform) {
  return value && fullyAbsolutePath(value, platform) ? value : undefined
}

const isDrive = (value: string) => {
  if (value.length !== 2) return false
  const code = value.charCodeAt(0)
  return value[1] === ":" && ((code >= 65 && code <= 90) || (code >= 97 && code <= 122))
}

const trimTrailingSlashes = (value: string) => {
  for (let i = value.length - 1; i >= 0; i--) {
    if (value[i] !== "/") return value.slice(0, i + 1)
  }
  return ""
}

const isWindowsPath = (value: string) => value[1] === ":" || value.startsWith("\\\\")

/** A comparable form of a directory path: forward slashes for Windows paths, no trailing slash except on roots. */
export function comparablePath(path: string) {
  const value = isWindowsPath(path) ? path.replaceAll("\\", "/") : path
  const trimmed = trimTrailingSlashes(value)
  if (!trimmed && value.startsWith("/")) return "/"
  if (isDrive(trimmed)) return `${trimmed}/`
  return trimmed
}

/** `child` is `parent` or inside it. Windows drive and UNC paths compare case-insensitively. */
export function containsDirectory(parent: string, child: string) {
  const normalize = (value: string) => {
    const key = comparablePath(value)
    return /^[a-z]:\//i.test(key) || key.startsWith("//") ? key.toLowerCase() : key
  }
  const root = normalize(parent)
  const target = normalize(child)
  return target === root || target.startsWith(root.endsWith("/") ? root : `${root}/`)
}

export function sameDirectory(a: string, b: string) {
  return containsDirectory(a, b) && containsDirectory(b, a)
}

export function encodeFilePath(filepath: string): string {
  // Normalize Windows paths: convert backslashes to forward slashes
  const normalized = filepath.replace(/\\/g, "/")

  // Handle Windows absolute paths (D:/path -> /D:/path for proper file:// URLs)
  const rooted = /^[A-Za-z]:/.test(normalized) ? "/" + normalized : normalized

  // Encode each path segment (preserving forward slashes as path separators)
  // Keep the colon in Windows drive letters (`/C:/...`) so downstream file URL parsers
  // can reliably detect drives.
  return rooted
    .split("/")
    .map((segment, index) => {
      if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment
      return encodeURIComponent(segment)
    })
    .join("/")
}
