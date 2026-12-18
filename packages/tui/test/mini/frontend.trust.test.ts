import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { Orbit } from "@orbit/client/promise"
import { plain } from "@orbit/flow/plain"
import { runMiniFrontend } from "../../src/mini/index"
import type { MiniHost } from "../../src/mini/types"
import { createApi, json } from "../fixture/tui-client"
import { createFooterApiFixture } from "./fixture/footer-api"
import { stubCatalogLists } from "./fixture/catalog"

afterEach(() => {
  mock.restore()
})

// trust-first: `orb mini` stops in a folder that is not trusted before it hands the terminal over (class 12). The refusal
// goes to stderr, nothing goes to stdout, no session is looked up or created, and the Mini ends with status 1, which
// `orb mini` exits with. `trust-first.shared.test.ts` pins the words of the refusal; this pins what the Mini does with it.
function host(written: { stdout: string[]; stderr: string[] }): MiniHost {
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

// The server says a session the Mini creates starts in default, so these rows, which are about trust, start without the
// bypass warning (`dialog-bypass.test.tsx` pins it).
function startsInDefault(sdk: ReturnType<typeof Orbit.make>) {
  spyOn(sdk.config, "effective").mockResolvedValue({
    compatibility: true,
    plugins: {},
    permissions: { mode: "default", bypass: true, always: true },
  } as never)
}

test("an untrusted folder ends the Mini with status 1 and the refusal on stderr, before any session", async () => {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const looked: string[] = []
  const fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      looked.push(url.pathname)
      if (url.pathname === "/api/location/trust")
        return json({ directory: "/projects/app", trusted: false, persistent: true, withheld: [], changed: [] })
      return new Response("not found", { status: 404 })
    },
    { preconnect: () => {} },
  )
  const targets: string[] = []

  const result = await runMiniFrontend({
    host: host(written),
    sdk: createApi(fetch),
    directory: "/projects/app",
    target: async () => {
      targets.push("target")
      throw new Error("no session is looked up in a folder that is not trusted")
    },
    agent: undefined,
    model: undefined,
    variant: undefined,
    files: [],
  })

  expect(result).toEqual({ exitCode: 1 })
  expect(written.stderr.join("")).toContain("/projects/app is not trusted")
  expect(written.stderr.join("")).toEndWith("\n")
  expect(written.stdout).toEqual([])
  expect(targets).toEqual([])
  expect(looked).toEqual(["/api/location/trust"])
})

// Class 3: in a trusted folder the Mini starts, and the folder the server decided trust for reaches the lifecycle, which
// bounds the theme walk by it (`theme-project.test.ts`). The server's folder is not the one the Mini asked about here, as
// when its own walk would take a marker the server rejects.
test("a trusted folder starts the Mini, with the folder the server decided trust for", async () => {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const sdk = Orbit.make({ baseUrl: "https://orbit.test" })
  stubCatalogLists(sdk)
  startsInDefault(sdk)
  spyOn(sdk.location.trust, "get").mockResolvedValue({
    directory: "/projects/app/packages",
    trusted: true,
    persistent: true,
    source: "saved",
    withheld: [],
  } as never)
  const api = createFooterApiFixture({ events: [] }).api
  const roots: Array<string | undefined> = []

  const result = await runMiniFrontend(
    {
      host: host(written),
      sdk,
      directory: "/projects/app/packages/web",
      target: async () => ({
        sessionID: "ses_root",
        location: {
          directory: "/projects/app/packages/web",
          project: { id: "pro-1", directory: "/projects/app/packages", canonical: "/projects/app/packages" },
        },
        agent: "build",
        model: undefined,
        variant: undefined,
        resume: false,
      }),
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
    },
    {
      createRuntimeLifecycle: async (input) => {
        roots.push(input.root)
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

  expect(result).toEqual({ exitCode: 0 })
  expect(written.stderr).toEqual([])
  expect(roots).toEqual(["/projects/app/packages"])
})

// What a launch settles before the terminal is handed over (the permission mode of `orb mini`'s flags) runs only in a
// trusted folder, after the trust answer and before the lifecycle draws anything; when it fails, the Mini ends there with
// its error and nothing drawn. Mutations: settle before the trust check (the untrusted row settles); settle after the
// lifecycle starts (the order is reversed, and the failing row creates a lifecycle); swallow the failure (the failing row
// starts).
test("a launch settles once the folder is trusted and before anything is drawn, and its failure ends the Mini", async () => {
  const rows = [
    { name: "untrusted", trusted: false, fails: false, order: [], outcome: { exitCode: 1 } },
    { name: "refused", trusted: true, fails: true, order: ["settle"], outcome: "refused" },
    { name: "settled", trusted: true, fails: false, order: ["settle", "lifecycle"], outcome: { exitCode: 0 } },
  ] as const
  const outcomes = []
  for (const row of rows) {
    const written = { stdout: [] as string[], stderr: [] as string[] }
    const sdk = Orbit.make({ baseUrl: "https://orbit.test" })
    stubCatalogLists(sdk)
    startsInDefault(sdk)
    spyOn(sdk.location.trust, "get").mockResolvedValue({
      directory: "/projects/app",
      trusted: row.trusted,
      persistent: true,
      source: "saved",
      withheld: [],
    } as never)
    const api = createFooterApiFixture({ events: [] }).api
    const order: string[] = []
    const outcome = await runMiniFrontend(
      {
        host: host(written),
        sdk,
        directory: "/projects/app",
        // The launch asks for a mode, which it settles on the session it creates.
        mode: { candidates: ["plan"], allowBypass: false, auto: false },
        settle: async () => {
          order.push("settle")
          if (row.fails) throw new Error("refused")
        },
        target: async () => ({
          sessionID: "ses_settled",
          location: {
            directory: "/projects/app",
            project: { id: "pro-1", directory: "/projects/app", canonical: "/projects/app" },
          },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }),
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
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
    ).then(
      (result) => result,
      (error: Error) => error.message,
    )
    outcomes.push({ name: row.name, order, outcome, stdout: written.stdout })
    mock.restore()
  }
  expect(outcomes).toEqual(
    rows.map((row) => ({ name: row.name, order: [...row.order], outcome: row.outcome, stdout: [] })),
  )
})

// clients-ux-20-p2 T10 (§5.0 row 22, §2.10, FU-M2-092, class 3, class 9 and class 12): `orb mini -s <session>` (and
// `--continue` or `--fork`) works in the session's folder, so that folder is asked about as well as the start folder, and
// the Mini ends with status 1 before the terminal is handed over when either is not trusted. The notice names the
// session's folder, written out through `plain` (a clone picks its own name), with the advice of the M6 ownership row 48
// (`orb trust <folder>`, or the words to type when no quoting makes the name safe to paste). Control: with both folders
// trusted the Mini starts, and the folder the server decided trust for in the session's folder bounds its walks.
// Fix round 1 (coordinator, 17 Dec): the session is found without being selected, forked or created, and its folder is
// asked about before the launch's mode is settled or the session resolved, so a refusal leaves nothing changed.
// Before: only the start folder was asked about; then (round 0) the folder was asked about after the launch settled its
// mode on the session and the target was resolved. Mutations: ask about the start folder alone (the refusal rows start,
// and the control's root is the start folder's); ask after `settle` or the target (the refusal rows settle or resolve);
// name the start folder in the notice; print the folder without `plain`.
const sessionTrustRows = [
  { name: "-s or --continue, a folder name carrying a terminal sequence", folder: "/projects/other\x1b]0;x\x07", fork: false },
  { name: "--fork, a plain folder name", folder: "/projects/other", fork: true },
]

for (const row of sessionTrustRows)
  test(`a session whose folder is not trusted ends the Mini, naming that folder: ${row.name}`, async () => {
    const written = { stdout: [] as string[], stderr: [] as string[] }
    const sdk = Orbit.make({ baseUrl: "https://orbit.test" })
    stubCatalogLists(sdk)
    const asked: string[] = []
    spyOn(sdk.location.trust, "get").mockImplementation((async (input: { location: { directory: string } }) => {
      asked.push(input.location.directory)
      const trusted = input.location.directory === "/projects/app"
      return {
        directory: input.location.directory,
        trusted,
        persistent: true,
        withheld: [],
        ...(trusted ? { source: "saved" } : {}),
      }
    }) as never)
    const order: string[] = []

    const result = await runMiniFrontend(
      {
        host: host(written),
        sdk,
        directory: "/projects/app",
        existing: async () => ({ sessionID: "ses_elsewhere", directory: row.folder, fork: row.fork }),
        // The launch asks for a mode, which it would settle on the session.
        mode: { candidates: ["plan"], allowBypass: false, auto: false },
        settle: async () => void order.push("settle"),
        target: async () => {
          order.push("target")
          throw new Error("no session is selected or forked in a folder that is not trusted")
        },
        agent: "build",
        model: undefined,
        variant: undefined,
        files: [],
      },
      {
        createRuntimeLifecycle: async () => {
          order.push("lifecycle")
          throw new Error("nothing is drawn for a session whose folder is not trusted")
        },
      },
    ).catch((error: Error) => ({ error: error.message }))

    expect(result).toEqual({ exitCode: 1 })
    expect(order).toEqual([])
    expect(written.stdout).toEqual([])
    expect(asked).toEqual(["/projects/app", row.folder])
    const notice = written.stderr.join("")
    expect(notice).toEndWith("\n")
    expect(notice).toContain(`${plain(row.folder)} is not trusted`)
    expect(notice).not.toContain("/projects/app is not trusted")
    // Written out: nothing in the notice acts on the terminal.
    expect(notice).not.toContain("\x1b")
    expect(notice).not.toContain("\x07")
    expect(notice).toContain(
      row.folder === "/projects/other"
        ? "`orb trust /projects/other`"
        : "by typing `orb trust` and the folder (its name is not printed as a command because a shell could act on it)",
    )
  })

test("a session whose folder is trusted starts the Mini, bounded by the root the server decided for that folder (control)", async () => {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const sdk = Orbit.make({ baseUrl: "https://orbit.test" })
  stubCatalogLists(sdk)
  startsInDefault(sdk)
  const roots: Record<string, string> = { "/projects/app": "/projects/app", "/projects/other/web": "/projects/other" }
  spyOn(sdk.location.trust, "get").mockImplementation((async (input: { location: { directory: string } }) => ({
    directory: roots[input.location.directory] ?? input.location.directory,
    trusted: true,
    persistent: true,
    source: "saved",
    withheld: [],
  })) as never)
  const api = createFooterApiFixture({ events: [] }).api
  const bounds: Array<string | undefined> = []

  const result = await runMiniFrontend(
    {
      host: host(written),
      sdk,
      directory: "/projects/app",
      target: async () => ({
        sessionID: "ses_elsewhere",
        location: {
          directory: "/projects/other/web",
          project: { id: "pro-2", directory: "/projects/other", canonical: "/projects/other" },
        },
        agent: "build",
        model: undefined,
        variant: undefined,
        resume: true,
      }),
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
    },
    {
      createRuntimeLifecycle: async (input) => {
        bounds.push(input.root)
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

  expect(result).toEqual({ exitCode: 0 })
  expect(written.stderr).toEqual([])
  expect(bounds).toEqual(["/projects/other"])
})

// Added by the test gate (class 3): the session the target resolves to is asked about once more, through the client it
// was resolved with, and a folder that is not trusted ends the Mini before anything is drawn, though the start folder
// was trusted. Mutation: go on with the target whatever its folder's answer (the Mini draws).
test("a target whose folder is not trusted ends the Mini before anything is drawn", async () => {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const sdk = Orbit.make({ baseUrl: "https://orbit.test" })
  stubCatalogLists(sdk)
  startsInDefault(sdk)
  spyOn(sdk.location.trust, "get").mockImplementation((async (input: { location: { directory: string } }) => {
    const trusted = input.location.directory === "/projects/app"
    return {
      directory: input.location.directory,
      trusted,
      persistent: true,
      withheld: [],
      ...(trusted ? { source: "saved" } : {}),
    }
  }) as never)
  const order: string[] = []

  const result = await runMiniFrontend(
    {
      host: host(written),
      sdk,
      directory: "/projects/app",
      target: async () => {
        order.push("target")
        return {
          sessionID: "ses_elsewhere",
          location: {
            directory: "/projects/other",
            project: { id: "pro-2", directory: "/projects/other", canonical: "/projects/other" },
          },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: true,
        }
      },
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
    },
    {
      createRuntimeLifecycle: async () => {
        order.push("lifecycle")
        throw new Error("nothing is drawn for a session whose folder is not trusted")
      },
    },
  ).catch((error: Error) => ({ error: error.message }))

  expect(result).toEqual({ exitCode: 1 })
  expect(order).toEqual(["target"])
  expect(written.stdout).toEqual([])
  expect(written.stderr.join("")).toContain("/projects/other is not trusted")
})

// Added by the build: a target resolved after a reconnect brings the client it was resolved with, and the session's folder
// is asked about through that client, as the Mini goes on with it. Mutation: ask the first client, whose server no longer
// answers for the session's folder (the Mini refuses, unable to learn whether it is trusted).
test("the session's folder is asked about through the client its target was resolved with", async () => {
  const written = { stdout: [] as string[], stderr: [] as string[] }
  const first = Orbit.make({ baseUrl: "https://orbit.test" })
  const second = Orbit.make({ baseUrl: "https://orbit.test" })
  stubCatalogLists(first)
  stubCatalogLists(second)
  startsInDefault(first)
  const trusted = (directory: string) => ({ directory, trusted: true, persistent: true, source: "saved", withheld: [] })
  spyOn(first.location.trust, "get").mockImplementation((async (input: { location: { directory: string } }) => {
    if (input.location.directory === "/projects/app") return trusted("/projects/app")
    throw new Error("the first server is gone")
  }) as never)
  spyOn(second.location.trust, "get").mockImplementation((async (input: { location: { directory: string } }) =>
    trusted(input.location.directory)) as never)
  const api = createFooterApiFixture({ events: [] }).api
  const bounds: Array<string | undefined> = []

  const result = await runMiniFrontend(
    {
      host: host(written),
      sdk: first,
      directory: "/projects/app",
      target: async () => ({
        sdk: second,
        sessionID: "ses_elsewhere",
        location: {
          directory: "/projects/other",
          project: { id: "pro-2", directory: "/projects/other", canonical: "/projects/other" },
        },
        agent: "build",
        model: undefined,
        variant: undefined,
        resume: true,
      }),
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
    },
    {
      createRuntimeLifecycle: async (input) => {
        bounds.push(input.root)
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

  expect({ result, stderr: written.stderr, bounds }).toEqual({
    result: { exitCode: 0 },
    stderr: [],
    bounds: ["/projects/other"],
  })
})
