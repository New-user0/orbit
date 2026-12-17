import { body } from "@orbit/flow/plain"
import { EOL } from "node:os"

export function errorMessage(error: unknown) {
  // A declared error carries the server's body on it, whose message a newer server could send as any value (class 7):
  // only a string is the message, and `String` names the error otherwise.
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message
  }
  return String(error)
}

/**
 * A command's failure on stderr, with exit status 1. The message can carry what a server, a config file or an
 * integration said, so it is written as a body: line breaks stay and the characters that act on a terminal are written
 * out (class 9).
 */
export function printError(error: unknown) {
  process.stderr.write(body(errorMessage(error)) + EOL)
  process.exitCode = 1
}
