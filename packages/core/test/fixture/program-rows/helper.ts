// A test module whose one function starts a program and whose other does not (runner-stall-policy.test.ts).
export const quiet = () => undefined

export const started = () => Bun.spawnSync([process.execPath, "--version"]).exitCode
