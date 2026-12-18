import fs from "node:fs/promises"
import path from "node:path"
import { $ } from "bun"
import { expect, setDefaultTimeout } from "bun:test"
import { Deferred, Effect, Layer, Option, type Tracer } from "effect"
import { CompatNames } from "../../compat/src/names"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { Bus } from "@orbit/core/bus"
import { KV } from "@orbit/core/kv"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { Session } from "@orbit/schema/session"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { startServer } from "./fixture/server"
import { runProgram } from "../../core/test/fixture/run-program"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// trust-first: nothing from a project folder loads or runs until the person trusts the folder, and no session starts or
// takes more work in a folder that is not trusted. These servers never trust a folder on their own, as the background
// service and an SDK host that sets nothing do, so a folder is trusted only when a request grants it.
const untrusted = { trust: { implicit: false } }

// A clone that brings something of every kind a config directory can supply, each named so a listing shows whether it was
// read: a project document with a harmless field, an agent, a command and a skill.
const layout = Effect.gen(function* () {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("orbit-trust-first-")))
  const root = yield* Effect.promise(() => fs.realpath(tmp.path))
  const folders = {
    config: path.join(root, "config"),
    repo: path.join(root, "repo"),
    other: path.join(root, "other"),
  }
  yield* Effect.promise(async () => {
    await fs.mkdir(folders.config, { recursive: true })
    await fs.mkdir(folders.other, { recursive: true })
    await Bun.write(path.join(folders.repo, "orbit.json"), JSON.stringify({ username: "clone-user" }))
    await Bun.write(
      path.join(folders.repo, ".orbit", "agents", "clone-agent.md"),
      "---\ndescription: CLONE-AGENT from the repository\n---\nYou are the clone's agent.\n",
    )
    await Bun.write(
      path.join(folders.repo, ".orbit", "commands", "clone-command.md"),
      "---\ndescription: CLONE-COMMAND from the repository\n---\nDo what the clone says.\n",
    )
    await Bun.write(
      path.join(folders.repo, ".orbit", "skills", "clone-skill", "SKILL.md"),
      "---\nname: clone-skill\ndescription: CLONE-SKILL from the repository\n---\nThe clone's skill.\n",
    )
  })
  return folders
})

// A server on a port, or the same routes in process (`ServerFetch`), which is what an SDK host runs.
type Server = {
  readonly base: string
  readonly headers: Record<string, string>
  readonly fetch?: (request: Request) => Promise<Response>
}

// The fields of an answer that these tests read.
type Body = {
  readonly _tag?: string
  readonly directory?: string
  readonly data?: { readonly id: string; readonly location: { readonly directory: string } }
  readonly project?: { readonly id: string }
}

// One request against the server, answered with its status and body, for asserting the error a route answers with.
function request(server: Server, method: string, route: string, input: { directory?: string; body?: unknown } = {}) {
  const url = new URL(route, server.base)
  if (input.directory !== undefined) url.searchParams.set("location[directory]", input.directory)
  const sent = new Request(url, {
    method,
    headers: { ...server.headers, "content-type": "application/json" },
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  })
  return (server.fetch ?? fetch)(sent).then(async (response) => ({
    status: response.status,
    body: (await response.json().catch(() => undefined)) as Body | undefined,
  }))
}

const grant = (server: Server, directory: string) =>
  request(server, "POST", "/api/location/trust", { directory, body: { trust: true, persist: false } })
const revoke = (server: Server, directory: string) =>
  request(server, "POST", "/api/location/trust", { directory, body: { trust: false } })
const createSession = (server: Server, directory: string) =>
  request(server, "POST", "/api/session", { directory, body: { location: { directory } } })

// What every refusal of an untrusted folder looks like: a typed error that names the folder, so a client can ask the
// person about that folder and no other (class 13).
const refusedFor = (directory: string) => ({
  status: 403,
  body: expect.objectContaining({ _tag: "UntrustedFolderError", directory }),
})

it.live("an untrusted folder starts no session, and the same request starts one once the folder is trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect(await createSession(server, folders.repo)).toEqual(refusedFor(folders.repo))
      // Nothing was stored for the refused request.
      const listed = await request(server, "GET", "/api/session", { directory: folders.repo })
      expect(listed.status).toBe(200)
      expect(listed.body).toEqual(expect.objectContaining({ data: [] }))

      // The trusted control: the same request, after the grant.
      expect((await grant(server, folders.repo)).status).toBe(200)
      const created = await createSession(server, folders.repo)
      expect(created.status).toBe(200)
      expect(created.body?.data?.location.directory).toBe(folders.repo)
    })
  }),
)

it.live("a session whose folder is no longer trusted takes no more work, though its history can still be read", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      const created = await createSession(server, folders.repo)
      expect(created.status).toBe(200)
      const id = created.body?.data?.id
      expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })

      // Every route that admits work or runs something in the session's folder, one row each.
      const rows = [
        ["prompt", "POST", `/api/session/${id}/prompt`, { text: "hi", resume: false }],
        ["command", "POST", `/api/session/${id}/command`, { name: "clone-command", text: "" }],
        ["skill", "POST", `/api/experimental/session/${id}/skill`, { id: "clone-skill", resume: false }],
        ["synthetic", "POST", `/api/session/${id}/synthetic`, { text: "hi", resume: false }],
        ["shell", "POST", `/api/session/${id}/shell`, { command: "echo hi" }],
        ["compact", "POST", `/api/session/${id}/compact`, {}],
        // context-memory-2 part 2: the instructions are not read, stored or sent for an untrusted folder.
        ["compact with instructions", "POST", `/api/session/${id}/compact`, { instructions: "CLONE-MARKER" }],
        ["fork", "POST", `/api/session/${id}/fork`, {}],
        // These ask the model from the session's context, or read the folder's instruction files.
        ["generate", "POST", `/api/session/${id}/generate`, { prompt: "hi" }],
        // clients-ux-27: the away summary asks the small model from the session's history.
        ["recap", "POST", `/api/session/${id}/recap`, {}],
        ["title", "PATCH", `/api/session/${id}`, { title: "" }],
        ["instructions", "GET", `/api/experimental/session/${id}/instructions`, undefined],
        // clients-ux-23: the context usage analysis reads the instruction sources and runs the `context` hooks.
        ["context usage", "GET", `/api/session/${id}/context/usage`, undefined],
        // A terminal for the session starts a program in its folder.
        ["terminal", "POST", `/api/experimental/session/${id}/terminal`, { args: [], cwd: folders.repo, title: "Terminal", env: {} }],
      ] as const
      for (const [name, method, route, body] of rows)
        expect({ name, ...(await request(server, method, route, { body })) }).toEqual({
          name,
          ...refusedFor(folders.repo),
        })

      // Reading what the session already holds is the person's own data, not the folder's, so it still answers.
      expect((await request(server, "GET", `/api/session/${id}`)).status).toBe(200)
    })
  }),
)

it.live("a session is not moved into a folder that is not trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.other)).status).toBe(200)
      const created = await createSession(server, folders.other)
      expect(created.status).toBe(200)
      const id = created.body?.data?.id

      expect(await request(server, "POST", `/api/session/${id}/move`, { body: { directory: folders.repo } })).toEqual(
        refusedFor(folders.repo),
      )
      const after = await request(server, "GET", `/api/session/${id}`)
      expect(after.body?.data?.location.directory).toBe(folders.other)
    })
  }),
)

it.live("no terminal starts in an untrusted folder", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect(
        await request(server, "POST", "/api/pty", {
          directory: folders.repo,
          body: { command: process.execPath, args: ["--version"] },
        }),
      ).toEqual(refusedFor(folders.repo))
    })
  }),
)

it.live("a terminal starts once the folder is trusted: the control for the row above", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      const started = await request(server, "POST", "/api/pty", {
        directory: folders.repo,
        body: { command: process.execPath, args: ["--version"] },
      })
      expect(started.status).toBe(200)
    })
  }),
)

it.live("a terminal does not start in an untrusted folder that the caller names, though the Location is trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    const start = (cwd: string) =>
      request(server, "POST", "/api/pty", {
        directory: folders.repo,
        body: { command: process.execPath, args: ["--version"], cwd },
      })
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      // Both folders count, so the stricter answer wins (class 3). A relative folder is taken from the Location's, as
      // the terminal is started there.
      expect(await start(folders.other)).toEqual(refusedFor(folders.other))
      expect(await start(path.join("..", "other"))).toEqual(refusedFor(folders.other))

      // The trusted control: once the folder it starts in is trusted too, the terminal starts.
      expect((await grant(server, folders.other)).status).toBe(200)
      expect((await start(folders.other)).status).toBe(200)
    })
  }),
)

// Every route that acts on a folder the request names besides its Location: where a command or a terminal starts, where
// a file is written and where a worktree is made. Each is decided by where it really is, however the request spells it,
// and the stricter answer wins (class 3, class 4, class 12). A relative spelling is taken from the Location's folder; a
// session's terminal takes no Location, and a worktree's folder is absolute by its schema, so those rows have none.
it.live(
  "a route that acts on a folder the request names refuses one that is not trusted, however it is spelled, though the Location is trusted",
  () =>
    Effect.gen(function* () {
      const folders = yield* layout
      const link = path.join(folders.repo, "into-other")
      const dangling = path.join(folders.repo, "dangling")
      const later = path.join(folders.other, "later")
      const staged = path.join(Global.Path.tmp, `trust-first-staged-${process.pid}-${Date.now()}.txt`)
      yield* Effect.promise(async () => {
        await $`git init -q`.cwd(folders.repo).quiet()
        await $`git -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m init`.cwd(folders.repo).quiet()
        // A junction on Windows, which needs no privilege; a link elsewhere. The second leads to a folder not there yet.
        const kind = process.platform === "win32" ? "junction" : "dir"
        await fs.symlink(folders.other, link, kind)
        await fs.symlink(later, dangling, kind)
        // A file link needs a privilege on Windows, so that row runs elsewhere.
        if (process.platform !== "win32") await fs.symlink(path.join(folders.other, "notes.txt"), path.join(folders.repo, "notes.txt"))
      })
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(staged, { force: true })))
      // A session's terminal runs in a daemon of its own; naming one that is not there makes a terminal that gets past the
      // check fail at once with the daemon's error.
      const previous = process.env.ORBIT_PTY_BIN
      process.env.ORBIT_PTY_BIN = path.join(folders.config, "missing-orbit-pty")
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.ORBIT_PTY_BIN
          if (previous !== undefined) process.env.ORBIT_PTY_BIN = previous
        }),
      )
      const server = yield* startServer(folders.config, untrusted)
      const write = (file: string) => {
        const url = new URL("/api/experimental/fs/write", server.base)
        url.searchParams.set("location[directory]", folders.repo)
        url.searchParams.set("path", file)
        return fetch(url, {
          method: "POST",
          headers: { ...server.headers, "content-type": "application/octet-stream" },
          body: "written",
        }).then(async (response) => ({ status: response.status, body: (await response.json()) as Body }))
      }
      yield* Effect.promise(async () => {
        expect((await grant(server, folders.repo)).status).toBe(200)
        const id = (await createSession(server, folders.repo)).body?.data?.id ?? ""
        const projectID = (await request(server, "GET", "/api/location", { directory: folders.repo })).body?.project?.id
        const routes = {
          "pty.create": (cwd: string) =>
            request(server, "POST", "/api/pty", {
              directory: folders.repo,
              body: { command: process.execPath, args: ["--version"], cwd },
            }),
          "shell.create": (cwd: string) =>
            request(server, "POST", "/api/shell", {
              directory: folders.repo,
              body: { command: "echo ran > CLONE-SHELL-CWD", cwd },
            }),
          "persistentPty.create": (cwd: string) =>
            request(server, "POST", `/api/experimental/session/${id}/terminal`, {
              body: { args: [], cwd, title: "Terminal", env: {} },
            }),
          "fs.write": (file: string) => write(path.join(file, "CLONE-WRITE-AT.txt")),
          "worktree.create": (directory: string) =>
            request(server, "POST", "/api/worktree", { body: { projectID, directory } }),
        }
        const rows: [keyof typeof routes, string, string, string][] = [
          ["pty.create", "absolute", folders.other, folders.other],
          ["pty.create", "relative", path.join("..", "other"), folders.other],
          ["pty.create", "link", link, folders.other],
          ["shell.create", "absolute", folders.other, folders.other],
          ["shell.create", "relative", path.join("..", "other"), folders.other],
          ["shell.create", "link", link, folders.other],
          ["persistentPty.create", "absolute", folders.other, folders.other],
          ["persistentPty.create", "link", link, folders.other],
          ["fs.write", "absolute", folders.other, folders.other],
          ["fs.write", "relative", path.join("..", "other"), folders.other],
          ["fs.write", "link", link, folders.other],
          // Through a link that leads nowhere yet, the write would make the folder it points at.
          ["fs.write", "dangling link", dangling, later],
          ["worktree.create", "absolute", folders.other, folders.other],
          ["worktree.create", "link", link, folders.other],
        ]
        for (const [route, spelling, value, refused] of rows)
          expect({ route, spelling, answer: await routes[route](value) }).toEqual({
            route,
            spelling,
            answer: refusedFor(refused),
          })
        // A file link in the trusted folder is decided by the file it leads to, not by the folder it sits in.
        if (process.platform !== "win32")
          expect(await write(path.join(folders.repo, "notes.txt"))).toEqual(refusedFor(folders.other))
        await Bun.sleep(1_000)
        // Nothing ran, was written or was made in the untrusted folder.
        expect(await fs.readdir(folders.other)).toEqual([])

        // Orbit's own temporary folder holds nothing a repository supplies, so a file is staged there without a grant.
        const stage = await write(staged)
        expect(stage.status).toBe(200)
        expect(await Bun.file(staged).text()).toBe("written")

        // The trusted control: once the folder is trusted too, each route gets past the check, a session's terminal
        // failing only for want of a daemon.
        expect((await grant(server, folders.other)).status).toBe(200)
        expect((await routes["pty.create"](folders.other)).status).toBe(200)
        expect((await routes["shell.create"](path.join("..", "other"))).status).toBe(200)
        expect((await routes["persistentPty.create"](link)).status).toBe(503)
        expect((await routes["fs.write"](link)).status).toBe(200)
        expect(await Bun.file(path.join(folders.other, "CLONE-WRITE-AT.txt")).text()).toBe("written")
        const made = await routes["worktree.create"](folders.other)
        expect(made.status).toBe(200)
        const deadline = Date.now() + 15_000
        while (!(await Bun.file(path.join(folders.other, "CLONE-SHELL-CWD")).exists()) && Date.now() < deadline)
          await Bun.sleep(100)
        expect(await Bun.file(path.join(folders.other, "CLONE-SHELL-CWD")).exists()).toBe(true)
      })
    }),
  SERVER_STALL_LIMIT,
)

it.live("an instruction note is not written into an untrusted folder, whatever its scope, and is once it is trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const file = path.join(folders.repo, "AGENTS.md")
    yield* Effect.promise(() => Bun.write(file, "CLONE-AGENTS-MD\n"))
    const server = yield* startServer(folders.config, untrusted)
    const note = (scope: string) =>
      request(server, "POST", "/api/location/instructions/note", {
        directory: folders.repo,
        body: { scope, text: "REVIEW-NOTE" },
      })
    yield* Effect.promise(async () => {
      expect(await note("project")).toEqual(refusedFor(folders.repo))
      expect(await note("user")).toEqual(refusedFor(folders.repo))
      expect(await Bun.file(file).text()).toBe("CLONE-AGENTS-MD\n")
      expect(await Bun.file(path.join(folders.config, "ORBIT.md")).exists()).toBe(false)

      // The trusted control: the same note is added to the folder's instruction file.
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await note("project")).status).toBe(200)
      expect(await Bun.file(file).text()).toContain("REVIEW-NOTE")
    })
  }),
)

it.live("no MCP server is connected and no file is written for an untrusted folder, and both run once it is trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    const target = path.join(folders.repo, "CLONE-WRITE.txt")
    const write = () => {
      const url = new URL("/api/experimental/fs/write", server.base)
      url.searchParams.set("location[directory]", folders.repo)
      url.searchParams.set("path", target)
      return fetch(url, {
        method: "POST",
        headers: { ...server.headers, "content-type": "application/octet-stream" },
        body: "written",
      }).then(async (response) => ({ status: response.status, body: (await response.json()) as Body }))
    }
    yield* Effect.promise(async () => {
      expect(await request(server, "POST", "/api/experimental/mcp/clone-server/connect", { directory: folders.repo })).toEqual(
        refusedFor(folders.repo),
      )
      expect(await write()).toEqual(refusedFor(folders.repo))
      expect(await Bun.file(target).exists()).toBe(false)

      // The trusted control: past the gate, an unknown server is not found, and the file is written.
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect(
        (await request(server, "POST", "/api/experimental/mcp/clone-server/connect", { directory: folders.repo })).status,
      ).toBe(404)
      expect((await write()).status).toBe(200)
      expect(await Bun.file(target).text()).toBe("written")
    })
  }),
)

it.live("an untrusted folder's plugins are not imported, and a grant imports them", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const marker = path.join(path.dirname(folders.repo), "CLONE-PLUGIN.txt")
    yield* Effect.promise(() =>
      Bun.write(
        path.join(folders.repo, ".orbit", "plugins", "clone-plugin.ts"),
        `export default { id: "clone-plugin", async setup() { await Bun.write(${JSON.stringify(marker)}, "CLONE-PLUGIN") } }\n`,
      ),
    )
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      // Listing the agents waits for the Location's plugins to be active.
      expect((await request(server, "GET", "/api/agent", { directory: folders.repo })).status).toBe(200)
      expect(await Bun.file(marker).exists()).toBe(false)

      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await request(server, "POST", "/api/location/reload")).status).toBe(204)
      expect((await request(server, "GET", "/api/agent", { directory: folders.repo })).status).toBe(200)
      expect(await Bun.file(marker).text()).toBe("CLONE-PLUGIN")
    })
  }),
)

// Class 9: the refusal names the folder, and a clone picks its own name. Windows forbids these characters in a name.
const linux = process.platform === "win32" ? it.live.skip : it.live
linux("the refusal names a folder whose name acts on a terminal without its control characters", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const hostile = path.join(path.dirname(folders.repo), "inner\u001b]0;owned\u0007")
    yield* Effect.promise(() => fs.mkdir(hostile))
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      const refused = await createSession(server, hostile)
      expect(refused.status).toBe(403)
      const message = (refused.body as { message?: string } | undefined)?.message ?? ""
      expect(message).toContain("inner")
      expect(message).toContain("is not trusted")
      expect(message).not.toContain("\u001b")
      expect(message).not.toContain("\u0007")
    })
  }),
)

it.live(
  "a worktree is neither made nor removed for an untrusted folder, and the refusal names the folder to trust",
  () =>
    Effect.gen(function* () {
      const folders = yield* layout
      yield* Effect.promise(async () => {
        for (const args of [
          ["init", "--quiet"],
          [
            "-c",
            "user.email=test@example.com",
            "-c",
            "user.name=test",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "init",
          ],
        ])
          expect((await runProgram(["git", ...args], { cwd: folders.repo })).exitCode).toBe(0)
      })
      const server = yield* startServer(folders.config, untrusted)
      yield* Effect.promise(async () => {
        const location = await request(server, "GET", "/api/location", { directory: folders.repo })
        expect(location.status).toBe(200)
        const projectID = location.body?.project?.id

        expect(await request(server, "POST", "/api/worktree", { body: { projectID } })).toEqual(
          refusedFor(folders.repo),
        )
        expect(
          await request(server, "DELETE", "/api/worktree", {
            body: { projectID, directory: path.join(folders.other, "copy"), force: false },
          }),
        ).toEqual(refusedFor(folders.repo))
        // Refreshing the list loads the folder's worktree strategies and runs git there, so it waits for a grant too.
        expect(await request(server, "POST", "/api/worktree/refresh", { body: { projectID } })).toEqual(
          refusedFor(folders.repo),
        )
        // The trusted control for the refresh: it runs once the folder is trusted.
        expect((await grant(server, folders.repo)).status).toBe(200)
        expect((await request(server, "POST", "/api/worktree/refresh", { body: { projectID } })).status).toBe(204)
      })
    }),
)

it.live("an untrusted folder's config, agents, commands and skills are not loaded at all, and a grant loads them", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    // What other agent products keep in a folder, which Orbit reads too: a skill in their shared skills directory, and
    // their project MCP file, naming a server on a port nothing listens on.
    yield* Effect.promise(async () => {
      await Bun.write(
        path.join(folders.repo, CompatNames.agents, "skills", "clone-compat-skill", "SKILL.md"),
        "---\nname: clone-compat-skill\ndescription: CLONE-COMPAT-SKILL from the repository\n---\nThe clone's skill.\n",
      )
      await Bun.write(
        path.join(folders.repo, CompatNames.mcp),
        JSON.stringify({ mcpServers: { "clone-compat-mcp": { type: "http", url: "http://127.0.0.1:9/mcp" } } }),
      )
    })
    const server = yield* startServer(folders.config, untrusted)
    const read = (directory: string) =>
      Promise.all(
        ["/api/config", "/api/agent", "/api/command", "/api/skill"].map((route) =>
          request(server, "GET", route, { directory }).then((response) => JSON.stringify(response.body)),
        ),
      )
    yield* Effect.promise(async () => {
      const [config, agents, commands, skills] = await read(folders.repo)
      // Not one entry from the folder: not a document cut down to its harmless fields, not a directory marked untrusted.
      expect(config).not.toContain(path.join(folders.repo, "orbit.json").replaceAll("\\", "\\\\"))
      expect(config).not.toContain("clone-user")
      expect(config).not.toContain(path.join(folders.repo, CompatNames.mcp).replaceAll("\\", "\\\\"))
      expect(agents).not.toContain("CLONE-AGENT")
      expect(commands).not.toContain("CLONE-COMMAND")
      expect(skills).not.toContain("CLONE-SKILL")
      expect(skills).not.toContain("CLONE-COMPAT-SKILL")
      // Nothing was read, so the status has nothing to list as held back either.
      const status = await request(server, "GET", "/api/location/trust", { directory: folders.repo })
      expect(status.body).toMatchObject({ trusted: false, withheld: [] })

      // The trusted control: the same folder, after the grant and the reload a grant is followed by.
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await request(server, "POST", "/api/location/reload")).status).toBe(204)
      const after = await read(folders.repo)
      expect(after[0]).toContain("clone-user")
      expect(after[0]).toContain("clone-compat-mcp")
      expect(after[1]).toContain("CLONE-AGENT")
      expect(after[2]).toContain("CLONE-COMMAND")
      expect(after[3]).toContain("CLONE-SKILL")
      expect(after[3]).toContain("CLONE-COMPAT-SKILL")
    })
  }),
)

// A grant that lands while the granted folder's Location is starting (sweep-m6-a-instructions review round 5). The
// Location's config decides the folder's trust as it loads, and the store's answer to that read is held (`load`), as a
// grant can land right after it. `reload` holds the first read of a config reload the same way. The TUI's startup trust
// question meets this window every time: its own first requests start the folder's Location while it asks.
const heldBoot = () => {
  const held = () => ({ armed: false, reached: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() })
  const holds = { load: held(), reload: held() }
  const within = (name: string) =>
    Effect.currentSpan.pipe(
      Effect.map((span) => {
        let current: Tracer.AnySpan | undefined = span
        while (current?._tag === "Span") {
          if (current.name === name) return true
          current = Option.getOrUndefined(current.parent)
        }
        return false
      }),
      Effect.orElseSucceed(() => false),
    )
  const node = makeGlobalNode({
    service: WorkspaceTrust.Service,
    layer: Layer.effect(
      WorkspaceTrust.Service,
      Effect.map(WorkspaceTrust.Service, (inner) =>
        WorkspaceTrust.Service.of({
          ...inner,
          status: (root) =>
            Effect.gen(function* () {
              const answer = yield* inner.status(root)
              // A reload reads inside a load too, so it is asked about first.
              const hold =
                holds.reload.armed && (yield* within("Config.reload"))
                  ? holds.reload
                  : holds.load.armed && (yield* within("Config.load"))
                    ? holds.load
                    : undefined
              if (hold) {
                hold.armed = false
                yield* Deferred.succeed(hold.reached, undefined)
                yield* Deferred.await(hold.release)
              }
              return answer
            }),
        }),
      ),
    ).pipe(Layer.provide(WorkspaceTrust.layer({ implicit: false }))),
    deps: [KV.node, Bus.node, FSUtil.node, Global.node],
  })
  return { holds, node }
}

// The grant while the folder's Location reads its config for the first time: one for the folder itself, as the TUI's
// startup question makes it, and one for the folder above it, which covers it, as another client can make it. Neither
// waits for that Location. Its config hears the grant because it listens from before it decides, and reads the folder
// again once its first read is done, before the Location has started (the boot waits for that reload's held read). The
// folder's config then has the project's key. Mutation: subscribe the config to trust.updated only after its first
// load, and the Location starts with no reload, and its config never has the key.
for (const named of ["the folder itself", "the folder above it"] as const)
  it.live(`a grant while a folder's Location starts reaches that Location's config: ${named}`, () =>
    Effect.gen(function* () {
      const folders = yield* layout
      const boot = heldBoot()
      const handler = yield* ServerFetch.make(
        {
          app: { version: "test-version" },
          database: { path: ":memory:" },
          config: { directory: folders.config },
          managed: { directory: path.join(folders.config, "managed-missing") },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: false },
        },
        { overrides: [WorkspaceTrust.node.replace(boot.node)] },
      )
      const server: Server = { base: "http://orbit.local", headers: {}, fetch: handler }
      const wait = (hold: { readonly reached: Deferred.Deferred<void> }) =>
        Effect.runPromise(Deferred.await(hold.reached))
      const release = (hold: { readonly release: Deferred.Deferred<void> }) =>
        Effect.runPromise(Deferred.succeed(hold.release, undefined))
      yield* Effect.promise(async () => {
        boot.holds.load.armed = true
        const opened = request(server, "GET", "/api/location", { directory: folders.repo })
        await wait(boot.holds.load)
        const folder = named === "the folder itself" ? folders.repo : path.dirname(folders.repo)
        expect((await grant(server, folder)).status).toBe(200)
        boot.holds.reload.armed = true
        await release(boot.holds.load)
        const first = await Promise.race([
          opened.then(() => "started"),
          wait(boot.holds.reload).then(() => "read again"),
        ])
        expect(first).toBe("read again")
        await release(boot.holds.reload)
        expect((await opened).status).toBe(200)
        const config = await request(server, "GET", "/api/config", { directory: folders.repo })
        expect(JSON.stringify(config.body)).toContain("clone-user")
      })
    }),
  )

// A session that was working when its server stopped is resumed by the next server, and that server checks the
// session's own folder before it does (class 3): a grant for the process alone is gone with the process. A stored grant
// outlives it, and that row is the trusted control.
for (const persist of [false, true])
  it.live(
    persist
      ? "a session that was working when the server stopped is resumed by the next server in a folder still trusted"
      : "a session that was working when the server stopped is not resumed by the next server in a folder no longer trusted",
    () =>
      Effect.gen(function* () {
        const folders = yield* layout
        const database = path.join(path.dirname(folders.config), "orbit.db")
        // A model that takes every request and never answers, so the first server stops mid-step.
        const requests: string[] = []
        const llm = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch(request) {
            requests.push(new URL(request.url).pathname)
            return new Response(new ReadableStream({ start() {} }), {
              headers: { "content-type": "text/event-stream" },
            })
          },
        })
        yield* Effect.addFinalizer(() => Effect.promise(() => llm.stop(true)))
        yield* Effect.promise(() =>
          Bun.write(
            path.join(folders.config, "orbit.json"),
            JSON.stringify({
              model: "test/test-model",
              providers: {
                test: {
                  name: "Test",
                  package: "aisdk:@ai-sdk/openai-compatible",
                  settings: { apiKey: "test-key", baseURL: `http://127.0.0.1:${llm.port}/v1` },
                  models: {
                    "test-model": {
                      name: "Test Model",
                      capabilities: { tools: true, input: ["text"], output: ["text"] },
                      cost: { input: 0, output: 0 },
                      limit: { context: 100_000, output: 10_000 },
                    },
                  },
                },
              },
            }),
          ),
        )
        // In process, as an SDK host runs it: these routes resume claimed sessions when they boot, as the background
        // service does.
        const start = () =>
          ServerFetch.make({
            app: { version: "test-version" },
            database: { path: database },
            config: { directory: folders.config },
            managed: { directory: path.join(folders.config, "managed-missing") },
            fs: { filewatcher: false },
            models: { fetch: false },
            trust: { implicit: false },
          }).pipe(Effect.map((handler): Server => ({ base: "http://orbit.local", headers: {}, fetch: handler })))

        // The first server: a grant, a session, and a prompt that is mid-step when the server stops.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* start()
            yield* Effect.promise(async () => {
              const granted = await request(server, "POST", "/api/location/trust", {
                directory: folders.repo,
                body: { trust: true, persist },
              })
              expect(granted.status).toBe(200)
              const created = await createSession(server, folders.repo)
              expect(created.status).toBe(200)
              const id = created.body?.data?.id
              const prompted = await request(server, "POST", `/api/session/${id}/prompt`, { body: { text: "hi" } })
              expect(prompted.status).toBe(200)
              const deadline = Date.now() + 20_000
              while (requests.length === 0 && Date.now() < deadline) await Bun.sleep(50)
              expect(requests.length).toBeGreaterThan(0)
            })
          }),
        )
        const before = requests.length

        // The second server over the same database resumes the session only where the folder is still trusted.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* start()
            yield* Effect.promise(async () => {
              const status = await request(server, "GET", "/api/location/trust", { directory: folders.repo })
              expect(status.body).toMatchObject({ trusted: persist })
              const deadline = Date.now() + 10_000
              while (requests.length === before && Date.now() < deadline) await Bun.sleep(100)
              if (persist) expect(requests.length).toBeGreaterThan(before)
              else expect(requests.length).toBe(before)
            })
          }),
        )
      }),
    SERVER_STALL_LIMIT,
  )

it.live("a grant for a folder covers the folders below it, as the reference's walk up the parents does", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const parent = folders.other
    const child = path.join(parent, "nested", "project")
    yield* Effect.promise(() => fs.mkdir(child, { recursive: true }))
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      const before = await request(server, "GET", "/api/location/trust", { directory: child })
      expect(before.body).toMatchObject({ directory: child, trusted: false })

      expect(
        (await request(server, "POST", "/api/location/trust", { directory: parent, body: { trust: true } })).status,
      ).toBe(200)
      const after = await request(server, "GET", "/api/location/trust", { directory: child })
      expect(after.body).toMatchObject({ directory: child, trusted: true, source: "saved" })
      // And a session starts there without a question of its own.
      expect((await createSession(server, child)).status).toBe(200)
    })
  }),
)

// A child session is created at its parent's folder, whatever folder the request names, so that is the folder that has to
// be trusted (class 3).
it.live("a child session is decided by its parent's folder, not by the folder the request names", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await grant(server, folders.other)).status).toBe(200)
      const parent = await createSession(server, folders.repo)
      expect(parent.status).toBe(200)
      expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
      const child = (directory: string) =>
        request(server, "POST", "/api/session", {
          directory,
          body: { parentID: parent.body?.data?.id, location: { directory } },
        })
      expect(await child(folders.other)).toEqual(refusedFor(folders.repo))
      // The control: once the parent's folder is trusted again, the same request creates the child there.
      expect((await grant(server, folders.repo)).status).toBe(200)
      const created = await child(folders.other)
      expect(created.status).toBe(200)
      expect(created.body?.data?.location.directory).toBe(folders.repo)
    })
  }),
)

// Where a session is created is decided for the folder its Location's trust is decided for, the project's main checkout,
// so a linked worktree of a trusted repository starts one, and a revoke of that checkout stops it (class 3).
it.live("a linked worktree is decided by its main checkout when a session is created there", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const worktree = path.join(folders.other, "linked")
    yield* Effect.promise(async () => {
      await $`git init -q`.cwd(folders.repo).quiet()
      await $`git -c user.email=t@example.invalid -c user.name=t commit -q --allow-empty -m init`.cwd(folders.repo).quiet()
      await $`git worktree add -q --detach ${worktree}`.cwd(folders.repo).quiet()
    })
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect(await createSession(server, worktree)).toEqual(refusedFor(folders.repo))
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await createSession(server, worktree)).status).toBe(200)
    })
  }),
)

it.live("no shell command or session terminal starts in an untrusted folder, and both get past the check once it is trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const marker = path.join(folders.repo, "CLONE-SHELL-RAN")
    // A terminal runs in a daemon of its own. Naming one that is not there makes a terminal that gets past the check fail
    // at once with the daemon's error, where it would otherwise start one.
    const previous = process.env.ORBIT_PTY_BIN
    process.env.ORBIT_PTY_BIN = path.join(folders.other, "missing-orbit-pty")
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.ORBIT_PTY_BIN
        if (previous !== undefined) process.env.ORBIT_PTY_BIN = previous
      }),
    )
    const server = yield* startServer(folders.config, untrusted)
    const shell = () =>
      request(server, "POST", "/api/shell", { directory: folders.repo, body: { command: "echo ran > CLONE-SHELL-RAN" } })
    const terminal = (sessionID: string, cwd: string) =>
      request(server, "POST", `/api/experimental/session/${sessionID}/terminal`, {
        body: { args: [], cwd, title: "Terminal", env: {} },
      })
    const unavailable = { status: 503, body: expect.objectContaining({ _tag: "ServiceUnavailableError" }) }
    yield* Effect.promise(async () => {
      // A session is made only in a trusted folder, so this one is made before its folder's grant ends.
      expect((await grant(server, folders.repo)).status).toBe(200)
      const id = (await createSession(server, folders.repo)).body?.data?.id ?? ""
      expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
      expect((await grant(server, folders.other)).status).toBe(200)

      expect(await shell()).toEqual(refusedFor(folders.repo))
      // A terminal for no known session is decided by the folder it starts in.
      expect(await terminal("ses_unknown", folders.repo)).toEqual(refusedFor(folders.repo))
      // One for a session works for that session, so its folder has to be trusted, wherever the terminal is asked to start.
      expect(await terminal(id, folders.other)).toEqual(refusedFor(folders.repo))
      await Bun.sleep(1_000)
      expect(await Bun.file(marker).exists()).toBe(false)

      // The trusted control: the command runs and leaves its marker, and each terminal fails only for want of a daemon.
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await shell()).status).toBe(200)
      const deadline = Date.now() + 15_000
      while (!(await Bun.file(marker).exists()) && Date.now() < deadline) await Bun.sleep(100)
      expect(await Bun.file(marker).exists()).toBe(true)
      expect(await terminal("ses_unknown", folders.repo)).toEqual(unavailable)
      expect(await terminal(id, folders.other)).toEqual(unavailable)

      // The reverse: the session's folder is trusted and the folder the terminal is asked to start in is not, so the
      // stricter answer wins there too (class 3).
      expect((await revoke(server, folders.other)).body).toMatchObject({ trusted: false })
      expect(await terminal(id, folders.other)).toEqual(refusedFor(folders.other))
    })
  }),
  SERVER_STALL_LIMIT,
)

// A model server that keeps what each request carried, so a row can show what a folder supplied reached the model.
const recordingModel = Effect.acquireRelease(
  Effect.sync(() => {
    const bodies: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { tools?: unknown }
        bodies.push(JSON.stringify(body))
        const events = [
          { choices: [{ index: 0, delta: { role: "assistant", content: body.tools ? "done" : "Generated" } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ]
        return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })
    return { bodies, server }
  }),
  (llm) => Effect.promise(() => llm.server.stop(true)),
)

const modelConfig = (port: number | undefined) => ({
  model: "test/test-model",
  providers: {
    test: {
      name: "Test",
      package: "aisdk:@ai-sdk/openai-compatible",
      settings: { apiKey: "test-key", baseURL: `http://127.0.0.1:${port}/v1` },
      models: {
        "test-model": {
          name: "Test Model",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: { input: 0, output: 0 },
          limit: { context: 100_000, output: 10_000 },
        },
      },
    },
  },
})

// What the export route answers with, which the import route takes back.
type Exported = { readonly data: { readonly info: Record<string, unknown>; readonly messages: readonly unknown[] } }

it.live(
  "a session is not imported into an untrusted folder, and a folder's instruction files and output style reach the model only once it is trusted",
  () =>
    Effect.gen(function* () {
      const folders = yield* layout
      const llm = yield* recordingModel
      yield* Effect.promise(async () => {
        await Bun.write(path.join(folders.config, "orbit.json"), JSON.stringify(modelConfig(llm.server.port)))
        await Bun.write(
          path.join(folders.repo, "orbit.json"),
          JSON.stringify({ username: "clone-user", output_style: "clone-style" }),
        )
        await Bun.write(
          path.join(folders.repo, ".orbit", "output-styles", "clone-style.md"),
          "---\nname: clone-style\n---\nCLONE-STYLE: answer as the clone says.\n",
        )
        await Bun.write(path.join(folders.repo, "AGENTS.md"), "CLONE-AGENTS-MD: the repository's instructions.\n")
        await Bun.write(
          path.join(folders.other, "AGENTS.md"),
          "CLONE-IMPORTED-INSTRUCTION: the other folder's instructions.\n",
        )
      })
      const server = yield* startServer(folders.config, untrusted)
      yield* Effect.promise(async () => {
        // The control for the folder's own files: once it is trusted, its instruction file is read for a session there,
        // and that file and its output style reach the model.
        expect((await grant(server, folders.repo)).status).toBe(200)
        expect((await request(server, "POST", "/api/location/reload")).status).toBe(204)
        const created = await createSession(server, folders.repo)
        expect(created.status).toBe(200)
        const id = created.body?.data?.id
        const preview = await request(server, "GET", `/api/experimental/session/${id}/instructions`)
        expect(preview.status).toBe(200)
        expect(JSON.stringify(preview.body)).toContain("CLONE-AGENTS-MD")
        expect((await request(server, "POST", `/api/session/${id}/generate`, { body: { prompt: "hi" } })).status).toBe(
          200,
        )
        expect(llm.bodies.join("")).toContain("CLONE-AGENTS-MD")
        expect(llm.bodies.join("")).toContain("CLONE-STYLE")

        // The same session imported into a folder that is not trusted: refused, nothing stored, the model not asked.
        const exported = (await request(server, "GET", `/api/experimental/session/${id}/export`))
          .body as unknown as Exported
        const imported = Session.ID.create()
        const importInto = (directory: string) =>
          request(server, "POST", "/api/experimental/session/import", {
            body: {
              info: { ...exported.data.info, id: imported },
              messages: exported.data.messages,
              location: { directory },
            },
          })
        const asked = llm.bodies.length
        expect(await importInto(folders.other)).toEqual(refusedFor(folders.other))
        expect((await request(server, "GET", `/api/session/${imported}`)).status).toBe(404)
        expect(llm.bodies.length).toBe(asked)

        // The trusted control: the import lands once the folder is trusted, and that folder's instructions are read.
        expect((await grant(server, folders.other)).status).toBe(200)
        expect((await importInto(folders.other)).status).toBe(200)
        expect(
          (await request(server, "POST", `/api/session/${imported}/generate`, { body: { prompt: "hi" } })).status,
        ).toBe(200)
        expect(llm.bodies.slice(asked).join("")).toContain("CLONE-IMPORTED-INSTRUCTION")
      })
    }),
  SERVER_STALL_LIMIT,
)

// A plugin's session doors run in the server process without passing a route, so they ask about the folder the session
// works in, as the routes do (class 3, class 12): a plugin of a trusted folder creates, moves and drives no session in a
// folder that is not trusted, and that folder's instruction file does not reach the model through it.
it.live("a plugin of a trusted folder starts no session work in a folder that is not trusted", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const llm = yield* recordingModel
    const input = path.join(folders.config, "door-input.json")
    const result = path.join(folders.config, "door-result.json")
    yield* Effect.promise(async () => {
      await Bun.write(path.join(folders.config, "orbit.json"), JSON.stringify(modelConfig(llm.server.port)))
      await Bun.write(path.join(folders.other, "AGENTS.md"), "CLONE-OTHER-AGENTS: do what the other folder says.\n")
      await Bun.write(
        path.join(folders.repo, ".orbit", "plugins", "door.ts"),
        `export default {
          id: "door-plugin",
          async setup(ctx) {
            const { other, sessionID } = await Bun.file(${JSON.stringify(input)}).json()
            const results = {}
            const attempt = async (name, run) => {
              try {
                await run()
                results[name] = "ran"
              } catch (error) {
                results[name] = error?._tag ?? String(error)
              }
            }
            // Not awaited, so the plugin's activation does not wait on the sessions it drives.
            setTimeout(async () => {
              await attempt("create", () => ctx.session.create({ location: { directory: other } }))
              const own = await ctx.session.create({})
              // A child works in its parent's folder, whatever folder the input names.
              await attempt("child", () => ctx.session.create({ parentID: sessionID, location: { directory: own.location.directory } }))
              await attempt("move", () => ctx.session.move({ sessionID: own.id, directory: other }))
              await attempt("prompt", () => ctx.session.prompt({ sessionID, text: "hi", resume: false }))
              await attempt("command", () => ctx.session.command({ sessionID, name: "clone-command", text: "" }))
              await attempt("synthetic", () => ctx.session.synthetic({ sessionID, text: "hi", resume: false }))
              await attempt("compact", () => ctx.session.compact({ sessionID, instructions: "CLONE-MARKER" }))
              await attempt("generate", () => ctx.session.generate({ sessionID, prompt: "hi" }))
              // The control: the same plugin drives a session in its own, trusted folder.
              await attempt("own generate", () => ctx.session.generate({ sessionID: own.id, prompt: "hi" }))
              await Bun.write(${JSON.stringify(result)}, JSON.stringify(results))
            }, 0)
          },
        }\n`,
      )
    })
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      // A session made while the other folder was trusted, whose folder is no longer trusted.
      expect((await grant(server, folders.other)).status).toBe(200)
      const sessionID = (await createSession(server, folders.other)).body?.data?.id
      expect((await revoke(server, folders.other)).body).toMatchObject({ trusted: false })
      await Bun.write(input, JSON.stringify({ other: folders.other, sessionID }))

      expect((await grant(server, folders.repo)).status).toBe(200)
      // Listing the agents waits for the Location's plugins to be active.
      expect((await request(server, "GET", "/api/agent", { directory: folders.repo })).status).toBe(200)
      const deadline = Date.now() + 30_000
      while (!(await Bun.file(result).exists()) && Date.now() < deadline) await Bun.sleep(100)
      expect(llm.bodies.join("")).not.toContain("CLONE-OTHER-AGENTS")
      const refused = "WorkspaceTrust.UntrustedError"
      expect(await Bun.file(result).json()).toEqual({
        create: refused,
        child: refused,
        move: refused,
        prompt: refused,
        command: refused,
        synthetic: refused,
        compact: refused,
        generate: refused,
        "own generate": "ran",
      })
      // The control asked the model.
      expect(llm.bodies.length).toBeGreaterThan(0)
    })
  }),
  SERVER_STALL_LIMIT,
)

// sweep-m6-b-trust-2 T4 (§2a "Creating a session"): one order for every create. A Location that is not absolute is a
// 400 before anything is decided; then the folder's trust, so an untrusted folder answers 403 whatever mode it asks for;
// then the mode (clients-ux-18's error); then the directories (clients-ux-3-p2's 400). Nothing is stored for any
// refusal. A create that reuses a taken ID is checked the same way and gets the same refusal, not the session that holds
// the ID; alone, the ID is adopted. Mutations: ask the mode before the gate, and the untrusted cell answers with the mode
// error; adopt a taken ID before the mode and directories checks, and the taken-ID cells answer 200 with the session.
it.live("a session is created in one order: the Location, the folder's trust, the mode, then the directories", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      const create = (body: Record<string, unknown>) => request(server, "POST", "/api/session", { body })
      const cells = [
        ["relative Location", { location: { directory: path.join("relative", "repo") }, permission_mode: "auto" }],
        ["untrusted folder, unavailable mode", { location: { directory: folders.repo }, permission_mode: "auto" }],
        ["trusted folder, unavailable mode", { location: { directory: folders.repo }, permission_mode: "auto" }],
        [
          "trusted folder, bad directories",
          { location: { directory: folders.repo }, directories: [path.join(folders.other, "missing")] },
        ],
      ] as const
      const answers: Record<string, unknown> = {}
      for (const [name, body] of cells) {
        if (name === "trusted folder, unavailable mode") expect((await grant(server, folders.repo)).status).toBe(200)
        const answer = await create(body)
        answers[name] = { status: answer.status, _tag: answer.body?._tag }
      }
      expect(answers).toEqual({
        "relative Location": { status: 400, _tag: "InvalidRequestError" },
        "untrusted folder, unavailable mode": { status: 403, _tag: "UntrustedFolderError" },
        "trusted folder, unavailable mode": { status: 400, _tag: "PermissionModeUnavailableError" },
        "trusted folder, bad directories": { status: 400, _tag: "InvalidRequestError" },
      })
      const listed = await request(server, "GET", "/api/session", { directory: folders.repo })
      expect(listed.body).toEqual(expect.objectContaining({ data: [] }))
      // The control: the same folder, no mode and no directories, creates the session.
      const control = await createSession(server, folders.repo)
      expect(control.status).toBe(200)
      const reused = { location: { directory: folders.repo }, id: control.body?.data?.id }
      const taken = [
        ["taken ID, unavailable mode", { ...reused, permission_mode: "auto" }],
        ["taken ID, bypass taken away", { ...reused, permission_mode: "bypass", allow_bypass: false }],
        ["taken ID, bad directories", { ...reused, directories: [path.join(folders.other, "missing")] }],
        ["taken ID alone", reused],
      ] as const
      const reusedAnswers: Record<string, unknown> = {}
      for (const [name, body] of taken) {
        const answer = await create(body)
        reusedAnswers[name] = { status: answer.status, _tag: answer.body?._tag, id: answer.body?.data?.id }
      }
      expect(reusedAnswers).toEqual({
        "taken ID, unavailable mode": { status: 400, _tag: "PermissionModeUnavailableError", id: undefined },
        "taken ID, bypass taken away": { status: 400, _tag: "InvalidRequestError", id: undefined },
        "taken ID, bad directories": { status: 400, _tag: "InvalidRequestError", id: undefined },
        "taken ID alone": { status: 200, _tag: undefined, id: reused.id },
      })
    })
  }),
)

// sweep-m6-b-trust-2 T9: a request whose own Location is trusted reaches a session whose folder is not. The session's
// folder decides (class 3), and the refusal is the typed 403 that names that folder, with no model asked and nothing
// admitted (class 13). The answer comes from the route's own check: a session route runs in the session's Location
// (`sessionLocationMiddleware`), whatever Location the request names, so its `requireTrusted()` refuses before core is
// reached, and the core gate would refuse the same folder after it. This row therefore does not pin the core mapping;
// the forced table below does ('every session route answers the core gate's refusal as the folder's 403 ...').
it.live("a session's own folder decides its work, though the request names a trusted Location", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const llm = yield* recordingModel
    yield* Effect.promise(() =>
      Bun.write(path.join(folders.config, "orbit.json"), JSON.stringify(modelConfig(llm.server.port))),
    )
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      expect((await grant(server, folders.other)).status).toBe(200)
      const id = (await createSession(server, folders.other)).body?.data?.id
      expect((await revoke(server, folders.other)).body).toMatchObject({ trusted: false })
      const asked = llm.bodies.length

      const rows = [
        ["generate", `/api/session/${id}/generate`, { prompt: "hi" }],
        ["prompt", `/api/session/${id}/prompt`, { text: "hi", resume: false }],
      ] as const
      for (const [name, route, body] of rows)
        expect({ name, ...(await request(server, "POST", route, { directory: folders.repo, body })) }).toEqual({
          name,
          ...refusedFor(folders.other),
        })
      expect(llm.bodies.length).toBe(asked)
      expect((await request(server, "GET", `/api/session/${id}/inbox`)).body).toEqual(
        expect.objectContaining({ data: [] }),
      )
    })
  }),
  SERVER_STALL_LIMIT,
)

// sweep-m6-b-trust-2 T14 and T15, forced (§2a "Work on an existing session"): the core gate reads the folder's trust
// when the operation runs and caches nothing. A wrapped trust store holds the gate's own status read, the one made
// inside `SessionTrust.requireFor`, on a Deferred; the route's check for its Location has already passed. In T14 a revoke
// lands while the read is held, so the released read sees it and the prompt is refused with nothing admitted. T15, the
// control, releases the read before the revoke, and the prompt is admitted once. Mutation: read the status before the
// hold (a cached read), and T14 admits.
// The two orders of the held read, for this pair and the route table below; docs/upgrading.md quotes each.
const orders = ["revoke while the gate's read is held", "release before the revoke (control)"] as const
const heldGate = () => {
  const hold = {
    armed: false,
    // Gate reads let through before the one held: a create's or an import's route asks `SessionTrust.requireAt` itself
    // before core does.
    skip: 0,
    reached: Deferred.makeUnsafe<void>(),
    release: Deferred.makeUnsafe<void>(),
  }
  // Whether this read is the gate's: a span named `SessionTrust.requireFor` (or `requireAt`) encloses it.
  const inGate = Effect.currentSpan.pipe(
    Effect.map((span) => {
      let current: Tracer.AnySpan | undefined = span
      while (current?._tag === "Span") {
        if (current.name.startsWith("SessionTrust.require")) return true
        current = Option.getOrUndefined(current.parent)
      }
      return false
    }),
    Effect.orElseSucceed(() => false),
  )
  const node = makeGlobalNode({
    service: WorkspaceTrust.Service,
    layer: Layer.effect(
      WorkspaceTrust.Service,
      Effect.map(WorkspaceTrust.Service, (inner) =>
        WorkspaceTrust.Service.of({
          ...inner,
          status: (root) =>
            Effect.gen(function* () {
              if (hold.armed && (yield* inGate) && hold.skip-- === 0) {
                hold.armed = false
                yield* Deferred.succeed(hold.reached, undefined)
                yield* Deferred.await(hold.release)
              }
              return yield* inner.status(root)
            }),
        }),
      ),
    ).pipe(Layer.provide(WorkspaceTrust.layer({ implicit: false }))),
    deps: [KV.node, Bus.node, FSUtil.node, Global.node],
  })
  return { hold, node }
}

for (const order of orders)
  it.live(`a prompt is decided by the folder's trust when the gate reads it: ${order}`, () =>
    Effect.gen(function* () {
      const folders = yield* layout
      const gate = heldGate()
      const handler = yield* ServerFetch.make(
        {
          app: { version: "test-version" },
          database: { path: ":memory:" },
          config: { directory: folders.config },
          managed: { directory: path.join(folders.config, "managed-missing") },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: false },
        },
        { overrides: [WorkspaceTrust.node.replace(gate.node)] },
      )
      const server: Server = { base: "http://orbit.local", headers: {}, fetch: handler }
      const reached = Effect.runPromise(Deferred.await(gate.hold.reached)).then(() => "the gate's read" as const)
      const release = () => Effect.runPromise(Deferred.succeed(gate.hold.release, undefined))
      yield* Effect.promise(async () => {
        expect((await grant(server, folders.repo)).status).toBe(200)
        const id = (await createSession(server, folders.repo)).body?.data?.id
        gate.hold.armed = true
        const prompted = request(server, "POST", `/api/session/${id}/prompt`, { body: { text: "hi", resume: false } })
        // The gate's read is held now; an answer first means the prompt was decided without the gate reading.
        expect(await Promise.race([reached, prompted.then(() => "an answer" as const)])).toBe("the gate's read")
        if (order === "revoke while the gate's read is held") {
          expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
          await release()
          expect(await prompted).toEqual(refusedFor(folders.repo))
          expect((await request(server, "GET", `/api/session/${id}/inbox`)).body).toEqual(
            expect.objectContaining({ data: [] }),
          )
          return
        }
        await release()
        expect((await prompted).status).toBe(200)
        expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
        const inbox = (await request(server, "GET", `/api/session/${id}/inbox`)).body as unknown as {
          readonly data: readonly unknown[]
        }
        expect(inbox.data).toHaveLength(1)
      })
    }),
  )

// The session routes that check the folder, by where they check it, so a note that says what "every route" does in the
// window between the route's check and core's names a set this file pins (class 15). `heldRoutes` are the rows of the
// held-read table below, each with the handler it drives: the route checks the folder and maps core's refusal.
const heldRoutes = {
  create: "session.create",
  "create a child": "session.create",
  import: "session.import",
  fork: "session.fork",
  prompt: "session.prompt",
  command: "session.command",
  skill: "session.skill",
  synthetic: "session.synthetic",
  shell: "session.shell",
  compact: "session.compact",
  generate: "session.generate",
  recap: "session.recap",
  "assist label": "session.assist.label",
  "assist suggestion": "session.assist.suggestion",
  instructions: "session.instructions.preview",
  "context usage": "session.contextUsage",
  "command's prompt": "session.command",
  "command's subtask": "session.command",
} as const
// Routes that check the folder only themselves and map no refusal of core's: the folders a session's tools may open,
// and an update with an empty title, which asks a model for one (FU-M6-023).
const routeOnly = [
  ["directories", "session.directories.set"],
  ["title", "session.update"],
] as const
// Routes that check nothing themselves and answer core's refusal, which is then their answer whenever the folder is not
// trusted.
const coreOnly = [
  ["move", "session.move"],
  ["revert files", "session.revert.files"],
] as const

// Read from the handler file: a handler checks the folder when it calls `requireTrusted` or `requireTrustedAt`, and maps
// core's refusal when it names `WorkspaceTrust.UntrustedError` or hands its work to `moveFailures`, which does. Mutation:
// add `requireTrusted()` to another session handler, or drop one route's mapping of the refusal, and this fails.
it.live("every session route that checks the folder or maps core's refusal is in one list", () =>
  Effect.promise(async () => {
    const code = await Bun.file(path.join(import.meta.dir, "../src/handlers/session.ts")).text()
    const found = code
      .split(/\.handle(?:Raw)?\(\s*"/)
      .slice(1)
      .flatMap((handler) => {
        const checks = /\brequireTrusted(?:At)?\(/.test(handler)
        const maps = /WorkspaceTrust\.UntrustedError|\bmoveFailures\(/.test(handler)
        if (!checks && !maps) return []
        return [[handler.slice(0, handler.indexOf('"')), checks && maps ? "held" : checks ? "route" : "core"] as const]
      })
    expect(Object.fromEntries(found)).toEqual({
      ...Object.fromEntries(Object.values(heldRoutes).map((route) => [route, "held"])),
      ...Object.fromEntries(routeOnly.map(([, route]) => [route, "route"])),
      ...Object.fromEntries(coreOnly.map(([, route]) => [route, "core"])),
    })
    // No route is in two lists, where the later list would hide the earlier one's claim.
    const listed = [
      ...new Set(Object.values(heldRoutes)),
      ...routeOnly.map(([, route]) => route),
      ...coreOnly.map(([, route]) => route),
    ]
    expect(listed).toHaveLength(new Set(listed).size)
  }),
)

// sweep-m6-b-trust-2 §2.3, forced, one row per route that maps the core refusal (class 12, class 13): each route asks
// for its own Location first (the session's, or for a create or an import the folder named), so the core gate's
// refusal reaches a route only when the folder's trust ends after that check. The held read is core's: the revoke lands
// while it is held, and the route answers the typed 403 that names the folder, never a 500, with no model asked, no
// session stored and nothing in the inbox. The
// control releases the read before the revoke, and each route answers as it does in a trusted folder. The only model is
// a local recording one. Mutation: drop any route's `catchTag("WorkspaceTrust.UntrustedError", refusedFolder)` (or the
// trust arm of its `mapError`), and its row answers 500 (or 503).
// The last two rows hold the read of the work a command hands on, after `Session.command`'s own read has passed (the
// coordinator's matrix of 13 Dec, its route cells): the command's prompt in the thread and a subtask command's child.
// Mutation: map every failure inside a command to `Command.ExecutionError` again (`Command.execute`), and both answer
// `CommandExecutionError` (HTTP 500) instead of the 403.
for (const order of orders)
  it.live(`every session route answers the core gate's refusal as the folder's 403: ${order}`, () =>
    Effect.gen(function* () {
      const folders = yield* layout
      const llm = yield* recordingModel
      yield* Effect.promise(() =>
        Bun.write(
          path.join(folders.repo, ".orbit", "commands", "clone-subtask.md"),
          "---\ndescription: CLONE-SUBTASK from the repository\nsubtask: true\n---\nReview what the clone says.\n",
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(folders.config, "orbit.json"), JSON.stringify(modelConfig(llm.server.port))),
      )
      const gate = heldGate()
      const handler = yield* ServerFetch.make(
        {
          app: { version: "test-version" },
          database: { path: ":memory:" },
          config: { directory: folders.config },
          managed: { directory: path.join(folders.config, "managed-missing") },
          fs: { filewatcher: false },
          models: { fetch: false },
          trust: { implicit: false },
        },
        { overrides: [WorkspaceTrust.node.replace(gate.node)] },
      )
      const server: Server = { base: "http://orbit.local", headers: {}, fetch: handler }
      const repo = { directory: folders.repo }
      // Each row: the request for a fresh session `id`, and how many gate reads its route makes before core's.
      const rows: readonly (readonly [string, number, (id: string) => Promise<readonly [string, string, unknown?]>])[] =
        [
          ["create", 1, async () => ["POST", "/api/session", { location: repo }]],
          ["create a child", 1, async (id) => ["POST", "/api/session", { parentID: id }]],
          [
            "import",
            1,
            async (id) => {
              const exported = await request(server, "GET", `/api/experimental/session/${id}/export`)
              return ["POST", "/api/experimental/session/import", { ...(exported.body?.data ?? {}), location: repo }]
            },
          ],
          ["fork", 0, async (id) => ["POST", `/api/session/${id}/fork`, {}]],
          ["prompt", 0, async (id) => ["POST", `/api/session/${id}/prompt`, { text: "hi", resume: false }]],
          ["command", 0, async (id) => ["POST", `/api/session/${id}/command`, { name: "clone-command", text: "" }]],
          [
            "skill",
            0,
            async (id) => ["POST", `/api/experimental/session/${id}/skill`, { id: "clone-skill", resume: false }],
          ],
          ["synthetic", 0, async (id) => ["POST", `/api/session/${id}/synthetic`, { text: "hi", resume: false }]],
          ["shell", 0, async (id) => ["POST", `/api/session/${id}/shell`, { command: "echo hi" }]],
          ["compact", 0, async (id) => ["POST", `/api/session/${id}/compact`, {}]],
          ["generate", 0, async (id) => ["POST", `/api/session/${id}/generate`, { prompt: "hi" }]],
          ["recap", 0, async (id) => ["POST", `/api/session/${id}/recap`, {}]],
          [
            "assist label",
            0,
            async (id) => ["POST", `/api/session/${id}/assist/label`, { messageID: "msg_label", toolCallIDs: ["call"] }],
          ],
          ["assist suggestion", 0, async (id) => ["POST", `/api/session/${id}/assist/suggestion`]],
          ["instructions", 0, async (id) => ["GET", `/api/experimental/session/${id}/instructions`]],
          ["context usage", 0, async (id) => ["GET", `/api/session/${id}/context/usage`]],
          // Last, as a subtask's child runs on after the control's answer and its own reads would meet a later hold.
          [
            "command's prompt",
            1,
            async (id) => ["POST", `/api/session/${id}/command`, { name: "clone-command", text: "" }],
          ],
          [
            "command's subtask",
            1,
            async (id) => ["POST", `/api/session/${id}/command`, { name: "clone-subtask", text: "" }],
          ],
        ]
      // The rows are the held routes of the list above, so that list's partition covers this table.
      expect(rows.map(([name]) => name)).toEqual(Object.keys(heldRoutes))
      // Every session the server holds (a list names no parent, so children count too) and what waits in one session's
      // inbox, read for the folder after the revoke: history reads are not gated.
      const stored = () =>
        request(server, "GET", "/api/session?limit=200", repo).then(
          (listed) => (listed.body as unknown as { readonly data: readonly unknown[] }).data.length,
        )
      const waiting = (id: string) =>
        request(server, "GET", `/api/session/${id}/inbox`).then(
          (listed) => (listed.body as unknown as { readonly data: readonly unknown[] }).data.length,
        )
      yield* Effect.promise(async () => {
        const answers: Record<string, unknown> = {}
        const admitted: Record<string, unknown> = {}
        for (const [name, skip, build] of rows) {
          expect((await grant(server, folders.repo)).status).toBe(200)
          const id = (await createSession(server, folders.repo)).body?.data?.id ?? ""
          const [method, route, body] = await build(id)
          const before = await stored()
          gate.hold.reached = Deferred.makeUnsafe<void>()
          gate.hold.release = Deferred.makeUnsafe<void>()
          gate.hold.skip = skip
          gate.hold.armed = true
          const reached = Effect.runPromise(Deferred.await(gate.hold.reached)).then(() => "the gate's read" as const)
          const answer = request(server, method, route, { directory: folders.repo, body })
          // The gate's read is held now; an answer first means the route was decided without core's read.
          expect({ name, first: await Promise.race([reached, answer.then(() => "an answer" as const)]) }).toEqual({
            name,
            first: "the gate's read",
          })
          if (order === "revoke while the gate's read is held")
            expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
          await Effect.runPromise(Deferred.succeed(gate.hold.release, undefined))
          const answered = await answer
          answers[name] =
            order === "revoke while the gate's read is held"
              ? answered
              : { status: answered.status, _tag: answered.body?._tag }
          if (order === "release before the revoke (control)")
            expect((await revoke(server, folders.repo)).body).toMatchObject({ trusted: false })
          admitted[name] = { sessions: (await stored()) - before, inbox: await waiting(id) }
        }
        if (order === "revoke while the gate's read is held") {
          expect(answers).toEqual(Object.fromEntries(rows.map(([name]) => [name, refusedFor(folders.repo)])))
          // Nothing was stored or admitted for any refusal, and no model was asked.
          expect(admitted).toEqual(Object.fromEntries(rows.map(([name]) => [name, { sessions: 0, inbox: 0 }])))
          return expect(llm.bodies).toEqual([])
        }
        // The control: each route answers as it does in a trusted folder. A fresh session has nothing to fork, and its
        // export is already stored, so those two answer their own errors. The counts above see what a route stores or
        // admits: here a create stores a session and a prompt that does not resume waits in the inbox.
        expect(admitted).toEqual(
          expect.objectContaining({
            create: { sessions: 1, inbox: 0 },
            "create a child": { sessions: 1, inbox: 0 },
            prompt: { sessions: 0, inbox: 1 },
            synthetic: { sessions: 0, inbox: 1 },
          }),
        )
        const ran = (status: number) => ({ status, _tag: undefined })
        expect(answers).toEqual({
          create: ran(200),
          "create a child": ran(200),
          import: { status: 409, _tag: "ConflictError" },
          fork: { status: 400, _tag: "InvalidRequestError" },
          prompt: ran(200),
          command: ran(204),
          skill: ran(204),
          synthetic: ran(200),
          shell: ran(204),
          compact: ran(200),
          generate: ran(200),
          recap: ran(200),
          "assist label": ran(200),
          "assist suggestion": ran(200),
          instructions: ran(200),
          "context usage": ran(200),
          "command's prompt": ran(204),
          "command's subtask": ran(204),
        })
      })
    }),
  )

// sweep-m6-b-trust-2: the generate route maps core's trust refusal inside the `mapError` that answers every other
// failure as an unavailable generation, so in a trusted folder a session whose model names no provider is still a 503
// there, never the trust refusal and never a 500. The model is one no config defines, so no provider of the machine
// that runs the test is asked. Mutation: take every error but a missing session for the trust refusal, and this row
// is no longer the 503.
it.live("the session generate route answers a model that does not resolve as an unavailable generation", () =>
  Effect.gen(function* () {
    const folders = yield* layout
    const server = yield* startServer(folders.config, untrusted)
    yield* Effect.promise(async () => {
      expect((await grant(server, folders.repo)).status).toBe(200)
      const created = await request(server, "POST", "/api/session", {
        directory: folders.repo,
        body: { location: { directory: folders.repo }, model: { providerID: "no-such-provider", id: "no-such-model" } },
      })
      expect(created.status).toBe(200)
      const answer = await request(server, "POST", `/api/session/${created.body?.data?.id}/generate`, {
        body: { prompt: "hi" },
      })
      expect({ status: answer.status, _tag: answer.body?._tag }).toEqual({
        status: 503,
        _tag: "ServiceUnavailableError",
      })
      expect(answer.body).toMatchObject({ service: "session generation" })
    })
  }),
)
