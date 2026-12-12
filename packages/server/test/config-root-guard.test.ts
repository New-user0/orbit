// permissions-5c (class 12): `config.effective` reports bypass as session creation decides it, and that includes the root
// guard, which reads the server's own process. The clients that answer asks themselves (`orb`, `run`, `loop`, flow, eval,
// the TUI ring) read this before they create a session, so a root server outside a sandbox must say no here as creation
// does. The process is the one shared `PermissionMode.Probe` of the server's graph, replaced here, so every row runs on
// every platform; each row also creates a session in a project configured for bypass, to pin that both read that one
// probe. Mutation: give the handler a probe of its own (or report a non-root process), and the root row reads true.
// clients-ux-21: the mode it reports a session created without one starts in is the mode the session started in, so the
// VS Code button before the first session shows the mode the first message runs in. Mutation: report the configured
// mode without asking availability, and the root row reads bypass. clients-ux-52-p2: the root row gives the reason
// `environment` beside it, which a flow run with `--auto` reads to stop before its first node; the controls give none.
// Mutation: leave the reason out, or give `managed`, and the root row fails.
import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { embeddedServer } from "./fixture/embedded"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

/** What an embedded server whose process is `probe` reports about bypass, and the mode its first session starts in. */
const bypassOn = (probe: PermissionMode.Process) =>
  Effect.scoped(
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("orbit-config-root-")).path
      const project = path.join(root, "project")
      yield* Effect.promise(async () => {
        await fs.mkdir(project, { recursive: true })
        const init = Bun.spawn(["git", "init", "--quiet", project], { stdout: "ignore", stderr: "ignore" })
        expect(await init.exited).toBe(0)
        await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ permission_mode: "bypass" }))
      })
      const handler = yield* embeddedServer(root, probe)
      const url = new URL("http://orbit.local/api/config/effective")
      url.searchParams.set("location[directory]", project)
      const reported = yield* Effect.promise(async () => {
        const response = await handler(new Request(url))
        expect(response.status).toBe(200)
        const permissions = (
          (await response.json()) as { permissions: { bypass: boolean; bypass_reason?: string; mode: string } }
        ).permissions
        return { bypass: permissions.bypass, reason: permissions.bypass_reason, mode: permissions.mode }
      })
      const created = yield* Effect.promise(async () => {
        const response = await handler(
          new Request("http://orbit.local/api/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ location: { directory: project } }),
          }),
        )
        expect(response.status).toBe(200)
        return ((await response.json()) as { data: { permissionMode: string } }).data.permissionMode
      })
      return { reported, created }
    }),
  )

it.live("reports bypass as unavailable on a server that runs as root outside a sandbox, as creation decides it", () =>
  Effect.gen(function* () {
    const rows: ReadonlyArray<{
      readonly name: string
      readonly probe: PermissionMode.Process
      readonly expected: {
        readonly reported: { readonly bypass: boolean; readonly reason: string | undefined; readonly mode: string }
        readonly created: string
      }
    }> = [
      {
        name: "root on linux, no sandbox",
        probe: { platform: "linux", uid: 0, env: {} },
        expected: { reported: { bypass: false, reason: "environment", mode: "default" }, created: "default" },
      },
      // Controls (class 14): the same root process in a declared sandbox, and a user that is not root.
      {
        name: "root on linux in a sandbox",
        probe: { platform: "linux", uid: 0, env: { ORBIT_SANDBOXED: "1" } },
        expected: { reported: { bypass: true, reason: undefined, mode: "bypass" }, created: "bypass" },
      },
      {
        name: "a user that is not root",
        probe: { platform: "linux", uid: 1000, env: {} },
        expected: { reported: { bypass: true, reason: undefined, mode: "bypass" }, created: "bypass" },
      },
    ]
    for (const row of rows)
      expect({ name: row.name, ...(yield* bypassOn(row.probe)) }).toEqual({ name: row.name, ...row.expected })
  }),
)
