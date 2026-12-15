import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Orbit, type PluginInfo } from "@orbit/client"
import { Service } from "@orbit/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { Config } from "../../../config"
import { Global } from "@orbit/util/global"
import { Npm } from "@orbit/util/npm"
import { plain } from "@orbit/flow/plain"
import { Host } from "@orbit/plugin/host"
import { fileURLToPath } from "node:url"
import {
  discoverPluginTargets,
  localPluginDirectories,
  localSource,
  pluginRoot,
  trustedPluginDirectories,
} from "@orbit/tui/plugin/discovery"
import { call, unsupported } from "../../../util/trust"

export default Runtime.handler(
  Commands.commands.plugin.commands.list,
  Effect.fn("cli.plugin.list")(function* (input) {
    const { endpoint } = yield* ServerConnection.resolve()
    const client = Orbit.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const response = yield* Effect.promise(() => client.plugin.list({ location: { directory: process.cwd() } }))
    const config = yield* Config.Service
    const global = yield* Global.Service
    const info = yield* config.get()
    // The project's folders are worked out from the folder the server decided trust for, as the terminal UI works out
    // the ones it loads, so the listing names what the terminal UI would run (class 3). A server older than workspace
    // trust has no such route, and then both take the terminal UI's own walk.
    const decided = yield* call((signal) =>
      client.location.trust.get({ location: { directory: process.cwd() } }, { signal }),
    ).pipe(
      Effect.map((status) => status.directory),
      Effect.catchIf(unsupported, () => Effect.succeed(undefined)),
    )
    const local = yield* Effect.promise(() => localPluginDirectories(process.cwd(), global))
    // A listing runs nothing, so the plugins a project keeps are listed whether or not its folder is trusted.
    const project = yield* Effect.promise(() => trustedPluginDirectories(local, true, decided))
    // A project's plugin that leads out of its root is not loaded, so it is not listed either (class 4).
    const discovered = yield* Effect.promise(() =>
      Promise.all([
        discoverPluginTargets([...local.global]),
        discoverPluginTargets(project.slice(local.global.length), pluginRoot(local, decided)),
      ]).then((targets) => targets.flat()),
    )
    const npm = yield* Npm.Service
    const configured = yield* Effect.forEach([...(info.plugins ?? []), ...discovered], (entry) =>
      Effect.gen(function* () {
        const target = typeof entry === "string" ? entry : entry.package
        if (target.startsWith("-") || target === "*" || target.endsWith(".*") || target.startsWith("orbit."))
          return []
        const local = localSource(target, path.dirname(config.path))
        if (local) {
          const directory = fileURLToPath(local)
          const entrypoints = Host.resolve({ directory })
          return entrypoints.tui ? [{ target: directory, version: "local" }] : []
        }
        if (!(yield* Effect.promise(() => Npm.isInstallablePackage(target)))) return []
        const installed = yield* npm.resolve(target)
        if (!Host.resolve(installed).tui) return []
        return [{ target, version: installed.version }]
      }),
    )
    const output = format(response.data, configured.flat(), input.builtin)
    if (!output) {
      process.stdout.write("No plugins found" + EOL)
      return
    }
    process.stdout.write(output + EOL)
  }),
)

export function format(
  plugins: readonly PluginInfo[],
  tui: ReadonlyArray<{ readonly target: string; readonly version?: string }>,
  builtin = false,
) {
  const server = plugins
    .filter((plugin) => builtin || plugin.source.type !== "builtin")
    .map((plugin) => ({
      id: plugin.id ?? "-",
      version:
        plugin.source.type === "package"
          ? (plugin.source.version ?? "-")
          : plugin.source.type === "local"
            ? "local"
            : "-",
      target:
        plugin.source.type === "package"
          ? plugin.source.target
          : plugin.source.type === "local"
            ? plugin.source.path
            : plugin.source.type,
    }))
  const targets = tui
    .filter(
      (item) =>
        !plugins.some((plugin) =>
          plugin.source.type === "package"
            ? plugin.source.target === item.target
            : plugin.source.type === "local" &&
              (plugin.source.path === item.target ||
                (plugin.features.tui && path.dirname(plugin.source.path) === item.target)),
        ),
    )
    .filter((plugin, index, all) => all.findIndex((candidate) => candidate.target === plugin.target) === index)
    .map((plugin) => ({ id: "-", version: plugin.version ?? "-", target: plugin.target }))
  const rows = [...server, ...targets]
    .toSorted((a, b) => a.id.localeCompare(b.id) || a.target.localeCompare(b.target))
    // An ID, a version and a source are what a plugin's package or a project's plugin folder chose (class 9).
    .map((item) => [
      plain(item.id),
      plain(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(item.version) ? item.version.slice(0, 7) : item.version),
      plain(item.target),
    ])
  if (!rows.length) return ""
  const table = [["ID", "VERSION", "SOURCE"], ...rows]
  const widths = [0, 1].map((index) => Math.max(...table.map((row) => row[index].length)))
  return table.map((row) => `${row[0].padEnd(widths[0])}  ${row[1].padEnd(widths[1])}  ${row[2]}`).join(EOL)
}
