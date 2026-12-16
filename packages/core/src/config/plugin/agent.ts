export * as ConfigAgentPlugin from "./agent.js"

import { define } from "@orbit/plugin/effect/plugin"
import { Document, type Directory, type Entry } from "@orbit/schema/config"
import path from "path"
import { Effect, PubSub, Stream, type Types } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { ConfigTrust } from "../trust.js"
import { FSUtil } from "@orbit/util/fs-util"
import { plain } from "@orbit/util/plain"
import { Global } from "@orbit/util/global"
import { Permission } from "../../permission.js"
import { ManagedPolicy } from "../../managed-policy.js"
import { ManagedSettings } from "../../managed-settings.js"
import { ProjectTrust } from "../../project-trust.js"
import { ConfigPermissionExpand } from "../expand-permissions.js"
import { AgentFile } from "./agent-file.js"
import { PlanMode } from "../../plan-mode.js"
import { GUIDANCE_SLOT } from "../../plugin/prompt-config.js"
import { ReminderText } from "../../session/reminder-text.js"
import { ToolNames } from "../../tool/names.js"
import { MemoryStore } from "../../memory/store.js"

// Keep in sync with the scan patterns and the name-strip regex in agent-file.ts.
const sourceDirectories = ["agent", "agents", "mode", "modes"] as const

// The tools an agent with a memory scope reaches its memory with, in the order they are added to its allow list.
const MEMORY_TOOLS = ["Write", "Edit", "Read"]

export const Plugin = define({
  id: "orbit.config.agent",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const trust = yield* ProjectTrust.Service
    const managed = yield* ManagedPolicy.Service
    // The transform below is synchronous; run its log lines with this plugin's services so they reach the configured logger.
    const runSync = Effect.runSyncWith(yield* Effect.context<never>())
    // The documents that come from a file under agent/ or agents/, which define an agent instead of tuning it.
    const definitions = new WeakSet<Document>()
    // What the agent files reported, so a reload of an unchanged file reports nothing new.
    const reported = new Set<string>()
    const loadEntry = Effect.fnUntraced(function* (entry: Entry, held: AgentFile.Held[]) {
      if (entry.type === "document") return [entry]
      if (entry.type !== "directory") return []
      // Until the folder is trusted, a file that a link leads out of it is not the repository's to define an agent with.
      const documents = yield* AgentFile.load(fs, entry.path, (file) => trust.supplies(entry, file), reported, held)
      return documents.map((document) => {
        const inherited = inherit(entry, document)
        if (document.path !== undefined && AgentFile.defines(entry.path, document.path)) definitions.add(inherited)
        return inherited
      })
    })
    // A note about a rule whose tool Orbit does not know waits in the config until the tools are known, and is then
    // logged once, as every other note is.
    const load = Effect.fn("ConfigAgentPlugin.load")(function* () {
      const held: AgentFile.Held[] = []
      const documents = yield* Effect.forEach(yield* config.entries(), (entry) => loadEntry(entry, held))
      if (config.holdNames !== undefined)
        yield* config.holdNames(
          "agent files",
          held.map((item) => ({
            tool: item.tool,
            report: (note = "") =>
              Effect.suspend(() => {
                if (reported.has(item.note)) return Effect.void
                reported.add(item.note)
                return Effect.logWarning(plain(item.note + note))
              }),
          })),
        )
      return documents.flat()
    })
    const loaded = { documents: [] as Document[] }
    const reload = load().pipe(
      Effect.tap((documents) => Effect.sync(() => (loaded.documents = documents))),
      Effect.andThen(ctx.agent.reload()),
    )
    // One trigger feed serializes reloads and shares one debounce window;
    // subscribing before the initial scan means updates racing the scan still
    // trigger a rebuild. Each source is subscribed eagerly on its own fiber
    // (Stream.merge and Stream.debounce both open upstream a fiber hop later)
    // so no update slips through while the debounce starts its pull.
    const changes = yield* PubSub.sliding<void>(1)
    const notify = () => PubSub.publish(changes, undefined)
    yield* config.changes().pipe(
      Stream.filterEffect((update) => Effect.map(config.entries(), (entries) => isAgentSource(entries, update.path))),
      Stream.runForEach(notify),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* ctx.event.subscribe().pipe(
      Stream.filter((event) => event.type === "config.updated"),
      Stream.runForEach(notify),
      Effect.forkScoped({ startImmediately: true }),
    )
    const updates = yield* PubSub.subscribe(changes)
    yield* Stream.fromSubscription(updates).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    loaded.documents = yield* load()
    yield* ctx.agent.transform((editor) => {
      // Managed rules are enforced from ManagedPolicy (Permission.evaluateInput), not by copying them into agents, so a
      // managed document adds none. Under managed_permissions_only no document adds any: the agents keep only their
      // built-in rules.
      const only = managed.current().restrictions.managed_permissions_only === true
      // Each document's rules carry where they were read from, so `Permission` decides them as one list per document.
      const permissions = loaded.documents.flatMap((document, index) =>
        document.scope === "managed" || only
          ? []
          : ManagedSettings.withOrigin(
              ConfigPermissionExpand.expandPermissions(document.info.permissions ?? [], global.home),
              origin("config", document, index),
            ),
      )
      const configuredDefault = Config.latest(loaded.documents, "default_agent")
      if (configuredDefault !== undefined) editor.default(Agent.ID.make(configuredDefault))
      for (const current of editor.list()) {
        editor.update(current.id, (agent) => agent.permissions.push(...permissions))
      }

      // A project document comes before the flag and managed ones, so an agent that only one of those defines does not
      // exist yet when the folder's entry is read. Whether the agent is the folder's own is therefore decided up front:
      // it is not when a trusted source names it anywhere, as an agent that exists now or as an entry of a trusted
      // document or file that does not switch it off.
      const named = new Set([
        ...editor.list().map((agent) => agent.id),
        ...loaded.documents
          .filter((document) => document.trusted !== false)
          .flatMap((document) =>
            Object.entries(document.info.agents ?? {}).flatMap(([id, item]) => (item.disabled ? [] : [Agent.ID.make(id)])),
          ),
      ])
      // An untrusted entry that is held back still creates the agent when it comes first, without saying where the agent
      // came from. The first entry after it that is not held back records that, as if it had created the agent.
      const unowned = new Set<Agent.ID>()

      for (const [index, document] of loaded.documents.entries()) {
        for (const [id, item] of Object.entries(document.info.agents ?? {})) {
          const agentID = Agent.ID.make(id)
          if (item.disabled) {
            editor.remove(agentID)
            continue
          }

          // A file under agent/ or agents/ is a definition: it replaces what an earlier entry made of the same agent, and
          // nothing of that survives, its rules included. Everything else tunes the agent that is there. Plan keeps the
          // rules that Plan mode puts on it, so a file for it tunes, as a file under mode/ does.
          const defines = definitions.has(document)
          // Replacing starts again from a default that allows everything, so a folder that is not trusted may not do it
          // to an agent that exists or that a trusted source names (it could turn the read-only explore agent into one
          // that edits), and it is not allowed to tune one either. It may still define an agent that is new.
          if (defines && document.trusted === false && (editor.get(agentID) !== undefined || named.has(agentID))) continue
          const replaces = defines && document.trusted !== false && agentID !== PlanMode.agent
          if (replaces) editor.remove(agentID)
          const exists = editor.get(agentID) !== undefined
          const held = document.trusted === false && (exists || named.has(agentID))
          const skipped = held
            ? (["system", "description", "initial_prompt"] as const).filter(
                (field) => item[field] !== undefined && item[field].trim() !== "",
              )
            : []
          if (skipped.length > 0)
            runSync(
              Effect.logInfo("untrusted agent entry text held back", { agent: id, path: document.path, fields: skipped }),
            )
          if (held && !exists) unowned.add(agentID)
          const claims = !held && (unowned.delete(agentID) || !exists)
          editor.update(agentID, (agent) => {
            if (!exists) agent.permissions.push(...permissions)
            if (claims) {
              agent.source = {
                scope: document.scope ?? "user",
                ...(document.path === undefined ? {} : { path: document.path }),
              }
              // Any agent in a file can be started as a subagent and can also run as the main agent.
              if (defines && document.trusted !== false) agent.mode = "all"
            }
            if (typeof item.model === "string") {
              agent.modelTier = item.model
              delete agent.model
            }
            if (typeof item.model === "object") {
              agent.model = {
                id: item.model.model,
                providerID: item.model.providerID,
                ...(item.model.variant === undefined ? {} : { variant: item.model.variant }),
              }
              delete agent.modelTier
            }
            if (item.effort !== undefined) agent.effort = item.effort
            if (item.tools !== undefined || item.disallowed_tools !== undefined) {
              const tools = { ...agent.tools }
              // A `*` in the allow list means every tool, which is the same as no list. In the deny list it means every tool.
              if (item.tools !== undefined && item.tools.includes("*")) delete tools.allow
              else if (item.tools !== undefined) tools.allow = [...item.tools]
              // A folder that is not trusted may only add to a deny list that is there: replacing it could clear the
              // person's own denies. A trusted document replaces it, as it does the rest of the entry.
              if (item.disallowed_tools !== undefined)
                tools.deny =
                  document.trusted === false
                    ? [...new Set([...(tools.deny ?? []), ...item.disallowed_tools])]
                    : [...item.disallowed_tools]
              agent.tools = tools
            }
            if (item.permission_mode !== undefined) agent.permissionMode = item.permission_mode
            if (item.mcp_servers !== undefined) agent.mcpServers = mutable(item.mcp_servers)
            if (item.hooks !== undefined) agent.hooks = mutable(item.hooks)
            if (item.skills !== undefined) agent.skills = [...item.skills]
            if (
              item.initial_prompt !== undefined &&
              item.initial_prompt.trim() !== "" &&
              !held
            )
              agent.initialPrompt = item.initial_prompt
            if (item.memory !== undefined) agent.memory = item.memory
            if (item.background === true) agent.background = true
            if (item.background === false) delete agent.background
            if (item.isolation !== undefined) agent.isolation = item.isolation
            if (item.context !== undefined) agent.context = { ...agent.context, ...item.context }
            if (item.request !== undefined) {
              Object.assign(agent.request.headers, item.request.headers ?? {})
              Object.assign(agent.request.body, item.request.body ?? {})
            }
            // An agent's own prompt makes a session skip the person's `system_prompt`, and its description and first
            // message are text the model reads, so a folder that is not trusted may write them only for an agent that
            // no trusted source names.
            if (item.system !== undefined && !held) {
              // Escape the prompt here because title requests use it as stored, as do sessions if SubagentPromptPlugin
              // fails. Check both sides together because the guidance slot can be empty (class 9).
              const pieces = item.system.split(GUIDANCE_SLOT)
              agent.system = ReminderText.neutralizeParts(pieces).join(GUIDANCE_SLOT)
            }
            if (item.description !== undefined && !held)
              agent.description = item.description
            if (item.mode !== undefined) agent.mode = item.mode
            if (item.hidden !== undefined) agent.hidden = item.hidden
            if (item.color !== undefined) agent.color = item.color
            if (item.steps !== undefined || item.max_turns !== undefined) agent.steps = item.steps ?? item.max_turns
            if (item.permissions !== undefined && document.scope !== "managed" && !only) {
              agent.permissions.push(
                ...ManagedSettings.withOrigin(
                  ConfigPermissionExpand.expandPermissions(item.permissions, global.home),
                  origin("agent", document, index),
                ),
              )
            }
          })
        }
      }

      // An agent with a memory scope reaches its memory with the file tools, so while memory is on, a list of allowed
      // tools gains Write, Edit and Read where they are missing, in that order, as the reference does. This runs after
      // every document, so a list from one document and a scope from a later one combine. The deny list stays as written.
      if (!MemoryStore.enabled(process.env, loaded.documents)) return
      for (const current of editor.list()) {
        const allow = current.tools?.allow
        if (current.memory === undefined || allow === undefined) continue
        const missing = MEMORY_TOOLS.filter((tool) => !allow.some((name) => ToolNames.canonical(name) === tool))
        if (missing.length > 0)
          editor.update(current.id, (agent) => {
            agent.tools = { ...agent.tools, allow: [...allow, ...missing] }
          })
      }
    })
  }),
})

// Where a document's rules came from. Whatever origin a rule of the document claims is dropped for this one (class 8).
// A document read from no file (a well-known remote one, inline flag content) is named by its place in the load
// (`index`), so two such documents of one scope stay two lists of rules and neither lifts the other's deny or ask.
function origin(source: "config" | "agent", document: Document, index: number): Permission.Origin {
  const scope = document.scope ?? "user"
  return { source, scope, document: document.path ?? `(${scope} document ${index + 1})` }
}

// A copy the transform may edit: the document it came from stays as it was read.
function mutable<A>(value: A) {
  return structuredClone(value) as Types.DeepMutable<A>
}

// Matches anything at or under <root>/{agent,agents,mode,modes}. No file-suffix
// check: directory-level events such as renames carry no per-file paths.
function isAgentSource(entries: Entry[], file: string) {
  return entries.some(
    (entry) =>
      entry.type === "directory" &&
      sourceDirectories.some((name) => FSUtil.contains(path.join(entry.path, name), file)),
  )
}

// An agent file takes the scope of the directory that holds it. While that directory's folder is untrusted it is cut down
// like the documents of the folder: its prompt and what only describes the agent stay, and its request overrides and
// every allow or ask rule go, so a repository cannot widen what an agent may do.
function inherit(entry: Directory, document: Document) {
  if (entry.trusted !== false) return new Document({ ...document, scope: entry.scope })
  // An agent names no paths, so what matters about the place is only the folder it belongs to.
  const sanitized = ConfigTrust.sanitize(document.info, {
    roots: [ConfigTrust.holder(entry.path)],
    directory: entry.path,
  })
  return new Document({
    ...document,
    scope: entry.scope,
    trusted: false,
    withheld: sanitized.withheld,
    info: sanitized.info,
  })
}
