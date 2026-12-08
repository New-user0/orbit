import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { Orbit } from "../src"

// clients-ux-18, the SDK door (class 12) and T7 against a real server (class 13): an SDK host reaches the permission-mode
// routes through the generated clients, and the server's refusals reach it under their tags with the core's reason. The
// promise host and the effect host each run the embedded server in this process. The effect host creates a session
// through core, past the `session.create` route, so its create fails with core's `PermissionMode.UnavailableError`, which
// carries the same `mode` and `reason`. Mutation: declare one generic `ForbiddenError` for the routes, and the tag checks
// fail.

const files = async (root: string, managed?: Record<string, unknown>) => {
  const project = path.join(root, "project")
  await Promise.all(["project", "config", "managed"].map((name) => mkdir(path.join(root, name))))
  if (managed)
    await Bun.write(path.join(root, "managed", "managed-settings.json"), JSON.stringify({ managed: managed }))
  return {
    project,
    options: {
      config: { directory: path.join(root, "config"), project: false, content: "{}" },
      managed: { directory: path.join(root, "managed") },
      models: { fetch: false },
      fs: { filewatcher: false },
      trust: { implicit: true },
    },
  }
}

const rejection = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (cause: unknown) => cause,
  )

test("the promise host sets and reads the mode, and gets each refusal under its tag", async () => {
  await using tmp = await tmpdir("orbit-sdk-mode-")
  const setup = await files(tmp.path, { disable_bypass_permissions: true })
  await using orbit = await Orbit.create(setup.options)
  const location = { directory: setup.project }

  const modes = orbit.sessions.permissionMode
  expect(await rejection(orbit.sessions.create({ location, permission_mode: "bypass" }))).toMatchObject({
    _tag: "PermissionModeForbiddenError",
    mode: "bypass",
    reason: "managed",
  })
  const session = await orbit.sessions.create({ location })
  expect(await rejection(modes.set({ sessionID: session.id, mode: "bypass", allow_bypass: true }))).toMatchObject({
    _tag: "PermissionModeForbiddenError",
    mode: "bypass",
    reason: "managed",
  })
  expect(await rejection(modes.set({ sessionID: session.id, mode: "auto" }))).toMatchObject({
    _tag: "PermissionModeUnavailableError",
    mode: "auto",
    reason: "unsupported",
  })
  // Control (class 14): a mode policy leaves alone is set, and the state says so.
  expect(await modes.set({ sessionID: session.id, mode: "accept-edits" })).toMatchObject({
    mode: "accept-edits",
    root: session.id,
    allow_bypass: false,
  })
  expect(await modes.get({ sessionID: session.id })).toMatchObject({ mode: "accept-edits" })
}, 30_000)

test("the effect host's sessions.permissionMode sets the mode and fails a refusal under its tag", async () => {
  await using tmp = await tmpdir("orbit-sdk-mode-effect-")
  const setup = await files(tmp.path, { disable_bypass_permissions: true })
  await Effect.gen(function* () {
    const sdk = yield* Effect.promise(() => import("../src/effect"))
    const orbit = yield* sdk.Orbit.create(setup.options)
    const location = sdk.Location.Ref.make({ directory: sdk.AbsolutePath.make(setup.project) })
    const created = yield* orbit.sessions.create({ location, permissionMode: "bypass" }).pipe(Effect.flip)
    expect(created).toMatchObject({ _tag: "PermissionMode.UnavailableError", mode: "bypass", reason: "managed" })
    const session = yield* orbit.sessions.create({ location })
    const modes = orbit.sessions.permissionMode
    const set = yield* modes.set({ sessionID: session.id, mode: "accept-edits" })
    expect(set).toMatchObject({ mode: "accept-edits", root: session.id })
    const refused = yield* modes.set({ sessionID: session.id, mode: "auto" }).pipe(Effect.flip)
    expect(refused).toMatchObject({ _tag: "PermissionModeUnavailableError", mode: "auto", reason: "unsupported" })
  }).pipe(Effect.scoped, Effect.runPromise)
}, 30_000)

// Class 12: bypass with `allow_bypass: false` is one refusal in core, made before availability, so each host gives it
// for the same reason even where the managed switch also turns bypass off. The promise host creates through the
// `session.create` route, which answers 400 `bypass_in_use`; the effect host creates through core, past that route, and
// fails `PermissionMode.BypassInUseError` with the same text. Neither creates a session. Mutation: drop the check in core
// `Session.create`, and the effect host fails `PermissionMode.UnavailableError` `managed` while the route answers 403.
test("both hosts refuse a create in bypass with allow_bypass false as bypass_in_use", async () => {
  await using tmp = await tmpdir("orbit-sdk-mode-in-use-")
  const setup = await files(tmp.path, { disable_bypass_permissions: true })
  const text = /^Session \S+ cannot be in the bypass permission mode with allow_bypass false$/
  {
    await using orbit = await Orbit.create(setup.options)
    const location = { directory: setup.project }
    expect(
      await rejection(orbit.sessions.create({ location, permission_mode: "bypass", allow_bypass: false })),
    ).toMatchObject({ _tag: "InvalidRequestError", kind: "bypass_in_use", message: expect.stringMatching(text) })
    // Control (class 14): with `allow_bypass` true the same create is refused by availability, as `managed`.
    expect(
      await rejection(orbit.sessions.create({ location, permission_mode: "bypass", allow_bypass: true })),
    ).toMatchObject({ _tag: "PermissionModeForbiddenError", mode: "bypass", reason: "managed" })
    expect((await orbit.sessions.list({})).data).toEqual([])
  }
  await Effect.gen(function* () {
    const sdk = yield* Effect.promise(() => import("../src/effect"))
    const orbit = yield* sdk.Orbit.create(setup.options)
    const location = sdk.Location.Ref.make({ directory: sdk.AbsolutePath.make(setup.project) })
    const refused = yield* orbit.sessions
      .create({ location, permissionMode: "bypass", allowBypass: false })
      .pipe(Effect.flip)
    expect(refused).toMatchObject({ _tag: "PermissionMode.BypassInUseError" })
    expect(refused.message).toMatch(text)
    const given = yield* orbit.sessions
      .create({ location, permissionMode: "bypass", allowBypass: true })
      .pipe(Effect.flip)
    expect(given).toMatchObject({ _tag: "PermissionMode.UnavailableError", mode: "bypass", reason: "managed" })
    expect((yield* orbit.sessions.list({})).data).toEqual([])
  }).pipe(Effect.scoped, Effect.runPromise)
}, 30_000)
