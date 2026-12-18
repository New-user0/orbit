// clients-ux-20-p2, round 3 (coordinator, 17 Dec: "one startup decision, one outcome matrix"; §2a.4, class 3, class 7 and
// class 12). Every start decides once, through `decideStart`, before it creates, forks, selects or sends anything: warn,
// then apply; apply without asking, because nothing grants bypass; or refuse, where a read that decides it failed or
// timed out. This file is that outcome matrix, run through the real entry points: the terminal UI started with its
// `args` and cli.json (`start`), and the Mini's entry (`runMiniFrontend`, `mini`), cell for cell.
//
// The dimensions: door (new, `-s`, `--continue`, `--fork`, `--continue --fork`, the `--resume` picker), flag (none, a
// bypass flag, the allow flag alone), the stored state of the session the door opens or forks (default, bypass, or
// default holding `allow_bypass`), the policy of the folder the terminal UI started in (`/work`) and of the session's own
// folder (`/other`), a failed or timed-out read, an accepted warning (cli.json `session.bypass_accepted`), and (round 4)
// the trust of the folder decided for at startup: already trusted, untrusted then trusted at its question, or untrusted
// then refused. Cells that share a reason are collapsed, and each names it (`why`).
//
// Each terminal UI cell asserts: whether the warning shows before anything is created, forked, selected or sent; the mode
// and `allow_bypass` of the first session once the start goes on (for a create, what the create asks for); which prompts
// ran; and that the `--prompt` held during the decision is sent once after Yes (into the fork for a fork), and dropped
// after No. Typed text held on the home a fork passes through, and in a picked session, is pinned by the rows "Enter is
// held ..." in `dialog-bypass.test.tsx`.
//
// Round 4 mutation: decide once, before the folder's trust is settled, and not again after it (the "granted" cells of a
// configured bypass create in bypass with no warning, the cells whose folder's own config turns bypass off warn, and
// the "refused" cells warn after Not now).
//
// Mutations, each failing its cells: decide no fork (`door` without its fork branch: the fork cells warn on no home,
// fork before the answer, or never fork); take a failed read as "no bypass" (`decideStart` answering "apply" for it: the
// "unread" cells go on); settle where only the start folder turns bypass off without the session's own state (`runs`
// ignored there: the start-folder cells into a session in bypass or holding `allow_bypass` go on without the warning).
import { afterEach, expect, mock, test } from "bun:test"
import { TUI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"
import {
  accept,
  bypassLine,
  effective,
  trustTitle,
  mini,
  start,
  unreadLine,
  warned,
  type Launch,
  type MiniRow,
} from "../fixture/bypass-start"
import type { Mode } from "../fixture/permission-mode"

afterEach(() => {
  mock.restore()
})

type Door = "new" | "-s" | "--continue" | "--fork" | "--continue --fork" | "picker"
type Cell = {
  door: Door
  flag: "none" | "bypass" | "allow"
  /** The stored state of `ses_root`, the session the door opens or forks. */
  state?: "default" | "bypass" | "allow"
  /** Whether a session can use bypass in the start folder and in the session's own folder (for a create, the same one). */
  policy?: { start: boolean; session: boolean }
  /** The mode `config.effective` says a create that asks for none starts in. */
  configured?: Mode
  /** The read that fails (503) or never answers. */
  read?: "parent" | "parent-timeout" | "start-policy" | "session-policy" | "state" | "configured"
  accepted?: true
  /**
   * The trust of the folder the start decides for, where it is not trusted at the start (round 4): the folder the
   * terminal UI started in for a create, else the session's own. "granted" is Trust at the question; "refused" is Exit
   * for the folder the terminal UI started in and Not now for another. Unset, the folder is trusted already.
   */
  trust?: "granted" | "refused"
  /**
   * The own config of the folder decided for turns bypass off, which the server withholds until that folder is trusted.
   */
  projectOff?: true
  outcome: "warn" | "apply" | "unread" | "refused"
  /** The first session once the start goes on: its mode and `allow_bypass`, or for a create the body it sends. */
  then?: { mode: Mode; allow: boolean } | { create: Record<string, unknown> }
  /** Words of the notice the start shows before it goes on. */
  notice?: string
  /** The Mini's answer where it is not the terminal UI's own; none where the door has no Mini spelling. */
  mini?: "skip"
  why: string
}

const startNotice = "Bypass permissions mode is turned off where Orbit"
const on = { start: true, session: true }
const startOff = { start: false, session: true }
const sessionOff = { start: true, session: false }
const both = { start: false, session: false }

const cells: Cell[] = [
  // No flag: nothing the launch asks for grants bypass, so no folder's policy is read and the policy dimension collapses.
  { door: "new", flag: "none", configured: "default", outcome: "apply", then: { create: {} }, why: "a create in default" },
  { door: "new", flag: "none", configured: "bypass", outcome: "warn", then: { create: {} }, why: "the configured mode is bypass" },
  {
    door: "new",
    flag: "none",
    configured: "bypass",
    policy: { start: false, session: false },
    outcome: "apply",
    then: { create: {} },
    why: "a configured bypass the folder turns off starts in default",
  },
  { door: "-s", flag: "none", state: "default", outcome: "apply", then: { mode: "default", allow: false }, why: "a session in default" },
  { door: "-s", flag: "none", state: "bypass", outcome: "warn", then: { mode: "bypass", allow: true }, why: "the session runs in bypass" },
  { door: "-s", flag: "none", state: "allow", outcome: "warn", then: { mode: "default", allow: true }, why: "the session holds allow_bypass" },
  { door: "--continue", flag: "none", state: "bypass", outcome: "warn", then: { mode: "bypass", allow: true }, why: "as -s" },
  { door: "picker", flag: "none", state: "bypass", outcome: "warn", then: { mode: "bypass", allow: true }, mini: "skip", why: "as -s" },
  { door: "picker", flag: "none", state: "default", outcome: "apply", then: { mode: "default", allow: false }, mini: "skip", why: "as -s" },
  {
    door: "--fork",
    flag: "none",
    state: "bypass",
    outcome: "apply",
    then: { mode: "default", allow: false },
    why: "a fork starts in default, whatever its parent is in",
  },
  { door: "-s", flag: "none", state: "default", read: "state", outcome: "unread", why: "the session's mode cannot be read" },
  { door: "new", flag: "none", read: "configured", outcome: "unread", why: "the configured mode cannot be read" },
  {
    door: "-s",
    flag: "none",
    state: "bypass",
    accepted: true,
    outcome: "apply",
    then: { mode: "bypass", allow: true },
    why: "the warning was accepted before",
  },

  // A bypass flag: it grants bypass where neither folder turns it off.
  {
    door: "new",
    flag: "bypass",
    policy: on,
    outcome: "warn",
    then: { create: { permission_mode: "bypass", allow_bypass: true } },
    why: "the flag grants bypass",
  },
  {
    door: "new",
    flag: "bypass",
    policy: { start: false, session: false },
    outcome: "apply",
    then: { create: { allow_bypass: true } },
    why: "the folder turns bypass off: the server refuses it there, and home drops the candidate with its notice",
  },
  { door: "-s", flag: "bypass", state: "default", policy: on, outcome: "warn", then: { mode: "bypass", allow: true }, why: "the flag grants bypass" },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    policy: sessionOff,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "the session's folder turns bypass off: the server there refuses the selection of bypass",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    policy: both,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "as the session's folder alone",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    policy: startOff,
    outcome: "apply",
    then: { mode: "default", allow: false },
    notice: startNotice,
    why: "only the start folder turns bypass off: the stricter answer drops the request, nothing is left to select",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "bypass",
    policy: startOff,
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    notice: startNotice,
    why: "the request is dropped, and the session itself runs in bypass (round 3, finding 1)",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "allow",
    policy: startOff,
    outcome: "warn",
    then: { mode: "default", allow: true },
    notice: startNotice,
    why: "the request is dropped, and the session itself holds allow_bypass",
  },
  {
    door: "--continue",
    flag: "bypass",
    state: "bypass",
    policy: startOff,
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    notice: startNotice,
    why: "as -s",
  },
  { door: "--continue", flag: "bypass", state: "default", policy: on, outcome: "warn", then: { mode: "bypass", allow: true }, why: "as -s" },
  { door: "--fork", flag: "bypass", state: "default", policy: on, outcome: "warn", then: { mode: "bypass", allow: true }, why: "the flag grants bypass in the parent's folder" },
  {
    door: "--fork",
    flag: "bypass",
    state: "bypass",
    policy: startOff,
    outcome: "apply",
    then: { mode: "default", allow: false },
    notice: startNotice,
    why: "the request is dropped, and a fork starts in default",
  },
  {
    door: "--fork",
    flag: "bypass",
    state: "default",
    policy: sessionOff,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "the parent's folder turns bypass off: the server there refuses it",
  },
  { door: "--fork", flag: "bypass", state: "default", read: "parent", outcome: "unread", why: "the parent's folder cannot be read (round 3, finding 2)" },
  {
    door: "--fork",
    flag: "bypass",
    state: "default",
    read: "parent-timeout",
    outcome: "unread",
    mini: "skip",
    why: "as a failed read; Mini finds the parent through the command, whose failure ends it",
  },
  { door: "--continue --fork", flag: "bypass", state: "default", policy: on, outcome: "warn", then: { mode: "bypass", allow: true }, why: "as --fork" },
  { door: "picker", flag: "bypass", state: "default", policy: on, outcome: "warn", then: { mode: "bypass", allow: true }, mini: "skip", why: "as -s" },
  {
    door: "picker",
    flag: "bypass",
    state: "bypass",
    policy: startOff,
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    notice: startNotice,
    mini: "skip",
    why: "as -s",
  },
  { door: "-s", flag: "bypass", state: "default", policy: on, read: "start-policy", outcome: "unread", why: "the start folder's policy cannot be read" },
  { door: "-s", flag: "bypass", state: "default", policy: on, read: "session-policy", outcome: "unread", why: "the session folder's policy cannot be read" },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    policy: startOff,
    accepted: true,
    outcome: "apply",
    then: { mode: "default", allow: false },
    notice: startNotice,
    why: "an accepted warning does not lift the stricter answer (class 3)",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    policy: on,
    accepted: true,
    outcome: "apply",
    then: { mode: "bypass", allow: true },
    why: "the warning was accepted before",
  },

  // The allow flag alone: it makes bypass available, and selects the mode the session is in.
  { door: "new", flag: "allow", policy: on, outcome: "warn", then: { create: { allow_bypass: true } }, why: "the flag grants bypass" },
  { door: "-s", flag: "allow", state: "default", policy: on, outcome: "warn", then: { mode: "default", allow: true }, why: "the flag grants bypass" },
  {
    door: "-s",
    flag: "allow",
    state: "default",
    policy: startOff,
    outcome: "apply",
    then: { mode: "default", allow: false },
    notice: startNotice,
    why: "only the start folder turns bypass off: nothing is left of the request",
  },
  {
    door: "-s",
    flag: "allow",
    state: "bypass",
    policy: startOff,
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    notice: startNotice,
    why: "the request is dropped, and the session itself runs in bypass (round 3, finding 1)",
  },
  {
    door: "--continue",
    flag: "allow",
    state: "allow",
    policy: startOff,
    outcome: "warn",
    then: { mode: "default", allow: true },
    notice: startNotice,
    why: "as -s",
  },
  { door: "--fork", flag: "allow", state: "default", policy: on, outcome: "warn", then: { mode: "default", allow: true }, why: "the flag grants bypass in the parent's folder" },
  { door: "--fork", flag: "allow", state: "default", read: "parent", outcome: "unread", why: "the parent's folder cannot be read" },

  // Folder trust at startup (round 4; coordinator, 18 Dec: "decide after trust, and again whenever trust changes").
  // While a folder is not trusted, the server withholds what its own config says, its `permission_mode` and any turning
  // off of bypass among it, so the start is decided only once that folder is trusted, and again on every change to
  // trust or config before the launch acts. The "already trusted" value is every cell above. A create decides for the
  // folder the terminal UI started in, `-s` and `--continue` for the session's own folder, `/other`. A folder left
  // untrusted decides nothing, so its cells show no warning and send nothing. Mini cannot ask: a folder that is not
  // trusted ends it with the trust line before anything is decided (the Mini cells below), and one trusted first is a
  // cell above.
  {
    door: "new",
    flag: "none",
    configured: "bypass",
    trust: "granted",
    outcome: "warn",
    then: { create: {} },
    why: "the configured bypass, withheld until the folder was trusted",
  },
  {
    door: "new",
    flag: "none",
    configured: "default",
    trust: "granted",
    outcome: "apply",
    then: { create: {} },
    why: "control: the folder's config, read once it is trusted, starts in default",
  },
  { door: "new", flag: "none", configured: "bypass", trust: "refused", outcome: "refused", why: "Exit ends the start" },
  {
    door: "new",
    flag: "allow",
    configured: "bypass",
    trust: "granted",
    outcome: "warn",
    then: { create: { allow_bypass: true } },
    why: "the flag grants bypass, and the configured mode is bypass",
  },
  {
    door: "new",
    flag: "bypass",
    trust: "granted",
    projectOff: true,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "its own config, read once the folder is trusted, turns bypass off: home drops it, or the server refuses it",
  },
  {
    door: "-s",
    flag: "none",
    state: "bypass",
    trust: "granted",
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    why: "the session runs in bypass",
  },
  {
    door: "-s",
    flag: "none",
    state: "default",
    configured: "bypass",
    trust: "granted",
    outcome: "apply",
    then: { mode: "default", allow: false },
    why: "the configured mode is what a create starts in; an opened session keeps its own",
  },
  {
    door: "-s",
    flag: "allow",
    state: "default",
    trust: "granted",
    outcome: "warn",
    then: { mode: "default", allow: true },
    why: "the flag grants bypass in the session's folder",
  },
  {
    door: "-s",
    flag: "bypass",
    state: "default",
    trust: "granted",
    projectOff: true,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "the session's folder's own config, read once it is trusted, turns bypass off: the server there refuses it",
  },
  { door: "-s", flag: "none", state: "bypass", trust: "refused", outcome: "refused", why: "Not now decides nothing" },
  {
    door: "--continue",
    flag: "none",
    state: "bypass",
    trust: "granted",
    outcome: "warn",
    then: { mode: "bypass", allow: true },
    why: "as -s",
  },
  {
    door: "--continue",
    flag: "bypass",
    state: "default",
    trust: "granted",
    projectOff: true,
    outcome: "apply",
    then: { mode: "default", allow: true },
    why: "as -s",
  },
  { door: "--continue", flag: "allow", state: "default", trust: "refused", outcome: "refused", why: "as -s" },
]

const name = (cell: Cell) =>
  [
    cell.door,
    `flag ${cell.flag}`,
    cell.state && `state ${cell.state}`,
    cell.policy && `start ${cell.policy.start ? "on" : "off"}, session ${cell.policy.session ? "on" : "off"}`,
    cell.configured && `configured ${cell.configured}`,
    cell.read && `${cell.read} read fails`,
    cell.accepted && "accepted",
    cell.trust && `untrusted, ${cell.trust} at its question`,
    cell.projectOff && "its own config turns bypass off",
  ]
    .filter(Boolean)
    .join(" · ")

const flags = {
  none: undefined,
  bypass: { candidates: ["bypass" as const], allowBypass: true, auto: false },
  allow: { candidates: [], allowBypass: true, auto: false },
}

function launchOf(cell: Cell): Launch {
  const args = {
    new: { prompt: "hi" },
    "-s": { sessionID: "ses_root", prompt: "hi" },
    "--continue": { continue: true, prompt: "hi" },
    "--fork": { sessionID: "ses_root", fork: true, prompt: "hi" },
    "--continue --fork": { continue: true, fork: true, prompt: "hi" },
    // The picked session takes no `--prompt`: a picker start shows it on home, which the pick leaves.
    picker: { resume: "" },
  }[cell.door]
  const policy = cell.policy ?? on
  const folders: Record<string, boolean | "down"> =
    cell.door === "new"
      ? { "/work": cell.read === "configured" ? "down" : policy.start }
      : {
          "/work": cell.read === "start-policy" ? "down" : policy.start,
          "/other": cell.read === "session-policy" ? "down" : policy.session,
        }
  return {
    args: { ...args, mode: flags[cell.flag] },
    mode: cell.state === "bypass" ? "bypass" : "default",
    bypass: cell.state === "bypass" || cell.state === "allow",
    sessionFolder: cell.door === "new" ? undefined : "/other",
    folders,
    configured: cell.configured,
    session: cell.accepted ? { bypass_accepted: true } : undefined,
    untrusted: cell.trust !== undefined && cell.door === "new",
    untrustedFolders: cell.trust !== undefined && cell.door !== "new" ? ["/other"] : undefined,
    projectOff: cell.projectOff ? [cell.door === "new" ? "/work" : "/other"] : undefined,
    down: {
      session: cell.read === "parent" ? true : cell.read === "parent-timeout" ? "hang" : undefined,
      mode: cell.read === "state" ? true : undefined,
    },
  }
}

// The session the start goes on in, for each door.
const sessionOf = (cell: Cell, prompts: string[]) =>
  cell.door === "new" ? prompts[0] : cell.door.includes("--fork") ? "ses_fork" : "ses_root"

for (const cell of cells)
  for (const answer of cell.outcome === "warn" ? (["yes", "no"] as const) : ([undefined] as const))
    test(`${cell.outcome}${answer ? ` (${answer})` : ""}: ${name(cell)} (${cell.why})`, async () => {
      await using run = await start(launchOf(cell))

      if (cell.door === "picker") {
        await run.until((frame) => frame.includes("Sessions") && frame.includes("Session ses_root"), "the session list")
        await run.setup.flush()
        run.setup.mockInput.pressEnter()
      }
      if (cell.trust) {
        // The folder's question comes first, and nothing is created, selected or sent while it is open.
        await run.until((frame) => frame.includes(trustTitle), "the trust question")
        await run.setup.flush()
        await Bun.sleep(500)
        expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
        expect({ prompts: run.prompts, creates: run.creates, selections: run.server.sets() }).toEqual({
          prompts: [],
          creates: [],
          selections: [],
        })
        // The question about the folder the terminal UI started in starts on Trust and offers Exit; one about another
        // folder starts on Not now.
        const started = cell.door === "new"
        if (cell.trust === "granted" && !started) run.setup.mockInput.pressArrow("up")
        if (cell.trust === "refused" && started) run.setup.mockInput.pressArrow("down")
        if (cell.trust === "refused" && !started) run.setup.mockInput.pressEscape()
        else run.setup.mockInput.pressEnter()
      }
      if (cell.outcome === "refused") {
        if (cell.door === "new") {
          await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
          await run.setup.ended
          expect(process.exitCode).toBe(1)
        } else await run.until((frame) => !frame.includes(trustTitle), "the question to close")
        await run.setup.flush()
        await Bun.sleep(1000)
        if (!run.setup.renderer.isDestroyed) await run.until(() => true, "a frame after the answer")
        expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
        expect({ prompts: run.prompts, creates: run.creates, forks: run.forks, selections: run.server.sets() }).toEqual({
          prompts: [],
          creates: [],
          forks: [],
          selections: [],
        })
        return
      }
      if (cell.outcome === "unread") {
        const frame = await run.until(
          (frame) => frame.includes("could not read the permission mode") || run.prompts.length > 0 || frame.includes(accept),
          "the could-not-read question",
          25_000,
        )
        expect(frame).toContain("could not read the permission mode")
        await run.setup.flush()
        await Bun.sleep(300)
        expect({ prompts: run.prompts, creates: run.creates, forks: run.forks, selections: run.server.sets() }).toEqual({
          prompts: [],
          creates: [],
          forks: [],
          selections: [],
        })
        return
      }
      if (cell.outcome === "warn") {
        await warned(run)
        if (answer === "no") {
          run.setup.mockInput.pressEnter()
          await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
          await run.setup.ended
          expect(process.exitCode).toBe(1)
          expect({
            prompts: run.prompts,
            creates: run.creates,
            forks: run.forks,
            selections: run.server.sets(),
            written: run.written,
          }).toEqual({ prompts: [], creates: [], forks: [], selections: [], written: [] })
          return
        }
        run.setup.mockInput.pressArrow("down")
        run.setup.mockInput.pressEnter()
      }
      if (cell.door === "picker")
        await run.until((frame) => frame.includes("Model") && !frame.includes("Sessions") && !frame.includes(accept), "the picked session")
      else await run.until(() => run.prompts.length > 0, "the prompt")
      await run.setup.flush()
      await Bun.sleep(500)
      if (cell.outcome === "apply") expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
      if (cell.notice) expect(run.frames.some((frame) => frame.includes(cell.notice!))).toBe(true)
      const session = sessionOf(cell, run.prompts)
      expect({
        prompts: run.prompts,
        forks: run.forks.length,
        then:
          cell.then && "create" in cell.then
            ? run.creates
            : { mode: run.server.mode(session), allow: run.server.allows(session) },
      }).toEqual({
        prompts: cell.door === "picker" ? [] : [session!],
        forks: cell.door.includes("--fork") ? 1 : 0,
        then:
          cell.then && "create" in cell.then
            ? [
                {
                  ...Object.fromEntries(
                    Object.entries(run.creates[0] ?? {}).filter(([key]) => key !== "permission_mode" && key !== "allow_bypass"),
                  ),
                  ...cell.then.create,
                },
              ]
            : cell.then!,
      })
    }, TUI_STALL_LIMIT)

// Round 4, the grant's answer: the server publishes a grant at once, but answers it only once it has reloaded the
// folder's config, and until then `config.effective` still withholds what that config says. A trust read that says
// trusted meanwhile does not settle the start: it is decided once the grant has answered, so the configured bypass is
// warned about and nothing is created before it. Mutation: decide once the trust read says trusted, without waiting for
// the grant's answer (`asking` without `granting`: the prompt is created in default while the answer is out).
test("a start is decided only once the grant of its folder has answered", async () => {
  await using run = await start({ args: { prompt: "hi" }, untrusted: true, configured: "bypass", holdGrant: true })

  await run.until((frame) => frame.includes(trustTitle), "the trust question")
  await run.setup.flush()
  await Bun.sleep(300)
  run.setup.mockInput.pressEnter()
  await run.until(() => run.answered.some((status) => status.trusted), "a trust read that says trusted")
  await run.setup.flush()
  await Bun.sleep(1000)
  await run.until(() => true, "a frame while the grant's answer is out")
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: [], creates: [] })
  run.grantHold.resolve()
  await warned(run)
}, TUI_STALL_LIMIT)

// Round 4, a reload: a change to the config before the launch acts decides the start again. Home in a trusted folder
// whose configured mode is default goes on without a warning; its config then says bypass, and the server announces the
// reload: the warning shows, and "No, exit" leaves nothing created. Mutation: drop the decision's wait on
// `config.updated` (no warning shows).
test("a config reload before the first create decides the start again", async () => {
  const launch: Launch = { args: {}, configured: "default" }
  await using run = await start(launch)

  await run.until((frame) => frame.includes("Welcome") && frame.includes("›"), "home")
  await run.setup.flush()
  await Bun.sleep(500)
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  launch.configured = "bypass"
  run.setup.events.emit({ id: "evt_config_reload", created: 1, type: "config.updated", data: {} } as never)
  await warned(run)
  run.setup.mockInput.pressEnter()
  await run.setup.waitFor(() => run.setup.renderer.isDestroyed)
  await run.setup.ended
  expect(process.exitCode).toBe(1)
  expect({ prompts: run.prompts, creates: run.creates }).toEqual({ prompts: [], creates: [] })
}, TUI_STALL_LIMIT)

// Round 4, a superseded decision: the trust state the start is decided on can change and come back to the same answer
// while a decision is out, as it does for `-s` into a session in another folder (the start folder's trust, then none
// while the session's folder is read, then that folder's). A decision made before such a change never stands, even when
// the trust state is the same again: here the first decision's mode read is cut short by the next decision's, and taken
// as one that may be bypass. Forced: the first mode read and the session folder's trust read are held. Found by CI on
// Linux (run 50240396375). Mutation: compare decisions by their inputs (the first decision warns).
test("a decision that a trust change superseded does not stand when the trust state comes back", async () => {
  await using run = await start({
    args: { sessionID: "ses_root", prompt: "hi" },
    sessionFolder: "/other",
    folders: { "/work": true, "/other": true },
    holdGet: true,
    holdTrust: "/other",
  })

  await run.read!.reached
  await run.until(() => run.trustHeld.length > 0, "the trust read of the session's folder")
  run.trustHold.resolve()
  await run.until(() => run.prompts.length > 0 || run.frames.at(-1)!.includes(accept), "the prompt")
  await run.setup.flush()
  await Bun.sleep(500)
  await run.until(() => true, "a frame after the prompt")
  run.read!.release()
  expect(run.frames.some((frame) => frame.includes(accept))).toBe(false)
  expect(run.prompts).toEqual(["ses_root"])
}, TUI_STALL_LIMIT)

// The same cells in Mini, which cannot ask: where the terminal UI warns, Mini ends with the warning's line; where a read
// fails, with the could-not-read line; and where it goes on, Mini starts and settles what the decision left of the
// launch, after its notice. `--continue` finds its session as `-s` does (`existing`), and the picker is the terminal UI's
// only. Where the folder decided for is not trusted, Mini, which cannot ask, ends with the trust line before it decides
// anything, whatever the person would have answered. Mutation: let Mini decide on its own (the start-folder cells
// refuse, as before round 3).
for (const cell of cells.filter((cell) => cell.mini !== "skip")) {
  const policy = cell.policy ?? on
  const folder = (permits: boolean, failed: boolean) =>
    failed ? "fails" : { ...effective(permits), permissions: { ...effective(permits).permissions, mode: cell.configured ?? "default" } }
  const row: MiniRow = {
    name: name(cell),
    accepted: cell.accepted,
    bypass: cell.flag !== "none",
    requests: cell.flag === "bypass",
    existing: cell.door === "new" ? undefined : { fork: cell.door.includes("--fork"), folder: "/projects/other" },
    mode: cell.state === "bypass" ? "bypass" : "default",
    allow: cell.state === "bypass" || cell.state === "allow",
    folders: {
      "/projects/app": folder(policy.start, cell.read === "start-policy" || cell.read === "configured"),
      "/projects/other": folder(policy.session, cell.read === "session-policy" || cell.read === "parent"),
    },
    read: cell.read === "state" ? "fails" : undefined,
    untrusted: cell.trust ? [cell.door === "new" ? "/projects/app" : "/projects/other"] : undefined,
    outcome: cell.trust
      ? cell.door === "new"
        ? "/projects/app is not trusted"
        : "The session works in a folder that is not trusted"
      : cell.outcome === "warn"
        ? bypassLine
        : cell.outcome === "unread"
          ? unreadLine
          : "starts",
  }
  test(`Mini, ${cell.outcome}: ${row.name} (${cell.why})`, async () => {
    const run = await mini(row)

    if (row.outcome !== "starts") {
      expect({ result: run.result, order: run.order, stdout: run.written.stdout, selections: run.selections }).toEqual({
        result: { exitCode: 1 },
        order: [],
        stdout: [],
        selections: [],
      })
      expect(run.written.stderr.at(-1)).toContain(row.outcome)
      return
    }
    // What the decision left of the launch: without its request for bypass where only the start folder turns it off.
    const left = cell.notice ? undefined : cell.flag === "none" ? undefined : launchOf(cell).args.mode
    expect({ result: run.result, stderr: run.written.stderr, order: run.order, settled: run.settled }).toEqual({
      result: { exitCode: 0 },
      stderr: cell.notice ? [expect.stringContaining(cell.notice)] : [],
      order: [...(left ? ["settle"] : []), "target", "lifecycle"],
      settled: left ? [left] : [],
    })
  }, TUI_STALL_LIMIT)
}
