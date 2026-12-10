import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { EventEmitter } from "node:events"
import Notifications from "../../../../src/feature-plugins/system/notifications"
import { createTuiAttention } from "../../../../src/attention"
import type { OrbitEvent, PermissionAsked } from "@orbit/client"
import type { AttentionNotifyOptions, Context, Route, ToastOptions } from "@orbit/plugin/tui/context"
import { TUI_STALL_LIMIT } from "../../../../../core/test/fixture/runner-stall"

setDefaultTimeout(TUI_STALL_LIMIT)

type Session = { id: string; title: string; parentID?: string }

async function setup(
  route: Route = { type: "session", sessionID: "session" },
  idleReminder = 0,
  realAttention?: Context["attention"],
) {
  const keys = new EventEmitter()
  const notifications: AttentionNotifyOptions[] = []
  const toasts: ToastOptions[] = []
  const handlers = new Map<OrbitEvent["type"], ((event: OrbitEvent) => void)[]>()
  const session = (id: string, title: string, parentID?: string): Session => ({
    id,
    title,
    ...(parentID && { parentID }),
  })
  const open = { permissions: [] as { id: string; sessionID: string }[], forms: [] as { id: string; sessionID: string }[] }
  const sessions: Record<string, Session> = {
    session: session("session", "Demo session"),
    subagent: session("subagent", "Subagent session", "session"),
    abort: session("abort", "Abort session"),
    timeout: session("timeout", "Timeout session"),
    hostile: session("hostile", "Fix‮evil\x1b]0;x\x07 build"),
  }

  await Notifications.setup({
    ui: {
      router: { current: () => route },
      toast: { show: (toast: ToastOptions) => toasts.push(toast) },
    },
    renderer: { keyInput: keys },
    attention: realAttention ?? {
      idleReminder,
      async notify(input: AttentionNotifyOptions) {
        notifications.push(input)
        return { ok: true, notification: true, sound: true }
      },
    },
    data: {
      on: <Type extends OrbitEvent["type"]>(
        type: Type,
        handler: (event: Extract<OrbitEvent, { type: Type }>) => void,
      ) => {
        const list = handlers.get(type) ?? []
        const wrapped = handler as (event: OrbitEvent) => void
        list.push(wrapped)
        handlers.set(type, list)
        return () => {
          handlers.set(
            type,
            (handlers.get(type) ?? []).filter((item) => item !== wrapped),
          )
        }
      },
      session: {
        get: (sessionID: string) => sessions[sessionID],
        status: () => "running" as const,
        root: (sessionID: string) => sessions[sessionID]?.parentID ?? sessionID,
        family: (sessionID: string) =>
          Object.values(sessions)
            .filter((item) => item.id === sessionID || item.parentID === sessionID)
            .map((item) => item.id),
        // The data store's lists of open requests, which the real store keeps up to date from the same events.
        permission: { list: (sessionID: string) => open.permissions.filter((item) => item.sessionID === sessionID) },
        form: { list: (sessionID: string) => open.forms.filter((item) => item.sessionID === sessionID) },
      },
    },
  } as unknown as Context)

  return {
    notifications,
    keys,
    toasts,
    emit(event: OrbitEvent) {
      if (event.type === "permission.asked") open.permissions.push({ id: event.data.id, sessionID: event.data.sessionID })
      if (event.type === "permission.replied")
        open.permissions = open.permissions.filter((item) => item.id !== event.data.requestID)
      if (event.type === "form.created") open.forms.push({ id: event.data.form.id, sessionID: event.data.form.sessionID })
      if (event.type === "form.replied" || event.type === "form.cancelled")
        open.forms = open.forms.filter((item) => item.id !== event.data.id)
      for (const handler of handlers.get(event.type) ?? []) handler(event)
    },
  }
}

function form(id: string, sessionID = "session"): Extract<OrbitEvent, { type: "form.created" }>["data"]["form"] {
  return {
    id,
    sessionID,
    title: "Input requested",
    fields: [{ key: "authorization", type: "external", url: "https://example.com" }],
  }
}

function permission(id: string, sessionID = "session"): PermissionAsked["data"] {
  return {
    id,
    sessionID,
    action: "edit",
    resources: [],
    metadata: {},
    save: [],
  }
}

function durable(sessionID: string): { aggregateID: string; seq: number; version: 1 } {
  return { aggregateID: sessionID, seq: 0, version: 1 }
}

function executionStarted(id: string, sessionID = "session"): OrbitEvent {
  return {
    id,
    created: 0,
    type: "session.execution.started",
    durable: durable(sessionID),
    data: { sessionID },
  }
}

function executionSucceeded(id: string, sessionID = "session"): OrbitEvent {
  return {
    id,
    created: 0,
    type: "session.execution.succeeded",
    durable: durable(sessionID),
    data: { sessionID },
  }
}

function executionFailed(id: string, sessionID = "session"): OrbitEvent {
  return {
    id,
    created: 0,
    type: "session.execution.failed",
    durable: durable(sessionID),
    data: {
      sessionID,
      error: { type: "unknown", message: "boom" },
    },
  }
}

const formNotification: AttentionNotifyOptions = {
  title: "Input requested",
  message: "Input needs response",
  notification: { when: "blurred" },
  sound: { name: "question", when: "always" },
}

const titledFormNotification: AttentionNotifyOptions = {
  ...formNotification,
  title: "Confirm deployment",
}

const globalFormNotification: AttentionNotifyOptions = {
  ...formNotification,
  title: "demo-mcp is requesting input",
}

const permissionNotification: AttentionNotifyOptions = {
  title: "Demo session",
  message: "Permission needs input",
  notification: { when: "blurred" },
  sound: { name: "permission", when: "always" },
}

describe("internal notifications TUI plugin", () => {
  test("shows execution failures as session-scoped toasts without needing an assistant message", async () => {
    const harness = await setup()
    harness.emit(executionStarted("started"))
    harness.emit(executionFailed("failed"))
    harness.emit(executionFailed("duplicate"))
    expect(harness.toasts).toEqual([
      { sessionID: "session", title: "Session failed", message: "boom", variant: "error" },
    ])
    harness.emit(executionStarted("retry"))
    harness.emit(executionFailed("failed-again"))
    expect(harness.toasts).toHaveLength(2)
  })

  test("keeps the line breaks of a failure in the toast and flattens them in the notification", async () => {
    const harness = await setup()
    harness.emit(executionStarted("started"))
    harness.emit({
      id: "failed",
      created: 0,
      type: "session.execution.failed",
      durable: durable("session"),
      data: { sessionID: "session", error: { type: "unknown", message: "Provider error 500\nRetry later\x1b[2J" } },
    } as unknown as OrbitEvent)
    expect(harness.toasts.map((toast) => toast.message)).toEqual(["Provider error 500\nRetry later\\x1b[2J"])
    expect(harness.notifications.map((item) => item.message).join("")).not.toContain("\n")
  })

  test.each<Route>([{ type: "home" }, { type: "session", sessionID: "other" }])(
    "leaves routing of other sessions' failures to the session-scoped toast (%j)",
    async (route) => {
      const harness = await setup(route)
      harness.emit(executionFailed("failed"))
      expect(harness.toasts).toEqual([
        { sessionID: "session", title: "Session failed", message: "boom", variant: "error" },
      ])
      expect(harness.notifications).toHaveLength(1)
    },
  )

  test("notifies for form and permission requests with blurred notifications and always-on sounds", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1"), title: "Confirm deployment" } },
    })
    harness.emit({ id: "event-3", created: 0, type: "permission.asked", data: permission("permission-1") })

    expect(harness.notifications).toEqual([titledFormNotification, permissionNotification])
  })

  test("notifies for global forms once the TUI can render them", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1", "global"), title: "demo-mcp is requesting input" } },
    })

    expect(harness.notifications).toEqual([globalFormNotification])
  })

  test("dedupes pending forms and permissions until they are resolved", async () => {
    const harness = await setup()

    harness.emit({ id: "event-1", created: 0, type: "form.created", data: { form: form("form-1") } })
    harness.emit({ id: "event-2", created: 0, type: "form.created", data: { form: form("form-1") } })
    harness.emit({
      id: "event-3",
      created: 0,
      type: "form.cancelled",
      data: { sessionID: "session", id: "form-1" },
    })
    harness.emit({ id: "event-4", created: 0, type: "form.created", data: { form: form("form-1") } })

    harness.emit({ id: "event-9", created: 0, type: "permission.asked", data: permission("permission-1") })
    harness.emit({ id: "event-10", created: 0, type: "permission.asked", data: permission("permission-1") })
    harness.emit({
      id: "event-11",
      created: 0,
      type: "permission.replied",
      data: { sessionID: "session", requestID: "permission-1", reply: "once" },
    })
    harness.emit({ id: "event-12", created: 0, type: "permission.asked", data: permission("permission-1") })

    expect(harness.notifications).toEqual([
      formNotification,
      formNotification,
      permissionNotification,
      permissionNotification,
    ])
  })

  test("notifies for terminal lifecycle events even when attached after execution started", async () => {
    const harness = await setup()

    harness.emit(executionSucceeded("event-1"))
    harness.emit(executionStarted("event-2"))
    harness.emit(executionSucceeded("event-3"))

    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
      {
        title: "Demo session",
        message: "Session done",
        notification: { when: "blurred" },
        sound: { name: "done", when: "always" },
      },
    ])
  })

  test("notifies a subagent's form and permission like a root's, and keeps its completion silent", async () => {
    const harness = await setup()

    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1", "subagent"), title: "Questions" } },
    })
    harness.emit(executionStarted("event-2", "subagent"))
    harness.emit(executionSucceeded("event-3", "subagent"))

    expect(harness.notifications).toEqual([
      {
        title: "Questions",
        message: "Input needs response",
        notification: { when: "blurred" },
        sound: { name: "question", when: "always" },
      },
      {
        title: "Subagent session",
        message: "Session done",
        notification: false,
        sound: { name: "subagent_done", when: "always" },
      },
    ])
  })

  test("a subagent's permission request notifies like a root's", async () => {
    const harness = await setup()
    harness.emit({ id: "event-1", created: 0, type: "permission.asked", data: permission("permission-1", "subagent") })
    expect(harness.notifications).toEqual([
      {
        title: "Subagent session",
        message: "Permission needs input",
        notification: { when: "blurred" },
        sound: { name: "permission", when: "always" },
      },
    ])
  })

  test("cleans a form title and a failure message before they reach a notification", async () => {
    const harness = await setup()
    const hostile = (text: string) => `${text}\u202e\x1b]0;x\x07\nmore`
    harness.emit({
      id: "event-1",
      created: 0,
      type: "form.created",
      data: { form: { ...form("form-1"), title: hostile("Approve") } },
    })
    harness.emit(executionStarted("event-2"))
    harness.emit({
      id: "event-3",
      created: 0,
      type: "session.execution.failed",
      durable: durable("session"),
      data: { sessionID: "session", error: { type: "unknown", message: hostile("bad") } },
    } as unknown as OrbitEvent)
    // `plain` writes a control or format character out as text, so none reaches the notification as itself.
    const shown = [...harness.notifications.flatMap((item) => [item.title, item.message]), ...harness.toasts.map((toast) => toast.message)]
    expect(shown.length).toBe(5)
    expect(shown.join("")).toContain("Approve")
    expect(shown.join("")).toContain("bad")
    // The toast is a message body and keeps its line breaks; every other control is still written out.
    shown.forEach((text) => expect((text ?? "").replaceAll("\n", "")).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/))
  })

  test("cleans a session title before it reaches a notification", async () => {
    const harness = await setup()
    harness.emit({ id: "event-1", created: 0, type: "permission.asked", data: permission("permission-1", "hostile") })
    expect(harness.notifications.length).toBe(1)
    expect(harness.notifications[0].title).toContain("build")
    expect(harness.notifications[0].title ?? "").not.toMatch(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/)
  })

  test("notifies session errors once and suppresses the following idle done notification", async () => {
    const harness = await setup()

    harness.emit(executionStarted("event-1"))
    harness.emit(executionFailed("event-2"))
    harness.emit(executionSucceeded("event-3"))

    expect(harness.notifications).toEqual([
      {
        title: "Demo session",
        message: "boom",
        notification: { when: "blurred" },
        sound: { name: "error", when: "always" },
      },
    ])
  })
})

describe("idle reminder", () => {
  const reminder: AttentionNotifyOptions = {
    title: "Orbit",
    message: "The session has stopped and the next step is yours",
    notification: { when: "blurred" },
    sound: { name: "default", when: "blurred" },
    bell: { when: "blurred" },
  }
  const waiting = (harness: Awaited<ReturnType<typeof setup>>) =>
    harness.notifications.filter((item) => item.message === reminder.message)

  test("fires once, after the configured seconds, for a root session", async () => {
    const harness = await setup(undefined, 0.05)
    harness.emit(executionStarted("s"))
    harness.emit(executionSucceeded("d"))
    expect(waiting(harness)).toEqual([])
    await Bun.sleep(150)
    expect(waiting(harness)).toEqual([reminder])
    await Bun.sleep(150)
    expect(waiting(harness)).toHaveLength(1)
  })

  test("stays off at 0 seconds and for subagent sessions", async () => {
    const off = await setup(undefined, 0)
    off.emit(executionSucceeded("d"))
    const sub = await setup(undefined, 0.05)
    sub.emit(executionSucceeded("d2", "subagent"))
    await Bun.sleep(150)
    expect(waiting(off)).toEqual([])
    expect(waiting(sub)).toEqual([])
  })

  test.each([
    ["a keypress", (h: Awaited<ReturnType<typeof setup>>) => h.keys.emit("keypress", {})],
    ["a new execution", (h: Awaited<ReturnType<typeof setup>>) => h.emit(executionStarted("again"))],
    [
      "a pending permission",
      (h: Awaited<ReturnType<typeof setup>>) =>
        h.emit({ id: "p", created: 0, type: "permission.asked", data: permission("permission-1") }),
    ],
    [
      "a pending form",
      (h: Awaited<ReturnType<typeof setup>>) =>
        h.emit({ id: "f", created: 0, type: "form.created", data: { form: form("form-1") } }),
    ],
  ])("is cancelled by %s", async (_name, act) => {
    const harness = await setup(undefined, 0.05)
    harness.emit(executionSucceeded("d"))
    act(harness)
    await Bun.sleep(150)
    expect(waiting(harness)).toEqual([])
  })

  test("a subagent finishing leaves a root's pending reminder alone", async () => {
    const harness = await setup(undefined, 0.05)
    harness.emit(executionSucceeded("d"))
    harness.emit(executionSucceeded("d2", "subagent"))
    await Bun.sleep(150)
    expect(waiting(harness)).toEqual([reminder])
  })

  test("an unsynced root's own open request holds the reminder back", async () => {
    const harness = await setup(undefined, 0.05)
    // This session is not in the store yet, so its family is empty: only the root itself can be asked.
    harness.emit({ id: "p", created: 0, type: "permission.asked", data: permission("permission-u", "unsynced") })
    harness.emit(executionSucceeded("d", "unsynced"))
    await Bun.sleep(150)
    expect(waiting(harness)).toEqual([])
  })

  test("does not start while a permission is already pending", async () => {
    const harness = await setup(undefined, 0.05)
    harness.emit({ id: "p", created: 0, type: "permission.asked", data: permission("permission-1") })
    harness.emit(executionSucceeded("d"))
    await Bun.sleep(150)
    expect(waiting(harness)).toEqual([])
  })
})

// The real plugin through the real attention host: a subagent that needs a person rings the bell, its completion does not.
describe("terminal bell for subagents", () => {
  test.each([
    ["root permission", () => permissionAsked("per-1", "session"), true],
    [
      "root form",
      () => ({ id: "f0", created: 0, type: "form.created", data: { form: form("form-0", "session") } }) as OrbitEvent,
      true,
    ],
    ["root Session done", () => executionSucceeded("d0"), true],
    ["subagent permission", () => permissionAsked("per-2", "subagent"), true],
    [
      "subagent form",
      () => ({ id: "f", created: 0, type: "form.created", data: { form: form("form-2", "subagent") } }) as OrbitEvent,
      true,
    ],
    ["subagent Session done", () => executionSucceeded("d1", "subagent"), false],
  ] as const)("%s rings: %p", async (_name, event, rings) => {
    const written: string[] = []
    const attention = createTuiAttention({
      renderer: {
        isDestroyed: false,
        on: () => {},
        off: () => {},
        triggerNotification: () => true,
        idle: async () => {},
      },
      config: {
        attention: {
          notifications: false,
          backend: "terminal",
          sound: false,
          bell: true,
          idle_reminder: 0,
          volume: 0.4,
          sound_pack: "orbit.default",
          sounds: {},
        },
      },
      writeBell: (text) => written.push(text),
    })
    const harness = await setup(undefined, 0, attention)
    harness.emit(event())
    await Bun.sleep(20)
    expect(written).toEqual(rings ? ["\x07"] : [])
    attention.dispose()
  })
})

// The real plugin reads the reminder delay from the real host, which reads it from config: pin the whole link.
describe("idle reminder through the real host", () => {
  test.each([
    ["blurred", true, 2],
    ["focus unknown", false, 1],
  ])("%s", async (_name, blurred, bells) => {
    const written: string[] = []
    const listeners = new Map<string, () => void>()
    const attention = createTuiAttention({
      renderer: {
        isDestroyed: false,
        on: (event, listener) => listeners.set(event, listener),
        off: () => {},
        triggerNotification: () => true,
        idle: async () => {},
      },
      config: {
        attention: {
          notifications: false,
          backend: "terminal",
          sound: false,
          bell: true,
          idle_reminder: 0.05,
          volume: 0.4,
          sound_pack: "orbit.default",
          sounds: {},
        },
      },
      writeBell: (text) => written.push(text),
    })
    if (blurred) listeners.get("blur")?.()
    const harness = await setup(undefined, 0, attention)
    harness.emit(executionSucceeded("d"))
    await Bun.sleep(200)
    expect(written).toEqual(Array<string>(bells).fill("\x07"))
    attention.dispose()
  })
})

function permissionAsked(id: string, sessionID: string): OrbitEvent {
  return { id: "e-" + id, created: 0, type: "permission.asked", data: permission(id, sessionID) } as OrbitEvent
}
