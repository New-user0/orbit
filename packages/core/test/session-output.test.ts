import { describe, expect, test } from "bun:test"
import { LLMEvent } from "@orbit/ai"
import { TestLLM } from "@orbit/ai/testing"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit, Schema } from "effect"
import path from "path"
import { SessionOutput } from "@orbit/core/session/output"
import { SessionMessageTable } from "@orbit/core/session/sql"
import { SessionTurnEnd } from "@orbit/core/session/turn-end"
import { SessionTurn } from "@orbit/schema/session-turn"
import { scenario, sessionID } from "./lib/runner"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const compiled = (schema: unknown) => {
  const result = SessionOutput.compile(schema)
  if (!result.ok) throw new Error(result.message)
  return result.validator
}

const person = {
  type: "object",
  properties: { name: { type: "string" }, age: { type: "integer", minimum: 0 } },
  required: ["name", "age"],
  additionalProperties: false,
}

describe("SessionOutput.compile", () => {
  // Every keyword the validator enforces, each with an answer that follows it and one that does not.
  const enforced: ReadonlyArray<readonly [string, Record<string, unknown>, unknown, unknown, string]> = [
    ["required", { type: "object", required: ["a"] }, { a: 1 }, {}, "/a: is required but missing"],
    ["enum", { type: "object", properties: { a: { enum: ["x", 2] } } }, { a: 2 }, { a: "y" }, "/a: must be one of"],
    [
      "const",
      { type: "object", properties: { a: { const: { k: [1] } } } },
      { a: { k: [1] } },
      { a: { k: [2] } },
      "/a: must equal",
    ],
    [
      "pattern",
      { type: "object", properties: { a: { type: "string", pattern: "^a+$" } } },
      { a: "aa" },
      { a: "ab" },
      "/a: must match the pattern",
    ],
    [
      "items",
      { type: "object", properties: { a: { type: "array", items: { type: "integer" } } } },
      { a: [1, 2] },
      { a: [1, "x"] },
      "/a/1: must be an integer",
    ],
    [
      "prefixItems (2020-12)",
      {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { a: { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }], items: false } },
      },
      { a: ["x", 1] },
      { a: ["x", 1, 2] },
      "/a/2: no value is allowed here",
    ],
    [
      "items array (draft-07)",
      { type: "object", properties: { a: { items: [{ type: "string" }], additionalItems: false } } },
      { a: ["x"] },
      { a: ["x", 1] },
      "/a/1",
    ],
    [
      "oneOf",
      { type: "object", properties: { a: { oneOf: [{ type: "string" }, { type: "integer" }] } } },
      { a: 1 },
      { a: true },
      '/a: must follow exactly one of the 2 alternatives in "oneOf", but follows 0',
    ],
    [
      "anyOf",
      { type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "integer" }] } } },
      { a: "x" },
      { a: null },
      "/a: must follow at least one",
    ],
    [
      "allOf",
      { type: "object", properties: { a: { allOf: [{ type: "integer" }, { minimum: 3 }] } } },
      { a: 3 },
      { a: 2 },
      "/a: must be at least 3",
    ],
    [
      "not",
      { type: "object", properties: { a: { not: { type: "string" } } } },
      { a: 1 },
      { a: "x" },
      "/a: must not follow",
    ],
    [
      "additionalProperties",
      { type: "object", properties: { a: {} }, additionalProperties: false },
      { a: 1 },
      { a: 1, b: 2 },
      "/b: is not an allowed property",
    ],
    [
      "additionalProperties schema",
      { type: "object", additionalProperties: { type: "integer" } },
      { a: 1 },
      { a: "x" },
      "/a: must be an integer",
    ],
    [
      "patternProperties",
      { type: "object", patternProperties: { "^n_": { type: "integer" } } },
      { n_a: 1, other: "x" },
      { n_a: "x" },
      "/n_a: must be an integer",
    ],
    [
      "propertyNames",
      { type: "object", propertyNames: { pattern: "^[a-z]+$" } },
      { ab: 1 },
      { A: 1 },
      "/A: is not an allowed property name",
    ],
    [
      "$ref into $defs",
      { type: "object", properties: { a: { $ref: "#/$defs/n" } }, $defs: { n: { type: "integer" } } },
      { a: 1 },
      { a: "x" },
      "/a: must be an integer",
    ],
    [
      "$ref into definitions",
      { type: "object", properties: { a: { $ref: "#/definitions/n" } }, definitions: { n: { type: "integer" } } },
      { a: 1 },
      { a: "x" },
      "/a: must be an integer",
    ],
    [
      "minLength counts characters",
      { type: "object", properties: { a: { type: "string", minLength: 2 } } },
      { a: "\u{1F600}\u{1F600}" },
      { a: "\u{1F600}" },
      "/a: must be at least 2 characters long",
    ],
    [
      "multipleOf",
      { type: "object", properties: { a: { multipleOf: 0.1 } } },
      { a: 0.3 },
      { a: 0.35 },
      "/a: must be a multiple of 0.1",
    ],
    [
      "exclusiveMinimum",
      { type: "object", properties: { a: { exclusiveMinimum: 1 } } },
      { a: 2 },
      { a: 1 },
      "/a: must be greater than 1",
    ],
    [
      "uniqueItems",
      { type: "object", properties: { a: { uniqueItems: true } } },
      { a: [{ x: 1 }, { x: 2 }] },
      { a: [{ x: 1 }, { x: 1 }] },
      "/a: must not repeat an item",
    ],
    [
      "contains",
      { type: "object", properties: { a: { contains: { const: 1 }, minContains: 2 } } },
      { a: [1, 1] },
      { a: [1] },
      "/a: must have at least 2 items",
    ],
    [
      "minProperties",
      { type: "object", minProperties: 1 },
      { a: 1 },
      {},
      "the answer: must have at least 1 properties",
    ],
    [
      "dependentRequired",
      { type: "object", dependentRequired: { a: ["b"] } },
      { a: 1, b: 2 },
      { a: 1 },
      "/b: is required when",
    ],
    [
      "if / then / else",
      {
        type: "object",
        if: { properties: { a: { const: 1 } }, required: ["a"] },
        then: { required: ["b"] },
        else: { required: ["c"] },
      },
      { a: 1, b: 1 },
      { a: 2 },
      "/c: is required but missing",
    ],
    [
      "type list",
      { type: "object", properties: { a: { type: ["string", "null"] } } },
      { a: null },
      { a: 1 },
      "/a: must be a string or a null, not a number",
    ],
  ]

  test.each(enforced)("enforces %s", (_name, schema, ok, wrong, message) => {
    const validator = compiled(schema)

    expect(validator.validate(ok)).toEqual([])
    expect(SessionOutput.rejection(validator.validate(wrong))).toContain(message)
  })

  test("reports every failure, not the first", () => {
    const failures = compiled(person).validate({ age: -1, extra: true })

    expect(failures.map((failure) => failure.pointer).sort()).toEqual(["/age", "/extra", "/name"])
  })

  test("treats format as an annotation, as 2020-12 does by default", () => {
    const validator = compiled({ type: "object", properties: { a: { type: "string", format: "email" } } })

    expect(validator.validate({ a: "not an email" })).toEqual([])
  })

  test("accepts the annotations without enforcing them", () => {
    const validator = compiled({
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "https://example.com/person",
      $comment: "c",
      title: "Person",
      description: "d",
      type: "object",
      default: {},
      examples: [{}],
      deprecated: false,
      readOnly: false,
      writeOnly: false,
      properties: { a: { type: "string", contentMediaType: "text/plain", contentEncoding: "7bit" } },
    })

    expect(validator.validate({ a: 1 }).map((failure) => failure.pointer)).toEqual(["/a"])
  })

  test("names a property with control characters without carrying them into the message", () => {
    const validator = compiled({ type: "object", additionalProperties: false })

    const message = SessionOutput.rejection(validator.validate({ "a\u001b]0;pwned\u0007\nb": 1 }))

    expect(message).not.toMatch(/[\u001b\u0007]/)
    expect(message.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1)
  })

  test("caches a compiled schema by its content, whatever the order of its keys", () => {
    const first = compiled({ type: "object", required: ["a"], properties: { a: {} } })
    const second = compiled({ properties: { a: {} }, required: ["a"], type: "object" })

    expect(second).toBe(first)
  })

  test("never builds code from a schema", async () => {
    const source = await Bun.file(path.join(import.meta.dir, "../src/session/output.ts")).text()

    expect(source).not.toMatch(/new\s+Function|\beval\s*\(|\bFunction\s*\(|import\s*\(/)
  })

  // A reference that never reads the answer would loop forever in a naive validator; the answer is checked in a child
  // process under a deadline, because a synchronous loop would also stop this runner's own timeout.
  const inChild = async (script: string, deadline = CORE_STALL_LIMIT - 10_000) => {
    const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => child.kill(), deadline)
    const code = await child.exited
    clearTimeout(timer)
    return { code, out: await new Response(child.stdout).text() }
  }
  // Limits for the chain test below, each twice the worst value measured with Bun 1.4.5 for 60 runs of its child, two at a
  // time beside two busy loops: on Windows with the machine already busy (ratio 1.87, 10.5 s) and in Docker on Linux
  // with 4 CPUs (ratio 2.25, 4.6 s). The time is rounded up to 5 s, the ratio to a whole number.
  const CHAIN_DEADLINE = 25_000
  const CHAIN_RATIO = 5
  const outputModule = JSON.stringify(path.join(import.meta.dir, "../src/session/output.ts").replaceAll("\\", "/"))

  test(
    "follows a recursive reference down the answer",
    async () => {
      const schema = {
        type: "object",
        properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#" } } },
        required: ["name"],
      }
      const result = await inChild(`
        import { SessionOutput } from ${outputModule}
        const result = SessionOutput.compile(${JSON.stringify(schema)})
        if (!result.ok) throw new Error(result.message)
        console.log(JSON.stringify([
          result.validator.validate({ name: "a", children: [{ name: "b", children: [{ name: "c" }] }] }).length,
          result.validator.validate({ name: "a", children: [{ name: "b", children: [{}] }] }).map((f) => f.pointer),
        ]))
      `)

      expect(result.code).toBe(0)
      expect(JSON.parse(result.out)).toEqual([0, ["/children/0/children/0/name"]])
    },
    CORE_STALL_LIMIT,
  )

  // A hop from one schema to the one it refers to reads none of the answer, so it must not spend the depth that bounds
  // how far into the answer the check goes. The schemas are built in the child: the long ones would not fit a command
  // line. A cycle that the loop does not stop would hang the child, so the deadline ends it.
  test(
    "validates through long reference chains without spending depth",
    async () => {
      const result = await inChild(
        `
        import { SessionOutput } from ${outputModule}
        const chain = (length, link) => ({
          type: "object",
          $ref: "#/$defs/d0",
          $defs: Object.fromEntries(
            Array.from({ length }, (_, index) => [
              "d" + index,
              index === length - 1 ? { type: "object" } : link("#/$defs/d" + (index + 1)),
            ]),
          ),
        })
        const tree = {
          type: "object",
          properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#" } } },
          required: ["name"],
        }
        const nest = (levels) => (levels === 1 ? { name: "leaf" } : { name: "node", children: [nest(levels - 1)] })
        const rows = {
          pure: [chain(450, (ref) => ({ $ref: ref })), {}],
          annotated: [chain(450, (ref) => ({ $ref: ref, description: "hop" })), {}],
          keyword: [chain(450, (ref) => ({ $ref: ref, type: "object" })), {}],
          long: [chain(2100, (ref) => ({ $ref: ref, type: "object" })), {}],
          self: [{ type: "object", $ref: "#" }, {}],
          cycle: [{ type: "object", $ref: "#/$defs/a", $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } } }, {}],
          tree: [tree, nest(3)],
          deep: [tree, nest(401)],
        }
        console.log(JSON.stringify(Object.fromEntries(Object.entries(rows).map(([name, [schema, answer]]) => {
          const compiled = SessionOutput.compile(schema)
          return [name, compiled.ok ? compiled.validator.validate(answer).map((failure) => failure.reason) : "refused: " + compiled.message]
        }))))
      `,
        20_000,
      )

      expect(result.code).toBe(0)
      const itself = "is checked by a schema that refers to itself without reading any of the answer"
      expect(JSON.parse(result.out)).toEqual({
        pure: [],
        annotated: [],
        keyword: [],
        long: ["is checked through too many references"],
        self: [itself],
        cycle: [itself],
        tree: [],
        // Descending into the answer still counts: a recursive schema cannot follow an answer nested without bound.
        deep: ["is nested too deeply to check"],
      })
    },
    CORE_STALL_LIMIT,
  )

  // Nodes that hold only a reference and annotations are followed in a loop, so their number is bounded by the schema
  // and not by the reference cap; a cycle of them is found by the loop itself however long it is.
  test(
    "follows any number of plain references, and names a long cycle of them as one that refers to itself",
    async () => {
      const result = await inChild(
        `
        import { SessionOutput } from ${outputModule}
        const chain = (length, link, end) => ({
          type: "object",
          $ref: "#/$defs/d0",
          $defs: Object.fromEntries(
            Array.from({ length }, (_, index) => ["d" + index, index === length - 1 ? end : link("#/$defs/d" + (index + 1))]),
          ),
        })
        const rows = {
          annotated: chain(2100, (ref) => ({ $ref: ref, description: "hop" }), { type: "object" }),
          annotationsAtTheEnd: chain(3, (ref) => ({ $ref: ref }), { description: "anything" }),
          cycle: chain(2100, (ref) => ({ $ref: ref }), { $ref: "#/$defs/d0" }),
        }
        console.log(JSON.stringify(Object.fromEntries(Object.entries(rows).map(([name, schema]) => {
          const compiled = SessionOutput.compile(schema)
          return [name, compiled.ok ? compiled.validator.validate({}).map((failure) => failure.reason) : "refused: " + compiled.message]
        }))))
      `,
        20_000,
      )

      expect(result.code).toBe(0)
      expect(JSON.parse(result.out)).toEqual({
        annotated: [],
        annotationsAtTheEnd: [],
        cycle: ["is checked by a schema that refers to itself without reading any of the answer"],
      })
    },
    CORE_STALL_LIMIT,
  )

  // The answer is checked on the server's event loop, so a hop must cost the same however far along its chain it is, and
  // a chain must not be walked again for every item that goes through it. Both chains are as long as the caps allow.
  // A chain of 2,047 references that also check the type is timed against one of 64 over 32 times as many items, the
  // same number of hops, so the bound does not depend on the machine's speed: the ratio is about 1.2 when a hop costs
  // the same at any depth, and 7.8 to 15 when each hop scans the references on its path. The plain chain fills the size
  // cap; it takes milliseconds when each reference is followed once, and more than 50 s, past the deadline, when each
  // one walks its chain again for every item.
  test(
    "checks a long list through the longest reference chains in time that grows with the answer",
    async () => {
      // The child says when its import has loaded. Its start can wait out a stall of the runner's C: disk
      // (fixture/runner-stall.ts) and has the stall wait; the checks after it have CHAIN_DEADLINE, which a chain walked
      // again for every item, at more than 50 s, does not meet.
      const child = Bun.spawn(
        [
          "bun",
          "-e",
          `
        import { SessionOutput } from ${outputModule}
        console.log("ready")
        const chain = (length, link) => ({
          type: "object",
          properties: { list: { type: "array", items: { $ref: "#/$defs/d0" } } },
          $defs: Object.fromEntries(
            Array.from({ length }, (_, index) => [
              "d" + index,
              index === length - 1 ? { type: "number" } : link("#/$defs/d" + (index + 1)),
            ]),
          ),
        })
        const keyword = (ref) => ({ $ref: ref, type: "number" })
        const check = (schema, items) => {
          const compiled = SessionOutput.compile(schema)
          if (!compiled.ok) throw new Error(compiled.message)
          const answer = { list: Array.from({ length: items }, () => 0) }
          const start = performance.now()
          const failures = compiled.validator.validate(answer).length
          return { size: JSON.stringify(schema).length, failures, time: performance.now() - start }
        }
        // Alternated and the fastest of each kept, so a pause of the machine does not land on one side only.
        const runs = Array.from({ length: 5 }, () => [check(chain(2047, keyword), 200), check(chain(64, keyword), 6400)])
        const plain = check(chain(8000, (ref) => ({ $ref: ref })), 5000)
        console.log(JSON.stringify({
          failures: [...runs.flat().map((run) => run.failures), plain.failures],
          ratio: Math.min(...runs.map(([long]) => long.time)) / Math.min(...runs.map(([, short]) => short.time)),
          size: plain.size,
        }))
      `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      let timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
      let output = ""
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
        if (!output.includes("ready\n") && (output + chunk).includes("ready\n")) {
          clearTimeout(timer)
          timer = setTimeout(() => child.kill(), CHAIN_DEADLINE)
        }
        output += chunk
      }
      const result = { code: await child.exited, out: output.slice(output.indexOf("ready\n") + "ready\n".length) }
      clearTimeout(timer)

      expect(result.code).toBe(0)
      const measured = JSON.parse(result.out)
      expect(measured.failures).toEqual(Array.from({ length: 11 }, () => 0))
      expect(measured.ratio).toBeLessThan(CHAIN_RATIO)
      // The plain chain is as long as the schema cap lets it be.
      expect(measured.size).toBeGreaterThan(SessionOutput.MAX_SCHEMA_BYTES - 1_024)
    },
    CORE_STALL_LIMIT,
  )

  test("counts only the references on the path being checked against the reference cap", () => {
    const result = compiled({
      type: "object",
      properties: { list: { type: "array", items: { $ref: "#/$defs/item" } } },
      $defs: { item: { type: "string" } },
    })

    expect(result.validate({ list: Array.from({ length: 2_100 }, () => "x") })).toEqual([])
  })

  // Each node of the chain also checks the type, so every hop is followed by recursion and counts against the cap.
  test("follows 2,048 references that also check something, and refuses the next one", () => {
    const chain = (length: number) =>
      compiled({
        type: "object",
        $ref: "#/$defs/d0",
        $defs: Object.fromEntries(
          Array.from({ length }, (_, index) => [
            `d${index}`,
            index === length - 1 ? { type: "object" } : { $ref: `#/$defs/d${index + 1}`, type: "object" },
          ]),
        ),
      })

    expect(chain(2_048).validate({})).toEqual([])
    expect(chain(2_049).validate({}).map((failure) => failure.reason)).toEqual(["is checked through too many references"])
  })

  test("lets true accept any value and false refuse every one, also as a branch of a combinator", () => {
    const result = compiled({
      type: "object",
      properties: { any: { anyOf: [{ type: "string" }, true] }, never: { not: true }, none: false },
    })

    expect(result.validate({ any: 1 })).toEqual([])
    expect(result.validate({ never: 1 }).map((failure) => failure.pointer)).toEqual(["/never"])
    expect(result.validate({ none: 1 })).toEqual([{ pointer: "/none", reason: "no value is allowed here" }])
  })

  // At 400 levels the leaf's own property is checked one level past the limit, by `true`, which checks nothing.
  test("checks an answer nested to the depth limit, and calls only a deeper one too deep", () => {
    const result = compiled({ type: "object", properties: { next: { $ref: "#" } }, additionalProperties: true })
    const nest = (levels: number): unknown => (levels === 0 ? { leaf: 1 } : { next: nest(levels - 1) })

    expect(result.validate(nest(400))).toEqual([])
    expect(result.validate(nest(401)).map((failure) => failure.reason)).toEqual(["is nested too deeply to check"])
  })

  test("counts nesting, not chained references, against the depth limit", () => {
    const defs = Object.fromEntries(
      Array.from({ length: 70 }, (_, index) => [`d${index}`, index === 69 ? { type: "string" } : { $ref: `#/$defs/d${index + 1}` }]),
    )

    const result = compiled({ type: "object", properties: { a: { $ref: "#/$defs/d0" } }, $defs: defs })

    // The chain is followed to its end, whose check still applies.
    expect(result.validate({ a: "x" })).toEqual([])
    expect(result.validate({ a: 1 })).toEqual([{ pointer: "/a", reason: "must be a string, not a number" }])
  })

  test("refuses a nested $id, which would change what its references point at", () => {
    const result = SessionOutput.compile({
      type: "object",
      properties: { q: { $id: "https://example.com/inner", type: "object" } },
    })

    expect(result).toMatchObject({ ok: false })
    expect(result.ok === false && result.message).toMatch(/only allowed at the root/)
  })

  test("names an unknown keyword without carrying control characters", () => {
    const result = SessionOutput.compile({ type: "object", "bad[2Jkey": true })

    expect(result.ok === false && result.message).not.toMatch(//)
  })

  test.each([
    ["a reference to the root", { type: "object", $ref: "#" }],
    [
      "a pair of references to each other",
      { type: "object", $ref: "#/$defs/a", $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } } },
    ],
    ["a reference through allOf", { type: "object", allOf: [{ $ref: "#" }] }],
  ])(
    "ends the check of %s",
    async (_name, schema) => {
      const script = `
      import { SessionOutput } from ${JSON.stringify(path.join(import.meta.dir, "../src/session/output.ts").replaceAll("\\", "/"))}
      const result = SessionOutput.compile(${JSON.stringify(schema)})
      if (!result.ok) { console.log("refused"); process.exit(0) }
      console.log(JSON.stringify(result.validator.validate({ a: 1 }).map((failure) => failure.reason)))
    `
      const child = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" })
      const timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
      const code = await child.exited
      clearTimeout(timer)

      expect(code).toBe(0)
      expect(await new Response(child.stdout).text()).toMatch(
        /refers to itself without reading any of the answer|refused/,
      )
    },
    CORE_STALL_LIMIT,
  )
})

describe("SessionOutput.execute", () => {
  const run = (validator: SessionOutput.Validator, input: unknown) =>
    Effect.runPromiseExit(SessionOutput.execute(validator, input))

  test("accepts an answer that follows the schema without echoing it", async () => {
    const exit = await run(compiled(person), { name: "Ada", age: 36 })

    expect(Exit.isSuccess(exit)).toBe(true)
    if (!Exit.isSuccess(exit)) return
    expect(JSON.stringify(exit.value.content)).not.toContain("Ada")
    expect(exit.value.metadata).toEqual({ structuredOutput: true })
  })

  test.each([[null], [[1]], ["text"], [3]])("rejects an input that is not an object: %p", async (input) => {
    const exit = await run(compiled(person), input)

    expect(JSON.stringify(exit)).toContain(SessionOutput.REJECTED)
    expect(JSON.stringify(exit)).toContain("must be a JSON object")
  })

  test("rejects the one call, never accepts it, when the validator throws", async () => {
    const validator: SessionOutput.Validator = {
      schema: person,
      validate: () => {
        throw new Error("boom")
      },
    }

    const exit = await run(validator, { name: "Ada", age: 1 })

    expect(Exit.isFailure(exit)).toBe(true)
    expect(JSON.stringify(exit)).toContain(SessionOutput.REJECTED)
    expect(JSON.stringify(exit)).toContain("could not be checked against the schema")
  })

  test("keeps the message to the model bounded for a long list of failures", async () => {
    const validator = compiled({ type: "object", additionalProperties: false })
    const input = Object.fromEntries(Array.from({ length: 5_000 }, (_, index) => [`k${"x".repeat(100)}${index}`, 1]))

    const message = SessionOutput.rejection(validator.validate(input))

    expect(message.length).toBeLessThanOrEqual(8_100)
    expect(message).toContain("more problems may follow")
  })
})

describe("SessionOutput.progress", () => {
  const schema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] }

  // Every row since the prompt was decoded before; only a row that holds a hand-in can change the outcome. The prose, the
  // other tool's input and the prompt each carry the tool's name as text, so a filter on the raw JSON would keep them.
  scenario("progress reads only the rows that hold a hand-in", function* (s) {
    s.turnEnd = SessionTurnEnd.structuredOutput(s.db).run
    yield* s.session.prompt({
      sessionID,
      text: `Answer through ${SessionOutput.NAME}`,
      turn: { output: { schema } },
      resume: false,
    })
    yield* s.llm.push(
      TestLLM.text(`I will call ${SessionOutput.NAME} next.`, "rows-prose"),
      TestLLM.tool("rows-echo", "echo", { text: SessionOutput.NAME }),
      TestLLM.complete(
        { reason: { normalized: "length", raw: "max_tokens" } },
        LLMEvent.toolInputStart({ id: "rows-cut", name: SessionOutput.NAME }),
        LLMEvent.toolInputDelta({ id: "rows-cut", name: SessionOutput.NAME, text: '{"name":"Ad' }),
      ),
      TestLLM.tool("rows-good", SessionOutput.NAME, { name: "Ada" }),
      TestLLM.tool("rows-bad", SessionOutput.NAME, {}),
      TestLLM.tool("rows-again", SessionOutput.NAME, { name: "Ada" }),
      TestLLM.stop(),
    )
    yield* s.resume

    const assistants = (yield* s.context).filter((message) => message.type === "assistant")
    // prose, the other tool, the cut-off hand-in, accepted, rejected, accepted, and the closing reply.
    expect(assistants).toHaveLength(7)
    const rows = yield* SessionOutput.handInRows(s.db, sessionID, -1)
    expect(rows.map((row) => row.id)).toEqual(assistants.slice(2, 6).map((message) => message.id))
    expect(yield* SessionOutput.progress(s.db, sessionID, -1)).toEqual({ latest: "accepted", rejected: 1 })
    // A turn that began after the rejected hand-in counts only the accepted one after it.
    expect(yield* SessionOutput.progress(s.db, sessionID, rows[2]!.seq)).toEqual({ latest: "accepted", rejected: 0 })

    // Only a tool part is a hand-in: an edited or imported row whose text part carries the tool's name is not one.
    const prose = yield* s.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistants[0]!.id))
      .get()
      .pipe(Effect.orDie)
    const last = rows.at(-1)!
    yield* s.db
      .insert(SessionMessageTable)
      .values({
        ...prose!,
        id: `${prose!.id}named` as never,
        seq: last.seq + 1_000,
        data: {
          ...prose!.data,
          content: (prose!.data as unknown as { content: Array<Record<string, unknown>> }).content.map((part) => ({
            ...part,
            name: SessionOutput.NAME,
          })),
        } as never,
      })
      .run()
      .pipe(Effect.orDie)
    // Only a response is a hand-in: a row of another type is left out even when it carries the tool's part.
    yield* s.db
      .insert(SessionMessageTable)
      .values({ ...last, id: `${last.id}user` as never, type: "user", seq: last.seq + 2_000 })
      .run()
      .pipe(Effect.orDie)
    expect((yield* SessionOutput.handInRows(s.db, sessionID, -1)).map((row) => row.id)).toEqual(rows.map((row) => row.id))
  })

  // Class 7: an edited or imported row that is not a hand-in and whose data the filter cannot read costs only itself.
  // json_extract raises "malformed JSON" on a part that is not an object, and json_each on data that is not JSON.
  scenario("a malformed row beside the hand-ins is left out and the turn still reads its answer", function* (s) {
    s.turnEnd = SessionTurnEnd.structuredOutput(s.db).run
    yield* s.session.prompt({ sessionID, text: "Answer", turn: { output: { schema } }, resume: false })
    yield* s.llm.push(
      TestLLM.text("Thinking.", "malformed-prose"),
      TestLLM.tool("malformed-good", SessionOutput.NAME, { name: "Ada" }),
      TestLLM.stop(),
    )
    yield* s.resume

    const assistants = (yield* s.context).filter((message) => message.type === "assistant")
    const prose = yield* s.db
      .select()
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.id, assistants[0]!.id))
      .get()
      .pipe(Effect.orDie)
    const handIns = (yield* SessionOutput.handInRows(s.db, sessionID, -1)).map((row) => row.id)
    expect(handIns).toEqual([assistants[1]!.id])
    const hand = JSON.stringify({ type: "tool", name: SessionOutput.NAME })
    const malformed: ReadonlyArray<readonly [string, string]> = [
      ["a string part", JSON.stringify({ ...prose!.data, content: ["oops"] })],
      ["a string part that spells a hand-in", JSON.stringify({ ...prose!.data, content: [hand] })],
      ["a string part after an object part", JSON.stringify({ ...prose!.data, content: [{ type: "text" }, "oops"] })],
      ["content that is a string", JSON.stringify({ ...prose!.data, content: "oops" })],
      ["content that is an object of strings", JSON.stringify({ ...prose!.data, content: { a: "oops" } })],
      ["data that is not JSON", "not json"],
    ]
    for (const [label, data] of malformed) {
      const id = `${prose!.id}malformed` as never
      yield* s.db
        .insert(SessionMessageTable)
        .values({ ...prose!, id, seq: prose!.seq + 1_000 })
        .run()
        .pipe(Effect.orDie)
      yield* s.db.run(sql`UPDATE session_message SET data = ${data} WHERE id = ${id}`).pipe(Effect.orDie)
      expect([label, (yield* SessionOutput.handInRows(s.db, sessionID, -1)).map((row) => row.id)]).toEqual([
        label,
        handIns,
      ])
      expect([label, yield* SessionOutput.progress(s.db, sessionID, -1)]).toEqual([
        label,
        { latest: "accepted", rejected: 0 },
      ])
      yield* s.db.delete(SessionMessageTable).where(eq(SessionMessageTable.id, id)).run().pipe(Effect.orDie)
    }
  })
})

describe("turn output options", () => {
  const decode = Schema.decodeUnknownExit(SessionTurn.RequestField)

  test.each([[0], [21], [1.5], [-1]])("refuses attempts %p", (attempts) => {
    expect(Exit.isFailure(decode({ output: { schema: person, attempts } }))).toBe(true)
  })

  test.each([[1], [5], [20]])("accepts attempts %p", (attempts) => {
    expect(Exit.isSuccess(decode({ output: { schema: person, attempts } }))).toBe(true)
  })

  test("refuses a key it does not know, beside or inside output", () => {
    expect(Exit.isFailure(decode({ output: { schema: person }, maxSteps: 1, extra: true }))).toBe(true)
    expect(Exit.isFailure(decode({ output: { schema: person, retries: 3 } }))).toBe(true)
  })

  test("refuses output without a schema", () => {
    expect(Exit.isFailure(decode({ output: { attempts: 3 } }))).toBe(true)
  })
})
