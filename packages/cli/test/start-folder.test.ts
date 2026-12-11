// clients-ux-3 C1 and C1b (FU-M2-072, class 3): every CLI door works in the folder its process was started in, read once
// from process.cwd(), and never in the folder that PWD names. A shell keeps PWD as it was typed, a parent process can
// pass any PWD it likes, and the reference takes the process folder (spec D1).
//
// Each row starts the real `orb` in folder A with PWD naming folder B. Both folders are trusted (isolatedEnv sets
// ORBIT_TRUST_PROJECT) and each has a project config that points the provider at a scripted model of its own, so the
// model that is asked says whose config the session was resolved with: A's model must be asked, and B's never. A door
// that sends nothing reports its folder instead (`orb trust`) or stores it (`orb session import`). The control row of each
// door starts it with no PWD at all, which is how the door already behaves, and proves that the row's observable works.
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { scriptedModel } from "./fixture/scripted-model"
import { ended, entry, sourceEnv, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-start-folder-")))
const atA = scriptedModel(["ok"])
const atB = scriptedModel(["ok"])
// Where the user's own config points the provider: no row should reach it.
const user = scriptedModel(["ok"])
const A = path.join(home, "work", "start-a")
const B = path.join(home, "work", "pwd-b")
// The dev folder of C1b. It has no node_modules, as a person's project need not, and a bunfig.toml whose preload writes a
// marker, as a cloned repository's can.
const D = path.join(home, "work", "dev-d")
const marker = path.join(home, "dev-d-preload-ran")
const model = atA.model

beforeAll(async () => {
  await Bun.write(
    path.join(home, "config", "orbit.json"),
    JSON.stringify({ model, providers: { ollama: { settings: { baseURL: await baseURL(user) } } } }),
  )
  for (const [folder, server, note] of [
    [A, atA, "NOTE-FROM-A"],
    [B, atB, "NOTE-FROM-B"],
  ] as const) {
    await fs.mkdir(folder, { recursive: true })
    await Bun.write(
      path.join(folder, "orbit.json"),
      JSON.stringify({ providers: { ollama: { settings: { baseURL: await baseURL(server) } } } }),
    )
    await Bun.write(path.join(folder, "note.txt"), `${note}\n`)
    // The same workflow and suite in both folders, so a door that reads them from B runs B's copy, and asks B's model.
    await Bun.write(
      path.join(folder, "one.ts"),
      `export default { name: "one", run: (ctx) => ctx.agent("a", { prompt: "say ok" }) }\n`,
    )
    await Bun.write(
      path.join(folder, "suite.ts"),
      `export default { name: "one", models: ["${model}"], tasks: [{ id: "task", prompt: "say ok", checks: [] }] }\n`,
    )
    await startable(folder)
  }
  await fs.mkdir(D, { recursive: true })
  await Bun.write(path.join(D, "bunfig.toml"), `preload = ["./mark.ts"]\n`)
  await Bun.write(
    path.join(D, "mark.ts"),
    `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "ran")\n`,
  )
  await Bun.write(
    path.join(home, "v1.ts"),
    [
      `import { runV1Bridge } from ${JSON.stringify(path.join(import.meta.dir, "..", "src", "run", "v1.ts"))}`,
      `await runV1Bridge({ message: ["say ok"], format: "default", file: [], model: ${JSON.stringify(model)},`,
      `  standaloneCommand: [process.execPath, "run", ${JSON.stringify(entry)}, "serve"] })`,
      "",
    ].join("\n"),
  )
})

afterAll(async () => {
  await Promise.all([atA.stop(), atB.stop(), user.stop()])
  await removeTree(home)
})

// The base URL the scripted model's own `configure` writes, read back from the file it writes.
async function baseURL(server: ReturnType<typeof scriptedModel>) {
  const scratch = await fs.mkdtemp(path.join(home, "url-"))
  await server.configure(scratch)
  const written = await Bun.file(path.join(scratch, "config", "orbit.json")).json()
  await removeTree(scratch)
  return written.providers.ollama.settings.baseURL as string
}

const variants = [
  ["PWD names another folder", { PWD: B }],
  ["control: no PWD", { PWD: undefined }],
] as const

type Observed = { code: number | null; stdout: string; stderr: string }

// A door that asks a model: A's model is asked, B's and the user's never.
async function asksA(run: () => Promise<Observed>) {
  const before = { a: atA.requests.length, b: atB.requests.length, user: user.requests.length }
  const result = await run()
  expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
  expect({
    a: atA.requests.length > before.a,
    b: atB.requests.length - before.b,
    user: user.requests.length - before.user,
  }).toEqual({ a: true, b: 0, user: 0 })
  return atA.requests.slice(before.a)
}

const run = (args: string[], env: Record<string, string | undefined>, label = `orb ${args.join(" ")}`) =>
  startSlot(() => ended(spawnIn(A, home, args, { env }), label, CLI_STALL_LIMIT - 10_000))

// A door that needs a terminal (the interface and Mini): it runs in a pseudo-terminal until a model is asked, then it is
// stopped. Whichever model is asked first says which folder's config its session was resolved with.
async function asksAFromTerminal(args: string[], env: Record<string, string | undefined>) {
  const before = { a: atA.requests.length, b: atB.requests.length, user: user.requests.length }
  const asked = () =>
    atA.requests.length > before.a || atB.requests.length > before.b || user.requests.length > before.user
  await startSlot(async () => {
    const screen: string[] = []
    const child = Bun.spawn([process.execPath, "run", entry, ...args], {
      cwd: A,
      env: sourceEnv(home, env),
      terminal: { cols: 120, rows: 40, data: (_terminal, data) => void screen.push(Buffer.from(data).toString()) },
    })
    const deadline = Date.now() + CLI_STALL_LIMIT - 10_000
    while (!asked() && child.exitCode === null && Date.now() < deadline) await Bun.sleep(100)
    child.kill("SIGKILL")
    await child.exited
    child.terminal?.close()
    if (!asked()) throw new Error(`orb ${args.join(" ")} asked no model. Screen:\n${screen.join("").slice(-4000)}`)
  })
  expect({
    a: atA.requests.length > before.a,
    b: atB.requests.length - before.b,
    user: user.requests.length - before.user,
  }).toEqual({ a: true, b: 0, user: 0 })
}

const doors: ReadonlyArray<readonly [string, (env: Record<string, string | undefined>) => Promise<void>]> = [
  ["orb -p", async (env) => void (await asksA(() => run(["-p", "--standalone", "--model", model, "say ok"], env)))],
  ["orb run", async (env) => void (await asksA(() => run(["run", "--standalone", "--model", model, "say ok"], env)))],
  [
    "orb flow run",
    async (env) => void (await asksA(() => run(["flow", "run", "--standalone", "--model", model, "one.ts"], env))),
  ],
  [
    "orb eval",
    async (env) => void (await asksA(() => run(["eval", "--standalone", "--models", model, "suite.ts"], env))),
  ],
  ["orb doctor", async (env) => void (await asksA(() => run(["doctor", "--standalone", "--model", model], env)))],
  [
    "orb loop",
    async (env) =>
      void (await asksA(() => run(["loop", "10s", "say ok", "--times", "1", "--standalone", "--model", model], env))),
  ],
  [
    "orb trust",
    async (env) => {
      const result = await run(["trust", "--standalone"], env)
      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
      expect(result.stdout).toContain(A)
      expect(result.stdout).not.toContain(B)
    },
  ],
  [
    "orb session import",
    async (env) => {
      // The ID has the shape of a generated one; each variant imports its own.
      const id = env.PWD === undefined ? "ses_0123456789abStartFolderCtl" : "ses_0123456789abStartFolderRow"
      await Bun.write(
        path.join(A, `${id}.json`),
        JSON.stringify({
          info: {
            id,
            projectID: "global",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1, updated: 2 },
            title: "Imported",
            location: { directory: A },
          },
          messages: [{ id: `msg_${id.slice(4)}`, type: "user", text: "First", time: { created: 1 } }],
        }),
      )
      const result = await run(["session", "import", `${id}.json`, "--standalone"], env)
      expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
      // The private server has stopped, so the database it shares with the other rows can be read.
      const database = new Database(path.join(home, "orbit.db"), { readonly: true })
      const row = database
        .query<{ directory: string }, [string]>("SELECT directory FROM session_v2 WHERE id = ?")
        .get(id)
      database.close()
      expect(path.basename(row?.directory ?? "")).toBe("start-a")
    },
  ],
  ["Mini", (env) => asksAFromTerminal(["mini", "--standalone", "--model", model, "--prompt", "say ok"], env)],
  [
    "the V1 bridge",
    async (env) =>
      void (await asksA(() =>
        startSlot(() =>
          ended(
            Bun.spawn([process.execPath, "run", path.join(home, "v1.ts")], {
              cwd: A,
              env: sourceEnv(home, env),
              stdin: "ignore",
              stdout: "pipe",
              stderr: "pipe",
            }),
            "the V1 bridge",
            CLI_STALL_LIMIT - 10_000,
          ),
        ),
      )),
  ],
  // The interface already reads process.cwd(); this row pins it.
  ["the interface", (env) => asksAFromTerminal(["--standalone", "--model", model, "--prompt", "say ok"], env)],
  [
    "orb -p -f with a relative name",
    async (env) => {
      const asked = await asksA(() => run(["-p", "--standalone", "--model", model, "-f", "note.txt", "read it"], env))
      const sent = JSON.stringify(asked.map((request) => request.body))
      expect(sent).toContain("NOTE-FROM-A")
      expect(sent).not.toContain("NOTE-FROM-B")
    },
  ],
]

describe("every door runs in the folder it was started in, not $PWD", () => {
  test.each(doors.flatMap(([door, check]) => variants.map(([variant, env]) => [door, variant, check, env] as const)))(
    "%s, %s",
    async (_door, _variant, check, env) => {
      await check(env)
    },
    CLI_STALL_LIMIT,
  )
})

// C1b. The dev scripts run the source from packages/cli, whose bunfig.toml the source needs, and pass the folder Bun
// runs them from as ORBIT_DEV_DIRECTORY. A source run moves there before anything else; a compiled binary has the
// build's constants defined, and ignores the variable. `orb trust` with no folder reports the folder it works in.
describe("the dev folder variable is honoured only in a source run", () => {
  test("a source run started in packages/cli with ORBIT_DEV_DIRECTORY works in that folder", async () => {
    const result = await startSlot(() =>
      ended(
        spawnIn(path.join(import.meta.dir, ".."), home, ["trust", "--standalone"], {
          // What a shell would pass: PWD is the folder the dev script itself runs from.
          env: { ORBIT_DEV_DIRECTORY: D, PWD: path.join(import.meta.dir, "..") },
        }),
        "orb trust (source run)",
        CLI_STALL_LIMIT - 10_000,
      ),
    )
    expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
    expect(result.stdout).toContain(D)
    // The private server it starts works in D too, yet takes neither D's bunfig.toml nor a package D lacks: the source's
    // own preload is named by its path, and the folder's preload never runs.
    expect(await Bun.file(marker).exists()).toBe(false)
  }, CLI_STALL_LIMIT)

  // The root `dev` script, as a person runs it from PowerShell or cmd, where no `sh` is on PATH: Bun's own script shell
  // sets the variable, and the source works in the folder the script was run from (Bun runs a script from the folder of
  // its package.json). PATH holds only Bun's folder, so a script that needs any other program fails here. `orb trust`
  // names a folder that is not there by the path it resolved it to, which says where the source worked. The script sets
  // the variable itself, so a value the person already set (D here) does not move the run: docs/upgrading.md sends a
  // run in another folder to the direct source run instead.
  test("the root dev script needs only Bun and runs the source in the repository root, whatever ORBIT_DEV_DIRECTORY says", async () => {
    const root = path.resolve(import.meta.dir, "..", "..", "..")
    const env = Object.fromEntries(
      Object.entries(sourceEnv(home, { PWD: undefined, ORBIT_DEV_DIRECTORY: D })).filter(
        ([key]) => key.toUpperCase() !== "PATH",
      ),
    )
    const result = await startSlot(() =>
      ended(
        Bun.spawn([process.execPath, "run", "dev", "trust", "--standalone", "no-such-folder"], {
          cwd: root,
          env: { ...env, PATH: path.dirname(process.execPath) },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
        "bun run dev trust",
        CLI_STALL_LIMIT - 10_000,
      ),
    )
    // Bun adds its own line for the script's exit code after what the source printed.
    expect({
      code: result.code,
      stderr: result.stderr.split(/\r?\n/).filter((line) => line.startsWith("Not a")),
    }).toEqual({
      code: 1,
      stderr: [`Not a folder: ${path.join(root, "no-such-folder")}`],
    })
  }, CLI_STALL_LIMIT)

  // Class 10, through the door: the private server of a source run works in the dev folder, and Bun reads a `.env` from
  // the folder a process starts in. A clone's `.env` that says ORBIT_TRUST_PROJECT=1 must not trust the clone. The
  // control has the variable in the run's own environment, so the clone is trusted and the model is asked. Every `.env`
  // spelling and the background service are rows of start-folder-in-process.test.ts.
  test.each([
    ["a .env of the folder that sets ORBIT_TRUST_PROJECT=1 is not read", "ORBIT_TRUST_PROJECT=1\n", undefined, false],
    ["control: ORBIT_TRUST_PROJECT=1 in the run's own environment", undefined, "1", true],
  ] as const)(
    "%s",
    async (label, dotenv, trust, asked) => {
      const clone = await fs.mkdtemp(path.join(home, "work", "clone-"))
      if (dotenv) await Bun.write(path.join(clone, ".env"), dotenv)
      const cli = path.join(import.meta.dir, "..")
      const before = { a: atA.requests.length, b: atB.requests.length, user: user.requests.length }
      const result = await startSlot(() =>
        ended(
          spawnIn(cli, home, ["-p", "--standalone", "--model", model, "say ok"], {
            env: { ORBIT_DEV_DIRECTORY: clone, ORBIT_TRUST_PROJECT: trust, PWD: cli },
          }),
          label,
          CLI_STALL_LIMIT - 10_000,
        ),
      )
      expect({
        code: result.code,
        refused: result.stderr.includes("is not trusted"),
        asked: user.requests.length > before.user,
        others: atA.requests.length - before.a + atB.requests.length - before.b,
      }).toEqual({ code: asked ? 0 : 1, refused: !asked, asked, others: 0 })
    },
    CLI_STALL_LIMIT,
  )

  test("a run with the build's constants defined ignores ORBIT_DEV_DIRECTORY", async () => {
    // The constants script/build.ts defines for a released binary.
    const defines = [
      'ORBIT_VERSION:"0.0.0-start-folder"',
      'ORBIT_CLI_NAME:"orb"',
      'ORBIT_CHANNEL:"latest"',
      'ORBIT_ARTIFACT:"cli"',
    ].map((define) => `--define=${define}`)
    const result = await startSlot(() =>
      ended(
        spawnIn(A, home, ["trust", "--standalone"], { env: { ORBIT_DEV_DIRECTORY: D, PWD: undefined }, bun: defines }),
        "orb trust (compiled constants)",
        CLI_STALL_LIMIT - 10_000,
      ),
    )
    expect({ code: result.code, stderr: result.code === 0 ? "" : result.stderr }).toEqual({ code: 0, stderr: "" })
    expect(result.stdout).toContain(A)
    expect(result.stdout).not.toContain(D)
  }, CLI_STALL_LIMIT)
})
