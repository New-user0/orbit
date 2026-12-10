import { describe, expect, test, setDefaultTimeout } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Effect, Layer } from "effect"
import { FileAccess } from "@orbit/core/file-access"
import { Location } from "@orbit/core/location"
import { Permission } from "@orbit/core/permission"
import { ProjectTrust } from "@orbit/core/project-trust"
import { Session } from "@orbit/core/session"
import { Tool } from "@orbit/core/tool"
import { AbsolutePath } from "@orbit/core/schema"
import { AppNodeBuilder } from "@orbit/core/effect/app-node-builder"
import { LayerNode } from "@orbit/util/effect/layer-node"
import { location, tempLocationLayer } from "./fixture/location"
import { untrustedProjectNodes } from "./fixture/project-trust"
import { runProgram } from "./fixture/run-program"
import { shortName } from "./fixture/short-name"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import {
  agent,
  answer,
  directoriesDocument,
  layout,
  link,
  nodes,
  replacements,
  seed,
  sessionID,
  type Layout,
} from "./lib/working-directories"
import { CORE_STALL_LIMIT } from "./fixture/runner-stall"

setDefaultTimeout(CORE_STALL_LIMIT)

const invocation = {
  ...toolIdentity,
  sessionID: Session.ID.make("ses_file_access"),
  id: Tool.CallID.make("call-read"),
}
const slash = (file: string) => file.replaceAll("\\", "/")

function provide(requests: Permission.AssertInput[], denied?: string) {
  return Effect.provide(
    AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node]), [
      Location.node.replace(tempLocationLayer),
      Permission.node.replace(
        permissionLayer({
          assert: (input) =>
            Effect.gen(function* () {
              requests.push(input)
              if (input.action === denied)
                yield* new Permission.BlockedError({
                  rules: [],
                  permission: input.action,
                  resources: input.resources,
                })
            }),
        }),
      ),
    ]),
  )
}

describe("FileAccess.authorizeRead", () => {
  it.live("returns an absolute target and preserves invocation identity on the read assertion", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const location = yield* Location.Service
      const target = yield* access.authorizeRead("src/../README.md", invocation)
      const absolute: AbsolutePath = target.absolute

      expect(absolute).toBe(AbsolutePath.make(path.join(location.directory, "README.md")))
      expect(target.externalDirectory).toBeUndefined()
      expect(requests).toEqual([
        {
          action: "Read",
          resources: ["README.md"],
          save: ["*"],
          // The absolute place, which a client shows rather than the path as the input spelled it.
          metadata: { paths: [absolute] },
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        },
      ])
    }).pipe(provide(requests))
  })

  // A device is refused from its resolved path, before the external-directory question and the read rules.
  const devices =
    process.platform === "win32"
      ? [
          "NUL",
          "COM1",
          "AUX",
          "src/con.",
          // Before Windows 11 (build 22000) a name with an extension is the device too.
          ...(Number(os.release().split(".")[2]) >= 22000 ? [] : ["nul.txt", "src/con.txt"]),
        ]
      : ["/dev/zero", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0", "/dev/./urandom", "/dev/pts/0"]
  for (const device of devices)
    it.live(`refuses the device ${device} without asking`, () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const error = yield* access.authorizeRead(device, invocation).pipe(Effect.flip)

        expect(error).toBeInstanceOf(FileAccess.DeviceError)
        expect(error.message).toContain("device or stream")
        if (process.platform === "win32") expect(error.message).toContain("reserved Windows device names")
        expect(requests).toEqual([])
      }).pipe(provide(requests))
    })

  // A device-namespace spelling of a volume is refused as a share spelling is, with its code, not as a device: the list of
  // devices answers for the names it holds, and this is checked before it.
  for (const spelled of [
    "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\x\\f.txt",
    "\\\\.\\Volume{00000000-0000-0000-0000-000000000000}\\x\\f.txt",
  ])
    it.live(`refuses ${spelled} as a share or device spelling without asking`, () => {
      if (process.platform !== "win32") return Effect.void
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const error = yield* (yield* FileAccess.Service).authorizeRead(spelled, invocation).pipe(Effect.flip)
        expect(error).toMatchObject({ code: "file.spelling" })
        expect(requests).toEqual([])
      }).pipe(provide(requests))
    })

  it.live("still authorizes a file whose name only starts like a device", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      yield* access.authorizeRead("console.log", invocation)
      yield* access.authorizeRead("con-notes.md", invocation)

      expect(requests.map((request) => request.action)).toEqual(["Read", "Read"])
    }).pipe(provide(requests))
  })

  it.live("authorizes an external directory before the file's read rules", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const target = yield* access.authorizeRead("../notes.txt", invocation)

      expect(requests).toMatchObject([
        { action: "external_directory", resources: [slash(path.join(path.dirname(target.absolute), "*"))] },
        { action: "Read", resources: [slash(target.absolute)] },
      ])
      for (const request of requests) {
        expect(request).toMatchObject({
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        })
      }
    }).pipe(provide(requests))
  })

  for (const action of ["external_directory", "Read"]) {
    it.live(`propagates ${action} denial without continuing authorization`, () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const access = yield* FileAccess.Service
        const error = yield* access.authorizeRead("../notes.txt", invocation).pipe(Effect.flip)

        expect(error).toBeInstanceOf(Permission.BlockedError)
        expect(requests.map((request) => request.action)).toEqual(
          action === "external_directory" ? ["external_directory"] : ["external_directory", "Read"],
        )
      }).pipe(provide(requests, action))
    })
  }

  it.live("reuses a sibling's directory approval only for the supplied recovery call", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const requested = yield* access.authorizeRead("../report final.txt", invocation)
      const recovered = yield* access.authorizeRead("../report\u202ffinal.txt", invocation, { siblingOf: requested })
      yield* access.authorizeRead("../notes.txt", invocation)

      expect(requests.map((request) => request.action)).toEqual([
        "external_directory",
        "Read",
        "Read",
        "external_directory",
        "Read",
      ])
      expect(requests[2].resources).toEqual([slash(recovered.absolute)])
    }).pipe(provide(requests))
  })

  it.live("checks the external directory for a target that is not a sibling", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const requested = yield* access.authorizeRead("README.md", invocation)
      yield* access.authorizeRead("../notes.txt", invocation, { siblingOf: requested })

      expect(requests.map((request) => request.action)).toEqual(["Read", "external_directory", "Read"])
    }).pipe(provide(requests))
  })

  it.live("batches external resources in first-seen order and preserves broader repository saves", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const external = yield* tmpdirScoped()
      const git = path.join(external.path, "git")
      const hg = path.join(external.path, "hg")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.join(git, ".git"), { recursive: true })
        await fs.mkdir(path.join(git, "nested"))
        await fs.mkdir(path.join(hg, ".hg"), { recursive: true })
        await fs.mkdir(path.join(hg, "nested"))
      })
      const access = yield* FileAccess.Service
      const first = yield* access.resolve({ path: path.join(git, "nested", "a.txt"), kind: "file" })
      const second = yield* access.resolve({ path: path.join(git, "nested", "b.txt"), kind: "file" })
      const third = yield* access.resolve({ path: path.join(hg, "nested", "c.txt"), kind: "file" })
      const internal = yield* access.resolve({ path: "README.md" })
      const metadata = { filepath: first.absolute, parentDir: path.dirname(first.absolute) }

      yield* access.authorizeExternal([first, internal, second, third, first], invocation, metadata)

      expect(requests).toEqual([
        {
          action: "external_directory",
          resources: [slash(path.join(git, "nested", "*")), slash(path.join(hg, "nested", "*"))],
          save: [slash(path.join(git, "*")), slash(path.join(hg, "*"))],
          metadata,
          sessionID: invocation.sessionID,
          agent: invocation.agent,
          source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
        },
      ])

      yield* access.authorizeExternal([internal], invocation)
      expect(requests).toHaveLength(1)
      yield* access.authorizeExternal([second], invocation)
      expect(requests).toHaveLength(2)
      expect(requests[1].resources).toEqual([slash(path.join(git, "nested", "*"))])
      expect(Object.hasOwn(requests[1], "metadata")).toBe(false)
    }).pipe(provide(requests))
  })
})

// The repository ships its links, and a clone recreates them. Until the project is trusted a link in it that leads out
// does not make its target the project's own: reading or writing through one asks first, as for any file outside, where
// the default rules ask about the folder. A junction stands for the link, since it needs no privilege on Windows.
describe("FileAccess in a project that is not trusted", () => {
  const provideProject = (directory: string, requests: Permission.AssertInput[], trusted: boolean) =>
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node, ProjectTrust.node]), [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
        Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => void requests.push(input)) })),
        ...(trusted ? [] : untrustedProjectNodes),
      ]),
    )

  // A project with a file of its own, and a folder inside it that is a link to a folder outside.
  const layout = Effect.gen(function* () {
    const tmp = (yield* tmpdirScoped()).path
    const project = path.join(tmp, "project")
    const outside = path.join(tmp, "outside")
    yield* Effect.promise(async () => {
      await fs.mkdir(project)
      await fs.mkdir(path.join(outside, "sub"), { recursive: true })
      await fs.writeFile(path.join(project, "own.md"), "own")
      await fs.writeFile(path.join(outside, "notes.md"), "outside")
      await fs.symlink(outside, path.join(project, "docs"), "junction")
    })
    return { project, outside }
  })

  it.live(
    "counts a target that a link leads out of the project as outside, with the real folder as the resource",
    () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const { project, outside } = yield* layout
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          const trust = yield* ProjectTrust.Service
          const outsideAt = (target: FileAccess.Target, file: string, directory: string, resource: string) => {
            expect(target.absolute).toBe(AbsolutePath.make(path.join(project, ...file.split("/"))))
            // The place the tool acts on, which a request names: where the link leads, not the link.
            expect(target.place).toBe(AbsolutePath.make(path.join(outside, resource)))
            expect(target.resource).toBe(slash(path.join(outside, resource)))
            expect(target.externalDirectory).toMatchObject({
              action: "external_directory",
              directory: path.join(outside, directory),
              resource: slash(path.join(outside, directory, "*")),
              escaped: true,
            })
          }
          const paths = () =>
            Effect.all([
              access.resolve({ path: "own.md" }),
              access.resolve({ path: "docs/notes.md" }),
              // A file that is not there yet, which a write would create beside the others, and one in a folder that is not.
              access.resolve({ path: "docs/new.txt", kind: "file" }),
              access.resolve({ path: "docs/deeper/new.txt", kind: "file" }),
              access.resolve({ path: "docs/sub", kind: "directory" }),
              access.resolve({ path: "docs" }),
            ])

          const untrusted = yield* paths()
          expect(untrusted[0]).toEqual({
            absolute: AbsolutePath.make(path.join(project, "own.md")),
            place: AbsolutePath.make(path.join(project, "own.md")),
            resource: "own.md",
          })
          outsideAt(untrusted[1], "docs/notes.md", ".", "notes.md")
          outsideAt(untrusted[2], "docs/new.txt", ".", "new.txt")
          outsideAt(untrusted[3], "docs/deeper/new.txt", "deeper", path.join("deeper", "new.txt"))
          outsideAt(untrusted[4], "docs/sub", "sub", "sub")
          outsideAt(untrusted[5], "docs", ".", ".")

          // Trusting the project follows links, and the folder they lead to is still asked about, as the shell asks. The
          // mark that keeps Orbit's own allows from deciding it is for a project that is not trusted.
          yield* trust.grant({ persist: false, via: "test" })
          const trusted = yield* paths()
          expect(trusted[0].externalDirectory).toBeUndefined()
          for (const target of trusted.slice(1)) {
            expect(target.externalDirectory).toBeDefined()
            expect(target.externalDirectory?.escaped).toBeUndefined()
            expect(target.leads).toBe(target.place)
          }
          expect(trusted[1].place).toBe(AbsolutePath.make(path.join(outside, "notes.md")))
          expect(trusted[1].resource).toBe("docs/notes.md")
          yield* trust.revoke()
          expect((yield* paths())[1].externalDirectory).toBeDefined()
        }).pipe(provideProject(project, requests, false))
      })
    },
  )

  // Windows opens `docs.`, `docs ` and the 8.3 name of a link as the link, and a shell or ripgrep given one follows it,
  // while Bun's own `stat` does not find `docs.`. Each spelling is seen as the link, so it is asked about as one.
  ;(process.platform === "win32" ? it.live : it.live.skip)(
    "sees a link through each Windows spelling of its name",
    () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const { project, outside } = yield* layout
        yield* Effect.promise(() => fs.symlink(outside, path.join(project, "linked folder"), "junction"))
        const short = shortName(project, "linked folder")
        expect(short).toEqual(expect.stringContaining("~"))
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          for (const spelling of [
            "linked folder.",
            "linked folder ",
            "linked folder. ",
            "LINKED FOLDER",
            short!,
            `\\\\?\\${path.join(project, "linked folder")}`,
            "docs.",
          ]) {
            const target = yield* access.resolve({ path: spelling, kind: "directory" })
            expect([spelling, target.place, target.externalDirectory?.escaped]).toEqual([spelling, outside, true])
          }
          for (const spelling of ["linked folder.\\notes.md", `${short}\\notes.md`, "docs.\\notes.md"]) {
            const target = yield* access.resolve({ path: spelling })
            expect([spelling, target.place, target.externalDirectory?.escaped]).toEqual([
              spelling,
              path.join(outside, "notes.md"),
              true,
            ])
          }
        }).pipe(provideProject(project, requests, false))
      })
    },
  )

  // The paths a shell command names in its text: only one that a link leads out of the project counts, and nothing about
  // the others is asked or refused, a path outside by name included.
  it.live("names only the paths of a command that a link leads out of the project", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const { project, outside } = yield* layout
      const files = [
        path.join(project, "own.md"),
        path.join(project, "docs", "notes.md"),
        path.join(project, "docs", "new.txt"),
        path.join(outside, "notes.md"),
        path.join(project, "https:", "evil.example"),
      ]
      const escaped = Effect.gen(function* () {
        const access = yield* FileAccess.Service
        return yield* access.escaped(files)
      })
      const untrusted = yield* escaped.pipe(provideProject(project, requests, false))
      expect(untrusted.map((target) => ({ place: target.place, escaped: target.externalDirectory?.escaped }))).toEqual([
        { place: AbsolutePath.make(path.join(outside, "notes.md")), escaped: true },
        { place: AbsolutePath.make(path.join(outside, "new.txt")), escaped: true },
      ])
      const trusted = yield* escaped.pipe(provideProject(project, requests, true))
      expect(trusted).toEqual([])
      expect(requests).toEqual([])
    })
  })

  it.live("asks about the outside folder before a read through a link, and not once the project is trusted", () => {
    const requests: Permission.AssertInput[] = []
    return Effect.gen(function* () {
      const { project, outside } = yield* layout
      yield* Effect.gen(function* () {
        const access = yield* FileAccess.Service
        yield* access.authorizeRead("docs/notes.md", invocation)
        // The folder is marked as one a link leads to, so Orbit's own allows do not decide it (Permission).
        expect(requests).toMatchObject([
          {
            action: "external_directory",
            resources: [slash(path.join(outside, "*"))],
            escaped: [slash(path.join(outside, "*"))],
          },
          { action: "Read", resources: [slash(path.join(outside, "notes.md"))] },
        ])

        yield* access.authorizeExternal([yield* access.resolve({ path: "docs/new.txt", kind: "file" })], invocation)
        expect(requests.at(-1)).toMatchObject({
          action: "external_directory",
          resources: [slash(path.join(outside, "*"))],
          escaped: [slash(path.join(outside, "*"))],
        })

        // The same folder named directly and through the link in one call is still the link's.
        requests.length = 0
        yield* access.authorizeExternal(
          [
            yield* access.resolve({ path: path.join(outside, "notes.md"), kind: "file" }),
            yield* access.resolve({ path: "docs/notes.md", kind: "file" }),
          ],
          invocation,
        )
        expect(requests).toMatchObject([
          { resources: [slash(path.join(outside, "*"))], escaped: [slash(path.join(outside, "*"))] },
        ])
        // A folder named directly carries no mark.
        requests.length = 0
        yield* access.authorizeExternal(
          [yield* access.resolve({ path: path.join(outside, "notes.md"), kind: "file" })],
          invocation,
        )
        expect(requests).toHaveLength(1)
        expect(requests[0]).not.toHaveProperty("escaped")
      }).pipe(provideProject(project, requests, false))

      requests.length = 0
      yield* Effect.gen(function* () {
        const access = yield* FileAccess.Service
        yield* access.authorizeRead("docs/notes.md", invocation)
        // The folder is asked about without the mark, so Orbit's own allows still decide it.
        expect(requests).toMatchObject([
          { action: "external_directory", resources: [slash(path.join(outside, "*"))] },
          { action: "Read", resources: ["docs/notes.md"] },
        ])
        expect(requests[0]).not.toHaveProperty("escaped")
      }).pipe(provideProject(project, requests, true))
    })
  })
})

// Class matrix: what refuses a device is what the target is, not only the name it was given. Spellings of the listed
// devices, a device the list lacks, a pipe, and a link of the repository to a device (decided from the `place` half of
// the check), each in a trusted and in an untrusted project, with nothing asked and the error type DeviceError.
describe.skipIf(process.platform !== "linux")("FileAccess.authorizeRead refuses what is not a file", () => {
  const provideProject = (directory: string, requests: Permission.AssertInput[], trusted: boolean) =>
    Effect.provide(
      AppNodeBuilder.build(LayerNode.group([FileAccess.node, Location.node, ProjectTrust.node]), [
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        ),
        Permission.node.replace(permissionLayer({ assert: (input) => Effect.sync(() => void requests.push(input)) })),
        ...(trusted ? [] : untrustedProjectNodes),
      ]),
    )

  for (const trusted of [true, false])
    it.live(`refuses every spelling, device link and pipe (${trusted ? "trusted" : "untrusted"})`, () => {
      const requests: Permission.AssertInput[] = []
      return Effect.gen(function* () {
        const project = (yield* tmpdirScoped()).path
        yield* Effect.promise(async () => {
          await fs.symlink("/dev/zero", path.join(project, "zero-link"))
          await fs.symlink("/proc/self/fd/0", path.join(project, "fd-link"))
          await fs.symlink("/dev/stdin", path.join(project, "stdin-link"))
          await fs.writeFile(path.join(project, "plain.txt"), "plain")
          const made = await runProgram(["mkfifo", path.join(project, "pipe")])
          expect(made.exitCode).toBe(0)
        })
        const refused = [
          "/proc/thread-self/fd/0",
          `/proc/self/task/${process.pid}/fd/0`,
          `/proc/${process.pid}/task/${process.pid}/fd/0`,
          "/dev/ptmx",
          "zero-link",
          "fd-link",
          "stdin-link",
          "pipe",
        ]
        yield* Effect.gen(function* () {
          const access = yield* FileAccess.Service
          for (const file of refused) {
            const error = yield* access.authorizeRead(file, invocation).pipe(Effect.flip)
            expect(error).toBeInstanceOf(FileAccess.DeviceError)
          }
          expect(requests).toEqual([])
          // A plain file still goes through, so the refusals above are not a broken harness.
          yield* access.authorizeRead("plain.txt", invocation)
          expect(requests.map((request) => request.action)).toEqual(["Read"])
        }).pipe(provideProject(project, requests, trusted))
      })
    })
})

describe("FileAccess.link", () => {
  // A link to the folder that holds it leads above where its path would plainly be: one place nests in the other without
  // being it, so that is a link on the way, inside the project. Only the same place names none.
  it.live("names a link that leads to the folder that holds it, and none for a plain folder", () =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const location = yield* Location.Service
      const docs = path.join(location.directory, "docs")
      yield* Effect.promise(async () => {
        await fs.mkdir(docs)
        await fs.symlink(docs, path.join(docs, "up"), "junction")
      })
      const real = yield* Effect.promise(() => fs.realpath(docs))
      expect(access.link(yield* access.resolve({ path: "docs/up", kind: "directory" }))).toEqual({
        place: AbsolutePath.make(real),
        outside: false,
      })
      expect(access.link(yield* access.resolve({ path: "docs", kind: "directory" }))).toBeUndefined()
    }).pipe(provide([])),
  )

  // m5-link-warning, classes 4 and 6: the value is worked out from what `resolve` found, in memory. A host that does not
  // exist takes seconds to fail when it is looked up, so a quick answer is one that contacted nothing.
  it.live("names a share a link leads to without contacting it", () =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const location = yield* Location.Service
      const absolute = AbsolutePath.make(path.join(location.directory, "net", "a.txt"))
      const share = AbsolutePath.make(
        process.platform === "win32" ? "\\\\orbit-test.invalid\\share\\a.txt" : "//orbit-test.invalid/share/a.txt",
      )
      const before = performance.now()
      expect(access.link({ absolute, place: absolute, leads: share, resource: "net/a.txt" })).toEqual({
        place: share,
        outside: true,
      })
      expect(performance.now() - before).toBeLessThan(100)
    }).pipe(provide([])),
  )

  // Only the same place is no link (class 4): one that holds the spelled place, or is held by it, is not that place.
  it.live("names a link for a place above or below the spelled one, and none for the same place", () =>
    Effect.gen(function* () {
      const access = yield* FileAccess.Service
      const location = yield* Location.Service
      const root = yield* Effect.promise(() => fs.realpath(location.directory))
      const absolute = AbsolutePath.make(path.join(location.directory, "a", "b"))
      const linked = (...parts: string[]) =>
        access.link({ absolute, place: absolute, leads: AbsolutePath.make(path.join(root, ...parts)), resource: "a/b" })
      expect(linked("a", "b")).toBeUndefined()
      for (const parts of [["a"], ["a", "b", "below"], ["other"]])
        expect(linked(...parts)).toEqual({ place: AbsolutePath.make(path.join(root, ...parts)), outside: false })
    }).pipe(provide([])),
  )
})

// permissions-6-p1: a working directory (`additional_directories`) is a folder outside the project that the file tools
// reach without the folder question, as the reference's added directories are. The real Permission stack decides, over a
// config whose flag document names the folder; the question is the one Read and Edit ask (`externalRequest`).
describe("working directories", () => {
  const stack = (l: Layout, directories?: string[]) =>
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group(nodes),
        replacements(l, directories === undefined ? [] : [directoriesDocument("flag", directories)]),
      ),
    )

  // T2, the plan's named test. Mutation: drop the placement of the working allows in `Permission.configured` (the row
  // inside the working directory asks).
  it.live("no external ask inside added dirs", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const file = path.join(l.working, "a.txt")
      const configured = yield* Effect.gen(function* () {
        yield* seed(l)
        const decided = { inside: yield* answer(file), outside: yield* answer(path.join(l.outside, "a.txt")) }
        // The read itself, through the door every reading tool uses: it finishes without a question once the folder
        // question is lifted (the row above), and it would wait for an answer otherwise.
        const access = yield* FileAccess.Service
        if (decided.inside === "allow") yield* access.authorizeRead(file, { ...invocation, sessionID, agent })
        return decided
      }).pipe(stack(l, [l.working]))
      // Control: the same file with no working directory configured is asked about.
      const bare = yield* Effect.gen(function* () {
        yield* seed(l)
        return yield* answer(file)
      }).pipe(stack(l))
      expect({ ...configured, bare }).toEqual({ inside: "allow", outside: "ask", bare: "ask" })
    }),
  )

  // T21 (spec section 3): the reference adds the shell's `PWD` as a working directory when it is a link to the real start
  // folder. Orbit needs no such entry: a path spelled through any link to the session's folder is decided as inside
  // (`anchor`). It pins current behaviour, so it passes on the base. Mutation: remove `anchor` (the alias row asks).
  it.live("a path spelled through a PWD-style link to the session folder is inside", () =>
    Effect.gen(function* () {
      const l = yield* layout
      const alias = path.join(l.root, "alias")
      const sibling = path.join(l.root, "sibling")
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(l.project, "a.txt"), "project")
        await link(l.project, alias)
        await link(l.outside, sibling)
      })
      const decided = yield* Effect.gen(function* () {
        yield* seed(l)
        return {
          alias: yield* answer(path.join(alias, "a.txt")),
          // Control: a link to a folder that is not the session's is asked about.
          sibling: yield* answer(path.join(sibling, "a.txt")),
        }
      }).pipe(stack(l))
      expect(decided).toEqual({ alias: "none", sibling: "ask" })
    }),
  )
})

// A name relative to a drive (`D:x`, `D:`) is read by Windows from the reading process's own folder on that drive, so it
// is read from the folder a door names only when that folder is on the same drive, and on any other it is no name at all
// (class 3). Elsewhere it is a relative name like any other.
describe("FileAccess.resolveNamed", () => {
  test.skipIf(process.platform !== "win32")("reads a drive-relative name only from a folder on that drive", () => {
    const base = "C:\\Users\\proj"
    const rows: [string, string, string | undefined][] = [
      [base, "D:repo", undefined],
      [base, "D:", undefined],
      [base, "d:.", undefined],
      [base, "\\\\?\\D:repo", undefined],
      [base, "\\\\.\\D:repo", undefined],
      ["\\\\server\\share\\proj", "C:repo", undefined],
      [base, "C:repo", "C:\\Users\\proj\\repo"],
      [base, "c:.", "c:\\Users\\proj"],
      ["c:\\Users\\proj", "C:repo", "C:\\Users\\proj\\repo"],
      [base, "D:\\repo", "D:\\repo"],
      [base, "/d/repo", "D:\\repo"],
      [base, "repo", "C:\\Users\\proj\\repo"],
      [base, "\\repo", "C:\\repo"],
    ]
    expect(rows.map(([from, input]) => [from, input, FileAccess.resolveNamed(from, input, "C:\\Users\\u")])).toEqual(
      rows,
    )
  })

  test.skipIf(process.platform === "win32")("reads a drive-like name from the folder, as any relative one", () => {
    expect(FileAccess.resolveNamed("/home/u/proj", "D:repo", "/home/u")).toBe(AbsolutePath.make("/home/u/proj/D:repo"))
  })
})
