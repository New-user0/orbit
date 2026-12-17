export * as ConfigReferencePlugin from "./reference.js"

import { define } from "@orbit/plugin/effect/plugin"
import { Document, type Entry } from "@orbit/schema/config"
import { ConfigReference } from "@orbit/schema/config/reference"
import path from "path"
import { Effect } from "effect"
import { Config } from "../../config.js"
import { ConfigVariable } from "../variable.js"
import { Reference } from "../../reference.js"
import { AbsolutePath } from "../../schema.js"
import { Global } from "@orbit/util/global"
import { Location } from "../../location.js"
import { ConfigEntryObserver } from "./entry-observer.js"

export const Plugin = define({
  id: "orbit.config.reference",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const location = yield* Location.Service
    const global = yield* Global.Service
    const loaded = yield* ConfigEntryObserver.observe(
      config,
      ctx.event,
      config.entries().pipe(Effect.flatMap(warnDriveless), Effect.andThen(ctx.reference.reload())),
    )
    yield* warnDriveless(loaded.entries)
    yield* ctx.reference.transform((editor) => {
      for (const doc of loaded.entries.filter((entry): entry is Document => entry.type === "document")) {
        const directory = doc.path ? path.dirname(doc.path) : location.directory
        for (const [name, entry] of Object.entries(doc.info.references ?? {})) {
          if (!validAlias(name) || driveless(entry) !== undefined) continue
          const description = typeof entry === "string" ? undefined : entry.description
          const hidden = typeof entry === "string" ? undefined : entry.hidden
          editor.add(
            name,
            local(entry)
              ? Reference.LocalSource.make({
                  type: "local",
                  path: AbsolutePath.make(
                    localPath(directory, global.home, typeof entry === "string" ? entry : entry.path),
                  ),
                  ...(description === undefined ? {} : { description }),
                  ...(hidden === undefined ? {} : { hidden }),
                })
              : Reference.GitSource.make({
                  type: "git",
                  repository: typeof entry === "string" ? entry : entry.repository,
                  ...(entry.branch === undefined ? {} : { branch: entry.branch }),
                  ...(description === undefined ? {} : { description }),
                  ...(hidden === undefined ? {} : { hidden }),
                }),
          )
        }
      }
    })
  }),
})

// A rooted path with no drive is read against the working folder's drive, so it names another folder wherever the
// process starts (class 4). It is left out, with a warning each time the config is read.
const warnDriveless = (entries: readonly Entry[]) =>
  Effect.forEach(
    entries
      .filter((entry): entry is Document => entry.type === "document")
      .flatMap((doc) => Object.values(doc.info.references ?? {}).flatMap((entry) => driveless(entry) ?? [])),
    (value) =>
      Effect.logWarning("reference not added: its path names no drive; write it with the drive letter", {
        path: value,
      }),
    { discard: true },
  )

// The path of a local reference that names no drive, if it is one.
function driveless(entry: ConfigReference.Entry) {
  if (!local(entry)) return undefined
  const value = typeof entry === "string" ? entry : entry.path
  return ConfigVariable.driveless(value) ? value : undefined
}

function validAlias(name: string) {
  return name.length > 0 && !/[\/\s`,]/.test(name)
}

function local(entry: ConfigReference.Entry): entry is string | ConfigReference.Local {
  return typeof entry === "string"
    ? entry.startsWith(".") || entry.startsWith("/") || entry.startsWith("~")
    : "path" in entry
}

function localPath(directory: string, home: string, value: string) {
  if (value.startsWith("~/")) return path.join(home, value.slice(2))
  return path.isAbsolute(value) ? value : path.resolve(directory, value)
}
