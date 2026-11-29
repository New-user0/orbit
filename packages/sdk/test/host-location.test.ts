import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Option } from "effect"
import { locationSpellings, tagOf } from "../../core/test/fixture/location-spellings"
import { tmpdir, tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { testEffect } from "../../core/test/lib/effect"
import { Orbit as PromiseOrbit } from "../src"
import { AbsolutePath, Location, Orbit } from "../src/effect"

// An SDK host creates a session through core, past the `session.create` route, so it refuses the names the route
// refuses: a folder that is not absolute would be read from the host process's working folder, and a name no file system
// takes cannot be decided at all. The Effect host fails with `Location.InvalidDirectoryError`; the Promise host goes
// through the route and gets its typed 400. Neither makes a session (class 3, class 12, class 13; FU-M4-376). The host
// trusts no folder by itself; the control folder is granted. The plugin host's rows are in
// packages/core/test/plugin/host-location.test.ts.
const it = testEffect(Layer.empty)

const options = (directory: string) => ({
  config: { directory: path.join(directory, "config"), content: "{}" },
  models: { fetch: false },
  fs: { filewatcher: false },
  trust: { implicit: false },
})

it.live(
  "a plugin's location and an SDK host's location are refused when not absolute",
  () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped("orbit-sdk-host-location-")).path
      const repo = path.join(root, "repo")
      yield* Effect.promise(() => fs.mkdir(path.join(root, "config")).then(() => fs.mkdir(repo)))
      const orbit = yield* Orbit.create(options(root))
      yield* orbit.location.trust.update({ location: { directory: repo }, trust: true, persist: false })
      const create = (directory: string) =>
        orbit.sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(directory) }) })

      // The control: an absolute trusted folder gets a session.
      expect(yield* create(repo)).toMatchObject({ location: { directory: repo } })
      const before = (yield* orbit.sessions.list({})).data.map((session) => session.id).toSorted()

      const answers = yield* Effect.forEach(locationSpellings(root), (row) =>
        Effect.exit(create(row.directory)).pipe(
          Effect.map((exit) => ({
            row: row.name,
            answer: Exit.isSuccess(exit)
              ? "served"
              : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "died", onSome: tagOf }),
          })),
        ),
      )
      expect(answers.filter((answer) => answer.answer !== "Location.InvalidDirectoryError")).toEqual([])
      expect((yield* orbit.sessions.list({})).data.map((session) => session.id).toSorted()).toEqual(before)
    }),
  60_000,
)

test("a Promise SDK host gets the route's typed refusal for a Location that is not absolute", async () => {
  await using directory = await tmpdir("orbit-sdk-host-location-promise-")
  const repo = path.join(directory.path, "repo")
  await fs.mkdir(path.join(directory.path, "config"))
  await fs.mkdir(repo)
  await using orbit = await PromiseOrbit.create(options(directory.path))
  await orbit.location.trust.update({ location: { directory: repo }, trust: true, persist: false })

  // The control.
  expect(await orbit.sessions.create({ location: { directory: repo } })).toMatchObject({
    location: { directory: repo },
  })
  const before = (await orbit.sessions.list({})).data.map((session) => session.id).toSorted()

  const answers = await Promise.all(
    locationSpellings(directory.path).map(async (row) => ({
      row: row.name,
      answer: await orbit.sessions.create({ location: { directory: row.directory } }).then(
        () => "served",
        (error: unknown) =>
          typeof error === "object" && error !== null && "field" in error
            ? `${tagOf(error)} ${String(error.field)}`
            : tagOf(error),
      ),
    })),
  )
  expect(answers.filter((answer) => answer.answer !== "InvalidRequestError location.directory")).toEqual([])
  expect((await orbit.sessions.list({})).data.map((session) => session.id).toSorted()).toEqual(before)
}, 60_000)
