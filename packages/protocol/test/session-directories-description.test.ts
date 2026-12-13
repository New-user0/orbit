import { expect, test } from "bun:test"
import { OpenApi } from "effect/unstable/httpapi"
import { ClientApi } from "../src/client.js"

type Operation = {
  readonly operationId?: string
  readonly description?: string
  readonly requestBody?: {
    readonly content: Record<
      string,
      { readonly schema: { readonly properties?: Record<string, { readonly description?: string }> } }
    >
  }
}

// Both doors that write a session's working directories (create's `directories` and `PUT …/directories`) name every
// refusal `WorkingDirectories` gives them, as the server's session-directories.test.ts and core's
// working-directories.test.ts pin them (class 15). Mutation: drop any clause from `directoryRefusals` (its row fails for
// both doors).
test("the directory doors describe every refusal of an entry", () => {
  const document = OpenApi.fromApi(ClientApi) as unknown as {
    readonly paths: Record<string, Record<string, Operation>>
  }
  const operations = Object.values(document.paths).flatMap((methods) => Object.values(methods))
  const find = (id: string) => operations.find((operation) => operation.operationId === id)
  const doors = {
    create:
      find("session.create")?.requestBody?.content["application/json"]?.schema.properties?.directories?.description,
    set: find("session.directories.set")?.description,
  }
  const refusals = [
    "not a folder that is there",
    "holds a null byte",
    "relative to another drive",
    "holds *, ? or, outside Windows, a backslash",
    "network share or device spelling (\\\\host\\share, \\\\.\\, \\\\?\\)",
    "links do not end",
    "lead on Windows to a network share or device",
    "lead to a folder whose name holds *, ? or, outside Windows, a backslash",
  ]

  expect(
    Object.entries(doors).flatMap(([door, text]) =>
      refusals.map((refusal) => ({ door, refusal, named: text?.includes(refusal) ?? false })),
    ),
  ).toEqual(Object.keys(doors).flatMap((door) => refusals.map((refusal) => ({ door, refusal, named: true }))))
})
