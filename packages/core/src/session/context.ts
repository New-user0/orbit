export * as SessionContext from "./context.js"

import { Config } from "../config.js"
import { Model } from "../model.js"
import { Permission } from "../permission.js"
import { Context, Effect, Layer } from "effect"
import { Agent } from "../agent.js"
import { AgentInstructions } from "../agent/instructions.js"
import { SkillTool } from "../tool/plugin/skill.js"
import { WorkflowTool } from "../tool/plugin/workflow.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { Database } from "../database/database.js"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { Location } from "../location.js"
import { PromptConfigPlugin } from "../plugin/prompt-config.js"
import { McpInstructions } from "../mcp/instructions.js"
import { MemoryInstructions } from "../memory/instructions.js"
import { McpTool } from "../tool/mcp.js"
import { Mcp } from "../mcp/index.js"
import { ReferenceInstructions } from "../reference/instructions.js"
import { SkillInstructions } from "../skill/instructions.js"
import { VcsInstructions } from "../vcs/instructions.js"
import { WorkingDirectories } from "../working-directories.js"
import { Tool } from "../tool.js"
import { AgentNotFoundError } from "./error.js"
import { SessionCompaction } from "./compaction.js"
import { SessionHistory } from "./history.js"
import { SessionProviderContext } from "./provider-context.js"
import { InstructionEntry } from "./instruction-entry.js"
import { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { SessionRunner } from "./runner/index.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionScratchpad } from "./scratchpad.js"
import { SessionStore } from "./store.js"
import { SessionUsage } from "./usage.js"

export interface Selection {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly instructions: Instructions.List
  readonly tools: Tool.Snapshot
}

export interface Loaded {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly model: SessionRunnerModel.Resolved
  readonly initial: string
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly tools: Tool.Snapshot
  /**
   * Resolves the session model again with the variant that reasons least; nothing when the session selected no
   * variant. Only a request that must not think, such as the compaction fallback, runs it, so a step pays nothing.
   */
  readonly unreasoned?: Effect.Effect<SessionRunnerModel.Resolved | undefined>
  /** The configured `output_token_cap`, when set. */
  readonly outputTokenCap?: number
}

/**
 * Resolves model-request state in two phases: `select` fixes the Session,
 * agent, instruction sources, and tool snapshot; `load` adds the model and
 * active history for that selection. Auxiliary operations resolve only the
 * capabilities they need; request preparation stays separate from selection.
 */
export interface Interface {
  /** Selects the Session, agent, instructions, and tools used by subsequent work. */
  readonly select: (sessionID: SessionSchema.ID) => Effect.Effect<Selection, AgentNotFoundError>
  /** Resolves the model and active history for that selection. */
  readonly load: (selection: Selection) => Effect.Effect<Loaded, SessionRunnerModel.Error>
  /** The session model again without its reasoning variant; nothing when the session selected no variant. */
  readonly unreasoned: (
    session: SessionSchema.Info,
    resolved: SessionRunnerModel.Resolved,
  ) => Effect.Effect<SessionRunnerModel.Resolved | undefined>
  readonly resolveModel: (
    session: SessionSchema.Info,
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /**
   * Selects the agent and model for work beside the Session, such as titles and side queries, without instruction or
   * tool preflight. The agent's configured model comes first, then the small model of the primary provider, then the
   * primary model; all three use the variant that reasons least, so `primary` is the Session model without its own variant.
   * `preferred` is the agent's model or the small model alone, without the fallback to the primary model.
   */
  readonly selectAuxiliary: (
    session: SessionSchema.Info,
    agentID: Agent.ID,
  ) => Effect.Effect<
    | {
        readonly agent: Agent.Info
        readonly primary: SessionRunnerModel.Resolved | undefined
        readonly preferred: SessionRunnerModel.Resolved | undefined
        readonly selected: SessionRunnerModel.Resolved
      }
    | undefined
  >
  /**
   * Resolves the fallback model: `requested`, else the configured `fallback_model`. Undefined when neither is set,
   * the model is unavailable, or it is the session's own model (the same provider and model, whatever the variant).
   */
  readonly resolveFallback: (
    session: SessionSchema.Info,
    requested?: Model.Ref,
  ) => Effect.Effect<SessionRunnerModel.Resolved | undefined>
  readonly request: SessionModelRequest.Interface
}

/** Location-scoped model-context loader for durable Session Steps. */
export class Service extends Context.Service<Service, Interface>()("@orbit/SessionContext") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const agentInstructions = yield* AgentInstructions.Service
    const builtins = yield* InstructionBuiltIns.Service
    const compaction = yield* SessionCompaction.Service
    const model = yield* Model.Service
    const db = (yield* Database.Service).db
    const discovery = yield* InstructionDiscovery.Service
    const entries = yield* InstructionEntry.Service
    const location = yield* Location.Service
    const mcpInstructions = yield* McpInstructions.Service
    const mcpTools = yield* McpTool.Service
    const mcp = yield* Mcp.Service
    const models = yield* SessionRunnerModel.Service
    const request = yield* SessionModelRequest.Service
    const referenceInstructions = yield* ReferenceInstructions.Service
    const scratchpad = yield* SessionScratchpad.Service
    const skillInstructions = yield* SkillInstructions.Service
    const store = yield* SessionStore.Service
    const vcsInstructions = yield* VcsInstructions.Service
    const directories = yield* WorkingDirectories.Service
    const registry = yield* Tool.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service
    const memory = yield* MemoryInstructions.Service
    const fs = yield* FSUtil.Service

    // Every request and every recorder of its spend resolves its model here, so a model with no price is priced here:
    // at the rate of the default model, or at the fixed tier when that has no price either. Its spend then counts toward
    // a cost limit instead of ending the turn. A free default model charges nothing, so it is no rate for a model whose
    // price is unknown: that one takes the fixed tier too, and an unknown cost never counts as zero.
    const resolveModel = (session: SessionSchema.Info) =>
      models.resolve(session, model.available).pipe(
        Effect.flatMap((resolved) =>
          SessionUsage.priced(resolved.cost)
            ? Effect.succeed(resolved)
            : model.default().pipe(
                Effect.map((fallback) => ({
                  ...resolved,
                  cost: fallback?.cost.some((cost) => cost.tier === undefined && (cost.input > 0 || cost.output > 0))
                    ? fallback.cost
                    : SessionUsage.FIXED_TIER,
                })),
              ),
        ),
      )

    // The Session's own variant is dropped for side work: a thinking variant costs more and rejects a forced tool choice.
    const leastReasoning = (session: SessionSchema.Info, info: Model.Info | undefined, pinned?: Model.VariantID) =>
      Effect.gen(function* () {
        if (!info) return
        const variant = pinned ?? MINIMAL_REASONING_VARIANTS.find((id) => info.variants.some((item) => item.id === id))
        return yield* resolveModel({
          ...session,
          model: Model.Ref.make({ providerID: info.providerID, id: info.id, ...(variant ? { variant } : {}) }),
        }).pipe(Effect.orElseSucceed(() => undefined))
      })

    const unreasonedFor = (session: SessionSchema.Info, resolved: SessionRunnerModel.Resolved) =>
      resolved.ref.variant && resolved.ref.variant !== "default"
        ? model
            .get(resolved.ref.providerID, resolved.ref.id)
            .pipe(Effect.flatMap((info) => leastReasoning(session, info)))
        : Effect.succeed(undefined)

    const selectAuxiliary = Effect.fn("SessionContext.selectAuxiliary")(function* (
      session: SessionSchema.Info,
      agentID: Agent.ID,
    ) {
      const agent = yield* agents.get(agentID)
      if (!agent) return
      const sessionModel = yield* resolveModel(session).pipe(Effect.orElseSucceed(() => undefined))
      const pinned = agent.model ? yield* model.get(agent.model.providerID, agent.model.id) : undefined
      const small = pinned ?? (sessionModel ? yield* model.small(sessionModel.ref.providerID) : undefined)
      const preferred = yield* leastReasoning(session, small, pinned ? agent.model?.variant : undefined)
      const primary = sessionModel
        ? ((yield* leastReasoning(session, yield* model.get(sessionModel.ref.providerID, sessionModel.ref.id))) ?? sessionModel)
        : undefined
      const selected = preferred ?? primary
      if (!selected) return
      return { agent, primary, preferred, selected }
    })

    const resolveFallback = Effect.fn("SessionContext.resolveFallback")(function* (
      session: SessionSchema.Info,
      requested?: Model.Ref,
    ) {
      const configured = Config.latest(yield* config.entries(), "fallback_model")
      const ref =
        requested ??
        (configured &&
          Model.Ref.make({
            providerID: configured.providerID,
            id: configured.model,
            ...(configured.variant ? { variant: configured.variant } : {}),
          }))
      if (!ref) return
      // Compare identity before resolving: the session's own ref, or else what it would default to.
      const own = session.model ?? (yield* resolveModel(session).pipe(Effect.orElseSucceed(() => undefined)))?.ref
      if (own?.providerID === ref.providerID && own.id === ref.id) return
      return yield* resolveModel({ ...session, model: ref }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("fallback model skipped", { providerID: ref.providerID, model: ref.id, error }),
        ),
        Effect.orElseSucceed(() => undefined),
      )
    })

    const select = Effect.fn("SessionContext.select")(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      // The session left this Location while a drain here still ran. Nobody ended its work, so the drain stops as a
      // shutdown does and keeps the execution claim.
      if (session.location.directory !== location.directory || session.location.workspaceID !== location.workspaceID)
        return yield* SessionRunner.stop("shutdown")

      yield* mcpTools.flush
      const agent = yield* agents.select(session.agent)
      if (!agent.info) return yield* new AgentNotFoundError({ sessionID: session.id, agent: session.agent ?? agent.id })
      // What this step leaves out, read once from every list of rules and the managed rules, so the tool list, the Code
      // Mode catalog, the MCP instructions and the agent and skill listings all answer from one set of rules, and a
      // change made after this applies from the next step. The session was read just above, so it is there.
      const hidden = yield* permission.hidden(session.id, agent.info.id).pipe(Effect.orDie)
      // The session's own tool list: a tool that works only while something is connected to a session (a desktop
      // browser) is offered only to the session it is connected to.
      const tools = yield* registry.snapshot(hidden, session.id)
      // A rule that names a tool Orbit does not know is reported once when no tool has that name, by its id or by the
      // action it asks under, once every configured MCP server has connected or failed: a server still starting may
      // register it. A connected server's tools count before the registry has read them.
      if (config.reportNames !== undefined)
        yield* config.reportNames(
          Effect.gen(function* () {
            const servers = yield* mcp.servers()
            if (servers.some((server) => server.status.status === "pending")) return undefined
            const list = yield* registry.list()
            const connected = yield* mcp.tools()
            return {
              names: new Set([
                ...list.flatMap((tool) => [tool.id, tool.options?.permission ?? tool.id]),
                ...connected.map((tool) => McpTool.name(tool.server, tool.name)),
              ]),
              unstarted: servers
                .filter((server) => server.status.status === "failed" || server.status.status === "needs_auth")
                .map((server) => ({ server: server.name, prefix: `${McpTool.namespace(server.name)}_` })),
            }
          }),
        )
      const offered = (name: string) => tools.definitions.some((definition) => definition.name === name)
      const forkSource = session.fork && (yield* store.get(session.fork.sessionID))
      const main = PromptConfigPlugin.mainThread(session, forkSource || undefined)
      const withInstructions = agent.info.context?.instructions !== false
      const info = agent.info
      // Whether Orbit's own default prompt applies: a subagent has none of it, and an agent whose own prompt, or a system
      // prompt of the person's, takes its place drops it. The memory guide and the tool-results section go with it, so the
      // answer is worked out once (one read of `system_prompt_file`).
      const defaultPrompt =
        main &&
        !info.system &&
        !(yield* PromptConfigPlugin.replaces(fs, location.directory, yield* config.entries(), info))
      const loaded = yield* Effect.all(
        {
          builtins: builtins.load(),
          discovery: discovery.load({ removed: !withInstructions }),
          skills: Effect.gen(function* () {
            // The skill listing is budgeted against the window of the model that runs this request.
            const pinned = session.model && (yield* model.get(session.model.providerID, session.model.id))
            const known = (pinned || (yield* model.default()))?.limit.context
            // A catalog entry with no known window reports 0, which is not a window.
            const contextWindow = known !== undefined && known > 0 ? known : DEFAULT_CONTEXT_WINDOW
            return yield* skillInstructions.load(hidden, { contextWindow, enabled: offered(SkillTool.name) })
          }),
          agents: agentInstructions.load({
            hidden,
            enabled: offered(AgentInstructions.NAME) || offered(WorkflowTool.name),
            agent: agent.info.id,
          }),
          references: referenceInstructions.load(),
          mcp: mcpInstructions.load(hidden),
          entries: entries.load(sessionID),
          // The guide is part of Orbit's base prompt on the main thread, so a subagent goes without it, and so does an agent
          // whose own prompt, or a system prompt of the person's, takes the base's place. The index goes wherever the
          // instruction files do. The block of an agent with a memory scope goes with the agent wherever it runs.
          memory: memory.load({
            sessionID,
            guide: defaultPrompt,
            index: withInstructions,
            agent: { id: info.id, memory: info.memory },
          }),
        },
        { concurrency: "unbounded" },
      )
      // The reply language is for the main thread: a subagent answers its parent, not the person. A fork follows its source.
      const preferences = main ? yield* builtins.preferences() : Instructions.empty
      return {
        session,
        agent: { ...agent, info: agent.info },
        // Ordered from most to least shared across sessions so the baseline stays a reusable
        // prompt-cache prefix: user-level catalog and guidance, then project instructions, then
        // the date and environment, which vary by day and directory, then the git snapshot, which
        // varies by the moment the session began, then the scratchpad, which varies by the session
        // the lineage goes back to. The tool-results section follows, in the reference's section order; it is the same text
        // for every default-prompt main thread with the same setting. The working directories come after it, as they are
        // the session's own and can change while it runs. The entries of the API come last.
        instructions: Instructions.combine([
          // `core/mcp-guidance` and `core/codemode` carry the MCP and deferred-tool deltas. The native deferred-tool
          // source that file-web-tools adds belongs in this group, before the references.
          CodeModeInstructions.make(tools.codeModeCatalog),
          loaded.mcp,
          loaded.references,
          loaded.skills,
          loaded.agents,
          preferences,
          loaded.discovery,
          loaded.memory,
          loaded.builtins,
          vcsInstructions.source(session, { enabled: agent.info.context?.git_status !== false }),
          scratchpad.source(session),
          defaultPrompt ? builtins.toolResults(compaction.clearing) : Instructions.empty,
          directories.source(session),
          loaded.entries,
        ]),
        tools,
      }
    })

    const load = Effect.fn("SessionContext.load")(function* (selection: Selection) {
      const model = yield* resolveModel(selection.session)
      const history = yield* SessionHistory.entriesForRunner(
        db,
        selection.session.id,
        selection.instructions,
        SessionProviderContext.provenance(model) ?? "local",
      )
      return {
        session: selection.session,
        agent: selection.agent,
        model,
        unreasoned: unreasonedFor(selection.session, model),
        initial: history.initial,
        messages: history.entries.map((entry) => entry.message),
        tools: selection.tools,
        outputTokenCap: Config.latest(yield* config.entries(), "output_token_cap"),
      }
    })

    return Service.of({ select, load, resolveModel, unreasoned: unreasonedFor, selectAuxiliary, resolveFallback, request })
  }),
)

/** The window assumed when neither the session's model nor the default model reports one. */
const DEFAULT_CONTEXT_WINDOW = 200_000

/** Variant IDs that minimize reasoning output, in preference order. */
const MINIMAL_REASONING_VARIANTS = ["none", "minimal", "low"].map((id) => Model.VariantID.make(id))

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    AgentInstructions.node,
    Config.node,
    SessionCompaction.node,
    Model.node,
    Database.node,
    FSUtil.node,
    InstructionBuiltIns.node,
    InstructionDiscovery.node,
    InstructionEntry.node,
    Location.node,
    McpInstructions.node,
    McpTool.node,
    Mcp.node,
    Permission.node,
    MemoryInstructions.node,
    ReferenceInstructions.node,
    SessionRunnerModel.node,
    SessionModelRequest.node,
    SessionScratchpad.node,
    SessionStore.node,
    SkillInstructions.node,
    Tool.node,
    VcsInstructions.node,
    WorkingDirectories.node,
  ],
})
