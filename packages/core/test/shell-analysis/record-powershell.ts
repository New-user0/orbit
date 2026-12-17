// Records PowerShell's own answer for every text in powershell-cases.ts. From packages/core:
//   bun test/shell-analysis/record-powershell.ts          the local Windows PowerShell (or pwsh) -> powershell.json
//   bun test/shell-analysis/record-powershell.ts linux7   pwsh 7 in the orbit-linux-test-pwsh image -> powershell-7.json
// The tests feed the stored output to PowerShellParse.interpret, so they need no PowerShell.
import path from "node:path"
import { PowerShellParse } from "../../src/shell/powershell-parse"
import { which } from "@orbit/util/which"
import { pathCases } from "./path-cases"
import { arrayAndNetwork, arrayAndNetworkOk, chain, escapedNames, notReadOnly, platform, readOnly, safety, toolNotReadOnly, toolPlatform, toolReadOnly } from "./powershell-cases"

const seven = process.argv[2] === "linux7"
const host = seven ? undefined : (which("pwsh") ?? which("powershell"))
if (!seven && !host) throw new Error("no pwsh or powershell on PATH")
const texts = seven ? [...new Set([...chain, ...escapedNames, ...toolPlatform, ...pathCases])] : [...new Set([...readOnly, ...notReadOnly, ...platform, ...arrayAndNetwork, ...arrayAndNetworkOk, ...safety, ...toolReadOnly, ...toolNotReadOnly, ...toolPlatform, ...pathCases])]
// One host answers every text, one request per line of its stdin, as PowerShellParse asks it.
const flags = ["-NoProfile", "-NonInteractive", "-NoLogo", "-EncodedCommand", Buffer.from(PowerShellParse.SCRIPT, "utf16le").toString("base64")]
const child = Bun.spawn(seven ? ["docker", "run", "--rm", "-i", "orbit-linux-test-pwsh", "pwsh", ...flags] : [host!, ...flags], {
  stdout: "pipe",
  stderr: "ignore",
  stdin: new Blob(texts.map((text, index) => `${index + 1} ${Buffer.from(text, "utf8").toString("base64")}\n`)),
  cwd: process.env.TEMP ?? "/tmp",
  env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" },
})
const answers = new Map(
  (await new Response(child.stdout).text())
    .split("\n")
    // The first line says the host is ready; request ids count from 1.
    .filter((line) => line && line !== "0 ready")
    .map((line) => [Number(line.slice(0, line.indexOf(" "))), line.slice(line.indexOf(" ") + 1)] as const),
)
await child.exited
// A walk that stopped with an error ("!") is what a host run per text reported as exit 1.
const rows = Object.fromEntries(
  texts.map((text, index) => {
    const answer = answers.get(index + 1)
    return [text, answer === undefined || answer === "!" ? { code: 1, output: "" } : { code: 0, output: answer }] as const
  }),
)
await Bun.write(path.join(import.meta.dir, seven ? "powershell-7.json" : "powershell.json"), JSON.stringify(rows, null, 1) + "\n")
console.log(`recorded ${Object.keys(rows).length} texts with ${seven ? "pwsh 7 (Docker)" : host}`)
