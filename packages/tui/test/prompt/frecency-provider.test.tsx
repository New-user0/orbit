/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../fixture/render"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { TuiPathsProvider } from "../../src/context/runtime"
import { FrecencyProvider, MAX_FRECENCY_ENTRIES, parseFrecency, useFrecency } from "../../src/prompt/frecency"
import { tmpdir } from "../fixture/fixture"

async function renderFrecency(root: string, frequency: number, lastOpen = 1) {
  const state = path.join(root, "state")
  const file = path.join(state, "frecency.jsonl")
  const seed = path.join(root, "seed.ts")
  await mkdir(state, { recursive: true })
  await Bun.write(file, JSON.stringify({ path: seed, frequency, lastOpen }) + "\n")
  let frecency: ReturnType<typeof useFrecency>

  function Consumer() {
    frecency = useFrecency()
    return <box />
  }

  const app = await testRenderTimed(() => (
    <TuiPathsProvider value={{ cwd: root, home: root, state, worktree: root }}>
      <FrecencyProvider>
        <Consumer />
      </FrecencyProvider>
    </TuiPathsProvider>
  ))
  await app.renderOnce()
  return { app, frecency: frecency!, seed, file }
}

test("opens before the start's read finishes add to saved frequencies exactly once", async () => {
  await using tmp = await tmpdir()
  const other = path.join(tmp.path, "other.ts")
  const { app, frecency, seed, file } = await renderFrecency(tmp.path, 2)
  try {
    expect(frecency.data()[seed]).toBeUndefined()
    frecency.updateFrecency(seed)
    frecency.updateFrecency(other)
    const lastOpen = frecency.data()[seed].lastOpen
    await app.waitFor(() => Boolean(frecency.data()[seed] && frecency.data()[other]))
    await settled(frecency)

    expect(frecency.data()[seed]).toEqual({ frequency: 3, lastOpen })
    expect(frecency.data()[other].frequency).toBe(1)
    const text = readFileSync(file, "utf8")
    expect(text.split("\n").filter(Boolean)).toHaveLength(2)
    expect(parseFrecency(text)).toEqual(
      expect.arrayContaining([
        { path: seed, frequency: 3, lastOpen },
        { path: other, frequency: 1, lastOpen: frecency.data()[other].lastOpen },
      ]),
    )
  } finally {
    app.renderer.destroy()
  }
})

// FU-M3-246, class 7. Opening a file appended its entry, and the open that took the list past its cap also rewrote the
// file without the oldest entry, with no order between the two, so appends that landed after the rewrite grew the file
// past its cap again, and a trimmed entry could come back. Every open here happens in one tick, so all the appends and
// the rewrite are in flight together on every run.
test("a trim and the append that caused it land in order", async () => {
  await using tmp = await tmpdir()
  const { app, frecency, seed, file } = await renderFrecency(tmp.path, 1)
  try {
    // The provider has read its file once it knows the seed. The test's own time limit ends a wait that never ends.
    while (!frecency.data()[seed]) await new Promise((resolve) => setImmediate(resolve))
    await settled(frecency)

    const opened = Array.from({ length: MAX_FRECENCY_ENTRIES }, (_, index) => path.join(tmp.path, `file-${index}.ts`))
    opened.forEach((item) => frecency.updateFrecency(item))
    const kept = [...opened].sort()
    expect({ memory: Object.keys(frecency.data()).sort() }).toEqual({ memory: kept })
    await settled(frecency)

    // Exactly the kept entries, once each: no append landed after the rewrite, and the trimmed seed is not back.
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect({ file: lines.map((line) => JSON.parse(line).path).sort() }).toEqual({ file: kept })
  } finally {
    app.renderer.destroy()
  }
})

// FU-M3-246, class 7. Opens before the start's read finishes that take the list past its cap are trimmed in memory
// only: the start's own write holds the merged and trimmed list, and a write of the early snapshot after it would drop
// the saved entry that is newer than all of them.
test("opens past the cap before the start's read finishes leave the merged list in the file", async () => {
  await using tmp = await tmpdir()
  const { app, frecency, seed, file } = await renderFrecency(tmp.path, 1, Date.now() + 1_000_000)
  try {
    expect(frecency.data()[seed]).toBeUndefined()
    Array.from({ length: MAX_FRECENCY_ENTRIES + 1 }, (_, index) => path.join(tmp.path, `early-${index}.ts`)).forEach(
      (item) => frecency.updateFrecency(item),
    )
    await app.waitFor(() => Boolean(frecency.data()[seed]))
    await settled(frecency)

    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect(lines).toHaveLength(MAX_FRECENCY_ENTRIES)
    expect(lines.map((line) => JSON.parse(line).path)).toContain(seed)
    expect(Object.keys(frecency.data())).toHaveLength(MAX_FRECENCY_ENTRIES)
  } finally {
    app.renderer.destroy()
  }
})

// settled() is the provider's wait for the writes it has queued. It is read by name so this file compiles before the
// provider has it.
function settled(frecency: object) {
  return (frecency as { settled: () => Promise<unknown> }).settled()
}
