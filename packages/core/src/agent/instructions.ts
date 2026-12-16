export * as AgentInstructions from "./instructions.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Agent } from "../agent.js"
import { Permission } from "../permission.js"
import { PlanMode } from "../plan-mode.js"
import { Instructions } from "../instructions/index.js"
import { ModelText } from "../session/model-text.js"

/** The permission action of the Agent and Workflow tools; `SubagentTool.name` must equal it (pinned by a test). */
export const NAME = "Agent"

const Summary = Schema.Struct({
  id: Schema.String,
  description: Schema.optionalKey(Schema.String),
  tools: Schema.String,
})
type Summary = typeof Summary.Type

// The stored summary is the text the model reads, so a change that does not alter that text makes no delta.
// Tool names come from config, even from a folder that is not trusted, so they are cleaned before they are stored.
const toolSummary = (tools: Agent.Info["tools"]) => {
  const deny = (tools?.deny ?? []).map((tool) => ModelText.block("listing", tool, "line"))
  if (tools?.allow === undefined) return deny.length === 0 ? "all tools" : `all tools except ${deny.join(", ")}`
  const left = tools.allow.map((tool) => ModelText.block("listing", tool, "line")).filter((tool) => !deny.includes(tool))
  return left.length === 0 ? "no tools" : left.join(", ")
}

export const line = (agent: Summary) => {
  const description = agent.description === undefined
    ? ModelText.orbit`Start this agent only when the user asks for it.`
    : ModelText.block("listing", agent.description, "line")
  return ModelText.orbit`- ${ModelText.block("listing", agent.id, "line")}: ${description} (${ModelText.block("listing", agent.tools, "line")})`
}

const render = (agents: ReadonlyArray<Summary>) =>
  ModelText.join(
    [
      ModelText.orbit`These are the agent types the Agent and Workflow tools can start:`,
      ...agents.map(line),
      ModelText.orbit``,
      ModelText.orbit`Agents whose work does not depend on each other are started in the same response.`,
    ],
    ModelText.orbit`\n`,
  )

const update = (previous: ReadonlyArray<Summary>, current: ReadonlyArray<Summary>) => {
  const diff = Instructions.diffByKey(
    previous,
    current,
    (agent) => agent.id,
    (before, after) => before.description !== after.description || before.tools !== after.tools,
  )
  // Added, then removed, then changed, as separate blocks.
  return ModelText.join(
    [
      diff.added.length === 0
        ? []
        : [
            ModelText.orbit`Additional agents you can delegate to, added since the last listing:`,
            ...diff.added.map(line),
          ],
      diff.removed.length === 0
        ? []
        : [
            ModelText.orbit`Withdrawn since the last listing, so do not start them:`,
            ...diff.removed.map((agent) => ModelText.orbit`- ${ModelText.block("listing", agent.id, "line")}`),
          ],
      diff.changed.length === 0
        ? []
        : [
            ModelText.orbit`These agent types now have a different description or tool set:`,
            ...diff.changed.map((item) => line(item.current)),
          ],
    ]
      .filter((block) => block.length > 0)
      .map((block) => ModelText.join(block, ModelText.orbit`\n`)),
    ModelText.orbit`\n\n`,
  )
}

export interface Interface {
  /**
   * Lists the agents that the step's `hidden` (`Permission.hidden`) does not leave out of what the Agent tool may
   * start. Callers pass `enabled` when the request offers `Agent` or `Workflow`.
   *
   * Note for agents-extensibility: an agent that requires MCP servers must be listed only when each required name
   * is a case-insensitive substring of some connected server name; Agent.Info has no such field yet.
   */
  readonly load: (input: {
    readonly hidden: Permission.Hidden
    readonly enabled: boolean
    /** The running agent. A Plan-mode session may start only what Plan mode allows, so the listing leaves out the rest. */
    readonly agent?: string
  }) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/AgentInstructions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service

    return Service.of({
      load: Effect.fn("AgentInstructions.load")(function* (input) {
        const available: ReadonlyArray<Summary> = !input.enabled
          ? []
          : (yield* agents.list())
              .filter(
                (agent) =>
                  agent.mode !== "primary" &&
                  !agent.hidden &&
                  (input.agent !== PlanMode.agent || PlanMode.allowedSubagents.has(agent.id)) &&
                  !input.hidden(NAME, agent.id),
              )
              .toSorted((a, b) => a.id.localeCompare(b.id))
              .map((agent) => ({
                id: ModelText.block("listing", agent.id, "line"),
                ...(agent.description === undefined ? {} : { description: ModelText.block("listing", agent.description, "line") }),
                tools: toolSummary(agent.tools),
              }))
        return Instructions.make<ReadonlyArray<Summary>>({
          key: Instructions.Key.make("core/agent-guidance"),
          codec: Schema.toCodecJson(Schema.Array(Summary)),
          read: Effect.succeed(available.length === 0 ? Instructions.removed : available),
          render: {
            initial: render,
            changed: update,
            removed: (previous) =>
              ModelText.orbit`No agents can be started any more. These agent types were listed before: ${ModelText.join(
                previous.map((agent) => ModelText.block("listing", agent.id, "line")),
                ModelText.orbit`, `,
              )}.`,
          },
        })
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Agent.node] })
