export * as Command from "./command.js"

import { Command } from "@orbit/schema/command"
import type { PromptCommand } from "@orbit/schema/prompt"
import type { PromptInput } from "@orbit/schema/prompt-input"
import type { Session } from "@orbit/schema/session"
import type { SessionInbox } from "@orbit/schema/session-inbox"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { WorkspaceTrust } from "./workspace-trust.js"

export const Info = Command.Info
export type Info = Command.Info
export { Event } from "@orbit/schema/command"

export interface Invocation {
  readonly sessionID: Session.ID
  /**
   * The text typed after the command, with the prompt's attachments, and `command`, the record of what was run. A
   * definition that admits a prompt passes them on (`...input.prompt`), so the prompt is shown as the command.
   */
  readonly prompt: PromptInput.Prompt & { readonly command?: PromptCommand }
  readonly delivery: SessionInbox.Delivery
}

export interface Definition {
  readonly name: string
  readonly description?: string
  readonly execute: (input: Invocation) => Effect.Effect<void, unknown>
}

export type Editor = {
  add: (definition: Definition) => void
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Command.NotFoundError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export class ExecutionError extends Schema.TaggedError<ExecutionError>()("Command.ExecutionError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<Info[]>
  readonly execute: (input: {
    readonly name: string
    readonly invocation: Invocation
  }) => Effect.Effect<void, NotFoundError | ExecutionError | WorkspaceTrust.UntrustedError>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/Command") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const state = State.create<Map<string, Definition>, Editor>({
      name: "command",
      initial: () => new Map(),
      editor: (editor) => ({
        add: (definition) => editor.set(definition.name, definition),
      }),
      notify: () => bus.publish(Command.Event.Updated, {}).pipe(Effect.asVoid),
    })
    const info = (definition: Definition) =>
      Info.make({
        name: definition.name,
        description: definition.description,
      })

    return Service.of({
      reload: state.reload,
      transform: state.transform,
      get: Effect.fn("Command.get")((name) =>
        Effect.sync(() => {
          const definition = state.get().get(name)
          return definition ? info(definition) : undefined
        }),
      ),
      list: Effect.fn("Command.list")(() => Effect.sync(() => Array.from(state.get().values(), info))),
      execute: Effect.fn("Command.execute")(function* (input) {
        const definition = state.get().get(input.name)
        if (!definition)
          return yield* new NotFoundError({ command: input.name, message: `Command not found: ${input.name}` })
        return yield* definition.execute(input.invocation).pipe(
          // Class 8: the error can quote a shell span of the command's template that was declined or never ran, so the
          // line above Debug names only the command and the kind of failure.
          Effect.tapError((error) =>
            Effect.logError("command execution failed", {
              command: input.name,
              error: error instanceof Error ? error.name : typeof error,
            }).pipe(
              Effect.andThen(Effect.logDebug("command execution failed: detail", { command: input.name, error })),
            ),
          ),
          // A folder whose trust ended while the command ran (its inner create or prompt was refused) stays that refusal,
          // so every door answers it as it answers any other refusal of the folder, with the folder and how to trust it
          // (class 13), and a route answers 403, not a failed command.
          Effect.mapError((error) =>
            error instanceof WorkspaceTrust.UntrustedError
              ? error
              : new ExecutionError({ command: input.name, message: errorMessage(error) }),
          ),
        )
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node],
})

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string")
    return error.message
  return "Command execution failed"
}
