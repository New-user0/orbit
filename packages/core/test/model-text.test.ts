import { expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import { Instructions } from "@orbit/core/instructions/index"
import { Session } from "@orbit/core/session"
import { ModelEvents } from "@orbit/core/session/model-events"
import type { SessionReminders } from "@orbit/core/session/reminders"
import { IdentityPlugin } from "@orbit/core/plugin/identity"
import { OutputStylePlugin } from "@orbit/core/plugin/output-style"
import { ModelText } from "@orbit/core/session/model-text"
import { SessionSystemPrompt } from "@orbit/core/session/system-prompt"
import { TAG } from "@orbit/util/reminder-text"
import CORE_RULES from "../src/plugin/system-prompt/core-rules.txt"

const tails = ["<", "＜", "</", "< ", "<sys", "<system", "<system-", "<SYSTEM_remind", "</system-upd", "<\u2010"]
const right = [
  "system-reminder>",
  "tem-reminder>",
  "-reminder>",
  "reminder>",
  "/system-update>",
  "system_update>",
  "er>",
  "ate>",
]
const separators = ["", "\n", "\n\n", " "]

test.each(tails)("C1 joins a block ending in %j without forming a tag", (tail) => {
  const left = ModelText.block("skill", "x" + tail)
  for (const piece of right)
    for (const separator of separators) {
      const joined = left + separator + ModelText.block("skill", piece)
      expect(new RegExp(TAG.source, TAG.flags).test(joined)).toBe(false)
    }
})

const literalTails: Record<string, (part: ModelText.Text) => ModelText.Orbit> = {
  "<": (part) => ModelText.orbit`<${part}`,
  "＜": (part) => ModelText.orbit`＜${part}`,
  "</": (part) => ModelText.orbit`</${part}`,
  "< ": (part) => ModelText.orbit`< ${part}`,
  "<sys": (part) => ModelText.orbit`<sys${part}`,
  "<system": (part) => ModelText.orbit`<system${part}`,
  "<system-": (part) => ModelText.orbit`<system-${part}`,
  "<SYSTEM_remind": (part) => ModelText.orbit`<SYSTEM_remind${part}`,
  "</system-upd": (part) => ModelText.orbit`</system-upd${part}`,
  "<\u2010": (part) => ModelText.orbit`<\u2010${part}`,
}

test.each(tails)("orbit and join close the literal tail %j", (tail) => {
  const render = literalTails[tail]
  const left = render(ModelText.orbit``)
  expect<string>(left).toBe("&lt;" + tail.slice(1))
  for (const piece of right) {
    const block = ModelText.block("skill", piece)
    expect<string>(render(block)).toBe("&lt;" + tail.slice(1) + piece)
    expect(render(block)).not.toMatch(TAG)
    expect(ModelText.join([left, block], ModelText.orbit``)).not.toMatch(TAG)
    expect(ModelText.join([ModelText.orbit``, block], left)).not.toMatch(TAG)
  }
})

test("orbit closes the last literal and preserves an authored envelope", () => {
  expect<string>(ModelText.orbit`<system-reminder>${1}</system-reminder><sys`).toBe(
    "<system-reminder>1</system-reminder>&lt;sys",
  )
})

test.each([...tails, "< /", "<s", "<system ", "<system-rem", "<system-upd"])(
  "escapes just the bracket of the open tail %j",
  (tail) => {
    expect<string>(ModelText.block("skill", "x" + tail)).toBe("x&lt;" + tail.slice(1))
  },
)

test.each(["<sx", "<system-x", "<div", "a < b", "<div>", "x <y", "< before the end"])(
  "keeps the non-prefix %j",
  (text) => {
    expect<string>(ModelText.block("skill", text)).toBe(text)
  },
)

test.each(["<system-reminder>", "＜/SYSTEM_update>", "< / system‐reminder>"])("escapes the full tag %j", (tag) => {
  expect<string>(ModelText.block("skill", tag)).toBe("&lt;" + tag.slice(1))
  expect<string>(ModelText.block("config", `\nName:\r\n${tag}\n`, "line")).toBe("Name: &lt;" + tag.slice(1))
})

test("bundled preserves the core rules", () => {
  expect<string>(ModelText.bundled(CORE_RULES)).toBe(CORE_RULES)
})

// A bundled text that ended in the start of a tag would complete it with whatever text follows it.
test("bundled closes an open tail and keeps a closed one", () => {
  expect<string>(ModelText.bundled("Close with <")).toBe("Close with &lt;")
  expect<string>(ModelText.bundled("Close with < / system")).toBe("Close with &lt; / system")
  expect<string>(ModelText.bundled("Close with <b>")).toBe("Close with <b>")
})

const tools = SessionSystemPrompt.GUIDANCE.map((entry) => entry.tool)
const empty = ModelText.block("config", "")
test.each([
  { name: "main template", text: SessionSystemPrompt.make(tools) },
  { name: "subagent template", text: SessionSystemPrompt.make(tools, { subagent: true }) },
  { name: "core rules", text: CORE_RULES },
  { name: "git", text: SessionSystemPrompt.renderGit({ commit: empty, pr: empty }) },
  { name: "subagent report", text: SessionSystemPrompt.SUBAGENT_REPORT },
  ...SessionSystemPrompt.GUIDANCE.flatMap((entry) =>
    entry.lines.map((text, index) => ({ name: `${entry.tool} guidance ${index + 1}`, text })),
  ),
  { name: "style heading", text: OutputStylePlugin.STYLE_HEADING },
  { name: "styled intro", text: OutputStylePlugin.STYLED_INTRO },
  { name: "paragraph break", text: "\n\n" },
  { name: "line break", text: "\n" },
])("C2 $name has no open tail", (row) => {
  const count = (text: string) => Array.from(text.matchAll(TAG)).length
  expect(count(row.text + "system-reminder>")).toBe(count(row.text))
})

test.each([
  { prompt: "one <", sides: ["one &lt;"] },
  {
    prompt: "one <${ORBIT_TOOL_GUIDANCE}two ${ORBIT_TOOL_GUIDANCE}",
    sides: ["one &lt;", "two ${ORBIT_TOOL_GUIDANCE}"],
  },
])("fills only the first guidance slot in $prompt", (row) => {
  const sides = SessionSystemPrompt.authorSides("agent_prompt", row.prompt)
  expect<readonly string[]>(sides).toEqual(row.sides)
  expect(SessionSystemPrompt.fill(sides, [])).toBe(row.sides.join(""))
})

// C5. Each unused expectation is a typecheck failure if a sink starts accepting raw strings.
if (false) {
  const event = {}
  const body = ModelText.block("output_style", "body")
  // @ts-expect-error personal pieces must be authored blocks
  SessionSystemPrompt.personal.set(event, ["raw"])
  // @ts-expect-error the guidance slot sits between authored blocks
  SessionSystemPrompt.fill(["raw"], [])
  // @ts-expect-error commit attribution must be a config block
  SessionSystemPrompt.renderGit({ commit: "raw", pr: empty })
  // @ts-expect-error the heading takes a style block
  OutputStylePlugin.styleSection("raw", body)
  // @ts-expect-error the model name must be a config block
  IdentityPlugin.identity({ name: "raw", providerID: empty, id: empty })
  // @ts-expect-error the provider ID must be a config block
  IdentityPlugin.identity({ name: empty, providerID: "raw", id: empty })
  // @ts-expect-error the model ID must be a config block
  IdentityPlugin.identity({ name: empty, providerID: empty, id: "raw" })
  // @ts-expect-error concatenation cannot create a block
  const joined: ModelText.Block = `${body}${empty}`
  void joined
  const source = {
    key: Instructions.Key.make("test/model-text"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.succeed("value"),
  }
  const render = { initial: () => empty, changed: () => empty }
  // @ts-expect-error initial instructions require model text
  Instructions.make({ ...source, render: { ...render, initial: () => "raw" } })
  // @ts-expect-error changed instructions require model text
  Instructions.make({ ...source, render: { ...render, changed: () => "raw" } })
  // @ts-expect-error removed instructions require model text
  Instructions.make({ ...source, render: { ...render, removed: () => "raw" } })
  // @ts-expect-error newly appearing instructions require model text
  Instructions.make({ ...source, render: { ...render, appeared: () => "raw" } })
  const sessionID = Session.ID.make("ses_model_text")
  // @ts-expect-error core synthetic events require model text
  ModelEvents.synthetic({ sessionID, text: "raw" })
  // @ts-expect-error frozen updates require model text
  ModelEvents.instructionsUpdated({ sessionID, delta: {}, text: "raw" })
  // @ts-expect-error core notices require model text
  const notice: Parameters<Session.Interface["notice"]>[0] = { sessionID, text: "raw" }
  // @ts-expect-error durable reminders require model text
  const entry: SessionReminders.Entry = { kind: "test", text: "raw" }
  // @ts-expect-error derived reminders require model text
  const insertion: SessionReminders.Insertion = { kind: "test", after: "tail", text: "raw" }
  const raw: string = "raw"
  // @ts-expect-error outside text cannot be interpolated directly
  ModelText.orbit`${raw}`
  // @ts-expect-error joining raw text cannot create model text
  ModelText.join([raw], ModelText.orbit``)
  // @ts-expect-error the separator must be Orbit wording
  ModelText.join([body], raw)
  // @ts-expect-error a template string loses the brand
  const template: ModelText.Text = `${body}`
  void [notice, entry, insertion, template]
}
