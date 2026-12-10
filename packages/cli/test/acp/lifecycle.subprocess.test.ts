import type {
  CloseSessionResponse,
  DeleteSessionResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  ResumeSessionResponse,
} from "@agentclientprotocol/sdk"
import { describe, expect, test } from "bun:test"
import { selectConfigOption } from "./select-options"
import { createAcpFixture, expectOk, initialize, newSession } from "./subprocess"
import { runProgram } from "../../../core/test/fixture/run-program"
import { CLI_STALL_LIMIT } from "../../../core/test/fixture/runner-stall"

describe("acp lifecycle subprocess", () => {
  test(
    "stdin EOF exits cleanly",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      expect(await acp.close()).toBe(0)
    },
    CLI_STALL_LIMIT,
  )

  test(
    "an incoming message over the size limit exits with an error",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const [code] = await Promise.all([
        acp.exited,
        // The agent stops reading partway through the line, so the write may fail.
        acp.notify("orbit/oversized", { data: "a".repeat(32 * 1024 * 1024) }).catch(() => undefined),
      ])
      await acp[Symbol.asyncDispose]()
      expect(code).toBe(1)
      expect(acp.stderr()).toContain("orb acp: incoming message exceeded the 32 MiB limit\n")
    },
    CLI_STALL_LIMIT,
  )

  test(
    "close capability and close request",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      const initialized = await initialize(acp)
      expect(initialized.agentCapabilities?.sessionCapabilities?.close).toEqual({})

      const session = await newSession(acp, fixture.home)
      expect(
        expectOk(await acp.request<CloseSessionResponse>("session/close", { sessionId: session.sessionId })),
      ).toEqual({})
    },
    CLI_STALL_LIMIT,
  )

  test(
    "new session succeeds on the first request",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)

      expect((await newSession(acp, fixture.home)).sessionId).toStartWith("ses_")
    },
    CLI_STALL_LIMIT,
  )

  test(
    "loadSession capability and load request return session config options",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      const initialized = await initialize(acp)
      expect(initialized.agentCapabilities?.loadSession).toBe(true)
      const session = await newSession(acp, fixture.home)
      const loaded = expectOk(
        await acp.request<LoadSessionResponse>("session/load", {
          cwd: fixture.home,
          sessionId: session.sessionId,
          mcpServers: [],
        }),
      )

      expect(selectConfigOption(loaded.configOptions, "model")?.category).toBe("model")
      const mismatched = await acp.request<LoadSessionResponse>("session/load", {
        cwd: fixture.root,
        sessionId: session.sessionId,
        mcpServers: [],
      })
      expect(mismatched.error?.code).toBe(-32602)
    },
    CLI_STALL_LIMIT,
  )

  test(
    "list request includes a live ACP-created session",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const listed = expectOk(await acp.request<ListSessionsResponse>("session/list", { cwd: fixture.home }))

      expect(listed.sessions.some((item) => item.sessionId === session.sessionId)).toBe(true)
    },
    CLI_STALL_LIMIT,
  )

  test(
    "delete capability and delete request",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      const initialized = await initialize(acp)
      expect(initialized.agentCapabilities?.sessionCapabilities?.delete).toEqual({})
      const session = await newSession(acp, fixture.home)

      expect(
        expectOk(await acp.request<DeleteSessionResponse>("session/delete", { sessionId: session.sessionId })),
      ).toEqual({})
      const listed = expectOk(await acp.request<ListSessionsResponse>("session/list", { cwd: fixture.home }))
      expect(listed.sessions.some((item) => item.sessionId === session.sessionId)).toBe(false)
    },
    CLI_STALL_LIMIT,
  )

  test(
    "resume request returns session config options",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      const session = await newSession(acp, fixture.home)
      const resumed = expectOk(
        await acp.request<ResumeSessionResponse>("session/resume", {
          cwd: fixture.home,
          sessionId: session.sessionId,
          mcpServers: [],
        }),
      )

      expect(selectConfigOption(resumed.configOptions, "model")?.category).toBe("model")
    },
    CLI_STALL_LIMIT,
  )

  // The private server is found with `pgrep`, which Windows lacks.
  const testOutsideWindows = process.platform === "win32" ? test.skip : test
  testOutsideWindows(
    "exits when the private server process dies (https://orbit.invalid/issues/51716)",
    async () => {
      await using fixture = await createAcpFixture()
      const acp = fixture.spawn()
      await initialize(acp)
      await newSession(acp, fixture.home)
      const servers = (await runProgram(["pgrep", "-P", String(acp.pid)])).stdout
        .toString()
        .split("\n")
        .filter(Boolean)
        .map(Number)
      expect(servers).toHaveLength(1)

      process.kill(servers[0], "SIGKILL")

      const timeout = Promise.withResolvers<"running">()
      const timer = setTimeout(() => timeout.resolve("running"), 10_000)
      const exited = await Promise.race([acp.exited, timeout.promise]).finally(() => clearTimeout(timer))
      expect(exited).toBe(1)
      await acp[Symbol.asyncDispose]()
      expect(acp.stderr()).toContain("orb acp: server exited unexpectedly (signal SIGKILL)")
    },
    CLI_STALL_LIMIT,
  )
})
