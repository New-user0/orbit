import { describe, expect, test, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ORBIT_VERSION } from "../src/version"
import { redactConfig } from "../src/commands/handlers/debug/redact"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

describe("debug config command", () => {
  test("is included in troubleshooting help", async () => {
    const [debug, config] = await Promise.all([runOrb(["debug", "--help"]), runOrb(["debug", "config", "--help"])])

    expect(debug.exitCode).toBe(0)
    expect(debug.stdout).toContain("config")
    expect(debug.stdout).toContain("List configuration sources")
    expect(config.exitCode).toBe(0)
    expect(config.stdout).toContain("orb debug config [flags]")
    expect(config.stdout).toContain("List configuration sources")
    expect(config.stdout).not.toContain("--reveal-secrets")
  })

  test("prints config entries from the invoking directory without reordering permissions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "orbit-debug-config-"))
    const project = path.join(import.meta.dir, "..")
    const registration = path.join(root, "state", "orbit", "service-local.json")
    const entries = [
      {
        type: "document",
        path: path.join(project, "orbit.json"),
        info: {
          permissions: [
            { action: "shell", resource: "*", effect: "ask" },
            { action: "shell", resource: "git status", effect: "allow" },
          ],
          providers: {
            example: {
              settings: { apiKey: "sk-example", timeout: 1200 },
              headers: { Authorization: "Bearer example", "X-API-Key": "key", "X-Custom": "opaque" },
              models: { demo: { request: { headers: { "x-auth-token": "model-secret" } } } },
            },
          },
          mcp: { remote: { oauth: { client_secret: "oauth-secret", client_id: "public" } } },
        },
      },
    ]
    let requested: URL | undefined
    let healthProbes = 0
    const authorization: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info") {
          healthProbes += 1
          return Response.json({
            version: ORBIT_VERSION,
            pid: process.pid,
            urls: [],
            paths: { tmp: "/tmp/orbit" },
          })
        }
        requested = url
        authorization.push(request.headers.get("authorization"))
        return Response.json(entries)
      },
    })

    try {
      await fs.mkdir(path.dirname(registration), { recursive: true })
      await fs.writeFile(
        registration,
        JSON.stringify({ version: ORBIT_VERSION, url: server.url.toString(), pid: process.pid, password: "secret" }),
      )
      const result = await runOrb(["debug", "config"], { cwd: project, env: { XDG_STATE_HOME: path.join(root, "state") } })

      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(JSON.parse(result.stdout)).toEqual(redactConfig(entries))
      expect(JSON.parse(result.stdout)[0].info.providers.example).toEqual({
        settings: { apiKey: "***", timeout: 1200 },
        headers: { Authorization: "***", "X-API-Key": "***", "X-Custom": "***" },
        models: { demo: { request: { headers: { "x-auth-token": "***" } } } },
      })
      expect(JSON.parse(result.stdout)[0].info.mcp.remote.oauth).toEqual({
        client_secret: "***",
        client_id: "public",
      })
      expect(result.stdout).not.toContain("sk-example")
      expect(result.stdout).not.toContain("Bearer example")
      expect(requested?.pathname).toBe("/api/config")
      expect(requested?.searchParams.get("location[directory]")).toBe(project)
      expect(authorization).toEqual([`Basic ${btoa("orbit:secret")}`])
      expect(healthProbes).toBe(1)
    } finally {
      server.stop(true)
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

// A value from a config file reaches `orb debug config` as the private server loaded it: a set-title sequence, a C1
// control sequence, DEL and a right-to-left override, of which `JSON.stringify` writes out only the first two (class 9).
// The dump writes the rest out as `\uXXXX`, which `JSON.parse` reads back as the value. The plain value beside it is the
// control, printed as it was.
test("prints a hostile config file value with no control character, as JSON that parses back to it", async () => {
  await using root = await tmpdir()
  const hostile = "e\u001b]0;pwned\u0007\u009b31m\u007f\u202eend"
  const file = path.join(root.path, "settings.json")
  await Bun.write(file, JSON.stringify({ username: hostile, shell: "plain-shell" }))

  const result = await runOrb(["debug", "config", "--settings", file])

  expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(result.stdout.split(/\r?\n/).filter((line) => /\p{C}/u.test(line))).toEqual([])
  const flag = JSON.parse(result.stdout).find((entry: { scope?: string }) => entry.scope === "flag")
  expect(flag.info).toEqual({ username: hostile, shell: "plain-shell" })
  expect(result.stdout).toContain('"shell": "plain-shell"')
})

test("redacts URL credentials and credential environment variables without mutating config", () => {
  const input = {
    mcp: {
      local: { environment: { SERVICE_TOKEN: "token-value", PATH: "/usr/bin" } },
      remote: { url: "https://user:pass@example.com/mcp", headers: { "x-custom": "opaque" } },
    },
    url: "https://example.com/api?api_key=secret&mode=debug",
    max_tokens: 100,
  }
  expect(redactConfig(input)).toEqual({
    mcp: {
      local: { environment: { SERVICE_TOKEN: "***", PATH: "/usr/bin" } },
      remote: { url: "***", headers: { "x-custom": "***" } },
    },
    url: "***",
    max_tokens: 100,
  })
  expect(input.mcp.remote.url).toBe("https://user:pass@example.com/mcp")
})
