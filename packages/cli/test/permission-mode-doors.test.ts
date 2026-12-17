import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Orbit } from "@orbit/client/promise"
import { Event } from "@orbit/schema/config"
import { Location } from "@orbit/schema/location"
import { AbsolutePath } from "@orbit/schema/schema"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { embeddedServer } from "../../server/test/fixture/embedded"
import {
  createSession,
  modeFiles,
  type ModeHost,
  modeOf,
  type ModeServer,
  selectMode,
  startModeServer,
} from "../../server/test/fixture/mode-http"
import { startServer } from "../../server/test/fixture/server"
import { BYPASS_REFUSED_NOTICE, bypassDecision } from "../src/util/managed-bypass"

// permissions-5c T-doors (class 12): every door that sets a permission mode asks the server's one availability, so an
// unavailable mode is refused or degraded the same way through each. A live row reaches a real server on a port-0 address
// over HTTP. Each later door is a `todo` naming the task that turns its row on; the milestone cannot close with an M6 row
// still `todo`. The core half of the requested and selected doors, and of a policy change, is pinned in core by
// mode.test.ts (T1), mode-root.test.ts (T3) and mode-revoke.test.ts (T2). Each row starts a server of its own and asks
// about the first session it creates, so the managed rows also pin that a new server applies its managed settings to its
// very first creation (at 85f63afe it read them only after that creation had decided its mode).

const deny = (resource: string) => ({ action: "permission.mode", resource, effect: "deny" })

/** A git repository whose `orbit.json` says `project`, the user's own config and the managed settings, and a server over them. */
const server = Effect.fn("server")(function* (input: {
  readonly project: Record<string, unknown>
  readonly user?: Record<string, unknown>
  readonly managed?: Record<string, unknown>
}) {
  const root = (yield* tmpdirScoped("orbit-mode-doors-")).path
  const global = path.join(root, "global")
  const repo = path.join(root, "repo")
  const managed = path.join(root, "managed")
  yield* Effect.promise(async () => {
    await Promise.all([global, repo, managed].map((directory) => fs.mkdir(directory, { recursive: true })))
    const init = Bun.spawn(["git", "init", "--quiet", repo], { stdout: "ignore", stderr: "ignore" })
    expect(await init.exited).toBe(0)
    await Bun.write(path.join(repo, "orbit.json"), JSON.stringify(input.project))
    if (input.user) await Bun.write(path.join(global, "orbit.json"), JSON.stringify(input.user))
    if (input.managed)
      await Bun.write(path.join(managed, "managed-settings.json"), JSON.stringify({ managed: input.managed }))
  })
  const started = yield* startServer(global, { managed })
  return { ...started, repo }
})

/** Creates a session over HTTP in the repository, as a client does, and returns its mode. */
const create = (started: { readonly base: string; readonly headers: Record<string, string>; readonly repo: string }) =>
  Effect.promise(async () => {
    const response = await fetch(new URL("/api/session", started.base), {
      method: "POST",
      headers: { ...started.headers, "content-type": "application/json" },
      body: JSON.stringify({ location: { directory: started.repo } }),
    })
    const body = (await response.json()) as { data?: { permissionMode?: string; allowBypass?: boolean } }
    return { status: response.status, mode: body.data?.permissionMode, allowBypass: body.data?.allowBypass ?? false }
  })

/** What the server tells a client about bypass in the repository before it creates a session there, as `orb` asks. */
const bypass = (started: { readonly base: string; readonly headers: Record<string, string>; readonly repo: string }) =>
  Effect.promise(async () => {
    const url = new URL("/api/config/effective", started.base)
    url.searchParams.set("location[directory]", started.repo)
    const response = await fetch(url, { headers: started.headers })
    const body = (await response.json()) as { permissions?: { bypass?: boolean } }
    return { status: response.status, bypass: body.permissions?.bypass }
  })

describe("every door that sets a mode refuses an unavailable one", () => {
  // Door: config `permission_mode`, through session creation over HTTP (permissions-5b step 2, degrade). Mutation per row:
  // drop its condition from availability, and the session starts in the configured mode. Each row also reads
  // `config.effective`, which the interface (`orb`) and the TUI ring ask before they answer
  // asks themselves: it reports bypass as usable exactly when the same server would create a session in it. Mutation:
  // report only managed `disable_bypass_permissions` there, and the user-statement row reads true.
  const configured: ReadonlyArray<{
    readonly name: string
    readonly project: Record<string, unknown>
    readonly user?: Record<string, unknown>
    readonly managed?: Record<string, unknown>
    readonly expected: string
    readonly bypass: boolean
  }> = [
    {
      name: "a configured bypass under managed disable_bypass_permissions starts in default",
      project: { permission_mode: "bypass" },
      managed: { disable_bypass_permissions: true },
      expected: "default",
      bypass: false,
    },
    {
      name: "a configured bypass under the user's permission.mode deny starts in default",
      project: { permission_mode: "bypass" },
      user: { experimental: { policies: [deny("bypass")] } },
      expected: "default",
      bypass: false,
    },
    {
      name: "a configured auto, which nothing can run yet, starts in default",
      project: { permission_mode: "auto" },
      expected: "default",
      bypass: true,
    },
    {
      name: "a configured auto under managed disable_auto_mode starts in default",
      project: { permission_mode: "auto" },
      managed: { disable_auto_mode: true },
      expected: "default",
      bypass: true,
    },
    // Control (class 14): nothing refuses, and the configured bypass applies.
    {
      name: "a configured bypass with no policy starts in bypass",
      project: { permission_mode: "bypass" },
      expected: "bypass",
      bypass: true,
    },
  ]
  for (const row of configured)
    it.live(`config permission_mode over HTTP: ${row.name}`, () =>
      Effect.gen(function* () {
        const started = yield* server(row)
        const reported = yield* bypass(started)
        const created = yield* create(started)
        expect({ created, reported }).toEqual({
          created: { status: 200, mode: row.expected, allowBypass: row.expected === "bypass" },
          reported: { status: 200, bypass: row.bypass },
        })
      }).pipe(Effect.scoped),
    )

  // What the interface (`orb`) prints for a refused --auto, --yolo or --dangerously-skip-permissions (class
  // 13), asked of a real server as `bypassDecision` asks it. `orb -p`, `run`, `loop` and Mini ask the server for the mode
  // itself and print its own reason (the CLI row below). The server answers only yes or no, and its no covers the root
  // guard and a `permission.mode` statement of any scope as well as the managed keys, so the notice blames no single cause
  // (not the organization's managed settings for a refusal they did not make) and names the root guard's remedy. Mutation:
  // print the notice that blames managed settings, or drop the remedy from it, and every refused row fails.
  const refusals = [
    {
      name: "the user's permission.mode deny",
      start: overHttp({ project: {}, user: { experimental: { policies: [deny("bypass")] } } }),
      refused: true,
    },
    {
      name: "the project's permission.mode deny",
      start: overHttp({ project: { experimental: { policies: [deny("bypass")] } } }),
      refused: true,
    },
    { name: "a server that runs as root outside a sandbox", start: asRoot({}), refused: true },
    {
      name: "managed disable_bypass_permissions",
      start: overHttp({ project: {}, managed: { disable_bypass_permissions: true } }),
      refused: true,
    },
    // Controls (class 14): nothing refuses, and a root server that says it runs in a sandbox.
    { name: "no policy", start: overHttp({ project: {} }), refused: false },
    { name: "a root server in a sandbox", start: asRoot({ ORBIT_SANDBOXED: "1" }), refused: false },
  ]
  for (const row of refusals)
    it.live(`the bypass notice a client prints for ${row.name}`, () =>
      Effect.gen(function* () {
        const started = yield* row.start
        const decision = yield* bypassDecision(started.client, started.repo, true)
        if (!row.refused) return expect(decision).toEqual({ auto: true, notice: undefined })
        expect(decision).toEqual({ auto: false, notice: BYPASS_REFUSED_NOTICE })
        expect(decision.notice).not.toMatch(/managed settings/i)
        expect(decision.notice).toContain("runs as root without ORBIT_SANDBOXED=1")
      }).pipe(Effect.scoped),
    )

  // clients-ux-18 turns on the API and SDK rows. Each refused row is answered with its typed refusal and a reason, and
  // each control is the same call where nothing refuses. Mutation per row: drop its condition from availability, and
  // the row answers 200.
  const api: ReadonlyArray<{
    readonly name: string
    readonly files?: Parameters<typeof modeFiles>[1]
    readonly host?: ModeHost
    readonly door: "create" | "set"
    readonly payload: Record<string, unknown>
    readonly refusal?: { readonly status: number; readonly tag: string; readonly reason: string }
  }> = [
    {
      name: "a requested bypass under managed disable_bypass_permissions",
      files: { managed: { disable_bypass_permissions: true } },
      door: "create",
      payload: { permission_mode: "bypass" },
      refusal: { status: 403, tag: "PermissionModeForbiddenError", reason: "managed" },
    },
    {
      name: "a requested auto",
      door: "create",
      payload: { permission_mode: "auto" },
      refusal: { status: 400, tag: "PermissionModeUnavailableError", reason: "unsupported" },
    },
    {
      name: "a requested bypass on a server that runs as root outside a sandbox",
      host: { platform: "linux", uid: 0, env: {} },
      door: "create",
      payload: { permission_mode: "bypass" },
      refusal: { status: 400, tag: "PermissionModeUnavailableError", reason: "environment" },
    },
    {
      name: "control: a requested bypass on a root server in a sandbox",
      host: { platform: "linux", uid: 0, env: { ORBIT_SANDBOXED: "1" } },
      door: "create",
      payload: { permission_mode: "bypass" },
    },
    {
      name: "bypass on a session that was not given it",
      door: "set",
      payload: { mode: "bypass" },
      refusal: { status: 403, tag: "PermissionModeForbiddenError", reason: "not_allowed" },
    },
    {
      name: "bypass under managed disable_bypass_permissions",
      files: { managed: { disable_bypass_permissions: true } },
      door: "set",
      payload: { mode: "bypass", allow_bypass: true },
      refusal: { status: 403, tag: "PermissionModeForbiddenError", reason: "managed" },
    },
    {
      name: "auto",
      door: "set",
      payload: { mode: "auto" },
      refusal: { status: 400, tag: "PermissionModeUnavailableError", reason: "unsupported" },
    },
    {
      name: "bypass on a server that runs as root outside a sandbox",
      host: { platform: "linux", uid: 0, env: {} },
      door: "set",
      payload: { mode: "bypass", allow_bypass: true },
      refusal: { status: 400, tag: "PermissionModeUnavailableError", reason: "environment" },
    },
    {
      name: "control: bypass made available with no policy",
      door: "set",
      payload: { mode: "bypass", allow_bypass: true },
    },
  ]
  for (const row of api)
    test(`${row.door === "create" ? "Session.create" : "POST …/permission-mode"} over HTTP: ${row.name}`, async () => {
      await withModeServer(row.files ?? {}, row.host, async (server) => {
        const answer =
          row.door === "create"
            ? await server.request("POST", "/api/session", { location: { directory: server.repo }, ...row.payload })
            : await selectMode(server, await createSession(server), row.payload)
        if (row.refusal === undefined) {
          expect(answer.status).toBe(200)
          const sessionID = row.door === "create" ? String(answer.body.data?.id) : String(answer.body.data?.root)
          expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass", allow_bypass: true })
          return
        }
        expect(answer.status).toBe(row.refusal.status)
        expect(answer.body).toMatchObject({ _tag: row.refusal.tag, reason: row.refusal.reason })
      })
    })

  test("a policy change over a running server moves a bypass session to default, read with GET", async () => {
    await withModeServer({}, undefined, async (server) => {
      const feed = await server.feed()
      const sessionID = await createSession(server, { permission_mode: "bypass" })
      expect((await modeOf(server, sessionID)).body.data).toMatchObject({ mode: "bypass" })
      // Managed settings turn bypass off, and the change reaches the session's Location as a reload's `config.updated`.
      await Effect.runPromise(
        server.policy().set("file", { statements: [], restrictions: { disable_bypass_permissions: true } }),
      )
      await Effect.runPromise(
        server
          .bus()
          .publish(Event.Updated, {}, { location: Location.Ref.make({ directory: AbsolutePath.make(server.repo) }) }),
      )
      await feed.until(() => feed.modes(sessionID).some((event) => event.data.source === "policy"), "the move")
      const state = (await modeOf(server, sessionID)).body.data
      expect(state).toMatchObject({ mode: "default" })
      expect(state?.unavailable).toContainEqual(expect.objectContaining({ mode: "bypass", reason: "managed" }))
    })
  })

  // An SDK host reaches the server through the generated client (`packages/sdk` composes it over the embedded routes;
  // packages/sdk/test/permission-mode.test.ts drives the hosts themselves), so the refusal reaches it typed.
  test("SDK hosts through the generated client", async () => {
    await withModeServer({}, { platform: "linux", uid: 0, env: {} }, async (server) => {
      const client = Orbit.make({ baseUrl: "http://orbit.local", fetch: server.fetch })
      const refused = await client.session
        .create({ location: { directory: server.repo }, permission_mode: "bypass" })
        .then(
          () => undefined,
          (cause: unknown) => cause,
        )
      expect(refused).toMatchObject({ _tag: "PermissionModeUnavailableError", mode: "bypass", reason: "environment" })
      const session = await client.session.create({ location: { directory: server.repo } })
      const set = await client.session.permissionMode.set({ sessionID: session.id, mode: "accept-edits" })
      expect(set).toMatchObject({ mode: "accept-edits", root: session.id })
    })
  })

  // clients-ux-19 turns on the CLI and ACP rows, which run the real `orb` and `orb acp` as children:
  // - `orb -p`, `orb run` and `orb loop` with --auto, --yolo or --dangerously-skip-permissions create the session in
  //   bypass (permission-mode.test.ts T2); managed settings refuse it, and the launch goes on in the next candidate with
  //   one notice (T4); a root server refuses it with the line naming ORBIT_SANDBOXED=1 (T5); auto is refused with the
  //   server's reason (T6); `orb mini --permission-mode` creates the session in the mode (T10).
  // - ACP's `permission_mode` option lists only what the server would take, and choosing bypass, which ACP never makes
  //   available, is answered with the server's refusal (acp/permission-mode.subprocess.test.ts).
  // clients-ux-52 turns on the flow and eval rows, which run the real `orb flow run`, `orb flow resume` and `orb eval`
  // as children against a real server (flow.test.ts):
  // - every node session, team member and suite task is created in the mode `nodeMode` maps its value to, bypass with
  //   `allow_bypass` for `auto` and default asked for by name otherwise, so the person's `permission_mode` does not widen
  //   it (T2; the lister-versus-runner row is T3 in packages/flow/test/agents.test.ts);
  // - a refused bypass create does what the table "When the server refuses bypass" in docs/flow.md says, which
  //   permissions.test.ts "the refusal table in docs/flow.md" checks against the runner: a 403 `managed`, or a 403 whose
  //   reason this build does not know, runs the node in default with the managed notice, and any 400 fails the node; a
  //   root server outside a sandbox stops the run before its first node with the line naming ORBIT_SANDBOXED=1, and
  //   `orb eval --format json` prints it as a typed JSON error (T4).
  // The TUI ring runs in packages/tui/test/context/permission-mode.test.tsx (T1–T5) and permission-mode-live.test.tsx
  // (T16). Mini uses the same ring in packages/tui/test/mini/runtime.lifecycle.test.ts (T12).
  test.todo("VS Code (clients-ux-21)")
  test.todo("an agent's permission_mode for a subagent (permissions-7)")
  test.todo("orb mcp serve (clients-ux-51)")
})

/** A client of a real server over HTTP, as the `orb` doors reach one. */
function overHttp(input: Parameters<typeof server>[0]) {
  return server(input).pipe(
    Effect.map((started) => ({
      client: Orbit.make({ baseUrl: started.base, headers: started.headers }),
      repo: started.repo,
    })),
  )
}

/** A client of a server whose own process is root on Linux with `env`, through the one probe the server reads. */
function asRoot(env: Record<string, string>) {
  return Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-mode-doors-root-")).path
    const repo = path.join(root, "repo")
    yield* Effect.promise(async () => {
      await fs.mkdir(repo, { recursive: true })
      const init = Bun.spawn(["git", "init", "--quiet", repo], { stdout: "ignore", stderr: "ignore" })
      expect(await init.exited).toBe(0)
    })
    const handler = yield* embeddedServer(root, { platform: "linux", uid: 0, env })
    const fetch = ((url: string | URL | Request, init?: RequestInit) =>
      handler(new Request(url, init))) as typeof globalThis.fetch
    return { client: Orbit.make({ baseUrl: "http://orbit.local", fetch }), repo }
  })
}

/** The real server over a new folder with `files` (clients-ux-18's), its own process read as `host`, closed after `body`. */
async function withModeServer(
  files: Parameters<typeof modeFiles>[1],
  host: ModeHost | undefined,
  body: (server: ModeServer) => Promise<void>,
) {
  await using tmp = await tmpdir("orbit-mode-doors-api-")
  await modeFiles(tmp.path, files)
  const server = await startModeServer(tmp.path, { host })
  try {
    await body(server)
  } finally {
    await server.close()
  }
}
