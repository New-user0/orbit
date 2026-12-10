import { expect, test, setDefaultTimeout } from "bun:test"
import { Effect } from "effect"
import { LLMEvent } from "@orbit/ai"
import { Agent } from "@orbit/core/agent"
import { Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { Session } from "@orbit/core/session"
import { SessionEvent } from "@orbit/core/session/event"
import { SessionMessage } from "@orbit/core/session/message"
import { createLLMEventPublisher } from "@orbit/core/session/runner/publish-llm-event"
import { Event } from "@orbit/schema/event"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// A tool-error event names its failure with a code from `Tool.ErrorCode`: a call to a tool the
// registry does not hold is `tool.unknown`, and any other failure falls back to `tool.execution`.
test.each([
  { name: "missing", message: "Unknown tool: missing", type: "tool.unknown" },
  { name: "missing", message: "Unknown tool: other", type: "tool.execution" },
  { name: "Write", message: "Denied", type: "tool.execution" },
])("a tool error with message $message fails the call as $type", async (row) => {
  const failed: unknown[] = []
  const publisher = createLLMEventPublisher(
    {
      publish: (definition, data) =>
        Effect.sync(() => {
          if (definition.type === SessionEvent.Tool.Failed.type) failed.push(data)
          return { id: Event.ID.create(), type: definition.type, data } as Event.Payload<typeof definition>
        }),
    },
    {
      sessionID: Session.ID.make("ses_tool_error_code_test"),
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("model"), providerID: Provider.ID.orbit },
      providerMetadataKey: "openai",
      started: 0,
      assistantMessageID: SessionMessage.ID.create(),
    },
  )
  await Effect.runPromise(publisher.publish(LLMEvent.toolCall({ id: "call-error", name: row.name, input: {} })))
  await Effect.runPromise(publisher.publish(LLMEvent.toolError({ id: "call-error", name: row.name, message: row.message })))
  expect(failed).toMatchObject([{ id: "call-error", error: { type: row.type, message: row.message } }])
})
