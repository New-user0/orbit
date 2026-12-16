import path from "node:path"
import { isolatedEnv } from "./environment"

const pkg = path.join(import.meta.dir, "..", "..")
export const entry = path.join(pkg, "src", "index.ts")

/**
 * A source run of `orb` needs the preload that packages/cli/bunfig.toml names (Solid's JSX transform), and Bun reads
 * bunfig.toml only from the folder a process starts in. A compiled binary needs none, so a test that starts `orb` in a
 * folder of its own (as a person starts the released binary there) gives that folder a bunfig.toml that names the same
 * preload by its absolute path. Only the `orb` process the test starts there reads it: the private server and the
 * background service that `orb` starts use the repository's config and this checkout's preload, and read no `.env`.
 */
export async function startable(folder: string) {
  const preload = Bun.resolveSync("@opentui/solid/preload", pkg).replaceAll("\\", "/")
  await Bun.write(path.join(folder, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`)
  return folder
}

/**
 * Starts `orb` from source with `cwd` as the folder it was started in. `env` is laid over `isolatedEnv(home)`; a key set
 * to undefined is left out, so `{ PWD: undefined }` starts it with no PWD at all.
 */
export function spawnIn(
  cwd: string,
  home: string,
  args: string[],
  options: {
    env?: Record<string, string | undefined>
    /** Bun's own arguments after `run` and before the entry, such as `--define`. */
    bun?: string[]
  } = {},
) {
  return Bun.spawn([process.execPath, "run", ...(options.bun ?? []), entry, ...args], {
    cwd,
    env: sourceEnv(home, options.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
}

/** The environment of a source run below `home`: `isolatedEnv`, without the variables a test's own shell may carry. */
export function sourceEnv(home: string, env: Record<string, string | undefined> = {}) {
  return isolatedEnv(home, {
    USERPROFILE: home,
    ORBIT_CONFIG: undefined,
    ORBIT_CONFIG_CONTENT: undefined,
    OLLAMA_CONTEXT_LENGTH: undefined,
    ...env,
  })
}

/**
 * Waits for a child to end within `ms`; a child still running then is killed and the wait fails on this deadline, with
 * what it printed so far, rather than on the test runner's timeout.
 */
export async function ended(child: Bun.Subprocess<"ignore", "pipe", "pipe">, label: string, ms: number) {
  const stdout = new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const late = Symbol("late")
  const timer = Promise.withResolvers<typeof late>()
  const handle = setTimeout(() => timer.resolve(late), ms)
  const code = await Promise.race([child.exited, timer.promise])
  clearTimeout(handle)
  if (code === late) {
    child.kill("SIGKILL")
    await child.exited
    throw new Error(`${label} did not end within ${ms} ms\nstdout:\n${await stdout}\nstderr:\n${await stderr}`)
  }
  return { code, stdout: await stdout, stderr: await stderr }
}
