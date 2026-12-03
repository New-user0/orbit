import { isBuiltin } from "node:module"
import path from "node:path"
import type { BuildMetafile } from "bun"
import ts from "typescript"

/**
 * The lookups of the CLI's dependencies that the rules of `verifyRuntimeLookups` fail and that load nothing from the
 * folder the binary starts in. Each entry names the end of one input's path and the exact lookup, as the build's error
 * prints it, and says why it is safe. Another lookup in the same input fails until an entry of its own gives its reason.
 */
export const lookupsInDependencies: readonly { input: string; lookup: string; reason: string }[] = [
  {
    input: "node_modules/@opentui/core/chunk-bun-sjw2d9bq.js",
    lookup: `requireModule("node:ffi")`,
    reason:
      "OpenTUI asks for node:ffi only when the runtime is not Bun, so the compiled binary never asks for it; Bun would look a node: name that it does not know up in the folder's node_modules",
  },
  ...["chunk-bun-sjw2d9bq.js", "parser.worker.js"].map((file) => ({
    input: `node_modules/@opentui/core/${file}`,
    lookup: "return globalWithWorker.Worker;",
    reason:
      "returns the runtime's Worker into `var Worker`, a name the check holds as a loader, so each `new Worker` of the file is checked",
  })),
  {
    input: "node_modules/@babel/core/lib/config/files/module-types.js",
    lookup: "(0, _rewriteStackTrace.endHiddenCallStack)(require)",
    reason:
      "Babel wraps require and calls the wrapper only with the computed path of a config file, a lookup by a computed name",
  },
  {
    input: "node_modules/js-yaml/lib/js-yaml/type/js/function.js",
    lookup: `_require('esprima')`,
    reason: "runtime-requires.ts replaces this module, so the bundle does not hold the lookup",
  },
  {
    input: "packages/core/src/pty/pty.bun.ts",
    lookup: `dlopen("kernel32.dll")`,
    reason:
      "Orbit opens kernel32.dll only on Windows, where it is one of the known DLLs that the loader maps from System32 and never looks up in a folder; elsewhere Bun would open a bare name from the folder",
  },
]

/**
 * Fails when a module of the build reaches a loader of the runtime in a way that the bundler does not follow, so the
 * metafile does not list the lookup and `verifyExternals` cannot see it. In a compiled binary each such lookup loads
 * the package, file or library that the folder the binary starts in supplies. Each input that the JavaScript loader
 * reads is parsed, so comments, parentheses and escapes do not hide a form, and an input that does not parse fails.
 *
 * `import.meta` passes only as a read of a name in `metaReads`, a destructuring of only those names, or a call of
 * `import.meta.require` whose arguments all name modules of the runtime. The loaders are `require`, `createRequire`,
 * `Worker` and `dlopen`: a name, a member of that name (`.x` or `["x"]`), an import or destructuring renamed from one,
 * or a name that a declaration anywhere in the same file binds one to. A loader passes when it is read with `typeof`
 * or for a member in `loaderReads`, when it is called or constructed with no constant argument other than the name of
 * a module of the runtime, and as the free `require(...)`, which the bundler lists. `createRequire(base)` is held to
 * the rule of the `require` it returns. Every other use (an argument, a return, an assignment, a property value, an
 * export under another name, `.call`, parentheses or a comma around it) fails, because the loader leaves what the
 * check can follow. A lookup whose name is built from a binding is not decided here (Known gaps in
 * docs/untrusted-repositories.md). An input that is not a file fails, since its source cannot be read.
 */
export async function verifyRuntimeLookups(metafile: BuildMetafile) {
  const found = (
    await Promise.all(
      Object.entries(metafile.inputs).map(async ([input, item]) => {
        // A key is relative to the working folder. Bun writes the key of an input on another drive as `../` up to the
        // root and then that drive's path, which `path.resolve` would join under the root of this drive.
        const file = path.resolve(input.replace(/^(?:\.\.\/)+(?=[A-Za-z]:\/)/, ""))
        const source = Bun.file(file)
        if (!(await source.exists())) return [`${input} (not a file, so its lookups cannot be read)`]
        if (!script.test(input) && item.format !== "esm" && item.format !== "cjs") return []
        const normal = file.replaceAll("\\", "/")
        return lookups(await source.text(), file)
          .filter(
            (lookup) =>
              !lookupsInDependencies.some((entry) => entry.lookup === lookup && normal.endsWith(`/${entry.input}`)),
          )
          .map((lookup) => `${lookup} (in ${input})`)
      }),
    )
  ).flat()
  if (found.length > 0)
    throw new Error(
      `Build leaves lookups to the runtime, which may load them from the folder the binary starts in: ${found.join(", ")}`,
    )
}

const script = /\.[cm]?[jt]sx?$/
const loaders = new Set(["require", "createRequire", "Worker", "dlopen"])
const metaReads = new Set(["url", "dir", "dirname", "file", "filename", "path", "main", "env", "resolve"])
// Members that load nothing. A `.require` read from one of them is a loader of its own.
const loaderReads = new Set(["resolve", "cache", "extensions", "main"])

/** The lookups in one source file that the metafile does not list, each as the text the build's error prints. */
function lookups(text: string, file: string) {
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
  // The parser recovers from a syntax error by guessing, and a guess can hide a lookup.
  const errors = (source as ts.SourceFile & { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics
  if (errors.length > 0)
    return [`a file that does not parse (${ts.flattenDiagnosticMessageText(errors[0].messageText, " ")})`]
  // The names that hold a loader in this file, each with the loader it holds. A pass may find another one assigned, so
  // the passes run until none is new.
  const aliases = new Map<string, string>()
  while (true) {
    const known = aliases.size
    const found: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && !metaUse(node))
        found.push(shown(node.parent))
      const renamed = renamedLoader(node)
      if (renamed) aliases.set(renamed.name, renamed.loader)
      const loader = loaderOf(node, aliases)
      if (loader) {
        const refused = judge(node, loader, bundled(node, aliases), aliases)
        if (refused) found.push(refused)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (aliases.size === known) return found
  }
}

function metaUse(node: ts.MetaProperty) {
  const parent = node.parent
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name))
    return parent.name.elements.every(
      (element) => !element.dotDotDotToken && metaReads.has(keyText(element.propertyName ?? element.name) ?? ""),
    )
  if (!ts.isPropertyAccessExpression(parent)) return false
  if (metaReads.has(parent.name.text)) return true
  // A call with `import.meta.require` as an argument has that argument, which names no module of the runtime.
  const call = parent.parent
  return parent.name.text === "require" && ts.isCallExpression(call) && call.arguments.every(runtimeModule)
}

// The local name that an import or a destructuring gives a loader under another name, and that loader.
function renamedLoader(node: ts.Node) {
  if (!(ts.isImportSpecifier(node) || ts.isBindingElement(node)) || !node.propertyName) return
  const loader = keyText(node.propertyName)
  if (loader === undefined || !loaders.has(loader) || !ts.isIdentifier(node.name)) return
  return { name: node.name.text, loader }
}

/** The loader that `node` names, or undefined. */
function loaderOf(node: ts.Node, aliases: Map<string, string>) {
  if (ts.isIdentifier(node))
    return isReference(node, aliases)
      ? (aliases.get(node.text) ?? (loaders.has(node.text) ? node.text : undefined))
      : undefined
  if (ts.isPropertyAccessExpression(node)) return loaders.has(node.name.text) ? node.name.text : undefined
  if (!ts.isElementAccessExpression(node)) return
  const name = folded(node.argumentExpression)
  return name !== undefined && loaders.has(name) ? name : undefined
}

// The bundler follows a call of the free `require` and lists what it names.
function bundled(node: ts.Node, aliases: Map<string, string>) {
  return ts.isIdentifier(node) && node.text === "require" && !aliases.has("require")
}

function isReference(node: ts.Identifier, aliases: Map<string, string>) {
  const parent = node.parent
  if (ts.isPropertyAccessExpression(parent)) return parent.name !== node
  // An export under another name, or of a name a loader was assigned to, passes a loader on to the modules that import
  // it, where the check would not know it.
  if (ts.isExportSpecifier(parent))
    return (
      (parent.propertyName ?? parent.name) === node && (parent.propertyName !== undefined || aliases.has(node.text))
    )
  if (ts.isShorthandPropertyAssignment(parent)) return true
  if (
    ts.isBindingElement(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isQualifiedName(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeQueryNode(parent)
  )
    return false
  // A declaration names what it declares; it does not read a loader.
  return (parent as ts.Node & { name?: ts.Node }).name !== node
}

/**
 * The text of the lookup when `loader`, named at `reference`, is used in a way the check cannot follow, or undefined.
 */
function judge(reference: ts.Node, loader: string, bundled: boolean, aliases: Map<string, string>): string | undefined {
  const parent = reference.parent
  if (ts.isTypeOfExpression(parent)) return
  if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === reference) {
    if (bundled && ts.isCallExpression(parent)) return
    // `createRequire` returns a `require` that the bundler does not follow.
    if (loader === "createRequire") return judge(parent, "require", false, aliases)
    const constant = parent.arguments?.find((argument) => isConstant(argument) && !runtimeModule(argument))
    if (!constant) return
    return `${ts.isNewExpression(parent) ? "new " : ""}${shown(parent.expression)}(${shown(constant)})`
  }
  // The loader cannot be the name of the member, which is a loader of its own.
  if (ts.isPropertyAccessExpression(parent) && loaderReads.has(parent.name.text)) return
  // A declaration that binds the loader to a name makes that name a loader of the file, so each use of it is judged.
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return shown(parent)
  aliases.set(parent.name.text, loader)
}

function runtimeModule(node: ts.Node) {
  const name = folded(node)
  return name !== undefined && isBuiltin(name)
}

/** Whether the source fixes the value of `node`: it is built only from literals. */
function isConstant(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isNumericLiteral(node)) return true
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => isConstant(span.expression))
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSpreadElement(node)
  )
    return isConstant(node.expression)
  if (ts.isBinaryExpression(node))
    return node.operatorToken.kind === ts.SyntaxKind.CommaToken
      ? isConstant(node.right)
      : isConstant(node.left) && isConstant(node.right)
  if (ts.isConditionalExpression(node)) return isConstant(node.whenTrue) || isConstant(node.whenFalse)
  if (ts.isArrayLiteralExpression(node)) return node.elements.some(isConstant)
  return false
}

/** The string that `node` spells, when it is a literal, a template or a `+` of them. */
function folded(node: ts.Node): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return folded(node.expression)
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = folded(node.left)
    const right = folded(node.right)
    return left === undefined || right === undefined ? undefined : left + right
  }
  if (!ts.isTemplateExpression(node)) return
  const spans = node.templateSpans.map((span) => folded(span.expression))
  if (spans.some((span) => span === undefined)) return
  return node.head.text + node.templateSpans.map((span, index) => spans[index] + span.literal.text).join("")
}

/** The text of a property name or an import's name, when the source fixes it. */
function keyText(node: ts.PropertyName | ts.ModuleExportName | ts.BindingName) {
  if (ts.isIdentifier(node) || ts.isStringLiteral(node)) return node.text
  if (ts.isComputedPropertyName(node)) return folded(node.expression)
}

// One line of at most 120 characters, as the build's error and `lookupsInDependencies` show a lookup.
function shown(node: ts.Node) {
  return node.getText().replace(/\s+/g, " ").slice(0, 120)
}
