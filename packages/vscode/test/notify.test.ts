import { describe, expect, test } from "bun:test"
import { createNoticeTracker, notice, noticeText } from "../src/notify"

// P2-T2, matrix row 16, FU-M2-065 (class 9): VS Code draws `[text](command:…)` in a notification as a link that runs the
// command, so text from a server, a run store or a file never forms one: brackets, parentheses and backticks are escaped,
// and the characters `plain` writes out are written out. Control: a sentence with none of them is left as it is. Mutation:
// drop the escape of `(` or `[`, and the first row forms a link again.
describe("noticeText", () => {
  test.each([
    ["a command link", "[x](command:workbench.action.quit)", "\\[x\\]\\(command:workbench.action.quit\\)"],
    ["a web link", "see [docs](https://example.com)", "see \\[docs\\]\\(https://example.com\\)"],
    ["code", "run `orb trust`", "run \\`orb trust\\`"],
    ["control and format characters", "a‮b\x1b[2Jc\nd", "a\\u{202e}b\\x1b\\[2Jc\\nd"],
    ["a plain sentence (control)", "Trusted /work/clone.", "Trusted /work/clone."],
  ])("a notice never renders a link (%s)", (_, text, shown) => {
    expect<string>(noticeText(text)).toBe(shown)
    // VS Code's link needs `](` side by side.
    expect(noticeText(text)).not.toMatch(/\]\(/)
  })
})

describe("createNoticeTracker", () => {
  test("a pending permission notices once per id", () => {
    const tracker = createNoticeTracker()
    expect(tracker.permission({ id: "per_1", status: "pending" })).toBe("permission")
    expect(tracker.permission({ id: "per_1", status: "pending" })).toBeUndefined()
    expect(tracker.permission({ id: "per_2", status: "pending" })).toBe("permission")
  })

  test.each(["once", "always", "reject"] as const)(
    "a permission answered %s gives no notice and a later pending one does",
    (status) => {
      const tracker = createNoticeTracker()
      expect(tracker.permission({ id: "per_1", status })).toBeUndefined()
      expect(tracker.permission({ id: "per_2", status: "pending" })).toBe("permission")
    },
  )

  // P4-T5 (FU-M3-093): the tracker takes the status of a chat item, so a status no item carries is a compile error and a
  // renamed status cannot silence notices unseen. While the tracker took `status: string`, the directive below was unused
  // and `bun typecheck` failed on it (TS2578).
  // Mutation: type `status` as `string` again, and typecheck fails on the directive.
  test("a status that no permission item carries does not compile", () => {
    const tracker = createNoticeTracker()
    // @ts-expect-error "approved" is not a status of a permission item
    expect(tracker.permission({ id: "per_1", status: "approved" })).toBeUndefined()
  })

  // A reconnect reads whether the session still runs. That read is not the end of a run, so it never notices, while the
  // event that ends the run after it still does.
  // Mutation: let a read end a busy period, and the read notices.
  test("the state read after a reconnect never notices", () => {
    const tracker = createNoticeTracker()
    expect(tracker.busy(true)).toBeUndefined()
    expect(tracker.busy(false, true)).toBeUndefined()
    expect(tracker.busy(true, true)).toBeUndefined()
    expect(tracker.busy(false)).toBe("done")
  })

  test("only the end of a busy period notices", () => {
    const tracker = createNoticeTracker()
    expect(tracker.busy(false)).toBeUndefined()
    expect(tracker.busy(true)).toBeUndefined()
    expect(tracker.busy(false)).toBe("done")
    expect(tracker.busy(false)).toBeUndefined()
    expect(tracker.busy(true)).toBeUndefined()
    expect(tracker.busy(true)).toBeUndefined()
    expect(tracker.busy(false)).toBe("done")
  })
})

describe("notice", () => {
  test.each([
    { panelVisible: false, windowFocused: true, shows: true },
    { panelVisible: true, windowFocused: false, shows: true },
    { panelVisible: false, windowFocused: false, shows: true },
    { panelVisible: true, windowFocused: true, shows: false },
  ])("panel visible $panelVisible, window focused $windowFocused", ({ panelVisible, windowFocused, shows }) => {
    for (const event of ["permission", "done"] as const) {
      expect(notice({ event, enabled: true, panelVisible, windowFocused }) !== undefined).toBe(shows)
      expect(notice({ event, enabled: false, panelVisible, windowFocused })).toBeUndefined()
    }
  })

  test("a permission is a warning and the end of a turn is information, with fixed texts", () => {
    const hidden = { enabled: true, panelVisible: false, windowFocused: true }
    expect(notice({ event: "permission", ...hidden })).toEqual({ level: "warning", text: "Orbit needs your review" })
    expect(notice({ event: "done", ...hidden })).toEqual({ level: "info", text: "Orbit finished" })
  })
})
