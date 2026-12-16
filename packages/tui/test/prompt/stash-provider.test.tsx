/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../fixture/render"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { TuiPathsProvider } from "../../src/context/runtime"
import { MAX_STASH_ENTRIES, parsePromptStash, PromptStashProvider, usePromptStash } from "../../src/prompt/stash"
import { tmpdir } from "../fixture/fixture"

// FU-M3-246, class 7. A push appended to the stash file while a pop, a remove and the start's own rewrite replaced it,
// with no order between them, so a rewrite could land before an append that came first, or an append after a rewrite
// that left its entry out, and a popped entry came back on the next start. Every row here runs its writes in the same
// tick and waits for the provider's queue with settled(); a fresh provider on the same state folder then reads the
// file the way the next start does.

for (const row of [
  { name: "a push before the start's read finishes is kept", pop: false, expected: ["kept", "early"] },
  { name: "popping an early push before the start's read finishes keeps saved entries", pop: true, expected: ["kept"] },
]) {
  test(row.name, async () => {
    await using tmp = await tmpdir()
    const first = await renderStash(tmp.path, ["kept"])
    try {
      expect(first.stash.list()).toHaveLength(0)
      first.stash.push(entry("early"))
      if (row.pop) expect(first.stash.pop()?.prompt.text).toBe("early")
      await loaded(first.stash, row.expected)
      await settled(first.stash)
      expect(saved(tmp.path)).toEqual(row.expected)
    } finally {
      first.app.renderer.destroy()
    }
    expect(await restarted(tmp.path)).toEqual(row.expected)
  })
}

test("a popped entry stays popped after a restart: push then pop in the same tick", async () => {
  await using tmp = await tmpdir()
  const first = await renderStash(tmp.path, ["kept"])
  try {
    await loaded(first.stash, ["kept"])
    await settled(first.stash)

    // A push alone is on disk once the queue has settled, so a push cannot run outside it.
    first.stash.push(entry("pushed"))
    await settled(first.stash)
    expect(saved(tmp.path)).toEqual(["kept", "pushed"])

    first.stash.push(entry("popped"))
    expect(first.stash.pop()?.prompt.text).toBe("popped")
    await settled(first.stash)
  } finally {
    first.app.renderer.destroy()
  }
  expect(await restarted(tmp.path)).toEqual(["kept", "pushed"])
})

test("a popped entry stays popped after a restart: pop then push in the same tick", async () => {
  await using tmp = await tmpdir()
  const first = await renderStash(tmp.path, ["kept", "old"])
  try {
    await loaded(first.stash, ["kept", "old"])
    await settled(first.stash)

    // The pop's rewrite is queued before the push's append, so it writes what the stash held when the pop was asked
    // for; one that read the stash when it ran would hold "new" already, and the append would add it a second time.
    expect(first.stash.pop()?.prompt.text).toBe("old")
    first.stash.push(entry("new"))
    await settled(first.stash)
    expect(saved(tmp.path)).toEqual(["kept", "new"])
  } finally {
    first.app.renderer.destroy()
  }
  expect(await restarted(tmp.path)).toEqual(["kept", "new"])
})

test("a popped entry stays popped after a restart: push and remove during the start's rewrite", async () => {
  await using tmp = await tmpdir()
  // The file holds entries, so the start rewrites it. Large entries keep that rewrite in flight while the row runs.
  const prefilled = Array.from({ length: 40 }, (_, index) => `kept ${index} ${"x".repeat(20_000)}`)
  const first = await renderStash(tmp.path, prefilled)
  try {
    // The rewrite is queued in the same step that fills the list, so it has not finished when the list is seen full.
    await loaded(first.stash, prefilled)
    first.stash.push(entry("pushed"))
    first.stash.remove(0)
    first.stash.push(entry("popped"))
    expect(first.stash.pop()?.prompt.text).toBe("popped")
    await settled(first.stash)
    expect(saved(tmp.path)).toEqual([...prefilled.slice(1), "pushed"])
  } finally {
    first.app.renderer.destroy()
  }
  expect(await restarted(tmp.path)).toEqual([...prefilled.slice(1), "pushed"])
})

// A push past MAX_STASH_ENTRIES drops the oldest entry, and the file is rewritten whole instead of appended to.
// Mutation: skip that rewrite, and the file keeps the dropped entry and lacks the new one.
test("a push past the limit rewrites the file without the oldest entry", async () => {
  await using tmp = await tmpdir()
  const prefilled = Array.from({ length: MAX_STASH_ENTRIES }, (_, index) => `kept ${index}`)
  const first = await renderStash(tmp.path, prefilled)
  try {
    await loaded(first.stash, prefilled)
    await settled(first.stash)
    first.stash.push(entry("newest"))
    await settled(first.stash)
    expect(saved(tmp.path)).toEqual([...prefilled.slice(1), "newest"])
    // The reader keeps only the newest entries, so the file's own line count shows whether it was rewritten.
    expect(fileLines(tmp.path)).toBe(MAX_STASH_ENTRIES)
  } finally {
    first.app.renderer.destroy()
  }
  expect(await restarted(tmp.path)).toEqual([...prefilled.slice(1), "newest"])
})

// An early push joins the saved entries at the start, and together they are cut to the limit and written back.
// Mutation: drop the cut after the merge, and the stash and the file hold one entry more than the limit.
test("a push before the start's read finishes is cut to the limit with the saved entries", async () => {
  await using tmp = await tmpdir()
  const prefilled = Array.from({ length: MAX_STASH_ENTRIES }, (_, index) => `kept ${index}`)
  const expected = [...prefilled.slice(1), "early"]
  const first = await renderStash(tmp.path, prefilled)
  try {
    first.stash.push(entry("early"))
    await loaded(first.stash, expected)
    await settled(first.stash)
    expect(first.stash.list()).toHaveLength(MAX_STASH_ENTRIES)
    expect(saved(tmp.path)).toEqual(expected)
    expect(fileLines(tmp.path)).toBe(MAX_STASH_ENTRIES)
  } finally {
    first.app.renderer.destroy()
  }
})

function fileLines(root: string) {
  return readFileSync(path.join(root, "state", "prompt-stash.jsonl"), "utf8").split("\n").filter(Boolean).length
}

function entry(text: string) {
  return { prompt: { text, files: [], agents: [], pasted: [] } }
}

// settled() is the provider's wait for the writes it has queued. It is read by name so this file compiles before the
// provider has it.
function settled(stash: object) {
  return (stash as { settled: () => Promise<unknown> }).settled()
}

// The texts the stash file holds now, read in one go, as the next start reads them.
function saved(root: string) {
  return parsePromptStash(readFileSync(path.join(root, "state", "prompt-stash.jsonl"), "utf8")).map(
    (item) => item.prompt.text,
  )
}

// The texts a fresh provider on the same state folder lists once it has read the file.
async function restarted(root: string) {
  const next = await renderStash(root)
  try {
    await loaded(next.stash)
    return next.stash.list().map((item) => item.prompt.text)
  } finally {
    next.app.renderer.destroy()
  }
}

async function renderStash(root: string, persisted?: string[]) {
  const state = path.join(root, "state")
  await mkdir(state, { recursive: true })
  if (persisted)
    await Bun.write(
      path.join(state, "prompt-stash.jsonl"),
      persisted.map((text, index) => JSON.stringify({ ...entry(text), timestamp: index + 1 }) + "\n").join(""),
    )
  let stash: ReturnType<typeof usePromptStash>

  function Consumer() {
    stash = usePromptStash()
    return <box />
  }

  const app = await testRenderTimed(() => (
    <TuiPathsProvider value={{ cwd: root, home: root, state, worktree: root }}>
      <PromptStashProvider>
        <Consumer />
      </PromptStashProvider>
    </TuiPathsProvider>
  ))
  await app.renderOnce()
  return { app, stash: stash! }
}

// Waits, a turn of the event loop at a time, until the provider has read its file: until it lists `texts` when given,
// or anything at all. The test's own time limit ends a wait that never ends.
async function loaded(stash: ReturnType<typeof usePromptStash>, texts?: string[]) {
  const done = () =>
    texts
      ? stash
          .list()
          .map((item) => item.prompt.text)
          .join("\n") === texts.join("\n")
      : stash.list().length > 0
  while (!done()) await new Promise((resolve) => setImmediate(resolve))
}
