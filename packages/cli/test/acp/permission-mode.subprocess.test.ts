// clients-ux-19-p1 T11 (spec §2.7, §5.0 row 19): ACP shows the session's permission mode as a `permission_mode` select
// beside the agent (`mode`), model and effort options. It lists the modes the server would accept now, never bypass: an
// editor cannot opt a session into bypass, so ACP never sends `allow_bypass` (C5), and choosing bypass is answered with the
// server's own refusal, which is only what a session that was not given bypass gets. Choosing plan switches the agent
// option to plan, as plan is the plan agent. Each row runs the real `orb acp` as a child process.
import type { SessionNotification, SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { currentValue, requireSelectOption, selectValues } from "./select-options"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

describe("acp permission mode option", () => {
  test(
    "lists default, accept-edits, plan and dont-ask, and never bypass",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const option = requireSelectOption(session.configOptions, "permission_mode")
      expect(option.currentValue).toBe("default")
      expect(selectValues(session.configOptions, "permission_mode")).toEqual([
        "default",
        "accept-edits",
        "plan",
        "dont-ask",
      ])
    },
    CLI_STALL_LIMIT,
  )

  test(
    "choosing bypass is answered with the server's refusal, since ACP never makes bypass available",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const answer = await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
        sessionId: session.sessionId,
        configId: "permission_mode",
        value: "bypass",
      })
      expect(answer.result).toBeUndefined()
      expect(answer.error?.message).toContain("The bypass permission mode has not been made available to this session")
      // Nothing changed.
      const after = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "permission_mode",
          value: "default",
        }),
      )
      expect(currentValue(after, "permission_mode")).toBe("default")
    },
    CLI_STALL_LIMIT,
  )

  test(
    "choosing plan switches the agent option to plan",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      expect(currentValue(session, "mode")).not.toBe("plan")
      const updated = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "permission_mode",
          value: "plan",
        }),
      )
      expect(currentValue(updated, "permission_mode")).toBe("plan")
      expect(currentValue(updated, "mode")).toBe("plan")
    },
    CLI_STALL_LIMIT,
  )

  // Rows the build adds. Plan is the plan agent, so the server's change shows as the agent's event: the option is read
  // again on it and pushed. Mutation: read the mode again only on the mode's own event (no update arrives).
  test(
    "choosing plan pushes the permission option in plan",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "permission_mode",
          value: "plan",
        }),
      )
      await acp.waitForNotification<SessionNotification>(
        "session/update",
        (params) =>
          params.sessionId === session.sessionId &&
          params.update.sessionUpdate === "config_option_update" &&
          params.update.configOptions.some(
            (option) => option.id === "permission_mode" && option.currentValue === "plan",
          ),
      )
    },
    CLI_STALL_LIMIT,
  )

  // A value that is not a permission mode is refused before the server is asked. Mutation: send it on (the server's
  // decode error comes back instead).
  test(
    "a value that is not a permission mode is refused",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const answer = await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
        sessionId: session.sessionId,
        configId: "permission_mode",
        value: "everything",
      })
      expect(answer.result).toBeUndefined()
      expect(answer.error?.message).toContain("mode not found: everything")
    },
    CLI_STALL_LIMIT,
  )

  // Control (class 14): a mode the session may use is selected, and the option follows the server's event.
  test(
    "control: choosing accept-edits succeeds and the option updates on the event",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const updated = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "permission_mode",
          value: "accept-edits",
        }),
      )
      expect(currentValue(updated, "permission_mode")).toBe("accept-edits")
      await acp.waitForNotification<SessionNotification>(
        "session/update",
        (params) =>
          params.sessionId === session.sessionId &&
          params.update.sessionUpdate === "config_option_update" &&
          params.update.configOptions.some(
            (option) => option.id === "permission_mode" && option.currentValue === "accept-edits",
          ),
      )
    },
    CLI_STALL_LIMIT,
  )
})
