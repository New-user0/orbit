// Preloaded (`BUN_OPTIONS`) into the private server that a child `orb acp` starts: when the server reports where it
// listens, the address and the credential it was started with are written to the file `ORBIT_TEST_SERVER_ADDRESS` names,
// so that a row can reach the same server through its HTTP API, as a second door beside the editor. Only the `serve`
// process acts; `orb acp` itself never writes the file.
import { renameSync, writeFileSync } from "node:fs"

const file = process.env.ORBIT_TEST_SERVER_ADDRESS
// Read now: a `--stdio` server takes the credential out of its environment before it reports where it listens.
const password = process.env.ORBIT_PASSWORD
if (file && password && process.argv.includes("serve")) {
  const log = console.log
  console.log = (...args: unknown[]) => {
    const line = args[0]
    // The ready line of a `--stdio` server is `{"url":…}` (src/server-process.ts). Written whole, then renamed, so a
    // reader never sees half of it.
    if (typeof line === "string" && line.startsWith('{"url":')) {
      writeFileSync(`${file}.partial`, JSON.stringify({ url: JSON.parse(line).url, password }))
      renameSync(`${file}.partial`, file)
    }
    log(...args)
  }
}
