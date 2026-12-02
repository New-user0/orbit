import type { ChildProcess } from "effect/unstable/process"

/**
 * What an error, a run result or a log line above Debug says about a started command: each program and how many
 * arguments it had, never the arguments. An argument can be the text of a command that was declined or never runs (the
 * PowerShell parse script, a hook's shell command, a formatter's command from a folder's config), and what is logged can
 * reach a configured OTLP endpoint, so the arguments are logged only at Debug (class 8).
 */
export function summarize(command: ChildProcess.Command): string {
  if (command._tag === "StandardCommand") return program(command.command, command.args.length)
  return `${summarize(command.left)} | ${summarize(command.right)}`
}

export function program(name: string, argc: number) {
  if (argc === 0) return name
  return `${name} (${argc} ${argc === 1 ? "argument" : "arguments"})`
}

export * as CommandSummary from "./command-summary.js"
