import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { writeJsonAtomic, writeText } from "../../src/util/persistence"

// The prompt history, stash and frecency files are rewritten while other TUI processes read them. writeText wrote into the
// file in place, and Bun's writeFile on Windows cuts the old tail off only after writing, so a reader in between met the
// new lines followed by the old file's tail (run 48627862661 read a prompt-history line twice). A rewrite now replaces the
// file whole. The hard link is a second name for the file a reader holds: it keeps the old content only if the rewrite
// left that file alone, which a write in place never does.
test("writeText replaces the file whole instead of writing into the one readers hold", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-tui-persistence-"))
  try {
    const file = path.join(dir, "prompt-history.jsonl")
    await fs.writeFile(file, "first\nforgotten\nother\n")
    await fs.link(file, path.join(dir, "held.jsonl"))

    await writeText(file, "first\nother\n")
    expect(await fs.readFile(file, "utf8")).toBe("first\nother\n")
    expect(await fs.readFile(path.join(dir, "held.jsonl"), "utf8")).toBe("first\nforgotten\nother\n")
    expect((await fs.readdir(dir)).toSorted()).toEqual(["held.jsonl", "prompt-history.jsonl"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// writeJsonAtomic writes a temporary file and renames it over the target. On Windows a rename over a file that any other
// handle has open answers EPERM, and every reader opens one: another TUI loading tabs.json, a reload, a test polling it.
// The write then failed: the GitHub Windows tui jobs of PR #156 and of `durable-reminders` run 40101696021 failed
// `stores session tabs for the current working directory by default` with EPERM on rename. A reader that lets go a
// moment later must not cost the write.
test("a write over a file that a reader still has open waits for the reader and lands", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-tui-persistence-"))
  try {
    const file = path.join(dir, "tabs.json")
    await fs.writeFile(file, JSON.stringify({ tabs: ["old"] }))
    const reader = await fs.open(file, "r")
    const released = Bun.sleep(300).then(() => reader.close())
    const written = await writeJsonAtomic(file, { tabs: ["new"] }).then(
      () => "written",
      (error: NodeJS.ErrnoException) => `failed: ${error.code ?? error.message}`,
    )
    await released
    expect(written).toBe("written")
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ tabs: ["new"] })
    // Nothing is left behind: the temporary file was renamed, not abandoned.
    expect(await fs.readdir(dir)).toEqual(["tabs.json"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test("a write with no reader lands at once: the control for the row above", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-tui-persistence-"))
  try {
    const file = path.join(dir, "tabs.json")
    await fs.writeFile(file, JSON.stringify({ tabs: ["old"] }))
    await writeJsonAtomic(file, { tabs: ["new"] })
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ tabs: ["new"] })
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

// A replace that cannot land (here the target is a folder, which no rename of a file can take the place of) fails the
// write with the rename's error and removes the temporary file it wrote. On Windows the rename answers EPERM, which the
// replace waits out until its deadline first.
test("a write whose replace fails reports the error and leaves no temporary file", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-tui-persistence-"))
  try {
    const file = path.join(dir, "tabs.json")
    await fs.mkdir(file)
    await Bun.write(path.join(file, "kept"), "")
    const written = await writeJsonAtomic(file, { tabs: ["new"] }).then(
      () => "written",
      (error: NodeJS.ErrnoException) => `failed: ${error.code ?? error.message}`,
    )
    expect(written).toStartWith("failed: E")
    expect(await fs.readdir(dir)).toEqual(["tabs.json"])
    expect(await fs.readdir(file)).toEqual(["kept"])
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}, 15_000)

type WriteQueue = { enqueue: (write: () => Promise<unknown>) => void; settled: () => Promise<unknown> }

// FU-M3-246, class 7. The prompt stash and frecency appended and rewrote their files with no order, so a rewrite could
// land before an append that came first and a popped entry came back on the next start. The first write here is held
// open by the test, so the moment when a second write could overtake it happens on every run.
test("a write queue runs writes one after another, in order, and a failure costs only itself", async () => {
  // Read by name, so this file compiles before the queue exists.
  const persistence: object = await import("../../src/util/persistence")
  const queue = (persistence as { createWriteQueue: () => WriteQueue }).createWriteQueue()
  const first = Promise.withResolvers<void>()
  const ran: string[] = []
  queue.enqueue(() => {
    ran.push("first")
    return first.promise
  })
  queue.enqueue(async () => {
    ran.push("second")
  })
  queue.enqueue(async () => {
    ran.push("third")
    throw new Error("disk full")
  })
  queue.enqueue(async () => {
    ran.push("fourth")
  })
  await Bun.sleep(10)
  expect(ran).toEqual(["first"])

  first.reject(new Error("no space"))
  // Neither failure reaches the caller, and every write after a failure still runs, in the order it was queued.
  expect(await queue.settled().then(() => "settled")).toBe("settled")
  expect(ran).toEqual(["first", "second", "third", "fourth"])

  // A write queued once the queue is idle runs too, and settled() waits for it.
  queue.enqueue(async () => {
    await Bun.sleep(10)
    ran.push("fifth")
  })
  await queue.settled()
  expect(ran).toEqual(["first", "second", "third", "fourth", "fifth"])
})

// Shutdown can already be waiting when a load queues a repair behind the write it waits for (history's exit hook). The
// repair is slow here, so a settled() that stopped at the write it first saw would return before the repair landed.
test("settled waits for a write queued while it is already waiting", async () => {
  const persistence: object = await import("../../src/util/persistence")
  const queue = (persistence as { createWriteQueue: () => WriteQueue }).createWriteQueue()
  const first = Promise.withResolvers<void>()
  const ran: string[] = []
  queue.enqueue(() => first.promise)
  const waiting = queue.settled()
  queue.enqueue(async () => {
    await Bun.sleep(30)
    ran.push("repair")
  })
  first.resolve()
  await waiting
  expect(ran).toEqual(["repair"])
})

// Class 7. History's queued load() enqueues a repair while the lifecycle end hook awaits settled().
// Waiting only for the first tail would let settled() return before the repair finishes.
test("settled waits for a write that a running write queues, called before the first write is released", async () => {
  const persistence: object = await import("../../src/util/persistence")
  const queue = (persistence as { createWriteQueue: () => WriteQueue }).createWriteQueue()
  const first = Promise.withResolvers<void>()
  const ran: string[] = []
  queue.enqueue(async () => {
    await first.promise
    queue.enqueue(async () => {
      await Bun.sleep(30)
      ran.push("repair")
    })
  })
  const waiting = queue.settled()
  first.resolve()
  await waiting
  expect(ran).toEqual(["repair"])
})
