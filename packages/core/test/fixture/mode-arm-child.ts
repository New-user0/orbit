import { Context, Effect, Layer } from "effect"
import { TestLLM } from "@orbit/ai/testing"
import { Instance } from "@orbit/core/instance"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { modeServer } from "./mode-server"

// A private server in a process of its own (the CLI's `orb serve --stdio`), over the files under the first argument that
// `modeServerFiles` wrote: it records its run selections as this process, as a shipped server does. It arms bypass for
// the run of the session named by the second argument, prints its process (`PermissionMode.Boot`) as one line of JSON,
// and then waits to be killed, so that it ends as a process that died, without running its finalizers.
const sessionID = Session.ID.make(process.argv[3]!)

await Effect.gen(function* () {
  const llm = yield* TestLLM.Test.pipe(Effect.provide(TestLLM.testLayer()))
  const server = yield* Layer.build(modeServer(process.argv[2]!, llm, undefined, "process"))
  const session = yield* Context.get(server, Session.Service).get(sessionID)
  const modes = yield* Context.get(server, Instance.Service).provide(session)(
    PermissionMode.Service.use(Effect.succeed),
  )
  yield* modes.select({ sessionID, mode: "bypass", source: "api", scope: "run" })
  process.stdout.write(`${JSON.stringify({ boot: Context.get(server, PermissionMode.Boot).id })}\n`)
  return yield* Effect.never
}).pipe(Effect.scoped, Effect.runPromise)
