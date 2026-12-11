import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Effect } from "effect"
import { PermissionMode } from "@orbit/core/permission/mode"
import { Session } from "@orbit/core/session"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Orbit } from "../src"
import { SDK_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Class 7 timing, review round 9: the SDK host is an entry point that recovers, as the server's are (their rows are in
// packages/server/test/session-restart-policy.test.ts). It awaits the undo of the runs a stopped host left armed
// (`SessionRestart.revertRuns`) before it returns the host, and forks only the resume, so no prompt sent through the
// host runs in a dead run's mode. The undo is held on the session's lock (`PermissionMode.locks`) while the host starts,
// so it is pending at the moment the host would be returned, every time. Mutation: fork `revertRuns` with the resume (or
// leave it to `resumeSuspendedSessions`) in packages/sdk/src/internal/host.ts, and the host is returned while the undo
// is held.
test("an embedded host undoes the runs a stopped host left armed before it is returned", async () => {
  await using directory = await tmpdir("orbit-sdk-restart-undo-")
  const config = join(directory.path, "config")
  const managed = join(directory.path, "managed")
  const project = join(directory.path, "project")
  await Promise.all([config, managed, project].map((folder) => mkdir(folder)))
  const database = join(directory.path, "orbit.sqlite")
  const options = {
    config: { directory: config, content: "{}" },
    database: { path: database },
    managed: { directory: managed },
    models: { fetch: false },
    fs: { filewatcher: false },
    trust: { implicit: true },
  }

  // The first host leaves the session armed as a run selected from a bypass session leaves it.
  const first = await Orbit.create(options)
  const created = await first.sessions.create({ location: { directory: project } })
  await first.close()
  const sessionID = Session.ID.make(created.id)
  const read = () => {
    const sqlite = new Database(database)
    const row = sqlite
      .query<
        { mode: string | null; run: string | null },
        [string]
      >("SELECT permission_mode AS mode, permission_run AS run FROM session_v2 WHERE id = ?")
      .get(sessionID)
    sqlite.close()
    return row
  }
  const arm = new Database(database)
  arm.run("UPDATE session_v2 SET permission_mode = 'accept-edits', allow_bypass = 1, permission_run = ? WHERE id = ?", [
    JSON.stringify({ mode: "bypass", allow_bypass: true, moved: false }),
    sessionID,
  ])
  arm.close()

  const locked = Promise.withResolvers<void>()
  const unlock = Promise.withResolvers<void>()
  const holder = Effect.runPromise(
    PermissionMode.locks.withLock(sessionID)(
      Effect.sync(() => locked.resolve()).pipe(Effect.andThen(Effect.promise(() => unlock.promise))),
    ),
  )
  await locked.promise
  const state = { returned: false }
  const second = Orbit.create(options).then((orbit) => {
    state.returned = true
    return orbit
  })
  // Long enough for the host to start on an idle machine; a host that waits for the undo is never returned while it is
  // held, so the wait cannot fail one that is right.
  await Bun.sleep(3_000)
  const returnedWhileHeld = state.returned
  unlock.resolve()
  await holder
  const orbit = await second
  try {
    expect(returnedWhileHeld).toBe(false)
    expect(read()).toEqual({ mode: "bypass", run: null })
  } finally {
    await orbit.close()
  }
}, SDK_STALL_LIMIT)
