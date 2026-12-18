import { expect, test } from "bun:test"
import { createAppFixture, promptReady } from "../fixture/app"
import { directory, json } from "../fixture/tui-client"
import { stringWidth } from "../../src/util/string-width"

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

// sweep-m6-a-tui-pickers (class 9, FU-M4-121): choosing a skill or a command puts its name in the text field, and a
// repository names both (a skill by its folder, a command by its file), so the name goes in written out. A plain name is
// the control and goes in as it is. Mutations: drop `plain` where a skill is inserted (`insertPart`), then where a
// command is (`insertSlash`).
test.each([
  ["@", "zzskill\u001b[2J", "@zzskill\\x1b[2J "],
  ["@", "zzplain", "@zzplain "],
  ["/", "zzcmd\u001b[2J", "/zzcmd\\x1b[2J "],
  ["/", "zzplain", "/zzplain "],
])("selecting a hostile skill or command inserts its name written out (%s%j)", async (prefix, name, held) => {
  await using setup = await createAppFixture({
    fetch: async (url) => {
      if (url.pathname === "/api/skill")
        return json({ location, data: [{ id: name, name: "x", description: "a skill", path: "/x", content: "" }] })
      if (url.pathname === "/api/command") return json({ location, data: [{ name, description: "a command" }] })
      if (url.pathname === "/api/fs/find") return json({ location, data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText(prefix + "zz")
  await setup.waitForFrame((frame) => frame.includes(prefix === "@" ? "a skill" : "a command"))
  await Bun.sleep(50)
  setup.mockInput.pressEnter()
  await setup.waitFor(() => setup.renderer.currentFocusedEditor?.plainText !== prefix + "zz")
  expect(setup.renderer.currentFocusedEditor?.plainText).toBe(held)
  expect(setup.renderer.currentFocusedEditor?.plainText).not.toMatch(/\p{C}/u)
})

// sweep-m6-a-tui-pickers (FU-M4-198): the / picker pads each name to the widest one, as the terminal draws it, so the
// descriptions start in one column whatever the names hold: a short name, a long one, two of two-cell characters and one with a control character.
// Mutations: pad by the name's UTF-16 length again, take the widest by length, leave the name unescaped before padding, or draw the padded name through `plain`, which trims the padding.
test("command descriptions start in one column", async () => {
  await using setup = await createAppFixture({
    width: 120,
    fetch: async (url) => {
      if (url.pathname === "/api/command")
        return json({
          location,
          data: [
            { name: "zza", description: "desc-one" },
            { name: "zzabcdef", description: "desc-two" },
            { name: "zz漢字", description: "desc-three" },
            // Widest as drawn (19 cells with the slash) though shorter than the built-in commands in characters.
            { name: "zz漢字漢字漢字漢字", description: "desc-four" },
            // Control characters are drawn four cells each, so the padding counts them as written out.
            { name: "zz\u001b[2Jx", description: "desc-five" },
          ],
        })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => promptReady(frame))
  await setup.mockInput.typeText("/zz")
  const frame = await setup.waitForFrame((frame) =>
    ["desc-one", "desc-two", "desc-three", "desc-four", "desc-five"].every((text) => frame.includes(text)),
  )
  const rows = frame.split("\n")
  const columns = ["desc-one", "desc-two", "desc-three", "desc-four", "desc-five"].map((text) => {
    const row = rows.find((row) => row.includes(text))!
    return stringWidth(row.slice(0, row.indexOf(text)))
  })
  expect(new Set(columns).size).toBe(1)
})
