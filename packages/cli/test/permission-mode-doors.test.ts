import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Orbit } from "@orbit/client/promise"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { embeddedServer } from "../../server/test/fixture/embedded"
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
  // `config.effective`, which the client doors (`orb`, `run`, `loop`, flow, eval, the TUI ring) ask before they answer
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

  // What `orb`, `run`, `loop`, flow and eval print for a refused --auto, --yolo or --dangerously-skip-permissions (class
  // 13), asked of a real server as `bypassDecision` asks it. The server answers only yes or no, and its no covers the root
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

  test.todo(
    "Session.create with a requested mode over HTTP: 403 managed, 400 unsupported or environment (clients-ux-18)",
  )
  test.todo("POST …/permission-mode: 403 not_allowed or managed, 400 unsupported or environment (clients-ux-18)")
  test.todo("a policy change over a running server moves a bypass session to default, read with GET (clients-ux-18)")
  test.todo("SDK hosts through the generated client (clients-ux-18)")
  test.todo("orb, orb -p, orb run and orb loop with --auto, --yolo or --dangerously-skip-permissions (clients-ux-19)")
  test.todo("ACP session/set_mode (clients-ux-19)")
  test.todo("the TUI mode ring (clients-ux-20)")
  test.todo("the Mini mode ring (clients-ux-33)")
  test.todo("VS Code (clients-ux-21)")
  test.todo("flow and eval with permissions: auto (clients-ux-52)")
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
