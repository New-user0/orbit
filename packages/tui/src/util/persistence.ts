import path from "path"
import { appendFile, mkdir, readFile, rm, writeFile } from "fs/promises"
import { replaceFile } from "@orbit/util/replace-file"

export function createWriteQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  return {
    enqueue(write: () => Promise<unknown>) {
      tail = tail.then(write).catch(() => undefined)
    },
    async settled() {
      // Loading history can queue a repair while shutdown is already waiting for the load.
      for (;;) {
        const current = tail
        await current
        if (tail === current) return
      }
    },
  }
}

export function readText(filePath: string) {
  return readFile(filePath, "utf8")
}

export async function readJson<T>(filePath: string) {
  return JSON.parse(await readFile(filePath, "utf8")) as T
}

/**
 * Replaces the file whole, by renaming a finished temporary file over it. Other TUI processes read these files while
 * they change, and Bun's writeFile on Windows overwrites a file in place and cuts the old tail off only afterwards, so a
 * reader in between met the new lines followed by the end of the old file.
 */
export async function writeText(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temporary, content).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
  await replaceFile(temporary, filePath).catch(async (error) => {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  })
}

export async function appendText(filePath: string, content: string) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await appendFile(filePath, content)
}

export function writeJsonAtomic(filePath: string, value: unknown) {
  return writeText(filePath, JSON.stringify(value))
}
