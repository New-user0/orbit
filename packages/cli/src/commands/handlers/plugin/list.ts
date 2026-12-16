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
    // Like the terminal UI, list project folders only after the server confirms trust. Older servers cannot confirm it.
    const status = yield* call((signal) =>
      client.location.trust.get({ location: { directory: process.cwd() } }, { signal }),
    ).pipe(Effect.catchIf(unsupported, () => Effect.succeed({ trusted: false, directory: undefined })))
    const local = yield* Effect.promise(() => localPluginDirectories(process.cwd(), global))
    const listed = yield* Effect.promise(() => trustedPluginDirectories(local, status.trusted, status.directory))
    // A project's plugin that leads out of its root is not loaded, so it is not listed either (class 4).
    const discovered = yield* Effect.promise(() =>
      Promise.all([
        discoverPluginTargets(listed.own),
        discoverPluginTargets(listed.project, pluginRoot(local, status.directory)),
      ]),
    )
    const npm = yield* Npm.Service
    const targets = discovered.flatMap((result) => result.targets)
    const configured = yield* Effect.forEach([...(info.plugins ?? []), ...targets], (entry) =>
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
    const skipped = discovered.flatMap((result) =>
      result.skipped.map((item) => ({ target: item.path, skipped: item.reason })),
    )
    const output = format(response.data, [...configured.flat(), ...skipped], input.builtin)
    if (!output) {
      process.stdout.write("No plugins found" + EOL)
      return
    }
    process.stdout.write(output + EOL)
  }),
)

export function format(
  plugins: readonly PluginInfo[],
  tui: ReadonlyArray<{ readonly target: string; readonly version?: string; readonly skipped?: string }>,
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
    .filter((item) => item.skipped === undefined)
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
  const skipped = tui
    .filter((item) => item.skipped !== undefined)
    .map((item) => ({ id: "-", version: "-", target: `${item.target} (skipped: ${item.skipped})` }))
  const rows = [...server, ...targets, ...skipped]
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
