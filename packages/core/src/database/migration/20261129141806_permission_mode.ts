import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261129141806_permission_mode",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`ALTER TABLE \`session_v2\` ADD \`permission_mode\` text;`)
      yield* tx.run(`ALTER TABLE \`session_v2\` ADD \`allow_bypass\` integer;`)
      yield* tx.run(`ALTER TABLE \`session_v2\` ADD \`permission_run\` text;`)
    })
  },
}

export default migration
