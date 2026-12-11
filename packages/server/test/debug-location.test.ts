import fs from "node:fs/promises"
import path from "node:path"
import { expect, setDefaultTimeout } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { startServer } from "./fixture/server"
import { SERVER_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

setDefaultTimeout(SERVER_STALL_LIMIT)

// Evicting a Location names it as every other Location route does, so it reads the name through the same check: a
// name that is not absolute is refused with the typed 400 rather than read from the server's own folder (class 3,
// FU-M4-376). The other doors are in location-directory.test.ts.
it.live("evicting a Location refuses a folder that is not absolute, and evicts an absolute one", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const repo = path.join(tmp.path, "repo")
    yield* Effect.promise(() => fs.mkdir(repo))
    const server = yield* startServer(path.join(tmp.path, "config"))
    const call = (method: string, directory: string) =>
      Effect.promise(async () => {
        const url = new URL("/api/debug/location", server.base)
        url.searchParams.set("location[directory]", directory)
        const response = await fetch(url, { method, headers: server.headers })
        const body = (await response.json().catch(() => null)) as { _tag?: string; field?: string } | null
        return `${response.status} ${body?._tag} ${body?.field}`
      })
    const loaded = () =>
      Effect.promise(async () => {
        const response = await fetch(new URL("/api/debug/location", server.base), { headers: server.headers })
        return ((await response.json()) as { directory: string }[]).map((location) => location.directory)
      })

    expect(yield* call("DELETE", "repo")).toBe("400 InvalidRequestError location.directory")
    // The control: a Location that is loaded is evicted.
    yield* Effect.promise(() =>
      fetch(new URL(`/api/location?location%5Bdirectory%5D=${encodeURIComponent(repo)}`, server.base), {
        headers: server.headers,
      }),
    )
    expect(yield* loaded()).toContain(repo)
    expect(yield* call("DELETE", repo)).toBe("204 undefined undefined")
    expect(yield* loaded()).not.toContain(repo)
  }),
)
