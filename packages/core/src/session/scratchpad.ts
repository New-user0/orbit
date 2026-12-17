export * as SessionScratchpad from "./scratchpad.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Global } from "@orbit/util/global"
import { plain } from "@orbit/util/plain"
import { and, eq, isNull, or } from "drizzle-orm"
import { Cause, Context, Effect, Layer, Schema, Stream } from "effect"
import fs from "fs/promises"
import path from "path"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { Instructions } from "../instructions/index.js"
import { SessionAffinity } from "./affinity.js"
import { SessionEvent } from "./event.js"
import { SessionFolder } from "./folder.js"
import { ModelText } from "./model-text.js"
import type { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"

type Lineage = Pick<SessionSchema.Info, "id" | "parentID" | "fork">

/**
 * The name of the scratchpad folder that a session uses (`SessionAffinity`). It goes back one level only: a subagent
 * uses its parent's folder, a fork uses its source's folder, and a fork of a subagent or of a fork uses the folder of the
 * session it came from, not of the session that one came from. Resolving the whole lineage is deferred by the plan's
 * appendix (FU-M4-r3-scratch). Undefined when that ID cannot name a folder, and such a session has no scratchpad.
 */
export const key = (session: Lineage): string | undefined => {
  const affinity = SessionAffinity.get(session)
  return SessionFolder.KEY.test(affinity) ? affinity : undefined
}

/** The first folder on the way to the scratchpads that is not this user's own (`Agent.foreignFolder`). */
export const foreignFolder = Agent.foreignFolder

const missing = (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return undefined
  throw error
}

export interface Interface {
  /** The folder of the session's scratchpad, or undefined when the session has none. It only works the path out. */
  readonly path: (session: Lineage) => string | undefined
  /**
   * The baseline section that names the folder. Reading it works the path out and looks at the folders on the way
   * (`foreignFolder`), so a preview and a generation read it without creating anything. It names no folder when one on
   * the way is not this user's own.
   */
  readonly source: (session: Lineage) => Instructions.List
  /**
   * Makes the folder if it is not there, closed to other users. A drain calls it once, before its first step. It never
   * fails: a session does not stop for a scratch folder, so a folder that cannot be made is logged, and the model finds
   * out when it writes there.
   */
  readonly ensure: (session: Lineage) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/SessionScratchpad") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const global = yield* Global.Service
    const db = (yield* Database.Service).db
    const root = Agent.scratchpadRoot(global.tmp)

    const folder = (session: Lineage) => {
      const name = key(session)
      return name === undefined ? undefined : path.join(root, name)
    }

    const ensure = Effect.fn("SessionScratchpad.ensure")(function* (session: Lineage) {
      const directory = folder(session)
      if (directory === undefined)
        return yield* Effect.logWarning("session scratchpad skipped: the ID that would name its folder cannot", {
          // A client chose it, so the characters that act on a terminal are written out, and a long one is cut.
          id: plain(SessionAffinity.get(session)).slice(0, 100),
        })
      yield* Effect.tryPromise(async () => {
        // Nothing is made below a temporary folder or a folder of sessions that is not this user's own, the same check
        // a remove makes (`foreignFolder`): a link there would put the folder wherever it leads, and another user's
        // folder would hold it where they can reach it (class 4).
        const above = await foreignFolder(global.tmp)
        if (above !== undefined) return above
        await fs.mkdir(directory, { recursive: true, mode: 0o700 })
        // `lstat` does not follow a link, so a link that stands where the folder should be is not taken for it: what
        // the model writes there would land wherever the link leads.
        return (await fs.lstat(directory)).isDirectory() ? undefined : directory
      }).pipe(
        Effect.flatMap((refused) =>
          refused === undefined
            ? Effect.void
            : Effect.logWarning(
                "session scratchpad not used: a link or not this user's folder stands on its path",
                { folder: refused },
              ),
        ),
        Effect.catch((error) => Effect.logWarning("session scratchpad not created", { directory, error })),
      )
    })

    // A session's folder goes with it. Nothing is read from the folder and nothing is followed: a link at the temporary
    // folder, at the folder of sessions or at the session's own folder is left where it stands, with one warning, and
    // what it points to stays. A fork that is still there keeps using the folder of the session it came from, so the
    // folder stays until no session is left that uses it.
    const remove = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      if (!SessionFolder.KEY.test(sessionID)) return
      const used = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(
          or(
            eq(SessionTable.parent_id, sessionID),
            and(isNull(SessionTable.parent_id), eq(SessionTable.fork_session_id, sessionID)),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      if (used) return
      const directory = path.join(root, sessionID)
      const refused = yield* Effect.tryPromise(async () => {
        const above = await foreignFolder(global.tmp)
        if (above !== undefined) return above
        const found = await fs.lstat(directory).catch(missing)
        if (found === undefined) return undefined
        if (!found.isDirectory()) return directory
        await fs.rm(directory, { recursive: true, force: true })
        return undefined
      })
      if (refused !== undefined)
        yield* Effect.logWarning(
          "session scratchpad not removed: a link or not this user's folder stands on its path",
          {
            folder: refused,
          },
        )
    })
    yield* bus.subscribe(SessionEvent.Deleted).pipe(
      Stream.runForEach((event) =>
        remove(event.data.sessionID).pipe(
          // A folder that stays is left to the temporary folder's cleaning. It never stops the next one from going.
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) => Effect.logWarning("session scratchpad not removed", { sessionID: event.data.sessionID, cause }),
          ),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )

    return Service.of({
      path: folder,
      source: (session) =>
        Instructions.make({
          key: Instructions.Key.make("core/scratchpad"),
          codec: Schema.toCodecJson(Schema.String),
          // The model is pointed only at a folder below this user's own folders, by the check `ensure` makes, so it is
          // never told to keep its files where `ensure` made nothing and another user may read them (class 4).
          read: Effect.promise(() => foreignFolder(global.tmp).catch(() => global.tmp)).pipe(
            Effect.map((refused) => (refused === undefined ? folder(session) : undefined) ?? Instructions.removed),
          ),
          render: {
            initial: section,
            changed: (_previous, directory) =>
              ModelText.orbit`Your scratchpad moved. Keep temporary files in the new folder from now on:\n\n\`${ModelText.block("environment", directory, "line")}\``,
          },
        }),
      ensure,
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Bus.node, Database.node, Global.node] })

// Written for the model: where temporary files go, what the folder is for and whose it is. It makes no claim about approval, because Plan mode refuses edits.
function section(directory: string) {
  return ModelText.join(
    [
      ModelText.orbit`# Scratchpad`,
      ModelText.orbit``,
      ModelText.orbit`This session has a scratch folder:`,
      ModelText.orbit``,
      ModelText.orbit`\`${ModelText.block("environment", directory, "line")}\``,
      ModelText.orbit``,
      ModelText.orbit`Temporary files belong there instead of in the system temp folder, unless the user says otherwise. It is not part of the user's project.`,
    ],
    ModelText.orbit`\n`,
  )
}
