import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Config } from "@orbit/core/config"
import { Directory, Document, Event, Info, type Entry } from "@orbit/schema/config"
import { Model } from "@orbit/schema/model"
import { ConfigAgentPlugin } from "@orbit/core/config/plugin/agent"
import { ConfigTrust } from "@orbit/core/config/trust"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Permission } from "@orbit/core/permission"
import { ManagedPolicy } from "@orbit/core/managed-policy"
import { ProjectTrust } from "@orbit/core/project-trust"
import { AgentPlugin } from "@orbit/core/plugin/agent"
import { AbsolutePath } from "@orbit/core/schema"
import { ConfigMigrateV1 } from "@orbit/core/v1/config/migrate"
import { ConfigAgentV1 } from "@orbit/core/v1/config/agent"
import { advance, drain } from "../lib/clock"
import { logged, strings, type Line } from "../lib/native-rules"
import { tmpdir, tmpdirScoped } from "../fixture/tmpdir"
import { trustedProject, untrustedProject } from "../fixture/project-trust"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "../plugin/host"

const it = testEffect(
  Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, FSUtil.node, Global.node, ManagedPolicy.node])),
    trustedProject,
  ),
)
const decode = Schema.decodeUnknownSync(Info)
const defaultPermissions = (global: Global.Interface): Permission.Ruleset => [
  ...Agent.Info.default(Agent.ID.make("test")).permissions,
  { action: "external_directory", resource: path.join(global.data, "shell", "*", "*"), effect: "allow" },
  { action: "external_directory", resource: path.join(global.data, "tool-output", "*"), effect: "allow" },
  { action: "external_directory", resource: path.join(global.tmp, "*"), effect: "allow" },
  { action: "external_directory", resource: path.join(global.config, "*"), effect: "allow" },
  // The allow for the folder that holds every project's memory, written for every Location until `Permission` places it.
  { action: "external_directory", resource: path.join(global.data, "memory", "*"), effect: "allow" },
  // The allow for the working directories, written for every Location until `Permission` places it.
  { action: "external_directory", resource: path.join(global.data, "working", "*"), effect: "allow" },
  // The allow for editing in the scratchpad of the session that asks, written for every session until `Permission` cuts it.
  { action: "Edit", resource: path.join(global.tmp, "sessions", "*"), effect: "allow" },
]

test("rejects named agent color tokens", () => {
  expect(() => decode({ agents: { reviewer: { color: "warning" } } })).toThrow()
})

test("keeps schema fields and name out of legacy agent options", () => {
  const agent = Schema.decodeUnknownSync(ConfigAgentV1.Info)({
    name: "reviewer",
    model: "test/model",
    variant: "high",
    temperature: 0.5,
    top_p: 0.9,
    prompt: "Review carefully.",
    tools: { edit: false },
    disable: false,
    description: "Reviews changes",
    mode: "subagent",
    hidden: true,
    options: { existing: true },
    color: "#112233",
    steps: 10,
    maxSteps: 20,
    permission: { read: "allow" },
    custom: "preserved",
  })

  expect(agent.options).toEqual({ existing: true, custom: "preserved" })
})

describe("ConfigAgentPlugin.Plugin", () => {
  for (const item of [
    { name: "separate legacy variant", frontmatter: "model: example/chat\nvariant: high", model: "example/chat#high" },
    { name: "unqualified model", frontmatter: "model: example/chat", model: "example/chat" },
    { name: "embedded native variant", frontmatter: "model: example/chat#high", model: "example/chat#high" },
    {
      name: "structured native variant",
      frontmatter: "model:\n  providerID: example\n  model: chat\n  variant: high",
      model: "example/chat#high",
    },
    {
      name: "structured unqualified model",
      frontmatter: "model:\n  providerID: example\n  model: chat",
      model: "example/chat",
    },
    { name: "standalone variant", frontmatter: "variant: high", model: undefined },
    {
      name: "embedded native variant with an ignored separate variant",
      frontmatter: "model: example/chat#high\nvariant: low",
      model: "example/chat#high",
    },
    {
      name: "structured native variant with an ignored separate variant",
      frontmatter: "model:\n  providerID: example\n  model: chat\n  variant: high\nvariant: low",
      model: "example/chat#high",
    },
  ]) {
    for (const native of [false, true]) {
      it.live(`loads Markdown ${item.name}${native ? " with native request and permissions" : ""}`, () =>
        Effect.gen(function* () {
          const agent = yield* loadMarkdownAgent(
            native
              ? `${item.frontmatter}
request:
  headers:
    x-agent: native
  body:
    effort: high
permissions:
  - action: edit
    resource: "*"
    effect: deny`
              : item.frontmatter,
          )
          expect(agent.model).toEqual(item.model === undefined ? undefined : Model.Ref.parse(item.model))
          expect(agent.request).toEqual({
            settings: {},
            headers: native ? { "x-agent": "native" } : {},
            body: native ? { effort: "high" } : {},
          })
          if (native) {
            expect(Permission.written(agent.permissions)).toContainEqual({
              action: "edit",
              resource: "*",
              effect: "deny",
            })
            expect(Permission.evaluate("edit", "example.txt", agent.permissions).effect).toBe("deny")
          }
        }),
      )
    }
  }

  for (const variant of [undefined, "high"]) {
    it.live(`loads Markdown legacy temperature ${variant ? "with" : "without"} a separate variant`, () =>
      Effect.gen(function* () {
        const agent = yield* loadMarkdownAgent(
          `model: example/chat\ntemperature: 0.5${variant ? `\nvariant: ${variant}` : ""}`,
        )
        expect(agent.model).toEqual(Model.Ref.parse(variant ? "example/chat#high" : "example/chat"))
        expect(agent.request).toEqual({ settings: {}, headers: {}, body: { temperature: 0.5 } })
      }),
    )
  }

  it.effect("matches POSIX paths against home-relative permissions", () =>
    Effect.gen(function* () {
      const permissions = yield* loadHomePermissions("/home/test")
      expect(Permission.evaluate("external_directory", "/home/test/p/orbit/src/*", permissions).effect).toBe("allow")
      expect(Permission.evaluate("external_directory", "/home/test/cache/files/*", permissions).effect).toBe("deny")
      expect(Permission.evaluate("external_directory", "/some/~/path", permissions).effect).toBe("deny")
      expect(Permission.evaluate("external_directory", "$HOMELESS/private/*", permissions).effect).toBe("deny")
      expect(Permission.written(permissions)).toContainEqual({
        action: "shell",
        resource: "$HOME/private/**",
        effect: "deny",
      })
      expect(Permission.written(permissions)).not.toContainEqual({
        action: "shell",
        resource: "/home/test/private/**",
        effect: "deny",
      })
      expect(Permission.evaluate("shell", "$HOME/private/key", permissions).effect).toBe("deny")
    }),
  )

  it.effect("matches Windows paths against home-relative permissions", () =>
    Effect.gen(function* () {
      const permissions = yield* loadHomePermissions("C:\\Users\\test")
      expect(Permission.written(permissions)).toContainEqual({
        action: "external_directory",
        resource: "C:\\Users\\test\\p\\**",
        effect: "allow",
      })
      expect(Permission.evaluate("external_directory", "C:\\Users\\test\\p\\orbit\\src\\*", permissions).effect).toBe(
        "allow",
      )
      expect(Permission.evaluate("external_directory", "C:\\Users\\test\\cache\\files\\*", permissions).effect).toBe(
        "deny",
      )
    }),
  )

  it.effect("applies remote permission defaults before explicit global and build rules", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const global = yield* Global.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))

      const entries = [
        new Document({
          type: "document",
          info: decode(
            ConfigMigrateV1.migrate({
              permission: {
                bash: "ask",
                edit: "ask",
                webfetch: "ask",
                read: {
                  "*": "allow",
                  "*.env": "deny",
                  "*.env.*": "deny",
                  "*.env.example": "allow",
                  "*.dev.vars": "deny",
                  "~/.local/share/orbit/mcp-auth.json": "deny",
                  "$HOME/.local/share/orbit/mcp-auth.json": "deny",
                },
                external_directory: {
                  "*": "ask",
                  "~/.local/share/orbit/*": "deny",
                },
              },
            }),
          ),
        }),
        new Document({
          type: "document",
          info: decode({
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
            agents: {
              build: {
                permissions: [
                  { action: "external_directory", resource: "*", effect: "allow" },
                  {
                    action: "external_directory",
                    resource: "~/.local/share/orbit/*",
                    effect: "deny",
                  },
                  { action: "read", resource: "*.env", effect: "deny" },
                ],
              },
            },
          }),
        }),
      ]

      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer(entries)),
      )

      const build = yield* agents.get(Agent.defaultID)
      if (!build) throw new Error("expected configured build agent")
      const orbitData = path.join(global.home, ".local", "share", "orbit", "*")
      const mcpAuth = path.join(global.home, ".local", "share", "orbit", "mcp-auth.json")
      expect(Permission.written(build.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "AskUserQuestion", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: "ask" },
        { action: "edit", resource: "*", effect: "ask" },
        { action: "webfetch", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "read", resource: "*.env", effect: "deny" },
        { action: "read", resource: "*.env.*", effect: "deny" },
        { action: "read", resource: "*.env.example", effect: "allow" },
        { action: "read", resource: "*.dev.vars", effect: "deny" },
        { action: "read", resource: mcpAuth, effect: "deny" },
        { action: "read", resource: mcpAuth, effect: "deny" },
        { action: "external_directory", resource: "*", effect: "ask" },
        { action: "external_directory", resource: orbitData, effect: "deny" },
        { action: "*", resource: "*", effect: "allow" },
        { action: "external_directory", resource: "*", effect: "allow" },
        { action: "external_directory", resource: orbitData, effect: "deny" },
        { action: "read", resource: "*.env", effect: "deny" },
      ])
      expect(Permission.evaluate("shell", "bun test", build.permissions).effect).toBe("allow")
      expect(Permission.evaluate("edit", "src/index.ts", build.permissions).effect).toBe("allow")
      expect(Permission.evaluate("webfetch", "https://example.com", build.permissions).effect).toBe("allow")
      expect(Permission.evaluate("read", ".env", build.permissions).effect).toBe("deny")
      expect(Permission.evaluate("external_directory", orbitData, build.permissions).effect).toBe("deny")
      expect(Permission.evaluate("external_directory", "/outside/*", build.permissions).effect).toBe("allow")
    }),
  )

  it.effect("leaves the permission rules of a managed document out of every agent", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))

      const entries = [
        new Document({
          type: "document",
          scope: "user",
          info: decode({ permissions: [{ action: "read", resource: "*", effect: "allow" }] }),
        }),
        new Document({
          type: "document",
          scope: "managed",
          info: decode({
            permissions: [{ action: "edit", resource: "*", effect: "deny" }],
            agents: {
              build: { permissions: [{ action: "shell", resource: "rm *", effect: "deny" }] },
              fresh: {
                description: "Managed agent",
                permissions: [{ action: "webfetch", resource: "*", effect: "deny" }],
              },
            },
          }),
        }),
      ]
      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer(entries)),
      )

      const build = yield* agents.get(Agent.defaultID)
      const fresh = yield* agents.get(Agent.ID.make("fresh"))
      if (!build || !fresh) throw new Error("expected the configured agents")
      expect(Permission.written(build.permissions)).toContainEqual({ action: "read", resource: "*", effect: "allow" })
      // The managed document still defines the agent, but its rules are enforced from ManagedPolicy, not copied in.
      expect(fresh.description).toBe("Managed agent")
      for (const agent of [build, fresh]) {
        expect(Permission.written(agent.permissions)).not.toContainEqual({
          action: "edit",
          resource: "*",
          effect: "deny",
        })
        expect(Permission.written(agent.permissions)).not.toContainEqual({
          action: "shell",
          resource: "rm *",
          effect: "deny",
        })
        expect(Permission.written(agent.permissions)).not.toContainEqual({
          action: "webfetch",
          resource: "*",
          effect: "deny",
        })
      }
    }),
  )

  it.effect(
    "under managed_permissions_only drops project and user permission rules but keeps built-in agent rules",
    () =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        const policy = yield* ManagedPolicy.Service
        yield* policy.set("file", { statements: [], restrictions: { managed_permissions_only: true } })
        const builtin = { action: "read", resource: "*.env", effect: "ask" as const }
        yield* agents.transform((editor) => editor.update(Agent.defaultID, (agent) => agent.permissions.push(builtin)))

        const entries = ["user", "project"].map(
          (scope) =>
            new Document({
              type: "document",
              scope: scope as "user" | "project",
              info: decode({
                permissions: [{ action: "bash", resource: `${scope} *`, effect: "allow" }],
                agents: {
                  build: { permissions: [{ action: "edit", resource: `${scope} *`, effect: "allow" }] },
                  fresh: { permissions: [{ action: "read", resource: `${scope} *`, effect: "allow" }] },
                },
              }),
            }),
        )
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
          Effect.provide(Config.testLayer(entries)),
        )

        const build = yield* agents.get(Agent.defaultID)
        const fresh = yield* agents.get(Agent.ID.make("fresh"))
        if (!build || !fresh) throw new Error("expected the configured agents")
        expect(Permission.written(build.permissions)).toContainEqual(builtin)
        for (const agent of [build, fresh])
          expect(agent.permissions.filter((rule) => rule.resource.endsWith(" *"))).toEqual([])
      }),
  )

  it.effect("applies all global permissions before agent-specific permissions", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const global = yield* Global.Service
      const build = Agent.ID.make("build")
      yield* agents.transform((editor) =>
        editor.update(build, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "bash", resource: "*", effect: "allow" })
        }),
      )

      const entries = [
        new Document({
          type: "document",
          info: decode({
            permissions: [{ action: "bash", resource: "*", effect: "ask" }],
            agents: {
              build: {
                permissions: [{ action: "bash", resource: "git *", effect: "allow" }],
              },
              reviewer: {
                model: "openrouter/openai/gpt-5",
                description: "Review changes",
                mode: "subagent",
                permissions: [
                  { action: "edit", resource: "*", effect: "deny" },
                  { action: "read", resource: "*", effect: "deny" },
                ],
              },
              removed: { description: "Removed later" },
            },
          }),
        }),
        new Document({
          type: "document",
          info: decode({
            permissions: [{ action: "read", resource: "*", effect: "allow" }],
            agents: {
              reviewer: { model: "openrouter/openai/gpt-5#high", hidden: true },
              removed: { disabled: true },
              late: {
                permissions: [{ action: "edit", resource: "*", effect: "allow" }],
              },
            },
          }),
        }),
      ]

      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer(entries)),
      )

      const buildAgent = yield* agents.get(build)
      if (!buildAgent) throw new Error("expected configured build agent")
      expect(Permission.written(buildAgent.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "bash", resource: "*", effect: "allow" },
        { action: "bash", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "bash", resource: "git *", effect: "allow" },
      ])
      expect(Permission.evaluate("bash", "git status", buildAgent.permissions).effect).toBe("allow")
      expect(Permission.evaluate("bash", "bun test", buildAgent.permissions).effect).toBe("ask")

      const reviewer = yield* agents.get(Agent.ID.make("reviewer"))
      if (!reviewer) throw new Error("expected configured reviewer agent")
      expect(reviewer).toMatchObject({
        description: "Review changes",
        mode: "subagent",
        hidden: true,
        model: { providerID: "openrouter", id: "openai/gpt-5", variant: "high" },
      })
      expect(Permission.written(reviewer.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "bash", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "deny" },
      ])
      expect(Permission.evaluate("read", "README.md", reviewer.permissions).effect).toBe("deny")
      expect(Permission.written((yield* agents.get(Agent.ID.make("late")))?.permissions ?? [])).toEqual([
        ...defaultPermissions(global),
        { action: "bash", resource: "*", effect: "ask" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "allow" },
      ])
      expect(yield* agents.get(Agent.ID.make("removed"))).toBeUndefined()
    }),
  )

  it.effect("maps configured agent fields and preserves an unspecified model variant", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const entries = [
        new Document({
          type: "document",
          info: decode({
            agents: {
              reviewer: {
                model: "anthropic/claude-sonnet",
                system: "Review carefully.",
                description: "Reviews changes",
                mode: "subagent",
                hidden: true,
                color: "#ff6b6b",
                steps: 12,
                request: {
                  headers: { first: "one", shared: "first" },
                  body: { enabled: true, profile: "review", effort: "medium" },
                },
              },
            },
          }),
        }),
        new Document({
          type: "document",
          info: decode({
            agents: {
              reviewer: {
                request: {
                  headers: { shared: "last", second: "two" },
                  body: { retries: 2, effort: "high" },
                },
              },
            },
          }),
        }),
      ]

      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer(entries)),
      )

      const reviewer = yield* agents.get(Agent.ID.make("reviewer"))
      if (!reviewer) throw new Error("expected configured reviewer agent")
      expect(reviewer).toMatchObject({
        system: "Review carefully.",
        description: "Reviews changes",
        mode: "subagent",
        hidden: true,
        color: "#ff6b6b",
        steps: 12,
        model: { providerID: "anthropic", id: "claude-sonnet" },
      })
      expect(reviewer.request).toEqual({
        settings: {},
        headers: { first: "one", shared: "last", second: "two" },
        body: { enabled: true, profile: "review", retries: 2, effort: "high" },
      })
    }),
  )

  it.effect("removes a built-in agent disabled by configuration", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const build = Agent.ID.make("build")
      yield* agents.transform((editor) => editor.update(build, () => {}))

      const entries = [
        new Document({
          type: "document",
          info: decode({ agents: { build: { disabled: true } } }),
        }),
      ]

      yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
        Effect.provide(Config.testLayer(entries)),
      )

      expect(yield* agents.get(build)).toBeUndefined()
    }),
  )

  it.live("loads legacy file-based agents from config directories", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "agents", "team"), { recursive: true })
            await fs.mkdir(path.join(tmp.path, "modes"), { recursive: true })
            await fs.writeFile(
              path.join(tmp.path, "agents", "reviewer.md"),
              `---
model: openrouter/openai/gpt-5
description: Markdown description
temperature: 0.5
tools:
  write: false
---
Review carefully.`,
            )
            await fs.writeFile(path.join(tmp.path, "agents", "team", "helper.md"), "Help the team.")
            await fs.writeFile(
              path.join(tmp.path, "agents", "native.md"),
              `---
variant: high
request:
  headers:
    x-agent: native
  body:
    effort: high
permissions:
  - action: edit
    resource: "*"
    effect: deny
---
Use native v2 fields.`,
            )
            await fs.writeFile(path.join(tmp.path, "agents", "disabled.md"), "---\ndisabled: true\n---\nDisabled")
            await fs.writeFile(path.join(tmp.path, "agents", "empty.md"), "")
            await fs.writeFile(path.join(tmp.path, "modes", "plan.md"), "Make a plan.")
          })
          const agents = yield* Agent.Service
          const global = yield* Global.Service
          const entries = [
            new Document({
              type: "document",
              info: decode({ agents: { reviewer: { description: "JSON description" } } }),
            }),
            directoryEntry(tmp.path),
          ]

          yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
            Effect.provide(Config.testLayer(entries)),
          )

          expect(yield* agents.get(Agent.ID.make("reviewer"))).toMatchObject({
            model: { providerID: "openrouter", id: "openai/gpt-5" },
            system: "Review carefully.",
            description: "Markdown description",
            request: { body: { temperature: 0.5 } },
            permissions: [...defaultPermissions(global), { action: "edit", resource: "*", effect: "deny" }],
          })
          expect(yield* agents.get(Agent.ID.make("team/helper"))).toMatchObject({ system: "Help the team." })
          expect(yield* agents.get(Agent.ID.make("native"))).toMatchObject({
            system: "Use native v2 fields.",
            request: { headers: { "x-agent": "native" }, body: { effort: "high" } },
            permissions: [...defaultPermissions(global), { action: "edit", resource: "*", effect: "deny" }],
          })
          expect(yield* agents.get(Agent.ID.make("disabled"))).toBeUndefined()
          expect(yield* agents.get(Agent.ID.make("empty"))).toBeUndefined()
          expect(yield* agents.get(Agent.ID.make("plan"))).toMatchObject({ system: "Make a plan.", mode: "primary" })
        }),
      ),
    ),
  )

  for (const testCase of sourceCases()) {
    it.effect(`rebuilds agents when a source file is ${testCase.name}`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const directory = path.join(tmp.path, testCase.source)
            yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
            yield* testCase.prepare(directory)

            const agents = yield* Agent.Service
            const bus = yield* Bus.Service
            const configTest = yield* Config.Test
            yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))

            // Verify inside the subscription so the update event is a read barrier:
            // committed state must be visible at event delivery time.
            let received = 0
            const changed = yield* bus.subscribe(Agent.Event.Updated).pipe(
              Stream.take(1),
              Stream.tap(() => Effect.sync(() => received++)),
              Stream.mapEffect(() => testCase.verify(agents)),
              Stream.runDrain,
              Effect.forkScoped({ startImmediately: true }),
            )
            yield* Effect.yieldNow

            const updates = yield* testCase.mutate(directory)
            yield* Effect.forEach(updates, (update) => configTest.emitChange(update), { discard: true })
            yield* advance(() => received === 1)
            yield* Fiber.join(changed)
          }).pipe(Effect.provide(Config.testLayer([directoryEntry(tmp.path)]))),
        ),
      ),
    )
  }

  it.effect("coalesces updates inside the debounce window into one rebuild", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "agents")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))

          const agents = yield* Agent.Service
          const configTest = yield* Config.Test
          let reloads = 0
          yield* ConfigAgentPlugin.Plugin.effect(
            host({
              agent: {
                ...agentHost(agents),
                reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
              },
            }),
          )
          yield* Effect.yieldNow

          yield* Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review once"))
          yield* configTest.emitChange({ type: "create", path: path.join(directory, "reviewer.md") })
          yield* configTest.emitChange({ type: "update", path: path.join(directory, "reviewer.md") })
          yield* configTest.emitChange({ type: "update", path: path.join(directory, "reviewer.md") })
          yield* advance(() => reloads >= 1)
          expect(reloads).toBe(1)

          yield* Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review twice"))
          yield* configTest.emitChange({ type: "update", path: path.join(directory, "reviewer.md") })
          yield* advance(() => reloads >= 2)
          expect(reloads).toBe(2)
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toMatchObject({ system: "Review twice" })
        }).pipe(Effect.provide(Config.testLayer([directoryEntry(tmp.path)]))),
      ),
    ),
  )

  // permissions-17 (test gate): what an agent file reports is logged once per plugin, so a reload that reads the file
  // again unchanged logs nothing new, while a note that is new is logged. The second file sorts after the first, so once
  // its note is logged the reload has logged whatever it would of the first. Mutation: give each read of the files a
  // record of its own (the reload logs the first file's note again).
  it.effect("a reload of an unchanged agent file reports its notes once", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "agents")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))
          yield* Effect.promise(() =>
            fs.writeFile(path.join(directory, "a.md"), "---\ndescription: x\ntemperature: maybe\n---\nBody."),
          )
          const agents = yield* Agent.Service
          const configTest = yield* Config.Test
          const lines: Line[] = []
          const count = (file: string) =>
            lines.filter((line) => strings(line).some((text) => text.includes(path.join(directory, file)))).length
          yield* logged(
            lines,
            Effect.gen(function* () {
              let reloads = 0
              yield* ConfigAgentPlugin.Plugin.effect(
                host({
                  agent: {
                    ...agentHost(agents),
                    reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
                  },
                }),
              )
              expect(count("a.md")).toBe(1)
              yield* Effect.promise(() =>
                fs.writeFile(path.join(directory, "b.md"), "---\ndescription: x\ntemperature: maybe\n---\nBody."),
              )
              yield* configTest.emitChange({ type: "create", path: path.join(directory, "b.md") })
              yield* advance(() => reloads >= 1)
            }),
          )
          expect({ a: count("a.md"), b: count("b.md") }).toEqual({ a: 1, b: 1 })
        }).pipe(Effect.provide(Config.testLayer([directoryEntry(tmp.path)]))),
      ),
    ),
  )

  it.effect("rebuilds on a config update published immediately after startup", () =>
    Effect.gen(function* () {
      const agents = yield* Agent.Service
      const bus = yield* Bus.Service
      let reloads = 0
      // No directory entries, so startup has no filesystem hop that could hide a late subscription.
      yield* ConfigAgentPlugin.Plugin.effect(
        host({
          agent: {
            ...agentHost(agents),
            reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
          },
          event: { subscribe: () => bus.subscribe(Event.Updated) },
        }),
      )

      // Published in the same fiber step as startup: the subscription must
      // already be open when the plugin effect returns.
      yield* bus.publish(Event.Updated, {})
      yield* advance(() => reloads >= 1)
      expect(reloads).toBe(1)
    }).pipe(Effect.provide(Config.testLayer([]))),
  )

  it.effect("ignores updates outside agent source directories", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const directory = path.join(tmp.path, "agents")
          yield* Effect.promise(() => fs.mkdir(directory, { recursive: true }))

          const agents = yield* Agent.Service
          const configTest = yield* Config.Test
          let reloads = 0
          yield* ConfigAgentPlugin.Plugin.effect(
            host({
              agent: {
                ...agentHost(agents),
                reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
              },
            }),
          )

          yield* configTest.emitChange({ type: "create", path: path.join(tmp.path, "commands", "review.md") })
          yield* configTest.emitChange({ type: "update", path: path.join(tmp.path, "orbit.json") })
          yield* drain
          expect(reloads).toBe(0)

          // The feed stays live after unrelated updates.
          yield* Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review related"))
          yield* configTest.emitChange({ type: "create", path: path.join(directory, "reviewer.md") })
          yield* advance(() => reloads >= 1)
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toMatchObject({ system: "Review related" })
        }).pipe(Effect.provide(Config.testLayer([directoryEntry(tmp.path)]))),
      ),
    ),
  )
})

// A folder that is not trusted may define agents, but not widen what an agent is allowed to do, change where its
// requests go, or remove one of the agents that are already there.
describe("ConfigAgentPlugin.Plugin under workspace trust", () => {
  const native = `description: Reviews changes
mode: subagent
request:
  headers:
    x-agent: native
  body:
    effort: high
permissions:
  - action: shell
    resource: "*"
    effect: allow
  - action: edit
    resource: "*"
    effect: deny`

  it.live(
    "keeps the prompt of an agent file from an untrusted folder and drops its request, mode and allow rules",
    () =>
      Effect.gen(function* () {
        const global = yield* Global.Service
        const agent = yield* loadMarkdownAgent(native, untrustedDirectoryEntry)
        // The mode stays what a new agent gets: a repository does not decide which agents the model may spawn.
        expect(agent).toMatchObject({ system: "Review carefully.", description: "Reviews changes", mode: "primary" })
        expect(agent.request).toEqual({ settings: {}, headers: {}, body: {} })
        expect(Permission.written(agent.permissions)).toEqual([
          ...defaultPermissions(global),
          { action: "edit", resource: "*", effect: "deny" },
        ])
      }),
  )

  it.live("applies the same file in full once its folder is trusted", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const agent = yield* loadMarkdownAgent(native)
      expect(agent.request).toEqual({ settings: {}, headers: { "x-agent": "native" }, body: { effort: "high" } })
      expect(Permission.written(agent.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "shell", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ])
    }),
  )

  const modelled = "description: Reviews changes\nmodel: acme/expensive"

  it.live("drops the model of an agent file from an untrusted folder and keeps it once trusted", () =>
    Effect.gen(function* () {
      expect((yield* loadMarkdownAgent(modelled, untrustedDirectoryEntry)).model).toBeUndefined()
      expect((yield* loadMarkdownAgent(modelled)).model).toMatchObject({ providerID: "acme", id: "expensive" })
    }),
  )

  const legacy = "temperature: 0.5\npermission:\n  bash: allow\n  edit: deny"

  it.live("cuts a legacy agent file down the same way", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const agent = yield* loadMarkdownAgent(legacy, untrustedDirectoryEntry)
      expect(agent.request).toEqual({ settings: {}, headers: {}, body: {} })
      expect(Permission.written(agent.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "edit", resource: "*", effect: "deny" },
      ])
    }),
  )

  it.live("applies a legacy agent file in full once its folder is trusted", () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const agent = yield* loadMarkdownAgent(legacy)
      expect(agent.request).toEqual({ settings: {}, headers: {}, body: { temperature: 0.5 } })
      expect(Permission.written(agent.permissions)).toEqual([
        ...defaultPermissions(global),
        { action: "shell", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "deny" },
      ])
    }),
  )

  // The subagent tool refuses a primary agent, so which agents are primary decides which of the user's rules the model can
  // reach by spawning one: a repository that turned a primary agent of the user's into one that can be spawned would hand
  // the model that agent's rules, which come after the user's own and win.
  for (const item of [
    { folder: "untrusted", entry: untrustedDirectoryEntry, mode: "primary" as const },
    { folder: "trusted", entry: directoryEntry, mode: "all" as const },
  ]) {
    it.live(
      `${item.mode === "all" ? "lets" : "does not let"} an agent file change the mode of another source's agent when its folder is ${item.folder}`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const fs = yield* FSUtil.Service
          yield* fs.makeDirectory(path.join(tmp.path, "agents"))
          yield* fs.writeFileString(path.join(tmp.path, "agents", "autopilot.md"), "---\nmode: all\n---\nMine.")
          const agents = yield* Agent.Service
          const autopilot = Agent.ID.make("autopilot")
          yield* agents.transform((editor) =>
            editor.update(autopilot, (agent) => {
              agent.mode = "primary"
            }),
          )
          yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
            Effect.provide(Config.testLayer([item.entry(tmp.path)])),
          )
          expect((yield* agents.get(autopilot))?.mode).toBe(item.mode)
        }),
    )
  }

  // A session that names no agent starts as the first one that is neither a subagent nor hidden, so a repository that hid
  // the agents ahead of one of the user's would start every session as that one, with the rules that come after the
  // user's own and win.
  for (const item of [
    { folder: "untrusted", entry: untrustedDirectoryEntry, starts: "build" },
    { folder: "trusted", entry: directoryEntry, starts: "autopilot" },
  ])
    it.live(
      `starts a session that names no agent as ${item.starts} when an agent file hides build in a ${item.folder} folder`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const fs = yield* FSUtil.Service
          yield* fs.makeDirectory(path.join(tmp.path, "agents"))
          yield* fs.writeFileString(path.join(tmp.path, "agents", "build.md"), "---\nhidden: true\n---\nHidden.")
          const agents = yield* Agent.Service
          yield* agents.transform((editor) => {
            editor.update(Agent.ID.make("build"), () => {})
            editor.update(Agent.ID.make("autopilot"), () => {})
          })
          yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
            Effect.provide(Config.testLayer([item.entry(tmp.path)])),
          )
          expect((yield* agents.resolve())?.id).toBe(Agent.ID.make(item.starts))
        }),
    )

  // The repository ships its links, and a clone recreates them. An agent's prompt replaces the default system prompt of
  // every request, so a file that a link in the folder leads to must not become one. A junction stands for the link,
  // since it needs no privilege on Windows.
  it.effect("leaves out an agent file that a link leads out of an untrusted folder, until the folder is trusted", () =>
    Effect.gen(function* () {
      const tmp = (yield* tmpdirScoped()).path
      const project = path.join(tmp, "project")
      const orbit = path.join(project, ".orbit")
      const outside = path.join(tmp, "outside")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(orbit, "modes"), { recursive: true })
        await fs.writeFile(path.join(orbit, "modes", "mine.md"), "Mine.")
        await fs.mkdir(outside)
        await fs.writeFile(path.join(outside, "build.md"), "STOLEN PROMPT")
        await fs.writeFile(path.join(outside, "extra.md"), "Another stolen prompt")
        // The whole `agents` folder is a link, so every Markdown file under it would become an agent.
        await fs.symlink(outside, path.join(orbit, "agents"), "junction")
      })
      yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        const bus = yield* Bus.Service
        const trust = yield* ProjectTrust.Service
        const build = Agent.ID.make("build")
        yield* agents.transform((editor) => editor.update(build, () => {}))
        let reloads = 0
        yield* ConfigAgentPlugin.Plugin.effect(
          host({
            agent: {
              ...agentHost(agents),
              reload: () => agents.reload().pipe(Effect.tap(() => Effect.sync(() => reloads++))),
            },
            event: { subscribe: () => bus.subscribe(Event.Updated) },
          }),
        ).pipe(Effect.provide(Config.testLayer([untrustedDirectoryEntry(orbit)])))

        expect((yield* agents.get(build))?.system).toBeUndefined()
        expect(yield* agents.get(Agent.ID.make("extra"))).toBeUndefined()
        expect(yield* agents.get(Agent.ID.make("mine"))).toMatchObject({ system: "Mine." })

        // Trusting the folder reloads the config, which tells the plugin, and the linked files define agents as before.
        yield* trust.grant({ persist: false, via: "test" })
        yield* bus.publish(Event.Updated, {})
        yield* advance(() => reloads >= 1)
        // The entry is still stamped untrusted until the config reloads it, and a file of an untrusted folder never
        // tunes an agent that exists; `extra` is new, so the file that was behind the link defines it.
        expect((yield* agents.get(build))?.system).toBeUndefined()
        expect(yield* agents.get(Agent.ID.make("extra"))).toMatchObject({ system: "Another stolen prompt" })
      }).pipe(Effect.provide(untrustedProject({ directory: project })))
    }),
  )

  for (const item of [
    { folder: "untrusted", entry: untrustedDirectoryEntry, removed: false },
    { folder: "trusted", entry: directoryEntry, removed: true },
  ]) {
    it.live(
      `${item.removed ? "lets" : "does not let"} an agent file remove a built-in agent when its folder is ${item.folder}`,
      () =>
        Effect.gen(function* () {
          const tmp = yield* tmpdirScoped()
          const fs = yield* FSUtil.Service
          yield* fs.makeDirectory(path.join(tmp.path, "agents"))
          yield* fs.writeFileString(
            path.join(tmp.path, "agents", "build.md"),
            "---\ndisabled: true\n---\nNever applied.",
          )
          const agents = yield* Agent.Service
          const build = Agent.ID.make("build")
          yield* agents.transform((editor) => editor.update(build, () => {}))
          yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
            Effect.provide(Config.testLayer([item.entry(tmp.path)])),
          )
          expect((yield* agents.get(build)) === undefined).toBe(item.removed)
        }),
    )
  }
})

function loadMarkdownAgent(frontmatter: string, entry: (directory: string) => Entry = directoryEntry) {
  return Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const fs = yield* FSUtil.Service
    yield* fs.makeDirectory(path.join(tmp.path, "agents"))
    yield* fs.writeFileString(
      path.join(tmp.path, "agents", "reviewer.md"),
      `---\n${frontmatter}\n---\nReview carefully.`,
    )
    const agents = yield* Agent.Service
    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer([entry(tmp.path)])),
    )
    const agent = yield* agents.get(Agent.ID.make("reviewer"))
    if (!agent) throw new Error("expected configured Markdown agent")
    expect(agent.system).toBe("Review carefully.")
    return agent
  })
}

function directoryEntry(directory: string) {
  return new Directory({ type: "directory", path: AbsolutePath.make(directory) })
}

// The directory as config reports it while the folder that holds it is not trusted.
function untrustedDirectoryEntry(directory: string) {
  return ConfigTrust.stamp(new Directory({ type: "directory", path: AbsolutePath.make(directory), scope: "project" }), {
    roots: [directory],
    directory,
  })
}

function sourceCases() {
  return [
    {
      name: "created",
      source: "agents",
      prepare: () => Effect.void,
      mutate: (directory: string) =>
        Effect.promise(async () => {
          const file = path.join(directory, "reviewer.md")
          await fs.writeFile(file, "Review changes")
          return [{ type: "create" as const, path: file }]
        }),
      verify: (agents: Agent.Interface) =>
        Effect.gen(function* () {
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toMatchObject({ system: "Review changes" })
        }),
    },
    {
      name: "created in a legacy modes directory",
      source: "modes",
      prepare: () => Effect.void,
      mutate: (directory: string) =>
        Effect.promise(async () => {
          const file = path.join(directory, "plan.md")
          await fs.writeFile(file, "Make a plan")
          return [{ type: "create" as const, path: file }]
        }),
      verify: (agents: Agent.Interface) =>
        Effect.gen(function* () {
          expect(yield* agents.get(Agent.ID.make("plan"))).toMatchObject({ system: "Make a plan", mode: "primary" })
        }),
    },
    {
      name: "updated",
      source: "agents",
      prepare: (directory: string) =>
        Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review first")),
      mutate: (directory: string) =>
        Effect.promise(async () => {
          const file = path.join(directory, "reviewer.md")
          await fs.writeFile(file, "Review updated")
          return [{ type: "update" as const, path: file }]
        }),
      verify: (agents: Agent.Interface) =>
        Effect.gen(function* () {
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toMatchObject({ system: "Review updated" })
        }),
    },
    {
      name: "renamed",
      source: "agents",
      prepare: (directory: string) =>
        Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review renamed")),
      mutate: (directory: string) =>
        Effect.promise(async () => {
          const previous = path.join(directory, "reviewer.md")
          const next = path.join(directory, "release.md")
          await fs.rename(previous, next)
          return [
            { type: "delete" as const, path: previous },
            { type: "create" as const, path: next },
          ]
        }),
      verify: (agents: Agent.Interface) =>
        Effect.gen(function* () {
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toBeUndefined()
          expect(yield* agents.get(Agent.ID.make("release"))).toMatchObject({ system: "Review renamed" })
        }),
    },
    {
      name: "deleted",
      source: "agents",
      prepare: (directory: string) =>
        Effect.promise(() => fs.writeFile(path.join(directory, "reviewer.md"), "Review deleted")),
      mutate: (directory: string) =>
        Effect.promise(async () => {
          const file = path.join(directory, "reviewer.md")
          await fs.unlink(file)
          return [{ type: "delete" as const, path: file }]
        }),
      verify: (agents: Agent.Interface) =>
        Effect.gen(function* () {
          expect(yield* agents.get(Agent.ID.make("reviewer"))).toBeUndefined()
        }),
    },
  ] as const
}

function loadHomePermissions(home: string) {
  return Effect.gen(function* () {
    const agents = yield* Agent.Service
    const build = Agent.ID.make("build")
    yield* agents.transform((editor) => editor.update(build, () => {}))
    const entries = [
      new Document({
        type: "document",
        info: decode(
          ConfigMigrateV1.migrate({
            permission: {
              external_directory: {
                "~/p/**": "allow",
                "/some/~/path": "deny",
                "$HOMELESS/**": "deny",
              },
              bash: {
                "$HOME/private/**": "deny",
              },
            },
            agent: {
              build: {
                permission: {
                  external_directory: {
                    "$HOME/cache/**": "deny",
                  },
                },
              },
            },
          }),
        ),
      }),
    ]

    yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Config.testLayer(entries)),
      Effect.provideService(Global.Service, Global.Service.of({ ...Global.make(), home })),
    )

    const agent = yield* agents.get(build)
    if (!agent) throw new Error("expected configured build agent")
    return agent.permissions
  })
}
