import { expect, test } from "bun:test"
import { createAppFixture, promptReady } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"

// Skill and command text comes from repository files, so the @ and / pickers draw it through `plain`.
const hostile = "line\u001b]0;pwned\u0007 one‮\r\ntwo three"
const location = { directory, project: { id: "proj_test", directory, canonical: directory } }

// A clone names its files as it likes: the @ picker draws the names the server's file search found (`fs.find`, which
// reads ripgrep's `--null` records, so each is one whole name) through `plain` as well (class 9).
const files = [
  { path: "zzcut\rb.txt", type: "file" },
  { path: "zznotes\nsrc/auth.ts", type: "file" },
  { path: "zzesc\u001b[2Jb‮.txt", type: "file" },
  { path: "zzgood.txt", type: "file" },
]

async function draw(prefix: string, trusted: string) {
  await using setup = await createAppFixture({
    fetch: async (url) => {
      if (url.pathname === "/api/skill")
        return json({
          location,
          data: [
            { id: "zzskill\u001b[2J", name: "x", description: hostile, path: "/x", content: "" },
            { id: "zzgood", name: "x", description: "fine", path: "/y", content: "" },
          ],
        })
      if (url.pathname === "/api/command")
        return json({
          location,
          data: [
            { name: "zzcmd\u001b[2J", description: hostile },
            { name: "zzgood", description: "fine" },
          ],
        })
      if (url.pathname === "/api/fs/find") return json({ location, data: files })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText(prefix + "zz")
  return await setup.waitForFrame((frame) => frame.includes(trusted))
}

test.each([
  ["@", "@zzgood"],
  ["/", "/zzgood"],
])("the %s picker draws hostile skill and command text without control characters", async (prefix, trusted) => {
  const frame = await draw(prefix, trusted)
  expect(frame).toContain("fine")
  expect(frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
})

// Mutation: draw a file option's name as it came.
test("the @ picker draws a clone's file names written out, one row each", async () => {
  const frame = await draw("@", "zzgood.txt")
  expect(frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
  for (const name of ["zzcut\\x0db.txt", "zznotes\\nsrc/auth.ts", "zzesc\\x1b[2Jb\\u{202e}.txt"])
    expect(frame).toContain(name)
})
