import { Orbit } from "@orbit/client"
import { Service } from "@orbit/client/effect/service"
import { Session } from "@orbit/schema/session"
import { SessionTransfer } from "@orbit/schema/session-transfer"
import { Effect, Option, Schema } from "effect"
import { plain } from "@orbit/flow/plain"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { requireTrust } from "../../../util/trust"
import { directory } from "../flow/execute"

export default Runtime.handler(
  Commands.commands.session.commands.import,
  Effect.fn("cli.session.import")(function* (input) {
    const text = yield* Effect.tryPromise({
      try: () =>
        input.file.startsWith("http://") || input.file.startsWith("https://")
          ? fetch(input.file).then((response) => {
              if (!response.ok) throw new Error(`Failed to fetch session data: ${response.statusText}`)
              return response.text()
            })
          : Bun.file(input.file).text(),
      catch: (cause) =>
        new Error(`Failed to read session data: ${cause instanceof Error ? cause.message : String(cause)}`),
    })
    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(SessionTransfer.Data))(text)
    const encoded = Schema.encodeSync(SessionTransfer.Data)(data)
    const server = yield* ServerConnection.resolve({
      server: Option.getOrUndefined(input.server),
      standalone: input.standalone,
      trust: input.trust,
    })
    const client = Orbit.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    const folder = path.resolve(Option.getOrElse(input.directory, directory))
    // The server refuses a session in an untrusted folder; asking first gives the refusal that names the folder and the
    // ways to trust it (class 13).
    yield* requireTrust(client, folder, { grant: input.trust })
    const location = yield* Effect.promise(() => client.location.get({ location: { directory: folder } }))
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/session/import", server.endpoint.url), {
        method: "POST",
        headers: { ...Service.headers(server.endpoint), "content-type": "application/json" },
        body: JSON.stringify({
          ...encoded,
          location: { directory: location.directory },
        }),
      }),
    )
    if (response.status === 409) {
      process.stderr.write(`Session already exists${EOL}`)
      return
    }
    if (!response.ok) yield* Effect.fail(new Error(`Failed to import session: ${response.statusText}`))
    const imported = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Session.Info })))(
      yield* Effect.promise(() => response.text()),
    )
    // The ID is the one the session file holds, which the schema checks only for its "ses" prefix.
    process.stdout.write(`Imported session: ${plain(imported.data.id)}${EOL}`)
  }),
)
