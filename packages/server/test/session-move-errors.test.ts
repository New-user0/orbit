import { expect, test } from "bun:test"
import { Effect } from "effect"
import { AbsolutePath } from "@orbit/core/schema"
import { Session } from "@orbit/core/session"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { moveFailures } from "../src/handlers/session-error"

// FU-M4-212 (class 13): the `session.move` route and the embedded SDK host map a move's failures with this one function,
// so each core failure reaches either transport as the same protocol error. `sdk/test/embedded.test.ts` compares the two
// transports for the failures a host can reach; this table pins every failure, the unavailable destination (a Location
// that fails to build there) included. Mutation: change any message or tag (its row fails).
test("a session move's failures map to the route's protocol errors", async () => {
  const sessionID = Session.ID.make("ses_move_errors")
  const directory = AbsolutePath.make("/work/destination")
  const rows = [
    [new Session.NotFoundError({ sessionID }), { _tag: "SessionNotFoundError", sessionID }],
    [
      new WorkspaceTrust.UntrustedError({ directory, persistent: true }),
      { _tag: "UntrustedFolderError", directory, persistent: true },
    ],
    [
      new Session.DestinationNotFoundError({ directory }),
      { _tag: "InvalidRequestError", message: `Directory does not exist: ${directory}` },
    ],
    [
      new Session.DestinationNotDirectoryError({ directory }),
      { _tag: "InvalidRequestError", message: `Not a directory: ${directory}` },
    ],
    [
      new Session.DestinationUnavailableError({ directory }),
      { _tag: "InvalidRequestError", message: `Directory is unavailable: ${directory}` },
    ],
  ] as const
  const mapped = await Promise.all(
    rows.map(([error]) => Effect.runPromise(moveFailures(Effect.fail(error)).pipe(Effect.flip))),
  )
  rows.forEach(([, expected], index) => expect(mapped[index]).toMatchObject(expected))
})
