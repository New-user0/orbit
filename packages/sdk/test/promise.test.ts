import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { countedPipe, folderSpellings } from "../../core/test/fixture/folder-spellings"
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
  await using orbit = await Orbit.create({
    config: { directory: config, project: false, content: "{}" },
    trust: { implicit: true },
  })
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
  const orbit = await Orbit.create({
    config: { directory: config, project: false, content: "{}" },
    trust: { implicit: true },
  })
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
// client (`orbit.sessions.directories` is missing, so the type check and the run both fail).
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
  const created = await orbit.sessions.create({ location: { directory: project }, directories: [shared] })
  expect((await orbit.sessions.get({ sessionID: created.id })).directories).toEqual([shared])

  await orbit.sessions.directories.set({ sessionID: created.id, directories: [docs] })
  expect((await orbit.sessions.get({ sessionID: created.id })).directories).toEqual([docs])

  const refused = await orbit.sessions.directories
    .set({ sessionID: created.id, directories: [join(directory.path, "missing")] })
    .catch((error: unknown) => error)
  expect(refused).toMatchObject({ _tag: "InvalidRequestError", field: "directories" })
  expect((await orbit.sessions.get({ sessionID: created.id })).directories).toEqual([docs])
})

// The coordinator decision of 10 Dec (classes 4, 6 and 13) for the SDK door: through the generated client, a create
// and a set refuse each share or device spelling, local link to one, dangling link, missing folder and file with the
// server's typed `InvalidRequestError` for `directories`, keep the list the session had, and look none of the names up
// (each share and device spelling names a pipe that counts its connections). The control, a local folder, is set.
// Mutations: skip `WorkingDirectories.inspect`'s spelling check (a row is set); skip its refusal of an entry that leads
// to a share (the share, device and link rows open the pipe).
test("session directories refuse every share, device, link and missing spelling through the client", async () => {
  await using directory = await tmpdir("orbit-promise-directory-spellings-")
  const config = join(directory.path, "config")
  const project = join(directory.path, "project")
  const spelled = join(directory.path, "spellings")
  await Promise.all([config, project, spelled].map((folder) => mkdir(folder)))
  await using pipe = await countedPipe("sdk-directories")
  const spellings = await folderSpellings(spelled, pipe)
  await using orbit = await Orbit.create({
    config: { directory: config, project: false, content: "{}" },
    trust: { implicit: true },
  })
  const created = await orbit.sessions.create({ location: { directory: project }, directories: [spellings.local] })
  const connections = pipe?.connections ?? 0

  const answers = []
  for (const row of spellings.rows) {
    const set = await orbit.sessions.directories.set({ sessionID: created.id, directories: [row.directory] }).then(
      () => undefined,
      (error: unknown) => error,
    )
    const made = await orbit.sessions.create({ location: { directory: project }, directories: [row.directory] }).then(
      () => undefined,
      (error: unknown) => error,
    )
    answers.push({ row: row.name, set, made })
  }

  const refused = { _tag: "InvalidRequestError", field: "directories" }
  expect(answers).toMatchObject(spellings.rows.map((row) => ({ row: row.name, set: refused, made: refused })))
  expect((await orbit.sessions.get({ sessionID: created.id })).directories).toEqual([spellings.local])
  expect((pipe?.connections ?? 0) - connections).toBe(0)
})
