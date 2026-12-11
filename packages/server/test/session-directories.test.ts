// clients-ux-3-p2 C8 (§2.6, §2a.4, §5.0 rows 19 to 24; classes 3, 4, 7, 12 and 13): a session's own working directories
// through the routes a client calls. `PUT /api/session/:sessionID/directories` replaces the list of the session's
// top-level session (a subagent's ID writes its root's) only once every entry passed the server's checks, and
// `POST /api/session` takes `directories` in the same admission. Every row drives the real server (`ServerFetch.make`)
// and, where a read runs, the real session runner with a scripted model; the oracle is the same history with no PUT,
// whose read in the folder is asked about.
import { expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { Session } from "@orbit/core/session"
import { Effect } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { countedPipe, folderSpellings } from "../../core/test/fixture/folder-spellings"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, type ModeServer, startModeServer } from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Each row starts a server over a new git repository and runs up to three scripted prompts.
setDefaultTimeout(SERVER_STALL_LIMIT)

interface Folders {
  readonly root: string
  readonly working: string
  readonly other: string
  readonly file: string
}

/**
 * A server over a new repository, with folders `working` and `other` beside it, each holding `a.txt` and `b.txt`, and a
 * file `plain.txt`. The server is closed and the folder removed when `body` ends.
 */
async function withServer(body: (server: ModeServer, folders: Folders) => Promise<void>) {
  await using tmp = await tmpdir("orbit-session-directories-")
  await modeFiles(tmp.path)
  const folders = {
    root: tmp.path,
    working: path.join(tmp.path, "working"),
    other: path.join(tmp.path, "other"),
    file: path.join(tmp.path, "plain.txt"),
  }
  for (const folder of [folders.working, folders.other]) {
    await fs.mkdir(folder, { recursive: true })
    for (const name of ["a.txt", "b.txt"]) await Bun.write(path.join(folder, name), `${name} in ${folder}`)
  }
  await Bun.write(folders.file, "a file, not a folder")
  const server = await startModeServer(tmp.path)
  try {
    await body(server, folders)
  } finally {
    await server.close()
  }
}

const put = (server: ModeServer, sessionID: string, directories: ReadonlyArray<string>) =>
  server.request("PUT", `/api/session/${sessionID}/directories`, { directories })

const sessionInfo = async (server: ModeServer, sessionID: string) => {
  const read = await server.request("GET", `/api/session/${sessionID}`)
  expect(read.status).toBe(200)
  return read.body.data ?? {}
}

/** The questions pending for `sessionID`, through the route a client lists them with. */
const pending = async (server: ModeServer, sessionID: string) =>
  ((await server.request("GET", `/api/session/${sessionID}/permission`)).body.data ?? []) as unknown as ReadonlyArray<
    Record<string, unknown>
  >

/** The items admitted to `sessionID` and not delivered yet. */
const inbox = async (server: ModeServer, sessionID: string) =>
  ((await server.request("GET", `/api/session/${sessionID}/inbox`)).body.data ?? []) as unknown as ReadonlyArray<
    Record<string, unknown>
  >

/** The external-folder question a read of a file in `folder` asks, as its resource names the folder. */
const folderQuestion = (folder: string) => ["external_directory", [`${folder.replaceAll("\\", "/")}/*`]] as const

/**
 * Prompts `sessionID` over HTTP, the scripted model reading `file`, and waits until the session is idle (`settle`).
 * The questions asked meanwhile are returned.
 */
async function readThrough(server: ModeServer, sessionID: string, id: string, file: string) {
  await Effect.runPromise(server.llm.push(TestLLM.tool(id, "Read", { file_path: file })))
  const admitted = await server.request("POST", `/api/session/${sessionID}/prompt`, { text: `Read ${file}` })
  expect(admitted.status).toBe(200)
  return settle(server, sessionID)
}

/**
 * Waits until `sessionID` is idle through the wait route. Each question asked meanwhile is answered once through the
 * reply route; their actions and resources are returned.
 */
async function settle(server: ModeServer, sessionID: string) {
  const state = { idle: false }
  const waited = server.request("POST", `/api/experimental/session/${sessionID}/wait`).then((answer) => {
    state.idle = true
    return answer
  })
  const asked: Array<readonly [unknown, unknown]> = []
  const answered = new Set<string>()
  while (!state.idle) {
    for (const request of await pending(server, sessionID)) {
      const requestID = String(request.id)
      if (answered.has(requestID)) continue
      answered.add(requestID)
      asked.push([request.action, request.resources])
      await server.request("POST", `/api/session/${sessionID}/permission/${requestID}/reply`, { decision: "once" })
    }
    await Bun.sleep(10)
  }
  expect((await waited).status).toBe(204)
  return asked
}

// §5.0 rows 19 and 20. The oracle first: with no PUT the read in the folder is asked about, and that prompt finishes.
// Then a second prompt is admitted with `resume: false`, so it waits in the inbox, and only then does the PUT land: it
// answers 204 and the session reads the list back. The waiting prompt is released (an interrupt that resumes steering
// input, as a client's "send now" does) and its read in the folder runs with no question, because the list is read when
// the tool asks, not when the prompt was admitted. Mutation: drop the route (404), or set the list without publishing it
// (the waiting prompt's read is asked about).
test("PUT directories replaces the list, and a prompt already waiting reads in the folder with no question", async () => {
  await withServer(async (server, folders) => {
    const sessionID = await createSession(server)
    expect(await readThrough(server, sessionID, "oracle", path.join(folders.working, "a.txt"))).toEqual([
      folderQuestion(folders.working),
    ])

    const file = path.join(folders.working, "b.txt")
    await Effect.runPromise(server.llm.push(TestLLM.tool("waiting", "Read", { file_path: file })))
    const parked = await server.request("POST", `/api/session/${sessionID}/prompt`, {
      text: `Read ${file}`,
      resume: false,
    })
    expect(parked.status).toBe(200)
    expect((await inbox(server, sessionID)).map((item) => item.id)).toEqual([parked.body.data?.id])
    const requests = (await Effect.runPromise(server.llm.requests())).length

    const set = await put(server, sessionID, [folders.working])
    expect([set.status, set.body]).toEqual([204, {}])
    expect((await sessionInfo(server, sessionID)).directories).toEqual([folders.working])
    // The PUT ran nothing: the prompt still waits, and the model has not been asked for it.
    expect((await inbox(server, sessionID)).map((item) => item.id)).toEqual([parked.body.data?.id])
    expect(await Effect.runPromise(server.llm.requests())).toHaveLength(requests)

    const released = await server.request("POST", `/api/session/${sessionID}/interrupt?resume=true`)
    expect([released.status, released.body]).toEqual([200, { interrupted: false }])
    expect(await settle(server, sessionID)).toEqual([])
    expect(await inbox(server, sessionID)).toEqual([])
    // The read ran: the file's text reached the model in the request after the tool call.
    expect(JSON.stringify((await Effect.runPromise(server.llm.requests())).at(-1))).toContain("b.txt in ")

    // The list replaces the stored one: `other` in place of `working`, so `working` is asked about again.
    expect((await put(server, sessionID, [folders.other])).status).toBe(204)
    expect((await sessionInfo(server, sessionID)).directories).toEqual([folders.other])
    expect(await readThrough(server, sessionID, "replaced", path.join(folders.working, "a.txt"))).toEqual([
      folderQuestion(folders.working),
    ])
    // An empty list takes every folder away.
    expect((await put(server, sessionID, [])).status).toBe(204)
    expect((await sessionInfo(server, sessionID)).directories ?? []).toEqual([])
  })
})

// §5.0 row 21 (class 4, class 7): one entry that is not a folder that is there, or whose name holds `*`, `?` or (outside
// Windows) `\`, refuses the whole PUT with a 400 that names the field, the folder and the reason, and nothing is written.
// Mutation: validate only on the client (the PUT answers 204 and writes the list).
test("PUT directories refuses a missing folder, a file and a wildcard name, and writes nothing", async () => {
  await withServer(async (server, folders) => {
    const sessionID = await createSession(server)
    expect((await put(server, sessionID, [folders.working])).status).toBe(204)
    const rows = [
      ["a missing folder", path.join(folders.root, "missing")],
      ["a file", folders.file],
      ["a name holding *", path.join(folders.root, "work*")],
      ["a name holding ?", path.join(folders.root, "work?")],
      ...(process.platform === "win32" ? [] : [["a name holding a backslash", `${folders.root}/x\\y`]]),
    ] as const
    for (const [label, directory] of rows) {
      const refused = await put(server, sessionID, [folders.other, directory])
      expect({ label, status: refused.status, tag: refused.body._tag, field: refused.body.field }).toEqual({
        label,
        status: 400,
        tag: "InvalidRequestError",
        field: "directories",
      })
      expect(String(refused.body.message)).toContain(directory)
      // Nothing was written: the list the session had stays, and `other`, which passed, was not added.
      expect((await sessionInfo(server, sessionID)).directories).toEqual([folders.working])
    }
  })
})

// The coordinator decision of 10 Dec (classes 4, 5, 6 and 13), for the two routes that name a session's working
// directories: `PUT …/directories` and `POST /api/session` refuse, each, a share or device spelling, a local link to one,
// a dangling link, a missing folder and a file with a 400 naming the field and the entry, write or create nothing, and
// look none of the names up: every share and device spelling names a named pipe that counts its connections, and a
// stat of the pipe in any of them, or through a link to one, connects. The control, a local folder, is taken by both.
// Mutations: skip `WorkingDirectories.inspect`'s spelling check (`FolderName.refusal` of the entry and of its absolute
// reading: a row is taken); skip its refusal of an entry that leads to a share (the share, device and link rows connect
// to the pipe).
test("PUT and create refuse every share, device, link and missing spelling, and look none of them up", async () => {
  await withServer(async (server, folders) => {
    await using pipe = await countedPipe("server-directories")
    await fs.mkdir(path.join(folders.root, "spellings"))
    const spellings = await folderSpellings(path.join(folders.root, "spellings"), pipe)
    const sessionID = await createSession(server)
    expect((await put(server, sessionID, [spellings.local])).status).toBe(204)
    const listed = async () =>
      (
        ((await server.request("GET", `/api/session?directory=${encodeURIComponent(server.repo)}`)).body.data ??
          []) as unknown as ReadonlyArray<unknown>
      ).length
    const sessions = await listed()
    const connections = pipe?.connections ?? 0

    const answers = []
    for (const row of spellings.rows) {
      const set = await put(server, sessionID, [folders.working, row.directory])
      const created = await server.request("POST", "/api/session", {
        location: { directory: server.repo },
        directories: [folders.working, row.directory],
      })
      answers.push(
        ...[set, created].map((answer, door) => ({
          row: row.name,
          door: door === 0 ? "PUT" : "create",
          status: answer.status,
          field: answer.body.field,
          named: String(answer.body.message).includes(row.directory),
        })),
      )
    }

    expect(answers).toEqual(
      spellings.rows.flatMap((row) =>
        ["PUT", "create"].map((door) => ({ row: row.name, door, status: 400, field: "directories", named: true })),
      ),
    )
    // Nothing was written or created, and nothing opened the pipe.
    expect((await sessionInfo(server, sessionID)).directories).toEqual([spellings.local])
    expect(await listed()).toBe(sessions)
    expect((pipe?.connections ?? 0) - connections).toBe(0)
    // The control: a local folder is taken by the create as by the PUT above.
    const created = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      directories: [spellings.local],
    })
    expect([created.status, created.body.data?.directories]).toEqual([200, [spellings.local]])
  })
})

// The same decision, for the lists a person did not type: a session file's `info.directories`, and a list already stored
// on a session (written into the database the running server reads, as an older build or another tool could leave it).
// The import keeps none of the file's list. A stored list's bad entries are skipped without being looked up when a tool
// asks about a place, the local entry beside them still counts (a read in it asks nothing), a PUT that replaces the list
// compares the old entries without opening them, and a fork starts with no directories. Mutations: compare the stored
// entries with `FSUtil.normalizePath` alone in `WorkingDirectories.set` (the PUT opens the pipe through each share
// spelling: 8 connections, as the code before this row did); `FolderName.refusal` without its share branch (the same PUT
// connects); skip `WorkingDirectories.inspect`'s refusal of an entry that leads to a share (the read's check of the
// stored list connects). The import and the fork have no deciding line of this unit: their rows pin that neither
// carries a list.
test("an imported or stored list of share, device and link spellings is never looked up", async () => {
  await withServer(async (server, folders) => {
    await using pipe = await countedPipe("server-stored-directories")
    await fs.mkdir(path.join(folders.root, "spellings"))
    const spellings = await folderSpellings(path.join(folders.root, "spellings"), pipe)
    // The database keeps only absolute names, and outside Windows the share spellings are not absolute.
    const hostile = spellings.rows.map((row) => row.directory).filter((directory) => path.isAbsolute(directory))
    const connections = pipe?.connections ?? 0

    const importedID = "ses_0123456789abImportedDirsX1"
    const imported = await server.request("POST", "/api/experimental/session/import", {
      info: {
        id: importedID,
        projectID: "global",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 },
        title: "Imported session",
        location: { directory: server.repo },
        directories: [...hostile, spellings.local],
      },
      messages: [{ id: "msg_importeddirs01", type: "user", text: "First", time: { created: 1 } }],
      location: { directory: server.repo },
    })
    expect(imported.status).toBe(200)
    expect((await sessionInfo(server, importedID)).directories ?? []).toEqual([])

    const sessionID = await createSession(server)
    const stored = new Database(path.join(folders.root, "orbit.sqlite"))
    try {
      stored.run("PRAGMA busy_timeout = 5000")
      stored.run("UPDATE session_v2 SET directories = ? WHERE id = ?", [
        JSON.stringify([...hostile, spellings.local].map((directory) => directory.replaceAll("\\", "/"))),
        sessionID,
      ])
    } finally {
      stored.close()
    }
    expect((await sessionInfo(server, sessionID)).directories).toHaveLength(hostile.length + 1)
    const file = path.join(spellings.local, "notes.txt")
    await Bun.write(file, "local notes")
    expect(await readThrough(server, sessionID, "stored", file)).toEqual([])

    const forked = await server.request("POST", `/api/session/${sessionID}/fork`, {})
    expect(forked.status).toBe(200)
    expect(forked.body.data?.directories ?? []).toEqual([])

    expect((await put(server, sessionID, [folders.working])).status).toBe(204)
    expect((await sessionInfo(server, sessionID)).directories).toEqual([folders.working])
    expect((pipe?.connections ?? 0) - connections).toBe(0)
  })
})

// §5.0 row 21: a subagent's ID writes its top-level session's list (permissions-6 D4: children read their root), and
// an unknown session is a 404. Mutation: set the list on the child (the root keeps none).
test("PUT directories with a subagent's ID writes its root, and an unknown session is not found", async () => {
  await withServer(async (server, folders) => {
    const root = await createSession(server)
    const created = await server.request("POST", "/api/session", { parentID: root, title: "child" })
    expect(created.status).toBe(200)
    const child = String(created.body.data?.id)

    expect((await put(server, child, [folders.working])).status).toBe(204)
    expect((await sessionInfo(server, root)).directories).toEqual([folders.working])
    expect((await sessionInfo(server, child)).directories ?? []).toEqual([])

    const unknown = await put(server, Session.ID.create(), [folders.working])
    expect([unknown.status, unknown.body._tag]).toEqual([404, "SessionNotFoundError"])
  })
})

// §5.0 row 21 (class 7): a session whose parent chain loops was not written by Orbit and has no top-level session, so
// the PUT is a 404, as for a session that is not there, and writes nothing. The loop is written into the database file
// the running server reads. Mutation: let the core's "no top-level session" through as a defect (a 500).
test("PUT directories on a session whose parent chain loops is not found, and writes nothing", async () => {
  await withServer(async (server, folders) => {
    const first = await createSession(server)
    const second = await createSession(server)
    const stored = new Database(path.join(folders.root, "orbit.sqlite"))
    try {
      stored.run("PRAGMA busy_timeout = 5000")
      stored.run("UPDATE session_v2 SET parent_id = ? WHERE id = ?", [second, first])
      stored.run("UPDATE session_v2 SET parent_id = ? WHERE id = ?", [first, second])
    } finally {
      stored.close()
    }

    const looped = await put(server, first, [folders.working])
    expect([looped.status, looped.body._tag]).toEqual([404, "SessionNotFoundError"])
    for (const sessionID of [first, second])
      expect((await sessionInfo(server, sessionID)).directories ?? []).toEqual([])
  })
})

// §5.0 row 21 (class 12): the route checks the session folder's trust before anything else. The session is made on a
// server that trusts the folder; a server over the same files that trusts nothing is the restart. Mutation: drop
// `requireTrusted()` from the route (204 and the list is written in an untrusted folder).
test("PUT directories in a folder that is not trusted is refused, and nothing is written", async () => {
  await using tmp = await tmpdir("orbit-session-directories-untrusted-")
  await modeFiles(tmp.path)
  const working = path.join(tmp.path, "working")
  await fs.mkdir(working)
  const first = await startModeServer(tmp.path)
  const sessionID = await createSession(first).finally(() => first.close())
  const untrusted = await startModeServer(tmp.path, { trusted: false })
  try {
    const refused = await put(untrusted, sessionID, [working])
    expect([refused.status, refused.body._tag]).toEqual([403, "UntrustedFolderError"])
  } finally {
    await untrusted.close()
  }
  const again = await startModeServer(tmp.path)
  try {
    expect((await sessionInfo(again, sessionID)).directories ?? []).toEqual([])
  } finally {
    await again.close()
  }
})

// §5.0 row 22 (forced timing): the create applies `directories` in the same admission, so there is no moment in which
// the session exists without them. The prompt is sent the moment the create answers, with nothing awaited in between,
// and its read in the folder is not asked about; the answer of the create already carries the list. Mutation: set the
// list in a second step after the create answers (the create's answer has no list, and a prompt sent at once can read
// before it lands).
test("create with directories applies them in the same admission, before the first prompt", async () => {
  await withServer(async (server, folders) => {
    const created = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      directories: [folders.working],
    })
    expect(created.status).toBe(200)
    const sessionID = String(created.body.data?.id)
    expect(created.body.data?.directories).toEqual([folders.working])
    expect(await readThrough(server, sessionID, "first", path.join(folders.working, "a.txt"))).toEqual([])
  })
})

// §2.6: the create writes the list as `WorkingDirectories.set` writes it, so a link (a junction on Windows, which needs no
// privilege) is listed as it was written, not as the folder it leads to; tools compare the spelling they are given.
// Mutation: have `WorkingDirectories.check` return where each entry leads (the create lists the linked folder).
test("create lists a linked directory as it was written", async () => {
  await withServer(async (server, folders) => {
    const link = path.join(folders.root, "working-link")
    await fs.symlink(folders.working, link, "junction")
    const created = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      directories: [link],
    })
    expect(created.status).toBe(200)
    expect(created.body.data?.directories).toEqual([link])
  })
})

// §5.0 row 23 and the create order (ownership row 49): a child takes no `directories` (it reads its root's), a bad entry
// refuses the create with nothing made, and an untrusted folder is refused before its directories are looked at.
// Mutations: accept `directories` beside `parentID`; create the session before checking its directories; check the
// directories before trust (the untrusted row answers 400).
test("create refuses directories beside parentID, a bad entry with nothing created, and trust comes first", async () => {
  await withServer(async (server, folders) => {
    const root = await createSession(server)
    const child = await server.request("POST", "/api/session", { parentID: root, directories: [folders.working] })
    expect([child.status, child.body._tag]).toEqual([400, "InvalidRequestError"])

    const listed = async () =>
      (
        ((await server.request("GET", `/api/session?directory=${encodeURIComponent(server.repo)}`)).body.data ??
          []) as unknown as ReadonlyArray<unknown>
      ).length
    const before = await listed()
    const bad = await server.request("POST", "/api/session", {
      location: { directory: server.repo },
      directories: [path.join(folders.root, "missing")],
    })
    expect([bad.status, bad.body._tag, bad.body.field]).toEqual([400, "InvalidRequestError", "directories"])
    expect(await listed()).toBe(before)
  })

  await using tmp = await tmpdir("orbit-session-directories-create-untrusted-")
  await modeFiles(tmp.path)
  const untrusted = await startModeServer(tmp.path, { trusted: false })
  try {
    const refused = await untrusted.request("POST", "/api/session", {
      location: { directory: untrusted.repo },
      directories: [path.join(tmp.path, "missing")],
    })
    expect([refused.status, refused.body._tag]).toEqual([403, "UntrustedFolderError"])
  } finally {
    await untrusted.close()
  }
})

// §5.0 row 24 and §2a.4 step 6, through the route: the reference decides a pending question again after any change of
// what is allowed, and a directories set does so in Orbit too (permissions-6-p2 owns the re-check, m6-ownership.md, 4
// Dec; core T23 pins its control, a set of an unrelated folder). A question pending when a PUT adds its folder is
// answered once, as allowed, without anyone replying: it leaves the pending list, a reply after that finds nothing, and
// the read runs. The re-check runs after the PUT has answered, so the row waits for it (20 s, as T23 does); reading the
// list at once is what let an earlier version of this row pass while it said the question stays. Mutation: none in this
// unit's code; with the re-check gone (permissions-6-p2's `session.directories.updated` handling in permission.ts) the
// question never leaves the list.
test("a question pending when PUT directories adds its folder is answered as allowed, and the read runs", async () => {
  await withServer(async (server, folders) => {
    const sessionID = await createSession(server)
    const file = path.join(folders.working, "a.txt")
    await Effect.runPromise(server.llm.push(TestLLM.tool("pending", "Read", { file_path: file })))
    expect((await server.request("POST", `/api/session/${sessionID}/prompt`, { text: `Read ${file}` })).status).toBe(
      200,
    )
    const asked = Date.now() + 20_000
    while ((await pending(server, sessionID)).length === 0 && Date.now() < asked) await Bun.sleep(10)
    const [question] = await pending(server, sessionID)
    expect([question?.action, question?.resources]).toEqual([...folderQuestion(folders.working)])

    expect((await put(server, sessionID, [folders.working])).status).toBe(204)
    const settled = Date.now() + 20_000
    while ((await pending(server, sessionID)).length > 0 && Date.now() < settled) await Bun.sleep(10)
    expect(await pending(server, sessionID)).toEqual([])

    const late = await server.request("POST", `/api/session/${sessionID}/permission/${String(question?.id)}/reply`, {
      decision: "reject",
    })
    expect(late.status).toBe(404)
    expect((await server.request("POST", `/api/experimental/session/${sessionID}/wait`)).status).toBe(204)
    // The read ran: the file's text reached the model in the request after the tool call.
    expect(JSON.stringify((await Effect.runPromise(server.llm.requests())).at(-1))).toContain("a.txt in ")
  })
})
