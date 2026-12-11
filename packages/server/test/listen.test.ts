// How the server binds its address (`ServerProcess.listen`). The first attempt of each row binds for real to a port
// another server holds, so the refusal is the one Bun gives (CI run 48515042403, Windows cli 5/6: "Failed to start
// server. Is port 0 in use?"); the later attempts only record the port they were asked for. Mutations: bind port 0 once,
// and the first row fails; ask again on any refusal, and the second row fails; ask again for a port the caller names,
// and the third row fails; ask again without a bound, and the fourth row fails; stop the search from 4096 at the first
// refusal, and the fifth row fails.
import { NodeHttpServer } from "@effect/platform-node"
import { expect, setDefaultTimeout } from "bun:test"
import { Effect, Exit, Option } from "effect"
import { createServer, type Server } from "node:http"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Each first attempt binds a real server, so the file takes the limit row-limits.test.ts sets for one that does.
setDefaultTimeout(SERVER_STALL_LIMIT)

const hostname = "127.0.0.1"

// A port that a server of this test holds for the whole test.
const held = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<Server>((resolve) => {
        const server = createServer()
        server.listen(0, hostname, () => resolve(server))
      }),
  ),
  (server) => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
).pipe(
  Effect.map((server) => {
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("the held server has no port")
    return address.port
  }),
)

// Records each port it is asked for. Each of the first `refusals` attempts binds for real to `taken` and fails as Bun
// fails; any later one succeeds with the port it was asked for.
function opener(
  taken: number,
  refusals: number,
  refuse: (host: string, port: number) => Effect.Effect<number, unknown> = bindTo,
) {
  const asked: number[] = []
  // Each run of the returned effect is one attempt, as each run of the server's own bind is.
  const open = (host: string, port: number) =>
    Effect.suspend(() => {
      asked.push(port)
      return asked.length <= refusals ? refuse(host, taken) : Effect.succeed(port)
    })
  return { asked, open }
}

function bindTo(host: string, port: number) {
  return Effect.scoped(NodeHttpServer.make(() => createServer(), { port, host })).pipe(Effect.as(-1))
}

it.live("asks the system again for a port of its choice when it refuses its own pick as in use", () =>
  Effect.gen(function* () {
    const taken = yield* held
    const t = opener(taken, 2)
    const port = yield* ServerProcess.listen({ hostname, port: Option.some(0) }, t.open)
    expect(port).toBe(0)
    expect(t.asked).toEqual([0, 0, 0])
  }).pipe(Effect.scoped),
)

it.live("fails at once on any other refusal of a port of the system's choice", () =>
  Effect.gen(function* () {
    const t = opener(0, 1, () => Effect.fail(new Error("Failed to resolve the host")))
    const exit = yield* Effect.exit(ServerProcess.listen({ hostname, port: Option.some(0) }, t.open))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(t.asked).toEqual([0])
  }),
)

it.live("does not ask again for a port the caller names", () =>
  Effect.gen(function* () {
    const taken = yield* held
    const t = opener(taken, 1)
    const exit = yield* Effect.exit(ServerProcess.listen({ hostname, port: Option.some(taken) }, t.open))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(t.asked).toEqual([taken])
  }).pipe(Effect.scoped),
)

it.live("gives up on a port of the system's choice after ten more refusals", () =>
  Effect.gen(function* () {
    const taken = yield* held
    const t = opener(taken, 100)
    const exit = yield* Effect.exit(ServerProcess.listen({ hostname, port: Option.some(0) }, t.open))
    expect(Exit.isFailure(exit)).toBe(true)
    expect(t.asked).toEqual(Array.from({ length: 11 }, () => 0))
  }).pipe(Effect.scoped),
)

it.live("without a port, takes the first one from 4096 that is not refused as in use", () =>
  Effect.gen(function* () {
    const taken = yield* held
    const t = opener(taken, 2)
    const port = yield* ServerProcess.listen({ hostname, port: Option.none() }, t.open)
    expect(port).toBe(4098)
    expect(t.asked).toEqual([4096, 4097, 4098])
  }).pipe(Effect.scoped),
)
