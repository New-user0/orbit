// A Windows runner's C: disk stops answering for seconds at a time while D:, which holds the tests, Bun and TEMP, stays
// idle, and a program that starts (its pages are read from C:) waits for it (docs/known-failures.md,
// server-load-timeouts). Each package's default limit, the `--timeout` of its test script, is its limit here, and
// runner-stall-policy.test.ts fails a row that can start a program (found in the source by fixture/program-rows.ts), or
// any file default, that sets a lower one.
//
// The stall is measured from the runner traces (trace.csv, a sample a second) of every red Windows job of check.yml
// since #223 turned off Defender's scanning and signature updates: runs 48153077435 (tui 2/2), 48170753614 (cli 3/6),
// 48177602228 (cli 6/6), 48181146773 (cli 5/6) and 48187193781 (cli 4/6). A stall is consecutive seconds with C: under
// 10% idle and at least one request queued. The longest is 18 s, 23:05:26 to 23:05:43 in run 48181146773, and 23 s,
// 23:05:26 to 23:05:48, counting the three seconds inside it when C: was 10-17% idle; stream-end-race.test.ts's child
// waited in it until its 20 s deadline killed it. Core 1/3 of run 48514963125 met a stall of 6 s, 09:34:10 to 09:34:15
// (C: 0-0.6% idle with 2-13 requests queued, D: 99.9% idle), in which git-layout-walk.test.ts's row, under the 5 s
// default, timed out.
//
// The longest since is 120 s: tui 1/2 of run 48594845986 (trace-windows-tui-1of2) had C: under 10% idle with one to
// three requests queued in 120 samples, 17:25:19 to 17:27:19 UTC, while D: stayed idle. dialog-memory.test.tsx's 'draws
// a listing whose imports name each other without looping' started its child at 17:26:25 and killed it at its 45 s
// limit at 17:27:10. C: stayed under 10% idle for 20 s more, to 17:27:40, after one sample (17:27:20) with nothing
// queued. Counted as #241 counted its 23 s, with that sample inside it, the span is 141 s, and the limits below, from
// the strict 120 s, do not cover it (2 x (141 + 20.91) = 323.82 s for core); the owner decides whether they should. The
// owner, 10 December: "Yes, raise to ~285 s", and "local fails then move that to github tests but nothing moves to D
// drive and nothing gets skipped".
//
// A row's normal time is its slowest in the Windows JUnit of the ten green runs 48489115858 to 48510111811. The limit is
// twice the stall and the slowest normal time of the rows that take it, rounded up to 5 s; a row whose own limit is above
// its package's does not take it.
export const runnerStall = {
  seconds: 120,
  // core: filesystem/directory-watch.test.ts 'hears the real file that follows 5000 ignored files' (48504921011).
  // cli: service.test.ts 'unresponsive managed port occupancy reports a bounded conflict' (48489115858).
  // tui: status-line-app.test.tsx 'the status line follows the selection, the session's location and its step events'
  // (48489115858).
  slowest: { core: 20.91, cli: 19.78, tui: 19.33 },
}

// core 2 x (120 + 20.91) = 281.82, cli 2 x (120 + 19.78) = 279.56, tui 2 x (120 + 19.33) = 278.66.
export const CORE_STALL_LIMIT = 285_000
export const CLI_STALL_LIMIT = 280_000
export const TUI_STALL_LIMIT = 280_000

// The limit of a row whose own slowest normal time, in seconds, is above its package's slowest: twice the stall and that
// time, rounded up to 5 s. The time a row passes is its slowest in the same ten runs' Windows JUnit (the slowest of its
// cases, for a row that a table or a shared module registers).
export function stallLimit(slowest: number) {
  return Math.ceil((2 * (runnerStall.seconds + slowest)) / 5) * 5_000
}
