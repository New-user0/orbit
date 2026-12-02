import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect, test } from "bun:test"
import { runOrb } from "./fixture/orb"
import { tmpdir } from "./fixture/tmpdir"

// Class 8: orb's own arguments can be a message or the text of a command, and ORBIT_LOG_LEVEL defaults to INFO, whose
// lines also reach a configured OTLP endpoint. So the lines orb writes when it starts and when it fails count the
// arguments, and the arguments are logged only at Debug. The marker is an argument `orb doctor` refuses, so both lines
// are written.
describe("orb's own arguments in the log", () => {
  for (const level of ["INFO", "DEBUG"] as const)
    test(`${level === "INFO" ? "no arguments at INFO" : "the arguments at Debug"}`, async () => {
      await using home = await tmpdir()
      const marker = `orbit-cli-marker-${crypto.randomUUID()}`
      const result = await runOrb(["doctor", marker], { home: home.path, env: { ORBIT_LOG_LEVEL: level } })
      expect(result.exitCode).not.toBe(0)

      const lines = (await fs.readFile(path.join(home.path, "data", "orbit", "log", "orbit-local.log"), "utf8")).split(
        "\n",
      )
      expect(lines.some((line) => line.includes('message="cli starting"') && line.includes("argc=2"))).toBe(true)
      expect(lines.some((line) => line.includes('message="cli process failed"') && line.includes("argc=2"))).toBe(true)
      expect(lines.some((line) => line.includes(marker))).toBe(level === "DEBUG")
    })
})
