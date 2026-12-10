import { afterAll, beforeAll, expect, test } from "bun:test"

// clients-ux-21 part 4: the webview takes away an item the extension removes (FU-M2-024), and says when the connection is
// lost (FU-M3-086). As in `webview-mode.test.ts`, the webview gets the few document calls it makes; here each node also
// knows its parent, so taking a node out of the conversation is seen.
class Node {
  children: Node[] = []
  parent: Node | undefined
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
    for (const node of nodes) {
      node.remove()
      node.parent = this
      this.children.push(node)
    }
  }
  prepend(...nodes: Node[]) {
    for (const node of nodes) {
      node.remove()
      node.parent = this
    }
    this.children.unshift(...nodes)
  }
  replaceChildren(...nodes: Node[]) {
    this.own = undefined
    this.children = []
    this.append(...nodes)
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this)
    this.parent = undefined
  }
  replaceWith(next: Node) {
    const parent = this.parent
    if (!parent) return
    next.remove()
    parent.children = parent.children.map((child) => (child === this ? next : child))
    next.parent = parent
    this.parent = undefined
  }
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
        node.className = next ? [...new Set([...tokens(), name])].join(" ") : tokens().filter((t) => t !== name).join(" ")
        return next
      },
      contains: (name: string) => tokens().includes(name),
    }
  }
}

const listeners: ((event: { data: unknown }) => void)[] = []
const body = new Node("body")
const saved = { setInterval: globalThis.setInterval }
const timers: ReturnType<typeof setInterval>[] = []

beforeAll(async () => {
  Object.assign(globalThis, {
    acquireVsCodeApi: () => ({ postMessage: () => {} }),
    document: {
      body,
      getElementById: () => null,
      createElement: (tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { own: text }),
      addEventListener: () => {},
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

const deliver = (data: unknown) => {
  for (const listener of listeners) listener({ data })
}
const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)]
const drawn = (text: string) => all(body).some((node) => node.own === text)

// Mutation: leave the node in the conversation, and the draft is still drawn.
test("a removed item is taken out of the conversation", () => {
  deliver({ type: "item", item: { type: "text", id: "text:msg_1:0", text: "A draft" } })
  deliver({ type: "item", item: { type: "text", id: "text:msg_2:0", text: "The whole reply." } })
  expect(drawn("A draft")).toBe(true)
  deliver({ type: "remove", id: "text:msg_1:0" })
  expect(drawn("A draft")).toBe(false)
  expect(drawn("The whole reply.")).toBe(true)
  // An item with the same ID drawn later is drawn again, as a new item.
  deliver({ type: "item", item: { type: "text", id: "text:msg_1:0", text: "Drawn again" } })
  expect(drawn("Drawn again")).toBe(true)
})

// Round 2: a replaced attempt's tool card is removed too. A subagent call is also an agent of the agent map and its
// chip, which read the webview's items, so the card leaves those as well, with the map open. Mutations: keep the item
// in `items`, skip the repaint, or skip the map's repaint, and the chip or the map still shows the agent.
test("a removed tool card leaves the agent map and its chip", () => {
  const chip = all(body).find((node) => node.className === "pick agents")
  const map = all(body).find((node) => node.className === "menu map")
  if (!chip || !map) throw new Error("The webview drew no agent chip or map")
  deliver({
    type: "item",
    item: {
      type: "tool",
      id: "tool:call_9",
      name: "Agent",
      status: "running",
      input: { description: "Look around", agent: "explore" },
    },
  })
  expect(chip.hidden).toBe(false)
  chip.handlers.get("click")?.({})
  expect(map.hidden).toBe(false)
  expect(all(map).some((node) => node.own === "Look around")).toBe(true)
  deliver({ type: "remove", id: "tool:call_9" })
  expect(chip.hidden).toBe(true)
  expect(all(map).some((node) => node.own === "Look around")).toBe(false)
  expect(drawn("Look around")).toBe(false)
  chip.handlers.get("click")?.({})
  expect(map.hidden).toBe(true)
})

// FU-M3-086: the chat says the connection to Orbit is lost while the extension's event stream is down, also after the
// chat starts over, and stops saying it when the stream connects again. Mutations: leave the line out of the paint, and
// the chat says nothing; keep it once the stream is open, and it stays.
test("a lost connection is shown in the chat until it is open again", () => {
  const line = "Lost the connection to Orbit. Reconnecting…"
  expect(drawn(line)).toBe(false)
  deliver({ type: "connection", state: "lost" })
  expect(drawn(line)).toBe(true)
  deliver({ type: "reset" })
  expect(drawn(line)).toBe(true)
  deliver({ type: "connection", state: "open" })
  expect(drawn(line)).toBe(false)
})
