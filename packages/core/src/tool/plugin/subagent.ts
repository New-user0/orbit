export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@orbit/ai"
import type { Context } from "@orbit/plugin/effect/plugin"
import type { SessionHooks } from "@orbit/plugin/effect/session"
import { untrustedMessage } from "@orbit/util/trust-advice"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { PlanMode } from "../../plan-mode.js"
import { Session } from "../../session.js"
import { SessionRunnerModel } from "../../session/runner/model.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentJob } from "../../session/subagent-job.js"
import type { Tool } from "../../tool.js"
import { WorkspaceTrust } from "../../workspace-trust.js"

export const name = "Agent"

/**
 * The tool error for a child session that core refused to make, continue or prompt. Core refuses each of them once the
 * folder's trust has ended, as a revoke mid-turn leaves it, and that error names the folder and how to trust it; any
 * other refusal gets `fallback`, the call site's own message. The Agent and Workflow tools both answer this way.
 */
export const refused = (fallback: string) => (error: unknown) =>
  new ToolFailure({
    message: error instanceof WorkspaceTrust.UntrustedError ? untrustedMessage(error) : fallback,
    error,
  })

const backgroundResult = (sessionID: SessionSchema.ID) => ({
  sessionID,
  status: "running" as const,
  output: [
    `Session ${sessionID} was started detached. Its result arrives by itself as a message, so there is nothing to look up in the meantime.`,
    "Take on work the subagent is not covering; when none remains, finish the reply with one line naming what is still running.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "Which agent should take this job. Your context carries a roster of the agents you may pick from. If the user asks for a subagent by a name that is not one of them, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description:
      "Continue a specific previous subagent conversation by passing its sessionID. Calls without a sessionID start a new conversation.",
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Start the subagent detached and return at once. A notification reports its completion, so no polling is needed.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literals(["completed", "running"]),
  output: Schema.String,
})
const descriptionLines = (background: boolean) => [
  "Spawns an agent in a child session to work on the specified task.",
  "The output includes a sessionID you can pass back later to continue that specific conversation with the subagent.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  ...(background
    ? [
        "Foreground (default) runs the subagent to completion and returns its final response.",
        "Background mode (background=true) launches it asynchronously and returns at once; a message reports back when the subagent ends.",
        "Use background only for independent work that can run while you continue elsewhere.",
      ]
    : ["The subagent runs to completion and the call returns its final response."]),
  "Pick the agent from the roster of startable agents that your context carries; each entry says what the agent is for and what it can use.",
]

export const description = descriptionLines(true).join("\n")

/** Admission checks and model resolution shared by every tool that spawns subagents. */
export const spawner = Effect.fn("SubagentTool.spawner")(function* () {
  const sessions = yield* Session.Service
  const agents = yield* Agent.Service
  const config = yield* Config.Service
  const permission = yield* Permission.Service
  const models = yield* Model.Service
  const runnerModels = yield* SessionRunnerModel.Service

  const resolveModel = Effect.fn("SubagentTool.resolveModel")(function* (input: string) {
    const ref = yield* Effect.try({
      try: () => Model.Ref.parse(input),
      catch: () =>
        new ToolFailure({
          message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
        }),
    })
    const model = (yield* models.available()).find(
      (model) => model.providerID === ref.providerID && model.id === ref.id,
    )
    if (model === undefined)
      return yield* new ToolFailure({
        message: `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
      })
    if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
      return yield* new ToolFailure({
        message:
          model.variants.length === 0
            ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
            : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
      })
    return ref
  })

  /** Check the nesting depth and the Plan-mode limit, resolve the agent and assert the subagent permission for it. */
  const admit = Effect.fn("SubagentTool.admit")(function* (context: Tool.Context, agentID: string) {
    const parent = yield* sessions
      .get(context.sessionID)
      .pipe(
        Effect.mapError(
          (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
        ),
      )
    let current = parent
    let depth = 0
    while (current.parentID) {
      depth++
      current = yield* sessions
        .get(current.parentID)
        .pipe(
          Effect.mapError(
            (error) => new ToolFailure({ message: `Parent session not found: ${current.parentID}`, error }),
          ),
        )
    }
    const limit = Config.experimental(yield* config.entries(), "subagent_depth") ?? 1
    if (depth >= limit)
      return yield* new ToolFailure({
        message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
      })
    // A Plan-mode session may only spawn what Plan mode allows. The caller's identity decides this, not a permission
    // rule: an `agents.plan.permissions` allow comes after the Plan agent's built-in rules in its list, where the last
    // match wins, and an allow from any list lifts the question no rule wrote, so config could reopen it.
    // Checking before resolution refuses every other agent, including unknown and primary ones.
    if (context.agent === PlanMode.agent && !PlanMode.allowedSubagents.has(agentID)) {
      // Name only agents that can run: `plan` is a primary agent unless config changes its mode.
      const allowed = (yield* Effect.forEach(PlanMode.allowedSubagents, (id) => agents.resolve(id))).flatMap((item) =>
        item === undefined || item.mode === "primary" ? [] : [item.id],
      )
      const reason = [
        allowed.length === 0
          ? "Plan mode does not allow subagents."
          : `Plan mode only allows read-only subagents: ${allowed.join(", ")}.`,
        `Agent ${agentID} cannot be spawned until Plan mode ends.`,
      ].join(" ")
      return yield* new ToolFailure({
        message: reason,
        error: new Permission.BlockedError({ rules: [], permission: name, resources: [agentID], reason }),
      })
    }
    const agent = yield* agents.resolve(agentID)
    if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${agentID}` })
    if (agent.mode === "primary")
      return yield* new ToolFailure({ message: `Agent ${agentID} cannot run as a subagent` })
    yield* permission
      .assert({
        action: name,
        resources: [agent.id],
        save: [agent.id],
        sessionID: context.sessionID,
        agent: context.agent,
        source: {
          type: "tool",
          messageID: context.messageID,
          id: context.id,
        },
      })
      .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))
    // A child that names no model of its own runs on the model the parent's turn is on: the turn's fallback once it has
    // switched, unless that fallback no longer resolves. The runner then returns the parent's turn to the Session's
    // model, so the child takes that one too. The check is the runner's own resolution, and the warning names no model,
    // since a model ID comes from config. It is an effect the caller runs only for a child that inherits, so a call that
    // names a model, or whose agent does, neither reads the turn nor warns about a model it does not run on.
    const inherited = sessions.turnFallback(parent.id).pipe(
      Effect.mapError((error) => new ToolFailure({ message: `Could not read the turn of ${parent.id}`, error })),
      Effect.flatMap((fallback) =>
        fallback === undefined
          ? Effect.succeed(parent.model)
          : runnerModels.resolve({ ...parent, model: fallback }, models.available).pipe(
              Effect.as(fallback),
              Effect.catch(() =>
                Effect.logWarning(
                  "the turn's fallback model no longer resolves, so a subagent runs on the session's",
                ).pipe(
                  Effect.annotateLogs({ sessionID: parent.id, messageID: context.messageID }),
                  Effect.as(parent.model),
                ),
              ),
            ),
      ),
    )
    return { parent, agent, inherited }
  })

  /**
   * The model a continued child that inherits moves to: `inherited`, the model the parent's turn is on, as for a new
   * child. A parent that names no model runs on the Location's default, which a child can only be given by its ref, so a
   * child on another model moves to the ref the default resolves to. Undefined leaves the child where it is: it follows
   * the default already, or the default does not resolve, which fails the parent's own turn as well.
   */
  const inheritedBy = Effect.fn("SubagentTool.inheritedBy")(function* (
    parent: SessionSchema.Info,
    child: SessionSchema.Info,
    inherited: Model.Ref | undefined,
  ) {
    if (inherited !== undefined || child.model === undefined) return inherited
    return yield* runnerModels.resolve(parent, models.available).pipe(
      Effect.map((resolved) => resolved.ref),
      Effect.orElseSucceed(() => undefined),
    )
  })

  return { resolveModel, admit, inheritedBy }
})

export const Plugin = {
  id: "orbit.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const subagents = yield* SubagentJob.make
    const spawn = yield* spawner()

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { authorizes: true, codemode: false },
          traits: { concurrencySafe: true, interruptBehavior: "block" },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              // A child's folder is trusted before anything is asked, switched or reported for it, so a continuation after
              // a revoke leaves the child's agent and model as they were (trust-first, class 12).
              if (existing !== undefined)
                yield* sessions
                  .trusted(existing.id)
                  .pipe(Effect.mapError(refused(`Subagent session not found: ${existing.id}`)))
              // A child still running, by its job or its execution, takes the prompt into the turn it is in, on its own
              // agent and model. Admission checks the agent the call names, so a call that names another agent is
              // refused before anything is checked, asked or queued: the prompt reaches only an agent admission checked.
              // An idle child is switched to the named agent below, so its new run is on the admitted agent too.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              if (running) {
                const own = (yield* agents.select(existing.agent)).id
                if (own !== input.agent) {
                  const reason = `Session ${existing.id} is still running as agent ${own}, so it cannot be continued as agent ${input.agent}. Continue it as ${own}, or wait until it finishes.`
                  return yield* new ToolFailure({
                    message: reason,
                    error: new Permission.BlockedError({ rules: [], permission: name, resources: [input.agent, own], reason }),
                  })
                }
              }
              const { parent, agent, inherited } = yield* spawn.admit(context, input.agent)
              const override = input.model === undefined ? undefined : yield* spawn.resolveModel(input.model)
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              // A child whose agent names no model inherits again when a continuation starts a new run of it, as a new
              // child would: it runs on the model the parent's turn is on now, so a fallback it was started on lasts
              // only for the turn that switched. A child that moves to such an agent keeps the model its previous agent
              // gave it. A running child keeps its model whatever the call names: the prompt only joins its turn.
              if (existing !== undefined && !running) {
                const switched = existing.agent !== agent.id
                const given = switched ? (yield* agents.resolve(existing.agent))?.model : undefined
                const model =
                  override ??
                  (switched ? agent.model : undefined) ??
                  (agent.model === undefined && given === undefined
                    ? yield* spawn.inheritedBy(parent, existing, yield* inherited)
                    : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: Agent.ID.make(input.agent),
                    model: override ?? agent.model ?? (yield* inherited),
                  })
                  .pipe(Effect.mapError(refused(`Parent session not found: ${context.sessionID}`))))

              // With background tasks off a background request runs in the foreground, and nothing moves it later.
              const tasks = Config.latest(yield* config.entries(), "background_tasks") !== false
              const background = input.background === true && tasks
              yield* context.progress({ sessionID: child.id, status: "running" })

              // Standard prompt admission outside the job: Job.start joining a running child skips
              // its run effect, and the default wake starts an idle child or steers a running one.
              yield* sessions
                .prompt({
                  sessionID: child.id,
                  text: input.prompt,
                  metadata: { origin: "agent" },
                  ...(background && existing === undefined ? { resume: false } : {}),
                })
                .pipe(Effect.mapError(refused(`Failed to prompt subagent: ${child.id}`)))

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              yield* subagents.start(recovery)

              if (background) {
                yield* subagents.background(recovery)
                return backgroundResult(child.id)
              }

              const result = yield* SubagentJob.waitFor(jobs, { id: child.id, sessionID: context.sessionID }, tasks).pipe(
                Effect.onInterrupt(() =>
                  Effect.all([sessions.interrupt(child.id), jobs.cancel(child.id)], {
                    discard: true,
                  }),
                ),
              )
              if (result?.type === "backgrounded") {
                yield* subagents.notify(recovery, result.info.started_at)
                return backgroundResult(child.id)
              }
              // Failure surfaces keep the sessionID visible so the model can continue the child.
              if (result?.info.status === "error")
                return yield* new ToolFailure({
                  message: `Subagent failed (sessionID: ${child.id}): ${result.info.error ?? "unknown error"}`,
                })
              if (result?.info.status === "cancelled")
                return yield* new ToolFailure({ message: `Subagent cancelled (sessionID: ${child.id})` })
              return {
                sessionID: child.id,
                status: "completed" as const,
                output: result?.info.output ?? SubagentCompletion.NO_TEXT,
              }
            }).pipe(
              Effect.map((output) => ({
                output,
                content:
                  output.status === "completed"
                    ? `<subagent sessionID="${output.sessionID}" state="completed">\n${output.output}\n</subagent>`
                    : output.output,
                metadata: { sessionID: output.sessionID, status: output.status },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    // With background tasks off the model is not offered a background run, nor told about one.
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool || Config.latest(yield* config.entries(), "background_tasks") !== false) return
        const properties =
          typeof tool.input.properties === "object" && tool.input.properties !== null ? tool.input.properties : {}
        const { background: _, ...foreground } = properties as Record<string, unknown>
        tool.description = descriptionLines(false).join("\n")
        // The inputs are shared shallow copies, so this assigns a new object rather than changing the shared one.
        tool.input = { ...tool.input, properties: foreground }
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )
  }),
}
