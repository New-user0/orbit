// sweep-m6-a-instructions, coordinator decision of 18 Dec (classes 3 and 15): every way of asking whether a folder is
// trusted, and of granting it, is free of side effects. One table of every entry point that asks about, or grants, a
// folder nobody opened: core's deciders, the server's routes, the TUI `/memory` question and `orb trust`. The folder is
// `~/team`, a git repository that holds an import of the trusted project. Each row asserts the same four things:
// - the Open dialog's list (`GET /api/project`) is unchanged, so no project row was written;
// - no working-tree row, and no `project.*` or `worktree.*` event, names the folder;
// - no process started in the folder;
// - the trust answer is the right one.
// The server is real (its routes over an in-memory database), the TUI dialog is the real one drawn with `testRender`
// over a client that reaches that server, and `orb trust` is the real command in this process.
// Mutations: answering `GET /api/location/trust` through a Location again fails rows 6, 7, 19 to 21 and 23 (a project
// row); the same for the grant fails rows 8, 9, 20 and 21; `ProjectTrust.folder` or `SessionTrust.requireAt` through
// `Project.resolve` fails rows 4, 5 and 12 to 18; `decidedBy` answering the folder itself fails row 23; resolving
// a move's destination before its trust check (`SessionMove`) fails rows 25 and 26 (a project row, a working-tree row);
// deciding a move's destination by the folder named, not by `decidedBy`, fails row 27 (it names the worktree).
import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { expect, spyOn, test } from "bun:test"
import { Cause, Effect, Exit, Option } from "effect"
import os from "node:os"
import path from "node:path"
import { DialogMemory } from "../../tui/src/component/dialog-memory"
import { renderLocal } from "../../tui/test/fixture/local"
import { key, world } from "../../server/test/fixture/trust-question"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import trust from "../src/commands/handlers/trust"
import { ORBIT_VERSION } from "../src/version"

type World = Awaited<ReturnType<typeof world>>

const flat = (frame: string) => frame.replace(/\s+/g, " ")

// The `/memory` dialog of the TUI, over a client that reaches the real server, with the held import's warning chosen and
// the question answered. What the dialog asked and posted about trust is returned.
async function memory(w: World, answer: "yes" | "no") {
  const asked: string[] = []
  const posted: string[] = []
  const forward = async (url: URL, request: Request) => {
    if (url.pathname !== "/api/location" && !url.pathname.startsWith("/api/location/")) return undefined
    if (url.pathname === "/api/location/trust") {
      const folder = url.searchParams.get("location[directory]") ?? ""
      if (request.method === "GET") asked.push(folder)
      if (request.method === "POST") posted.push(folder)
    }
    return w.handler(new Request(new URL(url.pathname + url.search, "http://orbit.local"), request))
  }
  const listing = (await w.request(`/api/location/memory?${w.at(w.project)}`)).body.data as {
    files: { path: string }[]
    warnings: { path: string; directory?: string }[]
  }
  // The dialog lists the toggle, then each file followed by its warnings, and focuses the first file.
  const rows = listing.files.flatMap((file) => ["file", ...listing.warnings.filter((item) => item.path === file.path).map(() => "warning")])
  const downs = rows.indexOf("warning")
  expect(downs).toBeGreaterThan(0)
  await using setup = await renderLocal({ directory: w.project, url: "http://127.0.0.1:4096", fetch: forward })
  setup.dialog.replace(() => <DialogMemory open={async () => {}} />, undefined, { size: "large" })
  await setup.waitForFrame((frame) => flat(frame).includes("Memory across sessions"))
  for (let step = 0; step < downs; step++) setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => flat(frame).includes("Trust the folder of an import"))
  if (answer === "no") setup.mockInput.pressArrow("left")
  setup.mockInput.pressEnter()
  for (let attempt = 0; attempt < 100 && answer === "yes" && !(await w.trusted(w.holder)); attempt++) await Bun.sleep(30)
  // A no posts nothing: the dialog is given time to post, had it meant to.
  if (answer === "no") await Bun.sleep(300)
  return { asked, posted, trusted: await w.trusted(w.holder) }
}

// `orb trust`, in this process, against the real server.
async function orb(w: World, input: { readonly list: boolean; readonly directory?: string }) {
  const served = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION })
      return w.handler(new Request(new URL(url.pathname + url.search, "http://orbit.local"), request))
    },
  })
  const written = spyOn(process.stdout, "write").mockImplementation(() => true)
  try {
    const exit = await Effect.runPromiseExit(
      trust({
        list: input.list,
        revoke: false,
        directory: Option.fromUndefinedOr(input.directory),
        server: Option.some(served.url.origin),
        standalone: false,
      }).pipe(
        Effect.scoped,
        Effect.provide(Global.layerWith({ home: w.home, config: path.join(w.root, "config"), state: path.join(w.root, "state") })),
        Effect.provide(NodeFileSystem.layer),
      ),
    )
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
    return written.mock.calls.map((call) => String(call[0])).join("")
  } finally {
    written.mockRestore()
    await served.stop(true)
  }
}

// A session in the trusted project, for the rows that act on one.
async function session(w: World) {
  const created = await w.request("/api/session", { method: "POST", body: { location: { directory: w.project } } })
  expect(created.status).toBe(200)
  return created.body.data.id as string
}

type Row = {
  readonly name: string
  readonly linked?: boolean
  /** Done before the record is taken: a grant or a session the row needs. */
  readonly prepare?: (w: World) => Promise<unknown>
  readonly ask: (w: World, prepared: unknown) => Promise<unknown>
  readonly answer: (w: World) => unknown
}

const untrusted = (directory: string) => ({ status: 403, directory })
const refusal = (response: { status: number; body: { directory?: string } }) => ({ status: response.status, directory: response.body.directory })

const rows: Row[] = [
  {
    name: "1. core outward, the holder untrusted",
    ask: (w) => w.outward(path.join(w.team, "rules.md")),
    answer: (w) => ({ open: false, directory: w.team }),
  },
  {
    name: "2. core outward, the holder trusted",
    prepare: (w) => w.grant(w.team),
    ask: (w) => w.outward(path.join(w.team, "rules.md")),
    answer: (w) => ({ open: true, directory: w.team }),
  },
  {
    name: "3. import discovery, two passes",
    ask: async (w) => [await w.warnings(), await w.warnings()],
    answer: (w) => [[key(w.team)], [key(w.team)]],
  },
  {
    name: "4. core ProjectTrust.folder",
    ask: (w) => w.folder(w.team),
    answer: (w) => ({ directory: w.team, trusted: false }),
  },
  {
    name: "5. core SessionTrust.requireAt",
    ask: (w) => w.requireAt(w.team),
    answer: (w) => ({ tag: "WorkspaceTrust.UntrustedError", directory: w.team }),
  },
  {
    name: "6. GET /api/location/trust, a folder nobody opened",
    ask: async (w) => {
      const response = await w.request(`/api/location/trust?${w.at(w.team)}`)
      return { status: response.status, directory: response.body.directory, trusted: response.body.trusted }
    },
    answer: (w) => ({ status: 200, directory: w.team, trusted: false }),
  },
  {
    name: "7. GET /api/location/trust, a folder nobody opened that is trusted",
    prepare: (w) => w.grant(w.team),
    ask: async (w) => {
      const response = await w.request(`/api/location/trust?${w.at(w.team)}`)
      return { status: response.status, directory: response.body.directory, trusted: response.body.trusted }
    },
    answer: (w) => ({ status: 200, directory: w.team, trusted: true }),
  },
  {
    name: "8. POST /api/location/trust, a grant of a folder nobody opened",
    ask: async (w) => {
      const response = await w.request(`/api/location/trust?${w.at(w.team)}`, { method: "POST", body: { trust: true } })
      return { status: response.status, directory: response.body.directory, trusted: response.body.trusted, stored: await w.trusted(w.team) }
    },
    answer: (w) => ({ status: 200, directory: w.team, trusted: true, stored: true }),
  },
  {
    name: "9. POST /api/location/trust, a revoke of a folder nobody opened",
    prepare: (w) => w.grant(w.team),
    ask: async (w) => {
      const response = await w.request(`/api/location/trust?${w.at(w.team)}`, { method: "POST", body: { trust: false } })
      return { status: response.status, directory: response.body.directory, trusted: response.body.trusted, stored: await w.trusted(w.team) }
    },
    answer: (w) => ({ status: 200, directory: w.team, trusted: false, stored: false }),
  },
  {
    name: "10. GET /api/trust",
    prepare: (w) => w.grant(w.team),
    ask: async (w) => ((await w.request("/api/trust")).body as { directory: string }[]).map((item) => key(item.directory)).toSorted(),
    answer: (w) => [key(w.project), key(w.team)].toSorted(),
  },
  {
    name: "11. POST /api/trust/revoke",
    prepare: (w) => w.grant(w.team),
    ask: async (w) => {
      const response = await w.request("/api/trust/revoke", { method: "POST", body: { directory: w.team } })
      return { status: response.status, ended: response.body, stored: await w.trusted(w.team) }
    },
    answer: (w) => ({ status: 200, ended: [w.team], stored: false }),
  },
  {
    name: "12. POST /api/session in the folder",
    ask: async (w) => refusal(await w.request("/api/session", { method: "POST", body: { location: { directory: w.team } } })),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "13. POST /api/experimental/session/import into the folder",
    ask: async (w) =>
      refusal(
        await w.request("/api/experimental/session/import", {
          method: "POST",
          body: {
            info: {
              id: "ses_0123456789abTrustQuestion",
              projectID: "global",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              time: { created: 1, updated: 2 },
              title: "Exported session",
              location: { directory: w.team },
            },
            messages: [{ id: "msg_trustquestion", type: "user", text: "First", time: { created: 1 } }],
            location: { directory: w.team },
          },
        }),
      ),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "14. POST /api/shell with the folder as its cwd",
    ask: async (w) => refusal(await w.request(`/api/shell?${w.at(w.project)}`, { method: "POST", body: { command: "echo x", cwd: w.team } })),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "15. POST /api/pty with the folder as its cwd",
    ask: async (w) => refusal(await w.request(`/api/pty?${w.at(w.project)}`, { method: "POST", body: { cwd: w.team } })),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "16. POST /api/experimental/session/:id/terminal with the folder as its cwd",
    prepare: session,
    ask: async (w, id) =>
      refusal(
        await w.request(`/api/experimental/session/${id}/terminal`, {
          method: "POST",
          body: { args: [], cwd: w.team, title: "t", env: {} },
        }),
      ),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "17. POST /api/experimental/fs/write into the folder",
    ask: async (w) =>
      refusal(
        await w.request(`/api/experimental/fs/write?${w.at(w.project)}&path=${encodeURIComponent(path.join(w.team, "x.txt"))}`, {
          method: "POST",
          raw: new TextEncoder().encode("x"),
        }),
      ),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "18. PUT /api/experimental/mcp/:server with the folder as its cwd",
    ask: async (w) =>
      refusal(
        await w.request(`/api/experimental/mcp/team?${w.at(w.project)}`, {
          method: "PUT",
          body: { config: { type: "local", command: ["node", "server.js"], cwd: w.team } },
        }),
      ),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "19. the /memory question about a held import's folder, answered no",
    ask: (w) => memory(w, "no"),
    answer: (w) => ({ asked: [w.team], posted: [], trusted: false }),
  },
  {
    name: "20. the /memory question about a held import's folder, answered yes",
    ask: (w) => memory(w, "yes"),
    answer: (w) => ({ asked: [w.team], posted: [w.team], trusted: true }),
  },
  {
    name: "21. orb trust with the folder",
    ask: async (w) => ({ printed: (await orb(w, { list: false, directory: w.team })).split(os.EOL)[0], stored: await w.trusted(w.team) }),
    answer: (w) => ({ printed: `Trusted ${w.team}`, stored: true }),
  },
  {
    name: "22. orb trust --list",
    prepare: (w) => w.grant(w.team),
    ask: async (w) => (await orb(w, { list: true })).includes(w.team),
    answer: () => true,
  },
  {
    name: "23. GET and POST /api/location/trust for a linked worktree nobody opened name its main checkout",
    linked: true,
    ask: async (w) => {
      const asked = await w.request(`/api/location/trust?${w.at(w.team)}`)
      const granted = await w.request(`/api/location/trust?${w.at(w.team)}`, { method: "POST", body: { trust: true } })
      return { asked: asked.body.directory, granted: granted.body.directory, stored: await w.trusted(w.main) }
    },
    answer: (w) => ({ asked: w.main, granted: w.main, stored: true }),
  },
  {
    name: "24. GET and POST /api/location/trust for a path that is not a folder are refused, as opening one fails",
    ask: async (w) => {
      const gone = path.join(w.home, "gone")
      const asked = await w.request(`/api/location/trust?${w.at(gone)}`)
      const granted = await w.request(`/api/location/trust?${w.at(gone)}`, { method: "POST", body: { trust: true } })
      return [asked, granted].map((response) => ({ status: response.status, field: response.body.field }))
    },
    answer: () => [
      { status: 400, field: "location.directory" },
      { status: 400, field: "location.directory" },
    ],
  },
  {
    name: "25. POST /api/session/:id/move to the folder",
    prepare: session,
    ask: async (w, id) =>
      refusal(await w.request(`/api/session/${id}/move`, { method: "POST", body: { directory: w.team } })),
    answer: (w) => untrusted(w.team),
  },
  {
    name: "26. core Session.destination, which the model's session_move asks first, for the folder",
    prepare: session,
    ask: (w, id) => w.destination(String(id), w.team),
    answer: (w) => ({ tag: "WorkspaceTrust.UntrustedError", directory: w.team }),
  },
  {
    name: "27. POST /api/session/:id/move to a linked worktree nobody opened is decided by its main checkout",
    linked: true,
    prepare: session,
    ask: async (w, id) =>
      refusal(await w.request(`/api/session/${id}/move`, { method: "POST", body: { directory: w.team } })),
    answer: (w) => untrusted(w.main),
  },
]

for (const row of rows)
  test(
    row.name,
    async () => {
      await using w = await world({ linked: row.linked })
      const prepared = await row.prepare?.(w)
      const before = await w.left()
      w.forget()
      const answer = await row.ask(w, prepared)
      // Both at once, so a failure shows the answer and what was left behind alike.
      expect({ answer, left: await w.left() }).toEqual({ answer: row.answer(w), left: { ...before, started: [] } })
    },
    CLI_STALL_LIMIT,
  )
