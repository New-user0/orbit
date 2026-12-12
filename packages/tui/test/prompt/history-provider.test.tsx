/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../fixture/render"
import { expect, test } from "bun:test"
import { appendFile, link, mkdir, readFile } from "node:fs/promises"
import path from "node:path"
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

// The file is read in the background when the provider starts, and a prompt can be sent before that read is done. Run
// 48987582134 read the file late: the load put the entries it read in place of the newer ones and wrote them back over
// the file after the appends had landed, so "sent" and "ls" were gone from it. The consumer appends here while it is
// first drawn, which is always before the read can finish. The image stays only in memory, so the entry must be the one
// appended, not one read back from the file.
test("an entry appended before the saved history is read keeps its place after the saved entries, in memory and on disk", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(
    tmp.path,
    JSON.stringify({ text: "first", files: [], agents: [], pasted: [] }) + "\n",
    undefined,
    (history) =>
      history.append({
        text: "look [Image 1]",
        files: [{ uri: "data:image/png;base64,AAAA", mention: { start: 5, end: 14, text: "[Image 1]" } }],
        agents: [],
        pasted: [],
      }),
  )
  try {
    const saved = await savedHistory(tmp.path, (text) => texts(text).join() === "first,look [Image 1]")
    expect(texts(saved)).toEqual(["first", "look [Image 1]"])
    expect(setup.history.entries().map((item) => [item.text, item.files?.length])).toEqual([
      ["first", 0],
      ["look [Image 1]", 1],
    ])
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

// The provider counts the file's bytes to know when an append takes it over the cap. An entry appended before the load
// is in the file after the load's rewrite, so its bytes stay in the count: the next append then takes the file over the
// cap and rewrites it within the cap, where a count of the rewrite alone would let the file grow past it.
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

// The load writes the entries it read back over the file, so a line that does not parse and the entries past
// history_limit leave it. Mutation: skip the load's write, and the file keeps both.
test("the load rewrites the history file with the entries it read, within history_limit", async () => {
  await using tmp = await tmpdir()
  const line = (text: string) => JSON.stringify({ text, files: [], agents: [], pasted: [] }) + "\n"
  const setup = await renderHistory(tmp.path, line("one") + "not json\n" + line("two") + line("three"), 2)
  try {
    const saved = await savedHistory(tmp.path, (text) => !text.includes("not json") && text.endsWith("\n"))
    expect(saved.trim().split("\n").map((item) => JSON.parse(item).text)).toEqual(["two", "three"])
  } finally {
    setup.app.renderer.destroy()
  }
})

// A file with no entry the load can read is not written by the load, as before the load was queued: an entry sent
// afterwards is appended after its lines. Mutation: write the file even when it read no entry, and the load empties it
// before the append lands.
test("the load leaves a history file with no entry it can read as it is", async () => {
  await using tmp = await tmpdir()
  const setup = await renderHistory(tmp.path, "not json\n")
  try {
    setup.history.append({ text: "next", files: [], agents: [], pasted: [] })
    const saved = await savedHistory(tmp.path, (text) => texts(text).includes("next"))
    expect(saved.startsWith("not json\n")).toBe(true)
    expect(texts(saved)).toEqual(["next"])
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
  drawn?: (history: ReturnType<typeof usePromptHistory>) => void,
) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  if (persisted) await Bun.write(path.join(state, "prompt-history.jsonl"), persisted)
  let history: ReturnType<typeof usePromptHistory>

  function Consumer() {
    history = usePromptHistory()
    drawn?.(history)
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

async function waitForHistory(history: ReturnType<typeof usePromptHistory>) {
  for (const _ of Array.from({ length: 100 })) {
    const item = history.move(-1, "")
    if (item) return item
    await Bun.sleep(1)
  }
}
