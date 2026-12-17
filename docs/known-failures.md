# Known test failures on Windows

This is the list of tests that fail, or fail under load, on the Windows development machine for a reason that has nothing to do with the change under test. CI must be green: every job of `.github/workflows/check.yml` passes on its first attempt, on every run. The owner, 2026-11-27: "No alone pass is fine but ci needs to be green always fix this". A test that fails under load is fixed at its cause in the PR that meets it, and is never listed here; passing when its file is re-run alone, or when the job runs again, is not a fix (AGENTS.md, Testing). Compare a package's other failures with this list before you decide a run is red.

Rows were last checked package by package at commit `b79898f` (with `origin/main` at `a0a4222` merged in), before M3. Round 7 then re-ran the file of every row alone, on Windows and in Linux Docker, at `4e29991`; see "Round 7" at the end of this file for what each row did. Round 7 also ran each row's file in the package's parallel run (see "Round 7"). `bun run test` in core, cli, tui, server and vscode runs files in parallel worker processes; `ORBIT_TEST_WORKERS=1` runs one after the other. Until ci-always-green a file that timed out under that load was re-run alone with `bun test --timeout 60000 <file>` (in core, `bun run test <file>`) to tell load from a defect; that run tells where to look, and the failure is then fixed at its cause. M3 round 2 re-ran the three symlink gates on Windows with Developer Mode on and on Linux in Docker: all three pass, so they no longer have a row under "Fail every run". All 22 packages that have a `test` script were run, one at a time, with `bun run test` from their directories: cli, core, tui, client, schema, sdk, util, vscode, merman, ai, codemode, compat, flow, http-recorder, httpapi-codegen, latex, plugin, plugin-browser, protocol, server, simulation and theme. A package with a row below fails those tests and nothing else; ai, codemode, compat, flow, http-recorder, httpapi-codegen, latex, plugin, plugin-browser, protocol, simulation and theme had no failures, so a failure in one of them is new, not missing from this list. The cli run needs about 40 minutes on a loaded machine (the first run, with a 25 minute limit, was cut off).

How to start a run: use Git Bash for `packages/core`, `packages/sdk` and `packages/cli`, with Git's `usr\bin` ahead of System32 on `PATH` (Git Bash does that). From PowerShell a bare `bash` resolves to the WSL launcher in System32, which prints `execvpe(/bin/bash) failed`, and `echo` and `sleep` are missing; that made core fail about 258 tests instead of 5 (the real-shell rows in `shell-scan/bash-safety.test.ts`, the shell tool, command subagents, `cross-spawn-spawner` and `persistent-pty-daemon`), and the sdk test `blocks the model-selected first tool on lazy provisioning` times out with 'first tool did not provision' for another reason: with `SHELL` unset, as in PowerShell, Orbit's session shell on Windows is PowerShell, so the shell tool is offered as PowerShell while the test's model asks for Bash. Git Bash exports `SHELL`, which is why it passes there. The cli package needs Git Bash as well, because its `mini-config` tests call `mktemp -d`. Of the other packages, only `packages/sdk` differs between the two shells (the test above); the rest give the same result from both. Core clears `SHELL` in `packages/core/test/preload.ts` on win32, so Git Bash's `SHELL=/bin/bash.exe` does not change a result.

On Linux, as CI's ubuntu job or a local container runs the packages, the tests need these on PATH as a person who is not root, because root ignores file permissions:
- `git`, `ripgrep`, `pgrep` (procps), `bubblewrap` and `socat`;
- Node.js 22.15 or later: the ESM reload tests in `packages/tui/test/plugin-source.test.ts` use `module.registerHooks`, and fail with Node 20.

The bubblewrap test in `packages/core/test/shell-sandbox.test.ts` also needs user namespaces, which Docker's default seccomp and AppArmor profiles block.

`tools/linux-test/linux-test.sh <git ref> [package...]` runs packages this way in Docker, with those profiles off for the test container: it bundles the commit, clones it in the container and runs each package's own `bun run test` (set `TEST_FILES` to run only some files). GitHub Actions has no minutes on this account, so this is how Linux runs for now.

Columns: "On main" is `yes` when the test failed in that verification run on `origin/main`, and `intermittent` when it is a known failure that did not appear in that run because it depends on load or timing. A cause that says "not root-caused" records only the failing assertion; it is not shown to be specific to Windows.

## Gates

A gate is a test that pins a promise in `docs/untrusted-repositories.md`. A gate is never excused by this list, with one exception that is a limit of the machine and not of the code (the symlink tests below):

- The idle-egress tests (`packages/cli/test/egress.test.ts`) and the class 9 control-character tests (for example `packages/tui/test/component/dialog-flow-runs.test.tsx`) pass in every CI run. A timeout under load is a defect, fixed at its cause without slowing, skipping or loosening the gate.
- The class 3 and 4 symlink tests (`grants both the written and real spelling of a symlinked root and drops links to cwd` in `packages/cli/test/acp/additional-directories.test.ts`, `FileSystem > canonicalizes local symlinked directories` in `packages/core/test/location-filesystem.test.ts`, and `real watchers observe atomic saves to nested, outside-root, and symlinked helpers` in `packages/tui/test/plugin-source.test.ts`) pass on Linux and on Windows with Developer Mode on. On unelevated Windows without Developer Mode `symlink()` fails with `EPERM` and they fail; that is a limit of the machine, not an accepted failure. They must pass on Linux, or on Windows with Developer Mode, before a milestone that touches path containment closes.
- The tests that guard trust (for example `LifecycleHooksPlugin under workspace trust` in `packages/core/test/plugin/lifecycle-hooks.test.ts` and the controls of `packages/cli/test/trust-doors.test.ts`) are gates too and pass in every CI run.

## Run on CI only

The owner, 17 Dec: "restrict to CI". No local run maps a network drive on the owner's machine. `mapDrive` and `canMapDrive` in `packages/core/test/fixture/mapped-drive.ts` map one only when `GITHUB_ACTIONS` is `true` (`mapsDrives`). Locally these six rows are skips. On CI's Windows jobs they run and must pass:

- `packages/cli/test/acp/additional-directories.subprocess.test.ts`: 'a fork of a folder on a mapped network drive is refused and leaves no fork, and its local name forks'
- `packages/cli/test/acp/additional-directories.test.ts`: 'every door refuses a folder on a mapped network drive before the server is asked'
- `packages/cli/test/add-dir.test.ts`: 'a folder on a mapped network drive is a usage error before any server starts'
- `packages/cli/test/config-overlay.test.ts`: '--add-dir a folder on a mapped network drive is refused in one line'
- `packages/cli/test/settings-flag.test.ts`: 'a file on a mapped network drive is refused in one line'
- `packages/core/test/config/config-trust.test.ts`: 'through a mapped network drive on the admin share'

Never map a drive to reproduce one of them locally. Read its result in the Windows job's junit artifact.

## Fail every run

No row is left. Of the 24 rows that stood here until the ci-green task (PR #192), the 23 of CI's packages were fixed at
their cause, in the product or in the test, and "ci-green" at the end of this file names the cause, the commit and the
test for each; the merman row moved to the paragraph below.

merman is not run by CI: `.github/workflows/check.yml` has no merman job. Run by hand, its `audits deterministic
flowchart and state layout families` (`packages/merman/src/layout-audit.test.ts`) fails on Windows and on Linux: the
layout metric `bends.max` is 31 against a limit of 30 (round 7). A change to merman runs that package by hand.

## Flaky, depend on load

No row. CI must be green on every run (the owner, 2026-11-27: "No alone pass is fine but ci needs to be green always
fix this"), so a test that fails under load is fixed at its cause and never listed here. The rows that stood here until
the ci-always-green task are in "ci-always-green" at the end of this file, each with its cause, its fix and the test
that shows it.

## Rows that stop with a named reason

| Test | Platforms | Why it stops | Where it runs |
|---|---|---|---|
| `packages/core/test/permission/spellings.test.ts`, "permissions-3a test 15 > a folder bound onto another: the bound spelling's deny refuses, the source's does not" | Linux, in `tools/linux-test/linux-test.sh` only | `mount --bind` needs `CAP_SYS_ADMIN`, so the row mounts through `sudo -n` as the test user. The container of `tools/linux-test/linux-test.sh` has no `sudo`, so there the row logs `skipped: mount --bind is not allowed here` with the reason and returns without a check of the decision. On CI (`CI=true`) a refused mount fails the row instead of stopping, so it never passes there without checking. | CI's ubuntu `test (core)` job, whose runner lets the test user run `sudo` without a password, and any Linux host that does the same. The Windows row of the same test (a drive mapped with `net use` to `\\localhost\C$`) runs in CI's Windows job and pins the same decision (D9). |

## Round 6

Checked in M3 convergence round 6, on Windows (the Linux run of the same files is in the commit that made each change):

- `packages/core/test/browser-idle.test.ts` failed under load with `rpc.unavailable` because its 2 s idle time started before the location was built and attached. The time is now 5 s and the file passes; it has no row.
- `packages/simulation/test/simulated-provider.test.ts` `controls arbitrary tools through scoped SDK overlays` timed out every run because the registry asked Permission about the overlay tool and nobody answered. The test now replaces Permission with one that allows, and the file passes (7 of 7). Simulation has no failing rows.
- `packages/core/test/link-chain.test.ts` rows (the chain of 63 links included) had a 30 s limit that a parallel run could pass; they now have 90 s, and the bound on the lookup itself is 30 s, under the 45 to 60 s of the slow path it guards against.
- `packages/cli/test/flow.test.ts` `parallel agents run in separate worktrees and merge into the checkout` met a git `commondir` race between concurrent `git worktree add` calls. The adds of one repository now run one at a time (`packages/flow/src/git.ts`), pinned by `packages/flow/test/git.test.ts`; the flake needs no row.
- `packages/core/script/migration.ts` compared generated files byte for byte and reported a stale schema on a checkout with `core.autocrlf=true`; it now compares with line endings normalised.
- `packages/cli/test/config-overlay.test.ts` used the real per-user state folder; the cli test preload (`test/fixture/state-home.ts`, listed in `bunfig.toml`) now gives every test run a temporary one: it runs once in a serial run and once per test file in a parallel run, and an `afterAll` in the preload removes the folder (pinned by `packages/cli/test/state-home.test.ts`).

## Round 7

Every row's file was re-run alone at `4e29991`, on Windows (`bun test --timeout 60000 <file>`, core through `bun run test <file>`) and on Linux in Docker (`tools/linux-test/linux-test.sh`, `TEST_FILES` set), on 2026-10-14. A passing row is still listed: each is a load flake, which fails only in a busy parallel run, and "passes alone" is what its row already says.

- Still fail on Windows alone, rows kept as they are: the four `acp config option subprocess` tests; `client` `import-boundaries`, and the six `service`/`promise-service` tests; core `normalizes Git Bash shell paths from env`; merman `layout-audit` (`bends.max` over its limit); schema `contract-hygiene` and `v1-isolation`; sdk `transport` (two), `embedded` and `promise`; util `global`; the four vscode `endpoint` rows and the `runs` row.
- Pass on Linux: cli `config-options.subprocess`, client `import-boundaries`, `service` and `promise-service`, core `shell`, schema `contract-hygiene` and `v1-isolation`, util `global`, vscode `endpoint` and `runs`. All but one depend on the Windows host; client `import-boundaries` depends on the install instead: it fails under the hoisted install (`--linker hoisted`) that the Windows machines use, and the Linux runs use an isolated one.
- Fail on Linux too, so they are not Windows-specific: the four sdk rows (`transport` two, `embedded`, `promise`).
- Pass alone on both systems (and in the parallel runs below), confirming the load-flake rows: cli `egress` (both gates), `flow`, `standalone`, `acp/lifecycle.subprocess`, `service`, `acp/prompt-content.subprocess` and `trust`; core `npm`, `vcs`, `supervisor-reload`, `formatter`, `git`, `location-layer` and `lifecycle-hooks`; server `worktree`; tui `session-home`; util `observability-otlp`. The `supervisor-reload` row (it failed alone in 2 of 3 runs before) passed on its single run here, so its "does not always pass alone" note stands unchanged.
- merman `layout-audit` also fails on Linux (`linux-test.sh <ref> merman`: 503 pass, 1 fail), so that row is not Windows-specific.
- Parallel run, 2026-10-14 (`bun run test`; the whole package for client, schema, sdk, util, vscode and merman; the row files together for core, cli, server and tui, because a whole run of those takes too long here). Windows gave the same failures as the alone runs for every package with a failing row: client 7, schema 2, sdk 4, util 1, vscode 5 (including the `afterAll`), merman 1, core `shell` 1, cli the four `config-options` tests; server `worktree` and tui `session-home` passed. Linux gave 0 failures for client, schema, util, vscode, server, tui, and the core and cli row files; sdk failed the same 4 and merman the same 1. One timeout was new in the core parallel run, `Npm.add > installs a Git package from an npm ::path: subdirectory at a commit` (5 s limit); `npm.test.ts` passed alone (16 of 16), so it is the same load flake as the other `Npm.add` rows.
- The cli `state-home.test.ts` added in this round passes on both.
- 2026-10-19 (M4 verification round 2): the two sdk `transport` rows are removed. The embedded `sessions.get` now gives the protocol's `SessionNotFoundError`, as the HTTP client does (FU-M1-041, f86239e0), and both rows pass on Windows. The sdk `embedded` (web search) and `promise` (stream cancellation) rows are separate and stay; so the older lines above that count four sdk failures describe the state before this change.

## ci-green

The ci-green task (PR #192, 2026-11-25) removed every row of "Fail every run". Each row's cause, the commit that fixed
it and the test that shows it, on the platform where it failed (Windows CI or a local Windows run; Linux CI):

- cli, the four `acp config option subprocess` rows: before trust-first, config discovery walked from the session's
  folder up to the drive root, and the fixture's temporary folder sits under the developer's real home, so sources in
  that home (other products' dot folders) were read as project sources and the session came up on the host's model.
  Fixed by `b555a280` (trust-first part 2, owner decision D7: nothing above the project is read). The rows pass on
  Windows CI and locally, and `packages/core/test/config/above-project.test.ts` "config above the project" pins the
  walk.
- client `import-boundaries.test.ts`: it read `packages/client/node_modules/effect`, which the hoisted install does not
  create. It resolves `effect` from the package now (`faed67b3`).
- client, the six `service`/`promise-service` replacement and signal rows: on Windows a kill from another process is
  TerminateProcess, so the fixture's SIGTERM handler never runs and the process ends with status 1. The fixture names
  what each platform gives when the client stops a service (`faed67b3`); every row still checks that the client stopped
  it.
- core `shell > normalizes Git Bash shell paths from env`: the row hard-coded a Git under `C:\Program Files`, and the
  product found no Git Bash at all when started from Git Bash, which puts its toolchain's `git` (`ucrt64\bin` on the
  runner, `mingw64\bin` before) first on `PATH`. The lookup now looks one folder higher from a toolchain's copy
  (`accab30c`, `86f1374e`), and the row builds its path from the machine's own Git Bash. "finds Git Bash from each folder
  Git for Windows keeps git.exe in" pins every layout (`7f5447e4`).
- core `ManagedSettings.read unreadable input`, the access-list row, which failed on the GitHub Windows runner only:
  the runner's account read a file that its access list denied. Run 45631647500 showed why: that account has the
  backup privilege enabled, which opens a file past its access list, while a second PowerShell that opened the file
  without backup semantics was refused by the same deny. The read also got past a handle held with no sharing, which
  binds on the development machine; how is not established, and the row no longer depends on it. A byte-range lock is
  checked on every read whatever the account, so the row's helper (PowerShell by its System32 path, class 10) now locks
  the whole file and stops at a failed open (`f402602f`, `55c66536`, `8af42120`). The row, "reports a file this account
  cannot read instead of treating it as missing", checks that the lock alone fails a plain read, then denies read to
  Everyone (icacls by its System32 path) and expects the open to be refused, or, for an account with the backup
  privilege, the read to meet the lock, before the product reads. It passes on the development machine and on the
  GitHub runner (run 45636655891).
- schema `contract-hygiene` and `v1-isolation`: `URL.pathname` is `/D:/...` on Windows. They scan
  `path.join(import.meta.dir, "../src")` and first check that the scan found the source (`33250350`).
- sdk `embedded client exposes plugin-backed web search`: the web search routes answered the request that boots a
  Location before its plugins were active. They, and `model.list` and `model.default`, now wait for activation
  (`a7c07d1d`), pinned by the four "the first request to a fresh Location" rows (`2c169526`, `8dc2bed9`); the row reads
  its config from the fixture's folder. Fix loop 1 closes the rest of that class: every route that reads what a plugin
  adds waits too (`provider.list` and `.get`, `agent.get`, `integration.get`, `.connect.key`, `.oauth.connect`,
  `.oauth.status`, `.oauth.complete`, `.command.connect` and `.command.status`, `mcp.list`, `.connect`, `.disconnect`
  and `.remove`, `reference.list`, and `vcs.get`, `.base`, `.status`, `.branch.list` and `.diff`), each with its own
  "the first request to a fresh Location" row and control. Routes that read nothing a plugin adds, or already wait, are
  listed in the PR.
- sdk `Promise event streams support cancellation`: the row expected a Transport error, but an aborted subscriber of the
  shared event stream ends with `done`, as the client's tests pin. The row expects that now (`c89e1f09`).
- util `global > building a layer with default tmp ...`: `os.tmpdir()` reads `TEMP` and `TMP` on Windows, not `TMPDIR`.
  The child gets all three (`33250350`).
- vscode, the `endpoint` and `runs` rows and the `afterAll` hook: on Windows the extension starts only a `.exe` or `.com`
  (class 10), and the stand-in `orb` was a shell script. A shared fixture compiles it into `orb.exe` there, and the hook
  stops the service through the extension's lookup before it removes the folder (`8c4da141`, `295b6165`).
- merman `layout-audit`: not run by CI; see "Fail every run".

## ci-always-green

The ci-always-green task (2026-11-27, on the owner's word "No alone pass is fine but ci needs to be green always fix
this") removed every row of "Flaky, depend on load". Each row, grouped by cause, with its fix and the test that shows
it:

- core, the native watcher crash (`worker crashed: exit code 3` in files with real directory watches, FU-M5-022):
  ending a live Windows directory watch while its read is queued meets parcel-bundler/watcher#262, and the tests ended
  them all the time. Every row runs with the memo map of `packages/core/test/fixture/native-watcher.ts`
  (`packages/core/test/lib/effect.ts`), whose one entry is the native watcher layer built once for the file, so a
  runtime that closes parks its watches for the next one ("in a test process the native watches outlive each runtime:
  a closed one ends none, the next reuses it", `packages/core/test/filesystem/watcher.test.ts`). That pool is never
  closed ("a test file ends none of its native watches, also after its last row"). A watch a finished file leaves open
  keeps a callback of that file's global, so the rows watch only folders that no later file touches: each test file
  has a config folder of its own ("gives each test file a config folder of its own",
  `packages/core/test/preload.test.ts`), and `config/reload.test.ts` copies its skill sources into the row's folder.
  The product no longer ends a parked watch whose folder was moved, replaced or cannot be read, which
  `config/reload.test.ts` met four times a run: it is retired until the native layer closes, and the next watch of the
  folder gets a native watch of its own ("on Windows a parked watch whose folder was moved away is not reused and not
  ended", "on Windows every later watch of a folder with a retired watch is set apart from it"). A pass over the core
  files that watch folders on Windows, with every unsubscribe of the binding logged, ended 12 watches that had a read
  queued before these changes (at a file's end: the worker's config folder in `mcp`, `session-prompt` and
  `node-build`, and the two skill folders of the checkout in `config/reload`; during rows: the four replaced roots of
  `config/reload`) and none after. FU-M5-022 keeps only the close of the native layer as a server or an SDK host
  shuts down.
- core, `config/reload.test.ts` "loads skills when a home compatibility root appears after startup" timing out at 30 s
  once on Linux (push run 46097880990; the pull_request run of the same commit passed). Two defects of the watch layer,
  both found by forcing them:
  - Bun keeps one `fs.watch` per path on Linux. While one stays open after its folder was removed and made again, a
    new `fs.watch` of the path hears nothing (50 of 50 in a script; 100 of 100 when the stale one was closed after the
    new one opened). The config keeps its watch of `settings.json` in a vendor root (`onlyIfMissing`) when the root is
    removed and made again inside its 100 ms reload, and the plugin's watch of the root for its skills folder opened
    next to it was deaf too, so a skills folder made later was never seen. A file or entries watch whose folder went
    away now reports it, closes, and ends its stream, so its consumers watch again after it is closed. The close is what
    lets Bun's one watch of the path go; the end is what tells the consumers. With the watch kept open after its folder
    went away (`if (!removed) return` in `Watcher.makeNative` made `return`, so it neither closes nor ends), four rows of
    `config/reload.test.ts` fail on Linux, 3 of 3 runs in Docker, the same with Parcel's end taken out as well
    (`if (false) end?.()`): "loads skills when ... is removed and made again, and its skills folder comes later" and
    "loads skills when ... is made again after its removal was read, with the two events as one", each for the two
    vendor roots (the one beside the project, `../<vendor folder>`, and the one in the home folder). Those roots have a
    settings watch beside the plugin's watch of the root; the four rows of the `.agents` roots pass. The close and the end each have their own rows:
    "file: reports it and ends, and a new watch hears the new folder" and "entries: ..."
    (`test/filesystem/watcher-overlap.test.ts`) fail on Windows when the watch closes but does not end (`input.end?.()`
    taken out after `close()`), and "a Parcel watch ends its stream on the deletion of its folder"
    (`test/filesystem/watcher.test.ts`) fails when Parcel's end is `if (error) end?.()`. A watch that only closes, and
    does not end, fails none of the eight `config/reload.test.ts` rows (Linux, 3 runs in Docker, with Parcel's end taken
    out too; Windows, 1 run): those rows need the close.
    The `.agents` roots have no settings watch, and lost the skills folder less often (`home/.agents` 3 of 25 runs under
    load), for another reason that the recorded watches of a lost run show: Bun's fs.watch on Linux reports a folder that
    is removed and made again at once as one event (20 of 20 tries at 0 ms, two at 5 ms), the config's raw feed made the
    plugin look at the folder at that event, when it was not there, and nothing reported it coming back. The plugin's
    own watch of the folder now reports the removal too, and that report reaches its debounced look, which finds the
    folder again. The four "made again after its removal was read" rows, which make the folder again the moment the
    plugin's watch of it ends, also pin the plugin's watch of a root for its skills folder: all four fail without it.
    A watch that ends is forgotten by
    its consumers (the instruction files, the configured plugin folders, the plugin modules, the location watcher), which
    watch again on their next pass ("a consumer watches again after the watch of its folder ended", `test/watch-again.test.ts`,
    and one row each in `instruction-discovery.test.ts` and `filesystem/watcher.test.ts`). A child named like its folder
    (`a/a`) is told from the folder's own removal by being there. A child that is removed gives the same event and ends the
    watch, and there is a short gap until its consumer watches again.
  - Parcel shares one backend among all the native watches of a process and destroys it when the last one ends. A native
    watch of any folder that starts while the last one is being ended joins the backend that is going away and hears
    nothing for good (97 of 100 in a script that did not wait for the end). `Watcher.makeNative` now starts a native
    watch only once every watch that is being ended has ended, also one whose subscribe was still pending when it was
    left ("the native watches of a process are made after the ends before them", which fails on the old code by the order of
    the calls, and "a native watch made while the last native watch of the process is being ended").
  An unsubscribe that never settles now blocks every later directory subscribe of the process, each until its 10 s limit.
  The reload row now records the native watches of the config and the plugin (subscribe, update, end, failed end, with
  the time since the row began) and prints them when the row has run for 20 s, so a recurrence names its cause.
- core, a file written right after a directory watch was ready was lost on Windows when the machine was busy. Parcel's
  Windows backend answers subscribe once the read of the folder is queued to its thread, not once it is armed. Written in the
  turn the binding answered in, with four busy loops for each CPU, a file was lost 21 of 300 times through the binding (7%);
  with two loops for each CPU, 1 or 2 of 50 on the same machine. A run of the same code through Orbit's own subscribe, which
  adds turns before it answers, lost 0 or 1 of 50, so the loss depends on how soon the write follows the answer and on the
  load, and no number below is a rate for every machine. Bun's recursive `fs.watch` is armed when it returns (0 of 100 and 0
  of 300 lost under the same load), so Windows watches folders with it (`directory-watch.ts`), and Parcel's Windows backend,
  with its parked and retired watches (FU-M5-022), is gone from the product. Pinned by "a file written in the turn a directory
  watch answers is heard, with the machine busy" (`test/serial/directory-ready.test.ts`), which asks the primitive that the
  platform uses for folders (`Watcher.directoryMode()`) with 300 tries and four busy loops for each CPU. Pointed at Parcel on
  Windows it lost 16 and 21 of 300 files and failed both times; a try passes Parcel with a chance of 0.93 at the lowest
  rate seen (7%), so 300 tries pass it with a chance of 4 in 10,000,000,000, and with a chance of 2 in 1,000 if its loss were
  only 2 in 100. `script/test.ts` runs that file alone after the other files, once in a sharded run, and not when rows are
  picked by name.
  - Windows keeps a bounded buffer of changes for a watch, and past it (an install, a checkout or a build in the folder) drops
    them all and gives the watch one event with no name. The watch then compares the folder with what it knew
    (`directory-watch.ts`), walking it in batches that let the event loop run: a folder of 20,000 files stopped it for 0.74 s
    when it was walked in one go, and the longest gap is 7 to 12 ms now ("lets the event loop run while it looks at the
    folder", `test/filesystem/directory-watch.test.ts`, which fails at 400 ms with a walk that does not yield). A folder over
    100,000 entries is not walked, and what the system drops is reported as a change of the folder as a whole. The rows
    "a directory watch that is told the system dropped its changes" pin an event that comes while the first look or a
    comparison is under way, a second drop during a comparison, a close during one, and the folder over the limit. The burst
    rows ("hears the real file that follows 2000 ignored files", and 5000) lost the real file on the watch that only reads what
    it is told: both rows failed 2 of 2 on `53d66f6b` in the review, and on the Windows machine of this branch the 2000 row
    failed and the 5000 row passed there. The plugin source and the plugin modules watch a folder that may hold a project with
    the same ignore list as the config (`Watcher.dependencyFolders`), so an install in a plugin folder is not looked at.
- cli, the trust-doors control that runs a node with a model and the YAML `permissions:auto` row of `flow.test.ts`: a
  first Ollama `/api/tags` read that ran past its 1 s limit was kept as a fresh answer for 30 s and not tried again
  before the interval (FU-M3-385). A read that fails, times out or is interrupted now leaves the cache as it was, and
  while the plugin has no models a failed read is tried again after 1 s, doubling up to the interval, pinned by the rows
  of `packages/core/test/plugin/provider-ollama.test.ts` that name the retry, one for each way a read fails (a refused
  connection, a body that is not JSON, a body of the wrong shape, a 503 and a read that runs out of time).
- core `Npm.add` rows (`npm.test.ts`): the workers shared npm's cache (the runner's `%LOCALAPPDATA%\npm-cache` on
  Windows, the shared root's `~/.npm` on Linux), and a Git install cloned into it (run 45898058796). Each worker has its
  own now, pinned by "gives each worker an npm cache of its own" (`packages/core/test/preload.test.ts`).
- tui `/compact with text ...` (`compact-admission.test.tsx`) and the rows that ran out at the timed waits' 10 s
  default: the waits gave up before their row's own 30 s limit. Both now last as long as the row, pinned by "the wait
  for a compaction request is not cut short before the row's own limit" (`compact-admission.test.tsx`) and "a wait that
  names no limit keeps looking for as long as its row may run" (`packages/tui/test/fixture/render.test.tsx`).
- cli `import-export`, `session-list`, `auth`, `mini`, `argv`, `mcp-auth-choices`, `acp/command`, `debug-config` and
  `debug-paths`: their `orb` children took the parent's environment, so they shared the runner's own data, config and
  state folders, and held no start slot. They start through `packages/cli/test/fixture/orb.ts` now, which applies
  `isolatedEnv` and the start gate, and `child-starts.test.ts` 'no cli test starts a child with the parent's
  environment and a few overrides' fails on that shape. The children of the other cli files that start `orb` with an
  environment of their own (`isolatedEnv`, `serviceEnv` and the like) but no start slot are left out of the gate: in
  run 46021659425 the slowest row of each such file took less than half its limit on both platforms, apart from rows
  whose time is mostly a fixed wait of their own (the `config-overlay-flags` and `managed-bypass` root runs that
  wait out 60 s).
- cli, the ACP approval rows (`acp/spelling-matrix-*`, `acp/share-links-*`, `acp/permission-spellings` and
  `acp/permission-files`, gate rows of classes 3, 4 and 8): a row's time includes its wait for a start slot, so it
  grows with the job's load, and the slowest took 54.89 s of its 90 s limit in run 46056315294. Every row of the
  harness now has `APPROVAL_ROW_LIMIT` (120 s, `acp/approval-harness.ts`), measured from the JUnit of ten CI runs of
  these files: 4,274 Windows rows, p50 11.35 s, p95 24.91 s, slowest 54.89 s, and twice that, rounded up to a whole
  5 s, is 110 s. `acp/approval-limit.test.ts` fails when a row keeps a limit of its own or the limit is below twice
  the slowest row.
- core, `config/reload.test.ts` "config plugin reloads > hears an edit in .orbit after it was removed and made again"
  timing out at 30 s, 2 of 50 nine-file runs on Linux in Docker under CI's command and load at fd939517 only. Its cause is
  not known. No run of it after that failed: 150 of 150 nine-file runs with every Parcel callback, subscribe, end and
  release traced, and 50 of 50 untraced, at 58d9fbf8; the review's own 60 runs of the row alone and 12 nine-file runs at
  fd939517 found nothing either. The traced runs of the row show no folder create at all, only the delete of `.orbit`
  and of its file, the end, the new subscribe and the updates of the file.
- core, `filesystem/directory-watch.test.ts` "a directory watch reports the same on every backend > a change inside a
  folder is not an update of the folder" failing on Linux in CI (run 46186296025): it made `sub` and wrote `sub/x.txt`
  at once, and heard only `create sub`. Parcel's inotify backend watches a folder that is made in a watch, or moved into
  it, only once it reads the folder's create, and never the folders inside it: a file written in the new folder before
  that is never reported (11 of 30 such files in a script with the raw binding, idle; 22 of 30 with an ignore list), and
  a tree moved in with one rename has none of its inner folders watched, so a later edit there is never reported. A
  folder watch on inotify now ends once folders stop coming into it (200 ms after the last, so a burst ends it once), and
  each consumer watches again and reads again once the new watch, which reads the whole tree, is in place: the config,
  the rules folders, the managed settings folder, the configured plugin folders and the plugin modules' package watches.
  A file, a link, or a folder the ignore list leaves out does not end it. Parcel keeps what it read of a folder by its
  path, whatever the ignore list, so a watch made while another of the same path is open takes what that one read and
  misses the moved tree's folders: such an end ends every native watch of the path, and a new watch of the path waits,
  within its 10 s limit, until each one that ended is closed ("two inotify watches of one folder > a watch made again
  while the other is let go of late reads the whole tree", which fails without the wait, and "a watch made while the
  other is about to end for a tree moved in ends with it", which fails when the end does not end the other watches of the
  path; `directory-watch.test.ts`, Linux, 3 of 3 each). An end can reach a watch before anyone listens to it: a sibling
  whose native subscribe is still being made, or one that is made but whose consumer has not subscribed yet. The layer
  keeps such an end and tells it to each consumer that comes after, as a change of the folder, so it reads again and
  watches again; before, no one heard it, the sibling was never closed, the next watch of its path waited for it until
  its 10 s limit, and the wait that limit gave up on stayed in what every later folder subscribe of the process waits
  for, so no folder could be watched again. A subscribe given up on while it waits for a sibling is now never asked for,
  and only a native subscribe that was asked for is waited on; the wait for siblings has a bound of its own, 5 s, inside
  the subscribe's 10 s. Rows: "an end that reaches a folder watch before anyone listens to it > the sibling is still being
  made when another watch of its path ends" and "> a subscribe is given up on while it waits for a sibling to close",
  each followed by a watch of the same folder that reads it itself and one of another folder, made in a moment, and "a
  folder watch that ends before its consumer listens > is told to the consumer, which then watches again"
  (`filesystem/watcher.test.ts`, a stand-in binding, every platform), all three failing on 58d9fbf8; each part of the fix
  has a mutation that fails one of them. Pairs that can watch one path are a configured plugin folder and a plugin module's watch of it, and two
  plugins' watches of one skills folder. A consumer watches again only after a watch that told of something ended: one
  that could not be made ends having told nothing, and is not asked for again ("asks once for a watch that could not be
  made", `managed-settings.test.ts`, for the managed folder and the config; it fails when the end always asks again).
  Rows: "an inotify folder watch that folders
  come into > ends once for a burst of folders, and not for a file, a link or an ignored folder" and "a tree moved in is
  reported, and an edit in a folder inside it is reported after" (`directory-watch.test.ts`), "hears an edit in a folder
  that came inside a folder moved into .orbit" (`config/reload.test.ts`), all three failing on Linux without the end; and
  for each consumer, a row that ends its watch with nothing to tell (`Watcher.TestInterface.close`) and needs it watched
  and read again ("watches ... again and reads it again ...", `managed-settings.test.ts` for the managed folder and a
  project's `.orbit`; `instruction-discovery.test.ts` for a rules folder; `watch-again.test.ts` for a configured plugin
  folder and a package), each failing without its consumer's part. The CI row now waits for the new watch before it
  changes the folder's file, and no longer holds the backends to a create of a file written the moment its folder was
  made. The rows' own helper takes any report of the file it marks an operation's end with: a file made just after a
  watch was made again was reported as an update (1 of 25 runs under load). With a 2000-folder checkout written into a watched tree of 20,000 files in Docker (4 CPUs), the watch ended 5
  times idle and once with eight busy loops, and each new watch was ready in 169 to 296 ms idle and 820 to 888 ms loaded.
- core, `watch-again.test.ts` "a plugin whose package is installed later > is offered again by the plugin source, when
  the install makes node_modules" timing out at 30 s on Linux in CI (run 46167860148, and again in run 46181600202 on
  the M5 head after the scan began to wait for its watch). `ConfigPluginSource.changes()` was a `Stream.merge` of the
  config's changes and the configured folders' own, and a merge subscribes to its inner streams a fiber hop after it
  starts: a change published the moment a consumer started the stream was lost. The row starts `changes()` and installs
  at once, so the Parcel event of the install can come before the merge has subscribed. Forced with the in-memory watches
  (a change told right after the stream is started), it was lost on every try, for both sources. Both now publish into
  one PubSub, which `changes()` subscribes to in the turn it starts ("the plugin source > tells a consumer of a change
  of ... made the moment it starts listening", two rows, `watch-again.test.ts`; both fail on the merge). The agent and
  command plugins already fed their sources into one PubSub for the same reason; no other `changes()` merges streams.
- core, the rows at Bun's 5 s default that start real processes (`npm.test.ts`, `vcs.test.ts`, `git.test.ts`,
  `session-context-vcs.test.ts`, `session-context-usage.test.ts`, `project.test.ts`, `lsp-ignored.test.ts`,
  `session-rehydration.test.ts`, `tool-lsp.test.ts`, `tool-search.test.ts`, `formatter.test.ts`, `location-layer.test.ts`,
  `lsp-reminder.test.ts`, `edit-link.test.ts`, `mcp.test.ts` and `LifecycleHooksPlugin under workspace trust` in
  `plugin/lifecycle-hooks.test.ts`, a trust gate), and the server rows of the same kind: on a loaded Windows runner
  their git, language-server, MCP, shell and npm children passed 5 s. Each row whose worst time passed half its limit,
  in the JUnit report of run 45919528051 (every core and server job, Windows and Linux), in loaded runs on the
  development machine (4 cores, 2 workers, coverage) and in the ci-measure run 45943098053 (every Windows core shard,
  server and flow, 50 runs of each row on a real runner), now has a measured limit: twice that worst time, rounded up
  to a whole 5 s. A row that timed out at 5 s in those 50 runs has twice its p95 plus the longest stall the run showed
  in any row (7.2 s), rounded up. No limit was lowered and no assertion changed. The config-trust rows (FU-M3-387) took
  at most 1.6 s, so they keep 5 s. `git.test.ts` 'clones a remote and reads checkout metadata' had stayed at 5 s (0.76
  to 1.16 s in the Windows core shards of runs 47308607712 to 47317101240) and timed out at 5 s in run 47323726818.
  'fetches, checks out, and resets remote changes', which does all of the clone row's work and more, took 6.63 s in the
  same busy minute of that job, more than half its 10 s. Both rows now share twice 6.63 s, rounded up to a whole 5 s:
  15 s (`REMOTE_ROW_LIMIT`). Their fixture (`gitRemote`) starts both repositories on `main`, two git starts fewer.
- core `falls back to local logging when OTLP initialization fails` (`effect/observability.test.ts`): its child had a
  cache folder of its own and transpiled Effect from nothing on every run (0.4 s alone, over 5 s on a loaded runner). It
  shares the run's transpiler cache now, as every `bun` child of a core worker does (`packages/core/test/preload.ts`
  sets `BUN_RUNTIME_TRANSPILER_CACHE_PATH`), and the row checks that its own cache folder holds none. The same cause
  timed out a shell-parser child of `shell-parse-compatibility.test.ts` (0.4 s, past 5 s in run 45924043976, attempt 2).
- core, rows of both workers that stalled at the same moment on Windows, among them the class 3 and 4 gate
  'decides every spelling as the project's own name, and follows a repository link below it'
  (`file-access-spelling.test.ts`) and `config/agent.test.ts` 'loads Markdown separate legacy variant', which timed out
  together in run 45933441327 though neither starts a decoy: every decoy program of `packages/core/test/fixture/decoy.ts`
  was a fresh build, a 110 MB copy of the Bun runtime, and the program lookup rows plant two or more per row. The
  ci-measure run 45940559989 traced each test and each pause of a worker's event loop beside typeperf samples: both
  workers' event loops stopped for 2 to 10 s at the same second while the processor was mostly idle and hard page
  faults ran at 10,000 a second (median 9), and the rows that plant decoys took 21% of those seconds and 4% of the run.
  A run of the test runner now keeps one build in its `ORBIT_TEST_PROGRAMS` folder and links every decoy to it, pinned
  by `packages/core/test/decoy-build.test.ts`. Pauses of 1.5 s and more that met a pause of the other worker: 17 in the
  150 Windows core runs of the base and 8 in 39 runs of the branch before the change (runs 45943098053 and
  45940559989), none in the 150 runs after it.
- vscode, the two rows of FU-M4-226: `ide-bridge.test.ts` 'sends a cleared selection when no file editor remains'
  connected while its first selection's 20 ms flush was pending (1 of 400 repeats failed; 0 of 400 after the row waits
  out the flush), and `controller.test.ts` dropped its first prompt when the cold server's first trust read outlasted
  the controller's 2 s limit, which then handed the scripted Write call to the next row. The file waits for the
  server's trust answer before its rows, and its model answers by what the prompt asks.
- core, the rows that timed out at 5 s in the Windows core 1/3 runs of ci-measure run 45955987228 although they took at
  most 2.4 s in the 50 runs before (SessionRetention 'home: a document that does not parse skips the pass',
  `edit-link.test.ts` 'ask for its absolute spelling: Patch update through a folder link, in an untrusted folder' and
  the `Lsp.ignored` gitlink row of `git-gitlink.test.ts`): the runner's system disk stopped. The typeperf logs of the
  103 traced Windows jobs (about 181,000 seconds) show C:, where the runner's TEMP is and so every folder the tests
  made, holding queued requests and moving no byte for 305 seconds in all, 25 times for 3 s or more and at most 7 s,
  while D: never did. Each of these rows ran inside such a stall of 4 to 7 s, with the processor nearly idle, and so did
  9 of the 16 other rows that timed out in those jobs. `check.yml` now keeps TEMP and TMP of the Windows test jobs in
  `D:\orbit-test-temp` (on a runner whose D: is ReFS, which makes no 8.3 short names, in `T:\orbit-test-temp` on an NTFS
  virtual disk stored on D:), and keeps what the tests needed of the C: folder: that volume makes 8.3 short names
  (fsutil turns them on system-wide, and the step fails only when neither D: nor T: makes them), the path holds no
  character that Markdown escapes (the ACP approval titles show a path as plain text only then, and `RUNNER_TEMP` is
  `D:\a\_temp`), Bun runs from a copy on the same volume (`D:\orbit-bun`, or `T:\orbit-bun` on a ReFS runner)
  (`retained-image.test.ts` hard-links the running image into a temp folder), and the sdk row 'the Effect SDK's
  sessions.create and sessions.move refuse an untrusted folder, however it is spelled' makes its folders in the home
  when the temp folder is not in it, for its `~` spelling (run 46006785063). The C: temp folder is named in
  `ORBIT_TEST_OTHER_VOLUME` for 'copies the output to the session's folder when the shell file is on another volume'
  (`tool-shell-output-cap.test.ts`), which needs a second volume. That folder also holds the class 3 and 4 rows that
  spell a path through the legacy junctions `Documents and Settings` and `Local Settings`, which lead only below a
  profile's `AppData\Local`: with TEMP on D: those spellings named nothing, and the rows dropped them without a skip (98
  ACP approval rows of `acp/spelling-matrix-*` and `acp/permission-spellings`, and spellings inside the
  `file-access-spelling.test.ts` and `external-leads.test.ts` rows; run 46021659425). They make their folders through
  `packages/core/test/fixture/legacy-junction.ts` now, and a Windows row of each file fails when those spellings are
  missing ('the rows go through the Documents and Settings and Local Settings spellings of the workspace folder', which
  `spellingPresence` in `acp/spelling-rows.ts` registers in `acp/permission-spellings` and, through `spellingMatrix`, in
  each of the four `acp/spelling-matrix-*` files, as CI runs them in different jobs; 'has the Documents and Settings and
  Local Settings spellings of the project to decide', and the `external-leads` row itself). The
  `file-access-spelling.test.ts` rows that use them have a measured limit of 20 s for the C: stall. The fourth row of
  that run, 'enters at most MAX_FOLDERS folders, however many empty ones a rules folder holds'
  (`config/instruction-rules.test.ts`), waited on the same disk while it made and removed 2,048 folders, and makes twice
  the cap in folders now (366c0b55).
- core `ShellTool timeouts` 'returns a command that exits as the deadline passes inline, with no notification and no
  marker' (`tool-shell.test.ts`, Windows core 3/3 of run 46017939770): the row held the call 1.5 s after the deadline
  and needed the command to end in that time, so a PowerShell that took longer to start found the command still
  running. The command now outlives its 200 ms deadline and the row holds the call until the job has ended, so the
  command always ends between its move and the call's look at it, however slow its shell is to start.
- core `shell-analysis/readonly-tools.test.ts` 'Windows PowerShell 5.1 ignores the empty entries of a Windows Path'
  (a class 10 probe; Windows core 3/3 of run 46031287369, 60 s, after 1.2 to 3.6 s in the five runs before): given a
  name in no folder of its Path, the child PowerShell goes on to look for it in every module of PSModulePath, and it
  was still running when the row's 60 s ran out. Module autoloading is off in the child now. It comes after the Path
  lookup the row checks, the dot control still finds the decoy, and a module of the name planted first in
  PSModulePath pins that no module is searched. In 50 loaded runs here the row took at most 2.08 s before and 0.87 s
  after.
- tui `status-line-app.test.tsx` 'the status line follows the selection, the session's location and its step events'
  (Windows tui 2/2 of run 46034773188, 60 s, after 15 to 18 s in the five runs before): two causes, both shown by a
  traced copy of the row under load on this machine. The startup notice can be drawn over the middle of the status
  line for a frame ('"limit":n ⋯ Finishing startup… tle":"Status line fixture"'), and the row read that frame as the
  first line, so its title check failed. That failure came before the row let the session's location in, and the
  request it held back kept the app's close waiting until the row's 60 s ran out, with the message lost. The row now
  reads a line only once its JSON is whole. The app fixture (`packages/tui/test/fixture/app.ts`) drops the requests a
  row still holds when the app closes, so a failure in any row that holds one back (`app-lifecycle`,
  `compact-admission`, `prompt-suggestion`, `session-home` and the two status line rows among them) reports its
  message: a forced failure at that point of the status line row now ends after 2.8 s with it, instead of a timeout.
  In loaded runs here (4 CPUs each, coverage on, beside `session-home.test.tsx`) the row timed out 10 times in 180
  before and 0 times in 120 after.
- core `pty/pty-windows.test.ts` 'detached PTY hosts interrupt commands without closing the shell' (Windows core 2/3
  of run 46041471233, after 0.6 to 2.6 s in the seven runs before): the child of the row waited 5 s for each answer
  of its PowerShell, and the first prompt of a loaded runner's PowerShell came later, inside a row of 35 s. Every
  wait of `packages/core/test/fixture/pty-windows.ts` now ends by one 25 s deadline for the whole child, inside the
  30 s the row gives it. A forced case, a PowerShell that sleeps 6 s before its prompt, failed with CI's message
  before and passes after.
- tui `plugin-restriction-doors.test.ts` 'a cli.json entry spelled with its 8.3 short name is blocked by the long path'
  (Windows tui 2/2 of run 46846988801, 30 s, file recorded at 7.5 s): the row read the plugin folder's short path from
  a `powershell -NoProfile` child with a COM object before its two app runs, and that child was still running when the
  row's 30 s ran out (the harness then reported "killed 1 dangling process"; the row starts no other program). The row
  now takes the short name of the folder's parent from `packages/core/test/fixture/short-name.ts`, as the core
  short-name rows do; the fixture then read `cmd.exe`'s `dir /x` listing and now asks kernel32 in the test's process
  (server-load-timeouts). Here, ten runs each: PowerShell 239 to 354 ms, cmd.exe 9 to 63 ms. The row still spells a real short path (`ELSEWH~1`) and fails when the block is dropped.
- core `plugin/supervisor.test.ts` 'matches a target spelled with its 8.3 short name by the real path' (Windows core 2/3
  of run 47350782541, 10 s, where every other row of its group took 0.25 to 1.6 s): the same cause as the row above.
  The row read the plugin folder's short path from a `powershell -NoProfile` child with a COM object, and that child
  was still running when the row's 10 s ran out ("killed 1 dangling process"). It now takes the folder's short name
  from `packages/core/test/fixture/short-name.ts`, and so does 'the 8.3 short name of the file' row of
  `config/config-trust.test.ts`, which read it the same way inside its 5 s default. Here, ten runs each: PowerShell
  322 to 495 ms, cmd.exe 14 to 47 ms; both rows passed 20 runs of `--rerun-each 20` with 2 workers. The supervisor
  row still spells a real short path (`LONGPL~1`) and fails when its block is dropped.
- vscode `diff-review.test.ts` 'answers from a review tab > saving the file as it was read is a reject and the tab
  closes' (Windows vscode of run 47365804018, 59.6 s against its 60 s, after 1.8 s in run 47360586216 on the same
  source): no question reached the chat within the 30 s `question()` waits, and 29.6 s went before that wait. The rows
  'saving the proposal ...' (12.0 s, 2.8 s before) and 'tabs the extension closes ...' (28.5 s, 2.4 s before) were slow in
  the same run and passed. The runner trace shows no load: the processor at 6 to 24 % and no paging from 15:55:40 to
  15:56:23, while the other worker ran its files at their usual speed. No cause found: the file passed `--rerun-each 4` here (4 runs,
  356 rows). `asked` now fails with every update the chat saw, so a recurrence says whether the
  prompt was sent, admitted, failed or still busy.
- cli `flow-team.test.ts` 'a resumed team reuses the turns that ran and continues from the failed one' (FU-M3-421,
  lead#3 for lead#2 once in a full parallel Linux cli run): the row counted the instruction updates that the server
  freezes into a lead's history as turns. Two forced rows ('a lead whose first git snapshot failed is told of the late
  one and still counts two turns', 'a lead resumed on another date is told the date changed and still counts two turns')
  reproduce the symptom, and each fails with lead#3 when the update filter is removed (84c2c59d); the chat-completions
  request lowers such an update to a user-role message. Which of the two CI hit is not known. The rows run on Linux and
  macOS only. A recurrence from any other cause (a re-delivered or duplicated prompt, for one, such as one left queued
  after DELIVERY_GRACE_MS in packages/flow/src/agent.ts, which was not forced) is still counted as a turn, and the row
  prints every recorded request in full when a lead turn passes 2; the main and spelling rows assert that a resumed
  team's only updates are the two legitimate kinds (each fails when an environment update is forced: the pid in the
  directory). The file ran 50 times under load on Linux (4 CPUs, 3 busy loops, 2 workers, all
  7 rows each time) without a failure, and six full parallel cli runs passed.
  The main row 'a team's lead assigns work, members message each other, and the lead finishes' then saw coder#1 twice
  on Windows (CI run 48433899557, cli 3/6). It ran from 23:59:53 to 00:00:03 UTC, so the server froze "Today's date is
  now" into the coder's history after its tool result, and the scripted model, which told a tool continuation by the
  request's last message alone, took that request for a new turn. The model now tells it by the last message that is
  not an update. The forced row 'a member told of a new date after its tool result still counts one turn' moves the
  running server to another zone while the coder's first step waits, and fails with coder#1 twice under the old check
  (Linux and macOS only).
- util `observability-otlp.test.ts` 'exports a span through the configured OTLP trace endpoint': no cause in the code.
  The row starts no child and nothing in `packages/util` changed; it ran 50 times under load on Windows (4 CPUs,
  coverage on) with no failure, so the row was closed on that count. It then timed out once on a busy Windows runner
  (5.6 s, limit 5 s) at the five dynamic imports of the OpenTelemetry packages that `tracingLayer` makes; the test now loads
  them before it starts, and the export runs under the default 5 s limit (at most 0.37 s under load).
- The rows of the side builders of this task (cli children through the start gate and measured limits, the TUI waits,
  the sdk first-request row) are named with their causes in their own commits on PR #195.

Bun 1.4.2's segfault of a long-lived Windows test worker (FU-M5-023) is fixed by the upgrade to Bun 1.4.5 (84e1f83a):
the decoded reports are a FinalizationRegistry cleanup of a finished file's global, which oven-sh/bun#44279 cancels from
Bun 1.4.3 on, and its reproduction crashed 10 of 10 runs on 1.4.2 and none of 10 on 1.4.5. Every ci-measure count in
this section was taken on 1.4.2.

## server-load-timeouts

- server `plugin-managed.test.ts` 'refuses with a 403 to update or check a plugin package that managed settings block,
  before any registry request' (36.9 s) and `trust-grant-install.test.ts` 'a revoke and a second grant while the first
  grant's package install waits each answer and list the folder as it then stands' (36.7 s), both against their 30 s
  limit, in the two workers of Windows server of run 47184432228 (branch perm5b-part3; the next commit was green): no
  cause in the code. Both workers stopped running for about 35 s at the same time, from about 19:31:30.6 to 19:32:05.8.
  Their 30 s timers fired 6.8 s late at the same moment (the tests ended 0.16 s apart), where bun reports a timed-out
  row within 2 ms of its limit in a parallel run here. The revoke row (4 assertions: the revoke was in flight) carries a
  10 s client `AbortSignal.timeout`, which here fires within about 1 s of its 10 s limit against a server that never
  answers, and it never fired. Run here as CI runs them (2 workers, coverage on) the rows took 1.3 and 2.3 s (1.5 and
  2.4 s in CI's next run), at most 5.2 and 7.5 s in 8 runs beside the core suite, and a traced copy of the revoke row
  held its install open in 30 rounds, 25 of them under that load, with a revoke of at most 1.24 s and an event-loop
  pause of at most 1.2 s. A coordinator that stops reading freezes only a worker that fills its pipe, and these two
  wrote about 2 KB and nothing. Twice the worst time, 15 s, is below the 30 s limit, so no limit changes. The run kept
  nothing to tell a paused machine, a stopped disk (D: holds TEMP and Bun) or paging apart: the server suite's bun
  processes peaked at 2.9 GB in the reproduction here, which does not rule out paging on the runner. Each Windows test
  job now samples the processor, hard page faults (`Memory\Page Reads/sec`) and each volume every second and uploads
  the samples as `trace-windows-<package><part>` when the job fails or is cancelled (`check.yml`, "Start the runner
  trace"); a recurrence names its cause from them.
- The runner's C: disk, throttled for minutes at a time. Red Windows jobs in runs 47323726818, 47346128474,
  47350782541, 47361694167, 47362911299 and 47373225092 waited on C:, which their runner traces show under 10% idle
  for minutes at a time. The trace of run 47373225092 (`trace-windows-cli-5of6`) has the disks every second
  (`trace.csv`) and, every 5 s, the eight processes that read and wrote the most over those 5 s
  (`trace-processes.csv`). A process's counters count every read and write it asks for (files, network, devices), not
  one disk's, so only timing ties a process to C:. In the three samples covering 16:23:42 to 16:23:57 MpSigStub, a
  Defender signature update, read 11-12 MB/s while C: was 0-1% idle at 10-16 MB/s and D: 89-100% idle; its next
  sample, covering 16:23:57 to 16:24:02, read 18 MB/s. In the sample covering 16:24:12 to 16:24:17 Defender's engine
  (MsMpEng) wrote 44 MB/s, and C: was at up to 59 MB/s from 16:24:14 to 16:24:18. The runner's provisioning agent
  (provjobd) read 37 MB/s in the sample covering 16:21:42 to 16:21:47 and MsMpEng read 36 MB/s in the one covering
  16:24:02 to 16:24:07, but C: moved at most 9 MB/s in each second traced in either, so most of that I/O was not on
  C:. From 16:24:19 to 16:26:02 C: was at least 34% idle in every sample and at least 80% idle in 96 of 103. From
  16:26:13 to 16:29:15 it was under 10% idle in all 181 samples (above 5% in 10, at most 9.6%); 1-4 requests were
  queued in 171 of them (94%), and 1-4 were queued at 2-10 MB/s in 159 (88%). D: was at least 80% idle in 174 of
  those samples. The eight busiest processes of each sample together moved a median of 0.17 MB/s. The trace shows
  that the load came first and the throttle after it; it does not show that the one caused the other. Each Windows
  test job now starts by turning off Defender's real-time monitoring and its scheduled signature update, setting that
  no update starts at startup when no engine is present (`SignatureDisableUpdateOnStartupWithoutEngine`), disabling
  and stopping Windows Update, through which Defender's security intelligence updates are delivered (Microsoft Learn,
  "Manage how and where Microsoft Defender Antivirus receives updates"), and ending an MpSigStub that is running
  (`check.yml`, "Turn off Defender's real-time monitoring and signature updates"). The step prints in one line what
  it did and what Windows refused, and never fails the job; in runs 47393571582 and 47406522892 every part was done
  in every Windows job and real-time monitoring read as off. Both were green, and neither measured a speed-up. The
  Windows jobs took 9016 s (longest 766 s) and their Test steps 5949 s (longest 636 s) in the green run 47374121642
  before the step, 8904 s (894 s) and 6131 s (790 s) in 47393571582, the first with it, and 9531 s (915 s) and
  6717 s (809 s) in 47406522892, slower than both. The step itself took 3 to 11 s. Whether this ends the throttle is
  open until the traces of later red jobs, if any, show it. The provisioning agent is the runner's own and is left
  alone.
- The tests' own 8.3 short-name lookups ask kernel32 (`GetShortPathNameW`) in the test's process through
  `packages/core/test/fixture/short-name.ts` and start no PowerShell or `cmd.exe`, which a runner reads from C:. They
  are the fixture's `shortName` and `shortPath` and the lookups in core `config/config-trust.test.ts`,
  `file-access-spelling.test.ts` and `shell-guard.test.ts`, cli `settings-flag.test.ts`, `acp/spelling-rows.ts` and
  `acp/permission-files.subprocess.test.ts`, core `plugin/supervisor.test.ts` (c81adfaa moved it from PowerShell onto
  the fixture), flow `git.test.ts`, and vscode `diff-review.test.ts` and `ide-bridge.test.ts`. The other programs the tests start only to look something up stay, as none
  is a lookup kernel32 answers as simply: cli `acp/server-ends.subprocess.test.ts` lists a process's children with
  their command lines through PowerShell, and `fixture/remove-tree.ts` lists what holds a folder only after a removal
  has already failed. `fixture/pwsh-started.ts` starts the PowerShell the product itself uses. The 8.3 rows in
  `acp/permission-files.subprocess.test.ts` are all untrusted, so the session is refused before the model asks for the
  file and the lookup's answer is never used (a lookup naming the wrong file still passes); giving those rows a trusted
  control is a follow-up.
- Linux compat of run 48111822785 (head 8ecf58bf): `zed.test.ts` 'reads the cursors of the focused editor in the
  workspace that best contains the directory' and 'reads the file when the database holds no contents for the editor'
  timed out at 5 s (7.5 and 5.7 s), where they took 25 and 14 ms in run 47406522892 and 25 and 18 ms in 47393571582.
  The merge in that head changed nothing in `packages/compat`, `tools`, the workflow or `bun.lock`. The first row ended
  2.5 s after its limit, which points at synchronous work holding the event loop, and the synchronous work in these rows
  is `bun:sqlite` building the fixture database in its file: 16 and 10 statements, each its own transaction, which
  SQLite syncs to disk by default. Linux jobs keep no runner trace, so the disk itself was not measured. The fixture now
  builds each database in memory and writes it with one `Bun.write` (`database` and the unrelated-database row);
  writing an empty file instead fails four rows.
- Measured limits for the C: stalls (the owner, 9 Dec: "Measured limits"). A stall here is consecutive seconds of a
  runner trace (`trace.csv`) with C: under 10% idle and at least one request queued. The traces of every red Windows
  job since #223 turned off Defender's scanning and signature updates, tui 2/2 of run 48153077435 and cli 3/6, 6/6,
  5/6 and 4/6 of runs 48170753614, 48177602228, 48181146773 and 48187193781 (2,609 samples), hold 37 such stalls, 7
  of them 5 s or longer. The longest is 18 s, 23:05:26 to 23:05:43 in run 48181146773, or 23 s, to 23:05:48, counting
  the three seconds inside it when C: was 10-17% idle. Two red rows fell in one: that run's `stream-end-race.test.ts`
  'a stream that breaks while the SIGINT's interrupt is still waiting ...', whose child started at about 23:05:23 and
  was killed at its 20 s deadline with no output (exit 137), and in run 48153077435 `status-line.test.ts` 'a command
  that a newer run replaces ...', whose control command wrote no marker in its 9.5 s while C: stalled from 20:29:54 to
  20:30:02. The other red jobs of those runs failed on assertions or also failed on Linux. The traces of six red
  Windows jobs of 4 December, before #223, held longer stalls: 166 s in cli 5/6 of run 47409275209, where both
  `standalone.test.ts` 'exits before it is ready' rows met their 30 s and the `server-process.test.ts` retention row
  ran 70 s against its 60 s; 119 s in cli 5/6 of 47394857900 ('exits before it is ready and says why', 30 s); 40 s in
  cli 5/6 of 47387416489 (the stream-end-race row); 31 s and 15 s in core 2/3 of 47409275209 and 47416254627 (the
  supervisor 8.3 row, whose lookup #223 moved into the test's process); and 12 s in core 1/3 of 47412411447
  (`command-text-log.test.ts` 'spawner: a program that does not start: no arguments at INFO', 5.9 s against 5 s).
  Each row that starts a process or a server under a fixed limit in those files now takes its package's limit from
  `packages/core/test/fixture/runner-stall.ts`: twice the 23 s stall and the slowest normal time of the package's rows
  in the Windows JUnit of ten green runs (48136396512 to 48184964314), rounded up to 5 s. core is 55 s (slowest
  2.19 s, 'AppProcess.run: a program that times out'), for every row of `command-text-log.test.ts` but the four refused
  before a program starts. cli is 75 s (slowest 12.71 s, the retention row), for that row, the stream-end-race child
  row, whose kill timer stays 10 s under it, and all seven rows of `standalone.test.ts`, whose owner row waits two
  fifths of it for the start and two fifths for the server's exit, where it waited 10 s and 5 s of 30 s. tui is 70 s
  (slowest 9.52 s, the status-line row that failed, as it ran before this change), for the seven rows of
  `status-line.test.ts` that run a real command. Those rows slept fixed times before their assertions (8.5 s, 2.8 s,
  1.8 s, 1.2 s, 1 s, 0.9 s and 0.7 s) and ended their status lines on fixed timers (9 s, 1.5 s, 1 s), which a stall turns
  into a failure. Each now waits with `until` for what it asserts, up to 5 s before its limit: the line drawn, a marker
  the command writes when it runs or before it exits, or the marker of the head that was looked up. In the row that
  failed, each command writes its process ID once it has started and then waits for a release file. The row stops all
  three once all have started, and releases them once their processes have ended (or 10 s before its waits run out);
  each released command writes its marker 7 s later. The control, which nothing stops, starts after the release and
  writes 8 s after it, so once its marker is there each stopped command would have written its own. The rows that
  hang, that fail, and that close their output watch the line for 500 ms (`EXIT_WINDOW`) after the command's marker, a
  span in which no program starts. The row that failed takes 9.0 s here. A stop that never ends the command fails it
  (63 s, inside its limit); drawing a failed command's output fails the row that fails one; and on Linux, drawing the
  output once stdout closes, without waiting for the exit, fails the row that closes its output. The rows that hang and
  close their output end their status lines when they fail too. The two `standalone.test.ts` 'ends without waiting'
  rows keep their 5 s bound and now time only the stop: from when the server is ready, or from when the 300 ms timeout
  interrupts its start. An awaited 6 s in the close path fails both (6.1 s). `runner-stall-policy.test.ts` pins each row
  to its limit, the deadlines inside the rows and the formula. It also fails a status-line row that runs a real command
  and sleeps or sets a timer (`wait`, `Bun.sleep`, `Bun.sleepSync`, `setTimeout`, `setInterval`, with a callback nested
  up to two levels of brackets) for milliseconds written in the row as a number or arithmetic on numbers (`8_500`,
  `2 * 1000`, `1e3`). It does not catch a delay passed through a name: `EXIT_WINDOW` is one, and a named constant such
  as `const SETTLE = 8_500; await wait(SETTLE)` would pass too.
- Every row that can start a program, not a named list (stall-limits-class). Core 1/3 of run 48514963125 failed
  `git-layout-walk.test.ts` 'a .git directory whose commondir names a repository, with two line breaks: stops at the
  folder' at bun's 5 s default, 09:34:09 to 09:34:14, inside a stall of 6 s in its trace (`trace-windows-core-1of3`):
  C: 0-0.6% idle with 2-13 requests queued from 09:34:10 to 09:34:15, D: 99.9% idle, the processor falling from 77% to
  6%. The row runs git (`used` in `flow/test/fixture/git-pointers.ts`) and took 4.36 s at most in ten green runs. Each
  package's default limit is now its stall limit, set once in its `test` and `test:timings` scripts (`--timeout`):
  core 90 s (was bun's 5 s; `script/test.ts` passes it to the files of `test/serial` too), cli 90 s and tui 85 s (both
  were 30 s), so a row that sets no limit has it. The limits were recomputed by the formula (twice the 23 s stall and
  the slowest normal time of the rows that take the limit, rounded up to 5 s; a row whose own limit is above its
  package's does not take it), from the Windows JUnit of the ten green runs 48489115858 to 48510111811: core 90 s (was
  55 s; 2 x (23 + 20.91) = 87.8, `filesystem/directory-watch.test.ts` 'hears the real file that follows 5000 ignored
  files', which had 60 s), cli 90 s (was 75 s; 2 x (23 + 19.78) = 85.6, `service.test.ts` 'unresponsive managed port
  occupancy reports a bounded conflict', 45 s) and tui 85 s (was 70 s; 2 x (23 + 19.33) = 84.7, `status-line-app.test.tsx`
  'the status line follows the selection, ...', 60 s). Where a row or a file set a fixed limit below its package's
  stall limit, it now has the constant: 963 row calls in 193 files (core 793 in 134, cli 87 in 35, tui 83 in 24; a call
  in a loop or a `test.each` counts once), the 34 `setDefaultTimeout` calls below it, and the named limits rows share
  (`REMOTE_ROW_LIMIT`, `JUNCTION_ROW_LIMIT`, `SHELL_START`, `SLOW`, `ROW_LIMIT`, working-directories' `limit`,
  tool-shell's `options`). The idle-egress gate's limit is its idle window plus the cli limit, as its own time besides
  that window is 0.04 s. The waits inside the rows that end in a failure when a started program is late are 10 s under
  the limit: the kill timers and `timeout` options of the children the rows start (front-matter-aliases,
  instruction-rules, markdown, fff-libc, git-layout, mime, session-output, shell-analysis, shell-guard,
  shell-parse-state, tool-read-pdf, inspect-bash's timing ratio, powershell-runtime, pty-windows,
  tool-html-markdown-budget's start, managed-bypass, supplies-home, tui's diff and dialog-memory), the deadlines of
  the programs they run (`runProgram`, `subst`, `net use`, bash and zsh in `shell-scan/compound-parity.test.ts`), the
  file a lock worker writes once it holds the lock (`waitForFile` of `fixture/lock-worker.ts`), the egress row's wait for
  its child's output, `service.test.ts`'s wait for a service owner's exit (its exit does disk work on C:), the shell
  `timeout` of two `tool-shell` rows that is slack rather than the behaviour under test, and the Effect timeouts and `until` loops on what a started program does (git in
  `git-trust-change`, `vcs`, `vcs-git-trust`, `session-context-vcs` and `working-directories`, the shell in
  `session-shell` and `tool-shell`, the PTY in `pty-session`, the status-line command in `status-line-app.test.tsx`).
  TUI's `fixture/render.ts` waits for a frame up to `TUI_STALL_LIMIT`, the package's default. Where a row's bound is its
  timing assertion, only the part it times has the bound, after a marker that the start is over; the start has the
  stall wait. `fixture/after-ready.ts` runs a child that prints `ready` once its imports have loaded: inspect-bash's
  '%s finish under a deadline' keeps 8 s, tui vim's '... finish at once' keeps 10 s, and the long-line reads of
  `tool-read-filesystem.test.ts` keep 25 s (each fails with the same work moved after `ready`, and passes with it
  before). `session-output.test.ts`'s chain row does the same inline and keeps its measured 25 s, under the 50 s that a
  chain walked again for every item takes. The `cross-spawn-spawner` row that finishes capture while a grandchild holds
  stdio waits for the foreground's output and then gives capture 3 s, before the grandchild exits by itself at 15 s
  (making capture wait for the inherited pipes fails it with a timeout). `tool-html-markdown-budget.test.ts` already
  timed its 3 s conversion after its child's `ready`. The PTY burst fixture waits for its children 20 s under the limit.
  `managed-bypass.test.ts`'s terminal UI row stops the interface 5 s after it has switched to its own screen and drawn
  'Ask anything', and asserts both and one notice; a second notice printed 2 s after the first fails it, and one
  printed more than 5 s after the home screen would not. The MCP row that terminates descendants keeps its 3 s, 6 s and
  2 s: it is skipped on Windows, where the stall happens.
  `runner-stall-policy.test.ts` holds this: it fails when a package's default, in either script, is below its stall
  limit, and when a row that can start a program, or any file's `setDefaultTimeout`, sets a lower limit, one that is not
  a number written in the file, or (for `setDefaultTimeout`) one set inside a function or a block. Its scan row takes the
  package default: 16.17 s in CI (Windows core 2/3 of run 48549570626). `packages/core/test/fixture/program-rows.ts`
  finds those rows in every test file of core, cli and tui and the modules they import: a row (a `test` or `it` call, or
  a hook) whose names lead to `child_process` (imported or required), `cross-spawn`, `Bun.spawn`, `Bun.spawnSync`, Bun's
  `$`, `bun-pty`, `@lydell/node-pty` (imported; the product loads it with `createRequire` and a name in a variable, which
  the scan does not follow) and the PTY imports, or Effect's `ChildProcess` and `ChildProcessSpawner`. A test
  module is followed name by name, so `tmpdir` is not marked for `removeTree`'s PowerShell listing, which runs only after
  a removal has failed; a product module is followed whole, through every module it imports, so most rows of the three
  packages are marked. A limit that depends on the row (`row.starts === false ? undefined : CORE_STALL_LIMIT` in
  `command-text-log.test.ts`) counts as the smaller of its branches, the default for `undefined`; a function other than
  `core/test/lib/effect.ts`'s that passes its limit through to a row is not followed to its callers, so its row counts
  as one whose limit is not a number. Its own row checks the scan against `fixture/program-rows/sample.ts`. Mutations:
  core's `--timeout 90000` lowered to 5000 fails the default test and names every marked core row without a limit of its
  own; a new row that runs `git --version` with `{ timeout: 5000 }` fails the row test; and not reading a row's own body
  for a way to start a program fails the sample row. Not covered: a stall longer than 23 s, such as those of 4 December;
  a program started through a module named at run time;
  waits that the scan does not trace to a started program, as they wait for events of the test's own process (the frame waits of TUI rows such as `approval-link`,
  `app-lifecycle` and the Mini runtime, `stream-end-race`'s and `flow.test.ts`'s fake servers, `catalog-service`'s
  HTTP reads, `ready-probe`'s watch event), and the time limits that are the behaviour or the assertion under test: a shell command's or a runner's
  own `timeout` or `deadline` that a row sets (`test-runner-deadline.test.ts`'s 3 s and 8 s file deadlines and its 25 s
  `ENDS_WITHIN_MS`, `remove-tree.test.ts`'s deadlines), the 3 s conversion budget of `tool-html-markdown-budget.test.ts`,
  timed only after its child is ready, and the windows that must pass with nothing happening.
- A stall of 120 s (stall-120s). Tui 1/2 of run 48594845986 failed `dialog-memory.test.tsx` 'draws a listing whose
  imports name each other without looping': its child started at 17:26:25 and was killed at the 45 s deadline its
  branch still had (before #241), at 17:27:10. Its trace (`trace-windows-tui-1of2`) holds 120 consecutive samples with
  C: under 10% idle and one to three requests queued, 17:25:19 to 17:27:19 UTC, while D: stayed idle (99% or more in
  all but three samples, the lowest 60.9%). C: stayed under 10% idle for 20 s more, to 17:27:40, after one sample (17:27:20) with nothing
  queued. Counted as #241 counted its 23 s, with that sample inside it, the span is 141 s; the limits below, from the
  strict 120 s, do not cover it (2 x (141 + 20.91) = 323.8 s for core), and the owner decides whether they should.
  The owner, 10 December: "Yes, raise to ~285 s", and earlier, on the same question: "local fails then move that to
  github tests but nothing moves to D drive and nothing gets skipped". So nothing moves to a D: drive, the runner's included, no row
  is skipped, and the limits rise as measured limits: `runnerStall.seconds` is 120, and by the same formula over #241's
  slowest rows core is 285 s (2 x (120 + 20.91) = 281.8), cli 280 s (2 x (120 + 19.78) = 279.6) and tui 280 s
  (2 x (120 + 19.33) = 278.7), in each package's `test` and `test:timings` scripts. Every in-row wait written as the
  limit minus 10 s, the shared named limits, the egress gate's `idle + CLI_STALL_LIMIT` and the `after-ready` starts
  follow the constants. The rows whose own limits were above the old package limits and are below the new ones now
  take them: 269 row limits, 18 shared consts (`SLOW`, the `timeout` objects of the permission and scratchpad files)
  and 6 `setDefaultTimeout` calls in 86 files (core 44, cli 40, tui 2). Where such a row's own slowest time in the same
  ten runs' Windows JUnit is above its package's slowest, it has the stall limit of that time, `stallLimit(seconds)` of
  `fixture/runner-stall.ts`, which the scan reads: 48 rows and 2 file defaults (cli `flow`, `flow-team`, `flow-verify`,
  `trust`, `trust-sessions`, `print`, `print-output`, `config-overlay-flags`, `trust-runs`, `trust-doors`,
  `rewind-files` and others, up to 2 x (120 + 155.49) = 555 s for `config-overlay-flags`' '--mcp-config naming a server
  stops the run ...'; 420 s for `print-output`'s usage-error row (89.68 s), 335 s for `trust-runs`' `flow clean` row
  (46.73 s), 320 s for `trust-doors`' interface row (38.71 s) and 305 s for `rewind-files`' row (31.04 s), which had
  300 s; core `tool-grep-read-rules`' default, 310 s, and one `tool-shell` row, 290 s). `runner-stall-policy.test.ts`
  lists each `stallLimit` written with a number with its row and the slowest time it was measured at, fails a row whose
  limit is below the stall limit of that time, and fails a `stallLimit` of a number it does not list. #231's permission
  rules rows take the core limit: `permission/rules.test.ts` (20 rows, by its `setDefaultTimeout`),
  `permission/rules-deadline.test.ts` (7 rows), `permission/rules-lint.test.ts` (1 row, by its `setDefaultTimeout`) and
  `config/instruction-rules.test.ts`' '# and bracket meanings' row had 90 s or 120 s; the slowest of them took 6.55 s
  in the Windows JUnit of nine green runs of #231's branch, 48489115858 to 48608436671. Its slowest row,
  `rules-deadline`'s 50 generated lists (54.34 s in run 48505407132, 60.95 s in 48568342697), keeps its own 600 s. The
  ACP approval rows take `stallLimit(79.61)`, 400 s: 4,550 rows of the ten runs, p50 10.65 s, p95 23.82 s, the
  slowest 79.61 s (`spelling-matrix-2`, run 48495708845); `acp-row.ts`'s import rows take the stall limit of that and two `orb` starts,
  2 x (120 + 79.61 + 35.1) = 470 s, and `image-fuzz.test.ts` its own, 2 x (120 + 82.47) = 405 s. `managed-bypass`'s
  terminal UI row took 60.08 s in those runs, before #241 stopped it 5 s after the home screen, and 14.79 s at most in
  the three runs since (48562904956, 48574585094, 48594357813), so it takes the cli limit. Fixed waits on a started
  program below 120 s are now 10 s under the package limit, but for the ones under 23 s that #241 left (listed above;
  #231's `SEED`, 20 s, came after it and follows): `runProgram`'s
  default deadline (60 s), `pwshStarted` (120 s), the `finished` and `ended` limits of the `orb` and git children of
  `trust-harness`, `context-command`, `cost-command`, `rewind-files`, `overlay-continue-in-process`, `start-folder` and
  `input-file`, the request and notification waits of `acp/subprocess.ts` (20 s) and `approval-harness.ts` (60 s),
  `acp-row.test.ts`'s `appears`, the stream controller's `until`, `finish` and `modelAsked`, `permission-mode`'s
  `stepped`, `until`, `finish` and its interface waits, `stream-assist`'s waits for the suggestion request and the
  exit, `service.test.ts`'s `waitForInfo` and its waits for the losers' exits and a contender's first requests, the
  `orb` kill timers of `config-overlay-flags`, `settings-flag`, `supplies-home` and `trust-grant-models`, the interface
  waits of `start-folder` and `trust-doors`, the stress child of `instruction-file`, `link-share-bounds`' child,
  `snapshot-untrusted-git`'s DNS watch, `test-runner-tools`' nested run and worker, tui `builtin-commands`' toast and
  `os-notify`'s PowerShell, `acp/subprocess.ts`' `initialize` (60 s), `acp-row.ts`'s per-request limit (60 s),
  `ssh-askpass`' `START_DEADLINE` (60 s), `config-overlay-flags`' refused root run (60 s, which ends on its exit) and its
  `orb loop` (120 s), which now take `orb`'s default, and `rules-deadline`'s kill timers of its children (`SEED` 20 s,
  `CLASS_CHILD` 30 s, `TAKERS_CHILD` 90 s), which only stop a child that has lost its budget. The bounds under test keep
  their values (inspect-bash 8 s, vim 10 s, tool-read-filesystem 25 s after `ready`, test-runner-deadline, remove-tree,
  html-markdown, session-output's 25 s, `service.test.ts`'s 20 s for a contender's exit once it has made its requests,
  `stream-input.test.ts`' end of the run under 30 s after the interrupt, the 15 s and 2 s of `acp/catalog.test.ts`'s
  first and repeated `session/new`, `rules-deadline`'s Worker deadlines and its per-check `SANE` and `TAKERS`, the
  interface windows of `settings-flag` (20 s) and `config-overlay-flags` (30 s), and `config-overlay-flags`' two 60 s
  windows of the controls of its managed-settings refusal, which assert that the refusal is not printed).
  `rules-deadline`'s `LOAD`, 60 s for a Worker to load its module, waits for no program. The watchdog's default file
  deadline (`FILE_DEADLINE` in `tools/test/watchdog.ts`, ten minutes) was shorter than a file's normal time and its
  longest row limit for eight files (`session-runner`, 333.4 s and 285 s; the cli files whose rows have 600 s, such as
  `trust-workflows`, 422.5 s and 600 s), so a hung row there would have been stopped by the watchdog and not by its own
  limit. A file that has a timings entry now also has at least twice that entry and the longest row limit of its
  package (`LONGEST_ROW_LIMIT`: core 600 s, cli 600 s, tui 280 s); a file with no entry keeps the base, as
  `test-runner-deadline.test.ts` needs for its stand-in files in core's folder (with the row term for them too, its
  'synchronous loop in a core test file' row took 45.2 s against its 25 s in Windows core 3/3 of run 48757375703).
  The longest is cli `config-overlay-flags`', 2 x 446.72 + 600
  = 1,493 s (its slowest time in the ten runs was 461.16 s, and its longest row has 555 s); a stuck file then holds a
  job at most about 25 minutes more than its normal time, inside the 45 and 90 minute job limits (the longest jobs of
  run 48623155810, this change's first green run, took 16.2 minutes on Linux, core, and 16.5 on Windows, cli 5/6).
  `runner-stall-policy.test.ts` pins the stall, the three limits and `stallLimit`'s formula, reads `stallLimit` calls in
  the scan (a new sample row), holds `LONGEST_ROW_LIMIT` to the longest row limit of each package, and fails a file
  whose watchdog deadline is shorter than twice its Windows timings entry and its longest row limit. The scan does not
  read a limit that reaches `test` through a spread: `acp-row.ts`'s import rows and the approval rows are pinned by
  `acp-row.test.ts` (R6) and `approval-limit.test.ts`. Mutations: core's `test` script at `--timeout 280000` fails the
  default test and the row test, which names 4,978 core rows (default 280000); `managed-bypass.test.ts`'s 'the same
  flags print no notice when managed settings leave bypass open' at `90_000` fails the row test naming it;
  `LONGEST_ROW_LIMIT.cli` at 555 s (3 files) or `fileDeadline` without its row term (23 files) fails the watchdog row,
  and the row term for a file with no entry fails `test-runner-deadline.test.ts`;
  `image-fuzz`'s `LIMIT` at `stallLimit(1) + 45_000` fails the measured-row test, which names the `stallLimit` of 1
  where 82.47 is listed, and its slower row at `LIMIT - 120_000` fails it naming that row (285000, 82.47 s); and the
  scan not reading `stallLimit` fails the sample row and the measured-row test, and names 148 rows and 2 file defaults
  whose limit is then not a number. Not covered: the 141 s reading of the stall above (the owner decides); the 166 s
  stall of 4 December, before #223; the fixed waits under 23 s that #241 left, listed above; `tachyon.test.ts`'s 60 s,
  which bounds a start and a refused certificate together; and rows of the other packages (stall-limits-packages,
  below).
- Every package of the test matrix (stall-limits-packages). Windows server of run 48798520414 (branch perm17-part1, head
  43dce8e5) failed three rows: `trust-grant-install.test.ts` 'a revoke and a second grant while the first grant's
  package install waits ...', whose first grant's request hit the 10 s client limit (`ClientError: Transport: The
  operation timed out`, 11.92 s, ending 14:18:59 UTC), one second after the grant's activation events (14:18:48);
  `location-directory.test.ts`'s `beforeAll`, which runs git and starts the server process, at its 60 s (14:18:39 to
  14:19:39); and `trust-grant-install.test.ts` 'a grant while a global plugin's package install waits ...' against its
  30 s (81.96 s, ending 14:20:21). The job's trace (`trace-windows-server`) has C: under 10% idle with at least one
  request queued from 14:16:05 to 14:16:40 (36 samples) and from 14:17:13 to its last sample at 14:21:02, when the test
  step ended (228 samples, 0-4% idle, 1-18 queued; 7 queued and the processor at 2.7-17.7% from 14:18:49 to 14:19:39),
  while D: stayed 96% idle or more but for two samples (73.2% at 14:18:07, 85.6% at 14:20:26). `trace-processes.txt`
  shows MpSigStub.exe started at 14:16:37 by `mpam-fe_bd.exe`, which MpCmdRun started at 14:16:35, and that it read 1.43
  GB by the end of the job, though the job's first step had turned off real-time monitoring (`RealTimeProtectionEnabled:
  False`) and the scheduled signature update; the trace does not show that it caused the stall. The server and the other
  packages of `check.yml`'s test matrix had no stall limit: server, vscode, flow, ai, client, codemode, compat, plugin,
  protocol, schema, sdk, theme, util, http-recorder and simulation. Each now has one, by the formula of the entries
  above over its own slowest row in the Windows JUnit of the ten green runs 48769052246 to 48803840195, as the
  `--timeout` of its `test` script (and `test:timings` where it has one; client and sdk had 5 s, ai, theme,
  http-recorder and simulation 30 s, the others bun's 5 s): server 290 s (2 x (120 + 24.53),
  `trust-first-spellings.test.ts` 'every door that takes a folder ...'), vscode 310 s (2 x (120 + 32.85),
  `diff-review.test.ts` 'no server folders means text only'), flow 270 s (2 x (120 + 14.56), a `git-pointer.test.ts` T12
  row), ai 250 s (4.42 s), client 250 s (4.99 s), sdk 250 s (3.97 s), util 255 s (5.17 s), http-recorder 255 s (5.19 s),
  and codemode, compat, plugin, protocol, schema, theme and simulation 245 s (1.7 s at most). `fixture/runner-stall.ts`
  names the ones their rows use (`SERVER_STALL_LIMIT` and the rest) and lists all in `STALL_LIMIT`. Where a row that can
  start a program, or a file default, set a fixed limit below its package's, it now has the constant: 156 row limits
  (server 50, vscode 41, flow 37, sdk 20, util 4, client 3, simulation 1), 59 `setDefaultTimeout` calls (server 55,
  vscode 4), and the shared `SLOW` of `vcs-trust.test.ts` (90 s) and flow's `git-pointer.test.ts` (180 s).
  `row-limits.test.ts`, which holds each server file that builds a server to a default of at least 30 s, reads
  `SERVER_STALL_LIMIT`. flow's `runner-forms.test.ts` consent row took 82.53 s (run 48802602865), above flow's slowest,
  and has `stallLimit(82.53)`, 410 s, with its child's deadline 10 s under it (it had core's 285 s). The waits on a
  started program inside the rows are 10 s under the limit: the git and MCP waits of server `fs`, `vcs`, `vcs-trust` and
  `git-pointer-precheck`, and vscode's `orb` launches (`endpoint`, `program`), the kill timer of `ide-bridge`'s child
  and `trust-reference`'s wait for the hook's turn to end. The two `trust-grant-install.test.ts` rows that failed, and
  the third of their file, pin the order of the calls instead of a time (stall-228s, below). The rows' own limits were
  30 s. `tools/test/watchdog.ts`'s `LONGEST_ROW_LIMIT` has every package (server 290 s, vscode 310 s, flow 410 s, the
  others their stall limit); the serial packages keep no timings, so their files have the base deadline.
  `runner-stall-policy.test.ts` reads the packages from `check.yml`'s matrices and fails when one has no slowest row or
  limit, pins every limit to the formula and its number, fails a package whose `test` or `test:timings` script sets
  another `--timeout`, scans each package's rows in a row of its own (the longest, core and cli, took 3 s here), holds
  every package's files to the watchdog, and pins the `trust-grant-install.test.ts` rows to `SERVER_STALL_LIMIT` and to
  the order of their calls. Mutations: server's `--timeout 290000` at 5000 fails the default test and the server scan
  row, which names 20 server rows that take the default; a new server row that runs `git --version` with `{ timeout:
  5000 }` fails the server scan row naming it. The stall of this run, 228 s by its trace and longer than the 120 s these
  limits were built from, is now the measured stall (stall-228s, below), which also replaces every number above. Not
  covered: in-process waits the scan does not trace to a program (the server rows' readiness retries of 10 s and more
  that `row-limits.test.ts` holds, `trust-first-drain`'s waits for the model's request, `git-trust-change`'s waits on
  its held spawner).
- A stall of 228 s (stall-228s). The owner, 11 December, on the 228 s stall of run 48798520414 (stall-limits-packages,
  above), asked to stop Defender's update stub and to measure the limits again: "Both". The 228 s is the strict reading,
  counted as #247 counted its 120 s: 228 consecutive samples of `trace-windows-server`, 14:17:13 to 14:21:02 UTC, each
  with C: under 10% idle (0-4%) and at least one request queued (1-18), with none above it in between (typeperf wrote no
  sample for 2 of the 230 seconds). It is also a lower bound, as the trace ends with the test step at 14:21:02 with C:
  still at 0% idle; a stall of 36 s ended 32 s before it. `runnerStall.seconds` is 228, and every limit is twice the
  stall and its package's slowest green row, rounded up to 5 s, over the same rows as before (core, cli and tui from the
  ten green runs 48489115858 to 48510111811, the other packages from 48769052246 to 48803840195): core 500 s (2 x (228 +
  20.91) = 497.8), cli 500 s (495.6), tui 495 s (494.7), server 510 s (505.1), vscode 525 s (521.7), flow 490 s (485.1),
  ai 465 s (464.8), client 470 s (466.0), sdk 465 s (463.9), util 470 s (466.3), http-recorder 470 s (466.4), and
  codemode, compat, plugin, protocol, schema, theme and simulation 460 s (459.4 at most), in each package's `test` and
  `test:timings` scripts. Every `stallLimit` follows the formula, so each row that has one rose with it (cli
  `config-overlay-flags`' '--mcp-config naming a server ...' to 770 s, flow's consent row to 625 s). The cli rows whose
  own limits, 300 s, 360 s and 480 s, were above cli's limit and are below the new one now take it (48 rows: `add-dir`,
  `append-system-prompt`, `context-command`, `cost-command`, `input-file`, `overlay-continue-in-process`,
  `rewind-files`, `start-folder`, `trust-runs`, `trust-sessions`, `trust-workflows`, `usage-before-files`), and so does
  a core `rules-deadline` row that had 300 s (14.38 s at most); the 22 of them that were slower than cli's slowest row
  take the stall limit of their own time instead (`cost-command`, `trust-doors`, `trust-doors-workflows`,
  `trust-sessions`, `trust-workflows` and `trust`, 21.18 to 51 s, 2 x (228 + 51) = 558, so 560 s at most). The 240 s
  waits for an `orb` child to end inside the cli rows that now take cli's limit are 10 s under it (10 of them).
  `test/serial/directory-ready.test.ts` had a file default of 300 s and no measured time, as the serial run writes no
  JUnit: bun printed 50.77 to 63.33 s for it in the Windows core jobs of the ten runs 48769052246 to 48803840195, so it
  has `stallLimit(63.33)`, 585 s. The waits written as a stall limit minus 10 s, the `after-ready` starts and the shared
  named limits follow the constants, and the bounds that are the behaviour under test keep their values. The watchdog's
  `LONGEST_ROW_LIMIT` is now core 600 s (`rules-deadline`'s own 600 s), cli 770 s, tui 495 s, server 510 s, vscode 525
  s, flow 625 s and the others their stall limit, and `FILE_DEADLINE`, the base for a file with no timings entry, is ten
  minutes or the longest of those when that is longer: 770 s, so a new file, or one of a package that runs serially,
  outlasts its rows too. The longest deadline is cli `config-overlay-flags.test.ts`' on Windows, 2 x 446.72 + 770 =
  1,663.4 s, 1,217 s past its entry; on Linux 2 x 409.8 + 770 = 1,589.6 s, 1,180 s past it, and core's longest is
  `session-runner`'s on Windows, 891 s past its entry (`tool-shell`'s on Linux, 839 s). The longest jobs of the six
  green runs 48789807499 to 48822481224 took 22 minutes on Windows (core 2/3) and 18 on Linux (core), so a job with one
  hung file ends within about 38 minutes on Windows (cli 4/6: 18 + 20.3) and 35 on Linux (cli: 15 + 19.7), inside the 90
  and 45 minute job limits, which stay. A package that runs serially had no watchdog, as only a parallel run preloaded
  the heartbeat; with its default now at 460 to 490 s, a regression that hangs a few rows could reach the 45 minute
  Linux limit and leave a cancelled job with no report. A run in one process (`--serial`, or ORBIT_TEST_WORKERS=1) now
  gives each file a fresh module registry (`--isolate`) and preloads the heartbeat, so the watchdog stops a stuck file
  there as in a parallel run, and core's `test/serial` run has the heartbeat too. A run in one process names no timings
  file, so the watchdog now reads the platform's timings file of the folder the run starts in itself, and a file has the
  same deadline in one process as in several (cli's `config-overlay-flags.test.ts`, 446 to 461 s, would otherwise have
  had the base 770 s with `ORBIT_TEST_WORKERS=1`). Its files keep no timings and have the base deadline, 770 s: the
  longest serial jobs of those runs took 13.1 minutes on Windows (flow) and 4.2 on Linux (flow), so one hung file ends
  them within about 26 and 17 minutes. `test-runner-tools.test.ts` stops a stuck file of a serial run within the
  deadline, and `runner-stall-policy.test.ts` builds each package's runs from its test script, with one worker and with
  four, and fails when one lacks the heartbeat or a registry for each file. The three `trust-grant-install.test.ts` rows
  no longer time a call: the fake registry holds each request for the row's package until the row releases it, which it
  does only after the calls it is about have answered and the request is still open, and then answers 404 so the install
  fails at once. A call queued behind the install waits for a release that comes after it, so the row fails whatever the
  disk does, when the request or the row gives up. The client limits of 10 s are gone, and the rows are pinned to the
  order and to having no time limit of their own on a call. The install's fetch has a time limit and retries of its own
  (npm's `fetch-timeout`, 300 s, and `fetch-retries`, 2), which would give a held request up inside the row's 510 s and
  ask again, so a stall of 300 s or more would fail a correct product: the file sets `npm_config_fetch_timeout` to the
  row's limit and 60 s (npm reads 0 as 30 s) and `npm_config_fetch_retries` to 0, and each row asserts how many times
  its package was asked for and that exactly one request is still open. With no retry, the first row then saw two
  requests in about one run in three: two installs of one package at once, which is a product race and not a test
  artefact. `Npm` ran Arborist through `Effect.tryPromise` with no abort signal, so when the revoke ended the activation
  that was installing the package, the install's fiber was interrupted and its scope let go of the `npm-install:<dir>`
  lock while Arborist went on in the background with its request open, and the second grant's install took the lock and
  asked beside it (core's `npm.test.ts` 'Npm.add interrupted' shows it: an install interrupted while its request is
  held, then a second install of the package, found the first request still open in 10 runs of 10). It was not the
  lock's stale check: the second install took the lock at once, well inside its 60 s. `reify` now runs Arborist under
  `Effect.callback` and hands it the interruption's `AbortSignal`, which Arborist passes to every registry fetch (and
  pacote's options to @npmcli/git's spawn options, which no test pins). The interruption returns at once: the install
  folder's lock lives in a scope of its own, which an interrupted install hands to a fiber of the `Npm` service's scope
  (so the server's end ends it too). That fiber waits until Arborist has settled, or `Npm.SETTLE_LIMIT` has passed,
  removes the staging folder and lets go of the lock; at the bound it logs one line naming the folder. The bound is 600
  s. The abort stops the registry fetches, so npm's fetch timeout plays no part; what may go on is what the abort is not
  known to stop, a Git spec's clone (pacote passes the signal on to @npmcli/git's spawn options, but that it stops git
  is not verified) and Arborist's extraction and writes into the staging folder. Ten minutes holds the clone of a large
  plugin repository over a slow link and the extraction of its dependencies, so an install still running after it is
  stuck, not slow. Each install stages in a folder of its own, so a later install never meets the files of one still
  running. A second install of the package waits for the lock the bound and `Npm.LOCK_MARGIN` (60 s) together, 660 s, so
  it is let in when the bound lets go of the lock rather than giving up first, as EffectFlock's own 300 s wait would.
  'Npm.add interrupted' pins it with an install that ignores the abort: the interruption returns at once, the row's own
  request for the install folder's lock is refused while that install is unsettled, and the second install starts only
  after it settles; with a bound of 3 s and a margin of 2 s the lock is let go at the bound with its log line, and the
  second install, waiting for it, starts (each row: 10 runs of 10 pass, and the registry row as well). The first row now
  asserts exactly two requests, the first closed and the second open; with the old install it fails in 3 runs of 3, with
  both open. The Defender step of each Windows job (check.yml) still turned off real-time monitoring and the scheduled
  signature update in that run, and the engine still started MpCmdRun, a signature package and MpSigStub; the step now
  also sets the catch-up update off (`SignatureUpdateCatchupInterval 0`), file shares, of which the runner has none, as
  the only source of signatures (`SignatureFallbackOrder FileShares`), scheduled scans off, and ends a running MpCmdRun
  and signature package as well as MpSigStub; it leaves Defender's other scheduled tasks (cache maintenance, cleanup,
  verification) alone, as they are neither updates nor scans. Each part that Windows refuses costs one entry of its
  report line, and a second line reads back the settings and the update processes running. It is a mitigation; the
  limits are what hold a row through a stall. `ci-green-policy.test.ts` pins every part of the step's table and its text
  outside the table, and `runner-stall-policy.test.ts` pins the 228 s, every limit, the 22 rows and the serial file in
  its measured list, and the sample row's `stallLimit(80)`, 620 s. Mutations: cli's `--timeout 500000` at 280000 (the
  old limit) fails the default test and the cli scan row, which names every cli row that takes the default;
  `runnerStall.seconds` back at 120 fails the formula pins and the sample row; a `trust-workflows` row back at `480_000`
  fails the measured-row test; the Defender table without its MpCmdRun entry fails the Defender row; the grant queued
  behind the install (`plugins.awaitActivation` after `refresh` in the grant's handler) fails each of the three
  `trust-grant-install.test.ts` rows, when the client's own 360 s request limit ends the held grant (360.1 s, 360.0 s
  and 360.1 s; run whole, the watchdog stops the file at its 770 s deadline during the third row, so the third was run
  alone); `npm_config_fetch_retries` taken out fails the fetch pin; `reify` back on `Effect.tryPromise` without a signal
  fails 'Npm.add interrupted' (10 runs of 10) and the first `trust-grant-install.test.ts` row (3 of 3); an interruption
  that waits until the install settles fails the row whose interruption must return at once, at its limit; an install
  that lets go of its lock at once on interruption fails that row (the row takes the lock) and the bound row; and a lock
  wait of the margin alone fails the bound row, whose second install ends with `LockTimeoutError` before the bound; a
  run in one process that reads its timings only from `--timings=` fails the row whose file waits 2.5 s past a 1 s
  deadline that its 2 s entry extends; a run in one process without the heartbeat, or without `--isolate`, fails the
  package-runs row, the `testArgs` row and the serial watchdog row (which then names the first file, or stops nothing);
  a wait put back to `"10 seconds"` in `fs.test.ts` fails the waits row; and a block-style `- package: newpkg` in
  check.yml's matrix fails the formula row, the default row and the package-runs row. Not covered: a stall longer than
  the 228 s; whether the Defender settings take effect on the runner, which the step's second line and the next trace
  show.

## runner-c-busy

- Windows cli 5/6 of run 47346128474 (branch perm3-part1, head 62b147ac; its parent was green, and the head changes no
  code these rows run): `settings-flag.test.ts` failed at load, as its 8.3 probe, a `powershell.exe` asking a COM object
  for the root's short path, did not end within the 60 s of `run-program.ts`; two `standalone.test.ts` 'exits before it
  is ready' rows met their 30 s limit, because the `bun -e` child that only exits with a code had not ended; and the
  `server-process.test.ts` retention-switch row timed out at 96.6 s against its 60 s, so that worker's event loop had
  stopped for about 36 s. The three files take 94, 5.3 and 5.0 s in `packages/cli/test/timings.windows.json`. All of it
  happened in one spell of the runner's system disk: from 13:47:45 to 13:51:41 C: was at most 5 % idle in every sample,
  with up to 13 requests queued and 1.4 GB moved, while the processor ran at 3 to 9 % for most of the last two minutes;
  from 13:49:35 C: moved about 7 MB a second at 27 hard page reads a second, and D:, which holds the test folders and
  Bun, stayed idle. It is the longest such spell in the eight Windows traces kept so far (the next lasted 23 s). The
  samples do not say which process kept C: busy, so the trace now also keeps the processes still running at the end of
  the job, with what each read and wrote, and Defender's state (`trace-processes.txt` in the same artifact, `check.yml`,
  "Stop the runner trace"). Each Windows test job also writes, every 5 s, the eight processes that read and wrote the
  most bytes in those 5 s and the eight that took the most hard page faults (pages read from disk), with their PIDs
  (`trace-processes.csv` in the same artifact; `check.yml`, "Start the process trace"). A process's IO counts every
  read and write it asks for (files, network and devices), not the disk alone, and leaves out the pages it reads in a
  hard fault; Windows Defender's scanner shows under its own name, MsMpEng.exe. A rate needs a process in two samples
  in a row: a process first seen in a sample loses what it did before that sample, what a process does after its last
  sample is lost, and a process that lives less than about 5 s never appears, so a sample that lists little does not
  rule out many short-lived processes. The settings-flag probe now reads the root's short name from the shared fixture
  (`packages/core/test/fixture/short-name.ts`), as the TUI plugin-door row does since a PowerShell probe outlasted its
  30 s there, and the fixture asks kernel32 in the test's process, with no `cmd.exe` (server-load-timeouts); the 8.3
  row still runs, with a real short spelling (`ORE346~1` here, which resolves to the root). The standalone and
  server-process rows keep their limits.
- Windows cli 3/6 of run 47352319948 (head 8fdd008f): config.test.ts 'serializes migration and updates across
  processes' timed out at 30 s. It took 3.7, 4.3, 12.1 and 23.4 s on Windows in the four runs before (47330404087,
  47340437090, 47338942983, 47346128474). Its two `bun` children load the config module from source with the test's own
  environment, so each wrote Bun's transpiler cache (about 9 MB from cold) and Orbit's cache folder into the home, which
  on a Windows runner is on C:. They now keep both caches in the row's folder and share the run's transpiler cache
  (`sharedTranspilerCache()`); the row asserts that Orbit's cache folder is there (dropping the child's
  `XDG_CACHE_HOME` fails it). Here it took 1.7 to 2.4 s in 20 runs with 2 workers; the 30 s limit stays.
- The first run of the process sampler's pull request (run 47356261638, #221) failed three Windows jobs, each while C:
  was saturated and D: idle: core 2/3 `plugin/supervisor.test.ts` 'matches a target spelled with its 8.3 short name by
  the real path' (10.0 s against its 10 s limit, 14:54:31 to 14:54:41, with C: under 5% idle from 14:54:33 to 14:54:38
  at 34 to 42 MB/s), the same row that failed core 2/3 of run 47350782541; cli 5/6's `settings-flag.test.ts`
  short-path lookup again (started about 14:54:27, inside a C: stall from 14:54:19 to 14:55:28); and server
  `trust-grant-install.test.ts` 'a revoke and a second grant ...', whose client requests timed out (27.4 s, ending
  15:01:09, inside a C: stall from 15:00:44 to 15:01:09). That run's sampler read the Process performance counters,
  which never listed a bun process, so it named nothing; the sampler now reads every process's totals directly.
- That pull request's next run (47362911299) failed cli 3/6 `serializes migration and updates across processes` (30 s
  limit), the row that failed cli 3/6 of run 47352319948, and cli 2/6 'the start gate > the workers of one run share
  its slots ...' (60 s limit), each inside a C: stall. In cli 3/6's, from 15:29:25 to 15:30:48 (12.1 MB/s, a queue of
  up to 17, D: idle, the processor down to 0.5%, 100 page reads a second), the processes the sampler listed (the eight
  with the most bytes and the eight with the most hard faults) together read and wrote 0.5 MB/s and took 5 hard faults
  a second, so no listed process's own reads, writes or hard faults account for that C: traffic; processes the
  sampler cannot see (above) are not ruled out. In cli 2/6's, C: was at most 2.7% idle from 15:34:58 to 15:37:04 (14.4
  MB/s on average, up to 19 requests queued). Each sample's rates cover the 5 s before it. The sample at 15:34:58 had
  svchost.exe at 17.3 MB/s, while C: moved 1 to 45 MB/s in those seconds. The samples at 15:35:03, 15:35:08 and
  15:35:13 had MpSigStub.exe, Defender's signature updater, reading 15.1, 12.8 and 24.0 MB/s, while C: moved 12 to 32
  MB/s a second and 73 MB/s at 15:35:13, with 19 requests queued. The samples at 15:35:13 and 15:35:18 had Defender's
  engine, MsMpEng.exe, reading 10.8 and 14.2 MB/s (and writing 10.3 MB/s in the first). From 15:35:19 to 15:35:53 C:
  moved 12.4 MB/s on average while the listed processes together moved 0.5 to 2.1 MB/s in each sample. MsMpEng.exe
  read 16.8 and 13.7 MB/s again in the samples at 15:35:58 and 15:36:03, while C: moved 10 to 16 MB/s. From 15:36:04 to
  15:37:04 C: moved 8 to 18 MB/s a second, and the listed processes together moved 0.3 to 1.2 MB/s in every sample but
  two: one bun process read and wrote 208 MB/s in the sample at 15:36:43 and another 277 MB/s in the one at 15:36:59.
  Those two samples make up almost all of the two processes' averages over the stall (about 8 and 11 MB/s). They are
  far above anything C: moved in those seconds (at most 18 MB/s), and they fall with bursts on D: (111 to 116 MB/s from
  15:36:41 to 15:36:42, 237 and 115 MB/s at 15:36:55 and 15:36:56), so most of those bytes were not C: traffic.
- The CI-green policy test (`packages/core/test/ci-green-policy.test.ts`) pins the trace's process list and Defender
  state: each is read inside a `try` with `-ErrorAction Stop`, written to `trace-processes.txt` and uploaded beside
  `trace.csv`. It pins the sampler too: it starts before Bun is set up, it reads every process's totals with one
  `NtQuerySystemInformation` call keyed by PID and start time, it writes the eight busiest by bytes and by hard faults
  every 5 s, and `trace-processes.csv` is uploaded with the other two. Its launch, its wait and its stop are pinned as
  exact text: the launch writes and starts it in the background inside one `try` that leaves one warning on failure
  and ends with 0; the tests start once it has written its header, has ended or 60 s have passed; and the stop ends
  only the process at the saved PID whose command line names its script, and ends with 0.
