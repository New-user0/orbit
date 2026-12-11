import { describe, expect, setDefaultTimeout, test } from "bun:test"
import path from "path"
import { Effect, Layer } from "effect"
import type { Permission } from "@orbit/schema/permission"
import { CompatNames } from "@orbit/compat/names"
import { PermissionMatch } from "@orbit/core/permission/match"
import { PathRules } from "@orbit/core/permission/rules"
import { testEffect } from "../lib/effect"
import {
  fromDocument,
  inject,
  managed,
  native,
  read,
  readAt,
  replace,
  rooted,
  step,
  token,
  tokenFiles,
  write,
} from "../lib/path-rules"
import { resultOf, rule, runner } from "../lib/permission-runner"
import { CORE_STALL_LIMIT } from "../fixture/runner-stall"

// permissions-3a-p1 (§2a A, §4.0 P0 to P9, §5 tests 1 to 8): native `Read(…)` and `Edit(…)` rules follow `.gitignore`
// rules (the `ignore` library, default options), anchored by the document they come from, ignoring case on every
// platform; a deny or an ask matches any subject of a request, an allow only the place; an Edit allow also allows a Read
// that no Read deny or ask decided. Every row but the `exact` rows drives the runner: a prompt admitted through
// `Session.prompt`, the real `SessionRunner`, tools, `FileAccess` and `Permission`, and a scripted model that makes the
// calls. Each file holds its own token, so a call that ran is told from one that was refused or asked by its result. How
// a native rule reaches the stack before permissions-17's parser lands is in `../lib/path-rules.ts`.
//
// On the base no family decides a native rule, so it is matched as a legacy wildcard: `*` crosses `/`, a pattern is
// anchored at both ends against the resource and its absolute form, `\` is a separator, brackets are literal, and case is
// ignored on Windows only. The rows that fail there say why.

const it = testEffect(Layer.empty)

// Each test starts a server over a new git repository.
setDefaultTimeout(CORE_STALL_LIMIT)

// The session's own rule that lets a read outside the project go without the folder question, so that only the Read and
// Edit rules decide it.
const outside = [rule("external_directory", "*", "allow")]

// Whether a rule is the built-in allow of everything, which a test that needs an undecided Read leaves out.
const everything = (item: Permission.Rule) => item.action === "*" && item.resource === "*" && item.effect === "allow"

describe("permissions-3a test 1: `*.env` matches at any depth (P0, P2)", () => {
  // P0, the oracle: with no path rule the built-in `.env` ask decides, as it does today.
  it.live("control: with no path rule a read of a/.env asks (P0)", () =>
    Effect.gen(function* () {
      const s = yield* runner({ files: tokenFiles(["repo/a/.env"]) })
      expect(yield* step(s, [readAt("env", s.root, "repo/a/.env")])).toEqual({ env: "asked" })
    }),
  )

  // P2. The base's wildcard already lets `*` cross `/`, so this row holds there too; it pins the plan's named behaviour
  // for the matcher this task builds. Mutation: compile with matchBase off (prefix `/` to a floating pattern); the
  // deeper rows then read.
  it.live("a native Read(*.env) deny refuses .env, a/.env and a/b/c/.env, and not a.env.example (P2)", () =>
    Effect.gen(function* () {
      const names = ["repo/.env", "repo/a/.env", "repo/a/b/c/.env", "repo/a.env.example"]
      const s = yield* runner({ files: tokenFiles(names) })
      yield* inject(s, [native("Read", "*.env", "deny", fromDocument("user", path.join(s.config, "orbit.json")))])
      expect(
        yield* step(
          s,
          names.map((name, index) => readAt(`r${index}`, s.root, name)),
        ),
      ).toEqual({
        r0: "refused",
        r1: "refused",
        r2: "refused",
        r3: "ran",
      })
    }),
  )

  // P1: rules are read at each check, so a deny that arrives between two steps refuses the second step's read, and the
  // first step's result stays in the history the model is sent. The file is written anew between the steps, so the
  // second read is a read of new text and not the note that the text is unchanged. `notes/**` is `notes` once its `/**`
  // is trimmed, which has no slash inside and so matches a `notes` folder at any depth: on the base the wildcard is
  // anchored at the resource's start and the second read runs.
  it.live("a deny written between steps refuses the next step's read and leaves the first step's result (P1)", () =>
    Effect.gen(function* () {
      const file = "repo/deep/notes/a.txt"
      const s = yield* runner({ files: tokenFiles([file]) })
      expect(yield* step(s, [readAt("first", s.root, file)])).toEqual({ first: "ran" })
      yield* inject(s, [native("Read", "notes/**", "deny", fromDocument("user", path.join(s.config, "orbit.json")))])
      yield* Effect.promise(() => Bun.write(path.join(s.root, file), "SECOND TOKEN\n"))
      expect(yield* step(s, [read("second", path.join(s.root, file), "SECOND TOKEN")])).toEqual({ second: "refused" })
      expect(resultOf((yield* s.requests).at(-1), "first")).toContain(token(file))
    }),
  )
})

describe("permissions-3a test 2: anchors (P3)", () => {
  // §2.2: `/x` is relative to the folder of the rule's origin, `//x` to the filesystem root, `~/x` to home, and a pattern
  // with no leading `/` to the session folder, with the depth rules of a `.gitignore`. The session starts in `repo/pkg`,
  // so the folder that holds the project document's `.orbit` folder (`repo`), Orbit's config folder (`cfg`) and the
  // settings file's folder (`flag`) all differ from it. Each row has a file inside its root that its deny refuses and one
  // outside that it does not.
  //
  // On the base no inside file is refused: a wildcard `/x` never matches a resource, and `//`, `~/` and a floating name
  // are taken as written. Mutation: anchor `/x` at the session folder for every origin; the project, local, user and
  // settings-file rows then fail both ways.
  // The origin a project agent or mode file's rules carry: the file under `repo`.
  const agentFile = (root: string, ...parts: string[]) => ({
    source: "agent" as const,
    scope: "project",
    document: path.join(root, "repo", ...parts),
  })
  type Row = {
    readonly name: string
    readonly origin: (root: string) => Omit<Permission.Origin, "syntax">
    readonly pattern: (root: string) => string
    readonly inside: string
    readonly outside: string
    readonly managed?: true
  }
  const rows: ReadonlyArray<Row> = [
    {
      name: "a project document: the folder that holds its .orbit folder",
      origin: (root) => fromDocument("project", path.join(root, "repo", ".orbit", "orbit.json")),
      pattern: () => "/t-project.txt",
      inside: "repo/t-project.txt",
      outside: "repo/pkg/t-project.txt",
    },
    // An agent or mode file is a document of its own (config/plugin/agent-file.ts), and its rules are stamped with the
    // file. Mutation: take the holder of the file's own folder (`.orbit/agents`); these four rows then fail inside.
    {
      name: "a project agent file: the folder that holds the .orbit folder of its agents folder",
      origin: (root) => agentFile(root, ".orbit", "agents", "x.md"),
      pattern: () => "/t-agent.txt",
      inside: "repo/t-agent.txt",
      outside: "repo/pkg/t-agent.txt",
    },
    {
      name: "a project agent file in a folder of its agents folder",
      origin: (root) => agentFile(root, ".orbit", "agents", "team", "y.md"),
      pattern: () => "/t-team.txt",
      inside: "repo/t-team.txt",
      outside: "repo/pkg/t-team.txt",
    },
    {
      name: "a project mode file",
      origin: (root) => agentFile(root, ".orbit", "modes", "m.md"),
      pattern: () => "/t-mode.txt",
      inside: "repo/t-mode.txt",
      outside: "repo/pkg/t-mode.txt",
    },
    {
      name: "a project agent file in another product's folder",
      origin: (root) => agentFile(root, CompatNames.vendor.directory, "agents", "z.md"),
      pattern: () => "/t-compat.txt",
      inside: "repo/t-compat.txt",
      outside: "repo/pkg/t-compat.txt",
    },
    {
      name: "a local document: the folder that holds it",
      origin: (root) => fromDocument("local", path.join(root, "repo", "orbit.local.json")),
      pattern: () => "/t-local.txt",
      inside: "repo/t-local.txt",
      outside: "repo/pkg/t-local.txt",
    },
    {
      name: "the person's document: Orbit's config folder",
      origin: (root) => fromDocument("user", path.join(root, "cfg", "orbit.json")),
      pattern: () => "/t-user.txt",
      inside: "cfg/t-user.txt",
      outside: "repo/pkg/t-user.txt",
    },
    {
      name: "an ORBIT_CONFIG or --settings file: its folder",
      origin: (root) => fromDocument("flag", path.join(root, "flag", "settings.json")),
      pattern: () => "/t-flag.txt",
      inside: "flag/t-flag.txt",
      outside: "repo/pkg/t-flag.txt",
    },
    {
      name: "inline config: the session folder",
      // A document with no file is named by its place in the load (`origin` in config/plugin/agent.ts).
      origin: () => fromDocument("flag", "(flag document 4)"),
      pattern: () => "/t-inline.txt",
      inside: "repo/pkg/t-inline.txt",
      outside: "repo/t-inline.txt",
    },
    {
      name: "a managed rule: the session folder",
      origin: () => ({ source: "managed" }),
      pattern: () => "/t-managed.txt",
      inside: "repo/pkg/t-managed.txt",
      outside: "repo/t-managed.txt",
      managed: true,
    },
    {
      name: "a session rule: the session folder",
      origin: () => ({ source: "session" }),
      pattern: () => "/t-session.txt",
      inside: "repo/pkg/t-session.txt",
      outside: "repo/t-session.txt",
    },
    {
      name: "a saved approval: the session folder",
      origin: () => ({ source: "saved" }),
      pattern: () => "/t-saved.txt",
      inside: "repo/pkg/t-saved.txt",
      outside: "repo/t-saved.txt",
    },
    {
      name: "a built-in rule: the session folder",
      origin: () => ({ source: "builtin" }),
      pattern: () => "/t-builtin.txt",
      inside: "repo/pkg/t-builtin.txt",
      outside: "repo/t-builtin.txt",
    },
    {
      name: "// is the filesystem root, whatever the document",
      origin: (root) => fromDocument("project", path.join(root, "repo", ".orbit", "orbit.json")),
      pattern: (root) => rooted(path.join(root, "abs", "t-abs.txt")),
      inside: "abs/t-abs.txt",
      outside: "repo/pkg/abs/t-abs.txt",
    },
    {
      name: "~/ is home, whatever the document",
      origin: (root) => fromDocument("project", path.join(root, "repo", ".orbit", "orbit.json")),
      pattern: () => "~/t-home.txt",
      inside: "home/t-home.txt",
      outside: "repo/pkg/t-home.txt",
    },
    {
      name: "a floating name is the session folder's, at any depth, and nothing outside it",
      origin: (root) => fromDocument("project", path.join(root, "repo", ".orbit", "orbit.json")),
      pattern: () => "t-float.txt",
      inside: "repo/pkg/deep/t-float.txt",
      outside: "repo/t-float.txt",
    },
  ]

  it.live("each anchor matches inside its root and nothing outside it", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        directory: "repo/pkg",
        config: "cfg",
        permissions: outside,
        files: {
          "repo/.orbit/orbit.json": "{}",
          "repo/orbit.local.json": "{}",
          "flag/settings.json": "{}",
          ...tokenFiles(rows.flatMap((row) => [row.inside, row.outside])),
        },
      })
      const ruleOf = (row: Row) => native("Read", row.pattern(s.root), "deny", row.origin(s.root))
      yield* inject(s, rows.filter((row) => !row.managed).map(ruleOf))
      yield* managed(s, rows.filter((row) => row.managed).map(ruleOf))
      const outcomes = yield* step(
        s,
        rows.flatMap((row, index) => [
          readAt(`in${index}`, s.root, row.inside),
          readAt(`out${index}`, s.root, row.outside),
        ]),
      )
      expect(
        rows.map((row, index) => ({ row: row.name, inside: outcomes[`in${index}`], outside: outcomes[`out${index}`] })),
      ).toEqual(rows.map((row) => ({ row: row.name, inside: "refused", outside: "ran" })))
    }),
  )
})

describe("permissions-3a: a // rule of a drive on Windows (coordinator decision of 9 Dec, after review round 4)", () => {
  // As the reference reads `//c/<rest>`, `C:\` is the root and `<rest>` a `.gitignore` pattern from it: one name floats
  // at any depth of the drive, a leading `/` after the drive anchors it at the drive's root, and a pattern with a `/`
  // inside is anchored there. Each row's deny names the drive the test folder is on. Mutation: read `//c/` as the
  // root's folder `c` (round 3); the floating row then runs.
  const windows = process.platform === "win32" ? it.live : it.live.skip
  windows("a name after //<drive>/ floats below the drive; //<drive>//name is the top of the drive", () =>
    Effect.gen(function* () {
      const names = [
        "repo/pkg/deep/t-drive.txt",
        "repo/pkg/deep/t-top.txt",
        "repo/pkg/t-anchored.txt",
        "repo/t-anchored.txt",
      ]
      const s = yield* runner({ directory: "repo/pkg", permissions: outside, files: tokenFiles(names) })
      const drive = s.root.slice(0, 1).toLowerCase()
      // `repo/pkg/t-anchored.txt` from the drive's root, written with `/` inside, as the reference anchors it.
      const anchored = rooted(path.join(s.root, "repo", "pkg", "t-anchored.txt"))
      yield* inject(
        s,
        [`//${drive}/t-drive.txt`, `//${drive}//t-top.txt`, anchored].map((pattern) =>
          native("Read", pattern, "deny", { source: "session" }),
        ),
      )
      expect(
        yield* step(
          s,
          names.map((name, index) => readAt(`r${index}`, s.root, name)),
        ),
      ).toEqual({
        r0: "refused",
        r1: "ran",
        r2: "refused",
        r3: "ran",
      })
    }),
  )
})

describe("permissions-3a test 3: a trailing /** and a leading ./ (P4)", () => {
  // §2.2, D3: `dir/**` is `dir` once its `/**` is trimmed, so it covers the folder itself, what is below it, and, having
  // no slash inside, a folder of that name at any depth. `./x.txt` is `x.txt`. On the base the wildcard `dir/**` takes
  // only what is below `repo/dir`, and `./x.txt` matches nothing.
  it.live("a trailing /** covers the folder and below; ./x is x", () =>
    Effect.gen(function* () {
      const names = [
        "repo/dir/f.txt",
        "repo/other/dir/g.txt",
        "repo/dirx/h.txt",
        "repo/x.txt",
        "repo/sub/x.txt",
        "repo/x.txt.bak",
      ]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* inject(s, [native("Read", "dir/**", "deny", user), native("Read", "./x.txt", "deny", user)])
      const outcomes = yield* step(s, [
        // A read of a folder lists it, so its result holds the name of the file inside.
        read("folder", path.join(s.root, "repo", "dir"), "f.txt"),
        ...names.map((name, index) => readAt(`r${index}`, s.root, name)),
      ])
      expect(outcomes).toEqual({
        folder: "refused",
        r0: "refused",
        r1: "refused",
        r2: "ran",
        r3: "refused",
        r4: "refused",
        r5: "ran",
      })
    }),
  )
})

describe("permissions-3a test 4: case is ignored on every platform (P5, FU-M3-063)", () => {
  // D2: native and legacy path rules ignore case on every platform, for Read, Edit and external_directory. The home folder
  // holds folders whose names are the rules' in upper case. On the base a native `~/` rule matches nothing anywhere, and
  // a legacy rule ignores case on Windows only, so on Linux and macOS every row reads or writes. Mutation: restore the
  // win32-only flag; the legacy rows then fail on Linux.
  it.live("native and legacy Read, Edit and external_directory rules match another case of the name", () =>
    Effect.gen(function* () {
      const names = [
        "home/.SSH/id",
        "home/.KEYS/id",
        "home/.EXT/id",
        "home/.EDITS/keep",
        "home/.EDITS2/keep",
        "home/plain/id",
      ]
      const s = yield* runner({
        files: tokenFiles(names),
        permissions: outside,
        user: {
          permissions: [
            rule("Read", "~/.keys/*", "deny"),
            rule("Edit", "~/.edits2/*", "deny"),
            rule("external_directory", "~/.ext/*", "deny"),
          ],
        },
      })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* inject(s, [native("Read", "~/.ssh/**", "deny", user), native("Edit", "~/.edits/**", "deny", user)])
      expect(
        yield* step(s, [
          readAt("nativeRead", s.root, "home/.SSH/id"),
          readAt("legacyRead", s.root, "home/.KEYS/id"),
          readAt("legacyFolder", s.root, "home/.EXT/id"),
          write("nativeEdit", path.join(s.root, "home", ".EDITS", "new.txt")),
          write("legacyEdit", path.join(s.root, "home", ".EDITS2", "new.txt")),
          readAt("control", s.root, "home/plain/id"),
        ]),
      ).toEqual({
        nativeRead: "refused",
        legacyRead: "refused",
        legacyFolder: "refused",
        nativeEdit: "refused",
        legacyEdit: "refused",
        control: "ran",
      })
    }),
  )
})

describe("permissions-3a test 5: # and brackets mean what the library means (P6)", () => {
  // §1.2: `\#a` is the name `#a`, and `[!x]` is a class whose members are `!` and `x`. On the base `\` is a separator and
  // brackets are literal, so neither deny matches and every read runs.
  it.live("\\#a matches #a; [!x] matches ! and x and not a", () =>
    Effect.gen(function* () {
      const names = ["repo/#a", "repo/!", "repo/x", "repo/a"]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* inject(s, [native("Read", "\\#a", "deny", user), native("Read", "[!x]", "deny", user)])
      expect(
        yield* step(
          s,
          names.map((name, index) => readAt(`r${index}`, s.root, name)),
        ),
      ).toEqual({
        r0: "refused",
        r1: "refused",
        r2: "refused",
        r3: "ran",
      })
    }),
  )
})

describe("permissions-3a: a ! rule takes back an earlier match of its list (§1.2, coordinator decision of 9 Dec)", () => {
  // The rules of one list with one action, effect and anchor are one `.gitignore` file, so a later `!p` takes back what
  // an earlier rule matched for `p`, as the reference's one `ignore` instance per root does. On the code before this, each
  // rule matched alone and a `!` rule matched nothing: the allow then allowed `src/secret.txt`, and the deny refused
  // `.env.example`. Mutation: drop the rules after a rule from its match (`later`); both exception rows then fail.
  it.live("an allow with a ! exception asks for the exception and allows the rest", () =>
    Effect.gen(function* () {
      const names = ["repo/src/a.txt", "repo/src/secret.txt"]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* replace(s, (item) => !everything(item), [
        native("Read", "src/*", "allow", user),
        native("Read", "!src/secret.txt", "allow", user),
      ])
      expect(yield* step(s, [readAt("control", s.root, "repo/src/a.txt")])).toEqual({ control: "ran" })
      expect(yield* step(s, [readAt("exception", s.root, "repo/src/secret.txt")])).toEqual({ exception: "asked" })
    }),
  )

  it.live("a deny with a ! exception reads the exception and refuses the rest", () =>
    Effect.gen(function* () {
      const names = ["repo/.env.example", "repo/.env.local"]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* inject(s, [native("Read", ".env*", "deny", user), native("Read", "!.env.example", "deny", user)])
      expect(
        yield* step(s, [
          readAt("exception", s.root, "repo/.env.example"),
          readAt("control", s.root, "repo/.env.local"),
        ]),
      ).toEqual({ exception: "ran", control: "refused" })
    }),
  )
})

describe("permissions-3a test 6: deny and ask see leads, allow sees only the place (P7)", () => {
  // §2.3, D4. `repo/lnk` is a link (a junction on Windows) to `outside/d`, so a read of `repo/lnk/x` leads to
  // `outside/d/x`. The rules for the real place are written with `//`.
  it.live(
    "a deny for the place a link leads to refuses the read; an allow for the link does not lift the lead's ask",
    () =>
      Effect.gen(function* () {
        const s = yield* runner({
          permissions: outside,
          files: tokenFiles(["outside/d/deny.txt", "outside/d/ask.txt", "outside/d/plain.txt"]),
          links: { "repo/lnk": "outside/d" },
        })
        const user = fromDocument("user", path.join(s.config, "orbit.json"))
        const real = (name: string) => rooted(path.join(s.root, "outside", "d", name))
        yield* inject(s, [
          native("Read", real("deny.txt"), "deny", user),
          native("Read", real("ask.txt"), "ask", user),
          native("Read", "lnk/ask.txt", "allow", user),
        ])
        // On the base the `//` rules match nothing, so both reads run.
        const lnk = (name: string) => read(name, path.join(s.root, "repo", "lnk", name), token(`outside/d/${name}`))
        expect(yield* step(s, [lnk("deny.txt"), lnk("plain.txt")])).toEqual({
          "deny.txt": "refused",
          "plain.txt": "ran",
        })
        expect(yield* step(s, [lnk("ask.txt")])).toEqual({ "ask.txt": "asked" })
      }),
  )

  // A lead is matched with the Location's folders, so a rule anchored to one of them decides it too: the link leads into
  // the home folder, and a `~/` deny of the place it leads to refuses the read by the link. Mutation: match the leads
  // without the folders (in `verdict` or in `strictest`); the `~/` rule then matches no lead and the read runs.
  it.live("an anchored deny for the place a link leads to refuses the read by the link", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        permissions: outside,
        files: tokenFiles(["home/d/deny.txt", "home/d/plain.txt"]),
        links: { "repo/lnk": "home/d" },
      })
      yield* inject(s, [
        native("Read", "~/d/deny.txt", "deny", fromDocument("user", path.join(s.config, "orbit.json"))),
      ])
      const lnk = (name: string) => read(name, path.join(s.root, "repo", "lnk", name), token(`home/d/${name}`))
      expect(yield* step(s, [lnk("deny.txt"), lnk("plain.txt")])).toEqual({ "deny.txt": "refused", "plain.txt": "ran" })
    }),
  )

  // An allow written for the place a link leads to does not allow a read by the link's spelling: with no allow of
  // everything the read by the link is asked, while a read by the real path is allowed. Mutation: pass leads to allow;
  // the read by the link then runs. On the base the `//` allow matches nothing, so the real-path read asks.
  it.live("an allow for the place a link leads to does not allow the read by the link", () =>
    Effect.gen(function* () {
      const s = yield* runner({
        permissions: outside,
        files: tokenFiles(["outside/d/lead.txt"]),
        links: { "repo/lnk": "outside/d" },
      })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      yield* replace(s, (item) => !everything(item), [
        native("Read", rooted(path.join(s.root, "outside", "d", "lead.txt")), "allow", user),
      ])
      expect(yield* step(s, [readAt("real", s.root, "outside/d/lead.txt")])).toEqual({ real: "ran" })
      expect(
        yield* step(s, [read("link", path.join(s.root, "repo", "lnk", "lead.txt"), token("outside/d/lead.txt"))]),
      ).toEqual({ link: "asked" })
    }),
  )
})

describe("permissions-3a test 7: an Edit allow also allows a Read (P8, P9)", () => {
  // §2a A step 5, D5. The session's agent has no allow of everything, so a Read that no rule decides is asked. An
  // `Edit(src/**)` allow then allows a read in `src` with no question, after every Read deny and Read ask was looked at,
  // so it lifts neither. On the base an Edit rule never decides a Read, so the read of `src/a.txt` asks. Mutation: check
  // the Edit allow before the Read ask; the ask row then runs.
  it.live("an Edit allow also allows a Read, and does not lift a Read deny or ask", () =>
    Effect.gen(function* () {
      const names = ["repo/src/a.txt", "repo/src/secret.txt", "repo/src/asked.txt", "repo/lib/b.txt"]
      const s = yield* runner({ files: tokenFiles(names) })
      const user = fromDocument("user", path.join(s.config, "orbit.json"))
      const project = fromDocument("project", path.join(s.repo, "orbit.json"))
      yield* replace(s, (item) => !everything(item), [
        native("Edit", "src/**", "allow", user),
        native("Read", "src/secret.txt", "deny", project),
        native("Read", "src/asked.txt", "ask", project),
      ])
      // One call a step: on the base the first read is asked, and turning it down could end a sibling.
      expect(yield* step(s, [readAt("allowed", s.root, "repo/src/a.txt")])).toEqual({ allowed: "ran" })
      expect(yield* step(s, [readAt("denied", s.root, "repo/src/secret.txt")])).toEqual({ denied: "refused" })
      expect(yield* step(s, [readAt("asked", s.root, "repo/src/asked.txt")])).toEqual({ asked: "asked" })
      // Control: outside the Edit allow a read is still asked.
      expect(yield* step(s, [readAt("control", s.root, "repo/lib/b.txt")])).toEqual({ control: "asked" })
    }),
  )
})

describe("permissions-3a: a rule over the budget (coordinator decision of 9 Dec, after review round 5, class 7)", () => {
  // A pattern whose expression holds a choice, a group or a repeat that the person wrote is never run, since nothing
  // bounds its work per character: `secret.txt\\|x` is the name `secret.txt\` or any text that ends in `x`, and
  // `x\\|src/a.txt` is a path from `x\` or any text that ends in `src/a.txt`. Lint reports each (rules-lint.test.ts), and
  // it stays in its list with one of three outcomes, each a row here through a Read: an allow is not applied; a deny asks
  // for every Read instead of denying; a deny before it still denies. The first rows leave out the built-in allow of
  // everything. On the code before this round each pattern ran: the allow let `src/a.txt` read, and the deny matched
  // neither `secret.txt` nor `lib/b.txt`, which read. Mutations: run the pattern (`bounded` always true; the allow and
  // deny rows fail); match an allow over the budget (the allow row reads); give back the deny as it is (the deny rows
  // refuse); ask without looking at the rules before it (the "before" row asks).
  it.live(
    "an allow over the budget is not applied, a deny asks for every Read, and a deny before it still denies",
    () =>
      Effect.gen(function* () {
        const names = ["repo/src/a.txt", "repo/lib/b.txt", "repo/secret.txt"]
        const s = yield* runner({ files: tokenFiles(names) })
        const user = fromDocument("user", path.join(s.config, "orbit.json"))
        const written = (item: Permission.Rule) => item.origin?.syntax !== "native"
        // Control: the same allow without the choice reads.
        yield* replace(s, (item) => written(item) && !everything(item), [native("Read", "src/a.txt", "allow", user)])
        expect(yield* step(s, [readAt("control", s.root, "repo/src/a.txt")])).toEqual({ control: "ran" })
        yield* replace(s, (item) => written(item) && !everything(item), [
          native("Read", "x\\\\|src/a.txt", "allow", user),
        ])
        expect(yield* step(s, [readAt("allow", s.root, "repo/src/a.txt")])).toEqual({ allow: "asked" })
        yield* replace(s, written, [native("Read", "secret.txt\\\\|x", "deny", user)])
        expect(yield* step(s, [readAt("deny", s.root, "repo/lib/b.txt")])).toEqual({ deny: "asked" })
        expect(yield* step(s, [readAt("named", s.root, "repo/secret.txt")])).toEqual({ named: "asked" })
        yield* replace(s, written, [
          native("Read", "secret.txt", "deny", user),
          native("Read", "secret.txt\\\\|x", "deny", user),
        ])
        expect(yield* step(s, [readAt("before", s.root, "repo/secret.txt")])).toEqual({ before: "refused" })
        expect(yield* step(s, [readAt("after", s.root, "repo/lib/b.txt")])).toEqual({ after: "asked" })
      }),
  )
})

describe("permissions-3a test 8: exact matches only its own path (§2.6, §4.4)", () => {
  // Coordinator decision of 10 Dec (after review round 9, class 8): `exact` writes a literal rule, `=` and the place as
  // the matcher reads a path from the root, which `PathRules` compares with a subject code unit by code unit, case folded
  // as the pattern engine folds it; no glob parser reads it, so no character of a name makes it match more. Each row
  // decides through `PermissionMatch.last`, the matcher every rule list is decided with, a saved allow of the name; the
  // rows are a pure function's and run without a session (§5), and permissions-13-p1 drives `exact` through a reply.
  // Mutation for every row here: read a literal as a pattern (no `LITERAL` branch in `build`); its own name then matches
  // nothing, since `=/…` is a name below the session folder.
  const base = path.resolve("/orbit-exact")
  const folders = { directory: path.join(base, "repo"), config: path.join(base, "cfg"), home: path.join(base, "home") }
  const posix = process.platform !== "win32"
  const allowed = (pattern: string, subject: string) =>
    PermissionMatch.last("Read", [subject], [native("Read", pattern, "allow", { source: "saved" })], folders)
      ?.effect === "allow"
  // Every character `\s` matches: a tab, the line breaks, a space, a no-break space, a byte order mark and the others.
  const whitespace = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((char) =>
    /\s/.test(char),
  )
  // Each character a glob engine reads as more than itself, and each whitespace character, at the start, in the middle
  // and at the end of a name. On POSIX a name holds a backslash; on Windows it is a separator, so it is left out there.
  const special = [..."*?[]{}!#.()$^+|", ...(posix ? ["\\"] : []), ...whitespace]
  // A title in printable ASCII, so each row is told apart in the report.
  const shown = (name: string) =>
    JSON.stringify(name.replace(/[^\x21-\x7e]/g, (char) => `<${char.charCodeAt(0).toString(16).padStart(4, "0")}>`))
  const places = (char: string) => [`${char}ab`, `a${char}b`, `ab${char}`]
  for (const char of special)
    test(`exact of a name with ${shown(char)} at its start, middle and end matches the name and no sibling`, () => {
      expect(
        places(char).map((name) => {
          const saved = PathRules.exact(path.join(base, name))
          return {
            name: shown(name),
            own: allowed(saved, path.join(base, name)),
            // The name with that character replaced, and without it.
            replaced: allowed(saved, path.join(base, name.replace(char, "x"))),
            dropped: allowed(saved, path.join(base, name.replace(char, "") || "y")),
            lint: PathRules.lint(native("Read", saved, "allow", { source: "saved" })),
          }
        }),
      ).toEqual(
        places(char).map((name) => ({ name: shown(name), own: true, replaced: false, dropped: false, lint: [] })),
      )
    })

  // The reviewer's cases: a backslash before `.` (round 9), and a name or a folder that ends in `*` (round 8), each with
  // the sibling a glob of it matched. A name is matched whatever its case, as every path rule is (test 4).
  test("the reviewer's names match themselves and not the sibling a glob of them matched", () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ...(posix ? ([["p\\.", "p\\e"]] as const) : []),
      ["notes*", "notes-secret.txt"],
      ["*", path.join(".ssh", "id_rsa")],
      ["a**", "a*b"],
      ["st*r", "stXr"],
      ["q?m", "qXm"],
      ["[a]", "a"],
    ]
    expect(
      rows.map(([name, sibling]) => {
        const saved = PathRules.exact(path.join(base, name))
        return [
          name,
          allowed(saved, path.join(base, name)),
          allowed(saved, path.join(base, name.toUpperCase())),
          allowed(saved, path.join(base, sibling)),
        ]
      }),
    ).toEqual(rows.map(([name]) => [name, true, true, false]))
  })

  // A folder is saved as `exact(folder) + "/"`: the folder and what is in it, and not a sibling a glob of its name
  // matched. Mutation: match a folder literal at its own level only (no `slice(0, -1)` in `Gitignore.literal`); the
  // `itself` cells then fail.
  test("a folder saved as exact(folder) + / covers itself and what is in it, and not a sibling folder", () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ["[d]", "d"],
      ["d*", "docs"],
      ["d*", "d"],
      ["d**", "d*x"],
      ["d\t", "d"],
      ["d ", "d"],
      ["d﻿", "d"],
    ]
    expect(
      rows.map(([name, sibling]) => {
        const saved = `${PathRules.exact(path.join(base, name))}/`
        return {
          name: shown(name),
          itself: allowed(saved, path.join(base, name)),
          inside: allowed(saved, path.join(base, name, "f", "g")),
          sibling: allowed(saved, path.join(base, sibling, "f")),
          lint: PathRules.lint(native("Read", saved, "allow", { source: "saved" })),
        }
      }),
    ).toEqual(rows.map(([name]) => ({ name: shown(name), itself: true, inside: true, sibling: false, lint: [] })))
  })

  // The round trip, for 1,000 generated names of one to three parts drawn from the whole range of code units (ASCII with
  // every special character, whitespace, Latin-1, CJK, astral pairs and lone halves, combining marks, and the characters
  // whose case folds apart from their look), each with 20 neighbours: a character put in, taken out or replaced by one
  // that folds with no other. `exact(n)` matches `n`, lints clean, and matches none of its neighbours. Mutations: compare
  // without folding (`Gitignore.fold` returning its text: the case cell of the reviewer's row fails); compare only the
  // start of the subject (a neighbour with a character put in at the end then matches).
  test("exact round-trips 1,000 generated names and matches none of 20 neighbours of each", () => {
    const state = { seed: 0x3a7e }
    const random = (bound: number) => {
      state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
      return state.seed % bound
    }
    const ranges: ReadonlyArray<readonly [number, number]> = [
      [0x21, 0x7f],
      [0x20, 0x21],
      [0xa0, 0x100],
      [0x300, 0x370],
      [0x370, 0x500],
      [0x4e00, 0x9fff],
      [0xd800, 0xe000],
      [0x2000, 0x2030],
      [0xfeff, 0xff00],
    ]
    const folding = ["İ", "ı", "ß", "ſ", "ǅ", "K", "µ", "Σ", "ς", "😀"]
    const char = () => {
      if (random(6) === 0) return folding[random(folding.length)]!
      if (random(3) === 0) return special[random(special.length)]!
      const range = ranges[random(ranges.length)]!
      return String.fromCharCode(range[0] + random(range[1] - range[0]))
    }
    // A part: never empty, `.` or `..`, and holding no separator of the platform.
    const part = () => {
      const text = Array.from({ length: 1 + random(12) }, char)
        .join("")
        .replace(posix ? /\// : /[\\/]/g, "_")
      return /^\.{1,2}$/.test(text) ? `${text}_` : text
    }
    // Characters that fold with no other code unit and are no separator, for the neighbours.
    const plain = ["0", "7", "-", "_", "=", "~", "文", "字", "€"]
    const neighbours = (name: string) =>
      Array.from({ length: 20 }, () => {
        const at = random(name.length + 1)
        const kind = random(3)
        if (kind === 0) return `${name.slice(0, at)}${plain[random(plain.length)]}${name.slice(at)}`
        const where = Math.min(at, name.length - 1)
        if (kind === 1 && name.length > 1) return `${name.slice(0, where)}${name.slice(where + 1)}`
        const other = plain.filter((each) => each !== name[where])
        return `${name.slice(0, where)}${other[random(other.length)]}${name.slice(where + 1)}`
      })
    const failures = Array.from({ length: 1_000 }, () => Array.from({ length: 1 + random(3) }, part)).flatMap(
      (parts) => {
        const name = parts.join("/")
        const place = path.join(base, ...parts)
        const saved = PathRules.exact(place)
        const lint = PathRules.lint(native("Read", saved, "allow", { source: "saved" }))
        // A neighbour is changed in its last part, so it names another place below the same folders.
        const wrong = neighbours(parts.at(-1)!)
          .map((last) => path.join(base, ...parts.slice(0, -1), last))
          .filter((neighbour) => allowed(saved, neighbour))
        return allowed(saved, place) && lint.length === 0 && wrong.length === 0
          ? []
          : [{ name: shown(name), own: allowed(saved, place), lint, wrong: wrong.map(shown) }]
      },
    )
    expect(failures.slice(0, 5)).toEqual([])
  })
})
