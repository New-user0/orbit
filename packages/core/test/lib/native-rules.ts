import { Effect, Logger, References } from "effect"
import { step, type Call } from "./path-rules"
import type { Runner } from "./permission-runner"

// permissions-17 (§4.0): native `Tool(pattern)` rules decided through the runner. The rules reach the server through a
// real config door (a document, the flag-scope content, an agent file) or the managed settings file, and each call is
// made by the scripted model and run by the real `SessionRunner`, tools and `Permission`.

// A refusal that a tool wraps in its own failure (the subagent, the skill and Code Mode text) still names the refusal.
const WRAPPED = /"type":"permission\.rejected"|Permission denied|Subagent denied|Unable to load skill/

/**
 * What became of each call of one step:
 * - `refused`: a rule refused it;
 * - `asked`: a question was asked for it (the test turns it down);
 * - `hidden`: the step did not offer the tool, so the call named a tool that is not there (a whole-tool deny);
 * - `threw`: a Code Mode script threw something that is not a refusal (a tool that is not in its catalog, a fetch that
 *   could not connect);
 * - `ran`: a call with a marker answered with it, or a call without one answered with anything else;
 * - `error <type>` or `other`: anything else, which no row expects.
 * A call that is expected to ask goes in a step of its own (`decidedEach`), since turning one question down can end its
 * siblings.
 */
export const decided = (s: Runner, items: ReadonlyArray<Call>) =>
  step(s, items).pipe(
    Effect.map((found) =>
      Object.fromEntries(items.map((item) => [item.id, classify(item, found[item.id] ?? "other: missing")])),
    ),
  )

function classify(item: Call, outcome: string) {
  if (!outcome.startsWith("other: ")) return outcome
  if (WRAPPED.test(outcome)) return "refused"
  if (outcome.includes('"type":"tool.unknown"')) return "hidden"
  const error = /"type":"(tool\.[\w.-]+)"/.exec(outcome)
  if (error) return `error ${error[1]}`
  if (outcome.includes("THREW: ")) return "threw"
  return item.marker === undefined ? "ran" : "other"
}

/** `decided` for each call in a step of its own, in order. */
export const decidedEach = (s: Runner, items: ReadonlyArray<Call>) =>
  Effect.forEach(items, (item) => decided(s, [item])).pipe(
    Effect.map((results) => Object.assign({}, ...results) as Record<string, string>),
  )

/** Whether a rule kept the call from running, whichever way: refused, hidden, or out of the Code Mode catalog. */
export const denied = (outcome: string) =>
  outcome === "refused" || outcome === "hidden" || outcome === "threw" ? "denied" : outcome

/** A shell call of `command`. */
export const bash = (id: string, command: string): Call => ({
  id,
  name: "Bash",
  input: { command, description: "check" },
})

/**
 * A Code Mode call whose script runs `body` and answers with what it returned, or `THREW: <message>` when it threw. It
 * ran when its answer holds `marker`: an MCP tool of the fixture answers `MCP-RAN <server>/<tool>`
 * (`fixture/mcp-named.ts`).
 */
export const script = (id: string, body: string, marker: string): Call => ({
  id,
  name: "Execute",
  input: { code: `try { ${body} } catch (e) { return "THREW: " + (e && e.message) }` },
  marker,
})

/** One log line as a test reads it: the message and the annotations the line carried. */
export interface Line {
  readonly message: unknown
  readonly annotations: Record<string, unknown>
}

/** Runs `body` with every log line it writes added to `lines`. */
export const logged = <A, E, R>(lines: Line[], body: Effect.Effect<A, E, R>) =>
  body.pipe(
    Effect.provide(
      Logger.layer([
        Logger.make((entry) => {
          lines.push({
            message: entry.message,
            annotations: { ...entry.fiber.getRef(References.CurrentLogAnnotations) },
          })
        }),
      ]),
    ),
  )

/** Every string a log line holds, in its message and its annotations. */
export const strings = (line: Line): ReadonlyArray<string> => leaves([line.message, line.annotations])

function leaves(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(leaves)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(leaves)
  return []
}

/**
 * The lines that name the config path `path` (`permissions.deny.1`) as a whole: alone, as `$.permissions.deny.1` (the
 * loader's path annotation), or inside a message, never as the start of a longer path (`permissions.deny.10`) or the end
 * of one (`agents.a.permissions.deny.1`).
 */
export const at = (lines: ReadonlyArray<Line>, path: string) => {
  const whole = new RegExp(`(?:^|\\$\\.|[^\\w.$])${path.replaceAll(".", "\\.")}(?![\\w.])`)
  return lines.filter((line) => strings(line).some((text) => whole.test(text)))
}
