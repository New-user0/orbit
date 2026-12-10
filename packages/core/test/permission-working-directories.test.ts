import { describe, expect, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, type Types } from "effect"
import { Agent } from "@orbit/core/agent"
import { FileAccess } from "@orbit/core/file-access"
import { AgentPlugin } from "@orbit/core/plugin/agent"
import { WorkspaceTrust } from "@orbit/core/workspace-trust"
import { it } from "./lib/effect"
import { insertSession } from "./lib/session-row"
import {
  answer,
  ask,
  directoriesDocument,
  folderQuestion,
  layout,
  link,
  provide,
  seed,
  sessionID,
  slash,
} from "./lib/working-directories"
import { agentHost, host } from "./plugin/host"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

// permissions-6-p1, class 4: the allow that a working directory places decides only a place whose every real place is in
// the real folder, as the memory and scratchpad allows do, and it sits before the person's own rules, so their deny and
// ask inside it still decide (the reference checks deny and ask rules before the working set).

describe("the allow of a working directory", () => {
  // T7. A link inside the working directory that points out of it is asked about where it leads: the request carries the
  // real folder, and the allow of the working directory does not decide it. A dangling link and a file not yet made
  // below an outward link are asked about too. Mutation: drop the `heldFolders` check in `decide.contained` (the
  // three outward rows allow).
  it.live("a link inside a working directory that points out is asked about where it leads", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const gone = path.join(l.root, "gone")
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(l.outside, "secret"), "SECRET")
        await fs.mkdir(path.join(l.working, "sub"))
        await fs.writeFile(path.join(l.working, "sub", "a.txt"), "sub")
        await fs.mkdir(gone)
        await link(l.outside, path.join(l.working, "out"))
        await link(path.join(l.working, "sub"), path.join(l.working, "inner"))
        await link(gone, path.join(l.working, "dangling"))
        await fs.rmdir(gone)
      })
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        const outward = yield* folderQuestion(path.join(l.working, "out", "secret"))
        return {
          outward: outward.effect,
          // The question carries the folder the link leads to, which a rule written for that folder meets.
          leads: Object.values(outward.request?.leads ?? {}).flat(),
          dangling: yield* answer(path.join(l.working, "dangling", "new.txt")),
          "not yet made": yield* answer(path.join(l.working, "out", "new.txt")),
          // Control: a link inside the working directory to a folder inside it is the working directory's.
          inward: yield* answer(path.join(l.working, "inner", "a.txt")),
          plain: yield* answer(path.join(l.working, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({
        outward: "ask",
        leads: [`${slash(l.outside)}/*`],
        dangling: "ask",
        "not yet made": "ask",
        inward: "allow",
        plain: "allow",
      })
    }),
  )

  // Added by the builder of permissions-6-p1. With the built-in folder question, the lead of an outward link asks
  // anyway, so the rows above pass with or without the real-folder check of the placed allow. Here the place the link
  // leads to has an allow of the person's: it decides that place named as it is, and, as any allow written for where a
  // link leads (permissions-23), it does not lift the link's spelling inside the working directory, so only the check
  // keeps the working directory's allow from deciding it. Mutation: drop the `heldFolders` check in `decide.contained`
  // (the link row allows).
  it.live("an allow for where a link leads does not carry a working directory's allow out", () =>
    Effect.gen(function* () {
      const l = yield* layout
      yield* Effect.promise(() => link(l.outside, path.join(l.working, "out")))
      const decided = yield* Effect.gen(function* () {
        yield* seed(l, [{ action: "external_directory", resource: `${slash(l.outside)}/*`, effect: "allow" }])
        return {
          link: yield* answer(path.join(l.working, "out", "a.txt")),
          // Control: the place itself, named as it is, is the person's to allow, and is.
          place: yield* answer(path.join(l.outside, "a.txt")),
          plain: yield* answer(path.join(l.working, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({ link: "ask", place: "allow", plain: "allow" })
    }),
  )

  // Added by the test gate of permissions-6-p1 (class 4). An entry that names a working directory through a link places
  // an allow for each name of it: a file named through the link, as the entry names it, and the same file named where it
  // really is. Control: a folder outside it is asked about. Mutation: place the allow for the real folder alone (the link
  // row asks).
  it.live("a working directory named through a link decides a file named either way", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const alias = path.join(l.root, "alias")
      yield* Effect.promise(() => link(l.working, alias))
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          link: yield* answer(path.join(alias, "a.txt")),
          real: yield* answer(path.join(l.working, "a.txt")),
          outside: yield* answer(path.join(l.outside, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [alias])]))
      expect(decided).toEqual({ link: "allow", real: "allow", outside: "ask" })
    }),
  )

  // Added by fix round 1 of permissions-6-p1 (spec 2.3). Explore keeps the `external_directory` allows of the agent it
  // is made from, so it reads a file in a working directory with no question; a file outside it is asked about.
  // Mutation: leave the copied `external_directory` allows out of Explore's rules (the working row asks).
  it.live("Explore reads in a working directory with no question", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const explore = Agent.ID.make("explore")
      const decided = yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        // The plugin edits the agent itself, as the server's plugin host lets it, so the marks of Orbit's own rules stay
        // on the rules it copies.
        yield* AgentPlugin.Plugin.effect(
          host({
            agent: {
              ...agentHost(agents),
              transform: (callback) =>
                agents.transform((editor) =>
                  callback({
                    list: () => editor.list() as Types.DeepMutable<Agent.Info>[],
                    get: (id) => editor.get(Agent.ID.make(id)) as Types.DeepMutable<Agent.Info> | undefined,
                    default: (id) => editor.default(id === undefined ? undefined : Agent.ID.make(id)),
                    update: (id, update) => editor.update(Agent.ID.make(id), update),
                    remove: (id) => editor.remove(Agent.ID.make(id)),
                  }),
                ),
            },
          }),
        )
        yield* insertSession({ id: sessionID, directory: l.project, agent: explore })
        const access = yield* FileAccess.Service
        const read = (file: string) =>
          Effect.gen(function* () {
            const request = access.externalRequest([yield* access.resolve({ path: file })], {
              sessionID,
              agent: explore,
            })
            return request === undefined ? "none" : yield* ask(request)
          })
        return {
          working: yield* read(path.join(l.working, "a.txt")),
          outside: yield* read(path.join(l.outside, "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({ working: "allow", outside: "ask" })
    }),
  )

  // Spec 2.3: the placed allows are Orbit's own, so they never decide a place that a link of an untrusted project leads
  // out to (`escaped`), even when it leads into a working directory. Trust-first keeps such a session from starting; this
  // row keeps the rule pinned. Control: the same link in a trusted project is decided by where it leads, the working
  // directory. Mutation: let the placed allows decide an escaped resource (the untrusted row allows).
  it.live("a link of an untrusted project into a working directory is still asked about", () =>
    Effect.gen(function* () {
      const l = yield* layout
      yield* Effect.promise(() => link(l.working, path.join(l.project, "to-working")))
      const file = path.join(l.project, "to-working", "a.txt")
      const decide = Effect.gen(function* () {
        yield* seed(l)
        return yield* answer(file)
      })
      const entries = [directoriesDocument("user", [l.working])]
      expect({
        untrusted: yield* decide.pipe(
          provide(l, entries, [WorkspaceTrust.node.replace(WorkspaceTrust.configured({ implicit: false }))]),
        ),
        trusted: yield* decide.pipe(provide(l, entries)),
      }).toEqual({ untrusted: "ask", trusted: "allow" })
    }),
  )

  // T10. The person's deny and ask for a folder inside a working directory come after its allow, so they still decide.
  // Control: a folder of it with no rule of theirs is allowed. Mutation: place the working allows after the config rules
  // (the deny and the ask are lifted).
  it.live("a person's deny and ask inside a working directory still decide", () =>
    Effect.gen(function* () {
      const l = yield* layout
      yield* Effect.promise(() =>
        Promise.all(["secret", "private", "open"].map((name) => fs.mkdir(path.join(l.working, name)))),
      )
      const file = (name: string) => path.join(l.working, name, "a.txt")
      const rows = Effect.gen(function* () {
        return {
          secret: yield* answer(file("secret")),
          private: yield* answer(file("private")),
          open: yield* answer(file("open")),
        }
      })
      const entries = [directoriesDocument("user", [l.working])]
      const ruled = yield* Effect.gen(function* () {
        yield* seed(l, [
          { action: "external_directory", resource: `${slash(path.join(l.working, "secret"))}/*`, effect: "deny" },
          { action: "external_directory", resource: `${slash(path.join(l.working, "private"))}/*`, effect: "ask" },
        ])
        return yield* rows
      }).pipe(provide(l, entries))
      const bare = yield* Effect.gen(function* () {
        yield* seed(l)
        return yield* rows
      }).pipe(provide(l, entries))
      expect({ ruled, bare }).toEqual({
        ruled: { secret: "deny", private: "ask", open: "allow" },
        bare: { secret: "allow", private: "allow", open: "allow" },
      })
    }),
  )
})

// Added by fix round 2 of permissions-6-p1 (class 4, the place side). Outside Windows `\` is a character of a name, so
// `working\x` is a folder beside the working directory `working`, not one inside it. The placed allow is a wildcard,
// which reads `\` as a separator, so the place a question names must be in the real folder too, and the question must
// keep the name as it is. Rows: a file in an existing sibling `working\x`, and a new file under a sibling `working\y`
// not made yet, whose folder question is about that folder itself. Control: `working/x/a.txt` is allowed. Mutations:
// check only the leads in `decide.contained` (both sibling rows allow), or slash a resource outside Windows in
// `FileAccess` (both sibling rows allow, and the resource reads `working/x/*`).
describe.skipIf(process.platform === "win32")("a folder beside a working directory named with a backslash", () => {
  it.live("is asked about, as a folder outside every working directory", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const sibling = `${l.working}\\x`
      yield* Effect.promise(async () => {
        await fs.mkdir(sibling)
        await fs.writeFile(path.join(sibling, "a.txt"), "beside")
        await fs.mkdir(path.join(l.working, "x"))
        await fs.writeFile(path.join(l.working, "x", "a.txt"), "inside")
      })
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        const existing = yield* folderQuestion(path.join(sibling, "a.txt"))
        return {
          existing: existing.effect,
          // The question names the sibling as it is, not as the folder `x` inside the working directory.
          resources: existing.request?.resources,
          "not yet made": yield* answer(path.join(`${l.working}\\y`, "new.txt")),
          inside: yield* answer(path.join(l.working, "x", "a.txt")),
        }
      }).pipe(provide(l, [directoriesDocument("user", [l.working])]))
      expect(decided).toEqual({
        existing: "ask",
        resources: [`${sibling}/*`],
        "not yet made": "ask",
        inside: "allow",
      })
    }),
  )
})
