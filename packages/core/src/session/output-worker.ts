// The Worker that checks one structured-output hand-in against a costly schema (SessionOutput.execute), so a check that
// takes long stops only this Worker and never the server's event loop. It imports only the validator, which imports
// nothing, so it starts without the services of the session.
import { compile } from "./output-validator.js"

/**
 * Answers each `{ schema, input }` that `port` receives: it compiles the schema itself, posts "started", then posts
 * `{ failures }`. A schema that no longer compiles fails the hand-in with the message that admission would give.
 */
export function serve(port: Pick<MessagePort, "addEventListener" | "postMessage">) {
  port.addEventListener("message", (event) => {
    const data = (event as MessageEvent<{ readonly schema: unknown; readonly input: unknown }>).data
    const compiled = compile(data.schema)
    port.postMessage("started")
    port.postMessage({
      failures: compiled.ok ? compiled.validator.validate(data.input) : [{ pointer: "", reason: compiled.message }],
    })
  })
}

// The Worker's own scope receives and posts as one end of a channel does.
declare const self: MessagePort

if (!Bun.isMainThread) serve(self)
