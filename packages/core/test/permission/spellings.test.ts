import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs"
import path from "path"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { shortPath } from "../fixture/short-name"
import { runProgram } from "../fixture/run-program"
import { stallLimit } from "../fixture/runner-stall"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { fromDocument, native, replace, rooted, step, token, tokenFiles } from "../lib/path-rules"
import { rule, runner, slashed, type Runner } from "../lib/permission-runner"
import { describeSpellingTable } from "./spelling-table"

// permissions-3a-p2 (§4.0 P13, P15 and P17, §4.2, §5 tests 11, 12, 14 and 15): the first slice of the spelling table
// (`spelling-table.ts`, test 11), and the session folder, own-folder and mapped-drive spellings.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository and makes several steps: its slowest row took 40.21 s on Windows.
setDefaultTimeout(stallLimit(40.21))

const windows = process.platform === "win32"

describeSpellingTable(0, 4)

// A native and a legacy rule of `effect` for Read of one absolute place.
const both = (s: Runner, place: string, effect: Permission.Effect) => [
  native("Read", rooted(place), effect, fromDocument("user", path.join(s.config, "orbit.json"))),
  rule("Read", slashed(place), effect),
]

// What a Read of `file` came to with `rules` added after the agent's own, in a step of its own; the rules last as long
// as the step. The file gets new text and the call a new ID each time: a result is found by its call's ID in the
// history, and a read of unchanged text is only the note that it is unchanged.
const readWith = (s: Runner, rules: ReadonlyArray<Permission.Rule>, file: string, marker: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* replace(s, () => true, rules)
      const id = `read-${(yield* s.requests).length}`
      fs.writeFileSync(path.isAbsolute(file) ? file : path.join(s.directory, file), `${marker}\n${id}\n`)
      return (yield* step(s, [{ id, name: "Read", input: { file_path: file }, marker }]))[id]!
    }),
  )

// A drive letter this machine has free, for `subst` and a mapped drive.
const freeDrive = Effect.sync(() => [..."QRSTUVWXYZ"].find((letter) => !fs.existsSync(`${letter}:\\`))).pipe(
  Effect.flatMap((letter) =>
    letter === undefined ? Effect.die("no free drive letter") : Effect.succeed(`${letter}:`),
  ),
)

// For each row: every deny is tried alone, and each must refuse; with none the file is read.
const refusedByEach = (s: Runner, places: ReadonlyArray<readonly [string, string]>, file: string, marker: string) =>
  Effect.gen(function* () {
    const seen = [["control", "none", yield* readWith(s, [], file, marker)]]
    for (const [name, place] of places)
      for (const item of both(s, place, "deny"))
        seen.push([name, item.origin?.syntax ?? "legacy", yield* readWith(s, [item], file, marker)])
    return seen
  })

describe("permissions-3a test 12: a session started through another spelling of its folder (§4.2, P13, FU-M3-058)", () => {
  // The model reads `secret.txt` by the path relative to the session folder, as a model does. A deny written for the file
  // under the folder's real spelling (R1, R3, R5, R7) and one written under the spelling the session started with (R2,
  // R4, R6, R8) both refuse it, in the native and the legacy syntax; the control with no deny reads it.
  //
  // On the base a relative resource is tried against the session folder as spelled (`resolved()`), and a lead is only
  // what `ProjectTrust.leads` gives, which keeps an 8.3 name and a `subst` drive. Mutation (§5 test 12): keep `resolved()`
  // against the spelled folder only; R1, R3, R5 and R7 must fail.
  const SESSION = "repo/session-folder-long"
  const marker = token(`${SESSION}/secret.txt`)
  const files = tokenFiles([`${SESSION}/secret.txt`])
  const expectAll = (seen: ReadonlyArray<ReadonlyArray<string>>) =>
    expect(seen).toEqual(seen.map((item) => [item[0]!, item[1]!, item[0] === "control" ? "ran" : "refused"]))

  it.live("a junction, a link on POSIX: a deny for either spelling refuses (R1, R2)", () =>
    Effect.gen(function* () {
      const s = yield* runner({ files, links: { alias: SESSION }, directory: "alias" })
      const real = fs.realpathSync.native(path.join(s.root, ...SESSION.split("/")))
      expectAll(
        yield* refusedByEach(
          s,
          [
            ["real (R1)", path.join(real, "secret.txt")],
            ["spelled (R2)", path.join(s.root, "alias", "secret.txt")],
          ],
          "secret.txt",
          marker,
        ),
      )
    }),
  )

  // A symbolic link to a folder: the runner makes a junction on Windows, so this row is the POSIX one; on Windows the
  // junction row stands for it.
  ;(windows ? it.live.skip : it.live)("a symbolic link: a deny for either spelling refuses (R3, R4)", () =>
    Effect.gen(function* () {
      const s = yield* runner({ files, links: { symbolic: SESSION }, directory: "symbolic" })
      expect(fs.lstatSync(path.join(s.root, "symbolic")).isSymbolicLink()).toBe(true)
      const real = fs.realpathSync.native(path.join(s.root, ...SESSION.split("/")))
      expectAll(
        yield* refusedByEach(
          s,
          [
            ["real (R3)", path.join(real, "secret.txt")],
            ["spelled (R4)", path.join(s.root, "symbolic", "secret.txt")],
          ],
          "secret.txt",
          marker,
        ),
      )
    }),
  )

  // The first short name a fresh folder gives `session-folder-long`; the row checks it is the name the disk has, so it
  // fails visibly on a volume that makes no 8.3 names.
  ;(windows ? it.live : it.live.skip)("an 8.3 short name: a deny for either spelling refuses (R5, R6)", () =>
    Effect.gen(function* () {
      const s = yield* runner({ files, directory: "repo/SESSIO~1" })
      const real = fs.realpathSync.native(path.join(s.root, ...SESSION.split("/")))
      expect(path.basename(shortPath(real) ?? "")).toBe("SESSIO~1")
      expectAll(
        yield* refusedByEach(
          s,
          [
            ["real (R5)", path.join(real, "secret.txt")],
            ["spelled (R6)", path.join(s.root, "repo", "SESSIO~1", "secret.txt")],
          ],
          "secret.txt",
          marker,
        ),
      )
    }),
  )

  // A drive made from a folder with `subst`, made before the server starts so that the session starts on it.
  ;(windows ? it.live : it.live.skip)("a drive made with subst: a deny for either spelling refuses (R7, R8)", () =>
    Effect.gen(function* () {
      const own = (yield* tmpdirScoped()).path
      fs.mkdirSync(path.join(own, "session-folder-long"))
      const drive = yield* freeDrive
      expect((yield* Effect.promise(() => runProgram(["subst", drive, own]))).exitCode).toBe(0)
      yield* Effect.addFinalizer(() => Effect.promise(() => runProgram(["subst", drive, "/D"])))
      const s = yield* runner({ files, directory: `${drive}\\session-folder-long` })
      const real = fs.realpathSync.native(path.join(own, "session-folder-long"))
      expectAll(
        yield* refusedByEach(
          s,
          [
            ["real (R7)", path.join(real, "secret.txt")],
            ["spelled (R8)", `${drive}\\session-folder-long\\secret.txt`],
          ],
          "secret.txt",
          marker,
        ),
      )
    }),
  )
})

describe("permissions-3a test 14: own-folder spellings are computed from the place (P17, FU-M3-335)", () => {
  // Orbit's config folder is spelled `cfg`, a link to `realcfg`, and the session starts in `realcfg`, so a file there is
  // the config folder's under its real name. A deny the person wrote for the file under the config folder's own spelling
  // (`cfg/secret.txt`) must refuse a Read of it by the path relative to the session folder. `respelled()` writes a
  // place of Orbit's real folder under its spelling; on the base it does so from the raw resource, which `path.relative`
  // resolves against `process.cwd()` (the package folder here, not the session folder), so the relative resource has
  // no respelling and the read runs. Mutation: restore `path.relative(folder, resource)`; the deny rows must fail.
  it.live("a deny for the config folder's spelling refuses a relative read in its real folder", () =>
    Effect.gen(function* () {
      const marker = token("realcfg/secret.txt")
      const s = yield* runner({
        files: tokenFiles(["realcfg/secret.txt"]),
        links: { cfg: "realcfg" },
        config: "cfg",
        directory: "realcfg",
      })
      expect(path.resolve(process.cwd())).not.toBe(path.resolve(s.directory))
      const seen = yield* refusedByEach(s, [["spelled", path.join(s.root, "cfg", "secret.txt")]], "secret.txt", marker)
      expect(seen).toEqual([
        ["control", "none", "ran"],
        ["spelled", "native", "refused"],
        ["spelled", "legacy", "refused"],
      ])
    }),
  )
})

describe("permissions-3a test 15: a mapped drive and a bind mount are ordinary paths (P15, D9, FU-M3-003)", () => {
  // The reference follows links and the real path only, so a drive mapped to a share, or a folder bound onto another, is
  // a path of its own: a deny written for the drive's spelling refuses a read through it, and a deny written only for
  // the share, or for the folder that is bound, does not reach it. The file is outside the project, whose folder
  // question the session's own rule allows, so only the Read rules decide.
  const outside = [rule("external_directory", "*", "allow")]

  ;(windows ? it.live : it.live.skip)("a drive mapped to a share: the drive's deny refuses, the share's does not", () =>
    Effect.gen(function* () {
      const marker = token("outside/secret.txt")
      const s = yield* runner({ files: tokenFiles(["outside/secret.txt"]), permissions: outside })
      const file = fs.realpathSync.native(path.join(s.root, "outside", "secret.txt"))
      const drive = yield* freeDrive
      const share = `\\\\localhost\\${file.slice(0, 1)}$`
      const mapped = yield* Effect.promise(() => runProgram(["net", "use", drive, share, "/persistent:no"]))
      expect([mapped.exitCode, mapped.stderr.toString()]).toEqual([0, ""])
      yield* Effect.addFinalizer(() => Effect.promise(() => runProgram(["net", "use", drive, "/delete", "/y"])))
      const spelled = `${drive}\\${file.slice(3)}`
      const seen = [["control", "none", yield* readWith(s, [], spelled, marker)]]
      for (const item of both(s, spelled, "deny"))
        seen.push(["drive", item.origin?.syntax ?? "legacy", yield* readWith(s, [item], spelled, marker)])
      for (const item of both(s, `${share}\\${file.slice(3)}`, "deny"))
        seen.push(["share", item.origin?.syntax ?? "legacy", yield* readWith(s, [item], spelled, marker)])
      expect(seen).toEqual([
        ["control", "none", "ran"],
        ["drive", "native", "refused"],
        ["drive", "legacy", "refused"],
        ["share", "native", "ran"],
        ["share", "legacy", "ran"],
      ])
    }),
  )

  // `mount --bind` needs `CAP_SYS_ADMIN`. The test user is not root, so the row mounts through `sudo -n`, which GitHub's
  // Linux runners allow without a password. A host that refuses it (tools/linux-test's container has no sudo) says so
  // and stops, as §5 test 15 allows; on CI a refusal fails the row, so it never passes there without checking.
  ;(process.platform === "linux" ? it.live : it.live.skip)(
    "a folder bound onto another: the bound spelling's deny refuses, the source's does not",
    () =>
      Effect.gen(function* () {
        const marker = token("outside/secret.txt")
        const s = yield* runner({ files: tokenFiles(["outside/secret.txt"]), permissions: outside })
        const bound = path.join(s.root, "bound")
        fs.mkdirSync(bound)
        const sudo = Bun.which("sudo")
        const mounted =
          sudo === null
            ? { exitCode: 1, stderr: "sudo is not installed" }
            : yield* Effect.promise(() =>
                runProgram([sudo, "-n", "mount", "--bind", path.join(s.root, "outside"), bound]),
              )
        if (mounted.exitCode !== 0 && process.env.CI !== "true") {
          console.warn(`skipped: mount --bind is not allowed here (${mounted.stderr.toString().trim()})`)
          return
        }
        expect([mounted.exitCode, mounted.stderr.toString()]).toEqual([0, expect.any(String)])
        // A lazy unmount detaches the folder even while the server still holds something under it, so the scope's
        // removal of the temporary folder never meets a busy mount.
        yield* Effect.addFinalizer(() => Effect.promise(() => runProgram([sudo!, "-n", "umount", "--lazy", bound])))
        const spelled = path.join(bound, "secret.txt")
        const seen = [["control", "none", yield* readWith(s, [], spelled, marker)]]
        for (const item of both(s, spelled, "deny"))
          seen.push(["bound", item.origin?.syntax ?? "legacy", yield* readWith(s, [item], spelled, marker)])
        for (const item of both(s, path.join(s.root, "outside", "secret.txt"), "deny"))
          seen.push(["source", item.origin?.syntax ?? "legacy", yield* readWith(s, [item], spelled, marker)])
        expect(seen).toEqual([
          ["control", "none", "ran"],
          ["bound", "native", "refused"],
          ["bound", "legacy", "refused"],
          ["source", "native", "ran"],
          ["source", "legacy", "ran"],
        ])
      }),
  )
})
