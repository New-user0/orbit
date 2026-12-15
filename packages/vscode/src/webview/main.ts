import {
  modeNames,
  type Check,
  type FileChange,
  type FromView,
  type Item,
  type ModeView,
  type Model,
  type Todo,
  type ToView,
  type TrustView,
  type WorkflowAgent,
  type Workspace,
} from "../protocol.js"
import { body, plain } from "@orbit/flow/plain"
import { answeredLabel, approvalCard } from "./approval.js"
import { agentsOf, chips, describe, duration, phases, rearms, segments, tokens } from "./present.js"
import { legacyToolName } from "../tool-name.js"

// Runs inside the webview. Every string from the model or the server is set as text, never parsed as HTML.
declare function acquireVsCodeApi(): { postMessage(message: FromView): void }

const vscode = acquireVsCodeApi()
const SPIN = ["◜", "◝", "◞", "◟"]

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const state = {
  busy: false,
  // Whether the extension's event stream is connected. A run shown as busy while it is not may have ended meanwhile.
  connection: "open" as "open" | "lost",
  // The session's history did not load, so nothing is sent until the mode button's retry loads it.
  unloaded: false,
  // The permission mode as the extension last reported it; nothing is shown until it has.
  mode: undefined as ModeView | undefined,
  models: [] as ReadonlyArray<Model>,
  model: "",
  workspace: { folder: "" } as Workspace,
  // What the person clicked on the chips; undefined keeps each chip's default.
  toggled: {} as { file?: boolean; problems?: boolean },
  // The file chip hides after a send, until the editor reports another file or selection.
  sent: false,
  checks: [] as ReadonlyArray<Check>,
  status: "",
  tick: 0,
  started: false,
}

const app = document.getElementById("app") ?? document.body
// Shown above the conversation while the folder is untrusted and holds something back.
const banner = element("div", "trust")
banner.hidden = true
const scroll = element("div", "scroll")
const column = element("div", "column")
scroll.append(column)
const empty = element("div", "empty")
const busy = element("div", "busy")
const lost = element("div", "busy", "Lost the connection to Orbit. Reconnecting…")
column.append(empty)

const menu = element("div", "menu")
menu.hidden = true
const modeMenu = element("div", "menu")
modeMenu.hidden = true
const map = element("div", "menu map")
map.hidden = true
const composer = element("div", "composer")
const input = element("textarea", "input")
input.rows = 2
const bar = element("div", "bar")
const chipRow = element("span", "chips")
const agentsChip = element("button", "pick agents")
agentsChip.type = "button"
agentsChip.title = "Agent map"
const modeButton = element("button", "pick")
modeButton.type = "button"
const modelButton = element("button", "pick")
modelButton.type = "button"
const sendButton = element("button", "round primary", "↑")
sendButton.type = "button"
sendButton.title = "Send"
const stopButton = element("button", "round", "■")
stopButton.type = "button"
stopButton.title = "Stop"
bar.append(chipRow, element("span", "spacer"), agentsChip, modeButton, modelButton, sendButton, stopButton)
// Says why the composer sends nothing while the session's history is not loaded.
const unloaded = element(
  "div",
  "composer-note",
  "This session's history did not load, so nothing can be sent to it. Click “Mode not read ↻” to load it again.",
)
composer.append(input, bar)
app.append(banner, scroll, menu, modeMenu, map, composer)

const nodes = new Map<string, HTMLElement>()
const items = new Map<string, Item>()
const open = new Set<string>()
const folded = new Set<string>()
let plan: HTMLElement | undefined

function submit() {
  const text = input.value.trim()
  // The text stays in the field, to send once the session has loaded.
  if (!text || state.unloaded) return
  const shown = chips(state.workspace, state.toggled).filter((item) => item.on && (item.kind !== "file" || !state.sent))
  vscode.postMessage({
    type: "send",
    text,
    file: shown.some((item) => item.kind === "file"),
    problems: shown.some((item) => item.kind === "problems"),
  })
  input.value = ""
  // The editor state went with this message: the file chip waits for the editor to report a change, and problems are
  // asked for again.
  state.sent = true
  state.toggled = {}
  state.started = true
  paint()
}

input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return
  event.preventDefault()
  submit()
})
sendButton.addEventListener("click", submit)
stopButton.addEventListener("click", () => vscode.postMessage({ type: "stop" }))
modeButton.addEventListener("click", () => {
  // In its error state the button reads the mode again, and there is no menu to open.
  if (state.mode === "failed") return vscode.postMessage({ type: "modeRetry" })
  if (typeof state.mode !== "object") return
  modeMenu.hidden = !modeMenu.hidden
  menu.hidden = true
  paintModes(state.mode)
})
modelButton.addEventListener("click", () => {
  menu.hidden = !menu.hidden
  modeMenu.hidden = true
  paintMenu()
})
agentsChip.addEventListener("click", () => {
  map.hidden = !map.hidden
  menu.hidden = true
  if (!map.hidden) paintMap()
})
document.addEventListener("click", (event) => {
  const target = event.target as Node
  if (!menu.hidden && !menu.contains(target) && target !== modelButton) menu.hidden = true
  if (!modeMenu.hidden && !modeMenu.contains(target) && target !== modeButton) modeMenu.hidden = true
  if (!map.hidden && !map.contains(target) && !agentsChip.contains(target)) map.hidden = true
})

window.addEventListener("message", (event: MessageEvent<ToView>) => {
  const message = event.data
  switch (message.type) {
    case "reset":
      nodes.clear()
      items.clear()
      open.clear()
      folded.clear()
      map.hidden = true
      plan = undefined
      state.started = false
      state.sent = false
      state.toggled = {}
      column.replaceChildren(empty)
      return paint()
    case "busy":
      state.busy = message.busy
      return paint()
    case "connection":
      state.connection = message.state
      return paint()
    case "history":
      state.unloaded = message.failed
      return paint()
    case "status":
      state.status = message.text
      return paint()
    case "setup":
      state.checks = message.checks
      return paint()
    case "workspace": {
      // Another file, or a selection made, changed or cleared, brings the file chip back in its default state.
      if (rearms(state.workspace, message.workspace)) {
        state.sent = false
        state.toggled = { ...state.toggled, file: undefined }
      }
      state.workspace = message.workspace
      return paint()
    }
    case "mode":
      // The modes on offer may have changed, so an open menu closes.
      state.mode = message.view
      modeMenu.hidden = true
      return paint()
    case "trust":
      return paintTrust(message.trust)
    case "title":
      return
    case "models":
      state.models = message.models
      state.model = message.selected ?? ""
      return paint()
    case "plan":
      return renderPlan(message.todos)
    case "item":
      return render(message.item)
    case "remove":
      // A tool card goes from `items` too, so the agent map, its chip and the workflow redraw no longer read it.
      nodes.get(message.id)?.remove()
      nodes.delete(message.id)
      items.delete(message.id)
      paint()
      if (!map.hidden) paintMap()
      return
  }
})

setInterval(() => {
  if (!state.busy) return
  state.tick++
  // Running workflows show elapsed seconds; redraw them about once a second.
  if (state.tick % 7 === 0)
    items.forEach((item) => {
      if (item.type === "tool" && legacyToolName(item.name) === "workflow" && item.status === "running") replace(item)
    })
  if (state.tick % 7 === 0 && !map.hidden) paintMap()
  const spinner = busy.querySelector(".spin")
  if (spinner) spinner.textContent = SPIN[state.tick % SPIN.length]
  document.querySelectorAll(".tool.running .glyph, .todo.in_progress .glyph").forEach((node) => {
    node.textContent = SPIN[state.tick % SPIN.length]
  })
}, 150)

function render(item: Item) {
  state.started = true
  empty.remove()
  // The plan has its own card, kept where the first plan update appeared.
  if (item.type === "tool" && legacyToolName(item.name) === "todo") {
    if (!plan) {
      plan = element("div", "plan")
      column.append(plan)
    }
    return paint()
  }
  items.set(item.id, item)
  const next = build(item)
  const current = nodes.get(item.id)
  if (current) current.replaceWith(next)
  else column.append(next)
  nodes.set(item.id, next)
  paint()
  if (!map.hidden) paintMap()
  scroll.scrollTop = scroll.scrollHeight
}

function renderPlan(todos: ReadonlyArray<Todo>) {
  if (!plan) {
    plan = element("div", "plan")
    empty.remove()
    column.append(plan)
  }
  const done = todos.filter((todo) => todo.status === "completed").length
  const head = element("div", "plan-head")
  head.append(element("span", "grow", "To-dos"), element("span", undefined, `${done} of ${todos.length}`))
  const progress = element("div", "progress")
  const fill = element("div", "fill")
  fill.style.width = `${todos.length === 0 ? 0 : Math.round((done / todos.length) * 100)}%`
  progress.append(fill)
  plan.replaceChildren(
    head,
    progress,
    ...todos.map((todo) => {
      const row = element("div", `todo ${todo.status}`)
      const glyph = todo.status === "completed" ? "✓" : todo.status === "in_progress" ? SPIN[state.tick % 4] : "○"
      row.append(element("span", "glyph", glyph), element("span", undefined, todo.content))
      return row
    }),
  )
}

function build(item: Item): HTMLElement {
  switch (item.type) {
    case "user": {
      const node = element("div", "user", item.text)
      if (item.context) node.append(element("div", "context muted", item.context))
      const messageID = item.messageID
      if (messageID === undefined) return node
      // What this prompt changed with the file tools, and putting it back; the host asks before anything changes.
      const actions = element("div", "user-actions")
      const changes = element("a", "link", "View changes")
      changes.addEventListener("click", () => vscode.postMessage({ type: "changes", messageID }))
      const restore = element("a", "link", "Restore files")
      restore.addEventListener("click", () => vscode.postMessage({ type: "restore", messageID }))
      actions.append(changes, restore)
      node.append(actions)
      return node
    }
    case "text":
      return markdown(item.text)
    case "note":
      return element("div", `note ${item.tone}`, item.text)
    case "reasoning": {
      const node = element("div", "think")
      const label = item.seconds === undefined ? "Thinking…" : `Thought for ${Math.max(1, item.seconds)}s`
      const toggle = element("div", "toggle", `${open.has(item.id) ? "▾" : "▸"} ${label}`)
      toggle.addEventListener("click", () => flip(item))
      node.append(toggle)
      if (open.has(item.id)) node.append(element("div", "think-body", item.text.trim()))
      return node
    }
    case "tool":
      return legacyToolName(item.name) === "workflow" ? workflow(item) : tool(item)
    case "permission":
      return permission(item)
  }
}

function replace(item: Item) {
  const current = nodes.get(item.id)
  if (!current) return
  const next = build(item)
  current.replaceWith(next)
  nodes.set(item.id, next)
}

// A workflow's agents grouped by phase, each phase with its progress and an agent table.
function workflow(item: Extract<Item, { type: "tool" }>) {
  const agents = item.agents ?? []
  const node = element("div", `workflow ${item.status}`)
  const head = element("div", "wf-head")
  const glyph = item.status === "running" ? SPIN[state.tick % 4] : item.status === "completed" ? "✓" : "✕"
  // The model wrote the description: it is drawn on one line, written out (class 9).
  const description = typeof item.input?.description === "string" ? plain(item.input.description) : "Workflow"
  const total = tokens(agents)
  head.append(
    element("span", "glyph", glyph),
    element("span", "verb", "Workflow"),
    element("span", "target", description),
    element(
      "span",
      "meta",
      [
        `${agents.length} agent${agents.length === 1 ? "" : "s"}`,
        total > 0 ? `${compact(total)} tokens` : undefined,
        agents.length > 0 ? duration(agents, Date.now()) : undefined,
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  )
  node.append(head)
  for (const phase of phases(agents)) {
    const key = `${item.id}:${phase.name}`
    const done = phase.agents.filter((agent) => agent.status === "completed").length
    const shut = folded.has(key) || (phase.agents.every((agent) => agent.status !== "running") && !open.has(key))
    if (phase.name) {
      const header = element("div", "phase")
      const dots = element("span", "dots")
      phase.agents.forEach((agent) => dots.append(element("span", `dot ${agent.status}`)))
      header.append(element("span", "grow", phase.name), element("span", "muted", `${done}/${phase.agents.length}`))
      const title = element("div", "phase-title")
      title.append(header, dots)
      title.addEventListener("click", () => {
        if (shut) {
          folded.delete(key)
          open.add(key)
        } else {
          open.delete(key)
          folded.add(key)
        }
        replace(item)
      })
      node.append(title)
    }
    if (phase.name && shut) continue
    const table = element("div", "agents")
    table.append(...["", "Agent", "Model", "Tokens", "Time"].map((label) => element("span", "th", label)))
    phase.agents.forEach((agent) => table.append(...agentRow(agent)))
    node.append(table)
  }
  return node
}

function agentRow(agent: WorkflowAgent) {
  const glyph = agent.status === "running" ? SPIN[state.tick % 4] : agent.status === "completed" ? "●" : "✕"
  return [
    element("span", `glyph ${agent.status}`, glyph),
    element("span", "name", agent.description),
    element("span", "muted", agent.model ?? agent.agent),
    element("span", "muted num", agent.tokens === undefined ? "" : compact(agent.tokens)),
    element("span", "muted num", agent.started === undefined ? "" : duration([agent], Date.now())),
  ]
}

// Every agent this chat started, from its workflows and subagent calls, as a tree under the chat.
function paintMap() {
  const list = agentsOf([...items.values()])
  const running = list.filter((agent) => agent.status === "running").length
  const head = element("div", "map-head")
  head.append(element("span", "strong grow", "Agent map"), element("span", "muted", `${list.length} agents`))
  const root = element("div", "map-root")
  root.append(element("span", `dot ${running > 0 ? "running" : "completed"}`), element("span", "strong", "This chat"))
  const rows = list.map((agent, index) => {
    const row = element("div", "map-row")
    row.append(
      element("span", "branch", index === list.length - 1 ? "└" : "├"),
      element("span", `dot ${agent.status}`),
      element("span", "grow", `${agent.phase ? `${agent.phase} · ` : ""}${agent.description}`),
      element(
        "span",
        "muted",
        [
          agent.started === undefined ? undefined : duration([agent], Date.now()),
          agent.tokens === undefined ? undefined : `${compact(agent.tokens)} tokens`,
        ]
          .filter(Boolean)
          .join(" · "),
      ),
    )
    return row
  })
  map.replaceChildren(head, root, ...rows)
}

function compact(value: number) {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value)
}

function tool(item: Extract<Item, { type: "tool" }>) {
  const shown = describe(item, state.workspace.folder)
  const node = element("div", `tool ${item.status}`)
  const row = element("div", "row")
  const glyph = item.status === "running" ? SPIN[state.tick % 4] : item.status === "completed" ? "✓" : "✕"
  row.append(
    element("span", "glyph", glyph),
    element("span", "verb", shown.verb),
    element("span", "target", shown.target),
  )
  if (shown.add) row.append(element("span", "add", shown.add))
  if (shown.del) row.append(element("span", "del", shown.del))
  if (shown.meta) row.append(element("span", shown.failed ? "meta failed" : "meta", shown.meta))
  row.addEventListener("click", () => flip(item))
  node.append(row)
  if (open.has(item.id)) {
    // The controller writes out the error and the output. A patch holds the text a tool wrote into a file, which keeps
    // its lines and has its controls written out here, as the approval card's excerpt has (class 9).
    const detail = item.error ?? (item.files?.length ? body(item.files.map((file) => file.patch).join("\n")) : item.output)
    if (detail) node.append(element("pre", "out", detail.trim()))
  }
  return node
}

function permission(item: Extract<Item, { type: "permission" }>) {
  const files = item.files
  // The card draws the request's own values: the places, folder, method, URL, arguments and diffs the server resolved.
  const shown = approvalCard(item)
  const title = shown.title
  if (item.status !== "pending")
    return element("div", item.status === "reject" ? "note error" : "note muted", `${answeredLabel(item)} · ${title}`)
  const card = element("div", "permission")
  const head = element("div", "perm-head")
  head.append(element("span", "grow strong", title))
  const totals = sum(files)
  if (totals.additions) head.append(element("span", "add", `+${totals.additions}`))
  if (totals.deletions) head.append(element("span", "del", `−${totals.deletions}`))
  card.append(head)
  if (item.mode && item.mode !== "default")
    card.append(element("div", "muted", `Asked in ${modeNames[item.mode].label}`))
  // Above the diff and outside the resources, so a long list of either leaves them in view.
  shown.warnings.forEach((warning) => card.append(element("div", "perm-warning", warning)))
  if (shown.changes.length > 0) {
    const diff = element("div", "mini-diff")
    shown.changes.forEach((line) => diff.append(element("div", line.kind, `${line.kind === "add" ? "+" : "−"} ${line.text}`)))
    card.append(diff)
  }
  if (shown.lines.length > 0) card.append(element("pre", "resources", shown.lines.join("\n")))
  if (item.reviewing)
    card.append(
      element(
        "div",
        "muted",
        "Opened in the editor: save to accept your version, close to accept as proposed, or Reject.",
      ),
    )
  const actions = element("div", "actions")
  const reply = (decision: "once" | "always" | "reject") => () =>
    vscode.postMessage({ type: "permission", id: item.id, decision })
  actions.append(
    button("Allow", reply("once"), "primary"),
    ...(item.canSave ? [button("Always allow", reply("always"))] : []),
    button("Reject", reply("reject")),
    element("span", "spacer"),
  )
  if (files.length > 0) {
    const link = element("a", "link", "Open diff ↗")
    link.addEventListener("click", () => vscode.postMessage({ type: "diff", id: item.id }))
    actions.append(link)
  }
  card.append(actions)
  return card
}

function flip(item: Item) {
  if (open.has(item.id)) open.delete(item.id)
  else open.add(item.id)
  replace(item)
}

// Paragraphs, fenced code and inline `code` and **bold**; nothing else from the model is interpreted.
function markdown(text: string) {
  const node = element("div", "text")
  text.split(/```[^\n]*\n?/).forEach((chunk, index) => {
    if (index % 2 === 1) return void node.append(element("pre", "code-block", chunk.replace(/\n$/, "")))
    chunk
      .split(/\n{2,}/)
      .filter((paragraph) => paragraph.trim())
      .forEach((paragraph) => {
        const block = element("p")
        segments(paragraph).forEach((segment) =>
          block.append(
            segment.kind === "code"
              ? element("code", undefined, segment.text)
              : segment.kind === "strong"
                ? element("strong", undefined, segment.text)
                : document.createTextNode(segment.text),
          ),
        )
        node.append(block)
      })
  })
  return node
}

function paint() {
  const thread = state.started || nodes.size > 0
  if (!thread) paintEmpty()
  const running = [...nodes.keys()].length > 0 && state.busy
  if (running) {
    busy.replaceChildren(element("span", "spin", SPIN[state.tick % 4]), element("span", undefined, "Working…"))
    column.append(busy)
  } else busy.remove()
  if (state.connection === "lost") column.append(lost)
  else lost.remove()
  input.placeholder = !thread
    ? "Ask Orbit to read, change or run anything…"
    : state.busy
      ? "Queue a message"
      : "Ask a follow-up"
  chipRow.replaceChildren(
    ...chips(state.workspace, state.toggled)
      .filter((item) => item.kind !== "file" || !state.sent)
      .map((item) => {
        const node = element("button", item.on ? "chip on" : "chip off")
        node.type = "button"
        node.title = item.tooltip
        node.setAttribute("aria-pressed", String(item.on))
        node.append(
          element("span", undefined, item.kind === "file" ? "⌗" : "⚠"),
          element("span", "chip-text", item.label),
        )
        node.addEventListener("click", () => {
          state.toggled = { ...state.toggled, [item.kind]: !item.on }
          paint()
        })
        return node
      }),
  )
  const agents = agentsOf([...items.values()])
  const working = agents.filter((agent) => agent.status === "running").length
  agentsChip.hidden = agents.length === 0
  agentsChip.replaceChildren(
    element("span", working > 0 ? "dot running" : "dot completed"),
    document.createTextNode(
      ` ${working > 0 ? working : agents.length} agent${(working || agents.length) === 1 ? "" : "s"}`,
    ),
  )
  paintModeButton()
  const model = state.models.find((item) => `${item.providerID}/${item.id}` === state.model)
  modelButton.textContent = `${model?.name ?? "Default model"} ▾`
  sendButton.hidden = state.busy
  sendButton.disabled = state.unloaded
  stopButton.hidden = !state.busy
  if (state.unloaded) composer.prepend(unloaded)
  else unloaded.remove()
}

// The banner is built when the answer changes and not on every repaint, so a list the person opened stays open.
let paintedTrust: string | undefined
function paintTrust(trust: TrustView | undefined) {
  const next = JSON.stringify(trust ?? null)
  if (next === paintedTrust) return
  paintedTrust = next
  banner.hidden = trust === undefined
  if (!trust) return banner.replaceChildren()
  const head = element("div", "trust-head")
  head.append(
    element("span", "strong", "⊙ Untrusted"),
    element("span", "muted grow trust-folder", trust.directory),
  )
  // Nothing of a folder that is not trusted is read, so there is no list of what it holds back (trust-first).
  banner.replaceChildren(
    head,
    element("div", undefined, "Nothing in this folder loads, and no work starts here, until you trust it."),
    ...(trust.opened === undefined
      ? []
      : [element("div", "muted small", `VS Code opened ${trust.opened}. Trust is decided for the project's folder.`)]),
    button("Review and trust…", () => vscode.postMessage({ type: "trust" }), "primary"),
  )
}

function paintEmpty() {
  const mark = element("div", "mark")
  mark.append(element("div", "ring"), element("div", "planet"), element("div", "moon"))
  const intro = element("div", "intro")
  intro.append(
    element("div", "headline", `Ask Orbit about ${state.workspace.folder || "this workspace"}`),
    element("div", "muted", "Reads, edits and runs commands in this workspace. Asks before it changes anything."),
  )
  const starters = element("div", "starters")
  const selection = state.workspace.selection
  if (selection)
    starters.append(
      starter(
        "Explain the selected code",
        `${basename(selection.file)} · lines ${selection.startLine}–${selection.endLine}`,
        "explain",
      ),
    )
  const problems = state.workspace.problems
  if (problems)
    starters.append(
      starter(
        `Fix ${problems.count} problem${problems.count === 1 ? "" : "s"} in this file`,
        `${basename(problems.file)} · from the Problems panel`,
        "fix",
      ),
    )
  starters.append(starter("Review uncommitted changes", "reads git diff · edits nothing", "review"))
  const setup = element("div", "setup")
  setup.append(element("div", "caption", "SETUP"))
  if (state.status && state.checks.length === 0) setup.append(element("div", "check", state.status))
  state.checks.forEach((check) => {
    const row = element("div", check.ok ? "check" : "check failed")
    row.append(element("span", "glyph", check.ok ? "✓" : "✕"), element("span", undefined, check.text))
    setup.append(row)
  })
  empty.replaceChildren(mark, intro, starters, setup)
}

function paintMenu() {
  menu.replaceChildren(
    ...[{ providerID: "", id: "", name: "Default model" }, ...state.models].map((model) => {
      const value = model.id ? `${model.providerID}/${model.id}` : ""
      const row = element("div", "option")
      row.append(
        element("span", "check", value === state.model ? "✓" : ""),
        element("span", "grow", model.name),
        element("span", "muted", model.providerID),
      )
      row.addEventListener("click", () => {
        state.model = value
        menu.hidden = true
        if (value) vscode.postMessage({ type: "model", model: value })
        paint()
      })
      return row
    }),
  )
}

// The button shows the mode the server confirmed, or before the first session the mode the person chose for it, whose
// tooltip says it is not confirmed yet. A mode that runs or refuses without asking is drawn as a warning, so a person sees
// it is on. Without a mode the button says why and claims none: it is disabled while the mode is read and on a
// server that cannot say, and in its error state a click reads the mode again.
function paintModeButton() {
  const view = state.mode
  modeButton.hidden = view === undefined
  modeButton.disabled = view === undefined || view === "reading" || view === "unsupported"
  if (typeof view === "object") {
    modeButton.textContent = `${modeNames[view.mode].label} ▾`
    modeButton.title = view.older
      ? `${modeNames[view.mode].tooltip}. This Orbit service is older than the permission modes, so it offers Ask first and Plan only.`
      : view.chosen
        ? `${modeNames[view.mode].tooltip}. Chosen for the chat's first message; the Orbit service confirms it when the chat starts.`
        : modeNames[view.mode].tooltip
    modeButton.className = view.mode === "bypass" || view.mode === "dont-ask" ? "pick danger" : "pick"
    return
  }
  const shown = {
    waiting: ["Mode ▾", "", "pick"],
    reading: ["Reading mode…", "Reading the permission mode", "pick"],
    failed: ["Mode not read ↻", "Could not read the permission mode. Click to read it again.", "pick failed"],
    unsupported: ["Mode", "This server cannot change permission modes", "pick"],
  }[view ?? "waiting"]
  modeButton.textContent = shown[0]
  modeButton.title = shown[1]
  modeButton.className = shown[2]
}

// The modes the server offers, in its order. A choice is only asked for: the button changes when the server answers.
function paintModes(view: Exclude<ModeView, string>) {
  modeMenu.replaceChildren(
    ...view.available.map((mode) => {
      const row = element("div", mode === view.mode ? "option mode-option checked" : "option mode-option")
      row.title = modeNames[mode].tooltip
      row.append(
        element("span", "check", mode === view.mode ? "✓" : ""),
        element("span", "grow", modeNames[mode].label),
      )
      row.addEventListener("click", () => {
        modeMenu.hidden = true
        vscode.postMessage({ type: "mode", mode })
      })
      return row
    }),
  )
}

function starter(title: string, detail: string, kind: "explain" | "fix" | "review") {
  const node = element("button", "starter")
  node.type = "button"
  node.append(element("span", undefined, title), element("span", "muted small", detail))
  node.addEventListener("click", () => {
    state.started = true
    vscode.postMessage({ type: "starter", starter: kind })
  })
  return node
}

function button(label: string, onClick: () => void, className?: string) {
  const node = element("button", className, label)
  node.type = "button"
  node.addEventListener("click", onClick)
  return node
}

function basename(file: string) {
  return file.split(/[\\/]/).at(-1) ?? file
}

function sum(files: ReadonlyArray<FileChange>) {
  return files.reduce(
    (total, file) => ({
      additions: total.additions + (file.additions ?? 0),
      deletions: total.deletions + (file.deletions ?? 0),
    }),
    { additions: 0, deletions: 0 },
  )
}

paint()
vscode.postMessage({ type: "ready" })
