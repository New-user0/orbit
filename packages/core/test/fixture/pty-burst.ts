import path from "node:path"
import { spawn } from "../../src/pty/pty.bun"

// Starts many short PTY children through the spawn the Pty service uses, a few at a time, and reports how many of them
// lost their output or their exit on the way to listeners attached right after spawn returned, as the service attaches
// them. bun-pty 0.4.8 began reading inside spawn, before any listener existed, and dropped whatever it read there.
const count = Number(process.argv[2])
const lanes = Number(process.argv[3])
const deadline = Date.now() + Number(process.argv[4])
const windows = process.platform === "win32"
// Absolute programs: a bare name could be looked up in the working folder on Windows (class 10).
const shell = windows ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe") : "/bin/sh"

const results = (
  await Promise.all(
    Array.from({ length: lanes }, (_, lane) =>
      Array.from({ length: count }, (_, index) => index)
        .filter((index) => index % lanes === lane)
        .reduce<Promise<Outcome[]>>(
          // A lane that waited out the deadline on a lost exit starts no more children.
          (done, index) =>
            done.then(async (outcomes) => (Date.now() < deadline ? [...outcomes, await runChild(index)] : outcomes)),
          Promise.resolve([]),
        ),
    ),
  )
).flat()
console.log(
  JSON.stringify({
    started: results.length,
    lostOutput: results.filter((result) => !result.output).length,
    lostExit: results.filter((result) => result.exitCode !== 0).length,
  }),
)
process.exit(0)

type Outcome = { output: boolean; exitCode: number | undefined }

function runChild(index: number) {
  const marker = `pty-burst-${index}`
  const pty = spawn(shell, windows ? ["/c", `echo ${marker}`] : ["-c", `echo ${marker}`], {
    name: "xterm",
    cwd: path.dirname(shell),
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" },
  })
  const ended = Promise.withResolvers<Outcome>()
  const state = { text: "" }
  pty.onData((chunk) => {
    state.text += chunk
  })
  pty.onExit((event) => ended.resolve({ output: state.text.includes(marker), exitCode: event.exitCode }))
  // Resolve before killing: bun-pty reports a kill to onExit as exit code 0.
  const timer = setTimeout(
    () => {
      ended.resolve({ output: state.text.includes(marker), exitCode: undefined })
      pty.kill()
    },
    Math.max(0, deadline - Date.now()),
  )
  return ended.promise.finally(() => clearTimeout(timer))
}
