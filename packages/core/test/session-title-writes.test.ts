import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

// Class 9, for every write of a session's title in core. Whoever names a session chose the text, and every client and
// the session list show it, so each write goes through the one escape, `StoredTitle.of` (src/session/stored-title.ts),
// where it writes (clients-ux-21 part 2, coordinator decision of 10 December after review round 2).
//
// A title is written by a publish of `session.created` or `session.renamed`, whose projection stores what the event
// holds; by a projection that copies a title the session table already holds; and by the migration of an older
// database, in SQL. The guard parses each file with TypeScript's own parser and finds every one of them, so a new
// write fails here until it escapes its title, and every write has a row below that names the test that pins it with
// control and format characters.

const src = path.join(import.meta.dir, "..", "src")

// Each write of a title, by file, and the test that sends it a title with ESC ] 0 BEL, CSI 2 K, U+009B and U+202E.
const pinned: Record<string, string> = {
  "session.ts session.created": [
    'server/test/session-create.test.ts "POST /api/session stores a title written out"',
    'config/command-subagent.test.ts "a subagent command from a command file names its child written out"',
    `tool-subagent.test.ts "stores a child's title the model wrote written out, from an Agent call and a workflow agent"`,
    `plugin/session-remove.test.ts "a plugin's session create stores its title written out"`,
  ].join("; "),
  "session/session.ts session.renamed": [
    'server/test/session-create.test.ts "PATCH /api/session stores a title written out"',
    'tool-orbit.test.ts "stores a title the model renames a session to written out"',
    `plugin/session-remove.test.ts "a plugin's session update stores its title written out"`,
  ].join("; "),
  "session/title.ts session.renamed":
    'session-title.test.ts "a title from the model is stored written out", "a title from the hook is stored written out"',
  "session/transfer.ts session.created":
    'session-transfer.test.ts "an import stores a title with control and format characters written out"',
  "database/v1-migration.bun.ts sql":
    'v1-migration.test.ts "a migrated session from the V1 table stores its title written out", "a migrated session from a previous V2 database stores its title written out"',
}

// Values a projection writes that are not escaped where they are written, and why.
const copied: ReadonlyArray<readonly [file: string, value: string, reason: string]> = [
  [
    "session/projector.ts",
    "event.data.title",
    "the title of the session.created or session.renamed event, written out by its publish (this file)",
  ],
  [
    "session/projector.ts",
    "forkTitle(parent.title ?? undefined)",
    "a fork's title, made from its parent's stored title and a number",
  ],
  ["database/v1-migration.bun.ts", "...transformed.session", "TransformResult's session, whose type picks no title"],
]

const events = new Set(["SessionEvent.Created", "SessionEvent.Renamed"])

type Write = { readonly site: string; readonly value: string; readonly escaped: boolean }

/** Every write of a session title in `source`: where it is, the expression written, and whether it is escaped. */
function writes(source: string, file: string): Write[] {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: Write[] = []
  const constants = new Map<string, ts.Expression>()
  const collect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      constants.set(node.name.text, node.initializer)
    ts.forEachChild(node, collect)
  }
  collect(sourceFile)
  const text = (node: ts.Node) => node.getText(sourceFile).replace(/\s+/g, " ")
  // `StoredTitle.of(...)`, a constant made from one, or a call that only shortens one (a cut).
  const escaped = (node: ts.Expression): boolean => {
    const inner = ts.isParenthesizedExpression(node) ? node.expression : node
    if (ts.isCallExpression(inner) && text(inner.expression) === "StoredTitle.of") return true
    if (ts.isCallExpression(inner)) return inner.arguments.length > 0 && inner.arguments.every(escaped)
    if (ts.isIdentifier(inner)) {
      const initializer = constants.get(inner.text)
      return initializer !== undefined && escaped(initializer)
    }
    return false
  }
  const title = (site: string, payload: ts.Expression | undefined): void => {
    const inner = payload !== undefined && ts.isParenthesizedExpression(payload) ? payload.expression : payload
    if (inner !== undefined && ts.isConditionalExpression(inner))
      return [inner.whenTrue, inner.whenFalse].forEach((branch) => title(site, branch))
    if (inner === undefined || !ts.isObjectLiteralExpression(inner))
      return void found.push({ site, value: inner === undefined ? "" : text(inner), escaped: false })
    for (const property of inner.properties) {
      // A spread of object literals is read as they are; any other spread could carry a title the guard cannot see.
      if (ts.isSpreadAssignment(property)) {
        const spread = ts.isParenthesizedExpression(property.expression)
          ? property.expression.expression
          : property.expression
        if (ts.isConditionalExpression(spread) || ts.isObjectLiteralExpression(spread)) title(site, spread)
        else found.push({ site, value: text(property), escaped: false })
      }
      if (ts.isShorthandPropertyAssignment(property) && property.name.text === "title")
        found.push({ site, value: "title", escaped: escaped(property.name) })
      if (ts.isPropertyAssignment(property) && property.name.getText(sourceFile) === "title")
        found.push({ site, value: text(property.initializer), escaped: escaped(property.initializer) })
    }
  }
  const visit = (node: ts.Node) => {
    // A publish: the event and its payload, as the arguments of a call or the items of a `publishAll` entry. A
    // projection or a listener takes a function in the payload's place, and reads.
    if (ts.isPropertyAccessExpression(node) && events.has(text(node))) {
      const parent = node.parent
      const siblings = ts.isCallExpression(parent)
        ? parent.arguments
        : ts.isArrayLiteralExpression(parent)
          ? parent.elements
          : undefined
      const next = siblings?.[siblings.indexOf(node) + 1]
      if (
        siblings !== undefined &&
        siblings.indexOf(node) >= 0 &&
        next !== undefined &&
        !ts.isArrowFunction(next) &&
        !ts.isFunctionExpression(next)
      )
        title(`${file} ${node.name.text === "Created" ? "session.created" : "session.renamed"}`, next)
    }
    // A projection's write of the session table, through Drizzle.
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === "values" || node.expression.name.text === "set") &&
      /\b(?:insert|update)\(SessionTable\)/.test(text(node.expression.expression))
    )
      title(`${file} projection`, node.arguments[0])
    // SQL that writes the session table's title column: each needs a value that went through the escape.
    if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
      const literal = ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(" ")
        : node.text
      if (/\b(?:INSERT\b[^;]*\bINTO|UPDATE)\s+[`"]?session(?:_v2)?[`"]?[\s(][^;]*\btitle\b/i.test(literal)) {
        const spans = ts.isTemplateExpression(node) ? node.templateSpans.map((span) => span.expression) : []
        const value = spans.find((span) => text(span).startsWith("StoredTitle.of("))
        found.push({ site: `${file} sql`, value: value ? text(value) : literal.trim(), escaped: value !== undefined })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

test.each([
  {
    name: "a publish that escapes its title",
    source: "bus.publish(SessionEvent.Renamed, { sessionID, title: StoredTitle.of(input.title) })",
    found: [["row.ts session.renamed", "StoredTitle.of(input.title)", true]],
  },
  {
    name: "a publish of a raw title",
    source: "bus.publish(SessionEvent.Renamed, { sessionID, title: input.title })",
    found: [["row.ts session.renamed", "input.title", false]],
  },
  {
    name: "an entry of publishAll",
    source: "bus.publishAll([[SessionEvent.Created, { sessionID, title: input.title }, { location }]])",
    found: [["row.ts session.created", "input.title", false]],
  },
  {
    name: "a constant cut once it is escaped",
    source: 'const title = truncate(StoredTitle.of(generated ?? ""))\nbus.publish(SessionEvent.Renamed, { title })',
    found: [["row.ts session.renamed", "title", true]],
  },
  {
    name: "a raw constant",
    source: "const title = input.title.trim()\nbus.publish(SessionEvent.Renamed, { title })",
    found: [["row.ts session.renamed", "title", false]],
  },
  {
    name: "a raw value beside an escaped one",
    source: "bus.publish(SessionEvent.Renamed, { title: join(StoredTitle.of(a), b) })",
    found: [["row.ts session.renamed", "join(StoredTitle.of(a), b)", false]],
  },
  {
    name: "a spread payload",
    source: "bus.publish(SessionEvent.Created, { ...input, sessionID })",
    found: [["row.ts session.created", "...input", false]],
  },
  {
    name: "a spread of a condition between object literals",
    source: "db.update(SessionTable).set({ ...(a ? { title: input.title } : {}), id })",
    found: [["row.ts projection", "input.title", false]],
  },
  {
    name: "a payload in a variable",
    source: "bus.publish(SessionEvent.Renamed, payload)",
    found: [["row.ts session.renamed", "payload", false]],
  },
  { name: "a projection reads", source: "bus.project(SessionEvent.Renamed, (event) => write(event))", found: [] },
  { name: "a type", source: "type A = typeof SessionEvent.Created.Type", found: [] },
  {
    name: "a projection's write",
    source: "db.update(SessionTable).set({ title: event.data.title, time_updated: 1 })",
    found: [["row.ts projection", "event.data.title", false]],
  },
  {
    name: "SQL that copies a title",
    source: "tx.run(sql`INSERT INTO session_v2 (id, title) SELECT id, title FROM session`)",
    found: [["row.ts sql", "INSERT INTO session_v2 (id, title) SELECT id, title FROM session", false]],
  },
  {
    name: "SQL that writes an escaped title",
    source: "tx.run(sql`INSERT INTO session_v2 (id, title) VALUES (${id}, ${StoredTitle.of(row.title)})`)",
    found: [["row.ts sql", "StoredTitle.of(row.title)", true]],
  },
  {
    name: "SQL that renames",
    source: "db.run(`UPDATE \\`session\\` SET title = ${name}`)",
    found: [["row.ts sql", "UPDATE `session` SET title =", false]],
  },
  {
    name: "SQL that writes no title",
    source: "tx.run(`UPDATE \\`session_v2\\` SET \\`permission\\` = NULL;`)",
    found: [],
  },
])("the guard reads $name", (row) => {
  expect(writes(row.source, "row.ts").map((write) => [write.site, write.value, write.escaped])).toEqual(row.found.map((item) => [...item]))
})

test("every write of a session title in core goes through StoredTitle.of, and each has a row that pins it", async () => {
  const found: Write[] = []
  for await (const file of new Glob("**/*.ts").scan({ cwd: src }))
    found.push(...writes(await Bun.file(path.join(src, file)).text(), file.replaceAll("\\", "/")))
  const raw = found
    .filter((write) => !write.escaped)
    .filter((write) => !copied.some(([file, value]) => write.site === `${file} projection` && write.value === value))
  expect(raw).toEqual([])
  expect(
    [...new Set(found.filter((write) => !write.site.endsWith(" projection")).map((write) => write.site))].sort(),
  ).toEqual(Object.keys(pinned).sort())
})
