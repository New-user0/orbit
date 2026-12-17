// clients-ux-3-p2 C9 (§2.7, §2a.5, §5.0 rows 25 to 28 and 30; classes 3, 4, 5, 8, 12 and 13): ACP's
// `additionalDirectories` are the session's own working directories. `session/new` creates the session with them in the
// same request; `session/load`, `session/resume` and `session/fork` replace them through
// `PUT /api/session/:sessionID/directories`; a session that an older ACP granted folders with rules and a metadata key
// loses those rules and the key once, in one update, and is never granted anything by them; `session/list` reads the
// session's directories only. Each row drives the ACP agent over the wire against a server that answers as the real
// routes do.
import { afterAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import type { PermissionRule } from "@orbit/client/promise"
import { countedPipe, folderSpellings } from "../../../core/test/fixture/folder-spellings"
import { canMapDrive, mapDrive, mapsDrives } from "../../../core/test/fixture/mapped-drive"
import { canLinkFile } from "../../../core/test/fixture/symlink"
import { tmpdir } from "../fixture/tmpdir"
import { makeSession, rpcError, startWire, type Wire } from "./wire-fixture"

const key = "orbit.acp.additionalDirectories"

const grant = (directory: string): PermissionRule => ({
  action: "external_directory",
  resource: path.join(directory, "*"),
  effect: "allow",
})

// The agent refuses a folder that is not there before the server is asked, so the request's folders are real ones.
const places = await tmpdir()
afterAll(() => places[Symbol.asyncDispose]())
const root = await fs.realpath(places.path)
const sharedLib = path.join(root, "shared", "lib")
const productDocs = path.join(root, "product-docs")
const workspace = path.join(root, "workspace")
await Promise.all(
  [sharedLib, productDocs, workspace, path.join(root, "docs")].map((folder) => fs.mkdir(folder, { recursive: true })),
)
// Only a legacy key names this one, which is never looked at.
const old = path.resolve("/old")

// The names no door may look up, each share and device spelling naming a pipe that counts its connections.
const pipe = await countedPipe("acp-directories")
afterAll(() => pipe?.[Symbol.asyncDispose]())
await fs.mkdir(path.join(root, "spellings"))
const spellings = await folderSpellings(path.join(root, "spellings"), pipe)

const methods = ["session/new", "session/load", "session/resume", "session/fork"] as const

// The admin share of the drive the temporary folders are on, for a mapped network drive that names it: reachable only
// where the Server service runs and the account may open it, and only on CI (`mapsDrives`; owner, 17 Dec: "restrict to
// CI"). Decided at load, so a row that cannot run is a skip.
const driveShare = `\\\\localhost\\${root.slice(0, 1)}$`
const hasMappedDrive =
  mapsDrives &&
  process.platform === "win32" &&
  existsSync(`${driveShare}${root.slice(2)}`) &&
  (await canMapDrive(driveShare))

/** The door `method` with `additionalDirectories`, on a new session or on `ses_saved`. */
const call = (acp: Wire, method: (typeof methods)[number], additionalDirectories: readonly string[]) =>
  method === "session/new"
    ? acp.request(method, { cwd: "/workspace", mcpServers: [], additionalDirectories: [...additionalDirectories] })
    : acp.request(method, {
        cwd: "/workspace",
        sessionId: "ses_saved",
        mcpServers: [],
        additionalDirectories: [...additionalDirectories],
      })

/** A request that asks the server about a folder or changes a session: none may follow a refused name. */
const serverWork = (request: Wire["server"]["requests"][number]) =>
  request.path === "/api/location/trust" || request.method !== "GET"

const userGrant: PermissionRule = { action: "external_directory", resource: "/x/**", effect: "allow" }

const other: PermissionRule[] = [
  { action: "read", resource: "*.secret", effect: "deny" },
  { action: "external_directory", resource: "/shared/lib/private/*", effect: "deny" },
]

const updates = (acp: Wire) =>
  acp.server.requests.filter((request) => request.method === "PATCH" && request.path.startsWith("/api/session/"))

const directorySets = (acp: Wire, sessionID?: string) =>
  acp.server.requests.filter(
    (request) =>
      request.method === "PUT" &&
      request.path.endsWith("/directories") &&
      (sessionID === undefined || request.path === `/api/session/${sessionID}/directories`),
  )

const creates = (acp: Wire) =>
  acp.server.requests.filter((request) => request.method === "POST" && request.path === "/api/session")

// No rule an ACP request leaves behind allows a folder outside: the directories are the session's own list now.
const allows = (rules: readonly PermissionRule[] | undefined) =>
  (rules ?? []).filter((rule) => rule.action === "external_directory" && rule.effect === "allow")

describe("acp additional directories over the wire", () => {
  // Row 25. Mutation: keep granting rules and a metadata key (the create carries `permissions` and `metadata`, and has no
  // `directories`).
  test("session/new creates the session with normalized unique directories other than cwd and lists them", async () => {
    await using acp = await startWire()
    await acp.initialize()

    const created = await acp.request("session/new", {
      cwd: workspace,
      additionalDirectories: [
        `${sharedLib}${path.sep}`,
        workspace,
        `${root}${path.sep}docs${path.sep}..${path.sep}product-docs`,
        sharedLib,
        `${workspace}${path.sep}`,
      ],
      mcpServers: [],
    })

    expect(creates(acp).map((request) => request.body)).toEqual([
      { location: { directory: workspace }, directories: [sharedLib, productDocs] },
    ])
    const session = acp.server.sessions.get(created.sessionId)
    expect(session?.directories).toEqual([sharedLib, productDocs])
    expect(session?.permissions).toBeUndefined()
    expect(session?.metadata?.[key]).toBeUndefined()
    expect((await acp.request("session/list", { cwd: workspace })).sessions).toEqual([
      expect.objectContaining({
        sessionId: created.sessionId,
        additionalDirectories: [sharedLib, productDocs],
      }),
    ])
  })

  // The written spelling is the one the session keeps; the server finds where it really leads (permissions-6), so no
  // second spelling is sent. A link to cwd is dropped.
  test("keeps the written spelling of a linked root and drops links to cwd", async () => {
    await using tmp = await tmpdir()
    const root = await fs.realpath(tmp.path)
    const cwd = path.join(root, "workspace")
    const shared = path.join(root, "shared")
    await Promise.all([fs.mkdir(cwd), fs.mkdir(shared)])
    await Promise.all([
      fs.symlink(shared, path.join(root, "shared-link")),
      fs.symlink(cwd, path.join(root, "workspace-link")),
    ])
    await using acp = await startWire()
    await acp.initialize()

    const created = await acp.request("session/new", {
      cwd,
      additionalDirectories: [path.join(root, "workspace-link"), path.join(root, "shared-link")],
      mcpServers: [],
    })

    expect(acp.server.sessions.get(created.sessionId)?.directories).toEqual([path.join(root, "shared-link")])
    expect(allows(acp.server.sessions.get(created.sessionId)?.permissions)).toEqual([])
    expect((await acp.request("session/list", { cwd })).sessions[0]?.additionalDirectories).toEqual([
      path.join(root, "shared-link"),
    ])
  })

  // The client half of the refusal (the server refuses the same names, permissions-6-p2). Row 28: outside Windows a
  // backslash is part of a name, and the placed allow reads it as a separator, so `/x/a\b` would allow `/x/a/b`.
  // Mutation: drop the backslash from the client check (the session is created with `/x/a\b`). The message names the
  // reason and the name as `plain` writes it (class 9: the editor shows it, and a name can hold an escape sequence that
  // would act on a terminal). Mutations: drop the reason from the message, or `plain` from the name (the row with an
  // escape sequence then carries ESC).
  test.each([
    ["shared/lib", "relative", "shared/lib"],
    ["", "relative", ""],
    ["/shared/*", "wildcard", "/shared/*"],
    ["/shared/lib?", "wildcard", "/shared/lib?"],
    ["/shared/*\u001b]0;owned\u0007", "wildcard", "/shared/*\\x1b]0;owned\\x07"],
    ...(process.platform === "win32"
      ? [["\\\\orbit-acp-message.invalid\\share", "share", "\\\\orbit-acp-message.invalid\\share"] as const]
      : [["/x/a\\b", "wildcard", "/x/a\\b"] as const]),
  ])("rejects %p before creating a session", async (directory, reason, shown) => {
    await using acp = await startWire()
    await acp.initialize()

    const said = {
      relative: "must be an absolute path",
      wildcard: 'cannot hold "*", "?" or, outside Windows, "\\"',
      share: "cannot be a network share or device path, or lead to one",
    }[reason]
    const refused = await rpcError(
      acp.request("session/new", {
        cwd: "/workspace",
        additionalDirectories: [sharedLib, directory],
        mcpServers: [],
      }),
    )
    expect(refused).toMatchObject({ code: -32602, data: { additionalDirectory: directory, reason } })
    expect(refused.message).toContain(`additional directory ${said}: ${shown}`)
    expect(refused.message).not.toContain("\u001b")
    expect(acp.server.sessions.size).toBe(0)
    expect(creates(acp)).toEqual([])
  })

  // Rows 25 and 26. A session an older ACP granted folders to holds rules and the metadata key; load removes those rules
  // and the key in one update and then sets the request list, and later requests replace the list without another
  // update. Other rules and metadata stay. Mutation: keep writing rules (the update adds grants), or remove the legacy
  // rules on every request (a second update).
  test("load and resume set the session's directories, and a legacy session loses its rules and key once", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", {
      ...makeSession("ses_saved"),
      metadata: { host: "tui", [key]: [old] },
      permissions: [grant(old), userGrant, ...other],
    })
    await acp.initialize()

    await acp.request("session/load", {
      cwd: "/workspace",
      sessionId: "ses_saved",
      additionalDirectories: [sharedLib, productDocs],
      mcpServers: [],
    })
    expect(updates(acp).map((request) => request.body)).toEqual([
      { permissions: [userGrant, ...other], metadata: { host: "tui" } },
    ])
    expect(acp.server.sessions.get("ses_saved")).toMatchObject({
      metadata: { host: "tui" },
      permissions: [userGrant, ...other],
      directories: [sharedLib, productDocs],
    })
    expect(directorySets(acp, "ses_saved").map((request) => request.body)).toEqual([
      { directories: [sharedLib, productDocs] },
    ])

    await acp.request("session/resume", {
      cwd: "/workspace",
      sessionId: "ses_saved",
      additionalDirectories: [productDocs],
    })
    expect(acp.server.sessions.get("ses_saved")?.directories).toEqual([productDocs])

    // The list replaces the stored one, so a resume with none leaves none.
    await acp.request("session/resume", { cwd: "/workspace", sessionId: "ses_saved" })
    expect(acp.server.sessions.get("ses_saved")?.directories).toEqual([])
    expect(updates(acp)).toHaveLength(1)
    expect(acp.server.sessions.get("ses_saved")?.permissions).toEqual([userGrant, ...other])
    expect((await acp.request("session/list", { cwd: "/workspace" })).sessions[0]).not.toHaveProperty(
      "additionalDirectories",
    )
  })

  // Row 25: the fork starts with no directories of its own (the server's fork drops them) and gets only the request's
  // list; a legacy source's copied rules and key are removed from the fork, and the source keeps what it had.
  // Mutation: copy the source's directories to the fork, or leave the copied legacy rules on it.
  test("forks have only the requested list", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_source", {
      ...makeSession("ses_source"),
      metadata: { [key]: [old] },
      permissions: [grant(old), ...other],
      directories: [old],
    })
    await acp.initialize()

    const plain = await acp.request("session/fork", { cwd: "/workspace", sessionId: "ses_source" })
    const granted = await acp.request("session/fork", {
      cwd: "/workspace",
      sessionId: "ses_source",
      additionalDirectories: [sharedLib],
    })

    expect(acp.server.sessions.get(plain.sessionId)).toMatchObject({ metadata: {}, permissions: other })
    expect(acp.server.sessions.get(plain.sessionId)?.directories ?? []).toEqual([])
    expect(acp.server.sessions.get(granted.sessionId)).toMatchObject({
      metadata: {},
      permissions: other,
      directories: [sharedLib],
    })
    expect(acp.server.sessions.get("ses_source")).toMatchObject({
      metadata: { [key]: [old] },
      permissions: [grant(old), ...other],
      directories: [old],
    })
  })

  // The coordinator decision of 10 Dec after review round 4 (classes 3, 7 and 13): the server's answer to a fork's list is
  // the one that counts. The agent's own checks pass this local folder, and the server refuses the PUT anyway (as it
  // does for any check the agent lacks, a folder removed since, or a list it cannot set): the editor gets the server's
  // refusal typed, or the failure, and the fork the server made is removed, so no fork without an ID the editor knows
  // stays behind; the source is untouched. Mutation: drop the removal (`ses_1` stays in the store, no DELETE is sent).
  const refusedList = Response.json(
    {
      _tag: "InvalidRequestError",
      field: "directories",
      message: `${sharedLib} cannot be a working directory: a network share or device path`,
    },
    { status: 400 },
  )
  test.each([
    [
      "refuses the list",
      () => refusedList.clone(),
      {
        code: -32602,
        message: expect.stringContaining(`${sharedLib} cannot be a working directory`),
        data: { field: "directories" },
      },
    ],
    ["fails to set it", () => new Response("unavailable", { status: 500 }), { code: -32603 }],
  ] as const)(
    "a fork whose PUT the server %s is removed, and the editor gets the answer",
    async (_label, answer, error) => {
      await using acp = await startWire({
        fetch: (request) => (request.method === "PUT" && request.path.endsWith("/directories") ? answer() : undefined),
      })
      acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
      await acp.initialize()

      const refused = await rpcError(
        acp.request("session/fork", { cwd: "/workspace", sessionId: "ses_saved", additionalDirectories: [sharedLib] }),
      )

      expect(refused).toMatchObject(error)
      const forkedID = directorySets(acp)[0]?.path.split("/")[3]
      expect(forkedID).toMatch(/^ses_/)
      expect(forkedID).not.toBe("ses_saved")
      expect(
        acp.server.requests.filter((request) => request.method === "DELETE").map((request) => request.path),
      ).toEqual([`/api/session/${forkedID}`])
      expect([...acp.server.sessions.keys()]).toEqual(["ses_saved"])
      expect(acp.server.sessions.get("ses_saved")?.directories ?? []).toEqual([])
    },
  )

  // A removal that fails too costs one log line naming the fork, and the editor still gets the server's refusal of the
  // list, not the removal's failure (class 7). Mutation: let the removal's failure through (`Effect.orDie` in place of
  // the log: the editor gets -32603 Internal error).
  test("a fork whose removal fails after its PUT is refused logs one line and answers the refusal", async () => {
    await using acp = await startWire({
      fetch: (request) => {
        if (request.method === "PUT" && request.path.endsWith("/directories")) return refusedList.clone()
        if (request.method === "DELETE") return new Response("unavailable", { status: 500 })
        return undefined
      },
    })
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()

    const refused = await rpcError(
      acp.request("session/fork", { cwd: "/workspace", sessionId: "ses_saved", additionalDirectories: [sharedLib] }),
    )

    expect(refused).toMatchObject({ code: -32602, data: { field: "directories" } })
    const forkedID = directorySets(acp)[0]?.path.split("/")[3]
    expect(acp.logs.map((log) => log.message)).toEqual([
      ["ACP could not remove a fork whose directories were not set", forkedID],
    ])
  })

  // Row 27 (coordinator note of 3 Dec; classes 5 and 8): a session file is as untrusted as a clone, and an import keeps
  // its metadata, so a key naming folders must neither be listed nor, echoed back by a client on load, allow anything.
  // Mutation: read the legacy key in `session/list` (the import's folder is listed and the echoed load grants it).
  test("an imported session's metadata is never listed, and a load with what the list gave allows nothing", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_imported", {
      ...makeSession("ses_imported"),
      metadata: { [key]: [old] },
    })
    await acp.initialize()

    const listed = (await acp.request("session/list", { cwd: "/workspace" })).sessions
    expect(listed.map((session) => session.additionalDirectories)).toEqual([undefined])

    await acp.request("session/load", {
      cwd: "/workspace",
      sessionId: "ses_imported",
      ...(listed[0]?.additionalDirectories ? { additionalDirectories: listed[0].additionalDirectories } : {}),
      mcpServers: [],
    })
    const session = acp.server.sessions.get("ses_imported")
    expect(session?.directories ?? []).toEqual([])
    expect(allows(session?.permissions)).toEqual([])
    expect(session?.metadata?.[key]).toBeUndefined()
  })

  // Row 27, the legacy cleanup (classes 4, 5 and 7). The key a session file carries names what the file chose. The rules
  // the older ACP placed for each name are taken off, the written spelling and where the name leads, and where it leads
  // is read from its links alone when it is or leads to a share or a device: such a name is never resolved, and one that
  // cannot be resolved (a null byte) costs only its own second rule. The control, a local link to a local folder, loses
  // both its rules. Mutations: resolve every name with `FSUtil.resolve` again (the share, the pipe and the null byte fail
  // the load); drop the links-only answer (the rule for the share a link leads to stays); drop the per-name catch (the
  // null byte fails the load); read the links of the Git Bash spelling as it is written, not as a drive path (the rule
  // for the share it leads to stays).
  test("a load takes off the legacy rules of hostile names without resolving them, one bad name costing only itself", async () => {
    await using tmp = await tmpdir()
    const root = await fs.realpath(tmp.path)
    const folder = path.join(root, "folder")
    await fs.mkdir(folder)
    const linked = path.join(root, "folder-link")
    const links = process.platform !== "win32" || canLinkFile
    if (links) await fs.symlink(folder, linked, "dir")
    const windows = process.platform === "win32"
    const share = "\\\\orbit-legacy-wire.invalid\\share"
    const pipe = `\\\\.\\pipe\\orbit-acp-legacy-wire-${process.pid}-${Date.now()}`
    const pipeLink = path.join(root, "pipe-link")
    const shareLink = path.join(root, "share-link")
    const bashLink = path.join(root, "bash-share-link")
    // A link named in its Git Bash spelling (`/c/…`), whose links are read only once the spelling is a drive path.
    const bashShareLink = `/${bashLink[0]!.toLowerCase()}${bashLink.slice(2).replaceAll("\\", "/")}`
    // The share the link leads to is not in the key itself, so only reading the link takes off the rule for it.
    if (windows && canLinkFile) {
      await fs.symlink(`${pipe}-linked`, pipeLink, "dir")
      await fs.symlink(`${share}-linked`, shareLink, "dir")
      await fs.symlink(`${share}-bash`, bashLink, "dir")
    }
    // Each name in the key, with the rules the older ACP placed for it: its own and the one for where it leads.
    const named: ReadonlyArray<readonly [string, ...string[]]> = [
      [path.join(root, "a\u0000b")],
      [folder],
      ...(links ? [[linked, folder] as const] : []),
      ...(windows ? [[share] as const, [pipe] as const] : []),
      // A link to a pipe resolved to itself (the pipe is no folder), so that is the one rule it had.
      ...(windows && canLinkFile
        ? [[pipeLink] as const, [shareLink, `${share}-linked`] as const, [bashShareLink, `${share}-bash`] as const]
        : []),
    ]
    await using acp = await startWire()
    acp.server.sessions.set("ses_imported", {
      ...makeSession("ses_imported"),
      metadata: { host: "tui", [key]: named.map((item) => item[0]) },
      permissions: [...named.flat().map(grant), userGrant, ...other],
    })
    await acp.initialize()

    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_imported", mcpServers: [] })

    expect(acp.server.sessions.get("ses_imported")).toMatchObject({
      metadata: { host: "tui" },
      permissions: [userGrant, ...other],
    })
  })

  // The coordinator decision of 10 Dec (classes 4, 5, 6 and 13): each door that takes an additional directory, on
  // `session/new`, `session/load`, `session/resume` and `session/fork`, refuses a share or device spelling, a local link
  // to one, a dangling link, a missing folder and a file as typed invalid params naming it, before the server is asked
  // anything about it (no trust question, create, fork, update or PUT) and before anything looks the name up: every share
  // and device spelling names a named pipe that counts its connections, and a stat of the pipe in any of them, or
  // through a link to one, connects. The control, a local folder, is set by each door. Mutations: drop the spelling step
  // of `ACPDirectories.parse` (the `\\?\` local folder is set; on Windows the links step still refuses the other share
  // spellings, which outside Windows are wildcard rows); drop the links step (the links to a share and to a device
  // connect to the pipe through the stat); drop the stat step (the dangling link, the missing folder and the file reach
  // the server's trust question). On the code before this row the share spellings answered -32603.
  test.each(methods.flatMap((method) => spellings.rows.map((row) => [method, row.name, row] as const)))(
    "%s refuses %s before anything looks it up",
    async (method, _name, row) => {
      await using acp = await startWire()
      acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
      await acp.initialize()
      const asked = acp.server.requests.length
      const connections = pipe?.connections ?? 0

      const refused = await rpcError(call(acp, method, [spellings.local, row.directory]))

      const reason = { missing: "it is not there", "not-directory": "it is not a folder" } as const
      expect(refused).toMatchObject(
        row.expected === "share" || row.expected === "wildcard"
          ? { code: -32602, data: { additionalDirectory: row.directory, reason: row.expected } }
          : {
              code: -32602,
              data: { field: "directories" },
              message: expect.stringContaining(
                `${row.directory} cannot be a working directory: ${reason[row.expected]}`,
              ),
            },
      )
      expect(acp.server.requests.slice(asked).filter(serverWork)).toEqual([])
      expect((pipe?.connections ?? 0) - connections).toBe(0)
    },
  )

  // Round 4 (classes 3, 7 and 13): the server's `WorkingDirectories` refuses where a folder really leads, so each door
  // asks that too, after the links are read and before the server is asked anything, so the refusal comes without a
  // trust question, a create or a fork (a fork whose PUT the server refuses is removed, as the rows above pin). On
  // Windows a folder on a mapped network drive has the share as its real path (`share`); elsewhere a link can lead to a
  // folder whose name holds `*` (`wildcard`). The name as written is the one the error carries, and no session is
  // created or forked. Mutation: drop the real-path refusal from `ACPDirectories.parse` (each door sends the folder).
  const led = async (method: (typeof methods)[number], directory: string, reason: "share" | "wildcard") => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()
    const asked = acp.server.requests.length

    const refused = await rpcError(call(acp, method, [spellings.local, directory]))

    expect(refused).toMatchObject({ code: -32602, data: { additionalDirectory: directory, reason } })
    expect(acp.server.requests.slice(asked).filter(serverWork)).toEqual([])
    expect([...acp.server.sessions.keys()]).toEqual(["ses_saved"])
  }

  test.skipIf(!hasMappedDrive)(
    "every door refuses a folder on a mapped network drive before the server is asked",
    async () => {
      const mapped = await mapDrive(driveShare)
      expect(mapped).toBeDefined()
      try {
        const directory = `${mapped!.drive}${sharedLib.slice(2)}`
        for (const method of methods) await led(method, directory, "share")
      } finally {
        await mapped!.unmap()
      }
    },
  )

  test.skipIf(process.platform === "win32").each(methods)(
    "%s refuses a link to a folder whose name holds * before the server is asked",
    async (method) => {
      const starred = path.join(root, "led-a*b")
      await fs.mkdir(starred, { recursive: true })
      const link = path.join(root, `led-link-${method.replace("/", "-")}`)
      await fs.symlink(starred, link, "dir")
      await led(method, link, "wildcard")
    },
  )

  test.each(methods)("control: %s sets a local folder", async (method) => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", makeSession("ses_saved"))
    await acp.initialize()

    await call(acp, method, [spellings.local])

    const sent = method === "session/new" ? creates(acp)[0]?.body : directorySets(acp).at(-1)?.body
    expect(sent).toMatchObject({ directories: [spellings.local] })
  })

  // Row 30 (classes 12 and 13): an untrusted folder refuses `session/new` with its directories as a typed error, and
  // nothing is created. The server answers the create as the real route does (403 before it looks at the directories).
  test("session/new with directories in an untrusted folder is refused typed, and nothing is created", async () => {
    await using acp = await startWire({
      fetch: (request) => {
        if (request.method === "GET" && request.path === "/api/location/trust")
          return Response.json({
            directory: "/untrusted",
            trusted: request.query["location[directory]"] !== "/untrusted",
            persistent: true,
            withheld: [],
            changed: [],
          })
        if (request.method === "POST" && request.path === "/api/session")
          return Response.json(
            { _tag: "UntrustedFolderError", directory: "/untrusted", persistent: true, message: "not trusted" },
            { status: 403 },
          )
        return undefined
      },
    })
    await acp.initialize()

    const refused = await rpcError(
      acp.request("session/new", { cwd: "/untrusted", additionalDirectories: [sharedLib], mcpServers: [] }),
    )
    expect(refused.data).toMatchObject({ type: "untrusted_folder", directory: "/untrusted" })
    expect(acp.server.sessions.size).toBe(0)
    expect(directorySets(acp)).toEqual([])
  })

  test("leaves sessions alone without additional directories", async () => {
    await using acp = await startWire()
    acp.server.sessions.set("ses_saved", {
      ...makeSession("ses_saved"),
      metadata: { host: "tui" },
      permissions: [userGrant, ...other],
    })
    await acp.initialize()

    const created = await acp.request("session/new", { cwd: "/workspace", mcpServers: [] })
    await acp.request("session/load", { cwd: "/workspace", sessionId: "ses_saved", mcpServers: [] })
    await acp.request("session/resume", { cwd: "/workspace", sessionId: "ses_saved", additionalDirectories: [] })

    const create = creates(acp)[0]
    expect(create?.body).toMatchObject({ location: { directory: "/workspace" } })
    expect((create?.body as { directories?: unknown } | undefined)?.directories ?? []).toEqual([])
    expect(acp.server.sessions.get(created.sessionId)?.permissions).toBeUndefined()
    expect(updates(acp)).toEqual([])
    expect(acp.server.sessions.get("ses_saved")).toMatchObject({
      metadata: { host: "tui" },
      permissions: [userGrant, ...other],
    })
    expect(
      (await acp.request("session/list", { cwd: "/workspace" })).sessions.map(
        (session) => session.additionalDirectories,
      ),
    ).toEqual([undefined, undefined])
  })
})
