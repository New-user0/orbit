import path from "path"
import fuzzysort from "fuzzysort"
import { createStore, produce, unwrap } from "solid-js/store"
import { PromptInput, PromptMention } from "@orbit/schema"
import { Option, Schema, type Types } from "effect"
import { Flock } from "@orbit/util/flock"
import { createSimpleContext } from "../context/helper"
import { useConfig } from "../config"
import { useLog } from "../context/log"
import { useTuiLifecycle, useTuiPaths } from "../context/runtime"
import { readText, writeText } from "../util/persistence"
import { promptOffsetWidth } from "./display"

export type PastedText = {
  text: string
  source: {
    start: number
    end: number
    text: string
  }
}

export type PromptInfo = Types.DeepMutable<Pick<PromptInput.Prompt, "text" | "files" | "agents" | "skills">> & {
  pasted: PastedText[]
  mode?: "normal" | "shell"
  /** Where the prompt was sent from. Missing on entries saved before history search. */
  directory?: string
  /** When the prompt was saved, in epoch milliseconds. Missing on entries saved before history search. */
  time?: number
}

export type PromptPartRef = {
  type: "file" | "agent" | "skill" | "pasted"
  index: number
}

export const emptyPrompt = (): PromptInfo => ({ text: "", files: [], agents: [], skills: [], pasted: [] })

// Part ranges are textarea offsets, so shift by display width rather than string length.
export function appendPrompt(prompt: PromptInfo, following: PromptInfo): PromptInfo {
  const text = prompt.text ? `${prompt.text}\n\n` : ""
  const offset = promptOffsetWidth(text)
  const shift = <T extends { start: number; end: number }>(range: T, by: number) => ({
    ...range,
    start: range.start + by,
    end: range.end + by,
  })
  const mentions = <T extends { mention?: { start: number; end: number } }>(
    items: T[] | undefined,
    next: T[] | undefined,
  ) => [
    ...(items ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, 0) })),
    ...(next ?? []).map((item) => ({ ...item, mention: item.mention && shift(item.mention, offset) })),
  ]
  return {
    text: text + following.text,
    files: mentions(prompt.files, following.files),
    agents: mentions(prompt.agents, following.agents),
    skills: mentions(prompt.skills, following.skills),
    pasted: [
      ...prompt.pasted.map((part) => ({ ...part, source: shift(part.source, 0) })),
      ...following.pasted.map((part) => ({ ...part, source: shift(part.source, offset) })),
    ],
  }
}

export const DEFAULT_HISTORY_LIMIT = 500
/** The saved file is trimmed from its oldest end to stay under this many bytes. */
export const MAX_HISTORY_BYTES = 1024 * 1024
/** A pasted body larger than this is not saved. */
export const MAX_SAVED_PASTE_BYTES = 4096
export const PASTE_NOT_SAVED = "[Pasted text was too large to keep in prompt history]"
/**
 * How long the end of the terminal UI waits for another terminal UI's hold on the prompt history lock. A write holds it
 * for an append's time: measured over 600 appends while the tui suite ran in parallel, p50 3.1 ms, p99 37 ms and at
 * most 727 ms. Twice the worst, rounded up to a second.
 */
export const EXIT_LOCK_WAIT_MS = 2_000

/**
 * The form of an entry that is written to disk. Pasted images are base64 data URIs and large pastes are whole files,
 * so neither is saved: an image attachment is dropped (its mention stays in the text as plain words) and a large pasted
 * body is replaced by a notice. The entries in memory keep their originals for the session.
 */
export function savedEntry(entry: PromptInfo): PromptInfo {
  return {
    ...entry,
    files: entry.files?.filter((file) => !file.uri.startsWith("data:")),
    pasted: entry.pasted.map((part) =>
      Buffer.byteLength(part.text) > MAX_SAVED_PASTE_BYTES ? { ...part, text: PASTE_NOT_SAVED } : part,
    ),
  }
}

/** The newest entries that fit the count limit and the byte cap, as the lines of the history file. */
export function savedLines(entries: PromptInfo[], limit = DEFAULT_HISTORY_LIMIT) {
  return cappedLines(
    entries.slice(-limit).map((entry) => JSON.stringify(savedEntry(entry))),
    limit,
  )
}

/** The newest of the history file's lines that fit the count limit and the byte cap. */
function cappedLines(saved: string[], limit: number) {
  let bytes = 0
  const lines: string[] = []
  for (const line of saved.slice(-limit).toReversed()) {
    const size = Buffer.byteLength(line) + 1
    // An entry that is over the cap by itself is dropped, so that it cannot take every older entry with it.
    if (size > MAX_HISTORY_BYTES) continue
    if (bytes + size > MAX_HISTORY_BYTES) break
    bytes += size
    lines.push(line)
  }
  return lines.toReversed()
}

export function parsePromptHistory(text: string, limit = DEFAULT_HISTORY_LIMIT) {
  const entries = text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return parsePromptInfo(JSON.parse(line))
      } catch {
        return undefined
      }
    })
    .filter((line): line is PromptInfo => line !== undefined)
  return savedLines(entries, limit).map((line) => JSON.parse(line) as PromptInfo)
}

/**
 * The entries whose text matches the query, best place first: those sent from the given directory, then the closest
 * match, then the newest.
 * Without a query every entry matches. The same prompt sent twice shows once, in its best place.
 */
export function searchPromptHistory(entries: readonly PromptInfo[], query: string, directory?: string) {
  const all = entries.map((entry, index) => ({ entry, index, score: 0 }))
  const matched = query.trim()
    ? fuzzysort
        .go(query.trim(), all, { key: (item) => item.entry.text })
        .map((result) => ({ ...result.obj, score: result.score }))
    : all
  const here = (entry: PromptInfo) => (directory !== undefined && entry.directory === directory ? 0 : 1)
  const seen = new Set<string>()
  return matched
    .toSorted((a, b) => here(a.entry) - here(b.entry) || b.score - a.score || b.index - a.index)
    .map((item) => item.entry)
    .filter((entry) => {
      const key = `${entry.mode ?? "normal"}\n${entry.text}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}

export function isDuplicateEntry(previous: PromptInfo | undefined, next: PromptInfo): boolean {
  if (!previous) return false
  return JSON.stringify({ ...previous, time: 0 }) === JSON.stringify({ ...next, time: 0 })
}

const PromptInfoSchema = Schema.Struct({
  ...PromptInput.Prompt.fields,
  pasted: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      source: PromptMention,
    }),
  ),
  mode: Schema.Literals(["normal", "shell"]).pipe(Schema.optional),
  directory: Schema.String.pipe(Schema.optional),
  time: Schema.Number.pipe(Schema.optional),
})

const decodePromptInfo = Schema.decodeUnknownOption(PromptInfoSchema)

/** Decodes one stored line once, so that a bad field costs only its own entry. */
export function parsePromptInfo(value: unknown): PromptInfo | undefined {
  return Option.getOrUndefined(decodePromptInfo(value)) as PromptInfo | undefined
}

export const { use: usePromptHistory, provider: PromptHistoryProvider } = createSimpleContext({
  name: "PromptHistory",
  init: () => {
    const paths = useTuiPaths()
    const log = useLog({ component: "prompt-history" })
    const historyPath = path.join(paths.state, "prompt-history.jsonl")
    const config = useConfig().data
    const limit = () => config.prompt?.history_limit ?? DEFAULT_HISTORY_LIMIT
    // The entry this process's newest append added, with the ID of the message its prompt was sent as; a skipped repeat
    // added none. Only this entry can be forgotten, and only by that message's ID.
    let added: { entry: PromptInfo; messageID?: string } | undefined
    const [store, setStore] = createStore({ index: 0, history: [] as PromptInfo[] })
    const read = () =>
      readText(historyPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return ""
        throw error
      })
    // The load and every change to the file run one after another in this queue, the load first, so a change never
    // lands before the load has read the file and the load never writes over a change. The file is shared with other
    // TUI processes, so each change holds the history lock from its read of the file to its replace of it, and applies to
    // the file as it is then: a line another process wrote since this process read the file stays (FU-M6-017).
    let writes = load().catch(() => {})
    // The changes whose write has not landed yet, oldest first. A write fails when a reader on Windows holds the file
    // past the replace's retries; its changes stay here and the next change applies them first, so a sent prompt is
    // never lost from the file. The first failure of a run of them is logged.
    let unsaved: ((lines: string[]) => string[])[] = []
    // The end of the terminal UI waits for the writes queued before it, but a person who quits does not wait for a lock
    // that another terminal UI holds (one that died holding it holds it until it counts as stale, a minute): once the end
    // has waited EXIT_LOCK_WAIT_MS, a change that waits for the lock gives up, and so does every change queued after it.
    const exit = new AbortController()
    let ending: number | undefined
    let waiting = false
    const lock = {
      dir: path.join(paths.state, "locks"),
      signal: exit.signal,
      onWait: () => {
        waiting = true
        if (ending !== undefined && performance.now() - ending >= EXIT_LOCK_WAIT_MS) exit.abort()
      },
    }
    const update = (change: (lines: string[]) => string[]) => {
      writes = writes.then(async () => {
        const failing = unsaved.length > 0
        const changes = [...unsaved, change]
        unsaved = changes
        await Flock.withLock(
          historyPath,
          async () => {
            waiting = false
            const lines = changes.reduce((current, apply) => apply(current), (await read()).split("\n").filter(Boolean))
            await writeText(historyPath, lines.map((line) => line + "\n").join(""))
            unsaved = []
          },
          lock,
        ).catch((error) => {
          if (exit.signal.aborted) return
          if (!failing && unsaved.length > 0)
            log.warn("Failed to save prompt history; the next prompt saves it again", { error })
        })
      })
    }
    // The terminal UI's end waits for the writes queued before it: a prompt sent just before it ends is saved, and nothing
    // writes in the state folder once it has ended.
    useTuiLifecycle().add(async () => {
      ending = performance.now()
      const bound = setTimeout(() => {
        if (waiting) exit.abort()
      }, EXIT_LOCK_WAIT_MS)
      await settled()
      clearTimeout(bound)
      if (exit.signal.aborted)
        log.warn(`Prompt history not saved at exit: another terminal UI holds the lock of ${historyPath}`)
    })
    async function settled(): Promise<void> {
      const current = writes
      await current
      if (writes !== current) return settled()
    }

    // Every writer replaces the file whole, so the load reads it without the lock. Entries sent before the load finished
    // are newer than every saved one and stay after them.
    async function load() {
      const text = await read()
      const lines = parsePromptHistory(text, limit())
      setStore("history", (sent) => [...lines, ...sent].slice(-limit()))
      // Drop the lines that do not parse and enforce the limits, when the file has any of either. The repair never wipes
      // a file that has no entry this version can read (it may be another version's history): it checks at the load and
      // again under the lock, and leaves such a file as it is.
      if (lines.length > 0 && lines.length < text.split("\n").filter(Boolean).length)
        update((current) => {
          const entries = parsePromptHistory(current.join("\n"), limit())
          return entries.length > 0 ? savedLines(entries, limit()) : current
        })
    }

    return {
      entries: () => store.history,
      search: (query: string, directory?: string) => searchPromptHistory(store.history, query, directory),
      move(direction: 1 | -1, input: string) {
        if (!store.history.length) return undefined
        const current = store.history.at(store.index)
        if (!current) return undefined
        if (current.text !== input && input.length) return
        const next = store.index + direction
        if (Math.abs(next) > store.history.length || next > 0) return
        setStore("index", next)
        if (next === 0) return emptyPrompt()
        return store.history.at(next)
      },
      /** `messageID` is the ID the prompt is sent under, when the composer sends it as a prompt of its own. */
      append(item: PromptInfo, directory?: string, messageID?: string) {
        const entry = { ...structuredClone(unwrap(item)), directory, time: Date.now() }
        // Time is not part of what makes a prompt a repeat.
        if (isDuplicateEntry(store.history.at(-1), entry)) {
          added = undefined
          setStore("index", 0)
          return
        }
        added = { entry, messageID }
        setStore(
          produce((draft) => {
            draft.history.push(entry)
            if (draft.history.length > limit()) draft.history = draft.history.slice(-limit())
            draft.index = 0
          }),
        )

        const line = JSON.stringify(savedEntry(entry))
        update((lines) => cappedLines([...lines, line], limit()))
      },
      /**
       * Drops the entry the newest append added when its prompt was sent as message `messageID`: an interrupted prompt
       * that went back into the input. The message ID, not the text, says which entry that is: the entry keeps what the
       * composer held (a summarised paste stays a placeholder), the message what was sent. A repeat that append skipped
       * added nothing, so the older entry it matched is never forgotten, and any later append replaces the one held here.
       */
      forget(messageID: string) {
        if (added?.messageID !== messageID) return
        const entry = added.entry
        added = undefined
        setStore(
          produce((draft) => {
            draft.history = draft.history.filter((item) => item.time !== entry.time || item.text !== entry.text)
            draft.index = 0
          }),
        )
        // Only this entry's line is removed; lines other TUI processes wrote since this process loaded the file stay.
        const line = JSON.stringify(savedEntry(entry))
        update((lines) => {
          const index = lines.lastIndexOf(line)
          return lines.filter((_, at) => at !== index)
        })
      },
    }
  },
})
