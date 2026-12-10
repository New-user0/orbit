import { describe, expect, setDefaultTimeout } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import { Agent } from "@orbit/core/agent"
import { Session } from "@orbit/core/session"
import { testEffect } from "../lib/effect"
import { build, decide, documents, explore, loaded, rule, slashed } from "../lib/permission-floor"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3-p1: what an agent's own rules and a session's rules can still widen under the deny floor, as the `orb
// flow` trust refusal, the `Session.permissions` description and the ACP grant comment say. An agent's
// `agents.<id>.permissions` entries share one list with Orbit's built-in rules for that agent, where the last match
// wins, so they can allow what a built-in rule asks about. An allow of any list lifts the question no rule wrote. A deny
// or an ask in the person's top-level rules holds over both. Every test runs the real Session, the real config loader
// over a real user document and the real Permission service.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

describe("permissions-3-p1: what an agent's own rules and a session's rules still widen", () => {
  // Mutations: drop the explicit-ask stage of the combine (the top-level ask and the written folder ask then read allow);
  // decide allows before denies (the top-level deny then reads allow); give an agent's entries a list of their own (the
  // .env row then reads ask); drop the allow stage (the three lifted rows then read ask).
  it.live(
    "an agent's entry lifts the built-in .env ask and the default question, a session's the default question, neither a top-level deny or ask",
    () =>
      Effect.gen(function* () {
        const entries = [
          rule("Read", "config/.env", "allow"),
          rule("Edit", "top/ask.txt", "allow"),
          rule("Edit", "top/deny.txt", "allow"),
          rule("external_directory", "*/agent-out/*", "allow"),
        ]
        const made = yield* documents({
          user: {
            permissions: [
              rule("Edit", "top/ask.txt", "ask"),
              rule("Edit", "top/deny.txt", "deny"),
              rule("external_directory", "*/written-out/*", "ask"),
            ],
            agents: { build: { permissions: entries } },
          },
          beside: ["agent-out", "session-out", "written-out", "unallowed"],
        })
        yield* Effect.gen(function* () {
          const sessions = yield* Session.Service
          const session = yield* sessions.create({
            location: made.location,
            permissions: [
              rule("external_directory", "*/session-out/*", "allow"),
              rule("external_directory", "*/written-out/*", "allow"),
            ],
          })
          yield* loaded(session.id, ["build"], [...entries, rule("Edit", "top/ask.txt", "ask")])
          const ask = (agent: Agent.ID, action: string, resource: string) =>
            decide({ sessionID: session.id, agent, action, resources: [resource] }).pipe(
              Effect.map((decided) => decided.effect),
            )
          const outside = (folder: string) => `${slashed(path.join(made.root, folder))}/*`
          expect({
            "an agent's entry lifts the built-in .env ask": yield* ask(build, "Read", "config/.env"),
            "an agent without that entry is still asked about .env": yield* ask(explore, "Read", "config/.env"),
            "an agent's entry lifts the default question for a folder outside": yield* ask(
              build,
              "external_directory",
              outside("agent-out"),
            ),
            "an agent's entry does not lift a top-level ask": yield* ask(build, "Edit", "top/ask.txt"),
            "an agent's entry does not lift a top-level deny": yield* ask(build, "Edit", "top/deny.txt"),
            "a session's rule lifts the default question for a folder outside": yield* ask(
              build,
              "external_directory",
              outside("session-out"),
            ),
            "a session's rule does not lift a folder ask a document wrote": yield* ask(
              build,
              "external_directory",
              outside("written-out"),
            ),
            "a folder nobody allowed is still asked about": yield* ask(
              build,
              "external_directory",
              outside("unallowed"),
            ),
          }).toEqual({
            "an agent's entry lifts the built-in .env ask": "allow",
            "an agent without that entry is still asked about .env": "ask",
            "an agent's entry lifts the default question for a folder outside": "allow",
            "an agent's entry does not lift a top-level ask": "ask",
            "an agent's entry does not lift a top-level deny": "deny",
            "a session's rule lifts the default question for a folder outside": "allow",
            "a session's rule does not lift a folder ask a document wrote": "ask",
            "a folder nobody allowed is still asked about": "ask",
          })
        }).pipe(Effect.provide(made.stack))
      }),
  )
})
