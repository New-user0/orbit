// Runs a child that prints `ready` once its imports have loaded and then does what a row times. A stall of the runner's
// C: disk can hold the child's start (fixture/runner-stall.ts), so the start has `start`, and only what the child does
// after `ready` has `timed`, the bound the row asserts. A child that has not printed `ready` in time, or that runs past
// `timed` after it, is killed. `stdout` is what it printed after `ready`.
export async function afterReady(cmd: string[], options: { start: number; timed: number; cwd?: string }) {
  const child = Bun.spawn(cmd, { cwd: options.cwd, stdout: "pipe", stderr: "pipe", killSignal: "SIGKILL" })
  const state = { killed: undefined as "start" | "timed" | undefined, timer: undefined as Timer | undefined }
  const kill = (phase: "start" | "timed") => () => {
    state.killed = phase
    child.kill("SIGKILL")
  }
  state.timer = setTimeout(kill("start"), options.start)
  const stderr = new Response(child.stderr).text()
  const decoder = new TextDecoder()
  const printed = { text: "", ready: false }
  const reader = child.stdout.getReader()
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    printed.text += decoder.decode(next.value, { stream: true })
    if (printed.ready || !printed.text.includes("ready\n")) continue
    printed.ready = true
    clearTimeout(state.timer)
    state.timer = setTimeout(kill("timed"), options.timed)
  }
  const code = await child.exited
  clearTimeout(state.timer)
  return {
    code,
    killed: state.killed,
    stdout: printed.ready ? printed.text.slice(printed.text.indexOf("ready\n") + "ready\n".length) : printed.text,
    stderr: await stderr,
  }
}
