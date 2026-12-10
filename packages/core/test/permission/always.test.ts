// permissions-3-p1 4.4: an ask that someone wrote offers no "always" (D6). An "always" reply saves an allow, and an
// allow from another group never lifts an ask that someone wrote, so the server leaves `save` off such a request and
// every client then draws no "Always allow" (the clients already do so for the managed_permissions_only path). This is
// the server's half: each explicit ask is reached through the real tool, on the real server, and its request carries no
// `save`, while the default question for a folder outside the project still does (the control). A managed ask, alone or
// over an ask the person wrote, binds whatever grants exist, so it carries no `save` either. The requests it records
// are the committed fixture `fixture/always-requests.json`, which the terminal UI, Mini and VS Code rows draw from
// (packages/tui/test/permission-always.test.tsx, packages/vscode/test/permission-always.test.ts); the ACP and
// `orb run` rows run the real server (packages/cli/test/acp/always.subprocess.test.ts, packages/cli/test/run/always.test.ts).
//
// Mutations: keep `save` on an explicit ask (the .env and git push rows then carry it, here and in every client row);
// keep `save` on an ask the managed layer binds (both managed rows then carry it).
//
// Set UPDATE_ALWAYS_REQUESTS=1 to rewrite the fixture after changing a row on purpose.
import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Permission } from "@orbit/core/permission"
import { Session } from "@orbit/core/session"
import { Tool } from "@orbit/core/tool"
import { testEffect } from "../lib/effect"
import { callTool, inSession } from "../lib/permission-mode-transform"
import { build, documents, loaded, rule, slashed } from "../lib/permission-floor"
import { waitForTool } from "../lib/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

const it = testEffect(Layer.empty)

// The test starts a server over a new git repository and runs the Read and Bash tools.
setDefaultTimeout(CORE_STALL_LIMIT)

const fixturePath = path.join(import.meta.dir, "..", "fixture", "always-requests.json")

/** A request as the fixture keeps it: no IDs, and the run's folder written `{root}`. */
const recorded = (request: Permission.Request, roots: ReadonlyArray<string>) => {
  const kept = {
    action: request.action,
    resources: request.resources,
    ...(request.save === undefined ? {} : { save: request.save }),
    ...(request.metadata === undefined ? {} : { metadata: request.metadata }),
  }
  const text = roots.reduce(
    (current, root) => current.replaceAll(root, "{root}"),
    JSON.stringify(kept).replaceAll("\\\\", "/"),
  )
  return JSON.parse(text) as typeof kept
}

type Call = readonly [name: string, input: (root: string) => unknown]

const push = ["Bash", () => ({ command: "git push origin main", description: "Push the branch" })] as const
const outside = ["Read", (root: string) => ({ file_path: path.join(root, "elsewhere", "notes.txt") })] as const

// Runs each call through the real tool on a server over `setup`, and gives back the request each one asked, as the
// fixture keeps it. `waits` are the person's rules the agents must hold before the first call.
const askedOn = (
  setup: Parameters<typeof documents>[0],
  waits: ReadonlyArray<Permission.Rule>,
  calls: Readonly<Record<string, Call>>,
) =>
  Effect.gen(function* () {
    const made = yield* documents({
      ...setup,
      beside: ["elsewhere"],
      files: { "repo/.env": "TOKEN=always-marker\n", "elsewhere/notes.txt": "notes\n" },
    })
    const real = yield* Effect.promise(() => fs.realpath(made.root))
    const roots = [...new Set([made.root, real].flatMap((root) => [slashed(root), slashed(root).toLowerCase()]))]
    return yield* Effect.gen(function* () {
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ location: made.location })
      yield* loaded(session.id, ["build"], waits)
      yield* inSession(
        session.id,
        Effect.gen(function* () {
          const registry = yield* Tool.Service
          for (const name of ["Read", "Bash"]) yield* waitForTool(registry, name).pipe(Effect.orDie)
        }),
      )
      return yield* Effect.forEach(Object.entries(calls), ([id, [name, input]]) =>
        callTool(session.id, build, name, input(made.root)).pipe(
          Effect.map((outcome) => {
            if (outcome.kind !== "asked") throw new Error(`${name} did not ask: ${JSON.stringify(outcome)}`)
            return { id, request: recorded(outcome.request, roots) }
          }),
        ),
      )
    }).pipe(Effect.provide(made.stack))
  })

describe("permissions-3 test 9: an explicit ask offers no always (4.4)", () => {
  // A managed ask binds whatever grants exist, so an "always" could never lift it either: alone, or over an ask the person
  // wrote. The default folder question under the same managed rules still offers one (the control), so the rows below
  // tell "a managed ask decided" apart from "managed rules exist". Mutation: keep `save` on an ask the managed layer
  // binds (the stage `managed` rows then carry it).
  it.live(
    "the .env ask, a configured git push ask and a managed ask carry no save; the default folder question does",
    () =>
      Effect.gen(function* () {
        const written = yield* askedOn(
          { user: { permissions: [rule("Bash", "git push *", "ask")] } },
          [rule("Bash", "git push *", "ask")],
          {
            "the built-in .env ask": ["Read", () => ({ file_path: ".env" })],
            "a configured Bash git push * ask": push,
            "the default question for a folder outside (control)": outside,
          },
        )
        const managed = yield* askedOn(
          {
            user: { permissions: [rule("Bash", "git push *", "ask")] },
            managed: { permissions: [rule("Bash", "git push *", "ask"), rule("Bash", "git tag *", "ask")] },
          },
          [rule("Bash", "git push *", "ask")],
          {
            "a managed Bash git tag * ask": ["Bash", () => ({ command: "git tag v1", description: "Tag the release" })],
            "a managed Bash git push * ask over a configured one": push,
            "the default question for a folder outside under managed asks (control)": outside,
          },
        )
        const fixture = [...written, ...managed]
        if (process.env.UPDATE_ALWAYS_REQUESTS === "1")
          yield* Effect.promise(() => Bun.write(fixturePath, JSON.stringify(fixture, null, 2) + "\n"))
        // What an "always" reply could save, per row: nothing for an ask someone wrote or a managed ask, the folder for the
        // default one.
        expect(Object.fromEntries(fixture.map((row) => [row.id, (row.request.save ?? []).length > 0]))).toEqual({
          "the built-in .env ask": false,
          "a configured Bash git push * ask": false,
          "the default question for a folder outside (control)": true,
          "a managed Bash git tag * ask": false,
          "a managed Bash git push * ask over a configured one": false,
          "the default question for a folder outside under managed asks (control)": true,
        })
        expect(fixture).toEqual(yield* Effect.promise(() => Bun.file(fixturePath).json()))
      }),
  )
})
