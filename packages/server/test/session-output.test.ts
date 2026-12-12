// sweep-m6-b-runner-3 (FU-M3-216): a structured-output hand-in whose schema can be costly (any `$ref`, `pattern` or
// `patternProperties`) is checked in a Worker with a deadline, off the server's event loop; any other schema is checked
// inline, as before. Every row drives the HTTP prompt route of a server answered in memory, with a scripted model; the
// Workers are counted by a layer around `WorkerDeadline.run` that the server under test is given
// (fixture/output-check.ts). A rejection's text is compared with what `SessionOutput.compile` and `rejection` give inline
// for the same answer.
//
// T1 and T2 run here. T3, T5 and T7 check schemas whose check never ends inline, so each runs in a child `bun test`
// (session-output.child.ts) that this file kills at its deadline: a check on the event loop would block the child's own
// timers, and the row then fails here instead of hanging the run.
import path from "node:path"
import { expect, setDefaultTimeout, test } from "bun:test"
import { SessionOutput } from "@orbit/core/session/output"
import { Effect } from "effect"
import { TestLLM } from "../../ai/src/testing"
import { runProgram } from "../../core/test/fixture/run-program"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"
import { checkServer, handIns, seam } from "./fixture/output-check"

setDefaultTimeout(SERVER_STALL_LIMIT)

// A check through a Worker here never reaches its deadline: these rows are about the answer, not the time.
const UNREACHED = 600_000

/** The text a rejection gives the model, as the inline validator gives it for `input`. */
const inline = (schema: Record<string, unknown>, input: unknown) => {
  const compiled = SessionOutput.compile(schema)
  if (!compiled.ok) throw new Error(compiled.message)
  const failures = compiled.validator.validate(input)
  return failures.length === 0 ? undefined : SessionOutput.rejection(failures)
}

/**
 * Hands in `wrong` and then `right` for `schema` in one Session, through the prompt route, and returns how each hand-in
 * ended with the Workers the check started.
 */
const handInTwice = (schema: Record<string, unknown>, wrong: unknown, right: unknown) =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("orbit-session-output-")).path
    const marker = "OUTPUT-CHECK-TWICE"
    const server = yield* checkServer({
      root,
      deadline: UNREACHED,
      scripts: {
        [marker]: [
          TestLLM.tool("wrong", SessionOutput.NAME, wrong),
          TestLLM.tool("right", SessionOutput.NAME, right),
          TestLLM.stop(),
        ],
      },
    })
    const id = yield* Effect.promise(() => server.create())
    const admitted = yield* Effect.promise(() =>
      server.prompt(id, { text: `${marker} answer`, turn: { output: { schema, attempts: 2 } } }),
    )
    expect(admitted.status).toBe(200)
    yield* Effect.promise(() => server.idle(id))
    return {
      handIns: handIns(yield* Effect.promise(() => server.messages(id)), SessionOutput.NAME),
      workers: server.workers(),
    }
  })

// T1 (R1, R2): a schema with no `$ref`, `pattern` or `patternProperties` is checked inline: a wrong answer is rejected with
// the validator's failures, counted as an attempt, and the right one is accepted, with no Worker started. Mutation: mark
// every schema isolated (the Workers are counted).
it.live("checks a schema without references or patterns inline", () =>
  Effect.gen(function* () {
    const schema = {
      type: "object",
      properties: { name: { type: "string" }, count: { type: "integer", minimum: 1 } },
      required: ["name", "count"],
      additionalProperties: false,
    }
    const wrong = { name: 7, extra: true }
    const run = yield* handInTwice(schema, wrong, { name: "Ada", count: 2 })

    expect(run.handIns).toEqual([
      { status: "error", error: SessionOutput.REJECTED, message: inline(schema, wrong) },
      { status: "completed", error: undefined, message: undefined },
    ])
    // The seam is this unit's to add; without it no Worker can be counted, so the row cannot pass.
    expect({ seam: seam !== undefined, workers: run.workers }).toEqual({ seam: true, workers: 0 })
  }),
)

// T2, server half (R4): a `pattern` makes the schema costly, so each hand-in is checked in a Worker, and the answers are
// the inline validator's: the wrong word is rejected with the same text, the right one accepted. Mutation: post an empty
// failure list from the Worker (the wrong word is accepted).
it.live("checks a schema with references or patterns in a Worker and gets the same answer", () =>
  Effect.gen(function* () {
    const schema = {
      type: "object",
      properties: { word: { type: "string", pattern: "^[a-z]+$" } },
      required: ["word"],
    }
    const wrong = { word: "Not a word" }
    const run = yield* handInTwice(schema, wrong, { word: "word" })

    expect(run.handIns).toEqual([
      { status: "error", error: SessionOutput.REJECTED, message: inline(schema, wrong) },
      { status: "completed", error: undefined, message: undefined },
    ])
    expect({ seam: seam !== undefined, workers: run.workers }).toEqual({ seam: true, workers: 2 })
  }),
)

/** Runs one row of session-output.child.ts in a child `bun test`, killed at the deadline. */
const child = async (name: string) => {
  const run = await runProgram([process.execPath, "test", "./test/session-output.child.ts", "-t", name], {
    cwd: path.join(import.meta.dir, ".."),
    deadline: SERVER_STALL_LIMIT - 10_000,
  })
  const log = run.stdout.toString() + run.stderr.toString()
  expect({ code: run.exitCode, passed: /\b1 pass\b/.test(log), log: run.success ? "" : log }).toEqual({
    code: 0,
    passed: true,
    log: "",
  })
}

// T3 (R5, R6). Mutations: no terminate() on the timeout (the Worker never closes); check inline (the child is killed).
test("rejects a hand-in whose check passes the deadline and terminates the Worker", () =>
  child("rejects a hand-in whose check passes the deadline and terminates the Worker"))

// T5 (R8). Mutation: check inline (B never runs, and the child is killed).
test("serves another session while one hand-in is being checked", () =>
  child("serves another session while one hand-in is being checked"))

// T7 (R9, R10, R11). Mutation: release without terminate() (the Worker never closes).
test("terminates the Worker when the hand-in is interrupted", () =>
  child("terminates the Worker when the hand-in is interrupted"))
