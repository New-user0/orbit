import { Server } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"

// A stdio server that sends instructions and has one tool, `only`, so a test can tell whether a session that can reach
// no tool of the server is still shown the server's instructions.
const server = new Server(
  { name: "guide", version: "1.0.0" },
  { capabilities: { tools: {} }, instructions: "MCP SERVER INSTRUCTIONS MARKER" },
)

server.setRequestHandler("tools/list", () =>
  Promise.resolve({ tools: [{ name: "only", inputSchema: { type: "object", properties: {} } }] }),
)
server.setRequestHandler("tools/call", () => Promise.resolve({ content: [{ type: "text", text: "only ran" }] }))

await server.connect(new StdioServerTransport())
