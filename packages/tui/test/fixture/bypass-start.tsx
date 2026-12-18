// The start the bypass warning rows run (clients-ux-20-p2 T11): the real terminal UI with its `args`, cli.json and a fixture
// server that logs what it is sent, and the Mini's entry (`runMiniFrontend`) with its terminal parts replaced, as
// `frontend.trust.test.ts` does. `dialog-bypass.test.tsx` and `dialog-bypass-matrix.test.tsx` share it.
import { expect } from "bun:test"
import type { TrustStatus } from "@orbit/client"
import type { TuiInput } from "../../src/app"
import type { LaunchMode } from "../../src/util/permission-mode"
import { resolve } from "../../src/config"
import { runMiniFrontend } from "../../src/mini/index"
import type { MiniHost } from "../../src/mini/types"
import { createAppFixture } from "./app"
import { tmpdir } from "./fixture"
import { modeServer, sessionRoutes, type Mode } from "./permission-mode"
import { createApi, json } from "./tui-client"
import { createFooterApiFixture } from "../mini/fixture/footer-api"
import { stubCatalogLists } from "../mini/fixture/catalog"

export const accept = "Yes, I accept"
export const decline = "No, exit"
export const trustTitle = "Trust this folder?"
export const bypassLaunch = { candidates: ["bypass" as const], allowBypass: true, auto: false }

export type Launch = {
  args: TuiInput["args"]
  session?: Record<string, unknown>
  mode?: Mode
  bypass?: boolean
  /** The folders are not trusted until a person trusts them. */
  untrusted?: boolean
  /** Holds the first selection the server gets until the row releases it. */
  holdSet?: boolean
  /** Holds the first mode read the server gets until the row releases it. */
  holdGet?: boolean
  /** Holds the write of cli.json until the row releases it. */
  holdWrite?: boolean
  /** Whether the server's settings let a session use bypass, as `config.effective` says; unset says neither. */
  permits?: boolean
  /** The mode `config.effective` says a create that asks for none starts in; unset is the default fixture's, default. */
  configured?: string
  /** The first session's mode read answers a state that does not decode, as a newer server's could. */
  oddRead?: boolean
  /**
   * While a flag is set, that read fails (503), or for `older` the mode routes answer 404 as a server older than them
   * does, or for `hang` the first session's mode read never answers, or for `list` the session list `--continue` reads
   * fails (503).
   */
  down?: {
    effective?: boolean
    mode?: boolean
    older?: boolean
    hang?: boolean
    session?: boolean | "hang"
    list?: boolean
  }
  /** The write of cli.json fails. */
  failWrite?: boolean
  /**
   * Holds the first read of the session `ses_root` until the row releases it. `config.effective` answers only once that
   * read has come, as with `rootFirst`.
   */
  holdRoot?: boolean
  /**
   * `config.effective` answers only once the session `ses_root` has been read, so a fork launch reads the session it
   * forks before the server says whether bypass is available.
   */
  rootFirst?: boolean
  /** The terminal's height in rows; 30 unless set. */
  height?: number
  /** The folder the session `ses_root` works in, where it is not the folder the terminal UI started in (`/work`). */
  sessionFolder?: string
  /**
   * Whether the server's settings let a session use bypass, by folder, as `config.effective` says for that folder; a
   * folder not named permits it. The server refuses a selection of bypass where the folder `ses_root` works in turns it off.
   */
  folders?: Record<string, boolean | "down">
  /**
   * The `bypass_reason` `config.effective` gives, by folder, where `folders` turns bypass off there; a folder named
   * with no value gives none, as a server older than the field does. A folder not named gives "managed".
   */
  reasons?: Record<string, unknown>
  /**
   * Holds every `config.effective` read for this folder until the row releases it. The start's own reads (the plugins',
   * the hook policy's) are for the folder it started in, so a row holds another one, `sessionFolder`.
   */
  holdEffective?: string
  /** Holds the session list `--continue` reads until the row releases it (`list`). */
  holdList?: boolean
  /** The session list `--continue` reads has no session in it. */
  listEmpty?: boolean
  /**
   * The mode `config.effective` says a create that asks for none starts in, by folder, where `folders` names the
   * folder; a folder not named here takes `configured`.
   */
  modes?: Record<string, string>
  /** The projects the server lists, by the folder each one is in; none unless set. */
  projects?: string[]
  /** These folders are not trusted until a person trusts them, whatever `untrusted` says of the others. */
  untrustedFolders?: string[]
  /** Holds every trust read for this folder until the row releases it (`trustHold`). */
  holdTrust?: string
  /**
   * These folders' own config turns bypass off. The server withholds it while the folder is not trusted, as it
   * withholds the configured mode (`configured`, `modes`), so `config.effective` says so only once the folder is
   * trusted.
   */
  projectOff?: string[]
  /**
   * Holds the answer to a grant until the row releases it (`grantHold`). The grant is made and published at once, so a
   * trust read says trusted meanwhile, but the reload of the folder's config the answer waits for is not done: until
   * then `config.effective` still withholds what that config says.
   */
  holdGrant?: boolean
}

// The session a fork of `ses_root` makes: it starts in default, as every fork does (`PermissionMode.starting`).
export const fork = {
  id: "ses_fork",
  title: "Session ses_fork",
  agent: "build",
  projectID: "proj",
  location: { directory: "/work" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

export const effective = (bypass: boolean) => ({
  compatibility: true,
  plugins: {},
  hooks: { disabled: false, managed_only: false },
  permissions: { bypass, ...(bypass ? {} : { bypass_reason: "managed" }), always: true, mode: "default" },
})

export async function start(launch: Launch) {
  const state = await tmpdir()
  const server = modeServer({ mode: launch.mode, bypass: launch.bypass })
  const held = launch.holdSet ? server.holdNextSet() : undefined
  const read = launch.holdGet ? server.holdNextGet() : undefined
  const prompts: string[] = []
  const creates: Array<Record<string, unknown>> = []
  const forks: string[] = []
  // Each read of the session `ses_root` itself, as the launch reads the session it forks.
  const rootReads: string[] = []
  const root = launch.holdRoot ? Promise.withResolvers<void>() : undefined
  const rootRead = Promise.withResolvers<void>()
  const missing = Promise.withResolvers<void>()
  const effectiveHold = Promise.withResolvers<void>()
  const list = launch.holdList ? Promise.withResolvers<void>() : undefined
  // Set by a row: every `config.effective` read from then on is held too.
  const holding = { armed: false }
  // The folder of each `config.effective` read, in order, and the folder of each one held.
  const effectiveFolders: string[] = []
  const effectiveHeld: string[] = []
  // A create that asks for bypass where the folder turns it off is refused, as the server refuses it there.
  const routes = sessionRoutes({
    server,
    prompts,
    creates,
    refuseCreate: (body) =>
      body.permission_mode === "bypass" && off("/work")
        ? { status: 403, tag: "PermissionModeForbiddenError", reason: "managed", message: "marker-managed" }
        : undefined,
  })
  const config = {
    animations: false,
    tabs: { mode: "off" },
    session: { sidebar: "hide", ...launch.session },
  }
  const written: Array<Record<string, any>> = []
  const write = launch.holdWrite ? Promise.withResolvers<void>() : undefined
  const trust = { granted: launch.untrusted !== true }
  // The folders of `untrustedFolders` a person has trusted since.
  const granted = new Set<string>()
  const trustHold = Promise.withResolvers<void>()
  // The folder of each trust read held.
  const trustHeld: string[] = []
  const trusted = (folder: string) =>
    trust.granted && (!launch.untrustedFolders?.includes(folder) || granted.has(folder))
  const grantHold = Promise.withResolvers<void>()
  // Whether a grant's reload of the folder's config is done, for `holdGrant`.
  const reloaded = { done: false }
  // While a folder is not trusted, the server withholds what its own config says (`ConfigTrust`): `config.effective`
  // answers the default mode there, and bypass stays available whatever that config says of it.
  const applies = (folder: string) => trusted(folder) && (launch.holdGrant !== true || reloaded.done)
  const configured = (folder: string) => (applies(folder) ? (launch.modes?.[folder] ?? launch.configured) : undefined)
  const off = (folder: string) => launch.projectOff?.includes(folder) === true && applies(folder)
  // Each trust status the server answered, in order.
  const answered: TrustStatus[] = []
  const setup = await createAppFixture({
    state: state.path,
    width: 120,
    height: launch.height ?? 30,
    config: config as never,
    update: async (change) => {
      await write?.promise
      if (launch.failWrite) throw new Error("marker-write-failed")
      const draft = structuredClone(config) as Record<string, any>
      change(draft)
      written.push(draft)
      return draft as never
    },
    args: launch.args,
    fetch: async (url, request) => {
      if (url.pathname === "/api/location/trust") {
        const folder = url.searchParams.get("location[directory]") ?? ""
        if (folder === launch.holdTrust) {
          trustHeld.push(folder)
          await trustHold.promise
        }
        if (request.method === "POST") {
          trust.granted = true
          granted.add(folder)
          // The server publishes the grant, then reloads the folder's config, which it publishes too, and answers.
          const event = { created: 1, data: { directory: folder, trusted: true } }
          setup.events.emit({ ...event, id: `evt_trust_${folder}`, type: "trust.updated" } as never)
          if (launch.holdGrant) await grantHold.promise
          reloaded.done = true
          setup.events.emit({ ...event, id: `evt_config_${folder}`, type: "config.updated", data: {} } as never)
        }
        const status: TrustStatus = trusted(folder)
          ? { directory: folder, trusted: true, persistent: true, source: "saved", withheld: [] }
          : { directory: folder, trusted: false, persistent: true, withheld: [] }
        answered.push(status)
        return json(status)
      }
      if (url.pathname === "/api/config/effective") {
        const folder = url.searchParams.get("location[directory]") ?? ""
        effectiveFolders.push(folder)
        if (holding.armed || (launch.holdEffective !== undefined && folder === launch.holdEffective)) {
          effectiveHeld.push(folder)
          await effectiveHold.promise
        }
      }
      if (url.pathname === "/api/config/effective" && (launch.holdRoot || launch.rootFirst)) await rootRead.promise
      // Where the server's settings turn bypass off, a selection of bypass is refused as the server refuses it, and any
      // other mode is taken.
      if (
        (launch.permits === false ||
          launch.folders?.[launch.sessionFolder ?? "/work"] === false ||
          off(launch.sessionFolder ?? "/work")) &&
        request.method === "POST" &&
        /^\/api\/session\/[^/]+\/permission-mode$/.test(url.pathname) &&
        (await request.clone().json()).mode === "bypass"
      )
        return json(
          { _tag: "PermissionModeForbiddenError", mode: "bypass", reason: "managed", message: "marker-managed" },
          { status: 403 },
        )
      if (url.pathname === "/api/session" && request.method === "GET" && launch.holdList) await list?.promise
      if (url.pathname === "/api/project" && launch.projects)
        return json(
          launch.projects.map((folder) => ({
            id: `proj_${folder.replaceAll("/", "")}`,
            canonical: folder,
            name: `Project ${folder}`,
            time: { created: 1, updated: 2 },
            sandboxes: [],
          })),
        )
      if (url.pathname === "/api/session" && request.method === "GET" && launch.listEmpty)
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session" && request.method === "GET" && launch.down?.list)
        return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
      if (url.pathname === "/api/config/effective" && launch.down?.effective)
        return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
      if (launch.folders && url.pathname === "/api/config/effective") {
        const folder = url.searchParams.get("location[directory]") ?? ""
        const permits = off(folder) ? false : (launch.folders[folder] ?? true)
        if (permits === "down") return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
        const answer =
          launch.reasons && folder in launch.reasons && !permits
            ? {
                ...effective(false),
                permissions: { bypass: false, bypass_reason: launch.reasons[folder], always: true, mode: "default" },
              }
            : effective(permits)
        const mode = configured(folder)
        if (mode === undefined) return json(answer)
        return json({ ...answer, permissions: { ...answer.permissions, mode } })
      }
      if (launch.permits !== undefined && url.pathname === "/api/config/effective") {
        const answer = effective(launch.permits)
        const mode = configured(url.searchParams.get("location[directory]") ?? "")
        if (mode === undefined) return json(answer)
        return json({ ...answer, permissions: { ...answer.permissions, mode } })
      }
      if (launch.configured !== undefined && url.pathname === "/api/config/effective") {
        const mode = configured(url.searchParams.get("location[directory]") ?? "") ?? "default"
        return json({ ...effective(true), permissions: { bypass: true, always: true, mode } })
      }
      if (/^\/api\/session\/[^/]+\/permission-mode$/.test(url.pathname) && request.method === "GET") {
        if (launch.down?.mode) return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
        if (launch.down?.older) return json({ _tag: "NotFound", message: "Not Found" }, { status: 404 })
        if (launch.down?.hang) return new Promise<Response>(() => {})
        if (launch.oddRead) return json({ data: { mode: "future-mode", root: "ses_root" } })
      }
      if (url.pathname === "/api/session/ses_root/fork" && request.method === "POST") {
        forks.push(url.pathname)
        // A fork starts in default, without bypass (`PermissionMode.starting`); the launch's selection gives it.
        server.adopt("ses_fork", { mode: "default", allow_bypass: false })
        return json({ data: fork })
      }
      if (url.pathname === "/api/session/ses_fork" && request.method === "GET") return json({ data: fork })
      // A session the server does not have, as `-s` with a mistyped ID names. Opened (not forked), its view leaves for
      // home only once its mode read has been answered, so that answer always comes while the session is in view.
      if (url.pathname === "/api/session/ses_missing/permission-mode") setTimeout(() => missing.resolve(), 300)
      if (url.pathname === "/api/session/ses_missing" && request.method === "GET" && !launch.args.fork)
        await missing.promise
      // The placeholder session a `--continue` start shows until it finds the latest session is not one the server has.
      if (/^\/api\/session\/dummy(\/|$)/.test(url.pathname))
        return json(
          { _tag: "SessionNotFoundError", sessionID: "dummy", message: "Session not found: dummy" },
          { status: 404 },
        )
      if (/^\/api\/session\/ses_missing(\/|$)/.test(url.pathname))
        return json(
          { _tag: "SessionNotFoundError", sessionID: "ses_missing", message: "Session not found: ses_missing" },
          { status: 404 },
        )
      if (url.pathname === "/api/session/ses_root" && request.method === "GET") {
        if (launch.down?.session === "hang") return new Promise<Response>(() => {})
        if (launch.down?.session) return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
        rootReads.push(url.pathname)
        rootRead.resolve()
        if (rootReads.length === 1) await root?.promise
        if (launch.sessionFolder)
          return json({
            data: { ...fork, id: "ses_root", title: "Session ses_root", location: { directory: launch.sessionFolder } },
          })
      }
      // The session `ses_root` works in `sessionFolder` wherever the terminal UI reads it, and the catalogs answer for
      // the folder asked about, so that folder has its agents and models.
      const response = await routes(url, request)
      const asked = url.searchParams.get("location[directory]")
      if (response && launch.sessionFolder && url.pathname === "/api/session" && request.method === "GET") {
        const list = (await response.json()) as { data: Array<{ id: string }> }
        return json({
          ...list,
          data: list.data.map((item) =>
            item.id === "ses_root" ? { ...item, location: { directory: launch.sessionFolder } } : item,
          ),
        })
      }
      if (response && asked && ["/api/agent", "/api/provider", "/api/model"].includes(url.pathname))
        return json({
          ...(await response.json()),
          location: { directory: asked, project: { id: "proj", directory: asked } },
        })
      return response
    },
  })
  server.attach((event) => setup.events.emit(event))
  await setup.ready
  // Every frame drawn, so a row can say the warning never showed.
  const frames: string[] = []
  const until = async (found: (frame: string) => boolean, what: string, limit = 15_000) => {
    const started = Date.now()
    while (true) {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      frames.push(frame)
      if (found(frame)) return frame
      if (Date.now() - started > limit) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  return {
    server,
    held,
    read,
    write,
    effectiveHold,
    list,
    /** Holds every `config.effective` read made from now on until `effectiveHold` is resolved. */
    holdEffective: () => void (holding.armed = true),
    effectiveFolders,
    effectiveHeld,
    prompts,
    creates,
    forks,
    rootReads,
    root,
    trust,
    trustHold,
    trustHeld,
    grantHold,
    answered,
    written,
    setup,
    until,
    frames,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

// The warning, or what a start without it does instead: the prompt sent. Whichever comes first ends the wait, so a start
// that never shows the warning fails on the prompt it sent rather than on a timeout.
export async function warned(run: Awaited<ReturnType<typeof start>>) {
  const frame = await run.until(
    (frame) =>
      frame.includes(accept) ||
      run.prompts.length > 0 ||
      run.creates.length > 0 ||
      run.forks.length > 0 ||
      run.server.sets().length > 0,
    "the bypass warning",
  )
  await run.setup.flush()
  await Bun.sleep(300)
  expect({ prompts: run.prompts, creates: run.creates, forks: run.forks, selections: run.server.sets() }).toEqual({
    prompts: [],
    creates: [],
    forks: [],
    selections: [],
  })
  expect(frame).toContain(accept)
  expect(frame).toContain(decline)
  return frame
}

export function host(written: { stdout: string[]; stderr: string[] }): MiniHost {
  return {
    version: "local",
    terminal: { stdin: process.stdin },
    platform: "linux",
    stdout: { write: (value) => void written.stdout.push(value) },
    stderr: { write: (value) => void written.stderr.push(value) },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home/test" },
    signals: {
      sigint: { subscribe: () => () => {} },
      sigusr2: { subscribe: () => () => {} },
    },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: {
      resolveVariant: async () => undefined,
      saveVariant: async () => {},
    },
  }
}

export type MiniRow = {
  name: string
  /** cli.json `session.bypass_accepted`. */
  accepted?: unknown
  /** The launch's flags ask for bypass, or for some mode (`requests`). */
  bypass?: boolean
  requests?: boolean
  /** The session `-s` or `--continue` names, and its folder when not the start folder; none creates one. */
  existing?: { fork: boolean; folder?: string }
  /** The named session's mode state. */
  mode?: Mode
  allow?: boolean
  /** What `config.effective` answers, or that it fails or never answers. */
  effective?: unknown
  /** What `config.effective` answers by folder, in place of `effective`. */
  folders?: Record<string, unknown>
  /** The named session's mode read fails, never answers, or answers a state that does not decode. */
  read?: "fails" | "hangs" | "odd"
  /** "starts", or the words of the one line it ends with. */
  outcome: string
  /** Words of the notice a start writes before it goes on. */
  notice?: string
  /** Whether a start settles the launch's mode; unset, it does whenever the launch asks for one. */
  settles?: boolean
  /** The launch's mode request, in place of the one `bypass` and `requests` make. */
  launch?: LaunchMode
  /** What a start that goes on settles, where a row checks it. */
  settled?: unknown[]
  /** Holds the named session's mode read: `reached` is called when it comes, and it answers once `release` settles. */
  hold?: { reached: () => void; release: Promise<void> }
  /** Where the Mini logs what it settles, resolves and draws, so a row can look at it while a read is held. */
  order?: string[]
  /** These folders are not trusted. */
  untrusted?: string[]
}

export const bypassLine = "accept the bypass warning once in `orb` first"
export const unreadLine = "could not read the permission mode"
export const permits = (mode: string) => ({ ...effective(true), permissions: { bypass: true, always: true, mode } })

// A server that never answers: the request ends only when its signal aborts, as `fetch` ends it.
export const never = (request: Request) =>
  new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason)))

// Runs the Mini's entry for a row, logging what it settles, resolves and draws, in order.
export async function mini(row: MiniRow) {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const server = modeServer({ mode: row.mode ?? "default", bypass: row.allow ?? row.mode === "bypass" })
  const sdk = createApi(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input.toString(), init)
        const url = new URL(request.url)
        if (url.pathname === "/api/location/trust") {
          const folder = url.searchParams.get("location[directory]") ?? ""
          if (row.untrusted?.includes(folder))
            return json({ directory: folder, trusted: false, persistent: true, withheld: [] })
          return json({ directory: folder, trusted: true, persistent: true, source: "saved", withheld: [] })
        }
        if (url.pathname === "/api/config/effective") {
          const folder = url.searchParams.get("location[directory]") ?? ""
          if (row.folders?.[folder] === "fails") return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
          if (row.folders) return json(row.folders[folder] ?? permits("default"))
          if (row.effective === "fails") return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
          if (row.effective === "hangs") return never(request)
          return json(row.effective ?? permits("default"))
        }
        if (url.pathname === "/api/session/ses_root/permission-mode" && request.method === "GET") {
          row.hold?.reached()
          await row.hold?.release
          if (row.read === "fails") return json({ _tag: "UnknownError", message: "down" }, { status: 503 })
          if (row.read === "hangs") return never(request)
          if (row.read === "odd") return json({ data: { mode: "future-mode", root: "ses_root" } })
        }
        return (await server.handle(url, request)) ?? new Response("not found", { status: 404 })
      },
      { preconnect: () => {} },
    ),
  )
  stubCatalogLists(sdk)
  const api = createFooterApiFixture({ events: [] }).api
  const order = row.order ?? []
  // What the launch settled, as its start decision left it.
  const settled: unknown[] = []
  const result = await runMiniFrontend(
    {
      host: host(written),
      sdk,
      directory: "/projects/app",
      mode:
        row.launch ??
        (row.bypass
          ? { candidates: row.requests ? ["bypass"] : [], allowBypass: true, auto: false }
          : row.requests
            ? { candidates: ["plan"], allowBypass: false, auto: false }
            : undefined),
      existing: async () =>
        row.existing && {
          sessionID: "ses_root",
          directory: row.existing.folder ?? "/projects/app",
          fork: row.existing.fork,
        },
      settle: async (mode) => {
        order.push("settle")
        settled.push(mode)
      },
      target: async () => {
        order.push("target")
        return {
          sessionID: row.existing?.fork ? "ses_fork" : "ses_root",
          location: {
            directory: "/projects/app",
            project: { id: "pro-1", directory: "/projects/app", canonical: "/projects/app" },
          },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: row.existing !== undefined,
        }
      },
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
      tuiConfig: resolve({ session: row.accepted === undefined ? {} : { bypass_accepted: row.accepted } } as never, {
        terminalSuspend: false,
      }),
    },
    {
      createRuntimeLifecycle: async () => {
        order.push("lifecycle")
        return {
          footer: api,
          onResize: () => () => {},
          refreshTheme: () => {},
          setTitle: () => {},
          resetForReplay: () => Promise.resolve(),
          close: () => Promise.resolve(),
        }
      },
      streamTransport: Promise.resolve({
        createSessionTransport: async () => {
          api.close()
          return {
            runPromptTurn: async () => {},
            admitPromptTurn: async () => {},
            waitForIdle: async () => {},
            interruptActiveTurn: async () => {},
            selectSubagent: () => {},
            replayOnResize: async () => false,
            close: async () => {},
          }
        },
        formatUnknownError: (error: unknown) => String(error),
      }),
    },
  )
  return { result, order, written, settled, selections: server.sets() }
}
