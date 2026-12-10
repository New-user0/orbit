import type { Permission } from "@orbit/schema/permission"

/**
 * `PathRules` (`packages/core/src/permission/rules.ts`, permissions-3a-p1 §2.1) as the tests call it. The tests were
 * written before the module, so they load it by name when a test runs: the rows that do not call it run, and the files
 * type-check, without it. Once the module exists, a test may import it directly instead.
 */
export interface PathRules {
  /** Compiles a native Read or Edit rule's pattern, once per pattern. */
  readonly compile: (rule: Permission.Rule) => unknown
  /** Whether a native rule matches one absolute subject. */
  readonly matches: (
    rule: Permission.Rule,
    subject: string,
    folders?: { readonly directory: string; readonly config: string; readonly home: string },
  ) => boolean
  /** The problems of one native path rule (§2.5); none for a rule that applies. */
  readonly lint: (rule: Permission.Rule) => ReadonlyArray<unknown>
  /** A literal rule (`=`) that matches the one absolute path given and nothing else (§2.6). */
  readonly exact: (place: string) => string
}

const MODULE: string = "@orbit/core/permission/rules"

export const pathRules = async (): Promise<PathRules> => (await import(MODULE)).PathRules
