// A Windows runner's C: disk stops answering for seconds at a time while D:, which holds the tests, Bun and TEMP, stays
// idle, and a program that starts (its pages are read from C:) waits for it (docs/known-failures.md,
// server-load-timeouts). The rows that start a process or a server under a fixed limit take these limits, one per
// package, and runner-stall-policy.test.ts pins each row to its package's limit.
//
// The stall is measured from the runner traces (trace.csv, a sample a second) of every red Windows job of check.yml
// since #223 turned off Defender's scanning and signature updates: runs 48153077435 (tui 2/2), 48170753614 (cli 3/6),
// 48177602228 (cli 6/6), 48181146773 (cli 5/6) and 48187193781 (cli 4/6). A stall is consecutive seconds with C: under
// 10% idle and at least one request queued. The longest is 18 s, 23:05:26 to 23:05:43 in run 48181146773, and 23 s,
// 23:05:26 to 23:05:48, counting the three seconds inside it when C: was 10-17% idle; stream-end-race.test.ts's child
// waited in it until its 20 s deadline killed it. A row's normal time is its slowest in the Windows JUnit of ten green runs,
// 48136396512 to 48184964314. The limit is twice the stall and the slowest normal time of the package's rows, rounded up
// to 5 s.
export const runnerStall = {
  seconds: 23,
  // core: command-text-log.test.ts 'AppProcess.run: a program that times out: no arguments at INFO' (48173531050).
  // cli: server-process.test.ts 'a private server started with the retention switch ...' (48160798628).
  // tui: status-line.test.ts 'a command that a newer run replaces, ...' (48155852755), when it still slept fixed times.
  slowest: { core: 2.19, cli: 12.71, tui: 9.52 },
}

export const CORE_STALL_LIMIT = 55_000
export const CLI_STALL_LIMIT = 75_000
export const TUI_STALL_LIMIT = 70_000
