// The Worker that checks one structured-output hand-in against a costly schema (SessionOutput.execute), so a check that
// takes long stops only this Worker and never the server's event loop. It imports only the validator, which imports
// nothing, so it starts without the services of the session.
import { compile } from "./output-validator.js"

/** One end of the channel to the thread that started the Worker, as `worker_threads` gives it. */
export interface Port {
  readonly on: (event: "message", listener: (data: { readonly schema: unknown; readonly input: unknown }) => void) => void
  readonly postMessage: (message: unknown) => void
}

/**
 * Answers each `{ schema, input }` that `port` receives: it compiles the schema itself, posts "started", then posts
 * `{ failures }`. A schema that no longer compiles fails the hand-in with the message that admission would give.
 */
export function serve(port: Port) {
  port.on("message", (data) => {
    const compiled = compile(data.schema)
    port.postMessage("started")
    port.postMessage({
      failures: compiled.ok ? compiled.validator.validate(data.input) : [{ pointer: "", reason: compiled.message }],
    })
  })
}

// Bun's Worker and Node's worker_threads both give the Worker the port to its parent here; the thread that imports this
// file for `serve` has none.
const parent = process.getBuiltinModule("node:worker_threads").parentPort
if (parent) serve(parent)
