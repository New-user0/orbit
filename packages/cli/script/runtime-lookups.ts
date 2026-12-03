import { isBuiltin } from "node:module"
import path from "node:path"
import type { BuildMetafile } from "bun"
import ts from "typescript"
import { lookupsInDependencies } from "./runtime-requires"
import { inertModules, requireSurface, runtimeModules, runtimeSurface } from "./runtime-surface"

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
 *   or its `.resolve`, of `getBuiltinModule`, of `Bun.resolve` or `Bun.resolveSync`, and the calls above, pass when
 *   their one argument is a plain string literal that names a module of the runtime.
 * - Every other loader passes only through an entry.
 *
 * The loaders are the members that runtime-surface.ts classifies as loaders. One of them is a name, a member of that
 * name (`.x` or `["x"]`), an import or destructuring renamed from one, or a name that a declaration anywhere in the same
 * file binds one to. A name is held as its loader even where a parameter or a declaration of its own shadows it. A
 * loader also passes when it is read with `typeof` or `!`. A member of a `require` is judged as `requireSurface` in
 * runtime-surface.ts classifies it: `extensions` as the loader `_extensions`, `resolve` by the rule above, and one it
 * classifies as inert (`cache`, `main`) passes. A read of a member of any other loader fails.
 * An owned loader (`Bun.build`, `WebAssembly.instantiate`) fails where it is read from its owner. The check follows
 * such an owner from its module's specifier, from a member that is the owner (`default`, `Bun`, `WebAssembly`), and
 * through an import, a destructuring, a binding, a `require`, an `await import()` or `getBuiltinModule`; any other use
 * of it fails. A module of the runtime passes only when runtime-surface.ts classifies it in `runtimeModules` or
 * `inertModules`, so each module of its `bannedModules` (`bun:ffi`, `node:vm`, `node:wasi`, `node:repl`,
 * `node:inspector`) fails wherever it is named, whatever is taken from it.
 * `import.meta` passes only as a read of a name in `metaReads`, a destructuring of only those names, or one of the
 * calls above. Every other use (an argument, a return, an assignment, a property value, an export under another name
 * or in an exported declaration, `.call`, parentheses or a comma around it) fails, because the loader leaves what the
 * check can follow. Returns the entries whose lookup is in the sources of the build, whether the entry held it or the
 * metafile listed it.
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
const members = Object.values(runtimeSurface).flatMap((entry) => Object.entries(entry.members))
// The loaders that fail by their name, through whatever object they are read.
const loaders = new Set(members.flatMap(([name, kind]) => (kind === "loader" ? [name] : [])))
// The loaders that pass a plain string literal naming a module of the runtime; the first two return that module.
const moduleLoaders = new Set(["require", "getBuiltinModule", "resolveSync"])
// The entries that the check follows, which are those that hold an owned loader.
const followed = new Set(
  Object.entries(runtimeSurface).flatMap(([key, entry]) =>
    Object.values(entry.members).includes("owned loader") ? [key] : [],
  ),
)
// A followed entry that an entry the check does not follow holds is found by its name, wherever it is read (`Bun`).
const namedOwners = new Map(
  Object.entries(runtimeSurface).flatMap(([key, entry]) =>
    followed.has(key)
      ? []
      : Object.entries(entry.members).flatMap(([name, kind]) =>
          typeof kind === "object" && followed.has(kind.owner) ? [[name, kind.owner] as const] : [],
        ),
  ),
)
const metaReads = new Set(["url", "dir", "dirname", "file", "filename", "path", "main", "env"])
// The members of the runtime's `require` that load nothing. A `.require` read from one of them is a loader of its own.
const requireReads = new Set(requireSurface.inert.split(" "))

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
  // The names that hold a loader or a followed owner in this file, each with what it holds. A pass may find another one
  // assigned, so the passes run until none is new.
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
          ? (loads(node, true, listed, "dynamic-import") ?? imports(node, aliases))
          : ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node)
            ? declared(node, aliases)
            : judged(node, aliases, listed)
      if (refused) found.push(refused)
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (aliases.size === known) return found
  }
}

// What the rules say of `node` when it names a loader or a followed owner, after recording one that it renames.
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

// The local name that an import or a destructuring gives a loader or a named owner under another name, and what it is.
function renamedLoader(node: ts.Node) {
  if (!(ts.isImportSpecifier(node) || ts.isBindingElement(node)) || !node.propertyName) return
  const name = keyText(node.propertyName)
  const loader = name === undefined ? undefined : named(name)
  if (loader === undefined || !ts.isIdentifier(node.name)) return
  return { name: node.name.text, loader }
}

/** The loader or followed owner that `name` names wherever it is read. */
function named(name: string) {
  return loaders.has(name) ? name : namedOwners.get(name)
}

/** The loader or followed owner that `node` names, or undefined. */
function loaderOf(node: ts.Node, aliases: Map<string, string>) {
  if (ts.isIdentifier(node))
    return isReference(node, aliases) ? (aliases.get(node.text) ?? named(node.text)) : undefined
  const name = memberName(node)
  return name === undefined ? undefined : named(name)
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
  if (followed.has(loader)) return owned(reference, loader, aliases)
  const parent = reference.parent
  if (ts.isTypeOfExpression(parent)) return
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return
  if (calls(parent, reference)) {
    // `createRequire` returns a `require` that the bundler does not follow.
    if (loader === "createRequire") return judge(parent, "require", undefined, aliases)
    return (
      loads(parent, moduleLoaders.has(loader), listed, "require-call") ??
      (loader === "resolveSync" ? undefined : obtained(parent, aliases))
    )
  }
  if (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === reference
  ) {
    // Only the members of `require` are classified, so a member of another loader fails below.
    const member = loader === "require" ? memberName(parent) : undefined
    if (member !== undefined && requireReads.has(member)) return
    const kind =
      member !== undefined && Object.hasOwn(requireSurface.members, member) ? requireSurface.members[member] : undefined
    if (kind === "require.resolve")
      return calls(parent.parent, parent) ? loads(parent.parent, true, listed, "require-resolve") : shown(parent.parent)
    if (kind !== undefined) return judge(parent, kind, undefined, aliases)
  }
  // A declaration that binds the loader to a name makes that name a loader of the file, so each use of it is judged.
  return bound(parent, loader, aliases)
}

/**
 * What the rules say of a use of `owner`, an entry that holds an owned loader: a read of a member that is not one, a
 * destructuring that takes none, and a binding to a name, which the check then follows, pass.
 */
function owned(reference: ts.Node, owner: string, aliases: Map<string, string>): string | undefined {
  const parent = reference.parent
  if (ts.isTypeOfExpression(parent)) return
  if (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) return
  // A statement that drops the owner, such as a `require` of the module for its effect, hands it to nothing.
  if (ts.isExpressionStatement(parent)) return
  const ownerMembers = runtimeSurface[owner].members
  if (
    (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
    parent.expression === reference
  ) {
    const member = memberName(parent)
    if (member === undefined) return shown(parent)
    const kind = ownerMembers[member]
    if (kind === "owned loader") {
      if (ts.isTypeOfExpression(parent.parent)) return
      // `Bun.resolve` returns a path, as `require.resolve` does.
      if (owner === "Bun" && member === "resolve")
        return calls(parent.parent, parent) ? loads(parent.parent, true) : shown(parent.parent)
      return shown(calls(parent.parent, parent) ? parent.parent : parent)
    }
    if (typeof kind === "object" && followed.has(kind.owner)) return owned(parent, kind.owner, aliases)
    return
  }
  // A destructuring follows each owner it takes, and fails when it takes an owned loader out of its owner.
  if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name))
    return parent.name.elements.every((element) => {
      const key = element.dotDotDotToken ? undefined : keyText(element.propertyName ?? element.name)
      const kind = key === undefined ? "owned loader" : ownerMembers[key]
      if (kind === "owned loader") return false
      if (typeof kind !== "object" || !followed.has(kind.owner)) return true
      if (!ts.isIdentifier(element.name)) return false
      aliases.set(element.name.text, kind.owner)
      return true
    })
      ? undefined
      : shown(parent)
  return bound(parent, owner, aliases)
}

// Binds `held` to the name a declaration gives it, which the check then follows, or fails on any other use.
function bound(parent: ts.Node, held: string, aliases: Map<string, string>) {
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return shown(parent)
  // An exported declaration passes the name on to the modules that import it, where the check would not know it.
  const statement = parent.parent.parent
  if (
    ts.isVariableStatement(statement) &&
    statement.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword)
  )
    return shown(parent)
  aliases.set(parent.name.text, held)
}

/**
 * What the rules say of the module that a call of `require` or `getBuiltinModule` returns, when its one argument names
 * a module of the runtime: one that runtime-surface.ts does not classify fails, and one the check follows is judged as
 * that owner.
 */
function obtained(call: ts.CallExpression | ts.NewExpression, aliases: Map<string, string>) {
  const argument = call.arguments?.[0]
  if (!argument || !ts.isStringLiteralLike(argument) || !isBuiltin(argument.text)) return
  const entry = runtimeEntry(argument.text)
  if (entry === undefined) return shown(call)
  if (followed.has(entry)) return owned(call, entry, aliases)
}

// The same for an `import()`, whose promise is followed only through `await`.
function imports(call: ts.CallExpression, aliases: Map<string, string>) {
  const argument = call.arguments[0]
  if (!ts.isStringLiteralLike(argument) || !isBuiltin(argument.text)) return
  const entry = runtimeEntry(argument.text)
  if (entry === undefined) return shown(call)
  if (!followed.has(entry)) return
  return ts.isAwaitExpression(call.parent) ? owned(call.parent, entry, aliases) : shown(call)
}

/**
 * What the rules say of an import or an export from a module of the runtime: one that runtime-surface.ts does not
 * classify fails, and for one the check follows, each owner imported is followed, and an import of an owned loader, or
 * an export of one or of an owner, fails.
 */
function declared(
  node: ts.ImportDeclaration | ts.ExportDeclaration | ts.ImportEqualsDeclaration,
  aliases: Map<string, string>,
) {
  const specifier = ts.isImportEqualsDeclaration(node)
    ? ts.isExternalModuleReference(node.moduleReference)
      ? node.moduleReference.expression
      : undefined
    : node.moduleSpecifier
  const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly
  if (!specifier || !ts.isStringLiteral(specifier) || !isBuiltin(specifier.text) || typeOnly) return
  const entry = runtimeEntry(specifier.text)
  if (entry === undefined) return shown(node)
  if (!followed.has(entry)) return
  const ownerMembers = runtimeSurface[entry].members
  // What an imported or exported member is: `taken` for an owned loader or a followed owner, which an export passes on.
  const taken = (member: string) => {
    const kind = ownerMembers[member]
    return kind === "owned loader" || (typeof kind === "object" && followed.has(kind.owner))
  }
  if (ts.isExportDeclaration(node))
    return !node.exportClause ||
      ts.isNamespaceExport(node.exportClause) ||
      node.exportClause.elements.some((element) => taken(keyText(element.propertyName ?? element.name) ?? ""))
      ? shown(node)
      : undefined
  if (ts.isImportEqualsDeclaration(node)) return void aliases.set(node.name.text, entry)
  const clause = node.importClause
  if (!clause) return
  const imported = ownerMembers.default
  if (clause.name && typeof imported === "object") aliases.set(clause.name.text, imported.owner)
  const bindings = clause.namedBindings
  if (!bindings) return
  if (ts.isNamespaceImport(bindings)) return void aliases.set(bindings.name.text, entry)
  for (const element of bindings.elements) {
    const kind = element.isTypeOnly ? undefined : ownerMembers[keyText(element.propertyName ?? element.name) ?? ""]
    if (kind === "owned loader") return shown(node)
    if (typeof kind === "object" && followed.has(kind.owner)) aliases.set(element.name.text, kind.owner)
  }
}

// The entry of runtime-surface.ts that a module of the runtime is, or undefined when that file does not classify it.
function runtimeEntry(name: string) {
  const canonical = name.replace(/^node:/, "")
  return runtimeModules[canonical] ?? (canonical in inertModules ? "" : undefined)
}

function calls(node: ts.Node, callee: ts.Node): node is ts.CallExpression | ts.NewExpression {
  return (ts.isCallExpression(node) || ts.isNewExpression(node)) && node.expression === callee
}

/**
 * The text of a call of a loader, unless it has one argument, is not called with `?.`, and that argument either spells a
 * name the metafile lists for the input with `kind`, or is a plain string literal that names a module of the runtime
 * that runtime-surface.ts classifies, and the loader loads modules.
 */
function loads(call: ts.CallExpression | ts.NewExpression, modules: boolean, listed?: Listed, kind?: string) {
  const args = call.arguments ?? []
  // An `import()` may carry its attributes, which the bundler reads along with the name.
  const attributes = kind === "dynamic-import" && args.length === 2 && literalAttributes(args[1])
  if ((args.length !== 1 && !attributes) || (ts.isCallExpression(call) && call.questionDotToken)) return shown(call)
  const name = spelled(args[0])
  if (listed && name !== undefined && listed.names.has(`${kind} ${name}`)) return void listed.seen.push(shown(call))
  if (modules && ts.isStringLiteralLike(args[0]) && isBuiltin(args[0].text) && runtimeEntry(args[0].text) !== undefined)
    return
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
