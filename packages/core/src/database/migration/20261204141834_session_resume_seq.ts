import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261204141834_session_resume_seq",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_v2\` ADD \`resume_seq\` integer DEFAULT -1 NOT NULL;`)
    })
  },
}

export default migration
