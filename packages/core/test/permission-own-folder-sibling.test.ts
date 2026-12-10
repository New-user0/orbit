import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { Agent } from "@orbit/core/agent"
import { FileAccess } from "@orbit/core/file-access"
import { PlanMode } from "@orbit/core/plan-mode"
import { PlanPlugin } from "@orbit/core/plugin/plan"
import { PowerShellParse } from "@orbit/core/shell/powershell-parse"
import { ShellGuard } from "@orbit/core/shell/guard"
import { Global } from "@orbit/util/global"
import { it } from "./lib/effect"
import { agent, answer, ask, layout, provide, seed, sessionID, type Layout } from "./lib/working-directories"
import { agentHost, host } from "./plugin/host"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// Added by re-plan round 3 of permissions-6-p1 (class 4, the place side). Every allow Orbit writes for a folder is a
// wildcard, `<folder>/*`, and a wildcard reads a `\` as a separator. Outside Windows `<folder>\x` is a folder beside the
// folder, so each such allow is held to its folder (`Agent.heldFolders`) and decides only a place in it. Round 2 covered
// the working directories, the scratchpad, the saved results and the memory folder (their own test files); these rows
// are the rest of the class: Orbit's temporary, config and shell-output folders, and the Plan agent's folder, through the
// file tools' folder question, an edit, and the shell's folder question. Each sibling row has a control row inside the
// folder. Mutations: make `own` mark a rule without `held` (the tmp, config and shell-output sibling rows allow), push
// Plan's allows without `Agent.held` (the Plan sibling rows allow), or let `decide.contained` check only the leads (every
// sibling row allows).

const noHost = PowerShellParse.Service.of({ parse: () => Effect.succeed({ valid: false, reason: "no-host" }) })

// The folder question of `command` run in the project, as the shell tool asks it.
const shellQuestion = (l: Layout, command: string) =>
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const prepared = yield* ShellGuard.prepare({
      command,
      shell: "sh",
      cwd: yield* access.resolve({ path: l.project, kind: "directory" }),
      env: {},
      portable: true,
      base: { sessionID, agent },
    })
    if (prepared.external === undefined) return "none"
    return yield* ask(prepared.external)
  }).pipe(Effect.provideService(PowerShellParse.Service, noHost))

// What an edit of `file` is answered, as the Edit tool asks it.
const edit = (file: string) =>
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const target = yield* access.resolve({ path: file })
    return yield* ask({
      action: "Edit",
      resources: [target.resource],
      ...FileAccess.leadsOf([target]),
      sessionID,
      agent,
    })
  })

// Makes each file with its folders.
const write = (files: readonly string[]) =>
  Effect.promise(() =>
    Promise.all(
      files.map(async (file) => {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, "x")
      }),
    ),
  )

describe.skipIf(process.platform === "win32")(
  "a folder beside one of Orbit's own, named as it is and a backslash",
  () => {
    it.live("is asked about, while a place inside the folder is not", () =>
      Effect.gen(function* () {
        const l = yield* layout
        const shell = path.join(l.data, "shell")
        yield* write([
          `${l.tmp}\\x/a.txt`,
          path.join(l.tmp, "x", "a.txt"),
          `${l.config}\\x/a.txt`,
          path.join(l.config, "x", "a.txt"),
          `${shell}\\x/s1/a.txt`,
          path.join(shell, "s1", "a.txt"),
        ])
        const decided = yield* Effect.gen(function* () {
          yield* seed(l)
          return {
            "tmp sibling": yield* answer(`${l.tmp}\\x/a.txt`),
            "tmp sibling not yet made": yield* answer(`${l.tmp}\\y/new.txt`),
            "tmp inside": yield* answer(path.join(l.tmp, "x", "a.txt")),
            "config sibling": yield* answer(`${l.config}\\x/a.txt`),
            "config sibling not yet made": yield* answer(`${l.config}\\y/new.txt`),
            "config inside": yield* answer(path.join(l.config, "x", "a.txt")),
            "shell output sibling": yield* answer(`${shell}\\x/s1/a.txt`),
            "shell output inside": yield* answer(path.join(shell, "s1", "a.txt")),
            "shell: tmp sibling": yield* shellQuestion(l, `cat '${l.tmp}\\x/a.txt'`),
            "shell: tmp inside": yield* shellQuestion(l, `cat '${path.join(l.tmp, "x", "a.txt")}'`),
            outside: yield* answer(path.join(l.outside, "a.txt")),
          }
        }).pipe(provide(l, []))
        expect(decided).toEqual({
          "tmp sibling": "ask",
          "tmp sibling not yet made": "ask",
          "tmp inside": "allow",
          "config sibling": "ask",
          "config sibling not yet made": "ask",
          "config inside": "allow",
          "shell output sibling": "ask",
          "shell output inside": "allow",
          "shell: tmp sibling": "ask",
          "shell: tmp inside": "allow",
          outside: "ask",
        })
      }),
    )

    // The Plan agent's rules as `PlanPlugin` writes them: the mode's deny of every edit, then the allows for its folder.
    it.live("beside the Plan agent's folder, is not the plan folder", () =>
      Effect.gen(function* () {
        const l = yield* layout
        const home = path.join(l.root, "home")
        const plan = PlanMode.directory(home)
        yield* write([`${plan}\\x/a.md`, path.join(plan, "a.md")])
        const decided = yield* Effect.gen(function* () {
          const agents = yield* Agent.Service
          const global = yield* Global.Service
          yield* PlanPlugin.Plugin.effect(
            host({
              agent: agentHost(agents),
              tool: {
                transform: () => Effect.die("unused tool.transform"),
                reload: () => Effect.die("unused tool.reload"),
                list: () => Effect.die("unused tool.list"),
                hook: () => Effect.succeed({ dispose: Effect.void }),
              },
            }),
          ).pipe(Effect.provideService(Global.Service, Global.Service.of({ ...global, home })))
          yield* seed(l, (yield* agents.get(PlanMode.agent))!.permissions)
          return {
            "sibling folder question": yield* answer(`${plan}\\x/a.md`),
            "sibling edit": yield* edit(`${plan}\\x/a.md`),
            "sibling edit not yet made": yield* edit(`${plan}\\y/new.md`),
            "inside folder question": yield* answer(path.join(plan, "a.md")),
            "inside edit": yield* edit(path.join(plan, "a.md")),
          }
        }).pipe(provide(l, []))
        expect(decided).toEqual({
          "sibling folder question": "ask",
          "sibling edit": "deny",
          "sibling edit not yet made": "deny",
          "inside folder question": "allow",
          "inside edit": "allow",
        })
      }),
    )
  },
)
