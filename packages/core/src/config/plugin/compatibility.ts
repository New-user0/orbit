export * as ConfigCompatibilityPlugin from "./compatibility.js"

import { define } from "@orbit/plugin/effect/plugin"
import { Trust } from "@orbit/schema/trust"
import { FSUtil } from "@orbit/util/fs-util"
import { LinkShare } from "@orbit/util/link-share"
import path from "path"
import { Deferred, Effect, FiberMap, PubSub, Semaphore, Stream } from "effect"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { Watcher } from "../../filesystem/watcher.js"
import { ProjectTrust } from "../../project-trust.js"
import { Skill } from "../../skill.js"
import { SkillFile } from "./skill-file.js"

export const Plugin = define({
  id: "orbit.config.compatibility",
  effect: Effect.fn(function* (ctx) {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const trust = yield* ProjectTrust.Service
    const watcher = yield* Watcher.Service
    const watches = yield* FiberMap.make<string>()
    const changes = yield* PubSub.sliding<string>(1)
    const lock = Semaphore.makeUnsafe(1)
    const skills: Skill.Info[] = []

    // Returns once the watch is in place, so what the caller reads next cannot change unseen. A second root that leads
    // to the same folder replaces the first one's watch, which shares its native subscription.
    const watch = Effect.fn("ConfigCompatibilityPlugin.watch")(function* (target: string, type: "file" | "directory") {
      const ready = yield* Deferred.make<void>()
      const updates = yield* watcher.subscribe({ path: target, type }, Deferred.succeed(ready, undefined))
      yield* FiberMap.run(
        watches,
        `${type}:${target}`,
        Watcher.follow(
          updates,
          (update) => PubSub.publish(changes, update.path),
          // A watch that ended is made again by the refresh this asks for.
          PubSub.publish(changes, target),
        ).pipe(
          // A watch the platform cannot make ends at once, and must not leave the refresh waiting.
          Effect.ensuring(Deferred.succeed(ready, undefined)),
        ),
        { startImmediately: true },
      )
      yield* Deferred.await(ready)
    })

    const refresh = Effect.fn("ConfigCompatibilityPlugin.refresh")(
      function* () {
        yield* FiberMap.clear(watches)
        // Switched off, there are no roots: nothing is watched and no skill loads.
        const roots = (yield* config.compat()).roots
        const loaded = new Map<Skill.ID, Skill.Info>()
        for (const root of roots) {
          const directory = path.join(root.path, "skills")
          // A link to a share is not resolved: realpath connects to it, and this runs before trust is asked.
          if (yield* LinkShare.blocked(fs, directory)) continue
          const found = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined))
          // The config watches a root's own entry only, so a skills folder made in a root that is already there is
          // reported by nothing else: the root is watched for it, and looked at again once that watch is in place.
          if (!found && (yield* fs.isDir(root.path)) && (yield* trust.supplies(root, directory)))
            yield* watch(directory, "file")
          // A skills folder that appeared while the watch was made can be a link to a share too, so it is checked as the
          // first look was before it is resolved.
          const resolved =
            found ??
            ((yield* LinkShare.blocked(fs, directory))
              ? undefined
              : yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => undefined)))
          if (!resolved) continue
          // Until the root's folder is trusted, a skills folder that a link leads out of it is not scanned, and neither
          // is a skill that a link leads out of it: they are not the repository's to supply.
          if (!(yield* trust.supplies(root, directory))) continue
          yield* watch(resolved, "directory")
          const files = yield* LinkShare.scan(fs, resolved, ["{*.md,**/SKILL.md}"])
          for (const filepath of files.toSorted()) {
            if (!(yield* trust.supplies(root, filepath))) continue
            const content = yield* fs.readFileStringSafe(filepath).pipe(Effect.orElseSucceed(() => undefined))
            if (!content) continue
            const parsed = SkillFile.parse(resolved, filepath, content)
            if (parsed._tag === "Parsed") loaded.set(parsed.skill.id, parsed.skill)
          }
        }
        skills.splice(0, skills.length, ...loaded.values())
      },
      (effect) => lock.withPermit(effect),
    )

    const reload = refresh().pipe(Effect.andThen(ctx.skill.reload()))
    const updates = yield* PubSub.subscribe(changes)
    yield* Stream.fromSubscription(updates).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* config.changes().pipe(
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    // Turning compatibility on or off arrives as a config update, not as a file change.
    yield* ctx.event.subscribe().pipe(
      Stream.filter((event) => event.type === "config.updated"),
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    // A grant or a revoke changes which skills a link may lead to. The config does not reload for a project that has none
    // of its own, and a root of another product is no part of it, so this does not wait for a config update.
    yield* bus.subscribe(Trust.Event.Updated).pipe(
      Stream.runForEach(() => reload),
      Effect.forkScoped({ startImmediately: true }),
    )
    yield* refresh()
    yield* ctx.skill.transform((editor) => {
      for (const skill of skills) editor.add(skill)
    })
  }),
})
