import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import type { OrbitClient } from "@orbit/client/promise"
import { bypassDecision, BYPASS_REFUSED_NOTICE, printModeNotice } from "../src/util/managed-bypass"

// A server that turns the mode off, and one that cannot say, drop the mode with a notice. Dropping it is
// never wider than the request (class 7): the run keeps asking, and a question nobody can answer is declined.
const server = (effective: () => Promise<unknown>) => ({ config: { effective } }) as unknown as OrbitClient

const decide = (client: OrbitClient, requested = true) =>
  Effect.runPromise(bypassDecision(client, "/project", requested))

for (const row of [
  { name: "an old server that reports nothing", reply: () => Promise.resolve({}), expected: /does not report it/ },
  {
    name: "a server that answers without a bypass flag",
    reply: () => Promise.resolve({ permissions: {} }),
    expected: /does not report it/,
  },
  {
    name: "a request that fails",
    reply: () => Promise.reject(new Error("offline")),
    expected: /Cannot confirm.*offline/,
  },
]) {
  test(`drops the mode with a notice on ${row.name}`, async () => {
    const decision = await decide(server(row.reply))
    expect(decision.auto).toBe(false)
    expect(decision.notice).toMatch(row.expected)
    expect(decision.notice).toMatch(/ignored/)
  })
}

test("drops the mode when the server says bypass is off, and keeps it when it says on", async () => {
  expect(await decide(server(() => Promise.resolve({ permissions: { bypass: false } })))).toEqual({
    auto: false,
    notice: BYPASS_REFUSED_NOTICE,
  })
  expect(await decide(server(() => Promise.resolve({ permissions: { bypass: true } })))).toEqual({
    auto: true,
    notice: undefined,
  })
})

test("asks nothing when the mode was not requested", async () => {
  let asked = false
  const client = server(() => {
    asked = true
    return Promise.resolve({})
  })
  expect(await decide(client, false)).toEqual({ auto: false, notice: undefined })
  expect(asked).toBe(false)
})

const printed = () => {
  const out: string[] = []
  const err: string[] = []
  spyOn(process.stdout, "write").mockImplementation(((text: string) => (out.push(String(text)), true)) as never)
  spyOn(process.stderr, "write").mockImplementation(((text: string) => (err.push(String(text)), true)) as never)
  return { out, err }
}

afterEach(() => {
  ;(process.stdout.write as unknown as { mockRestore?: () => void }).mockRestore?.()
  ;(process.stderr.write as unknown as { mockRestore?: () => void }).mockRestore?.()
})

test.each([
  ["text output", undefined, false, "err"],
  ["the default format", "default", false, "err"],
  ["a single result", "result", false, "err"],
  ["json lines", "json", false, "out"],
  ["stream-json lines", "stream-json", false, "out"],
  ["the result envelope", "stream-json", true, "err"],
] as const)("prints the notice once for %s", (_, format, envelope, stream) => {
  const written = printed()
  printModeNotice("A notice.", format, envelope)
  expect(written[stream]).toHaveLength(1)
  expect(written[stream === "out" ? "err" : "out"]).toEqual([])
  if (stream === "out") expect(JSON.parse(written.out[0]!)).toMatchObject({ type: "warning", message: "A notice." })
})

// permissions-5c T7 (FU-M4-320, class 9): the notice names the error the server gave, which is not Orbit's text. On
// stream-json it is one line that a reader written in JavaScript reads as one line, and no character in it acts on a
// terminal. Mutation: write the line with `JSON.stringify` (U+2028 and U+2029 stay raw, and the line splits).
test("the notice on stream-json is one line", async () => {
  const hostile = "offline\u2028second\u2029third\u009b31mred\u202eevil"
  const decision = await decide(server(() => Promise.reject(new Error(hostile))))
  const written = printed()
  printModeNotice(decision.notice, "stream-json")

  expect(written.err).toEqual([])
  expect(written.out).toHaveLength(1)
  const line = written.out[0]!
  expect(line.endsWith("\n")).toBe(true)
  const text = line.slice(0, -1)
  for (const raw of ["\n", "\r", "\u2028", "\u2029", "\u009b", "\u202e"])
    expect({ raw: raw.codePointAt(0), found: text.includes(raw) }).toEqual({ raw: raw.codePointAt(0), found: false })
  expect(text.split(/\r\n|\r|\n|\u2028|\u2029/)).toHaveLength(1)
  const parsed = JSON.parse(text)
  expect(parsed).toMatchObject({ type: "warning" })
  for (const part of ["offline", "second", "third", "red", "evil"]) expect(parsed.message).toContain(part)
})

// The sink keeps the line whole by itself, whatever text reaches it: `bypassDecision` flattens the server's error first,
// so the row above alone would pass with any writer. Mutation: write the line with `JSON.stringify` (U+2028, U+2029,
// U+009B and U+202E stay raw).
test("the notice line on stream-json writes out every line separator and control it is given", () => {
  const notice = "first\u2028second\u2029third\u009b31mred\u202eevil"
  const written = printed()
  printModeNotice(notice, "stream-json")

  expect(written.err).toEqual([])
  expect(written.out).toHaveLength(1)
  const text = written.out[0]!.slice(0, -1)
  for (const raw of ["\n", "\r", "\u2028", "\u2029", "\u009b", "\u202e"])
    expect({ raw: raw.codePointAt(0), found: text.includes(raw) }).toEqual({ raw: raw.codePointAt(0), found: false })
  expect(JSON.parse(text)).toMatchObject({ type: "warning", message: notice })
})

// A notice can carry the server's text (a configured mode's notice), so on stderr it is one line with every character that
// acts on a terminal written out (class 9). Mutation: write the notice raw.
test("the notice on stderr is one line with its control characters written out", () => {
  const written = printed()
  printModeNotice("down\n\x1b]0;title\x07 now", "default")
  expect(written.out).toEqual([])
  expect(written.err).toEqual(["down\\n\\x1b]0;title\\x07 now\n"])
})

test("prints nothing when there is no notice", () => {
  const written = printed()
  printModeNotice(undefined, "json")
  expect(written).toEqual({ out: [], err: [] })
})
