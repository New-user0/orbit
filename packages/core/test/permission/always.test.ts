// permissions-3-p1 4.4: an ask that someone wrote offers no "always" (D6). An "always" reply saves an allow, and an
// allow from another group never lifts an ask that someone wrote, so the server leaves `save` off such a request and
// every client then draws no "Always allow" (the clients already do so for the managed_permissions_only path). This is
// the server's half: each explicit ask is reached through the real tool, on the real server, and its request carries no
// `save`, while the default question for a folder outside the project still does (the control). The requests it records
// are the committed fixture `fixture/always-requests.json`, which the terminal UI, Mini and VS Code rows draw from
// (packages/tui/test/permission-always.test.tsx, packages/vscode/test/permission-always.test.ts); the ACP and
// `orb run` rows run the real server (packages/cli/test/acp/always.subprocess.test.ts, packages/cli/test/run/always.test.ts).
//
// Mutation: keep `save` on an explicit ask (the .env and git push rows then carry it, here and in every client row).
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

const it = testEffect(Layer.empty)

// The test starts a server over a new git repository and runs the Read and Bash tools.
setDefaultTimeout(60_000)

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

describe("permissions-3 test 9: an explicit ask offers no always (4.4)", () => {
  it.live("the .env ask and a configured git push ask carry no save; the default folder question does", () =>
    Effect.gen(function* () {
      const made = yield* documents({
        user: { permissions: [rule("Bash", "git push *", "ask")] },
        beside: ["elsewhere"],
        files: { "repo/.env": "TOKEN=always-marker\n", "elsewhere/notes.txt": "notes\n" },
      })
      const real = yield* Effect.promise(() => fs.realpath(made.root))
      const roots = [...new Set([made.root, real].flatMap((root) => [slashed(root), slashed(root).toLowerCase()]))]
      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const session = yield* sessions.create({ location: made.location })
        yield* loaded(session.id, ["build"], [rule("Bash", "git push *", "ask")])
        yield* inSession(
          session.id,
          Effect.gen(function* () {
            const registry = yield* Tool.Service
            for (const name of ["Read", "Bash"]) yield* waitForTool(registry, name).pipe(Effect.orDie)
          }),
        )
        const asked = (name: string, input: unknown) =>
          callTool(session.id, build, name, input).pipe(
            Effect.map((outcome) => {
              if (outcome.kind !== "asked") throw new Error(`${name} did not ask: ${JSON.stringify(outcome)}`)
              return outcome.request
            }),
          )
        const rows = {
          "the built-in .env ask": yield* asked("Read", { file_path: ".env" }),
          "a configured Bash git push * ask": yield* asked("Bash", {
            command: "git push origin main",
            description: "Push the branch",
          }),
          "the default question for a folder outside (control)": yield* asked("Read", {
            file_path: path.join(made.root, "elsewhere", "notes.txt"),
          }),
        }
        const fixture = Object.entries(rows).map(([id, request]) => ({ id, request: recorded(request, roots) }))
        if (process.env.UPDATE_ALWAYS_REQUESTS === "1")
          yield* Effect.promise(() => Bun.write(fixturePath, JSON.stringify(fixture, null, 2) + "\n"))
        // What an "always" reply could save, per row: nothing for an ask someone wrote, the folder for the default one.
        expect({
          env: rows["the built-in .env ask"].save,
          push: rows["a configured Bash git push * ask"].save,
          control: (rows["the default question for a folder outside (control)"].save ?? []).length > 0,
        }).toEqual({ env: undefined, push: undefined, control: true })
        expect(fixture).toEqual(yield* Effect.promise(() => Bun.file(fixturePath).json()))
      }).pipe(Effect.provide(made.stack))
    }),
  )
})
