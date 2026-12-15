import { setDefaultTimeout, test } from "bun:test"
import { execFile } from "node:child_process"
import { spawn } from "@lydell/node-pty"
import crossSpawn from "cross-spawn"
import { AppProcess } from "@orbit/util/process"
import { CORE_STALL_LIMIT, stallLimit } from "../runner-stall"
import { tmpdir } from "../tmpdir"
import { quiet, started } from "./helper"

// The rows the scan of fixture/program-rows.ts is held to in runner-stall-policy.test.ts. Nothing runs them: a file
// that bun runs ends in `.test.ts`.

test("starts nothing", () => quiet())

test("starts a program itself", () => void Bun.spawn([process.execPath, "--version"]), 5_000)

test("starts one through child_process", () => void execFile(process.execPath, ["--version"]), CORE_STALL_LIMIT)

test(
  "leaves some of its rows the default",
  () => void started(),
  process.platform === "win32" ? undefined : CORE_STALL_LIMIT,
)

setDefaultTimeout(CORE_STALL_LIMIT)

test("starts one through a function of a test module", () => void started())

test("starts one through the product", () => void AppProcess.Service)

const rows = [{ name: "a row of a table", run: () => started() }]
for (const row of rows) test(row.name, () => void row.run())

test("only makes and removes a folder", async () => {
  await using _folder = await tmpdir()
})

test("has a limit that is not a number written in the file", () => void started(), Number.MAX_SAFE_INTEGER)

const childProcess = require("node:child_process")

test("starts one through a required child_process", () => void childProcess.spawn(process.execPath, ["--version"]))

test("starts one through cross-spawn", () => void crossSpawn(process.execPath, ["--version"]))

const timed = (name: string, limit: number) => test(name, () => void started(), limit)
timed("a row of a function that passes its limit through", CORE_STALL_LIMIT)

if (process.env.ORBIT_SAMPLE_NEVER) setDefaultTimeout(CORE_STALL_LIMIT)

test("starts one through @lydell/node-pty", () => void spawn(process.execPath, ["--version"], {}))

test("has the stall limit of its own slowest time", () => void started(), stallLimit(80))
