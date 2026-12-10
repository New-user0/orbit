// Preloaded (`BUN_OPTIONS`) into the standalone server that a child `orb` of `flow-team.test.ts` starts: once the file
// that `ORBIT_TEST_ZONE_SWITCH` names appears, the server moves to the time zone the file holds and writes `<file>.done`,
// so that a row can change the date the running server reads between two of its steps. Only the `serve` process acts,
// so `.done` says that the server moved. Bun reads `process.env.TZ` again when it changes (Linux and macOS).
import { existsSync, readFileSync, writeFileSync } from "node:fs"

const file = process.env.ORBIT_TEST_ZONE_SWITCH
if (file && process.argv.includes("serve")) {
  const timer = setInterval(() => {
    if (!existsSync(file)) return
    clearInterval(timer)
    process.env.TZ = readFileSync(file, "utf8")
    writeFileSync(`${file}.done`, "")
  }, 10)
  timer.unref()
}
