import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Watcher } from "@orbit/core/filesystem/watcher"

// Run by test/serial/directory-ready.test.ts as a process of its own, as a script would: with the machine kept busy, it
// asks for the primitive that Orbit watches folders with on this platform (Watcher.directoryMode()), writes a file in the
// turn the primitive answers, and counts the files that are never heard. Prints `<mode>: lost <count> of <tries>`.
const tries = Number(process.argv[2])
const mode = Watcher.directoryMode()
const busy = Array.from({ length: os.availableParallelism() * 4 }, () =>
  Bun.spawn([process.execPath, "-e", "const end = Date.now() + 180000; while (Date.now() < end) {}"], {
    stdout: "ignore",
    stderr: "ignore",
  }),
)
// The loops are hot before the first try.
await Bun.sleep(2000)
const binding = Watcher.binding()
// Another watch is there all the time, as the config's is: its backend is running when each try asks for its watch.
const keepFolder = fs.mkdtempSync(path.join(os.tmpdir(), "keep-"))
const keep =
  mode === "fs"
    ? fs.watch(keepFolder, { recursive: true }, () => {})
    : await binding!.subscribe(keepFolder, () => {}, { backend: Watcher.backend() })
let lost = 0
for (let index = 0; index < tries; index++) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ready-"))
  const heard: string[] = []
  const close =
    mode === "fs"
      ? (() => {
          const watching = fs.watch(folder, { recursive: true }, (_event, name) => name && heard.push(path.basename(name)))
          return () => watching.close()
        })()
      : await binding!
          .subscribe(folder, (_error, updates) => updates.forEach((update) => heard.push(path.basename(update.path))), {
            backend: Watcher.backend(),
          })
          .then((watching) => () => watching.unsubscribe())
  // The turn the watch answered in.
  fs.writeFileSync(path.join(folder, "x.txt"), "x")
  const deadline = Date.now() + 3000
  while (!heard.includes("x.txt") && Date.now() < deadline) await Bun.sleep(20)
  if (!heard.includes("x.txt")) lost++
  await close()
  fs.rmSync(folder, { recursive: true, force: true })
}
if ("unsubscribe" in keep) await keep.unsubscribe()
else keep.close()
busy.forEach((child) => child.kill())
console.log(`${mode}: lost ${lost} of ${tries}`)
process.exit(0)
