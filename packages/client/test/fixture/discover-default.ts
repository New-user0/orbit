// Discovers the service with no registration file named, through the Effect client and the Promise client, in the
// folder and environment the test started this in, and prints the password of the service each found (null for none),
// so the test sees which service.json each read.
import { NodeFileSystem } from "@effect/platform-node"
import { Effect } from "effect"
import { Service } from "../../src/effect/service"
import { discover } from "../../src/promise/service"

const promise = await discover()
const effect = await Effect.runPromise(Service.discover().pipe(Effect.provide(NodeFileSystem.layer)))
console.log(JSON.stringify([promise?.auth?.password ?? null, effect?.auth?.password ?? null]))
