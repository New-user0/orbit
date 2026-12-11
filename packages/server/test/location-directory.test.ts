import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Session } from "@orbit/schema/session"
import { locationSpellings } from "../../core/test/fixture/location-spellings"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { runProgram } from "../../core/test/fixture/run-program"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// A Location names a folder that is read and run in, so its name must mean one folder whoever reads it. The server's own
// working folder is no base for it (owner, 2026-10-22: "one resolver, an explicit base, never `process.cwd()` on the
// server"), so every door that names a Location refuses a name that is not absolute, or that no file system takes, with
// a typed 400 before anything is built for it (class 3, class 12, class 13; FU-M4-376, FU-M4-371).
//
// The server runs in a process of its own whose working folder is `cwd-trap`, and `cwd-trap` holds a trusted git folder
// `repo`, so a relative name read from the server's folder would reach a real, trusted folder and be served. The
// fixture trusts every folder, so only the Location check can refuse a row. A refused row must not load a Location or
// create a session; the controls (an absolute folder, and no name at all, which is the server's own default Location)
// are served. Two more doors name a folder without naming a Location, the revoke of a stored grant by its folder's name
// and the cwd of a terminal for a session the server does not know, and they meet the same rule.

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-location-directory-")))
const trap = path.join(root, "cwd-trap")
const repo = path.join(trap, "repo")
const fixture = path.join(import.meta.dir, "fixture", "location-serve.ts")
const headers = { authorization: `Basic ${btoa("orbit:secret")}` }

let child: ReturnType<typeof spawnServer> | undefined
let base = ""

function spawnServer() {
  return Bun.spawn([process.execPath, "run", fixture, path.join(root, "config")], {
    cwd: trap,
    // A terminal that passes every check is handed to an orbit-pty that is not there, so no daemon starts.
    env: { ...process.env, ORBIT_PTY_BIN: path.join(root, "orbit-pty-missing") },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
}

beforeAll(async () => {
  await fs.mkdir(repo, { recursive: true })
  await fs.mkdir(path.join(root, "config"))
  const init = await runProgram(["git", "init", "-q"], { cwd: repo })
  expect(init.exitCode).toBe(0)
  child = spawnServer()
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("\n")) {
    const chunk = await reader.read()
    if (chunk.done) throw new Error(`server exited: ${await new Response(child.stderr).text()}`)
    text += decoder.decode(chunk.value)
  }
  reader.releaseLock()
  base = (JSON.parse(text.slice(0, text.indexOf("\n"))) as { url: string }).url
}, SERVER_STALL_LIMIT)

afterAll(async () => {
  child?.stdin.end()
  await child?.exited
  await removeTree(root)
})

// Each spelling of a folder that a server must not read from its own folder, or that no file system takes, with the
// device forms naming the trusted `repo`. A 40,000-character name fits no request line or header the HTTP server takes,
// so at the query and the header it is refused before any handler reads it (431); on Windows the disk refuses a name only
// when it is longer than 32,767 characters by the end of its first part that is not there, so the payload doors carry
// that row there.
const rows = locationSpellings(trap)

const request = (pathname: string, init: { readonly body?: unknown; readonly header?: string } = {}) =>
  fetch(new URL(pathname, base), {
    method: init.body === undefined ? "GET" : "POST",
    headers: {
      ...headers,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.header === undefined ? {} : { "x-orbit-directory": init.header }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })

const query = (directory: string) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`

// The doors that name a Location: the query and the header that every Location route reads (also read by the form route
// that stands for no session), and the `location` of a created or imported session.
const doors = {
  query: (directory: string) => request(`/api/location?${query(directory)}`),
  header: (directory: string) => request("/api/location", { header: encodeURIComponent(directory) }),
  "form query": (directory: string) => request(`/api/session/global/form?${query(directory)}`),
  "form header": (directory: string) => request("/api/session/global/form", { header: encodeURIComponent(directory) }),
  "session.create": (directory: string) => request("/api/session", { body: { location: { directory } } }),
  "session.import": async (directory: string) =>
    request("/api/experimental/session/import", {
      body: { info: { ...(await template()), id: Session.ID.create() }, messages: [], location: { directory } },
    }),
} satisfies Record<string, (directory: string) => Promise<Response>>

// An exported session to import, made at the server's default Location.
let made: Record<string, unknown> | undefined
const template = async () => {
  if (made !== undefined) return made
  const response = await request("/api/session", { body: {} })
  expect(response.status).toBe(200)
  made = ((await response.json()) as { data: Record<string, unknown> }).data
  return made
}

const sessions = async () => {
  const response = await request("/api/session?limit=200")
  expect(response.status).toBe(200)
  return ((await response.json()) as { data: { id: string; location: { directory: string } }[] }).data
}

const loaded = async () => {
  const response = await request("/api/debug/location")
  expect(response.status).toBe(200)
  return ((await response.json()) as { directory: string }[]).map((location) => location.directory)
}

test("refuses a Location that is not an absolute folder at every door, and never reads one from the server's own folder", async () => {
  // The controls first: an absolute trusted folder is served at every door, and so is no name at all, which is the
  // server's own default Location (D3).
  for (const [door, call] of Object.entries(doors)) {
    const response = await call(repo)
    expect({ door, status: response.status }).toEqual({ door, status: 200 })
  }
  const located = (await (await request("/api/location")).json()) as { directory: string }
  expect(located.directory).toBe(trap)
  expect((await request("/api/session/global/form")).status).toBe(200)
  expect((await request("/api/session", { body: {} })).status).toBe(200)
  expect(
    (
      await request("/api/experimental/session/import", {
        body: { info: { ...(await template()), id: Session.ID.create() }, messages: [] },
      })
    ).status,
  ).toBe(200)

  const before = (await sessions()).map((session) => session.id).toSorted()
  // One at a time, as a person's clients send them.
  const answers: { row: string; door: string; answer: string }[] = []
  for (const row of rows)
    for (const [door, call] of Object.entries(doors)) {
      const response = await call(row.directory)
      const body = (await response.json().catch(() => null)) as { _tag?: string; field?: string } | null
      answers.push({ row: row.name, door, answer: `${response.status} ${body?._tag} ${body?.field}` })
    }
  const refusal = "400 InvalidRequestError location.directory"
  // A request line or header longer than the HTTP server takes is refused before any handler reads it.
  const tooLong = (answer: (typeof answers)[number]) =>
    answer.row === "40,000 characters" && /query|header/.test(answer.door) && answer.answer.startsWith("431 ")
  expect(answers.filter((answer) => answer.answer !== refusal && !tooLong(answer))).toEqual([])

  // No refused row created a session or loaded a Location: every Location the server holds is a control's.
  const after = await sessions()
  expect(after.map((session) => session.id).toSorted()).toEqual(before)
  expect(after.map((session) => session.location.directory).filter((item) => item !== trap && item !== repo)).toEqual(
    [],
  )
  expect((await loaded()).filter((item) => item !== trap && item !== repo)).toEqual([])
}, SERVER_STALL_LIMIT)

const answerOf = async (response: Response) => {
  const body = (await response.json().catch(() => null)) as { _tag?: string; field?: string } | unknown[] | null
  if (Array.isArray(body)) return `${response.status} ${JSON.stringify(body)}`
  return `${response.status} ${body?._tag} ${body?.field}`
}

test("revokes a stored grant only by a folder named absolutely, never by one read from the server's own folder", async () => {
  const list = async () => {
    const response = await request("/api/trust")
    expect(response.status).toBe(200)
    return ((await response.json()) as { directory: string }[]).map((grant) => grant.directory)
  }
  expect((await request(`/api/location/trust?${query(repo)}`, { body: { trust: true, persist: true } })).status).toBe(
    200,
  )
  expect(await list()).toEqual([repo])

  // A name that is not absolute is refused before any grant is matched. An absolute one that matches no grant, though
  // no file system takes it, ends none, since a grant is matched by name without the disk. No row ends the grant of
  // `repo`, which a relative name read from the server's own folder would match.
  const answers: { row: string; answer: string }[] = []
  for (const row of rows)
    answers.push({
      row: row.name,
      answer: await answerOf(await request("/api/trust/revoke", { body: { directory: row.directory } })),
    })
  const absolute = ["a part no file system takes", "40,000 characters", "NUL"]
  expect(answers).toEqual(
    rows.map((row) => ({
      row: row.name,
      answer: absolute.includes(row.name) ? "200 []" : "400 InvalidRequestError directory",
    })),
  )
  expect(await list()).toEqual([repo])

  // The control: the folder named absolutely, as it is listed, ends its grant.
  expect(await answerOf(await request("/api/trust/revoke", { body: { directory: repo } }))).toBe(
    `200 ${JSON.stringify([repo])}`,
  )
  expect(await list()).toEqual([])
}, SERVER_STALL_LIMIT)

test("starts a terminal for a session the server does not know only in a folder named absolutely", async () => {
  const create = async (cwd: string, sessionID: string = Session.ID.create()) =>
    answerOf(
      await request(`/api/experimental/session/${sessionID}/terminal`, {
        body: { args: [], cwd, title: "terminal", env: {} },
      }),
    )
  // The controls: an absolute trusted folder passes every check and reaches orbit-pty, which is not there, and the
  // filesystem root, which is never trusted without a grant, reaches the trust check.
  expect(await create(repo)).toStartWith("503 ServiceUnavailableError")
  expect(await create(path.parse(trap).root)).toStartWith("403 UntrustedFolderError")

  const answers: { row: string; answer: string }[] = []
  for (const row of rows) answers.push({ row: row.name, answer: await create(row.directory) })
  expect(answers).toEqual(rows.map((row) => ({ row: row.name, answer: "400 InvalidRequestError cwd" })))

  // A session's terminal reads a relative cwd from the session's folder, and one no file system takes is refused there
  // too, where the session's own folder is the control.
  const owned = await request("/api/session", { body: { location: { directory: repo } } })
  expect(owned.status).toBe(200)
  const sessionID = ((await owned.json()) as { data: { id: string } }).data.id
  expect(await create(".", sessionID)).toStartWith("503 ServiceUnavailableError")
  expect(await create("a".repeat(40_000), sessionID)).toBe("400 InvalidRequestError cwd")
}, SERVER_STALL_LIMIT)

// Windows reads a name relative to a drive (`C:x`, `C:.`) from the reading process's own folder on that drive. With the
// session on a drive made from the server's folder, and the server in `cwd-trap` on its own drive, such a name for the
// server's drive would be the trusted `cwd-trap/repo` or `cwd-trap` itself, so it is refused; one for the session's own
// drive is read from the session's folder (class 3).
test.skipIf(process.platform !== "win32")(
  "reads a session terminal's drive-relative cwd only from the session's folder, never the server's own on that drive",
  async () => {
    const letters = [..."ZYXWVUTSRQ"]
    // A letter another process takes first fails its `subst`, so the next one is tried.
    const taken = async (index: number): Promise<string> => {
      const letter = letters[index]
      if (letter === undefined) throw new Error("no free drive letter for subst")
      const made = await runProgram(["subst", `${letter}:`, trap])
      return made.exitCode === 0 ? `${letter}:` : taken(index + 1)
    }
    const drive = await taken(0)
    try {
      const owned = await request("/api/session", { body: { location: { directory: `${drive}\\repo` } } })
      expect(owned.status).toBe(200)
      const sessionID = ((await owned.json()) as { data: { id: string } }).data.id
      const create = async (cwd: string) =>
        answerOf(
          await request(`/api/experimental/session/${sessionID}/terminal`, {
            body: { args: [], cwd, title: "terminal", env: {} },
          }),
        )
      const server = trap.slice(0, 2)
      const rows = [
        { cwd: `${server}repo`, answer: "400 InvalidRequestError cwd" },
        { cwd: `${server}.`, answer: "400 InvalidRequestError cwd" },
        { cwd: server, answer: "400 InvalidRequestError cwd" },
        { cwd: `${drive}.`, answer: "503 ServiceUnavailableError undefined" },
        { cwd: ".", answer: "503 ServiceUnavailableError undefined" },
      ]
      const answers = []
      for (const row of rows) answers.push({ cwd: row.cwd, answer: await create(row.cwd) })
      expect(answers).toEqual(rows)
    } finally {
      await runProgram(["subst", drive, "/D"])
    }
  },
  SERVER_STALL_LIMIT,
)
