import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Orbit, Session } from "../src"

test("Promise host uses the embedded router", async () => {
  await using directory = await tmpdir("orbit-promise-sdk-")
  const config = join(directory.path, "config")
  await mkdir(config)
  const orbit = await Orbit.create({
    events: { persist: true },
    config: { directory: config, project: false, content: "{}" },
    trust: { implicit: true },
  })

  try {
    const location = { directory: directory.path }
    const session = await orbit.sessions.create({ location })
    const selected = await orbit.sessions.get({ sessionID: session.id })
    const page = await orbit.sessions.list({ directory: directory.path })
    const events = Array.fromAsync(orbit.sessions.log({ sessionID: session.id }))

    expect(selected.id).toBe(session.id)
    expect(page.data.some((item) => item.id === session.id)).toBe(true)
    expect((await events).some((event) => event.type === "session.created")).toBe(true)

    const missingSessionID = Session.ID.create()
    const missing = await orbit.sessions.get({ sessionID: missingSessionID }).catch((error: unknown) => error)
    expect(missing).toMatchObject({ _tag: "SessionNotFoundError", sessionID: missingSessionID })
  } finally {
    await orbit.close()
    await orbit.close()
  }
})

test("Promise event streams support cancellation", async () => {
  await using directory = await tmpdir("orbit-promise-stream-")
  const config = join(directory.path, "config")
  await mkdir(config)
  await using orbit = await Orbit.create({ config: { directory: config, project: false, content: "{}" } , trust: { implicit: true } })
  const controller = new AbortController()
  const events = orbit.events.subscribe({ signal: controller.signal })[Symbol.asyncIterator]()
  expect(await events.next()).toMatchObject({ value: { type: "server.connected" }, done: false })
  const pending = events.next()
  controller.abort()
  // Aborting ends only this subscriber, as the client's shared event stream does for every subscriber: its pending
  // read and every later one finish with done instead of an error.
  expect(await pending).toEqual({ done: true, value: undefined })
  expect(await events.next()).toEqual({ done: true, value: undefined })
})

test("closing cancels active Promise event streams", async () => {
  await using directory = await tmpdir("orbit-promise-stream-close-")
  const config = join(directory.path, "config")
  await mkdir(config)
  const orbit = await Orbit.create({ config: { directory: config, project: false, content: "{}" } , trust: { implicit: true } })
  const events = orbit.events.subscribe()[Symbol.asyncIterator]()
  expect(await events.next()).toMatchObject({ value: { type: "server.connected" }, done: false })
  // The stream can reject before close resolves, so the handler goes on first or the runner reports it as unhandled.
  const pending = events.next().catch((error: unknown) => error)

  await orbit.close()
  expect(await pending).toMatchObject({ name: "ClientError", reason: "Transport" })
})

// clients-ux-3-p2 C10 (§5.0 row 31): the generated client carries `session.create`'s `directories` and
// `PUT /api/session/:sessionID/directories`, so an SDK host sets a session's own working directories as HTTP does, and
// gets the server's typed refusal for an entry that is not a folder. Mutation: leave the route out of the generated
// client (`orbit.sessions.directories` is missing).
test("session directories round-trip through the client", async () => {
  await using directory = await tmpdir("orbit-promise-directories-")
  const config = join(directory.path, "config")
  const project = join(directory.path, "project")
  const shared = join(directory.path, "shared")
  const docs = join(directory.path, "docs")
  await Promise.all([config, project, shared, docs].map((folder) => mkdir(folder)))
  await using orbit = await Orbit.create({
    config: { directory: config, project: false, content: "{}" },
    trust: { implicit: true },
  })
  // Typed as the generated client will be once the route is generated; before that the call fails at run time.
  const sessions = orbit.sessions as typeof orbit.sessions & {
    readonly directories: {
      readonly set: (input: { sessionID: string; directories: ReadonlyArray<string> }) => Promise<unknown>
    }
  }
  const fields = { location: { directory: project }, directories: [shared] }
  const created = await sessions.create(fields)
  expect((await sessions.get({ sessionID: created.id })).directories).toEqual([shared])

  await sessions.directories.set({ sessionID: created.id, directories: [docs] })
  expect((await sessions.get({ sessionID: created.id })).directories).toEqual([docs])

  const refused = await sessions.directories
    .set({ sessionID: created.id, directories: [join(directory.path, "missing")] })
    .catch((error: unknown) => error)
  expect(refused).toMatchObject({ _tag: "InvalidRequestError", field: "directories" })
  expect((await sessions.get({ sessionID: created.id })).directories).toEqual([docs])
})
