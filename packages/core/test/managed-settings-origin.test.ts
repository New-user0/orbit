import { describe, expect, test } from "bun:test"
import { ManagedSettings } from "@orbit/core/managed-settings"

// `ManagedSettings.withOrigin` is the one conversion a managed file (`ManagedSettings.read`) and a person's document or
// agent entry (`ConfigAgentPlugin`) give their rules, so a native rule of either is matched as the same native rule.
// Each rule takes the loader's origin and keeps only its syntax: a mark, a scope or a source it claims is dropped
// (class 8). The production paths are pinned in `permission/managed-precedence.test.ts` (managed files) and
// `config/permission-lists.test.ts` (documents and agent entries). Mutations: keep the claimed origin (`{ ...rule }`
// over `Permission.stamp`): the claimed mark and source survive; drop the native branch: the native rule reads as legacy.
describe("ManagedSettings.withOrigin", () => {
  const origin = { source: "config", scope: "user", document: "/home/me/.config/orbit/orbit.json" } as const

  test("each rule takes the loader's origin, keeping only the native syntax it is written in", () => {
    expect(
      ManagedSettings.withOrigin(
        [
          { action: "bash", resource: "echo held:*", effect: "deny", origin: { source: "managed", syntax: "native" } },
          { action: "read", resource: "*", effect: "allow", origin: { source: "builtin", mark: "own-folder" } },
          { action: "edit", resource: "*.env", effect: "ask" },
          { action: "glob", resource: "*", effect: "allow", origin: { source: "session", syntax: "legacy" } },
        ],
        origin,
      ),
    ).toEqual([
      { action: "bash", resource: "echo held:*", effect: "deny", origin: { ...origin, syntax: "native" } },
      { action: "read", resource: "*", effect: "allow", origin },
      { action: "edit", resource: "*.env", effect: "ask", origin },
      { action: "glob", resource: "*", effect: "allow", origin },
    ])
  })
})
