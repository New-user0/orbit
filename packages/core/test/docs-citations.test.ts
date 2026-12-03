import { describe, expect, test } from "bun:test"
import path from "path"

// Class 15: a claim in the docs is worth what the test it names pins. Each span below cites tests as a test file's path
// followed by double-quoted test titles, and the rows of a table test as double-quoted row names, so every claim about
// which case is pinned is a name this file can look up. Every quoted name must be a test, describe or row name in the
// file named before it, and a span that cites a table test below must quote every row of that table: a row a test drops
// while the docs still cite it, or a row a test adds that the docs do not list, fails here rather than in a review.
const root = path.join(import.meta.dir, "../../..")

// The table tests whose rows a span lists: the rows are the `name` strings between `from` and the test's title.
const tables = [
  {
    file: "packages/core/test/session-transfer.test.ts",
    from: 'describe("SessionTransfer.import: the session ID"',
    title: "an import with a malformed session ID is refused before anything is written",
  },
  {
    file: "packages/core/test/session-transfer.test.ts",
    from: 'describe("SessionTransfer.import: envelopes in imported text"',
    title: "imported text cannot forge an envelope, field by field",
  },
  {
    file: "packages/core/test/session-transfer.test.ts",
    from: "const places",
    title: "an import names its own folder, never",
  },
]

// The spans: a register row's pinning-test cell, or a bullet of a docs list with the lines that continue it. A unit that
// moves a row to Fixed, or adds a bullet that names its tests, adds its span here.
const spans = [
  { doc: "docs/follow-ups.md", start: "| FU-M1-082 |" },
  { doc: "docs/follow-ups.md", start: "| FU-M4-43 |" },
  { doc: "docs/follow-ups.md", start: "| FU-M4-113 |" },
  { doc: "docs/untrusted-repositories.md", start: "- A session file brought in by `SessionTransfer.import`" },
]

// The session import's notes, wrapped as the repository wraps prose, at 120 columns: no line is longer, and no line
// ends where the next one's first word would have fitted, so a sentence joined or cut mid-way in an edit shows here.
// A section runs from its heading to the next heading; a bullet, with the lines that continue it.
const wrapped = [
  { doc: "docs/upgrading.md", start: "### An imported session runs under your own rules, mode, model and agents" },
  { doc: "docs/untrusted-repositories.md", start: "- A session file brought in by `SessionTransfer.import`" },
]

const source = async (file: string) => {
  const found = Bun.file(path.join(root, file))
  return (await found.exists()) ? found.text() : ""
}

// The text of a span: a register row's last cell, or a bullet and the indented lines that continue it, on one line.
const spanText = (doc: string, start: string) => {
  const lines = doc.split(/\r?\n/)
  const at = lines.flatMap((line, index) => (line.startsWith(start) ? [index] : []))
  if (at.length !== 1) return undefined
  if (start.startsWith("| ")) return lines[at[0]].split(/(?<!\\)\|/).at(-2) ?? ""
  const end = lines.findIndex((line, index) => index > at[0] && !line.startsWith("  "))
  return lines
    .slice(at[0], end === -1 ? undefined : end)
    .map((line) => line.trim())
    .join(" ")
}

// Each quoted name with the test file named before it. A path can sit in a code span, and a code span holds no
// citation; `core/test/x.test.ts` is short for `packages/core/test/x.test.ts`.
const TEST_FILE = /(?:packages\/)?[a-z-]+\/test\/[\w./-]+\.test\.tsx?/
const citations = (text: string) =>
  [...text.matchAll(new RegExp(`\`([^\`]*)\`|(${TEST_FILE.source})|"([^"]+)"`, "g"))].reduce(
    (state: { file?: string; found: { file?: string; name: string }[] }, match) => {
      const named = (match[1] ?? match[2] ?? "").match(TEST_FILE)?.[0]
      const file = named ? (named.startsWith("packages/") ? named : `packages/${named}`) : state.file
      return { file, found: match[3] === undefined ? state.found : [...state.found, { file, name: match[3] }] }
    },
    { found: [] },
  ).found

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
// A test, describe or row of that name: the whole string, or the words a table's title starts with before its row
// (`title: ${row}` or `title ${row}`), so a cut that ends in the colon or mid-word names nothing.
const names = (code: string, name: string) =>
  new RegExp(
    `(?:\\b(?:it|test|describe)(?:\\.\\w+)?\\(\\s*|\\bname: )(["'\`])${escape(name)}(?:\\1|(?<=\\w):? \\$\\{)`,
  ).test(code)

const rowsOf = (code: string, table: { readonly from: string; readonly title: string }) => {
  const from = code.indexOf(table.from)
  const to = code.indexOf(table.title, from)
  if (from === -1 || to === -1) return []
  return [...code.slice(from, to).matchAll(/\bname: "([^"]+)"/g)].map((match) => match[1])
}

// What is wrong with a span of a doc, one line each: a span not found once, a span that cites nothing, a quoted name its
// file does not have, and a row of a cited table that the span does not list.
const problems = async (doc: string, start: string, read: (file: string) => Promise<string>, known = tables) => {
  const text = spanText(doc, start)
  if (text === undefined) return [`${start} is not found once`]
  const cited = citations(text)
  if (cited.length === 0) return [`${start} cites no test`]
  const missing = await Promise.all(
    cited.map(async (citation) =>
      citation.file && names(await read(citation.file), citation.name)
        ? []
        : [`${citation.file ?? "no file"} has no test or row "${citation.name}"`],
    ),
  )
  const unlisted = await Promise.all(
    known
      .filter((table) => cited.some((citation) => citation.file === table.file && citation.name === table.title))
      .map(async (table) => {
        const rows = rowsOf(await read(table.file), table)
        if (rows.length === 0) return [`"${table.title}" has no rows`]
        const quoted = new Set(cited.filter((citation) => citation.file === table.file).map((item) => item.name))
        return rows.filter((row) => !quoted.has(row)).map((row) => `"${table.title}" has row "${row}", not listed`)
      }),
  )
  return [...missing.flat(), ...unlisted.flat()]
}

// The lines of a section or bullet that are too long or end early. A code span counts as one word, as it is never cut.
const unwrapped = (doc: string, start: string) => {
  const lines = doc.split(/\r?\n/)
  const at = lines.findIndex((line) => line.startsWith(start))
  if (at === -1) return [`${start} is not found`]
  const end = lines.findIndex(
    (line, index) => index > at && (start.startsWith("#") ? line.startsWith("#") : !line.startsWith("  ")),
  )
  const span = lines.slice(at, end === -1 ? undefined : end)
  return span.flatMap((line, index) => {
    const next = (span[index + 1] ?? "").trim().match(/^(`[^`]*`\S*|\S+)/)?.[0]
    if (line.length > 120) return [`line ${at + index + 1} is ${line.length} columns`]
    // A heading or a blank line ends its block, so the line after it starts a new one.
    if (next && line.trim() !== "" && !line.startsWith("#") && line.length + 1 + next.length <= 120)
      return [`line ${at + index + 1} ends before "${next}"`]
    return []
  })
}

describe("docs that name the tests pinning them", () => {
  for (const note of wrapped)
    test(`${note.doc}: ${note.start} is wrapped at 120 columns`, async () => {
      expect(unwrapped(await source(note.doc), note.start)).toEqual([])
    })

  for (const span of spans)
    test(`${span.doc}: ${span.start} names only tests and rows that exist, and every row of a table it names`, async () => {
      expect(await problems(await source(span.doc), span.start, source)).toEqual([])
    })

  test("the checks find what they are meant to find (control)", async () => {
    const code = [
      'it.live("a test", () => {})',
      'const rows = [{ name: "a row" }, { name: "another row" }]',
      "for (const row of rows) it.live(`a table: ${row.name}`, () => {})",
      "it.live(`a table naming ${row.name} in ${field.name}`, () => {})",
    ].join("\n")
    expect(["a test", "a row", "a table", "a table naming"].filter((name) => !names(code, name))).toEqual([])
    expect(["a tes", "row", "a table:", "a table nam", "rows"].filter((name) => names(code, name))).toEqual([])
    expect(
      citations('`core/test/a.test.ts` "x" (rows "y" and "z"), packages/cli/test/b.test.ts "w", `"in code"`'),
    ).toEqual([
      { file: "packages/core/test/a.test.ts", name: "x" },
      { file: "packages/core/test/a.test.ts", name: "y" },
      { file: "packages/core/test/a.test.ts", name: "z" },
      { file: "packages/cli/test/b.test.ts", name: "w" },
    ])
    expect(spanText('| FU-1 | a | b | `core/test/a.test.ts` "x" |\n| FU-2 | c |', "| FU-1 |")).toBe(
      ' `core/test/a.test.ts` "x" ',
    )
    expect(spanText("- one\n  two\n- three", "- one")).toBe("- one two")
    // A line too long, a line that ends early (a code span measured whole), and a section or bullet that ends at the
    // next heading or bullet.
    const long = "word ".repeat(24) + "words"
    expect(unwrapped(`# a\n\n${long}\n# b`, "# a")).toEqual(["line 3 is 125 columns"])
    expect(unwrapped(`- one\n  two\n  three\n- ${"x".repeat(200)}`, "- one")).toEqual([
      'line 1 ends before "two"',
      'line 2 ends before "three"',
    ])
    expect(unwrapped(`# a\n${"x ".repeat(55)}\n\`${"y ".repeat(5)}\`\n\n# b\n${long}`, "# a")).toEqual([])
    expect(unwrapped(`# a\n${"x ".repeat(55)}\n${"y ".repeat(5)}`, "# a")).toEqual(['line 2 ends before "y"'])
    expect(unwrapped("# a", "# b")).toEqual(["# b is not found"])
    // A table's rows, a cited name the file lacks, a row of a cited table the span leaves out, a name cited before any
    // file, and a span not found once or citing nothing.
    const read = async (file: string) => (file === "packages/core/test/a.test.ts" ? code : "")
    const table = { file: "packages/core/test/a.test.ts", from: "const rows", title: "a table" }
    const check = (doc: string, known = [table]) => problems(doc, "- one", read, known)
    expect(await check('- one `core/test/a.test.ts` "a test", "a table" (rows "a row" and "another row")')).toEqual([])
    expect(await check('- one `core/test/a.test.ts` "a table" (rows "a row", "another row" and "a gone row")')).toEqual(
      ['packages/core/test/a.test.ts has no test or row "a gone row"'],
    )
    expect(await check('- one `core/test/a.test.ts` "a table" (rows "a row")')).toEqual([
      '"a table" has row "another row", not listed',
    ])
    expect(await check('- one `core/test/b.test.ts` "a test"')).toEqual([
      'packages/core/test/b.test.ts has no test or row "a test"',
    ])
    expect(await check('- one "a test" `core/test/a.test.ts`')).toEqual(['no file has no test or row "a test"'])
    expect(await check("- one `core/test/a.test.ts` and no name")).toEqual(["- one cites no test"])
    expect(await check("- one\n- one")).toEqual(["- one is not found once"])
    expect(await check('- one `core/test/a.test.ts` "a table"', [{ ...table, from: "gone" }])).toEqual([
      '"a table" has no rows',
    ])
  })
})
