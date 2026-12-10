import { describe, expect, test } from "bun:test"
import { createNoticeTracker, notice } from "../src/notify"

// `noticeText` is what clients-ux-21 part 2 adds to `src/notify`. It is read by name until it is built, so the tree
// type-checks before it exists; at runtime the rows below still fail for that reason. Once it is built, import it.
const notify: Record<string, unknown> = await import("../src/notify")
const noticeText = (text: string) => {
  const built = notify.noticeText
  if (typeof built !== "function") throw new Error("noticeText is not built")
  return String(built(text))
}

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
    expect(noticeText(text)).toBe(shown)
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

  test("an answered permission gives no notice and a later pending one does", () => {
    const tracker = createNoticeTracker()
    expect(tracker.permission({ id: "per_1", status: "approved" })).toBeUndefined()
    expect(tracker.permission({ id: "per_2", status: "pending" })).toBe("permission")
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
