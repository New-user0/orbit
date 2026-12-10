// clients-ux-3-p2 C6 (§2.4, §2a.3, §5.0 rows 10 to 15; M6 verification line "--add-dir grants a directory"; classes 3,
// 4, 7 and 12): `--add-dir <directory>` is flag-scope config of the run's private server. A tool call in the folder asks
// nothing for being outside the project, and the folder lasts as long as that server: a later run of the same session
// without the flag asks again. Each value is read from the folder the run was started in (`~` from the home folder); a
// missing folder is skipped silently, a file is skipped with one line, and a share, device or wildcard spelling is a
// usage error before any server starts.
//
// Every row runs the real `orb -p` from source in the project folder (fixture/source-run.ts) against a scripted model of
// its own whose first step reads the shared file. The result object's `rejected` lists the asks nobody could approve,
// which in a run without stream input is every ask: the oracle (no flag) rejects one `external_directory` ask for the
// folder.
import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { scriptedModel } from "./fixture/scripted-model"
import { ended, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"

const windows = process.platform === "win32"
const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-add-dir-")))
const project = path.join(home, "work", "project")
const shared = path.join(home, "outside", "shared")
const sharedFile = path.join(shared, "f.txt")
const CONTENT = "ADD-DIR-SHARED-CONTENT"

beforeAll(async () => {
  await fs.mkdir(project, { recursive: true })
  await startable(project)
  await fs.mkdir(shared, { recursive: true })
  await Bun.write(sharedFile, `${CONTENT}\n`)
  await Bun.write(path.join(home, "outside", "plain.txt"), "a file, not a folder\n")
})

afterAll(() => removeTree(home))

/**
 * Runs `orb -p --standalone --output-format json <args>` in the project folder against a scripted model of its own,
 * whose first step reads the shared file and whose next one ends the run. Returns what it printed, how many requests reached the model,
 * and whether this run's read of the shared file reached it in a tool answer.
 */
async function run(args: string[], standalone = true) {
  const model = scriptedModel([{ tool: { name: "Read", input: { file_path: sharedFile } } }, "done"])
  await model.configure(home)
  try {
    const result = await startSlot(() =>
      ended(
        spawnIn(
          project,
          home,
          ["-p", ...(standalone ? ["--standalone"] : []), "--model", model.model, "--output-format", "json", ...args],
          {
            env: { PWD: project },
          },
        ),
        `orb -p ${args.join(" ")}`,
        240_000,
      ),
    )
    // Whether this run read the file: its last request holds the text more often than its first. A resumed session's
    // history already carries what an earlier run of it read, so the text being anywhere in the requests is not enough.
    const count = (body: unknown) => JSON.stringify(body).split(CONTENT).length - 1
    const steps = model.steps
    const read = steps.length > 0 && count(steps.at(-1)?.body) > count(steps[0]?.body)
    return { ...result, requests: model.requests.length, read }
  } finally {
    await model.stop()
  }
}

// The result object of a run that ran: its session, and the actions of the asks it rejected.
function ran(result: Awaited<ReturnType<typeof run>>) {
  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  const parsed = JSON.parse(result.stdout) as { sessionID: string; rejected: Array<{ action: string }> }
  return { sessionID: parsed.sessionID, rejected: parsed.rejected.map((request) => request.action), read: result.read }
}

// §5.0 rows 10, 11 and 13. The oracle is a run with no flag: one `external_directory` ask, rejected, and the file is not
// read. The same session resumed with the flag reads it with no ask; resumed again without the flag, it asks again,
// because the folder belonged to the earlier run's private server and nothing was written to the session.
// Mutation: drop the overlay key (the flagged run rejects the ask as the oracle does); write the folder to the session
// (the last run reads with no ask).
test("--add-dir grants a directory", async () => {
  const oracle = ran(await run(["read the shared notes"]))
  expect([oracle.rejected, oracle.read]).toEqual([["external_directory"], false])

  const granted = ran(await run(["-r", oracle.sessionID, "--add-dir", shared, "read the shared notes"]))
  expect(granted.sessionID).toBe(oracle.sessionID)
  expect([granted.rejected, granted.read]).toEqual([[], true])

  const later = ran(await run(["-r", oracle.sessionID, "read the shared notes"]))
  expect([later.rejected, later.read]).toEqual([["external_directory"], false])
}, 600_000)

// §5.0 row 12. A relative value and a `~` value are read from the folder the run was started in and from the home folder.
// Mutation: resolve a relative value against the private server's folder or leave `~` unexpanded (the ask comes back).
test.each([
  ["a relative value", path.join("..", "..", "outside", "shared")],
  ["a ~ value", "~/outside/shared"],
])(
  "%s resolves from the start folder",
  async (_label, value) => {
    const result = ran(await run(["--add-dir", value, "read the shared notes"]))
    expect([result.rejected, result.read]).toEqual([[], true])
  },
  300_000,
)

// §5.0 row 12 (spec D7). A folder that is not there is skipped with no line; a file is skipped with one line on stderr
// that suggests its folder. The run goes on and the shared folder, given beside them, is granted.
// Mutation: refuse the run for a missing folder; print nothing for a file.
test("a missing folder is skipped silently and a file is skipped with one line", async () => {
  const missing = path.join(home, "outside", "missing")
  const file = path.join(home, "outside", "plain.txt")
  const result = await run(["--add-dir", missing, "--add-dir", file, "--add-dir", shared, "read the shared notes"])
  const parsed = ran({ ...result, stderr: result.code === 0 ? "" : result.stderr })
  expect([parsed.rejected, parsed.read]).toEqual([[], true])
  expect(result.stderr).not.toContain(missing)
  const lines = result.stderr.split(/\r?\n/).filter((line) => line.includes(file))
  expect(lines).toHaveLength(1)
  expect(lines[0]).toContain(path.dirname(file))
}, 300_000)

// §5.0 row 14 (class 4; permissions-6 D13, carried from permissions-6-p1 round 4). A share or device spelling, and a
// name holding `*`, `?` or (outside Windows) a backslash, is a usage error before any server starts: exit 1, the flag
// named, no model request. Mutation: pass the value on to the overlay (the run starts and the model is asked).
test.each([
  ["a share", "\\\\orbit-add-dir.invalid\\share\\x"],
  ["a device", "\\\\.\\pipe\\orbit-add-dir"],
  ["a name holding *", path.join(home, "outside", "sha*")],
  ["a name holding ?", path.join(home, "outside", "sha?ed")],
  ...(windows ? [] : [["a name holding a backslash", `${home}/outside/a\\b`] as const]),
])(
  "%s is a usage error before any server starts",
  async (_label, value) => {
    const result = await run(["--add-dir", value, "read the shared notes"])
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toContain("--add-dir")
    expect(result.stdout + result.stderr).not.toContain("Unrecognized flag")
    expect(result.requests).toBe(0)
  },
  300_000,
)

// §5.0 row 15. The folders belong to a private server started for the run, so the flag cannot reach a server that is
// already running elsewhere: the overlay's existing conflict refusal. Mutation: leave `--add-dir` out of
// `ConfigOverlay.given` (the run goes to the named server).
test("--add-dir with --server is refused before anything is read", async () => {
  // No --standalone, which --server refuses on its own.
  const result = await run(["--add-dir", shared, "--server", "http://127.0.0.1:1", "read the shared notes"], false)
  expect(result.code).toBe(1)
  expect(result.stdout + result.stderr).toContain("--add-dir cannot be combined with --server")
}, 300_000)
