import { constants } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import { LinkShare } from "@orbit/util/link-share"

/**
 * Reads a file a person names on the command line (`-f`, the `files` of a stream-json `user` line, a `--json-schema`
 * file, an `--append-system-prompt-file`), resolved against `directory`, the folder the run works in. The order is what keeps it from blocking or reaching
 * a host (class 4, class 7):
 * 1. a share or device spelling (`\\host\…`, `\\?\…`, `\\.\…`, which names a Windows pipe) is refused before anything
 *    touches the disk, because opening it connects to whatever it names; so is a path that a link on the way leads to a
 *    share or a device, or through a chain of links not followed to its end (Windows), found by reading the links alone,
 *    as `--settings` and core find it: a clone can ship `schema.json` as a link to `\\host\…` or `\\.\pipe\…`, and
 *    `--json-schema` is read before the trust answer;
 * 2. the file is opened read-only and, where the platform has it, non-blocking, so opening a FIFO returns at once;
 * 3. the open handle must be a regular file no larger than `limit` bytes;
 * 4. only then is it read, from that same handle.
 * A refusal names the input and the reason, never what the file holds.
 */
export async function readInputFile(name: string, directory: string, limit: number) {
  const file = path.resolve(directory, name)
  if (LinkShare.isShare(name) || LinkShare.ofSync(file) !== undefined)
    throw new Error(`${name} is a network or device path, which is not read; copy the file to a local folder`)
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(
    (error: NodeJS.ErrnoException) => {
      // By the error's code alone: its message can name more than the input.
      if (error.code === "ENOENT" || error.code === "ENOTDIR")
        throw new MissingInputError(`${name} was not found`, file)
      throw new Error(`${name} could not be opened (${error.code})`)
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

/** Nothing is at the path an input resolved to, which `file` names for the inputs whose error says where they looked. */
export class MissingInputError extends Error {
  constructor(
    message: string,
    readonly file: string,
  ) {
    super(message)
  }
}

/** The text of an input file: UTF-8, or UTF-16 when it starts with a byte order mark, which the decoders drop. */
export function inputText(bytes: Uint8Array) {
  // Windows PowerShell 5.1 writes UTF-16 with a byte order mark for `>` and `Out-File`.
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes)
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes)
  return new TextDecoder("utf-8").decode(bytes)
}
