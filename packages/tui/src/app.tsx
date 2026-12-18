import { plain } from "@orbit/flow/plain"
import { render, useRenderer, useTerminalDimensions } from "@opentui/solid"
import { registerOrbitSpinner } from "./component/register-spinner"
import { Effect, Latch } from "effect"
import { Service, type Endpoint } from "@orbit/client/effect/service"
import { Orbit, type SessionInfo } from "@orbit/client"
import { Global } from "@orbit/util/global"
import { ClipboardProvider, useClipboard } from "./context/clipboard"
import { LogProvider, useLog, type LogSink } from "./context/log"
import { exitStatus, ExitProvider, useExit } from "./context/exit"
import { EpilogueProvider } from "./context/epilogue"
import { Selection } from "./util/selection"
import {
  CliRenderEvents,
  createCliRenderer,
  MouseButton,
  type CliRenderer,
  type CliRendererConfig,
  type ThemeMode,
} from "@opentui/core"
import { RouteProvider, useRoute } from "./context/route"
import {
  Switch,
  Match,
  createEffect,
  createMemo,
  ErrorBoundary,
  createSignal,
  onMount,
  onCleanup,
  batch,
  Show,
} from "solid-js"
import {
  TuiLifecycleProvider,
  TuiAppProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiApp,
  useTuiStartup,
  useTuiTerminalEnvironment,
  type TuiApp,
} from "./context/runtime"
import { DialogProvider, useDialog } from "./ui/dialog"
import { DialogIntegration } from "./component/dialog-integration"
import { ErrorComponent } from "./component/error-component"
import { PluginRouteMissing } from "./component/plugin-route-missing"
import { EditorContextProvider, useEditorContext } from "./context/editor"
import { useEvent } from "./context/event"
import { ClientProvider, useClient } from "./context/client"
import { StartupLoading } from "./component/startup-loading"
import { DevToolsBar } from "./component/devtools-bar"
import { Reconnecting } from "./component/reconnecting"
import { MigrationOverlay } from "./component/migration-overlay"
import { DataProvider, useData } from "./context/data"
import { SessionTabsProvider, useSessionTabs } from "./context/session-tabs"
import { LocationProvider, useLocation } from "./context/location"
import { LocalProvider, useLocal } from "./context/local"
import { PermissionProvider } from "./context/permission"
import { DialogModel } from "./component/dialog-model"
import { useConnected } from "./component/use-connected"
import { DialogMcp } from "./component/dialog-mcp"
import { DialogFlowRuns } from "./component/dialog-flow-runs"
import { DialogAgentMap } from "./component/dialog-agent-map"
import { DialogContext } from "./component/dialog-context"
import { DialogCost } from "./component/dialog-cost"
import { DialogTodos } from "./component/dialog-todos"
import { DialogOutputStyle } from "./component/dialog-output-style"
import { DialogStatus } from "./component/dialog-status"
import { DialogConfig } from "./component/dialog-config"
import { DialogDebug } from "./component/dialog-debug"
import { DialogPair } from "./component/dialog-pair"
import { DialogThemeList } from "./component/dialog-theme-list"
import { DialogHelp } from "./ui/dialog-help"
import { DialogAgent } from "./component/dialog-agent"
import { DialogMemory } from "./component/dialog-memory"
import { DialogSessionList } from "./component/dialog-session-list"
import { DialogOpen, DialogOpenKey, moveOpenSession } from "./component/dialog-open"
import { SessionTabs } from "./component/session-tabs"
import { Banner } from "./component/banner"
import { clampSessionTabsWidth, sessionTabsFitVertically, SESSION_SIDEBAR_WIDTH } from "./ui/layout"
import { createPaneResize } from "./ui/pane-resize"
import { PaneResizeHandle } from "./ui/pane-resize-handle"
import { ThemeErrorToast } from "./component/theme-error-toast"
import { editKeybindings, KeybindingsToast } from "./component/keybindings-toast"
import { runTerminalSetup } from "./component/terminal-setup"
import { DialogIde, DialogIdeOpen } from "./component/dialog-ide"
import { CompatEditors } from "@orbit/compat/editors"
import { editorPort, runProgram } from "./editor"
import { stringifyKeyStroke } from "@opentui/keymap"
import { createThemeSource, ThemeProvider, useTheme, useThemes } from "./context/theme"
import { Home } from "./routes/home"
import { PromptHistoryProvider } from "./prompt/history"
import { FrecencyProvider } from "./prompt/frecency"
import { PromptStashProvider } from "./prompt/stash"
import { Toast, ToastProvider, useToast } from "./ui/toast"
import { isFallbackTitle } from "@orbit/util/session-title-fallback"
import * as Model from "./util/model"
import { ArgsProvider, useArgs, type Args } from "./context/args"
import { openUrl } from "@orbit/util/open"
import { PromptRefProvider, usePromptRef } from "./context/prompt"
import { Config, ConfigProvider, useConfig } from "./config"
import { newSessionLocation } from "./config/new-session-location"
import { UpdateNotificationProvider, useUpdateNotification, type UpdateSource } from "./context/update-notification"
import { PluginProvider, usePlugin, type PackageSource } from "./plugin/context"
import { localPluginDirectories } from "./plugin/discovery"
import { TrustProvider, useTrust } from "./context/trust"
import { PromptSuggestionProvider } from "./context/prompt-suggestion"
import { PluginRoute, Slot } from "./plugin/render"
import { CommandPaletteDialog } from "./component/command-palette"
import { COMMAND_PALETTE_COMMAND, Keymap, type KeymapCommand } from "./context/keymap"

import { DialogVariant } from "./component/dialog-variant"
import { destroyRenderer, guardRendererText, terminalTitle } from "./util/renderer"
import { cliErrorMessage, errorFormat } from "./util/error"
import { KeybindingsFile } from "./config/keybindings-file"
import { AttentionProvider } from "./context/attention"
import { StorageProvider, useStorage } from "./context/storage"
import { SessionTerminalsProvider } from "./context/session-terminals"
import { PanelProvider, usePanel } from "./context/panel"
import { SessionFrame } from "./component/session-frame"
import { createTuiClipboard, type OwnedClipboardService } from "./clipboard"

registerOrbitSpinner()

const appGlobalBindingCommands = ["session.list", "session.new", "open.menu"] as const

const sessionTabBindingCommands = [
  "session.tab.next",
  "session.tab.previous",
  "session.tab.next_unread",
  "session.tab.previous_unread",
  "session.tab.close",
  "session.tab.reopen",
  "session.tab.select.1",
  "session.tab.select.2",
  "session.tab.select.3",
  "session.tab.select.4",
  "session.tab.select.5",
  "session.tab.select.6",
  "session.tab.select.7",
  "session.tab.select.8",
  "session.tab.select.9",
  "session.tab.select.10",
] as const

const pinnedSessionBindingCommands = [
  "session.quick_switch.1",
  "session.quick_switch.2",
  "session.quick_switch.3",
  "session.quick_switch.4",
  "session.quick_switch.5",
  "session.quick_switch.6",
  "session.quick_switch.7",
  "session.quick_switch.8",
  "session.quick_switch.9",
] as const

const appBindingCommands = [
  "command.palette.show",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "agent.list",
  "mcp.list",
  "flow.runs",
  "agent.map",
  "permission.mode.cycle",
  "agent.cycle",
  "agent.cycle.reverse",
  "variant.cycle",
  "variant.list",
  "provider.connect",
  "orbit.settings",
  "keybindings.open",
  "orbit.status",
  "orbit.update",
  "server.pair",
  "service.restart",
  "location.reload",
  "orbit.debug",
  "theme.switch",
  "theme.switch_mode",
  "theme.mode.lock",
  "help.show",
  "docs.open",
  "diff.open",
  "app.debug",
  "app.console",
  "terminal.suspend",
  "terminal.title.toggle",
  "app.toggle.animations",
  "app.toggle.file_context",
  "app.toggle.diffwrap",
  "app.toggle.paste_summary",
] as const

export type TuiInput = {
  app: TuiApp
  server: {
    endpoint: Endpoint
    service?: {
      reconnect: (signal: AbortSignal) => Promise<Endpoint>
      restart: () => Promise<void>
    }
  }
  args: Args
  config: Config.Interface
  updater?: UpdateSource
  packages: PackageSource
  environment?: Readonly<Record<string, string>>
  terminalHandoff?: () => Promise<
    | {
        readonly renderer: CliRenderer
        readonly mode: ThemeMode | null
        readonly complete: () => void
      }
    | undefined
  >
  log?: LogSink
  /** A test passes its own to see what is written and to supply what is read. */
  clipboard?: OwnedClipboardService
  /**
   * `false` draws without `guardRendererText`, for a test that pins one sink's own escaping: the guard writes the same
   * characters out in its place, so with it on, dropping that escape would change nothing on the screen.
   */
  textGuard?: false
}

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  const log = input.log ?? (() => {})
  const global = yield* Global.Service
  const loaded = yield* Effect.tryPromise(() => Config.read(input.config))
  const config = Config.resolve(loaded.info, {
    terminalSuspend: process.platform !== "win32",
    keybindings: loaded.keybindings,
  })
  const options = { baseUrl: input.server.endpoint.url, headers: Service.headers(input.server.endpoint) }
  const api = Orbit.make(options)
  const cwd = process.cwd()
  const location = yield* Effect.tryPromise(() => api.file.list({ location: { directory: cwd } })).pipe(
    Effect.map((response) => response.location),
    Effect.catch(() => Effect.tryPromise(() => api.location.get())),
  )
  const directory = location.directory
  const pluginDirectories = yield* Effect.promise(() => localPluginDirectories(cwd, global))
  const themeSource = createThemeSource(global)
  const handoff = input.terminalHandoff ? yield* Effect.promise(input.terminalHandoff) : undefined
  const managed = input.server.service
  const service = managed
    ? {
        reconnect: async (signal: AbortSignal) => {
          const endpoint = await managed.reconnect(signal)
          const next = { baseUrl: endpoint.url, headers: Service.headers(endpoint) }
          return { api: Orbit.make(next), url: endpoint.url }
        },
        restart: managed.restart,
      }
    : undefined
  const exit = { epilogue: undefined as string | undefined, reason: undefined as unknown }
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const options = {
        externalOutputMode: "passthrough",
        targetFps: 60,
        gatherStats: false,
        exitOnCtrlC: false,
        useKittyKeyboard: {},
        autoFocus: false,
        openConsoleOnError: false,
        useMouse: config.mouse,
        consoleOptions: {
          keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
        },
      } satisfies CliRendererConfig
      const renderer = yield* Effect.gen(function* () {
        if (handoff) {
          handoff.renderer.useMouse = options.useMouse
          return yield* Effect.acquireRelease(Effect.succeed(handoff.renderer), (renderer) =>
            Effect.sync(() => destroyRenderer(renderer)),
          )
        }
        if (process.env.ORBIT_DRIVE) {
          const { Drive } = yield* Effect.promise(() => import("@orbit/simulation/frontend"))
          return yield* Drive.create(options, input.app.version)
        }
        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createCliRenderer(options),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
          (renderer) => Effect.sync(() => destroyRenderer(renderer)),
        )
      })
      renderer.setMaxListeners(15)
      if (input.textGuard !== false) guardRendererText(renderer)
      const clipboard = yield* Effect.acquireRelease(
        Effect.sync(() => input.clipboard ?? createTuiClipboard(renderer)),
        (clipboard) =>
          Effect.tryPromise(() => clipboard.dispose()).pipe(
            Effect.catch((error) => Effect.sync(() => log("error", "Failed to dispose TUI clipboard", { error }))),
          ),
      )
      const finalizers = new Set<() => Promise<void>>()
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const results = await Promise.allSettled([...finalizers].reverse().map((finalizer) => finalizer()))
          results
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .forEach((result) => log("error", "Failed to dispose TUI resource", { error: result.reason }))
        }),
      )
      const shutdown = yield* Latch.make()
      const onSighup = () => destroyRenderer(renderer)
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("SIGHUP", onSighup)),
        () => Effect.sync(() => process.off("SIGHUP", onSighup)),
      )
      renderer.once("destroy", () => shutdown.openUnsafe())
      yield* Effect.tryPromise(async () => {
        const mode = handoff?.mode ?? (await renderer.waitForThemeMode(1000)) ?? "dark"
        if (renderer.isDestroyed) return

        await render(() => {
          return (
            <LogProvider log={log}>
              <ExitProvider
                exit={(reason) => {
                  if (renderer.isDestroyed) return
                  exit.reason = reason
                  destroyRenderer(renderer)
                }}
              >
                <EpilogueProvider set={(value) => (exit.epilogue = value)}>
                  <TuiAppProvider value={input.app}>
                    <ErrorBoundary
                      fallback={(error, reset) => (
                        <ClipboardProvider value={clipboard}>
                          <ErrorComponent error={error} reset={reset} mode={mode} />
                        </ClipboardProvider>
                      )}
                    >
                      <TuiPathsProvider
                        value={{
                          cwd: process.cwd(),
                          home: global.home,
                          state: global.state,
                          worktree: global.data + "/worktree",
                        }}
                      >
                        <StorageProvider>
                          <TuiLifecycleProvider
                            value={{
                              add(finalizer) {
                                finalizers.add(finalizer)
                                return () => finalizers.delete(finalizer)
                              },
                            }}
                          >
                            <TuiTerminalEnvironmentProvider
                              value={{
                                platform: process.platform,
                                multiplexer: process.env.TMUX ? "tmux" : process.env.STY ? "screen" : undefined,
                                displayServer: process.env.WAYLAND_DISPLAY
                                  ? "wayland"
                                  : process.env.DISPLAY
                                    ? "x11"
                                    : undefined,
                                variables: input.environment,
                              }}
                            >
                              <TuiStartupProvider
                                value={{
                                  initialRoute: process.env.ORBIT_STORY
                                    ? {
                                        type: "plugin",
                                        id: "orbit.storybook",
                                        name: "storybook",
                                        // ORBIT_STORY=1 opens the index; any other value opens that story.
                                        data:
                                          process.env.ORBIT_STORY === "1"
                                            ? undefined
                                            : { story: process.env.ORBIT_STORY },
                                      }
                                    : process.env.ORBIT_ROUTE
                                      ? JSON.parse(process.env.ORBIT_ROUTE)
                                      : undefined,
                                  skipInitialLoading: Boolean(process.env.ORBIT_FAST_BOOT),
                                }}
                              >
                                <ClipboardProvider value={clipboard}>
                                  <ArgsProvider {...input.args}>
                                    <ConfigProvider
                                      config={config}
                                      keybindings={loaded.keybindings}
                                      service={input.config}
                                      options={{ terminalSuspend: process.platform !== "win32" }}
                                    >
                                      <Keymap.Provider>
                                        <ToastProvider>
                                          <RouteProvider
                                            initialRoute={
                                              input.args.continue
                                                ? {
                                                    type: "session",
                                                    sessionID: "dummy",
                                                  }
                                                : undefined
                                            }
                                          >
                                            <ClientProvider api={api} url={input.server.endpoint.url} service={service}>
                                              <PermissionProvider directory={directory}>
                                                <DataProvider directory={directory}>
                                                  <LocationProvider>
                                                    <SessionTabsProvider>
                                                      <SessionTerminalsProvider>
                                                        <ThemeProvider
                                                          mode={mode}
                                                          source={themeSource}
                                                        >
                                                          <ThemeErrorToast />
                                                          <KeybindingsToast />
                                                          <LocalProvider>
                                                            <PromptStashProvider>
                                                              <DialogProvider>
                                                                <FrecencyProvider>
                                                                  <PromptHistoryProvider>
                                                                    <PromptRefProvider>
                                                                      <EditorContextProvider>
                                                                        <AttentionProvider>
                                                                          <UpdateNotificationProvider
                                                                            updater={input.updater}
                                                                          >
                                                                            <PanelProvider>
                                                                              <TrustProvider directory={cwd}>
                                                                                <ProjectThemes source={themeSource} />
                                                                                <PromptSuggestionProvider>
                                                                                  <PluginProvider
                                                                                    packages={input.packages}
                                                                                    directories={pluginDirectories}
                                                                                  >
                                                                                    <App />
                                                                                  </PluginProvider>
                                                                                </PromptSuggestionProvider>
                                                                              </TrustProvider>
                                                                            </PanelProvider>
                                                                          </UpdateNotificationProvider>
                                                                        </AttentionProvider>
                                                                      </EditorContextProvider>
                                                                    </PromptRefProvider>
                                                                  </PromptHistoryProvider>
                                                                </FrecencyProvider>
                                                              </DialogProvider>
                                                            </PromptStashProvider>
                                                          </LocalProvider>
                                                        </ThemeProvider>
                                                      </SessionTerminalsProvider>
                                                    </SessionTabsProvider>
                                                  </LocationProvider>
                                                </DataProvider>
                                              </PermissionProvider>
                                            </ClientProvider>
                                          </RouteProvider>
                                        </ToastProvider>
                                      </Keymap.Provider>
                                    </ConfigProvider>
                                  </ArgsProvider>
                                </ClipboardProvider>
                              </TuiStartupProvider>
                            </TuiTerminalEnvironmentProvider>
                          </TuiLifecycleProvider>
                        </StorageProvider>
                      </TuiPathsProvider>
                    </ErrorBoundary>
                  </TuiAppProvider>
                </EpilogueProvider>
              </ExitProvider>
            </LogProvider>
          )
        }, renderer)
        if (handoff) {
          renderer.once(CliRenderEvents.FRAME, handoff.complete)
          renderer.requestRender()
        }
      })
      yield* shutdown.await
      return { epilogue: exit.epilogue, reason: exit.reason }
    }),
  )
  const status = exitStatus(result.reason)
  yield* Effect.sync(() => {
    // A trust question about the folder the terminal UI started in, answered with Exit or Escape, ends the process with
    // a status of its own and prints nothing: it is not an error.
    if (status !== undefined) process.exitCode = status
    else if (result.reason !== undefined)
      process.stderr.write((cliErrorMessage(result.reason) ?? errorFormat(result.reason)) + "\n")
    if (result.epilogue) process.stdout.write(result.epilogue + "\n")
  })
})

// The theme provider sits outside the trust provider so that the first paint never waits for the trust read: the
// project's themes are added once the folder the terminal UI started in is trusted, and taken away if that ends.
function ProjectThemes(props: { source: ReturnType<typeof createThemeSource> }) {
  const trust = useTrust()
  createEffect(() => props.source.trust({ trusted: trust.startup.trusted(), root: trust.startup.root() }))
  return null
}

function App() {
  const log = useLog({ component: "app" })
  const app = useTuiApp()
  const startup = useTuiStartup()
  const config = useConfig()
  const devtools = createMemo(() => config.data.debug?.devtools ?? app.channel === "local")
  const route = useRoute()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const dialog = useDialog()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const panels = usePanel()
  const keymap = Keymap.use()
  const event = useEvent()
  const client = useClient()
  const toast = useToast()
  const updater = useUpdateNotification()
  const theme = useTheme()
  const { mode, supports, setMode, locked, lock, unlock, afterPaint } = useThemes()
  const data = useData()
  const location = useLocation()
  const exit = useExit()
  const promptRef = usePromptRef()
  const plugins = usePlugin()
  const trust = useTrust()
  const clipboard = useClipboard()
  const editorContext = useEditorContext()
  const terminalEnvironment = useTuiTerminalEnvironment()
  let paletteTimer: ReturnType<typeof setTimeout> | undefined
  const afterFrame = () => {
    // The native writer can still be flushing the frame when FRAME fires. Keep OSC probes behind visible app output.
    paletteTimer = setTimeout(afterPaint, 50)
  }
  onMount(() => renderer.once(CliRenderEvents.FRAME, afterFrame))
  onCleanup(() => {
    renderer.off(CliRenderEvents.FRAME, afterFrame)
    if (paletteTimer) clearTimeout(paletteTimer)
  })
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    if (route.data.type !== "session") return
    const session = data.session.get(route.data.sessionID)
    if (!session) return
    if (data.session.creating(session.id)) return
    if (terminalEnvironment.variables === undefined) return
    void client.api.session
      .environment({ sessionID: session.id, variables: terminalEnvironment.variables })
      .catch(toast.error)
  })
  const [layout, updateLayout] = useStorage().store<{ verticalTabsWidth?: number }>("layout", {
    initial: { verticalTabsWidth: SESSION_SIDEBAR_WIDTH },
  })
  const tabsResize = createPaneResize({
    value: () => layout.verticalTabsWidth ?? SESSION_SIDEBAR_WIDTH,
    defaultValue: () => SESSION_SIDEBAR_WIDTH,
    clamp: (width) => clampSessionTabsWidth(width, dimensions().width),
    fromMouse: (event) => event.x + 1,
    contains: (event, width) => event.x >= width - 1 && event.x <= width,
    onCommit: (width) => {
      void updateLayout((draft) => {
        draft.verticalTabsWidth = width
      }).catch((error) => console.error("Failed to persist TUI layout", error))
    },
  })
  const [openSessions, setOpenSessions] = createSignal<SessionInfo[]>([])
  // Toast once when an MCP server enters a failed or needs-auth state so the user knows to act,
  // without having to open the status panel. Tracking the last alerted status avoids re-toasting
  // the same problem on every refresh while still re-alerting if the state changes.
  const mcpAlerted: Record<string, string> = {}
  createEffect(() => {
    for (const server of data.location.mcp.server.list() ?? []) {
      const status = server.status
      if (status.status !== "failed" && status.status !== "needs_auth") {
        delete mcpAlerted[server.name]
        continue
      }
      if (mcpAlerted[server.name] === status.status) continue
      mcpAlerted[server.name] = status.status
      if (status.status === "needs_auth")
        toast.show({
          variant: "warning",
          title: "MCP server needs authentication",
          message: `Connect "${server.name}" to use its tools.`,
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
      else
        toast.show({
          variant: "error",
          title: `MCP server failed: ${server.name}`,
          message: "Run /mcps to view details.",
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
    }
  })

  const copyOnSelectEnabled = () =>
    (config.data.terminal?.copy ?? (process.platform === "win32" ? "manual" : "select")) === "select"

  // Selection copy/dismiss must precede both app bindings and the terminal pane's raw key forwarding.
  const offSelectionKeys = keymap.intercept(
    "key",
    ({ event }) => {
      Selection.handleSelectionKey(renderer, toast, event, clipboard, copyOnSelectEnabled())
    },
    { priority: 101 },
  )
  onCleanup(() => {
    offSelectionKeys()
  })

  // Wire up console copy-to-clipboard via opentui's onCopySelection callback
  renderer.console.onCopySelection = async (text: string) => {
    if (!text || text.length === 0) return

    await clipboard
      .write(text)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)

    renderer.clearSelection()
  }
  const terminalTitleEnabled = () => config.data.terminal?.title ?? true
  const pasteSummaryEnabled = () => config.data.prompt?.paste !== "full"
  const tabsVertical = () =>
    config.data.tabs.layout === "vertical" && sessionTabsFitVertically(dimensions().width, tabsResize.size())
  const tabsAvailable = () => sessionTabs.enabled() && sessionTabs.tabs().length > 0 && route.data.type !== "plugin"
  const fullscreenPanel = () =>
    route.data.type === "session" &&
    panels.current()?.sessionID === route.data.sessionID &&
    panels.presentation() === "fullscreen"
  const tabsVisible = () => tabsAvailable() && !fullscreenPanel()
  const verticalTabsVisible = () => tabsVisible() && tabsVertical()

  // Measure the prospective split layout, even while full-screen hides the tabs.
  createEffect(() => panels.setWidth(dimensions().width - (tabsAvailable() && tabsVertical() ? tabsResize.size() : 0)))
  createEffect(() => {
    const current = panels.current()
    if (!current || (route.data.type === "session" && route.data.sessionID === current.sessionID)) return
    panels.close()
  })

  createEffect(() => {
    renderer.useMouse = config.data.mouse
  })

  let active: { id: string; title?: string } | undefined
  // Update terminal window title based on current route and session
  createEffect(() => {
    const session = route.data.type === "session" ? data.session.get(route.data.sessionID) : undefined
    if (session) active = { id: session.id, title: session.title }
    if (!terminalTitleEnabled()) return

    if (route.data.type === "home") {
      renderer.setTerminalTitle("Orbit")
      return
    }

    if (route.data.type === "session") {
      const sessionID = route.data.sessionID
      // The same requests the session view draws: the session and its descendants, plus global forms for its location.
      const family = [sessionID, ...data.session.family(sessionID).filter((id) => id !== sessionID)]
      const waiting =
        family.some(
          (id) => (data.session.permission.list(id)?.length ?? 0) + (data.session.form.list(id)?.length ?? 0) > 0,
        ) || (data.session.form.list("global", session?.location)?.length ?? 0) > 0
      const activity = waiting ? "needs input" : data.session.status(sessionID) === "running" ? "working" : undefined
      const title = session?.title
      renderer.setTerminalTitle(terminalTitle(!title || isFallbackTitle(title) ? undefined : title, activity))
      return
    }

    if (route.data.type === "plugin") {
      renderer.setTerminalTitle(terminalTitle(route.data.name))
    }
  })

  const args = useArgs()
  const startupPrompt = args.prompt ? { text: args.prompt, files: [], agents: [], pasted: [] } : undefined
  onMount(() => {
    batch(() => {
      if (args.agent) local.agent.set(args.agent)
      // local.tsx applies a valid `provider/model#variant` itself, once the catalog has loaded.
      const launch = args.model && Model.parse(args.model.split("#", 2)[0])
      if (launch && (!launch.providerID || !launch.modelID))
        toast.show({
          variant: "warning",
          message: `Invalid model format: ${args.model}`,
          duration: 3000,
        })
      if (args.sessionID && !args.fork) {
        route.navigate({
          type: "session",
          sessionID: args.sessionID,
          initialPrompt: startupPrompt,
        })
      }
      if (args.sessionID && args.fork) local.permission.modeState.fork(args.sessionID)
      // A list closed without a pick leaves the launch on home, where it works now.
      if (args.resume !== undefined)
        dialog.replace(() => <DialogSessionList initialSearch={args.resume} />, () => args.opened())
    })
  })

  let continued = false
  createEffect(() => {
    if (continued || !args.continue) return
    continued = true
    const location = data.location.default()
    void client.api.session
      .list({
        limit: 1,
        order: "desc",
        parentID: null,
        directory: location.directory,
      })
      .then((response) => {
        const match = response.data[0]?.id
        // With no session to continue, the launch works on home.
        if (!match) return args.opened()
        if (args.fork) return local.permission.modeState.fork(match)
        route.navigate({
          type: "session",
          sessionID: match,
          initialPrompt: local.permission.modeState.carried() ?? startupPrompt,
        })
      })
      .catch((error) => {
        args.opened()
        toast.error(error)
      })
  })

  // The session the launch opens came into view (not the placeholder `--continue` shows until it finds one): a session
  // that is not found leaves it for home, where it works now.
  createEffect(() => {
    if (route.data.type === "session" && !(args.continue && route.data.sessionID === "dummy")) args.opened()
  })

  // Forks the session `-s` names, or the one `--continue` found, once the start's decision about the folder that session
  // works in lets it (`forking`, §2a.4): a launch that the warning or the could-not-read question holds shows home in that
  // folder meanwhile, and "No, exit" leaves no fork behind. The fork takes what a person sent on that home into its input.
  // A fork that fails leaves the launch on home, where it works now.
  let forked = false
  createEffect(() => {
    const id = local.permission.modeState.forking()
    if (forked || !id) return
    forked = true
    void client.api.session
      .fork({ sessionID: id })
      .then((result) => {
        const prompt = local.permission.modeState.carried() ?? startupPrompt
        local.permission.modeState.forked()
        route.navigate({ type: "session", sessionID: result.id, initialPrompt: prompt })
      })
      .catch((error) => {
        local.permission.modeState.unfork()
        args.opened()
        toast.error(error)
      })
  })

  const connected = useConnected()
  const appCommands = createMemo(() =>
    [
      {
        name: COMMAND_PALETTE_COMMAND,
        title: "Show command palette",
        category: "System",
        palette: undefined,
        run: () => {
          dialog.replace(() => <CommandPaletteDialog linked={editorContext.connected} />)
        },
      },
      {
        name: "session.list",
        title: "Switch session",
        category: "Session",
        suggested: data.session.list().length > 0,
        slash: { name: "sessions", aliases: ["resume", "continue"] },
        run: () => {
          dialog.replace(() => <DialogSessionList />)
        },
      },
      {
        name: "session.new",
        title: "New session",
        suggested: route.data.type === "session",
        category: "Session",
        slash: { name: "new" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "session.clear",
        title: "Clear session",
        category: "Session",
        slash: { name: "clear" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          sessionTabs.close()
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "open.menu",
        title: "Open session or project",
        category: "Session",
        slash: { name: "open", aliases: ["projects", "project"] },
        run: () => {
          if (dialog.key === DialogOpenKey) return
          dialog.replace(() => <DialogOpen sessions={openSessions()} onLoad={setOpenSessions} />, undefined, {
            key: DialogOpenKey,
            size: "large",
          })
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `session.quick_switch.${i + 1}`,
        title: `Switch to session in quick slot ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: () => !sessionTabs.enabled(),
        run: () => local.session.quickSwitch(i + 1),
      })),
      {
        name: "session.tab.next",
        title: "Next tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(1),
      },
      {
        name: "session.tab.previous",
        title: "Previous tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(-1),
      },
      {
        name: "session.tab.next_unread",
        title: "Next unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(1),
      },
      {
        name: "session.tab.previous_unread",
        title: "Previous unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(-1),
      },
      {
        name: "session.tab.close",
        title: "Close tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.close(),
      },
      {
        name: "session.tab.reopen",
        title: "Reopen closed tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.reopen(),
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `session.tab.select.${i + 1}`,
        title: `Switch to tab ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.selectIndex(i),
      })),
      {
        name: "model.list",
        title: "Switch model",
        suggested: true,
        category: "Agent",
        slash: { name: "models", aliases: ["model"] },
        run: () => {
          dialog.replace(() => <DialogModel />)
        },
      },
      {
        name: "model.cycle_recent",
        title: "Model cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(1)
        },
      },
      {
        name: "model.cycle_recent_reverse",
        title: "Model cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(-1)
        },
      },
      {
        name: "model.cycle_favorite",
        title: "Favorite cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(1)
        },
      },
      {
        name: "model.cycle_favorite_reverse",
        title: "Favorite cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(-1)
        },
      },
      {
        name: "agent.list",
        title: "Switch agent",
        category: "Agent",
        slash: { name: "agents" },
        run: () => {
          dialog.replace(() => <DialogAgent />)
        },
      },
      {
        name: "memory.list",
        title: "Memory files",
        category: "Agent",
        slash: { name: "memory" },
        run: () => {
          // Paths are long, so the dialog takes the large width.
          dialog.replace(() => <DialogMemory />, undefined, { size: "large" })
        },
      },
      {
        name: "mcp.list",
        title: "MCP servers",
        category: "Agent",
        slash: { name: "mcps", aliases: ["mcp"] },
        run: () => {
          dialog.replace(() => <DialogMcp />)
        },
      },
      {
        name: "flow.runs",
        title: "Orbit Flow runs",
        category: "Agent",
        slash: { name: "runs" },
        run: () => {
          dialog.replace(() => <DialogFlowRuns />)
        },
      },
      {
        name: "agent.map",
        title: "Agent map",
        category: "Agent",
        slash: { name: "map" },
        enabled: () => route.data.type === "session",
        run: () => {
          if (route.data.type !== "session") return
          const sessionID = route.data.sessionID
          dialog.replace(() => <DialogAgentMap sessionID={sessionID} />)
        },
      },
      {
        name: "output.style",
        title: "Output style",
        category: "Agent",
        slash: { name: "output-style" },
        run: () => {
          dialog.replace(() => <DialogOutputStyle />)
        },
      },
      {
        name: "session.context",
        title: "Context window",
        category: "Session",
        slash: { name: "context" },
        enabled: () => route.data.type === "session",
        run: () => {
          if (route.data.type !== "session") return
          const sessionID = route.data.sessionID
          dialog.replace(() => <DialogContext sessionID={sessionID} />, undefined, { size: "large" })
        },
      },
      {
        name: "session.cost",
        title: "Cost and usage",
        category: "Session",
        slash: { name: "cost", aliases: ["usage"] },
        enabled: () => route.data.type === "session",
        run: () => {
          if (route.data.type !== "session") return
          const sessionID = route.data.sessionID
          dialog.replace(() => <DialogCost sessionID={sessionID} />)
        },
      },
      {
        name: "session.todos",
        title: "Session plan",
        category: "Session",
        slash: { name: "todos" },
        run: () => {
          const sessionID = route.data.type === "session" ? route.data.sessionID : undefined
          dialog.replace(() => <DialogTodos sessionID={sessionID} />)
        },
      },
      {
        name: "permission.mode.cycle",
        title: "Cycle the permission mode",
        category: "Session",
        run: () => {
          if (route.data.type === "home") return local.permission.cycle()
          if (route.data.type !== "session") return
          const id = route.data.sessionID
          if ([id, ...data.session.family(id)].some((session) => data.session.permission.list(session)?.length)) return
          local.permission.cycle()
        },
      },
      {
        name: "agent.cycle",
        title: "Agent cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(1)
        },
      },
      {
        name: "variant.cycle",
        title: "Variant cycle",
        category: "Agent",
        run: () => {
          local.model.variant.cycle()
        },
      },
      {
        name: "variant.list",
        title: "Switch model variant",
        category: "Agent",
        palette: local.model.variant.list().length === 0 ? undefined : (true as const),
        slash: { name: "variants", aliases: ["thinking", "effort"] },
        run: () => {
          if (local.model.variant.list().length === 0) {
            return toast.show({
              title: "No variants available",
              message: "The current model does not support any variants.",
              variant: "info",
            })
          }
          dialog.replace(() => <DialogVariant />)
        },
      },
      {
        name: "agent.cycle.reverse",
        title: "Agent cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(-1)
        },
      },
      {
        name: "provider.connect",
        title: "Connect an integration",
        suggested: !connected(),
        slash: { name: "connect" },
        run: () => {
          dialog.replace(() => (
            <DialogIntegration
              onConnected={(providerID) => dialog.replace(() => <DialogModel providerID={providerID} />)}
            />
          ))
        },
        category: "Integration",
      },
      {
        name: "orbit.settings",
        title: "Open settings",
        suggested: true,
        slash: { name: "settings", aliases: ["config"] },
        run: () => {
          dialog.replace(() => <DialogConfig linked={editorContext.connected} />)
        },
        category: "System",
      },
      {
        name: "ide.connect",
        title: "Connect to an editor",
        slash: { name: "ide", arguments: true as const },
        category: "System",
        run: async (input: string | undefined) => {
          const argument = input?.trim()
          if (argument && argument !== "open") {
            toast.show({
              variant: "error",
              message: "Use /ide to choose an editor, or /ide open to open this folder in one.",
            })
            return
          }
          const session = route.data.type === "session" ? data.session.get(route.data.sessionID) : undefined
          const directory = session?.location.directory ?? location.ref?.directory ?? data.location.default().directory
          const windows = editorContext.list()
          if (argument === "open") {
            if (windows.matched.length === 0) {
              toast.show({
                variant: "info",
                message: "No editor with the Orbit extension has this folder open. Install the extension and open the folder in the editor.",
              })
              return
            }
            dialog.replace(() => (
              <DialogIdeOpen
                windows={windows.matched}
                directory={directory}
                onCancel={() => {
                  dialog.clear()
                  toast.show({ variant: "info", message: "Nothing was opened." })
                }}
                onSelect={async (chosen) => {
                  dialog.clear()
                  const program = CompatEditors.program(chosen.name)
                  if (!program) {
                    toast.show({
                      variant: "info",
                      message: `Orbit cannot start ${plain(chosen.name)}. Open ${plain(directory)} in it yourself.`,
                    })
                    return
                  }
                  const result = await runProgram(program, [directory], directory)
                  if (result.type === "exit" && result.code === 0) {
                    toast.show({ variant: "success", message: `Opened ${plain(directory)} in ${plain(chosen.name)}.` })
                    return
                  }
                  toast.show({
                    variant: "error",
                    message: `Could not open ${plain(directory)} in ${plain(chosen.name)}. Open it yourself.`,
                  })
                }}
              />
            ))
            return
          }
          dialog.replace(() => (
            <DialogIde
              windows={windows}
              directory={directory}
              inEditor={editorPort(process.env) !== undefined || process.env.TERM_PROGRAM === "vscode"}
              onCancel={() => {
                dialog.clear()
                toast.show({ variant: "info", message: "No editor was chosen." })
              }}
              onSelect={async (port) => {
                dialog.clear()
                if (port === undefined) {
                  const name = plain(editorContext.server()?.name ?? "") || undefined
                  editorContext.disconnect()
                  toast.show({
                    variant: "info",
                    message: name ? `Disconnected from ${name}.` : "No editor was chosen.",
                  })
                  return
                }
                const name = plain(windows.matched.find((item) => item.port === port)?.name ?? "the editor")
                toast.show({ variant: "info", message: `Connecting to ${name}…` })
                const result = await editorContext.connect(port)
                toast.show(
                  result === "connected"
                    ? { variant: "success", message: `Connected to ${name}.` }
                    : {
                        variant: "error",
                        message: result === "timeout" ? `Timed out connecting to ${name}.` : `Could not connect to ${name}.`,
                      },
                )
              }}
            />
          ))
        },
      },
      {
        name: "terminal.setup",
        title: "Set up Shift+Enter for newlines",
        slash: { name: "terminal-setup" },
        run: () =>
          runTerminalSetup({
            env: process.env,
            platform: process.platform,
            capabilities: renderer.capabilities,
            newlineKeys: config.data.keybinds
              .get("input.newline")
              .map((item) => (typeof item.key === "string" ? item.key : stringifyKeyStroke(item.key)))
              .join(", "),
            dialog,
            toast,
            copy: (text) => clipboard.write(text),
          }),
        category: "System",
      },
      {
        name: "prompt.vim.toggle",
        title: "Toggle Vim keys in the prompt",
        slash: { name: "vim" },
        run: async () => {
          dialog.clear()
          const info = await config
            .update((draft) => {
              draft.prompt ??= {}
              draft.prompt.vim = draft.prompt.vim !== true
            })
            .catch((error: unknown) => void toast.error(error))
          if (!info) return
          toast.show({
            variant: "info",
            message:
              info.prompt?.vim === true
                ? "Vim keys are on. Escape switches between insert and normal mode."
                : "Vim keys are off. The standard line-editing keys apply.",
          })
        },
        category: "System",
      },
      {
        name: "keybindings.open",
        title: "Edit keybindings",
        slash: { name: "keybindings" },
        run: async () => {
          dialog.clear()
          const file = config.path ? KeybindingsFile.locate(config.path) : undefined
          if (!file) {
            toast.show({ variant: "warning", message: "This session has no keybindings file." })
            return
          }
          await editKeybindings({ file, renderer, toast })
        },
        category: "System",
      },
      {
        name: "orbit.status",
        title: "View status",
        slash: { name: "status" },
        run: () => {
          dialog.replace(() => <DialogStatus />)
        },
        category: "System",
      },
      ...(updater.open
        ? [
            {
              name: "orbit.update",
              title: "Update Orbit",
              slash: { name: "update" },
              run: () => updater.open?.("manual"),
              category: "System",
            },
          ]
        : []),
      {
        name: "server.pair",
        title: "Pair device",
        slash: { name: "pair", aliases: ["web"] },
        run: () => {
          dialog.replace(() => <DialogPair />)
        },
        category: "System",
      },
      ...(client.restart
        ? [
            {
              name: "service.restart",
              title: "Restart service",
              slash: { name: "restart" },
              run: async () => {
                const restart = client.restart
                if (!restart) return
                dialog.clear()
                toast.show({ variant: "info", message: "Restarting service…", duration: 30000 })
                // restart resolves once the replacement service is healthy; the
                // event stream reattaches through the reconnect loop.
                await restart()
                  .then(() => toast.show({ variant: "success", message: "Service restarted" }))
                  .catch(toast.error)
              },
              category: "System",
            },
          ]
        : []),
      {
        name: "location.reload",
        title: "Reload configuration",
        slash: { name: "reload", aliases: ["reload-plugins"] },
        run: async () => {
          dialog.clear()
          toast.show({ variant: "info", message: "Reloading configuration…", duration: 30000 })
          await client.api.location
            .reload()
            .then(() => {
              toast.show({ variant: "success", message: "Configuration reloaded" })
            })
            .catch(toast.error)
        },
        category: "System",
      },
      {
        name: "location.trust",
        title: "Trust this folder",
        slash: { name: "trust" },
        // Only while the folder holds something back that trusting it would turn on.
        enabled: trust.held,
        run: trust.open,
        category: "System",
      },
      {
        name: "orbit.debug",
        title: "View debug info",
        slash: { name: "debug" },
        run: () => {
          dialog.replace(() => <DialogDebug />)
        },
        category: "System",
      },
      {
        name: "theme.switch",
        title: "Switch theme",
        slash: { name: "themes" },
        run: () => {
          dialog.replace(() => <DialogThemeList />)
        },
        category: "System",
      },
      {
        name: "theme.switch_mode",
        title: mode() === "dark" ? "Switch to light mode" : "Switch to dark mode",
        palette: undefined,
        enabled: () => supports(mode() === "dark" ? "light" : "dark"),
        run: () => {
          setMode(mode() === "dark" ? "light" : "dark")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "theme.mode.lock",
        title: locked() ? "Unlock theme mode" : "Lock theme mode",
        palette: undefined,
        run: () => {
          if (locked()) unlock()
          else lock()
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "help.show",
        title: "Help",
        slash: { name: "help" },
        run: () => {
          dialog.replace(() => <DialogHelp />)
        },
        category: "System",
      },
      {
        name: "app.exit",
        title: "Exit the app",
        slash: { name: "exit", aliases: ["quit", "q"] },
        run: () => exit(),
        category: "System",
      },
      {
        name: "app.debug",
        title: "Toggle debug panel",
        category: "System",
        palette: undefined,
        run: () => {
          renderer.toggleDebugOverlay()
          dialog.clear()
        },
      },
      {
        name: "app.console",
        title: "Toggle console",
        category: "System",
        run: () => {
          renderer.console.toggle()
          dialog.clear()
        },
      },
      {
        name: "terminal.suspend",
        title: "Suspend terminal",
        category: "System",
        palette: undefined,
        enabled: process.platform !== "win32",
        run: () => {
          renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
      {
        name: "terminal.title.toggle",
        title: terminalTitleEnabled() ? "Disable terminal title" : "Enable terminal title",
        category: "System",
        palette: undefined,
        run: () => {
          const next = !terminalTitleEnabled()
          if (!next) renderer.setTerminalTitle("")
          void config
            .update((draft) => {
              draft.terminal = { ...draft.terminal, title: next }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.animations",
        title: (config.data.animations ?? true) ? "Disable animations" : "Enable animations",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.animations = !(config.data.animations ?? true)
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.file_context",
        title: (config.data.prompt?.editor ?? true) ? "Disable file context" : "Enable file context",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, editor: !(config.data.prompt?.editor ?? true) }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.diffwrap",
        title: (config.data.diffs?.wrap ?? "word") === "word" ? "Disable diff wrapping" : "Enable diff wrapping",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.diffs = {
                ...draft.diffs,
                wrap: (config.data.diffs?.wrap ?? "word") === "word" ? "none" : "word",
              }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.paste_summary",
        title: pasteSummaryEnabled() ? "Disable paste summary" : "Enable paste summary",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, paste: pasteSummaryEnabled() ? "full" : "compact" }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
    ].map(
      ({ name, category, ...command }) =>
        ({
          id: name,
          group: category,
          bind: false,
          palette: true as const,
          ...command,
        }) satisfies KeymapCommand,
    ),
  )

  Keymap.createLayer(() => ({
    context: "global",
    mode: "global",
    commands: appCommands(),
  }))

  Keymap.createLayer(() => ({
    context: "global",
    bindings: appBindingCommands,
  }))

  Keymap.createLayer(() => ({
    context: "global",
    mode: "global",
    bindings: appGlobalBindingCommands,
  }))

  Keymap.createLayer(() => ({
    context: "global",
    mode: "global",
    enabled: sessionTabs.enabled,
    bindings: sessionTabBindingCommands,
  }))

  Keymap.createLayer(() => ({
    context: "global",
    mode: "global",
    enabled: () => !sessionTabs.enabled(),
    bindings: pinnedSessionBindingCommands,
  }))

  Keymap.createLayer(() => ({
    context: "global",
    enabled: () => {
      const current = promptRef.current
      if (!current?.focused) return true
      return current.current.text === ""
    },
    bindings: ["app.exit"],
  }))

  event.on("tui.command.execute", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    keymap.dispatch(evt.data.command)
  })

  event.on("tui.toast.show", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    toast.show({
      title: evt.data.title,
      message: evt.data.message,
      variant: evt.data.variant,
      duration: evt.data.duration,
    })
  })

  event.on("tui.session.select", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    route.navigate({
      type: "session",
      sessionID: evt.data.sessionID,
    })
  })

  event.on("session.moved", (evt) => {
    setOpenSessions((sessions) =>
      sessions.map((session) => (session.id !== evt.data.sessionID ? session : moveOpenSession(session, evt))),
    )
  })

  event.on("session.deleted", (evt) => {
    setOpenSessions((sessions) => sessions.filter((session) => session.id !== evt.data.sessionID))
    if (route.data.type === "session" && route.data.sessionID === evt.data.sessionID) {
      const title = active?.id === evt.data.sessionID ? active.title : undefined
      route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: title ? `Session "${plain(title)}" was deleted` : "The current session was deleted",
      })
    }
  })

  // Suppress the full-screen overlay for transient startup and event-stream retry states.
  // Initial connection gets a longer grace period; retries surface more quickly.
  const [showReconnecting, setShowReconnecting] = createSignal(false)
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    const status = client.connection.status()
    if (status === "connected") {
      setShowReconnecting(false)
      return
    }
    reconnectTimer = setTimeout(
      () => {
        reconnectTimer = undefined
        setShowReconnecting(true)
      },
      status === "reconnecting" ? 1000 : 5000,
    ).unref()
  })
  onCleanup(() => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      backgroundColor={theme.background.base}
      onMouseDown={(evt) => {
        if (copyOnSelectEnabled()) return
        if (evt.button !== MouseButton.RIGHT) return

        if (!Selection.copy(renderer, toast, clipboard)) return
        evt.preventDefault()
        evt.stopPropagation()
      }}
      onMouseUp={
        copyOnSelectEnabled() ? (event) => Selection.copyOnSelectRelease(event, renderer, toast, clipboard) : undefined
      }
    >
      <box
        flexGrow={1}
        minHeight={0}
        flexDirection="row"
        position="relative"
        onMouseDrag={tabsResize.onMouseDrag}
        onMouseDragEnd={tabsResize.onMouseDragEnd}
        onMouseUp={tabsResize.onMouseUp}
      >
        <Show when={verticalTabsVisible()}>
          <SessionTabs orientation="vertical" width={tabsResize.size()} />
        </Show>
        <box flexGrow={1} minWidth={0} flexDirection="column">
          <Show when={plugins.ready()}>
            <box flexGrow={1} minHeight={0} flexDirection="column">
              <Show when={route.data.type !== "plugin"}>
                <Banner />
              </Show>
              <Show when={tabsVisible() && !tabsVertical()}>
                <SessionTabs />
              </Show>
              <Switch>
                <Match when={route.data.type === "home"}>
                  <Home />
                </Match>
                <Match when={route.data.type === "session"}>
                  <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
                    {(sessionID) => (
                      <SessionFrame
                        sessionID={sessionID}
                        verticalTabsWidth={verticalTabsVisible() ? tabsResize.size() : 0}
                      />
                    )}
                  </Show>
                </Match>
                <Match when={route.data.type === "plugin"}>
                  <PluginRoute
                    fallback={(id, name) => (
                      <PluginRouteMissing id={id} name={name} onHome={() => route.navigate({ type: "home" })} />
                    )}
                  />
                </Match>
              </Switch>
            </box>
            <Slot path="app" />
          </Show>
        </box>
        <Show when={verticalTabsVisible()}>
          <PaneResizeHandle resize={tabsResize} left={tabsResize.size() - 1} />
        </Show>
      </box>
      <Show when={devtools() && !(route.data.type === "plugin" && route.data.id === "orbit.stats")}>
        <DevToolsBar />
      </Show>
      <Show when={!startup.skipInitialLoading}>
        <StartupLoading ready={plugins.ready} />
      </Show>
      <Show when={showReconnecting()}>
        <Reconnecting managed={client.restart !== undefined} />
      </Show>
      <MigrationOverlay />
      <Toast />
    </box>
  )
}
