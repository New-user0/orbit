import { expect, test } from "bun:test"
import { ChildProcess } from "effect/unstable/process"
import { CommandSummary } from "@orbit/util/command-summary"

// Class 8: what an error, a run result or a log line above Debug says about a started command names each program and how
// many arguments it had, never the arguments, and a program started with none is named alone.
test.each([
  ["no arguments", ChildProcess.make("git", []), "git"],
  ["one argument", ChildProcess.make("git", ["status"]), "git (1 argument)"],
  ["several arguments", ChildProcess.make("git", ["log", "-1", "--oneline"]), "git (3 arguments)"],
  [
    "a piped command",
    ChildProcess.make("git", ["log"]).pipe(ChildProcess.pipeTo(ChildProcess.make("grep", ["fix", "-i"]))),
    "git (1 argument) | grep (2 arguments)",
  ],
] as const)("%s", (_, command, summary) => {
  expect(CommandSummary.summarize(command)).toBe(summary)
})
