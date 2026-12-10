import { expect, test, setDefaultTimeout } from "bun:test"
import type { IntegrationInfo } from "@orbit/client"
import { loginChoices } from "../src/commands/handlers/auth/login"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

const integration = (value: Partial<IntegrationInfo> & Pick<IntegrationInfo, "id" | "name">): IntegrationInfo => ({
  methods: [{ type: "key" }],
  connections: [],
  ...value,
})

test("groups the CLI choices like /connect while keeping stable login IDs", () => {
  expect(
    loginChoices([
      integration({ id: "mistral", name: "Mistral" }),
      integration({ id: "openai", name: "OpenAI" }),
      integration({ id: "linear", name: "Linear", metadata: { source: "mcp" } }),
      integration({ id: "github", name: "GitHub", metadata: { source: "mcp" } }),
      integration({ id: "anthropic", name: "Anthropic", connections: [{ type: "env", name: "ANTHROPIC_API_KEY" }] }),
      integration({ id: "unused", name: "Unused", methods: [{ type: "env", names: ["UNUSED_KEY"] }] }),
    ]),
  ).toEqual([
    { value: "github", label: "GitHub", category: "MCP", connected: false },
    { value: "linear", label: "Linear", category: "MCP", connected: false },
    { value: "openai", label: "OpenAI", category: "Popular", connected: false },
    { value: "anthropic", label: "Anthropic", category: "Popular", connected: true },
    { value: "mistral", label: "Mistral", category: "Services", connected: false },
  ])
})
