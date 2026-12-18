import { expect, test } from "bun:test"
import { createAppFixture, promptReady } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// sweep-m6-a-tui-pickers (reference update of 2 Dec): `/version` shows the version this terminal UI runs, the one the
// command line hands it and `orb --version` prints (`ORBIT_VERSION`, packages/cli/src/version.ts). The session screen
// shows it in its banner, once, before the command runs (the control). Mutations: drop the command's registration in `app.tsx`, or the `plain` on the version.

const plainVersion = "9.8.7-pickers"
const location = { directory, project: { id: "project", directory, canonical: directory } }
const session = {
  id: "ses_version",
  title: "Version",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "provider", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

test.each([
  ["", plainVersion, plainVersion],
  [" hostile", "1.2\u001b]0;pwn\u0007x\u202ey", "1.2\\x1b]0;pwn\\x07x\\u{202e}y"],
  // The toast keeps a line break; the command shows the version on one line, as `plain` does.
  [" multi-line", "1.3\nsecond", "1.3\\nsecond"],
])("/version shows Orbit's version%s", async (_label, version, written) => {
  await using setup = await createAppFixture({
    width: 120,
    version,
    args: { sessionID: session.id },
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    fetch: (url) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "provider", name: "Provider" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "provider", name: "Model", variants: [] }] })
    },
  })
  await setup.waitForFrame((frame) => promptReady(frame))
  // The pinned banner names the version already; the command shows it once more.
  const shown = (frame: string) => frame.split("\n").filter((row) => row.includes(`Orbit ${written}`)).length
  const before = shown(setup.captureCharFrame())
  await setup.mockInput.typeText("/version")
  await setup.waitForFrame((frame) => frame.includes("› /version") && /┃ \/\S/.test(frame))
  await Bun.sleep(100)
  // The menu offers the command by its name; with nothing registered under it, the menu offers others that match.
  expect(setup.captureCharFrame()).toMatch(/┃ \/version\b/)
  // Its row says what it does, as the other commands' rows do. Mutation: drop the `description` of `app.version`.
  expect(setup.captureCharFrame()).toContain("Show the version this terminal UI is running")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => shown(frame) > before)
})
