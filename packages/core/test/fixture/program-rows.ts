import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import {
  CLI_STALL_LIMIT,
  CLIENT_STALL_LIMIT,
  CORE_STALL_LIMIT,
  FLOW_STALL_LIMIT,
  SDK_STALL_LIMIT,
  SERVER_STALL_LIMIT,
  SIMULATION_STALL_LIMIT,
  stallLimit,
  TUI_STALL_LIMIT,
  UTIL_STALL_LIMIT,
  VSCODE_STALL_LIMIT,
} from "./runner-stall"

// Which test rows can start a program, read from the source, for runner-stall-policy.test.ts. A row (a `test` or `it`
// call, or a hook) can start one when a name it uses leads to one of these, by the names each module declares and
// imports: `child_process` (imported or required), `cross-spawn`, `Bun.spawn`, `Bun.spawnSync`, Bun's `$`, `bun-pty`,
// `@lydell/node-pty` and the PTY imports (`#pty`), and Effect's `ChildProcess` and `ChildProcessSpawner`. A module of the tests (a folder named `test`) is followed name by name, so
// a fixture that starts a program in one function does not mark its others; a module of the product (`src`) is followed
// whole, through every module it imports, statically or with `import()`, because a service it builds can start a
// program whatever name a row uses to reach it. A program started only through a name built at run time (a module path
// in a variable) is not seen.

export interface Row {
  readonly file: string
  // The test module that registers the row for `file`, when it is not `file` itself.
  readonly helper?: string
  readonly line: number
  readonly title: string
  // The row's own limit (its third argument, or a hook's second), or the file's `setDefaultTimeout`, in milliseconds;
  // `undefined` when neither is given, and `NaN` when one is given that is not a number written in the file. A limit that
  // depends on the row (`row.starts === false ? undefined : CORE_STALL_LIMIT`) is the smaller of its branches.
  readonly limit: number | undefined
  // Set when a branch of the row's limit is `undefined` and no file default stands in, so the package default is one of
  // its limits as well.
  readonly orDefault?: true
  readonly starts: boolean
}

const repo = path.resolve(import.meta.dir, "../../../..")

// The one declaration that starts a program and is not followed: `removeTree` lists, through PowerShell, what still
// holds a folder only once a removal has already failed past its deadline (docs/known-failures.md,
// server-load-timeouts), so it is no part of a row that passes.
const passedOver = new Set([path.join(repo, "packages/core/test/fixture/remove-tree.ts") + "#running"])

interface Module {
  readonly file: string
  readonly source: ts.SourceFile
  // A name bound in the module, at any depth, to what its declarations name; one name declared twice keeps both.
  readonly names: Map<string, Set<string>>
  readonly imports: Map<string, { readonly from: string; readonly name: string }>
  // The names it imports a way to start a program by, and the names whose declarations start one themselves.
  readonly spawning: ReadonlySet<string>
  readonly direct: Set<string>
  readonly anywhere: boolean
  readonly dynamic: string[]
}

const modules = new Map<string, Module | undefined>()
const load = (file: string) => {
  if (!modules.has(file)) modules.set(file, read(file))
  return modules.get(file)
}

export function programRows(files: readonly string[]) {
  // The product modules that start a program, or import one that does: every module reached from the first one asked
  // about is read once, and a module is marked as soon as one it imports is.
  const product = new Map<string, boolean>()
  const productStarts = (file: string): boolean => {
    if (!product.has(file)) {
      const reached = new Map<string, string[]>()
      const pending = [file]
      while (pending.length > 0) {
        const next = pending.pop()!
        if (reached.has(next) || product.has(next)) continue
        const module = load(next)
        const targets = [
          ...new Set([...[...(module?.imports.values() ?? [])].map((item) => item.from), ...(module?.dynamic ?? [])]),
        ].flatMap((from) => resolve(next, from) ?? [])
        reached.set(next, targets.filter(isProduct))
        if (module?.anywhere) product.set(next, true)
        pending.push(...targets.filter(isProduct))
      }
      const grow = (): void => {
        const before = product.size
        reached.forEach((targets, item) => {
          if (!product.has(item) && targets.some((target) => product.get(target) === true)) product.set(item, true)
        })
        if (product.size > before) grow()
      }
      grow()
      reached.forEach((_, item) => product.has(item) || product.set(item, false))
    }
    return product.get(file) === true
  }
  // A name of a test module leads to the names its declarations use, in that module or, through an import, in another;
  // every name reached from the first one asked about is read once, and a name is marked as soon as one it leads to is.
  const named = new Map<string, boolean>()
  const leads = (module: Module, name: string): { readonly marked: boolean; readonly next: [Module, string][] } => {
    if (passedOver.has(`${module.file}#${name}`)) return { marked: false, next: [] }
    if (module.direct.has(name)) return { marked: true, next: [] }
    const used = module.names.get(name)
    if (used !== undefined)
      return { marked: false, next: [...used].filter((item) => item !== name).map((item) => [module, item]) }
    const imported = module.imports.get(name)
    const target = imported === undefined ? undefined : resolve(module.file, imported.from)
    if (imported === undefined || target === undefined) return { marked: false, next: [] }
    if (isProduct(target)) return { marked: productStarts(target), next: [] }
    const other = load(target)
    if (other === undefined) return { marked: false, next: [] }
    if (imported.name === "*") return { marked: false, next: [...other.names.keys()].map((item) => [other, item]) }
    return { marked: false, next: [[other, imported.name]] }
  }
  const starts = (module: Module, name: string): boolean => {
    const first = `${module.file}#${name}`
    if (!named.has(first)) {
      const reached = new Map<string, string[]>()
      const pending: [Module, string][] = [[module, name]]
      while (pending.length > 0) {
        const [owner, item] = pending.pop()!
        const key = `${owner.file}#${item}`
        if (reached.has(key) || named.has(key)) continue
        const found = leads(owner, item)
        reached.set(
          key,
          found.next.map(([other, next]) => `${other.file}#${next}`),
        )
        if (found.marked) named.set(key, true)
        pending.push(...found.next)
      }
      const grow = (): void => {
        const before = named.size
        reached.forEach((next, key) => {
          if (!named.has(key) && next.some((item) => named.get(item) === true)) named.set(key, true)
        })
        if (named.size > before) grow()
      }
      grow()
      reached.forEach((_, key) => named.has(key) || named.set(key, false))
    }
    return named.get(first) === true
  }

  const rowsOf = (module: Module, fileDefault: { value: number; at: number } | undefined, via?: string) => {
    const rowNames = rowFunctions(module, load)
    return calls(module.source).flatMap((call) => {
      const kind = rowKind(call, module, rowNames)
      if (kind === undefined) return []
      const used = identifiers(call)
      const argument = call.arguments[kind === "hook" ? 1 : 2]
      // `it.live` and the rest of core/test/lib/effect.ts register a row with the limit they are given, and the call that
      // gives it is read as the row. Another function that passes its limit through is not followed to its callers, so
      // its row counts as one whose limit is not a number written in the file.
      const passed = argument !== undefined && ts.isIdentifier(argument) && isParameter(argument)
      if (passed && /[\\/]test[\\/]lib[\\/]effect\.ts$/.test(module.file)) return []
      // A helper's rows are registered while the file that calls it loads, so that file's default applies.
      const inherited =
        fileDefault !== undefined && (via !== undefined || fileDefault.at <= call.getStart(module.source))
          ? fileDefault.value
          : undefined
      const branches = passed
        ? [NaN]
        : (argument === undefined ? [undefined] : branchesOf(argument)).map((branch) =>
            branch === undefined ? inherited : evaluate(branch, module),
          )
      const given = branches.filter((value) => value !== undefined)
      const title = kind === "hook" ? `(${rootName(call.expression)})` : titleOf(call.arguments[0], module.source)
      return [
        {
          file: relative(via ?? module.file),
          ...(via === undefined ? {} : { helper: relative(module.file) }),
          line: module.source.getLineAndCharacterOfPosition(call.getStart(module.source)).line + 1,
          title,
          limit: given.length === 0 ? undefined : Math.min(...given),
          ...(given.length > 0 && given.length < branches.length ? { orDefault: true as const } : {}),
          starts:
            startsHere(call, module.spawning) ||
            [...used].some((name) => module.direct.has(name) || starts(module, name)),
        } satisfies Row,
      ]
    })
  }

  return files.flatMap((file) => {
    const module = load(file)
    if (module === undefined) return []
    const fileDefault = defaultTimeout(module)
    // The test modules this file imports that register rows of their own, such as a table of rows that several files
    // share.
    const helpers = [...new Set([...module.imports.values()].map((item) => resolve(file, item.from)))].flatMap(
      (target) => {
        if (target === undefined || isProduct(target) || /\.test\.tsx?$/.test(target)) return []
        const helper = load(target)
        return helper === undefined ? [] : [helper]
      },
    )
    return [...rowsOf(module, fileDefault), ...helpers.flatMap((helper) => rowsOf(helper, fileDefault, file))]
  })
}

// The `setDefaultTimeout` of each file that sets one, whether or not its rows start a program.
// Each `setDefaultTimeout` of the files, whether or not their rows start a program. One inside a function or a block
// (`topLevel: false`) sets the default only once it runs, which the scan does not follow.
export function fileDefaults(files: readonly string[]) {
  return files.flatMap((file) => {
    const module = load(file)
    if (module === undefined) return []
    return calls(module.source)
      .filter((call) => ts.isIdentifier(call.expression) && call.expression.text === "setDefaultTimeout")
      .map((call) => ({
        file: relative(file),
        limit: call.arguments[0] === undefined ? NaN : evaluate(call.arguments[0], module),
        topLevel: ts.isExpressionStatement(call.parent) && ts.isSourceFile(call.parent.parent),
      }))
  })
}

const relative = (file: string) => path.relative(repo, file).split(path.sep).join("/")

// Every test file of a package, its `src` and `test` folders.
export function testFiles(pkg: string) {
  const root = path.join(repo, "packages", pkg)
  return ["src", "test"].flatMap((folder) =>
    [...new Bun.Glob("**/*.test.{ts,tsx}").scanSync({ cwd: path.join(root, folder) })].map((file) =>
      path.join(root, folder, file),
    ),
  )
}

const isProduct = (file: string) => /[\\/]packages[\\/][^\\/]+[\\/]src[\\/]/.test(file) && !/\.test\.tsx?$/.test(file)

function resolve(from: string, specifier: string) {
  const base = specifier.startsWith(".")
    ? path.resolve(path.dirname(from), specifier)
    : specifier.startsWith("@orbit/")
      ? path.join(repo, "packages", specifier.split("/")[1], "src", ...specifier.split("/").slice(2))
      : undefined
  if (base === undefined) return undefined
  const bare = base.replace(/\.(?:js|ts|tsx)$/, "")
  const pkgRoot = specifier.startsWith("@orbit/") && specifier.split("/").length === 2
  return (
    pkgRoot ? [path.join(base, "index.ts")] : [base, `${bare}.ts`, `${bare}.tsx`, path.join(bare, "index.ts")]
  ).find(isFile)
}

// Most modules are imported by many, so each place is asked about once.
const files = new Map<string, boolean>()
const isFile = (candidate: string) => {
  const known = files.get(candidate)
  if (known !== undefined) return known
  const found = fs.statSync(candidate, { throwIfNoEntry: false })?.isFile() === true
  files.set(candidate, found)
  return found
}

function read(file: string): Module | undefined {
  if (!fs.existsSync(file)) return undefined
  const text = fs.readFileSync(file, "utf8")
  const source = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const imports = new Map<string, { from: string; name: string }>()
  const spawning = new Set<string>()
  const dynamic: string[] = []
  const bind = (local: string, from: string, name: string) => {
    imports.set(local, { from, name })
    if (spawnModule.test(from)) spawning.add(local)
    if (from === "bun" && name === "$") spawning.add(local)
    if (from === "effect/unstable/process" && /^ChildProcess/.test(name)) spawning.add(local)
  }
  source.statements.forEach((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return
    const clause = statement.importClause
    if (clause === undefined || clause.isTypeOnly) return
    const from = statement.moduleSpecifier.text
    if (clause.name) bind(clause.name.text, from, "default")
    const bindings = clause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) bind(bindings.name.text, from, "*")
    if (bindings && ts.isNamedImports(bindings))
      bindings.elements
        .filter((element) => !element.isTypeOnly)
        .forEach((element) => bind(element.name.text, from, (element.propertyName ?? element.name).text))
  })
  const names = new Map<string, Set<string>>()
  const direct = new Set<string>()
  const declare = (name: string, from: ts.Node | undefined) => {
    const used = names.get(name) ?? new Set<string>()
    names.set(name, used)
    if (from === undefined) return
    identifiers(from).forEach((item) => used.add(item))
    if (startsHere(from, spawning)) direct.add(name)
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const specifier = node.arguments[0]
      if (specifier && ts.isStringLiteral(specifier)) {
        dynamic.push(specifier.text)
        // `const { a } = await import("./b")` binds `a` as an import of `./b` would.
        const declaration = ts.findAncestor(node, ts.isVariableDeclaration)
        if (declaration && ts.isObjectBindingPattern(declaration.name))
          declaration.name.elements.forEach((element) => {
            if (ts.isIdentifier(element.name))
              bind(
                element.name.text,
                specifier.text,
                element.propertyName && ts.isIdentifier(element.propertyName)
                  ? element.propertyName.text
                  : element.name.text,
              )
          })
      }
    }
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declare(node.name.text, node)
    // `const { spawn } = require("node:child_process")` binds a way to start a program as its import would.
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && isSpawnRequire(node.initializer))
      bound(node.name).forEach((name) => spawning.add(name))
    if (ts.isVariableDeclaration(node) && !isDynamicImport(node)) {
      // A loop's variable stands for what the loop goes over.
      const loop = node.parent.parent
      const value =
        node.initializer ?? (ts.isForOfStatement(loop) || ts.isForInStatement(loop) ? loop.expression : undefined)
      bound(node.name).forEach((name) => declare(name, value))
    }
    // A parameter of a callback given to an array's method stands for the array.
    if (ts.isParameter(node) && (ts.isArrowFunction(node.parent) || ts.isFunctionExpression(node.parent))) {
      const call = node.parent.parent
      const receiver =
        ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)
          ? call.expression.expression
          : undefined
      bound(node.name).forEach((name) => declare(name, receiver))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return {
    file,
    source,
    names,
    imports,
    spawning,
    direct,
    anywhere: startsHere(source, spawning),
    dynamic,
  }
}

function isDynamicImport(node: ts.VariableDeclaration) {
  const value = node.initializer && ts.isAwaitExpression(node.initializer) ? node.initializer.expression : undefined
  return value !== undefined && ts.isCallExpression(value) && value.expression.kind === ts.SyntaxKind.ImportKeyword
}

function bound(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text]
  return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bound(element.name)))
}

// Whether the node names a way to start a program itself.
// The modules whose every export starts a program.
const spawnModule = /^(?:node:)?child_process$|^bun-pty$|^#pty$|^cross-spawn$|^@lydell\/node-pty$/

function isSpawnRequire(node: ts.Node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "require" &&
    node.arguments[0] !== undefined &&
    ts.isStringLiteral(node.arguments[0]) &&
    spawnModule.test(node.arguments[0].text)
  )
}

function startsHere(node: ts.Node, spawning: ReadonlySet<string>) {
  const visit = (item: ts.Node): boolean => {
    if (isSpawnRequire(item)) return true
    if (ts.isIdentifier(item) && spawning.has(item.text) && !isPropertyName(item)) return true
    if (
      ts.isPropertyAccessExpression(item) &&
      ts.isIdentifier(item.expression) &&
      item.expression.text === "Bun" &&
      /^(?:spawn|spawnSync|\$)$/.test(item.name.text)
    )
      return true
    return ts.forEachChild(item, visit) ?? false
  }
  return visit(node)
}

// The names a node uses, without the names of properties it reads or writes.
function identifiers(node: ts.Node) {
  const found = new Set<string>()
  const visit = (item: ts.Node) => {
    if (ts.isIdentifier(item) && !isPropertyName(item)) found.add(item.text)
    ts.forEachChild(item, visit)
  }
  visit(node)
  return found
}

function isPropertyName(item: ts.Identifier) {
  const parent = item.parent
  return (
    (ts.isPropertyAccessExpression(parent) && parent.name === item) ||
    (ts.isPropertyAssignment(parent) && parent.name === item) ||
    (ts.isMethodDeclaration(parent) && parent.name === item) ||
    (ts.isPropertySignature(parent) && parent.name === item)
  )
}

function isParameter(name: ts.Identifier) {
  const scope = ts.findAncestor(name, ts.isFunctionLike)
  return scope !== undefined && scope.parameters.some((item) => bound(item.name).includes(name.text))
}

function calls(source: ts.SourceFile) {
  const found: ts.CallExpression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

// The name a call chain starts from: `test` for `test.skipIf(x).each(rows)(...)`, `it` for `it.live(...)`.
function rootName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return rootName(expression.expression)
  if (ts.isCallExpression(expression)) return rootName(expression.expression)
  if (ts.isParenthesizedExpression(expression)) return rootName(expression.expression)
  // `(lfsInstalled ? it.live : it.live.skip)(...)`
  if (ts.isConditionalExpression(expression)) return rootName(expression.whenTrue) ?? rootName(expression.whenFalse)
  return undefined
}

// The names a module calls rows with: `test` and `it` of bun:test, what `testEffect` returns, the `it` of
// core/test/lib/effect.ts, a row function another test module exports, and a name given one of those
// (`const linked = canLinkFile ? it.live : it.live.skip`).
function rowFunctions(module: Module, load: (file: string) => Module | undefined) {
  const rows = new Set<string>()
  module.imports.forEach((item, local) => {
    if (item.from === "bun:test" && (item.name === "test" || item.name === "it")) rows.add(local)
    if (item.from === "bun:test") return
    const target = resolve(module.file, item.from)
    if (target === undefined || isProduct(target)) return
    if (/[\\/]test[\\/]lib[\\/]effect\.ts$/.test(target) && (item.name === "it" || item.name === "testEffect"))
      rows.add(local)
    const other = load(target)
    if (other !== undefined && other !== module && rowFunctions(other, () => undefined).has(item.name)) rows.add(local)
  })
  const aliases = (node: ts.Node): string[] => {
    if (ts.isConditionalExpression(node)) return [...aliases(node.whenTrue), ...aliases(node.whenFalse)]
    const root = ts.isExpression(node) ? rootName(node) : undefined
    return root === undefined ? [] : [root]
  }
  // Names given a row function, followed until no new one is found.
  const declarations: ts.VariableDeclaration[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) declarations.push(node)
    ts.forEachChild(node, visit)
  }
  visit(module.source)
  const grow = (): void => {
    const before = rows.size
    declarations.forEach((node) => {
      const roots = aliases(node.initializer!)
      if (roots.some((root) => rows.has(root) || root === "testEffect")) rows.add((node.name as ts.Identifier).text)
    })
    if (rows.size > before) grow()
  }
  grow()
  return rows
}

const hooks = new Set(["beforeAll", "beforeEach", "afterAll", "afterEach"])

function rowKind(call: ts.CallExpression, module: Module, rows: ReadonlySet<string>) {
  // `test.each(rows)` and `test.skipIf(x)` only make the function that the next call is.
  if (ts.isCallExpression(call.parent) && call.parent.expression === call) return undefined
  const root = rootName(call.expression)
  if (root === undefined) return undefined
  const imported = module.imports.get(root)
  if (imported?.from === "bun:test" && hooks.has(imported.name) && ts.isIdentifier(call.expression)) return "hook"
  if (!rows.has(root) || call.arguments.length < 2) return undefined
  // `test.todo` registers nothing to run.
  if (ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "todo") return undefined
  return "row"
}

function titleOf(node: ts.Expression | undefined, source: ts.SourceFile) {
  if (node === undefined) return ""
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return node.getText(source)
}

// The limits a row's limit argument can be: both branches of a conditional, `undefined` for one that leaves the default.
function branchesOf(node: ts.Expression): (ts.Expression | undefined)[] {
  if (ts.isParenthesizedExpression(node)) return branchesOf(node.expression)
  if (ts.isConditionalExpression(node)) return [...branchesOf(node.whenTrue), ...branchesOf(node.whenFalse)]
  if (ts.isIdentifier(node) && node.text === "undefined") return [undefined]
  return [node]
}

const stallLimits = new Map(
  Object.entries({
    CORE_STALL_LIMIT,
    CLI_STALL_LIMIT,
    TUI_STALL_LIMIT,
    SERVER_STALL_LIMIT,
    VSCODE_STALL_LIMIT,
    FLOW_STALL_LIMIT,
    CLIENT_STALL_LIMIT,
    SDK_STALL_LIMIT,
    UTIL_STALL_LIMIT,
    SIMULATION_STALL_LIMIT,
  }),
)

// A limit: a number; arithmetic on numbers; a name bound to a limit by a `const` of the file, at any depth (the smallest
// when the file binds it more than once), or exported by another test module; a stall limit, or `stallLimit` of a number;
// an object with such a `timeout`; or `Number(process.env.NAME ?? limit)`, which counts as its default. Anything else is
// not a number.
function evaluate(node: ts.Expression, module: Module, depth = 0): number {
  if (depth > 10) return NaN
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (ts.isParenthesizedExpression(node)) return evaluate(node.expression, module, depth + 1)
  if (ts.isObjectLiteralExpression(node)) {
    const timeout = node.properties.find(
      (item): item is ts.PropertyAssignment =>
        ts.isPropertyAssignment(item) && ts.isIdentifier(item.name) && item.name.text === "timeout",
    )
    return timeout === undefined ? NaN : evaluate(timeout.initializer, module, depth + 1)
  }
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Number" &&
    node.arguments.length === 1
  )
    return evaluate(node.arguments[0], module, depth + 1)
  if (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.arguments.length === 1 &&
    module.imports.get(node.expression.text)?.name === "stallLimit" &&
    /runner-stall(?:\.js)?$/.test(module.imports.get(node.expression.text)!.from)
  )
    return stallLimit(evaluate(node.arguments[0], module, depth + 1))
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    return evaluate(node.right, module, depth + 1)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken)
    return -evaluate(node.operand, module, depth + 1)
  if (ts.isBinaryExpression(node)) {
    const left = evaluate(node.left, module, depth + 1)
    const right = evaluate(node.right, module, depth + 1)
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right
    if (node.operatorToken.kind === ts.SyntaxKind.MinusToken) return left - right
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right
    if (node.operatorToken.kind === ts.SyntaxKind.SlashToken) return left / right
    return NaN
  }
  if (ts.isIdentifier(node)) {
    const imported = module.imports.get(node.text)
    if (imported !== undefined && /runner-stall(?:\.js)?$/.test(imported.from))
      return stallLimits.get(imported.name) ?? NaN
    // A limit another test module exports (`APPROVAL_ROW_LIMIT`).
    const target = imported === undefined ? undefined : resolve(module.file, imported.from)
    const other = target === undefined || isProduct(target) ? undefined : load(target)
    if (imported !== undefined && other !== undefined) return constant(other, imported.name, depth)
    return constant(module, node.text, depth)
  }
  return NaN
}

function constant(module: Module, name: string, depth: number) {
  const values: number[] = []
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer !== undefined &&
      ts.isVariableDeclarationList(node.parent) &&
      node.parent.flags & ts.NodeFlags.Const
    )
      values.push(evaluate(node.initializer, module, depth + 1))
    ts.forEachChild(node, visit)
  }
  visit(module.source)
  return values.length === 0 ? NaN : Math.min(...values)
}

// The file's own default limit, from a `setDefaultTimeout` at its top level, and where it is set.
function defaultTimeout(module: Module) {
  const imported = [...module.imports].find(
    (entry) => entry[1].from === "bun:test" && entry[1].name === "setDefaultTimeout",
  )
  if (imported === undefined) return undefined
  const call = module.source.statements
    .filter(ts.isExpressionStatement)
    .map((statement) => statement.expression)
    .find(
      (expression): expression is ts.CallExpression =>
        ts.isCallExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === imported[0],
    )
  if (call === undefined || call.arguments[0] === undefined) return undefined
  return { value: evaluate(call.arguments[0], module), at: call.end }
}
