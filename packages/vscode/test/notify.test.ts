import { describe, expect, test } from "bun:test"
import { createNoticeTracker, notice } from "../src/notify"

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
  // renamed status cannot silence notices unseen. The row is a `@ts-expect-error` on
  // `tracker.permission({ id: "per_1", status: "approved" })`; while the tracker takes `status: string` that directive is
  // unused and `bun typecheck` fails (TS2578), which the pre-push check refuses, so the fix adds it with the typed status.
  // Mutation: type `status` as `string` again, and typecheck fails on the directive.
  test.todo("a status that no permission item carries does not compile")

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
