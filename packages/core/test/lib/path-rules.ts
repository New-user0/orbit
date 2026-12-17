import fs from "fs"
import path from "path"
import { Effect, Schedule } from "effect"
import type { Permission as PermissionSchema } from "@orbit/schema/permission"
import { Agent } from "@orbit/core/agent"
import { calls, done, resultOf, type Runner } from "./permission-runner"

// permissions-3a (§4.0): native `Read(…)` and `Edit(…)` rules decided through the runner. No loader writes a native rule
// until permissions-17 lands (its parser yields them and calls `PathRules.lint`), and every door that decodes rules from
// outside the server drops the origin a rule brings (permissions-3 row 21), so a session's own rules can never claim
// `syntax: "native"`. A test therefore hands the rule to the real stack the way a loader of its origin would: a config
// document's, a session's, a saved approval's or a built-in rule goes into the session's agent through the agent
// transform that the config plugin itself uses, and a managed rule goes into the server's managed layer
// (`ManagedPolicy.set`), where the managed settings files put theirs.
// The prompt, the runner, the tools, `FileAccess` and `Permission` are the real ones.

/** A rule in the native syntax, with the origin a loader of that source stamps on it. */
export const native = (
  action: string,
  resource: string,
  effect: PermissionSchema.Effect,
  origin: Omit<PermissionSchema.Origin, "syntax">,
): PermissionSchema.Rule => ({ action, resource, effect, origin: { ...origin, syntax: "native" } })

/** The origin of a rule read from the config document at `document`, in `scope`. */
export const fromDocument = (scope: string, document: string) => ({ source: "config" as const, scope, document })

/** Adds `rules` to the end of the session agent's list, as the config plugin adds a document's rules. */
export const inject = (s: Runner, rules: ReadonlyArray<PermissionSchema.Rule>, agent = "build") =>
  s.inLocation(
    Agent.Service.use((agents) =>
      agents.transform((editor) => editor.update(Agent.ID.make(agent), (item) => void item.permissions.push(...rules))),
    ),
  )

/**
 * Replaces the session agent's list with `keep` of it and `rules` after: a test that needs a Read that no rule decides
 * leaves out the built-in allow of everything, as a plugin may.
 */
export const replace = (
  s: Runner,
  keep: (rule: PermissionSchema.Rule) => boolean,
  rules: ReadonlyArray<PermissionSchema.Rule>,
  agent = "build",
) =>
  s.inLocation(
    Agent.Service.use((agents) =>
      agents.transform((editor) =>
        editor.update(Agent.ID.make(agent), (item) => {
          item.permissions = [...item.permissions.filter(keep), ...rules]
        }),
      ),
    ),
  )

/** Puts `rules` in the managed layer, as the managed settings files' rules are put there. */
export const managed = (s: Runner, rules: ReadonlyArray<PermissionSchema.Rule>) =>
  s.policy.set("file", { statements: [], rules: [...rules] })

/** A path as a `//` rule names it: POSIX form from the filesystem root, the drive as its lower-case letter. */
export const rooted = (place: string) => {
  const posix = place.replaceAll("\\", "/")
  const drive = /^([A-Za-z]):\//.exec(posix)
  return drive ? `//${drive[1]!.toLowerCase()}/${posix.slice(3)}` : `/${posix}`
}

const REFUSED = /"type":"permission\.rejected"/

export interface Call {
  readonly id: string
  readonly name: string
  readonly input: unknown
  /** The token that the call's result holds when it ran (a read). */
  readonly marker?: string
  /** The file that exists once the call ran (a write). */
  readonly wrote?: string
}

/**
 * What became of each call of one step: `ran` (its result holds the marker, or the file it writes exists), `refused`
 * (a rule refused it and no question was asked), `asked` (a question was asked for it; the test turns it down), or the
 * result text for anything else. The calls of one step run together, and turning one down can end its sibling, so a
 * call that is expected to ask goes in a step of its own. A question turned down ends the prompt with no further model
 * request, so the answer that ends a step is not queued with its calls: the model answers any request past the queue
 * with text, and a declined step leaves nothing for the next one.
 */
export const step = (
  s: Runner,
  items: ReadonlyArray<Call>,
  /** Takes what each shell question offered to save, by its call's ID: undefined for one that offers no "always". */
  saves?: Map<string, ReadonlyArray<string> | undefined>,
  questions?: PermissionSchema.Request[],
) =>
  Effect.gen(function* () {
    const before = (yield* s.requests).length
    yield* s.llm.serve(() => done(`done-${before}`))
    yield* s.push(calls(...items.map((item) => ({ id: item.id, name: item.name, input: item.input }))))
    yield* s.sessions.prompt({ sessionID: s.sessionID, text: "go" })
    const asked = new Set<string>()
    const answer = s.permission.forSession(s.sessionID).pipe(
      Effect.flatMap((requests) =>
        Effect.forEach(
          requests,
          (request) => {
            questions?.push(request)
            asked.add(request.source?.id ?? "")
            if (request.action === "Bash") saves?.set(request.source?.id ?? "", request.save)
            return s.permission.reply({ requestID: request.id, reply: "reject" }).pipe(Effect.ignore)
          },
          { discard: true },
        ),
      ),
      Effect.repeat(Schedule.spaced("10 millis")),
      Effect.orDie,
    )
    yield* Effect.raceFirst(s.sessions.wait(s.sessionID).pipe(Effect.timeout("60 seconds"), Effect.orDie), answer)
    const next = (yield* s.requests)[before + 1]
    return Object.fromEntries(
      items.map((item) => {
        const text = resultOf(next, item.id) ?? ""
        if (asked.has(item.id)) return [item.id, "asked"]
        if (item.marker !== undefined ? text.includes(item.marker) : item.wrote !== undefined && fs.existsSync(item.wrote))
          return [item.id, "ran"]
        if (REFUSED.test(text)) return [item.id, "refused"]
        return [item.id, `other: ${text.slice(0, 300)}`]
      }),
    ) as Record<string, string>
  })

/** A Read call of `file` whose result holds `marker` when it ran. */
export const read = (id: string, file: string, marker: string): Call => ({
  id,
  name: "Read",
  input: { file_path: file },
  marker,
})

/** A Write call that makes `file`. */
export const write = (id: string, file: string): Call => ({
  id,
  name: "Write",
  input: { file_path: file, content: "written\n" },
  wrote: file,
})

/** The token a file holds: made of its root-relative name, written in hex so no character of a name is quoted. */
export const token = (name: string) => `TOKEN${Buffer.from(name).toString("hex")}`

/** `Setup.files` for `names` (relative to the root), each holding its token. */
export const tokenFiles = (names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, `${token(name)}\n`]))

/** A Read call of the file `name` (relative to `root`) that ran when its result holds the file's token. */
export const readAt = (id: string, root: string, name: string) => read(id, path.join(root, name), token(name))
