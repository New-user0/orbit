import { describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "path"
import { stallLimit } from "../fixture/runner-stall"

// The row starts a busy process and a probe, which a stall of the runner's C: disk holds, and the file took 63.33 s at
// most in the Windows core jobs of the ten green runs 48769052246 to 48803840195 (the serial run writes no JUnit; this
// is the time bun printed for it), so it has the stall limit of that time (fixture/runner-stall.ts).
setDefaultTimeout(stallLimit(63.33))

// With four busy loops for each CPU, Parcel's Windows backend lost 21 of 300 files written in the turn its subscribe answered
// in (7%; 1 or 2 of 50 with two loops for each CPU, on the same machine, and more with other work running beside it). A try
// passes it with a chance of 0.93, so 300 tries leave it a chance of 4 in 10,000,000,000 to pass, and 2 in 1,000 if it lost
// only 2 in 100.
const TRIES = 300

// This file runs alone, after the others (script/test.ts): the process it starts keeps every CPU busy, and the rows that
// run beside it would see a machine that is not the one they are written for.
//
// A watch is ready when its subscribe is answered, and a file written in that turn is heard. The probe asks for the primitive
// that Orbit watches folders with on this platform (Watcher.directoryMode()): Bun's fs.watch on Windows, which is armed when
// it returns, and Parcel's binding elsewhere, which is armed when its promise resolves. Parcel's Windows backend answers
// before it has queued the read of the folder, which is why Windows does not use it.
describe("a file written in the turn a directory watch answers", () => {
  test("is heard, with the machine busy", async () => {
    const probe = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "fixture", "ready-probe.ts"), String(TRIES)], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const [out, code] = await Promise.all([new Response(probe.stdout).text(), probe.exited])
    expect({ out: out.trim().split(": ")[1], code }).toEqual({ out: `lost 0 of ${TRIES}`, code: 0 })
  })
})
