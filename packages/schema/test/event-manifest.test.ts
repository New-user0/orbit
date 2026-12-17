import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import {
  Agent,
  Config,
  Credential,
  FileSystem,
  Form,
  Integration,
  Permission,
  PersistentPty,
  Project,
  Reference,
  Session,
  Trust,
  Workspace,
} from "../src/index.js"
import { EventManifest } from "../src/event-manifest.js"
import { FileSystemV1 } from "../src/filesystem-v1.js"
import { IdeEvent } from "../src/ide-event.js"
import { McpEvent } from "../src/mcp-event.js"
import { SessionEvent } from "../src/session-event.js"
import { SessionID } from "../src/session-id.js"
import { SessionMessage } from "../src/session-message.js"
import { AbsolutePath } from "../src/schema.js"
import { WorkspaceEvent } from "../src/workspace-event.js"

describe("public event manifest", () => {
  test("owns the complete public event surface", () => {
    expect(EventManifest.ServerDefinitions).toContain(Agent.Event.Updated)
    expect(EventManifest.ServerDefinitions.filter((definition) => definition.type === "agent.updated")).toEqual([
      Agent.Event.Updated,
    ])
    expect(EventManifest.Definitions).toContain(Agent.Event.Updated)
    expect(EventManifest.Definitions.filter((definition) => definition.type === "agent.updated")).toEqual([
      Agent.Event.Updated,
    ])
    expect(Array.from(EventManifest.Latest.keys())).toEqual(
      Array.from(new Set(EventManifest.Definitions.map((definition) => definition.type))),
    )
    expect(EventManifest.Latest.get("agent.updated")).toBe(Agent.Event.Updated)
    expect(EventManifest.Server.get("mcp.status.changed")).toBe(McpEvent.StatusChanged)
    expect(EventManifest.Server.get("mcp.resources.changed")).toBe(McpEvent.ResourcesChanged)
    expect(EventManifest.Server.get("session.created")).toBe(SessionEvent.Created)
    expect(EventManifest.Server.get("session.deleted")).toBe(SessionEvent.Deleted)
    expect(EventManifest.Server.get("project.updated")).toBe(Project.Event.Updated)
    expect(EventManifest.Server.has("mcp.tools.changed")).toBe(false)
    expect(EventManifest.Server.has("question.asked")).toBe(false)
    expect(EventManifest.Server.has("question.replied")).toBe(false)
    expect(EventManifest.Server.has("question.rejected")).toBe(false)
    expect(Agent.Event.Updated.durable).toBeUndefined()
    expect(EventManifest.Durable.has("agent.updated")).toBe(false)
  })

  test("uses canonical definitions for current public events", () => {
    expect(Session.Event).toBe(SessionEvent)
    expect(Session.Event.Definitions).toBe(SessionEvent.Definitions)
    expect(Workspace.Event).toBe(WorkspaceEvent)
    expect(Workspace.Event.Definitions).toBe(WorkspaceEvent.Definitions)
    expect(EventManifest.Latest.get("session.step.ended")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Latest.get("agent.updated")).toBe(Agent.Event.Updated)
    expect(EventManifest.Latest.get("project.updated")).toBe(Project.Event.Updated)
    expect(Agent.Event.Definitions).toEqual([Agent.Event.Updated])
    expect(Credential.Event.Definitions).toEqual([Credential.Event.Updated, Credential.Event.Switched])
    expect(Project.Event.Definitions).toEqual([Project.Event.Updated])
    expect(Config.Event.Definitions).toEqual([Config.Event.Updated])
    expect(FileSystem.Event.Definitions).toEqual([FileSystem.Event.Changed])
    expect(FileSystemV1.Event.Definitions).toEqual([FileSystemV1.Event.Edited])
    expect(Integration.Event.Definitions).toEqual([Integration.Event.Updated])
    expect(Permission.Event.Definitions).toEqual([Permission.Event.Asked, Permission.Event.Replied])
    expect(PersistentPty.Event.Definitions).toEqual([PersistentPty.Event.Added, PersistentPty.Event.Removed])
    expect(Form.Event.Definitions).toEqual([Form.Event.Created, Form.Event.Replied, Form.Event.Cancelled])
    expect(Reference.Event.Definitions).toEqual([Reference.Event.Updated])
    expect(McpEvent.Definitions).toEqual([McpEvent.ToolsChanged, McpEvent.ResourcesChanged, McpEvent.StatusChanged])
    expect(EventManifest.Latest.has("mcp.browser.open.failed")).toBe(false)
    expect(EventManifest.Latest.has("ide.installed")).toBe(false)
    expect(IdeEvent.Definitions).toEqual([IdeEvent.Installed])
    expect(EventManifest.Durable.get("session.step.ended.1")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Durable.has("session.step.ended.2")).toBe(false)
  })

  test("keeps credential events public, canonical, and ephemeral", () => {
    const credentialID = Credential.ID.make("cred_test")
    const integrationID = Integration.ID.make("integration_test")

    for (const definition of Credential.Event.Definitions) {
      expect(EventManifest.ServerDefinitions).toContain(definition)
      expect(EventManifest.Definitions).toContain(definition)
      expect(EventManifest.Server.get(definition.type)).toBe(definition)
      expect(EventManifest.Latest.get(definition.type)).toBe(definition)
      expect(definition.durability).toBe("ephemeral")
      expect(EventManifest.Durable.has(definition.type)).toBe(false)
    }

    expect(Credential.Event.Updated.data.make({})).toEqual({})
    expect(Credential.Event.Switched.data.make({ integrationID, credentialID })).toEqual({
      integrationID,
      credentialID,
    })
    expect(Credential.Event.Switched.data.make({ integrationID, credentialID: null })).toEqual({
      integrationID,
      credentialID: null,
    })
    expect(EventManifest.Server.has("credential.created")).toBe(false)
    expect(EventManifest.Server.has("credential.activated")).toBe(false)
    expect(EventManifest.Server.has("credential.deleted")).toBe(false)
    expect(EventManifest.Server.has("integration.connection.updated")).toBe(false)
    expect(EventManifest.Latest.has("integration.connection.updated")).toBe(false)
  })

  test("keeps the workspace trust event public, canonical, and ephemeral", () => {
    expect(Trust.Event.Definitions).toEqual([Trust.Event.Updated])
    expect(EventManifest.ServerDefinitions).toContain(Trust.Event.Updated)
    expect(EventManifest.Definitions).toContain(Trust.Event.Updated)
    expect(EventManifest.ServerDefinitions.filter((definition) => definition.type === "trust.updated")).toEqual([
      Trust.Event.Updated,
    ])
    expect(EventManifest.Server.get("trust.updated")).toBe(Trust.Event.Updated)
    expect(EventManifest.Latest.get("trust.updated")).toBe(Trust.Event.Updated)
    expect(Trust.Event.Updated.durability).toBe("ephemeral")
    expect(EventManifest.Durable.has("trust.updated")).toBe(false)
    const directory = AbsolutePath.make("/repo")
    expect(Trust.Event.Updated.data.make({ directory, trusted: true })).toEqual({ directory, trusted: true })
  })

  test("derives durable definitions from explicit definition durability", () => {
    expect(Array.from(EventManifest.Durable.keys()).toSorted()).toEqual(
      [
        "session.created.1",
        "session.deleted.2",
        "session.agent.selected.1",
        "session.model.selected.1",
        "session.moved.1",
        "session.renamed.1",
        "session.metadata.updated.1",
        "session.permissions.1",
        "session.permission.mode.selected.1",
        "session.directories.updated.1",
        "session.viewed.1",
        "session.message.content.updated.1",
        "session.usage.recorded.1",
        "session.side_query.recorded.1",
        "session.call.sent.1",
        "session.call.ended.1",
        "session.forked.2",
        "session.inbox.delivered.1",
        "session.inbox.enqueued.1",
        "session.inbox.cancelled.1",
        "session.inbox.delivery.changed.1",
        "session.execution.started.1",
        "session.execution.succeeded.1",
        "session.execution.failed.1",
        "session.execution.interrupted.1",
        "session.instructions.updated.2",
        "session.synthetic.1",
        "session.recap.recorded.1",
        "session.context.cleared.1",
        "session.skill.activated.1",
        "session.shell.started.1",
        "session.shell.ended.1",
        "session.step.started.1",
        "session.step.streamed.1",
        "session.step.ended.1",
        "session.step.failed.1",
        "session.text.started.1",
        "session.text.ended.1",
        "session.tool.input.started.1",
        "session.tool.input.ended.1",
        "session.tool.called.1",
        "session.tool.success.2",
        "session.tool.failed.2",
        "session.tool.overridden.1",
        "session.reasoning.started.1",
        "session.reasoning.ended.1",
        "session.retry.scheduled.1",
        "session.compaction.started.1",
        "session.compaction.ended.1",
        "session.compaction.failed.1",
        "session.revert.staged.1",
        "session.revert.cleared.1",
        "session.revert.committed.1",
        "worktree.resolved.1",
      ].toSorted(),
    )
    expect(SessionEvent.DurableDefinitions).toEqual([
      ...SessionEvent.Definitions.filter((definition) => definition.durability === "durable"),
      SessionEvent.UsageRecorded,
      SessionEvent.SideQueryRecorded,
      SessionEvent.CallSent,
      SessionEvent.CallEnded,
      SessionEvent.MessageContentUpdated,
      SessionEvent.Tool.Overridden,
    ])
    expect(SessionEvent.UsageRecorded.durability).toBe("durable")
    expect(EventManifest.Durable.get("session.usage.recorded.1")).toBe(SessionEvent.UsageRecorded)
    expect(SessionEvent.Definitions).not.toContain(SessionEvent.UsageRecorded)
    expect(EventManifest.Definitions).not.toContain(SessionEvent.UsageRecorded)
    expect(EventManifest.ServerDefinitions).not.toContain(SessionEvent.UsageRecorded)
    expect(EventManifest.Latest.has("session.usage.recorded")).toBe(false)
    expect(SessionEvent.SideQueryRecorded.durability).toBe("durable")
    expect(EventManifest.Durable.get("session.side_query.recorded.1")).toBe(SessionEvent.SideQueryRecorded)
    expect(SessionEvent.Definitions).not.toContain(SessionEvent.SideQueryRecorded)
    expect(EventManifest.Definitions).not.toContain(SessionEvent.SideQueryRecorded)
    // A call's mark is internal too: it never reaches a client's event stream.
    for (const definition of [SessionEvent.CallSent, SessionEvent.CallEnded]) {
      expect(definition.durability).toBe("durable")
      expect(SessionEvent.Definitions).not.toContain(definition)
      expect(EventManifest.Definitions).not.toContain(definition)
    }
    // The v1 usage event keeps its source literals, so a service that predates side queries still decodes its rows.
    expect(SessionEvent.UsageRecorded.data.fields.source.members.map((member) => member.literal)).toEqual([
      "title",
      "compaction",
    ])
    expect(SessionEvent.UsageUpdated.durability).toBe("ephemeral")
    expect(SessionEvent.Compaction.Delta.durability).toBe("ephemeral")
    expect(SessionEvent.Tool.Progress.durability).toBe("ephemeral")
    expect(EventManifest.Server.get("session.tool.progress")).toBe(SessionEvent.Tool.Progress)
    expect(EventManifest.Durable.has("session.compaction.delta.1")).toBe(false)
    expect(EventManifest.ServerDefinitions).toContain(SessionEvent.UsageUpdated)
    expect(EventManifest.Definitions.every((definition) => definition.durability !== undefined)).toBe(true)
  })

  test("uses the current Session skill event as durable version 1", () => {
    expect(EventManifest.Durable.get("session.skill.activated.1")).toBe(SessionEvent.Skill.Activated)
    expect(EventManifest.Latest.get("session.skill.activated")).toBe(SessionEvent.Skill.Activated)
  })

  test("keeps simplified session fragment and tool payloads on durable version 1", () => {
    const sessionID = SessionID.make("ses_test")
    const assistantMessageID = SessionMessage.ID.make("msg_test")
    const text = SessionEvent.Text.Started.data.make({ sessionID, assistantMessageID, ordinal: 0 })
    const reasoning = SessionEvent.Reasoning.Ended.data.make({
      sessionID,
      assistantMessageID,
      ordinal: 0,
      text: "thought",
      state: { signature: "sig" },
    })
    const tool = SessionEvent.Tool.Called.data.make({
      sessionID,
      assistantMessageID,
      id: "call_test",
      input: {},
      executed: true,
      state: { itemId: "item_test" },
    })

    expect(text).not.toHaveProperty("textID")
    expect(reasoning).not.toHaveProperty("reasoningID")
    expect(reasoning).not.toHaveProperty("providerMetadata")
    expect(tool).not.toHaveProperty("tool")
    expect(tool).not.toHaveProperty("provider")
    expect(SessionEvent.Text.Started.durable?.version).toBe(1)
    expect(SessionEvent.Tool.Called.durable?.version).toBe(1)
  })

  test("keeps current session deletion minimal", () => {
    const sessionID = SessionID.make("ses_test")

    expect(SessionEvent.Deleted.data.make({ sessionID })).toEqual({ sessionID })
    expect(SessionEvent.Deleted.durable?.version).toBe(2)
  })

  test("accepts an optional epoch baseline on a fork and stays on version 2", () => {
    const base = {
      sessionID: "ses_fork",
      parentID: "ses_parent",
      boundary: { type: "through", messageID: "msg_boundary" },
    }
    const hash = "0".repeat(64)
    const decode = Schema.decodeUnknownSync(SessionEvent.Forked.data)
    expect(decode(base)).not.toHaveProperty("baseline")
    expect(decode({ ...base, instructions: { "test/context": hash }, baseline: { "test/context": hash } })).toMatchObject({
      baseline: { "test/context": hash },
    })
    expect(SessionEvent.Forked.durable?.version).toBe(2)
  })
})
