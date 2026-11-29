import { describe, expect, test } from "bun:test"
import { Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import net from "node:net"
import { WebPin } from "../src/tool/web-pin"
import { it } from "./lib/effect"

// What sweep-m6-a-web adds to WebPin (spec section 2), read through its planned shape so that this file typechecks
// before it exists. Once it does, `planned` is `WebPin` itself.
const planned = WebPin as typeof WebPin & {
  readonly connect: (
    addresses: ReadonlyArray<string>,
    port: number,
    tls?: ReturnType<typeof WebPin.targets>[number]["tls"],
    dial?: (address: string, port: number) => net.Socket,
  ) => Effect.Effect<net.Socket, Error>
}

// `notConnected` decides whether a request may go to the next address of a name, so it must say yes only when nothing
// reached the address. The codes are the ones Bun's fetch rejects with.
describe("WebPin.notConnected", () => {
  test("is true for a fetch to an address where nothing listens", async () => {
    const server = net.createServer().listen(0, "127.0.0.1")
    await new Promise((resolve) => server.once("listening", resolve))
    const port = (server.address() as net.AddressInfo).port
    await new Promise((resolve) => server.close(resolve))

    const error = await fetch(`http://127.0.0.1:${port}/a`).catch((error: unknown) => error)
    // Bun 1.4.2 says ConnectionRefused, 1.4.5 ECONNREFUSED.
    expect(String((error as { code?: unknown }).code)).toMatch(/^(ECONNREFUSED|ConnectionRefused)$/)
    expect(WebPin.notConnected(error)).toBeTrue()
  })

  test("is false for a fetch whose connection closed after it was made", async () => {
    const server = net.createServer((socket) => socket.destroy()).listen(0, "127.0.0.1")
    await new Promise((resolve) => server.once("listening", resolve))
    const port = (server.address() as net.AddressInfo).port

    const error = await fetch(`http://127.0.0.1:${port}/a`).catch((error: unknown) => error)
    server.close()
    expect(error).toMatchObject({ code: "ECONNRESET" })
    expect(WebPin.notConnected(error)).toBeFalse()
  })

  test.each([
    ["ECONNREFUSED", true],
    ["ENETUNREACH", true],
    ["EHOSTUNREACH", true],
    ["EADDRNOTAVAIL", true],
    ["FailedToOpenSocket", true],
    ["ConnectionRefused", true],
    ["ECONNRESET", false],
    ["ETIMEDOUT", false],
    ["EPROTO", false],
  ])("a fetch error with the code %s means nothing was sent: %p", (code, expected) => {
    expect(WebPin.notConnected(Object.assign(new TypeError(`${code}: failed`), { code }))).toBe(expected)
  })

  test("is false for an error that is not fetch's", () => {
    expect(WebPin.notConnected(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }))).toBeFalse()
  })
})

// FU-M3-303 (sweep-m6-a-web), the owner's decision of 2026-10-19: a staggered connect over the checked addresses. The
// first address is dialled at once, the next 250 ms after the last attempt started or at once when the last attempt
// failed, the first TCP connect to succeed wins and every other attempt is destroyed. These rows force each risky moment
// with an injected dial, whose sockets connect or fail only when the row says so, and the TestClock.
describe("WebPin.connect", () => {
  // A dial whose sockets never touch the network: a row makes one connect (`connect`) or fail (`fail`) when it wants.
  const dialling = () => {
    const attempts: Array<{ readonly address: string; readonly port: number; readonly socket: net.Socket }> = []
    const dial = (address: string, port: number) => {
      const socket = new net.Socket()
      attempts.push({ address, port, socket })
      return socket
    }
    return { attempts, dial }
  }
  const connect = (socket: net.Socket) => {
    socket.emit("connect")
    socket.emit("ready")
  }
  const fail = (socket: net.Socket, code: string) =>
    socket.emit("error", Object.assign(new Error(`connect ${code}`), { code, syscall: "connect" }))
  // Lets the race react to what a row just did, without moving the clock.
  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

  it.effect("the next address starts 250 ms after the last, the first to connect wins and the rest are destroyed", () =>
    Effect.gen(function* () {
      const { attempts, dial } = dialling()
      const race = yield* planned.connect(["192.0.2.1", "192.0.2.2", "192.0.2.3"], 443, undefined, dial).pipe(
        Effect.forkChild,
      )
      yield* settle
      expect(attempts.map((attempt) => attempt.address)).toEqual(["192.0.2.1"])

      // The first one hangs: nothing more starts before 250 ms.
      yield* TestClock.adjust("249 millis")
      yield* settle
      expect(attempts).toHaveLength(1)
      yield* TestClock.adjust("1 millis")
      yield* settle
      expect(attempts.map((attempt) => attempt.address)).toEqual(["192.0.2.1", "192.0.2.2"])
      expect(attempts.map((attempt) => attempt.port)).toEqual([443, 443])

      // The second one connects before the third is due: it wins, the first is destroyed, the third never starts.
      connect(attempts[1]!.socket)
      const socket = yield* Fiber.join(race)
      expect(socket).toBe(attempts[1]!.socket)
      expect(attempts[0]!.socket.destroyed).toBeTrue()
      expect(attempts[1]!.socket.destroyed).toBeFalse()
      yield* TestClock.adjust("1 second")
      yield* settle
      expect(attempts).toHaveLength(2)
      socket.destroy()
    }),
  )

  it.effect("a failed attempt starts the next one at once", () =>
    Effect.gen(function* () {
      const { attempts, dial } = dialling()
      const race = yield* planned.connect(["192.0.2.1", "192.0.2.2", "192.0.2.3"], 80, undefined, dial).pipe(
        Effect.forkChild,
      )
      yield* settle
      // The first is refused at once, so the second starts without waiting 250 ms.
      fail(attempts[0]!.socket, "ECONNREFUSED")
      yield* settle
      expect(attempts.map((attempt) => attempt.address)).toEqual(["192.0.2.1", "192.0.2.2"])

      // The second hangs for 10 ms and then fails, so the third starts then, and not 250 ms after the second.
      yield* TestClock.adjust("10 millis")
      fail(attempts[1]!.socket, "EHOSTUNREACH")
      yield* settle
      expect(attempts.map((attempt) => attempt.address)).toEqual(["192.0.2.1", "192.0.2.2", "192.0.2.3"])

      connect(attempts[2]!.socket)
      expect(yield* Fiber.join(race)).toBe(attempts[2]!.socket)
      attempts[2]!.socket.destroy()
    }),
  )

  it.effect("two attempts that connect in the same tick give one socket, and the other is destroyed", () =>
    Effect.gen(function* () {
      const { attempts, dial } = dialling()
      const race = yield* planned.connect(["192.0.2.1", "192.0.2.2"], 443, undefined, dial).pipe(Effect.forkChild)
      yield* settle
      yield* TestClock.adjust("250 millis")
      yield* settle
      expect(attempts).toHaveLength(2)

      // Both connect before the race can react to either: the first to connect is the one used.
      connect(attempts[0]!.socket)
      connect(attempts[1]!.socket)
      const socket = yield* Fiber.join(race)
      expect(socket).toBe(attempts[0]!.socket)
      expect(attempts[0]!.socket.destroyed).toBeFalse()
      expect(attempts[1]!.socket.destroyed).toBeTrue()
      socket.destroy()
    }),
  )

  it.effect("interruption destroys every attempt", () =>
    Effect.gen(function* () {
      const { attempts, dial } = dialling()
      const race = yield* planned.connect(["192.0.2.1", "192.0.2.2", "192.0.2.3"], 443, undefined, dial).pipe(
        Effect.forkChild,
      )
      yield* settle
      yield* TestClock.adjust("250 millis")
      yield* settle
      expect(attempts).toHaveLength(2)

      // The hop's time runs out (or the session stops) while two attempts hang.
      yield* Fiber.interrupt(race)
      expect(attempts.map((attempt) => attempt.socket.destroyed)).toEqual([true, true])
      // Nothing starts after the interruption.
      yield* TestClock.adjust("1 second")
      yield* settle
      expect(attempts).toHaveLength(2)
    }),
  )

  it.effect("when all fail the error is notConnected with the last errno", () =>
    Effect.gen(function* () {
      const { attempts, dial } = dialling()
      const race = yield* planned.connect(["192.0.2.1", "192.0.2.2"], 443, undefined, dial).pipe(
        Effect.flip,
        Effect.forkChild,
      )
      yield* settle
      fail(attempts[0]!.socket, "EHOSTUNREACH")
      yield* settle
      fail(attempts[1]!.socket, "ECONNREFUSED")
      const error = yield* Fiber.join(race)
      expect(error).toMatchObject({ code: "ECONNREFUSED" })
      expect(WebPin.notConnected(error)).toBeTrue()
      expect(attempts.map((attempt) => attempt.socket.destroyed)).toEqual([true, true])
    }),
  )

  // The default dial is the real `net.connect`. Nothing listens at 127.0.0.2, which Linux refuses at once; on Windows the
  // loopback aliases behave differently, so this row runs on Linux and macOS.
  ;(process.platform === "win32" ? it.live.skip : it.live)(
    "the default dial connects to the first address that accepts, on loopback",
    () =>
      Effect.gen(function* () {
        const server = net.createServer((socket) => socket.end())
        yield* Effect.acquireRelease(
          Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))),
          () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        )
        const port = (server.address() as net.AddressInfo).port

        const socket = yield* planned.connect(["127.0.0.2", "127.0.0.1"], port)
        expect(socket.remoteAddress).toBe("127.0.0.1")
        expect(socket.remotePort).toBe(port)
        socket.destroy()
      }),
  )
})
