import { describe, expect, test } from "bun:test"
import { LLMEvent } from "@orbit/ai"
import { TestLLM } from "@orbit/ai/testing"
import { eq, sql } from "drizzle-orm"
import { Effect, Exit, Option, Schema } from "effect"
import { mkdir, mkdtemp, rm } from "fs/promises"
import path from "path"
import { MessageChannel } from "node:worker_threads"
import { SessionOutput } from "@orbit/core/session/output"
import { serve } from "@orbit/core/session/output-worker"
import { SessionMessageTable } from "@orbit/core/session/sql"
import { SessionTurnEnd } from "@orbit/core/session/turn-end"
import { SessionTurn } from "@orbit/schema/session-turn"
import { Tool } from "@orbit/schema/tool"
import { WorkerDeadline } from "@orbit/util/worker-deadline"
import { scenario, sessionID, type Scenario } from "./lib/runner"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

const compiled = (schema: unknown) => {
  const result = SessionOutput.compile(schema)
  if (!result.ok) throw new Error(result.message)
  return result.validator
}

const outputModule = JSON.stringify(path.join(import.meta.dir, "../src/session/output.ts").replaceAll("\\", "/"))

/**
 * Runs `script` in a child Bun that prints "ready" once its imports have loaded, and kills it `deadline` ms after that.
 * Its start can wait out a stall of the runner's C: disk (fixture/runner-stall.ts), so until "ready" it has the stall
 * wait. Yields the exit code and what the child printed after "ready".
 */
const afterReady = async (script: string, deadline: number, cwd?: string) => {
  const child = Bun.spawn([process.execPath, "-e", script], { cwd, stdout: "pipe", stderr: "pipe" })
  let timer = setTimeout(() => child.kill(), CORE_STALL_LIMIT - 10_000)
  let output = ""
  for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
    if (!output.includes("ready\n") && (output + chunk).includes("ready\n")) {
      clearTimeout(timer)
      timer = setTimeout(() => child.kill(), deadline)
    }
    output += chunk
  }
  const code = await child.exited
  clearTimeout(timer)
  return { code, out: output.slice(output.indexOf("ready\n") + "ready\n".length) }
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
    ["maximum", { type: "object", properties: { a: { maximum: 3 } } }, { a: 3 }, { a: 4 }, "/a: must be at most 3"],
    [
      "exclusiveMaximum",
      { type: "object", properties: { a: { exclusiveMaximum: 3 } } },
      { a: 2 },
      { a: 3 },
      "/a: must be less than 3",
    ],
    [
      "maxLength",
      { type: "object", properties: { a: { type: "string", maxLength: 1 } } },
      { a: "x" },
      { a: "xy" },
      "/a: must be at most 1 characters long",
    ],
    [
      "minItems",
      { type: "object", properties: { a: { minItems: 1 } } },
      { a: [1] },
      { a: [] },
      "/a: must have at least 1 items",
    ],
    [
      "maxItems",
      { type: "object", properties: { a: { maxItems: 1 } } },
      { a: [1] },
      { a: [1, 2] },
      "/a: must have at most 1 items",
    ],
    [
      "contains without minContains",
      { type: "object", properties: { a: { contains: { const: 1 } } } },
      { a: [2, 1] },
      { a: [2] },
      '/a: must have an item that follows the "contains" schema',
    ],
    [
      "maxContains",
      { type: "object", properties: { a: { contains: { const: 1 }, maxContains: 1 } } },
      { a: [1, 2] },
      { a: [1, 1] },
      '/a: must have at most 1 items that follow the "contains" schema',
    ],
    [
      "maxProperties",
      { type: "object", maxProperties: 1 },
      { a: 1 },
      { a: 1, b: 2 },
      "the answer: must have at most 1 properties",
    ],
    [
      "dependencies as a list (draft-07)",
      { type: "object", dependencies: { a: ["b"] } },
      { a: 1, b: 2 },
      { a: 1 },
      '/b: is required when "a" is present',
    ],
    [
      "dependencies as a schema (draft-07)",
      { type: "object", dependencies: { a: { required: ["c"] } } },
      { a: 1, c: 2 },
      { a: 1 },
      "/c: is required but missing",
    ],
    [
      "$ref by a position in an array",
      {
        type: "object",
        properties: { a: { $ref: "#/$defs/pick/anyOf/1" } },
        $defs: { pick: { anyOf: [{ type: "string" }, { type: "integer" }] } },
      },
      { a: 1 },
      { a: "x" },
      "/a: must be an integer",
    ],
  ]

  // Every way a schema is refused at admission, each with where the message says the problem is.
  test.each([
    ["an unknown type", { type: "object", properties: { a: { type: "text" } } }, 'keyword "type" must be one of'],
    ["a bound that is not a number", { type: "object", maximum: "3" }, 'keyword "maximum" must be a number.'],
    [
      "a negative length",
      { type: "object", properties: { a: { maxLength: -1 } } },
      "must be a whole number, 0 or more.",
    ],
    ["repeated required names", { type: "object", required: ["a", "a"] }, "must be an array of distinct strings."],
    [
      "a patternProperties key that is not a regular expression",
      { type: "object", patternProperties: { "(": {} } },
      'has the key "(", which is not a valid regular expression.',
    ],
    [
      "a pattern that is not a regular expression",
      { type: "object", pattern: "(" },
      "must be a valid regular expression.",
    ],
    [
      "dependencies that are not an object",
      { type: "object", dependencies: [] },
      'keyword "dependencies" must be an object.',
    ],
    [
      "dependencies with a schema that is refused",
      { type: "object", dependencies: { a: { type: "text" } } },
      '/dependencies/a keyword "type" must be one of',
    ],
    [
      "dependentRequired with a list of numbers",
      { type: "object", dependentRequired: { a: [1] } },
      "must map each property to an array of strings.",
    ],
    ["a reference outside the schema", { type: "object", $ref: "other.json#/a" }, "which points outside the schema."],
    ["a reference to nothing", { type: "object", $ref: "#/$defs/missing" }, "which does not point at anything"],
    ["a reference past a value", { type: "object", $ref: "#/type/0" }, "which does not point at anything"],
    [
      "a reference to a position that is not a number",
      { type: "object", $ref: "#/allOf/x", allOf: [{}] },
      "which does not point at anything",
    ],
    ["a root that is not an object schema", { type: "string" }, 'The root of the schema must declare "type": "object"'],
    ["an unknown draft", { type: "object", $schema: "https://example.com/schema" }, '"$schema" must name draft-07'],
    [
      "subschemas nested deeper than the limit",
      { type: "object", not: Array.from({ length: 70 }).reduce<unknown>((inner) => ({ not: inner }), {}) },
      "The schema nests subschemas more than 64 levels deep",
    ],
    [
      "a schema larger than the size limit",
      { type: "object", description: "x".repeat(300 * 1024) },
      "The schema is larger than 256 KiB.",
    ],
    ["a reference with a malformed escape", { type: "object", $ref: "#/%E0%A4%A" }, "which does not point at anything"],
    [
      "a constant nested deeper than the JSON limit",
      { type: "object", const: Array.from({ length: 200 }).reduce<unknown>((inner) => [inner], 1) },
      "The schema is nested more than 192 levels deep.",
    ],
  ])("refuses %s", (_name, schema, message) => {
    const result = SessionOutput.compile(schema)

    expect(result.ok === false && result.message).toContain(message)
  })

  test.each(enforced)("enforces %s", (_name, schema, ok, wrong, message) => {
    const validator = compiled(schema)

    expect(validator.validate(ok)).toEqual([])
    expect(SessionOutput.rejection(validator.validate(wrong))).toContain(message)
  })

  // Items are the same when they are equal as JSON, whatever the order of their keys, and an item nested deeper than
  // 192 levels is keyed like any other. Mutations: compare the items' JSON as written (the reordered keys pass), skip
  // the items that are too deep (the deep repeat passes), drop the property names from the key (the values under other
  // names repeat), or write an object as a list (the empty list and object repeat).
  const deep = (leaf: unknown) => Array.from({ length: 200 }).reduce<unknown>((inner) => [inner], leaf)
  test.each([
    [
      "the same keys in another order",
      [
        { x: 1, y: [2, { z: 3 }] },
        { y: [2, { z: 3 }], x: 1 },
      ],
      true,
    ],
    ["zero and minus zero", JSON.parse("[0, -0]"), true],
    ["a number written two ways", JSON.parse("[1, 1.0]"), true],
    ["a number and its text", [1, "1"], false],
    [
      "the same items in another order",
      [
        [1, 2],
        [2, 1],
      ],
      false,
    ],
    ["null and an empty object", [null, {}], false],
    ["an empty list and an empty object", [[], {}], false],
    ["the same value under other names", [{ a: 1 }, { b: 1 }], false],
    [
      "the same numbers nested another way",
      [
        [1, [2]],
        [[1], 2],
      ],
      false,
    ],
    // The opening brackets tell these two apart: without them both would be 1,2]].
    [
      "the same numbers opened another way",
      [
        [1, [2]],
        [[1, 2]],
      ],
      false,
    ],
    // The closing brackets tell these two apart: without them both would be [[1,2.
    [
      "the same numbers closed another way",
      [
        [[1], 2],
        [[1, 2]],
      ],
      false,
    ],
    ["numbers that would join to the same digits", [[12], [1, 2]], false],
    ["two items too deep to write out", [deep(1), deep(1)], true],
    ["two different items too deep to write out", [deep(1), deep(2)], false],
    ["an item too deep beside one that is not", [deep(1), 1, [1]], false],
  ])("finds a repeated item by its JSON value: %s", (_name, list, repeated) => {
    const failures = compiled({ type: "object", properties: { list: { type: "array", uniqueItems: true } } }).validate({
      list,
    })

    expect(failures).toEqual(repeated ? [{ pointer: "/list", reason: "must not repeat an item" }] : [])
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

  // sweep-m6-a-tools T5 (FU-M3-218 b, class 10): the child rows of this file start the Bun that runs the tests
  // (`process.execPath`), never a `bun` looked up on PATH, where Windows looks in the working folder first. The scan
  // reads this file itself. Mutation: any child row spawns a bare "bun" again.
  test("starts every child through process.execPath, never a bare bun", async () => {
    const source = await Bun.file(import.meta.path).text()

    expect(source.match(/Bun\.spawn\(\s*\[\s*["'`]bun["'`]/g) ?? []).toEqual([])
  })

  test("never builds code from a schema", async () => {
    for (const file of ["output.ts", "output-validator.ts", "output-worker.ts"]) {
      const source = await Bun.file(path.join(import.meta.dir, "../src/session", file)).text()

      expect(source).not.toMatch(/new\s+Function|\beval\s*\(|\bFunction\s*\(|import\s*\(/)
    }
  })

  // A reference that never reads the answer would loop forever in a naive validator; the answer is checked in a child
  // process under a deadline, because a synchronous loop would also stop this runner's own timeout.
  const inChild = async (script: string, deadline = CORE_STALL_LIMIT - 10_000) => {
    const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" })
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
  // Limits for the uniqueItems timing test below, from 40 runs of its child with Bun 1.4.5, two at a time beside two busy
  // loops on a Windows desktop: the worst ratio was 16.1, the worst list of 40,000 took 7.1 ms, and the worst child
  // took 0.28 s after its import. The ratio is doubled and rounded up to a whole number, the times doubled and rounded
  // up to 5 s.
  const UNIQUE_DEADLINE = 5_000
  const UNIQUE_RATIO = 33
  const UNIQUE_LIMIT = 5_000
  // Limits for the deep uniqueItems test below, from 20 runs of its child with Bun 1.4.5, two at a time beside two busy
  // loops on a Windows desktop: the worst list of 3,000 took 0.34 s (of 1,500, 0.28 s), and the worst child 0.67 s with
  // its import. Each doubled and rounded up to 5 s.
  const DEEP_DEADLINE = 5_000
  const DEEP_LIMIT = 5_000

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
      // The checks after the child's import have CHAIN_DEADLINE, which a chain walked again for every item, at more than
      // 50 s, does not meet.
      const result = await afterReady(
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
        CHAIN_DEADLINE,
      )

      expect(result.code).toBe(0)
      const measured = JSON.parse(result.out)
      expect(measured.failures).toEqual(Array.from({ length: 11 }, () => 0))
      expect(measured.ratio).toBeLessThan(CHAIN_RATIO)
      // The plain chain is as long as the schema cap lets it be.
      expect(measured.size).toBeGreaterThan(SessionOutput.MAX_SCHEMA_BYTES - 1_024)
    },
    CORE_STALL_LIMIT,
  )

  // `uniqueItems` does not make a schema costly, so its check runs on the server's event loop and must take time that
  // grows with the answer, not with its square. A list of 160,000 distinct numbers is timed against one of 20,000, so the
  // bound does not depend on the machine's speed: the ratio is about 8 to 12 for one pass over the items, and 64 when
  // each item is compared with the ones before it (that check takes more than a minute for the long list, past the
  // deadline). A list of 40,000 also stays under UNIQUE_LIMIT.
  test(
    "finds a repeated item in time that grows with the list, on the thread that checks inline",
    async () => {
      const result = await afterReady(
        `
        import { SessionOutput } from ${outputModule}
        console.log("ready")
        const compiled = SessionOutput.compile({ type: "object", properties: { list: { type: "array", uniqueItems: true } } })
        if (!compiled.ok) throw new Error(compiled.message)
        const check = (items) => {
          const answer = { list: Array.from({ length: items }, (_, index) => index) }
          const start = performance.now()
          const failures = compiled.validator.validate(answer).length
          return { failures, time: performance.now() - start }
        }
        // Alternated and the fastest of each kept, so a pause of the machine does not land on one side only.
        const runs = Array.from({ length: 5 }, () => [check(160_000), check(20_000)])
        const forty = check(40_000)
        console.log(JSON.stringify({
          isolated: compiled.validator.isolated,
          failures: [...runs.flat().map((run) => run.failures), forty.failures],
          ratio: Math.min(...runs.map(([long]) => long.time)) / Math.min(...runs.map(([, short]) => short.time)),
          forty: forty.time,
        }))
      `,
        UNIQUE_DEADLINE,
      )

      expect(result.code).toBe(0)
      const measured = JSON.parse(result.out)
      expect(measured.isolated).toBe(false)
      expect(measured.failures).toEqual(Array.from({ length: 11 }, () => 0))
      expect(measured.ratio).toBeLessThan(UNIQUE_RATIO)
      expect(measured.forty).toBeLessThan(UNIQUE_LIMIT)
    },
    CORE_STALL_LIMIT,
  )

  // Items nested deeper than any limit of the validator are read in the same one pass: 1,500 and 3,000 lists, each 195
  // levels deep and differing only at the bottom (591 KB and 1.18 MB of answer), stay under DEEP_LIMIT, and a list with
  // a repeated item 1,000 levels deep is refused. Comparing such items pair by pair took 5 s and 20 s for the two lists.
  // Mutation: compare items deeper than 192 levels pair by pair (the child passes DEEP_DEADLINE).
  test(
    "finds a repeated item among deeply nested ones in one pass, on the thread that checks inline",
    async () => {
      const result = await afterReady(
        `
        import { SessionOutput } from ${outputModule}
        console.log("ready")
        const compiled = SessionOutput.compile({ type: "object", properties: { list: { type: "array", uniqueItems: true } } })
        if (!compiled.ok) throw new Error(compiled.message)
        const nested = (leaf, depth) => Array.from({ length: depth }).reduce((value) => [value], leaf)
        const check = (items, depth) => {
          const answer = { list: Array.from({ length: items }, (_, index) => nested(index, depth)) }
          const start = performance.now()
          const failures = compiled.validator.validate(answer).length
          return { failures, time: performance.now() - start, size: JSON.stringify(answer).length }
        }
        const lists = [check(1_500, 195), check(3_000, 195)]
        const repeated = compiled.validator.validate({ list: [nested(1, 1_000), nested(2, 1_000), nested(1, 1_000)] })
        console.log(JSON.stringify({ isolated: compiled.validator.isolated, lists, repeated }))
      `,
        DEEP_DEADLINE,
      )

      expect(result.code).toBe(0)
      const measured = JSON.parse(result.out)
      expect(measured.isolated).toBe(false)
      expect(measured.lists.map((list: { failures: number; size: number }) => [list.failures, list.size])).toEqual([
        [0, 591_400],
        [0, 1_183_900],
      ])
      for (const list of measured.lists) expect(list.time).toBeLessThan(DEEP_LIMIT)
      expect(measured.repeated).toEqual([{ pointer: "/list", reason: "must not repeat an item" }])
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
    expect(
      chain(2_049)
        .validate({})
        .map((failure) => failure.reason),
    ).toEqual(["is checked through too many references"])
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
      Array.from({ length: 70 }, (_, index) => [
        `d${index}`,
        index === 69 ? { type: "string" } : { $ref: `#/$defs/d${index + 1}` },
      ]),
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
      // The same check on this thread, so coverage sees the line that names the cycle (a child's run is not counted).
      // Following a reference recurses and does not loop, so a regression here fails or overflows the stack; the child
      // below is what bounds the time. Mutation: no failure for a schema that refers to itself.
      expect(
        compiled(schema)
          .validate({ a: 1 })
          .map((failure) => failure.reason),
      ).toEqual(["is checked by a schema that refers to itself without reading any of the answer"])
      const script = `
      import { SessionOutput } from ${JSON.stringify(path.join(import.meta.dir, "../src/session/output.ts").replaceAll("\\", "/"))}
      const result = SessionOutput.compile(${JSON.stringify(schema)})
      if (!result.ok) { console.log("refused"); process.exit(0) }
      console.log(JSON.stringify(result.validator.validate({ a: 1 }).map((failure) => failure.reason)))
    `
      const result = await inChild(script)

      expect(result.code).toBe(0)
      expect(result.out).toMatch(
        /refers to itself without reading any of the answer|refused/,
      )
    },
    CORE_STALL_LIMIT,
  )
})

// Which schemas are checked in a Worker (sweep-m6-b-runner-3): a keyword that can make a check costly marks the schema
// wherever it is, and a property that only carries such a name does not. Mutation: drop a keyword from the costly ones
// (its row is checked inline).
test.each([
  ["$ref", { type: "object", $defs: { a: { type: "string" } }, properties: { a: { $ref: "#/$defs/a" } } }, true],
  ["pattern", { type: "object", properties: { a: { type: "string", pattern: "^a$" } } }, true],
  ["patternProperties", { type: "object", patternProperties: { "^a": { type: "string" } } }, true],
  ["a pattern only in $defs", { type: "object", $defs: { a: { type: "string", pattern: "^a$" } } }, true],
  ["a property named pattern", { type: "object", properties: { pattern: { type: "string" } } }, false],
  ["no such keyword", person, false],
])("marks a schema as costly by its keywords: %s", (_, schema, isolated) => {
  expect(compiled(schema).isolated).toBe(isolated)
})

describe("SessionOutput.execute", () => {
  // The deadline each Worker was started with.
  const given: number[] = []
  const run = (validator: SessionOutput.Validator, input: unknown, deadline = SessionOutput.CHECK_DEADLINE_MS) =>
    Effect.runPromiseExit(
      SessionOutput.execute(
        {
          deadline,
          run: <A>(entry: string | URL, message: unknown, options: WorkerDeadline.Options<A>) => {
            given.push(options.deadline)
            return WorkerDeadline.run(entry, message, options)
          },
          available: () => true,
        },
        validator,
        input,
        sessionID,
      ),
    )

  /** The message and code a rejected hand-in fails with. */
  const rejected = (exit: Exit.Exit<unknown, unknown>) => {
    const error = Exit.findErrorOption(exit)
    return Option.isSome(error) && error.value instanceof Tool.Error
      ? { message: error.value.message, code: error.value.code }
      : undefined
  }

  // Unless a test gives another, the product checks a costly schema in a Worker started by WorkerDeadline.run with 10
  // seconds (D2), the time its "within 10 seconds" rejection names. Mutation: another deadline.
  test("gives a costly check 10 seconds in a Worker by default", () => {
    const check = Effect.runSync(
      Effect.gen(function* () {
        return yield* SessionOutput.Service
      }),
    )

    expect(check.deadline).toBe(10_000)
    expect(check.run).toBe(WorkerDeadline.run)
    expect(check.available()).toBe(true)
  })

  // A costly schema is checked in the Worker of output-worker.ts, which gives the inline validator's answer. Mutation:
  // post an empty failure list from the Worker (the wrong word is accepted).
  test("checks a costly schema in a Worker and gets the inline answer", async () => {
    const words = compiled({ type: "object", properties: { word: { type: "string", pattern: "^[a-z]+$" } } })

    expect(rejected(await run(words, { word: "Not a word" }))).toEqual({
      message: SessionOutput.rejection(words.validate({ word: "Not a word" })),
      code: SessionOutput.REJECTED,
    })
    expect(Exit.isSuccess(await run(words, { word: "word" }))).toBe(true)
  })

  // A 20-level `anyOf` chain that `{}` fails takes 2^20 walks to check, about 2 s on a desktop: the Worker is stopped at
  // a deadline of 300 ms and the hand-in is rejected for it. The chain is no longer, so a check that a mutation leaves on
  // this thread still ends. Mutations: check inline, treat a timeout as any other failure, or start the Worker with the
  // default deadline instead of the one given (each gives the chain's own failure).
  test("rejects a hand-in whose check in a Worker passes its deadline", async () => {
    given.length = 0
    const chain = compiled({
      type: "object",
      $ref: "#/$defs/level0",
      $defs: Object.fromEntries([
        ...Array.from({ length: 20 }, (_, index) => [
          `level${index}`,
          { anyOf: [{ $ref: `#/$defs/level${index + 1}` }, { $ref: `#/$defs/level${index + 1}` }] },
        ]),
        ["level20", { required: ["done"] }],
      ]),
    })

    expect(rejected(await run(chain, {}, 300))).toEqual({
      message: SessionOutput.rejection([
        { pointer: "", reason: "could not be checked against the schema within 10 seconds" },
      ]),
      code: SessionOutput.REJECTED,
    })
    expect(given).toEqual([300])
  })

  // A reply from the Worker that does not decode is never taken for the check's answer: the hand-in is rejected as one
  // that could not be checked (class 7). The shipped Worker never answers so, so a fixture Worker posting failures that
  // are not a list stands in for it. Mutation: decode any reply that has failures (the text is taken for them).
  test("rejects a hand-in whose Worker answers with a reply that does not decode", async () => {
    const words = compiled({ type: "object", properties: { word: { type: "string", pattern: "^[a-z]+$" } } })
    const exit = await Effect.runPromiseExit(
      SessionOutput.execute(
        {
          deadline: SessionOutput.CHECK_DEADLINE_MS,
          run: <A>(_entry: string | URL, message: unknown, options: WorkerDeadline.Options<A>) =>
            WorkerDeadline.run(path.join(import.meta.dir, "fixture", "output-worker-malformed.ts"), message, options),
          available: () => true,
        },
        words,
        { word: "word" },
        sessionID,
      ),
    )

    expect(rejected(exit)).toEqual({
      message: SessionOutput.rejection([{ pointer: "", reason: "could not be checked against the schema" }]),
      code: SessionOutput.REJECTED,
    })
  })

  // Each host the default check meets, on the test's own thread so coverage sees each path. Bun has both the web's
  // Worker and worker_threads, so a row takes away or replaces the globals of the host it stands for; that is the only
  // way to be that host here. Bun and Node check a `$ref` and a `pattern` hand-in, each wrong then right, in a Worker and
  // give the inline answers. A host with no Worker to construct (workerd, or a module lookup that gives no
  // worker_threads, throws, or gives one without a Worker) is not available: the default check says so, which is what
  // makes the runner refuse the turn (session-runner.test.ts), and a hand-in that reached it anyway is never accepted. A
  // host whose Worker exists by name and cannot be constructed is available, since only a start can tell, and each of
  // its hand-ins is rejected as one that could not be checked, never a defect. Mutations: refuse on Node (its row is
  // rejected as one that could not be checked); offer worker_threads whatever the lookup gives (the "gives no
  // worker_threads" and "no Worker" rows are available and die); start a Worker bare (the "cannot be constructed" row
  // dies).
  const remove = (target: object, key: string) =>
    // oxlint-disable-next-line no-restricted-globals -- A row removes the global of a host that lacks it.
    Reflect.deleteProperty(target, key)
  /** A host without the web's Worker whose module lookup is `found`. */
  const lookup = (found: () => unknown) => {
    remove(globalThis, "Worker")
    process.getBuiltinModule = found as typeof process.getBuiltinModule
  }
  const shapes = [
    ["Bun", () => true, true, "checked"],
    ["Node", () => remove(globalThis, "Worker"), true, "checked"],
    ["workerd", () => remove(globalThis, "Worker") && remove(process, "getBuiltinModule"), false, "unchecked"],
    ["a host whose module lookup gives no worker_threads", () => lookup(() => undefined), false, "unchecked"],
    [
      "a host whose module lookup throws",
      () =>
        lookup(() => {
          throw new Error("no such module")
        }),
      false,
      "unchecked",
    ],
    ["a host whose worker_threads has no Worker", () => lookup(() => ({})), false, "unchecked"],
    [
      "a host whose worker_threads Worker cannot be constructed",
      () =>
        lookup(() => ({
          Worker: class {
            constructor() {
              throw new Error("Worker is not implemented")
            }
          },
        })),
      true,
      "unchecked",
    ],
  ] as const
  test.each(shapes)(
    "checks a costly schema on a host like %s by what the host has",
    async (_, install, available, checked) => {
      const named = compiled({
        type: "object",
        $defs: { word: { type: "string", minLength: 2 } },
        properties: { a: { $ref: "#/$defs/word" } },
      })
      const words = compiled({ type: "object", properties: { a: { type: "string", pattern: "^[a-z]+$" } } })
      const worker = globalThis.Worker
      const builtin = process.getBuiltinModule
      install()
      try {
        const answers = await Promise.all(
          [
            [named, { a: "x" }],
            [named, { a: "xy" }],
            [words, { a: "Not a word" }],
            [words, { a: "word" }],
          ].map(async ([validator, input]) => {
            const exit = await run(validator as SessionOutput.Validator, input)
            return Exit.isSuccess(exit) ? "accepted" : (rejected(exit)?.message ?? exit)
          }),
        )
        const unchecked = SessionOutput.rejection([{ pointer: "", reason: "could not be checked against the schema" }])
        expect({ available: SessionOutput.Service.defaultValue().available(), answers }).toEqual({
          available,
          answers:
            checked === "checked"
              ? [
                  SessionOutput.rejection(named.validate({ a: "x" })),
                  "accepted",
                  SessionOutput.rejection(words.validate({ a: "Not a word" })),
                  "accepted",
                ]
              : [unchecked, unchecked, unchecked, unchecked],
        })
      } finally {
        globalThis.Worker = worker
        process.getBuiltinModule = builtin
      }
    },
  )

  // Limit for the two hosts below after their child has loaded. With Bun 1.4.5 on a Windows desktop, two at a time beside
  // two busy loops, the published build's row took at most 0.90 s in 20 runs (the build included), and the Node host's
  // row, whose first hand-in waits out the Worker's own 10 s deadline, at most 13.4 s in 10 runs (its whole test file,
  // the import included). Twice the longer, rounded up to 5 s, is 30 s.
  const HOST_DEADLINE = 30_000
  // A 40-level `anyOf` chain that `{}` fails: 2^40 walks, which no machine finishes within the deadline.
  const endless = {
    type: "object",
    $ref: "#/$defs/level0",
    $defs: Object.fromEntries([
      ...Array.from({ length: 40 }, (_, index) => [
        `level${index}`,
        { anyOf: [{ $ref: `#/$defs/level${index + 1}` }, { $ref: `#/$defs/level${index + 1}` }] },
      ]),
      ["level40", { required: ["done"] }],
    ]),
  }
  // Each hand-in below, as the code and message it fails with, or "accepted".
  const handIns = `
        const handIn = (schema, input) => {
          const compiled = SessionOutput.compile(schema)
          if (!compiled.ok) throw new Error(compiled.message)
          return Effect.runPromise(
            Effect.gen(function* () {
              const check = yield* SessionOutput.Service
              return yield* SessionOutput.execute(check, compiled.validator, input, "ses_output_host")
            }).pipe(Effect.match({ onSuccess: () => "accepted", onFailure: (error) => error.code + ": " + error.message })),
          )
        }
  `
  const answers = (out: string) => JSON.parse(out.trim().split("\n").at(-1) ?? "null")
  const refusal = (failures: ReadonlyArray<SessionOutput.Failure>) =>
    `${SessionOutput.REJECTED}: ${SessionOutput.rejection(failures)}`
  const word = { type: "object", properties: { a: { type: "string", pattern: "^[a-z]+$" } }, required: ["a"] }
  const named = {
    type: "object",
    $defs: { word: { type: "string", minLength: 2 } },
    properties: { a: { $ref: "#/$defs/word" } },
    required: ["a"],
  }

  // Core is published from its dist (packages/core/script/build.ts), where the Worker is session/output-worker.js and
  // execute's code is in a chunk of chunks/; @orbit/sdk runs that build. A $ref and a pattern hand-in, each wrong then
  // right, are checked by the built execute in the built Worker. Mutations: name the Worker output-worker.ts, or look
  // for it beside the module that starts it (the dist has neither, so every hand-in is rejected as one that could not be
  // checked).
  test(
    "checks a costly schema in the Worker of the published build",
    async () => {
      const core = path.join(import.meta.dir, "..")
      await mkdir(path.join(core, "tmp"), { recursive: true })
      // Inside the package, so the build's imports of other packages resolve as they do for the published one.
      const out = await mkdtemp(path.join(core, "tmp", "output-dist-"))
      try {
        // The build of packages/core/script/build.ts, every file of src an entry, so execute's code lands where the
        // published dist has it: in a chunk shared by the entries that import it.
        const built = await Bun.build({
          entrypoints: (
            await Array.fromAsync(new Bun.Glob("**/*.ts").scan({ cwd: path.join(core, "src"), absolute: true }))
          ).filter((file) => !file.endsWith(".d.ts")),
          root: path.join(core, "src"),
          outdir: out,
          target: "node",
          format: "esm",
          packages: "external",
          external: [
            "#sqlite",
            "#pty",
            "#persistent-pty-binary",
            "#fff",
            "#photon-wasm",
            "#shell-parser-wasm",
            "#v1-migration",
          ],
          splitting: true,
          loader: { ".txt": "text", ".md": "text" },
          naming: {
            entry: "[dir]/[name].[ext]",
            chunk: "chunks/[name]-[hash].[ext]",
            asset: "assets/[name]-[hash].[ext]",
          },
        })
        expect(built.success).toBe(true)
        expect(await Bun.file(path.join(out, "session", "output-worker.js")).exists()).toBe(true)

        const result = await afterReady(
          `
        import { Effect } from "effect"
        import { SessionOutput } from ${JSON.stringify(path.join(out, "session", "output.js").replaceAll("\\", "/"))}
        console.log("ready")
        ${handIns}
        console.log(JSON.stringify([
          await handIn(${JSON.stringify(named)}, { a: "x" }),
          await handIn(${JSON.stringify(named)}, { a: "xy" }),
          await handIn(${JSON.stringify(word)}, { a: "Not a word" }),
          await handIn(${JSON.stringify(word)}, { a: "word" }),
        ]))
      `,
          HOST_DEADLINE,
          core,
        )

        expect(result.code).toBe(0)
        expect(answers(result.out)).toEqual([
          refusal(compiled(named).validate({ a: "x" })),
          "accepted",
          refusal(compiled(word).validate({ a: "Not a word" })),
          "accepted",
        ])
      } finally {
        await rm(out, { recursive: true, force: true })
      }
    },
    CORE_STALL_LIMIT,
  )

  // Node has no Worker of the web's; this child takes Bun's away (the only way to be such a host here) before any
  // hand-in, so the default check starts worker_threads. A check that takes 2^40 walks is stopped there at the 10 s
  // deadline, and the child's own thread is free all the while; a plain schema is still checked inline.
  // Mutations: refuse on Node (the costly hand-in is rejected as one that could not be checked), or check the costly
  // schema here (the child passes its deadline).
  test(
    "checks a costly schema in worker_threads on a host without the web's Worker, never on the host's thread",
    async () => {
      const result = await afterReady(
        `
        import { Effect } from "effect"
        import { SessionOutput } from ${outputModule}
        Reflect.deleteProperty(globalThis, "Worker")
        console.log("ready")
        ${handIns}
        console.log(JSON.stringify([
          await handIn(${JSON.stringify(endless)}, {}),
          await handIn(${JSON.stringify(person)}, { name: "Ada", age: 36 }),
          await handIn(${JSON.stringify(person)}, { name: 7, age: 36 }),
        ]))
      `,
        HOST_DEADLINE,
        path.join(import.meta.dir, ".."),
      )

      expect(result.code).toBe(0)
      expect(answers(result.out)).toEqual([
        refusal([{ pointer: "", reason: "could not be checked against the schema within 10 seconds" }]),
        "accepted",
        refusal(compiled(person).validate({ name: 7, age: 36 })),
      ])
    },
    CORE_STALL_LIMIT,
  )

  // The Worker entry, served on a channel of this thread: it says it has started, then answers with the validator's
  // failures, or with why the schema no longer compiles.
  test("the Worker entry says it has started, then answers with the failures", async () => {
    const channel = new MessageChannel()
    serve(channel.port1)
    const replies: unknown[] = []
    const answered = Promise.withResolvers<void>()
    channel.port2.on("message", (data) => {
      replies.push(data)
      if (replies.length === 4) answered.resolve()
    })
    channel.port2.postMessage({ schema: person, input: { name: 7, age: 1 } })
    channel.port2.postMessage({ schema: { type: "string" }, input: {} })
    await answered.promise
    channel.port1.close()

    const refused = SessionOutput.compile({ type: "string" })
    expect(replies).toEqual([
      "started",
      { failures: compiled(person).validate({ name: 7, age: 1 }) },
      "started",
      { failures: [{ pointer: "", reason: refused.ok ? "" : refused.message }] },
    ])
  })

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
      isolated: false,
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
    expect((yield* SessionOutput.handInRows(s.db, sessionID, -1)).map((row) => row.id)).toEqual(
      rows.map((row) => row.id),
    )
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

// sweep-m6-a-tools T7 (FU-M3-218 d, classes 7 and 6, D3): a `$ref` that names the root's own `$id` before its fragment
// points into the same schema, as Ajv reads it, so it is admitted and checked through a runner hand-in: a bad answer is
// rejected with its pointer and a good one accepted. A `$ref` to any other URI is still refused when the prompt is
// admitted, with the existing message, and nothing is fetched. A fragment `$ref` is the control. Ajv drops an empty
// fragment that ends the root `$id`, so an `$id` written as `urn:ex:x#` or `http://e.com/s.json#` names the same schema
// (fix round 1, class 7 spellings). Mutations: drop the `$id` prefix strip in the schema check (the own-$id rows are
// refused at admission), then in the walk (the bad answer is accepted, because the reference reads as pointing at
// nothing); drop the trailing `#` strip of the `$id` (the `#`-ended rows are refused at admission).
describe("a reference to the schema's own $id", () => {
  const schema = (id: string, ref: string) => ({
    $id: id,
    type: "object",
    properties: { a: { $ref: ref } },
    required: ["a"],
    additionalProperties: false,
    $defs: { a: { type: "integer" } },
  })
  const handIns = (s: Scenario) =>
    s.context.pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "assistant"
            ? message.content.flatMap((part) =>
                part.type === "tool" && part.name === SessionOutput.NAME
                  ? [
                      {
                        status: part.state.status,
                        error: part.state.status === "error" ? part.state.error?.message : undefined,
                      },
                    ]
                  : [],
              )
            : [],
        ),
      ),
    )

  for (const [name, id, ref] of [
    ["the root's own $id", "urn:x", "urn:x#/$defs/a"],
    ["the root's own http $id", "http://e.com/s.json", "http://e.com/s.json#/$defs/a"],
    ["the root's own $id written with an empty fragment", "urn:ex:x#", "urn:ex:x#/$defs/a"],
    ["the root's own http $id written with an empty fragment", "http://e.com/s.json#", "http://e.com/s.json#/$defs/a"],
    ["a fragment (control)", "urn:x", "#/$defs/a"],
  ] as const)
    scenario(`checks a hand-in through a reference by ${name}`, function* (s) {
      s.turnEnd = SessionTurnEnd.structuredOutput(s.db).run
      yield* s.session.prompt({
        sessionID,
        text: "Answer",
        turn: { output: { schema: schema(id, ref) } },
        resume: false,
      })
      yield* s.llm.push(
        TestLLM.tool("own-id-bad", SessionOutput.NAME, { a: "x" }),
        TestLLM.tool("own-id-good", SessionOutput.NAME, { a: 1 }),
        TestLLM.stop(),
      )

      yield* s.resume

      const calls = yield* handIns(s)
      expect(calls.map((call) => call.status)).toEqual(["error", "completed"])
      expect(calls[0]?.error).toContain("/a: must be an integer")
      expect(yield* SessionOutput.progress(s.db, sessionID, -1)).toEqual({ latest: "accepted", rejected: 1 })
    })

  for (const [name, id, ref] of [
    ["another URI", "urn:x", "urn:y#/$defs/a"],
    ["a relative URI", "urn:x", "other.json#/$defs/a"],
    ["the root's $id without a fragment mark", "urn:x", "urn:x/$defs/a"],
    ["another URI under an $id written with an empty fragment", "urn:x#", "urn:y#/$defs/a"],
    ["an $id written with an empty fragment, without a fragment mark", "urn:x#", "urn:x/$defs/a"],
  ] as const)
    scenario(`refuses a reference to ${name} when the prompt is admitted`, function* (s) {
      const error = yield* s.session
        .prompt({ sessionID, text: "Answer", turn: { output: { schema: schema(id, ref) } }, resume: false })
        .pipe(Effect.flip)

      expect(error).toMatchObject({ _tag: "Session.OutputSchemaError" })
      expect(error.message).toContain(`is "${ref}", which points outside the schema.`)
      expect(s.requests).toHaveLength(0)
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
