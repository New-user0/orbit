import { constants } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { LinkShare } from "@orbit/util/link-share"

/**
 * Reads a file a person names on the command line (`-f`, the `files` of a stream-json `user` line, a `--json-schema`
 * file), resolved against `directory`, the folder the run works in. The order is what keeps it from blocking or reaching
 * a host (class 4, class 7):
 * 1. a share or device spelling (`\\host\…`, `\\?\…`, `\\.\…`, which names a Windows pipe) is refused before anything
 *    touches the disk, because opening it connects to whatever it names;
 * 2. the file is opened read-only and, where the platform has it, non-blocking, so opening a FIFO returns at once;
 * 3. the open handle must be a regular file no larger than `limit` bytes;
 * 4. only then is it read, from that same handle.
 * A refusal names the input and the reason, never what the file holds.
 */
export async function readInputFile(name: string, directory: string, limit: number) {
  const file = path.resolve(directory, name)
  if (LinkShare.isShare(name))
    throw new Error(`${name} is a network or device path, which is not read; copy the file to a local folder`)
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(
    (error: NodeJS.ErrnoException) => {
      // By the error's code alone: its message can name more than the input.
      const missing = error.code === "ENOENT" || error.code === "ENOTDIR"
      throw new Error(missing ? `${name} was not found` : `${name} could not be opened (${error.code})`)
    },
  )
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error(`${name} is not a regular file`)
    if (stat.size > limit) throw new Error(`${name} is ${stat.size} bytes, more than the ${limit} bytes it may have`)
    const content = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < content.length) {
      const read = await handle.read(content, offset, content.length - offset, offset)
      if (read.bytesRead === 0) break
      offset += read.bytesRead
    }
    return { file, bytes: content.subarray(0, offset) }
  } finally {
    await handle.close()
  }
}

/** The text of an input file: UTF-8, or UTF-16 when it starts with a byte order mark, which the decoders drop. */
export function inputText(bytes: Uint8Array) {
  // Windows PowerShell 5.1 writes UTF-16 with a byte order mark for `>` and `Out-File`.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes)
  return new TextDecoder("utf-8").decode(bytes)
}
