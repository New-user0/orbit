import { EOL } from "os"
import { json } from "@orbit/flow/plain"
import { Effect } from "effect"
import { Orbit } from "@orbit/client"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { Service } from "@orbit/client/effect/service"
import { ServerConnection } from "../../../services/server-connection"

export default Runtime.handler(
  Commands.commands.debug.commands.agents,
  Effect.fn("cli.debug.agents")(function* () {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = Orbit.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const response = yield* Effect.promise(() => client.agent.list({ location: { directory: process.cwd() } }))
    process.stdout.write(
      json(response.data.toSorted((a, b) => a.id.localeCompare(b.id))) + EOL,
    )
  }),
)
