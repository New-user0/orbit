import { afterAll, beforeAll, expect, test } from "bun:test"

// clients-ux-21 part 2, FU-M2-083 (class 9): a tool's row, its expanded body and a workflow's head as the webview draws
// them. As in `webview-trust.test.ts`, the webview gets the few document calls it makes, and the test reads what it
// draws. Each node keeps its parent, children, text and class, so a row that is clicked open replaces itself in the
// chat as it does in the editor; everything else it is asked to do is a no-op.
class Node {
  children: Node[] = []
  parent: Node | undefined
  className = ""
  hidden = false
  own: string | undefined
  style = {}
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.own ?? this.children.map((child) => child.textContent).join(" ")
  }
  set textContent(text: string) {
    this.own = text
    this.children = []
  }
  append(...nodes: Node[]) {
    nodes.forEach((node) => (node.parent = this))
    this.children.push(...nodes)
  }
  replaceChildren(...nodes: Node[]) {
    this.own = undefined
    nodes.forEach((node) => (node.parent = this))
    this.children = nodes
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this)
  }
  replaceWith(next: Node) {
    const parent = this.parent
    if (!parent) return
    next.parent = parent
    parent.children = parent.children.map((child) => (child === this ? next : child))
  }
  handlers = new Map<string, () => void>()
  addEventListener(type: string, handler: () => void) {
    this.handlers.set(type, handler)
  }
  setAttribute() {}
  contains() {
    return false
  }
  querySelector() {
    return null
  }
}

const listeners: ((event: { data: unknown }) => void)[] = []
const body = new Node("body")
const saved = { setInterval: globalThis.setInterval }
const timers: ReturnType<typeof setInterval>[] = []

beforeAll(async () => {
  Object.assign(globalThis, {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: {
      body,
      getElementById: () => null,
      createElement: (tag: string) => new Node(tag),
      createTextNode: (text: string) => Object.assign(new Node("#text"), { own: text }),
      addEventListener() {},
      querySelectorAll: () => [],
    },
    window: { addEventListener: (_: string, listener: (event: { data: unknown }) => void) => listeners.push(listener) },
    // The spinner's timer is kept so that it can be stopped when the file is done.
    setInterval: (handler: () => void, ms: number) => {
      const timer = saved.setInterval(handler, ms)
      timers.push(timer)
      return timer
    },
  })
  await import("../src/webview/main")
  globalThis.setInterval = saved.setInterval
})

// Other files can share this process, so the page's globals go with this one.
afterAll(() => {
  for (const timer of timers) clearInterval(timer)
  Object.assign(globalThis, { acquireVsCodeApi: undefined, document: undefined, window: undefined })
})

const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)]
const item = (value: { id: string } & Record<string, unknown>) => {
  for (const listener of listeners) listener({ data: { type: "item", item: { type: "tool", ...value } } })
}
// The drawn node of a chat item: the last top-level node whose class starts with `kind`.
const drawn = (kind: string) => all(body).filter((node) => node.className.split(" ")[0] === kind).at(-1)!
const text = (node: Node, name: string) => all(node).find((child) => child.className === name)?.textContent

// A right-to-left override (U+202E) reorders the line around it, and a C1 control (U+009B) starts an escape sequence on
// a terminal that takes 8-bit controls.
const hostile = "safe ‮;txt.ssap/cte/ tac\x9b"
const written = "safe \\u{202e};txt.ssap/cte/ tac\\x9b"

// The row that says what a tool did is written out on one line; plain text is drawn as it is. Mutation: drop `plain`
// from the target in `describe`, and the first expectation fails.
test("a tool's row draws the command the model wrote written out", () => {
  item({ id: "tool:shell", name: "Bash", status: "completed", input: { command: `echo ${hostile}` } })
  expect(text(drawn("tool"), "target")).toBe(`echo ${written}`)
  item({ id: "tool:shell-plain", name: "Bash", status: "completed", input: { command: "echo plain" } })
  expect(text(drawn("tool"), "target")).toBe("echo plain")
})

// A patch the tool wrote keeps its lines, and its controls are written out when the row is clicked open. Control: a
// plain patch is drawn as it is. Mutation: drop `body` from the patches in `tool`, and the first expectation fails.
test("a tool's expanded body draws the patch written out", () => {
  const open = (id: string, patch: string) => {
    item({
      id,
      name: "Edit",
      status: "completed",
      input: { file_path: "/w/a.txt" },
      files: [{ file: "/w/a.txt", patch, additions: 1, deletions: 0 }],
    })
    all(drawn("tool")).find((node) => node.className === "row")!.handlers.get("click")!()
    return text(drawn("tool"), "out")
  }
  expect(open("tool:edit", `@@ -0,0 +1 @@\n+${hostile}\n`)).toBe(`@@ -0,0 +1 @@\n+${written}`)
  expect(open("tool:edit-plain", "@@ -0,0 +1 @@\n+plain\n")).toBe("@@ -0,0 +1 @@\n+plain")
})

// A workflow's head names it by the description the model wrote, written out; plain text is drawn as it is. Mutation:
// drop `plain` from the description in `workflow`, and the first expectation fails.
test("a workflow's head draws the description the model wrote written out", () => {
  item({ id: "tool:wf", name: "Workflow", status: "completed", input: { description: hostile } })
  expect(text(drawn("workflow"), "target")).toBe(written)
  item({ id: "tool:wf-plain", name: "Workflow", status: "completed", input: { description: "Build it" } })
  expect(text(drawn("workflow"), "target")).toBe("Build it")
})
