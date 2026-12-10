import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { FileAccess } from "@orbit/core/file-access"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { ShellGuard } from "@orbit/core/shell/guard"
import { it } from "./lib/effect"
import { agent, ask, directoriesDocument, layout, provide, seed, sessionID, slash } from "./lib/working-directories"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// permissions-6-p1 (T11): the shell's folder question meets the working directories as the file tools' does. The reference
// checks the path arguments of a command against its working set and lets `cd` into one, so a command that runs in a
// working directory or names a file in one asks nothing about the folder. Unlike the memory folder's allow, the allow of a
// working directory decides the shell's question (`AssertInput.shell`).

const noHost = PowerShellParse.Service.of({ parse: () => Effect.succeed({ valid: false, reason: "no-host" }) })

// The folder question of `command` run in `cwd`, as the shell tool asks it.
const folder = (command: string, cwd: string) =>
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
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

describe("the shell in a working directory", () => {
  // Mutation: leave the working allows out of a request marked `shell` (the workdir and argument rows ask).
  it.live("shell workdir and path arguments in a working directory are not asked about", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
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

// Added by fix round 2 of permissions-6-p1 (class 4, the place side). Outside Windows `working\x` is a folder beside the
// working directory `working`, and the shell's folder question asks about it, as a workdir and as a path argument, as it
// does for a file tool. Control: `working/x` is a folder of the working directory. Mutations: check only the leads in
// `decide.contained`, or slash a resource outside Windows in `FileAccess` (each makes the sibling rows allow).
describe.skipIf(process.platform === "win32")("the shell beside a working directory named with a backslash", () => {
  it.live("asks about a sibling whose name is the working directory's and a backslash", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const sibling = `${l.working}\\x`
      yield* Effect.promise(async () => {
        await fs.mkdir(sibling)
        await fs.writeFile(path.join(sibling, "a.txt"), "beside")
        await fs.mkdir(path.join(l.working, "x"))
        await fs.writeFile(path.join(l.working, "x", "a.txt"), "inside")
      })
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          workdir: yield* folder("cat a.txt", sibling),
          argument: yield* folder(`cat '${path.join(sibling, "a.txt")}'`, l.project),
          "inside workdir": yield* folder("cat a.txt", path.join(l.working, "x")),
          "inside argument": yield* folder(`cat ${path.join(l.working, "x", "a.txt")}`, l.project),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({
        workdir: "ask",
        argument: "ask",
        "inside workdir": "allow",
        "inside argument": "allow",
      })
    }),
  )
})
