import { describe, expect, test } from "bun:test"
import { createTestRendererTimed } from "../fixture/render"
import type { CliRenderer } from "@opentui/core"
import { createRuntimeLifecycle } from "../../src/mini/runtime.lifecycle"
import type { MiniHost } from "../../src/mini/types"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"
import { Orbit } from "@orbit/client/promise"
import { runInteractiveDeferredMode } from "../../src/mini/runtime"
import { stubCatalogLists } from "./fixture/catalog"
import { createFetch } from "../fixture/tui-client"
import { modeServer } from "../fixture/permission-mode"

const noop = () => () => {}

function host(platform: NodeJS.Platform): MiniHost {
  return {
    version: "test",
    terminal: { stdin: process.stdin },
    platform,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    files: { readText: async () => "" },
    editor: { open: async () => undefined },
    paths: { home: "/home" },
    signals: { sigint: { subscribe: noop }, sigusr2: { subscribe: noop } },
    startup: { showTiming: false, now: () => 0 },
    diagnostics: {},
    preferences: { resolveVariant: async () => undefined, saveVariant: async () => {} },
  }
}

async function start(
  platform: NodeJS.Platform,
  sessionTitle?: string,
  attention?: NonNullable<Parameters<typeof createTuiResolvedConfig>[0]>["attention"],
) {
  const app = await createTestRendererTimed({
    width: 100,
    height: 24,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
  })
  const titles: string[] = []
  const setTitle = app.renderer.setTerminalTitle.bind(app.renderer)
  app.renderer.setTerminalTitle = (title) => {
    titles.push(title)
    setTitle(title)
  }
  const lifecycle = await createRuntimeLifecycle({
    host: host(platform),
    createRenderer: async () => app.renderer as CliRenderer,
    getDirectory: () => "/project",
    findFiles: async () => [],
    agents: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
    references: [],
    sessionID: "ses_1",
    sessionTitle,
    first: true,
    history: [],
    agent: "build",
    model: undefined,
    variant: undefined,
    tuiConfig: createTuiResolvedConfig({ attention }),
    onPermissionReply: () => {},
    onFormReply: () => {},
    onFormCancel: () => {},
  })
  const notified: Array<{ message: string; title?: string }> = []
  app.renderer.triggerNotification = (message, title) => {
    notified.push({ message, title })
    return true
  }
  return { app, lifecycle, titles, notified }
}

const asked = (id: string, sessionID = "ses_1") => ({ type: "permission.asked", data: { id, sessionID } })

// The Mini footer reports what it is doing; the lifecycle turns that into the window title (Linux only).
test("the Mini window title follows the footer on Linux, with the title cleaned", async () => {
  const { app, lifecycle, titles } = await start("linux", "Fix bug")
  try {
    expect(titles.at(-1)).toBe("Orbit · Fix bug")
    lifecycle.footer.event({ type: "stream.patch", patch: { phase: "running" } })
    expect(titles.at(-1)).toBe("Orbit · Fix bug · working")
    lifecycle.footer.event({
      type: "stream.view",
      view: {
        type: "form",
        request: {
          id: "form_1",
          sessionID: "ses_1",
          title: "Question",
          fields: [{ key: "authorization", type: "external", url: "https://example.com" }],
        },
      },
    })
    expect(titles.at(-1)).toBe("Orbit · Fix bug · needs input")
    lifecycle.footer.event({ type: "stream.view", view: { type: "prompt" } })
    lifecycle.footer.event({ type: "stream.patch", patch: { phase: "idle" } })
    expect(titles.at(-1)).toBe("Orbit · Fix bug")
    // A hostile title never reaches the terminal with its control bytes.
    lifecycle.setTitle("evil\x07\x1b]0;pwned\x07title")
    expect(titles.at(-1)).not.toMatch(/[\x00-\x1f\x7f]/)
    expect(titles.at(-1)).toContain("evil")
  } finally {
    lifecycle.footer.destroy()
    app.renderer.destroy()
  }
})

test("the hostile session title given at start is cleaned too", async () => {
  const { app, lifecycle, titles } = await start("linux", "a\x07b\x1b]0;x\x07")
  try {
    expect(titles.length).toBeGreaterThan(0)
    for (const title of titles) expect(title).not.toMatch(/[\x00-\x1f\x7f]/)
  } finally {
    lifecycle.footer.destroy()
    app.renderer.destroy()
  }
})

test.each(["win32", "darwin"] as const)("the Mini window title is left alone on %s", async (platform) => {
  const { app, lifecycle, titles } = await start(platform, "Fix bug")
  try {
    lifecycle.footer.event({ type: "stream.patch", patch: { phase: "running" } })
    lifecycle.setTitle("Other")
    expect(titles).toEqual([])
  } finally {
    lifecycle.footer.destroy()
    app.renderer.destroy()
  }
})

describe("attention in Mini", () => {
  test("notifies once for an ask while blurred, and not while focused or when switched off", async () => {
    const blurred = await start("linux", undefined, { notifications: true })
    try {
      blurred.app.renderer.emit("blur")
      blurred.lifecycle.observe?.(asked("perm_1"))
      blurred.lifecycle.observe?.(asked("perm_1"))
      await Bun.sleep(20)
      expect(blurred.notified).toEqual([{ message: "Permission needs input", title: "Orbit" }])
      // A subagent's ask notifies like the root's.
      blurred.lifecycle.observe?.(asked("perm_2", "ses_child"))
      await Bun.sleep(20)
      expect(blurred.notified).toHaveLength(2)
    } finally {
      blurred.lifecycle.footer.destroy()
      blurred.app.renderer.destroy()
    }

    const focused = await start("linux", undefined, { notifications: true })
    try {
      focused.app.renderer.emit("focus")
      focused.lifecycle.observe?.(asked("perm_1"))
      await Bun.sleep(20)
      expect(focused.notified).toEqual([])
    } finally {
      focused.lifecycle.footer.destroy()
      focused.app.renderer.destroy()
    }

    const off = await start("linux", undefined, { notifications: false })
    try {
      off.app.renderer.emit("blur")
      off.lifecycle.observe?.(asked("perm_1"))
      await Bun.sleep(20)
      expect(off.notified).toEqual([])
    } finally {
      off.lifecycle.footer.destroy()
      off.app.renderer.destroy()
    }
  })

  test("titles the notification with the session title the footer last received", async () => {
    const harness = await start("linux", "First", { notifications: true })
    try {
      harness.app.renderer.emit("blur")
      harness.lifecycle.setTitle("Fix the build")
      harness.lifecycle.observe?.(asked("perm_1"))
      await Bun.sleep(20)
      expect(harness.notified).toEqual([{ message: "Permission needs input", title: "Fix the build" }])
    } finally {
      harness.lifecycle.footer.destroy()
      harness.app.renderer.destroy()
    }
  })

  test("cleans a hostile session title before it reaches a notification", async () => {
    const harness = await start("linux", "First", { notifications: true })
    try {
      harness.app.renderer.emit("blur")
      harness.lifecycle.setTitle("Fix‮evil\x1b]0;x\x07 build")
      harness.lifecycle.observe?.(asked("perm_1"))
      await Bun.sleep(20)
      expect(harness.notified.length).toBe(1)
      expect(harness.notified[0].title).toContain("build")
      expect(harness.notified[0].title ?? "").not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/)
    } finally {
      harness.lifecycle.footer.destroy()
      harness.app.renderer.destroy()
    }
  })

  // The footer's open view is what holds the reminder back: wiring `pending` to a constant false sends it anyway.
  test.each(["before the session ends", "after the reminder is scheduled"] as const)(
    "an open form view held %s keeps the idle reminder from being sent",
    async (when) => {
      const harness = await start("linux", undefined, { notifications: true, idle_reminder: 0.1 })
      try {
        harness.app.renderer.emit("blur")
        const form = () =>
          harness.lifecycle.footer.event({
            type: "stream.view",
            view: {
              type: "form",
              request: { id: "form_1", sessionID: "ses_1", title: "Question", fields: [{ key: "a", type: "text" }] },
            } as never,
          })
        if (when === "before the session ends") form()
        harness.lifecycle.observe?.({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
        if (when === "after the reminder is scheduled") form()
        await Bun.sleep(400)
        expect(harness.notified.map((item) => item.message)).toEqual(["Session done"])

        // Control: with the view closed the same ending sends the reminder.
        harness.lifecycle.footer.event({ type: "stream.view", view: { type: "prompt" } })
        harness.lifecycle.observe?.({ type: "session.execution.started", data: { sessionID: "ses_1" } })
        harness.lifecycle.observe?.({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
        await Bun.sleep(400)
        expect(harness.notified.map((item) => item.message)).toEqual([
          "Session done",
          "Session done",
          "The session has stopped and the next step is yours",
        ])
      } finally {
        harness.lifecycle.footer.destroy()
        harness.app.renderer.destroy()
      }
    },
  )

  test("the idle reminder fires once after the configured seconds and a keypress cancels it", async () => {
    const harness = await start("linux", undefined, { notifications: true, idle_reminder: 0.05 })
    try {
      harness.app.renderer.emit("blur")
      const done = { type: "session.execution.succeeded", data: { sessionID: "ses_1" } }
      harness.lifecycle.observe?.(done)
      await Bun.sleep(300)
      expect(harness.notified.map((item) => item.message)).toEqual(["Session done", "The session has stopped and the next step is yours"])

      harness.lifecycle.observe?.({ type: "session.execution.started", data: { sessionID: "ses_1" } })
      harness.lifecycle.observe?.(done)
      harness.app.renderer.keyInput.emit("keypress", { name: "a" } as never)
      await Bun.sleep(300)
      expect(harness.notified.map((item) => item.message)).toEqual([
        "Session done",
        "The session has stopped and the next step is yours",
        "Session done",
      ])
    } finally {
      harness.lifecycle.footer.destroy()
      harness.app.renderer.destroy()
    }
  })
})

// clients-ux-27: Mini is an interactive client too, so it asks for the away summary as the full TUI does: when focus
// has been gone for session.recap.after_minutes, not before the session's turn is over, and never once the person is
// back. The server decides whether a recap is due, so Mini sends only the request.
describe("away summary in Mini", () => {
  async function recapHarness(afterMinutes = 0.001, answer?: () => Promise<void>, blurWhileStarting = false) {
    // Mini reads the folder for its splash after the renderer exists and before the recap trigger does, so a blur sent
    // with that first read comes while Mini is still starting.
    let blurred = !blurWhileStarting
    const app = await createTestRendererTimed({
      width: 100,
      height: 24,
      screenMode: "split-footer",
      footerHeight: 4,
      externalOutputMode: "capture-stdout",
    })
    const asked: AbortSignal[] = []
    const lifecycle = await createRuntimeLifecycle({
      host: host("linux"),
      createRenderer: async () => app.renderer as CliRenderer,
      getDirectory: () => {
        if (!blurred) app.renderer.emit("blur")
        blurred = true
        return "/project"
      },
      findFiles: async () => [],
      agents: [{ id: "build", name: "Build", mode: "primary", hidden: false }],
      references: [],
      sessionID: "ses_1",
      first: true,
      history: [],
      agent: "build",
      model: undefined,
      variant: undefined,
      tuiConfig: createTuiResolvedConfig({ session: { recap: { after_minutes: afterMinutes } } }),
      onPermissionReply: () => {},
      onFormReply: () => {},
      onFormCancel: () => {},
      recap: (signal: AbortSignal) => {
        asked.push(signal)
        return answer ? answer() : new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()))
      },
    })
    return {
      app,
      lifecycle,
      asked,
      [Symbol.dispose]() {
        lifecycle.footer.destroy()
        app.renderer.destroy()
      },
    }
  }

  test("asks once after the delay and drops the request when the person comes back", async () => {
    using harness = await recapHarness()
    harness.app.renderer.emit("blur")
    const deadline = Date.now() + 3000
    while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(harness.asked).toHaveLength(1)
    harness.app.renderer.emit("focus")
    expect(harness.asked[0]?.aborted).toBe(true)
  })

  test("closing Mini drops a request in flight", async () => {
    const harness = await recapHarness()
    harness.app.renderer.emit("blur")
    const deadline = Date.now() + 3000
    while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(harness.asked).toHaveLength(1)
    await harness.lifecycle.close({ showExit: false })
    expect(harness.asked[0]?.aborted).toBe(true)
  })

  test("a subagent's turn neither holds the request nor ends Mini's own turn", async () => {
    {
      using harness = await recapHarness()
      harness.lifecycle.observe?.({ type: "session.execution.started", data: { sessionID: "ses_1" } })
      harness.app.renderer.emit("blur")
      await Bun.sleep(400)
      harness.lifecycle.observe?.({ type: "session.execution.succeeded", data: { sessionID: "ses_child" } })
      await Bun.sleep(100)
      expect(harness.asked).toHaveLength(0)
    }
    {
      using harness = await recapHarness()
      harness.lifecycle.observe?.({ type: "session.execution.started", data: { sessionID: "ses_child" } })
      harness.app.renderer.emit("blur")
      const deadline = Date.now() + 3000
      while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(harness.asked).toHaveLength(1)
    }
  })

  test("waits for the turn's end, asks nothing while focus is unknown, and 0 turns it off", async () => {
    // A turn that fails or is interrupted while the person is away ends it as surely as one that succeeds.
    const ends = [
      { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
      { type: "session.execution.failed", data: { sessionID: "ses_1", error: { message: "The provider is unavailable" } } },
      { type: "session.execution.interrupted", data: { sessionID: "ses_1" } },
    ] as const
    for (const end of ends) {
      using harness = await recapHarness()
      harness.lifecycle.observe?.({ type: "session.execution.started", data: { sessionID: "ses_1" } })
      harness.app.renderer.emit("blur")
      await Bun.sleep(400)
      expect(harness.asked).toHaveLength(0)
      harness.lifecycle.observe?.(end)
      const deadline = Date.now() + 3000
      while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect({ end: end.type, asked: harness.asked.length }).toEqual({ end: end.type, asked: 1 })
    }
    {
      using harness = await recapHarness()
      await Bun.sleep(400)
      expect(harness.asked).toHaveLength(0)
    }
    {
      using harness = await recapHarness(0)
      harness.app.renderer.emit("blur")
      await Bun.sleep(400)
      expect(harness.asked).toHaveLength(0)
    }
  })

  // A session another client is running when Mini attaches sends no execution.started for Mini to see, so the status
  // read when the session loads holds the request until the turn ends.
  test("attaching to a session mid-turn holds the request until the turn ends", async () => {
    {
      using harness = await recapHarness()
      harness.lifecycle.setRunning?.(true)
      harness.app.renderer.emit("blur")
      await Bun.sleep(400)
      expect(harness.asked).toHaveLength(0)
      harness.lifecycle.observe?.({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })
      const deadline = Date.now() + 3000
      while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(harness.asked).toHaveLength(1)
    }
    {
      // A reload that finds the turn over (it ended while Mini was disconnected) sends the held request.
      using harness = await recapHarness()
      harness.lifecycle.setRunning?.(true)
      harness.app.renderer.emit("blur")
      await Bun.sleep(400)
      expect(harness.asked).toHaveLength(0)
      harness.lifecycle.setRunning?.(false)
      const deadline = Date.now() + 3000
      while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
      expect(harness.asked).toHaveLength(1)
    }
  })

  // A terminal reports a blur once, when focus changes, so one that comes while Mini starts is read when the trigger is
  // created, as the reference does when it mounts.
  test("a terminal blurred while Mini starts asks after the delay", async () => {
    using harness = await recapHarness(0.001, undefined, true)
    const deadline = Date.now() + 3000
    while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(harness.asked).toHaveLength(1)
  })

  // Class 13: a refused recap (an untrusted folder, a server that is gone) is silent, as the reference's failures are.
  test("a refused recap shows nothing and leaves Mini running", async () => {
    using harness = await recapHarness(0.001, () => Promise.reject(new Error("UntrustedFolderError")))
    harness.app.renderer.emit("blur")
    const deadline = Date.now() + 3000
    while (harness.asked.length === 0 && Date.now() < deadline) await Bun.sleep(10)
    expect(harness.asked).toHaveLength(1)
    await Bun.sleep(100)
    expect(harness.app.renderer.isDestroyed).toBe(false)
  })
})

// clients-ux-20 T12 (§5.0 row 14, §2.9): Mini's `permission.mode.cycle` (Shift+Tab in the `mini` context) runs the same
// ring as the terminal UI against the server's two mode routes, and its status line shows the mode after the agent when
// it is not default (`footerStatus` after `agent X` too, and `footer.width.ts` never drops it). The real Mini runtime, its real lifecycle drawn into a test renderer, and a server that implements
// the routes; what is asserted is the drawn status line and the requests. Mutation: draw the label without sending the
// selection; leave the binding out of the `mini` context.
test("Mini's Shift+Tab cycles and its status shows the mode", () => cycleMode(false))
test("Mini keeps a Shift+Tab press before its session resolves", () => cycleMode(true))

async function cycleMode(early: boolean) {
  const target = Promise.withResolvers<void>()
  if (!early) target.resolve()
  const app = await createTestRendererTimed({
    width: 120,
    height: 24,
    screenMode: "split-footer",
    footerHeight: 4,
    externalOutputMode: "capture-stdout",
  })
  const server = modeServer()
  const sdk = Orbit.make({ baseUrl: "http://orbit.test", fetch: createFetch(server.handle).fetch })
  stubCatalogLists(sdk)
  let lifecycle: Awaited<ReturnType<typeof createRuntimeLifecycle>> | undefined
  const task = runInteractiveDeferredMode(
    {
      host: host("linux"),
      sdk,
      directory: "/project",
      target: async () => {
        await target.promise
        return {
          sessionID: "ses_root",
          location: { directory: "/project", project: { id: "proj", directory: "/project", canonical: "/project" } },
          agent: "build",
          model: undefined,
          variant: undefined,
          resume: false,
        }
      },
      agent: "build",
      model: undefined,
      variant: undefined,
      files: [],
      thinking: false,
      tuiConfig: createTuiResolvedConfig(),
    },
    {
      createRuntimeLifecycle: async (input) => {
        lifecycle = await createRuntimeLifecycle({ ...input, createRenderer: async () => app.renderer as CliRenderer })
        return lifecycle
      },
      streamTransport: Promise.resolve({
        createSessionTransport: async () => ({
          runPromptTurn: async () => {},
          admitPromptTurn: async () => {},
          waitForIdle: async () => {},
          interruptActiveTurn: async () => {},
          selectSubagent: () => {},
          settleForm: () => {},
          replayOnResize: async () => false,
          close: async () => {},
        }),
        formatUnknownError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
      }),
    },
  )
  const until = async (found: (frame: string) => boolean, what: string) => {
    const started = Date.now()
    while (true) {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      if (found(frame)) return frame
      if (Date.now() - started > 10_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
      await Bun.sleep(10)
    }
  }
  try {
    // The status line names the agent first ("Build · Default model · …"); the mode comes after it.
    const statusLine = (frame: string) => frame.split("\n").find((line) => line.startsWith("Build ·")) ?? ""
    const before = await until((frame) => statusLine(frame) !== "", "the status line")
    expect(before).not.toContain("accept edits on")
    app.mockInput.pressTab({ shift: true })
    if (early) {
      await app.renderOnce()
      expect(server.requests).toEqual([])
      target.resolve()
    }
    const status = statusLine(
      await until((frame) => statusLine(frame).includes("accept edits on"), "accept edits in the status line"),
    )
    expect(status.indexOf("accept edits on")).toBeGreaterThan(status.indexOf("Build"))
    expect(server.sets()).toEqual([{ mode: "accept-edits" }])
  } finally {
    target.resolve()
    lifecycle?.footer.close()
    app.renderer.destroy()
    await Promise.race([task.catch(() => undefined), Bun.sleep(2_000)])
  }
}

// sweep-m6-a-tui-frames, round 4 (class 9): Mini guards its renderer as it starts (`guardRendererText`), so a sink that
// draws a provider's model or variant name as it is still writes its control characters out. The turn summary and the
// 'Show status' notice draw the name with no escape of their own. Each row draws a hostile name and, as its control, a
// plain one; dropping the guard from `createRuntimeLifecycle` puts the raw characters on the frame.
const framedName = "M\u001b]0;pwn\u0007x\u202ey\u009bz\u200bw\u2028v"
const framedNameWritten = "M\\x1b]0;pwn\\x07x\\u{202e}y\\x9bz\\u{200b}w\\u{2028}v"

function catalog(harness: Awaited<ReturnType<typeof start>>, name: string) {
  harness.lifecycle.footer.event({
    type: "models",
    providers: [{ id: "acme", name: "Acme", models: { m1: { name, cost: { input: 1 }, status: "active" } } }],
  })
  harness.lifecycle.footer.event({ type: "model", model: name, selection: { providerID: "acme", modelID: "m1" } })
}

function scrollback(renderer: CliRenderer) {
  // oxlint-disable-next-line no-restricted-globals -- OpenTUI does not expose its external-output queue publicly.
  const queue = Reflect.get(renderer, "externalOutputQueue") as {
    claim(): { snapshot: { getRealCharBytes(lines: boolean): Uint8Array; destroy(): void } }[]
  }
  return queue.claim().map((commit) => {
    const text = new TextDecoder().decode(commit.snapshot.getRealCharBytes(true))
    commit.snapshot.destroy()
    return text
  })
}

describe("Mini's renderer guard writes out model text that its sinks draw as they get it", () => {
  test.each([
    ["hostile", framedName, framedNameWritten],
    ["plain", "Plainmodel", "Plainmodel"],
  ])("the turn summary of a %s model name", async (_kind, name, shown) => {
    const harness = await start("linux")
    try {
      catalog(harness, name)
      harness.lifecycle.footer.event({ type: "turn.duration", duration: "2.2s" })
      // The summary is queued behind the footer's other scrollback writes, so the queue is read until it arrives.
      const written: string[] = []
      const deadline = Date.now() + 10_000
      while (!written.some((text) => text.includes("Build ·")) && Date.now() < deadline) {
        await harness.app.renderOnce()
        written.push(...scrollback(harness.app.renderer))
        await Bun.sleep(10)
      }
      const rows = written.join("\n").split("\n")
      expect(rows.join("")).not.toMatch(/\p{C}/u)
      expect(rows.map((row) => row.trimEnd())).toContain(`Build · ${shown} · 2.2s`)
    } finally {
      harness.lifecycle.footer.destroy()
      harness.app.renderer.destroy()
    }
  })

  test.each([
    ["hostile", framedName, "hi\u001b[31m\u202egh", framedNameWritten, "hi\\x1b[31m\\u{202e}gh"],
    ["plain", "Plainmodel", "high", "Plainmodel", "high"],
  ])("the 'Show status' notice of a %s model and variant", async (_kind, name, variant, shownName, shownVariant) => {
    const harness = await start("linux")
    try {
      catalog(harness, name)
      harness.lifecycle.footer.event({ type: "variants", variants: [variant], current: variant })
      await harness.app.waitForFrame((frame) => frame.includes("ctrl+p"))
      harness.app.mockInput.pressKey("p", { ctrl: true })
      await harness.app.waitForFrame((frame) => frame.includes("Show status"))
      await harness.app.mockInput.typeText("status")
      await harness.app.waitForFrame((frame) => frame.includes("Show status"))
      harness.app.mockInput.pressEnter()
      const frame = await harness.app.waitForFrame((frame) => frame.includes("agent Build"))
      expect(frame.split("\n").join("")).not.toMatch(/\p{C}/u)
      expect(frame).toContain(`agent Build · ${shownName} ${shownVariant}`)
    } finally {
      harness.lifecycle.footer.destroy()
      harness.app.renderer.destroy()
    }
  })
})
