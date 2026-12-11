// permissions-6-p2 (§2a B and C, §4.0 D12, D13 and M4; classes 3, 4, 8 and 12): a session's own working directories
// and moves, through the routes a client calls. A fork (`POST /api/session/:sessionID/fork`) and an import
// (`POST /api/experimental/session/import`) start with no session directories, so a read in the folder is asked about;
// the move route (`POST /api/session/:sessionID/move`) asks nothing and still checks trust, and refuses a share or a
// device before anything reads it. Every row drives the real server (`ServerFetch.make`) and, where a read runs, the real
// session runner with a scripted model. The list is set with `WorkingDirectories.set` of the session's Location, the
// service the directories route of clients-ux-3-p2 calls.
import { expect, setDefaultTimeout, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Session } from "@orbit/core/session"
import { WorkingDirectories } from "@orbit/core/working-directories"
import type { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect, Layer } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { recordedFileSystem, sharesTouched } from "../../core/test/fixture/recorded-fs"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { createSession, modeFiles, type ModeServer, startModeServer } from "./fixture/mode-http"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Each row starts a server over a new git repository and runs one or two scripted prompts.
setDefaultTimeout(SERVER_STALL_LIMIT)

interface Folders {
  readonly root: string
  readonly home: string
  readonly working: string
  readonly outside: string
}

/**
 * A server over a new repository, with a folder `working` and a folder `outside` beside it, each holding `a.txt` and
 * `b.txt`. `set` is `WorkingDirectories.set` of the Location the server built last, which is the repository's once a
 * prompt has run there. The server is closed and the folder removed when `body` ends.
 */
async function withServer(
  body: (
    server: ModeServer,
    folders: Folders,
    set: (sessionID: string, directories: ReadonlyArray<string>) => Promise<void>,
  ) => Promise<void>,
  replace: LayerNode.Replacements = [],
) {
  await using tmp = await tmpdir("orbit-working-directories-")
  await modeFiles(tmp.path)
  const folders = {
    root: tmp.path,
    home: path.join(tmp.path, "home"),
    working: path.join(tmp.path, "working"),
    outside: path.join(tmp.path, "outside"),
  }
  for (const folder of [folders.home, folders.working, folders.outside]) {
    await fs.mkdir(folder, { recursive: true })
    for (const name of ["a.txt", "b.txt"]) await Bun.write(path.join(folder, name), `${name} in ${folder}`)
  }
  const built: WorkingDirectories.Interface[] = []
  const server = await startModeServer(tmp.path, {
    replace: [
      WorkingDirectories.node.replace(
        WorkingDirectories.node.mapLayer((layer) =>
          Layer.effect(
            WorkingDirectories.Service,
            Effect.gen(function* () {
              const real = yield* WorkingDirectories.Service
              built.push(real)
              return real
            }),
          ).pipe(Layer.provide(layer)),
        ),
      ),
      ...replace,
    ],
  })
  const set = async (sessionID: string, directories: ReadonlyArray<string>) => {
    const service = built.at(-1)
    if (service === undefined) throw new Error("the server built no Location yet")
    await Effect.runPromise(service.set(Session.ID.make(sessionID), directories))
  }
  try {
    await body(server, folders, set)
  } finally {
    await server.close()
  }
}

/**
 * Prompts `sessionID` over HTTP, the scripted model reading `file`, and waits until the session is idle through the
 * wait route. Each question asked meanwhile is answered once through the reply route; their actions and resources are
 * returned.
 */
async function readThrough(server: ModeServer, sessionID: string, id: string, file: string) {
  await Effect.runPromise(server.llm.push(TestLLM.tool(id, "Read", { file_path: file })))
  const admitted = await server.request("POST", `/api/session/${sessionID}/prompt`, { text: `Read ${file}` })
  expect(admitted.status).toBe(200)
  const state = { idle: false }
  const waited = server.request("POST", `/api/experimental/session/${sessionID}/wait`).then((answer) => {
    state.idle = true
    return answer
  })
  const asked: Array<readonly [unknown, unknown]> = []
  const answered = new Set<string>()
  while (!state.idle) {
    const requests = ((await pending(server, sessionID)) ?? []) as ReadonlyArray<Record<string, unknown>>
    for (const request of requests) {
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

/** The external-folder question a read of a file in `folder` asks, as its resource names the folder. */
const folderQuestion = (folder: string) => ["external_directory", [`${folder.replaceAll("\\", "/")}/*`]] as const

const sessionInfo = async (server: ModeServer, sessionID: string) => {
  const read = await server.request("GET", `/api/session/${sessionID}`)
  expect(read.status).toBe(200)
  return read.body.data ?? {}
}

/** The questions pending for `sessionID`, through the route a client lists them with. */
const pending = async (server: ModeServer, sessionID: string) =>
  (await server.request("GET", `/api/session/${sessionID}/permission`)).body.data as unknown

/** Where the session works, once a move to `target` landed; a session takes a move at its next boundary. */
async function movedTo(server: ModeServer, sessionID: string, target: string) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const location = (await sessionInfo(server, sessionID)).location as { directory: string }
    if (location.directory === target) return location.directory
    await Bun.sleep(20)
  }
  return ((await sessionInfo(server, sessionID)).location as { directory: string }).directory
}

// D12 (§2a C2, T14): the fork route's fork is a root of its own and starts with no session directories, as the reference
// loses them on fork, which fails safe: its read in the folder is asked about. The control: the source, which has the
// folder, reads there with no question and keeps it. Mutation: copy `directories` at fork (the fork has the folder and
// reads there with no question).
test("a fork through the fork route starts with no session directories", async () => {
  await withServer(async (server, folders, set) => {
    const source = await createSession(server)
    // The control first: the folder is asked about until the source has it.
    expect(await readThrough(server, source, "before", path.join(folders.working, "a.txt"))).toEqual([
      folderQuestion(folders.working),
    ])
    await set(source, [folders.working])
    expect(await readThrough(server, source, "source", path.join(folders.working, "a.txt"))).toEqual([])
    expect((await sessionInfo(server, source)).directories).toEqual([folders.working])

    const forked = await server.request("POST", `/api/session/${source}/fork`, {})
    expect(forked.status).toBe(200)
    const fork = String(forked.body.data?.id)
    expect([forked.body.data?.directories ?? [], (await sessionInfo(server, fork)).directories ?? []]).toEqual([[], []])
    expect(await readThrough(server, fork, "fork", path.join(folders.working, "b.txt"))).toEqual([
      folderQuestion(folders.working),
    ])
    // The source keeps its own.
    expect((await sessionInfo(server, source)).directories).toEqual([folders.working])
  })
})

// D13 (§2a C3, T15; classes 5 and 8): a session file is as untrusted as a clone, and a session's own working directories
// decide which folders are asked about, so the import route drops them, as it drops the file's rules. The control: the
// export route's file of a session that has them carries them. Mutation: keep them on import (the imported session has
// the folder and reads there with no question).
test("an import through the import route drops session directories", async () => {
  await withServer(async (server, folders, set) => {
    const source = await createSession(server)
    expect(await readThrough(server, source, "before", path.join(folders.working, "a.txt"))).toEqual([
      folderQuestion(folders.working),
    ])
    await set(source, [folders.working])
    const exported = await server.request("GET", `/api/experimental/session/${source}/export`)
    expect(exported.status).toBe(200)
    const data = exported.body.data as { info: Record<string, unknown>; messages: unknown[] }
    expect(data.info.directories).toEqual([folders.working])

    // Under a new ID and without the transcript, whose message IDs the source still holds.
    const imported = await server.request("POST", "/api/experimental/session/import", {
      info: { ...data.info, id: Session.ID.create() },
      messages: [],
    })
    expect(imported.status).toBe(200)
    const id = String(imported.body.data?.id)
    expect([imported.body.data?.directories ?? [], (await sessionInfo(server, id)).directories ?? []]).toEqual([[], []])
    expect(await readThrough(server, id, "imported", path.join(folders.working, "b.txt"))).toEqual([
      folderQuestion(folders.working),
    ])
  })
})

// M4 (§2.6, class 12): the person's door asks nothing for a folder outside, and still checks trust. The model's
// `session_move`, which reaches the same function after its question, is the control in
// `core/test/tool-session-move.test.ts`. Mutation: put the question in `SessionMove.move` (each move here waits on a
// question and never lands).
test("the move route asks nothing for a folder outside, and still checks trust", async () => {
  await withServer(async (server, folders) => {
    const sessionID = await createSession(server)
    const moved = await server.request("POST", `/api/session/${sessionID}/move`, { directory: folders.outside })
    expect(moved.status).toBe(204)
    expect(await movedTo(server, sessionID, folders.outside)).toBe(folders.outside)
    expect(await pending(server, sessionID)).toEqual([])

    // `~` is read from the session's folder, with Orbit's home folder.
    const target = path.join(folders.home, "elsewhere")
    await fs.mkdir(target)
    expect((await server.request("POST", `/api/session/${sessionID}/move`, { directory: "~/elsewhere" })).status).toBe(
      204,
    )
    expect(await movedTo(server, sessionID, target)).toBe(target)
    expect(await pending(server, sessionID)).toEqual([])

    // The home folder is never trusted by itself, so the move there is refused, naming it, and the session stays.
    const refused = await server.request("POST", `/api/session/${sessionID}/move`, { directory: folders.home })
    expect([refused.status, refused.body._tag, refused.body.directory]).toEqual([
      403,
      "UntrustedFolderError",
      folders.home,
    ])
    expect(((await sessionInfo(server, sessionID)).location as { directory: string }).directory).toBe(target)
  })
})

// Row 43 (class 4, spec §3): the move route refuses a share or a device, named or reached through a link, as an
// unavailable folder before anything reads it: a read of a share connects to its host with the person's credentials.
// The file system records every path it is called with, so the rows pin what was touched, not how fast the answer came.
// Only Windows has shares, and the link row needs a clone that makes symlinks (Developer Mode, as on Windows CI). The
// control: a folder on the disk moves. Mutation: remove the share check in `SessionMove` (the file system is handed the
// share, and the link is statted).
;(process.platform === "win32" ? test : test.skip)(
  "the move route refuses a share, a device and a link to a share before anything reads it",
  async () => {
    const recorded = recordedFileSystem()
    await withServer(
      async (server, folders) => {
        const sessionID = await createSession(server)
        const host = `orbit-move-${Date.now()}-${Math.random().toString(36).slice(2)}.invalid`
        const link = path.join(folders.root, "shared")
        await fs.symlink(`\\\\${host}\\share\\dir`, link, "dir")
        expect((await fs.readlink(link)).startsWith("\\\\")).toBe(true)
        const rows = [
          `\\\\${host}\\share\\x`,
          `//${host}/share/x`,
          `\\\\?\\UNC\\${host}\\share\\x`,
          "\\\\.\\Volume{00000000-0000-0000-0000-000000000000}\\x",
          link,
          path.join(link, "x"),
        ]
        recorded.touched.length = 0
        recorded.calls.length = 0
        const answers = []
        for (const directory of rows)
          answers.push(await server.request("POST", `/api/session/${sessionID}/move`, { directory }))
        expect(answers.map((answer) => [answer.status, answer.body._tag])).toEqual(
          rows.map(() => [400, "InvalidRequestError"]),
        )
        expect(answers.every((answer) => String(answer.body.message).startsWith("Directory is unavailable: "))).toBe(
          true,
        )
        expect(sharesTouched(recorded.touched)).toEqual([])
        // The links on the way are read, and nothing else reads the link: a stat or a resolve of it opens the share.
        expect(recorded.calls.filter((call) => call.includes(link) && !call.startsWith(`readLink ${link}`))).toEqual([])
        expect(((await sessionInfo(server, sessionID)).location as { directory: string }).directory).toBe(server.repo)

        const moved = await server.request("POST", `/api/session/${sessionID}/move`, { directory: folders.outside })
        expect(moved.status).toBe(204)
        expect(await movedTo(server, sessionID, folders.outside)).toBe(folders.outside)
      },
      [FSUtil.node.replace(recorded.layer)],
    )
  },
)
