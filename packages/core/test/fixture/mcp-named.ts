import { Server } from "@modelcontextprotocol/server"
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio"

// A stdio server whose tools are named on its command line, so two servers can be given names whose joined
// `<server>_<tool>` action is the same (server `a` with tool `b_c`, server `a_b` with tool `c`). The first argument is
// the label a call answers with, the second the tool names, comma-separated; a call of tool `t` answers
// `MCP-RAN <label>/<t>`. A third argument, when given, is the server's instructions.
const [label = "server", names = "only", instructions] = process.argv.slice(2)

const server = new Server(
  { name: label, version: "1.0.0" },
  { capabilities: { tools: {} }, ...(instructions === undefined ? {} : { instructions }) },
)

server.setRequestHandler("tools/list", () =>
  Promise.resolve({
    tools: names.split(",").map((name) => ({ name, inputSchema: { type: "object", properties: {} } })),
  }),
)
server.setRequestHandler("tools/call", (request) =>
  Promise.resolve({ content: [{ type: "text", text: `MCP-RAN ${label}/${request.params.name}` }] }),
)

// A server that is still starting: with `MCP_NAMED_GATE` set to a file, it answers nothing until that file exists, so a
// test decides the moment it registers its tools.
const gate = process.env.MCP_NAMED_GATE
if (gate !== undefined) while (!(await Bun.file(gate).exists())) await Bun.sleep(10)

await server.connect(new StdioServerTransport())
