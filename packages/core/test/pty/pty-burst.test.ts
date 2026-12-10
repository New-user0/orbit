import { expect, test } from "bun:test"
import path from "node:path"
import { runProgram } from "../fixture/run-program"

// bun-pty 0.4.8 began reading a new PTY inside spawn, before the Pty service had attached its listeners, and dropped what
// it read there: a child that wrote or ended that early lost its output and its exit (CI run 48461155555, the fake pwsh
// row of pty-session.test.ts on Linux). With 0.4.8 most Linux runs of this fixture lose at least one of its 200 children:
// 22 of 22 in an ubuntu:24.04 container on Bun 1.4.5, idle and loaded, and 12 of 16 in a WSL2 container limited to 4 CPUs
// on Bun 1.4.2; 1 run in 8 did on Windows. The fixture runs in its own process under a deadline so that a lost exit
// fails the row instead of holding the worker. Its 30 s is twice the slowest run of 0.4.11 under load, rounded up:
// 13.0 s in a 4-CPU Linux container, 14.1 s on Windows.
test("every short PTY child's output and exit reach the listeners attached when spawn returns", async () => {
  const result = await runProgram(
    [process.execPath, path.join(import.meta.dir, "../fixture/pty-burst.ts"), "200", "10", "30000"],
    { deadline: 40_000 },
  )
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" })
  expect(JSON.parse(result.stdout.toString())).toEqual({ started: 200, lostOutput: 0, lostExit: 0 })
}, 45_000)
