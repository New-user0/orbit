import type { AgentApi } from "@orbit/client/promise/api"
import type { Agent } from "@orbit/schema/agent"
import type { Permission } from "@orbit/schema/permission"
import type { Transform } from "./registration.js"
import type { DeepMutable } from "./types.js"

/**
 * An agent as a transform edits it. Its rules are taken whole: a transform adds, removes or replaces a rule and never
 * edits one in place, so each rule keeps the origin that Orbit gave it.
 */
export type EditableAgent = Omit<DeepMutable<Agent.Info>, "permissions"> & { permissions: Permission.Rule[] }

export interface AgentEditor {
  list(): readonly EditableAgent[]
  get(id: string): EditableAgent | undefined
  default(id: string | undefined): void
  update(id: string, update: (agent: EditableAgent) => void): void
  remove(id: string): void
}

export interface AgentDomain extends AgentApi {
  readonly transform: Transform<AgentEditor>
  readonly reload: () => Promise<void>
}
