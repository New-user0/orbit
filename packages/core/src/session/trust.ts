export * as SessionTrust from "./trust.js"

import type { Session } from "@orbit/schema/session"
import { FSUtil } from "@orbit/util/fs-util"
import { Effect } from "effect"
import { Instance } from "../instance/service.js"
import { ProjectTrust } from "../project-trust.js"
import type { AbsolutePath } from "../schema.js"
import { WorkspaceTrust } from "../workspace-trust.js"

/**
 * Fails with `WorkspaceTrust.UntrustedError` unless the session's folder is trusted now. Every core session operation
 * that admits work, reads the folder or asks a model asks this before it writes, reads or calls anything, so a caller
 * that no server route stands in front of (a plugin, an SDK host, a tool) meets the same refusal the routes give
 * (trust-first, class 12). It reads the trust store at every call: a revoke is seen by the next operation.
 */
export const requireFor = Effect.fn("SessionTrust.requireFor")(function* (session: Session.Info) {
  const instances = yield* Instance.Service
  return yield* Effect.gen(function* () {
    const trust = yield* ProjectTrust.Service
    if (yield* trust.trusted()) return
    const state = yield* trust.status()
    return yield* new WorkspaceTrust.UntrustedError({ directory: state.directory, persistent: state.persistent })
  }).pipe(instances.provide(session))
})

/**
 * `requireFor` for a folder where no session works yet, such as one a session is created in or imported to. It decides for
 * the folder a Location there would ask about, its project's canonical root, read from the files alone
 * (`ProjectTrust.decidedBy`) without building that Location or resolving its project, so nothing the folder holds is read
 * before it is trusted, and a refusal leaves no project row behind.
 */
export const requireAt = Effect.fn("SessionTrust.requireAt")(function* (directory: AbsolutePath) {
  const fs = yield* FSUtil.Service
  const trust = yield* WorkspaceTrust.Service
  const state = yield* trust.status(yield* ProjectTrust.decidedBy(fs, directory))
  if (!state.trusted)
    return yield* new WorkspaceTrust.UntrustedError({ directory: state.directory, persistent: state.persistent })
})
