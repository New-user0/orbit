export * as SearchFilter from "./search-filter.js"

import path from "path"
import { Effect } from "effect"
import type { Tool } from "../../tool.js"
import type { Permission } from "../../permission.js"

/**
 * How many more results than the page and the one result after it Glob asks ripgrep for, at most, while looking for
 * enough that a Read deny leaves in. A search that stops there while ripgrep still had more is marked truncated. Grep
 * asks once, for everything, and filters all of it.
 */
export const MAX_FETCH = 5_000

/**
 * What Grep and Glob keep of the results of one call: every file that a Read of it would not be refused, decided without
 * asking anybody (`Permission.check`), so only a deny of the rules drops a file and an ask does not (D5), nor don't-ask
 * mode's refusal of one. Each file is checked once a call, by its own path relative to the session folder, 16 at a time.
 * Ripgrep does not follow a link while it walks, so a found file is where it is named, unless the folder searched is
 * itself reached through a link: where that really is is then a lead of each file below it, so a deny written for the
 * real place holds there too (class 4). A check that fails drops its file alone, with one log line, and a closed service
 * denies every file (class 7).
 */
export function make(input: {
  readonly permission: Permission.Interface
  /** The session folder, which the resources are relative to. */
  readonly directory: string
  /** The folder ripgrep names its results relative to. */
  readonly cwd: string
  /** Where `cwd` really is (`FileAccess.realPlace`). */
  readonly lead?: string
  readonly context: Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">
}) {
  const readable = new Map<string, boolean>()
  const check = (file: string) => {
    // Not respelled with `/`: a rule reads `\` as a separator wherever it matches, and outside Windows a `\` is part of
    // the file's name.
    const resource = path.relative(input.directory, path.resolve(input.cwd, file))
    return input.permission
      .check({
        action: "Read",
        resources: [resource],
        ...(input.lead === undefined ? {} : { leads: { [resource]: [path.resolve(input.lead, file)] } }),
        save: ["*"],
        metadata: {},
        sessionID: input.context.sessionID,
        agent: input.context.agent,
        source: { type: "tool", messageID: input.context.messageID, id: input.context.id },
      })
      .pipe(
        Effect.map((result) => result.effect !== "deny" || result.stage === "mode"),
        Effect.catch((error) =>
          Effect.logWarning("Leaving out a found file whose Read check failed", { file, error }).pipe(Effect.as(false)),
        ),
        Effect.map((kept) => void readable.set(file, kept)),
      )
  }
  /** The rows of `rows` whose file (`fileOf`) is kept, in their order. */
  return <A>(rows: ReadonlyArray<A>, fileOf: (row: A) => string) =>
    Effect.forEach(
      [...new Set(rows.map(fileOf))].filter((file) => !readable.has(file)),
      check,
      { concurrency: 16, discard: true },
    ).pipe(Effect.map(() => rows.filter((row) => readable.get(fileOf(row)) === true)))
}
