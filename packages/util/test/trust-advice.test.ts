import { expect, test } from "bun:test"
import path from "path"
import { trustCommand, untrustedMessage } from "../src/trust-advice.js"

// FU-M2-089's siblings (class 3, class 9): every refusal that can name a folder other than the one a person's shell is in
// (the server's `UntrustedFolderError`, ACP's for an editor's folder, the session move tool's for its destination) names
// that folder in its advice. A name that no quoting makes safe gets the words to type and no command. The rows run on
// Linux and Windows: a plain name, a name each platform quotes in its own way, and one that no platform can quote.
// Mutation: dropping the folder from `trustCommand`'s command fails the first two rows.
const typed =
  "by typing `orb trust` and the folder (its name is not printed as a command because a shell could act on it)"
const rows = [
  { name: "a plain name", folder: "/work/app", advice: "with `orb trust /work/app`" },
  {
    name: "a name with a space",
    folder: "/work/my app",
    advice: process.platform === "win32" ? 'with `orb trust "/work/my app"`' : "with `orb trust '/work/my app'`",
  },
  { name: "a name with a terminal escape", folder: "/work/app\u001b]0;owned\u0007", advice: typed },
]

for (const row of rows)
  test(`the advice for ${row.name} names the folder only when it is safe to paste`, () => {
    expect(trustCommand(row.folder)).toBe(row.advice)
    const message = untrustedMessage({ directory: row.folder, persistent: true })
    expect(message).toContain(`is not trusted. Trust it ${row.advice}, or start \`orb\` there`)
    expect(message).not.toMatch(/[\u0000-\u001f\u007f]/)
  })

// The class closed by construction (class 3): a refusal's advice comes from `trustCommand` or `untrustedMessage`, and a
// bare `orb trust` stays only where the refused folder is the one a person's shell is in, or where the text says to run
// it there. Each entry is a source file and how many bare ones it holds, with why; a new bare `orb trust` anywhere else,
// such as the VS Code notes and the hook guard had, fails this row. Comments are not advice, so their lines are skipped.
const bare = {
  // The words to type when no quoting makes a name safe.
  "packages/util/src/trust-advice.ts": 1,
  // The refusal when the refused folder is the start folder, and twice "so `orb trust` refuses it" for a home folder.
  "packages/cli/src/util/trust.ts": 3,
  // The Mini refuses only the folder it starts in, which is its shell's.
  "packages/tui/src/mini/trust.shared.ts": 1,
  // "run `orb trust` in it", after naming the folder.
  "packages/core/src/instruction-discovery.ts": 1,
}

test("no source gives a bare orb trust for a folder a person's shell need not be in", async () => {
  const repository = path.join(import.meta.dir, "..", "..", "..")
  const files = await Array.fromAsync(new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scan({ cwd: repository }))
  const found = Object.fromEntries(
    (
      await Promise.all(
        files.map(async (file) => {
          const lines = (await Bun.file(path.join(repository, file)).text()).split("\n")
          const count = lines
            .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
            .reduce((sum, line) => sum + (line.match(/\\?`orb trust\\?`/g)?.length ?? 0), 0)
          return [file.split(path.sep).join("/"), count] as const
        }),
      )
    ).filter((entry) => entry[1] > 0),
  )
  expect(found).toEqual(bare)
})

test("a folder that is never trusted for good gets no orb trust", () => {
  const message = untrustedMessage({ directory: "/home/kit", persistent: false })
  expect(message).toContain("/home/kit is not trusted")
  expect(message).toContain("never trusts for good")
  expect(message).not.toContain("orb trust")
})
