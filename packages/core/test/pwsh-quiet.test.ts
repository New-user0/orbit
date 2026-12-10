import { expect, setDefaultTimeout } from "bun:test"
import { Effect } from "effect"
import { PersistentPty } from "../src/persistent-pty"
import { Pty } from "../src/pty"
import { ShellSelect } from "../src/shell/select"
import { withoutPwshSettings } from "./fixture/pwsh-quiet"
import { it } from "./lib/effect"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// PowerShell 7 sends usage data and checks for a release unless told not to, and Orbit makes no network calls of its own,
// so each door that starts a shell adds these for pwsh. The doors that start one have rows of their own beside their
// other environment rows (config/env-shell, pty/pty-session, plugin/lifecycle-hooks, config/command-shell); the
// persistent terminal's request is decided here, because its daemon is a separate program.
const quiet = { POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" }
const windows = process.platform === "win32" ? it.live : it.live.skip
const pwsh = process.platform === "win32" ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe" : "/usr/bin/pwsh"

it.live("pwsh gets the defaults, and another shell gets none", () =>
  withoutPwshSettings(
    Effect.sync(() => {
      expect(ShellSelect.quiet(pwsh)).toEqual(quiet)
      expect(ShellSelect.quiet("pwsh")).toEqual(quiet)
      for (const other of ["/bin/bash", "sh", "cmd.exe", "powershell", "/opt/pwsh-tools/bin/zsh"])
        expect(ShellSelect.quiet(other)).toEqual({})
    }),
  ),
)

it.live("a value any of the environments sets is left to it", () =>
  withoutPwshSettings(
    Effect.sync(() => {
      expect(ShellSelect.quiet(pwsh, { POWERSHELL_TELEMETRY_OPTOUT: "0" })).toEqual({ POWERSHELL_UPDATECHECK: "Off" })
      expect(ShellSelect.quiet(pwsh, {}, { POWERSHELL_UPDATECHECK: "Default" })).toEqual({ POWERSHELL_TELEMETRY_OPTOUT: "1" })
      // A name with no value is not set.
      expect(ShellSelect.quiet(pwsh, { POWERSHELL_TELEMETRY_OPTOUT: undefined })).toEqual(quiet)
    }),
  ),
)

windows("on Windows a name set in another case counts as set", () =>
  withoutPwshSettings(
    Effect.sync(() => {
      expect(ShellSelect.quiet(pwsh, { powershell_telemetry_optout: "0" })).toEqual({ POWERSHELL_UPDATECHECK: "Off" })
    }),
  ),
)

// The terminal itself also has a row with a program named pwsh (pty/pty-session), but bun-pty passes the process's own
// environment on as well, so on a machine that sets these variables that row passes whatever Orbit adds.
it.live("a terminal of pwsh gets the defaults under the process's, the settings' and the caller's values", () =>
  withoutPwshSettings(
    Effect.sync(() => {
      const of = (program: string, base: Record<string, string>, settings: Record<string, string>, caller: Record<string, string>) => {
        const env = Pty.environment(program, base, settings, caller)
        return ["POWERSHELL_TELEMETRY_OPTOUT", "POWERSHELL_UPDATECHECK"].map((name) => (name in env ? env[name] : undefined))
      }
      expect(of(pwsh, {}, {}, {})).toEqual(["1", "Off"])
      expect(of(pwsh, { POWERSHELL_TELEMETRY_OPTOUT: "0" }, {}, {})).toEqual(["0", "Off"])
      expect(of(pwsh, {}, { POWERSHELL_TELEMETRY_OPTOUT: "0" }, {})).toEqual(["0", "Off"])
      expect(of(pwsh, {}, {}, { POWERSHELL_UPDATECHECK: "Default" })).toEqual(["1", "Default"])
      expect(of("/bin/bash", {}, {}, {})).toEqual([undefined, undefined])
    }),
  ),
)

it.live("a persistent terminal of pwsh asks its daemon for the defaults under the caller's own values", () =>
  withoutPwshSettings(
    Effect.sync(() => {
      expect(PersistentPty.terminalEnvironment(pwsh, { TERM: "xterm-256color" })).toEqual({ ...quiet, TERM: "xterm-256color" })
      expect(PersistentPty.terminalEnvironment(pwsh, { POWERSHELL_TELEMETRY_OPTOUT: "0" })).toEqual({
        POWERSHELL_TELEMETRY_OPTOUT: "0",
        POWERSHELL_UPDATECHECK: "Off",
      })
      expect(PersistentPty.terminalEnvironment("/bin/bash", { TERM: "xterm-256color" })).toEqual({ TERM: "xterm-256color" })
    }),
  ),
)

it.live("a value in Orbit's own environment wins, as the daemon passes it on", () =>
  withoutPwshSettings(
    Effect.gen(function* () {
      process.env.POWERSHELL_TELEMETRY_OPTOUT = "0"
      expect(PersistentPty.terminalEnvironment(pwsh, {})).toEqual({ POWERSHELL_UPDATECHECK: "Off" })
    }).pipe(Effect.ensuring(Effect.sync(() => delete process.env.POWERSHELL_TELEMETRY_OPTOUT))),
  ),
)
