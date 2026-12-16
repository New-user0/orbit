import { expect, test } from "bun:test"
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
}
