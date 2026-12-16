import { Glob } from "bun"
import { expect, test } from "bun:test"
import path from "node:path"
import ts from "typescript"

const src = path.join(import.meta.dir, "..", "src")
const reminder = "session/reminder-text.ts"
const model = "session/model-text.ts"
const util = "../../util/src/reminder-text.ts"
const exceptions = new Map([
  [
    "session/runner/to-llm-message.ts neutralizeContent",
    "Adapters join tool result parts with nothing or a line break.",
  ],
  ["session/transfer.ts escapeImported", "Session imports store escaped rows before request assembly."],
])
const escapes = new Set(["neutralize", "neutralizeParts", "oneLine", "heading", "TAG", "DANGLING"])

function findings(file: string, source: string, used = new Set<string>()) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  if (file === model) return []
  const resolve = (specifier: ts.Expression | undefined) => {
    if (!specifier || !ts.isStringLiteral(specifier)) return
    const spec = specifier.text
    if (spec === "@orbit/util/reminder-text") return util
    if (spec.startsWith(".")) return path.posix.join(path.posix.dirname(file), spec).replace(/\.js$/, ".ts")
  }
  const bindings = new Map<ts.Identifier, "escape" | "reminder" | "model" | "block">()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const target = resolve(statement.moduleSpecifier)
    if (target !== reminder && target !== model && target !== util) continue
    const imports = statement.importClause?.namedBindings
    if (!imports) continue
    if (ts.isNamespaceImport(imports)) {
      bindings.set(imports.name, target === model ? "model" : "reminder")
      continue
    }
    for (const item of imports.elements) {
      const name = (item.propertyName ?? item.name).text
      if (target === model && name === "ModelText") bindings.set(item.name, "model")
      if (target === model && name === "Block") bindings.set(item.name, "block")
      if (target === reminder && name === "ReminderText") bindings.set(item.name, "reminder")
      if (target !== model && escapes.has(name)) bindings.set(item.name, "escape")
    }
  }
  // Re-exports and dynamic imports need a scan even in files with no static bindings.
  const checker = bindings.size ? bind(tree) : undefined
  const binding = (node: ts.Node) => {
    if (!checker || !ts.isIdentifier(node)) return
    const declaration = checker.getSymbolAtLocation(node)?.declarations?.[0]
    if (declaration && (ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration)))
      return bindings.get(declaration.name)
  }
  const found: string[] = []
  const brand = (node: ts.Node): boolean => {
    if (ts.isTypeReferenceNode(node)) {
      const name = node.typeName
      if (binding(name) === "block") return true
      if (ts.isQualifiedName(name) && binding(name.left) === "model" && name.right.text === "Block") return true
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
  const visit = (node: ts.Node, owner: string) => {
    if (ts.isImportDeclaration(node)) return
    if (
      ts.isFunctionDeclaration(node) ||
      (ts.isVariableDeclaration(node) && node.initializer && ts.isArrowFunction(node.initializer))
    )
      owner = node.name?.getText(tree) ?? ""
    const report = (kind: string) =>
      found.push(
        `${kind} ${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1} ${node.getText(tree)}`,
      )
    if (
      (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) &&
      brand(node.type)
    )
      report("brand")
    if (file !== reminder && exposesEscapes(node)) report("escape")
    if (file !== reminder && escape(node)) {
      const site = `${file} ${owner}`
      if (exceptions.has(site)) return void used.add(site)
      report("escape")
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

test("core makes blocks only in model-text and uses only the two named escape exceptions", async () => {
  const used = new Set<string>()
  const found: string[] = []
  for await (const file of new Glob("**/*.ts").scan({ cwd: src }))
    found.push(...findings(file.replaceAll("\\", "/"), await Bun.file(path.join(src, file)).text(), used))
  expect(found).toEqual([])
  expect([...used].sort()).toEqual([...exceptions.keys()].sort())
})
