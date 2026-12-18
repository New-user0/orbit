/** @jsxImportSource @opentui/solid */
// clients-ux-20-p2 (§2a.4), added by the gate: the bypass warning yields to the question about the folder in view even
// before that question has opened. Home and a session call `useTrustPrompt` before `useBypassWarning`, but Solid does
// not promise that their effects run in that order once they have run again, so the warning holds back on its own while
// a question is due. The route below asks only for the warning, in a folder that is not trusted, so the question is due
// and nothing opens it: the warning does not show; once the folder is trusted (`orb trust`, whose `trust.updated` the
// server publishes) it does, so the row is not vacuous. Mutation: drop the warning's wait for a question that is due
// (it shows while the folder is not trusted).
import type { OrbitEvent, TrustStatus } from "@orbit/client"
import { expect, test } from "bun:test"
import { useBypassWarning } from "../../src/component/dialog-bypass"
import { ConfigProvider } from "../../src/config"
import { ArgsProvider } from "../../src/context/args"
import { ClientProvider } from "../../src/context/client"
import { DataProvider } from "../../src/context/data"
import { ExitProvider } from "../../src/context/exit"
import { Keymap } from "../../src/context/keymap"
import { LocationProvider } from "../../src/context/location"
import { PermissionProvider } from "../../src/context/permission"
import { RouteProvider } from "../../src/context/route"
import { ThemeProvider } from "../../src/context/theme"
import { TrustProvider, useTrust } from "../../src/context/trust"
import { DialogProvider } from "../../src/ui/dialog"
import { ToastProvider } from "../../src/ui/toast"
import { emptyThemeSource } from "../fixture/fixture"
import { testRenderTimed } from "../fixture/render"
import { createApi, createEventStream, createFetch, directory, json } from "../fixture/tui-client"
import { TestTuiContexts } from "../fixture/tui-environment"
import { createTuiResolvedConfig } from "../fixture/tui-runtime"

const accept = "Yes, I accept"
test("the bypass warning waits while a question about the folder in view is due, before anything opens it", async () => {
  const trust = { granted: false }
  const status = (): TrustStatus =>
    trust.granted
      ? { directory, trusted: true, persistent: true, source: "saved", withheld: [] }
      : { directory, trusted: false, persistent: true, withheld: [] }
  const events = createEventStream()
  const calls = createFetch(async (url) => {
    if (url.pathname !== "/api/location/trust") return undefined
    return json(status())
  }, events)
  let asked!: ReturnType<typeof useTrust>["asked"]

  // A route that asks for the bypass warning and leaves the folder's question unopened.
  function Route() {
    asked = useTrust().asked
    useBypassWarning(() => true)
    return null
  }

  const app = await testRenderTimed(
    () => (
      <TestTuiContexts>
        <ExitProvider exit={() => {}}>
          <ArgsProvider mode={{ candidates: ["bypass"], allowBypass: true, auto: false }}>
            <ConfigProvider config={createTuiResolvedConfig()}>
              <Keymap.Provider>
                <ToastProvider>
                  <RouteProvider initialRoute={{ type: "home" }}>
                    <ClientProvider api={createApi(calls.fetch)}>
                      <PermissionProvider directory={directory}>
                        <DataProvider directory={directory}>
                          <LocationProvider>
                            <ThemeProvider mode="dark" source={emptyThemeSource}>
                              <DialogProvider>
                                <TrustProvider directory={directory}>
                                  <Route />
                                </TrustProvider>
                              </DialogProvider>
                            </ThemeProvider>
                          </LocationProvider>
                        </DataProvider>
                      </PermissionProvider>
                    </ClientProvider>
                  </RouteProvider>
                </ToastProvider>
              </Keymap.Provider>
            </ConfigProvider>
          </ArgsProvider>
        </ExitProvider>
      </TestTuiContexts>
    ),
    { width: 100, height: 40, kittyKeyboard: true },
  )
  app.renderer.start()
  try {
    const frames: string[] = []
    const until = async (found: (frame: string) => boolean, what: string) => {
      const started = Date.now()
      while (true) {
        await app.renderOnce()
        const frame = app.captureCharFrame()
        frames.push(frame)
        if (found(frame)) return frame
        if (Date.now() - started > 15_000) throw new Error(`timed out waiting for ${what}:\n${frame}`)
        await Bun.sleep(10)
      }
    }

    await until(() => asked()?.trusted === false, "the folder read as not trusted")
    await Bun.sleep(300)
    await until(() => true, "a frame after the read settled")
    expect(frames.some((frame) => frame.includes(accept))).toBe(false)

    trust.granted = true
    events.emit({ id: "evt_trust", created: 1, type: "trust.updated", data: { directory, trusted: true } } as OrbitEvent)
    await until((frame) => frame.includes(accept), "the bypass warning once the folder is trusted")
  } finally {
    app.renderer.destroy()
  }
})
