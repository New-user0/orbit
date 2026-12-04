import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { expect, test } from "bun:test"
import { Effect } from "effect"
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

// A relative ORBIT_CONFIG, ORBIT_CONFIG_DIR or ORBIT_MODELS_PATH is made absolute against the folder `orb` started in,
// once, so a server started in another folder reads what the person meant; `orb serve` leaves each as it is (class 3,
// FU-M4-376). The processes behind the ORBIT_CONFIG rows are in config-file-base.test.ts.
test("a relative ORBIT_CONFIG, ORBIT_CONFIG_DIR or ORBIT_MODELS_PATH is made absolute against the folder orb started in, except by the server itself", () => {
  const start = path.resolve("start-dir")
  const rows = ["ORBIT_CONFIG", "ORBIT_CONFIG_DIR", "ORBIT_MODELS_PATH"].flatMap((name) => {
    const absolute = path.join(start, "cfg")
    return [
      { name, value: "cfg", serves: false, expected: absolute },
      { name, value: "./cfg", serves: false, expected: absolute },
      { name, value: "../cfg", serves: false, expected: path.resolve(start, "..", "cfg") },
      { name, value: "~/cfg", serves: false, expected: path.join(start, "~", "cfg") },
      { name, value: absolute, serves: false, expected: absolute },
      { name, value: "cfg", serves: true, expected: "cfg" },
      { name, value: "", serves: false, expected: "" },
      { name, value: undefined, serves: false, expected: undefined },
    ]
  })
  const answers = rows.map((row) => {
    // The other two hold a relative value in every row, so a row also fails when one name's value moves another's.
    const env: NodeJS.ProcessEnv = { ORBIT_CONFIG: "other", ORBIT_CONFIG_DIR: "other", ORBIT_MODELS_PATH: "other" }
    if (row.value === undefined) delete env[row.name]
    else env[row.name] = row.value
    Env.resolveConfigFile(env, start, row.serves)
    return { name: row.name, value: row.value, answer: env[row.name] }
  })
  expect(answers).toEqual(rows.map((row) => ({ name: row.name, value: row.value, answer: row.expected })))
})

// Runtime.run makes the three absolute before the handler of any command but `serve` runs, so what a command reads, and
// every server it starts inherits, names what is in the folder `orb` started in (FU-M4-376). The handlers are stand-ins
// that record the values they see; the processes behind the ORBIT_CONFIG rows are in config-file-base.test.ts.
test("orb makes a relative ORBIT_CONFIG, ORBIT_CONFIG_DIR and ORBIT_MODELS_PATH absolute before a command runs, and leaves them as they are for orb serve", async () => {
  const names = ["ORBIT_CONFIG", "ORBIT_CONFIG_DIR", "ORBIT_MODELS_PATH"]
  const seen = async (args: ReadonlyArray<string>) => {
    const before = names.map((name) => process.env[name])
    const read: Array<Array<string | undefined>> = []
    const load = async () => ({
      default: () => Effect.sync(() => void read.push(names.map((name) => process.env[name]))),
    })
    names.forEach((name) => (process.env[name] = "cfg"))
    await Effect.runPromise(
      Runtime.run(
        Commands,
        [...Runtime.handlers(Commands.commands.serve, load), ...Runtime.handlers(Commands.commands.doctor, load)],
        { version: "0.0.0" },
        args,
      ).pipe(Effect.provide(NodeServices.layer)),
    ).finally(() =>
      names.forEach((name, index) => {
        const value = before[index]
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }),
    )
    return read
  }
  const absolute = path.resolve(process.cwd(), "cfg")
  expect(await seen(["doctor"])).toEqual([[absolute, absolute, absolute]])
  expect(await seen(["serve"])).toEqual([["cfg", "cfg", "cfg"]])
})

// Class 15: the upgrade note, the untrusted-repositories bullet and the register row of this rewrite name each variable
// it makes absolute, and the row that keeps what `orb serve` does with them open, so a name added to the rewrite without
// its note fails here.
test("the upgrade note, the trust doc and the register row name every variable orb makes absolute", async () => {
  const docs = path.join(import.meta.dir, "..", "..", "..", "docs")
  const spans = [
    { doc: "upgrading.md", start: "### A relative `ORBIT_CONFIG`", end: (line: string) => line.startsWith("#") },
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
      return [...Env.located.map((name) => `\`${name}\``), "FU-M6-007"]
        .filter((term) => !text.includes(term))
        .map((term) => `${span.doc} ${span.start} does not name ${term}`)
    }),
  )
  expect(missing.flat()).toEqual([])
})
