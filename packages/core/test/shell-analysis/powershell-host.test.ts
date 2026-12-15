import { expect, test } from "bun:test"
import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Effect, Layer } from "effect"
import { ShellAnalysis } from "../../src/shell/analysis"
import { PowerShellParse } from "../../src/shell/powershell-parse"
import { ShellSafety } from "../../src/shell/safety"
import { which } from "@orbit/util/which"
import { powershell, pwsh, windows } from "./helper"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// A small subset against a real PowerShell, so the recorded answers cannot drift from what the parser says now.
// Skipped when no host is installed; the rest of the suite reads the recorded answers.
const hasHost = Boolean(which("pwsh") ?? (process.platform === "win32" ? which("powershell") : null))
const real = Layer.provide(PowerShellParse.layerWith(), LayerNode.compile(CrossSpawnSpawner.node))

const rows: Array<[string, boolean]> = [
  ["Get-ChildItem -Recurse -Filter *.ts", true],
  ["Get-Content a -Tail 5", true],
  ["Get-Process | Select-Object Name, Id", true],
  ["Get-ChildItem > $null", true],
  ["Get-ChildItem > out.txt", false],
  ["Get-Content $env:SECRET", false],
  ["Get-ChildItem | ForEach-Object { rm $_ }", false],
  ["Get-ChildItem -Rec", false],
]

test.skipIf(!hasHost).each(rows)(
  "the real parser agrees with the recorded answer for %s",
  async (text, expected) => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const parser = yield* PowerShellParse.Service
        return yield* parser.parse(text)
      }).pipe(Effect.provide(real)),
    )
    expect(ShellAnalysis.analyze(text, pwsh(), result).readOnly).toBe(expected)
    expect(powershell(text, pwsh()).readOnly).toBe(expected)
  },
  CORE_STALL_LIMIT,
)

test.skipIf(!hasHost)(
  "a PowerShell script inside bash is parsed by the real host and its removal of the home folder is refused",
  async () => {
    const ctx = windows()
    const text = "pwsh -c 'Remove-Item -Recurse ~'"
    const found = await Effect.runPromise(ShellAnalysis.inspect(text, ctx, { nested: true }).pipe(Effect.provide(real)))
    const options = { platform: ctx.platform, path: ctx.path, home: ctx.home, cwd: ctx.cwd, project: ctx.cwd, location: ctx.cwd, env: ctx.env, text }
    expect(ShellSafety.check(found, options).map((item) => `${item.kind}:${item.decision}`)).toContain("critical-removal:deny")
  },
  CORE_STALL_LIMIT,
)
