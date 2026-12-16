import { describe, expect, test } from "bun:test"
import path from "path"

// Class 15: a claim in the docs is worth what the test it names pins. Each span below cites tests as a test file's path
// followed by double-quoted test titles, and the rows of a table test as double-quoted row names, so every claim about
// which case is pinned is a name this file can look up. Every quoted name must be a test, describe or row name in the
// file named before it, and a span that cites a table test below must quote every row of that table: a row a test drops
// while the docs still cite it, or a row a test adds that the docs do not list, fails here rather than in a review.
const root = path.join(import.meta.dir, "../../..")

// The table tests whose rows a span lists: the names `row` matches between `from` and `to` (the test's title when there
// is no `to`), by default the `name` strings of a table of objects. A row a span cites is a name of its file, as a test
// is, whatever spelling the table gives it: an array of strings, the first string of each tuple, or an object's keys.
type Table = {
  readonly file: string
  readonly from: string
  readonly to?: string
  readonly title: string
  readonly row?: RegExp
}
// The tables of sweep-m6-b-trust-2's note: its door-by-moment matrix, the tool doors revoked before a child's prompt,
// the core operations, the create order over HTTP, and the session routes with the two orders of the held read.
const MATRIX = "sweep-m6-b-trust-2 the refusal of a folder whose trust ended, at every door and moment"
const ROUTES = "every session route answers the core gate's refusal as the folder's 403"
const CREATE_ORDER =
  "a session is created in one order: the Location, the folder's trust, the mode, then the directories"
const OPERATIONS =
  "every core session operation that starts work, reads the folder or asks a model refuses an untrusted folder"
const PARTITION = "every session route that checks the folder or maps core's refusal is in one list"
const QUOTED = /"([^"]+)"/g
const TUPLE = /\[\s*"([^"]+)",/g
const sessionTrustTables: readonly Table[] = [
  {
    file: "packages/core/test/session-trust-matrix.test.ts",
    from: "const entries = [",
    to: "] as const",
    title: MATRIX,
    row: QUOTED,
  },
  {
    file: "packages/core/test/session-trust-matrix.test.ts",
    from: "const moments = [",
    to: "] as const",
    title: MATRIX,
    row: QUOTED,
  },
  {
    file: "packages/core/test/tool-subagent.test.ts",
    from: 'describe("sweep-m6-b-trust-2 a revoke before a child\'s prompt"',
    to: "] as const",
    title: "sweep-m6-b-trust-2 a revoke before a child's prompt",
  },
  {
    file: "packages/core/test/session-trust.test.ts",
    from: "const rows = {",
    to: "const outcomes",
    title: OPERATIONS,
    row: /^ {10}(?:"([^"]+)"|(\w+)): /gm,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const cells = [",
    to: "] as const",
    title: CREATE_ORDER,
    row: TUPLE,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const taken = [",
    to: "] as const",
    title: CREATE_ORDER,
    row: TUPLE,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const rows: readonly",
    to: "// Every session the server holds",
    title: ROUTES,
    row: /\[\s*"([^"]+)",\s*\d,/g,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const orders = [",
    to: "] as const",
    title: ROUTES,
    row: QUOTED,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const heldRoutes = {",
    to: "} as const",
    title: PARTITION,
    row: /^ {2}(?:"([^"]+)"|(\w+)): /gm,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const routeOnly = [",
    to: "] as const",
    title: PARTITION,
    row: TUPLE,
  },
  {
    file: "packages/server/test/trust-first.test.ts",
    from: "const coreOnly = [",
    to: "] as const",
    title: PARTITION,
    row: TUPLE,
  },
]
const tables: readonly Table[] = [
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
  ...sessionTrustTables,
]

// The notes of sweep-m6-b-trust-1 (FU-M4-371 and FU-M4-376): each upgrade note and each untrusted-repositories bullet
// of a visible change, with the register row that is fixed by it.
const locationNotes = [
  {
    doc: "docs/upgrading.md",
    start: "### A relative name in a path variable is read from the folder you start `orb` in",
  },
  { doc: "docs/upgrading.md", start: "### A Location must name an absolute folder" },
  { doc: "docs/upgrading.md", start: "### Revoking a grant by name, and a terminal for an unknown session" },
  { doc: "docs/upgrading.md", start: "### On Windows, a drive-relative folder on another drive is refused" },
  {
    doc: "docs/untrusted-repositories.md",
    start: "- A Location's folder is never read from the server's working folder",
  },
  { doc: "docs/untrusted-repositories.md", start: "- Two server doors name a folder without naming a Location" },
  { doc: "docs/untrusted-repositories.md", start: "- A folder or file that a door names besides its Location is read" },
]
const trustNotes = [
  {
    doc: "docs/upgrading.md",
    start: "### The trust store answers untrusted for a folder name the file system refuses",
  },
  {
    doc: "docs/untrusted-repositories.md",
    start: "- A folder name the disk refuses for a reason other than its not being",
  },
]

// The notes of sweep-m6-b-trust-2 (FU-M4-373): the upgrade note and the untrusted-repositories bullets of the core gate,
// of the routes that map it, and of the refusal's words.
const sessionTrustNote = {
  doc: "docs/upgrading.md",
  start: "### Core session operations refuse a folder that is not trusted themselves",
}
const sessionTrustNotes = [
  sessionTrustNote,
  { doc: "docs/untrusted-repositories.md", start: "- Core `Session` holds the gate for sessions itself" },
  { doc: "docs/untrusted-repositories.md", start: "- Each session route of the held-read table below checks" },
  { doc: "docs/untrusted-repositories.md", start: "- The refusal has one set of words, made in one place" },
]

// A register row moved to Fixed names every test that the notes of its fix cite, so a commit that adds a visible change
// and its note, and leaves the row as it was, fails here rather than in a review (class 15).
const covers = [
  { row: { doc: "docs/follow-ups.md", start: "| FU-M4-376 |" }, notes: locationNotes },
  { row: { doc: "docs/follow-ups.md", start: "| FU-M4-371 |" }, notes: trustNotes },
  { row: { doc: "docs/follow-ups.md", start: "| FU-M4-373 |" }, notes: sessionTrustNotes },
]

// A note that says what a door answers names every HTTP status that the test it cites takes as an answer, so a status
// the test accepts and the note leaves out fails here rather than in a review (class 15).
// A test that answers with numbers (`status: 403`, `ran(200)`) names its statuses by `status`.
const NUMBERED = /\b(?:status: |ran\()([1-5]\d\d)\b/g
const answered: readonly {
  readonly note: { readonly doc: string; readonly start: string }
  readonly file: string
  readonly title: string
  readonly status?: RegExp
}[] = [
  {
    note: { doc: "docs/upgrading.md", start: "### A Location must name an absolute folder" },
    file: "packages/server/test/location-directory.test.ts",
    title:
      "refuses a Location that is not an absolute folder at every door, and never reads one from the server's own folder",
  },
  { note: sessionTrustNote, file: "packages/server/test/trust-first.test.ts", title: CREATE_ORDER, status: NUMBERED },
  { note: sessionTrustNote, file: "packages/server/test/trust-first.test.ts", title: ROUTES, status: NUMBERED },
]

// The spans: a register row's pinning-test cell, a bullet of a docs list with the lines that continue it, or a section
// from its heading to the next heading. A unit that moves a row to Fixed, or adds a bullet or a note that names its
// tests, adds its span here.
const spans = [
  { doc: "docs/follow-ups.md", start: "| FU-M1-082 |" },
  { doc: "docs/follow-ups.md", start: "| FU-M4-43 |" },
  { doc: "docs/follow-ups.md", start: "| FU-M4-113 |" },
  { doc: "docs/follow-ups.md", start: "| FU-M6-023 |" },
  { doc: "docs/untrusted-repositories.md", start: "- A session file brought in by `SessionTransfer.import`" },
  { doc: "docs/untrusted-repositories.md", start: "- The top-level `permission_mode`, the mode a new top-level" },
  ...covers.flatMap((cover) => [cover.row, ...cover.notes]),
]

// The session import's notes, wrapped as the repository wraps prose, at 120 columns: no line is longer, and no line
// ends where the next one's first word would have fitted, so a sentence joined or cut mid-way in an edit shows here.
// A section runs from its heading to the next heading; a bullet, with the lines that continue it.
const wrapped = [
  { doc: "docs/upgrading.md", start: "### An imported session runs under your own rules, mode, model and agents" },
  { doc: "docs/untrusted-repositories.md", start: "- A session file brought in by `SessionTransfer.import`" },
  ...locationNotes,
  ...trustNotes,
  ...sessionTrustNotes,
]

const source = async (file: string) => {
  const found = Bun.file(path.join(root, file))
  return (await found.exists()) ? found.text() : ""
}

// The text of a span on one line: a register row's last cell, a bullet and the indented lines that continue it, or a
// section up to the next heading.
const spanText = (doc: string, start: string) => {
  const lines = doc.split(/\r?\n/)
  const at = lines.flatMap((line, index) => (line.startsWith(start) ? [index] : []))
  if (at.length !== 1) return undefined
  if (start.startsWith("| ")) return lines[at[0]].split(/(?<!\\)\|/).at(-2) ?? ""
  const end = lines.findIndex(
    (line, index) => index > at[0] && (start.startsWith("#") ? line.startsWith("#") : !line.startsWith("  ")),
  )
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
// The call a test's title follows. A test is called as `it`, `test` or `describe`, with modifiers (`it.live.skip`), with
// a condition or table first (`test.skipIf(...)(`, `test.each(rows)(`), by a name the file binds to one of them on its
// own line (`const posix = ... it.live`), or as an Effect test layer's method (`testEffect(layer).live(`).
const called = (code: string) => {
  const callers = [
    "it",
    "test",
    "describe",
    ...[...code.matchAll(/\bconst (\w+) = [^\n]*\b(?:it|test|describe)(?:\.\w+)*\r?$/gm)].map((match) => match[1]),
  ].join("|")
  return `(?:\\b(?:${callers})(?:\\.\\w+)*(?:\\((?:[^()]|\\([^()]*\\))*\\))?|\\.(?:live|effect|instance))\\(\\s*`
}
// A test, describe or row of that name: the whole string, or the words a table's title starts with before its row
// (`title: ${row}`, `title ${row}` or `title (${row})`), so a cut that ends in the colon or mid-word names nothing.
const names = (code: string, name: string) =>
  new RegExp(`(?:${called(code)}|\\bname: )(["'\`])${escape(name)}(?:\\1|(?<=\\w)(?::? | \\()\\$\\{)`).test(code)

// The citations of the notes that the row does not cite, one line each.
const uncovered = (row: string, notes: ReadonlyArray<string>) => {
  const named = new Set(citations(row).map((citation) => `${citation.file} "${citation.name}"`))
  return [...new Set(notes.flatMap((note) => citations(note).map((citation) => `${citation.file} "${citation.name}"`)))]
    .filter((citation) => !named.has(citation))
    .map((citation) => `${citation} is cited by a note and not by the row`)
}

// The statuses a test takes as an answer, by default each a quoted string in its body that starts with a status and a
// space (`"400 InvalidRequestError"`, `startsWith("431 ")`), that the note does not name, one line each. The body runs
// from the call of the test with that title (a comment that quotes the title is not it) to the next test or loop. A test
// in which `status` finds no status is spelt in a way this check does not read, so it says so rather than pass.
const unnamed = (note: string, code: string, title: string, status = /["'`]([1-5]\d\d) /g) => {
  const from = code.search(new RegExp(`${called(code)}["'\`]${escape(title)}`))
  if (from === -1) return [`"${title}" is not found`]
  const next = code.slice(from).search(/\n(?:it|test|describe|for)\b/)
  const body = code.slice(from, next === -1 ? undefined : from + next)
  const statuses = [...new Set([...body.matchAll(status)].map((match) => match[1]))]
  if (statuses.length === 0) return [`"${title}" answers with no status this check reads`]
  return statuses
    .filter((status) => !new RegExp(`\\b${status}\\b`).test(note))
    .map((status) => `the note does not name the ${status} answer of "${title}"`)
}

const rowsOf = (code: string, table: Table) => {
  const from = code.indexOf(table.from)
  const to = code.indexOf(table.to ?? table.title, from)
  if (from === -1 || to === -1) return []
  return [...code.slice(from, to).matchAll(table.row ?? /\bname: "([^"]+)"/g)].flatMap((match) =>
    match.slice(1).filter((group) => group !== undefined),
  )
}

// What is wrong with a span of a doc, one line each: a span not found once, a name in single quotes, a span that cites
// nothing, a quoted name its file does not have, and a row of a cited table that the span does not list. A name in single
// quotes is a citation this check cannot read, so a test renamed under it would stay cited: a span quotes in double
// quotes only (an apostrophe within a word, or a quote in a code span, is not a quote).
const problems = async (doc: string, start: string, read: (file: string) => Promise<string>, known = tables) => {
  const text = spanText(doc, start)
  if (text === undefined) return [`${start} is not found once`]
  const single = [...text.replace(/`[^`]*`/g, "code").matchAll(/(?:^|[\s(])'(\w[^']*)'/g)].map(
    (match) => `'${match[1]}' is in single quotes`,
  )
  const cited = citations(text)
  if (cited.length === 0) return [...single, `${start} cites no test`]
  const missing = await Promise.all(
    cited.map(async (citation) => {
      const code = citation.file ? await read(citation.file) : ""
      const rows = known.filter((table) => table.file === citation.file).flatMap((table) => rowsOf(code, table))
      return citation.file && (names(code, citation.name) || rows.includes(citation.name))
        ? []
        : [`${citation.file ?? "no file"} has no test or row "${citation.name}"`]
    }),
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
  return [...single, ...missing.flat(), ...unlisted.flat()]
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
    // A heading or a blank line ends its block, and a bullet starts one, so the line before a bullet may end early.
    if (next && next !== "-" && line.trim() !== "" && !line.startsWith("#") && line.length + 1 + next.length <= 120)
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

  for (const cover of covers)
    test(`${cover.row.start} names every test that the notes of its fix cite`, async () => {
      const text = async (span: { readonly doc: string; readonly start: string }) =>
        spanText(await source(span.doc), span.start) ?? `${span.start} is not found once`
      expect(uncovered(await text(cover.row), await Promise.all(cover.notes.map(text)))).toEqual([])
    })

  for (const item of answered)
    test(`${item.note.doc}: ${item.note.start} names every status "${item.title}" takes as an answer`, async () => {
      const note = spanText(await source(item.note.doc), item.note.start) ?? ""
      expect(unnamed(note, await source(item.file), item.title, item.status)).toEqual([])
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
    // A test behind a condition, a table or modifiers, and one called by a name bound to a test function.
    const called = [
      'test.skipIf(process.platform !== "win32")("on one platform", () => {})',
      'describe.skipIf(process.platform !== "linux")("a group", () => {})',
      'test.each(rows)(\n  "a row of $name",\n  () => {},\n)',
      'const posix = process.platform === "win32" ? it.live.skip : it.live\r',
      'posix("an alias", () => {})',
      'expect("not a test")',
      'const answer = "also not a test"',
    ].join("\n")
    expect(["on one platform", "a group", "a row of $name", "an alias"].filter((name) => !names(called, name))).toEqual(
      [],
    )
    expect(["not a test", "also not a test"].filter((name) => names(called, name))).toEqual([])
    // A note names every status its test takes, and only that test's: a status in a later test is not asked for.
    const answers = [
      'test("a door", () => {',
      '  const refusal = "400 Refused"',
      '  expect(answer.startsWith("431 ") || answer === `413 big`).toBe(true)',
      "  expect(response.status).toBe(200)",
      "})",
      'it("another door", () => expect(answer).toBe("500 Broken"))',
    ].join("\n")
    expect(unnamed("a 400 or a 413, or 431 first", answers, "a door")).toEqual([])
    expect(unnamed("a 400, never 4310", answers, "a door")).toEqual([
      'the note does not name the 431 answer of "a door"',
      'the note does not name the 413 answer of "a door"',
    ])
    expect(unnamed("", answers, "no door")).toEqual(['"no door" is not found'])
    // A section runs from its heading to the next one, and a row covers the notes only when it cites each of their tests.
    expect(spanText('# a\none "x"\ntwo\n## b\nthree', "# a")).toBe('# a one "x" two')
    expect(
      uncovered('`core/test/a.test.ts` "x", "y"', ['`core/test/a.test.ts` "y"', 'packages/core/test/a.test.ts "x"']),
    ).toEqual([])
    expect(uncovered('`core/test/a.test.ts` "x"', ['`core/test/b.test.ts` "x"', '`core/test/a.test.ts` "z"'])).toEqual([
      'packages/core/test/b.test.ts "x" is cited by a note and not by the row',
      'packages/core/test/a.test.ts "z" is cited by a note and not by the row',
    ])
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
    // A name in single quotes is refused, whether or not the span also cites in double quotes; an apostrophe within a
    // word, or single quotes in a code span, are not quotes.
    expect(await check("- one `core/test/a.test.ts` 'a test'")).toEqual([
      "'a test' is in single quotes",
      "- one cites no test",
    ])
    expect(await check("- one `core/test/a.test.ts` \"a test\" and ('a gone test')")).toEqual([
      "'a gone test' is in single quotes",
    ])
    expect(await check("- one `core/test/a.test.ts` \"a test\", the session's own, `'in code'`")).toEqual([])
    expect(await check("- one\n- one")).toEqual(["- one is not found once"])
    expect(await check('- one `core/test/a.test.ts` "a table"', [{ ...table, from: "gone" }])).toEqual([
      '"a table" has no rows',
    ])
    // The spellings of sweep-m6-b-trust-2's tests: a title before ` (${...})`, a test called as an Effect test layer's
    // method, and rows spelt as an array of strings, the first strings of tuples, or an object's keys, each between its
    // own `from` and `to`.
    const spelt = [
      "it.live(`a pair (${revoked})`, () => {})",
      'testEffect(layer).live(\n  "a layer test",\n  () => {},\n)',
      'const doors = ["one door", "two door"] as const',
      'const routes = [\n  ["a route", 1, () => ["POST", "/api"]],\n  [\n    "another route",\n    0,\n  ],\n] as const',
      'const ops = {\n  "an op": run(),\n  plain: run(),\n  nested: { inner: run() },\n}',
      "describe(`a matrix`, () => {})",
    ].join("\n")
    expect(["a pair", "a layer test"].filter((name) => !names(spelt, name))).toEqual([])
    expect(["a pai", "a pair (", "a layer"].filter((name) => names(spelt, name))).toEqual([])
    const spellings: readonly Table[] = [
      { file: "packages/core/test/s.test.ts", from: "const doors", to: "] as const", title: "a matrix", row: QUOTED },
      {
        file: "packages/core/test/s.test.ts",
        from: "const routes",
        to: "] as const",
        title: "a matrix",
        row: /\[\s*"([^"]+)",\s*\d,/g,
      },
      {
        file: "packages/core/test/s.test.ts",
        from: "const ops",
        to: "\n}",
        title: "a matrix",
        row: /^ {2}(?:"([^"]+)"|(\w+)): /gm,
      },
    ]
    expect(spellings.map((item) => rowsOf(spelt, item))).toEqual([
      ["one door", "two door"],
      ["a route", "another route"],
      ["an op", "plain", "nested"],
    ])
    const readSpelt = async (file: string) => (file === "packages/core/test/s.test.ts" ? spelt : "")
    const all = '"one door", "two door", "a route", "another route", "an op", "plain" and "nested"'
    expect(await problems(`- one \`core/test/s.test.ts\` "a matrix", ${all}`, "- one", readSpelt, spellings)).toEqual(
      [],
    )
    expect(await problems('- one `core/test/s.test.ts` "a matrix", "one door"', "- one", readSpelt, spellings)).toEqual(
      [
        '"a matrix" has row "two door", not listed',
        '"a matrix" has row "a route", not listed',
        '"a matrix" has row "another route", not listed',
        '"a matrix" has row "an op", not listed',
        '"a matrix" has row "plain", not listed',
        '"a matrix" has row "nested", not listed',
      ],
    )
    expect(await problems('- one `core/test/s.test.ts` "a pair", "inner"', "- one", readSpelt, spellings)).toEqual([
      'packages/core/test/s.test.ts has no test or row "inner"',
    ])
    // Bullets in a section start their own blocks, so the line before one may end early.
    expect(unwrapped("# a\n\nThe rows:\n- one\n- two\n# b", "# a")).toEqual([])
    expect(unwrapped("# a\n\n- one\n  two", "# a")).toEqual(['line 3 ends before "two"'])
    // Statuses a test answers with numbers, read from the test's own call, not a comment that quotes its title, up to the
    // next test or loop.
    const numbered = [
      "// as 'a door' shows",
      'it.live("a door", () => {',
      "  expect(answer).toEqual({ status: 409 })",
      "  expect(answers).toEqual({ create: ran(204) })",
      "})",
      "for (const order of orders) it.live(`another door: ${order}`, () => ran(500))",
    ].join("\n")
    expect(unnamed("a 409 or a 204", numbered, "a door", NUMBERED)).toEqual([])
    expect(unnamed("a 409", numbered, "a door", NUMBERED)).toEqual([
      'the note does not name the 204 answer of "a door"',
    ])
    expect(unnamed("a 409 or a 204", numbered, "a door")).toEqual(['"a door" answers with no status this check reads'])
  })
})
