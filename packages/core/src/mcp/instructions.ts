export * as McpInstructions from "./instructions.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Permission } from "../permission.js"
import { McpTool } from "../tool/mcp.js"
import { Mcp } from "./index.js"
import { Instructions } from "../instructions/index.js"
import { ModelText } from "../session/model-text.js"

const Summary = Schema.Struct({
  server: Schema.String,
  instructions: Schema.String,
  codemode: Schema.optionalKey(Schema.Literal(false)),
})
type Summary = typeof Summary.Type

const entries = (servers: ReadonlyArray<Summary>) =>
  servers.flatMap((server) => {
    const result = [ModelText.orbit`  <server name="${ModelText.block("mcp", server.server, "line")}">`]
    if (server.codemode !== false)
      result.push(
        ModelText.orbit`    Use tools from this server through \`Execute\` under \`tools[${ModelText.block("mcp", JSON.stringify(McpTool.namespace(server.server)), "line")}]\`.`,
      )
    result.push(
      ModelText.orbit`    ${ModelText.block("mcp", server.instructions.replaceAll("\n", "\n    "))}`,
      ModelText.orbit`  </server>`,
    )
    return result
  })

const render = (servers: ReadonlyArray<Summary>) =>
  ModelText.join(
    [ModelText.orbit`<mcp_instructions>`, ...entries(servers), ModelText.orbit`</mcp_instructions>`],
    ModelText.orbit`\n`,
  )

const update = (previous: ReadonlyArray<Summary>, current: ReadonlyArray<Summary>) => {
  const diff = Instructions.diffByKey(
    previous,
    current,
    (server) => server.server,
    (before, after) => before.instructions !== after.instructions || before.codemode !== after.codemode,
  )
  // Additions and removals render as small deltas; anything else restates the full list.
  if (diff.changed.length > 0 || (diff.added.length === 0 && diff.removed.length === 0))
    return ModelText.join(
      [
        ModelText.orbit`The available MCP server instructions have changed. This list supersedes the previous one.`,
        render(current),
      ],
      ModelText.orbit`\n`,
    )
  return ModelText.join(
    [
      ...(diff.added.length === 0
        ? []
        : [
            ModelText.orbit`New MCP server instructions are available in addition to those previously listed:`,
            ...entries(diff.added),
          ]),
      ...(diff.removed.length === 0
        ? []
        : [
            ModelText.orbit`Instructions for the following MCP servers are no longer available: ${ModelText.join(
              diff.removed.map((server) => ModelText.block("mcp", server.server, "line")),
              ModelText.orbit`, `,
            )}.`,
          ]),
    ],
    ModelText.orbit`\n`,
  )
}

export interface Interface {
  /** Lists the instructions of the servers that have a tool the step's `hidden` (`Permission.hidden`) leaves in. */
  readonly load: (hidden: Permission.Hidden) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/McpInstructions") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const mcp = yield* Mcp.Service

    return Service.of({
      load: Effect.fn("McpInstructions.load")(function* (hidden) {
        const source = (value: ReadonlyArray<Summary> | Instructions.Removed) =>
          Instructions.make<ReadonlyArray<Summary>>({
            key: Instructions.Key.make("core/mcp-guidance"),
            codec: Schema.toCodecJson(Schema.Array(Summary)),
            read: Effect.succeed(value),
            render: {
              initial: render,
              changed: update,
              removed: () => ModelText.orbit`MCP server instructions are no longer available.`,
            },
          })
        const [instructions, tools] = yield* Effect.all([mcp.instructions(), mcp.tools()], {
          concurrency: "unbounded",
        })
        const canExecute = !hidden("Execute")
        // Instructions are useful only when this Session can reach at least one server tool.
        const visible = instructions
          .flatMap((item) => {
            const owned = tools.filter((tool) => tool.server === item.server)
            const codemode = owned[0]?.codemode !== false
            if (codemode && !canExecute) return []
            if (!owned.some((tool) => !hidden(McpTool.name(tool.server, tool.name), undefined, McpTool.identity(tool))))
              return []
            return [
              codemode
                ? { server: item.server, instructions: item.instructions }
                : { server: item.server, instructions: item.instructions, codemode: false as const },
            ]
          })
          .toSorted((a, b) => a.server.localeCompare(b.server))
        return source(visible.length === 0 ? Instructions.removed : visible)
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Mcp.node] })
