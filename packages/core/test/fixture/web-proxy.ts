import { Effect } from "effect"
import http from "node:http"
import net from "node:net"

/**
 * A proxy that records every connection made to it and the first line each one sends (`CONNECT host:port HTTP/1.1` for
 * https, `GET http://host/path HTTP/1.1` for http), then answers 502 and closes. A request that reaches it was sent
 * through a proxy; one that is meant to connect directly must leave it untouched.
 */
export const fakeProxy = Effect.acquireRelease(
  Effect.promise(async () => {
    const lines: Array<string> = []
    const sockets = new Set<net.Socket>()
    const state = { connections: 0 }
    const server = net.createServer((socket) => {
      state.connections++
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      socket.on("error", () => {})
      socket.once("data", (data) => {
        lines.push(data.toString("latin1").split("\r\n", 1)[0] ?? "")
        socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    return { url: `http://127.0.0.1:${port}`, port, lines, state, server, sockets }
  }),
  (proxy) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          proxy.sockets.forEach((socket) => socket.destroy())
          proxy.server.close(() => resolve())
        }),
    ),
)

/**
 * A plain http site on 127.0.0.1 that counts the TCP connections made to it, so a direct https attempt (whose handshake
 * it cannot answer) still shows that it arrived, and records each request with the Host it was for.
 */
export const fakeSite = Effect.acquireRelease(
  Effect.promise(async () => {
    const requests: Array<{ readonly host: string | undefined; readonly path: string | undefined }> = []
    const sockets = new Set<net.Socket>()
    const state = { connections: 0 }
    const server = http.createServer((request, response) => {
      requests.push({ host: request.headers.host, path: request.url })
      response.writeHead(200, { "content-type": "text/plain" }).end("site")
    })
    server.on("connection", (socket) => {
      state.connections++
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as net.AddressInfo).port
    return { port, requests, state, server, sockets }
  }),
  (site) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          site.sockets.forEach((socket) => socket.destroy())
          site.server.close(() => resolve())
        }),
    ),
)

// Every variable a proxy decision could read, in both spellings. On Windows the two spellings are one variable.
const PROXY_VARIABLES = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "WSS_PROXY",
  "WS_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "all_proxy",
  "wss_proxy",
  "ws_proxy",
]

/** Runs `effect` with only `values` among the proxy variables, and puts the process's own back afterwards. */
export const proxyVariables = <A, E, R>(values: Record<string, string>, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = PROXY_VARIABLES.map((name) => [name, process.env[name]] as const)
      PROXY_VARIABLES.forEach((name) => delete process.env[name])
      Object.assign(process.env, values)
      return saved
    }),
    () => effect,
    (saved) =>
      Effect.sync(() => {
        PROXY_VARIABLES.forEach((name) => delete process.env[name])
        saved.forEach(([name, value]) => {
          if (value !== undefined) process.env[name] = value
        })
      }),
  )
