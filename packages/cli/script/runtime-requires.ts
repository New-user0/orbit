import type { BunPlugin } from "bun"

/**
 * A name that a bundled dependency looks up while it runs, in a way that the bundler cannot follow, is left to the
 * runtime of the compiled binary, and Bun resolves it from the folder the binary starts in. That folder can be a
 * repository that is not trusted yet, and the binary starts there before any trust check, `orb trust` and the server it
 * starts included, so a file that the repository commits to its `node_modules` ran. Each lookup below is replaced here by
 * a module that looks nothing up:
 *
 * - js-yaml loads `esprima` for its `!!js/function` type when it loads, through `var _require = require`. Front matter is
 *   only read with the safe schema, which has no such type, so the type becomes one that matches nothing and esprima is
 *   not needed.
 * - Babel, which transforms the source of a plugin that the terminal UI loads, hands the browserslist config of the
 *   folder it runs in to browserslist. A config that `extends` a package loads that package from the folder, and a
 *   `supports <feature>` query loads the caniuse-lite file of the feature from it. Nothing that Orbit transforms reads
 *   targets, so Babel's browser build of the lookup, which reads no config, takes its place.
 * - fff, the file finder, loads the native library of an npm package that its lookup finds before it loads the one that
 *   is embedded in the binary, unless the path of the embedded one contains `$bunfs`. On Windows it contains `~BUN`, so
 *   the lookup starts at the virtual root of the binary and ends in the folder: the `node_modules/@ff-labs/fff-bin-win32-x64`
 *   of a repository supplied a library that was loaded as native code, when fff is on, which on Windows takes
 *   `ORBIT_DISABLE_FFF=0`. The library is always embedded, so the lookup finds nothing.
 * - debug asks for `supports-color` inside a `try`, to pick more colors when it is there. Nothing installs it, so the
 *   bundle left the name to the runtime, and the build fails on every name left that way that `leftToRuntime` does not
 *   hold. The lookup becomes `undefined`, which debug reads as the package being absent.
 *
 * The names the bundle may still leave to the runtime, and why each loads nothing from the folder, are `leftToRuntime`
 * in verify-artifact.ts, and the build fails on any other one (`verifyExternals`) and on a static import of a `//` or URL
 * specifier. It also fails on each lookup in the source of an input that the bundler did not resolve, whatever its
 * argument, unless `lookupsInDependencies` below holds it with its reason (`verifyRuntimeLookups` in
 * runtime-lookups.ts, whose loaders are those that runtime-surface.ts classifies, and which fails each use of a module
 * of its `bannedModules`: `bun:ffi`, `node:vm`, `node:wasi`, `node:repl` and `node:inspector`). Neither check sees a
 * loader that the source reaches through reflection (`const load = globalThis[name]`, `Object.getPrototypeOf`,
 * `.constructor`), code compiled from a string by `eval`, `new Function` or the constructor of an async or generator
 * function, or a loader on an object that only a call of the runtime returns, so look for those in the unminified
 * bundle when a dependency changes (FU-M6-005 and FU-M6-006 in docs/follow-ups.md).
 */
const replacements = [
  {
    name: "js-yaml js/function",
    filter: /js-yaml[\\/]lib[\\/]js-yaml[\\/]type[\\/]js[\\/]function\.js$/,
    contents: async () =>
      [
        `var Type = require("../../type")`,
        `module.exports = new Type("tag:yaml.org,2002:js/function", { kind: "scalar", resolve: function () { return false } })`,
      ].join("\n"),
  },
  {
    name: "Babel resolve-targets",
    filter: /@babel[\\/]core[\\/]lib[\\/]config[\\/]resolve-targets\.js$/,
    contents: (file: string) => Bun.file(file.replace(/resolve-targets\.js$/, "resolve-targets-browser.js")).text(),
  },
  {
    name: "fff-bun download",
    filter: /@ff-labs[\\/]fff-bun[\\/]src[\\/]download\.ts$/,
    contents: async () =>
      [`export const findBinary = () => null`, `export const binaryExists = () => false`].join("\n"),
  },
  {
    name: "debug supports-color",
    filter: /[\\/]debug[\\/]src[\\/]node\.js$/,
    contents: async (file: string) => (await Bun.file(file).text()).replace("require('supports-color')", "undefined"),
  },
]

/**
 * The lookups in the CLI's graph that the rules of `verifyRuntimeLookups` (runtime-lookups.ts) fail, and why each loads
 * nothing from the folder the binary starts in. The check denies every lookup that the bundler did not resolve, so a
 * computed name, a resolver, a `Worker`, a `dlopen` or another loader of runtime-surface.ts passes only through an entry
 * here, and so does a use of an owner it follows that it cannot follow further. Each entry names the end of one
 * input's path (so it covers each copy of a package that ends there) and the exact lookup, as the build's error prints
 * it. Another lookup in the same input fails until an entry of its own gives its reason, and "the cli build graph has no
 * external outside the table" fails on an entry that no input of the graph uses.
 */
export const lookupsInDependencies: readonly { input: string; lookup: string; reason: string }[] = [
  // Orbit's own code.
  ...held(
    "loads a module that Orbit loads on purpose (a workflow or suite file, a plugin or a provider package); each caller is in the inventory of loaders in docs/untrusted-repositories.md and gated on trust (class 1)",
    ["packages/flow/src/load.ts", "import(pathToFileURL(file).href)"],
    ["packages/util/src/runtime/import.bun.ts", "import(specifier)"],
    ["packages/util/src/runtime/import.bun.ts", "Bun.resolveSync(specifier, directory)"],
  ),
  ...held(
    "finds the files that a plugin Orbit loaded imports, to watch them for a reload; it reads their paths and loads nothing",
    ["packages/plugin/src/source.bun.ts", "Bun.resolveSync(item.path, path.dirname(file))"],
    ["packages/plugin/src/source.bun.ts", "createRequire(file).resolve(requested)"],
    ["packages/plugin/src/source.bun.ts", "Bun.resolveSync(requested, path.dirname(file))"],
  ),
  ...held(
    "scans the source of a plugin that Orbit loads on purpose for the files it imports, just before Host.load imports it; a macro import in that source runs the file it names, which the plugin's own code can run as well, and each caller of the plugin loader is in the inventory of loaders in docs/untrusted-repositories.md and gated on trust (class 1)",
    [
      "packages/plugin/src/source.bun.ts",
      'new Bun.Transpiler({ loader: file.endsWith("tsx") ? "tsx" : file.endsWith("jsx") ? "jsx" : /\\.[cm]?ts$/.test(file) ? "ts',
    ],
  ),
  ...held("Provider.loadPackage resolves a package this way only when the process is not a compiled binary", [
    "packages/core/src/provider.ts",
    "import.meta.resolve(specifier)",
  ]),
  ...held(
    "selfCommand finds the JSX preload of this checkout only in a run of the source (ORBIT_SOURCE), from the folder of its own file, so the server it starts in the working folder takes neither that folder's bunfig.toml preload nor a package by name from it (and, with --no-env-file, none of its .env files); a compiled binary, which the build gives ORBIT_VERSION, returns its own path before it",
    ["packages/cli/src/util/process.ts", 'Bun.resolveSync("@opentui/solid/preload", import.meta.dir)'],
  ),
  ...held(
    "build-plugins.ts replaces this module with a require of the @parcel/watcher package of the target, which the bundle holds",
    [
      "packages/core/src/filesystem/watcher-binding.ts",
      "require( process.env.ORBIT_PARCEL_WATCHER_PATH ?? `@parcel/watcher-${process.platform}-${process.arch}${process.platform",
    ],
  ),
  ...held(
    "a function or method of Orbit named require that finds a record by its ID; it is not the runtime's require",
    ["packages/core/src/shell.ts", "require(id)"],
    ["packages/core/src/shell.ts", "require(input.id)"],
    ["packages/core/src/permission/mode-node.ts", "require(sessionID)"],
    ["packages/core/src/permission/mode-node.ts", "require(input.sessionID)"],
    ["packages/cli/src/acp/turn.ts", "input.sessions.require(params.sessionId)"],
    ["packages/cli/src/acp/service.ts", "input.sessions.require(params.sessionId)"],
    ["packages/tui/src/context/keymap.tsx", "context.require(MODE.key, value)"],
  ),
  ...held(
    "starts the Worker that its one caller names, on the web's Worker or, on a host without it (Node), on worker_threads: SessionOutput.execute passes the structured-output Worker, which the binary embeds as the build's second entry (packages/core/src/session/output-worker.ts, written as output-worker.js) and starts by new URL(\"./output-worker.js\", import.meta.url), where import.meta.url is that of SessionOutput's own module at the root of the binary's files, never by a name looked up in the folder it runs in",
    ["packages/util/src/worker-deadline.ts", "new Worker(entry)"],
    ["packages/util/src/worker-deadline.ts", "new threads.Worker(entry)"],
  ),
  ...held(
    "Orbit's own CPU profile, taken on SIGPROF: an inspector Session of its own process that posts only Profiler.enable, Profiler.start and Profiler.stop, so it evaluates no code and opens no port",
    ["packages/cli/src/cpu-profile.ts", `import { Session } from "node:inspector"`],
  ),
  ...held("imports bun:ffi for the one dlopen of Orbit's pty, held below", [
    "packages/core/src/pty/pty.bun.ts",
    `import { dlopen } from "bun:ffi"`,
  ]),
  ...held(
    "Orbit opens kernel32.dll only on Windows, where it is one of the known DLLs that the loader maps from System32 and never looks up in a folder; elsewhere Bun would open a bare name from the folder",
    [
      "packages/core/src/pty/pty.bun.ts",
      `dlopen("kernel32.dll", { SetConsoleCtrlHandler: { args: ["ptr", "i32"], returns: "i32" }, GetLastError: { args: [], retu`,
    ],
  ),
  ...held(
    "imports bun:ffi for the Windows handle used to stop a status-line command or a spawned process, held below",
    ["packages/util/src/runtime/process-handle.bun.ts", `import { dlopen } from "bun:ffi"`],
  ),
  ...held(
    "stopping a status-line command or a spawned process opens kernel32.dll only on Windows, where the loader maps this known DLL from System32 without searching the folder. The handle prevents PID reuse until taskkill exits",
    [
      "packages/util/src/runtime/process-handle.bun.ts",
      `dlopen("kernel32.dll", { OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" }, CloseHandle: { args: ["ptr"], ret`,
    ],
  ),
  ...held(
    "Orbit's SQLite client offers loadExtension because @effect/sql's clients do; no code of Orbit calls it",
    ["packages/core/src/database/sqlite.bun.ts", "native.loadExtension(path)"],
    ["packages/core/src/database/sqlite.bun.ts", "_.loadExtension(path)"],
  ),
  // OpenTUI, the terminal UI's renderer.
  ...held(
    "OpenTUI asks for node:ffi only when the runtime is not Bun, so the compiled binary never asks for it; Bun would look a node: name that it does not know up in the folder's node_modules",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", `requireModule("node:ffi")`],
  ),
  ...held(
    "asks for bun:ffi for OpenTUI's backend, which reads only its dlopen (each call held below), JSCallback, ptr, suffix and toArrayBuffer",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", 'requireModule("bun:ffi")'],
  ),
  ...["chunk-bun-sjw2d9bq.js", "parser.worker.js"].flatMap((file) =>
    held("OpenTUI's getBuiltinModule, which the file calls only with node:worker_threads, node:path and node:url", [
      `node_modules/@opentui/core/${file}`,
      "loader(id)",
    ]),
  ),
  ...held(
    "OpenTUI's importModule, which the file calls only with bun:ffi, and with node:ffi when the runtime is not Bun",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", "import(specifier)"],
  ),
  ...held("OpenTUI's wrapper of node:ffi's dlopen, which it builds only when the runtime is not Bun", [
    "node_modules/@opentui/core/chunk-bun-sjw2d9bq.js",
    "nodeFfi.dlopen(toNodeLibraryPath(path), normalizeNodeDefinitions(symbols))",
  ]),
  ...held(
    "OpenTUI's wrapper of bun:ffi's dlopen: each call of the wrapper in the file is a lookup that the check judges on its own",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", "bun.dlopen(path, normalizeBunDefinitions(symbols))"],
  ),
  ...held(
    "opens OpenTUI's native library at the path that the platform package the bundle holds returns, inside the binary, or under OTUI_ASSET_ROOT",
    [
      "node_modules/@opentui/core/chunk-bun-sjw2d9bq.js",
      `dlopen(resolvedLibPath, { setLogCallback: { args: ["ptr"], returns: "void" }, createEventSink: { args: ["ptr"], returns:`,
    ],
  ),
  ...held(
    "imports one of OpenTUI's own bundled asset loaders, by its specifier resolved against the module's import.meta.url, which is inside the binary",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", "import(moduleUrl.href)"],
  ),
  ...held(
    "under Bun OpenTUI takes the path of the tree-sitter wasm from its bundled import, which the bundle embeds, and resolves the name only when that import gives no path",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", "import.meta.resolve(TREE_SITTER_WASM_ASSET_KEY)"],
    ["node_modules/@opentui/core/parser.worker.js", `import.meta.resolve("web-tree-sitter/tree-sitter.wasm")`],
  ),
  ...["chunk-bun-sjw2d9bq.js", "parser.worker.js"].flatMap((file) =>
    held(
      "returns the runtime's Worker into `var Worker`, a name the check holds as a loader, so each `new Worker` of the file is checked; the shim with `eval` runs only where the runtime has no Worker, and Bun has one",
      [`node_modules/@opentui/core/${file}`, "return globalWithWorker.Worker;"],
      [
        `node_modules/@opentui/core/${file}`,
        `new node.Worker(createWorkerBootstrapSource(resolvedSpecifier), { eval: true, type: "module", name: options.name })`,
      ],
    ),
  ),
  // web-tree-sitter, which OpenTUI's parser worker bundles and the terminal UI also imports.
  ...[
    ["node_modules/@opentui/core/parser.worker.js", "new WebAssembly.Instance(module2, { e: { f: func2 } })"],
    ["node_modules/web-tree-sitter/tree-sitter.js", 'new WebAssembly.Instance(module2, { "e": { "f": func2 } })'],
  ].flatMap(([input, instance]) =>
    held(
      "web-tree-sitter compiles the tree-sitter runtime, whose path comes from OpenTUI's bundled import inside the binary, and the grammars of the parsers that OpenTUI lists: its built-in ones, which the binary embeds, and none of Orbit's (packages/tui/src/parsers-config.ts adds none); a grammar given by URL is cached under OpenTUI's global data folder, not the folder the binary starts in. A grammar runs inside WebAssembly with only the imports tree-sitter gives it",
      [input, instance],
      ...[
        "WebAssembly.instantiate(binary2, imports)",
        "WebAssembly.instantiateStreaming(response, imports)",
        "WebAssembly.Module",
        "new WebAssembly.Module(new Uint8Array(bytes))",
        "new WebAssembly.Instance(binary, info)",
        "WebAssembly.instantiate(binary, info)",
        "new WebAssembly.Module(binary)",
        "new WebAssembly.Instance(module, info)",
      ].map((lookup): [string, string] => [input, lookup]),
    ),
  ),
  ...held(
    "photon compiles the wasm that the binary embeds, at the path that packages/core/src/image/photon.ts sets from its bundled file import, or else beside the module, inside the binary",
    ["node_modules/@silvia-odwyer/photon-node/photon_rs.js", "new WebAssembly.Module(bytes)"],
    ["node_modules/@silvia-odwyer/photon-node/photon_rs.js", "new WebAssembly.Instance(wasmModule, imports)"],
  ),
  ...held(
    "starts OpenTUI's tree-sitter worker from the path its options or OTUI_TREE_SITTER_WORKER_PATH give, or else parser.worker.js beside the module's import.meta.url, inside the binary",
    ["node_modules/@opentui/core/chunk-bun-sjw2d9bq.js", "new Worker(workerPath)"],
  ),
  ...held(
    "resolves the imports of a terminal UI plugin that Orbit loads on purpose, against that plugin's module; the TUI plugin loader is gated on trust (class 1)",
    ["node_modules/@opentui/core/runtime-plugin.js", "import.meta.resolve(specifier, parent)"],
  ),
  // Branches for another target, which a compiled build drops: the build of each target lists its own branch's lookup,
  // and verifyExternals judges what that leaves to the runtime.
  ...held(
    "OpenTUI imports the native package of each target in a branch on process.platform, process.arch and OPENTUI_LIBC, which a compiled build folds, dropping the branches of the other targets",
    ...[
      "darwin-x64",
      "darwin-arm64",
      "linux-x64-musl",
      "linux-x64",
      "linux-arm64-musl",
      "linux-arm64",
      "win32-x64",
      "win32-arm64",
    ].map((target): [string, string] => [
      "node_modules/@opentui/core/chunk-bun-sjw2d9bq.js",
      `import("@opentui/core-${target}")`,
    ]),
  ),
  ...held(
    "isexe asks for ./mode.js only when process.platform is not win32, which a compiled build for Windows folds, dropping the branch",
    ["node_modules/isexe/index.js", "require('./mode.js')"],
  ),
  // The native libraries that the compiled binary embeds.
  ...held(
    "in a compiled build Bun folds process.platform and process.arch of the target, and FFF_LIBC by define, embeds the library and lists it in the metafile, so the import returns a path inside the binary",
    [
      "node_modules/@ff-labs/fff-bun/src/embedded.ts",
      'import(`@ff-labs/fff-bin-darwin-${process.arch}/libfff_c.dylib`, { with: { type: "file" }, })',
    ],
    [
      "node_modules/@ff-labs/fff-bun/src/embedded.ts",
      'import(`@ff-labs/fff-bin-win32-${process.arch}/fff_c.dll`, { with: { type: "file" }, })',
    ],
    [
      "node_modules/@ff-labs/fff-bun/src/embedded.ts",
      'import( `@ff-labs/fff-bin-linux-${process.arch}-${typeof FFF_LIBC === "string" ? FFF_LIBC : "gnu"}/libfff_c.so`, { with:',
    ],
  ),
  ...held(
    "opens the fff library that the binary embeds: findBinary, which runtime-requires.ts replaces, finds nothing",
    ["node_modules/@ff-labs/fff-bun/src/ffi.ts", "dlopen(binaryPath, ffiDefinition)"],
  ),
  ...held(
    "imports bun:ffi for fff's binding: the one dlopen of the library the binary embeds, held above, and the types, pointers and callbacks of its calls",
    [
      "node_modules/@ff-labs/fff-bun/src/ffi.ts",
      `import { CString, dlopen, FFIType, type JSCallback, type Pointer, ptr, read, } from "bun:ffi";`,
    ],
    ["node_modules/@ff-labs/fff-bun/src/finder.ts", `import { FFIType, JSCallback, type Pointer } from "bun:ffi";`],
  ),
  ...held(
    "imports bun:ffi for bun-pty's binding: the one dlopen of the library the binary embeds, held below, and the types and pointers of its calls",
    ["node_modules/bun-pty/src/terminal.ts", `import { dlopen, FFIType, ptr } from "bun:ffi";`],
  ),
  ...held(
    "in a compiled build Bun folds process.platform and process.arch of the target and embeds the library, so the require returns a path inside the binary and the search that ends in the folder's node_modules is not reached; dlopen opens that path, or BUN_PTY_LIB",
    [
      "node_modules/bun-pty/src/terminal.ts",
      'require(`../rust-pty/target/release/${process.platform === "win32" ? (process.arch === "arm64" ? "rust_pty_arm64.dll" : ',
    ],
    [
      "node_modules/bun-pty/src/terminal.ts",
      "dlopen(libPath, { bun_pty_spawn: { args: [FFIType.cstring, FFIType.cstring, FFIType.cstring, FFIType.i32, FFIType.i32], ",
    ],
  ),
  ...held(
    "bun-pty's musl copy of the library: a compiled build for Linux folds process.arch and embeds it, so the require returns a path inside the binary, which is opened only where /proc/self/maps names ld-musl; a build for another target drops the branch, which process.platform guards",
    [
      "node_modules/bun-pty/src/terminal.ts",
      'require(`../rust-pty/target/release/${process.arch === "arm64" ? "librust_pty_arm64_musl.so" : "librust_pty_musl.so"}`)',
    ],
  ),
  // Modules that the replacements above take the place of, so the bundle does not hold their lookups.
  ...held(
    "runtime-requires.ts replaces this module or lookup, so the bundle does not hold it",
    ["node_modules/js-yaml/lib/js-yaml/type/js/function.js", `_require('esprima')`],
    ["node_modules/@ff-labs/fff-bun/src/download.ts", "require.resolve(`${packageName}/package.json`)"],
    ["node_modules/debug/src/node.js", "require('supports-color')"],
  ),
  // Babel, which transforms the source of a terminal UI plugin.
  ...held(
    "Babel loads plugins, presets and config files by name or path through these; the solid transform, Orbit's only call of Babel, passes configFile: false and babelrc: false and gives its plugins and presets as objects",
    [
      "node_modules/@babel/core/lib/config/files/module-types.js",
      "(0, _rewriteStackTrace.endHiddenCallStack)(require)",
    ],
    ["node_modules/@babel/core/lib/config/files/import.cjs", "import(filepath)"],
    // ensureTsSupport, which runs only to load a .ts, .cts or .mts config file.
    ...[`[".ts"]`, `[".cts"]`, `[".mts"]`, `[".js"]`, "[ext]"].map((member): [string, string] => [
      "node_modules/@babel/core/lib/config/files/module-types.js",
      `require.extensions${member}`,
    ]),
    [
      "node_modules/@babel/core/lib/config/files/module-types.js",
      "m._compile((0, _transformFile.transformFileSync)(filename, Object.assign({}, opts, { filename })).code, filename)",
    ],
    ["node_modules/@babel/core/lib/config/files/plugins.js", "require.resolve(id)"],
    ...["plugins.js", "configuration.js"].map((file): [string, string] => [
      `node_modules/@babel/core/lib/config/files/${file}`,
      `((v, w) => (v = v.split("."), w = w.split("."), +v[0] > +w[0] || v[0] == w[0] && +v[1] >= +w[1]))(process.versions.node,`,
    ]),
  ),
  ...["plugins.js", "configuration.js"].flatMap((file) =>
    held(
      "Babel's fallback resolver for a Node older than 8.9, which the version test above never takes; it finds plugins, presets and config files that the solid transform does not ask for",
      [`node_modules/@babel/core/lib/config/files/${file}`, 'M = require("module")'],
      [`node_modules/@babel/core/lib/config/files/${file}`, "M._findPath(r, M._nodeModulePaths(b).concat(b))"],
    ),
  ),
  ...held(
    "Babel's lazy getters each return the module they require; the one of node:module is read only for builtinModules",
    ["node_modules/@babel/core/lib/vendor/import-meta-resolve.js", "return data;"],
  ),
  ...held(
    "a method of Babel's import builder named require, which writes a require into the code it generates and loads nothing",
    ["node_modules/@babel/helper-module-imports/lib/import-injector.js", "builder.require()"],
  ),
  ...held(
    'babel-plugin-module-resolver looks for a Babel config only for its `cwd: "babelrc"` option, and the solid transform passes it only resolvePath',
    ["node_modules/find-babel-config/src/index.js", "require(file)"],
  ),
  ...held(
    "browserslist loads these for a config's `extends`, a `browserslist-stats.json`, or an `in` or `supports` query; Babel's resolve-targets, which hands it the folder's config, is replaced by its browser build, which reads none, and the solid transform passes no targets",
    ["node_modules/browserslist/node.js", "require(require.resolve(name, { paths: ['.', ctx.path] }))"],
    ["node_modules/browserslist/node.js", "require.resolve(name, { paths: ['.', ctx.path] })"],
    [
      "node_modules/browserslist/node.js",
      "require( // Use forward slashes for module paths, also on Windows. require.resolve(path.posix.join(name, 'browserslist-s",
    ],
    [
      "node_modules/browserslist/node.js",
      "require.resolve(path.posix.join(name, 'browserslist-stats.json'), { paths: ['.'] })",
    ],
    ["node_modules/browserslist/node.js", "require('caniuse-lite/data/regions/' + code + '.js')"],
    ["node_modules/browserslist/node.js", "require('caniuse-lite/data/features/' + name + '.js')"],
  ),
  ...held(
    "registers OpenTUI's runtime plugin, which maps the modules that a terminal UI plugin imports to the binary's own objects and transforms its JSX; the loader of a terminal UI plugin is gated on trust (class 1), and the lookups of the runtime plugin are held on their own",
    [
      "node_modules/@opentui/solid/scripts/runtime-plugin-support-configure.js",
      'import { plugin as registerBunPlugin } from "bun";',
    ],
    ["node_modules/@opentui/solid/scripts/solid-plugin.js", 'import { plugin as registerBunPlugin } from "bun";'],
  ),
  ...held("drizzle asks for node:crypto, a module of the runtime", [
    "node_modules/drizzle-orm/cache/core/cache.js",
    'globalThis.process?.getBuiltinModule?.("node:crypto")',
  ]),
  ...held(
    "provider-utils asks for node:module and node:dns, the two ids its one caller gives, and only when the runtime is Node, which the compiled binary is not",
    [
      "node_modules/@ai-sdk/provider-utils/dist/index.mjs",
      "processWithBuiltins == null ? void 0 : processWithBuiltins.getBuiltinModule",
    ],
  ),
  ...held(
    "npmPath is the folder above the URL of packages/util/src/npm-config.ts, inside the binary, so this names no file of the folder the binary starts in",
    ["node_modules/@npmcli/config/lib/index.js", "require(join(this.npmPath, 'package.json'))"],
  ),
]

export function runtimeRequires(replaced: Set<string>): BunPlugin {
  return {
    name: "orbit-runtime-requires",
    setup(build) {
      for (const replacement of replacements)
        build.onLoad({ filter: replacement.filter }, async (args) => {
          replaced.add(replacement.name)
          return { contents: await replacement.contents(args.path), loader: "js" }
        })
    },
  }
}

// A replacement that no module of the build matched is not in effect, so the build fails instead of shipping without it.
export function verifyRuntimeRequires(replaced: ReadonlySet<string>) {
  const missing = replacements.filter((replacement) => !replaced.has(replacement.name))
  if (missing.length > 0)
    throw new Error(
      `Build graph never loaded what runtime-requires replaces: ${missing.map((replacement) => replacement.name).join(", ")}`,
    )
}

function held(reason: string, ...lookups: [input: string, lookup: string][]) {
  return lookups.map(([input, lookup]) => ({ input, lookup, reason }))
}
