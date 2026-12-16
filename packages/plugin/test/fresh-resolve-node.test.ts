import { expect, test } from "bun:test"
import { register, unregister } from "../src/fresh-resolve.node"

// Node's resolver keeps no folder listings, so the Node side of `#fresh-resolve` registers nothing: the plugin sources
// keep no folder to give up.
test("the Node side registers no folder", () => {
  expect(register(import.meta.dir)).toBeUndefined()
  expect(unregister(import.meta.dir)).toBeUndefined()
})
