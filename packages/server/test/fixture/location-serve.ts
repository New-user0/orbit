// A server on an ephemeral port in a process of its own, so that its working folder is the one the test chose without
// the test process changing folder (files share a worker). It prints `{"url":...}` once it listens and stops when its
// stdin closes. Every folder but the home directory and filesystem roots is trusted, so a name that reaches the trust
// check from the server's own folder is not stopped there: only the Location's own check can refuse it. It writes no log
// lines, because nothing reads its output after the first line and a full pipe would stop it.
import path from "node:path"
import { Effect, Logger } from "effect"
import { HttpServer } from "effect/unstable/http"
import { ServerProcess } from "../../src/process"

const config = process.argv[2]
if (config === undefined) throw new Error("usage: location-serve.ts <config directory>")

await Effect.runPromise(
  Effect.gen(function* () {
    const server = yield* ServerProcess.start<never, never>({
      hostname: "127.0.0.1",
      port: 0,
      password: "secret",
      app: { version: "test-version" },
      database: { path: ":memory:" },
      config: { directory: config },
      managed: { directory: path.join(config, "managed-missing") },
      fs: { filewatcher: false },
      models: { fetch: false },
      trust: { implicit: true },
    })
    process.stdout.write(JSON.stringify({ url: HttpServer.formatAddress(server.address) }) + "\n")
    yield* Effect.promise(() => new Response(Bun.stdin.stream()).text())
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([]))),
)
process.exit(0)
