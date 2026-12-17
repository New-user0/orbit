import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { decoyName, decoys, plant } from "../../core/test/fixture/decoy"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { FLOW_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Class 10 (the FU-M3-370 class). A flow `check` runs its command through the platform shell in the run's folder, which in
// a folder that is not trusted is the clone itself. A shell started by its bare name is looked up there: off Windows on the
// PATH as it is, whose relative entry (`bin`, as `node_modules/.bin` often is) resolves against that folder, and on
// Windows in the folder before PATH unless the starting process has NoDefaultCurrentDirectoryInExePath. So the runner
// starts `/bin/sh`, or `cmd.exe` in the system folder, by its path. Each row plants a shell of that name that leaves a
// marker; the control is the check's own output, which only the real shell gives. The run is a process of its own, because
// a spawn reads the PATH and the variable its process started with. Mutation: `["sh", "-c", command]` (or `"cmd"`) back
// in `shell` of `runner.ts` runs the planted one.
const host = (directory: string, command: string) => `
import { run } from ${JSON.stringify(path.join(import.meta.dir, "../src/runner").replaceAll("\\", "/"))}
const result = await run({
  directory: ${JSON.stringify(directory)},
  trusted: false,
  file: ${JSON.stringify(path.join(directory, "w.ts"))},
  workflow: { name: "w", run: (ctx) => ctx.check("c", { command: ${JSON.stringify(command)} }) },
})
process.stdout.write(JSON.stringify(result))
`

// Without NoDefaultCurrentDirectoryInExePath in the starting process, as a shell that does not set it starts Orbit.
const withoutVariable = () =>
  Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "nodefaultcurrentdirectoryinexepath"),
  )

const start = async (directory: string, env: Record<string, string | undefined>, command = "echo ok") => {
  const file = path.join(directory, "..", `${path.basename(directory)}-host.ts`)
  await Bun.write(file, host(directory, command))
  const child = Bun.spawn([process.execPath, file], {
    cwd: path.join(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (!out) throw new Error(err)
  return JSON.parse(out)
}

test.skipIf(process.platform === "win32")(
  "a flow check starts /bin/sh, not an sh found on a relative PATH entry",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-check-sh-"))
    try {
      const directory = path.join(root, "clone")
      const marker = path.join(directory, "ran.txt")
      await Bun.write(path.join(directory, "bin", "sh"), `#!/bin/sh\necho planted > '${marker}'\necho planted\n`)
      await fs.chmod(path.join(directory, "bin", "sh"), 0o755)

      const result = await start(directory, { ...process.env, PATH: `bin${path.delimiter}${process.env.PATH}` })

      expect(await Bun.file(marker).exists()).toBe(false)
      expect(result.output).toMatchObject({ command: "echo ok", ok: true, output: "ok" })
    } finally {
      await removeTree(root)
    }
  },
  FLOW_STALL_LIMIT,
)

test.skipIf(process.platform !== "win32")(
  "a flow check starts cmd.exe from the system folder, not a cmd.exe the run's folder holds",
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-check-cmd-"))
    try {
      const directory = path.join(root, "clone")
      const ran = await plant(directory, "cmd")

      const result = await start(directory, withoutVariable())

      expect(await ran()).toEqual([])
      expect(result.output).toMatchObject({ command: "echo ok", ok: true, output: "ok" })
    } finally {
      await removeTree(root)
    }
  },
  FLOW_STALL_LIMIT,
)

// The cmd.exe that runs the check looks for the head of its command in the run's folder before PATH unless it has the
// variable itself, and a Bun.spawn hands its child the environment the process started with, not what
// `ProgramLookup.install()` set later. So the runner gives cmd.exe the variable. Each row plants decoys of the command's
// name in the folder: with `exe: false` only the .bat and .cmd, which an .exe of the same name would hide. The program is
// on no PATH, so nothing may start and the check fails. The control names the folder's `.cmd` by its path, which still
// runs it. Mutation: dropping `env: ProgramLookup.environment(undefined)` from `shell` of `runner.ts` runs the decoy.
test.skipIf(process.platform !== "win32").each([{ exe: true }, { exe: false }])(
  "a flow check's cmd.exe never runs a program of the run's folder by name (exe: $exe)",
  async (row) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-flow-check-name-"))
    try {
      const directory = path.join(root, "clone")
      await fs.mkdir(directory)
      const ran = await Effect.runPromise(decoys(directory, { exe: row.exe }))

      const result = await start(directory, withoutVariable(), decoyName)

      expect(await ran()).toEqual([])
      expect(result.output).toMatchObject({ command: decoyName, ok: false })

      const control = await start(directory, withoutVariable(), `.\\${decoyName}.cmd`)
      expect(control.output).toMatchObject({ ok: true })
      expect(await ran()).toEqual(["batch"])
    } finally {
      await removeTree(root)
    }
  },
  FLOW_STALL_LIMIT,
)
