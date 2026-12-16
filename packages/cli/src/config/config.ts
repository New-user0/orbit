export * as Config from "./config"

import { Global } from "@orbit/util/global"
import { Flock } from "@orbit/util/flock"
import { replaceFileEffect } from "@orbit/util/replace-file"
import { Context, Effect, FileSystem, Layer, Option, Schema } from "effect"
import { produce, type Draft } from "immer"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import path from "path"
import { ConfigMigration } from "./migrate"
import { Info, normalizeLegacyTabs, SchemaURL } from "./schema"

export * from "./schema"

export interface Interface {
  readonly path: string
  readonly get: () => Effect.Effect<Info>
  readonly update: (update: (draft: Draft<Info>) => void) => Effect.Effect<Info, Error>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/cli/config/Config") {}

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const readConfig = Effect.fnUntraced(function* (record: Record<string, unknown> | undefined) {
  const config = ConfigMigration.decode(record ?? {})
  yield* ConfigMigration.warnInvalid(config.invalid)
  return config.info
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const global = yield* Global.Service
    const file = path.join(global.config, "cli.json")
    const content = process.env.ORBIT_CLI_CONFIG_CONTENT
      ? yield* readConfig(parseRecord(process.env.ORBIT_CLI_CONFIG_CONTENT))
      : undefined

    const read = fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined))

    const write = Effect.fnUntraced(function* (text: string) {
      const temp = file + ".tmp"
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* fs.writeFileString(temp, text, { mode: 0o600 })
      yield* replaceFileEffect(fs, temp, file)
    })

    const migrate = ConfigMigration.run({ file, config: global.config, state: global.state }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    )
    const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const lock = yield* restore(
              Effect.promise((signal) => Flock.acquire(file, { dir: path.join(global.state, "locks"), signal })),
            )
            yield* Effect.addFinalizer(() => Effect.promise(() => lock.release()))
            return yield* restore(effect)
          }),
        ),
      )

    const get = Effect.fn("cli.config.get")(() =>
      withLock(
        Effect.gen(function* () {
          const migration = yield* migrate.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("failed to migrate cli config", { cause }).pipe(Effect.as(undefined)),
            ),
          )
          if (migration?.cause)
            yield* Effect.logWarning("failed to persist migrated cli config", { cause: migration.cause })
          if (migration) return yield* merge(migration.info, content)
          const text = yield* read
          const config = yield* readConfig(text === undefined ? undefined : parseRecord(text))
          return yield* merge(config, content)
        }),
      ),
    )

    const update = Effect.fn("cli.config.update")((update: (draft: Draft<Info>) => void) =>
      withLock(
        Effect.gen(function* () {
          const migration = yield* migrate
          if (migration?.cause) return yield* Effect.failCause(migration.cause)
          const text = yield* read
          const before = text === undefined ? {} : parseRecord(text)
          if (!before) return yield* Effect.fail(new Error("Invalid CLI config update"))
          const base = ConfigMigration.decode(before)
          if (!migration) yield* ConfigMigration.warnInvalid(base.invalid)
          const current = yield* merge(migration?.info ?? base.info, content)
          const previous: Record<string, unknown> = { ...current }
          const next: Record<string, unknown> = { ...produce(current, update) }
          // Restore dropped settings on both sides of the diff so JSONC edits touch only changed leaves.
          for (const key of base.invalid) {
            if (!Object.hasOwn(next, key) || Object.is(previous[key], next[key])) continue
            const raw = before[key]
            const value = next[key]
            previous[key] = raw
            if (isRecord(raw) && isRecord(value)) next[key] = mergeRecords(raw, value)
          }
          const edits = changes(previous, next)
          if (!edits.length) return current
          const updated = edits.reduce(
            (text, edit) =>
              applyEdits(
                text,
                modify(text, edit.path, edit.value, { formattingOptions: { tabSize: 2, insertSpaces: true } }),
              ),
            text ?? JSON.stringify({ $schema: SchemaURL }, null, 2),
          )
          const record = parseRecord(updated)
          if (!record) return yield* Effect.fail(new Error("Invalid CLI config update"))
          const config = ConfigMigration.decode(record)
          if (config.invalid.some((key) => edits.some((edit) => edit.path[0] === key)))
            return yield* Effect.fail(new Error("Invalid CLI config update"))
          yield* write(updated.endsWith("\n") ? updated : updated + "\n")
          return yield* merge(config.info, content)
        }),
      ).pipe(Effect.mapError((cause) => new Error("Failed to update CLI config", { cause }))),
    )

    return Service.of({ path: file, get, update })
  }),
)

type Edit = { readonly path: (string | number)[]; readonly value: any }

function merge(...values: readonly (Info | undefined)[]) {
  return readConfig(
    values.reduce<Record<string, unknown>>(
      (result, value) => mergeRecords(result, normalizeLegacyTabs(value) ?? {}),
      {},
    ),
  )
}

function mergeRecords(base: object, overlay: object) {
  return Object.entries(overlay).reduce<Record<string, unknown>>(
    (result, [key, value]) => {
      result[key] = isRecord(result[key]) && isRecord(value) ? mergeRecords(result[key], value) : value
      return result
    },
    { ...base },
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseRecord(text: string) {
  const errors: ParseError[] = []
  const value: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length) return undefined
  return Option.getOrUndefined(decodeRecord(value))
}

function changes(before: any, after: any, path: (string | number)[] = []): Edit[] {
  if (Object.is(before, after)) return []
  if (
    before !== null &&
    after !== null &&
    typeof before === "object" &&
    typeof after === "object" &&
    !Array.isArray(before) &&
    !Array.isArray(after)
  ) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => {
      if (!(key in after)) return [{ path: [...path, key], value: undefined }]
      if (!(key in before)) return [{ path: [...path, key], value: after[key] }]
      return changes(before[key], after[key], [...path, key])
    })
  }
  return [{ path, value: after }]
}
