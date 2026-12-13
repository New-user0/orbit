import fs from "fs/promises"
import net from "net"
import path from "path"
import { canLinkFile } from "./symlink"

/**
 * A named pipe that counts each connection, the spy of the working-folder spelling rows: a `stat` of the pipe in any
 * spelling (`\\.\pipe\x`, `\\?\pipe\x`, `\\localhost\pipe\x`, `\\?\UNC\localhost\pipe\x`, `//./pipe/x`) or through a
 * link to one connects to it, so a count that stays at zero says that nothing looked the name up. Undefined off Windows,
 * which has no such names.
 */
export async function countedPipe(label: string) {
  if (process.platform !== "win32") return undefined
  const name = `orbit-${label}-${process.pid}-${Date.now()}`
  const state = { connections: 0 }
  const server = await new Promise<net.Server>((resolve) => {
    const made = net.createServer((socket) => {
      state.connections++
      socket.destroy()
    })
    made.listen(`\\\\.\\pipe\\${name}`, () => resolve(made))
  })
  return {
    name,
    get connections() {
      return state.connections
    },
    [Symbol.asyncDispose]: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export type CountedPipe = NonNullable<Awaited<ReturnType<typeof countedPipe>>>

/**
 * How a door must answer a name: refused for its spelling or its links (`share` on Windows; outside Windows the share
 * spellings hold a backslash, `wildcard`), or refused as not there.
 */
export type Expected = "share" | "wildcard" | "missing" | "not-directory"

/**
 * The names a door that takes a working folder must refuse before it looks any of them up, with the refusal each gets,
 * and a control: a local folder that is taken. `root` is a real, empty folder of the test's own; the folders and links
 * are made in it. Every share and device spelling names `pipe`, so its count says whether anything opened one. Rows this
 * platform cannot have are left out (links to a share need Windows and the privilege a file link needs there).
 */
export async function folderSpellings(root: string, pipe: CountedPipe | undefined) {
  const windows = process.platform === "win32"
  const local = path.join(root, "local")
  const file = path.join(root, "plain.txt")
  await fs.mkdir(local)
  await Bun.write(file, "a file, not a folder")
  const dangling = path.join(root, "dangling-link")
  const linked = windows && canLinkFile
  await fs.symlink(path.join(root, "gone"), dangling, "dir").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EPERM") throw error
  })
  const pipeName = pipe?.name ?? "orbit-no-pipe"
  const shareLink = path.join(root, "share-link")
  const deviceLink = path.join(root, "device-link")
  if (linked) {
    await fs.symlink(`\\\\localhost\\pipe\\${pipeName}`, shareLink, "dir")
    await fs.symlink(`\\\\.\\pipe\\${pipeName}`, deviceLink, "dir")
  }
  const spelled = (name: string, directory: string) =>
    ({ name, directory, expected: windows ? "share" : "wildcard" }) as const
  const rows: ReadonlyArray<{ readonly name: string; readonly directory: string; readonly expected: Expected }> = [
    spelled("a UNC share", `\\\\localhost\\pipe\\${pipeName}`),
    spelled("a device", `\\\\.\\pipe\\${pipeName}`),
    spelled("a \\\\?\\ device", `\\\\?\\pipe\\${pipeName}`),
    spelled("a \\\\?\\UNC share", `\\\\?\\UNC\\localhost\\pipe\\${pipeName}`),
    // Outside Windows two slashes are a local folder, which is not there.
    {
      name: "a device with forward slashes",
      directory: `//./pipe/${pipeName}`,
      expected: windows ? "share" : "missing",
    },
    spelled("a local folder in its \\\\?\\ spelling", `\\\\?\\${local}`),
    ...(linked
      ? [
          { name: "a local link to a share", directory: shareLink, expected: "share" as const },
          { name: "a local link to a device", directory: deviceLink, expected: "share" as const },
        ]
      : []),
    ...((await fs.lstat(dangling).then(Boolean, () => false))
      ? [{ name: "a dangling link", directory: dangling, expected: "missing" as const }]
      : []),
    { name: "a missing folder", directory: path.join(root, "missing"), expected: "missing" },
    { name: "a file", directory: file, expected: "not-directory" },
  ]
  return { rows, local }
}
