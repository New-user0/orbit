import { Agent } from "@orbit/core/agent"
import { Permission } from "@orbit/core/permission"
import { PermissionMatch } from "@orbit/core/permission/match"
import { SessionErrors } from "@orbit/core/session/error"
import { SessionStore } from "@orbit/core/session/store"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { Effect, Layer } from "effect"

export const permissionLayer = (overrides: Partial<Permission.Interface> = {}) =>
  Layer.mock(Permission.Service, {
    close: Effect.void,
    denied: () => Effect.succeed(false),
    // No rule names a tool as a whole, so nothing is asked before a tool that asks for itself runs.
    assertTool: () => Effect.succeed(false),
    check: () => Effect.succeed({ effect: "allow", stage: "allow" }),
    consult: () => Effect.void,
    // Leaves every tool in. A suite whose steps must leave out what the rules deny builds `permissionNode`.
    hidden: () => Effect.succeed(() => false),
    ...overrides,
  })

/**
 * `permissionLayer` as a node whose `hidden` answers from the lists of the session's agent and the session's own rules,
 * as `Permission.hidden` does where no managed rule is written, for suites that replace Permission and whose steps must
 * still leave out what an agent's or a session's rules deny.
 */
export const permissionNode = (overrides: Partial<Permission.Interface> = {}) =>
  makeLocationNode({
    service: Permission.Service,
    layer: Layer.unwrap(
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        const sessions = yield* SessionStore.Service
        return permissionLayer({
          hidden: (sessionID, agentID) =>
            Effect.gen(function* () {
              const session = yield* sessions.get(sessionID)
              if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
              const agent = yield* agents.resolve(agentID ?? session.agent)
              return Permission.hiddenBy([
                ...PermissionMatch.groups(agent?.permissions ?? []),
                session.permissions ?? [],
              ])
            }),
          ...overrides,
        })
      }),
    ),
    deps: [Agent.node, SessionStore.node],
  })

/**
 * Stands in for Permission in suites that build the Tool node without ever asking: the registry authorizes the Code
 * Mode functions that are not tools through it, so the node needs one, and every assertion passes.
 */
export const allowAllPermission = permissionLayer({ assert: () => Effect.void })
