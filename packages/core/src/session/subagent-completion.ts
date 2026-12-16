export * as SubagentCompletion from "./subagent-completion.js"

import { Effect } from "effect"
import type { Job } from "../job.js"
import type { Session } from "../session.js"
import type { SessionMessage } from "./message.js"
import { ModelText } from "./model-text.js"

export const NO_TEXT = ModelText.orbit`Subagent completed without a text response.`

export function text(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return (
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("") || NO_TEXT
  )
}

export const deliver = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "notice">,
  jobs: Pick<Job.Interface, "completeBackground">,
  input: Pick<Job.Info, "status" | "output" | "error" | "notificationID"> & {
    recovery: Extract<Job.Recovery, { kind: "subagent" }>
    resume?: boolean
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  const text =
    input.status === "completed"
      ? input.output === undefined
        ? NO_TEXT
        : ModelText.block("session", input.output)
      : input.status === "error"
        ? input.error === undefined
          ? ModelText.orbit`Subagent failed`
          : ModelText.block("session", input.error)
        : ModelText.orbit`Subagent cancelled`
  yield* sessions.notice({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    ...(input.resume === false ? { resume: false } : {}),
    description: recovery.description,
    text: ModelText.orbit`<subagent sessionID="${ModelText.block("session", recovery.childSessionID, "line")}" state="${ModelText.block("session", input.status, "line")}" description="${ModelText.block("session", recovery.description, "line")}">\n${text}\n</subagent>`,
    metadata: { source: "subagent", childID: recovery.childSessionID, agent: recovery.agent, state: input.status },
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
})
