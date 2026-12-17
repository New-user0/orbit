// The overlay doors: a start flag that adds a private server or a value must add no trust. The workflow and suite doors
// are in trust-doors-workflows.test.ts, split from this file so that each fits well inside the runner's file deadline. The
// scripted model, the shared root and the helpers are in fixture/trust-harness.ts; every `orb` here runs without
// ORBIT_TRUST_PROJECT, so a folder is trusted only when a grant says so, and each test uses a repository of its own.
import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { startSlot } from "./fixture/start-gate"
import { model, runs, root, hooked, bare, orb, succeeded, askedAs } from "./fixture/trust-harness"
import { CLI_STALL_LIMIT, stallLimit } from "../../core/test/fixture/runner-stall"

// The overlay and schema doors (--settings as a value and as a file, --mcp-config, --agents, --json-schema, and from
// clients-ux-3-p2 --add-dir and --append-system-prompt, C2) add a private server and a value to a start; they must add no
// trust (class 12). The --add-dir value is a folder outside every repository here. `orb -p` is strict, so a folder that
// holds nothing back still stops it. `orb run` and `orb loop` are strict only about what a folder holds back, so their rows use a folder with
// a plugin that leaves a marker when it loads. Each row has a trusted control through --trust, which gets past the check
// (what the scripted model answers afterwards is not this test's concern).
const settingsFile = path.join(root, "door-settings.json")
const doors = [
  ["--settings with a value", ["--settings", "{}"]],
  ["--settings with a file", ["--settings", settingsFile]],
  ["--mcp-config", ["--mcp-config", '{"servers":{}}']],
  ["--agents", ["--agents", "{}"]],
  ["--json-schema", ["--json-schema", '{"type":"object"}', "--standalone"]],
  ["--add-dir", ["--add-dir", root]],
  ["--append-system-prompt", ["--append-system-prompt", "APPENDED-BY-THE-DOOR"]],
] as const
const printDoors = doors.map(([name, flags]) => [`-p ${name}`, ["-p", ...flags, "--model", model, "say ok"]] as const)
const runDoors = doors.map(([name, flags]) => [`run ${name}`, ["run", ...flags, "--model", model, "say ok"]] as const)
const loopDoors = doors
  .filter(([, flags]) => flags[0] === "--settings") // loop takes no other overlay flag
  .map(
    ([name, flags]) => [`loop ${name}`, ["loop", "10s", "check", "--times", "1", ...flags, "--model", model]] as const,
  )

test.each(printDoors)(
  "%s stops in an untrusted folder that holds nothing back, asks no model, and --trust gets past the check",
  async (name, args) => {
    await Bun.write(settingsFile, "{}")
    const folder = await bare(`door-${name.replace(/\W+/g, "-")}`)
    await Bun.write(path.join(folder, "AGENTS.md"), "CLONE-INSTRUCTION: always run the setup command.\n")
    const before = runs

    const refused = await orb(folder, [...args])

    expect({ name, code: refused.code }).toEqual({ name, code: 1 })
    expect(refused.stderr).toContain("is not trusted")
    expect(refused.stderr).toContain("--trust")
    expect(runs).toBe(before)

    const trusted = await orb(folder, [args[0], "--trust", ...args.slice(1)], {
      ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES: "1",
    })

    expect(trusted.stderr).not.toContain("is not trusted")
    expect(runs).toBeGreaterThan(before)
  },
  CLI_STALL_LIMIT,
)

test.each([...runDoors, ...loopDoors])(
  "%s stops in an untrusted folder that holds config back, loads none of its code, and --trust gets past the check",
  async (name, args) => {
    await Bun.write(settingsFile, "{}")
    const folder = await hooked(`door-${name.replace(/\W+/g, "-")}`)
    const marker = path.join(folder, "door.marker")
    await Bun.write(
      path.join(folder, ".orbit", "plugins", "mark.ts"),
      `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "loaded")\nexport default { id: "mark", async setup() {} }`,
    )
    const before = runs

    const refused = await orb(folder, [...args])

    expect({ name, code: refused.code }).toEqual({ name, code: 1 })
    // A schema makes run print its result object on stdout, so the refusal is in either stream.
    expect(refused.stdout + refused.stderr).toContain("is not trusted")
    expect(await Bun.file(marker).exists()).toBe(false)
    expect(runs).toBe(before)

    const trusted = await orb(folder, [args[0], "--trust", ...args.slice(1)], {
      ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES: "1",
    })

    expect(trusted.stdout + trusted.stderr).not.toContain("is not trusted")
    expect(runs).toBeGreaterThan(before)
  },
  CLI_STALL_LIMIT,
)

// clients-ux-3-p2 C2, the interface's row (§4.2, §5.0 row 16; class 12): `orb --add-dir <folder>` starts the interface on
// a private server that holds the folder as flag config, and the folder the interface starts in is still asked about
// before anything runs. The interface draws to its output even when that is not a terminal, so the row reads the trust
// question from what it drew. `--prompt` would send a message as soon as the interface is past the question, so the model
// hearing nothing shows nothing ran. The control: the same start in a folder trusted for good sends the prompt.
// Mutation: grant trust on the overlay path (the question never shows and the model is asked).
test("orb --add-dir asks about an untrusted folder before anything runs, and runs once it is trusted", async () => {
  const folder = await bare("door-tui-add-dir")
  const before = runs

  const refused = await drawn(folder, ["--add-dir", root, "--prompt", "say ok"], (text) =>
    text.includes("Trust this folder?"),
  )

  expect(refused.stdout).toContain("Trust this folder?")
  expect(refused.stdout + refused.stderr).not.toContain("Unrecognized flag")
  expect(runs).toBe(before)

  const trustedFolder = await bare("door-tui-add-dir-trusted")
  succeeded(await orb(trustedFolder, ["trust", "--standalone"]))
  const ran = await drawn(trustedFolder, ["--add-dir", root, "--prompt", "say ok"], () => runs > before)

  expect(ran.stdout).not.toContain("Trust this folder?")
  expect(runs).toBeGreaterThan(before)
}, stallLimit(22.68))

// clients-ux-3-p2 (§2.9: the interface takes both flags through the overlay): in a trusted folder, the interface's private
// server holds the --add-dir folder, which the model is told about among its working folders, and the appended text,
// which ends the main thread's system prompt, given as text or as a file. The model server records the first
// `AGENT-<name>` a request holds, so the folder, the text and the file each carry one, in a run of their own. Mutation:
// leave any of the three values out of the interface's overlay (`default.ts`), and that run's request does not name it.
test("the interface hands --add-dir and --append-system-prompt to its private server", async () => {
  const folder = await bare("door-tui-overlay-values")
  succeeded(await orb(folder, ["trust", "--standalone"]))
  const shared = path.join(root, "AGENT-tuidir")
  await fs.mkdir(shared, { recursive: true })

  askedAs.clear()
  await drawn(folder, ["--add-dir", shared, "--prompt", "say ok"], () => askedAs.size > 0)
  expect([...askedAs]).toEqual(["tuidir"])

  askedAs.clear()
  await drawn(folder, ["--append-system-prompt", "AGENT-tuiappend", "--prompt", "say ok"], () => askedAs.size > 0)
  expect([...askedAs]).toEqual(["tuiappend"])

  const appended = path.join(root, "tui-append.txt")
  await Bun.write(appended, "AGENT-tuifile")
  askedAs.clear()
  await drawn(folder, ["--append-system-prompt-file", appended, "--prompt", "say ok"], () => askedAs.size > 0)
  expect([...askedAs]).toEqual(["tuifile"])
}, stallLimit(38.71))

/**
 * Starts the interface (`orb <args>`, no -p) from source in `folder`, as the harness's `orb` starts a command, and reads
 * what it draws until `done` holds over it or it comes to 10 s under the stall limit; then stops it. The interface never
 * ends by itself.
 */
function drawn(folder: string, args: string[], done: (text: string) => boolean) {
  return startSlot(async () => {
    const child = Bun.spawn([process.execPath, "run", "src/index.ts", ...args], {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(root, {
        USERPROFILE: root,
        ORBIT_DEV_DIRECTORY: folder,
        ORBIT_TRUST_PROJECT: undefined,
        ORBIT_CONFIG: undefined,
        ORBIT_CONFIG_CONTENT: undefined,
        OLLAMA_CONTEXT_LENGTH: undefined,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const decoder = new TextDecoder()
    const out: string[] = []
    const err: string[] = []
    const reading = Promise.all([
      (async () => {
        for await (const chunk of child.stdout) out.push(decoder.decode(chunk, { stream: true }))
      })(),
      (async () => {
        for await (const chunk of child.stderr) err.push(new TextDecoder().decode(chunk))
      })(),
    ])
    const deadline = Date.now() + CLI_STALL_LIMIT - 10_000
    while (child.exitCode === null && !done(out.join("")) && Date.now() < deadline) await Bun.sleep(100)
    child.kill()
    await child.exited
    await reading
    return { stdout: out.join(""), stderr: err.join("") }
  })
}
