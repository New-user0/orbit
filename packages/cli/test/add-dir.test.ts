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
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { canMapDrive, mapDrive, mapsDrives } from "../../core/test/fixture/mapped-drive"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { canLinkFile } from "../../core/test/fixture/symlink"
import { scriptedModel } from "./fixture/scripted-model"
import { ended, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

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
  if (windowsLinks) {
    await fs.symlink(shared, path.join(project, "local-link"), "dir")
    await fs.symlink(sharedShare, path.join(project, "share-link"), "dir")
    await fs.symlink(pipeName, path.join(project, "pipe-link"), "dir")
  }
})

afterAll(() => removeTree(home))

// A link to a folder needs the privilege a link to a file needs on Windows, and only Windows has links to a share.
const windowsLinks = windows && canLinkFile

// The shared folder through the admin share of its drive: a stat of it goes through SMB to this machine.
const sharedShare = `\\\\localhost\\${shared.slice(0, 1)}$\\${shared.slice(3)}`

// The admin share of the drive the temporary folders are on, for a mapped network drive that names it: reachable only
// where the Server service runs and the account may open it, and only on CI (`mapsDrives`; owner, 17 Dec: "restrict to
// CI"). Decided at load, so a row that cannot run is a skip.
const driveShare = `\\\\localhost\\${home.slice(0, 1)}$`
const hasMappedDrive =
  mapsDrives && windows && existsSync(`${driveShare}${home.slice(2)}`) && (await canMapDrive(driveShare))

// A named pipe that records each connection, so the pipe row can say that nothing opened it.
const pipeName = `\\\\.\\pipe\\orbit-add-dir-${process.pid}-${Date.now()}`
const connections: string[] = []
const pipeServer = windows
  ? await new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => {
        connections.push("connected")
        socket.destroy()
      })
      server.listen(pipeName, () => resolve(server))
    })
  : undefined
afterAll(() => pipeServer?.close())

// A drive other than the start folder's: `Q:outside` is relative to the working folder Windows keeps for that drive,
// which a private server cannot read the same way.
const otherDrive = project.slice(0, 1).toUpperCase() === "Q" ? "R:" : "Q:"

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
        CLI_STALL_LIMIT - 10_000,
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
  CLI_STALL_LIMIT,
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
}, CLI_STALL_LIMIT)

// §5.0 row 14 (class 4; permissions-6 D13, carried from permissions-6-p1 round 4). A share or device spelling, and a
// name holding `*`, `?` or (outside Windows) a backslash, and on Windows a name relative to another drive, is a usage
// error before any server starts: exit 1, the flag named, no model request. Mutation: pass the value on to the overlay
// (the run starts and the model is asked). A null byte cannot reach a process in its arguments, so its row runs in
// process (config-overlay.test.ts). The coordinator decision of 10 Dec adds every share and device spelling (UNC,
// device, `\\?\`, `\\?\UNC\`, forward slashes, a local folder in its `\\?\` spelling), each naming the pipe that counts
// its connections, so the row also says that nothing looked the name up. Mutation: drop `FolderName.refusalAt` from
// `addDirError` (every row starts a run; without its `LinkShare.ofSync` step only the two link rows below fail).
const pipeBare = pipeName.slice("\\\\.\\pipe\\".length)
test.each([
  ["a share", "\\\\orbit-add-dir.invalid\\share\\x"],
  ["a device", "\\\\.\\pipe\\orbit-add-dir"],
  ["a name holding *", path.join(home, "outside", "sha*")],
  ["a name holding ?", path.join(home, "outside", "sha?ed")],
  ...(windows
    ? ([
        ["a name relative to another drive", `${otherDrive}outside`],
        ["the counted pipe as a UNC share", `\\\\localhost\\pipe\\${pipeBare}`],
        ["the counted pipe as a device", pipeName],
        ["the counted pipe in its \\\\?\\ spelling", `\\\\?\\pipe\\${pipeBare}`],
        ["the counted pipe as a \\\\?\\UNC share", `\\\\?\\UNC\\localhost\\pipe\\${pipeBare}`],
        ["the counted pipe with forward slashes", `//./pipe/${pipeBare}`],
        ["the shared folder in its \\\\?\\ spelling", `\\\\?\\${shared}`],
      ] as const)
    : [["a name holding a backslash", `${home}/outside/a\\b`] as const]),
])(
  "%s is a usage error before any server starts",
  async (_label, value) => {
    const opened = connections.length
    const result = await run(["--add-dir", value, "read the shared notes"])
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toContain("--add-dir")
    expect(result.stdout + result.stderr).not.toContain("Unrecognized flag")
    expect(result.requests).toBe(0)
    expect(connections.length - opened).toBe(0)
  },
  CLI_STALL_LIMIT,
)

// §5.0 row 15. The folders belong to a private server started for the run, so the flag cannot reach a server that is
// already running elsewhere: the overlay's existing conflict refusal. Mutation: leave `--add-dir` out of
// `ConfigOverlay.given` (the run goes to the named server).
test("--add-dir with --server is refused before anything is read", async () => {
  // No --standalone, which --server refuses on its own.
  const result = await run(["--add-dir", shared, "--server", "http://127.0.0.1:1", "read the shared notes"], false)
  expect(result.code).toBe(1)
  expect(result.stdout + result.stderr).toContain("--add-dir cannot be combined with --server")
}, CLI_STALL_LIMIT)

// §5.0 row 14 (class 4: a local name whose link leads to a share or a device, read before the trust answer). A clone can
// ship a folder link to the admin share of a host it names, or to a named pipe: the stat that tells a folder from a file
// follows the link, which connects to that host (sending the person's NTLM hash) or opens the pipe before anything is
// decided. The links are read part by part and never followed, and the value is a usage error before any server starts:
// exit 1, the flag named, no model request, no pipe connection. The control, a local link to a local folder, is granted.
// Mutation: drop the `LinkShare.ofSync` check from addDirError (the share link is granted through SMB and the run
// starts; the pipe link opens the pipe).
test.skipIf(!windowsLinks).each([
  ["the admin share of the shared folder", "share-link"],
  ["a named pipe", "pipe-link"],
])(
  "a local folder link to %s is a usage error before any server starts, and nothing is opened",
  async (_label, value) => {
    const opened = connections.length
    const result = await run(["--add-dir", value, "read the shared notes"])
    expect(result.code).toBe(1)
    expect(result.stdout + result.stderr).toContain(`--add-dir: ${value} is a network share or device path`)
    expect(result.requests).toBe(0)
    expect(connections.length - opened).toBe(0)
  },
  CLI_STALL_LIMIT,
)

// Round 4 (classes 3 and 7): the private server refuses where a folder really leads, and skips it with a line only in
// its own log, so the run would start and ask for every read in it. The CLI asks that too, after the links and before
// any server starts: on Windows a folder on a mapped network drive has the share as its real path; elsewhere a link can
// lead to a folder whose name holds `*`. Each is a usage error naming the value: exit 1, no model request. The control
// is the first row, which reads the same shared folder by its local path. Mutation: drop the `FolderName.refusal` of
// the real path in `addDirectories` (the run starts and the read is asked for and rejected).
test.skipIf(!hasMappedDrive)(
  "a folder on a mapped network drive is a usage error before any server starts",
  async () => {
    const mapped = await mapDrive(driveShare)
    expect(mapped).toBeDefined()
    try {
      const value = `${mapped!.drive}${shared.slice(2)}`
      const result = await run(["--add-dir", value, "read the shared notes"])
      expect(result.code).toBe(1)
      expect(JSON.parse(result.stdout).error).toBe(
        `--add-dir: ${value} leads to a network share or device path; give a local folder`,
      )
      expect(result.requests).toBe(0)
    } finally {
      await mapped!.unmap()
    }
  },
  CLI_STALL_LIMIT,
)

test.skipIf(windows)(
  "a link to a folder whose name holds * is a usage error before any server starts",
  async () => {
    const starred = path.join(home, "outside", "a*b")
    await fs.mkdir(starred, { recursive: true })
    await fs.symlink(starred, path.join(project, "star-link"), "dir")
    const result = await run(["--add-dir", "star-link", "read the shared notes"])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout).error).toStartWith("--add-dir: star-link leads to a folder whose name holds")
    expect(result.requests).toBe(0)
  },
  CLI_STALL_LIMIT,
)

test.skipIf(!windowsLinks)(
  "control: a local folder link to a local folder is granted",
  async () => {
    const result = ran(await run(["--add-dir", "local-link", "read the shared notes"]))
    expect([result.rejected, result.read]).toEqual([[], true])
  },
  CLI_STALL_LIMIT,
)

// The flag is taken up to 20 times, as docs/upgrading.md says: a 21st is refused by the parser before anything is read
// or any server starts, and 20 are taken. Mutation: raise Flag.atMost(20) on --add-dir (the run of 21 starts and asks
// the model); lower it (the run of 20 is refused).
test("--add-dir is taken up to 20 times, and a 21st is refused before any server starts", async () => {
  const flags = (count: number) => Array.from({ length: count }, () => ["--add-dir", shared]).flat()
  const refused = await run([...flags(21), "read the shared notes"])
  expect(refused.code).not.toBe(0)
  expect(refused.stdout + refused.stderr).toContain("add-dir")
  expect(refused.requests).toBe(0)

  const taken = ran(await run([...flags(20), "read the shared notes"]))
  expect([taken.rejected, taken.read]).toEqual([[], true])
}, 600_000)
