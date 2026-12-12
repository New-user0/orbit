/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../fixture/render"
import { expect, test } from "bun:test"
import { appendFile, link, mkdir, open, readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { Flock } from "@orbit/util/flock"
import { ConfigProvider } from "../../src/config"
import { TuiPathsProvider } from "../../src/context/runtime"
import { MAX_HISTORY_BYTES, PromptHistoryProvider, usePromptHistory } from "../../src/prompt/history"
import { tmpdir } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

test("down rejects at the newest history item with an empty prompt", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "previous", files: [], agents: [], pasted: [] })

    expect(setup.history.move(1, "")).toBeUndefined()
    expect(setup.history.move(-1, "")?.text).toBe("previous")
    expect(setup.history.move(1, "previous")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("shares prompt history across sessions and the home composer", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "a-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "b-one", files: [], agents: [], pasted: [] })
    setup.history.append({ text: "a-two", files: [], agents: [], pasted: [] })

    expect(setup.history.move(-1, "")?.text).toBe("a-two")
    expect(setup.history.move(-1, "a-two")?.text).toBe("b-one")
    expect(setup.history.move(-1, "b-one")?.text).toBe("a-one")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("keeps legacy unscoped history on the home composer", async () => {
  await using tmp = await tmpdir()
  const legacy = JSON.stringify({ text: "legacy", files: [], agents: [], pasted: [] }) + "\n"
  const setup = await renderHistory(tmp.path, legacy)
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("legacy")

    expect(setup.history.move(1, "legacy")?.text).toBe("")
  } finally {
    setup.app.renderer.destroy()
  }
})

test("files a sent prompt under its directory and time, and keeps only history_limit entries", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path, undefined, 2)
  try {
    const before = Date.now()
    setup.history.append({ text: "one", files: [], agents: [], pasted: [] }, "/work/a")
    setup.history.append({ text: "two", files: [], agents: [], pasted: [] }, "/work/b")
    setup.history.append({ text: "three", files: [], agents: [], pasted: [] }, "/work/a")

    expect(setup.history.entries().map((item) => item.text)).toEqual(["two", "three"])
    expect(setup.history.entries()[1]).toMatchObject({ directory: "/work/a" })
    expect(setup.history.entries()[1]?.time).toBeGreaterThanOrEqual(before)
    expect(setup.history.search("t", "/work/a").map((item) => item.text)).toEqual(["three", "two"])

    // The file is rewritten when the limit trims it, and holds the same two entries.
    const lines = (await savedHistory(tmp.path, (text) => texts(text).join() === "two,three")).trim().split("\n")
    expect(lines.map((item) => JSON.parse(item).text)).toEqual(["two", "three"])
  } finally {
    setup.app.renderer.destroy()
  }
})

test("keeps an image and a large paste in memory but saves neither", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    const big = "x".repeat(5000)
    setup.history.append({
      text: "look [Image 1] [Pasted ~1 lines]",
      files: [{ uri: "data:image/png;base64,AAAA", mention: { start: 5, end: 14, text: "[Image 1]" } }],
      agents: [],
      pasted: [{ text: big, source: { start: 15, end: 32, text: "[Pasted ~1 lines]" } }],
    })

    expect(setup.history.entries()[0]?.files).toHaveLength(1)
    expect(setup.history.entries()[0]?.pasted[0]?.text).toBe(big)
    const saved = await savedHistory(tmp.path, (text) => text.endsWith("\n"))
    expect(saved).not.toContain("data:")
    expect(saved).not.toContain(big)
  } finally {
    setup.app.renderer.destroy()
  }
})

// An interrupted prompt that goes back into the input drops the entry it added, so Up does not offer it twice. The entry
// is found by the ID of the message its prompt was sent as, never by its text; any other newest entry stays, and so
// does one added without a message (a `!` command, a slash command, a cleared draft), which also replaces the entry an
// earlier prompt added.
test("forgets the newest entry only when it was sent as the given message, in memory and on disk", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "first", files: [], agents: [], pasted: [] }, undefined, "msg_first")
    setup.history.append({ text: "interrupted", files: [], agents: [], pasted: [] }, undefined, "msg_interrupted")

    setup.history.forget("msg_first")
    setup.history.forget("interrupted")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["first", "interrupted"])

    setup.history.forget("msg_interrupted")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["first"])
    expect(setup.history.move(-1, "")?.text).toBe("first")

    setup.history.append({ text: "sent", files: [], agents: [], pasted: [] }, undefined, "msg_sent")
    setup.history.append({ text: "ls", files: [], agents: [], pasted: [], mode: "shell" })
    setup.history.forget("msg_sent")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["first", "sent", "ls"])
    const saved = await savedHistory(tmp.path, (text) => texts(text).join() === "first,sent,ls")
    expect(texts(saved)).toEqual(["first", "sent", "ls"])
  } finally {
    setup.app.renderer.destroy()
  }
})

// Run 48987582134 (Linux tui) left only "first" on disk after "first", "sent" and "ls" were sent: the provider read the
// file to load it outside its queue of writes, the read finished only after "first" had been written, and the rewrite it
// queued from that copy replaced every line written after it. The load also replaced the entries in memory with its copy.
// A prompt sent while the provider is still being drawn is sent before the load's read can finish, on every run.
test("a prompt sent before the history file has loaded is kept, in memory and on disk", async () => {
  await using tmp = await tmpdir()
  const image = { uri: "data:image/png;base64,AAAA", mention: { start: 5, end: 14, text: "[Image 1]" } }
  const setup = await renderHistory(
    tmp.path,
    JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n",
    undefined,
    (history) => history.append({ text: "look [Image 1]", files: [image], agents: [], pasted: [] }, undefined, "msg_look"),
  )
  try {
    const saved = await savedHistory(tmp.path, (text) => texts(text).join() === "first,look [Image 1]")
    expect(texts(saved)).toEqual(["first", "look [Image 1]"])
    // The load puts the saved entries before the one sent while it ran, which keeps the image the file does not save.
    expect(setup.history.entries().map((item) => item.text)).toEqual(["first", "look [Image 1]"])
    expect(setup.history.entries()[1]?.files).toEqual([image])
  } finally {
    setup.app.renderer.destroy()
  }
})

test("an entry appended before the saved history is read counts toward history_limit in memory", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(
    tmp.path,
    ["one", "two"].map((text) => JSON.stringify({ text, files: [], agents: [], pasted: [] }) + "\n").join(""),
    2,
    (history) => history.append({ text: "three", files: [], agents: [], pasted: [] }),
  )
  try {
    await savedHistory(tmp.path, (text) => texts(text).at(-1) === "three")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["two", "three"])
  } finally {
    setup.app.renderer.destroy()
  }
})

// Each append caps the file as it is when the append holds the lock, so an entry appended before the load still takes
// the file over its byte cap only for the oldest saved lines, and the next append keeps it within the cap.
test("an entry appended before the saved history is read counts toward the file's byte cap", async () => {
  await using tmp = await tmpdir()
  const big = (name: string) => ({ text: name + "x".repeat(100_000), files: [], agents: [], pasted: [] })
  const persisted = Array.from({ length: 90 }, (_, index) =>
    JSON.stringify({ text: `saved ${index} ` + "p".repeat(10_000), files: [], agents: [], pasted: [] }),
  )
    .map((line) => line + "\n")
    .join("")
  const setup = await renderHistory(tmp.path, persisted, undefined, (history) => history.append(big("early ")))
  try {
    await savedHistory(tmp.path, (text) => texts(text).at(-1)?.startsWith("early ") === true)
    setup.history.append(big("late "))
    const saved = await savedHistory(
      tmp.path,
      (text) => texts(text).at(-1)?.startsWith("late ") === true && !texts(text)[0]?.startsWith("saved 0 "),
    )
    expect(Buffer.byteLength(saved)).toBeLessThanOrEqual(MAX_HISTORY_BYTES)
    expect(texts(saved).slice(-2).map((text) => text.split("x")[0])).toEqual(["early ", "late "])
  } finally {
    setup.app.renderer.destroy()
  }
})

// A load that finds lines to drop rewrites the file. It does so holding the history lock and from the file as it is then,
// not from the copy it loaded: a line another process wrote since that copy stays.
test("the load's repair of the history file keeps a line another process wrote after the load read it", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "state", "prompt-history.jsonl")
  const lease = await holdHistoryLock(tmp.path)
  const setup = await renderHistory(
    tmp.path,
    JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\nnot json\n",
  )
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("first")
    await appendFile(file, JSON.stringify({ text: "other process", files: [], agents: [], pasted: [] }) + "\n")
    await lease.release()

    const saved = await savedHistory(tmp.path, (text) => !text.includes("not json"))
    expect(saved.split("\n").filter(Boolean)).toEqual([
      JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }),
      JSON.stringify({ text: "other process", files: [], agents: [], pasted: [] }),
    ])
  } finally {
    setup.app.renderer.destroy()
  }
})

// FU-M6-017: a forget reads the shared file, drops its own line and replaces the file with the rest. A line another TUI
// process appended between that read and the replace went into the file the replace threw away. Every change to the file
// now holds the history lock from its read to its replace, so the other process's send waits and lands after. On Windows
// a replace waits while a reader has the file open, which holds the forget between its read and its replace on every run;
// a rename on Linux and macOS does not wait for readers, so nothing there can hold it at that point.
test.skipIf(process.platform !== "win32")(
  "a prompt another process sends while a forget is between its read and its replace waits for it and is kept",
  async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "state", "prompt-history.jsonl")
    const setup = await renderHistory(tmp.path, JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n")
    const other = await renderHistory(tmp.path)
    try {
      expect((await waitForHistory(setup.history))?.text).toBe("first")
      expect((await waitForHistory(other.history))?.text).toBe("first")
      setup.history.append({ text: "interrupted", files: [], agents: [], pasted: [] }, undefined, "msg_interrupted")
      await savedHistory(tmp.path, (text) => texts(text).join() === "first,interrupted")

      const reader = await open(file, "r")
      setup.history.forget("msg_interrupted")
      const pending = await replacePending(tmp.path)
      // The forget has read the file and waits to replace it, holding the lock that every writer of the file takes.
      const held = await historyLockHeld(tmp.path)
      other.history.append({ text: "other process", files: [], agents: [], pasted: [] })
      await reader.close()
      expect(pending).toBe(true)
      expect(held).toBe(true)

      const saved = await savedHistory(tmp.path, (text) => texts(text).join() === "first,other process")
      expect(texts(saved)).toEqual(["first", "other process"])
    } finally {
      setup.app.renderer.destroy()
      other.app.renderer.destroy()
    }
  },
)

// The history file is shared by every TUI process, so forgetting removes only this process's entry: a line another
// process appended after this one loaded the file stays.
test("forgetting an entry keeps the lines another process appended since", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(
    tmp.path,
    JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n",
  )
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("first")
    setup.history.append({ text: "interrupted", files: [], agents: [], pasted: [] }, undefined, "msg_interrupted")
    // Writes run in order, so once the append is on disk the load's own rewrite is done too.
    await savedHistory(tmp.path, (text) => texts(text).join() === "first,interrupted")
    await appendFile(
      path.join(tmp.path, "state", "prompt-history.jsonl"),
      JSON.stringify({ text: "other process", files: [], agents: [], pasted: [] }) + "\n",
    )

    setup.history.forget("msg_interrupted")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["first"])
    const saved = await savedHistory(tmp.path, (text) => !texts(text).includes("interrupted"))
    expect(texts(saved)).toEqual(["first", "other process"])
  } finally {
    setup.app.renderer.destroy()
  }
})

// Forgetting rewrites the file that other TUI processes read: one loading its history, or forgetting its own entry. Run
// 48627862661 read "other process" back twice: the rewrite went into the file in place, and a reader met the new lines
// followed by the old file's tail. A reader must see the file whole before the forget or whole after it, so the forget
// writes a new file and renames it over the old one. A hard link is a second name for the file a reader already holds:
// it keeps the old content only when the forget left that file alone, which the rewrite in place never does.
test("forgetting an entry replaces the history file whole instead of writing into the one readers hold", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "state", "prompt-history.jsonl")
  const setup = await renderHistory(tmp.path, JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n")
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("first")
    setup.history.append({ text: "interrupted", files: [], agents: [], pasted: [] }, undefined, "msg_interrupted")
    await savedHistory(tmp.path, (text) => texts(text).join() === "first,interrupted")
    await appendFile(file, JSON.stringify({ text: "other process", files: [], agents: [], pasted: [] }) + "\n")
    const before = await readFile(file, "utf8")
    await link(file, path.join(tmp.path, "state", "held.jsonl"))

    setup.history.forget("msg_interrupted")
    expect(texts(await savedHistory(tmp.path, (text) => !texts(text).includes("interrupted")))).toEqual([
      "first",
      "other process",
    ])
    expect(await readFile(path.join(tmp.path, "state", "held.jsonl"), "utf8")).toBe(before)
  } finally {
    setup.app.renderer.destroy()
  }
})

// Two processes may send the same words; forgetting this process's entry keeps the other process's line of the same text.
test("forgetting an entry keeps another process's line of the same text", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "state", "prompt-history.jsonl")
  const setup = await renderHistory(tmp.path, JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n")
  try {
    expect((await waitForHistory(setup.history))?.text).toBe("first")
    setup.history.append({ text: "same", files: [], agents: [], pasted: [] }, undefined, "msg_same")
    await savedHistory(tmp.path, (text) => texts(text).join() === "first,same")
    await appendFile(file, JSON.stringify({ text: "same", files: [], agents: [], pasted: [], time: 1 }) + "\n")

    setup.history.forget("msg_same")
    const saved = await savedHistory(tmp.path, (text) => texts(text).length === 2)
    expect(saved.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { text: "first", files: [], agents: [], pasted: [] },
      { text: "same", files: [], agents: [], pasted: [], time: 1 },
    ])
  } finally {
    setup.app.renderer.destroy()
  }
})

// A prompt that repeats the newest entry adds none, so forgetting it would drop the earlier, genuine entry instead.
test("forgetting a repeated prompt that added no entry keeps the earlier one", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path)
  try {
    setup.history.append({ text: "same", files: [], agents: [], pasted: [] }, undefined, "msg_same_1")
    setup.history.append({ text: "same", files: [], agents: [], pasted: [] }, undefined, "msg_same_2")

    setup.history.forget("msg_same_2")
    // The repeat also lets go of the entry the first prompt added: its message is no longer the newest sent.
    setup.history.forget("msg_same_1")
    expect(setup.history.entries().map((item) => item.text)).toEqual(["same"])
    await Bun.sleep(100)
    expect(texts(await savedHistory(tmp.path, (text) => texts(text).length > 0))).toEqual(["same"])
  } finally {
    setup.app.renderer.destroy()
  }
})

async function renderHistory(
  root: string,
  persisted?: string,
  historyLimit?: number,
  whileDrawn?: (history: ReturnType<typeof usePromptHistory>) => void,
) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  if (persisted) await Bun.write(path.join(state, "prompt-history.jsonl"), persisted)
  let history: ReturnType<typeof usePromptHistory>

  function Consumer() {
    history = usePromptHistory()
    whileDrawn?.(history)
    return <box />
  }

  const app = await testRenderTimed(() => (
    <TuiPathsProvider value={{ cwd: root, home: root, state, worktree: root }}>
      <ConfigProvider config={createTuiResolvedConfig({ prompt: { history_limit: historyLimit } })}>
        <PromptHistoryProvider>
          <Consumer />
        </PromptHistoryProvider>
      </ConfigProvider>
    </TuiPathsProvider>
  ))
  await app.renderOnce()
  return { app, history: history! }
}

function texts(content: string) {
  return content
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line).text as string]
      } catch {
        return []
      }
    })
}

// The provider saves in the background, one write after another, so the file is read until it holds the finished content
// instead of after a fixed pause (which a loaded machine outlasts).
async function savedHistory(root: string, finished: (text: string) => boolean) {
  const file = Bun.file(path.join(root, "state", "prompt-history.jsonl"))
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const text = await file.text().catch(() => "")
    if (finished(text)) return text
    await Bun.sleep(10)
  }
  return file.text()
}

// The lock every writer of the history file holds from its read to its replace, held here as another TUI process would.
function holdHistoryLock(root: string) {
  return Flock.acquire(path.join(root, "state", "prompt-history.jsonl"), { dir: path.join(root, "state", "locks") })
}

async function historyLockHeld(root: string) {
  return Flock.acquire(path.join(root, "state", "prompt-history.jsonl"), {
    dir: path.join(root, "state", "locks"),
    timeoutMs: 0,
  }).then(
    async (lease) => {
      await lease.release()
      return false
    },
    () => true,
  )
}

// A replace writes its new content to a temporary file next to the history file and then renames it over the file, so a
// temporary file that is there is a replace that has read the file and not yet renamed.
async function replacePending(root: string) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if ((await readdir(path.join(root, "state"))).some((name) => name.endsWith(".tmp"))) return true
    await Bun.sleep(10)
  }
  return false
}

async function waitForHistory(history: ReturnType<typeof usePromptHistory>) {
  for (const _ of Array.from({ length: 100 })) {
    const item = history.move(-1, "")
    if (item) return item
    await Bun.sleep(1)
  }
}
