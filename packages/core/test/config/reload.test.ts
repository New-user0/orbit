import path from "path"
import fs from "fs/promises"
import { mkdirSync, writeFileSync } from "node:fs"
import { describe, expect, setDefaultTimeout } from "bun:test"
import { CompatNames } from "@orbit/compat/names"
import { Document, Event, Info } from "@orbit/schema/config"
import { Agent } from "@orbit/core/agent"
import { Command } from "@orbit/core/command"
import { Config } from "@orbit/core/config"
import { ConfigAgentPlugin } from "@orbit/core/config/plugin/agent"
import { ConfigCommandPlugin } from "@orbit/core/config/plugin/command"
import { ConfigProviderPlugin } from "@orbit/core/config/plugin/provider"
import { ConfigReferencePlugin } from "@orbit/core/config/plugin/reference"
import { ConfigCompatibilityPlugin } from "@orbit/core/config/plugin/compatibility"
import { ConfigSkillPlugin } from "@orbit/core/config/plugin/skill"
import { Bus } from "@orbit/core/bus"
import { Integration } from "@orbit/core/integration"
import { Plugin } from "@orbit/core/plugin"
import { PluginHost } from "@orbit/core/plugin/host"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { Provider } from "@orbit/core/provider"
import { Reference } from "@orbit/core/reference"
import { Skill } from "@orbit/core/skill"
import { ShellSelect } from "@orbit/core/shell/select"
import { Job } from "@orbit/core/job"
import { Global } from "@orbit/util/global"
import { Location } from "@orbit/core/location"
import { Credential } from "@orbit/core/credential"
import { WellKnown } from "@orbit/core/wellknown"
import { Watcher } from "@orbit/core/filesystem/watcher"
import { AppProcess } from "@orbit/util/process"
import { Deferred, Effect, Layer, Logger, Schema, Stream } from "effect"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { AbsolutePath } from "@orbit/core/schema"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "../plugin/fixture"
import { emptyCredentialNode, emptyWellknownNode } from "../fixture/config-nodes"
import { location } from "../fixture/location"
import { lateNative, processNative } from "../fixture/native-watcher"
import { tmpdir } from "../fixture/tmpdir"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

const it = testEffect(
  Layer.merge(PluginTestLayer, AppNodeBuilder.build(LayerNode.group([AppProcess.node, ShellSelect.node, Job.node]))),
)
// The process's native watches (the config's and the plugins', file and entries watches too), with each subscribe, update,
// end and failed end written to `seen` with the time since the row began, and handed to `noted` as it happens.
function recorded(seen: string[], began: number, noted?: (line: string) => void): Watcher.NativeInterface {
  const note = (line: string) => {
    seen.push(`${String(Date.now() - began).padStart(6)} ms ${line}`)
    noted?.(line)
  }
  const real = processNative(Watcher.binding, Watcher.backend())
  return Watcher.Native.of({
    subscribe: (input) => {
      const name = `${input.type} ${input.target}`
      note(`subscribe ${name}`)
      return real
        .subscribe({
          ...input,
          publish: (update) => {
            note(`update ${update.type} ${update.path}`)
            input.publish(update)
          },
          end: input.end && (() => (note(`ended ${name}`), input.end?.())),
        })
        .pipe(
          Effect.map((subscription) =>
            subscription
              ? {
                  ...subscription,
                  unsubscribe: () =>
                    subscription.unsubscribe().then(
                      () => void note(`unsubscribed ${name}`),
                      (error: unknown) => {
                        note(`unsubscribe rejected ${name}: ${error}`)
                        throw error
                      },
                    ),
                }
              : subscription,
          ),
        )
    },
  })
}
// The native watches with an update of a path dropped when it follows another of the path within `window` ms, which is what
// Bun's fs.watch on Linux does to a folder that is removed and made again at once.
function collapsing(real: Watcher.NativeInterface, window: number): Watcher.NativeInterface {
  return Watcher.Native.of({
    subscribe: (input) => {
      const last = new Map<string, number>()
      return real.subscribe({
        ...input,
        publish: (update) => {
          const now = Date.now()
          const before = last.get(update.path)
          last.set(update.path, now)
          if (before !== undefined && now - before < window) return
          input.publish(update)
        },
      })
    },
  })
}
const decode = Schema.decodeUnknownSync(Info)
const document = path.join(import.meta.dir, "orbit.json")

const probeSkill = (description: string) => `---\nname: probe\ndescription: ${description}\n---\nTest skill`

// Most rows here wait for the operating system to report a file change through the native watcher. On a machine with
// more busy processes than cores that report took longer than bun's 5 s default in about 30 of 100 runs, and the same
// runs passed with a 60 s limit (the rows end in about a second when the machine is not loaded), so the wait is latency
// and not a lost event; the limit bounds a wait that has no count of its own.
setDefaultTimeout(CORE_STALL_LIMIT)

describe("config plugin reloads", () => {
  for (const input of [
    { root: CompatNames.agents, global: false },
    { root: `../${CompatNames.vendor.directory}`, global: false },
    { root: `home/${CompatNames.agents}`, global: true },
    { root: `home/${CompatNames.vendor.directory}`, global: true },
  ]) {
    it.live(`loads skills when ${input.root} appears after startup`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const root = path.resolve(project, input.root)
            const file = path.join(project, "orbit.json")
            const seen: string[] = []
            const native = recorded(seen, Date.now())
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(project, "home"), { recursive: true })
              await fs.mkdir(path.join(project, "global"))
              await Bun.write(file, JSON.stringify({ shell: "initial" }))
            })
            return yield* Effect.gen(function* () {
              const config = yield* Config.Service
              const plugins = yield* Plugin.Service
              const skills = yield* Skill.Service
              const host = yield* PluginHost.make(plugins)
              // The machine running the test may keep skills of its own in roots above the fixture.
              const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
              yield* ConfigCompatibilityPlugin.Plugin.effect(host)
              expect(yield* probes).toEqual([])

              // Finish startup by observing an ordinary config reload before creating the root.
              yield* Effect.promise(() => Bun.write(file, JSON.stringify({ shell: "ready" })))
              yield* waitUntil(
                config.entries().pipe(Effect.map((entries) => Config.latest(entries, "shell") === "ready")),
              )
              const skill = path.join(root, "skills", "probe", "SKILL.md")
              yield* Effect.promise(() => Bun.write(skill, probeSkill("Hot reload")))
              yield* waitUntil(probes.pipe(Effect.map((items) => items.length === 1)))
              expect((yield* probes)[0]?.path).toBe(AbsolutePath.make(skill))
              yield* Effect.promise(() => fs.rm(root, { recursive: true }))
              yield* waitUntil(probes.pipe(Effect.map((items) => items.length === 0)))
              yield* Effect.promise(() => Bun.write(skill, probeSkill("Recreated")))
              yield* waitUntil(probes.pipe(Effect.map((items) => items[0]?.description === "Recreated")))
            }).pipe(
              // Name what the watches saw when the row ends in a timeout, so a recurrence shows its cause.
              Effect.timeoutOption("20 seconds"),
              Effect.flatMap((done) =>
                done._tag === "Some"
                  ? Effect.void
                  : Effect.sync(() => console.error(`no skill reload in 20 s; native watch calls:\n${seen.join("\n")}`)).pipe(
                      Effect.andThen(Effect.die(new Error("no skill reload in 20 s, see the native watch calls above"))),
                    ),
              ),
              Effect.provide(
                // A root in the folder above is read only when that folder is the project's root (D7).
                // The plugin's own watches go through `native` too, not only the config's.
                Layer.merge(
                  liveConfig(
                    project,
                    native,
                    { global: input.global },
                    input.root.startsWith("../") ? tmp.path : project,
                  ),
                  Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))),
                ),
              ),
            )
          }),
        ),
      ),
    )

    // The config watches only the root's own entry, so this skills folder, made in a root that was there all along, is
    // seen only through the plugin's watch of the root. The row above met the same case when the root was made a moment
    // before its skills folder and the plugin looked in between (Linux core, run 45964175972).
    it.live(`loads skills when ${input.root} is there at startup and its skills folder comes later`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const root = path.resolve(project, input.root)
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(project, "home"), { recursive: true })
              await fs.mkdir(path.join(project, "global"))
              await fs.mkdir(root, { recursive: true })
              await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ shell: "initial" }))
            })
            return yield* Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const skills = yield* Skill.Service
              const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
              yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))
              expect(yield* probes).toEqual([])
              const skill = path.join(root, "skills", "probe", "SKILL.md")
              yield* Effect.promise(() => Bun.write(skill, probeSkill("Later")))
              yield* waitUntil(probes.pipe(Effect.map((items) => items[0]?.description === "Later")))
              expect((yield* probes)[0]?.path).toBe(AbsolutePath.make(skill))
            }).pipe(
              Effect.provide(
                liveConfig(
                  project,
                  undefined,
                  { global: input.global },
                  input.root.startsWith("../") ? tmp.path : project,
                ),
              ),
            )
          }),
        ),
      ),
    )
  }

  // Bun keeps one fs.watch per path on Linux: while one stays open after its folder was removed and made again, a new
  // watch of the path hears nothing. A root that is removed and made again before the config's debounced reload reads
  // the change kept its dead watch of settings.json, and the plugin's watch of the root for its skills folder, opened
  // between the root and its skills folder, was dead too (Linux core, run 46097880990). Each source here is in the
  // state before: a root with no skills folder, removed and made again at once, then a skills folder a moment later.
  for (const input of [
    { root: CompatNames.agents, global: false },
    { root: `../${CompatNames.vendor.directory}`, global: false },
    { root: `home/${CompatNames.agents}`, global: true },
    { root: `home/${CompatNames.vendor.directory}`, global: true },
  ]) {
    it.live(`loads skills when ${input.root} is removed and made again, and its skills folder comes later`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const root = path.resolve(project, input.root)
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(project, "home"), { recursive: true })
              await fs.mkdir(path.join(project, "global"))
              await fs.mkdir(root, { recursive: true })
              await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ shell: "initial" }))
            })
            return yield* Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const skills = yield* Skill.Service
              const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
              yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))
              yield* Effect.sleep("500 millis")
              // Back to back, inside the config's debounce of its reload.
              yield* Effect.promise(async () => {
                await fs.rm(root, { recursive: true })
                await fs.mkdir(root)
              })
              yield* Effect.sleep("1500 millis")
              yield* Effect.promise(() => Bun.write(path.join(root, "skills", "probe", "SKILL.md"), probeSkill("Later")))
              // A skills folder that is never seen ends in the row's time limit.
              yield* waitUntil(probes.pipe(Effect.map((items) => items[0]?.description === "Later")))
            }).pipe(
              Effect.provide(
                liveConfig(
                  project,
                  undefined,
                  { global: input.global },
                  input.root.startsWith("../") ? tmp.path : project,
                ),
              ),
            )
          }),
        ),
      ),
    )
  }

  // Bun's fs.watch on Linux reports a folder that is removed and made again at once as one event (the two within 5 ms are
  // one; 20 of 20 tries). The first is read at once, when the folder is not there, and nothing reports it coming back. The
  // native watches here collapse an event on a path that follows another within 300 ms, which is what the system does to
  // the two, and the folder is made again in the moment its watch ends, as it is at once: made later, after the plugin
  // looked again (its look is 100 ms after the change), it is a change the system reports, which the 300 ms would drop.
  // A source that does not watch the folder again is lost for good (home/.agents, 3 of 25 runs with the machine busy,
  // before).
  for (const input of [
    { root: CompatNames.agents, global: false },
    { root: `../${CompatNames.vendor.directory}`, global: false },
    { root: `home/${CompatNames.agents}`, global: true },
    { root: `home/${CompatNames.vendor.directory}`, global: true },
  ]) {
    it.live(`loads skills when ${input.root} is made again after its removal was read, with the two events as one`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const root = path.resolve(project, input.root)
            const seen: string[] = []
            const skillsFolder = path.join(root, "skills")
            let removed = false
            let made = false
            const native = collapsing(
              recorded(seen, Date.now(), (line) => {
                if (!removed || made || line !== `unsubscribed file ${skillsFolder}`) return
                made = true
                mkdirSync(root)
              }),
              300,
            )
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(project, "home"), { recursive: true })
              await fs.mkdir(path.join(project, "global"))
              await fs.mkdir(root, { recursive: true })
              await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ shell: "initial" }))
            })
            return yield* Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const skills = yield* Skill.Service
              const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
              yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))
              // What the plugin does about the skills folder of the root, as the native watches saw it.
              const watches = (name: string) =>
                seen.filter((line) => line.includes(name) && line.endsWith(`${path.sep}skills`)).length
              yield* waitUntil(Effect.sync(() => watches("subscribe file") > 0))
              const before = watches("subscribe file")
              removed = true
              yield* Effect.promise(() => fs.rm(root, { recursive: true }))
              // The plugin's watch of the folder ended with it, and the folder was made again in that moment.
              yield* waitUntil(Effect.sync(() => made))
              // The row's time limit bounds the waits: a folder that is not watched again is never heard.
              yield* waitUntil(Effect.sync(() => watches("subscribe file") > before))
              yield* Effect.promise(() => Bun.write(path.join(root, "skills", "probe", "SKILL.md"), probeSkill("Later")))
              yield* waitUntil(probes.pipe(Effect.map((items) => items[0]?.description === "Later")))
            }).pipe(
              Effect.provide(
                // The plugin's own watches go through \`native\` too, not only the config's.
                Layer.merge(
                  liveConfig(project, native, { global: input.global }, input.root.startsWith("../") ? tmp.path : project),
                  Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))),
                ),
              ),
            )
          }),
        ),
      ),
    )
  }

  // A tree moved into `.orbit` with one rename: on Linux Parcel watched only its top folder, so an edit in a folder inside
  // it was never heard (3 of 3). The watch ends once the folders stop coming, and the config watches again, which reads
  // the whole tree. An edit is heard only by a watch that is ready, some time after the move, so an edit that is not
  // heard is made again; one that is never heard ends in the row's time limit.
  it.live("hears an edit in a folder that came inside a folder moved into .orbit", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = path.join(tmp.path, ".orbit")
          const staging = path.join(tmp.path, "staging", "agents")
          yield* Effect.promise(async () => {
            await fs.mkdir(root)
            await Bun.write(path.join(root, "orbit.json"), JSON.stringify({ shell: "a" }))
            await Bun.write(path.join(staging, "team", "helper.md"), "one")
          })
          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const heard: string[] = []
            yield* config.changes().pipe(
              Stream.runForEach((update) => Effect.sync(() => heard.push(update.path))),
              Effect.forkScoped({ startImmediately: true }),
            )
            yield* waitUntil(config.entries().pipe(Effect.map((entries) => Config.latest(entries, "shell") === "a")))
            // The move comes after the watch of `.orbit` is in place. Parcel reads a tree first and watches its folders after,
            // so a folder moved in between is never watched, and the config is read before its watches are made. A tree
            // of 10,000 files in `.orbit` widened that gap, and the move at once was never heard (3 of 3, Linux); waiting for
            // the watch to report a file first, it was (3 of 3). A file is reported only once the watch is in place, so it
            // is written again until it is.
            const ready = path.join(root, "ready")
            for (let index = 0; ; index++) {
              yield* Effect.promise(() => Bun.write(ready, `ready ${index}`))
              const done = yield* waitUntil(Effect.sync(() => heard.includes(ready))).pipe(Effect.timeoutOption("500 millis"))
              if (done._tag === "Some") break
            }
            yield* Effect.promise(() => fs.rename(staging, path.join(root, "agents")))
            const edit = path.join(root, "agents", "team", "helper.md")
            for (let index = 0; ; index++) {
              yield* Effect.promise(() => Bun.write(edit, `edit ${index}`))
              const done = yield* waitUntil(Effect.sync(() => heard.includes(edit))).pipe(Effect.timeoutOption("500 millis"))
              if (done._tag === "Some") break
            }
          }).pipe(Effect.provide(liveConfig(tmp.path)))
        }),
      ),
    ),
  )

  // The config watches the folder of a project's .orbit as a folder. The watch ends when the folder is removed, and the
  // config watches the new one: a folder that is removed and made again before the config reads the change keeps its old
  // watch otherwise, and an edit later is heard by nothing.
  it.live("hears an edit in .orbit after it was removed and made again", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = path.join(tmp.path, ".orbit")
          const file = path.join(root, "orbit.json")
          yield* Effect.promise(async () => {
            await fs.mkdir(root)
            await Bun.write(file, JSON.stringify({ shell: "a" }))
          })
          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const shell = (value: string) =>
              config.entries().pipe(Effect.map((entries) => Config.latest(entries, "shell") === value))
            yield* waitUntil(shell("a"))
            yield* Effect.promise(async () => {
              await fs.rm(root, { recursive: true })
              await fs.mkdir(root)
              await Bun.write(file, JSON.stringify({ shell: "b" }))
            })
            yield* waitUntil(shell("b"))
            // An edit is heard only by a watch of the new folder, which is ready some time after the reload that read it, so an
            // edit that is not heard is made again. An edit that is never heard ends in the row's time limit.
            for (let edit = 0; ; edit++) {
              yield* Effect.promise(() => Bun.write(file, JSON.stringify({ shell: `c${edit}` })))
              const heard = yield* waitUntil(shell(`c${edit}`)).pipe(Effect.timeoutOption("500 millis"))
              if (heard._tag === "Some") break
            }
          }).pipe(Effect.provide(liveConfig(tmp.path)))
        }),
      ),
    ),
  )

  // The plugin looks into a folder only once its watch of that folder is in place, so what is written while the watch is
  // still being made is found by that look, since the watch will not report it. Each watch here writes the skill before
  // it subscribes, which is where a slow native subscription leaves such a write: into a skills folder that is there
  // (the directory watch), and into a root that has none yet (the root's watch for its skills folder).
  for (const row of [
    { name: "lists a compatibility skills folder after its watch is in place", type: "directory", made: "probe" },
    { name: "looks again for a skills folder made while the root's watch is made", type: "file", made: "root" },
  ] as const) {
    it.live(row.name, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const root = path.join(project, CompatNames.agents)
            const skill = path.join(root, "skills", "probe", "SKILL.md")
            yield* Effect.promise(async () => {
              await fs.mkdir(path.join(project, "home"), { recursive: true })
              await fs.mkdir(path.join(project, "global"))
              await fs.mkdir(row.made === "probe" ? path.dirname(skill) : root, { recursive: true })
              await Bun.write(path.join(project, "orbit.json"), JSON.stringify({ shell: "initial" }))
            })
            const real = processNative(Watcher.binding, Watcher.backend())
            const native = Watcher.Native.of({
              subscribe: (input) =>
                input.type === row.type && path.basename(input.target) === "skills"
                  ? Effect.sleep("100 millis").pipe(
                      Effect.andThen(Effect.promise(() => Bun.write(skill, probeSkill("During the watch")))),
                      Effect.andThen(real.subscribe(input)),
                    )
                  : real.subscribe(input),
            })
            return yield* Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const skills = yield* Skill.Service
              const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
              yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))
              yield* waitUntil(probes.pipe(Effect.map((items) => items[0]?.description === "During the watch")))
            }).pipe(
              Effect.provide(
                // The plugin's own watches go through `native` too, not only the config's.
                Layer.merge(
                  liveConfig(project, native),
                  Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))),
                ),
              ),
            )
          }),
        ),
      ),
    )
  }

  it.live("loads no compatibility skills and watches no compatibility roots when compatibility is off", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          const file = path.join(project, "orbit.json")
          const skill = path.join(project, CompatNames.agents, "skills", "probe", "SKILL.md")
          const watched: Parameters<Watcher.NativeInterface["subscribe"]>[0][] = []
          const native = Watcher.Native.of({
            subscribe: (input) => Effect.sync(() => (watched.push(input), { unsubscribe: () => Promise.resolve() })),
          })
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(project, "home"), { recursive: true })
            await fs.mkdir(path.join(project, "global"))
            // The root and its skill exist before startup, so only the switch can keep them out.
            await Bun.write(skill, probeSkill("Switched off"))
            await Bun.write(file, JSON.stringify({ shell: "initial" }))
          })
          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const plugins = yield* Plugin.Service
            const skills = yield* Skill.Service
            yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))

            // Observe an ordinary reload, then give a rescan time to run, before concluding nothing loads.
            yield* Effect.promise(() => Bun.write(file, JSON.stringify({ shell: "ready" })))
            yield* waitUntil(
              config.entries().pipe(Effect.map((entries) => Config.latest(entries, "shell") === "ready")),
            )
            yield* Effect.sleep("300 millis")

            expect((yield* skills.list()).filter((item) => item.id === "probe")).toEqual([])
            expect(yield* config.compat()).toEqual({ enabled: false, roots: [] })
            const names = watched.flatMap((input) => (input.type === "entries" ? input.names : []))
            expect(names).toContain("orbit.json")
            for (const name of [CompatNames.agents, CompatNames.vendor.directory]) expect(names).not.toContain(name)
            expect(watched.filter((input) => input.target.includes(`${path.sep}skills`))).toEqual([])
          }).pipe(
            Effect.provide(
              liveConfig(project, native, {
                global: false,
                content: JSON.stringify({ compatibility: { enabled: false } }),
              }),
            ),
          )
        }),
      ),
    ),
  )

  it.live("drops and restores compatibility skills as the switch in user config changes", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          const user = path.join(project, "global", "orbit.json")
          const skill = path.join(project, CompatNames.agents, "skills", "probe", "SKILL.md")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(project, "home"), { recursive: true })
            await Bun.write(skill, probeSkill("Switch"))
            await Bun.write(user, JSON.stringify({ shell: "initial" }))
          })
          return yield* Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            const skills = yield* Skill.Service
            const probes = skills.list().pipe(Effect.map((items) => items.filter((item) => item.id === "probe")))
            yield* ConfigCompatibilityPlugin.Plugin.effect(yield* PluginHost.make(plugins))
            expect(yield* probes).toHaveLength(1)

            yield* Effect.promise(() => Bun.write(user, JSON.stringify({ compatibility: { enabled: false } })))
            yield* waitUntil(probes.pipe(Effect.map((items) => items.length === 0)))

            yield* Effect.promise(() => Bun.write(user, JSON.stringify({ compatibility: { enabled: true } })))
            yield* waitUntil(probes.pipe(Effect.map((items) => items.length === 1)))
          }).pipe(Effect.provide(liveConfig(project, undefined, { global: true })))
        }),
      ),
    ),
  )

  it.live("retains readiness signalled synchronously during initial config startup", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) => {
        const native = Watcher.Native.of({
          subscribe: (input) =>
            Effect.sync(() => {
              if (input.type === "entries" && input.target === tmp.path) {
                // No event is emitted: only synchronous readiness can trigger the reload.
                writeFileSync(path.join(tmp.path, "orbit.json"), JSON.stringify({ references: { docs: "./docs" } }))
              }
              return { unsubscribe: () => Promise.resolve() }
            }),
        })
        return Effect.gen(function* () {
          const plugins = yield* Plugin.Service
          const references = yield* Reference.Service
          const host = yield* PluginHost.make(plugins)
          yield* ConfigReferencePlugin.Plugin.effect(host)
          yield* waitUntil(references.list().pipe(Effect.map((items) => items.some((item) => item.name === "docs"))))
          expect((yield* references.list())[0]?.path).toBe(AbsolutePath.make(path.join(tmp.path, "docs")))
        }).pipe(Effect.provide(liveConfig(tmp.path, native)))
      }),
    ),
  )

  it.live("loads the first config written while a new directory watch is starting", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const root = path.join(tmp.path, ".orbit")
          const parent = yield* Deferred.make<(update: Watcher.Update) => void>()
          const starting = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const native = Watcher.Native.of({
            subscribe: (input) =>
              Effect.gen(function* () {
                if (input.type === "entries" && input.target === tmp.path) {
                  yield* Deferred.succeed(parent, input.publish)
                }
                if (input.type === "directory" && input.target === root) {
                  yield* Deferred.succeed(starting, undefined)
                  yield* Deferred.await(release)
                }
                return { unsubscribe: () => Promise.resolve() }
              }),
          })
          return yield* Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            const references = yield* Reference.Service
            const host = yield* PluginHost.make(plugins)
            yield* ConfigReferencePlugin.Plugin.effect(host)
            const publish = yield* Deferred.await(parent)
            yield* Effect.promise(() => fs.mkdir(root))
            publish({ path: root, type: "create" })
            yield* Deferred.await(starting)
            // No file event: the recursive native watch has not been acquired yet.
            yield* Effect.promise(() =>
              fs.writeFile(path.join(root, "orbit.json"), JSON.stringify({ references: { docs: "./docs" } })),
            )
            yield* Deferred.succeed(release, undefined)
            yield* waitUntil(references.list().pipe(Effect.map((items) => items.some((item) => item.name === "docs"))))
            expect((yield* references.list())[0]?.path).toBe(AbsolutePath.make(path.join(root, "docs")))
          }).pipe(Effect.provide(liveConfig(tmp.path, native)))
        }),
      ),
    ),
  )

  for (const input of [
    { file: "orbit.json", empty: false },
    { file: "../orbit.jsonc", empty: false },
    { file: ".orbit/orbit.json", empty: false },
    { file: "../.orbit/orbit.jsonc", empty: true },
  ]) {
    it.live(`loads references when ${input.file} is first created and keeps watching it`, () =>
      Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const target = path.resolve(project, input.file)
            yield* Effect.promise(() => fs.mkdir(project))
            return yield* Effect.gen(function* () {
              const plugins = yield* Plugin.Service
              const references = yield* Reference.Service
              const host = yield* PluginHost.make(plugins)
              yield* ConfigReferencePlugin.Plugin.effect(host)
              expect(yield* references.list()).toEqual([])

              if (input.empty) {
                yield* Effect.promise(() => fs.mkdir(path.dirname(target)))
                const config = yield* Config.Service
                yield* waitUntil(
                  config
                    .entries()
                    .pipe(
                      Effect.map((entries) =>
                        entries.some((entry) => entry.type === "directory" && entry.path === path.dirname(target)),
                      ),
                    ),
                )
              }
              yield* Effect.promise(async () => {
                await fs.mkdir(path.dirname(target), { recursive: true })
                await fs.writeFile(target, JSON.stringify({ references: { docs: "./docs" } }))
              })
              yield* waitUntil(
                references.list().pipe(Effect.map((items) => items.some((item) => item.name === "docs"))),
              )
              expect((yield* references.list())[0]?.path).toBe(
                AbsolutePath.make(path.join(path.dirname(target), "docs")),
              )
              yield* Effect.promise(() => fs.writeFile(target, JSON.stringify({ references: { next: "./next" } })))
              yield* waitUntil(
                references.list().pipe(Effect.map((items) => items.length === 1 && items[0]?.name === "next")),
              )

              yield* Effect.promise(() =>
                fs.rm(input.file.includes(".orbit/") ? path.dirname(target) : target, { recursive: true }),
              )
              yield* waitUntil(references.list().pipe(Effect.map((items) => items.length === 0)))
              yield* Effect.promise(async () => {
                await fs.mkdir(path.dirname(target), { recursive: true })
                await fs.writeFile(target, JSON.stringify({ references: { docs: "./docs" } }))
              })
              yield* waitUntil(
                references.list().pipe(Effect.map((items) => items.length === 1 && items[0]?.name === "docs")),
              )
              yield* Effect.promise(() => fs.writeFile(target, JSON.stringify({ references: { next: "./next" } })))
              yield* waitUntil(
                references.list().pipe(Effect.map((items) => items.length === 1 && items[0]?.name === "next")),
              )
            }).pipe(
              Effect.provide(
                // A file in the folder above is read only when that folder is the project's root (D7).
                liveConfig(project, undefined, undefined, input.file.startsWith("../") ? tmp.path : project),
              ),
            )
          }),
        ),
      ),
    )
  }

  it.effect("preserves reference precedence and insertion order across documents", () =>
    Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      const references = yield* Reference.Service
      const host = yield* PluginHost.make(plugins)
      yield* references.transform((editor) =>
        editor.add(
          "external",
          Reference.LocalSource.make({ type: "local", path: AbsolutePath.make("/references/external") }),
        ),
      )
      yield* ConfigReferencePlugin.Plugin.effect(host)

      const result = yield* references.list()
      expect(result.map((reference) => reference.name)).toEqual(["external", "shared", "first", "second"])
      expect(result.find((reference) => reference.name === "shared")?.path).toBe(
        AbsolutePath.make(path.resolve("/config/second/shared")),
      )
    }).pipe(
      Effect.provide(
        Config.testLayer([
          referenceConfig("/config/first/orbit.json", {
            shared: "./shared",
            first: "./first",
          }),
          referenceConfig("/config/second/orbit.json", {
            shared: "./shared",
            second: "./second",
          }),
        ]),
      ),
      Effect.provideService(Global.Service, Global.Service.of(Global.make())),
    ),
  )

  // A skills folder is watched before it is read, and again on every reload, which asks for its watches again: a skill
  // written the moment a load is over is heard though each folder watch is armed 300 ms after it is asked for, as Parcel's
  // is on a busy machine.
  it.live("hears a skill written the moment a load is over, with folder watches armed late", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const folder = path.join(tmp.path, "skills")
          yield* Effect.promise(() => fs.mkdir(folder))
          const document = new Document({
            type: "document",
            path: AbsolutePath.make(path.join(tmp.path, "orbit.json")),
            info: decode({ skills: [folder] }),
          })
          return yield* Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            const skills = yield* Skill.Service
            const has = (id: string) => skills.list().pipe(Effect.map((items) => items.some((item) => item.id === id)))
            const skill = (id: string) => `---\nname: ${id}\ndescription: ${id}\n---\nTest skill`
            yield* ConfigSkillPlugin.Plugin.effect(yield* PluginHost.make(plugins))
            // The first load, and the reload that the first skill causes.
            yield* Effect.promise(() => Bun.write(path.join(folder, "first", "SKILL.md"), skill("first")))
            // The row's time limit bounds the waits: a skill that is never heard is never loaded.
            yield* waitUntil(has("first"))
            yield* Effect.promise(() => Bun.write(path.join(folder, "second", "SKILL.md"), skill("second")))
            yield* waitUntil(has("second"))
          }).pipe(
            Effect.provide(
              Layer.merge(
                Config.testLayer([document]),
                Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, lateNative(300)))),
              ),
            ),
            Effect.provideService(Global.Service, Global.Service.of(Global.make())),
          )
        }),
      ),
    ),
  )

  // The skill folders are copies in the row's own folder: the config's skill watch outlives the row on Windows
  // (test/fixture/native-watcher.ts), and a folder of the checkout would keep it live, where the row's folder ends it
  // when the row removes it.
  it.live("reloads config-backed domains without reloading external plugins", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.tap((tmp) =>
        Effect.promise(() => fs.cp(path.join(import.meta.dir, "fixture", "skills"), tmp.path, { recursive: true })),
      ),
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          const providers = yield* Provider.Service
          const commands = yield* Command.Service
          const integrations = yield* Integration.Service
          const bus = yield* Bus.Service
          const plugins = yield* Plugin.Service
          const references = yield* Reference.Service
          const skills = yield* Skill.Service
          const host = yield* PluginHost.make(plugins)
          const test = yield* Config.Test

          yield* ConfigAgentPlugin.Plugin.effect(host)
          yield* ConfigCommandPlugin.Plugin.effect(host)
          yield* ConfigSkillPlugin.Plugin.effect(host)
          yield* ConfigReferencePlugin.Plugin.effect(host)
          yield* ConfigProviderPlugin.Plugin.effect(host)

          expect((yield* agents.get(Agent.ID.make("first")))?.description).toBe("First agent")
          expect((yield* commands.get("first"))?.description).toBe("First command")
          expect(yield* integrations.get(Integration.ID.make("first"))).toBeDefined()
          expect((yield* skills.list()).some((skill) => skill.id === "first")).toBe(true)
          expect((yield* references.list()).map((reference) => reference.name)).toEqual(["first"])
          expect(yield* providers.get(Provider.ID.make("first"))).toBeDefined()

          yield* test.setEntries([config("second", tmp.path)])
          yield* Effect.yieldNow
          yield* bus.publish(Event.Updated, {})
          yield* waitUntil(
            Effect.gen(function* () {
              return (
                (yield* agents.get(Agent.ID.make("first"))) === undefined &&
                (yield* agents.get(Agent.ID.make("second")))?.description === "Second agent" &&
                (yield* commands.get("first")) === undefined &&
                (yield* commands.get("second"))?.description === "Second command" &&
                (yield* integrations.get(Integration.ID.make("first"))) === undefined &&
                (yield* integrations.get(Integration.ID.make("second"))) !== undefined &&
                (yield* references.list()).some((reference) => reference.name === "second") &&
                (yield* providers.get(Provider.ID.make("first"))) === undefined &&
                (yield* providers.get(Provider.ID.make("second"))) !== undefined &&
                // Skills are read from disk, so they finish after the domains above; waiting for them is what makes the two
                // checks below read the state after the reload, not a state it has not reached yet.
                (yield* skills.list()).every((skill) => skill.id !== "first") &&
                (yield* skills.list()).some((skill) => skill.id === "second")
              )
            }),
          )

          expect((yield* skills.list()).some((skill) => skill.id === "first")).toBe(false)
          expect((yield* skills.list()).some((skill) => skill.id === "second")).toBe(true)
        }).pipe(
          Effect.provide(Config.testLayer([config("first", tmp.path)])),
          Effect.provideService(Global.Service, Global.Service.of(Global.make())),
        ),
      ),
    ),
  )

  // Class 4 (FU-M4-214). A reference whose path is rooted but names no drive is left out with a warning each time the
  // config is read, a reload included: the config starts with no reference and a reload brings one such reference and a
  // relative one, the control that shows the reload was read. Mutation: the reload going back to
  // `ctx.reference.reload()` alone, with no `warnDriveless`, in `config/plugin/reference.ts` drops the warning.
  ;(process.platform === "win32" ? it.live : it.live.skip)(
    "warns of a reference that names no drive when a reload brings it, and leaves it out",
    () => {
      const warnings: string[] = []
      return Effect.gen(function* () {
        const bus = yield* Bus.Service
        const plugins = yield* Plugin.Service
        const references = yield* Reference.Service
        const host = yield* PluginHost.make(plugins)
        const test = yield* Config.Test
        yield* ConfigReferencePlugin.Plugin.effect(host)
        expect(yield* references.list()).toEqual([])

        yield* test.setEntries([
          referenceConfig(path.join(import.meta.dir, "orbit.json"), { rooted: "/references/rooted", docs: "./docs" }),
        ])
        yield* Effect.yieldNow
        yield* bus.publish(Event.Updated, {})
        yield* waitUntil(references.list().pipe(Effect.map((items) => items.some((item) => item.name === "docs"))))

        expect((yield* references.list()).map((item) => item.name)).toEqual(["docs"])
        expect(warnings.filter((line) => line.includes("/references/rooted"))).toHaveLength(1)
      }).pipe(
        Effect.provide(Config.testLayer([])),
        Effect.provideService(Global.Service, Global.Service.of(Global.make())),
        Effect.provide(
          Logger.layer([
            Logger.make((entry) => {
              const text = JSON.stringify([entry.message])
              if (text.includes("names no drive")) warnings.push(text)
            }),
          ]),
        ),
      )
    },
  )
})

function liveConfig(
  directory: string,
  native?: Watcher.NativeInterface,
  options: Config.Options = { global: false },
  projectDirectory = directory,
) {
  return AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node, Reference.node, Global.node, Location.node]), [
    Config.node.replace(Config.configured(options)),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of(
          location(
            { directory: AbsolutePath.make(directory) },
            { projectDirectory: AbsolutePath.make(projectDirectory) },
          ),
        ),
      ),
    ),
    Global.node.replace(
      Global.layerWith({ config: path.join(directory, "global"), home: path.join(directory, "home") }),
    ),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    ...(native
      ? [Watcher.node.replace(Watcher.layer().pipe(Layer.provide(Layer.succeed(Watcher.Native, native))))]
      : []),
  ])
}

// The reference names the row's folder, drive included: a rooted path with no drive is left out on Windows. The string
// form is a local path on every platform, as it starts with `/` or, on Windows, with a drive letter.
function config(name: string, folder: string) {
  return new Document({
    type: "document",
    path: AbsolutePath.make(document),
    info: decode({
      agents: { [name]: { description: `${title(name)} agent`, mode: "subagent" } },
      commands: { [name]: { template: `${title(name)} command`, description: `${title(name)} command` } },
      skills: [path.join(folder, `${name}-source`)],
      references: { [name]: path.join(folder, "references", name) },
      providers: { [name]: { models: { chat: { name: `${title(name)} model` } } } },
    }),
  })
}

function referenceConfig(file: string, references: Record<string, string>) {
  return new Document({
    type: "document",
    path: AbsolutePath.make(file),
    info: decode({ references }),
  })
}

function title(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1)
}

// A file watch has no promise of how soon it reports, so the wait has no count of its own, which reported a loaded
// machine as a wrong result: the test's time limit bounds it and reports a timeout as a timeout.
const waitUntil = Effect.fnUntraced(function* (condition: Effect.Effect<boolean>) {
  while (!(yield* condition)) yield* Effect.sleep("10 millis")
})
