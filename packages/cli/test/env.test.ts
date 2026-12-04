import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Logger } from "effect"
import { Commands } from "../src/commands/commands"
import { Env } from "../src/env"
import { Runtime } from "../src/framework/runtime"

test("session environment omits the run's config overlay", () => {
  process.env.ORBIT_CONFIG_CONTENT = '{"mcp":{}}'
  process.env.ORBIT_CONFIG_CONTENT_FILE = "/overlay.json"
  process.env.ORBIT_CONFIG_DIR_KEPT = "included"

  const environment = Env.session()

  delete process.env.ORBIT_CONFIG_CONTENT
  delete process.env.ORBIT_CONFIG_CONTENT_FILE
  delete process.env.ORBIT_CONFIG_DIR_KEPT

  expect(environment.ORBIT_CONFIG_CONTENT).toBeUndefined()
  expect(environment.ORBIT_CONFIG_CONTENT_FILE).toBeUndefined()
  expect(environment.ORBIT_CONFIG_DIR_KEPT).toBe("included")
})

test("session environment omits server credentials", () => {
  const previousPassword = process.env.ORBIT_PASSWORD
  const previousLegacyPassword = process.env.ORBIT_SERVER_PASSWORD
  const previousValue = process.env.ORBIT_SESSION_ENV_TEST
  process.env.ORBIT_PASSWORD = "password"
  process.env.ORBIT_SERVER_PASSWORD = "legacy"
  process.env.ORBIT_SESSION_ENV_TEST = "included"

  const environment = Env.session()

  if (previousPassword === undefined) delete process.env.ORBIT_PASSWORD
  else process.env.ORBIT_PASSWORD = previousPassword
  if (previousLegacyPassword === undefined) delete process.env.ORBIT_SERVER_PASSWORD
  else process.env.ORBIT_SERVER_PASSWORD = previousLegacyPassword
  if (previousValue === undefined) delete process.env.ORBIT_SESSION_ENV_TEST
  else process.env.ORBIT_SESSION_ENV_TEST = previousValue

  expect(environment.ORBIT_PASSWORD).toBeUndefined()
  expect(environment.ORBIT_SERVER_PASSWORD).toBeUndefined()
  expect(environment.ORBIT_SESSION_ENV_TEST).toBe("included")
})

test("session environment omits the editor bridge variables, and keeps other ORBIT_ ones", () => {
  process.env.ORBIT_EDITOR_SSE_PORT = "4021"
  process.env.ORBIT_EDITOR_OTHER = "1"
  process.env.ORBIT_EDITORIAL = "kept"

  const environment = Env.session()

  delete process.env.ORBIT_EDITOR_SSE_PORT
  delete process.env.ORBIT_EDITOR_OTHER
  delete process.env.ORBIT_EDITORIAL

  // A nested orb in a session's shell must not take itself for a terminal of the editor.
  expect(environment.ORBIT_EDITOR_SSE_PORT).toBeUndefined()
  expect(environment.ORBIT_EDITOR_OTHER).toBeUndefined()
  expect(environment.ORBIT_EDITORIAL).toBe("kept")
})

// Every variable that names a file, a folder or a program is in Env.located, with the kind that decides what a relative
// name in it means. A kind changed here changes what a cloned repository can supply, so the table is pinned as it is.
test("Env.located names every variable that names a file, a folder or a program, with its kind", () => {
  expect(Env.located).toEqual({
    ORBIT_CONFIG: "file",
    ORBIT_CONFIG_DIR: "file",
    ORBIT_MODELS_PATH: "file",
    ORBIT_CA_CERTS: "files",
    ORBIT_CLIENT_CERT: "file",
    ORBIT_CLIENT_KEY: "file",
    TACHYON_CERT_PATH: "file",
    ORBIT_ZED_DB: "file",
    ORBIT_PTY_RUNTIME_DIR: "file",
    ORBIT_GIT_BASH_PATH: "program",
    ORBIT_PTY_BIN: "program",
  })
})

// A variable that names a file or a folder is made absolute against the folder `orb` started in, once, so a server
// started in another folder, and the `orb` process once a command moves it, read what the person meant; `orb serve`, the
// server itself, does not use a relative one it inherits. A program's relative name is used by no command, as a session
// would start it from its own folder. Each variable a name is taken out of is returned once, to be logged (class 3,
// class 7, class 10; FU-M4-376). The processes behind these rows are in config-file-base.test.ts and below.
test("a relative name of a file or a folder is made absolute against the folder orb started in, and a relative program, or anything relative given to orb serve, is not used", () => {
  const start = path.resolve("start-dir")
  const absolute = path.join(start, "cfg")
  const windows = process.platform === "win32"
  const drive = start.slice(0, 2)
  // `absolute` marks a name kept as it was given, by every command: on POSIX `//host` stays a network name, which a
  // resolve would make the local `/host`, and on Windows the separators stay as they were written.
  const spellings = [
    { value: absolute, file: absolute, absolute: true },
    { value: "//host/cfg", file: "//host/cfg", absolute: true, runs: !windows },
    { value: `${drive}/cfg`, file: `${drive}/cfg`, absolute: true, runs: windows },
    { value: "\\\\host\\share\\cfg", file: "\\\\host\\share\\cfg", absolute: true, runs: windows },
    { value: "cfg", file: absolute },
    { value: "./cfg", file: absolute },
    { value: "../cfg", file: path.resolve(start, "..", "cfg") },
    { value: "~/cfg", file: path.join(start, "~", "cfg") },
    // Read against the drive of the folder `orb` started in, and against that folder.
    { value: "\\cfg", file: `${drive}\\cfg`, runs: windows },
    { value: `${drive}cfg`, file: absolute, runs: windows },
    // Neither a device form nor the Git Bash form is one Orbit calls absolute.
    { value: "\\\\?\\C:\\cfg", file: "\\\\?\\C:\\cfg", runs: windows },
    { value: "/c/cfg", file: `${drive}\\c\\cfg`, runs: windows },
  ].filter((row) => row.runs !== false)
  const programs = ["ORBIT_GIT_BASH_PATH", "ORBIT_PTY_BIN"]
  const rows = Object.keys(Env.located).flatMap((name) =>
    [false, true].flatMap((serves) => [
      ...spellings.map((row) => {
        const kept = row.absolute === true || (!serves && !programs.includes(name))
        return {
          name,
          serves,
          value: row.value,
          answer: kept ? row.file : undefined,
          refused: kept ? [] : [{ name, value: row.value }],
        }
      }),
      // An empty value names nothing, as an unset one does.
      { name, serves, value: "", answer: "", refused: [] },
      { name, serves, value: undefined, answer: undefined, refused: [] },
    ]),
  )
  const answers = rows.map((row) => {
    // Every other variable holds an absolute value, which stays as it is, so a row fails when one name moves another.
    const other = (name: string) => path.join(start, `other-${name}`)
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.keys(Env.located).map((name) => [name, other(name)]))
    if (row.value === undefined) delete env[row.name]
    else env[row.name] = row.value
    const refused = Env.locate(env, start, row.serves)
    return {
      name: row.name,
      serves: row.serves,
      value: row.value,
      answer: env[row.name],
      refused,
      moved: Object.keys(Env.located).filter((name) => name !== row.name && env[name] !== other(name)),
    }
  })
  expect(answers).toEqual(rows.map((row) => ({ ...row, moved: [] })))
})

// ORBIT_CA_CERTS is a list separated like PATH: each entry is judged on its own, and an empty one is dropped.
test("each file of ORBIT_CA_CERTS is made absolute on its own, and orb serve leaves out only the relative ones", () => {
  const start = path.resolve("start-dir")
  const ca = path.join(start, "ca.pem")
  const list = (...files: string[]) => files.join(path.delimiter)
  const refused = [{ name: "ORBIT_CA_CERTS", value: list("b.pem", "c.pem") }]
  const rows = [
    {
      value: list(ca, "b.pem", "", " c.pem "),
      serves: false,
      answer: list(ca, path.join(start, "b.pem"), path.join(start, "c.pem")),
      refused: [],
    },
    { value: list(ca, "b.pem", "", " c.pem "), serves: true, answer: ca, refused },
    { value: list("b.pem", "c.pem"), serves: true, answer: undefined, refused },
    { value: list("", " "), serves: false, answer: undefined, refused: [] },
  ]
  const answers = rows.map((row) => {
    const env: NodeJS.ProcessEnv = { ORBIT_CA_CERTS: row.value }
    return { ...row, refused: Env.locate(env, start, row.serves), answer: env.ORBIT_CA_CERTS }
  })
  expect(answers).toEqual(rows)
})

// Runtime.run locates the variables before the handler of any command runs, connects or starts a process, and logs one
// line for each variable it leaves a name out of. The handlers are stand-ins that record what they see; the CA bundles
// and certificates stay unset here, as Network.install, which follows, would read them. The processes behind these rows,
// with the CA bundles, are in config-file-base.test.ts.
test("orb locates every variable before a command runs, and logs each name it leaves out, for orb serve too", async () => {
  const relative = {
    ORBIT_CONFIG: "cfg.json",
    ORBIT_CONFIG_DIR: "cfgdir",
    ORBIT_MODELS_PATH: "models.json",
    ORBIT_ZED_DB: "zed.sqlite",
    ORBIT_PTY_RUNTIME_DIR: "pty",
    ORBIT_GIT_BASH_PATH: "tools/bash.exe",
    ORBIT_PTY_BIN: "bin/orbit-pty",
  }
  const names = Object.keys(relative)
  const seen = async (args: ReadonlyArray<string>) => {
    const before = names.map((name) => process.env[name])
    const read: Array<Record<string, string | undefined>> = []
    const said: string[] = []
    const load = async () => ({
      default: () =>
        Effect.sync(() => void read.push(Object.fromEntries(names.map((name) => [name, process.env[name]])))),
    })
    Object.assign(process.env, relative)
    await Effect.runPromise(
      Runtime.run(
        Commands,
        [...Runtime.handlers(Commands.commands.serve, load), ...Runtime.handlers(Commands.commands.doctor, load)],
        { version: "0.0.0" },
        args,
      ).pipe(
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              const message = String(Array.isArray(entry.message) ? entry.message[0] : entry.message)
              if (message.startsWith("ignoring ")) said.push(message)
            }),
          ]),
        ),
        Effect.provide(NodeServices.layer),
      ),
    ).finally(() =>
      names.forEach((name, index) => {
        const value = before[index]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }),
    )
    return { read, said }
  }
  const absolute = (name: keyof typeof relative) => path.resolve(process.cwd(), relative[name])
  const ignored = (...list: string[]) => list.map((name) => `ignoring ${name}: not an absolute path`)
  expect(await seen(["doctor"])).toEqual({
    read: [
      {
        ORBIT_CONFIG: absolute("ORBIT_CONFIG"),
        ORBIT_CONFIG_DIR: absolute("ORBIT_CONFIG_DIR"),
        ORBIT_MODELS_PATH: absolute("ORBIT_MODELS_PATH"),
        ORBIT_ZED_DB: absolute("ORBIT_ZED_DB"),
        ORBIT_PTY_RUNTIME_DIR: absolute("ORBIT_PTY_RUNTIME_DIR"),
        ORBIT_GIT_BASH_PATH: undefined,
        ORBIT_PTY_BIN: undefined,
      },
    ],
    said: ignored("ORBIT_GIT_BASH_PATH", "ORBIT_PTY_BIN"),
  })
  expect(await seen(["serve"])).toEqual({
    read: [Object.fromEntries(names.map((name) => [name, undefined]))],
    said: ignored(...names),
  })
})

// Runtime.run installs the CA bundles and client certificates (Network.install) for every command, and only once the
// variables are located, so a relative ORBIT_CA_CERTS is read from the folder orb started in. The bundle named here is
// not there, so Network.install stops the command before its handler runs and names the file it looked for, which
// shows both that it ran and what it was handed; it changes nothing global when it stops.
test("orb installs the CA bundles before a command runs, from the names it located", async () => {
  const before = process.env.ORBIT_CA_CERTS
  const handled: string[] = []
  const load = async () => ({ default: () => Effect.sync(() => void handled.push("doctor")) })
  process.env.ORBIT_CA_CERTS = "missing-ca.pem"
  const exit = await Effect.runPromise(
    Runtime.run(Commands, Runtime.handlers(Commands.commands.doctor, load), { version: "0.0.0" }, ["doctor"]).pipe(
      Effect.provide(NodeServices.layer),
      Effect.exit,
    ),
  ).finally(() => {
    if (before === undefined) delete process.env.ORBIT_CA_CERTS
    else process.env.ORBIT_CA_CERTS = before
  })
  expect({ failed: Exit.isFailure(exit), handled }).toEqual({ failed: true, handled: [] })
  expect(Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "").toContain(
    `ORBIT_CA_CERTS: ${path.resolve(process.cwd(), "missing-ca.pem")} does not exist`,
  )
})

// Class 3 and class 10: each variable read anywhere in Orbit whose name says it names a path, a file, a folder or a
// program is either located or listed here with the reason it needs no locating, so a new one joins the class only with
// a decision.
const unlocated: Record<string, string> = {
  ORBIT_CONFIG_CONTENT_FILE: "the CLI writes it, absolute, for the one server it starts, which reads it once",
  ORBIT_DB: "resolved against Orbit's data folder (database-path.ts); `:memory:` is no file",
  ORBIT_DISABLE_CHANNEL_DB: "a switch",
  ORBIT_MANAGED_DIR: "ManagedPath.directory uses only an absolute value, and a released build drops the variable",
  ORBIT_NODE_PTY_PATH: "a module name that `require` resolves from Orbit's own files",
  ORBIT_PARCEL_WATCHER_PATH: "a module name that `require` resolves from Orbit's own files",
  ORBIT_PHOTON_WASM_PATH: "a relative name is read against Orbit's own module (photon.ts)",
  ORBIT_PROJECT_DIR: "Orbit sets it for a program it starts, and never reads it",
  ORBIT_TEST_HOME: "tests only",
  ORBIT_TREE_SITTER_BASH_WASM_PATH: "read only by the Node build, in a host that is the person's own program",
  ORBIT_TREE_SITTER_POWERSHELL_WASM_PATH: "read only by the Node build, in a host that is the person's own program",
  ORBIT_TREE_SITTER_WASM_PATH: "read only by the Node build, in a host that is the person's own program",
  ORBIT_WORKTREE_PATH: "Orbit sets it for a program it starts, and never reads it",
  TACHYON_API_KEY: "a secret, not a path",
  TACHYON_CONSUMER_KEY: "a secret, not a path",
  ...Object.fromEntries(
    ["XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME"].map((name) => [
      name,
      // packages/util/test/global-roots.test.ts, packages/client/test/service-file.test.ts and each reader's own test
      "an XDG base folder: every reader ignores a value that is not fully absolute (xdgBase), as the XDG spec says",
    ]),
  ),
}

test("every variable whose name says it names a path is located or has a reason not to be", async () => {
  const packages = path.join(import.meta.dir, "..", "..")
  const files = await Array.fromAsync(new Bun.Glob("*/{src,script}/**/*.{ts,tsx}").scan({ cwd: packages }))
  const texts = await Promise.all(files.map((file) => Bun.file(path.join(packages, file)).text()))
  const names = new Set(
    texts.flatMap((text) =>
      [...text.matchAll(/\b(?:ORBIT|TACHYON|XDG)_[A-Z0-9_]*(?:PATH|DIR|FILE|DB|BIN|CERTS?|KEY|HOME)\b/g)].map(
        (match) => match[0],
      ),
    ),
  )
  expect(
    [...names].filter((name) => !Object.hasOwn(Env.located, name) && !Object.hasOwn(unlocated, name)).sort(),
  ).toEqual([])
  // The controls: the scan finds the located names whose spelling it looks for, and the XDG base folders.
  expect(Object.keys(Env.located).filter((name) => name !== "ORBIT_CONFIG" && !names.has(name))).toEqual([])
  expect(Object.keys(unlocated).filter((name) => name.startsWith("XDG_") && !names.has(name))).toEqual([])
})

// Class 15: the upgrade note, the untrusted-repositories bullet and the register row of this rewrite name each variable
// it locates, so a name added to Env.located without its note fails here.
test("the upgrade note, the trust doc and the register row name every variable orb locates", async () => {
  const docs = path.join(import.meta.dir, "..", "..", "..", "docs")
  const spans = [
    {
      doc: "upgrading.md",
      start: "### A relative name in a path variable",
      end: (line: string) => line.startsWith("#"),
    },
    {
      doc: "untrusted-repositories.md",
      start: "- A Location's folder is never read",
      end: (line: string) => !line.startsWith("  "),
    },
    { doc: "follow-ups.md", start: "| FU-M4-376 |", end: () => true },
  ]
  const missing = await Promise.all(
    spans.map(async (span) => {
      const lines = (await Bun.file(path.join(docs, span.doc)).text()).split(/\r?\n/)
      const at = lines.findIndex((line) => line.startsWith(span.start))
      const end = lines.findIndex((line, index) => index > at && span.end(line))
      const text = at === -1 ? "" : lines.slice(at, end === -1 ? undefined : end).join(" ")
      return Object.keys(Env.located)
        .map((name) => `\`${name}\``)
        .filter((term) => !text.includes(term))
        .map((term) => `${span.doc} ${span.start} does not name ${term}`)
    }),
  )
  expect(missing.flat()).toEqual([])
})
