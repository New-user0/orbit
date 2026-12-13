import { afterAll, beforeAll, describe, expect, setDefaultTimeout } from "bun:test"
import { Effect, Layer } from "effect"
import { Tool } from "@orbit/core/tool"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"
import { testEffect } from "../lib/effect"
import type { Call } from "../lib/path-rules"
import { rule, runner, type Runner } from "../lib/permission-runner"
import { decidedEach, script } from "../lib/native-rules"

// permissions-17 test 9 (§2.3 web family, §2.5, §4.0 N10 to N12, §4.1, class 6): a native `WebFetch(domain:…)` rule
// decides every spelling of its host, at both doors that fetch (the WebFetch tool and Code Mode `fetch`), for a read and
// a write, and across one redirect hop; a legacy host pattern without a method never allows a write (FU-M1-007); and a
// legacy URL deny or ask also meets the other spellings of its path (FU-M3-347). Every row drives the runner: the rules
// come from the person's document, the scripted model makes the calls, and the real `SessionRunner`, tools, Code Mode
// and `Permission` decide them. No name is resolved for real: every host answers with the loopback address, where one
// local server answers, and loopback is allowed, so nothing leaves the machine.

const it = testEffect(Layer.empty)

// Each row starts a server over a new git repository and makes a few dozen calls, each in a step of its own. The slowest
// row took 24.4 s in the Windows JUnit of run 48868062795, so the package's stall limit holds it and the stall.
setDefaultTimeout(CORE_STALL_LIMIT)

let server: ReturnType<typeof Bun.serve>
let port = 0
beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const url = new URL(request.url)
      // The redirect hop: from a host the rules allow to the host under test.
      if (url.pathname === "/hop") return Response.redirect(`http://example.com:${port}/landed`, 302)
      return new Response(`WEB-SERVED ${request.method} ${url.pathname}`, { headers: { "content-type": "text/plain" } })
    },
  })
  port = server.port ?? 0
})
afterAll(() => server.stop(true))

/**
 * A server whose person's document holds `permissions` (and `more.user` beside them, and `more.project` as the
 * project's document), whose web requests all reach the local server.
 */
const start = (
  permissions: unknown,
  more: { readonly user?: Record<string, unknown>; readonly project?: Record<string, unknown> } = {},
) =>
  Effect.gen(function* () {
    const s = yield* runner({
      user: {
        shell: "bash",
        experimental: { allow_local_fetch: true },
        ...more.user,
        ...(permissions === undefined ? {} : { permissions }),
      },
      ...(more.project === undefined ? {} : { project: more.project }),
    })
    yield* s.inLocation(
      Tool.Service.use((tools) =>
        tools.transform((editor) => editor.web({ allowLocal: true, lookup: async () => ["127.0.0.1"] })),
      ),
    )
    return s
  })

const url = (host: string, path = "/x") => `http://${host}:${port}${path}`

const webfetch = (id: string, target: string): Call => ({
  id,
  name: "WebFetch",
  input: { url: target, prompt: "What does it say?" },
})
const read = (id: string, target: string) =>
  script(id, `return await (await fetch(${JSON.stringify(target)})).text()`, "WEB-SERVED")
const write = (id: string, target: string) =>
  script(
    id,
    `return await (await fetch(${JSON.stringify(target)}, { method: "POST", body: "x" })).text()`,
    "WEB-SERVED",
  )

/**
 * What the rules decided about a call: `refused`, `asked`, or `passed` when nothing kept it from going out (it ran, or
 * a fetch that went out could not connect: an address spelling the local server does not listen on).
 */
const verdict = (outcome: string) =>
  outcome === "refused" || outcome === "asked" || outcome === "hidden" ? outcome : "passed"
const verdicts = (found: Record<string, string>) =>
  Object.fromEntries(Object.entries(found).map(([key, outcome]) => [key, verdict(outcome)]))

/** The three calls of one host: a WebFetch read, a Code Mode read and a Code Mode write. */
const doors = (key: string, target: string): ReadonlyArray<Call> => [
  webfetch(`${key} WebFetch GET`, target),
  read(`${key} fetch GET`, target),
  write(`${key} fetch POST`, target),
]

// §4.1: the spellings of a host a rule covers. `domain:example.com` covers the first three, `domain:*.example.com` the
// subdomains (the ASCII and the Unicode spelling of one), and `domain:127.0.0.1` the spellings of that address.
const covered = {
  "W1/W2 example.com": "example.com",
  "W3/W4 EXAMPLE.com": "EXAMPLE.com",
  "W5/W6 example.com.": "example.com.",
  "W7/W8 sub.example.com": "sub.example.com",
  "W9/W10 xn--bcher-kva.example.com": "xn--bcher-kva.example.com",
  "W9/W10 bücher.example.com": "bücher.example.com",
  "W11/W12 127.1": "127.1",
  "W11/W12 2130706433": "2130706433",
  "W11/W12 [::ffff:127.0.0.1]": "[::ffff:127.0.0.1]",
} as const
const domains = ["WebFetch(domain:example.com)", "WebFetch(domain:*.example.com)", "WebFetch(domain:127.0.0.1)"]

/**
 * Every covered host at every door, and the redirect hop from an allowed host to example.com. The hop goes through Code
 * Mode `fetch`, which asks about every hop it follows; the WebFetch tool follows a redirect only within one site and
 * reports one to another host without fetching it, and it reads a dotted host over https, which the local server does
 * not speak, so no hop of its can reach a host under test here.
 */
const matrix = (s: Runner) =>
  decidedEach(s, [
    ...Object.entries(covered).flatMap(([key, host]) => doors(key, url(host))),
    read("hop fetch GET", url("start.test", "/hop")),
  ]).pipe(Effect.map(verdicts))

const every = (outcome: (door: string) => string) =>
  Object.fromEntries([
    ...Object.keys(covered).flatMap((key) =>
      ["WebFetch GET", "fetch GET", "fetch POST"].map((door) => [`${key} ${door}`, outcome(door)]),
    ),
    ["hop fetch GET", outcome("fetch GET")],
  ])

describe("permissions-17 test 9: a domain rule decides every spelling of its host (§4.1, class 6)", () => {
  // The allow of `start.test` lets the redirect's first request out, so its hop to example.com is what the rule decides.
  it.live("deny: every spelling is refused, read and write, at both doors and after a redirect", () =>
    Effect.gen(function* () {
      const s = yield* start({ allow: ["WebFetch(domain:start.test)"], deny: domains })
      expect(yield* matrix(s)).toEqual(every(() => "refused"))
    }),
  )

  it.live("ask: every spelling asks, read and write, at both doors and after a redirect", () =>
    Effect.gen(function* () {
      const s = yield* start({ allow: ["WebFetch(domain:start.test)"], ask: domains })
      expect(yield* matrix(s)).toEqual(every(() => "asked"))
    }),
  )

  // Every agent's built-in rules allow everything, so a write that no rule of the person's speaks to would run. The
  // backdrop is an ask of every web request in the build agent's list (a legacy entry of the person's document), and the
  // allows are native entries of the project document for the same agent, which join that list after it, so the last
  // rule that matches decides each resource: the domain allow for the URL, and for `POST url`, which a domain rule never
  // matches, the ask. Mutation: let `domain:` match the `METHOD url` resource (each POST then passes).
  it.live("allow: every spelling is read at both doors and after a redirect, and a write is asked about", () =>
    Effect.gen(function* () {
      const s = yield* start(undefined, {
        user: { agents: { build: { permissions: [rule("WebFetch", "*", "ask")] } } },
        project: { agents: { build: { permissions: { allow: ["WebFetch(domain:start.test)", ...domains] } } } },
      })
      expect(yield* matrix(s)).toEqual(every((door) => (door === "fetch POST" ? "asked" : "passed")))
    }),
  )

  // An exact host names that host only, and `*.domain` its subdomains at any depth, never the domain itself.
  it.live(
    "domain:example.com does not cover sub.example.com, and domain:*.example.com does not cover example.com",
    () =>
      Effect.gen(function* () {
        const exact = yield* start({ deny: ["WebFetch(domain:example.com)"] })
        const sub = yield* decidedEach(exact, [webfetch("sub", url("sub.example.com"))])
        const wildcard = yield* start({ deny: ["WebFetch(domain:*.example.com)"] })
        const others = yield* decidedEach(wildcard, [
          webfetch("bare", url("example.com")),
          webfetch("deep", url("a.b.example.com")),
        ])
        const refused = (found: Record<string, string>) =>
          Object.fromEntries(Object.entries(found).map(([key, outcome]) => [key, outcome === "refused"]))
        expect({ ...refused(sub), ...refused(others) }).toEqual({ sub: false, bare: false, deep: true })
      }),
  )
})

describe("permissions-17 test 9: a host pattern without a method never allows a write (FU-M1-007, N11)", () => {
  // Legacy allows written for the host or the URL, with the local server's port, after an ask of every web request in
  // the same list (every agent's built-in rules allow everything, so without it a write no rule speaks to would run). A
  // read passes; the write is asked about. Control: a pattern that starts with the method allows the write. Mutation:
  // drop the method rule for legacy patterns (the first two rows then let the POST pass, as they do on the base; the
  // other two never matched the write).
  const calls = (s: Runner) =>
    decidedEach(s, [read("GET", url("example.com")), write("POST", url("example.com"))]).pipe(Effect.map(verdicts))
  const patterns = () => [
    `*example.com:${port}/*`,
    `*://example.com:${port}/*`,
    `http://example.com:${port}/*`,
    "example.com",
  ]

  it.live("none of *example.com/*, *://example.com/*, http://example.com/* and example.com allows the POST", () =>
    Effect.gen(function* () {
      const found = yield* Effect.forEach(patterns(), (pattern) =>
        start([rule("WebFetch", "*", "ask"), rule("WebFetch", pattern, "allow")]).pipe(
          Effect.flatMap(calls),
          Effect.map((result) => [pattern, result] as const),
        ),
      )
      expect(Object.fromEntries(found)).toEqual(
        Object.fromEntries(patterns().map((pattern) => [pattern, { GET: "passed", POST: "asked" }])),
      )
    }),
  )

  it.live("control: POST http://example.com/* allows the POST", () =>
    Effect.gen(function* () {
      const s = yield* start([
        rule("WebFetch", "*", "ask"),
        rule("WebFetch", `http://example.com:${port}/*`, "allow"),
        rule("WebFetch", `POST http://example.com:${port}/*`, "allow"),
      ])
      expect(yield* calls(s)).toEqual({ GET: "passed", POST: "passed" })
    }),
  )
})

describe("permissions-17 test 9: a legacy URL deny meets other spellings of its path (FU-M3-347, N12)", () => {
  // `/%61dmin`, `//admin`, `/admin;x` and `/ADMIN` all reach the same place on a server that decodes, collapses, cuts
  // parameters or ignores case, so a legacy deny or ask of `/admin/*` meets them too; a legacy allow never does (it
  // could only widen). Control: `/admin/x` itself. Mutation: stop giving legacy deny and ask the normalized spelling
  // (the four spellings then pass under the deny, and are not asked under the ask).
  const spellings = {
    control: "/admin/x",
    encoded: "/%61dmin/x",
    doubled: "//admin/x",
    parameter: "/admin;x/y",
    upper: "/ADMIN/x",
  } as const
  // Through Code Mode `fetch`, which asks about the URL with the scheme it is given (the WebFetch tool asks about the
  // https form of an http URL).
  const reads = (s: Runner) =>
    decidedEach(
      s,
      Object.entries(spellings).map(([key, path]) => read(key, url("example.com", path))),
    ).pipe(Effect.map(verdicts))
  const admin = () => `http://example.com:${port}/admin/*`
  const all = (outcome: string) => Object.fromEntries(Object.keys(spellings).map((key) => [key, outcome]))

  it.live("a legacy deny refuses every spelling", () =>
    Effect.gen(function* () {
      const s = yield* start([
        rule("WebFetch", `http://example.com:${port}/*`, "allow"),
        rule("WebFetch", admin(), "deny"),
      ])
      expect(yield* reads(s)).toEqual(all("refused"))
    }),
  )

  it.live("a legacy ask asks for every spelling", () =>
    Effect.gen(function* () {
      const s = yield* start([
        rule("WebFetch", `http://example.com:${port}/*`, "allow"),
        rule("WebFetch", admin(), "ask"),
      ])
      expect(yield* reads(s)).toEqual(all("asked"))
    }),
  )

  // Control row for the allow: the same spellings under an allow of `/admin/*` alone and an ask of everything else.
  it.live("a legacy allow of /admin/* never sees the other spellings", () =>
    Effect.gen(function* () {
      const s = yield* start([rule("WebFetch", "*", "ask"), rule("WebFetch", admin(), "allow")])
      expect(yield* reads(s)).toEqual({
        control: "passed",
        encoded: "asked",
        doubled: "asked",
        parameter: "asked",
        upper: "asked",
      })
    }),
  )
})
