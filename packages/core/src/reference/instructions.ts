export * as ReferenceInstructions from "./instructions.js"

import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { ModelText } from "../session/model-text.js"
import { Reference } from "../reference.js"
import { Instructions } from "../instructions/index.js"

const Summary = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  // Only a reference with a description is listed (`load`).
  description: Schema.String,
})

const entries = (references: ReadonlyArray<typeof Summary.Type>) =>
  references.flatMap((reference) => [
    ModelText.orbit`  <reference>`,
    ModelText.orbit`    <name>${ModelText.block("reference", reference.name, "line")}</name>`,
    ModelText.orbit`    <path>${ModelText.block("reference", reference.path, "line")}</path>`,
    ModelText.orbit`    <description>${ModelText.block("reference", reference.description)}</description>`,
    ModelText.orbit`  </reference>`,
  ])

const render = (references: ReadonlyArray<typeof Summary.Type>) =>
  ModelText.join(
    [
      ModelText.orbit`Project references provide additional directories that can be accessed when relevant.`,
      ModelText.orbit`<available_references>`,
      ...entries(references),
      ModelText.orbit`</available_references>`,
    ],
    ModelText.orbit`\n`,
  )

const update = (previous: ReadonlyArray<typeof Summary.Type>, current: ReadonlyArray<typeof Summary.Type>) => {
  const diff = Instructions.diffByKey(
    previous,
    current,
    (reference) => reference.name,
    (before, after) => before.path !== after.path || before.description !== after.description,
  )
  // Additions and removals render as small deltas; anything else restates the full list.
  if (diff.changed.length > 0 || (diff.added.length === 0 && diff.removed.length === 0))
    return ModelText.join(
      [
        ModelText.orbit`The available project references have changed. This list supersedes the previous reference list.`,
        render(current),
      ],
      ModelText.orbit`\n`,
    )
  return ModelText.join(
    [
      ...(diff.added.length === 0
        ? []
        : [
            ModelText.orbit`New project references are available in addition to those previously listed:`,
            ...entries(diff.added),
          ]),
      ...(diff.removed.length === 0
        ? []
        : [
            ModelText.orbit`The following project references are no longer available and must not be used: ${ModelText.join(
              diff.removed.map((reference) => ModelText.block("reference", reference.name, "line")),
              ModelText.orbit`, `,
            )}.`,
          ]),
    ],
    ModelText.orbit`\n`,
  )
}

export interface Interface {
  readonly load: () => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/ReferenceInstructions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const references = yield* Reference.Service

    return Service.of({
      load: Effect.fn("ReferenceInstructions.load")(function* () {
        const available = (yield* references.list())
          .filter(
            (reference): reference is typeof reference & { description: string } => reference.description !== undefined,
          )
          .map((reference) => ({
            name: reference.name,
            path: reference.path,
            description: reference.description,
          }))
          .toSorted((a, b) => a.name.localeCompare(b.name))
        return Instructions.make<ReadonlyArray<typeof Summary.Type>>({
          key: Instructions.Key.make("core/reference-guidance"),
          codec: Schema.toCodecJson(Schema.Array(Summary)),
          read: Effect.succeed(available.length === 0 ? Instructions.removed : available),
          render: {
            initial: render,
            changed: update,
            removed: () =>
              ModelText.orbit`Project reference guidance is no longer available. Do not use previously listed references.`,
          },
        })
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Reference.node] })
