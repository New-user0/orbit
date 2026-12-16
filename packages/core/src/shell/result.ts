export * as ShellResult from "./result.js"

import type { Shell } from "@orbit/schema/shell"
import { Duration } from "effect"
import { ShellStall } from "./stall.js"
import { ModelText } from "../session/model-text.js"

export type Result = {
  info: Shell.Info
  /** The head of the output; `truncated` when the file holds more than the head. A size kill's notice comes first. */
  capture: { output: string; truncated: boolean } | undefined
  /** Killed because its output passed the background limit. */
  capped?: true
  /** Killed because the run that started it ended: nothing reports it. */
  abandoned?: true
}

type Output = { output: string; truncated: boolean; exit?: number; signal?: string; timeout?: boolean }

const missing = "Shell command output is no longer available."
export const unavailable: Shell.Output = {
  output: missing,
  cursor: Buffer.byteLength(missing),
  size: Buffer.byteLength(missing),
  truncated: false,
}

export function output(result: Result): Output {
  return {
    output: result.capture?.output ?? unavailable.output,
    truncated: result.capture?.truncated ?? false,
    ...(result.info.exit !== undefined ? { exit: result.info.exit } : {}),
    ...(result.info.signal !== undefined ? { signal: result.info.signal } : {}),
    ...(result.info.status === "timeout" ? { timeout: true } : {}),
  }
}

export function notice(output: Pick<Output, "exit" | "signal" | "timeout">) {
  if (output.timeout) return "Timed out before completion"
  if (output.signal !== undefined) return `Killed by ${output.signal}`
  if (output.exit !== undefined && output.exit !== 0) return `Exited with code ${output.exit}`
}

/** Why a command that left the foreground was killed. Holds only a number. */
export function sizeNotice(limit: number) {
  const [value, unit] =
    limit >= 1024 ** 3
      ? [limit / 1024 ** 3, "GB"]
      : limit >= 1024 ** 2
        ? [limit / 1024 ** 2, "MB"]
        : [limit / 1024, "KB"]
  return `The background command wrote more than ${Number(value.toFixed(1))} ${unit} to its output file, so Orbit ended it.`
}

/** The line of a notice that names the file holding output that did not fit. Holds only a path. */
export function savedNotice(file: string) {
  return ModelText.orbit`The output did not fit in this message; all of it is in ${ModelText.block("environment", file, "line")}`
}

/** Why a foreground command that was still running came back as a background one. Holds only a number. */
export function deadlineNotice(budget: number) {
  return `The command was still running after ${budget} ms, so it keeps running in the background instead of being stopped. Use TaskStop with this shell ID to stop it.`
}

/** The text of a notice that a background command seems to wait for an answer. Holds the output tail and the shell ID. */
export function stallNotice(input: { shellID: string; tail: string }) {
  return ModelText.join(
    [
      ModelText.orbit`The command has printed nothing new for ${Duration.toSeconds(ShellStall.QUIET)} seconds and its last line looks like a question. Commands run with no input, so it cannot be answered.`,
      ModelText.orbit`The output ends with:\n${ModelText.block("tool_result", input.tail)}`,
      ModelText.orbit`It is probably blocked on that prompt. Stop it with TaskStop and shell ID ${ModelText.block("command", input.shellID, "line")}, then run it again with the answer supplied in the command (for example piped in) or with its non-interactive option.`,
    ],
    ModelText.orbit`\n\n`,
  )
}

export function metadata(output: Output) {
  return {
    truncated: output.truncated,
    ...(output.exit !== undefined ? { exit: output.exit } : {}),
    ...(output.signal !== undefined ? { signal: output.signal } : {}),
    ...(output.timeout !== undefined ? { timeout: output.timeout } : {}),
  }
}

export function notification(input: {
  shellID: string
  jobID?: string
  command: string
  state: "completed" | "cancelled" | "error" | "waiting"
  text: ModelText.Text
  output?: Output
}) {
  return {
    text: ModelText.orbit`<shell id="${ModelText.block("command", input.jobID ?? input.shellID, "line")}" state="${ModelText.block("command", input.state, "line")}" command="${ModelText.block("command", input.command)}">\n${input.text}\n</shell>`,
    metadata: {
      source: "shell",
      shellID: input.shellID,
      ...(input.jobID !== undefined ? { jobID: input.jobID } : {}),
      state: input.state,
      ...(input.output ? metadata(input.output) : {}),
    },
  }
}

export function userNotification(result: Result) {
  const captured = output(result)
  const status =
    result.info.status === "killed"
      ? "Cancelled"
      : captured.exit === 0
        ? undefined
        : (notice(captured) ?? "Exited with code unknown")
  const message = notification({
    shellID: result.info.id,
    command: result.info.command,
    state: result.info.status === "killed" ? "cancelled" : "completed",
    // Output that did not fit names the kept file, as a moved command's notice does.
    text: ModelText.join(
      [
        ...(captured.output ? [ModelText.block("tool_result", captured.output)] : []),
        ...(status ? [ModelText.block("tool_result", status)] : []),
        ...(captured.truncated ? [savedNotice(result.info.file)] : []),
      ],
      ModelText.orbit`\n\n`,
    ),
    output: captured,
  })
  // The command is kept in metadata so the lowering can look for the reasoning keyword in what the person typed.
  return {
    text: ModelText.orbit`The following shell command was executed by the user:\n${message.text}`,
    metadata: { ...message.metadata, origin: "user", command: result.info.command },
  }
}
