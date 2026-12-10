import { describe, expect, test, setDefaultTimeout } from "bun:test"
import { runOrb } from "../fixture/orb"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

setDefaultTimeout(CLI_STALL_LIMIT)

describe("acp command", () => {
  test("is registered", async () => {
    const result = await cli(["--help"])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/^  acp[ \t]+Start an Agent Client Protocol server\r?$/m)
  })
})

function cli(args: string[]) {
  return runOrb(args)
}
