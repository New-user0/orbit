import { inertObjects } from "./runtime-surface-inert"

/**
 * The runtime of the compiled binary (Bun 1.4.5), classified for `verifyRuntimeLookups` in runtime-lookups.ts. A loader
 * that the check does not know passes it, so the check takes its loaders from here. "classifies every member of the
 * runtime" in packages/cli/test/verify-externals.test.ts walks the runtime and fails when it finds a module, an object
 * or a member that this file does not classify, or a classified one that is not there. A new Bun is classified here
 * before it builds the binary.
 *
 * The walk has two parts (its fixture, test/fixture/runtime-surface.ts, says each step). The first reaches the objects
 * that the check follows: the global object, each module of `runtimeModules` and each object that a member gives an
 * owner. The second reaches everything else that those objects and each module of `inertModules` reach: every member,
 * named by a string or a symbol, with the value it holds or that its getter returns, whether a function or another
 * object, and the prototype of every object (`[[Prototype]]`). It goes into an inert member's value too: inert
 * classifies a member, not what the member holds. It stops at a member that is a loader or an owned loader, which the
 * check denies, at a module of `bannedModules`, which it fails, at the values of `machineData` and at data (a number,
 * a string or another primitive), which it does not list. An object found twice keeps the key it was first found
 * under: the key of the object it was found on and the member. Each object the walk reaches that holds more than data
 * has an entry, and so does each object that an entry names as an owner: an entry here, or in `inertObjects`
 * (runtime-surface-inert.ts) when every member is inert. A member that holds what another member classifies as more
 * than inert has that member's kind, or the walk names it. The walk does not reach an object that only a call returns,
 * or the state that a getter of a prototype reads from an instance (FU-M6-006).
 *
 * Each entry is one object of the runtime: a module of the runtime, a global object, a class or a prototype. Its
 * `members` are the ones that can do more than return data, each with what it does:
 *
 * - `loader`: loads a module, a native library, a SQLite extension, a file or code by a name, a path, a URL or bytes,
 *   or finds the file that one would load. The check denies it wherever a member or a name of that name is read,
 *   through whatever object, unless an entry of `lookupsInDependencies` holds it.
 * - `owned loader`: the same, under a name that ordinary code also uses (`run`, `build`, `instantiate`, `Module`). The
 *   check denies it where it is read from its owner, and follows the owner: from its module's specifier, a `default` or
 *   another member that is the owner, an import, a destructuring, a binding, a `require`, an `await import()` or
 *   `getBuiltinModule`. Any other use of an owner that holds one (an argument, a return, an export) fails.
 * - `string`: compiles code given as a string: `eval`, `Function` and the constructors of async and generator
 *   functions, which only `.constructor` reaches. The check does not follow them (FU-M6-005).
 * - `program`: starts a program, or drives one it started, which the program lookup rule covers (`ProgramLookup`,
 *   `which` and `CrossSpawnSpawner` in packages/util; class 10).
 * - `{ owner }`: an object that has an entry of its own.
 *
 * `inert` lists the other members, which load and run nothing. An object of the second part of the walk has no owned
 * loader and no owner, because the check does not follow it to them, and a module in `inertModules` has only inert
 * members. The modules that run code as what they are for (`bun:ffi`, `node:vm`, `node:wasi`, `node:repl` and
 * `node:inspector`) are `bannedModules`, which the check fails wherever they are named.
 */
export type SurfaceKind = "loader" | "owned loader" | "string" | "program" | { owner: string }

export const runtimeSurface: Record<string, { members: Record<string, SurfaceKind>; inert: string }> = {
  ...Object.fromEntries(Object.entries(inertObjects).map(([key, inert]) => [key, { members: {}, inert }])),
  global: {
    members: {
      Bun: { owner: "Bun" },
      process: { owner: "process" },
      WebAssembly: { owner: "WebAssembly" },
      ShadowRealm: "loader",
      global: { owner: "global" },
      globalThis: { owner: "global" },
      self: { owner: "global" },
      Worker: "loader",
      eval: "string",
      Function: "string",
    },
    inert:
      "AbortController AbortSignal AggregateError Array ArrayBuffer AsyncDisposableStack Atomics BigInt BigInt64Array BigUint64Array Blob Boolean BroadcastChannel Buffer BuildError BuildMessage ByteLengthQueuingStrategy CloseEvent CompressionStream CountQueuingStrategy Crypto CryptoKey CustomEvent DOMException DataView Date DecompressionStream DisposableStack Error ErrorEvent EvalError Event EventTarget File FinalizationRegistry Float16Array Float32Array Float64Array FormData HTMLRewriter Headers Infinity Int16Array Int32Array Int8Array Intl Iterator JSON Map Math MessageChannel MessageEvent MessagePort NaN Number Object Performance PerformanceEntry PerformanceMark PerformanceMeasure PerformanceObserver PerformanceObserverEntryList PerformanceResourceTiming PerformanceServerTiming PerformanceTiming Promise Proxy RangeError ReadableByteStreamController ReadableStream ReadableStreamBYOBReader ReadableStreamBYOBRequest ReadableStreamDefaultController ReadableStreamDefaultReader ReferenceError Reflect RegExp Request ResolveError ResolveMessage Response Set SharedArrayBuffer String SubtleCrypto SuppressedError Symbol SyntaxError Temporal TextDecoder TextDecoderStream TextEncoder TextEncoderStream TransformStream TransformStreamDefaultController TypeError URIError URL URLPattern URLSearchParams Uint16Array Uint32Array Uint8Array Uint8ClampedArray WeakMap WeakRef WeakSet WebSocket WritableStream WritableStreamDefaultController WritableStreamDefaultWriter addEventListener alert atob btoa clearImmediate clearInterval clearTimeout confirm console crypto decodeURI decodeURIComponent dispatchEvent encodeURI encodeURIComponent escape fetch isFinite isNaN navigator onerror onmessage parseFloat parseInt performance postMessage prompt queueMicrotask removeEventListener reportError setImmediate setInterval setTimeout structuredClone undefined unescape",
  },
  Bun: {
    members: {
      default: { owner: "Bun" },
      FFI: "owned loader",
      ModuleGraph: { owner: "Bun.ModuleGraph" },
      resolve: "owned loader",
      resolveSync: "loader",
      plugin: "owned loader",
      build: "owned loader",
      cron: "owned loader",
      // Its scan, transform and transformSync run the file that a `with { type: "macro" }` import of the source they
      // are given names, from the folder the binary starts in. Only scanImports and a `macro: false` transpiler run
      // none, and the check does not follow what a constructor returns, so each use of the class fails.
      Transpiler: "owned loader",
      $: "program",
      spawn: "program",
      spawnSync: "program",
      openInEditor: "program",
      Terminal: "program",
      WebView: "program",
      which: "program",
    },
    inert:
      "Archive ArrayBufferSink CSRF Cookie CookieMap CryptoHasher FetchSession FileSystemRouter Glob Image JSON5 JSONC JSONL MD4 MD5 RedisClient S3Client SHA1 SHA224 SHA256 SHA384 SHA512 SHA512_256 SQL TOML XML YAML allocUnsafe argv color concatArrayBuffers connect cwd deepEquals deepMatch deflateSync dns embeddedFiles enableANSIColors env escapeHTML fetch file fileURLToPath gc generateHeapSnapshot gunzipSync gzipSync hash indexOfLine inflateSync inspect isMainThread isStandaloneExecutable jest listen main markdown mmap nanoseconds origin password pathToFileURL peek postgres randomUUIDv5 randomUUIDv7 readableStreamToArray readableStreamToArrayBuffer readableStreamToBlob readableStreamToBytes readableStreamToFormData readableStreamToJSON readableStreamToText redis registerMacro revision s3 secrets semver serve sha shrink sleep sleepSync sliceAnsi sql stderr stdin stdout stringWidth stripANSI udpSocket unsafe version version_with_sha wrapAnsi write zstdCompress zstdCompressSync zstdDecompress zstdDecompressSync",
  },
  "Bun.ModuleGraph": {
    members: { prototype: { owner: "Bun.ModuleGraph.prototype" }, current: "owned loader" },
    inert: "length name",
  },
  "Bun.ModuleGraph.prototype": {
    members: { constructor: { owner: "Bun.ModuleGraph" }, import: "owned loader", run: "owned loader" },
    inert: "[Symbol.dispose] dispose",
  },
  process: {
    members: {
      dlopen: "loader",
      getBuiltinModule: "loader",
      mainModule: { owner: "module.Module.prototype" },
      execve: "program",
    },
    inert:
      "_debugEnd _debugProcess _eval _exiting _fatalException _getActiveHandles _getActiveRequests _kill _linkedBinding _preload_modules _rawDebug _startProfilerIdleNotifier _stopProfilerIdleNotifier _tickCallback abort allowedNodeEnvironmentFlags arch argv argv0 assert availableMemory binding browser channel chdir config connected constrainedMemory cpuUsage cwd debugPort disconnect emitWarning env execArgv execPath exit exitCode features finalization getActiveResourcesInfo getegid geteuid getgid getgroups getuid hasUncaughtExceptionCaptureCallback hrtime initgroups isBun kill loadEnvFile memoryUsage moduleLoadList nextTick openStdin pid platform ppid reallyExit ref release report resourceUsage revision send setSourceMapsEnabled setUncaughtExceptionCaptureCallback setegid seteuid setgid setgroups setuid stderr stdin stdout threadCpuUsage title umask unref uptime version versions",
  },
  "node:process": {
    members: {
      default: { owner: "process" },
      dlopen: "loader",
      getBuiltinModule: "loader",
      mainModule: { owner: "module.Module.prototype" },
      execve: "program",
    },
    inert:
      "_debugEnd _debugProcess _eval _exiting _fatalException _getActiveHandles _getActiveRequests _kill _linkedBinding _preload_modules _rawDebug _startProfilerIdleNotifier _stopProfilerIdleNotifier _tickCallback abort addListener allowedNodeEnvironmentFlags arch argv argv0 assert availableMemory binding browser channel chdir config connected constrainedMemory cpuUsage cwd debugPort disconnect emit emitWarning env eventNames execArgv execPath exit exitCode features finalization getActiveResourcesInfo getMaxListeners getegid geteuid getgid getgroups getuid hasUncaughtExceptionCaptureCallback hrtime initgroups isBun kill listenerCount listeners loadEnvFile memoryUsage moduleLoadList nextTick off on once openStdin pid platform ppid prependListener prependOnceListener rawListeners reallyExit ref release removeAllListeners removeListener report resourceUsage revision send setMaxListeners setSourceMapsEnabled setUncaughtExceptionCaptureCallback setegid seteuid setgid setgroups setuid stderr stdin stdout threadCpuUsage title umask unref uptime version versions",
  },
  WebAssembly: {
    members: {
      compile: "owned loader",
      compileStreaming: "owned loader",
      instantiate: "owned loader",
      instantiateStreaming: "owned loader",
      Module: "owned loader",
      Instance: "owned loader",
    },
    inert:
      "CompileError Exception Global JSTag LinkError Memory RuntimeError SuspendError Suspending Table Tag promising validate",
  },
  "bun:sqlite": {
    members: { default: { owner: "bun:sqlite.Database" }, Database: { owner: "bun:sqlite.Database" } },
    inert: "SQLiteError Statement __esModule constants",
  },
  "bun:sqlite.Database": {
    members: { prototype: { owner: "bun:sqlite.Database.prototype" }, setCustomSQLite: "loader" },
    inert: "MAX_QUERY_CACHE_SIZE deserialize length name open",
  },
  "bun:sqlite.Database.prototype": {
    members: { constructor: { owner: "bun:sqlite.Database" }, loadExtension: "loader" },
    inert:
      "[Bun.Database.cache.count] [Symbol.dispose] [prepareOwned] aggregate clearQueryCache close exec fileControl function handle inTransaction onDelete onInsert onUpdate prepare query run serialize transaction",
  },
  "node:sqlite": {
    members: { default: { owner: "node:sqlite" }, DatabaseSync: { owner: "node:sqlite.DatabaseSync" } },
    inert: "Session StatementSync backup constants",
  },
  "node:sqlite.DatabaseSync": {
    members: { prototype: { owner: "node:sqlite.DatabaseSync.prototype" } },
    inert: "length name",
  },
  "node:sqlite.DatabaseSync.prototype": {
    members: { constructor: { owner: "node:sqlite.DatabaseSync" }, loadExtension: "loader" },
    inert:
      "[Symbol.dispose] aggregate applyChangeset close createSession createTagStore deserialize enableDefensive enableLoadExtension exec function location open prepare serialize setAuthorizer",
  },
  module: {
    members: {
      default: { owner: "module.Module" },
      Module: { owner: "module.Module" },
      createRequire: "loader",
      _load: "loader",
      _resolveFilename: "loader",
      _findPath: "loader",
      _preloadModules: "loader",
      _extensions: "loader",
      runMain: "owned loader",
      register: "owned loader",
    },
    inert:
      "SourceMap _cache _debug _initPaths _nodeModulePaths _pathCache _resolveLookupPaths _stat builtinModules constants enableCompileCache findSourceMap flushCompileCache getCompileCacheDir globalPaths isBuiltin syncBuiltinESMExports wrap wrapper",
  },
  "module.Module": {
    members: {
      Module: { owner: "module.Module" },
      prototype: { owner: "module.Module.prototype" },
      createRequire: "loader",
      _load: "loader",
      _resolveFilename: "loader",
      _findPath: "loader",
      _preloadModules: "loader",
      _extensions: "loader",
      runMain: "owned loader",
      register: "owned loader",
    },
    inert:
      "SourceMap _cache _debug _initPaths _nodeModulePaths _pathCache _resolveLookupPaths _stat builtinModules constants enableCompileCache findSourceMap flushCompileCache getCompileCacheDir globalPaths isBuiltin length name syncBuiltinESMExports wrap wrapper",
  },
  "module.Module.prototype": {
    members: { require: "loader", _compile: "loader" },
    inert: "",
  },
  worker_threads: {
    members: { default: { owner: "worker_threads" }, Worker: "loader" },
    inert:
      "BroadcastChannel MessageChannel MessagePort SHARE_ENV getEnvironmentData isInternalThread isMainThread isMarkedAsUntransferable markAsUncloneable markAsUntransferable moveMessagePortToContext parentPort postMessageToThread receiveMessageOnPort resourceLimits setEnvironmentData threadId threadName workerData",
  },
  "node:test": {
    members: {
      default: { owner: "node:test" },
      test: { owner: "node:test" },
      it: { owner: "node:test" },
      run: "owned loader",
    },
    inert:
      "after afterEach assert before beforeEach describe getTestContext length mock name only skip snapshot suite todo",
  },
  cluster: {
    members: { default: { owner: "cluster" }, fork: "program", setupMaster: "program", setupPrimary: "program" },
    inert:
      "SCHED_NONE SCHED_RR Worker _events _eventsCount _maxListeners disconnect isMaster isPrimary isWorker schedulingPolicy settings workers",
  },
  child_process: {
    members: {
      default: { owner: "child_process" },
      ChildProcess: "program",
      exec: "program",
      execFile: "program",
      execFileSync: "program",
      execSync: "program",
      fork: "program",
      spawn: "program",
      spawnSync: "program",
    },
    inert: "",
  },
  "bun:jsc": {
    members: { default: { owner: "bun:jsc" }, startRemoteDebugger: "owned loader" },
    inert:
      "bytecodeOrderStats callerSourceOrigin codeCoverageForFile describe describeArray deserialize drainMicrotasks edenGC estimateShallowMemoryUsageOf fullGC gcAndSweep generateHeapSnapshotForDebugging getProtectedObjects getRandomSeed heapSize heapStats isRope jscDescribe jscDescribeArray memoryUsage noFTL noInline noOSRExitFuzzing numberOfDFGCompiles optimizeNextInvocation percentAvailableMemoryInUse profile releaseWeakRefs reoptimizationRetryCount samplingProfilerStackTraces serialize setRandomSeed setTimeZone setTimezone startSamplingProfiler totalCompileTime",
  },
  // The objects that classifying the runtime walks and the check does not follow (the prototypes and static members of
  // the classes above, and what they hold), which hold a member that does more than return data. Each of the others is
  // in inertObjects. A key that holds `[[Prototype]]` is an object that the walk reached only as the prototype of the
  // object before it: the function constructors that only the prototypes of async and generator functions name.
  "Bun.$": {
    members: { Shell: "program" },
    inert: "ShellError ShellPromise [env] braces escape",
  },
  "Bun.$.ShellPromise.prototype": {
    members: { run: "program" },
    inert: "arrayBuffer blob bytes constructor cwd env json lines nothrow quiet text then throws",
  },
  "Bun.Terminal.prototype": {
    members: { constructor: "program" as const },
    inert:
      "[Symbol.asyncDispose] close closed controlFlags inputFlags localFlags outputFlags ref resize setRawMode unref write",
  },
  // The page that a WebView shows runs in the browser it starts, not in the binary.
  "Bun.WebView.prototype": {
    members: { constructor: "program" as const, evaluate: "program", cdp: "program", navigate: "program" },
    inert:
      "[Symbol.asyncDispose] [Symbol.dispose] click close goBack goForward loading onNavigated onNavigationFailed press reload resize screenshot scroll scrollTo title type url",
  },
  "child_process.ChildProcess.prototype": {
    members: { constructor: "program" as const, spawn: "program" },
    inert: "[Symbol.dispose] [kHandle] connected kill ref stderr stdin stdio stdout unref",
  },
  "global.Function.prototype": {
    members: { constructor: "string" as const },
    inert: "[Symbol.hasInstance] apply arguments bind call caller toString",
  },
  "worker_threads.postMessageToThread.[[Prototype]]": {
    members: { constructor: "string" as const },
    inert: "",
  },
  "fs/promises.glob.[[Prototype]]": {
    members: { constructor: "string" as const },
    inert: "prototype",
  },
  "node:process.allowedNodeEnvironmentFlags.[[Prototype]].values.[[Prototype]]": {
    members: { constructor: "string" as const },
    inert: "prototype",
  },
  // `os.constants.dlopen` holds the flags of a native library's loading, which are numbers; the name is a loader's.
  "os.constants": {
    members: { dlopen: "loader" },
    inert: "errno priority signals",
  },
}

/** The inert members of `process` that only POSIX systems have, which Windows lacks. */
export const posixMembers = new Set([
  "getegid",
  "geteuid",
  "getgid",
  "getgroups",
  "getuid",
  "initgroups",
  "setegid",
  "seteuid",
  "setgid",
  "setgroups",
  "setuid",
])

/**
 * Each module that `isBuiltin` accepts, by its name without `node:`, and the entry of `runtimeSurface` it is. A module of
 * the runtime that neither this nor `inertModules` names fails the check wherever it is imported or required.
 */
export const runtimeModules: Record<string, string> = {
  bun: "Bun",
  "bun:sqlite": "bun:sqlite",
  "bun:jsc": "bun:jsc",
  sqlite: "node:sqlite",
  process: "node:process",
  module: "module",
  worker_threads: "worker_threads",
  test: "node:test",
  cluster: "cluster",
  child_process: "child_process",
}

/**
 * The members of the runtime's `require`: the one function that the free `require`, `import.meta.require`,
 * `module.require` and what `createRequire` returns are, which Bun 1.4.5 gives a prototype of its own before
 * `Function.prototype`. The walk of the runtime stops at a loader, so it lists these apart: every member of that
 * function and of its prototypes before `Function.prototype`, with what the rest of this file classifies its value as.
 * `verifyRuntimeLookups` judges a read of each member of `members` as the loader it names: `extensions` is node:module's
 * `_extensions`, whose handlers compile a file or open a native library by its path, and `resolve` is judged by the
 * rule of `require.resolve`. A read of an `inert` member passes. This file classifies the members of no other loader,
 * so a read of a member of any other loader fails.
 */
export const requireSurface: { members: Record<string, string>; inert: string } = {
  members: { extensions: "_extensions", resolve: "require.resolve" },
  inert: "cache length main name",
}

/**
 * The modules of the runtime that load or run code by a path, from a string, from bytes or from a native library as
 * what they are for, each with what it runs. They are not classified member by member: `verifyRuntimeLookups` fails each
 * one wherever it is named, as it fails any module of the runtime that `runtimeModules` and `inertModules` do not name
 * (an import, a re-export, a `require`, an `import()`, `getBuiltinModule` and a resolver), unless an entry of
 * `lookupsInDependencies` holds that use with its reason. The walk of the runtime does not go into them, and fails on a
 * member elsewhere that holds one of them or one of their members.
 */
export const bannedModules: Record<string, string> = {
  "bun:ffi": "opens native libraries (dlopen), compiles C (cc) and calls raw pointers (linkSymbols, CFunction)",
  vm: "runs JavaScript from a string (runInThisContext, runInNewContext, compileFunction, Script)",
  wasi: "runs a WebAssembly program with access to files",
  repl: "evaluates JavaScript that it reads",
  inspector: "evaluates JavaScript through the debugger protocol (Session.post) and opens a debugger port",
  "inspector/promises": "the same as inspector",
}

/**
 * The members of `process` whose values differ by machine and by run, which the walk of the runtime does not go into,
 * wherever it finds them (`Bun.env` is `process.env`): the environment and the arguments, whose names and kinds of
 * member differ by system, the standard streams, whose class and state depend on what each one is connected to (`tty`,
 * `fs` and `net` export each class, and the walk reaches it there), and the build options of the runtime, which are
 * data.
 */
export const machineData = ["env", "argv", "execArgv", "stdin", "stdout", "stderr", "config"] as const

/** The modules of the runtime that load, run and start nothing, each with what it holds. */
export const inertModules: Record<string, string> = {
  ...Object.fromEntries(
    ["_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server"].map((name) => [
      name,
      "Node's internal HTTP modules: requests and responses",
    ]),
  ),
  ...Object.fromEntries(
    [
      "_stream_duplex",
      "_stream_passthrough",
      "_stream_readable",
      "_stream_transform",
      "_stream_wrap",
      "_stream_writable",
      "stream",
      "stream/consumers",
      "stream/promises",
      "stream/web",
    ].map((name) => [name, "streams of data"]),
  ),
  ...Object.fromEntries(["_tls_common", "_tls_wrap", "tls"].map((name) => [name, "TLS sockets"])),
  ...Object.fromEntries(["assert", "assert/strict"].map((name) => [name, "assertions"])),
  async_hooks: "the async context of callbacks",
  buffer: "binary data",
  "bun:main": "the binary's own entry module",
  "bun:test": "the API of the test runner",
  "bun:wrap": "the helpers of bundled code",
  console: "printing",
  constants: "numeric constants",
  crypto: "hashes, ciphers and keys",
  dgram: "UDP sockets",
  diagnostics_channel: "named channels of messages",
  ...Object.fromEntries(["dns", "dns/promises"].map((name) => [name, "name lookups on the network"])),
  domain: "error handling of callbacks",
  events: "event emitters",
  ...Object.fromEntries(["fs", "fs/promises"].map((name) => [name, "reads and writes files as data"])),
  ...Object.fromEntries(["http", "http2", "https"].map((name) => [name, "HTTP clients and servers"])),
  net: "TCP and IPC sockets",
  os: "facts about the system",
  // A platform's path module is one of the other two, so the walk takes those first and keys each the same everywhere.
  ...Object.fromEntries(["path/posix", "path/win32", "path"].map((name) => [name, "path strings"])),
  perf_hooks: "timing",
  punycode: "domain name encoding",
  querystring: "query strings",
  ...Object.fromEntries(["readline", "readline/promises"].map((name) => [name, "reads lines of a stream"])),
  string_decoder: "text decoding",
  sys: "the old name of util",
  ...Object.fromEntries(["timers", "timers/promises"].map((name) => [name, "timers, which take only functions"])),
  trace_events: "tracing categories",
  tty: "terminal streams",
  undici: "Bun's fetch client",
  url: "URL strings",
  ...Object.fromEntries(["util", "util/types"].map((name) => [name, "formatting and type tests"])),
  v8: "heap statistics, heap snapshots and the structured serializer",
  ws: "Bun's WebSocket client",
  zlib: "compression",
}
