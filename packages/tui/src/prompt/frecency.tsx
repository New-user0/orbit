import path from "path"
import { createStore, reconcile } from "solid-js/store"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, createWriteQueue, readText, writeText } from "../util/persistence"

type FrecencyEntry = { path: string; frequency: number; lastOpen: number }

export const MAX_FRECENCY_ENTRIES = 1000

export function parseFrecency(text: string) {
  const latest = text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as FrecencyEntry
      } catch {
        return undefined
      }
    })
    .filter((line): line is FrecencyEntry => line !== undefined)
    .reduce<Record<string, FrecencyEntry>>((result, entry) => {
      result[entry.path] = entry
      return result
    }, {})
  return Object.values(latest)
    .sort((a, b) => b.lastOpen - a.lastOpen)
    .slice(0, MAX_FRECENCY_ENTRIES)
}

function calculateFrecency(entry?: { frequency: number; lastOpen: number }) {
  if (!entry) return 0
  return entry.frequency / (1 + (Date.now() - entry.lastOpen) / 86400000)
}

export const { use: useFrecency, provider: FrecencyProvider } = createSimpleContext({
  name: "Frecency",
  init: () => {
    const paths = useTuiPaths()
    const frecencyPath = path.join(paths.state, "frecency.jsonl")
    const writes = createWriteQueue()
    const [store, setStore] = createStore({ data: {} as Record<string, { frequency: number; lastOpen: number }> })
    let ready = false
    writes.enqueue(load)

    async function load() {
      const lines = parseFrecency(await readText(frecencyPath).catch(() => ""))
      const data = Object.fromEntries(
        lines.map((entry) => [entry.path, { frequency: entry.frequency, lastOpen: entry.lastOpen }]),
      )
      Object.entries(store.data).forEach(([file, early]) => {
        data[file] = { frequency: (data[file]?.frequency ?? 0) + early.frequency, lastOpen: early.lastOpen }
      })
      const content = trim(data)
      ready = true
      if (content) await writeText(frecencyPath, content)
    }

    function trim(data: typeof store.data) {
      const sorted = Object.entries(data)
        .sort(([, a], [, b]) => b.lastOpen - a.lastOpen)
        .slice(0, MAX_FRECENCY_ENTRIES)
      setStore("data", reconcile(Object.fromEntries(sorted)))
      return sorted.map(([file, entry]) => JSON.stringify({ path: file, ...entry }) + "\n").join("")
    }

    function updateFrecency(filePath: string) {
      const absolutePath = path.resolve(paths.cwd, filePath)
      const newEntry = { frequency: (store.data[absolutePath]?.frequency || 0) + 1, lastOpen: Date.now() }
      setStore("data", absolutePath, newEntry)
      if (ready) {
        const line = JSON.stringify({ path: absolutePath, ...newEntry }) + "\n"
        writes.enqueue(() => appendText(frecencyPath, line))
      }

      if (Object.keys(store.data).length <= MAX_FRECENCY_ENTRIES) return
      const content = trim(store.data)
      if (ready) writes.enqueue(() => writeText(frecencyPath, content))
    }

    return {
      settled: writes.settled,
      getFrecency: (filePath: string) => calculateFrecency(store.data[path.resolve(paths.cwd, filePath)]),
      updateFrecency,
      data: () => store.data,
    }
  },
})
