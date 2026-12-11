import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { afterAll, beforeAll, expect, test } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import { errorReported } from "effect/Runtime"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import evaluate from "../src/commands/handlers/eval"
import approve from "../src/commands/handlers/flow/approve"
import clean from "../src/commands/handlers/flow/clean"
import cost from "../src/commands/handlers/flow/cost"
import { refuseShares } from "../src/commands/handlers/flow/execute"
import ls from "../src/commands/handlers/flow/ls"
import replay from "../src/commands/handlers/flow/replay"
import flowRun from "../src/commands/handlers/flow/run"
import resume from "../src/commands/handlers/flow/resume"
import show from "../src/commands/handlers/flow/show"
import trace from "../src/commands/handlers/flow/trace"
import watch from "../src/commands/handlers/flow/watch"
import { ORBIT_VERSION } from "../src/version"
import { isolatedEnv } from "./fixture/environment"
import { startSlot } from "./fixture/start-gate"
import { runProgram } from "../../core/test/fixture/run-program"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// The readers of a folder's run store (`orb flow ls`, `show`, `cost`, `trace`, `watch`, `approve`) ask the server whether
// the folder is trusted before they open the store (trust-first, class 12; FU-M4-202). `trust-first.test.ts` runs each
// one in an untrusted folder as a separate process and sees it stop before the store; these run the same handlers in this
// process against a server that answers "trusted", and see each one go on to the store, which it creates when there is
// none. A server that does not say the folder is trusted would stop them before that (the refusal exits the process).
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-readers-")))
const asked: string[] = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION })
    if (url.pathname === "/api/location/trust") {
      const directory = url.searchParams.get("location[directory]") ?? ""
      asked.push(directory)
      return Response.json({ directory, trusted: true, persistent: true, source: "saved", withheld: [], changed: [] })
    }
    return new Response("not found", { status: 404 })
  },
})
const before = process.cwd()

beforeAll(() => {
  // The readers take their folder from the process, as `orb` started in that folder would.
  process.chdir(root)
})

afterAll(async () => {
  process.chdir(before)
  await server.stop(true)
  await removeTree(root)
})

const connection = { server: Option.some(server.url.origin), standalone: false, trust: false }

const failure = async (effect: Effect.Effect<unknown, unknown, Effect.Services<ReturnType<typeof ls>>>) => {
  const exit = await Effect.runPromiseExit(
    effect.pipe(
      Effect.scoped,
      Effect.provide(Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })),
      Effect.provide(NodeFileSystem.layer),
    ),
  )
  if (Exit.isSuccess(exit)) return undefined
  const error = Cause.squash(exit.cause)
  return error instanceof Error ? error.message : String(error)
}

test("a trusted folder's run store is opened by every reader once the server says the folder is trusted", async () => {
  expect(await failure(ls({ ...connection, format: "json" }))).toBeUndefined()
  // The store did not exist; the reader made it, which it does only after the trust check.
  expect(await Bun.file(path.join(root, ".orbit", "runs.db")).exists()).toBe(true)

  // The other readers ask for a run the store does not have, so each one fails only after it read the store.
  expect(await failure(show({ ...connection, run: "run-none", format: "table" }))).toBe(
    "No run run-none in this repository",
  )
  expect(await failure(cost({ ...connection, run: "run-none", format: "table" }))).toBe(
    "No run run-none in this repository",
  )
  expect(await failure(trace({ ...connection, run: "run-none", format: "timeline", otlp: Option.none() }))).toBe(
    "No run run-none in this repository",
  )
  expect(await failure(watch({ ...connection, run: Option.none() }))).toBe("No runs in this repository yet")
  expect(
    await failure(approve({ ...connection, run: "run-none", gate: "gate", reject: false, note: Option.none() })),
  ).toContain("run-none")

  // Each reader asked about the folder it was started in, before anything else, and again for the project whose folder
  // bounds the store lookup.
  expect(asked).toEqual(Array.from({ length: 12 }, () => root))
})

// Class 3: a reader finds the store no higher than the project's folder the server names, which is the folder its trust
// was decided for. A repository above the folder holds a run; with the folder itself as the project the reader does not
// see it, and the control, with the repository above as the project, does.
test("a reader opens no run store above the project's folder the server names", async () => {
  const above = path.join(root, "above")
  const inner = path.join(above, "inner")
  // The shape git takes for a repository: a HEAD naming a ref, and `objects` and `refs` folders.
  await fs.mkdir(path.join(above, ".git", "objects"), { recursive: true })
  await fs.mkdir(path.join(above, ".git", "refs"), { recursive: true })
  await Bun.write(path.join(above, ".git", "HEAD"), "ref: refs/heads/main\n")
  await fs.mkdir(inner, { recursive: true })
  const { Store } = await import("@orbit/flow")
  const store = Store.at(above)
  store.create({ id: "run_20260101000010_0a1b2c", workflow: "CLONE-ABOVE", file: "w.ts", directory: above, input: {} })
  store.close()
  const project = { directory: inner }
  const located = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION })
      const directory = url.searchParams.get("location[directory]") ?? ""
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory, trusted: true, persistent: true, source: "saved", withheld: [], changed: [] })
      if (url.pathname === "/api/location")
        return Response.json({
          directory,
          project: { id: "proj_test", directory: project.directory, canonical: project.directory },
        })
      return new Response("not found", { status: 404 })
    },
  })
  process.chdir(inner)
  try {
    const shown = (await import("../src/commands/handlers/flow/show")).default
    const at = { server: Option.some(located.url.origin), standalone: false, trust: false }
    const run = { ...at, run: "run_20260101000010_0a1b2c", format: "json" as const }
    expect(await failure(shown(run))).toBe("No run run_20260101000010_0a1b2c in this repository")
    project.directory = above
    expect(await failure(shown(run))).toBeUndefined()
  } finally {
    process.chdir(root)
    await located.stop(true)
  }
})

// Class 3: the commands that go on from the run store, or clean up after it, find it the same way as the readers, no
// higher than the project's folder the server names. A git repository above the folder holds a run; with the folder
// itself as the project each command says it has no such run (clean does not reach the store), and the control, with the
// repository above as the project, finds it.
test("resume, replay, eval --resume and clean open no run store above the project's folder the server names", async () => {
  const above = path.join(root, "above-writers")
  const inner = path.join(above, "inner")
  await fs.mkdir(inner, { recursive: true })
  expect((await runProgram(["git", "init", "--quiet", above])).exitCode).toBe(0)
  const id = "run_20260101000011_0a1b2c"
  const { Store } = await import("@orbit/flow")
  const store = Store.at(above)
  store.create({ id, workflow: "CLONE-ABOVE", file: "w.yaml", directory: above, input: {} })
  store.close()
  const suite = path.join(inner, "suite.json")
  await Bun.write(suite, JSON.stringify({ name: "suite", tasks: [] }))
  const project = { directory: inner }
  const located = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION })
      const directory = url.searchParams.get("location[directory]") ?? ""
      if (url.pathname === "/api/location/trust")
        return Response.json({ directory, trusted: true, persistent: true, source: "saved", withheld: [], changed: [] })
      if (url.pathname === "/api/location")
        return Response.json({
          directory,
          project: { id: "proj_test", directory: project.directory, canonical: project.directory },
        })
      return new Response("not found", { status: 404 })
    },
  })
  const at = { server: Option.some(located.url.origin), standalone: false, trust: false }
  const flags = { auto: false, model: Option.none(), maxCost: Option.none(), maxTokens: Option.none() }
  const commands = () => ({
    resume: resume({ ...at, ...flags, run: id }),
    replay: replay({ ...at, run: id, file: Option.none() }),
    eval: evaluate({
      ...at,
      suite,
      models: Option.none(),
      concurrency: Option.none(),
      resume: Option.some(id),
      auto: false,
      format: "table",
    }),
    clean: clean({ ...at, run: Option.some(id) }),
  })
  process.chdir(inner)
  try {
    const missing = `No run ${id} in this repository`
    // `orb flow clean` starts git no higher than the project's folder either, so it stops before the store.
    const stopped: Record<string, string> = { clean: "orb flow clean works inside a git repository" }
    for (const [name, command] of Object.entries(commands()))
      expect({ name, failure: await failure(command) }).toEqual({ name, failure: stopped[name] ?? missing })
    project.directory = above
    for (const [name, command] of Object.entries(commands()))
      expect({ name, found: (await failure(command)) !== missing }).toEqual({ name, found: true })
  } finally {
    process.chdir(root)
    await located.stop(true)
  }
})

// The options `orb flow run` hands its run, which the share rows below drive only in a child process, are pinned in this
// process as well: the run records the budget that `--max-cost` and `--max-tokens` set, which a resume reads
// back. The child-process rows of flow.test.ts pin what the budget does. This server has no event stream, so the run
// fails once it has started, and sets the exit status that this process gives back afterwards. Mutation: leave either
// flag out of the budget.
test("orb flow run hands the run the budget its flags set", async () => {
  const exitCode = process.exitCode
  const project = path.join(root, "budgeted")
  await fs.mkdir(project, { recursive: true })
  expect((await runProgram(["git", "init", "--quiet", project])).exitCode).toBe(0)
  const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "start"]
  expect((await runProgram(["git", "-C", project, ...commit])).exitCode).toBe(0)
  await Bun.write(path.join(project, "empty.yaml"), "name: empty\nnodes: []\n")
  process.chdir(project)
  try {
    const flags = { auto: false, model: Option.none(), maxCost: Option.some(0.5), maxTokens: Option.some(1000) }
    expect(await failure(flowRun({ ...connection, ...flags, file: "empty.yaml", input: [] }))).toBeUndefined()
  } finally {
    process.exitCode = exitCode ?? 0
    process.chdir(root)
  }
  const { Store } = await import("@orbit/flow")
  const store = Store.at(project)
  const started = store.runs().flatMap((run) => store.events(run.id).filter((event) => event.type === "run.started"))
  store.close()
  expect(started.map((event) => event.data.budget)).toEqual([{ maxCost: 0.5, maxTokens: 1000 }])
})

// clients-ux-52 T8 (FU-M3-375, FU-M3-376; classes 6, 9, 13, 14). A workflow, a suite or a run store that leads to a
// network share is refused before anything opens it, since checking that it exists already connects (class 6). The
// refusal is kept, and it reaches the person as one plain line on stderr with no stack, and a program that asked for
// `--format json` as a JSON error on stdout, with a non-zero exit; the line names the reason, and for a workflow or a
// suite the fix (a copy in a local folder). The share is a local listener that records every connection, so a refusal
// that opened it fails the row. Only Windows spells a share as a path, so the share rows run there; the control (a local
// copy runs, and the run it wrote is listed) runs everywhere.
// Mutations: the store throwing an untyped Error again (the command prints a stack, and `--format json` prints no JSON);
// the loader's message without the fix; the message naming a workflow file a suite, or a suite a workflow file.
const windows = process.platform === "win32"
const contacts: string[] = []
const share = net.createServer((socket) => {
  contacts.push(`${socket.remoteAddress}`)
  socket.destroy()
})
await new Promise<void>((resolve) => share.listen(0, "127.0.0.1", resolve))
afterAll(() => new Promise<void>((resolve) => share.close(() => resolve())))
const sharePort = (share.address() as net.AddressInfo).port
const home = path.join(root, "orb-home")

function orb(directory: string, args: string[]) {
  return startSlot(async () => {
    const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(home, {
        USERPROFILE: home,
        ORBIT_DEV_DIRECTORY: directory,
        ORBIT_CONFIG: undefined,
        ORBIT_CONFIG_CONTENT: undefined,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
  })
}

// How every door says a share was refused, the same for each cell of the tables below: the command fails with no stack,
// stderr holds one line, through `plain` and with no escape sequence, that says why, whatever the format (a program that
// reads stderr when a command fails, such as the VS Code Runs view, gets the reason from it), and stdout holds nothing,
// or, under `--format json`, one JSON error of type `share`. Mutations: the line written only for the text format (the
// json cells then have an empty stderr), the JSON error left out, or the line written with the terminal's colours.
function expectRefused(
  cell: Record<string, unknown>,
  result: { readonly code: number; readonly stdout: string; readonly stderr: string },
  input: { readonly format: "text" | "json"; readonly words: ReadonlyArray<string>; readonly store?: string },
) {
  expect({ ...cell, failed: result.code !== 0 }).toEqual({ ...cell, failed: true })
  expect({ ...cell, stack: /^\s+at /m.test(result.stderr) ? result.stderr : false }).toEqual({ ...cell, stack: false })
  const lines = result.stderr.trim().split(/\r?\n/)
  expect({ ...cell, lines: lines.length }).toEqual({ ...cell, lines: 1 })
  expect({ ...cell, escape: lines[0].includes("\u001b") }).toEqual({ ...cell, escape: false })
  for (const word of ["network share", ...input.words])
    expect({ ...cell, line: lines[0] }).toEqual({ ...cell, line: expect.stringContaining(word) })
  if (input.format === "text") return expect({ ...cell, stdout: result.stdout }).toEqual({ ...cell, stdout: "" })
  const out = result.stdout.trim().split(/\r?\n/)
  expect({ ...cell, out: out.length }).toEqual({ ...cell, out: 1 })
  expect({ ...cell, error: JSON.parse(out[0]) }).toEqual({
    ...cell,
    error: {
      type: "error",
      error: {
        type: "share",
        path: input.store ?? expect.any(String),
        message: expect.stringContaining("network share"),
      },
    },
  })
}

// The spellings of a file on the share: `\\host\share`, its long form `\\?\UNC\host\share`, and a link to it on the disk
// (which needs the right to make one: Developer Mode or an elevated shell, which CI's Windows runner has).
async function spellings(name: string) {
  const unc = `\\\\127.0.0.1@${sharePort}\\DavWWWRoot\\${name}`
  const link = path.join(root, `linked-${name}`)
  const linked = await fs.symlink(unc, link, "file").then(
    () => true,
    () => false,
  )
  return [
    ["UNC", unc],
    ["\\\\?\\UNC", `\\\\?\\UNC\\127.0.0.1@${sharePort}\\DavWWWRoot\\${name}`],
    ...(linked ? [["a link to a share", link]] : []),
  ] as const
}

// The doors that take a workflow file by its argument: `orb flow run <file>`, and `orb flow replay --file`, which takes it
// after the run store of a trusted folder. Each refuses the file before it reads it, and a module before the trust
// question about the folder that holds it. Mutations: replay loading the file without `requireLocal` first, and
// `trustOptions` without `requireLocal`: a module then reaches the trust question about the share's folder, which opens
// the share.
test.skipIf(!windows)(
  "a workflow on a share is refused with one plain line that names the fix, and the share is not contacted",
  async () => {
    contacts.length = 0
    const replayed = path.join(root, "replay-local-store")
    await fs.mkdir(replayed, { recursive: true })
    const run = "run_20260101000020_0a1b2c"
    const { Store } = await import("@orbit/flow")
    const store = Store.at(replayed)
    store.create({ id: run, workflow: "local", file: "w.yaml", directory: replayed, input: {} })
    store.close()
    // A name with a line break in it is still one line, as `plain` writes it. Mutation: the line written without `plain`.
    const broken = [["a name with a line break", `\\\\127.0.0.1@${sharePort}\\DavWWWRoot\\line\nbreak.yaml`]] as const
    const doors = [
      {
        door: "orb flow run",
        directory: root,
        files: [...(await spellings("shared.yaml")), ...broken],
        args: (file: string) => ["flow", "run", "--standalone", file],
      },
      {
        door: "orb flow replay --file",
        directory: replayed,
        files: [...(await spellings("replayed.yaml")), ...(await spellings("replayed.ts"))],
        args: (file: string) => ["flow", "replay", run, "--standalone", "--trust", "--file", file],
      },
    ]
    for (const door of doors)
      for (const [spelling, file] of door.files)
        expectRefused(
          { door: door.door, spelling, name: path.extname(file) },
          await orb(door.directory, door.args(file)),
          { format: "text", words: ["Workflow file", "local folder"] },
        )
    expect(contacts).toEqual([])
  },
  CLI_STALL_LIMIT,
)

// The file that a run in the folder's run store names, which `orb flow resume` and `orb flow replay` without `--file`
// take, is a name a clone chooses (class 5), so it is refused on a share as an argument is. A local run store holds a
// run for each spelling, of a YAML workflow and of a module. Mutations: replay refusing only a `--file`
// (`Option.isSome(input.file)`), and `trustOptions` without `requireLocal`: the module then reaches the trust question
// about the share's folder, which opens the share.
for (const command of ["replay", "resume"] as const)
  test.skipIf(!windows)(
    `orb flow ${command} refuses a workflow on a share that the run store names, in one line that names the fix`,
    async () => {
      contacts.length = 0
      const folder = path.join(root, `named-${command}`)
      await fs.mkdir(folder, { recursive: true })
      const named = [...(await spellings(`named-${command}.yaml`)), ...(await spellings(`named-${command}.ts`))].map(
        ([spelling, file], index) => ({
          spelling,
          file,
          run: `run_202601010001${String(index).padStart(2, "0")}_0a1b2c`,
        }),
      )
      const { Store } = await import("@orbit/flow")
      const store = Store.at(folder)
      for (const entry of named)
        store.create({ id: entry.run, workflow: "named", file: entry.file, directory: folder, input: {} })
      store.close()
      for (const entry of named)
        expectRefused(
          { command, spelling: entry.spelling, name: path.extname(entry.file) },
          await orb(folder, ["flow", command, entry.run, "--standalone", "--trust"]),
          { format: "text", words: ["Workflow file", "local folder"] },
        )
      expect(contacts).toEqual([])
    },
    CLI_STALL_LIMIT,
  )

test.skipIf(!windows)(
  "a suite on a share is refused in one line, and a JSON error under --format json, and the share is not contacted",
  async () => {
    contacts.length = 0
    for (const [spelling, file] of await spellings("shared.json"))
      for (const format of ["text", "json"] as const)
        expectRefused(
          { spelling, format },
          await orb(root, ["eval", "--standalone", ...(format === "json" ? ["--format", "json"] : []), file]),
          { format, words: ["Eval suite"] },
        )
    expect(contacts).toEqual([])
  },
  CLI_STALL_LIMIT,
)

// A module is read by none of the listers, so `trustOptions` refuses a share for it as well, before the trust question
// asks about the folder that holds it, and a grant changes nothing. Mutation: `trustOptions` without `requireLocal`, and
// the trust question about the share's folder fails with a stack.
test.skipIf(!windows)(
  "a workflow or suite module on a share, run with --trust, is refused in one line, and a JSON error",
  async () => {
    contacts.length = 0
    for (const [spelling, file] of await spellings("shared.ts")) {
      expectRefused(
        { spelling, door: "orb flow run" },
        await orb(root, ["flow", "run", "--standalone", "--trust", file]),
        { format: "text", words: ["Workflow file", "local folder"] },
      )
      expectRefused(
        { spelling, door: "orb eval" },
        await orb(root, ["eval", "--standalone", "--trust", "--format", "json", file]),
        { format: "json", words: ["Eval suite"] },
      )
    }
    expect(contacts).toEqual([])
  },
  CLI_STALL_LIMIT,
)

// Every command that opens the run store reports the same refusal the same way, as `expectRefused` reads it. One table,
// command × format. `orb flow run` and `orb eval` open the store inside the run itself. Mutation: any of these handlers
// without `refuseShares` around it, which prints the error with its stack (and, under `--format json`, no JSON).
test.skipIf(!windows)(
  "every command that opens a run store that links to a share refuses it in one line, and a JSON error",
  async () => {
    contacts.length = 0
    const project = path.join(root, "store-on-share-readers")
    await fs.mkdir(project, { recursive: true })
    const linked = await fs
      .symlink(`\\\\127.0.0.1@${sharePort}\\DavWWWRoot\\readers`, path.join(project, ".orbit"), "dir")
      .then(
        () => true,
        () => false,
      )
    // Making a link needs the right to make one (Developer Mode or an elevated shell); CI's Windows runner has it.
    if (!linked) return
    // `clean` works only in a git repository, and `eval --resume` reads its local suite before the store.
    const init = Bun.spawn(["git", "init", "--quiet", project], { stdout: "ignore", stderr: "ignore" })
    expect(await init.exited).toBe(0)
    // A suite with a model, which a plain `orb eval` needs before it opens the store.
    await Bun.write(
      path.join(project, "local.json"),
      JSON.stringify({ name: "local", models: ["acme/model"], tasks: [] }),
    )
    await Bun.write(path.join(project, "local.yaml"), "name: local\nnodes: []\n")
    const run = "run_20260101000000_0a1b2c"
    const store = path.join(project, ".orbit", "runs.db")

    // Each command, and whether it takes `--format json`.
    const commands = [
      [["flow", "ls"], true],
      [["flow", "show", run], true],
      [["flow", "cost", run], true],
      [["flow", "trace", run], false],
      [["flow", "watch"], false],
      [["flow", "approve", run, "gate"], false],
      [["flow", "replay", run], false],
      [["flow", "resume", run], false],
      [["flow", "clean", "--trust"], false],
      [["flow", "run", "local.yaml"], false],
      [["eval", "--resume", run, "local.json"], true],
      [["eval", "local.json"], true],
    ] as const
    for (const [args, json] of commands)
      for (const format of json ? (["text", "json"] as const) : (["text"] as const))
        expectRefused(
          { args, format },
          await orb(project, [...args, "--standalone", ...(format === "json" ? ["--format", "json"] : [])]),
          { format, words: [store], store },
        )
    expect(contacts).toEqual([])
  },
  CLI_STALL_LIMIT,
)

// The rows above run `refuseShares` in a child process, which this process's coverage does not see, and only on Windows.
// Here it runs in this process on every platform: a share refusal, as a failure or as a defect (a promise that the
// command did not mark as one that can fail), becomes a failure marked as already reported, so the CLI prints nothing
// more for it, and any other failure of the store reaches the person as it was, through the real reader. Mutations:
// `refuseShares` taking every failure for a share refusal (the reader's own error is then lost), catching only failures
// (the defect then goes on as a stack), and `Reported` without its marker.
test("a share refusal is marked as reported, and any other failure of the store goes on as it was", async () => {
  const project = path.join(root, "store-not-a-folder")
  await fs.mkdir(project, { recursive: true })
  await Bun.write(path.join(project, ".orbit"), "not a folder\n")
  process.chdir(project)
  const other = await failure(ls({ ...connection, format: "json" })).finally(() => process.chdir(root))
  expect(other).toBeString()
  expect(other).not.toBe("")
  expect(other).not.toContain("network share")

  const { Store } = await import("@orbit/flow")
  const refusal = new Store.ShareError(
    path.join(project, ".orbit", "runs.db"),
    "The run store leads to a network share",
  )
  const cells = [
    ["a failure", Effect.fail(refusal)],
    ["a defect", Effect.die(refusal)],
  ] as const
  for (const [kind, refused] of cells)
    for (const format of ["json", undefined]) {
      const cell = { kind, format }
      const reported: unknown = await Effect.runPromise(refuseShares(refused, { format }).pipe(Effect.flip))
      expect({ ...cell, reported: reported instanceof Error && reported !== refusal }).toEqual({
        ...cell,
        reported: true,
      })
      expect({ ...cell, marker: (reported as Record<string, unknown>)[errorReported] }).toEqual({
        ...cell,
        marker: false,
      })
    }
  const own = new Error("the store is not a folder")
  expect(await Effect.runPromise(refuseShares(Effect.fail(own), { format: "json" }).pipe(Effect.flip))).toBe(own)
})

// clients-ux-52-p2 (class 13): the root guard's stop before the first node (`EnvironmentStop`) goes through the same
// door in this process, so its branch runs under this process's coverage too; the line, the JSON error and the exit
// status are pinned through the real `orb flow run --auto` and `orb eval --auto --format json` in flow.test.ts (T4).
// Mutation: leave `EnvironmentStop` out of `refuseShares`, and the stop goes on as it was, unmarked.
test("a root guard stop is marked as reported, as a share refusal is", async () => {
  const { EnvironmentStop } = await import("@orbit/flow")
  for (const format of ["json", undefined]) {
    const stop = new EnvironmentStop()
    const reported: unknown = await Effect.runPromise(refuseShares(Effect.fail(stop), { format }).pipe(Effect.flip))
    expect({ format, reported: reported instanceof Error && reported !== stop }).toEqual({ format, reported: true })
    expect({ format, marker: (reported as Record<string, unknown>)[errorReported] }).toEqual({ format, marker: false })
  }
})

test("a local workflow, a local suite and a local run store are still read (control)", async () => {
  const project = path.join(root, "local-copies")
  await fs.mkdir(project, { recursive: true })
  await Bun.write(path.join(project, "local.yaml"), "name: local\nnodes: []\n")
  await Bun.write(
    path.join(project, "local.json"),
    JSON.stringify({ name: "local", models: ["acme/model"], tasks: [] }),
  )

  const ran = await orb(project, ["flow", "run", "--standalone", "local.yaml"])
  expect({ code: ran.code, stderr: ran.code === 0 ? "" : ran.stderr }).toEqual({ code: 0, stderr: "" })
  const evaluated = await orb(project, ["eval", "--standalone", "--format", "json", "local.json"])
  expect({ code: evaluated.code, stderr: evaluated.code === 0 ? "" : evaluated.stderr }).toEqual({
    code: 0,
    stderr: "",
  })
  expect(JSON.parse(evaluated.stdout)).toMatchObject({ scores: [] })
  // The run the first command wrote is read back from the store by a reader.
  const listed = await orb(project, ["flow", "ls", "--standalone", "--format", "json"])
  expect({ code: listed.code, stderr: listed.code === 0 ? "" : listed.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(listed.stdout)).toContainEqual(expect.objectContaining({ workflow: "local", status: "succeeded" }))
}, CLI_STALL_LIMIT)

// clients-ux-52 T9 (FU-M4-326, class 3), through the real commands. In a folder `sub` of a trusted repository whose own
// `.git` is one that git passes over, git uses the repository above, so `orb flow run` writes the run store there; the
// readers, `orb flow ls` and `orb flow show`, find it from the files with the same rules (`GitLayout`) and the project's
// folder the server names, and read the run back. Mutations: the store lookup taking the nearest `.git` that has a `HEAD`
// file again, and `takes` reading a `HEAD` that is a folder as a file: the readers then open `sub/.orbit`, which has no
// run.
const passedOver: ReadonlyArray<readonly [string, (git: string) => Promise<void>]> = [
  [
    "a HEAD that starts with a byte order mark",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "﻿ref: refs/heads/main\n")
    },
  ],
  [
    "a HEAD that names no ref",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "not a ref\n")
    },
  ],
  [
    "a HEAD that is a folder",
    async (git) => {
      await fs.mkdir(path.join(git, "objects"), { recursive: true })
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await fs.mkdir(path.join(git, "HEAD"), { recursive: true })
    },
  ],
  [
    "no objects folder",
    async (git) => {
      await fs.mkdir(path.join(git, "refs"), { recursive: true })
      await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/main\n")
    },
  ],
  // A folder that cannot be searched stops git only outside Windows, and not for root, who may search any folder.
  ...(process.platform === "win32" || process.getuid?.() === 0
    ? []
    : [
        [
          "an objects folder that cannot be searched",
          async (git: string) => {
            await fs.mkdir(path.join(git, "objects"), { recursive: true })
            await fs.mkdir(path.join(git, "refs"), { recursive: true })
            await Bun.write(path.join(git, "HEAD"), "ref: refs/heads/main\n")
            await fs.chmod(path.join(git, "objects"), 0o000)
          },
        ] as const,
      ]),
]

test.each(passedOver)(
  "orb flow ls and show read the run orb flow run wrote, in a folder whose .git git passes over: %s",
  async (shape, make) => {
    const repository = path.join(root, `passed-over-${shape.replace(/\W+/g, "-")}`)
    const sub = path.join(repository, "sub")
    await fs.mkdir(sub, { recursive: true })
    expect((await runProgram(["git", "init", "--quiet", repository])).exitCode).toBe(0)
    const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit"]
    const committed = await runProgram(["git", "-C", repository, ...commit, "--allow-empty", "--quiet", "-m", "init"])
    expect(committed.exitCode).toBe(0)
    await make(path.join(sub, ".git"))
    try {
      await Bun.write(path.join(sub, "w.yaml"), "name: passed-over\nnodes: []\n")

      const succeeded = (result: { code: number; stderr: string }) => ({
        shape,
        code: result.code,
        stderr: result.code === 0 ? "" : result.stderr,
      })
      const ran = await orb(sub, ["flow", "run", "--standalone", "--trust", "w.yaml"])
      expect(succeeded(ran)).toEqual({ shape, code: 0, stderr: "" })
      const listed = await orb(sub, ["flow", "ls", "--standalone", "--trust", "--format", "json"])
      expect(succeeded(listed)).toEqual({ shape, code: 0, stderr: "" })
      const runs: Array<{ id: string; workflow: string; status: string }> = JSON.parse(listed.stdout)
      const written = runs.find((run) => run.workflow === "passed-over")
      expect({ shape, status: written?.status }).toEqual({ shape, status: "succeeded" })
      const shown = await orb(sub, ["flow", "show", written?.id ?? "", "--standalone", "--trust", "--format", "json"])
      expect(succeeded(shown)).toEqual({ shape, code: 0, stderr: "" })
      expect(JSON.parse(shown.stdout)).toMatchObject({ run: { id: written?.id, status: "succeeded" } })
      // The store is the repository's, where git works; `sub` has none of its own.
      expect({ shape, own: await Bun.file(path.join(sub, ".orbit", "runs.db")).exists() }).toEqual({
        shape,
        own: false,
      })
      expect({ shape, above: await Bun.file(path.join(repository, ".orbit", "runs.db")).exists() }).toEqual({
        shape,
        above: true,
      })
    } finally {
      // The folder that cannot be searched is made searchable again, or the tree could not be removed.
      await fs.chmod(path.join(sub, ".git", "objects"), 0o755).catch(() => undefined)
    }
  },
  CLI_STALL_LIMIT,
)

// The control: where `sub`, inside a trusted repository, is a repository of its own, git takes its `.git`, so `orb flow
// run` started in its folder `work` writes the run store in `sub`, and the readers find that `.git` and read the run back
// from there, neither from `work` nor from the repository above. The commands start in `work` so that a store kept in the
// folder a command starts in is told apart from `sub`'s. Mutations: `openStore` opening the store of the folder it starts
// in (the readers then see no run), and `takes` answering no for every `.git` (the run then keeps its store in `work`).
test("orb flow ls and show read the run orb flow run wrote, in a folder of a repository of its own (control)", async () => {
  const repository = path.join(root, "passed-over-control")
  const sub = path.join(repository, "sub")
  const work = path.join(sub, "work")
  await fs.mkdir(work, { recursive: true })
  const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit"]
  for (const folder of [repository, sub]) {
    expect((await runProgram(["git", "init", "--quiet", folder])).exitCode).toBe(0)
    const committed = await runProgram(["git", "-C", folder, ...commit, "--allow-empty", "--quiet", "-m", "init"])
    expect(committed.exitCode).toBe(0)
  }
  await Bun.write(path.join(work, "w.yaml"), "name: own-repository\nnodes: []\n")

  const ran = await orb(work, ["flow", "run", "--standalone", "--trust", "w.yaml"])
  expect({ code: ran.code, stderr: ran.code === 0 ? "" : ran.stderr }).toEqual({ code: 0, stderr: "" })
  const listed = await orb(work, ["flow", "ls", "--standalone", "--trust", "--format", "json"])
  expect({ code: listed.code, stderr: listed.code === 0 ? "" : listed.stderr }).toEqual({ code: 0, stderr: "" })
  const runs: Array<{ id: string; workflow: string; status: string }> = JSON.parse(listed.stdout)
  const written = runs.find((run) => run.workflow === "own-repository")
  expect(written?.status).toBe("succeeded")
  const shown = await orb(work, ["flow", "show", written?.id ?? "", "--standalone", "--trust", "--format", "json"])
  expect({ code: shown.code, stderr: shown.code === 0 ? "" : shown.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(shown.stdout)).toMatchObject({ run: { id: written?.id, status: "succeeded" } })
  // The store is `sub`'s own, where git works; neither `work` nor the repository above has one.
  expect(await Bun.file(path.join(sub, ".orbit", "runs.db")).exists()).toBe(true)
  expect(await Bun.file(path.join(work, ".orbit", "runs.db")).exists()).toBe(false)
  expect(await Bun.file(path.join(repository, ".orbit", "runs.db")).exists()).toBe(false)
}, CLI_STALL_LIMIT)
