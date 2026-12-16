import { describe, expect, test } from "bun:test"
import path from "path"

// The owner, 2026-11-27: "No alone pass is fine but ci needs to be green always fix this". A failure that passes when
// its file is re-run alone, or when the job is run again, is no longer an answer: every CI job is green on every run,
// and a load failure is fixed at its cause. These rows pin that the rules a contributor reads say so, and that the list
// of known failures holds no load flake to excuse a red job with. The last row is a control: CI itself excuses nothing.

const repo = path.resolve(import.meta.dir, "../../..")
const read = (file: string) => Bun.file(path.join(repo, file)).text()
const owner = "No alone pass is fine but ci needs to be green always"

// The text of a Markdown section, from its heading to the next heading of the same or a higher level.
function section(text: string, heading: string) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => line === heading)
  if (start === -1) return undefined
  const level = heading.indexOf(" ")
  const end = lines.findIndex((line, index) => index > start && /^#+ /.test(line) && line.indexOf(" ") <= level)
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

describe("CI is green on every run", () => {
  test("AGENTS.md says CI must be green and excuses no failure that passes when its file is re-run alone", async () => {
    const testing = section(await read("AGENTS.md"), "## Testing")
    expect(testing).toBeDefined()
    expect(testing).not.toMatch(/re-run alone needs no row/)
    expect(testing).toMatch(/CI must be green/)
    expect(testing).toContain(owner)
  })

  test("docs/known-failures.md lists no load flake and says CI must be green", async () => {
    const text = await read("docs/known-failures.md")
    const flaky = section(text, "## Flaky, depend on load")
    // The section may stay as a heading that says it is empty, or go; a row the owner accepts by name says so.
    const rows = (flaky ?? "")
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| Package |") && !/^\|( *-+ *\|)+$/.test(line))
      .filter((line) => !/accepted by the owner on \d{4}-\d{2}-\d{2}/i.test(line))
    expect(rows).toEqual([])
    // The rules above the history: no excuse for a timeout that passes alone, for a gate or for anything else.
    const rules = text.split(/^## Round 6\r?$/m)[0]!
    expect(rules).not.toMatch(/needs no new row/)
    expect(rules).not.toMatch(/the one exception is a timeout-only failure/)
    expect(rules).not.toMatch(/must pass when re-run alone|re-run its file alone and it must pass/)
    expect(rules).toMatch(/CI must be green/)
    expect(rules).toContain(owner)
  })

  test("docs/untrusted-repositories.md, class 14, has a flaky test fixed, never named and kept", async () => {
    const text = section(
      await read("docs/untrusted-repositories.md"),
      "### 14. Tests, gates and allowlists that do not check what they claim",
    )
    expect(text).toBeDefined()
    expect(text).not.toMatch(/or that PR names it and says why it stays/)
    expect(text).not.toMatch(/named in the PR with the reason it stays/)
    expect(text).toMatch(/CI must be green/)
  })

  // Control: green must mean every job passed. No job or step is allowed to fail, and no test step runs a file again.
  test("the CI workflow lets no job fail and runs no test again", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<
        string,
        { "continue-on-error"?: unknown; steps: { name?: string; run?: string; "continue-on-error"?: unknown }[] }
      >
    }
    const allowed = Object.entries(workflow.jobs).flatMap(([name, job]) => [
      ...(job["continue-on-error"] === undefined ? [] : [name]),
      ...job.steps.filter((step) => step["continue-on-error"] !== undefined).map((step) => `${name}: ${step.name}`),
    ])
    expect(allowed).toEqual([])
    for (const name of ["test", "windows"]) {
      const step = workflow.jobs[name]!.steps.find((item) => item.name === "Test")!
      expect(step.run).toContain("set -o pipefail")
      expect(step.run).toMatch(/exit 1/)
      expect(step.run).not.toMatch(/--rerun-each|--retry|\|\| *bun run test/)
    }
  })

  // sweep-m6-b-runner-3: the packed packages are checked on every run, on Linux and Windows, in the sdk job after its
  // tests: the published Core checks a $ref and a pattern structured-output hand-in in a Worker under Bun and under Node
  // (packages/sdk/script/verify-package.ts). Mutation: drop the step from either job.
  test("the sdk jobs on Linux and Windows verify the packed packages after their tests", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<string, { steps: { name?: string; if?: string; run?: string; "working-directory"?: string }[] }>
    }
    const verify = await read("packages/sdk/script/verify-package.ts")
    expect(verify).toContain("await $`node structured-output.mjs`")
    expect(verify).toContain("await $`bun structured-output.mjs`")
    for (const name of ["test", "windows"]) {
      const steps = workflow.jobs[name]!.steps
      const index = steps.findIndex((step) => step.run === "bun run verify:package --bun-and-node")
      expect({ name, step: steps[index] }).toMatchObject({
        name,
        step: { if: "${{ matrix.package == 'sdk' }}", "working-directory": "packages/sdk" },
      })
      expect(index).toBeGreaterThan(steps.findIndex((step) => step.name === "Test"))
    }
  })

  // Run 48622944416: `test (cli 3/3)` passed every test and went red at `Upload coverage` with `Failed to
  // FinalizeArtifact: Unable to make request: ECONNRESET`. Every upload goes through the local retry action, which tries
  // 3 times with a growing pause. Only attempts 1 and 2 carry continue-on-error, so when every attempt fails the last
  // one and the report after it still fail the job.
  test("every artifact upload retries a transient failure and fails the job when every attempt fails", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<string, { steps: { uses?: string }[] }>
    }
    const uploads = Object.values(workflow.jobs).flatMap((job) =>
      job.steps.flatMap((step) => (step.uses?.includes("upload-artifact") ? [step.uses] : [])),
    )
    expect(uploads.length).toBeGreaterThan(0)
    expect(new Set(uploads)).toEqual(new Set(["./.github/actions/upload-artifact-retry"]))
    const action = Bun.YAML.parse(await read(".github/actions/upload-artifact-retry/action.yml")) as {
      runs: {
        steps: {
          id?: string
          if?: string
          uses?: string
          run?: string
          "continue-on-error"?: unknown
          with?: Record<string, unknown>
        }[]
      }
    }
    const steps = action.runs.steps
    const attempts = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
    expect(attempts.map((step) => step.uses)).toEqual(
      Array(3).fill("actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02"),
    )
    expect(attempts.map((step) => step["continue-on-error"])).toEqual([true, true, undefined])
    expect(attempts.map((step) => step.with?.overwrite)).toEqual([undefined, true, true])
    for (const step of attempts)
      expect(step.with).toMatchObject({
        name: "${{ inputs.name }}",
        path: "${{ inputs.path }}",
        "if-no-files-found": "${{ inputs.if-no-files-found }}",
        "retention-days": "${{ inputs.retention-days }}",
      })
    expect(attempts[1]!.if).toBe("${{ always() && steps.attempt1.outcome == 'failure' }}")
    expect(attempts[2]!.if).toBe("${{ always() && steps.attempt2.outcome == 'failure' }}")
    // The caller's `if:` decides whether to upload; the runner trace goes up after a failure or a cancellation, which
    // the implicit `success()` of a step would skip.
    for (const step of steps) expect(step.if).toStartWith("${{ always()")
    expect(steps.flatMap((step) => /sleep (\d+)/.exec(step.run ?? "")?.[1] ?? []).map(Number)).toEqual([15, 45])
    const report = steps.at(-1)!
    expect(report.if).toBe("${{ always() && steps.attempt3.outcome == 'failure' }}")
    expect(report.run).toMatch(/::error::Upload of artifact \$ARTIFACT failed after 3 attempts"\nexit 1\n$/)
  })

  // Run 47184432228 froze both workers of a Windows job for about 35 s and kept nothing that told a paused machine from
  // a stopped disk. Each Windows test job samples the runner from before its tests to after them, whatever their
  // outcome, and keeps the samples only when the job fails or is cancelled (docs/known-failures.md,
  // server-load-timeouts). typeperf runs in the background: in the foreground it would hold every job until its limit.
  test("each Windows test job traces the runner around its tests and uploads the trace when it fails", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<
        string,
        { steps: { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, string | number> }[] }
      >
    }
    const steps = workflow.jobs.windows!.steps
    const index = (name: string) => steps.findIndex((step) => step.name === name)
    expect(index("Start the runner trace")).toBeGreaterThan(-1)
    expect(index("Start the runner trace")).toBeLessThan(index("Test"))
    expect(index("Stop the runner trace")).toBeGreaterThan(index("Test"))
    const start = steps[index("Start the runner trace")]!.run ?? ""
    expect(start).toMatch(/Start-Process typeperf\b[^\n]*-PassThru/)
    for (const counter of ["% Processor Time", "Page Reads/sec", "Current Disk Queue Length", "% Idle Time"])
      expect(start).toContain(counter)
    for (const volume of ["'C:'", "'D:'", "'T:'"]) expect(start).toContain(volume)
    const stop = steps[index("Stop the runner trace")]!
    expect(stop.if).toContain("always()")
    // A PID that ended can be reused, so the stop ends only a typeperf.
    expect(stop.run).toContain("Where-Object ProcessName -eq 'typeperf'")
    // The processes still running and Defender's state go beside the samples, each read inside a try so that neither
    // can fail the job (run 47346128474: C: stayed busy for four minutes and the samples could not say who kept it so).
    expect(stop.run).toMatch(/try \{\s*Get-CimInstance Win32_Process -ErrorAction Stop[^}]*ReadTransferCount/)
    expect(stop.run).toMatch(/try \{\s*Get-MpComputerStatus -ErrorAction Stop[^}]*RealTimeProtectionEnabled/)
    expect(stop.run).toContain('Set-Content -Encoding utf8 "$env:RUNNER_TEMP\\trace-processes.txt"')
    const upload = steps[index("Upload the runner trace")]!
    expect(upload.uses).toBe("./.github/actions/upload-artifact-retry")
    expect(upload.if).toBe("${{ failure() || cancelled() }}")
    expect(String(upload.with?.path).trim().split("\n")).toEqual([
      "${{ runner.temp }}/trace.csv",
      "${{ runner.temp }}/trace-processes.txt",
      "${{ runner.temp }}/trace-processes.csv",
    ])
    expect(upload.with?.name).toContain("${{ matrix.package }}${{ matrix.part }}")
    expect(upload.with?.["retention-days"]).toBe(7)
  })

  // Run 47346128474's trace showed C: busy for about 4 minutes and could not say which process loaded it. A second
  // background sampler records the processes that read and wrote the most every 5 s, and those that took the most hard
  // page faults (pages read from disk, which no process's IO counts include), and the same failure-or-cancelled
  // upload keeps its samples. Its start, wait and stop are pinned as exact text, as the Defender step's text outside its
  // table is below: none of them can fail the job or hold it, and the stop ends only the sampler (a PID that ended can
  // be reused, by another pwsh among others).
  test("each Windows test job samples the busiest processes around its tests and uploads them when it fails", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<
        string,
        { steps: { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, string | number> }[] }
      >
    }
    const steps = workflow.jobs.windows!.steps
    const index = (name: string) => steps.findIndex((step) => step.name === name)
    // The sampler starts with the job, so its reader compiles while the job sets up, and the tests start only once it
    // has written its header, or has ended.
    expect(index("Start the process trace")).toBeGreaterThan(-1)
    expect(index("Start the process trace")).toBeLessThan(
      steps.findIndex((step) => step.uses === "./.github/actions/setup-bun"),
    )
    expect(index("Wait for the process trace")).toBe(index("Test") - 1)
    expect(index("Stop the process trace")).toBeGreaterThan(index("Test"))
    const start = steps[index("Start the process trace")]!.run ?? ""
    // After the sampler's script, the text is exactly its launch: written and started in the background inside one
    // try, a failure of either leaves one warning, and the step ends with 0. Nothing there waits on the sampler.
    expect(start.startsWith("$script = @'\n")).toBe(true)
    expect(start.slice(start.indexOf("\n'@\n") + 1)).toBe(
      [
        `'@`,
        `$ErrorActionPreference = 'Stop'`,
        `try {`,
        `  $script | Set-Content -Encoding utf8 "$env:RUNNER_TEMP\\trace-processes.ps1"`,
        `  $sampler = Start-Process pwsh -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile', '-NonInteractive',`,
        `    '-File', "\`"$env:RUNNER_TEMP\\trace-processes.ps1\`""`,
        `  "PROCESS_TRACE_PID=$($sampler.Id)" >> $env:GITHUB_ENV`,
        `} catch {`,
        `  "::warning::The process trace did not start: $($_.Exception.Message)"`,
        `}`,
        `exit 0`,
        ``,
      ].join("\n"),
    )
    // The wait is exactly a loop that ends once the header is written, the sampler has ended or 60 s have passed.
    const wait = steps[index("Wait for the process trace")]!
    expect(wait.if).toBe("${{ env.PROCESS_TRACE_PID != '' }}")
    expect(wait.run).toBe(
      [
        `$clock = [Diagnostics.Stopwatch]::StartNew()`,
        `while (-not (Test-Path "$env:RUNNER_TEMP\\trace-processes.csv") -and`,
        `  (Get-Process -Id $env:PROCESS_TRACE_PID -ErrorAction SilentlyContinue) -and $clock.Elapsed.TotalSeconds -lt 60) {`,
        `  Start-Sleep -Milliseconds 100`,
        `}`,
        `"Process trace: ready after $([math]::Round($clock.Elapsed.TotalSeconds, 1)) s"`,
        ``,
      ].join("\n"),
    )
    // Every process's totals from one call, keyed by PID and start time, so no process lends its counts to another.
    expect(start).toContain("NtQuerySystemInformation(5, buffer, length, out needed)")
    expect(start).toContain('row.Key = row.Id + ":" + Marshal.ReadInt64(entry, 32)')
    for (const field of ["row.Read =", "row.Write =", "row.HardFaults ="]) expect(start).toContain(field)
    expect(start).toContain("hard_faults_per_sec")
    expect(start).toMatch(/^ *Start-Sleep -Seconds 5\r?$/m)
    expect(start).toMatch(/Sort-Object \{ \$_\.Read \+ \$_\.Write \} -Descending \| Select-Object -First 8\b/)
    expect(start).toMatch(/Sort-Object HardFaults -Descending \| Select-Object -First 8\b/)
    expect(start).toContain("$bytes + $faults | ForEach-Object")
    expect(start).toContain("Add-Content -Encoding ascii $out")
    // The stop is exactly this text: it ends only the process at the saved PID whose command line names the sampler's
    // script, reports, and ends with 0.
    const stop = steps[index("Stop the process trace")]!
    expect(stop.if).toBe("${{ always() && env.PROCESS_TRACE_PID != '' }}")
    expect(stop.run).toBe(
      [
        `# Only the sampler: a PID that ended can be reused, by another pwsh among others, so its command line must name`,
        `# the sampler's script. The step reports and never fails, whatever happened to the sampler.`,
        `$ErrorActionPreference = 'Continue'`,
        `$sampler = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$env:PROCESS_TRACE_PID)" -ErrorAction SilentlyContinue |`,
        `  Where-Object CommandLine -like '*\\trace-processes.ps1*'`,
        `if ($sampler) {`,
        `  $cpu = (Get-Process -Id $sampler.ProcessId -ErrorAction SilentlyContinue).TotalProcessorTime.TotalSeconds`,
        `  Stop-Process -Id $sampler.ProcessId -ErrorAction SilentlyContinue`,
        `  "Process trace: $([math]::Round($cpu, 1)) s of processor time"`,
        `}`,
        `if (-not $sampler) { "::warning::The process trace ended before the tests did." }`,
        `"Process trace: $(@(Get-Content "$env:RUNNER_TEMP\\trace-processes.csv" -ErrorAction SilentlyContinue).Count) lines"`,
        `exit 0`,
        ``,
      ].join("\n"),
    )
    const upload = steps[index("Upload the runner trace")]!
    expect(upload.if).toBe("${{ failure() || cancelled() }}")
    expect(String(upload.with?.path).split("\n")).toContain("${{ runner.temp }}/trace-processes.csv")
    expect(upload.with?.["retention-days"]).toBe(7)
  })

  // In the per-process trace of run 47373225092, MpSigStub (a Defender signature update) read while C: was 0-1% idle, and
  // Defender's engine wrote while C: moved 41-59 MB/s, about two minutes before C: was throttled for three (check.yml).
  // Each Windows test job first turns off Defender's real-time monitoring and scheduled signature update, sets that no
  // update starts at startup without an engine, disables and stops Windows Update, and ends a running MpSigStub. The step
  // can never fail the job, and it does so without continue-on-error (the control above): every Defender and Windows
  // Update command is an entry of one table whose entries are each caught and reported in one line, and the text outside
  // the table is pinned exactly, so nothing runs there but the fixed loop, a guarded read of Defender's state, the report
  // line and an exit with 0. Run 48798520414 (server) still had MpSigStub, started by MpCmdRun and a signature package
  // that the engine ran, while C: stayed under 10% idle for 228 s (docs/known-failures.md, stall-limits-packages); the
  // owner, 11 December: "Both". So the table also turns off the catch-up update and scheduled scans, leaves file shares
  // (none) as the only source of signatures and ends MpCmdRun and the package, and the step reads back the settings
  // and the update processes still running in a second guarded line. Defender's other scheduled tasks (cache
  // maintenance, cleanup, verification) are neither updates nor scans, and the step leaves them alone.
  test("each Windows test job first turns off Defender's scanning and signature updates, and never fails on it", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      jobs: Record<string, { steps: { name?: string; if?: string; shell?: string; run?: string }[] }>
    }
    const first = workflow.jobs.windows!.steps[0]!
    expect(first.name).toBe("Turn off Defender's real-time monitoring and signature updates")
    expect(first.shell).toBe("powershell")
    expect(first.if).toBeUndefined()
    const run = first.run ?? ""
    // The table: one entry a line, a label and its commands in braces.
    const table = run.match(/^\$parts = \[ordered\]@\{\n((?: {2}'[^'\n]+' = \{ [^\n]* \}\n)+)\}\n/m)
    expect(table).not.toBeNull()
    for (const part of [
      "Set-MpPreference -DisableRealtimeMonitoring $true",
      "Set-MpPreference -SignatureDisableUpdateOnStartupWithoutEngine $true",
      "Set-MpPreference -SignatureScheduleDay Never -SignatureUpdateInterval 0",
      "Set-Service wuauserv -StartupType Disabled",
      "Stop-Service wuauserv -Force -NoWait",
      "Get-Process MpSigStub -ErrorAction SilentlyContinue | Stop-Process -Force",
      "Set-MpPreference -SignatureUpdateCatchupInterval 0",
      "Set-MpPreference -SignatureFallbackOrder FileShares",
      "Set-MpPreference -ScanScheduleDay Never -RemediationScheduleDay Never",
      "Get-Process MpCmdRun, mpam-fe* -ErrorAction SilentlyContinue | Stop-Process -Force",
    ])
      expect(table?.[1]).toContain(part)
    expect(run).not.toContain("ScheduledTask")
    // Outside the table a refusal would fail the job, so the text there is exactly the loop that runs each entry in a
    // try, the guarded read of real-time monitoring, the report line and the exit.
    expect(run.replace(table?.[0] ?? "", "")).toBe(
      [
        `$done = @(); $refused = @()`,
        `foreach ($part in $parts.GetEnumerator()) {`,
        `  try { $null = & $part.Value; $done += $part.Key } catch { $refused += "$($part.Key) ($($_.Exception.Message))" }`,
        `}`,
        `$realtime = try { -not (Get-MpComputerStatus).RealTimeProtectionEnabled } catch { 'unknown' }`,
        `"Defender: done: $($done -join ', '); refused: $(if ($refused) { $refused -join '; ' } else { 'nothing' }); real-time monitoring off: $realtime"`,
        `$settings = try { $p = Get-MpPreference; "update day $($p.SignatureScheduleDay), interval $($p.SignatureUpdateInterval), catch-up $($p.SignatureUpdateCatchupInterval), sources $($p.SignatureFallbackOrder), scan day $($p.ScanScheduleDay)" } catch { 'unknown' }`,
        `$running = try { (Get-Process MpSigStub, MpCmdRun, mpam-fe* -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join ', ' } catch { 'unknown' }`,
        `"Defender now: $settings; update processes running: $(if ($running) { $running } else { 'none' })"`,
        `exit 0`,
        ``,
      ].join("\n"),
    )
  })

  // The milestone pull request's head is its integration branch, so a push run there is a second run of the same commit.
  test("the CI workflow runs on push to main only, so a commit is checked once", async () => {
    const workflow = Bun.YAML.parse(await read(".github/workflows/check.yml")) as {
      on: { push: { branches: string[] }; pull_request: unknown; workflow_dispatch: unknown }
    }
    expect(workflow.on.push.branches).toEqual(["main"])
    expect("pull_request" in workflow.on).toBe(true)
    expect("workflow_dispatch" in workflow.on).toBe(true)
  })
})
