import { describe, expect, test } from "bun:test"
import path from "path"

// Class 1 and 15 (register FU-M3-403): every reader of what a folder supplies has an entry in the inventory of
// `docs/untrusted-repositories.md` ("Where each surface is gated") and a line in the reader list at the head of
// `packages/core/src/config/trust.ts`, so that a later change to it is reviewed with the inventory's questions. The entry
// names the gate, the shapes it accepts and the test that proves the gate; the proof must be a test that exists.
const root = path.join(import.meta.dir, "../../..")

describe("the untrusted-repositories inventory", () => {
  test("inventory lists the .git/orbit reader", async () => {
    // A Windows checkout may hold the file with CRLF line ends.
    const doc = (await Bun.file(path.join(root, "docs/untrusted-repositories.md")).text()).replace(/\r\n/g, "\n")
    const start = doc.indexOf("\n## Where each surface is gated\n")
    expect(start).toBeGreaterThan(-1)
    const section = doc.slice(start + 1, doc.indexOf("\n## ", start + 1))
    // One bullet of the inventory, from its `- ` to the next one or the next heading.
    const entries = section.split(/\n(?=- |\*\*)/)
    const entry = entries.find((item) => item.includes("`.git/orbit`") && item.includes("`.hg/orbit`"))

    expect(entry).toBeDefined()
    // The gate is the trust of the canonical folder (the main checkout of a linked worktree), and the shapes it keeps.
    expect(entry).toMatch(/canonical/)
    expect(entry).toMatch(/40 or 64/)
    // The proving test is named by its file and title, and the title is a test of that file.
    expect(entry).toContain("test/project-git-trust.test.ts")
    expect(entry).toContain('"a linked worktree reads .git/orbit by its main checkout\'s trust"')
    const proof = await Bun.file(path.join(root, "packages/core/test/project-git-trust.test.ts")).text()
    expect(proof).toContain('"a linked worktree reads .git/orbit by its main checkout\'s trust"')

    // The reader list is the comment at the head of the file, before its first line of code after the imports.
    const trust = await Bun.file(path.join(root, "packages/core/src/config/trust.ts")).text()
    const lines = trust.split(/\r?\n/)
    const first = lines.findIndex((line) => line.startsWith("//"))
    const header = lines.slice(
      first,
      lines.findIndex((line, index) => index > first && !line.startsWith("//")),
    )
    expect(header.some((line) => line.includes("`.git/orbit`"))).toBe(true)
    expect(header.some((line) => line.includes("`.hg/orbit`"))).toBe(true)
  })
})
