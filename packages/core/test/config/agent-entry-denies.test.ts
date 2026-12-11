import { describe, expect, test } from "bun:test"
import fsp from "fs/promises"
import path from "path"
import { Effect, Layer, Logger } from "effect"
import { Agent } from "@orbit/core/agent"
import { LegacyAgent } from "@orbit/core/config/legacy-agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { ConfigNormalize } from "@orbit/core/config/normalize"
import { Directory, Document, Info, type Entry } from "@orbit/schema/config"
import { Schema } from "effect"
import { ConfigAgentPlugin } from "@orbit/core/config/plugin/agent"
import { ConfigTrust } from "@orbit/core/config/trust"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { Permission } from "@orbit/core/permission"
import { AgentPlugin } from "@orbit/core/plugin/agent"
import { PlanMode } from "@orbit/core/plan-mode"
import { AbsolutePath } from "@orbit/core/schema"
import { tmpdirScoped } from "../fixture/tmpdir"
import { trustedProject } from "../fixture/project-trust"
import { testEffect } from "../lib/effect"
import { bash, decidedEach, denied } from "../lib/native-rules"
import { readAt, token, write } from "../lib/path-rules"
import { runner } from "../lib/permission-runner"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { agentHost, host } from "../plugin/host"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node, ManagedPolicy.node])),
    trustedProject,
  ),
)

const directoryEntry = (directory: string): Entry =>
  new Directory({ type: "directory", path: AbsolutePath.make(directory), scope: "project" })

// The directory as config reports it while the folder that holds it is not trusted.
const untrustedEntry = (directory: string): Entry =>
  ConfigTrust.stamp(new Directory({ type: "directory", path: AbsolutePath.make(directory), scope: "project" }), {
    roots: [directory],
    directory,
  })

const decodeInfo = Schema.decodeUnknownSync(Info)

// The way an orbit.json is read: normalized first, then decoded.
const jsonDocument = (input: unknown) => {
  const result = ConfigNormalize.normalize(input)
  if (result.type !== "normalized") throw new Error("expected normalized config")
  return new Document({ type: "document", scope: "project", info: decodeInfo(result.encoded) })
}

// Mutation: with the per-entry decode removed (the whole tools map, permission object or permissions list dropped
// on one bad entry, or a deny list replaced by an untrusted document), every row below that is not a control fails.
const md = (front: string, body = "Body.") => `---\n${front}\n---\n${body}`

/**
 * Builds the agents that Orbit ships, then a Plan agent with the rules Plan mode puts on it, then the config. `entries`
 * is given the folder that `files` were written into. The result is the agent service.
 */
function load(files: Record<string, string>, entries?: (directory: string) => Entry[]) {
  return loadWithBaseline(files, entries).pipe(Effect.map((result) => result.agents))
}

function loadWithBaseline(
  files: Record<string, string>,
  entries: (directory: string) => Entry[] = (directory) => [directoryEntry(directory)],
) {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    yield* Effect.promise(() =>
      Promise.all(
        Object.entries(files).map(async ([name, content]) => {
          const file = path.join(tmp.path, name)
          await fsp.mkdir(path.dirname(file), { recursive: true })
          await fsp.writeFile(file, content)
        }),
      ),
    )
    const agents = yield* Agent.Service
    yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
    yield* agents.transform((editor) =>
      editor.update(PlanMode.agent, (item) => {
        item.mode = "primary"
        item.system = "Built-in plan prompt"
        item.permissions.push(Agent.modeRule({ action: "Edit", resource: "*", effect: "deny" as const }))
        item.permissions.push({ action: "Bash", resource: "*", effect: "ask" })
      }),
    )
    const before = structuredClone(yield* agents.list())
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer(entries(tmp.path))),
    )
    return { agents, before }
  })
}

const get = (agents: Agent.Interface, id: string) => agents.get(Agent.ID.make(id))

const loadOne = (front: string, entries?: (directory: string) => Entry[]) =>
  Effect.gen(function* () {
    const agents = yield* load({ "agents/a.md": md(front) }, entries)
    const agent = yield* get(agents, "a")
    if (!agent) throw new Error("expected the agent a")
    return agent
  })

describe("one bad entry in an agent costs only itself, so the denies beside it hold", () => {
  it.live("markdown file keeps the shell deny beside a typo", () =>
    Effect.gen(function* () {
      const agent = yield* loadOne("description: x\ntools:\n  shell: false\n  edit: ask")
      expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
    }),
  )
  it.live("a trusted agents/build.md replaces build and keeps the shell deny beside a typo", () =>
    Effect.gen(function* () {
      const agents = yield* load({ "agents/build.md": md("description: x\ntools:\n  shell: false\n  edit: ask") })
      const agent = yield* get(agents, "build")
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  it.live("orbit.json entry keeps the shell deny beside a typo", () =>
    Effect.gen(function* () {
      const document = jsonDocument({ agents: { a: { description: "x", tools: { shell: false, edit: "ask" } } } })
      const agents = yield* load({}, () => [document])
      const agent = yield* get(agents, "a")
      expect(agent).toBeDefined()
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  it.live("markdown permissions list keeps its deny beside one bad rule", () =>
    Effect.gen(function* () {
      const agent = yield* loadOne(
        [
          "description: x",
          "permissions:",
          "  - action: shell",
          "    resource: '*'",
          "    effect: deny",
          "  - action: edit",
          "    resource: '*'",
          "    effect: maybe",
        ].join("\n"),
      )
      expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
    }),
  )
  it.live("control: orbit.json permissions list keeps its deny beside one bad rule", () =>
    Effect.gen(function* () {
      const document = jsonDocument({
        agents: {
          a: {
            description: "x",
            permissions: [
              { action: "shell", resource: "*", effect: "deny" },
              { action: "edit", resource: "*", effect: "maybe" },
            ],
          },
        },
      })
      const agents = yield* load({}, () => [document])
      const agent = yield* get(agents, "a")
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  it.live("an untrusted project's empty disallowed_tools does not clear the person's own deny list", () =>
    Effect.gen(function* () {
      const user = new Document({
        ...jsonDocument({ agents: { build: { disallowed_tools: ["shell"] } } }),
        scope: "user",
      })
      const project = ConfigTrust.stamp(jsonDocument({ agents: { build: { disallowed_tools: [] } } }), {
        roots: ["/nowhere"],
        directory: "/nowhere",
      })
      const agents = yield* load({}, () => [user, project])
      const agent = yield* get(agents, "build")
      expect(agent?.tools?.deny).toEqual(["shell"])
    }),
  )
  it.live("a trusted project overlay may still replace the deny list", () =>
    Effect.gen(function* () {
      const user = new Document({
        ...jsonDocument({ agents: { build: { disallowed_tools: ["shell"] } } }),
        scope: "user",
      })
      const project = jsonDocument({ agents: { build: { disallowed_tools: ["webfetch"] } } })
      const agents = yield* load({}, () => [user, project])
      expect((yield* get(agents, "build"))?.tools?.deny).toEqual(["webfetch"])
    }),
  )
  it.live("an untrusted project adds to the person's deny list", () =>
    Effect.gen(function* () {
      const user = new Document({
        ...jsonDocument({ agents: { build: { disallowed_tools: ["shell"] } } }),
        scope: "user",
      })
      const project = ConfigTrust.stamp(jsonDocument({ agents: { build: { disallowed_tools: ["webfetch"] } } }), {
        roots: ["/nowhere"],
        directory: "/nowhere",
      })
      const agents = yield* load({}, () => [user, project])
      expect((yield* get(agents, "build"))?.tools?.deny).toEqual(["shell", "webfetch"])
    }),
  )
  it.live("markdown legacy permission object keeps its deny beside one bad value", () =>
    Effect.gen(function* () {
      const agent = yield* loadOne("description: x\ntemperature: 0.5\npermission:\n  bash: deny\n  edit: maybe")
      expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
    }),
  )
  it.live("control: markdown legacy permission object without a bad value keeps its deny", () =>
    Effect.gen(function* () {
      const agent = yield* loadOne("description: x\ntemperature: 0.5\npermission:\n  bash: deny\n  edit: ask")
      expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
    }),
  )
  it.live("control: a clean map keeps the shell deny", () =>
    Effect.gen(function* () {
      const agent = yield* loadOne("description: x\ntools:\n  shell: false\n  edit: true")
      expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
    }),
  )
})

// Mutation: with onlyActions keeping any record, or with the top-level agent and mode maps decoded without
// LegacyAgent.prepare, every row below that is not a control fails (the whole permission field or entry is dropped).
describe("a pattern object for an action-only key costs only itself, in every door", () => {
  const badKeys = ["question", "websearch", "doom_loop"]
  const bad = (key: string) => ({ bash: "deny", [key]: { "*": "allow" } })
  const yamlFor = (key: string) =>
    `description: x\ntemperature: 0.5\npermission:\n  bash: deny\n  ${key}:\n    "*": allow`

  badKeys.forEach((key) => {
    it.live(`markdown: ${key} pattern object keeps the shell deny`, () =>
      Effect.gen(function* () {
        const agent = yield* loadOne(yamlFor(key))
        expect(Permission.evaluate("shell", "*", agent.permissions).effect).toBe("deny")
      }),
    )
    it.live(`orbit.json agents with a tools map: ${key} pattern object keeps the shell deny`, () =>
      Effect.gen(function* () {
        const document = jsonDocument({
          agents: { a: { description: "x", tools: { edit: false }, permission: bad(key) } },
        })
        const agent = yield* get(yield* load({}, () => [document]), "a")
        expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
      }),
    )
    it.live(`orbit.json top-level agent map: ${key} pattern object keeps build's shell deny`, () =>
      Effect.gen(function* () {
        const document = jsonDocument({ agent: { build: { permission: bad(key) } } })
        const agent = yield* get(yield* load({}, () => [document]), "build")
        expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
      }),
    )
    it.live(`orbit.json top-level mode map: ${key} pattern object keeps the shell deny`, () =>
      Effect.gen(function* () {
        const document = jsonDocument({ mode: { build: { permission: bad(key) } } })
        const agent = yield* get(yield* load({}, () => [document]), "build")
        expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
      }),
    )
    test(`names the dropped ${key} in the note`, () => {
      const prepared = LegacyAgent.prepare({ permission: bad(key) })
      expect(prepared.notes.map((note) => note.key)).toEqual([`permission.${key}`])
      expect(prepared.entry.permission).toEqual({ bash: "deny" })
    })
  })

  it.live("orbit.json top-level agent map: a tools map keeps the deny for build", () =>
    Effect.gen(function* () {
      const document = jsonDocument({ agent: { build: { tools: { bash: false, edit: "ask" } } } })
      const agent = yield* get(yield* load({}, () => [document]), "build")
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  it.live("orbit.json top-level mode map: a tools map keeps the deny for plan", () =>
    Effect.gen(function* () {
      const document = jsonDocument({ mode: { plan: { tools: { bash: false, edit: "ask" } } } })
      const agent = yield* get(yield* load({}, () => [document]), "plan")
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  test("a pattern object for a rule key keeps its valid patterns", () => {
    const prepared = LegacyAgent.prepare({ permission: { bash: { "*": "deny", "rm *": "maybe" } } })
    expect(prepared.entry.permission).toEqual({ bash: { "*": "deny" } })
    expect(prepared.notes.map((note) => note.key)).toEqual(["permission.bash.rm *"])
  })
  test("control: a clean action for an action-only key stays", () => {
    const prepared = LegacyAgent.prepare({ permission: { websearch: "deny", bash: "deny" } })
    expect(prepared.entry.permission).toEqual({ websearch: "deny", bash: "deny" })
    expect(prepared.notes).toEqual([])
  })
})

// permissions-17 test 11 (§2.7, N15, FU-M4-290): an `agents.<id>` entry with a v1 `permission` key is legacy whether or
// not it has a `tools` map, as an agent Markdown file already is: its rules migrate, its denies hold, and a bad value
// beside them costs only itself. Mutation: require a `tools` map again (each row then loses the deny).
describe("permissions-17 test 11: a v1 permission key makes the entry legacy", () => {
  it.live("orbit.json entry with a permission key and no tools map keeps its shell deny", () =>
    Effect.gen(function* () {
      const document = jsonDocument({ agents: { a: { description: "x", permission: { bash: "deny" } } } })
      const agent = yield* get(yield* load({}, () => [document]), "a")
      expect(agent).toBeDefined()
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )
  it.live("orbit.json entry with a permission key and a bad sibling keeps its shell deny", () =>
    Effect.gen(function* () {
      const document = jsonDocument({
        agents: { a: { description: "x", permission: { bash: "deny", edit: "maybe" } } },
      })
      const agent = yield* get(yield* load({}, () => [document]), "a")
      expect(agent).toBeDefined()
      expect(Permission.evaluate("shell", "*", agent!.permissions).effect).toBe("deny")
    }),
  )

  // The same through the runner: the person's document gives the session's agent a v1 permission key with a bad value
  // beside the deny, and the shell call the model makes is refused. Control: a command the deny does not name runs.
  const runnerIt = testEffect(Layer.empty)
  runnerIt.live(
    "N15: the runner refuses the shell call an agent entry's v1 permission key denies",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: "bash", agents: { build: { permission: { bash: { "git push *": "deny" }, edit: "maybe" } } } },
        })
        expect(yield* decidedEach(s, [bash("push", "git push origin main"), bash("status", "git status")])).toEqual({
          push: "refused",
          status: "ran",
        })
      }),
    CORE_STALL_LIMIT,
  )

  // A tools map beside the v1 key: v1 let `permission` override `tools` key by key, so both maps' rules hold, the
  // permission key's after the map's. Mutation: let the permission key's rules replace the map's (the shell call runs).
  runnerIt.live(
    "N15: the runner refuses both the shell call a tools map denies and the edit the v1 permission key beside it denies",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: "bash", agents: { build: { tools: { bash: false }, permission: { edit: "deny" } } } },
        })
        const outcome = yield* decidedEach(s, [
          bash("shell", "git status"),
          write("edit", path.join(s.repo, "written.txt")),
        ])
        expect(Object.fromEntries(Object.entries(outcome).map(([id, found]) => [id, denied(found)]))).toEqual({
          shell: "denied",
          edit: "denied",
        })
      }),
    CORE_STALL_LIMIT,
  )

  // The permission key overrides the tools map key by key, as v1 did: its allow of `bash` beside `tools: { bash: false }`
  // lets the shell call run. Mutation: keep the map's rules for a key the permission key names and put them after its
  // rules (the map's deny then wins).
  runnerIt.live(
    "N15: the runner runs the shell call a v1 permission key allows over the tools map's deny of it",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: "bash", agents: { build: { tools: { bash: false }, permission: { bash: "allow" } } } },
        })
        expect(yield* decidedEach(s, [bash("shell", "git status")])).toEqual({ shell: "ran" })
      }),
    CORE_STALL_LIMIT,
  )

  // Coordinator decision (11 Dec): the permission key replaces the tools map's entry for every key it names, as v1's
  // `Object.assign` and the `agent.<id>` door do, so a map allow never lifts what the permission key leaves to ask. A
  // Read of `.env` keeps the built-in ask, a Read the pattern names is refused, and another Read runs, at both doors.
  // Mutation: append the permission key's rules after all of the map's (the map's `read *` allow follows the built-in
  // `.env` ask in the agent's list, so the `.env` Read runs at the `agents.<id>` door).
  for (const door of ["agents", "agent"] as const)
    runnerIt.live(
      `N15: a tools map allow beside a v1 permission pattern of the same key does not lift the .env ask (${door}.<id>)`,
      () =>
        Effect.gen(function* () {
          const s = yield* runner({
            user: {
              shell: "bash",
              [door]: { build: { tools: { read: true }, permission: { read: { "*secrets*": "deny" } } } },
            },
            files: {
              "repo/.env": token(".env"),
              "repo/secrets.txt": token("secrets.txt"),
              "repo/notes.txt": token("notes.txt"),
            },
          })
          expect(
            yield* decidedEach(s, [
              readAt("env", s.repo, ".env"),
              readAt("secrets", s.repo, "secrets.txt"),
              readAt("notes", s.repo, "notes.txt"),
            ]),
          ).toEqual({ env: "asked", secrets: "refused", notes: "ran" })
        }),
      CORE_STALL_LIMIT,
    )

  // The differential table (coordinator decision, 11 Dec): each `tools` value beside each kind of v1 permission value
  // for the same key decides every call at the `agents.<id>` door as the `agent.<id>` door decides it, and the map's
  // deny of a key the permission key does not name holds at both. Both entries are read from one document, since a
  // second load adds to the agents the first one made. Mutations: append the permission key's rules after all of the
  // map's (the false rows with a pattern then refuse `ls` and `notes.txt`, the true read row with a pattern lifts the
  // `.env` ask); drop the map's denies (the edit column then allows).
  const keys = {
    bash: {
      action: "shell",
      pattern: { "rm *": "deny", "git *": "ask" },
      resources: ["rm -rf build", "git status", "ls"],
    },
    read: { action: "read", pattern: { "*secrets*": "deny" }, resources: [".env", "secrets.txt", "notes.txt"] },
  }
  for (const [key, column] of Object.entries(keys))
    for (const enabled of [true, false])
      for (const [kind, value] of Object.entries({ allow: "allow", ask: "ask", deny: "deny", pattern: column.pattern }))
        it.live(
          `tools { ${key}: ${enabled} } beside permission { ${key}: ${kind} } decides as the agent.<id> door does`,
          () =>
            Effect.gen(function* () {
              const entry = { description: "x", tools: { [key]: enabled, edit: false }, permission: { [key]: value } }
              const agents = yield* load({}, () => [jsonDocument({ agents: { a: entry }, agent: { b: entry } })])
              const effects = (id: string) =>
                Effect.gen(function* () {
                  const agent = yield* get(agents, id)
                  expect(agent).toBeDefined()
                  return [
                    ...column.resources.map((resource) =>
                      Permission.evaluate(column.action, resource, agent!.permissions),
                    ),
                    Permission.evaluate("edit", "notes.txt", agent!.permissions),
                  ].map((rule) => rule.effect)
                })
              const migrated = yield* effects("a")
              expect(migrated).toEqual(yield* effects("b"))
              expect(migrated[3]).toBe("deny")
            }),
        )

  // A permission key written as one value names every action, so it replaces no key of the map but decides over all of
  // them because it comes last, as at the `agent.<id>` door. Mutation: put the permission key's rules before the map's
  // (the map's rules then decide over it, and five of the six rows differ from the `agent.<id>` door).
  for (const enabled of [true, false])
    for (const value of ["allow", "ask", "deny"] as const)
      it.live(`tools { bash: ${enabled} } beside permission: ${value} decides as the agent.<id> door does`, () =>
        Effect.gen(function* () {
          const entry = { description: "x", tools: { bash: enabled, edit: false }, permission: value }
          const agents = yield* load({}, () => [jsonDocument({ agents: { a: entry }, agent: { b: entry } })])
          const effects = (id: string) =>
            Effect.gen(function* () {
              const agent = yield* get(agents, id)
              expect(agent).toBeDefined()
              return [
                Permission.evaluate("shell", "ls", agent!.permissions),
                Permission.evaluate("edit", "notes.txt", agent!.permissions),
                Permission.evaluate("read", ".env", agent!.permissions),
              ].map((rule) => rule.effect)
            })
          const migrated = yield* effects("a")
          expect(migrated).toEqual(yield* effects("b"))
          expect(migrated[0]).toBe(value)
        }),
      )

  // The same through the runner: `permission: "deny"` beside `tools: { bash: true }` refuses the shell call. Mutation:
  // put the permission key's rules before the map's (the map's allow then wins and the call runs).
  runnerIt.live(
    "N15: the runner refuses the shell call a whole-value v1 permission deny decides over the tools map's allow",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          user: { shell: "bash", agents: { build: { tools: { bash: true }, permission: "deny" } } },
        })
        const outcome = yield* decidedEach(s, [bash("shell", "git status")])
        expect(denied(outcome.shell!)).toBe("denied")
      }),
    CORE_STALL_LIMIT,
  )
})

// permissions-17 test 10, its agent file row (§2.8, N13, class 8): an agent file's `permissions` in the object form,
// read from a folder that is not trusted, keeps its `deny` list; `allow` and `ask` are withheld. Control: the same file
// in a trusted folder keeps every list. Mutation: keep `ask` lists for untrusted folders.
describe("permissions-17 test 10: an untrusted agent file's lists keep only deny", () => {
  const lists = { allow: ["Bash(npm run *)"], ask: ["Bash(git push:*)"], deny: ["Bash(rm -rf *)"] }
  const written = new Set(["npm run *", "git push:*", "rm -rf *"])
  const effects = (entries?: (directory: string) => Entry[]) =>
    Effect.gen(function* () {
      const agents = yield* load(
        { "agents/a.md": md(`description: x\npermissions: ${JSON.stringify(lists)}`) },
        entries,
      )
      const agent = yield* get(agents, "a")
      return (agent?.permissions ?? [])
        .filter((rule) => written.has(rule.resource))
        .map((rule) => rule.effect)
        .toSorted()
    })
  it.live("an untrusted folder's agent file keeps only its deny list", () =>
    Effect.gen(function* () {
      expect(yield* effects((directory) => [untrustedEntry(directory)])).toEqual(["deny"])
    }),
  )
  it.live("control: a trusted folder's agent file keeps every list", () =>
    Effect.gen(function* () {
      expect(yield* effects()).toEqual(["allow", "ask", "deny"])
    }),
  )
})
