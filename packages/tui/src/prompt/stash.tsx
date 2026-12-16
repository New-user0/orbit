import path from "path"
import { createStore, produce, unwrap } from "solid-js/store"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, createWriteQueue, readText, writeText } from "../util/persistence"
import { parsePromptInfo, type PromptInfo } from "./history"

export type StashEntry = {
  prompt: PromptInfo
  timestamp: number
}

export const MAX_STASH_ENTRIES = 50

export function parsePromptStash(text: string) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        const value = JSON.parse(line) as unknown
        if (!value || typeof value !== "object") return
        const entry = value as Record<string, unknown>
        const prompt = parsePromptInfo(entry.prompt)
        if (!prompt || typeof entry.timestamp !== "number") return
        return { prompt, timestamp: entry.timestamp }
      } catch {
        return undefined
      }
    })
    .filter((line): line is StashEntry => line !== undefined)
    .slice(-MAX_STASH_ENTRIES)
}

export const { use: usePromptStash, provider: PromptStashProvider } = createSimpleContext({
  name: "PromptStash",
  init: () => {
    const paths = useTuiPaths()
    const stashPath = path.join(paths.state, "prompt-stash.jsonl")
    const writes = createWriteQueue()
    const [store, setStore] = createStore({ entries: [] as StashEntry[] })
    let ready = false
    writes.enqueue(load)

    async function load() {
      const lines = parsePromptStash(await readText(stashPath).catch(() => ""))
      setStore("entries", [...lines, ...store.entries].slice(-MAX_STASH_ENTRIES))
      ready = true
      if (store.entries.length > 0) await writeText(stashPath, content())
    }

    function content() {
      return store.entries.map((line) => JSON.stringify(line) + "\n").join("")
    }

    function rewrite() {
      if (!ready) return
      const snapshot = content()
      writes.enqueue(() => writeText(stashPath, snapshot))
    }

    return {
      settled: writes.settled,
      list() {
        return store.entries
      },
      push(entry: Omit<StashEntry, "timestamp">) {
        const stash = structuredClone(unwrap({ ...entry, timestamp: Date.now() }))
        let trimmed = false
        setStore(
          produce((draft) => {
            draft.entries.push(stash)
            if (draft.entries.length > MAX_STASH_ENTRIES) {
              draft.entries = draft.entries.slice(-MAX_STASH_ENTRIES)
              trimmed = true
            }
          }),
        )

        if (trimmed) return rewrite()
        if (!ready) return
        const line = JSON.stringify(stash) + "\n"
        writes.enqueue(() => appendText(stashPath, line))
      },
      pop() {
        if (store.entries.length === 0) return undefined
        const entry = store.entries[store.entries.length - 1]
        setStore(produce((draft) => void draft.entries.pop()))
        rewrite()
        return entry
      },
      remove(index: number) {
        if (index < 0 || index >= store.entries.length) return
        setStore(produce((draft) => void draft.entries.splice(index, 1)))
        rewrite()
      },
    }
  },
})
