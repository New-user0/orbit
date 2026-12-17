import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

const src = path.join(import.meta.dir, "..", "src")
const reminder = "session/reminder-text.ts"
const model = "session/model-text.ts"
const event = "session/event.ts"
const constructors = "session/model-events.ts"
const util = "../../util/src/reminder-text.ts"
const exceptions = new Map([
  [
    "session/runner/to-llm-message.ts neutralizeContent",
    "Adapters join tool result parts with nothing or a line break.",
  ],
  ["session/transfer.ts escapeImported", "Session imports store escaped rows before request assembly."],
])
const events = new Set(["Synthetic", "InstructionsUpdated"])
const brands = new Set(["Block", "Orbit", "Text"])
const escapes = new Set(["neutralize", "neutralizeParts", "oneLine", "heading", "TAG", "DANGLING"])

function findings(file: string, source: string, used = new Set<string>()) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const resolve = (specifier: ts.Expression | undefined) => {
    if (!specifier || !ts.isStringLiteral(specifier)) return
    const spec = specifier.text
    if (spec === "@orbit/core/session/model-text") return model
    if (spec === "@orbit/schema/session-event") return event
    if (spec === "@orbit/util/reminder-text") return util
    if (spec.startsWith(".")) {
      const resolved = path.posix.join(path.posix.dirname(file), spec).replace(/\.js$/, ".ts")
      return path.posix.extname(resolved) ? resolved : resolved + ".ts"
    }
  }
  const found: string[] = []
  const report = (kind: string, node: ts.Node) =>
    found.push(
      `${kind} ${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${node.getText(tree)}`,
    )
  const bindings = new Map<
    ts.Identifier,
    "escape" | "reminder" | "model" | "brand" | "orbit" | "bundled" | "asset" | "event"
  >()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const clause = statement.importClause
    if (!clause) continue
    if (ts.isStringLiteral(statement.moduleSpecifier) && /\.(txt|md)$/.test(statement.moduleSpecifier.text)) {
      if (clause.name) bindings.set(clause.name, "asset")
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const item of clause.namedBindings.elements) bindings.set(item.name, "asset")
      continue
    }
    const target = resolve(statement.moduleSpecifier)
    if (target !== reminder && target !== model && target !== util && target !== event) continue
    if (target === event) {
      if (file === constructors || clause.isTypeOnly) continue
      if (clause.name) bindings.set(clause.name, "event")
    }
    const imports = clause.namedBindings
    if (!imports) continue
    if (ts.isNamespaceImport(imports)) {
      bindings.set(imports.name, target === event ? "event" : target === model ? "model" : "reminder")
      continue
    }
    for (const item of imports.elements) {
      const name = (item.propertyName ?? item.name).text
      if (target === event) {
        if (item.isTypeOnly) continue
        if (events.has(name)) report("event", item)
        if (name === "SessionEvent" || name === "default") bindings.set(item.name, "event")
        continue
      }
      if (target === model && name === "ModelText") bindings.set(item.name, "model")
      if (target === model && brands.has(name)) bindings.set(item.name, "brand")
      if (target === model && (name === "orbit" || name === "bundled")) bindings.set(item.name, name)
      if (target === reminder && name === "ReminderText") bindings.set(item.name, "reminder")
      if (target !== model && escapes.has(name)) bindings.set(item.name, "escape")
    }
  }
  // Re-exports and dynamic imports need a scan even in files with no static bindings.
  const checker = bindings.size ? bind(tree) : undefined
  const binding = (node: ts.Node) => {
    if (!checker || !ts.isIdentifier(node)) return
    const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0]
    if (declaration && ts.isImportClause(declaration) && declaration.name) return bindings.get(declaration.name)
    if (declaration && (ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)))
      return bindings.get(declaration.name)
  }
  const brand = (node: ts.Node): boolean => {
    if (ts.isTypeReferenceNode(node)) {
      const name = node.typeName
      if (binding(name) === "brand") return true
      if (ts.isQualifiedName(name) && binding(name.left) === "model" && brands.has(name.right.text)) return true
    }
    return ts.forEachChild(node, brand) ?? false
  }
  const exposesEscapes = (node: ts.Node) => {
    if (ts.isExportDeclaration(node)) {
      const target = resolve(node.moduleSpecifier)
      if (target !== reminder && target !== util) return false
      const clause = node.exportClause
      if (!clause || ts.isNamespaceExport(clause)) return true
      return clause.elements.some((item) => escapes.has((item.propertyName ?? item.name).text))
    }
    if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return false
    const target = resolve(node.arguments[0])
    return target === reminder || target === util
  }
  const escape = (node: ts.Node) => {
    if (binding(node) === "escape") return true
    if (ts.isPropertyAccessExpression(node))
      return binding(node.expression) === "reminder" && escapes.has(node.name.text)
    return (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteral(node.argumentExpression) &&
      binding(node.expression) === "reminder" &&
      escapes.has(node.argumentExpression.text)
    )
  }
  const member = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
      return node.argumentExpression.text
  }
  const modelMember = (node: ts.Expression) => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && binding(node.expression) === "model")
      return member(node)
    return binding(node)
  }
  const visit = (node: ts.Node, owner: string) => {
    if (ts.isImportDeclaration(node)) return
    if (
      ts.isFunctionDeclaration(node) ||
      (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer))
    )
      owner = node.name?.getText(tree) ?? ""
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) &&
      brand(node.type)
    )
      report("brand", node)
    if (ts.isCallExpression(node)) {
      const name = modelMember(node.expression)
      if (name === "orbit") report("orbit", node)
      if (name === "bundled" && (node.arguments.length !== 1 || binding(node.arguments[0]) !== "asset"))
        report("bundled", node)
    }
    if (
      file !== constructors &&
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      events.has(member(node) ?? "") &&
      !ts.isPartOfTypeNode(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === "SessionEvent") ||
        binding(node.expression) === "event")
    ) {
      const call = node.parent
      const projection =
        file === "session/projector.ts" &&
        ts.isCallExpression(call) &&
        member(call.expression) === "project" &&
        call.arguments[0] === node
      if (!projection) report("event", node)
    }
    if (file !== reminder && exposesEscapes(node)) report("escape", node)
    if (file !== model && file !== reminder && escape(node)) {
      const site = `${file} ${owner}`
      if (exceptions.has(site)) return void used.add(site)
      report("escape", node)
    }
    ts.forEachChild(node, (child) => visit(child, owner))
  }
  visit(tree, "")
  return found
}

// Bind just this file. A parameter shadowing an import is a different symbol.
function bind(tree: ts.SourceFile) {
  const options = { noLib: true, noResolve: true, types: [] }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = () => tree
  return ts.createProgram([tree.fileName], options, host).getTypeChecker()
}

const core = 'import { ReminderText } from "../session/reminder-text.js"'
const shared = 'import { neutralize } from "@orbit/util/reminder-text"'
const branded = 'import { ModelText } from "../session/model-text.js"'

test.each([
  { imports: core, code: "ReminderText.neutralize(x)", kind: "escape" },
  { imports: core, code: "xs.map(ReminderText.oneLine)", kind: "escape" },
  { imports: core, code: 'ReminderText["neutralizeParts"]', kind: "escape" },
  ...["neutralize", "heading", "TAG", "DANGLING"].map((name) => ({
    imports: `import { ${name} } from "@orbit/util/reminder-text"`,
    code: name === "neutralize" ? "neutralize(x)" : `const rule = ${name}`,
    kind: "escape",
  })),
  ...["Orbit", "Text"].flatMap((name) => [
    { imports: branded, code: `x as ModelText.${name}`, kind: "brand" },
    { imports: `import type { ${name} } from "../session/model-text.js"`, code: `x as ${name}`, kind: "brand" },
  ]),
  { imports: branded, code: "ModelText.orbit(x)", kind: "orbit" },
  { imports: 'import { orbit } from "../session/model-text.js"', code: "orbit(x)", kind: "orbit" },
  { imports: 'import { bundled } from "../session/model-text.js"', code: "bundled(x)", kind: "bundled" },
  { imports: branded, code: "ModelText.orbit`hello`" },
  { imports: branded, code: 'ModelText.bundled("raw")', kind: "bundled" },
  { imports: branded, code: "ModelText.bundled(x)", kind: "bundled" },
  { imports: branded + '\nimport x from "./data.js"', code: "ModelText.bundled(x)", kind: "bundled" },
  {
    imports: branded + '\nimport x from "./data.md"',
    code: "function f(x: string) { ModelText.bundled(x) }",
    kind: "bundled",
  },
  ...["txt", "md"].map((ext) => ({
    imports: branded + `\nimport x from "./data.${ext}"`,
    code: "ModelText.bundled(x)",
    kind: undefined,
  })),
  ...["Synthetic", "InstructionsUpdated"].flatMap((name) => [
    { imports: "", code: `bus["publish"](SessionEvent["${name}"], data)`, kind: "event" },
    { imports: "", code: `bus.publish(SessionEvent.${name}, data)`, kind: "event" },
    { imports: "", code: `publishAll(SessionEvent.${name})`, kind: "event" },
    { imports: "", code: `const pair = [SessionEvent.${name}, data]`, kind: "event" },
    { imports: "", code: `bus.publishAll([[SessionEvent.${name}, data]])`, kind: "event" },
    { imports: "", code: `const event = SessionEvent.${name}; bus.publish(event, data)`, kind: "event" },
    { imports: "", code: `[SessionEvent.${name}][0]`, kind: "event" },
    { imports: "", code: `const event = SessionEvent["${name}"]`, kind: "event" },
    { imports: "", code: `import { ${name} } from "@orbit/schema/session-event"`, kind: "event" },
    { imports: "", code: `import { ${name} as event } from "../session/event.js"`, kind: "event" },
    { imports: 'import * as Events from "@orbit/schema/session-event"', code: `Events.${name}`, kind: "event" },
    { imports: 'import Events from "@orbit/schema/session-event"', code: `Events["${name}"]`, kind: "event" },
    { imports: 'import { SessionEvent as Events } from "../session/event.js"', code: `Events.${name}`, kind: "event" },
    { imports: "", code: `type Data = SessionEvent.${name}["data"]` },
    { imports: "", code: `type Event = typeof SessionEvent.${name}` },
    { imports: "", code: `interface Event extends SessionEvent.${name} {}` },
    { imports: "", code: `import type { ${name} } from "@orbit/schema/session-event"` },
    { imports: "", code: `import { type ${name} } from "../session/event"` },
  ]),
  { imports: branded, code: "x as ModelText.Block", kind: "brand" },
  { imports: branded, code: 'x as ModelText.Block<"skill">', kind: "brand" },
  { imports: branded, code: "<ModelText.Block>x", kind: "brand" },
  { imports: branded, code: "x satisfies readonly ModelText.Block[]", kind: "brand" },
  { imports: branded, code: 'ModelText.block("skill", x)' },
  { imports: "", code: "function neutralize(x: string) { return x }\nneutralize(x)" },
  { imports: shared, code: "function local(neutralize: (text: string) => string) { neutralize(x) }" },
])("checks the import binding of $code", (row) => {
  const results = findings("plugin/prompt-config.ts", `${row.imports}\n${row.code}`)
  expect(results.map((result) => result.split(" ")[0])).toEqual(row.kind ? [row.kind] : [])
})

test.each([
  { code: 'export { neutralize } from "./reminder-text.js"', escape: true },
  { code: 'export { neutralize as clean } from "./reminder-text.js"', escape: true },
  { code: 'export { TAG } from "@orbit/util/reminder-text"', escape: true },
  { code: 'export * from "./reminder-text.js"', escape: true },
  { code: 'export * from "@orbit/util/reminder-text"', escape: true },
  { code: 'export { render, isReminder } from "./reminder-text.js"', escape: false },
  { code: 'const load = () => import("../session/reminder-text.js")', escape: true },
  { code: 'import("@orbit/util/reminder-text")', escape: true },
  { code: 'import("./model-text.js")', escape: false },
])("checks module access in $code", (row) => {
  const results = findings("session/reminders.ts", row.code)
  expect(results.map((result) => result.split(" ")[0])).toEqual(row.escape ? ["escape"] : [])
})

test.each([
  { file: "session/model-events.ts", code: "[SessionEvent.Synthetic, data]", event: false },
  { file: model, code: "[SessionEvent.Synthetic, data]", event: true },
  { file: model, code: "bus.project(SessionEvent.Synthetic, run)", event: true },
  { file: "session/projector.ts", code: "bus.project(SessionEvent.Synthetic, run)", event: false },
  { file: "session/projector.ts", code: "bus.project(SessionEvent.InstructionsUpdated, run)", event: false },
  { file: "session/projector.ts", code: "bus.project(wrap(SessionEvent.Synthetic), run)", event: true },
  { file: "session/projector.ts", code: "bus.project(run, SessionEvent.Synthetic)", event: true },
  { file: "session/projector.ts", code: "project(SessionEvent.Synthetic, run)", event: true },
  { file: "session/projector.ts", code: "bus.publish(SessionEvent.Synthetic, data)", event: true },
])("checks event access in $file for $code", (row) => {
  const results = findings(row.file, row.code)
  expect(results.map((result) => result.split(" ")[0])).toEqual(row.event ? ["event"] : [])
})

test("core makes blocks only in model-text and uses only the two named escape exceptions", async () => {
  const used = new Set<string>()
  const found: string[] = []
  for await (const file of new Glob("**/*.ts").scan({ cwd: src }))
    found.push(...findings(file.replaceAll("\\", "/"), await Bun.file(path.join(src, file)).text(), used))
  expect(found).toEqual([])
  expect([...used].sort()).toEqual([...exceptions.keys()].sort())
})
