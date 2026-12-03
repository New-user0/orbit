import { isBuiltin } from "node:module"
import path from "node:path"
import type { BuildMetafile } from "bun"
import ts from "typescript"
import { lookupsInDependencies } from "./runtime-requires"

/**
 * Fails when a module of the build reaches a loader or a resolver of the runtime in a way that the bundler did not
 * resolve, so that the compiled binary could load the package, file or library that the folder it starts in supplies.
 * Each input that the JavaScript loader reads is parsed, so comments, parentheses and escapes do not hide a form, and
 * an input that does not parse, or is not a file, fails. Every lookup fails unless one of these rules passes it, or an
 * entry of `lookupsInDependencies` in runtime-requires.ts holds its exact text in its input:
 *
 * - A call of the free `require` or `require.resolve`, or an `import()`, passes when it has one argument (an `import()`
 *   may add attributes that are all string literals), is not called with `?.`, and the metafile lists, for that input
 *   and that kind, the name that the argument spells with string literals, parentheses and `+`: the bundler resolved
 *   it, and `verifyExternals` judges what it left to the runtime.
 * - A call of any other `require`, of `import.meta.require` or `import.meta.resolve`, of what `createRequire` returns
 *   or its `.resolve`, of `Bun.resolve` or `Bun.resolveSync`, and the calls above, pass when their one argument is a
 *   plain string literal that names a module of the runtime.
 * - `new Worker(...)` and `dlopen(...)` pass only through an entry.
 *
 * The loaders are `require`, `createRequire`, `Worker`, `dlopen`, `resolveSync` and `Bun`: a name, a member of that
 * name (`.x` or `["x"]`), an import or destructuring renamed from one, or a name that a declaration anywhere in the
 * same file binds one to. A name is held as its loader even where a parameter or a declaration of its own shadows it.
 * A loader also passes when it is read with `typeof` or `!`, or for `.cache`, `.extensions` or `.main`, and `Bun` for
 * any member but `resolve` or in a destructuring that does not take `resolve`.
 * `import.meta` passes only as a read of a name in `metaReads`, a destructuring of only those names, or one of the
 * calls above. Every other use (an argument, a return, an assignment, a property value, an export under another name,
 * `.call`, parentheses or a comma around it) fails, because the loader leaves what the check can follow. Returns the
 * entries whose lookup is in the sources of the build, whether the entry held it or the metafile listed it.
 */
export async function verifyRuntimeLookups(metafile: BuildMetafile) {
  const held = new Set<(typeof lookupsInDependencies)[number]>()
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
        const listed: Listed = {
          names: new Set(item.imports.map((record) => `${record.kind} ${record.original ?? record.path}`)),
          seen: [],
        }
        const entry = (lookup: string) =>
          lookupsInDependencies.find((item) => item.lookup === lookup && normal.endsWith(`/${item.input}`))
        const refused = lookups(await source.text(), file, listed)
        // An entry for a lookup that this build resolved still holds it in the build of another target, which drops it.
        for (const lookup of [...refused, ...listed.seen]) {
          const used = entry(lookup)
          if (used) held.add(used)
        }
        return refused.filter((lookup) => !entry(lookup)).map((lookup) => `${lookup} (in ${input})`)
      }),
    )
  ).flat()
  if (found.length > 0)
    throw new Error(
      `Build leaves lookups to the runtime, which may load them from the folder the binary starts in: ${found.join(", ")}`,
    )
  return held
}

const script = /\.[cm]?[jt]sx?$/
// The names the metafile lists for one input, each as `<kind> <name>`, and the lookups that passed for being listed.
type Listed = { names: ReadonlySet<string>; seen: string[] }
const loaders = new Set(["require", "createRequire", "Worker", "dlopen", "resolveSync", "Bun"])
const metaReads = new Set(["url", "dir", "dirname", "file", "filename", "path", "main", "env"])
// Members that load nothing. A `.require` read from one of them is a loader of its own.
const loaderReads = new Set(["cache", "extensions", "main"])

/**
 * The lookups in one source file that no rule passes, each as the text the build's error prints. Each lookup that
 * passes because the metafile lists it is added to `listed.seen`.
 */
function lookups(text: string, file: string, listed: Listed) {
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
      const refused = ts.isMetaProperty(node)
        ? node.keywordToken === ts.SyntaxKind.ImportKeyword
          ? metaUse(node)
          : undefined
        : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          ? loads(node, true, listed, "dynamic-import")
          : judged(node, aliases, listed)
      if (refused) found.push(refused)
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (aliases.size === known) return found
  }
}

// What the rules say of `node` when it names a loader, after recording a loader that it renames.
function judged(node: ts.Node, aliases: Map<string, string>, listed: Listed) {
  const renamed = renamedLoader(node)
  if (renamed) aliases.set(renamed.name, renamed.loader)
  const loader = loaderOf(node, aliases)
  if (!loader) return
  // The free `require` is the one the bundler resolves, and the only one whose lookups the metafile lists.
  const free = ts.isIdentifier(node) && node.text === "require" && !aliases.has("require")
  return judge(node, loader, free ? listed : undefined, aliases)
}

function metaUse(node: ts.MetaProperty) {
  const parent = node.parent
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name))
    return parent.name.elements.every(
      (element) => !element.dotDotDotToken && metaReads.has(keyText(element.propertyName ?? element.name) ?? ""),
    )
      ? undefined
      : shown(parent)
  if (!ts.isPropertyAccessExpression(parent)) return shown(parent)
  // `import.meta.require` is judged as a loader of its own, by its member name.
  if (metaReads.has(parent.name.text) || parent.name.text === "require") return
  const call = parent.parent
  if (parent.name.text !== "resolve" || !calls(call, parent)) return shown(call)
  return loads(call, true)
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
  const name = memberName(node)
  return name !== undefined && loaders.has(name) ? name : undefined
}

// The name of the member that `node` reads, when the source fixes it.
function memberName(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node)) return folded(node.argumentExpression)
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
 * The text of the lookup when `loader`, named at `reference`, is used in a way that no rule passes, or undefined.
 * `listed` is the metafile's list for the free `require`, and undefined for every other loader.
 */
function judge(
  reference: ts.Node,
  loader: string,
  listed: Listed | undefined,
  aliases: Map<string, string>,
): string | undefined {
  const parent = reference.parent
  if (ts.isTypeOfExpression(parent)) return
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return
  if (calls(parent, reference)) {
    // `createRequire` returns a `require` that the bundler does not follow.
    if (loader === "createRequire") return judge(parent, "require", undefined, aliases)
    return loads(parent, loader === "require" || loader === "resolveSync", listed, "require-call")
  }
  if (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === reference
  ) {
    const member = memberName(parent)
    if (member === "resolve" && (loader === "require" || loader === "Bun"))
      return calls(parent.parent, parent) ? loads(parent.parent, true, listed, "require-resolve") : shown(parent.parent)
    // `Bun.resolveSync` is judged as a loader of its own.
    if (loader === "Bun" && member !== undefined) return
    // The loader cannot be the name of the member, which is a loader of its own.
    if (ts.isPropertyAccessExpression(parent) && loaderReads.has(parent.name.text)) return
  }
  // A destructuring of `Bun` that does not take `resolve` by its own name leaves only members that look nothing up, and
  // `resolveSync`, which is a loader of the file by its name or by the one it is renamed to.
  if (loader === "Bun" && ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name))
    return parent.name.elements.every((element) => {
      const key = element.dotDotDotToken ? undefined : keyText(element.propertyName ?? element.name)
      return key !== undefined && key !== "resolve"
    })
      ? undefined
      : shown(parent)
  // A declaration that binds the loader to a name makes that name a loader of the file, so each use of it is judged.
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return shown(parent)
  aliases.set(parent.name.text, loader)
}

function calls(node: ts.Node, callee: ts.Node): node is ts.CallExpression | ts.NewExpression {
  return (ts.isCallExpression(node) || ts.isNewExpression(node)) && node.expression === callee
}

/**
 * The text of a call of a loader, unless it has one argument, is not called with `?.`, and that argument either spells a
 * name the metafile lists for the input with `kind`, or is a plain string literal that names a module of the runtime
 * and the loader loads modules.
 */
function loads(call: ts.CallExpression | ts.NewExpression, modules: boolean, listed?: Listed, kind?: string) {
  const args = call.arguments ?? []
  // An `import()` may carry its attributes, which the bundler reads along with the name.
  const attributes = kind === "dynamic-import" && args.length === 2 && literalAttributes(args[1])
  if ((args.length !== 1 && !attributes) || (ts.isCallExpression(call) && call.questionDotToken)) return shown(call)
  const name = spelled(args[0])
  if (listed && name !== undefined && listed.names.has(`${kind} ${name}`)) return void listed.seen.push(shown(call))
  if (modules && ts.isStringLiteralLike(args[0]) && isBuiltin(args[0].text)) return
  return shown(call)
}

// Whether `node` is `{ with: { ... } }` whose attributes are all plain string literals.
function literalAttributes(node: ts.Node) {
  if (!ts.isObjectLiteralExpression(node) || node.properties.length !== 1) return false
  const property = node.properties[0]
  if (!ts.isPropertyAssignment(property) || keyText(property.name) !== "with") return false
  const value = property.initializer
  return (
    ts.isObjectLiteralExpression(value) &&
    value.properties.every(
      (attribute) =>
        ts.isPropertyAssignment(attribute) &&
        keyText(attribute.name) !== undefined &&
        ts.isStringLiteralLike(attribute.initializer),
    )
  )
}

/** The string that `node` spells when the bundler folds it: a literal, in parentheses or joined by `+`. */
function spelled(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text
  if (ts.isParenthesizedExpression(node)) return spelled(node.expression)
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.PlusToken) return
  const left = spelled(node.left)
  const right = spelled(node.right)
  return left === undefined || right === undefined ? undefined : left + right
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
