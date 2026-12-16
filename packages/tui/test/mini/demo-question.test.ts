import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Question } from "@orbit/schema/question"
import { createRunDemo } from "../../src/mini/demo"
import type { MiniFormRequest } from "../../src/mini/types"
import { createFooterApiFixture } from "./fixture/footer-api"

// The demo's question calls are the question tool's own shape: a question that lets the user combine options says so
// with `multiSelect`, the field the tool reads, and the demo's form draws exactly that question as a multiselect.
test.each(["/fmt question", "/form question"])("%s sends questions whose multiSelect the tool reads", async (command) => {
  const footer = createFooterApiFixture()
  const demo = createRunDemo({ sessionID: "ses_demo", thinking: false, footer: footer.api })
  expect(await demo.prompt({ text: command, parts: [] })).toBe(true)
  const call = footer.commits.find((commit) => commit.kind === "tool" && commit.tool === "question")
  const questions = Schema.decodeUnknownSync(Schema.Struct({ questions: Schema.Array(Question.Prompt) }))(
    call?.part?.state.input,
  ).questions
  expect(questions.map((question) => question.multiSelect)).toEqual([false, true])
  if (command === "/fmt question") return
  const view = footer.events.findLast((event) => event.type === "stream.view")
  const fields = (view?.type === "stream.view" && view.view.type === "form" ? view.view.request : undefined) as
    | MiniFormRequest
    | undefined
  expect(fields?.fields.map((field) => field.type)).toEqual(
    questions.map((question) => (question.multiSelect ? "multiselect" : "string")),
  )
})
