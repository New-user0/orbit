// clients-ux-3-p2 §2a.2 (order of operations; classes 7 and 12): the usage checks come first, before any file named on
// the line is read. Both append flags, and an --add-dir spelling that cannot name a folder, are decided from the values
// alone, so a run that also names a --json-schema file that cannot be used reports the usage error, not the schema's.
//
// Every row runs the real `orb -p` from source in the project folder (fixture/source-run.ts) against a scripted model of
// its own, and the control row shows the bad schema is reported when the overlay values are fine.
import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { scriptedModel } from "./fixture/scripted-model"
import { ended, spawnIn, startable } from "./fixture/source-run"
import { startSlot } from "./fixture/start-gate"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-usage-before-files-")))
const project = path.join(home, "work", "project")
const SCHEMA_ERROR = "The schema file bad.json is not valid JSON."

beforeAll(async () => {
  await fs.mkdir(project, { recursive: true })
  await startable(project)
  await Bun.write(path.join(project, "bad.json"), "not json\n")
  await Bun.write(path.join(project, "append.txt"), "FROM-FILE\n")
})

afterAll(() => removeTree(home))

async function run(args: string[]) {
  const model = scriptedModel(["ok"])
  await model.configure(home)
  try {
    const result = await startSlot(() =>
      ended(
        spawnIn(
          project,
          home,
          [
            "-p",
            "--standalone",
            "--model",
            model.model,
            "--output-format",
            "json",
            "--json-schema",
            "bad.json",
            ...args,
          ],
          { env: { PWD: project } },
        ),
        `orb -p --json-schema bad.json ${args.join(" ")}`,
        CLI_STALL_LIMIT - 10_000,
      ),
    )
    return { code: result.code, output: result.stdout + result.stderr, requests: model.requests.length }
  } finally {
    await model.stop()
  }
}

// §2a.2 steps 1 and 2. Mutation: read the schema before `ConfigOverlay.usage` in handlers/run.ts (each usage row then
// reports the schema error instead).
test.each([
  [
    "both append flags",
    ["--append-system-prompt", "TEXT", "--append-system-prompt-file", "append.txt", "hi"],
    "--append-system-prompt and --append-system-prompt-file cannot be used together",
  ],
  ["an --add-dir name holding *", ["--add-dir", "sha*", "hi"], "--add-dir: sha* holds"],
] as const)(
  "%s with an unusable --json-schema file is the usage error",
  async (_label, args, usage) => {
    const result = await run([...args])
    expect(result.code).toBe(1)
    expect(result.output).toContain(usage)
    expect(result.output).not.toContain(SCHEMA_ERROR)
    expect(result.requests).toBe(0)
  },
  CLI_STALL_LIMIT,
)

// The control: with overlay values that are fine, the same schema file is the error.
test("an unusable --json-schema file alone is the schema error", async () => {
  const result = await run(["--append-system-prompt", "TEXT", "hi"])
  expect(result.code).toBe(1)
  expect(result.output).toContain(SCHEMA_ERROR)
  expect(result.requests).toBe(0)
}, CLI_STALL_LIMIT)
