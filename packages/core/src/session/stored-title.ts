export * as StoredTitle from "./stored-title.js"

import { plain } from "@orbit/util/plain"

/**
 * A session's title as it is stored. Whoever names a session (the person, a model, a hook, a plugin, a command file, an
 * imported session file, a migrated database) chose the text, and every client and the session list show it, so it is
 * stored on one line with its control and format characters written out, as `plain` writes them (class 9). Every write
 * of a title goes through here: the publishes of `session.created` and `session.renamed`, and the migration of an
 * older database. `plain` is idempotent, so a title written out already is stored as it is.
 */
export function of(title: string): string
export function of(title: string | undefined): string | undefined
export function of(title: string | null): string | null
export function of(title: string | null | undefined) {
  return title === undefined || title === null ? title : plain(title)
}
