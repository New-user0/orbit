/** @jsxImportSource @opentui/solid */
import { testRenderTimed } from "../fixture/render"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { TuiPathsProvider } from "../../src/context/runtime"
import { FrecencyProvider, MAX_FRECENCY_ENTRIES, useFrecency } from "../../src/prompt/frecency"
import { tmpdir } from "../fixture/fixture"

// FU-M3-246, class 7. Opening a file appended its entry, and the open that took the list past its cap also rewrote the
// file without the oldest entry, with no order between the two, so appends that landed after the rewrite grew the file
// past its cap again, and a trimmed entry could come back. Every open here happens in one tick, so all the appends and
// the rewrite are in flight together on every run.
test("a trim and the append that caused it land in order", async () => {
  await using tmp = await tmpdir()
  const state = path.join(tmp.path, "state")
  const file = path.join(state, "frecency.jsonl")
  const seed = path.join(tmp.path, "seed.ts")
  await mkdir(state, { recursive: true })
  // The oldest entry, so the trim drops it.
  await Bun.write(file, JSON.stringify({ path: seed, frequency: 1, lastOpen: 1 }) + "\n")
  let frecency: ReturnType<typeof useFrecency>

  function Consumer() {
    frecency = useFrecency()
    return <box />
  }

  const app = await testRenderTimed(() => (
    <TuiPathsProvider value={{ cwd: tmp.path, home: tmp.path, state, worktree: tmp.path }}>
      <FrecencyProvider>
        <Consumer />
      </FrecencyProvider>
    </TuiPathsProvider>
  ))
  try {
    await app.renderOnce()
    // The provider has read its file once it knows the seed. The test's own time limit ends a wait that never ends.
    while (!frecency!.data()[seed]) await new Promise((resolve) => setImmediate(resolve))
    await settled(frecency!)

    const opened = Array.from({ length: MAX_FRECENCY_ENTRIES }, (_, index) => path.join(tmp.path, `file-${index}.ts`))
    opened.forEach((item) => frecency!.updateFrecency(item))
    const kept = [...opened].sort()
    expect({ memory: Object.keys(frecency!.data()).sort() }).toEqual({ memory: kept })
    await settled(frecency!)

    // Exactly the kept entries, once each: no append landed after the rewrite, and the trimmed seed is not back.
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean)
    expect({ file: lines.map((line) => JSON.parse(line).path).sort() }).toEqual({ file: kept })
  } finally {
    app.renderer.destroy()
  }
})

// settled() is the provider's wait for the writes it has queued. It is read by name so this file compiles before the
// provider has it.
function settled(frecency: object) {
  return (frecency as { settled: () => Promise<unknown> }).settled()
}
