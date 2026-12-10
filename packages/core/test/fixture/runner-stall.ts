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
// A row's normal time is its slowest in the Windows JUnit of the ten green runs 48489115858 to 48510111811. The limit is
// twice the stall and the slowest normal time of the rows that take it, rounded up to 5 s; a row whose own limit is above
// its package's does not take it.
export const runnerStall = {
  seconds: 23,
  // core: filesystem/directory-watch.test.ts 'hears the real file that follows 5000 ignored files' (48504921011).
  // cli: service.test.ts 'unresponsive managed port occupancy reports a bounded conflict' (48489115858).
  // tui: status-line-app.test.tsx 'the status line follows the selection, the session's location and its step events'
  // (48489115858).
  slowest: { core: 20.91, cli: 19.78, tui: 19.33 },
}

export const CORE_STALL_LIMIT = 90_000
export const CLI_STALL_LIMIT = 90_000
export const TUI_STALL_LIMIT = 85_000
