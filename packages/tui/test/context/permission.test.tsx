/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import { testRenderTimed } from "../fixture/render"
import { ClientProvider, useClient } from "../../src/context/client"
import { createPermissionMode, type PermissionMode } from "../../src/context/permission"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { ConfigProvider } from "../../src/config"
import { ThemeProvider } from "../../src/context/theme"
import { Toast, ToastProvider, useToast } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

async function wait(condition: () => boolean, timeout = 3_000, label = "condition") {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(10)
  }
}

// Renders `createPermissionMode` against a server whose answer to config.effective is `answer`.
async function render(input: { answer: () => Response | Promise<Response>; requested: PermissionMode }) {
  const events = createEventStream()
  const requests: URL[] = []
  const calls = createFetch((url) => {
    if (url.pathname !== "/api/config/effective") return undefined
    requests.push(url)
    return input.answer()
  }, events)
  const toasts: string[] = []
  let mode!: () => PermissionMode
  let connected!: () => boolean

  function Probe() {
    const client = useClient()
    connected = () => client.connection.status() === "connected"
    mode = createPermissionMode({
      client,
      directory,
      requested: () => input.requested,
      toast: { show: (options) => void toasts.push(options.message) },
    })
    return <box />
  }

  const setup = await testRenderTimed(() => (
    <TestTuiContexts>
      <ClientProvider api={createApi(calls.fetch)}>
        <Probe />
      </ClientProvider>
    </TestTuiContexts>
  ))
  await wait(() => connected(), 3_000, "the event stream")
  await wait(() => requests.length > 0, 3_000, "a request")
  await Bun.sleep(150)
  return {
    mode: () => mode(),
    toasts,
    requests,
    configUpdated: () => events.emit({ id: "evt_config_updated", created: 1, type: "config.updated", data: {} }),
    destroy: () => setup.renderer.destroy(),
  }
}

const answering = (permissions?: { bypass: boolean; always: boolean }) => () =>
  json({ compatibility: true, ...(permissions ? { permissions } : {}) })

const unreachable = () => new Response("unavailable", { status: 503 })

test("keeps auto-accept when the server leaves it open, and says nothing", async () => {
  const setup = await render({ answer: answering({ bypass: true, always: true }), requested: "autoaccept" })
  try {
    await wait(() => setup.mode() === "autoaccept", 3_000, "auto-accept")
    expect(setup.toasts).toEqual([])
    expect(setup.requests[0]?.searchParams.get("location[directory]")).toBe(directory)
  } finally {
    setup.destroy()
  }
})

// What the toast says for each answer that leaves auto-accept off (class 13), as the CLI keeps them apart. Only the
// server's no names causes, and all of them, since it covers its root guard and a `permission.mode` statement of any
// scope as well as the managed keys. A server that does not report it, or cannot be asked, is not said to refuse.
// Mutations: read a missing answer or a failed read as the refusal, and the last two rows fail; blame the organization's
// managed settings for the refusal, and the first fails.
const notInForce = [
  {
    name: "the server turns bypass off",
    answer: answering({ bypass: false, always: true }),
    toast:
      "Auto-accept is not available on this server: its settings or its organization's policy turn it off, or it runs as root without ORBIT_SANDBOXED=1. Permission prompts stay on.",
  },
  {
    name: "the server does not report it",
    answer: answering(),
    toast:
      "Cannot confirm that this server allows auto-accept (the server does not report it), so permission prompts stay on.",
  },
  {
    name: "the server cannot be asked",
    answer: unreachable,
    toast:
      "Cannot confirm that this server allows auto-accept (it could not be asked), so permission prompts stay on until it answers.",
  },
]

for (const row of notInForce) {
  test(`forces prompt and says why, once, when ${row.name}`, async () => {
    const setup = await render({ answer: row.answer, requested: "autoaccept" })
    try {
      await wait(() => setup.toasts.length > 0, 3_000, "the toast")
      // A further read with the same answer adds no toast.
      const before = setup.requests.length
      setup.configUpdated()
      await wait(() => setup.requests.length > before, 3_000, "a further read")
      await Bun.sleep(150)
      expect(setup.mode()).toBe("prompt")
      expect(setup.toasts).toEqual([row.toast])
    } finally {
      setup.destroy()
    }
  })
}

// Mutation: let any failed read replace the answer, and auto-accept drops with a toast here.
test("keeps the last answer when a later read fails", async () => {
  let answer = answering({ bypass: true, always: true })
  const setup = await render({ answer: () => answer(), requested: "autoaccept" })
  try {
    await wait(() => setup.mode() === "autoaccept", 3_000, "auto-accept")
    answer = unreachable
    const before = setup.requests.length
    setup.configUpdated()
    await wait(() => setup.requests.length > before, 3_000, "the failed read")
    await Bun.sleep(150)
    expect(setup.mode()).toBe("autoaccept")
    expect(setup.toasts).toEqual([])
  } finally {
    setup.destroy()
  }
})

// A first read that fails is not the last word: the answer that follows it decides, and a refusal is told as well.
// Mutation: tell only the first reason, and the refusal row fails; keep a failed first read once an answer comes, and
// the open row fails.
for (const row of [
  { name: "leaves it open", answer: answering({ bypass: true, always: true }), mode: "autoaccept", toasts: [] },
  {
    name: "turns it off",
    answer: answering({ bypass: false, always: true }),
    mode: "prompt",
    toasts: [notInForce[0]!.toast],
  },
] as const) {
  test(`follows the answer after a failed first read when the server ${row.name}`, async () => {
    let answer: () => Response = unreachable
    const setup = await render({ answer: () => answer(), requested: "autoaccept" })
    try {
      await wait(() => setup.toasts.length > 0, 3_000, "the first toast")
      answer = row.answer
      setup.configUpdated()
      await wait(() => setup.toasts.length === 1 + row.toasts.length && setup.mode() === row.mode, 3_000, "the answer")
      await Bun.sleep(150)
      expect(setup.mode()).toBe(row.mode)
      expect(setup.toasts).toEqual([notInForce[2]!.toast, ...row.toasts])
    } finally {
      setup.destroy()
    }
  })
}

// Mutation: tell a reason each time the answer turns to it, and the refusal is told twice here.
test("tells a refusal once when it comes back after the server lifted it", async () => {
  let answer = answering({ bypass: false, always: true })
  const setup = await render({ answer: () => answer(), requested: "autoaccept" })
  const reread = async () => {
    const before = setup.requests.length
    setup.configUpdated()
    await wait(() => setup.requests.length > before, 3_000, "a further read")
  }
  try {
    await wait(() => setup.toasts.length > 0, 3_000, "the toast")
    answer = answering({ bypass: true, always: true })
    await reread()
    await wait(() => setup.mode() === "autoaccept", 3_000, "auto-accept")
    answer = answering({ bypass: false, always: true })
    await reread()
    await wait(() => setup.mode() === "prompt", 3_000, "prompt")
    await Bun.sleep(150)
    expect(setup.toasts).toEqual([notInForce[0]!.toast])
  } finally {
    setup.destroy()
  }
})

test("is prompt until the server answers", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const events = createEventStream()
  const calls = createFetch((url) => {
    if (url.pathname !== "/api/config/effective") return undefined
    return gate.then(answering({ bypass: true, always: true }))
  }, events)
  let mode!: () => PermissionMode
  const setup = await testRenderTimed(() => (
    <TestTuiContexts>
      <ClientProvider api={createApi(calls.fetch)}>
        {(() => {
          mode = createPermissionMode({
            client: useClient(),
            directory,
            requested: () => "autoaccept",
            toast: { show: () => {} },
          })
          return <box />
        })()}
      </ClientProvider>
    </TestTuiContexts>
  ))
  try {
    expect(mode()).toBe("prompt")
    release()
    await wait(() => mode() === "autoaccept", 3_000, "the answer")
  } finally {
    release()
    setup.renderer.destroy()
  }
})

for (const row of notInForce)
  test(`draws the toast on screen when ${row.name}`, async () => {
    const events = createEventStream()
    const calls = createFetch((url) => (url.pathname === "/api/config/effective" ? row.answer() : undefined), events)
    let connected: (() => boolean) | undefined
    function Probe() {
      const client = useClient()
      connected = () => client.connection.status() === "connected"
      createPermissionMode({ client, directory, requested: () => "autoaccept", toast: useToast() })
      return <Toast />
    }
    // The real toast needs a theme and the resolved config, as the application provides them.
    const setup = await testRenderTimed(
      () => (
        <TestTuiContexts>
          <ConfigProvider config={createTuiResolvedConfig({})}>
            <ThemeProvider mode="dark" source={emptyThemeSource}>
              <ToastProvider>
                <ClientProvider api={createApi(calls.fetch)}>
                  <Probe />
                </ClientProvider>
              </ToastProvider>
            </ThemeProvider>
          </ConfigProvider>
        </TestTuiContexts>
      ),
      { width: 100, height: 20 },
    )
    try {
      await wait(() => connected?.() === true, 3_000, "the event stream")
      // The toast wraps inside its box, so its text is read back with the border and the line breaks as single spaces, and
      // without the close mark at the end of its first line.
      const text = () =>
        setup
          .captureCharFrame()
          .replace(/[^!-~]+/g, " ")
          .replace(" x ", " ")
      const started = Date.now()
      while (!text().includes(row.toast) && Date.now() - started < 3_000) {
        await Bun.sleep(20)
        await setup.renderOnce()
      }
      expect(text()).toContain(row.toast)
    } finally {
      setup.renderer.destroy()
    }
  })

test("says nothing about auto-accept when prompt was what was asked for", async () => {
  const setup = await render({ answer: answering({ bypass: false, always: false }), requested: "prompt" })
  try {
    expect(setup.mode()).toBe("prompt")
    expect(setup.toasts).toEqual([])
  } finally {
    setup.destroy()
  }
})
