import { describe, expect, test } from "bun:test"
import { WebSocketTransport } from "@orbit/ai/route"
import { WebSocketConstructor } from "@orbit/core/effect/websocket-constructor"
import { WebPin } from "@orbit/core/tool/web-pin"
import { Effect } from "effect"
import { Headers } from "effect/unstable/http"
import { Socket } from "effect/unstable/socket"

// What sweep-m6-a-web adds to WebPin (spec section 2), read through its planned shape so that this file typechecks
// before it exists. Once it does, `planned` is `WebPin` itself.
const planned = WebPin as typeof WebPin & {
  readonly bypasses: (url: URL, list: string | undefined) => boolean
}

const makeServer = (fetch: (request: Request, server: Bun.Server<undefined>) => Response | undefined) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch,
        websocket: { message() {} },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )

describe("WebSocket network policy", () => {
  // D3 (sweep-m6-a-web): one proxy for every scheme, the first set of https_proxy, HTTPS_PROXY, http_proxy and
  // HTTP_PROXY, as web requests take it. WSS_PROXY, WS_PROXY and ALL_PROXY are not read. The environment is passed in,
  // because on Windows the two spellings of a variable are one.
  test("takes the web request proxy variables, lowercase first, for ws: and wss:", () => {
    const proxy = (value: string) => `http://${value}.test:3128`
    const all = { https_proxy: proxy("a"), HTTPS_PROXY: proxy("b"), http_proxy: proxy("c"), HTTP_PROXY: proxy("d") }
    for (const url of ["wss://provider.test/responses", "ws://provider.test/responses"]) {
      expect(WebSocketConstructor.proxy(url, all)).toBe(proxy("a"))
      expect(WebSocketConstructor.proxy(url, { HTTPS_PROXY: proxy("b"), http_proxy: proxy("c") })).toBe(proxy("b"))
      expect(WebSocketConstructor.proxy(url, { http_proxy: proxy("c"), HTTP_PROXY: proxy("d") })).toBe(proxy("c"))
      expect(WebSocketConstructor.proxy(url, { HTTP_PROXY: proxy("d") })).toBe(proxy("d"))
    }
  })

  test.each([
    ["WSS_PROXY", "wss://provider.test/responses"],
    ["WS_PROXY", "ws://provider.test/responses"],
    ["ALL_PROXY", "wss://provider.test/responses"],
    ["ALL_PROXY", "ws://provider.test/responses"],
    ["all_proxy", "ws://provider.test/responses"],
  ])("sets no proxy from %s alone (%s)", (name, url) => {
    expect(WebSocketConstructor.proxy(url, { [name]: "http://other-proxy.test" })).toBeUndefined()
  })

  // The bypass list is the web requests' own parser (`WebPin.bypasses`), so a host is proxied or not alike for both.
  test.each([
    ["wss://provider.test/responses", { NO_PROXY: "provider.test" }, true],
    ["wss://api.provider.test/responses", { NO_PROXY: "provider.test" }, false],
    ["wss://provider.test/responses", { NO_PROXY: ".provider.test" }, true],
    ["wss://api.provider.test/responses", { NO_PROXY: ".provider.test" }, true],
    ["wss://notprovider.test/responses", { NO_PROXY: ".provider.test" }, false],
    ["wss://provider.test:8443/responses", { NO_PROXY: "provider.test:8443" }, true],
    ["wss://provider.test:8443/responses", { NO_PROXY: "provider.test:443" }, false],
    ["ws://provider.test/responses", { NO_PROXY: "provider.test:80" }, true],
    ["wss://provider.test/responses", { NO_PROXY: "*" }, true],
    ["wss://provider.test/responses", { NO_PROXY: "other.test, provider.test" }, true],
    ["wss://provider.test/responses", { no_proxy: "provider.test", NO_PROXY: "other.test" }, true],
    ["wss://other.test/responses", { no_proxy: "provider.test", NO_PROXY: "other.test" }, false],
  ] as ReadonlyArray<readonly [string, { readonly NO_PROXY?: string; readonly no_proxy?: string }, boolean]>)(
    "bypasses %s with %p: %p, as WebPin.bypasses does",
    (url, list, bypassed) => {
      const proxy = WebSocketConstructor.proxy(url, { HTTPS_PROXY: "http://proxy.test", ...list })
      expect(proxy === undefined).toBe(bypassed)
      expect(planned.bypasses(new URL(url), list.no_proxy || list.NO_PROXY)).toBe(bypassed)
    },
  )

  test("respects no-proxy hosts, domains, ports, and wildcards", () => {
    const environment = { HTTPS_PROXY: "http://proxy.test" }
    expect(
      WebSocketConstructor.proxy("wss://provider.test/responses", { ...environment, NO_PROXY: "provider.test" }),
    ).toBeUndefined()
    expect(
      WebSocketConstructor.proxy("wss://api.provider.test/responses", { ...environment, NO_PROXY: ".provider.test" }),
    ).toBeUndefined()
    expect(
      WebSocketConstructor.proxy("wss://provider.test:8443/responses", {
        ...environment,
        NO_PROXY: "provider.test:443",
      }),
    ).toBe("http://proxy.test")
    expect(
      WebSocketConstructor.proxy("wss://provider.test/responses", { ...environment, NO_PROXY: "*" }),
    ).toBeUndefined()
  })

  test("rejects redirects without forwarding authorization", async () => {
    let destinationRequests = 0
    await Effect.runPromise(
      Effect.gen(function* () {
        const destination = yield* makeServer((request, server) => {
          destinationRequests++
          if (server.upgrade(request)) return undefined
          return new Response("upgrade failed", { status: 426 })
        })
        const redirect = yield* makeServer(
          () =>
            new Response(null, {
              status: 302,
              headers: { location: destination.url.toString().replace(/^http/, "ws") },
            }),
        )
        const constructor = yield* Socket.WebSocketConstructor

        yield* WebSocketTransport.open({
          url: redirect.url.toString().replace(/^http/, "ws"),
          headers: Headers.fromInput({ authorization: "Bearer secret" }),
        }).pipe(Effect.provideService(Socket.WebSocketConstructor, constructor), Effect.flip)

        expect(destinationRequests).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(WebSocketConstructor.layer)),
    )
  })
})
