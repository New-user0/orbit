import { afterEach, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { plant } from "../../../core/test/fixture/decoy"
import { DialogMemory } from "../../src/component/dialog-memory"
import { Toast, useToast } from "../../src/ui/toast"
import type { JSX } from "solid-js"
import { tmpdir } from "../fixture/fixture"
import { renderLocal } from "../fixture/local"
import { json } from "../fixture/tui-client"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

// The real dialog, the real client and a recording server: what the dialog asks the server for, what it starts and what it
// draws are what is asserted. `/memory` posts a target and opens only the path the server answered (class 3); every
// string from the server is drawn through `plain` (class 9).

const search = process.env.PATH
const visual = process.env.VISUAL
const editor = process.env.EDITOR

afterEach(() => {
  process.env.PATH = search
  for (const [name, value] of [
    ["VISUAL", visual],
    ["EDITOR", editor],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

async function project() {
  const folder = await tmpdir()
  return { dir: folder.path, [Symbol.asyncDispose]: () => folder[Symbol.asyncDispose]() }
}

type Target = Record<string, string>
type Listing = {
  files: Record<string, unknown>[]
  warnings: Record<string, unknown>[]
  folders: Record<string, unknown>[]
  enabled: boolean
  git: boolean
  available: boolean
}

const fileTarget = (file: string): Target => ({ type: "file", path: file })

function listing(dir: string, overrides: Partial<Listing> = {}): Listing {
  const agents = path.join(dir, "AGENTS.md")
  return {
    files: [
      { path: agents, kind: "project", chars: 10, role: "project", exists: true, target: fileTarget(agents) },
      {
        path: path.join(dir, "docs", "a.md"),
        kind: "project",
        chars: 3,
        importedBy: agents,
        exists: true,
        target: fileTarget(path.join(dir, "docs", "a.md")),
      },
      {
        path: path.join(dir, "docs", "b.md"),
        kind: "project",
        chars: 3,
        importedBy: path.join(dir, "docs", "a.md"),
        exists: true,
        target: fileTarget(path.join(dir, "docs", "b.md")),
      },
      {
        path: "/tmp/orbit/home/.config/orbit/ORBIT.md",
        kind: "user",
        chars: 0,
        role: "user",
        exists: false,
        target: { type: "scope", scope: "user" },
      },
    ],
    warnings: [],
    folders: [
      { type: "memory", path: path.join(dir, "data", "memory"), exists: false, target: { type: "memory" } },
      { type: "team", path: path.join(dir, ".orbit", "team-memory"), exists: false, target: { type: "team" } },
      {
        type: "agent",
        agent: "review",
        scope: "user",
        path: path.join(dir, "data", "agents", "review"),
        exists: false,
        target: { type: "agent", agent: "review" },
      },
    ],
    enabled: true,
    git: true,
    available: true,
    ...overrides,
  }
}

function server(dir: string, input: { listing: () => Listing; answer?: (target: Target) => Response }) {
  const posted: Target[] = []
  const patched: unknown[] = []
  let listed = 0
  const fetch = async (url: URL, request: Request) => {
    if (url.pathname === "/api/location") return json({ directory: dir, project: { id: "proj_test", directory: dir, canonical: dir } })
    if (url.pathname === "/api/location/memory" && request.method === "GET") {
      listed++
      return json({ data: input.listing() })
    }
    if (url.pathname === "/api/location/memory" && request.method === "POST") {
      const target = ((await request.clone().json()) as { target: Target }).target
      posted.push(target)
      if (input.answer) return input.answer(target)
      return json({ data: { path: target.path ?? path.join(dir, "made"), created: false, type: target.type === "file" ? "file" : "folder" } })
    }
    if (url.pathname === "/api/experimental/config" && request.method === "PATCH") {
      patched.push(await request.clone().json())
      return new Response(null, { status: 204 })
    }
  }
  return { posted, patched, fetch, listed: () => listed }
}

const flat = (frame: string) => frame.replace(/\s+/g, " ")

async function until(setup: Awaited<ReturnType<typeof renderLocal>>, text: string) {
  const frame = await setup.waitForFrame((frame) => flat(frame).includes(text))
  await Bun.sleep(60)
  return frame
}

async function settle(setup: Awaited<ReturnType<typeof renderLocal>>) {
  await Bun.sleep(150)
  await setup.renderOnce()
  return setup.captureCharFrame()
}

async function wait(done: () => boolean) {
  for (let attempt = 0; attempt < 100 && !done(); attempt++) await Bun.sleep(30)
}

// An editor that records the file it is given and starts nothing.
function editing() {
  const edited: string[] = []
  return {
    edited,
    edit: async (input: { file: string }) => {
      edited.push(input.file)
      return { source: "VISUAL" as const, editor: "fake" }
    },
  }
}

const dot = (...parts: string[]) => `.${path.sep}${path.join(...parts)}`

// The dialog as `/memory` opens it, at the large width, with the toasts drawn beside it and readable after it closes.
const toasts: { current?: ReturnType<typeof useToast> } = {}
// Forgets the toasts of an earlier render, so a wait for a toast reads only the next dialog's.
const forget = () => {
  toasts.current = undefined
}
function ToastProbe() {
  toasts.current = useToast()
  return <box />
}
function show(setup: Awaited<ReturnType<typeof renderLocal>>, dialog: () => JSX.Element) {
  setup.dialog.replace(
    () => (
      <>
        {dialog()}
        <Toast />
        <ToastProbe />
      </>
    ),
    undefined,
    { size: "large" },
  )
}

test("draws the toggle, the files in load order with imports indented, the user and project rows and the folder rows", async () => {
  await using tmp = await project()
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  const editor = editing()
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory edit={editor.edit} open={async () => {}} />)
  const frame = await until(setup, "Browse memories of agent review")
  const lines = frame.split("\n")
  const at = (text: string) => lines.findIndex((line) => line.includes(text))
  expect(frame).toContain("Memory across sessions: on")
  expect(frame).toContain("Project instructions")
  expect(frame).toContain("Personal instructions")
  expect(frame).toContain("Browse saved memories")
  expect(frame).toContain("Browse team memories")
  expect(frame).toContain("user scope")
  // Each row is compared whole, its title with its description, so a word more in either fails.
  const shown = lines.map((line) => flat(line.replace("●", "")).trim())
  for (const row of [
    "Memory across sessions: on",
    `Project instructions In the repository: ${dot("AGENTS.md")}`,
    `Personal instructions File: ~${path.sep}${path.join(".config", "orbit", "ORBIT.md")}`,
    `Browse saved memories ${dot("data", "memory")}`,
    `Browse team memories ${dot(".orbit", "team-memory")}`,
    "Browse memories of agent review user scope",
  ])
    expect(shown).toContain(row)
  // Load order, then the folders, with the toggle above them all.
  const order = ["Memory across sessions", "Project instructions", path.join("docs", "a.md"), path.join("docs", "b.md"), "Personal instructions", "Browse saved memories", "Browse team memories", "Browse memories of agent review"].map(at)
  expect(order.every((index) => index >= 0)).toBe(true)
  expect(order).toEqual(order.toSorted((a, b) => a - b))
  // An import sits under its importer, one step deeper for each level.
  const column = (text: string) => lines[at(text)]!.indexOf(text)
  expect(column(path.join("docs", "b.md"))).toBeGreaterThan(column(path.join("docs", "a.md")))
  // A direct import starts where the other titles start, and each level more is two columns further in.
  const branch = (text: string) => lines[at(text)]!.indexOf("└")
  expect(branch(path.join("docs", "a.md"))).toBe(column("Personal instructions"))
  expect(branch(path.join("docs", "b.md"))).toBe(column("Personal instructions") + 2)
  // The first file row is focused, not the toggle: Enter asks for that file.
  setup.mockInput.pressEnter()
  await wait(() => recorded.posted.length > 0)
  expect(recorded.posted).toEqual([fileTarget(path.join(tmp.dir, "AGENTS.md"))])
})

test("describes the project file as checked in only in a git repository", async () => {
  for (const git of [true, false]) {
    await using tmp = await project()
    const recorded = server(tmp.dir, { listing: () => listing(tmp.dir, { git }) })
    await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
    show(setup, () => <DialogMemory open={async () => {}} />)
    const frame = flat(await until(setup, "Project instructions"))
    expect(frame).toContain(`${git ? "In the repository:" : "File:"} ${dot("AGENTS.md")}`)
    expect(frame).not.toContain(git ? "File: ." : "In the repository:")
  }
})

test("names a file below the home or the location's folder from there, and any other file whole", async () => {
  await using tmp = await project()
  const home = "/tmp/orbit/home/.config/orbit/ORBIT.md"
  const elsewhere = "/tmp/orbit/elsewhere/ORBIT.md"
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [
          { path: home, kind: "user", chars: 1, role: "user", exists: true, target: fileTarget(home) },
          { path: elsewhere, kind: "user", chars: 1, importedBy: home, exists: true, target: fileTarget(elsewhere) },
        ],
        folders: [],
      }),
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  const frame = flat(await until(setup, "Personal instructions"))
  expect(frame).toContain(`File: ~${path.sep}${path.join(".config", "orbit", "ORBIT.md")}`)
  expect(frame).toContain(`File: ${elsewhere}`)
  expect(frame).not.toContain(`~${path.sep}..`)
})

// A server that names its imports in a loop (a bug, or a server that is not Orbit's) still gets a dialog: the depth of an
// import stops at the number of files. The case runs in a child process with a deadline, since a depth that followed the
// loop would block the event loop and the runner's own timeout would never fire. The child takes 1.9 to 3.5 s on a
// Windows runner, but a stall of the runner's C: disk holds its start: it took 10.2 s in run 46871119125, and in run
// 48594845986 it was killed at the 45 s deadline it then had, inside a stall of 120 s (core/test/fixture/runner-stall.ts).
// The deadline is 10 s under the package's stall limit, which leaves room to read the killed child's output.
test(
  "draws a listing whose imports name each other without looping",
  async () => {
    const child = Bun.spawn([process.execPath, "test", "./test/component/dialog-memory-cycle.case.tsx"], {
      cwd: path.join(import.meta.dir, "..", ".."),
      stdout: "pipe",
      stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill(), TUI_STALL_LIMIT - 10_000)
    const output = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text())
    const code = await child.exited
    clearTimeout(timer)
    expect({ code, output }).toMatchObject({ code: 0, output: expect.stringContaining("1 pass") })
  },
  TUI_STALL_LIMIT,
)

// The editor is given only a file: a file row the server answers with a folder is refused, and nothing is opened.
test("a file row the server answers with a folder opens nothing and says so", async () => {
  await using tmp = await project()
  const editor = editing()
  const opened: string[] = []
  const recorded = server(tmp.dir, {
    listing: () => listing(tmp.dir),
    answer: () => json({ data: { path: path.join(tmp.dir, "made"), created: false, type: "folder" } }),
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  forget()
  show(setup, () => <DialogMemory edit={editor.edit} open={async (folder) => void opened.push(folder)} />)
  await until(setup, "Project instructions")
  setup.mockInput.pressEnter()
  await wait(() => setup.dialog.stack.length === 0 && toasts.current?.currentToast != null)
  expect(recorded.posted).toEqual([fileTarget(path.join(tmp.dir, "AGENTS.md"))])
  expect(editor.edited).toEqual([])
  expect(opened).toEqual([])
  expect(toasts.current?.currentToast).toMatchObject({ variant: "error" })
  expect(toasts.current?.currentToast?.message).toBe(`Could not open ${dot("AGENTS.md")}: the server did not answer with a file`)
})

test("draws every name, path and message from the server through plain", async () => {
  await using tmp = await project()
  const hostile = path.join(tmp.dir, "x\u001b[2Jy\nz\u202ew.md")
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [{ path: hostile, kind: "project", chars: 4, exists: true, target: fileTarget(hostile) }],
        warnings: [{ path: hostile, type: "size", message: "too long\u001b[31m red\u0007", chars: 50_000, limit: 40_000 }],
        folders: [
          {
            type: "agent",
            agent: "ag\u001b]0;title\u0007ent",
            scope: "user\u202e",
            path: path.join(tmp.dir, "agent"),
            exists: false,
            target: { type: "agent", agent: "agent" },
          },
        ],
      }),
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  const frame = await until(setup, "memories of agent")
  expect(frame).toContain("x\\x1b[2Jy\\nz\\u{202e}w.md")
  expect(frame).toContain("too long\\x1b[31m red\\x07")
  expect(frame).toContain("ag\\x1b]0;title\\x07ent")
  expect(frame).toContain("user\\u{202e} scope")
  expect(frame).not.toContain("\u001b")
  expect(frame).not.toContain("\u202e")
})

test("opens the path the server returned for a file and for a folder", async () => {
  await using tmp = await project()
  const bin = path.join(tmp.dir, "bin")
  const real = path.join(tmp.dir, "real")
  await mkdir(bin)
  await mkdir(real)
  await writeFile(path.join(real, "AGENTS.md"), "")
  const ran = await plant(bin, "orbit-memory-editor")
  process.env.PATH = `${bin}${path.delimiter}${search}`
  process.env.VISUAL = "orbit-memory-editor.exe"
  delete process.env.EDITOR
  const answers = new Map<string, unknown>([
    ["file", { path: path.join(real, "AGENTS.md"), created: false, type: "file" }],
    ["memory", { path: path.join(real, "memory"), created: true, type: "folder" }],
    // A folder row the server answers with a file is never handed to the system opener.
    ["team", { path: path.join(real, "AGENTS.md"), created: false, type: "file" }],
  ])
  const recorded = server(tmp.dir, {
    listing: () => listing(tmp.dir),
    answer: (target) => json({ data: answers.get(target.type!) }),
  })
  const opened: string[] = []
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  const dialog = () => <DialogMemory open={async (folder) => void opened.push(folder)} />
  show(setup, dialog)
  await until(setup, "Browse saved memories")
  // The rows below the files: memory folder, then team.
  for (let step = 0; step < 4; step++) setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await wait(() => opened.length > 0)
  expect(opened).toEqual([path.join(real, "memory")])
  expect(setup.dialog.stack).toHaveLength(1)
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await wait(() => recorded.posted.length >= 2 && toasts.current?.currentToast != null)
  expect(recorded.posted.map((target) => target.type)).toEqual(["memory", "team"])
  expect(opened).toEqual([path.join(real, "memory")])
  expect(toasts.current?.currentToast?.variant).toBe("error")
  expect(setup.dialog.stack).toHaveLength(1)

  // The listed spelling is AGENTS.md at the project; the server answers another, real place. The editor hands the
  // terminal back to a renderer that a test cannot draw again, so this row comes last and reads the toast it left.
  show(setup, dialog)
  await until(setup, "Project instructions")
  setup.mockInput.pressEnter()
  await wait(() => setup.dialog.stack.length === 0)
  expect((await ran()).map((line) => line.replace(/^orbit-memory-editor\.exe /, ""))).toEqual([path.join(real, "AGENTS.md")])
  expect(toasts.current?.currentToast?.message).toContain(dot("real", "AGENTS.md"))
  expect(toasts.current?.currentToast?.message).toContain("$VISUAL")
  expect(recorded.posted.map((target) => target.type)).toEqual(["memory", "team", "file"])
})

test("a refused ensure shows the server's message and opens nothing", async () => {
  for (const [status, tag] of [
    [400, "InvalidRequestError"],
    [403, "UntrustedFolderError"],
  ] as const) {
    await using tmp = await project()
    const editor = editing()
    const opened: string[] = []
    const recorded = server(tmp.dir, {
      listing: () => listing(tmp.dir),
      answer: () =>
        json(
          { _tag: tag, message: `refused here \u001b[31m${status}`, field: "target", kind: "refused", directory: tmp.dir, persistent: true },
          { status },
        ),
    })
    await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
    show(setup, () => <DialogMemory edit={editor.edit} open={async (folder) => void opened.push(folder)} />)
    await until(setup, "Project instructions")
    // A folder row keeps the dialog open, so the toast is drawn beside it.
    for (let step = 0; step < 4; step++) setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    // The toast wraps the message where it likes, so the frame holds the start of the written-out escape and the toast
    // the whole of it.
    const frame = await until(setup, "refused here \\x1b[")
    expect(frame).not.toContain("\u001b")
    expect(toasts.current?.currentToast?.message).toContain(`refused here \\x1b[31m${status}`)
    // A file row closes the dialog with the same message.
    for (let step = 0; step < 4; step++) setup.mockInput.pressArrow("up")
    setup.mockInput.pressEnter()
    await wait(() => setup.dialog.stack.length === 0)
    expect(toasts.current?.currentToast).toMatchObject({ variant: "error" })
    expect(toasts.current?.currentToast?.message).toContain(`refused here \\x1b[31m${status}`)
    expect(recorded.posted).toHaveLength(2)
    expect(editor.edited).toEqual([])
    expect(opened).toEqual([])
  }
})

test("an editor that cannot start closes the dialog with an error naming the file", async () => {
  await using tmp = await project()
  const tried: string[] = []
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => (
    <DialogMemory
      edit={async (input) => {
        tried.push(input.file)
        throw new Error("No editor was found on PATH \u001b[31m")
      }}
      open={async () => {}}
    />
  ))
  await until(setup, "Project instructions")
  setup.mockInput.pressEnter()
  await wait(() => setup.dialog.stack.length === 0 && toasts.current?.currentToast != null)
  expect(tried).toEqual([path.join(tmp.dir, "AGENTS.md")])
  expect(setup.dialog.stack).toHaveLength(0)
  expect(toasts.current?.currentToast).toMatchObject({ variant: "error" })
  expect(toasts.current?.currentToast?.message).toBe(`Could not open ${dot("AGENTS.md")}: No editor was found on PATH \\x1b[31m`)
})

test("the toggle writes memory.enabled and redraws from the server's answer", async () => {
  await using tmp = await project()
  // The server reports memory as on whatever is written, as it does when an environment switch wins.
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir, { enabled: true }) })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Memory across sessions: on")
  setup.mockInput.pressArrow("up")
  setup.mockInput.pressEnter()
  await wait(() => recorded.patched.length > 0 && recorded.listed() >= 2)
  expect(recorded.patched).toEqual([{ memory: { enabled: false } }])
  const frame = await settle(setup)
  expect(frame).toContain("Memory across sessions: on")
  expect(recorded.posted).toEqual([])
  expect(setup.dialog.stack).toHaveLength(1)
})

test("on a server not on this machine, rows that open say unavailable and Enter does nothing", async () => {
  await using tmp = await project()
  const editor = editing()
  const opened: string[] = []
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://example.com:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory edit={editor.edit} open={async (folder) => void opened.push(folder)} />)
  const frame = flat(await until(setup, "Browse saved memories"))
  expect(frame).toContain("Unavailable")
  // The file rows say so too, in place of where the file is saved.
  expect(frame).not.toContain("In the repository:")
  setup.mockInput.pressEnter()
  for (let step = 0; step < 4; step++) setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await settle(setup)
  expect(recorded.posted).toEqual([])
  expect(editor.edited).toEqual([])
  expect(opened).toEqual([])
  expect(setup.dialog.stack).toHaveLength(1)
})

test("Esc closes with a cancelled toast, and the file chosen last is focused next time", async () => {
  await using tmp = await project()
  const editor = editing()
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  const dialog = () => <DialogMemory edit={editor.edit} open={async () => {}} />
  show(setup, dialog)
  await until(setup, "Project instructions")
  setup.mockInput.pressEscape()
  await wait(() => setup.dialog.stack.length === 0)
  expect(toasts.current?.currentToast).toMatchObject({ variant: "info" })
  expect(toasts.current?.currentToast?.message).toContain("cancelled")
  expect(recorded.posted).toEqual([])

  show(setup, dialog)
  await until(setup, "Project instructions")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await wait(() => editor.edited.length > 0)
  expect(editor.edited).toEqual([path.join(tmp.dir, "docs", "a.md")])
  await wait(() => setup.dialog.stack.length === 0)

  show(setup, dialog)
  await until(setup, "Project instructions")
  setup.mockInput.pressEnter()
  await wait(() => editor.edited.length > 1)
  expect(recorded.posted).toEqual([fileTarget(path.join(tmp.dir, "docs", "a.md")), fileTarget(path.join(tmp.dir, "docs", "a.md"))])
})

test("draws a warning whose file did not load as its own row, and Enter on it does nothing", async () => {
  await using tmp = await project()
  const editor = editing()
  const agents = path.join(tmp.dir, "AGENTS.md")
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [{ path: agents, kind: "project", chars: 1, role: "project", exists: true, target: fileTarget(agents) }],
        warnings: [
          {
            path: path.join(tmp.dir, "ORBIT.local.md"),
            type: "outside",
            message: "Left out: this file leads outside the project's folders.",
          },
        ],
        folders: [],
        enabled: false,
      }),
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory edit={editor.edit} open={async () => {}} />)
  const frame = flat(await until(setup, "Left out"))
  expect(frame).toContain(dot("ORBIT.local.md"))
  expect(frame).toContain("Memory across sessions: off")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await settle(setup)
  expect(recorded.posted).toEqual([])
  expect(editor.edited).toEqual([])
  expect(setup.dialog.stack).toHaveLength(1)
})

// Two imports of one file that both lead out give two warnings of the same type on the same file. Each is a row of its
// own, so focusing one highlights that one only.
test("two warnings of one type on one file are separate rows, and only the focused one is highlighted", async () => {
  await using tmp = await project()
  const agents = path.join(tmp.dir, "AGENTS.md")
  const outside = (target: string) => ({
    path: agents,
    type: "import-external",
    target,
    message: `Left out the import of ${target}.`,
  })
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [{ path: agents, kind: "project", chars: 1, role: "project", exists: true, target: fileTarget(agents) }],
        warnings: [outside("first.md"), outside("second.md")],
        folders: [],
      }),
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory edit={editing().edit} open={async () => {}} />)
  await until(setup, "second.md")
  const background = (text: string) =>
    setup
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes(text))!.bg
  // The project file is focused first; one step down is the first warning.
  setup.mockInput.pressArrow("down")
  await settle(setup)
  const resting = background("Memory across sessions")
  expect(background("first.md")).not.toEqual(resting)
  expect(background("second.md")).toEqual(resting)
  setup.mockInput.pressArrow("down")
  await settle(setup)
  expect(background("first.md")).toEqual(resting)
  expect(background("second.md")).not.toEqual(resting)
})

// A listing the server refuses or cannot answer is read as an error, never left in the resource: reading an errored
// resource throws again, and the root ErrorBoundary would replace the whole UI (class 7, 13). Each failure closes the
// dialog with its message written out through `plain`; a listing that answers is the control.
test("a listing that fails closes the dialog with the server's message and throws nothing", async () => {
  const failures: [string, () => Response][] = [
    [
      "not trusted",
      () => json({ _tag: "UntrustedFolderError", message: "not trusted \u001b[31m", directory: "x", persistent: true }, { status: 403 }),
    ],
    ["older server", () => new Response("Not Found", { status: 404 })],
    ["server error", () => json({ _tag: "UnknownError", message: "broke \u001b[2J" }, { status: 500 })],
    [
      "lost connection",
      () => {
        throw new TypeError("connection refused \u0007")
      },
    ],
  ]
  for (const [name, fail] of failures) {
    await using tmp = await project()
    const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
    await using setup = await renderLocal({
      directory: tmp.dir,
      url: "http://127.0.0.1:4096",
      fetch: (url, request) =>
        url.pathname === "/api/location/memory" && request.method === "GET" ? fail() : recorded.fetch(url, request),
    })
    forget()
    show(setup, () => <DialogMemory open={async () => {}} />)
    await wait(() => setup.dialog.stack.length === 0 && toasts.current?.currentToast != null)
    const frame = await settle(setup)
    expect({ name, stack: setup.dialog.stack.length, variant: toasts.current?.currentToast?.variant }).toEqual({
      name,
      stack: 0,
      variant: "error",
    })
    expect(toasts.current?.currentToast?.message).toStartWith("Could not list memory: ")
    expect(frame).not.toContain("\u001b")
    expect(frame).not.toContain("\u0007")
    expect(recorded.posted).toEqual([])
    if (name === "not trusted") expect(toasts.current?.currentToast?.message).toContain("not trusted \\x1b[31m")
    // An answer the API does not declare reaches the client as its status alone.
    if (name === "server error") expect(toasts.current?.currentToast?.message).toContain("500")
    if (name === "lost connection") expect(toasts.current?.currentToast?.message).toContain("connection refused \\x07")
  }

  // The control: the same dialog over a listing that answers stays open and draws it.
  await using tmp = await project()
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Project instructions")
  expect(setup.dialog.stack).toHaveLength(1)
})

test("a listing that fails after the toggle closes the dialog with its message", async () => {
  await using tmp = await project()
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({
    directory: tmp.dir,
    url: "http://127.0.0.1:4096",
    // The first listing answers; the one the toggle asks for afterwards fails.
    fetch: (url, request) =>
      url.pathname === "/api/location/memory" && request.method === "GET" && recorded.listed() >= 1
        ? json({ _tag: "UnknownError", message: "gone \u001b[2J" }, { status: 500 })
        : recorded.fetch(url, request),
  })
  forget()
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Memory across sessions: on")
  setup.mockInput.pressArrow("up")
  setup.mockInput.pressEnter()
  await wait(() => setup.dialog.stack.length === 0)
  await settle(setup)
  expect(recorded.patched).toEqual([{ memory: { enabled: false } }])
  expect(setup.dialog.stack).toHaveLength(0)
  expect(toasts.current?.currentToast).toMatchObject({ variant: "error" })
  expect(toasts.current?.currentToast?.message).toStartWith("Could not list memory: ")
  expect(toasts.current?.currentToast?.message).toContain("500")
})

test("a toggle whose write is refused shows the server's message through plain and keeps the dialog", async () => {
  await using tmp = await project()
  const recorded = server(tmp.dir, { listing: () => listing(tmp.dir) })
  await using setup = await renderLocal({
    directory: tmp.dir,
    url: "http://127.0.0.1:4096",
    fetch: (url, request) =>
      url.pathname === "/api/experimental/config" && request.method === "PATCH"
        ? json({ _tag: "InvalidRequestError", message: "cannot write \u001b[31m", field: "memory", kind: "refused" }, { status: 400 })
        : recorded.fetch(url, request),
  })
  forget()
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Memory across sessions: on")
  setup.mockInput.pressArrow("up")
  setup.mockInput.pressEnter()
  await wait(() => recorded.listed() >= 2 && toasts.current?.currentToast != null)
  const frame = await settle(setup)
  expect(toasts.current?.currentToast?.variant).toBe("error")
  expect(toasts.current?.currentToast?.message).toContain("cannot write \\x1b[31m")
  expect(frame).not.toContain("\u001b")
  expect(setup.dialog.stack).toHaveLength(1)
})

// As the reference does, the chosen place is kept rather than the row: a project file made from the Project memory row
// comes back as a loaded file with a file target, and that file is focused the next time.
test("a user or project file made from its row is focused the next time, now listed as a loaded file", async () => {
  await using tmp = await project()
  const editor = editing()
  const agents = path.join(tmp.dir, "AGENTS.md")
  const other = path.join(tmp.dir, "x.md")
  // The missing file is listed at its default spelling, through a link; the server answers, and then lists, its real place.
  const spelled = path.join(tmp.dir, "link", "AGENTS.md")
  const state = { made: false }
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [
          { path: other, kind: "project", chars: 1, exists: true, target: fileTarget(other) },
          state.made
            ? { path: agents, kind: "project", chars: 0, role: "project", exists: true, target: fileTarget(agents) }
            : { path: spelled, kind: "project", chars: 0, role: "project", exists: false, target: { type: "scope", scope: "project" } },
        ],
        folders: [],
      }),
    answer: (target) => {
      state.made = true
      return json({ data: { path: target.type === "scope" ? agents : target.path, created: target.type === "scope", type: "file" } })
    },
  })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: recorded.fetch })
  const dialog = () => <DialogMemory edit={editor.edit} open={async () => {}} />
  show(setup, dialog)
  await until(setup, "Project instructions")
  // No earlier choice names a file here, so the first file is focused and one step down is Project memory.
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await wait(() => editor.edited.length > 0 && setup.dialog.stack.length === 0)
  expect(recorded.posted).toEqual([{ type: "scope", scope: "project" }])

  show(setup, dialog)
  await until(setup, "Project instructions")
  setup.mockInput.pressEnter()
  await wait(() => editor.edited.length > 1)
  expect(recorded.posted).toEqual([{ type: "scope", scope: "project" }, fileTarget(agents)])
  expect(editor.edited).toEqual([agents, agents])
})

// sweep-m6-a-instructions I6 (FU-M4-118, classes 3 and 9, rows 6 to 8): a warning that an import waits for a folder to be
// trusted is lifted from `/memory`. Choosing it asks the server which folder it would trust for the warning's folder
// (`GET /api/location/trust`); the question names the folder the server answered, written out through `plain`, and yes
// posts that same folder (`POST /api/location/trust`), never the warning's own. Choosing any other row asks nothing about
// trust (row 8, the control). Mutations: `if (row.type === "warning") return` back fails rows 6 and 7; posting the
// warning's folder instead of the server's fails row 7.
function trusting(recorded: ReturnType<typeof server>, answer: (directory: string) => string) {
  const asked: string[] = []
  const posted: { directory: string | null; body: unknown }[] = []
  const fetch = async (url: URL, request: Request) => {
    if (url.pathname === "/api/location/trust" && request.method === "GET") {
      const directory = url.searchParams.get("location[directory]") ?? ""
      asked.push(directory)
      return json({ directory: answer(directory), trusted: false, persistent: true, withheld: [] })
    }
    if (url.pathname === "/api/location/trust" && request.method === "POST") {
      const body = await request.clone().json()
      posted.push({ directory: url.searchParams.get("location[directory]"), body })
      return json({ directory: url.searchParams.get("location[directory]") ?? "", trusted: true, persistent: true, withheld: [] })
    }
    return recorded.fetch(url, request)
  }
  return { asked, posted, fetch }
}

async function frameWith(setup: Awaited<ReturnType<typeof renderLocal>>, text: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await Bun.sleep(30)
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    if (flat(frame).includes(text)) return frame
  }
  return setup.captureCharFrame()
}

function heldImport(dir: string, directory: string) {
  const agents = path.join(dir, "AGENTS.md")
  return listing(dir, {
    files: [{ path: agents, kind: "project", chars: 1, role: "project", exists: true, target: fileTarget(agents) }],
    warnings: [
      {
        path: agents,
        type: "import-untrusted",
        target: path.join(directory, "style.md"),
        directory,
        message: "Left out an import that waits for its folder.",
      },
    ],
    folders: [],
  })
}

test("a held import's warning asks to trust the folder the server names, written out, and yes trusts that folder", async () => {
  await using tmp = await project()
  const hostile = path.join(path.parse(tmp.dir).root, "t\u001b]0;x\u0007")
  const recorded = server(tmp.dir, { listing: () => heldImport(tmp.dir, hostile) })
  const trust = trusting(recorded, (directory) => directory)
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Left out an import")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  const frame = await frameWith(setup, "t\\x1b]0;x\\x07")
  expect(trust.asked).toEqual([hostile])
  expect(flat(frame)).toContain("t\\x1b]0;x\\x07")
  expect(frame).not.toContain("\u001b")
  expect(frame).not.toContain("\u0007")
  setup.mockInput.pressEnter()
  await wait(() => trust.posted.length > 0)
  expect(trust.posted).toEqual([{ directory: hostile, body: { trust: true } }])
  expect(recorded.posted).toEqual([])
})

test("a held import's warning names and trusts the server's folder when it is not the warning's own", async () => {
  await using tmp = await project()
  const root = path.join(path.parse(tmp.dir).root, "granted-root")
  const asked = path.join(root, "asked-sub")
  const recorded = server(tmp.dir, { listing: () => heldImport(tmp.dir, asked) })
  const trust = trusting(recorded, () => root)
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Left out an import")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  const frame = flat(await frameWith(setup, "granted-root"))
  expect(trust.asked).toEqual([asked])
  expect(frame).toContain("granted-root")
  expect(frame).not.toContain("asked-sub")
  setup.mockInput.pressEnter()
  await wait(() => trust.posted.length > 0)
  expect(trust.posted).toEqual([{ directory: root, body: { trust: true } }])
})

test("choosing a file row beside a held import's warning asks nothing about trust", async () => {
  await using tmp = await project()
  const editor = editing()
  const recorded = server(tmp.dir, { listing: () => heldImport(tmp.dir, path.join(path.parse(tmp.dir).root, "team")) })
  const trust = trusting(recorded, (directory) => directory)
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
  show(setup, () => <DialogMemory edit={editor.edit} open={async () => {}} />)
  await until(setup, "Left out an import")
  setup.mockInput.pressEnter()
  await wait(() => editor.edited.length > 0)
  expect(editor.edited).toEqual([path.join(tmp.dir, "AGENTS.md")])
  expect(recorded.posted).toEqual([fileTarget(path.join(tmp.dir, "AGENTS.md"))])
  expect(trust.asked).toEqual([])
  expect(trust.posted).toEqual([])
})

// Supporting rows for the grant from a held import's warning (FU-M4-118, classes 7, 9 and 13): a refusal of the question
// or of the grant reaches the person as the server's message, written out, and a grant says whether it lasts. A warning
// that names no folder to trust, such as an import a grant could not open, asks nothing. Mutations: dropping either
// refusal's toast, the line that names a grant that lasts only until a restart, or the check for a missing folder.
function answering(recorded: ReturnType<typeof server>, input: { get?: () => Response; post?: () => Response }) {
  const asked: string[] = []
  const posted: (string | null)[] = []
  const fetch = async (url: URL, request: Request) => {
    if (url.pathname === "/api/location/trust" && request.method === "GET") {
      const directory = url.searchParams.get("location[directory]") ?? ""
      asked.push(directory)
      return input.get?.() ?? json({ directory, trusted: false, persistent: true, withheld: [] })
    }
    if (url.pathname === "/api/location/trust" && request.method === "POST") {
      const directory = url.searchParams.get("location[directory]")
      posted.push(directory)
      return input.post?.() ?? json({ directory: directory ?? "", trusted: true, persistent: true, withheld: [] })
    }
    return recorded.fetch(url, request)
  }
  return { asked, posted, fetch }
}

const refusal = (message: string) =>
  json({ _tag: "InvalidRequestError", message, field: "location", kind: "refused" }, { status: 400 })

test("a held import's warning shows the server's refusal of the question, and grants nothing", async () => {
  await using tmp = await project()
  const team = path.join(path.parse(tmp.dir).root, "team")
  const recorded = server(tmp.dir, { listing: () => heldImport(tmp.dir, team) })
  const trust = answering(recorded, { get: () => refusal("no folder here \u001b[31m") })
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
  forget()
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Left out an import")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  await wait(() => toasts.current?.currentToast != null)
  expect(trust.asked).toEqual([team])
  expect(toasts.current?.currentToast).toMatchObject({ variant: "error" })
  expect(toasts.current?.currentToast?.message).toContain("no folder here \\x1b[31m")
  expect(trust.posted).toEqual([])
})

// The folder is the server's, and a hostile name in it is written out in every toast.
test("a grant from a held import's warning says whether it lasts, and shows the server's refusal of it", async () => {
  const written = (folder: string) => folder.replaceAll("\u001b", "\\x1b")
  const rows = [
    { name: "for good", post: undefined, variant: "success", message: (folder: string) => `Trusted ${written(folder)}` },
    {
      name: "until a restart",
      post: (folder: string) => () => json({ directory: folder, trusted: true, persistent: false, withheld: [] }),
      variant: "success",
      message: (folder: string) => `Trusted ${written(folder)} until Orbit restarts`,
    },
    {
      name: "refused",
      post: () => () => refusal("not now \u001b[31m"),
      variant: "error",
      message: (folder: string) => `Could not trust ${written(folder)}: not now \\x1b[31m`,
    },
  ]
  for (const row of rows) {
    await using tmp = await project()
    const team = path.join(path.parse(tmp.dir).root, "team\u001b[31m")
    const recorded = server(tmp.dir, { listing: () => heldImport(tmp.dir, team) })
    const trust = answering(recorded, { post: row.post?.(team) })
    await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
    forget()
    show(setup, () => <DialogMemory open={async () => {}} />)
    await until(setup, "Left out an import")
    setup.mockInput.pressArrow("down")
    setup.mockInput.pressEnter()
    await frameWith(setup, "Trust it")
    setup.mockInput.pressEnter()
    await wait(() => toasts.current?.currentToast != null)
    expect({ name: row.name, posted: trust.posted, toast: toasts.current?.currentToast }).toMatchObject({
      name: row.name,
      posted: [team],
      toast: { variant: row.variant, message: row.message(team) },
    })
  }
})

test("a warning that names no folder to trust asks nothing about trust", async () => {
  await using tmp = await project()
  const agents = path.join(tmp.dir, "AGENTS.md")
  const recorded = server(tmp.dir, {
    listing: () =>
      listing(tmp.dir, {
        files: [{ path: agents, kind: "project", chars: 1, role: "project", exists: true, target: fileTarget(agents) }],
        warnings: [{ path: agents, type: "import-external", target: path.join(path.parse(tmp.dir).root, "x.md"), message: "Left out an import." }],
        folders: [],
      }),
  })
  const trust = answering(recorded, {})
  await using setup = await renderLocal({ directory: tmp.dir, url: "http://127.0.0.1:4096", fetch: trust.fetch })
  show(setup, () => <DialogMemory open={async () => {}} />)
  await until(setup, "Left out an import")
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  const frame = flat(await settle(setup))
  expect(frame).toContain("Left out an import")
  expect(trust.asked).toEqual([])
  expect(trust.posted).toEqual([])
  expect(recorded.posted).toEqual([])
})
