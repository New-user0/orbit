import { describe, expect } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { FileAccess } from "@orbit/core/file-access"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { ShellGuard } from "@orbit/core/shell/guard"
import { it } from "./lib/effect"
import { agent, ask, directoriesDocument, layout, provide, seed, sessionID, slash } from "./lib/working-directories"

// permissions-6-p1 (T11): the shell's folder question meets the working directories as the file tools' does. The reference
// checks the path arguments of a command against its working set and lets `cd` into one, so a command that runs in a
// working directory or names a file in one asks nothing about the folder. Unlike the memory folder's allow, the allow of a
// working directory decides the shell's question (`AssertInput.shell`).

const noHost = PowerShellParse.Service.of({ parse: () => Effect.succeed({ valid: false, reason: "no-host" }) })

describe("the shell in a working directory", () => {
  // Mutation: leave the working allows out of a request marked `shell` (the workdir and argument rows ask).
  it.live("shell workdir and path arguments in a working directory are not asked about", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        const access = yield* FileAccess.Service
        // The folder question of `command` run in `cwd`, as the shell tool asks it.
        const folder = (command: string, cwd: string) =>
          Effect.gen(function* () {
            const prepared = yield* ShellGuard.prepare({
              command,
              shell: "sh",
              cwd: yield* access.resolve({ path: cwd, kind: "directory" }),
              env: {},
              portable: true,
              base: { sessionID, agent },
            })
            if (prepared.external === undefined) return "none"
            return yield* ask(prepared.external)
          }).pipe(Effect.provideService(PowerShellParse.Service, noHost))
        return {
          workdir: yield* folder("cat a.txt", l.working),
          argument: yield* folder(`cat ${slash(path.join(l.working, "a.txt"))}`, l.project),
          // Control: a folder outside every working directory is asked about, as a workdir and as an argument.
          "outside workdir": yield* folder("cat a.txt", l.outside),
          "outside argument": yield* folder(`cat ${slash(path.join(l.outside, "a.txt"))}`, l.project),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({
        workdir: "allow",
        argument: "allow",
        "outside workdir": "ask",
        "outside argument": "ask",
      })
    }),
  )
})
