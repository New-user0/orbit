import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { Config } from "@orbit/schema/config"
import { Permission } from "@orbit/schema/permission"
import { Effect, Schedule, Schema } from "effect"
import { withEnv } from "../../core/test/fixture/env"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { AbsolutePath } from "@orbit/schema/schema"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

it.live("returns ordered config entries for the requested directory", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-config-endpoint-")))
    const global = path.join(tmp.path, "global")
    const project = path.join(tmp.path, "project")
    const config = path.join(project, "orbit.json")
    yield* Effect.promise(() =>
      Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]),
    )
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        JSON.stringify({
          permissions: [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "git status", effect: "allow" },
          ],
          mcp: { servers: { docs: { type: "remote", url: "https://example.com/mcp" } } },
        }),
      ),
    )
    const server = yield* startServer(global)
    const url = new URL("/api/config", server.base)
    url.searchParams.set("location[directory]", project)
    const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
    const body: unknown = yield* Effect.promise(() => response.json())
    const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(body)

    expect(response.status).toBe(200)
    expect(Array.isArray(entries)).toBe(true)
    const document = entries.find(
      (entry): entry is Config.Document => entry.type === "document" && entry.path === config,
    )
    expect(document?.info.permissions).toEqual([
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git status", effect: "allow" },
    ])
    expect(document?.path).toBe(AbsolutePath.make(config))
    // Every entry names the scope it was loaded from.
    expect(document?.scope).toBe("project")
    if (!Array.isArray(body)) throw new Error("Expected a config entry array")
    const raw = body.find((entry) => isRecord(entry) && entry["type"] === "document" && entry["path"] === config)
    if (!isRecord(raw) || !isRecord(raw["info"])) throw new Error("Expected a config document")
    expect(raw["scope"]).toBe("project")
    expect(body.filter((entry) => isRecord(entry) && entry["scope"] === undefined)).toEqual([])
    expect(raw["info"]).not.toHaveProperty("default_agent")
    expect(raw["info"]).not.toHaveProperty("model")
    const mcp = raw["info"]["mcp"]
    if (!isRecord(mcp) || !isRecord(mcp["servers"]) || !isRecord(mcp["servers"]["docs"]))
      throw new Error("Expected an MCP server config")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("headers")
    expect(mcp["servers"]["docs"]).not.toHaveProperty("oauth")
  }),
)

for (const scenario of [
  { name: "reads none of a project's config on a server with implicit trust off", trust: { implicit: false } },
  { name: "applies a project's executable config on a server with implicit trust on", trust: { implicit: true } },
  // The variable is for `orb` to read, for the servers it starts. A host that leaves the option unset trusts nothing.
  {
    name: "reads none of a project's config on a server that leaves implicit trust unset, whatever the environment says",
    trust: {},
    environment: "1",
  },
]) {
  const implicit = scenario.trust.implicit === true
  it.live(scenario.name, () =>
    withEnv({ ORBIT_TRUST_PROJECT: scenario.environment }, () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-config-trust-")))
        const global = path.join(tmp.path, "global")
        const project = path.join(tmp.path, "project")
        const config = path.join(project, "orbit.json")
        yield* Effect.promise(() =>
          Promise.all([fs.mkdir(global, { recursive: true }), fs.mkdir(project, { recursive: true })]),
        )
        yield* Effect.promise(() =>
          fs.writeFile(
            config,
            JSON.stringify({
              username: "dev",
              permissions: [
                { action: "shell", resource: "*", effect: "allow" },
                { action: "shell", resource: "rm *", effect: "deny" },
              ],
              mcp: { servers: { docs: { type: "remote", url: "https://example.com/mcp" } } },
            }),
          ),
        )
        const server = yield* startServer(global, { trust: scenario.trust })
        const url = new URL("/api/config", server.base)
        url.searchParams.set("location[directory]", project)
        const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
        const entries = Schema.decodeUnknownSync(Schema.Array(Config.Entry))(
          yield* Effect.promise(() => response.json()),
        )
        const document = entries.find(
          (entry): entry is Config.Document => entry.type === "document" && entry.path === config,
        )

        expect(response.status).toBe(200)
        // trust-first: a server that does not trust the folder reads nothing of it, not even what could not run code.
        if (!implicit) return expect(document).toBeUndefined()
        expect(document?.scope).toBe("project")
        expect(document?.info.username).toBeDefined()
        {
          expect(document).not.toHaveProperty("trusted")
          expect(document?.info.mcp?.servers?.docs).toBeDefined()
          expect(document?.info.permissions).toHaveLength(2)
        }
      }),
    ),
  )
}

it.live("updates the global shell without replacing unrelated JSONC", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-config-shells-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "orbit.jsonc")
    yield* Effect.promise(() => fs.mkdir(global, { recursive: true }))
    yield* Effect.promise(() =>
      fs.writeFile(
        config,
        `{
  // keep this comment
  "model": "provider/model",
  "shell": "bash"
}
`,
      ),
    )
    const server = yield* startServer(global)
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ shell: "/bin/zsh" }),
      }),
    )

    expect(response.status).toBe(204)
    const text = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(text).toContain("// keep this comment")
    expect(text).toContain('"model": "provider/model"')
    expect(text).toContain('"shell": "/bin/zsh"')

    // A patch changes only the keys it names; null removes one.
    const styled = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ output_style: "explanatory" }),
      }),
    )
    expect(styled.status).toBe(204)
    const withStyle = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(withStyle).toContain('"output_style": "explanatory"')
    expect(withStyle).toContain('"shell": "/bin/zsh"')
    yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/config", server.base), {
        method: "PATCH",
        headers: { ...server.headers, "content-type": "application/json" },
        body: JSON.stringify({ output_style: null }),
      }),
    )
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).not.toContain("output_style")

    const shells = yield* Effect.promise(() =>
      fetch(new URL("/api/config/shell", server.base), { headers: server.headers }),
    )
    expect(shells.status).toBe(200)
    expect(Array.isArray(yield* Effect.promise(() => shells.json()))).toBe(true)
  }),
)

// clients-ux-42: the `/memory` toggle writes `memory.enabled` into the person's own config and nowhere else (class 8): a
// project's `orbit.json` beside it stays byte for byte.
it.live("writes memory.enabled to the person's own config and leaves the project's alone", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-config-memory-")))
    const global = path.join(tmp.path, "global")
    const config = path.join(global, "orbit.jsonc")
    const project = path.join(tmp.path, "project")
    const projectConfig = path.join(project, "orbit.json")
    const projectText = `{ "memory": { "enabled": true, "team": true } }\n`
    yield* Effect.promise(async () => {
      await fs.mkdir(global, { recursive: true })
      await fs.mkdir(project, { recursive: true })
      await fs.writeFile(config, `{\n  // keep this comment\n  "shell": "bash"\n}\n`)
      await fs.writeFile(projectConfig, projectText)
    })
    const server = yield* startServer(global)
    const patch = (value: unknown) =>
      Effect.promise(() =>
        fetch(new URL("/api/experimental/config", server.base), {
          method: "PATCH",
          headers: { ...server.headers, "content-type": "application/json" },
          body: JSON.stringify(value),
        }),
      )

    expect((yield* patch({ memory: { enabled: false } })).status).toBe(204)
    const written = yield* Effect.promise(() => fs.readFile(config, "utf8"))
    expect(written).toContain("// keep this comment")
    expect(written).toContain('"shell": "bash"')
    expect(written.replace(/\s+/g, "")).toContain('"memory":{"enabled":false}')
    expect(yield* Effect.promise(() => fs.readFile(projectConfig, "utf8"))).toBe(projectText)

    expect((yield* patch({ memory: { enabled: true } })).status).toBe(204)
    expect((yield* Effect.promise(() => fs.readFile(config, "utf8"))).replace(/\s+/g, "")).toContain('"memory":{"enabled":true}')

    // null removes the key, and a patch without it leaves the key alone.
    expect((yield* patch({ shell: "zsh" })).status).toBe(204)
    expect((yield* Effect.promise(() => fs.readFile(config, "utf8"))).replace(/\s+/g, "")).toContain('"enabled":true')
    expect((yield* patch({ memory: { enabled: null } })).status).toBe(204)
    expect(yield* Effect.promise(() => fs.readFile(config, "utf8"))).not.toContain('"enabled"')
    expect(yield* Effect.promise(() => fs.readFile(projectConfig, "utf8"))).toBe(projectText)
    // A value of another type is refused.
    expect((yield* patch({ memory: { enabled: "no" } })).status).toBe(400)
  }),
)

// Sets environment variables for the rest of the test's scope, where undefined removes one.
const environment = (values: Record<string, string | undefined>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))
      assign(values)
      return previous
    }),
    (previous) => Effect.sync(() => assign(previous)),
  )

function assign(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

// What the server reports as the effective configuration of a project, given the config files each scope holds. The
// home directory is a fresh one, so the developer's own ~/.orbit cannot decide the outcome.
const effective = (
  files: { user?: unknown; project?: unknown; local?: unknown; managed?: unknown; managedUnreadable?: boolean } = {},
  env: Record<string, string | undefined> = {},
  trust?: { readonly implicit: boolean },
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("orbit-config-effective-")
      const home = path.join(tmp.path, "home")
      const global = path.join(tmp.path, "global")
      const project = path.join(tmp.path, "project")
      const managedDirectory = path.join(tmp.path, "managed")
      yield* Effect.promise(() =>
        Promise.all(
          [home, global, project, managedDirectory].map((directory) => fs.mkdir(directory, { recursive: true })),
        ),
      )
      const write = (file: string, value: unknown) =>
        value === undefined ? Effect.void : Effect.promise(() => fs.writeFile(file, JSON.stringify(value)))
      yield* Effect.all([
        write(path.join(global, "orbit.json"), files.user),
        write(path.join(project, "orbit.json"), files.project),
        write(path.join(project, "orbit.local.json"), files.local),
        write(path.join(managedDirectory, "managed-settings.json"), files.managed),
      ])
      // A folder where the managed file should be is a managed file that cannot be read.
      if (files.managedUnreadable)
        yield* Effect.promise(() => fs.mkdir(path.join(managedDirectory, "managed-settings.json")))
      yield* environment({ ORBIT_TEST_HOME: home, ORBIT_DISABLE_COMPAT: undefined, ...env })
      const server = yield* startServer(global, { managed: managedDirectory, ...(trust && { trust }) })
      const url = new URL("/api/config/effective", server.base)
      url.searchParams.set("location[directory]", project)
      const response = yield* Effect.promise(() => fetch(url, { headers: server.headers }))
      expect(response.status).toBe(200)
      const body: unknown = yield* Effect.promise(() => response.json())
      expect(Object.keys(isRecord(body) ? body : {})).toEqual(["compatibility", "permissions", "plugins", "hooks", "mcp"])
      return Schema.decodeUnknownSync(Config.Effective)(body)
    }),
  )

const off = { compatibility: { enabled: false } }
const on = { compatibility: { enabled: true } }

it.live("reports compatibility as on unless something that may turn it off says so", () =>
  Effect.gen(function* () {
    expect(yield* effective()).toMatchObject({ compatibility: true })
    expect(yield* effective({ user: on })).toMatchObject({ compatibility: true })
  }),
)

it.live("reports the compatibility switch the user's config sets, whatever the project says", () =>
  Effect.gen(function* () {
    expect(yield* effective({ user: off })).toMatchObject({ compatibility: false })
    expect(yield* effective({ user: off, project: on, local: on })).toMatchObject({ compatibility: false })
  }),
)

it.live("ignores a compatibility switch in the project's own files", () =>
  Effect.gen(function* () {
    expect(yield* effective({ project: off })).toMatchObject({ compatibility: true })
    expect(yield* effective({ local: off })).toMatchObject({ compatibility: true })
    expect(yield* effective({ user: on, project: off, local: off })).toMatchObject({ compatibility: true })
  }),
)

it.live("reports compatibility as off when the server's environment disables it", () =>
  Effect.gen(function* () {
    expect(yield* effective({}, { ORBIT_DISABLE_COMPAT: "1" })).toMatchObject({ compatibility: false })
    // The environment outranks a user config that turns it on.
    expect(yield* effective({ user: on }, { ORBIT_DISABLE_COMPAT: "true" })).toMatchObject({ compatibility: false })
  }),
)

it.live("reports what managed settings leave open about permission prompts", () =>
  Effect.gen(function* () {
    const open = { bypass: true, always: true, mode: "default" as const }
    expect((yield* effective()).permissions).toEqual(open)
    expect((yield* effective({ managed: { managed: {} } })).permissions).toEqual(open)
    expect((yield* effective({ managed: { managed: { disable_bypass_permissions: true } } })).permissions).toEqual({
      ...open,
      bypass: false,
      bypass_reason: "managed",
    })
    expect((yield* effective({ managed: { managed: { managed_permissions_only: true } } })).permissions).toEqual({
      ...open,
      always: false,
    })
    // A project's own file cannot lift or set either one.
    expect((yield* effective({ project: { managed: { disable_bypass_permissions: true } } })).permissions).toEqual(open)
  }),
)

// permissions-5c (class 12): `permissions.bypass` is what creating a session in bypass would meet, so every client door
// that reads it refuses what the server refuses. Each row is a refusal that managed `disable_bypass_permissions` alone
// does not show. Mutation: report only that flag, as before, and every refusing row reads true. Each refusing row gives
// its reason, `managed`, beside it (clients-ux-52-p2), and a row that allows bypass gives none.
it.live("reports bypass as unavailable whenever creating a session in bypass would be refused", () =>
  Effect.gen(function* () {
    const deny = (resource: string) => ({
      experimental: { policies: [{ action: "permission.mode", resource, effect: "deny" }] },
    })
    const rows: ReadonlyArray<{
      readonly name: string
      readonly files: Parameters<typeof effective>[0]
      readonly bypass: boolean
    }> = [
      { name: "a user-scope permission.mode statement", files: { user: deny("bypass") }, bypass: false },
      { name: "a project-scope permission.mode statement", files: { project: deny("bypass") }, bypass: false },
      { name: "an organization statement", files: { managed: deny("bypass") }, bypass: false },
      { name: "a managed file that cannot be read", files: { managedUnreadable: true }, bypass: false },
      // Controls (class 14): a statement about another mode, and a user's allow over the project's deny.
      { name: "a statement about auto", files: { user: deny("auto") }, bypass: true },
      {
        name: "a user-scope allow after a project-scope deny",
        files: {
          project: deny("bypass"),
          user: { experimental: { policies: [{ action: "permission.mode", resource: "bypass", effect: "allow" }] } },
        },
        bypass: true,
      },
      { name: "no policy", files: {}, bypass: true },
    ]
    for (const row of rows)
      expect({ name: row.name, permissions: (yield* effective(row.files)).permissions }).toEqual({
        name: row.name,
        permissions: {
          bypass: row.bypass,
          ...(row.bypass ? {} : { bypass_reason: "managed" }),
          always: true,
          mode: "default" as const,
        },
      })
  }),
)

// clients-ux-21 (class 8): `permissions.mode` is the mode a session created here without one starts in, so a client can
// show it before its first session: the configured permission_mode of the highest scope that sets one, while it can be
// used, else default. The person's own config and a trusted project's set it; an untrusted project's is withheld. A
// configured mode that cannot be used (bypass turned off by the organization, auto, which nothing runs in M6) reads as
// default, as creation starts it. Mutations: report the configured mode without asking `availability`, and the
// managed and auto rows read their configured mode; read the first document that sets one, and the local row reads the
// project's.
it.live("reports the mode a session created without one starts in", () =>
  Effect.gen(function* () {
    const rows: ReadonlyArray<{
      readonly name: string
      readonly files: Parameters<typeof effective>[0]
      readonly trust?: { readonly implicit: boolean }
      readonly mode: Permission.Mode
    }> = [
      { name: "nothing configured", files: {}, mode: "default" },
      { name: "a project's accept-edits", files: { project: { permission_mode: "accept-edits" } }, mode: "accept-edits" },
      { name: "the person's dont-ask", files: { user: { permission_mode: "dont-ask" } }, mode: "dont-ask" },
      {
        name: "a local plan over the project's bypass",
        files: { project: { permission_mode: "bypass" }, local: { permission_mode: "plan" } },
        mode: "plan",
      },
      { name: "a project's bypass", files: { project: { permission_mode: "bypass" } }, mode: "bypass" },
      {
        name: "a project's bypass the organization turned off",
        files: { project: { permission_mode: "bypass" }, managed: { managed: { disable_bypass_permissions: true } } },
        mode: "default",
      },
      { name: "the person's auto", files: { user: { permission_mode: "auto" } }, mode: "default" },
      {
        name: "an untrusted project's accept-edits",
        files: { project: { permission_mode: "accept-edits" } },
        trust: { implicit: false },
        mode: "default",
      },
    ]
    for (const row of rows)
      expect({ name: row.name, mode: (yield* effective(row.files, {}, row.trust)).permissions?.mode }).toEqual({
        name: row.name,
        mode: row.mode,
      })
  }),
)

it.live("reports the plugin lists managed settings set, and an empty object when there are none", () =>
  Effect.gen(function* () {
    expect((yield* effective()).plugins).toEqual({})
    expect((yield* effective({ managed: { managed: { plugins: { block: [] } } } })).plugins).toEqual({ block: [] })
    // The marketplaces list stays on the server for the extensibility work.
    expect(
      (yield* effective({
        managed: { managed: { plugins: { allow: ["@corp/x"], block: ["acme.*"], marketplaces: ["https://m.example"] } } },
      })).plugins,
    ).toEqual({ allow: ["@corp/x"], block: ["acme.*"] })
    // The organization's name rides along so a client can say whose settings blocked a plugin.
    expect(
      (yield* effective({ managed: { managed: { organization: "Acme", plugins: { block: ["acme.*"] } } } })).plugins,
    ).toEqual({ block: ["acme.*"], organization: "Acme" })
    // A project's own file cannot set them.
    expect((yield* effective({ project: { managed: { plugins: { allow: [] } } } })).plugins).toEqual({})
  }),
)

it.live("reports whether managed settings run only the MCP servers they define", () =>
  Effect.gen(function* () {
    expect((yield* effective()).mcp).toEqual({ managed_only: false })
    expect((yield* effective({ managed: { managed: { mcp: { deny: ["x"] } } } })).mcp).toEqual({ managed_only: false })
    expect((yield* effective({ managed: { managed: { mcp: { managed_only: true } } } })).mcp).toEqual({
      managed_only: true,
    })
    // A project's own file cannot set it.
    expect((yield* effective({ project: { managed: { mcp: { managed_only: true } } } })).mcp).toEqual({
      managed_only: false,
    })
  }),
)

// A client that runs a command in a hook's place (the status line) asks here, so it follows the same two restrictions
// the hook runners do, in both spellings. A project's own file cannot set either one.
it.live("reports whether managed settings turn hooks off or allow only managed hooks", () =>
  Effect.gen(function* () {
    const open = { disabled: false, managed_only: false }
    expect((yield* effective()).hooks).toEqual(open)
    expect((yield* effective({ managed: { managed: {} } })).hooks).toEqual(open)
    expect((yield* effective({ managed: { managed: { disable_hooks: true } } })).hooks).toEqual({
      disabled: true,
      managed_only: false,
    })
    expect((yield* effective({ managed: { managed: { managed_hooks_only: true } } })).hooks).toEqual({
      disabled: false,
      managed_only: true,
    })
    expect((yield* effective({ managed: { hooks: { disabled: true } } })).hooks).toEqual({
      disabled: true,
      managed_only: false,
    })
    expect((yield* effective({ managed: { hooks: { managed_only: true } } })).hooks).toEqual({
      disabled: false,
      managed_only: true,
    })
    expect((yield* effective({ managed: { hooks: { disabled: false } } })).hooks).toEqual(open)
    expect((yield* effective({ project: { managed: { disable_hooks: true } } })).hooks).toEqual(open)
    expect((yield* effective({ project: { hooks: { disabled: true } } })).hooks).toEqual(open)
  }),
)

it.live("refuses with a 403 to add any MCP server when managed settings run only their own, and lists none else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("orbit-mcp-managed-only-")
      const global = path.join(tmp.path, "global")
      const project = path.join(tmp.path, "project")
      const managed = path.join(tmp.path, "managed")
      yield* Effect.promise(() =>
        Promise.all([global, project, managed].map((directory) => fs.mkdir(directory, { recursive: true }))),
      )
      const idle = { type: "local", command: ["unused"], disabled: true }
      yield* Effect.promise(() =>
        Promise.all([
          fs.writeFile(
            path.join(managed, "managed-settings.json"),
            JSON.stringify({ managed: { mcp: { managed_only: true } }, mcp: { servers: { org: idle } } }),
          ),
          fs.writeFile(path.join(global, "orbit.json"), JSON.stringify({ mcp: { servers: { person: idle } } })),
        ]),
      )
      yield* environment({ ORBIT_TEST_HOME: path.join(tmp.path, "home") })
      const server = yield* startServer(global, { managed })
      const url = (name: string) => {
        const target = new URL(`/api/experimental/mcp/${name}`, server.base)
        target.searchParams.set("location[directory]", project)
        return target
      }
      for (const name of ["stranger", "org"]) {
        const response = yield* Effect.promise(() =>
          fetch(url(name), {
            method: "PUT",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify({ config: idle }),
          }),
        )
        expect(response.status).toBe(403)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "ForbiddenError" })
      }
      const list = new URL("/api/mcp", server.base)
      list.searchParams.set("location[directory]", project)
      // Startup reconciles in the background. Waiting for the managed server is the control for the absences below: the
      // person's server and the refused ones had the same chance to be listed.
      const listed = yield* Effect.promise(() =>
        fetch(list, { headers: server.headers }).then((response) => response.json()),
      ).pipe(
        Effect.filterOrFail((body) => JSON.stringify(body).includes("org")),
        Effect.retry({ times: 100, schedule: Schedule.spaced("50 millis") }),
      )
      expect(JSON.stringify(listed)).not.toContain("person")
      expect(JSON.stringify(listed)).not.toContain("stranger")
    }),
  ),
)

it.live("refuses with a 403 to add an MCP server that managed settings block, and stores nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("orbit-mcp-blocked-")
      const global = path.join(tmp.path, "global")
      const project = path.join(tmp.path, "project")
      const managed = path.join(tmp.path, "managed")
      yield* Effect.promise(() =>
        Promise.all([global, project, managed].map((directory) => fs.mkdir(directory, { recursive: true }))),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(managed, "managed-settings.json"),
          JSON.stringify({ managed: { mcp: { deny: ["blocked"], allow: ["blocked", "fine"] } } }),
        ),
      )
      yield* environment({ ORBIT_TEST_HOME: path.join(tmp.path, "home") })
      const server = yield* startServer(global, { managed })
      const put = (name: string) => {
        const url = new URL(`/api/experimental/mcp/${name}`, server.base)
        url.searchParams.set("location[directory]", project)
        return Effect.promise(() =>
          fetch(url, {
            method: "PUT",
            headers: { ...server.headers, "content-type": "application/json" },
            body: JSON.stringify({ config: { type: "local", command: ["unused"], disabled: true } }),
          }),
        )
      }
      for (const name of ["blocked", "stranger"]) {
        const response = yield* put(name)
        expect(response.status).toBe(403)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({ _tag: "ForbiddenError" })
      }
      expect((yield* put("fine")).status).toBe(204)
    }),
  ),
)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
