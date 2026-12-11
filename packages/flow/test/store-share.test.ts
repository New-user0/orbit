import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { openStore } from "../src/runner"
import { loadSuite, loadWorkflow, suiteCommands, workflowCommands } from "../src/load"
import { Store } from "../src/store"

// Class 6 (M3 verification round 6): every `orb flow` command that reads the run store (ls, approve, cost, clean, replay,
// show, trace, watch, resume) opens it through `openStore`, before any trust answer. A clone can ship `.orbit` as a link to
// a share, and SQLite creating `runs.db` through it connects to a host the clone chose. The recorder is a local listener
// that a WebDAV share is served from: a connection to it is the failure. Only Windows has links to shares, so the share row
// runs there (it needs the right to make a link, and skips without it).
const windows = process.platform === "win32"
const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-share-"))
const connections: string[] = []
const recorder = net.createServer((socket) => {
  connections.push(`${socket.remoteAddress}`)
  socket.destroy()
})
let port = 0

beforeAll(async () => {
  await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve))
  port = (recorder.address() as net.AddressInfo).port
})
beforeEach(() => {
  connections.length = 0
})
afterAll(async () => {
  recorder.close()
  await fs.rm(root, { recursive: true, force: true })
})

test("a run store folder that links to a share is refused and never opened", async () => {
  if (!windows) return
  const project = path.join(root, "linked")
  await fs.mkdir(project, { recursive: true })
  const made = await fs.symlink(`\\\\127.0.0.1@${port}\\DavWWWRoot\\store`, path.join(project, ".orbit"), "dir").then(
    () => true,
    () => false,
  )
  if (!made) return
  const started = Date.now()
  await expect(openStore(project, project)).rejects.toThrow("network share")
  expect(connections).toEqual([])
  // Followed, the link takes about 40 seconds to fail.
  expect(Date.now() - started).toBeLessThan(10_000)
})

// clients-ux-52 T8 (FU-M3-375, class 13): the refusal is a typed error that names the file it refused, so each command
// can report it as one line, or as a JSON error, instead of a stack. Mutation: `Store.at` throwing a plain Error again.
test("a run store refused for a share is a typed Store.ShareError that names the file", async () => {
  if (!windows) return
  const project = path.join(root, "typed")
  await fs.mkdir(path.join(project, ".orbit"), { recursive: true })
  const file = path.join(project, ".orbit", "runs.db")
  const made = await fs.symlink(`\\\\127.0.0.1@${port}\\DavWWWRoot\\typed`, file, "file").then(
    () => true,
    () => false,
  )
  if (!made) return
  const refused = await openStore(project, project).then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(refused).toBeInstanceOf(Store.ShareError)
  expect(refused).toMatchObject({ path: file })
  expect(connections).toEqual([])
})

test("a plain run store folder is still opened (control)", async () => {
  const project = path.join(root, "plain")
  await fs.mkdir(project, { recursive: true })
  const store = await openStore(project, project)
  expect(store.runs()).toEqual([])
  store.create({ id: "run_20260101000000_0a1b2c", workflow: "plain", file: "w.yaml", directory: project, input: {} })
  store.close()
  // Opened again, the store reads back the run it was given (clients-ux-52 T8, FU-M3-377).
  const again = await openStore(project, project)
  expect(again.runs().map((run) => run.workflow)).toEqual(["plain"])
  again.close()
  expect(connections).toEqual([])
})

test("a run store folder that links to a folder on the disk is still opened (control)", async () => {
  const project = path.join(root, "local")
  const real = path.join(root, "real-store")
  await fs.mkdir(project, { recursive: true })
  await fs.mkdir(real, { recursive: true })
  const made = await fs.symlink(real, path.join(project, ".orbit"), "junction").then(
    () => true,
    () => false,
  )
  if (!made) return
  const store = await openStore(project, project)
  expect(store.runs()).toEqual([])
  store.close()
})

const share = () => `\\\\127.0.0.1@${port}\\DavWWWRoot\\x`
const linkFile = (target: string, file: string) =>
  fs.symlink(target, file, "file").then(
    () => true,
    () => false,
  )

// SQLite in WAL mode opens `runs.db-wal` and `runs.db-shm` as well, and a clone can ship either as a link to a share. The
// typed refusal names the companion file that leads to the share, not `runs.db`. Mutation: `Store.at` naming `runs.db`
// whichever file it found.
for (const suffix of ["-wal", "-shm", "-journal"])
  test(`a run store whose runs.db${suffix} links to a share is refused and never opened`, async () => {
    if (!windows) return
    const project = path.join(root, `companion${suffix}`)
    await fs.mkdir(path.join(project, ".orbit"), { recursive: true })
    const companion = path.join(project, ".orbit", `runs.db${suffix}`)
    if (!(await linkFile(share(), companion))) return
    const started = Date.now()
    const refused = openStore(project, project)
    await expect(refused).rejects.toThrow("network share")
    await expect(refused).rejects.toBeInstanceOf(Store.ShareError)
    await expect(refused).rejects.toMatchObject({ path: companion })
    expect(connections).toEqual([])
    expect(Date.now() - started).toBeLessThan(10_000)
  })

// `trustOptions` and `load` read the workflow or suite file before `requireTrust`, and `resume` takes the file name from
// the run store: each reader goes through the same check. The control reads a plain file and checks what it read
// (clients-ux-52 T8, FU-M3-377), so a reader that refused every file, or one that read nothing, fails it. Mutation: the
// control swallowing the reader's error again, as `read(plain).catch(() => undefined)` did.
const PLAIN_WORKFLOW = "name: w\nnodes:\n  - id: lint\n    type: check\n    command: echo plain\n"
const PLAIN_SUITE = JSON.stringify({ name: "s", tasks: [{ id: "t", prompt: "go", checks: ["echo plain"] }] })
const readers: ReadonlyArray<readonly [string, (file: string) => Promise<unknown>, unknown]> = [
  ["workflowCommands", (file) => workflowCommands(file), [{ id: "lint", command: "echo plain" }]],
  ["loadWorkflow", async (file) => (await loadWorkflow(file)).name, "w"],
  ["suiteCommands", (file) => suiteCommands(file), [{ id: "t", command: "echo plain" }]],
  ["loadSuite", async (file) => (await loadSuite(file)).tasks.map((task) => task.id), ["t"]],
]
for (const [name, read, expected] of readers)
  test(`${name} does not read a file that links to a share, and still reads a plain one (control)`, async () => {
    const extension = name.includes("uite") ? "json" : "yaml"
    const plain = path.join(root, `plain-${name}.${extension}`)
    await fs.writeFile(plain, extension === "json" ? PLAIN_SUITE : PLAIN_WORKFLOW)
    expect(await read(plain)).toEqual(expected)
    expect(connections).toEqual([])
    if (!windows) return
    const linked = path.join(root, `linked-${name}.${extension}`)
    if (!(await linkFile(share(), linked))) return
    const started = Date.now()
    // Typed and naming the file, so each command reports it in one line (`refuseShares` in the CLI). Mutation:
    // `requireLocal` throwing a plain Error.
    const refused = read(linked)
    await expect(refused).rejects.toThrow("network share")
    await expect(refused).rejects.toBeInstanceOf(Store.ShareError)
    await expect(refused).rejects.toMatchObject({ path: linked })
    expect(connections).toEqual([])
    expect(Date.now() - started).toBeLessThan(10_000)
  })

test("a workflow named by a share spelling is not read", async () => {
  if (!windows) return
  await expect(workflowCommands(`\\\\127.0.0.1@${port}\\DavWWWRoot\\wf.yaml`)).rejects.toThrow("network share")
  expect(connections).toEqual([])
})
