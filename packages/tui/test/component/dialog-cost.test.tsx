import { expect, test } from "bun:test"
import type { ModelInfo } from "@orbit/client"
import type { SessionCost } from "@orbit/schema/session-cost"
import { DialogCost, failure } from "../../src/component/dialog-cost"
import { json } from "../fixture/tui-client"
import { model, renderLocal, session as sessionFixture } from "../fixture/local"

// clients-ux-23 part 2: `/cost` draws the server's summary of the whole session and its subagents, not the page of
// messages the client has loaded (FU-M2-026). The real dialog, the real client and a fetch handler that answers the
// route; what is asserted is the drawn frame. The catalog step stays in the client: it decides which rows are unpriced.

type Info = SessionCost.Info
type Row = Info["rows"][number]

const ID = "ses_cost"
const route = `/api/session/${ID}/cost`

// The branded money type is the schema's; a fixture states plain numbers.
const row = (modelID: string, overrides: Record<string, unknown> = {}) =>
  ({
    providerID: "provider",
    modelID,
    responses: 1,
    tokens: { input: 1_000, output: 500, reasoning: 0, cache: { read: 200, write: 100 } },
    cost: 0,
    unrecorded: 0,
    zero: 0,
    ...overrides,
  }) as unknown as Row
const info = (overrides: Record<string, unknown> = {}) =>
  ({ cost: 0, own: 0, subagents: 0, rows: [], ...overrides }) as unknown as Info

const priced = (id: string): ModelInfo => ({
  ...model(id),
  cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }] as unknown as ModelInfo["cost"],
})

/** Opens `/cost` with the route answered by `answer`, and returns what was asked and the frame once `done` holds. */
async function open(input: {
  readonly answer: (url: URL) => Response | Promise<Response>
  readonly models?: ModelInfo[]
  readonly timeout?: number
  readonly loaded?: boolean
  readonly done?: (frame: string) => boolean
  readonly log?: (message: string, tags: Record<string, unknown>) => void
}) {
  const asked: string[] = []
  const setup = await renderLocal({
    log: (_level, message, tags) => input.log?.(message, { ...tags }),
    width: 100,
    height: 40,
    models: input.models,
    sessions: [sessionFixture(ID)],
    fetch: async (url) => {
      if (url.pathname.endsWith("/cost")) {
        asked.push(url.pathname)
        return input.answer(url)
      }
      if (url.pathname === `/api/session/${ID}/message`) {
        // The one page the client holds: a single response, with more older ones behind it.
        return json({
          data: [
            {
              id: "msg_loaded",
              type: "assistant",
              model: { providerID: "provider", id: "loaded-only" },
              tokens: { input: 7, output: 7, reasoning: 0, cache: { read: 0, write: 0 } },
              cost: 99,
              time: { created: 0, streamed: 1_000 },
            },
          ],
          cursor: { next: "older" },
        })
      }
    },
  })
  // The session route has loaded the session before the command is offered.
  if (input.loaded !== false) await setup.data.session.sync(ID)
  setup.dialog.replace(() => <DialogCost sessionID={ID} timeout={input.timeout} />)
  const done = input.done ?? ((frame: string) => frame.includes("Spent"))
  for (let attempt = 0; attempt < 200 && !done(setup.captureCharFrame()); attempt++) {
    await Bun.sleep(25)
    await setup.renderOnce()
  }
  await Bun.sleep(50)
  await setup.renderOnce()
  return { setup, asked, frame: setup.captureCharFrame() }
}

const flat = (frame: string) => frame.replace(/\s+/g, " ")

// PT1, FU-M2-026: the rows are the server's, whatever the client has loaded.
test("the dialog shows the whole session's rows, not the loaded page", async () => {
  const answer = info({
    cost: 4.5,
    own: 4.5,
    rows: [
      row("long-run", {
        responses: 300,
        cost: 4.5,
        tokens: { input: 123_456, output: 65_432, reasoning: 0, cache: { read: 2_000_000, write: 0 } },
      }),
    ],
  })
  const { setup, asked, frame } = await open({ answer: () => json({ data: answer }), models: [priced("long-run")] })
  await using _ = setup
  expect(asked).toEqual([route])
  expect(flat(frame)).toContain("long-run")
  expect(flat(frame)).toContain("in 123.5K")
  expect(flat(frame)).toContain("out 65.4K")
  expect(flat(frame)).toContain("from cache 2.0M")
  expect(flat(frame)).toContain("$4.50")
  // Nothing of the loaded page, and no claim that the breakdown covers only part of the session.
  expect(frame).not.toContain("loaded-only")
  expect(frame).not.toContain("$99")
  expect(flat(frame)).not.toContain("newest loaded")
  // No subagent spend, no Subagents line.
  expect(frame).not.toContain("Subagents")
})

// clients-ux-26 p3, coordinator decision of 12 Dec (tokens counted and breakdown): beside the per-model breakdown,
// which keeps the tokens read from the cache, the dialog draws the session's counted tokens, labelled as what
// --max-tokens counts. Two models: 300 + 200 + 50 + 40 and 100 + 50 + 0 + 10 counted tokens, with 5,000 and 2,000 read
// from the cache. Mutations: drop the row (no label), count cache reads in it (7.8K), count one model only (590 or 160).
test("the dialog shows the counted tokens beside the breakdown, labelled as what the token limit counts", async () => {
  const answer = info({
    cost: 0.2,
    own: 0.2,
    rows: [
      row("first", { cost: 0.1, tokens: { input: 300, output: 200, reasoning: 50, cache: { read: 5_000, write: 40 } } }),
      row("second", { cost: 0.1, tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 2_000, write: 10 } } }),
    ],
  })
  const { setup, frame } = await open({
    answer: () => json({ data: answer }),
    models: [priced("first"), priced("second")],
  })
  await using _ = setup
  const line = frame.split("\n").find((text) => text.includes("Counted tokens"))
  expect(line?.replace(/\s+/g, " ").trim()).toBe("Counted tokens 750 (what --max-tokens counts)")
  // The breakdown still shows the cache reads the counted figure leaves out.
  expect(flat(frame)).toContain("from cache 5.0K")
  expect(flat(frame)).toContain("from cache 2.0K")
})

// PT2: the reference prints cents above $0.50 and four decimals below; a price that is not known reads unknown, never
// $0 (FU-M2-027); the subagent split stays; names from the catalog and the records are escaped (class 9).
test("money follows the reference's decimals, unknown prices read unknown, and names are escaped", async () => {
  const money: ReadonlyArray<readonly [number, string]> = [
    [0.4321, "$0.4321"],
    [0.5, "$0.5000"],
    [0.75, "$0.75"],
    [12.3456, "$12.35"],
  ]
  for (const [cost, shown] of money) {
    const { setup, frame } = await open({
      answer: () => json({ data: info({ cost, own: cost, rows: [row("big", { cost })] }) }),
      models: [priced("big")],
    })
    await using _ = setup
    expect(flat(frame)).toMatch(new RegExp(`Spent ${shown.replace("$", "\\$")}(?!\\d)`))
  }

  // Failed response with no recorded cost (FU-M2-027, claim 1): the spend is unknown, not $0.
  const unknown = await open({
    answer: () => json({ data: info({ rows: [row("local", { unrecorded: 1 })] }) }),
    models: [model("local")],
  })
  await using _unknown = unknown.setup
  expect(flat(unknown.frame)).toMatch(/Spent unknown/)
  expect(unknown.frame).not.toContain("$0")

  // A model the catalog lists without a price: the server's recorded $0 is not a free model.
  const free = await open({
    answer: () => json({ data: info({ rows: [row("local", { zero: 1 })] }) }),
    models: [model("local")],
  })
  await using _free = free.setup
  expect(flat(free.frame)).toMatch(/Spent unknown/)
  // A model the catalog does not list at all keeps the recorded $0.
  const unlisted = await open({ answer: () => json({ data: info({ rows: [row("elsewhere", { zero: 1 })] }) }), models: [] })
  await using _unlisted = unlisted.setup
  expect(flat(unlisted.frame)).toMatch(/Spent \$0\.0000/)

  // Some priced, some not: the figure is shown and flagged as incomplete.
  const mixed = await open({
    answer: () =>
      json({
        data: info({ cost: 0.5, own: 0.5, rows: [row("big", { cost: 0.5 }), row("other", { unrecorded: 1 })] }),
      }),
    models: [priced("big")],
  })
  await using _mixed = mixed.setup
  expect(flat(mixed.frame)).toContain("+ unpriced")

  // Subagent spend is split out (FU-M2-027, claim 2).
  const family = await open({
    answer: () => json({ data: info({ cost: 1.3, own: 0.5, subagents: 0.8, rows: [row("big", { cost: 1.3 })] }) }),
    models: [priced("big")],
  })
  await using _family = family.setup
  expect(flat(family.frame)).toMatch(/Spent \$1\.30/)
  expect(flat(family.frame)).toMatch(/Subagents \$0\.80/)

  // Spend no row explains shows as Other.
  const other = await open({
    answer: () => json({ data: info({ cost: 1, own: 1, other: 0.4, rows: [row("big", { cost: 0.6 })] }) }),
    models: [priced("big")],
  })
  await using _other = other.setup
  expect(flat(other.frame)).toMatch(/Other \$0\.4000/)

  // No row at all: the usage line and Other still show.
  const bare = await open({ answer: () => json({ data: info({ cost: 0.3, own: 0.3, other: 0.3, rows: [] }) }) })
  await using _bare = bare.setup
  expect(flat(bare.frame)).toContain("Tokens: in 0 · out 0")
  expect(flat(bare.frame)).toMatch(/Other \$0\.3000 \u00b7 undone responses, older usage/)

  // Hostile names: a model ID in a record, and a name in the catalog.
  const hostile = "evil\u001b]0;pwned\u0007\u009b2K‮name"
  const named = await open({
    answer: () => json({ data: info({ rows: [row(hostile, { cost: 0.1 }), row("listed", { cost: 0.1 })] }) }),
    models: [{ ...priced("listed"), name: hostile }],
  })
  await using _named = named.setup
  expect(named.frame).toContain("evil")
  expect(named.frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
})

// PT3: the code changes line shows only when the server counted them; a session from before the counter has none.
test("code changes show only when counted", async () => {
  const counted = await open({ answer: () => json({ data: info({ lines: { added: 12, removed: 1 } }) }) })
  await using _counted = counted.setup
  expect(counted.frame).toMatch(/Lines changed +\+12 \/ -1 lines *$/m)

  const zero = await open({ answer: () => json({ data: info({ lines: { added: 0, removed: 0 } }) }) })
  await using _zero = zero.setup
  expect(flat(zero.frame)).toMatch(/Lines changed \+0 \/ -0 lines/)

  const older = await open({ answer: () => json({ data: info() }) })
  await using _older = older.setup
  expect(older.frame).not.toContain("Lines changed")
})

// Each label keeps its own figure, and the per-model heading stands over the rows and over the line of zeros alike.
test("the timing rows and the per-model heading are drawn with and without rows", async () => {
  const none = "in 0 · out 0 · from cache 0 · to cache 0"
  const used = "in 1.0K · out 500 · from cache 200 · to cache 100"
  for (const [rows, expected] of [
    [[], `Per model Tokens: ${none}`],
    [[row("big", { cost: 0.5 })], `Per model big · provider $0.5000 ${used}`],
  ] as const) {
    const { setup, frame } = await open({
      answer: () => json({ data: info({ cost: 0.5, own: 0.5, api: 4_000, wall: 65_000, rows }) }),
      models: [priced("big")],
    })
    await using _ = setup
    expect(flat(frame)).toContain("Model time 4.0s Elapsed 1m 5s")
    expect(flat(frame)).toContain(expected)
    // The line of figures ends its row.
    expect(frame.split("\n").map((line) => line.trim())).toContain(rows.length ? used : `Tokens: ${none}`)
  }
})

// PT4, classes 7 and 13: each failure is one line, and none crashes the dialog.
// Two providers of one model keep two rows, so the provider is drawn beside the name; a session with no response yet
// draws a line of zeros, as the reference does.
test("each row names its provider, and an empty session draws a line of zeros", async () => {
  const two = await open({
    answer: () =>
      json({
        data: info({
          cost: 1,
          own: 1,
          rows: [
            row("shared", { providerID: "first", cost: 0.6 }),
            row("shared", { providerID: "second\u001b[31m", cost: 0.4 }),
          ],
        }),
      }),
    models: [priced("shared")],
  })
  await using _two = two.setup
  expect(flat(two.frame)).toContain("· first")
  expect(flat(two.frame)).toContain("· second")
  expect(two.frame).not.toContain("\u001b")

  const empty = await open({ answer: () => json({ data: info() }) })
  await using _empty = empty.setup
  expect(flat(empty.frame)).toContain("Tokens: in 0 · out 0 · from cache 0 · to cache 0")
  expect(empty.frame).not.toContain("No model response")
})

test("an old server and an unknown session each draw one line", async () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly answer: () => Response | Promise<Response>
    readonly timeout?: number
    readonly line: string
  }> = [
    { name: "old server", answer: () => new Response(null, { status: 404 }), line: "older than this client" },
    {
      name: "unknown session",
      answer: () => json({ _tag: "SessionNotFoundError", sessionID: ID, message: `Session not found: ${ID}` }, { status: 404 }),
      line: "Session not found",
    },
    { name: "bad body", answer: () => json({ data: { cost: "lots" } }), line: "could not be read" },
    { name: "no answer", answer: () => new Promise<Response>(() => {}), timeout: 50, line: "did not answer in time" },
    {
      name: "a timeout wrapped as an error's cause",
      answer: () =>
        Promise.reject(Object.assign(new Error("slow"), { name: "TimeoutError" })),
      line: "did not answer in time",
    },
    {
      name: "an error that only says UnsupportedContentType",
      answer: () => new Response("nope", { status: 200, headers: { "content-type": "text/plain" } }),
      line: "Could not read session cost",
    },
  ]
  for (const item of cases) {
    const { setup, frame } = await open({
      answer: item.answer,
      timeout: item.timeout,
      done: (text) => flat(text).includes(item.line),
    })
    await using _ = setup
    expect(flat(frame), item.name).toContain(item.line)
    expect(frame, item.name).not.toContain("Spent")
    // A failure replaces the waiting line.
    expect(frame, item.name).not.toContain("Reading the cost")
  }
})

// The client may wrap what a timeout raises, and only its own unsupported-content-type error means an old server; the
// real client cannot be made to raise either shape, so the failure reader is asked directly.
test("a wrapped timeout reads as no answer, and only the client's own error reads as an old server", () => {
  const timeout = Object.assign(new Error("slow"), { name: "TimeoutError" })
  expect(failure(new Error("transport", { cause: timeout }))).toBe("The server did not answer in time.")
  expect(failure(new Error("transport", { cause: new Error("other") }))).not.toContain("did not answer")
  const old = Object.assign(new Error("UnsupportedContentType"), { name: "ClientError" })
  expect(failure(old)).toContain("older than this client")
  expect(failure(new Error("UnsupportedContentType"))).not.toContain("older than this client")
})

// A reasoning count is drawn only for a model that used reasoning.
test("reasoning tokens are named only when a model used them", async () => {
  const used = await open({
    answer: () =>
      json({
        data: info({
          cost: 1,
          own: 1,
          rows: [row("thinker", { cost: 0.5, tokens: { input: 1, output: 1, reasoning: 2_000, cache: { read: 0, write: 0 } } }), row("plain", { cost: 0.5 })],
        }),
      }),
    models: [priced("thinker"), priced("plain")],
  })
  await using _used = used.setup
  expect(flat(used.frame)).toContain("reasoning 2.0K")
  expect(flat(used.frame).match(/reasoning/g)).toHaveLength(1)
})

// Class 7: an entry of the rows the client cannot read costs only itself.
test("a row that does not decode costs only itself", async () => {
  const logged: Array<{ message: string; tags: Record<string, unknown> }> = []
  const { setup, frame } = await open({
    log: (message, tags) => logged.push({ message, tags }),
    answer: () =>
      json({ data: { ...info({ cost: 0.6, own: 0.6 }), rows: [row("good", { cost: 0.6 }), { providerID: 1 }, null] } }),
    models: [priced("good")],
  })
  await using _ = setup
  expect(flat(frame)).toContain("good")
  expect(flat(frame)).toMatch(/Spent \$0\.60/)
  // The two rows left out are named once in the log.
  expect(logged.filter((line) => line.message.startsWith("Left out cost rows"))).toEqual([
    expect.objectContaining({ tags: expect.objectContaining({ dropped: ["rows[1]", "rows[2]"] }) }),
  ])
})

// Class 9: a refusal's text comes from the server, and a transport error's from the network; neither may carry a control
// sequence to the screen. A typed refusal shows the server's message alone; any other failure is named as unreadable.
test("a failure's text is escaped before it is drawn", async () => {
  const typed = await open({
    answer: () =>
      json({ _tag: "SessionNotFoundError", sessionID: ID, message: "Session not found\u001b]0;pwned\u0007\u009b2K" }, { status: 404 }),
    done: (text) => flat(text).includes("Session not found"),
  })
  await using _typed = typed.setup
  expect(flat(typed.frame)).toContain("Session not found")
  expect(flat(typed.frame)).not.toContain("Could not read session cost")
  expect(typed.frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)

  const other = await open({
    answer: () => Promise.reject(new Error("socket\u001b]0;pwned\u0007 closed\u009b2K")),
    done: (text) => flat(text).includes("Could not read session cost"),
  })
  await using _other = other.setup
  expect(flat(other.frame)).toMatch(/Could not read session cost: .*socket.*closed/)
  expect(other.frame.replaceAll("\n", "")).not.toMatch(/\p{C}/u)
})

// Mutation: price with the catalog of a session that is not loaded. Without the session there is no catalog, and the
// dialog still draws what the server said.
test("a session that is not loaded draws the cost without a catalog", async () => {
  const { setup, frame } = await open({
    answer: () => json({ data: info({ cost: 1.5, own: 1.5, rows: [row("m", { cost: 1.5 })] }) }),
    models: [priced("m")],
    loaded: false,
  })
  await using _ = setup
  expect(flat(frame)).toContain("Spent")
  expect(flat(frame)).toContain("$1.50")
})

// clients-ux-26 part 3 (D2, FU-M2-110): a model with no price in the catalog is priced at the default model's rate, or at
// the fixed tier, so its recorded cost is above $0 and is an estimate. The dialog says so; a priced model's figure
// carries no such note (the control). Mutation: drop the note.
test("cost is marked estimated for an unpriced model", async () => {
  const unpriced = await open({
    answer: () => json({ data: info({ cost: 0.0005, own: 0.0005, rows: [row("local", { cost: 0.0005 })] }) }),
    models: [model("local")],
  })
  await using _unpriced = unpriced.setup
  // The total and the model's own row both say so. Mutations: leave the note off the total, or off the row.
  expect(unpriced.frame.split("\n").find((line) => line.includes("Spent"))).toMatch(/\$0\.0005 \(estimated\)/)
  expect(unpriced.frame.split("\n").find((line) => line.includes("local ·"))).toMatch(/\$0\.0005 \(estimated\)/)

  // A priced model next to it: the total is still partly an estimate, and the priced model's row is not marked.
  const mixed = await open({
    answer: () =>
      json({
        data: info({ cost: 0.5005, own: 0.5005, rows: [row("big", { cost: 0.5 }), row("local", { cost: 0.0005 })] }),
      }),
    models: [priced("big"), model("local")],
  })
  await using _mixed = mixed.setup
  expect(flat(mixed.frame)).toMatch(/estimated/i)
  expect(mixed.frame.split("\n").find((line) => line.includes("big"))).not.toMatch(/estimated/i)

  // Control: every model priced, no note.
  const pricedOnly = await open({
    answer: () => json({ data: info({ cost: 0.5, own: 0.5, rows: [row("big", { cost: 0.5 })] }) }),
    models: [priced("big")],
  })
  await using _priced = pricedOnly.setup
  expect(flat(pricedOnly.frame)).toMatch(/Spent \$0\.5000/)
  expect(flat(pricedOnly.frame)).not.toMatch(/estimated/i)
})

// Class 7 (an unknown price is not a known one): a counted model the catalog does not list (removed from config, or
// listed only in another project's) was priced at the default model's rate or a fixed one, so its cost is an estimate
// too; and with no catalog read (a session that is not loaded) the dialog cannot tell, so it says the cost may be one,
// as `orb stats` does. Controls: the priced model beside it carries no note, and a model that spent nothing has none.
// Mutations: count only a model listed without a price; read no catalog as no estimate.
test("cost is marked estimated for a model the catalog does not list, and may be without a catalog", async () => {
  const unlisted = await open({
    answer: () =>
      json({
        data: info({
          cost: 0.5005,
          own: 0.5005,
          rows: [row("big", { cost: 0.5 }), row("gone", { cost: 0.0005 }), row("idle", { zero: 1 })],
        }),
      }),
    models: [priced("big")],
  })
  await using _unlisted = unlisted.setup
  const line = (frame: string, text: string) => frame.split("\n").find((drawn) => drawn.includes(text))
  expect(line(unlisted.frame, "Spent")).toMatch(/\$0\.50 \(estimated\)/)
  expect(line(unlisted.frame, "gone ·")).toMatch(/\$0\.0005 \(estimated\)/)
  expect(line(unlisted.frame, "big")).not.toMatch(/estimated/i)
  expect(line(unlisted.frame, "idle ·")).not.toMatch(/estimated/i)

  const uncatalogued = await open({
    answer: () => json({ data: info({ cost: 1.5, own: 1.5, rows: [row("m", { cost: 1.5 })] }) }),
    models: [priced("m")],
    loaded: false,
  })
  await using _uncatalogued = uncatalogued.setup
  expect(line(uncatalogued.frame, "Spent")).toMatch(/\$1\.50 \(may be estimated\)/)
  expect(line(uncatalogued.frame, "m ·")).toMatch(/\$1\.50 \(may be estimated\)/)
})
