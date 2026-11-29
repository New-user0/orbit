import path from "node:path"
import { expect, test } from "bun:test"
import { Env } from "../src/env"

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

// A relative ORBIT_CONFIG is made absolute against the folder `orb` started in, once, so a server started in another
// folder reads the file the person meant; `orb serve` leaves it for the server to refuse (class 3, FU-M4-376). The
// processes behind these rows are in config-file-base.test.ts.
test("a relative ORBIT_CONFIG is made absolute against the folder orb started in, except by the server itself", () => {
  const start = path.resolve("start-dir")
  const absolute = path.join(start, "cfg.json")
  const rows = [
    { value: "cfg.json", serves: false, expected: absolute },
    { value: "./cfg.json", serves: false, expected: absolute },
    { value: "~/cfg.json", serves: false, expected: path.join(start, "~", "cfg.json") },
    { value: absolute, serves: false, expected: absolute },
    { value: "cfg.json", serves: true, expected: "cfg.json" },
    { value: "", serves: false, expected: "" },
    { value: undefined, serves: false, expected: undefined },
  ]
  const answers = rows.map((row) => {
    const env: NodeJS.ProcessEnv = row.value === undefined ? {} : { ORBIT_CONFIG: row.value }
    Env.resolveConfigFile(env, start, row.serves)
    return env.ORBIT_CONFIG
  })
  expect(answers).toEqual(rows.map((row) => row.expected))
})
