import { afterAll, beforeAll, expect, test } from "bun:test"
import type { ModeView } from "../src/protocol"

// clients-ux-21 T7 and T8: the mode dropdown and the card's mode line as the webview draws them. As in
// `webview-trust.test.ts`, the webview gets the few document calls it makes, and the test reads what it draws. Each node
// keeps its children, text, class, title and disabled state; everything else it is asked to do is a no-op.
//
// What the test reads, which the webview keeps: the mode button is a button whose text starts with the current mode's
// label; each entry of its menu is a node with the class `mode-option`, its label in its text and its tooltip in its
// title; the current entry has the class `checked`; the button has the class `danger` while the mode is one that runs or
// refuses without asking (bypass, don't-ask).
class Node {
  children: Node[] = []
  className = ""
  hidden = false
  disabled = false
  title = ""
  type = ""
  own: string | undefined
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.own ?? this.children.map((child) => child.textContent).join(" ")
  }
  set textContent(text: string) {
    this.own = text
    this.children = []
  }
  append(...nodes: Node[]) {
    this.children.push(...nodes)
  }
  prepend(...nodes: Node[]) {
    this.children.unshift(...nodes)
  }
  replaceChildren(...nodes: Node[]) {
    this.own = undefined
    this.children = nodes
  }
  remove() {}
  replaceWith() {}
  handlers = new Map<string, (event: unknown) => void>()
  addEventListener(type: string, handler: (event: unknown) => void) {
    this.handlers.set(type, handler)
  }
  setAttribute() {}
  contains(other: Node): boolean {
    return other === this || this.children.some((child) => child.contains(other))
  }
  querySelector() {
    return null
  }
  get classList() {
    const node = this
    const tokens = () => node.className.split(" ").filter(Boolean)
    return {
      add: (...names: string[]) => void (node.className = [...new Set([...tokens(), ...names])].join(" ")),
      remove: (...names: string[]) =>
        void (node.className = tokens()
          .filter((name) => !names.includes(name))
          .join(" ")),
      toggle: (name: string, on?: boolean) => {
        const next = on ?? !tokens().includes(name)
        node.className = next
          ? [...new Set([...tokens(), name])].join(" ")
          : tokens()
              .filter((t) => t !== name)
              .join(" ")
        return next
      },
      contains: (name: string) => tokens().includes(name),
    }
  }
}

const listeners: ((event: { data: unknown }) => void)[] = []
// The document's own click listeners, which close an open menu.
const clicks: ((event: { target: Node }) => void)[] = []
const posted: unknown[] = []
const body = new Node("body")
const saved = { setInterval: globalThis.setInterval }
const timers: ReturnType<typeof setInterval>[] = []

beforeAll(async () => {
  Object.assign(globalThis, {
    acquireVsCodeApi: () => ({ postMessage: (message: unknown) => void posted.push(message) }),
    document: {
      body,
      getElementById: () => null,
      createElement: (tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { own: text }),
      addEventListener: (type: string, listener: (event: { target: Node }) => void) => {
        if (type === "click") clicks.push(listener)
      },
      querySelectorAll: () => [],
    },
    window: { addEventListener: (_: string, listener: (event: { data: unknown }) => void) => listeners.push(listener) },
    setInterval: (handler: () => void, ms: number) => {
      const timer = saved.setInterval(handler, ms)
      timers.push(timer)
      return timer
    },
  })
  await import("../src/webview/main")
  globalThis.setInterval = saved.setInterval
})

afterAll(() => {
  for (const timer of timers) clearInterval(timer)
  Object.assign(globalThis, { acquireVsCodeApi: undefined, document: undefined, window: undefined })
})

const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)]
const has = (node: Node, name: string) => node.className.split(" ").includes(name)
const deliver = (data: unknown) => {
  for (const listener of listeners) listener({ data })
}
const click = (node: Node) => node.handlers.get("click")?.({ target: node, stopPropagation() {}, preventDefault() {} })

// Labels and tooltips are Orbit's own (clients-ux-21 §2.1).
const labels = {
  default: ["Ask first", "Asks before edits and commands"],
  "accept-edits": ["Accept edits", "Edits files without asking; asks for commands"],
  plan: ["Plan", "Plans first; asks before edits and commands"],
  bypass: ["Skip all prompts", "Runs every tool without asking"],
  "dont-ask": ["Don't ask", "Refuses whatever would ask"],
} as const
type Shown = keyof typeof labels
const ring: Shown[] = ["default", "accept-edits", "plan", "bypass", "dont-ask"]

const view = (mode: Shown, available: ReadonlyArray<Shown>): ModeView => ({
  mode,
  available: [...available],
  allowBypass: available.includes("bypass"),
})
const button = () => {
  const found = all(body).filter(
    (node) =>
      node.tag === "button" &&
      !has(node, "mode-option") &&
      Object.values(labels).some(([label]) => node.textContent.startsWith(label)),
  )
  expect(found).toHaveLength(1)
  return found[0]!
}
const entries = () => all(body).filter((node) => has(node, "mode-option") && !node.hidden)
const label = (node: Node) => ring.find((mode) => node.textContent.includes(labels[mode][0]))

// Before the extension reports a mode there is nothing to show, so the button is hidden; once it does, it shows.
test("the mode button waits for the first mode", () => {
  const waiting = all(body).filter((node) => node.tag === "button" && node.textContent === "Mode ▾")
  expect(waiting.map((node) => node.hidden)).toEqual([true])
  deliver({ type: "mode", view: view("default", ring) })
  expect(button().hidden).toBe(false)
})

// T7, row 12: the menu lists the modes the server offers in ring order, checks the current one, and has no bypass entry
// when the session may not use it. Choosing an entry asks the extension and changes nothing until the server answers.
test.each<[string, Shown, ReadonlyArray<Shown>]>([
  ["with bypass offered", "default", ring],
  ["without bypass", "accept-edits", ["default", "accept-edits", "plan", "dont-ask"]],
  ["in bypass", "bypass", ring],
  ["in don't-ask", "dont-ask", ["default", "accept-edits", "plan", "dont-ask"]],
])("the menu lists the available modes in order (%s)", (_, mode, available) => {
  deliver({ type: "mode", view: view(mode, available) })
  const shown = button()
  expect(shown.textContent.startsWith(labels[mode][0])).toBe(true)
  expect(shown.title).toBe(labels[mode][1])
  expect(shown.disabled).toBe(false)
  expect(has(shown, "danger")).toBe(mode === "bypass" || mode === "dont-ask")

  click(shown)
  const listed = entries()
  expect(listed.map(label)).toEqual([...available])
  expect(listed.map((node) => node.title)).toEqual(available.map((entry) => labels[entry][1]))
  expect(listed.filter((node) => has(node, "checked")).map(label)).toEqual([mode])
  expect(listed.filter((node) => node.textContent.includes("✓")).map(label)).toEqual([mode])
  expect(listed.some((node) => node.textContent.includes(labels.bypass[0]))).toBe(available.includes("bypass"))

  posted.length = 0
  const target = available.find((entry) => entry !== mode)!
  click(listed.find((node) => label(node) === target)!)
  expect(posted).toEqual([{ type: "mode", mode: target }])
  // The button keeps the mode the server last confirmed.
  expect(button().textContent.startsWith(labels[mode][0])).toBe(true)
})

// Matrix rows 8.14-8.16 (class 8), and T4's webview half: without a state the button claims no mode. While the mode is
// read it is disabled and neutral; on a server older than workspace trust it is disabled with the reason as its tooltip;
// when the read failed it is an error, and a click asks the extension to read the mode again. None opens the menu or
// keeps the warning style of the mode drawn before. Mutations: open the menu in every state, and the failed row opens it
// and posts nothing; leave the button enabled while reading, and the first row fails.
test.each([
  ["reading", "Reading mode…", "Reading the permission mode", true, false, undefined],
  ["failed", "Mode not read ↻", "Could not read the permission mode. Click to read it again.", false, true, { type: "modeRetry" }],
  ["unsupported", "Mode", "This server cannot change permission modes", true, false, undefined],
] as const)("without a state the button claims no mode: %s", (kind, text, title, disabled, failed, retry) => {
  deliver({ type: "mode", view: view("bypass", ring) })
  const shown = button()
  expect(has(shown, "danger")).toBe(true)
  deliver({ type: "mode", view: kind })
  expect(shown.textContent).toBe(text)
  expect(shown.title).toBe(title)
  expect(shown.disabled).toBe(disabled)
  // A mode the server no longer confirms is not drawn as on.
  expect(has(shown, "danger")).toBe(false)
  expect(has(shown, "failed")).toBe(failed)
  posted.length = 0
  click(shown)
  expect(posted).toEqual(retry ? [retry] : [])
  const menu = all(body).find((node) => node.children.some((child) => has(child, "mode-option")))
  expect(menu?.hidden).toBe(true)
  deliver({ type: "mode", view: view("default", ring) })
  expect(shown.disabled).toBe(false)
})

// Matrix row 7.16 (class 7): a server older than the permission modes offers Ask first and Plan, which its agents stand
// in for, and the tooltip says why there are no others. Choosing one asks the extension as any choice does.
test("an older server's menu offers Ask first and Plan only", () => {
  deliver({ type: "mode", view: { mode: "plan", available: ["default", "plan"], allowBypass: false, older: true } })
  const shown = button()
  expect(shown.textContent.startsWith(labels.plan[0])).toBe(true)
  expect(shown.title).toBe(
    `${labels.plan[1]}. This Orbit service is older than the permission modes, so it offers Ask first and Plan only.`,
  )
  expect(shown.disabled).toBe(false)
  click(shown)
  expect(entries().map(label)).toEqual(["default", "plan"])
  posted.length = 0
  click(entries().find((node) => label(node) === "default")!)
  expect(posted).toEqual([{ type: "mode", mode: "default" }])
})

// Class 8, before the first session: a mode the person chose for the chat's first message is drawn as that mode, in its
// style, and its tooltip says the server has not confirmed it yet; the same mode as the server says the chat starts in
// claims no such thing. The menu still checks it and still asks the extension on a choice. Mutation: drop the `chosen`
// branch of the tooltip, and the first row reads as confirmed.
test.each([
  [
    "chosen",
    true,
    "Runs every tool without asking. Chosen for the chat's first message; the Orbit service confirms it when the chat starts.",
  ],
  ["the starting mode", false, "Runs every tool without asking"],
] as const)("before the first session the button says whether its mode is confirmed (%s)", (_, chosen, title) => {
  deliver({ type: "mode", view: { mode: "bypass", available: [...ring], allowBypass: true, ...(chosen && { chosen }) } })
  const shown = button()
  expect(shown.textContent.startsWith(labels.bypass[0])).toBe(true)
  expect(shown.title).toBe(title)
  expect(has(shown, "danger")).toBe(true)
  click(shown)
  expect(entries().filter((node) => has(node, "checked")).map(label)).toEqual(["bypass"])
  posted.length = 0
  click(entries().find((node) => label(node) === "default")!)
  expect(posted).toEqual([{ type: "mode", mode: "default" }])
})

// T8, row 13: a card asked in a mode other than default names it on one muted line; one asked in default, or by a
// server that does not say, draws nothing.
test.each([
  ["plan", "Asked in Plan"],
  ["accept-edits", "Asked in Accept edits"],
  ["default", undefined],
  [undefined, undefined],
  // A mode this chat does not know is not named.
  ["sideways", undefined],
] as const)("the card names the mode it was asked in (%s)", async (mode, line) => {
  const { permissionItem } = await import("../src/controller")
  const id = `per_mode_${mode ?? "none"}`
  deliver({
    type: "item",
    item: permissionItem({
      id,
      sessionID: "ses_view",
      action: "Edit",
      resources: ["a.txt"],
      metadata: { files: [{ file: "a.txt", place: "/p/a.txt", patch: "@@ -1 +1 @@\n-a\n+b\n" }] },
      ...(mode ? { mode } : {}),
    }),
  })
  const card = all(body)
    .filter((node) => has(node, "permission"))
    .at(-1)!
  const lines = all(card).filter((node) => node.textContent.startsWith("Asked in"))
  if (line === undefined) return expect(lines).toEqual([])
  expect(lines.map((node) => node.textContent)).toContain(line)
  expect(lines.some((node) => has(node, "muted"))).toBe(true)
})

// The mode menu closes on a click anywhere else, on a second click of its button, and when the model menu opens; a click
// inside it leaves it open. Opening it closes the model menu.
test("a click outside the mode menu closes it", () => {
  deliver({ type: "mode", view: view("default", ring) })
  const menu = () => all(body).find((node) => node.children.some((child) => has(child, "mode-option")))!
  const open = () => {
    click(button())
    expect(menu().hidden).toBe(false)
  }
  const elsewhere = (target: Node) => {
    for (const listener of clicks) listener({ target })
  }

  open()
  elsewhere(menu())
  expect(menu().hidden).toBe(false)
  elsewhere(button())
  expect(menu().hidden).toBe(false)
  elsewhere(body)
  expect(menu().hidden).toBe(true)

  // Choosing an entry closes the menu, and so does a new mode from the extension.
  open()
  click(entries().find((node) => label(node) === "plan")!)
  expect(menu().hidden).toBe(true)
  open()
  deliver({ type: "mode", view: view("plan", ring) })
  expect(menu().hidden).toBe(true)

  open()
  click(button())
  expect(menu().hidden).toBe(true)

  open()
  const model = all(body).find((node) => node.tag === "button" && node.textContent.startsWith("Default model"))!
  click(model)
  expect(menu().hidden).toBe(true)
  const models = all(body).find((node) => node.className === "menu" && node !== menu())!
  expect(models.hidden).toBe(false)
  click(button())
  expect(models.hidden).toBe(true)
})
