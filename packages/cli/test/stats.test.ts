import { NodeFileSystem } from "@effect/platform-node"
import { Global } from "@orbit/util/global"
import { describe, expect, spyOn, test } from "bun:test"
import { ClientError, type SessionStatsInfo } from "@orbit/client"
import { Cause, Effect, Exit, Option } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import statsHandler, { estimateOf, renderStats, request } from "../src/commands/handlers/stats"
import { ORBIT_VERSION } from "../src/version"
import { removeTree } from "../../core/test/fixture/remove-tree"

const tools = {
  mode: "detail",
  totals: { calls: 10, succeeded: 8, failed: 2, unfinished: 0 },
  usage: [{ name: "private_tool", calls: 10, succeeded: 8, failed: 2, unfinished: 0, durationP50: 250 }],
} satisfies SessionStatsInfo["tools"]

const stats: SessionStatsInfo = {
  range: { from: Date.UTC(2026, 0, 1), to: Date.UTC(2026, 0, 8) },
  sessions: 2,
  subagents: 1,
  prompts: 4,
  steps: 6,
  tokens: { input: 10_000, output: 2_000, reasoning: 1_000, cache: { read: 5_000, write: 500 } },
  cost: 12.34,
  tools,
  activeDays: 2,
  streak: 2,
  activity: [
    { date: "2026-01-02", steps: 2 },
    { date: "2026-01-03", steps: 4 },
  ],
  models: [
    {
      model: { providerID: "anthropic", id: "sonnet" },
      steps: 6,
      tokens: { input: 10_000, output: 2_000, reasoning: 1_000, cache: { read: 5_000, write: 500 } },
      cost: 12.34,
    },
  ],
}

describe("stats rendering", () => {
  test("keeps the default card shareable", () => {
    const output = renderStats(stats, options())
    expect(output).toContain("orb stats · 2026 so far · all projects")
    expect(output).toContain("activity")
    expect(output).toMatch(/Mo .*(?:\r?\n){2}Tu/)
    expect(output).toMatch(/Su .*(?:\r?\n){2}   less/)
    expect(output).toContain("less ·░▒▓█ more")
    expect(output).toContain("2 sessions · 1 subagent")
    expect(output).toContain("80.0% tool success · 2 active days · best streak 2 days")
    expect(output).not.toContain("private_tool")
    expect(output).not.toContain("$12.34")
  })

  test("renders shared intensity levels and partial month labels", () => {
    const output = renderStats(
      {
        ...stats,
        range: { from: new Date(2026, 3, 29).getTime(), to: new Date(2026, 4, 20).getTime() },
        activity: [{ date: "2026-04-29", steps: 1 }],
      },
      options(),
    )
    expect(output).toContain("    May")
    expect(output).not.toContain("Apr")
    expect(output.split(/\r?\n/).find((line) => line.startsWith("We "))).toContain("\u2588")
  })

  test("renders only requested detail tables", () => {
    const output = renderStats(stats, options({ tools: true, cost: true }))
    expect(output).toContain("COST & TOKENS")
    expect(output).toContain("TOOL RELIABILITY")
    expect(output).toContain("private_tool")
    expect(output).toContain("tool")
    expect(output).toContain("calls")
    expect(output).toContain("cached input        32.3%")
    expect(output).not.toContain("orb stats")
    expect(output).not.toContain("activity")
  })

  test("shows when detail tables omit rows", () => {
    const output = renderStats(
      {
        ...stats,
        models: [
          ...stats.models,
          {
            model: { providerID: "anthropic", id: "haiku" },
            steps: 2,
            tokens: { input: 2_000, output: 500, reasoning: 0, cache: { read: 1_000, write: 0 } },
            cost: 1.25,
          },
        ],
        tools: {
          mode: "detail",
          totals: tools.totals,
          usage: [...tools.usage, { name: "grep", calls: 4, succeeded: 4, failed: 0, unfinished: 0, durationP50: 20 }],
        },
      },
      options({ models: true, tools: true, limit: 1 }),
    )
    expect(output).toContain("+1 more model")
    expect(output).toContain("+1 more tool")
  })

  test("uses the Orbit palette in color mode", () => {
    const output = renderStats(stats, options({ color: true }))
    expect(output).toContain("\x1b[1;36m")
    expect(output).not.toContain("38;5;45")
  })

  test("uses compact layouts in narrow terminals", () => {
    const output = renderStats(stats, options({ models: true, width: 48 }))
    expect(output).toContain("anthropic/sonnet")
    expect(output).toContain("18.5k tokens · 6 steps · $12.34")
    expect(output.split(/\r?\n/).every((line) => line.length <= 48)).toBe(true)
  })

  test("writes out control characters in tool and model names in every layout", () => {
    const hostile = "x\u001b]0;pwn\u0007\u202e\u2028y"
    const hostileStats = {
      ...stats,
      tools: { ...tools, usage: [{ ...tools.usage[0]!, name: hostile }] },
      models: [{ ...stats.models[0]!, model: { providerID: hostile, id: "m" } }],
    } satisfies SessionStatsInfo
    for (const width of [48, 100]) {
      const output = renderStats(hostileStats, options({ models: true, tools: true, width }))
      expect(output).toContain("x\\x1b]0;pwn")
      expect(output.replace(/\r?\n/g, "")).not.toMatch(/[\p{C}\p{Zl}\p{Zp}]/u)
    }
  })

  test("renders a concise empty state", () => {
    const output = renderStats(
      { ...stats, sessions: 0, subagents: 0, prompts: 0, steps: 0, activeDays: 0, streak: 0, activity: [] },
      options(),
    )
    expect(output).toContain("no activity in this range")
    expect(output).not.toContain("less ·░▒▓█ more")
  })

  test("does not present uncollected tools as zero calls", () => {
    const output = renderStats({ ...stats, tools: { mode: "none" } }, options())
    expect(output).toContain("tool stats unavailable")
    expect(output).not.toContain("no tool calls")
  })

  test("labels activity when terminal width truncates the requested range", () => {
    const output = renderStats(
      { ...stats, range: { from: Date.UTC(2020, 0, 1), to: Date.UTC(2026, 0, 8) } },
      options({ width: 20 }),
    )
    expect(output).toContain("activity · last 16 weeks")
  })
})

describe("stats requests", () => {
  test("maps transport failures to the server URL", async () => {
    const cause = new ClientError("Transport")
    const error = await Effect.runPromise(Effect.flip(request("http://localhost:4096", () => Promise.reject(cause))))
    expect(error).toEqual(new Error("Could not reach server at http://localhost:4096", { cause }))
  })

  test("preserves declared API errors", async () => {
    const cause = { _tag: "InvalidRequestError", message: "Stats range must end after it starts" } as const
    const error = await Effect.runPromise(Effect.flip(request("http://localhost:4096", () => Promise.reject(cause))))
    expect(error).toBe(cause)
  })

  test("preserves unexpected response failures", async () => {
    const cause = new ClientError("UnexpectedStatus", { cause: { status: 500 } })
    const error = await Effect.runPromise(Effect.flip(request("http://localhost:4096", () => Promise.reject(cause))))
    expect(error).toBe(cause)
  })
})

// clients-ux-26 part 3 (D2): the cost counts a model that the catalog lists without a price at the default model's rate or
// a fixed one, so the text says it is estimated; a catalog that cannot be read says it may be (class 7). The spawned
// `orb stats --cost` row in limits.test.ts pins the door; these pin each answer. Mutations: drop the note; match a model
// the catalog prices; read a catalog failure as no estimate.
describe("stats cost estimate", () => {
  const priced = { ...stats, models: [{ ...stats.models[0]!, model: { providerID: "local", id: "tiny" } }] }
  const catalog = (cost: unknown[]) => ({
    model: {
      list: async () => ({ data: [{ providerID: "local", id: "tiny", cost }] }),
    },
  })

  // Only the counted model's own entry decides: the same ID at another provider, or another model of its provider,
  // listed without a price, is no estimate. Mutations: match by provider alone, or by ID alone.
  const others = {
    model: {
      list: async () => ({
        data: [
          { providerID: "local", id: "tiny", cost: [{ input: 1, output: 2 }] },
          { providerID: "remote", id: "tiny", cost: [] },
          { providerID: "local", id: "other", cost: [] },
        ],
      }),
    },
  }

  test.each([
    ["a model listed without a price", catalog([]), "estimated"],
    ["a model listed with a price", catalog([{ input: 1, output: 2 }]), "none"],
    ["a model listed with a price beside unpriced namesakes", others, "none"],
    ["a catalog that cannot be read", { model: { list: () => Promise.reject(new Error("down")) } }, "unknown"],
  ] as const)("%s", async (_name, client, expected) => {
    expect(await Effect.runPromise(estimateOf(client as never, priced))).toBe(expected)
  })

  test("a model that spent nothing is no estimate", async () => {
    const free = { ...priced, models: [{ ...priced.models[0]!, cost: 0 }] }
    expect(await Effect.runPromise(estimateOf(catalog([]) as never, free))).toBe("none")
  })

  test("the cost line carries the note", () => {
    const line = (estimate: "none" | "estimated" | "unknown") =>
      renderStats(stats, options({ cost: true, estimate }))
        .split(/\r?\n/)
        .find((row) => row.trim().startsWith("cost "))
    expect(line("estimated")).toContain("$12.34 (estimated: a model has no price in the catalog)")
    expect(line("unknown")).toContain("$12.34 (may be estimated: the model catalog could not be read)")
    expect(line("none")).not.toContain("estimated")
  })
})

// The handler in this process, against a server whose catalog lists the counted model without a price (the subprocess
// row in limits.test.ts, which no coverage run sees into, pins the door). `--cost` reads the catalog and notes the
// estimate, as `--full` does; without them, or with `--json`, there is no note and no catalog read. Mutations: read the
// catalog whatever the flags; never read it; leave `--full` out.
test("orb stats --cost reads the catalog for its note, and --json reads none", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "orbit-stats-handler-")))
  const asked: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      asked.push(url.pathname)
      if (url.pathname === "/api/info") return Response.json({ version: ORBIT_VERSION, pid: process.pid })
      if (url.pathname === "/api/experimental/session/stats") return Response.json({ data: stats })
      if (url.pathname === "/api/model")
        return Response.json({ data: [{ providerID: "anthropic", id: "sonnet", cost: [] }] })
      return new Response("not found", { status: 404 })
    },
  })
  const run = async (input: { cost: boolean; json: boolean; full?: boolean }) => {
    asked.length = 0
    const out: string[] = []
    const write = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk))
      return true
    })
    const exit = await Effect.runPromiseExit(
      (
        statsHandler({
          server: Option.some(server.url.origin),
          standalone: false,
          days: Option.none(),
          year: Option.none(),
          all: true,
          project: Option.none(),
          models: false,
          tools: false,
          full: false,
          limit: 5,
          ...input,
        }) as Effect.Effect<unknown, unknown, Global.Service>
      ).pipe(
        Effect.scoped,
        Effect.provide(Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })),
        Effect.provide(NodeFileSystem.layer),
      ),
    ).finally(() => write.mockRestore())
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
    return { out: out.join(""), catalog: asked.includes("/api/model") }
  }
  try {
    const text = await run({ cost: true, json: false })
    expect({ note: text.out.includes("$12.34 (estimated: a model has no price in the catalog)"), catalog: text.catalog })
      .toEqual({ note: true, catalog: true })
    const full = await run({ cost: false, full: true, json: false })
    expect({ note: full.out.includes("(estimated:"), catalog: full.catalog }).toEqual({ note: true, catalog: true })
    const plain = await run({ cost: false, json: false })
    expect({ note: plain.out.includes("estimated"), catalog: plain.catalog }).toEqual({ note: false, catalog: false })
    const json = await run({ cost: true, json: true })
    expect({ note: json.out.includes("estimated"), catalog: json.catalog }).toEqual({ note: false, catalog: false })
  } finally {
    await server.stop(true)
    await removeTree(root)
  }
})

function options(input: Partial<Parameters<typeof renderStats>[1]> = {}): Parameters<typeof renderStats>[1] {
  return {
    label: "2026 so far",
    scope: "all projects",
    models: false,
    tools: false,
    cost: false,
    limit: 5,
    color: false,
    width: 80,
    ...input,
  }
}
