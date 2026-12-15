import path from "path"

/**
 * The spellings a Location's folder must not have, for the doors that name one (FU-M4-376, FU-M4-371): names that are
 * not absolute, which a reader would take from its own working folder, and absolute names no file system takes. `root`
 * is an absolute folder that holds `repo`, so the device forms name a real folder. Rows for spellings this platform does
 * not have are left out; the Windows rows run on Windows CI.
 */
export function locationSpellings(root: string) {
  const windows = process.platform === "win32"
  const repo = path.join(root, "repo")
  return [
    { name: "relative", directory: "repo" },
    { name: "dot relative", directory: "./repo" },
    { name: "parent relative", directory: "..\\repo" },
    { name: "parent relative with slashes", directory: "../repo" },
    { name: "tilde", directory: "~/repo" },
    { name: "root relative", directory: "\\repo", runs: windows },
    { name: "root relative with a slash", directory: "/repo", runs: windows },
    { name: "drive relative", directory: `${root.slice(0, 2)}repo`, runs: windows },
    { name: "device namespace", directory: `\\\\?\\${repo}`, runs: windows },
    { name: "device", directory: `\\\\.\\${repo}`, runs: windows },
    // Linux and macOS refuse a part longer than 255 bytes. Windows takes such a part as a name that is not there, and
    // refuses a name only when it is longer than 32,767 characters by the end of its first part that is not there.
    { name: "a part no file system takes", directory: path.join(root, "a".repeat(300)), runs: !windows },
    { name: "40,000 characters", directory: path.join(root, "a".repeat(40_000)) },
    { name: "NUL", directory: `${repo}\u0000x` },
    { name: "empty", directory: "" },
  ].filter((row) => row.runs !== false)
}

/** The tag of a failure, or what was given when it has none. */
export function tagOf(error: unknown) {
  if (typeof error === "object" && error !== null && "_tag" in error) return String(error._tag)
  return String(error).slice(0, 200)
}
