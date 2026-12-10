import type { SetSessionConfigOptionResponse } from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { alternateValue, flattenSelectOptions, requireSelectOption, selectConfigOption } from "./select-options"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

describe("acp config option subprocess", () => {
  test(
    'model option is listed with category "model"',
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const model = requireSelectOption((await newSession(acp, fixture.home)).configOptions, "model")

      expect(model.category).toBe("model")
      expect(model.currentValue).toBe("test/test-model")
      expect(flattenSelectOptions(model).length).toBeGreaterThanOrEqual(2)
    },
    CLI_STALL_LIMIT,
  )

  test(
    "model switch updates currentValue",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const model = requireSelectOption(session.configOptions, "model")
      const nextModel = flattenSelectOptions(model).find((option) => option.value === "test/second-model")?.value
      expect(nextModel).toBe("test/second-model")

      const updated = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "model",
          value: nextModel,
        }),
      )

      expect(selectConfigOption(updated.configOptions, "model")?.currentValue).toBe(nextModel)
    },
    CLI_STALL_LIMIT,
  )

  test(
    'effort option is listed with category "thought_level" when selected model supports variants',
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const effort = requireSelectOption((await newSession(acp, fixture.home)).configOptions, "effort")

      expect(effort.category).toBe("thought_level")
      expect(effort.currentValue).toBe("default")
      expect(flattenSelectOptions(effort).map((option) => option.value)).toEqual(["low", "high", "default"])
    },
    CLI_STALL_LIMIT,
  )

  test(
    "effort survives model synchronization and can be reset to default",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const nextEffort = alternateValue(requireSelectOption(session.configOptions, "effort"))

      const updated = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "effort",
          value: nextEffort,
        }),
      )

      expect(selectConfigOption(updated.configOptions, "effort")?.currentValue).toBe(nextEffort)

      const synchronized = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "model",
          value: requireSelectOption(session.configOptions, "model").currentValue,
        }),
      )
      expect(selectConfigOption(synchronized.configOptions, "effort")?.currentValue).toBe(nextEffort)

      const reset = expectOk(
        await acp.request<SetSessionConfigOptionResponse>("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "effort",
          value: "default",
        }),
      )
      expect(selectConfigOption(reset.configOptions, "effort")?.currentValue).toBe("default")
    },
    CLI_STALL_LIMIT,
  )
})
