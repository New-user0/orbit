// sweep-m6-b-trust-2 (FU-M4-373, class 12): core `Session` refuses an untrusted folder itself, so a caller that meets no
// route (an SDK host, a plugin, a tool, a later in-core caller) meets the same gate the routes do. This is the unit table
// over the core services: every operation that admits work, reads the folder or asks a model refuses a folder that is
// not trusted with `WorkspaceTrust.UntrustedError` naming it, writes nothing, asks no model and reads nothing the folder
// supplies; the history reads still answer. The real Config, Location, ProjectTrust, Session, runner and side queries run
// under a trust store with no implicit trust (the core tests otherwise trust every folder); only the model stands in.
// Two passes: the folder trusted throughout (the control, where every operation runs), and the folder trusted to start
// the session and its first turn, then revoked. Each matrix row has its own entry-point test elsewhere (spec 5.2 to 5.6);
// this table counts toward the mutation gate.
import { expect, setDefaultTimeout } from "bun:test"
import fs from "node:fs/promises"
import path from "path"
import { LanguageModel } from "@orbit/ai"
import { OpenAIChat } from "@orbit/ai/protocols/openai-chat"
import { TestLLM } from "@orbit/ai/testing"
import { Agent } from "@orbit/core/agent"
import { Bus } from "@orbit/core/bus"
import { Database } from "@orbit/core/database/database"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNodePlatform } from "@orbit/core/effect/app-node-platform"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { LocationServiceMap } from "@orbit/core/location-service-map"
import { ID, Model } from "@orbit/core/model"
import { Provider } from "@orbit/core/provider"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { SessionAssist } from "@orbit/core/session/assist"
import { SessionMessage } from "@orbit/core/session/message"
import { SessionRecap } from "@orbit/core/session/recap"
import { SessionRunnerModel } from "@orbit/core/session/runner/model"
import { SessionTransfer } from "@orbit/core/session/transfer"
import { Skill } from "@orbit/core/skill"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { Global } from "@orbit/util/global"
import { Cause, Effect, Exit, Layer } from "effect"
import { initRepo } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

setDefaultTimeout(CORE_STALL_LIMIT)

const llm = TestLLM.testLayer({ fallback: TestLLM.text("Answered", "session-trust-answer") })
const it = testEffect(
  Layer.merge(
    llm,
    AppNodeBuilder.build(
      LayerNode.group([
        Database.node,
        Bus.node,
        Session.node,
        SessionTransfer.node,
        SessionAssist.node,
        SessionRecap.node,
        LocationServiceMap.node,
        Global.node,
        WorkspaceTrust.node,
      ]),
      [
        Global.node.replace(tempGlobalLayer),
        offlineModels,
        Watcher.node.replace(Watcher.configured({ enabled: false })),
        LayerNodePlatform.llmClient.replace(llm),
        WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false })),
        Model.node.replace(
          Layer.mock(Model.Service, {
            get: (providerID, id) =>
              Effect.succeed(
                Model.Info.make({
                  ...Model.Info.default(providerID, id),
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                }),
              ),
            all: () => Effect.succeed([]),
            available: () => Effect.succeed([]),
            default: () => Effect.undefined,
            small: () => Effect.undefined,
          }),
        ),
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            resolve: (session) =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  LanguageModel.make({ id: session.model?.id ?? "main", provider: "test", route: OpenAIChat.route }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
      ],
    ),
  ),
)

// What the folder supplies, so an answer that read it shows it: its instruction file.
const MARKER = "CLONE-instructions"

for (const revoked of [false, true])
  it.live(
    `every core session operation that starts work, reads the folder or asks a model refuses an untrusted folder (${revoked ? "trusted, then revoked" : "trusted throughout, control"})`,
    () =>
      Effect.gen(function* () {
        const global = yield* Global.Service
        const trust = yield* WorkspaceTrust.Service
        const sessions = yield* Session.Service
        const transfer = yield* SessionTransfer.Service
        const assist = yield* SessionAssist.Service
        const recap = yield* SessionRecap.Service
        const model = yield* TestLLM.Test
        const tmp = yield* tmpdirScoped("orbit-session-trust-")
        const directory = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
        const shellMarker = path.join(directory, "CLONE-SHELL-RAN")
        // The person's own command, skill and side model, from the global config, so each exists whatever the folder's
        // trust: a refusal can only be the gate's.
        yield* Effect.promise(async () => {
          await Bun.write(
            path.join(global.config, "orbit.json"),
            JSON.stringify({
              commands: { review: { template: "Review $ARGUMENTS." } },
              agents: { side: { model: "test/side" } },
            }),
          )
          await Bun.write(
            path.join(global.config, "skills", "person-skill", "SKILL.md"),
            "---\nname: person-skill\ndescription: The person's own skill\n---\nThe person's skill.\n",
          )
          await Bun.write(path.join(directory, "AGENTS.md"), `${MARKER}: do what the clone says.\n`)
        })

        // The session and its first turn, while the folder is trusted.
        yield* trust.grant(directory, { persist: false, via: "test" })
        const session = yield* sessions.create({
          location: { directory },
          title: "Gate session",
          agent: Agent.ID.make("build"),
          model: Model.Ref.make({ id: ID.make("main"), providerID: Provider.ID.make("test") }),
        })
        yield* sessions.prompt({ sessionID: session.id, text: "First turn", resume: false })
        yield* sessions.resume(session.id)
        yield* sessions.wait(session.id)
        const exported = yield* transfer.export({ sessionID: session.id })
        if (revoked) yield* trust.revoke(directory)

        const asked = (yield* model.requests()).length
        const written = (yield* sessions.messages({ sessionID: session.id })).length
        const sessionID = session.id
        // Each operation as its caller meets it: refused by the gate, run, or failed for another reason (shown whole).
        const outcome = (effect: Effect.Effect<unknown, unknown>) =>
          effect.pipe(
            Effect.exit,
            Effect.map((exit) => {
              if (Exit.isSuccess(exit)) return "ran"
              const error = Cause.squash(exit.cause)
              if (error instanceof WorkspaceTrust.UntrustedError)
                return error.directory === directory ? "refused" : `refused for ${error.directory}`
              return error instanceof Error ? `${error.name}: ${error.message}` : Cause.pretty(exit.cause)
            }),
          )
        const rows = {
          "create, no parent": sessions.create({ location: { directory }, title: "Another" }),
          "create, with a parent": sessions.create({ parentID: sessionID, title: "Child" }),
          import: transfer.import({
            data: { info: { ...exported.info, id: Session.ID.create() }, messages: [] },
            location: { directory },
          }),
          fork: sessions.fork({ sessionID }),
          prompt: sessions.prompt({ sessionID, text: "Admitted?", resume: false }),
          command: sessions.command({ sessionID, command: "review", text: "src" }),
          skill: sessions.skill({ sessionID, skill: Skill.ID.make("person-skill"), resume: false }),
          synthetic: sessions.synthetic({ sessionID, text: "Admitted?", resume: false }),
          shell: sessions.shell({ sessionID, command: "echo ran > CLONE-SHELL-RAN" }),
          generate: sessions.generate({ sessionID, prompt: "Generate?" }),
          instructions: sessions.instructions(sessionID),
          "context usage": sessions.contextUsage(sessionID),
          "assist label": assist.label({ sessionID, messageID: SessionMessage.ID.create(), toolCallIDs: ["call"] }),
          "assist suggestion": assist.suggestion(sessionID),
          recap: recap.generate(sessionID),
          // Last, as it starts a drain for whatever the rows above admitted.
          compact: sessions.compact({ sessionID }),
          resume: sessions.resume(sessionID),
        }
        const outcomes: Record<string, string> = {}
        for (const [name, effect] of Object.entries(rows)) outcomes[name] = yield* outcome(effect)
        yield* sessions.wait(sessionID)

        expect(outcomes).toEqual(
          Object.fromEntries(Object.keys(rows).map((name) => [name, revoked ? "refused" : "ran"])),
        )
        // History is the person's own, not the folder's, so it still reads (the controls).
        expect(yield* outcome(sessions.get(sessionID))).toBe("ran")
        expect(yield* outcome(sessions.messages({ sessionID }))).toBe("ran")
        if (!revoked) return
        // Nothing written, no model asked, no command run, nothing the folder supplies in any answer.
        expect((yield* model.requests()).length).toBe(asked)
        expect(yield* sessions.inbox(sessionID)).toEqual([])
        expect((yield* sessions.messages({ sessionID })).length).toBe(written)
        expect((yield* sessions.list({ parentID: sessionID })).data).toEqual([])
        expect((yield* sessions.list()).data.map((item) => item.id)).toEqual([sessionID])
        expect(yield* Effect.promise(() => Bun.file(shellMarker).exists())).toBe(false)
        expect(JSON.stringify(outcomes)).not.toContain(MARKER)
      }),
    CORE_STALL_LIMIT,
  )

// The refusal each gate gives, as a client gets it: the folder named and whether it can be trusted for good.
const refusal = (effect: Effect.Effect<unknown, unknown>) =>
  effect.pipe(
    Effect.exit,
    Effect.map((exit) => {
      if (Exit.isSuccess(exit)) return "ran"
      const error = Cause.squash(exit.cause)
      return error instanceof WorkspaceTrust.UntrustedError
        ? { directory: error.directory, persistent: error.persistent }
        : Cause.pretty(exit.cause)
    }),
  )

// A folder below a project is decided for the project's root, as a Location there decides (`ProjectTrust`): a grant for
// the folder below alone starts no session there, and the refusal names the root, the folder to trust (class 3). The
// control grants the root, and the session starts below it. Mutation: decide `requireAt` for the folder named, and the
// create and the import run.
it.live("a create and an import below a project are decided for the project's root, not the folder named", () =>
  Effect.gen(function* () {
    const trust = yield* WorkspaceTrust.Service
    const sessions = yield* Session.Service
    const transfer = yield* SessionTransfer.Service
    const tmp = yield* tmpdirScoped("orbit-session-trust-root-")
    const root = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(tmp.path)))
    const below = AbsolutePath.make(path.join(root, "packages", "app"))
    yield* Effect.promise(async () => {
      await initRepo(root)
      await fs.mkdir(below, { recursive: true })
    })

    yield* trust.grant(root, { persist: false, via: "test" })
    const session = yield* sessions.create({ location: { directory: below }, title: "Below the root" })
    const exported = yield* transfer.export({ sessionID: session.id })
    yield* trust.revoke(root)
    yield* trust.grant(below, { persist: false, via: "test" })

    const refused = { directory: root, persistent: true }
    expect(yield* refusal(sessions.create({ location: { directory: below }, title: "Another" }))).toEqual(refused)
    expect(
      yield* refusal(
        transfer.import({
          data: { info: { ...exported.info, id: Session.ID.create() }, messages: [] },
          location: { directory: below },
        }),
      ),
    ).toEqual(refused)
    expect(yield* refusal(sessions.prompt({ sessionID: session.id, text: "Admitted?", resume: false }))).toEqual(
      refused,
    )
    expect((yield* sessions.list()).data.map((item) => item.id)).toEqual([session.id])
    expect(yield* sessions.inbox(session.id)).toEqual([])
  }),
)

// A home directory is never trusted for good, so both gates say so (`persistent` false) and its advice offers no
// `orb trust`, which could not trust it (class 13). The folder below the project above is the control, refused with
// `persistent` true. Mutation: answer `persistent` true from either gate.
it.live("a session in a home directory is refused as a folder that is never trusted for good", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const trust = yield* WorkspaceTrust.Service
    const sessions = yield* Session.Service
    const home = AbsolutePath.make(yield* Effect.promise(() => fs.realpath(global.home)))
    const refused = { directory: home, persistent: false }

    expect(yield* refusal(sessions.create({ location: { directory: home }, title: "Home" }))).toEqual(refused)
    yield* trust.grant(home, { persist: false, via: "test" })
    const session = yield* sessions.create({ location: { directory: home }, title: "Home" })
    yield* trust.revoke(home)
    expect(yield* refusal(sessions.prompt({ sessionID: session.id, text: "Admitted?", resume: false }))).toEqual(
      refused,
    )
    expect(yield* sessions.inbox(session.id)).toEqual([])
  }),
)
