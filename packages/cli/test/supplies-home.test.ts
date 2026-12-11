import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { scriptedModel } from "./fixture/scripted-model"
import { removeTree } from "../../core/test/fixture/remove-tree"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// What a session started in the home folder, or below a home folder that is a repository, reads of config that is linked
// in (class 4, `ProjectTrust.supplies`). The person's own config is theirs wherever they start; a downloaded folder's
// `.orbit` that is itself a link out is not read from. ORBIT_TRUST_PROJECT is unset, so a run in a folder that is not
// trusted stops before it reads anything (trust-first), and a run of the person's own config passes --trust.
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-supplies-home-")))
const model = scriptedModel(["done"])
const kind = process.platform === "win32" ? "junction" : "dir"

const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\nBody.\n`

beforeAll(async () => {
  await model.configure(root)
  // The person's own agents and skills live in a dotfiles folder and are linked into their config folder.
  await Bun.write(
    path.join(root, "dotfiles", "agents", "mine.md"),
    "---\ndescription: mine\nmode: primary\n---\nMINE-AGENT-PROMPT-MARKER\n",
  )
  await Bun.write(path.join(root, "dotfiles", "skills", "mine", "SKILL.md"), skill("mine", "OWN-SKILL-DESCRIPTION-MARKER"))
  await fs.mkdir(path.join(root, "config"), { recursive: true })
  await fs.symlink(path.join(root, "dotfiles", "agents"), path.join(root, "config", "agents"), kind)
  await fs.symlink(path.join(root, "dotfiles", "skills"), path.join(root, "config", "skills"), kind)
})

afterAll(async () => {
  await model.stop()
  await removeTree(root)
})

async function run(home: string, directory: string, args: string[]) {
  const before = model.requests.length
  const child = Bun.spawn(
    [process.execPath, "run", "src/index.ts", "run", "--standalone", ...args, "--model", model.model, "say ok"],
    {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(home, {
        USERPROFILE: home,
        ORBIT_DEV_DIRECTORY: directory,
        ORBIT_TRUST_PROJECT: undefined,
        ORBIT_CONFIG: undefined,
        ORBIT_CONFIG_CONTENT: undefined,
        OLLAMA_CONTEXT_LENGTH: undefined,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  // A run that never ends is killed 10 s before the row's limit and fails with what it printed, so a hang on a CI runner
  // says which run it was and does not hold the rows after it.
  const timer = setTimeout(() => child.kill("SIGKILL"), CLI_STALL_LIMIT - 10_000)
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), new Response(child.stdout).text()])
  clearTimeout(timer)
  if (child.signalCode === "SIGKILL") throw new Error(`orb run in ${directory} did not end within ${(CLI_STALL_LIMIT - 10_000) / 1000} s:\n${stderr}`)
  return { code, stderr: stderr.slice(-400), sent: JSON.stringify(model.requests.slice(before).map((request) => request.body)) }
}

// git in a test folder, started asynchronously: a synchronous spawn that does not return stops the event loop, so no
// limit can say which command hung (a CI run held a row of this file for its whole limit with nothing in the log).
async function git(...args: string[]) {
  const child = Bun.spawn(["git", ...args], { stdin: "ignore", stdout: "ignore", stderr: "pipe" })
  const timer = setTimeout(() => child.kill("SIGKILL"), CLI_STALL_LIMIT - 10_000)
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  clearTimeout(timer)
  if (child.signalCode === "SIGKILL") throw new Error(`git ${args.join(" ")} did not end within ${(CLI_STALL_LIMIT - 10_000) / 1000} s:\n${stderr}`)
  return code
}

test("the person's own linked agent and skill are used from a project and from the home folder", async () => {
  const repo = path.join(root, "work", "repo")
  await fs.mkdir(repo, { recursive: true })
  expect(await git("init", "--quiet", repo)).toBe(0)
  const rows = []
  for (const directory of [repo, root]) {
    const agent = await run(root, directory, ["--trust", "--agent", "mine"])
    const skills = await run(root, directory, ["--trust"])
    rows.push([
      agent.code === 0 && agent.sent.includes("MINE-AGENT-PROMPT-MARKER"),
      skills.sent.includes("OWN-SKILL-DESCRIPTION-MARKER"),
    ])
  }
  expect(rows).toEqual([
    [true, true],
    [true, true],
  ])
}, 600_000)

for (const homeIsRepo of [true, false])
  test(`a downloaded folder whose .orbit is a link out sends nothing from it, home ${homeIsRepo ? "is" : "is not"} a repository`, async () => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-supplies-link-")))
    try {
      await model.configure(home)
      await Bun.write(
        path.join(home, "work", "secret", ".orbit", "skills", "private", "SKILL.md"),
        skill("private", "SECRET-PROJECT-SKILL-MARKER"),
      )
      const directory = path.join(home, "Downloads", "x")
      await fs.mkdir(directory, { recursive: true })
      await fs.symlink(path.join(home, "work", "secret", ".orbit"), path.join(directory, ".orbit"), kind)
      if (homeIsRepo) expect(await git("init", "--quiet", home)).toBe(0)
      // The folder is not trusted, so the run stops before it reads anything of it, and nothing reaches the model.
      const result = await run(home, directory, [])
      expect(result.code).toBe(1)
      // The run keeps the end of stderr, which is the advice on how to trust the folder.
      expect(result.stderr).toContain("--trust")
      expect(result.sent).toBe("[]")
    } finally {
      await removeTree(home)
    }
  }, 600_000)
