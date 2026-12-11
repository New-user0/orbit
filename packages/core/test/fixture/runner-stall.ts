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
// The longest now is 228 s: the Windows server job of run 48798520414 (trace-windows-server) had C: under 10% idle with
// one to 18 requests queued in 228 samples, 14:17:13 to 14:21:02 UTC, while D: stayed idle, and three of its rows
// failed in it (docs/known-failures.md, stall-limits-packages). That is the strict reading, counted as the 120 s was:
// every sample of the span is under 10% idle with a request queued (0-4% idle), and no sample inside it is left out.
// It is also a lower bound: the trace ends with the test step at 14:21:02, with C: still at 0% idle. A stall of 36 s
// ended 32 s before it (14:16:05 to 14:16:40). The owner, 11 December, asked to stop Defender's update stub and to
// re-measure: "Both". The limits below are from the 228 s.
//
// A row's normal time is its slowest in the Windows JUnit of the ten green runs 48489115858 to 48510111811. The limit is
// twice the stall and the slowest normal time of the rows that take it, rounded up to 5 s; a row whose own limit is above
// its package's does not take it.
//
// The other packages of check.yml's test matrix take theirs from the Windows JUnit of the ten green runs 48769052246 to
// 48803840195.
export const runnerStall = {
  seconds: 228,
  // core: filesystem/directory-watch.test.ts 'hears the real file that follows 5000 ignored files' (48504921011).
  // cli: service.test.ts 'unresponsive managed port occupancy reports a bounded conflict' (48489115858).
  // tui: status-line-app.test.tsx 'the status line follows the selection, the session's location and its step events'
  // (48489115858).
  // server: trust-first-spellings.test.ts 'every door that takes a folder reads it from its own base, ...'
  // (48783284705).
  // vscode: diff-review.test.ts 'no server folders means text only' (48794215228).
  // flow: git-pointer.test.ts 'T12 J1: orb flow run where a folder reached through a link ...' (48794215228); its
  // runner-forms.test.ts consent row (82.53 s) has a limit of its own.
  // ai: exports.test.ts 'modality, provider, and protocol entrypoints load first in a fresh process' (48777729699).
  // client: pty-handoff.test.ts 'gives up with the rename's error when the reader never lets go' (48769052246).
  // codemode: limits.test.ts 'promises: too many pending at once, ...' (48794445884).
  // compat: mcp-json.test.ts 'maps a stdio server to a local server, ...' (48803840195).
  // plugin: restriction.test.ts 'names a registry spec by its package, without the version' (48779495327).
  // protocol: session-directories-description.test.ts 'the directory doors describe every refusal of an entry'
  // (48777729699).
  // schema: agent.test.ts 'Agent.Info round-trips the definition fields, ...' (48794215228).
  // sdk: rewind.test.ts 'an embedded host diffs a prompt alone, rewinds its Write, and stages its undo' (48802602865).
  // theme: theme.test.ts 'resolves light themes without status tokens' (48777729699).
  // util: replace-file.test.ts 'replaceFileEffect gives up with the rename's error ...' (48803840195).
  // http-recorder: replace.test.ts 'gives up with the rename's error when the reader never lets go' (48769052246).
  // simulation: simulated-provider.test.ts 'controls arbitrary tools through scoped SDK overlays' (48794215228).
  slowest: {
    core: 20.91,
    cli: 19.78,
    tui: 19.33,
    server: 24.53,
    vscode: 32.85,
    flow: 14.56,
    ai: 4.42,
    client: 4.99,
    codemode: 1.7,
    compat: 0.34,
    plugin: 0.06,
    protocol: 0.11,
    schema: 0.02,
    sdk: 3.97,
    theme: 0.01,
    util: 5.17,
    "http-recorder": 5.19,
    simulation: 1.28,
  },
}

// core 2 x (228 + 20.91) = 497.82, cli 2 x (228 + 19.78) = 495.56, tui 2 x (228 + 19.33) = 494.66.
export const CORE_STALL_LIMIT = 500_000
export const CLI_STALL_LIMIT = 500_000
export const TUI_STALL_LIMIT = 495_000
// server 2 x (228 + 24.53) = 505.06, vscode 2 x (228 + 32.85) = 521.7, flow 2 x (228 + 14.56) = 485.12, client
// 2 x (228 + 4.99) = 465.98, sdk 2 x (228 + 3.97) = 463.94, util 2 x (228 + 5.17) = 466.34, simulation
// 2 x (228 + 1.28) = 458.56.
export const SERVER_STALL_LIMIT = 510_000
export const VSCODE_STALL_LIMIT = 525_000
export const FLOW_STALL_LIMIT = 490_000
export const CLIENT_STALL_LIMIT = 470_000
export const SDK_STALL_LIMIT = 465_000
export const UTIL_STALL_LIMIT = 470_000
export const SIMULATION_STALL_LIMIT = 460_000

// Each package's stall limit, its default limit (the `--timeout` of its test scripts). The packages above have a name
// for theirs because their rows name it; ai 2 x (228 + 4.42) = 464.84, codemode 2 x (228 + 1.7) = 459.4, compat
// 456.68, plugin 456.12, protocol 456.22, schema 456.04, theme 456.02 and http-recorder 2 x (228 + 5.19) = 466.38.
export const STALL_LIMIT = {
  core: CORE_STALL_LIMIT,
  cli: CLI_STALL_LIMIT,
  tui: TUI_STALL_LIMIT,
  server: SERVER_STALL_LIMIT,
  vscode: VSCODE_STALL_LIMIT,
  flow: FLOW_STALL_LIMIT,
  ai: 465_000,
  client: CLIENT_STALL_LIMIT,
  codemode: 460_000,
  compat: 460_000,
  plugin: 460_000,
  protocol: 460_000,
  schema: 460_000,
  sdk: SDK_STALL_LIMIT,
  theme: 460_000,
  util: UTIL_STALL_LIMIT,
  "http-recorder": 470_000,
  simulation: SIMULATION_STALL_LIMIT,
}

// The limit of a row whose own slowest normal time, in seconds, is above its package's slowest: twice the stall and that
// time, rounded up to 5 s. The time a row passes is its slowest in the same ten runs' Windows JUnit (the slowest of its
// cases, for a row that a table or a shared module registers).
export function stallLimit(slowest: number) {
  return Math.ceil((2 * (runnerStall.seconds + slowest)) / 5) * 5_000
}
