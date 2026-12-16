import { expect, test } from "bun:test"
import { recheck, register, rescues, starts, unregister } from "../src/fresh-resolve.node"

// Node's resolver keeps no folder listings, so the Node side of `#fresh-resolve` registers nothing: the plugin sources
// keep no folder to give up.
test("the Node side registers no folder", () => {
  expect(register(import.meta.dir)).toBeUndefined()
  expect(unregister(import.meta.dir)).toBeUndefined()
})

test("the Node side rescues no importer", () => {
  expect(rescues(import.meta.path)).toBe(false)
})

test("the Node side starts no recheck child", async () => {
  expect(
    await recheck([{ specifier: "dep", importer: import.meta.path, kind: "require-call" }], { warn: () => {} }),
  ).toStrictEqual([])
  expect(starts()).toBe(0)
})
