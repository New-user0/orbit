import { expect, test, setDefaultTimeout } from "bun:test"
import type { IntegrationInfo, McpServer } from "@orbit/client"
import { mcpAuthChoices } from "../src/commands/handlers/mcp/auth"
import { runOrb } from "./fixture/orb"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

const server = (
  name: string,
  integrationID?: string,
  status: McpServer["status"] = { status: "pending" },
): McpServer => ({ name, integrationID, status })

const integration = (id: string, methods: IntegrationInfo["methods"], connected = false): IntegrationInfo => ({
  id,
  name: id,
  methods,
  connections: connected ? [{ type: "credential", method: "oauth", id: "cred_1", label: "Work" }] : [],
})

test("offers only OAuth-capable MCP servers by their server identity", () => {
  expect(
    mcpAuthChoices(
      [
        server("Linear", "mcp_linear", { status: "needs_auth", error: "expired" }),
        server("Local"),
        server("API key only", "mcp_key"),
        server("GitHub", "mcp_github"),
        server("Sentry", "mcp_sentry", { status: "failed", error: "boom" }),
        server("Unresolved", "mcp_missing"),
      ],
      [
        integration("mcp_linear", [{ type: "oauth", id: "login", label: "Linear" }], true),
        integration("mcp_github", [{ type: "oauth", id: "login", label: "GitHub" }]),
        integration("mcp_sentry", [{ type: "oauth", id: "login", label: "Sentry" }]),
        integration("mcp_key", [{ type: "key" }]),
        integration("Linear", [{ type: "oauth", id: "login", label: "A provider with a colliding name" }]),
      ],
    ),
  ).toEqual([
    { value: "mcp_github", label: "GitHub", category: "MCP", connected: false, hint: undefined },
    { value: "mcp_linear", label: "Linear", category: "MCP", connected: true, hint: "needs authentication" },
    { value: "mcp_sentry", label: "Sentry", category: "MCP", connected: false, hint: "failed" },
  ])
})

test("mcp auth accepts an optional server name and rejects no-name noninteractive calls before connecting", async () => {
  const cli = (args: string[]) => runOrb(["mcp", "auth", ...args])
  const help = await cli(["--help"])
  expect(help.stdout).toContain("orb mcp auth [flags] [<name>]")
  expect(help.exitCode).toBe(0)

  const missing = await cli([])
  expect(missing.stdout).toContain("Pass an MCP server name when running without an interactive terminal")
  expect(missing.stderr).toBe("")
  expect(missing.exitCode).toBe(1)
})
