# Untrusted repositories

Orbit starts in whatever folder it is pointed at, and a cloned repository chooses every file in that folder: its config,
its `.orbit` directory, its links, its workflow and suite files, its run store and the names of all of them. This page
is the checklist for any change that reads such files, runs commands, makes network requests, prints text that came from
a file or changes how the `orb` binary is built. The one-line rules are in [AGENTS.md](../AGENTS.md) under "Untrusted
Repositories". This page holds the reasons, the helpers, the tests and the review questions behind them.

It comes from the first milestone (M1), which made project config, plugins, commands, workflows and the compiled binary
hold back what a folder supplies until the folder is trusted. It did not close every hole, and [Known gaps](#known-gaps)
lists the ones that are left. Its reviews and audits had found 160 distinct defects by the time the compiled binary's
dependency lookups were last fixed (the esprima fix): one blocker, 36 majors, 114 minors and nine holes that no review
had caught first. The review of that fix then found a second blocker, an executable looked up in the working folder,
and closing it turned up two more members of the same class (class 10). The review of this page then found a third
blocker in that class, a bare name's `.exe` that Bun's own spawn finds in the working folder, which no test had planted.
Those four are not in the counts. 131 of the 160 fall into the fifteen classes below, including the first blocker and
most of the majors, and most classes came back in a new place after their first fix. Writing the rule once for the whole
class costs less than finding the next instance in review.

**The promise.** Until a person trusts a folder, no file that the folder supplies may run code, spend their money, reach
the network, carry a file of theirs to a model provider or change which of their rules apply. A change that breaks one
of these on a default path is a defect, whatever else it adds. Since trust-first Orbit keeps it as the reference does:
it reads nothing a folder supplies, and starts no work there, until the folder is trusted. Every door of class 12
refuses an untrusted folder, the server refuses work there with `UntrustedFolderError`, and `Config` reads no project
source of it. Each place where the promise does not hold yet is in [Known gaps](#known-gaps), and a change must not
widen one. What users see of this is in [upgrading](upgrading.md), under "Nothing in a folder loads or runs until you
trust it".

Words used here:

- **Surface:** a place where Orbit reads, imports, runs or prints something that a repository supplied.
- **Gate:** the check that stops a surface until its folder is trusted.
- **Trusted:** decided for one folder, by a stored grant (`orb trust`, the terminal UI), by a grant that lasts until the
  server restarts, or because the server trusts every folder without a grant (`ORBIT_TRUST_PROJECT=1` on a private or
  foreground server, `trust: { implicit: true }` in an SDK host). A grant for a folder covers every folder below it, as
  the reference's walk up the parents does, except a grant for the home directory or a filesystem root, which covers
  that folder alone. The walk goes up the folder's real path, case-folded on Windows, and a status names the folder
  whose grant applies as `granted`. `WorkspaceTrust` keeps the decisions and `ProjectTrust` answers for a Location's
  project.
- **Held back:** what an untrusted folder's files would have contributed. `ProjectTrust.status` lists it per file with
  its kinds (`Trust.Kind`).
- **Holder:** the folder whose decision covers a file. For config it is the project's canonical root, wherever in the
  project's folders the file sits (`standing()` in `packages/core/src/config.ts`). Nothing above the project's root is
  read (D7), so no config has a holder of its own above it. `ConfigTrust.holder` names the folder around a config
  container (`repo/sub/.orbit` gives `repo/sub`), which `standing()` uses only to place a source in the project's folders:
  a grant for that folder changes nothing.

How to use the page:

- **Implementing.** Find which of the five triggers your change touches: it reads project files, runs commands, makes
  network requests, prints text from a file, or changes the build. Add each new surface to the inventory below, apply
  the rules of every class it touches, and walk the [Review checklist](#review-checklist) before you open the PR.
- **Reviewing.** Walk the Review checklist. A finding in a class that this page already names is a finding against the
  page too: with the fix, add the question that would have caught it.
- **Planning.** Copy each "Ask early" line into the spec of the task it fits. A decision in the milestone plan that says
  "build now" goes into the checklist of the task that owns it.

The classes, by the number that the checklist cites:

1. [Code runs from the project folder before, or without, a trust check](#1-code-runs-from-the-project-folder-before-or-without-a-trust-check)
2. [Data files that carry commands, approvals or agent choices](#2-data-files-that-carry-commands-approvals-or-agent-choices)
3. [Trust is bound to the wrong folder or identity](#3-trust-is-bound-to-the-wrong-folder-or-identity)
4. [Containment is judged by name instead of real path](#4-containment-is-judged-by-name-instead-of-real-path)
5. [Names and IDs from untrusted stores become paths, refs or titles](#5-names-and-ids-from-untrusted-stores-become-paths-refs-or-titles)
6. [Network egress: URL forms, redirects, address spellings, rebinding and lookup failures](#6-network-egress-url-forms-redirects-address-spellings-rebinding-and-lookup-failures)
7. [Failing open, and dropping silently](#7-failing-open-and-dropping-silently)
8. [Permission widening through agent, mode, default, scope-order and approval-display choices](#8-permission-widening-through-agent-mode-default-scope-order-and-approval-display-choices)
9. [Terminal control characters in printed or stored text](#9-terminal-control-characters-in-printed-or-stored-text)
10. [The process resolves names from the folder it starts in](#10-the-process-resolves-names-from-the-folder-it-starts-in)
11. [Parsers whose engines evaluate content](#11-parsers-whose-engines-evaluate-content)
12. [Entry points and process boundaries each need the gate](#12-entry-points-and-process-boundaries-each-need-the-gate)
13. [Failure and decline paths are not carried end to end](#13-failure-and-decline-paths-are-not-carried-end-to-end)
14. [Tests, gates and allowlists that do not check what they claim](#14-tests-gates-and-allowlists-that-do-not-check-what-they-claim)
15. [Docs, comments and PR text that outrun the code](#15-docs-comments-and-pr-text-that-outrun-the-code)

PR numbers are this repository's: #14 is workspace trust, #15 and #16 the trust gates for project files (#15's commits
were re-landed as #16), #18 the trust API and `orb trust`, #19 and #20 the terminal UI's trust dialog and plugin gate,
#21 and #22 the M1 verification fixes, #13 the vendor gate, and #1 to #12 the first wave of tasks (CI, permissions, Code
Mode, hooks, compat).

## Where each surface is gated

Every place that Orbit reads, imports, runs or prints something a repository supplied, and what stops it while the
folder is untrusted. A change that adds a surface adds an entry here, and a line to the reader list in the header of
`packages/core/src/config/trust.ts`, which is the same inventory seen from the file readers.

**Server** (`packages/core`):

- `InstructionNotes.add` (`packages/core/src/instruction-notes.ts`, served at `POST /api/location/instructions/note`)
  appends a bullet to the project or local instruction file, so it writes into the folder a repository supplied. It reads
  only the one file it is about to append to, and only after the checks. A candidate that is a link to a network share is found by reading links only (`LinkShare.of`); it counts as there, is
  never resolved, statted or read, is listed as not enabled and is refused as `outside`, trusted or not. A candidate whose place cannot be
  followed (a loop of links, or a `resolve` that fails) is found when `resolve` fails, is listed the same way and is refused
  (proof: the "cannot be resolved" rows of `test/instruction-notes.test.ts`; removing the `catchCause` fails them). The target is the file the loader reads in that
  scope (the loader's own exclusion, `ProjectTrust.reachable` and wide-project link filters, in the loader's order; the link
  filter is `ConfigInstructionFile.leadsOut`, shared with the loader, and a file it drops is listed as not enabled and
  refused as `outside`; proof: the "a project at the home folder" rows of `test/instruction-notes.test.ts`, which need
  links and so run on Linux or with Developer Mode), asked of the spelling the
  walk builds, never of a real path alone. While the project is untrusted, `ProjectTrust.escapes` and `reachable` on that
  spelling refuse a file that leads outside (a link to a file, a dangling link) as
  `outside`, before any write and again under the file's lock (a link swapped in between); the GET listing reports such a
  file, and one that `instructions_exclude` drops, as not enabled, by its spelled name. A note for a file that
  `instructions_exclude` drops is `excluded`, with no second file made beside it. A new `ORBIT.local.md` is kept out of git
  through the repository's own `info/exclude` only, and only for a Location whose project is a git one, asked at the project
  root the Location resolved and never by walking up (a Mercurial project nested in a repository gets no step, and no git
  process starts for it): `GitLayout.locate` must report `verified` (the nine forged layouts of `git-forged.ts` get no line
  and at most one log line), `info` and `exclude` must not be links (an `exclude` that links to a file outside the git
  directory, or dangles, gets no line and one warning, trusted or not, with a plain file as the control: the "when
  info/exclude is" rows; mutation: dropping the `exclude` term of the link check fails the four link rows), the exclude file's folder must
  stay inside the verified common directory, and no git process starts while the folder is untrusted (the "already
  ignored" question is asked of git, with fsmonitor off, only once it is trusted). A failure of that step is logged and
  keeps the note. The text is the person's own and is not filtered; an import token in it meets the import gate when the
  file loads. A link at the file's own place that cannot be read through (a dangling one) is never created through,
  trusted or not: `wx` on Windows makes the file the link points at, so a link there counts as something present and the
  note is refused as `outside` (proof: "never creates through a dangling link at the file's place, in a trusted
  project"; dropping the `readLink` check fails it). Proof: `test/instruction-notes.test.ts`,
  `server/test/instruction-note.test.ts`.
- `MemoryListing` (`packages/core/src/memory/listing.ts`, served at `GET` and `POST /api/location/memory`) lists what
  `/memory` shows and makes one listed row. Both routes ask `requireTrusted()` before the service runs (classes 1, 12;
  proof: "refuses both routes in a folder that is not trusted, and makes nothing" in
  `server/test/location-memory.test.ts`, with `implicit: false` and a trusted control). The listing reads nothing new: the
  files are `InstructionDiscovery.status()` after a rescan (the start-up list, so no nested file loaded on demand and no
  conditional rule), the user and project rows come from `InstructionNotes.targets` (a target that did not load is never
  resolved, since it may be a link to a share), and the folders are the values `MemoryStore`, `MemoryTeam.current` and
  `MemoryAgent.folder` already checked; an agent whose folder is refused is left out (class 7). A folder's `exists` is a
  `stat` of its real path after `LinkShare.blocked` (class 6). `ensure` takes a target, never a place: a `file` must be a
  path the status lists now and is refused unless it is still a regular file at that very place (`realPath` gives the
  same path); `scope` is `InstructionNotes.ensure` for user or project, so `/memory` and a `#` note pick the same file
  (class 3); `memory`, `team` and `agent` are re-derived from those services (an agent id must be one `Agent.list` holds
  with a memory scope and that `ConfigAgent.isName` accepts) and anything else is `unknown`, so no client string is
  joined into a path (class 5). A folder is asked about a share, made at its checked real path and checked afterwards
  (`realPath` names the same place and `stat` says directory), so a file or a link planted there is `refused` (class 4);
  a make that fails for any reason but something already being there (a permission, a read-only volume) is a write
  failure, not a refusal (class 7; proof: "answers a memory folder that cannot be made as a write failure, not a
  refusal").
  `InstructionNotes.ensure` asks the note's `outside` question once, before the file's lock, and answers an existing file
  at its real path, as the loader reads it (proof: "refuses a root file that leads outside an untrusted project, and
  answers the real file once trusted"). For a missing file it takes the lock and creates the file empty with the same
  link-aware exclusive create as `add`, which never creates through a link at the file's place, even a dangling one
  (proof: "never creates through a dangling link at the file's place, in a trusted project"). The real-path check after
  the create then answers the file it made, or one that appeared meanwhile, only at a real path inside the target's folder
  (proof: "ensure creates and returns the file a note would be added to, and add then appends to it" and "keeps a file
  that appears while ensure waits for its lock, and does not claim to have created it"), and refuses as `outside` a link
  out that was swapped in after the question (class 4; proof: "refuses a link to a file outside that appears while ensure
  waits for its lock"). It never changes an existing file. Refusals reach clients as `InvalidRequestError` (field `target`, kind the reason) and a
  file or folder that cannot be made as `ServiceUnavailableError` for `memory` (class 13). Proof: `test/memory-listing.test.ts`
  (each row of the class matrix: listing order and roles, folders while memory and team memory are on, refused agents,
  links and a planted file at each root, a share with the recorded file system, the dangling project file, targets the
  listing does not hold), `test/instruction-notes.test.ts` ("ensure" rows), `server/test/location-memory.test.ts`.
- The instruction loader's `outside` warning (`packages/core/src/config/plugin/instruction.ts`): a walk file or a rule
  that is a link and is left out for leading outside is named in `InstructionDiscovery.status()` by the spelling the walk
  built; a plain file left out is not named. Like every warning it never reaches the model. Proof: "warns about a walk
  file and a rule that a wide project leaves out for leading outside" in `test/instruction-discovery.test.ts`.
- `system_prompt_file` in `PromptConfigPlugin` (`packages/core/src/plugin/prompt-config.ts`) reads a UTF-8 file into
  `system[0]` of each request of the main thread, so `ConfigTrust` withholds the key (kind `settings`) from an untrusted
  project or local document, and the gate is the config's own, at each request. The loader also refuses, for every
  document, a target that `LinkShare.isShare` names (two separators: `\\host\share`, `//host/share`, `\\?\UNC\`; or a
  rooted `\??\` NT spelling such as `\??\UNC\`, also behind a dot segment such as `\x\..\??\UNC\`: the predicate tests
  the spelling as written and as normalized), before any file system call, and a path that reaches a share through a
  link (`LinkShare.blocked`; pinned by the link test in `test/plugin/prompt-config.test.ts`). The same predicate answers
  for `{file:}` reach and `ConfigTrust.inside`, and `test/link-share.test.ts` pins each NT
  spelling against `of`, `ofSync`, `blocked` and `scan` with no file system call. `PromptConfigPlugin.promptKeys` reads
  `system_prompt`, `append_system_prompt` and `system_prompt_file` only from documents of scope user (or no scope), flag
  and managed, so a project, local or remote document never supplies them, trusted or not, and nothing ranks against
  the person's value. `system_prompt` and `append_system_prompt` stay `inert` in `ConfigTrust` for that reason, as
  `compatibility` does: withholding them would list `settings` in the trust prompt for keys a grant never applies. The
  core rules follow a replacement. `SessionContext.select` also asks `PromptConfigPlugin.replaces` for the default-prompt
  gate (class 3), once per selection, and hands that one value to the memory guide and the tool-results section; the
  door itself is unchanged and `test/session-context-layout.test.ts` ("carries the section wherever the default prompt
  goes") pins the one read and the share rows through `select`. A drive letter mapped to a share is not detected (follow-up). Proof: the scope table
  in `test/plugin/prompt-config.test.ts` ("system prompt keys by scope"), `test/config/trust.test.ts`,
  `test/config/config-trust.test.ts`. The same text can arrive as `agents.<id>.system`, because an agent with a prompt
  of its own makes the session skip the person's `system_prompt`. `ConfigAgentPlugin` therefore ignores `system`, `description` (the text of the agent listing) and `initial_prompt` from
  a document of a folder that is not trusted, and records no `source` from it, when the agent is not the folder's
  alone: it exists already, or a trusted document or agent file names it. That second test is made before any entry
  is applied, because the flag scope (`--agents`, `--settings`, `ORBIT_CONFIG`, `ORBIT_CONFIG_CONTENT`) and the managed
  document rank after the project, so an agent only they define does not exist yet when the project's entry comes up;
  an agent file of such a folder for one of those names is skipped whole. An agent that only the folder defines keeps
  its prompt. Trust status cannot tell the two apart, so `ConfigTrust` reports `system`, `description`, plain
  `initial_prompt` and `disallowed_tools` of an `orbit.json` agent entry as `permissions` (the stricter answer, as for
  the files under `agents/`), the trust question opens for such a folder, and the plugin logs one line for each entry it
  holds back. Proof: the "lists orbit.json for agent" rows of `test/project-trust.test.ts`; for the scope order, the
  flag and managed rows (an `orbit.json` entry and an `agents/` file) of `test/config/agent-untrusted-system.test.ts`
  and "an agent the person defines in a scope above the project" in `test/project-trust.test.ts`, over the real loader.
- `language` and `output_style` in the config: text that steers every reply (a reply language, a named style whose file
  is looked up by name). The last entry wins, so a project's value would outrank the person's own. `ConfigTrust`
  withholds both (kind `settings`) from an untrusted project or local document, the person's value stays in force, and
  the project's applies after the folder is trusted. Proof: the `language` and `output_style` rows of
  `test/config/trust.test.ts`.
- `additional_directories` in the config, read by `WorkingDirectories` (`packages/core/src/working-directories.ts`):
  folders outside the project that the file tools and the shell reach without the folder question, so a clone that
  could name one could add the home folder (class 8). Trust-first reads no document of an untrusted folder, and
  `ConfigTrust` classifies the key `withhold("permissions")` for any document it sanitizes; a foreign settings file's
  `additionalDirectories` arrives as the key in that file's own document, with its scope, which is what trust decides
  on. Each entry's spelling, as written and as it resolves from the session folder, is checked before the disk is read:
  a share or device spelling and a name with `*` or `?` (outside Windows also `\`, which the placed allow reads as a
  separator) are refused; then the entry is followed with `ProjectTrust.leads`, and one whose links do not end, lead to a
  share or lead to a folder whose name holds one of those characters is refused (class 4). A missing folder is skipped
  with a debug line, a file with a warning, and one bad entry costs only itself (class 7). `Permission` places an allow for each working directory, as
  named and as it really is, which decides a place only when every lead of it is in the real folder, so a link inside
  one that points out is asked about where it leads; the allows are Orbit's own, so they never decide where a link of an
  untrusted project leads out to, and they sit before the person's rules, so a deny or ask of theirs inside one still
  decides. Proof: "additional_directories under workspace trust" in `test/config/config-trust.test.ts` (T1),
  "maps additionalDirectories to additional_directories with the file's scope" in `packages/compat/test/settings.test.ts`
  (T3), `test/working-directories.test.ts` (T4, T6, T8, T9, T18 and the builder rows),
  `test/permission-working-directories.test.ts` (T7, T10, the linked entry and the Explore row),
  `test/shell-guard-working-directories.test.ts` (T11), the backslash sibling rows of both (outside Windows a place in
  `wd\x` beside a working directory `wd` is asked about: `FileAccess` keeps a `\` in a resource outside Windows, and a
  placed allow needs a place with no lead to be in the real folder too), "recovers list items for additional_directories" in
  `test/config/normalization.test.ts` and "no external ask inside added dirs" in `test/file-access.test.ts` (T2).
- A top-level session's own working directories (`Session.Info.directories`, written by `WorkingDirectories.set` as
  `session.directories.updated`): no folder supplies them; only a door of the person or of trusted code sets them, and
  in this release that is `@orbit/core` alone. A set checks every entry as a config entry is checked (a share or device
  spelling and a wildcard name, `\` outside Windows included, are refused before that entry reads the disk, and where
  its links lead is checked after) and refuses the whole list on one bad entry, writing nothing (class 4, class 7). A
  set named on a subagent writes its top-level session's list, which every session of the family reads at each check,
  and a fork starts with none (class 3). An import drops the list, since an imported file is as untrusted as a clone
  (classes 5 and 8). Proof: `test/working-directories.test.ts` "set refuses share, device and wildcard entries before
  any disk access" (an `FSUtil` spy), "set: failure matrix of an entry" and "a subagent sees its root's directories,
  including one set while it runs"; `test/session-fork.test.ts` "a fork starts with no session directories";
  `test/session-transfer.test.ts` "import drops session directories".
- `hg` in `Project.resolve` (`hg log`) and in the Mercurial VCS provider (`hg branch`, `status`, `diff`, which the
  terminal UI asks for on connect): Mercurial loads the `[extensions]` and `[hooks]` of the folder's `.hg/hgrc` into
  each command, so none is started while the folder is untrusted. The provider answers an empty branch, status and
  diff and reloads on `Trust.Event.Updated`; `Project.resolve` names an untrusted folder by its path, not `global`,
  whose saved approvals every such folder would share, and so a trusted one that Mercurial gives no first changeset for.
  Proof: `test/project-hg-trust.test.ts`, `test/vcs-hg-trust.test.ts`, and the Mercurial row of "Project.resolve keeps a
  folder's project across the grant when git or Mercurial cannot name it" in `test/project-git-trust.test.ts`.
- `git` in `Project.resolve` (`rev-parse`, `remote get-url`, `rev-list`, `worktree list`), in the Git VCS provider (`status`,
  `diff`, `reflog show`, which the terminal UI asks for on connect) and in the location watcher (`rev-parse`): git applies
  the folder's own `.git/config` (its includes, `.gitattributes` and hooks), and a clone chooses all of them. They name
  programs for git to run (`git help config`, `gitattributes`, `githooks`): `core.fsmonitor`, `core.hooksPath` and
  `.git/hooks` when git reads the index or updates a ref, the `filter.<driver>.clean` and `diff.<driver>.textconv` that
  `.gitattributes` selects when `status` or `diff` reads a file, `diff.external`, `gpg.program` when `reflog show`
  verifies a commit that carries a signature, `core.sshCommand` and `credential.helper` for a remote, `core.pager` for a
  terminal, and what an include names.
  - `Project.resolve` and the provider start no git for a folder until `WorkspaceTrust` trusts it, and the watcher starts
    none for any folder. The decision is the main checkout's for a linked worktree, as `ProjectTrust` takes it. A trusted
    folder gets its git once git says that the repository it uses there lies in trusted folders (the `GitAccess` bullet
    below).
  - `Project.resolve` reads `.git` and the shared `config` itself (`GitLayout`, `packages/core/src/git/layout.ts`). It
    opens only what git wrote for the folder: its own `.git` directory, or the entry that its repository keeps for a linked
    worktree, which names the folder back. To tell the two apart it reads the pointer and, in the directory the pointer
    names, the `commondir` and `gitdir` files (each a regular file of at most 4 KiB, never through a share), and
    opens nothing else there until the entry names the folder back
    (`packages/core/test/git-layout.test.ts`, "reads only the pointer and the commondir and gitdir of the entry it names").
    A `.git` that is a link, a submodule or separate git directory, and a layout that names another repository's
    directories, make the folder that holds them a project of its own, and the directories they name are not read
    further. Trusting that folder does not let git follow them: git is asked first where they lead (the `GitAccess`
    bullet below). A `.git` directory names the project
    only when git would take it for a repository: its `HEAD` names a ref under `refs/` or holds a commit ID, and `objects`
    and `refs` are directories beside it, or in the directory that its `commondir` names, where nothing else is asked
    about and a share is not looked at (`test/git-layout.test.ts`, "never touches a share that a .git directory's
    commondir names"). Git goes on to the repository above any other `.git` directory, and so does `Project.resolve`, so
    the folder the person is asked about is the one git uses (`test/git-passed-over.test.ts`, "Project.resolve names the
    repository that git uses", the shapes that git passes over: seven, six on Windows; `test/git-layout.test.ts`). `HEAD`
    is matched as the bytes git reads, so a byte order mark in front of `ref:` is not skipped as a text decoder skips it,
    and `objects` and `refs` must be folders that can be searched, as git asks of both: a `HEAD` that starts with a byte
    order mark, and an `objects` folder of mode 000 (outside Windows, for an account other than root), are two of those
    shapes. Where Orbit cannot tell exactly what git does it passes over more: a `HEAD` that is a link or is over 4 KiB
    (`test/git-layout.test.ts`, the "passes over" rows). A `.git` file that is no good ends the search. A read that fails,
    is blocked (a share), is over its limit (4 KiB for a pointer, 1 MiB for the config) or does not parse is "not there",
    never an error, and each folder is judged alone (class 7). The project is named by the remote URL in that config as
    written, which `git remote get-url` gives a trusted folder too unless an include or `url.<base>.insteadOf` rewrites it,
    and by the folder's path when there is none (a trusted folder uses its first commit, and keeps the path's name when it
    has none). A trusted folder that git gives no answer for (git on no PATH, a config or an owner that git refuses) is
    read from these files as it was before the grant, so the next resolve names the same project, folders and decision
    (`test/project-git-trust.test.ts`, "Project.resolve keeps a folder's project across the grant when git or Mercurial
    cannot name it"). The provider answers an empty
    branch, status, diff and review base, and reloads on `Trust.Event.Updated`. The watcher finds `HEAD` from the same
    files. The sessions that follow a resolve are judged by the same reader and the same search (`home` in
    `packages/core/src/project.ts`), from the real path of the folders Orbit recorded them in and never from a folder a
    file names: a session moves with the working tree of its repository that resolve names its real folder by, however
    the recorded folder is spelled, and no git starts for it (class 3 and 4; the folder of a recorded session on a share
    is not read, class 6: `test/project-trust-previous.test.ts`, "a session follows the working tree that resolve names
    its folder by", the spelling rows of "sessions follow a folder from its earlier names on every resolve", and "a
    folder recorded under another spelling, and one on a share", whose file system records that the share is never read).
  - Snapshot (the undo snapshot of each session step, `packages/core/src/snapshot.ts`): while the folder is not trusted it
    starts no git at all, neither in the folder nor in Orbit's own snapshot directory. `Snapshot.capture` returns no
    snapshot, so undo is unavailable for those steps as it is in a folder without git, and one log line for each Location
    says why; comparing or restoring a snapshot that the session took while the folder was trusted fails with "The
    folder is not trusted". The first capture after a grant works as in any trusted folder, with no reload. The reason:
    every git command a snapshot runs applies config that the clone chooses, the folder's own and that of each nested
    repository git looks into while it walks the work tree, even when the command runs from a git directory of Orbit's.
    That config names programs (`core.fsmonitor`, hooks, the drivers that `.gitattributes` picks) and files or shares to
    open (`include.path`, alternates, a `.git` file that says `gitdir: \\host\share\repo`, a `.git` folder whose
    `commondir` names a share). M4 verification rounds 2 to 6 captured untrusted folders from a git directory of Orbit's
    behind narrower guards, and each round found another way past them: a `.gitignore` negation that named a withheld
    nested folder back, a file named like a pattern for it (`[s]ub`), and top-level folders that the scan for nested
    `.git` entries did not enter although git walks them (`git~2`, and outside Windows `.GIT`, `git~1` and `.git.`).
    Register row FU-M4-r6-nested-undo carries that design. Proof: `test/snapshot-untrusted-git.test.ts`, where git's
    trace (`GIT_TRACE2`) shows no process in any untrusted row: "Snapshot starts no git while the folder is not trusted"
    (a folder whose config names a file system monitor, an include and alternates gets no snapshot, starts no git and
    no program, and logs one line; comparing and restoring the snapshots of a trusted session fail and start no git; the
    trusted control captures, compares and restores, and leaves out what `.gitignore` names), "Snapshot starts no git
    program of a repository nested in an untrusted folder" (three keys) and the submodule row, each with a plain-git
    control, "Snapshot runs no attribute driver of the person's config for an untrusted folder's files" (a clean filter,
    a textconv program, and an LFS pointer against a local server, skipped where `git lfs` is missing, each with a
    trusted control that runs the driver or reaches the host), and "Snapshot reaches no share, and starts no git, in an
    untrusted folder that holds a .git entry naming one" (four spellings of the entry; four negations, each beside a
    file named `[s]ub`, and also `*` and `s*` outside Windows; a `.git` file below a top-level folder `git~2`, and on
    Linux below `.GIT`, `git~1` and `.git.`; on Windows every host is one label, which Windows also looks up by LLMNR
    and mDNS, and a watcher joins both multicast groups, which needs no elevation, and polls the DNS cache, which recent
    builds show only to an administrator, for the whole run; a plain open of a second unique name is the control that it
    sees such lookups; the trusted controls capture and restore, and on Windows git then looks the share up). Also `test/snapshot-trust.test.ts` (each key of `test/fixture/git-keys.ts`:
    no snapshot, no git, no program) and `test/snapshot-trust-transition.test.ts` (a grant partway through a session).
    Mutations: letting the capture go on while the folder is not trusted fails every untrusted capture row; taking the
    trust check out of the comparison and the restore fails their row; dropping the log line fails the rows that count
    it; asking the trust store once when the service starts, instead of at each capture, fails the transition row.
    A nested repository is a gitlink in Orbit's own index once a trusted folder records it, and the comparison of the
    index with the work tree passes `--ignore-submodules=all` (`GitSubmodules.skip`, the submodule bullet below);
    without it git starts a status inside the nested repository with the config that repository ships. The
    nested-repository and submodule rows also run the Git service by itself over the folder, whose first capture records
    the gitlink, and find nothing started inside it. Mutation: `GitSubmodules.skip` leaving `--ignore-submodules=all`
    off the `diff-files` of `Git.index.refresh` fails those four rows.
    The refresh (`diff-files`, `ls-files`, `rm`, `add`), the comparison (`diff`) and the restore (`ls-tree`,
    `checkout`) pass `--literal-pathspecs`. `check-ignore`, which the refresh and the comparison ask to leave out what
    the folder ignores, refuses that flag, so it is handed each path behind `./`, which keeps a leading `:` part of the
    name. So in every folder a name that git would read as a pattern stands for that one file or folder: the rows of
    "Snapshot reads a file name that git would take for a pattern as a name" put such a name (`[s]ub`, and `*` and `s*`
    outside Windows) beside a file or folder `sub` that it matches. Restoring and comparing the file leave `sub` alone, a
    capture records no large `sub` beside it, a capture that leaves it out because it is large keeps a recorded `sub`,
    and a session started in a folder of that name records and restores only that folder's files. On Windows, where
    `[s]ub` stands for no file inside `sub`, a session started in `[s]ub` does not walk a folder `sub` whose `.git` names
    a share (the same lookup watch). Outside Windows a file named `:memo`, `:(top)memo`, `:(icase)memo` or `:!memo`, with no `memo`
    beside it, is captured, listed and restored, and so are the first two when the folder ignores `memo`; on every
    platform `check-ignore` answers for each of those four spellings as a name. Mutations: the flag removed from the
    restore's `checkout`, from the comparison's `diff`, from the `add` or from the `rm` fails the matching rows, and
    removed from the `ls-files` it fails the walk row on Windows and the session rows for `*` and `s*` on Linux; removed
    from the restore's `ls-tree` it fails all six leading-colon rows on Linux; paths handed to `check-ignore` without
    `./` fail the rows with an ignore rule, the `:(icase)memo` and `:!memo` rows and the four direct rows.
    The first capture of a trusted folder starts from a copy of the folder's own index, which tells git which tracked
    files have not changed. Git reads a file again when its entry is from the second the index was written or later, so
    the copy is given the time of that index, cut to the whole second; a copy that is newer than every entry would let a
    file rewritten to the same size in that second be recorded, and restored, with its committed text. Proof: "Snapshot
    captures a tracked file rewritten in the second its folder's index was written" (times set on the file and the
    index, so the row runs on every platform; a rewrite a second later is the control). Mutations: giving the copy the
    current time fails the row; a plain copy fails it on Linux, where the copy is new, and not on Windows, where it keeps
    the time of the index it copies.
  - Code-only rewind (`POST /api/session/:sessionID/revert/files`, `orb run --rewind-files` and `orb -p --rewind-files`,
    `SessionRevert.files` in `packages/core/src/session/revert.ts`): it reads the folder's git and writes its files, so
    core refuses it, dry run included, with `WorkspaceTrust.UntrustedError` (403 `UntrustedFolderError` on the route)
    before any git or file access once the folder's trust has ended, and refuses a busy session (409), so an embedded
    host meets the same gates as the route (classes 1, 12 and 13). The CLI flag runs the same trust door as a run first.
    Proof: `packages/server/test/session-revert-files.test.ts` ("refuses a rewind once the folder's trust has ended, and
    restores once it is trusted again", "refuses a busy session with 409 and writes nothing") and
    `packages/cli/test/rewind-files.test.ts`. Mutations: taking the trust check or the busy check out of core fails the
    matching row. The writes go through `Snapshot.restore`, whose containment is in class 4.
  - The `Git` service's read calls (`discover`, `remote`, `history`, `worktree.list`) run only behind a trust gate:
    `Project.resolve`, `WorktreeGit`, `Lsp.ignored`, `InstructionNotes` and `VcsInstructions` ask first, and a trusted
    folder runs them with its config in effect. `status.short` and `history.recent` reach `core.fsmonitor`, clean filters
    and `gpg.program` when `log.showSignature` is set, as the Gates paragraph says. While the folder is untrusted
    `Worktree.list` answers the main checkout from files and `Worktree.create` and `Worktree.remove` are refused with
    `DirectoryUnavailableError` (`test/worktree-untrusted-git.test.ts`, with a trusted control). In a trusted folder they
    run `git worktree add` and `remove` when a person or the model asks, which runs hooks and filters of the folder (task
    `agents-extensibility-28`).
  - A grant covers the project's folder and not the folders above it, so no git that Orbit starts for a Location looks
    for a repository above that folder: `Git.ceiling` gives git `GIT_CEILING_DIRECTORIES` set to the folder above it.
    `VcsInstructions` hands the project's folder to `status.short` and `history`, the provider's commands carry it, and
    `Git.repo.discover` looks only in the folder it is given, which `Project.resolve`, `Lsp.ignored`, `InstructionNotes`,
    Snapshot and `WorktreeGit` give as the folder the decision covers. Without it, a `.git` in that folder that git passes
    over would hand the command to the repository above, with that repository's config. A project whose folder above has
    the list separator in its path (`;` on Windows, `:` elsewhere) cannot be bounded this way and gets no git. Proof:
    `test/git-passed-over.test.ts` (the shapes that git passes over, each with the git snapshot, the provider,
    `Lsp.ignored`, the undo snapshot, the worktree list, a new worktree, `discover` and `Project.resolve` run for a
    Location that names the folder, after a grant of the folder; controls where the folder's own repository is opened and
    where the repository above is opened once it is trusted; and the `Git.ceiling` rows) and its rows in
    `test/instruction-notes.test.ts`. Mutations: `Git.ceiling` answering `{}` fails the rows of the git snapshot, the
    provider, `Lsp.ignored`, the undo snapshot and `discover` (git opens the repository above, if only to say which
    repository it uses); with the `HEAD`-only check of `GitLayout` restored as well, the rows of `Project.resolve`, of the
    worktree list and a new worktree, and of `InstructionNotes` fail too, all but the `commondir` shape's, whose layout
    that check leaves unverified.
  - The ceiling does not help where the folder's `.git` leads git elsewhere, because git follows it without walking up: a
    `.git` file that names another git directory (as a submodule's does), a `.git` directory whose `commondir` names one,
    a `.git` that is a link or junction. Git then applies the config and hooks of the repository it lands in, and it
    reads that config, includes and all, as soon as it starts. So before Orbit's own git starts in a trusted folder,
    Orbit reads where the folder's `.git` leads from the files (`GitAccess.precheck`: the first git directory from the
    folder up to the project's folder, found by `GitLayout.nearest`, and each place it leads, by `GitLayout.leads`, which
    follows a link to its real path, a `gitdir:` and a `commondir` when they have a shape Orbit can read (below), and
    the target's own `commondir`;
    a pointer that names a share or a device, or a place that is not there, is refused without being opened, and so is a
    `commondir` file that is itself a link to a share, in a `.git` directory or in the directory a `gitdir:` reaches,
    which the reader answers as not there but git would follow, and an `objects` or `refs` there that is a link to a share
    or to nowhere; a `.git` link, or the place a `gitdir:` names through a folder link, that leads to a share is refused
    before it is opened, even where what it led to would be refused all the same: rows S9 and T8 "a .git file whose gitdir:
    names a place through a folder link to a share that answers" reach a named pipe of the test through this computer's
    `pipe` share, which counts every open, through `GET /api/vcs/status`, `orb flow run` and `orb flow clean`; mutation:
    flow's `pointer` follows the link, or `follow` the named place, with `realpathSync.native` alone, or core's
    `GitLayout.leads` follows the link with `realPath` alone). Core and flow read the text of every `gitdir:`, `commondir` and worktree entry `gitdir` with one
    function, `GitPointer.place` (`packages/util/src/git-pointer.ts`), which takes a closed list of shapes and answers
    "cannot tell" for every other, which the precheck refuses without starting git (class 3, class 4). It takes an
    absolute path with a drive letter and a separator on Windows (a `/` path elsewhere), and a relative path that may
    start with `..` parts, read against the real path of the folder that holds the file, as git reads it. Every part
    after that must be a name the platform allows, so that a folder under any name it can have is read: never `.`, `..`
    or empty, and never with a line break, which no pointer text holds; outside Windows any other name (`a:b`, `*`, `\`,
    ` x`, `x `, `x.` are names there, which git writes as they are); on Windows without `:`, `*`, `?`, `"`, `<`, `>`, `|`
    or a control character and not ending with a space or a dot, which Windows drops from a name (a leading space is
    allowed). So on Windows a rooted path with no drive (`\x`, `/x`, and the Git Bash, WSL and Cygwin spellings `/c/x`,
    `/mnt/c/x`, `/cygdrive/c/x`), a drive with no separator (`C:x`, `C:..\x`), a share or device path and white space
    text, and everywhere empty text, a share with slashes and a `..` after a name (which the file system climbs from
    where a link leads) are refused, whichever folder they name. A `.git` link has no text: core and flow follow it to
    its real path (flow's `reach`), never through `GitPointer.place` (rows N1 to N3, and the `named` table that
    `git-layout-walk.test.ts` and `git-walk.test.ts` drive with git's answer as the oracle, a folder whose name has a
    line break included). A relative path is refused too when the folder
    git starts in, as it was opened, is on another drive than its real path (`GitPointer.crossed`: a `subst` drive or a
    junction to another drive); `Project.resolve`, which starts git in the real path, judges the folder as it was opened
    (`spelled`), the stricter answer. Copying git's resolution spelling by spelling missed one each round (a Git Bash
    path, a drive with no separator, a rooted path read on a junction's drive), so the list is closed instead. Tests:
    `packages/util/src/git-pointer.test.ts` (a row per spelling, and the source guard that core and flow call the one
    function); "every surface reads its pointer with GitPointer.place" in `packages/core/test/git-layout.test.ts` (each
    refused spelling at each of the five places a path is read); rows G0a to G18, J1, X1 to X4, D1 to D14 and Q1 to Q3
    of the shared table through `GET /api/vcs/status` and `orb flow run`, where a row's control trusts the repository
    git takes as well and git's own answer is the oracle (X1 is the round 5 review's folder: a junction on a `subst`
    drive whose `gitdir:` is a real path without its drive, where git read an untrusted repository's config before
    Orbit refused). Mutations: taking a rooted path with no drive fails G1, G2, D10, D14 and the controls of D10, D12
    and D14; letting a part end with a space or a dot fails G14 to G16; reading a part outside Windows by the Windows
    rule, or banning a leading space on Windows, fails N1 and N2 and the linked worktree and separate git directory rows
    of the `named` table; sending a `.git` link's path through `GitPointer.place` in flow again fails the `named` link
    row whose folder name has a line break (outside Windows); dropping the refusal of a relative path on a
    moved folder fails X2 through both entry points; telling the walk's drive from `fs.resolve`, which keeps a `subst`
    drive's letter, fails X4 and "stops the walk at a .git directory whose commondir is relative" in
    `git-layout.test.ts`, and passing flow's walk no `moved` fails the same row of flow's `git-walk.test.ts`;
    reading a relative pointer against the folder as spelled fails J1;
    reading a linked worktree entry's pointers against the path the `gitdir:` spells, not its real path, fails "a
    pointer that names the entry through a link" in `git-layout.test.ts`. Git looks at each folder's
    `.git` and then at the folder itself as a bare repository, and goes up only when it takes neither, so the walk stops
    at a `.git` in any form (a link that leads nowhere or to a share, a `.git` file it cannot parse) and at a `.git` directory or a folder that git may take for a git directory, and judges
    what is there; it goes on only past a shape that git passes over for sure (no `HEAD`, a `HEAD` file that names no
    ref, no `objects` or `refs` where the shared files are). Each pointer is parsed as git parses it, with every line
    break at its end dropped, and a `HEAD` that is a link or past 4 KiB, which Orbit does not read as git does, stops the
    walk. So a folder below its project never borrows the project's `.git` while git would use its own: before, a `.git`
    there whose `commondir` or `gitdir:` ended in two line breaks, whose `HEAD` was past 4 KiB or a link to `refs/`, or a
    folder that was itself a git directory, was passed over, and git started in the folder and read the config of the
    repository it led to before its answer was refused (classes 3 and 6; rows S1 to S8 of the shared table through
    `GET /api/vcs/status`, each refused row with no git started in the folder by the server's process spawner, and
    through `orb flow run` and `orb flow clean`; the walk's table in `packages/core/test/git-layout-walk.test.ts` and
    `packages/flow/test/git-walk.test.ts`, with git's own answer as the oracle. Mutation: passing over what `locate`
    does not verify, as the walk did, fails rows S1, S2 and S4 to S6 and the listed row S3). Only when
    each place passes does git start, to say which work tree, git directory and common directory it would use there
    (`Git.repo.used`: `rev-parse` under the ceiling, which starts no program that a config names), and nothing more runs
    unless each of the three passes too. A place passes when it lies in the folders of the Location's decision or in a
    folder trusted in its own right: the nearest folder at or above it that holds `.git` or `.hg`, or the directory
    itself (`GitAccess.check`, `packages/core/src/git/access.ts`; classes 1, 3, 4 and 6). Proof of the precheck:
    `packages/server/test/git-pointer-precheck.test.ts` (rows T1 to T11 of the shared table
    `packages/flow/test/fixture/git-pointers.ts` through `GET /api/vcs/status`, each refused row with no `rev-parse` in
    git's trace and no mark from the file system monitor and clean filter that the outside repository's included config
    names, and a trusted control that runs them; and T2 at every route that starts git), and
    `packages/core/test/git-pointer-doors.test.ts` (the undo snapshot and `Lsp.ignored` through the real runner).
    Mutation: dropping the `precheck` call in `GitAccess.check` fails every refused row. Git's own answer is still
    judged when the files pass: a repository whose config names an untrusted work tree (`core.worktree`) is refused once
    `rev-parse` has answered, and nothing more runs (`git-pointer-precheck.test.ts`, "judges git's own answer once the
    files pass", and flow's `git-pointer.test.ts`). A start of git that failed is
    not an answer: `Git.repo.used` tells it apart (`failed`), `GitAccess.check` refuses it as "git could not be started",
    and `ProjectTrust` drops it so that the next caller starts git again (`packages/server/test/git-trust-change.test.ts`,
    T17 and the forced T18); a failed start takes out only its own entry, so an answer git gave after a trust event stays
    kept (the forced "a start that fails after a trust event replaced it"). A linked worktree that its repository
    lists goes on once its main checkout is trusted, and a submodule once the repository around it is. Otherwise the
    folder has no repository for Orbit's git, and a log line, `git not used for this folder`, names the folder to trust.
    `ProjectTrust.git` asks it for a Location before the git snapshot, the provider, `Lsp.ignored` and the undo snapshot
    (its capture and comparison) start git; it reads the folder's `.git` from the files at every call, keeps git's
    answer, a repository or none, until trust changes, reads the trust of each folder at every call, and logs a refusal
    once. A folder with no `.git` up to its project never asks git, so it keeps no answer, and once it becomes a
    repository the next call finds it ("starts no git while the folder has no .git, and uses the repository it becomes
    at the next call") (`test/git-trust-change.test.ts`: for the provider and `Lsp.ignored`,
    a revoke of the folder after a call that ran git, and a revoke of the repository above a granted folder whose `.git`
    leads there, start no further git; a trust event makes git be asked again and the refusal be logged again, and
    until one the kept answer stands. Mutations: answering yes for a folder for good once it has fails the four revoke
    rows; a `trust.updated` subscription that no longer clears the kept answers and refusals fails the last row).
    `Project.resolve` and `WorktreeGit` (a list or a new worktree) ask
    `GitAccess.check` themselves, and a trusted folder that it refuses keeps the project that its files name, as before
    the grant. The flow runner asks in `Git.root` of `packages/flow`, more strictly: every place must lie in the run's
    folder or the project's folders as the server resolved them, which `orb flow run`, `orb eval` and `orb flow clean`
    pass (`trustedProject` in `packages/cli/src/util/trust.ts`), first where the `.git` leads, read from the files by
    `Git.pointer` before any git starts, then git's own answer, and every git it starts has a ceiling of its own
    (`Git.git`). Proof of `Git.pointer`: `packages/flow/test/git-pointer.test.ts` (T12, every row of the shared table
    through `orb flow run`, and T13, `orb flow clean`; a place in a second trusted folder is refused there, the stricter
    answer). Proof: `test/git-passed-over.test.ts`, "git that Orbit starts for a trusted folder does not follow its
    .git into an untrusted repository" (four shapes: a `.git` file that names the git directory above, a `.git` directory
    whose `commondir` names it, a `.git` junction or link to it, and a `.git` file that names a submodule's directory in
    the repository above holding that repository's config; each with the git snapshot, the provider, `Lsp.ignored`, the
    undo snapshot and a comparison, the worktree list, a new worktree, `discover` and `Project.resolve`, first checked
    with a plain git that uses the directories above; no planted program runs, no git but `rev-parse` starts, and one log
    line names the repository above; controls: each surface goes on once the repository above is trusted too, and the
    snapshot and the provider run its program, and a linked worktree goes on once its main checkout is trusted),
    `packages/flow/test/git-passed-over.test.ts` (the same four shapes and three that git passes over, with runs in the
    repository itself and in a linked worktree as controls, and rows for the ceiling of `Git.git`), and
    `packages/cli/test/flow.test.ts` and `flow-verify.test.ts` (`orb flow clean` stops in a folder whose `.git` leads
    elsewhere; `orb flow run`, `orb eval` and `orb flow clean` in a folder inside a repository use that repository).
    Mutations: `GitAccess.check` taking git's answer whatever folders it names fails the rows of every surface that goes
    past the question (all but `discover`); logging every refusal fails the provider's four; `Git.root` of the flow doing
    the same fails its four rows; dropping the ceiling of `Git.git` fails its rows; matching `HEAD` as decoded text fails
    the byte order mark row of `test/git-layout.test.ts` and that shape's row of "Project.resolve names the repository
    that git uses".
  - Git also looks inside submodules. To tell whether the folder of a gitlink changed, `git status`, `git diff` against
    the work tree, `git checkout` of a branch, `git add` and the `git stash create` that `git merge` runs first start
    another git in that folder, which goes wherever the folder's `.git` points and applies the config and attributes of
    the repository there. `GitAccess` asks about the repository of the folder Orbit works in, not about its gitlinks, so
    in a trusted repository whose gitlink has a `.git` naming a repository that nobody trusted, that repository's file
    system monitor and clean filter ran (M4 verification round 9). Every git that Orbit starts now goes through
    `GitSubmodules.skip` (`packages/util/src/git-submodules.ts`), in the `Git` service, the Git provider and `Git.git` of
    the flow runner: it puts `-c diff.ignoreSubmodules=all` before the command, which the porcelain commands read, and
    `--ignore-submodules=all` after `status`, `diff`, `diff-files` and `diff-index`, which plumbing obeys as well and an
    `ignore` in `.gitmodules` cannot overrule. `git add` takes neither: the undo snapshot's refresh names the paths it
    adds, and `Git.commit` of the flow runner leaves each gitlink of the index out by name. `Git.merge` gives each
    submodule that `.gitmodules` names `ignore = all` on the command line (`GitSubmodules.pinned`), which outranks
    `.gitmodules` in the `git stash create` of `git merge`. The repository cache's `git checkout` of a branch is kept out
    by the setting alone, which an `ignore` in `.gitmodules` overrules; it checks out only clones that Orbit made, where
    no gitlink has a `.git`. Git still reads the `HEAD` of a gitlink's repository inside the process that compares it,
    which starts no program; what else that read opens is not tested (register row FU-M4-r9-gitlink-read). Proof:
    `test/git-gitlink.test.ts` (the git snapshot, the provider, `Lsp.ignored`, the undo snapshot, the worktree list, a new
    worktree and the cache's checkout, for a gitlink that names the commit the repository above has checked out, and all
    but the checkout again with `ignore = none` in `.gitmodules`; a plain `git status` in the folder runs the program
    first; no git process works in the gitlink, no program runs, and what the snapshot and the provider show as changed
    leaves the gitlink out; controls: the repository above runs its program once it is trusted itself) and
    `packages/flow/test/git-gitlink.test.ts` (`Git.dirty`, `Git.commit`, a conflicting `Git.merge`, `Git.diff` and a
    whole run, each without and with `ignore = none` for a submodule whose name holds `=`). Mutations: `GitSubmodules.skip`
    returning its arguments fails the core rows of the snapshot, the provider, the undo snapshot and the checkout, and
    every flow row but the commit's; leaving out `--ignore-submodules=all` fails the `ignore = none` rows of the snapshot,
    the provider and the flow (all but the commit's) and both rows of the undo snapshot; leaving out
    `-c diff.ignoreSubmodules=all` fails the checkout row; `Git.commit` without the gitlinks fails both commit rows;
    `Git.merge` without the settings per submodule, or with them given as `-c`, fails the merge's `ignore = none` row.
  - Proof: `test/project-git-trust.test.ts` (one row for each of eleven keys, a linked worktree, and every layout of
    `test/fixture/git-forged.ts`), `test/vcs-git-trust.test.ts`, `test/filesystem/watcher.test.ts` ("finds the git
    directory without git"), `test/git-layout.test.ts`, `test/snapshot-trust.test.ts`, `test/worktree-untrusted-git.test.ts` and `test/git.test.ts`. Each row
    plants a program that the config names, which records its runs, and carries the plain git command that runs it as the
    control (all but `core.pager`, which git runs only for a terminal that no test has); git's own trace (`GIT_TRACE2`)
    says whether any git started.
- The project ID a repository keeps for itself, `.git/orbit` (in the common directory, which a main checkout shares with
  its linked worktrees) and `.hg/orbit`, read by `Project.resolve` (`cached` in `packages/core/src/project.ts`): Orbit
  never writes either file, so the folder chooses what is in it. It is read only once `WorkspaceTrust` trusts the
  canonical folder, the one `ProjectTrust` decides on (the main checkout for a linked worktree, the folder that holds
  `.hg` for Mercurial), so a main checkout and its linked worktrees read it by one decision and get one ID, and a folder
  that is not trusted is named as if the file were not there (class 3). Only an ID of 40 or 64
  lowercase hex characters is kept; anything else (`global`, a path, a short hash) is dropped with one log line, because
  the ID is later joined into data-folder paths (class 5). Proof: `test/project-git-trust.test.ts`,
  "a linked worktree reads .git/orbit by its main checkout's trust" and its control
  "a main checkout that is not trusted ignores .git/orbit, in it and in its linked worktree (control)" (no git starts
  and the shipped ID is not taken), and "a shipped .hg/orbit" and "a shipped .git/orbit" in
  `test/project-hg-trust.test.ts`, where "a trusted folder keeps a 64-character ID" and the rows "a trusted folder
  drops ..., with one log line" pin the two shapes kept and the one warning for each dropped ID. Mutations: asking the
  linked worktree's own folder instead of the canonical one fails the first row; keeping only 40-character IDs fails the
  64-character row; dropping an ID without the warning fails the "with one log line" rows.
- The git snapshot of a session (`VcsInstructions`, `packages/core/src/vcs/instructions.ts`): `status --short`, `log
--oneline`, `config user.name` and the refs of `origin` run in the session's folder, and git applies that folder's
  config to them (`core.fsmonitor`, `include.path`, `gpg.program` with `log.showSignature`), with no `-c` override of
  those keys (its one `-c` keeps git out of submodules, the submodule bullet above). The
  source asks `ProjectTrust.trusted()` first at every read, whatever else it knows, and starts no git for a folder that is
  not trusted, and before it captures it asks `ProjectTrust.git` whether the repository git uses there lies in trusted
  folders (the `GitAccess` bullet above). A snapshot that a session holds is removed at the next step when trust is taken away, and one is captured
  once when trust is granted, as a durable update. Trust is asked again once a capture ends, so a capture that a revoke
  overtook reaches no model request and is not kept (`test/session-context-vcs.test.ts`, "drops a snapshot whose capture
  outlived the folder's trust", T20 forced and its control T23; mutation: dropping that second question). A repository is told by `Location.vcs`, which `Project.resolve` reads
  from files, never by `Git.repo.discover`, which starts `git rev-parse`. `git_status` is a filter in `ConfigTrust` that keeps
  only `false`, as does the agent `context`: the later document wins, so a folder above a trusted project could
  otherwise switch the snapshot back on over the person's own `false` (`test/config/config-trust.test.ts`,
  `test/config/trust.test.ts`). Proof: `test/session-context-vcs.test.ts` (an untrusted run with `core.fsmonitor` planted
  leaves no marker and no git in the trace, a trusted control writes the marker, and a revoke starts no git),
  `test/git-snapshot.test.ts`, `test/vcs-instructions.test.ts`.
- Project and local config documents, the compat settings files and `.mcp.json`: `ConfigTrust.stamp` cuts each down with
  `ConfigTrust.sanitize`, as `ConfigTrust.classification` says. Proof: `test/config/trust.test.ts`,
  `test/config/config-trust.test.ts`.
- The `env` setting (`Config.Info.env`): it can put `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, proxies, CA bundles or provider
  keys into every program Orbit starts, so `ConfigTrust.classification` withholds it whole (kind `env`) from an
  untrusted project or local document, compat settings files included. It is read at each spawn through
  `ConfigEnv.resolve` for the shell, terminals, hooks, the shell snippets of slash commands, MCP servers, language
  servers and formatters of a host-local
  location, under each program's own variables and Orbit's. `NoDefaultCurrentDirectoryInExePath` cannot be set from it
  in any spelling, and each program receives one spelling of `PATH` and that variable at 1 (the shell in
  `test/config/env-shell.test.ts`, terminals and hooks in `test/config/env-spelling.test.ts`, MCP in `test/mcp.test.ts`,
  language servers in `test/lsp-spawn.test.ts`, formatters in `test/formatter.test.ts`; decoy programs cannot pin this,
  because Windows stops the working-folder lookup for any value of the variable). Proof: `test/config/env.test.ts`,
  `test/config/config-trust.test.ts`.
- Hooks and stdio MCP servers that the person or the organization wrote: they start with the project's folder as their
  working folder, where `bun` reads a `bunfig.toml` preload, `npx` an `.npmrc`, `uvx` a `uv.toml` and `git` the
  repository's config, so the program the person chose loads code the clone chose. Until `ProjectTrust.trusted()` holds,
  `LifecycleHooksPlugin` runs no hook (one warning per process) and `Mcp` starts no `local` server whatever its `cwd`
  (status `failed`, saying it waits for trust); a `trust.updated` event starts the waiting servers, among them one whose
  folder was being decided when the grant landed (`test/mcp.test.ts`, "a grant that lands while a server's working
  folder is being decided still starts it"), but not one the person disconnected while it waited ("a grant does not
  start a server that was turned off while it waited for trust"), and hooks read the
  trust each time one fires. A `local` server whose config names a `cwd` waits as well until that folder, read from the
  Location's folder, is trusted (`ProjectTrust.folder`), and starts in that folder (class 3). A guard that cannot run never reads as no guard: a `PreToolUse` hook, the one event
  here that can stop a call, that applies to a call (user, managed or any document that reaches the runner) refuses
  it with a reason naming `/trust`, `orb trust` and `--trust`, and no process starts; the other events wait. Proof:
  `test/plugin/lifecycle-hooks-untrusted.test.ts` (scope x trusted x block, allow, error, with a marker and a trusted
  control). A remote server is not a spawn and is not held. Proof: `test/plugin/lifecycle-hooks.test.ts`
  (a hook that writes a marker in its working folder, untrusted then granted, and the project and other-product hooks
  held as before) and `test/mcp.test.ts` ("a local MCP server waits for the project folder to be trusted": spawn
  recorder, three `cwd` spellings, trusted control). The interactive clients show no trust dialog for this, since no
  config file of the clone is withheld (Known gaps).
- `{env:}` and `{file:}` references in those documents: `ConfigVariable.substitute` with `within`. Proof:
  `config-trust.test.ts`. The folders it may reach are the project's own (`standing()` in `packages/core/src/config.ts`):
  since D7 every project and local source is in them, because the walk ends at the project's root
  (`ConfigDiscovery.discover`, on real paths), and a source whose folder the disk moved outside them since the Location
  opened is not read at all, with one log line. Proof: `test/config/above-project.test.ts` (the walk on real paths, a
  link to the start folder, Windows case, and the moved folder).
- Executable config that changes after the folder was trusted: none is held back. As the reference does, a trusted
  folder's config loads as it is whenever it is read (owner decision D8, 2026-10-21); nothing is recorded at the grant,
  and nothing asks about the folder again. Proof: `test/config/config-after-grant.test.ts` (a hook added after the grant
  applies, a project that a grant for a folder above covers applies its own hooks, and a plugin added after the grant is
  offered), `packages/server/test/trust-reference.test.ts`, `packages/cli/test/trust.test.ts` ("orb run goes ahead in a
  trusted folder whose config changed after the grant"), `packages/tui/test/trust-reference.test.ts` and
  `packages/vscode/test/trust-reference.test.ts`. `ConfigPluginSource.scan` and the terminal UI's plugin discovery
  (`discoverPluginTargets`, `plugin-trust-read.test.ts`) still leave out a project plugin whose real path lies outside
  the project, and the terminal UI refuses a project plugin whose tui entry leaves its folder (`plugin-trust.test.ts`).
- At project scope, `orb mcp add` runs without a Location. It checks each candidate with `LinkShare.ofSync` before
  even a stat, then uses `FSUtil.contains` to check that the real config path lies within the working folder
  (`realpath(process.cwd())`) before reading or writing it. If no config exists, the command creates `orbit.json`
  in the working folder, replacing a dangling link there. The command shows the actual target on success and
  both paths on refusal, escaped with `plainPath`.
  `packages/cli/test/plugin-config.test.ts` covers root and nested file links and a linked `.orbit` directory for
  both config names, with global writes as controls (classes 3, 4 and 9).
- An MCP server's tool title: `McpTool.traits` (`packages/core/src/tool/mcp.ts`) stores it as the tool's `displayName`
  with control and format characters written out. A plugin or a simulated tool supplies its `displayName` raw, but the
  publisher writes every declared name through `plain` (`@orbit/util/plain`) onto the durable `session.tool.input.started`
  event, and `SessionTransfer.import` (`orb session import`, `POST /api/experimental/session/import`) writes an imported tool part's `displayName` through it too, so the stored and projected `displayName` is always escaped; a client that draws it still passes it through
  `plain` (escaping text that is already escaped changes nothing) and never unescapes it. Proof:
  `session-runner-tool-events.test.ts` ("tool input started carries the declared display name") and `server/test/session-import-display-name.test.ts`. The hints beside it (`readOnlyHint`, `destructiveHint`,
  `openWorldHint`) drive scheduling and display only and never declare `readOnly`. Proof: `MCP tool traits` and
  `MCP hints and permissions` in `core/test/mcp.test.ts`.
- A recap's text (the away summary), which a model writes from the session's history: `SessionRecap` stores it through
  `body` (`@orbit/util/plain`), and `SessionTransfer.import` writes an imported `recap` message's text through `body`
  too, so every reader gets it with its control and bidi characters written out. Proof: `core/test/session-recap.test.ts`
  ("the stored recap has its control and bidi characters written out...") and `core/test/session-create.test.ts` ("an
  imported away summary's text is stored with its control and bidi characters written out").
- A session file brought in by `SessionTransfer.import` (`orb session import`, `POST /api/experimental/session/import`)
  is as untrusted as a clone, and the route needs the folder it lands in to be trusted. The import keeps the file's
  history and none of what decides how the session runs (classes 5 and 8): the file's permission rules, mode,
  `allow_bypass` and model are dropped, so the session starts in its folder's configured mode or default, as a new one
  does; its agent is kept only when that folder's agents, with their plugins applied, have it and it is not hidden, and
  otherwise is dropped with one log line. Its history decides no turn either: `SessionTurn.current` takes the next
  turn's limits and fallback model from the rows after the last idle marker, an import records none, and the person's
  next prompt steers into the file's last turn, so every imported prompt loses its `turn` and every imported synthetic
  row its `metadata.notice` (the fallback notice's model and the notice counts). The agent an `agent-switched` row into
  plan names as the one planned from reaches the session when it leaves plan (`PlanMode.exitAgent`, behind both
  `PermissionMode.select` and an approved `ExitPlanMode`), so it is kept only when the Location has it and it is not
  hidden, and otherwise the session leaves for the default agent with one log line. A session ID that does not have the
  exact shape `Session.ID.create()` generates is refused with `SessionTransfer.InvalidError` (a 400 that names `info.id`
  on the route) before anything is written, so it never reaches the plan file path or reminder text. Create keeps an ID
  chosen for the session as given, so the export of a session created under such an ID without that shape is refused
  too, and imports once its file's `info.id` holds a new generated ID and no stored session holds its messages. Message
  IDs are unique across the database, so a message ID that a stored session holds, or that repeats an earlier message of
  the file, is refused before anything is written with `SessionTransfer.MessageConflictError` (a 400 that names
  `messages.<index>.id` on the route, never the file's ID as text), rather than failing the insert as a defect (class
  13). The fields that lowering sends to the model as user text without escaping them are stored through the envelope
  escaper (`neutralize`, `@orbit/util/reminder-text`) that lowering uses for shell and subagent rows: a synthetic row's
  text, a prompt's text and each of its skills' text, a skill row's text, a shell row's command. A prompt's skills' text
  and its text are escaped together (`ReminderText.neutralizeParts`, in the order lowering sends them), because a chat
  adapter joins a user message's text parts with nothing: a tag cut across two of those fields is escaped in the field
  that holds its `<`, whether the parts are joined with nothing or with a line break. An imported `system` row is stored
  as a synthetic row with its text escaped, so it reaches the model as user text and never as a system message, and an
  imported native compaction window (a completed `compaction` row with `providerContext`) is dropped with one log line,
  so the transcript it stands for is replayed in its place. A `location-switched` row names folders of the machine the
  file came from, and `SessionDiff.turn` (the rewind picker's per-prompt diff and a turn's diff) starts the Location
  services of the folder the move before a step names, or the move after it left, and runs git there, so a UNC name
  would make Orbit reach a host the file picks (classes 4 and 5). Every imported move is stored naming the folder the
  session is imported into, with that folder's project and subpath, on both sides, and the session's own place is the
  caller's folder, never the file's `info.location`: no stored row of an imported session names another folder, host or
  workspace. Assistant text and tool input reach the model in the assistant's role and are not escaped on import. A
  prompt's text, its slash command's name and arguments and a shell row's command go back into the person's input
  (`/rewind`, `/undo`, `/fork`, Mini's history), where Orbit puts them as the person's own, byte for byte, so the import
  also stores them through `bodyText` (`@orbit/util/plain`), the set the terminal UI draws a body with (class 9). A
  prompt whose text that escape moves keeps its file, agent and skill attachments without their mention places, which
  count the cells of the prompt as it was typed; `core/test/session-transfer.test.ts` pins this (the row "a prompt, a
  slash command and a shell command holding control and format characters", beside a plain control). Proof:
  `core/test/session-transfer.test.ts` "an import takes no rules, mode or model, and only a known agent", with the
  controls "an import keeps an agent the person has" and "an import keeps an agent the person's config defines", "an
  import drops a hidden agent", "an import drops the agent when its Location's services cannot start", "an import starts
  in the configured mode, not the file's" and "an imported child records no mode of its own"; "an imported history picks
  no limit or model for the next turn" (rows "the person's next prompt after a turn that did not go idle", "a wake-up
  after a turn that did not go idle" and "a wake-up after the turn went idle", each with the live session it was
  exported from as its control); "an imported entry into plan naming" (rows "Orbit's hidden compaction agent", "an agent
  the person does not have", "an agent the person's config defines" and "an agent whose name holds control characters",
  each left through both doors); "an import with a malformed session ID is refused before anything is written" (rows "a
  path that climbs out", "the prefix alone", "a valid prefix with a slash", "a valid prefix with a backslash", "one
  character too long", "one character too short", "a time part that is not hexadecimal", "a time part in uppercase
  hexadecimal" and "a valid ID after a path"), with the controls "an import with a generated ID is accepted", "a session
  created under an ID of one's own is refused on import until its file has a generated ID" and "a session created under
  an ID of one's own imports under a generated ID once the session it came from is removed"; "an import with a message
  ID" (rows "stored by another session" and "repeated in the file"); "imported text cannot forge an envelope, field by
  field" (rows "a prompt's text", "a prompt's skill text", "a prompt's skill text after a skill without text", "a tag
  split between two skills' texts", "a tag split between the last skill's text and the prompt's text", "a skill row's
  text", "a shell row's command", "a synthetic row's text", "a reminder row's text" and "a system row's text", each
  lowered message's text parts checked joined with nothing and with a line break, and a live shell notice escaped the
  same way as the control), "an imported system row reaches the model as user text", "an imported native compaction
  window is dropped, and its transcript kept"; "an import names its own folder, never" (each of "a UNC host", "a UNC
  host spelled with forward slashes", "a device path to a UNC host", "another local folder" and "a workspace the file
  sets" in "the move before the step", "the place the move after the step left" and "the session's own place", with both
  diff scopes finding the change made in the import's folder and no Location built for any other), "an imported move
  that names no place it left still names none" and the control "a live session moved to another folder diffs a prompt
  from before the move where it ran"; `core/test/tool-plan-mode.test.ts` "returns to the default agent when the agent
  the session planned from is gone"; and `server/test/session-import.test.ts` "refuses an imported session ID Orbit
  could not have made, as an invalid request" and "refuses an imported message ID taken" (rows "by the session the file
  was exported from" and "by an earlier message of the file").
- A tool call, whichever door it came through: every call that Orbit makes runs through `Tool.Snapshot.execute`, so a
  model call, a session runner step (which is also how an SDK host or a flow node, both of which run sessions, reach
  a tool), a Code Mode inner call, an MCP tool, a Promise plugin's tool and a desktop browser tool all pass the registry
  gate in `executeTool` (`packages/core/src/tool.ts`). Plugin code is trusted and can still call a listed tool's
  `execute` directly, which skips hooks, validation and the gate. A tool asks about a call itself only when
  `options.authorizes` is `true` or a predicate answers `true`; a tool that leaves it out, or whose predicate throws, fails,
  dies or answers with anything else, is asked about on its permission action or its name. MCP annotations never set it.
  Proof: `core/test/tool-gate.test.ts` (`every door into tool execution`, including the Promise adapter's add and
  update, and `MCP tools`), `core/test/session-runner.test.ts` (`does not authorize itself`, `registry gate is declined`),
  `plugin-browser/test/tools.test.ts` (the browser tools ask on `browser`), and the `expectRegistryAsks` line in the suite
  of each built-in the registry asks about.
- Managed settings (`/etc/orbit`, `/Library/Application Support/Orbit`, `C:\Program Files\Orbit`, or `ORBIT_MANAGED_DIR`):
  `ManagedSettings.read` reads a fixed folder, never one a repository supplies, so it has no trust gate. The default
  folders are ones only an administrator (root, or on Windows a member of Administrators) can create or add a file to;
  Windows uses Program Files, not ProgramData, because a standard user can create and write under ProgramData and
  what they put there would run as every other user (owner decision 2026-10-10, "Program Files (Recommended)"; no ACL
  check is built), and no project file can name its location (the override is the server's environment, in a run from
  source only, or `ServerOptions.managed.directory`). The released CLI replaces the one read of `ORBIT_MANAGED_DIR`
  (`ManagedPath.override`) with `undefined` at build time, so no person's environment can move the policy folder of an
  organization there (`packages/cli/script/managed-define.ts`, `packages/cli/test/managed-define.test.ts`); a config `env` cannot set `ORBIT_MANAGED_DIR` or the other `ORBIT_*` control names
  for the programs Orbit starts either (`EnvConfig.isReserved`, pinned in `env.test.ts`). A repository file cannot write the `managed` key: `ConfigNormalize` drops it
  with a diagnostic. An empty or relative override is refused with one log line and the per-OS default applies
  (`ManagedPath.directory` and `ManagedSettings`), so the working folder is never read. `ManagedPath.absolute` decides
  it: on Windows only a drive path passes, so a root-relative (`\managed`), drive-relative (`C:managed`), share or
  device spelling is refused too, and elsewhere a path that starts with `//` (class 4). Each file and each entry decodes
  on its own (class 7): a file or folder that exists but cannot be read or listed, an unknown key in `managed` or its
  sections, an unknown key at any depth of the other settings (one walk of the config schema: struct fields, record
  values, union members and list items, and the legacy top-level spellings and legacy `mcp.<name>` servers through
  the V1 shapes the normalizer reads them with; a value whose `type` names one union member is walked by that member
  alone, so a key only a sibling member knows is reported), a file that is a link to nothing (asked of the file system
  by its exact name, so no platform is guessed to ignore case), an unresolvable variable and a drop-in named `*.jsonc`,
  with `.json` in another case or starting with a dot are reported, never dropped silently (other names such as
  `10.yaml` or `10.json.bak` and sub-folders are ignored). Each file's rules, its own and its agents', are stamped as
  managed with that file as their document and keep their syntax before the files merge, so permission rules are not
  deduplicated (only lists of strings lose their repeats); the files then decide deny, then ask, then allow, whatever
  their order, and so do one file's top-level rules, its rules for each agent and its native and legacy rules; the last
  matching rule speaks only within a file's legacy rules (`PermissionMatch.managedVerdict`, class 8). A later
  file's model, its `command` or `cost` list, or its
  entry of `mcp.servers`, `lsp`, `formatter`, `references` or `commands` replaces an earlier one as a whole, so a later
  `url` never keeps an earlier `headers` or `oauth` and an LSP `env` never reaches another server (`providers` and
  `agents` merge by key; a later agent entry without `disabled` replaces a disabled one whole). `managed.organization`
  is stored through `plain` (class 9). Proof for the drop-in names, the walk, the re-enabled agent and the organization:
  `core/test/managed-settings.test.ts` (test 14 rows of permissions-17); for the rules:
  `core/test/permission/managed-precedence.test.ts`. The Windows default is the literal
  `C:\Program Files\Orbit`, as the reference names it: `ProgramFiles` is not read, so no environment moves it. Proof: `core/test/managed-settings.test.ts`,
  `cli/test/doctor-managed.test.ts`, `util/test/managed-path.test.ts`.
- Plugins in `.orbit/plugins`: `ConfigPluginSource.scan` skips untrusted directories. Proof:
  `test/project-trust.test.ts`, `packages/cli/test/trust.test.ts`.
- The fresh resolver of a local plugin (FU-M5-024 and FU-M6-022).
  - **Registration (class 1).** The server and terminal UI register a local plugin's folder only after the trust
    and target restriction checks pass. They drop registrations when they stop reading a plugin or dispose of its
    sources. See `packages/core/test/plugin/fresh-resolve-trust.test.ts` (untrusted folder and trusted control),
    `packages/core/test/plugin/fresh-resolve-remove.test.ts` (removal from config) and
    `packages/tui/test/plugin-trust.test.ts` (withdrawal of trust). The restriction tests are "never loads a blocked
    or unlisted local target, and loads the allowed one" in `packages/core/test/plugin/supervisor.test.ts` and
    "a blocked project plugin directory is never imported" in `packages/tui/test/plugin-restriction.test.ts`.
  - **Reads (classes 4, 5 and 10).** `packages/plugin/src/source.bun.ts` scans the plugin's own files and reads
    package scripts only if their real paths lie inside registered folders. It reuses the scan of an unchanged
    package file and records failed lookups by importer, specifier and import kind. The importer's real path must
    still be inside a registered folder at recheck time.
    Only names that pass `packageName` reach the child or a path join. It rejects names with a backslash, a colon
    or an empty, `.` or `..` part. See D1-D3, "an entry edit reuses the scan of an unchanged package file" and
    "a recorded miss stops watching when its importer leaves the registered folder" in
    `packages/plugin/test/source.test.ts`, "a package outside the plugin folder is neither
    scanned nor watched for" in `packages/tui/test/plugin-source.test.ts` and the name cases in
    `packages/plugin/test/source-package.test.ts`.
  - **Directory listings.** For each miss, the loader watches each candidate `node_modules/<name>` from the importer
    up to the registered folder. It also watches the install target beside the nearest `package.json`, starting
    from the importer for the plugin's own files and from the plugin entry for package files. This extra watch can
    reach above a plugin without a manifest. Before the child runs, the loader snapshots the listings of these
    folders and every directory under them except `.git` and nested `node_modules`. Once its watches are armed,
    the same read checks every file and directory snapshot against the file system. If any differ, it reports
    one change through the loader before the read succeeds or fails. The watches report later writes.
    See "an own miss watches only the package subtree until the import disappears", "an own importer with its
    own manifest skips the install target above the plugin", "a missing name is also watched beside the
    package.json above a plugin folder that has none", B7 ("an entry installed on child exit loads on the next
    read") and V0-V6 in `packages/plugin/test/source.test.ts`. X1-X6 cover both importers in
    `packages/core/test/plugin-fresh-resolve.test.ts` (S) and `packages/tui/test/plugin-source.test.ts` (T).
    P1 in `packages/tui/test/plugin-trust.test.ts` covers the provider after a failed static import.
    W4 in `packages/tui/test/plugin-source.test.ts` checks that disposal stops notifications.
  - **Child process (class 10).** `packages/plugin/src/fresh-resolve.bun.ts` starts one Bun child per pass for all
    new misses and those whose watched listings changed. It runs `process.execPath` through `AppProcess` and
    `CrossSpawnSpawner` with `BUN_BE_BUN=1` in the first importer's directory. It sends the requests as JSON on
    stdin. The child uses `createRequire(importer).resolve` for `require` and `require.resolve`, and
    `Bun.resolveSync` for imports. See the `install later` A1-A10 cases in `packages/plugin/test/source.test.ts`.
    `--config=<os.devNull>` prevents a local `bunfig.toml` preload and `--no-env-file` disables local `.env`
    loading. `--no-install` prevents registry requests for missing packages, as the network rule in `AGENTS.md`
    requires. See C1-C3, D4 (local registry) and D5 (preload marker and `.env`) in `packages/plugin/test/source.test.ts`.
  - **Answers (classes 4 and 7).** The parent accepts only an absolute path to a file inside a candidate package
    folder, comparing both real paths. It refreshes Bun's cached listings and retries the original name and kind.
    A miss clears only when that retry succeeds. See "nested package candidates run nearest first and stop at
    the registered folder" in `packages/plugin/test/fresh-resolve.test.ts`, C6 in `packages/plugin/test/source.test.ts` and
    "a local plugin finds what is added to its node_modules, and nothing outside it" in
    `packages/core/test/plugin-fresh-resolve.test.ts` (link out, install above the folder, invalid names and malformed
    packages, with marker files and controls).
    If the child exceeds `RECHECK_LIMIT` (460 seconds), fails to start, exits nonzero or returns invalid output,
    every name in that pass stays missing. The loader logs one warning with the count and reason. See C4, C5 and C7
    in `packages/plugin/test/source.test.ts` and both C5 cases in `packages/core/test/plugin-fresh-resolve.test.ts`.
- Shell snippets in commands: `ConfigCommandPlugin` refuses them with `UntrustedError`. Proof:
  `test/config/command-shell.test.ts`.
- Agent, command, skill, compat skill and output style files: `ProjectTrust.supplies` for the path, `ConfigMarkdown` for
  the text, `ConfigTrust.sanitize` and `sanitizeCommands` for what they may say. Proof: `project-trust.test.ts`,
  `test/config/markdown.test.ts`, `test/plugin/output-style.test.ts`. When the project is the home folder or a filesystem root,
  `supplies` holds a project's or a local source to its own config folder and the folder the session started in, trusted
  for the session or not, because everything below home is inside the project
  (class 4): the "holds a config directory below a project at home to its own folder" rows of `project-trust.test.ts`
  (mutation: the pre-fix bound fails both). The config folder's own real path counts only when the folder is not a link out
  of the folder that holds it: the "holds a config folder that is a link out" rows (mutation: admitting the real path of
  the config folder whatever it is fails the 2 home rows). The bound never applies to the person's own sources, which are
  the user scope (the global config folder, the home entries, a vendor's user root) or the administrator's, wherever the
  session starts: the "does not hold the person's own sources when the project is home" rows (mutation: computing the
  bound for every scope fails 3 of the 4 rows, and the 2 end-to-end rows of `test/supplies-home.test.ts` in `packages/cli`).
- What a style and a skill may say to the model (class 8, prompt form): reading is the entry above, and it lets the text
  of a folder that is not trusted reach the prompt, so two things limit what that text is taken for. An output style from
  such a folder goes last under its own heading but does not replace the prompt's opening line, which says what the agent
  is for: `OutputStylePlugin` asks `ProjectTrust.trustedSource` at each request, the question `supplies` starts from (a
  source that is not a project's or a local one is the person's own, one in the project's folders follows the decision
  just made, one above them follows its own stamp). No style removes "Harness" or "Consent", where
  the rule about who can approve an action stands before the style's text. A skill's instructions are followed for the
  task it was loaded for, and the prompt says that a skill's claim of an earlier approval does not count. Whether a
  project's styles and skills should reach the prompt before the folder is trusted is the owner's open question. Proof:
  `test/plugin/output-style.test.ts` (six places a style can come from, three spellings of the key, before a grant, after
  one and after a revoke, the clone's claim of approval as the body), `test/project-trust.test.ts` (`trustedSource`),
  `test/session-system-prompt.test.ts` and `test/plugin/optimize.test.ts` (the sentences about approval), and
  `test/plugin/output-style-overlays.test.ts` (the default prompt and the five full model overlays, not the local-model prompt or the main-family block, under a style with no
  `keep-coding-instructions` key and one that sets it false: the approval sentence comes before the style's heading).
- A folder's `attribution` text (class 8, prompt form): `ConfigTrust` withholds it whole (kind `settings`) from an
  untrusted project or local document, because a project's field outranks the person's, `""` included; once the folder
  is trusted `resolveAttribution` ranks the scopes as before. Proof: the attribution rows of
  `test/config/config-trust.test.ts` and `test/config/trust.test.ts`. It reaches `system[0]` in the git section as an indented literal
  block, line for line, split on every line separator (`\n`, `\r\n`, `\r`, U+2028, U+2029), so no line can open a
  top-level section that an output style would cut at. Proof: `test/plugin/prompt-config.test.ts` (the separator table)
  and `test/session-system-prompt.test.ts`.
- Instruction files (`AGENTS.md`, `ORBIT.md`): `ProjectTrust.reachable`, asked by `ConfigInstructionPlugin` and
  `SessionInstructions`. A walk file in a folder above a trusted project is read wherever its links lead, as the
  reference reads it (owner, 29 Nov), even though that folder was never trusted; an import in it still waits for its own
  folder to be trusted. Until the project is trusted, nothing of the walk is read, the targets of such links included.
  Proof: "sends the files that links above a trusted project lead to, and holds an import there until its folder is
  trusted" and "reads no linked file above a project that is not trusted, and runs no step" in
  `test/session-instructions.test.ts`. Both readers then process every file with `ConfigInstructionFile.parse` (class 11). Its front matter is
  taken off by `ConfigMarkdown.split`, which finds the delimiter lines and parses and evaluates nothing, so a `---js`
  opener is not front matter and its text is kept as written, and a bare block is removed whatever it holds. Its comment
  blocks are found by a scanner that reads the file once, line by line, because the block lexer of a Markdown library
  takes seconds on a list item of a few thousand lines, and a clone chooses the file before anyone has trusted it.
  U+2028 and U+2029 do not end a line there, and the expressions that read a fence opener or a list item to the end of
  its line take them like any other character; so does the retry of `ConfigMarkdown.sanitize` with a lone CR, U+2028 or
  U+2029 in a front matter line. `ConfigMarkdown` also no longer calls gray-matter's own reader, whose test for a block
  of comments started again from each line start in a run of empty lines (class 7). Before, one such line of 100 KB
  after a run of fence markers or spaces, in an `AGENTS.md` or in a rule's front matter, held the instruction pass of a
  project that is not trusted for tens of seconds, and 100 KB of empty lines in a rule's front matter for seconds.
  Proof: the line separator rows of the two "on hostile input" tests of `test/config/instruction-file.test.ts` and the
  "front matter line or block" rows of `test/config/instruction-rules.test.ts` and `test/config/markdown.test.ts` (child
  processes with a deadline, against controls of letters), and the "long run of markers, spaces or empty lines" rows of
  `test/instruction-discovery.test.ts` (the pass of a project that is not trusted, against a control). Dropping the `s`
  flag of `fenceOpening`, of `listItem` or of the line match in `sanitize`, or reading through gray-matter's reader
  again, fails them.
  `ConfigInstructionPlugin` also asks `ProjectTrust.importable` of a walk file and a rule file whose real path is not the
  file itself while the project is home or a filesystem root (which contain everything below them), trusted or not: a link may
  lead out of the folder the session started in only to a folder the person has trusted, and only when the session started at
  that home or root folder and that folder is trusted for the session (`ProjectTrust.outward`; class 4). Proof, for the
  exception: the "loads a file that an instruction file linked to a trusted outside folder imports, with the session at the
  home folder" row of `test/instruction-discovery.test.ts` (mutation: ignoring the `outward` answer in `ConfigInstructionFile.leadsOut` fails it). Proof for
  the bound: the "keeps a link in a wide project from leading out"
  rows of `test/instruction-discovery.test.ts` (home and root projects, untrusted and trusted for the session, a shared, a
  local and two rule spellings, an ssh key and a credentials file, with plain controls; mutation: skipping the check fails 34
  rows). A rules folder that is a link is the same hole with plain files inside it, so the scan asks the gate of every folder
  with the path the walk built for it, not only of a link to a file (class 4): the "linked to a folder sends nothing from it"
  rows of the same file (a linked subfolder of `.orbit/rules`, `.orbit/rules` itself, `.orbit` itself, a subfolder linked to
  home itself, and the vendor's rules folder; home and root projects, untrusted and trusted for the session; mutation: asking
  the folder without its spelling fails none of the 20 rows alone, because the `supplies` bound refuses the same links, and fails all 20 with the `supplies` bound of f7f7e010 restored: each guard is enough, so the rows pin the two together). The note target asks the same filter (the "two names for one slot" rows of
  `test/instruction-notes.test.ts`, which run where a link to a file can be made; mutation: dropping the `leadsOut` term of the
  survivors filter fails them on Linux).
  `instructions_exclude` names files to leave out. Exclusion only removes files, and comes before `reachable` in both
  readers. `SessionInstructions` (the files a read brings, found by `InstructionTriggers`) asks `ProjectTrust.importable`
  on the file's real path just before it reads it instead, so a nested file that a link leads out of the project's
  folders sends nothing in a trusted project as well, and a session at the home folder has no root until that folder is
  trusted. A filesystem root is treated the same way: a session started at the root of the drive that holds the test's
  temporary folder loads a nested file and its import only once the root is trusted for the session, and a session below
  a root project trusted for the session is bounded by its own folder. The started folder is compared with the touched
  path on real paths that may differ in spelling (`same()` in `InstructionTriggers.walk`: another letter case, a trailing
  separator, an 8.3 name). Proof: `test/session-instructions.test.ts` ("a symlink to, trusted or not", "InstructionTriggers",
  "SessionInstructions at a filesystem root", "InstructionTriggers bounds the started folder by its real path"). A
  project's or local file's list is withheld while the folder is not trusted (`ConfigTrust`, kind `settings`): the lists
  of every scope are added up, so a repository's would hide the user's own files from the model. One pass follows at most
  256 import tokens (`MAX_IMPORTS`) over all the files of it, with one warning, because each token costs a walk of its path
  and a clone chooses how many a file holds and how many files it imports (class 15 on a bound of time; proof: 'follows no
  more import tokens in one file than the cap' and 'in one pass than the cap, however many files hold them' in
  `test/config/instruction-file.test.ts`, which count the paths asked about, not seconds; mutation: following every token
  fails the first, 10,002 asked against 256, and the cap per file alone fails the second; across the separate loads of a
  refresh, the "looks up no more import tokens in one pass than the cap, spread over the walk's files and rule files" row
  of `test/instruction-discovery.test.ts`, which an allowance per load fails).
  Proof: `test/instruction-discovery.test.ts`, `test/session-instructions.test.ts`,
  `test/config/instruction-file.test.ts` (the hostile inputs run in a child process with a deadline) and
  `test/config/trust.test.ts`.
- Local variants (`ORBIT.local.md`, and the reference vendor's local name with compatibility on) are repository-supplied
  files like any shared file: they are looked up in every walked folder, with a slot of their own beside the shared names
  (`ConfigInstructionFile.pick`), and meet the same `reachable` gate, the same exclusion and the same imports. Proof: the
  "keeps a project's imports inside the project until its holder is trusted" block of
  `test/instruction-discovery.test.ts` (a local name that is a link out, and an import outside from a local file, each
  trusted and not, with the label `local` on the file and on what it imports) and the "does not inject ORBIT.local.md
  when it is a symlink out of the project" rows of `test/session-instructions.test.ts` (the lazy read).
- The managed instruction file (`ORBIT.md` in the folder the `ManagedSettings` snapshot was read from): the folder is
  the administrator's, so the file loads whatever the project's trust decision is and `instructions_exclude` never
  applies to it or to what it imports. Its imports inside the project load as a project file's do; an import outside the
  project waits for the project under the rule a project file's import meets (`ProjectTrust.bounded`: the project is
  trusted, and can be trusted for good or is the folder the session started in), so a home project trusted for the
  session does not open it to a session below home. A refused one is an import warning for the project root when a grant
  of it would open the import, and names no folder when none would (class 1, 3, 7). A file that is there and cannot be
  read makes the source unavailable, so policy text already admitted stays. Proof: the "loads the managed instruction
  file" block and the "managed file is bounded" rows of `test/instruction-discovery.test.ts`, and "SessionInstructions
  holds an administrator's import from outside to the project's rule" in `test/session-instructions.test.ts` for a file a
  read brings.
- Rule files (`rules` folders: `<folder>/.orbit/rules` in each folder of the walk, the vendor's `rules` folder in a root of
  another product while compatibility is on, `rules` in the config folder, and `rules` beside the managed file; read by
  `ConfigInstructionRules.scan` and loaded by `ConfigInstructionPlugin` and, for the folders a read passes through, by
  `InstructionTriggers` and `SessionInstructions`; classes 1, 4, 6, 7, 11 and 14). The scan opens nothing before the gate:
  a network spelling, or a link that leads to one, is refused without disk access (`ProjectTrust.leads`), and the loader's
  own check of whether a rules folder is there to watch skips such a folder before it stats it (proof: the "never stats,
  lists or watches a share that a rules folder of the project links to" rows of `test/instruction-discovery.test.ts`,
  Orbit's and the other product's rules folder, trusted and untrusted, Windows with link rights; mutation: dropping the
  share term of that check fails both), a folder is
  entered once under its real path so a link loop ends, and a project rule's folder and every file is asked of
  `ProjectTrust.reachable` and `ProjectTrust.supplies` on its real path at start (the stricter answer wins, so a rule in
  a folder above an untrusted project waits for trust, as the instruction file there does) and, when a read passes
  through, of `ProjectTrust.importable`, or for a rule of a folder above the project (never one inside it), `reachable`
  again on where it leads now, which must still be the file that was found. A folder above the project keeps the
  reference's instruction walk, which follows links: once the project is trusted, its rules are read wherever their
  links lead, as the instruction file beside them is, and `supplies` bounds nothing there (proof: the "reads a rules
  folder above the project that is a link" and "reads a rule file above the project that is a link" rows of
  `test/instruction-discovery.test.ts`, and the "link out of a rules folder above the project" rows of
  `test/session-instructions.test.ts`, each with its untrusted half and a plain rule as the control; mutation: bounding
  a source above the project to its own folder in `supplies`, as before trust-first part 2, fails the four trusted
  halves). So a rules folder, a subfolder or a file of the project's own folders that is a link out of the project is
  skipped alone, trusted or not at injection, and a nested rules folder that is a link out is never listed or read.
  A project or personal rule that cannot be read costs only itself, with one warning that names it; the administrator's rules
  fail closed (proof: the "a managed rule that answers nothing keeps the admitted instructions" and "a managed rule that fails keeps
  the admitted instructions" rows of `test/instruction-discovery.test.ts`, with a readable control; mutation: dropping the
  managed check in `rules()` fails both). The same holds for a project's or a local instruction file of the walk
  (`AGENTS.md`, `ORBIT.local.md`, the other product's names): one that answers nothing or fails to read is left out with one
  warning that names it, and the next name of its slot in that folder takes its place (proof: the "a shared instruction
  file that answers nothing" rows and their siblings, which are shared, local and shared with a second name, untrusted and
  trusted, with a readable control, in `test/instruction-discovery.test.ts`; mutation: returning the source as unavailable
  from `readSlot` again fails 12 of them). The administrator's file still fails closed (proof: the "reports an unavailable
  source" and "lists no files for an agent" rows of `server/test/session-instructions.test.ts`, with "leaves an unreadable
  project ORBIT.md out" and "keeps the source available when a rescan cannot read a project file" as the controls;
  mutation: `managedSource` answering `nothing` for an unreadable file fails the two). No list of `instructions_exclude` drops an administrator's rule, at the start (the "excludes the rules of the person
  and the project ... and never the administrator's" row of `test/instruction-discovery.test.ts`) or when a read brings in
  one that waits (the "injects an administrator's waiting rule that a user list excludes" rows and their project siblings
  in `test/session-instructions.test.ts`, with the person's rule under the same list as the control; mutation: dropping
  the managed term of the exclusion check in `SessionInstructions.load` fails all four). One scan lists at most 256 rule files and compiled globs are kept. One read of a
  file looks at no more than 256 rule files over all the folders it passes through, with one warning (proof: 'looks at no
  more rule files in one read than the budget, over all the folders it passes through' in `test/session-instructions.test.ts`;
  mutation: raising `MAX_RULES_PER_READ` fails it), and the rules of one read share one set of handled files, so a file that
  many rules import is walked once per read (proof: 'opens a file that many rules import once in a read, not once per rule';
  mutation: a set of its own per rule fails it, 201 opens against 2). `InstructionTriggers` keeps what a folder listed
  for a short while and until a rescan, so a second read of the same folder lists nothing again (proof: 'does not list a
  nested rules folder again on the next read, until a rescan'; mutation: `CACHE_MILLIS = 0` fails it; the ageing out itself has
  no test; the rule files themselves are opened again on every read), and `ConfigInstructionRules.scan` asks the gate of a
  folder and of a file reached through a link, not of a plain file in a folder the gate accepted (proof: the "does not ask
  it of a plain file" row of `test/config/instruction-rules.test.ts`). Two more budgets bound part of what a pass costs
  (class 15). The import allowance is the pass's (FU-M4-r5-pass-budget): one pass follows at most `MAX_IMPORTS` (256)
  import tokens over every file of it, the instruction files of the walk, the rule files of every folder and what they
  import, with one warning, and remembers a missing target and an importer's refused one so that a token written again
  costs nothing (proof: the "in one pass than the cap, however many files hold them" and "does not walk a missing target
  again" rows of `test/config/instruction-file.test.ts`, counting the paths asked in one load; mutation: the cap per file
  alone fails both; and the "looks up no more import tokens in one pass than the cap, spread over the walk's files and
  rule files" row of `test/instruction-discovery.test.ts`, which counts the lookups of one untrusted refresh over five
  files of 256 missing imports each; mutation: a fresh allowance for each `ConfigInstructionFile.load` call fails it, 1,280
  lookups against 256). The folder budget is the pass's too: one scan of a rules folder with no budget given enters at
  most `MAX_FOLDERS` (256) folders, empty ones included, with one warning (proof: the "enters at most MAX_FOLDERS
  folders" row of `test/config/instruction-rules.test.ts`, counting the `leads`, `isDir` and gate calls over 2,048 empty
  folders; mutation: the scan without the budget fails it), and a refresh, which scans two rules folders (Orbit's, and
  the other product's while compatibility is on) in every folder from the one the session started in up to the project
  root, shares one `FolderBudget` of `MAX_FOLDERS` over the person's rules folders and all of those, with one warning
  (proof: "enters at most MAX_FOLDERS rules folders in one refresh, over every rules folder of the walk", untrusted and
  trusted, and "spends the person's rules folders and the project's from one budget for the pass", in
  `test/instruction-discovery.test.ts`; mutation: a fresh budget for each scan lists 1,608 folders against 264). The
  person's rules folders are scanned before the project's, and the administrator's rules folder has a budget of its own,
  so a clone's folders cannot keep either from loading (proof: "loads the administrator's and the user's rules whatever
  the project's rules folders hold"; mutations: the administrator's folder spending from the pass budget, and the
  project scanned before the person, each fail it). One read shares one budget over every folder it passes through, and
  a folder a recent read remembered spends nothing (proof: "enters at most MAX_FOLDERS folders in one read, over all
  the folders it passes through" in `test/session-instructions.test.ts`; mutation: a budget for each scan fails it). A
  scan the budget cut short holds only part of its folder, so it is not remembered, and a later read with budget left
  scans that folder again (proof: "loads a rule that a read starved of folders missed, on a later read with budget left"
  and the second read of the row above; mutation: remembering a scan cut short fails both).
  Before, each scan had its own budget, and a clone that filled every rules folder on the way with empty subfolders
  delayed the first request of a session started a few levels down by about 28 s on Windows (FU-M4-r2-rule-scan, fixed).
  A pass is a refresh, a read of the folders on the way, or a request for note targets. What is left unbounded is the
  number of passes: a watcher, config or trust event, or a read after the 30 seconds a listing is kept, runs one more,
  each within the import allowance and the folder budget of its pass. The reference walks nested rules folders on every read in the
  same way and has no such cap (they are Orbit's own limits). A rule or
  instruction file of a read that fails to read for another reason (a file another program holds open) costs only itself,
  with one warning (proof: the "still hands over the other nested files of a read when ... fails to read" rows of
  `test/session-instructions.test.ts`).
  The person's and the administrator's rules are theirs: only the network refusal applies. The `paths` key is read only
  from the block `ConfigMarkdown.split` finds, only by `ConfigMarkdown.parse` (YAML, never evaluated; a block that
  does not parse makes the rule unconditional, with one debug line), and a pattern only chooses when text the folder
  already supplies is shown: it never names a file to read. Patterns match the path from the base, both real, with
  `FSUtil.contains` on the two real paths deciding containment (`ConfigInstructionFile.ruleMatches`); the number and
  the length of patterns are capped, and so is the work of reading them (class 7): a block whose YAML aliases come to
  more than its text is refused before `paths` is read (`ConfigMarkdown.Oversized`, class 7 below) and its rule waits and
  matches no read, and within what the text allows, the comma split and the brace expansion of one rule draw on one
  allowance, spent on what they read and build whether it is kept, empty or refused, so braces that spell out nothing
  stop as a list of kept patterns does, and a rule that had kept nothing by then waits and matches no read (proof: the
  "work allowance" rows of `test/config/instruction-rules.test.ts`, a child process with a deadline over aliased, empty,
  refused, comma-only, over-long and short-part values, where the aliased rows are refused when the block is read;
  counting kept patterns only, as before, costs each of the two rows written out that keep nothing 0.6 to 0.9 seconds
  of processor time; the "keeps what it had kept" row of the same file, where two aliases that the text allows spend
  the allowance after two patterns are kept and two thousand are refused whole; and the "keeps a rule whose paths" rows
  of `test/instruction-discovery.test.ts`, the instruction pass of a project trusted and not, and the "injects no nested
  rule whose paths keep nothing" row of `test/session-instructions.test.ts`, a read below a nested rules folder, where a
  rule of empty spellings, written out or through aliases, waits instead of applying; that each step of the expansion
  pays too, and not the split alone,
  is pinned by the "charges each step of brace expansion" row of `test/config/instruction-rules.test.ts`, where two
  parts of 340 empty groups spend the allowance before a later pattern is read and one part does not, and deleting the
  charge in `expandBraces` reads the later pattern in both). Compiling a pattern strips its trailing slashes in one pass from the
  end: an expression such as `/\/+$/` is tried again at each slash of a run that another character follows, and 64 rule
  files whose spellings ended that way held each read below their folder for 17 to 29 seconds on Windows (proof: the
  "strips the run that ends a pattern or an import token" row of `test/config/instruction-rules.test.ts`, a child
  process with a deadline over rules, `!` rules and the matcher of a read against controls of letters, and the "end in a
  long run" row of `test/session-instructions.test.ts`, reads below such folders against a folder of letters; putting
  the expression back fails both). `ruleMatches` (class 7) matches rule paths with Bun's glob matcher, whose time grows with the path and the pattern and cannot blow up, and matches nothing for a path over 1,024 characters or 32 segments, because a repository writes both the pattern and the file name (proof: the "bounded time" row of `test/config/instruction-rules.test.ts`, a child process with a deadline, over a path whose file is named `b` so that no hostile pattern matches early; restoring the old `ignore` matcher fails the rows at seconds each, Bun.Glob passes). The file is looked at again, by where it leads now, when it is injected. Proof: the
  "loads rule files" block of `test/instruction-discovery.test.ts`, `test/config/instruction-rules.test.ts`
  and the "rules that wait for a matching read" block of `test/session-instructions.test.ts` (the swapped-link rows,
  trusted and not, and the network decoy).
- `@path` imports in instruction files (`ConfigInstructionFile.imports` and `load`, called by `ConfigInstructionPlugin`
  and `SessionInstructions`; class 1, 4, 5, 6 and 7). A token is hostile input: it is found by one linear pass over the
  lines (no Markdown library), the underscores that close an emphasis before it are stripped in one pass from the end
  (an expression there made an instruction file of 200,000 underscores after `_@` hold a read below it for 39 seconds
  on Windows; proof: the import row of "strips the run that ends a pattern or an import token" in
  `test/config/instruction-rules.test.ts` and the `underscores` row of "end in a long run" in
  `test/session-instructions.test.ts`), and a token with a control character is dropped alone, never joined into a
  path. For each
  import, before it is statted, resolved, read or watched: a network spelling (`//host/share`, `\\host\share`) is
  refused without any disk access, in every scope. A user-level file's import is followed to its real path
  (`ProjectTrust.leads`, which names a link to a share as the share without opening it). A project file's import is
  followed only while it stays in the folders the rule below accepts (`ProjectTrust.reach`): the folder that holds it is
  followed to its real path, and the import is read as a link only while it lies in one of those folders, so a link that
  leads out is answered with where it points, which is not looked at, and one that leads out and back in is refused. A project file's import must
  really lie (real paths, whatever the trust decision) inside a project folder that can be trusted for good, or inside the folder
  the session started in when that folder can be or is trusted now; the home directory and a filesystem root can count only once a person trusts them for the session, and then only as the folder the session started in, so a session or repository at `~` that nobody trusted does not open the home
  folder to a downloaded folder's `@~/.ssh/id_rsa` (`ProjectTrust.importable`), and be accepted by
  `ProjectTrust.reachable`. That rule is asked of where `reach` led, so nothing of a refused target is statted, resolved,
  read as a link or read; the folders on the way to it are (proof: "refuses an import out of the project, by a link or
  by its path, without probing the target, under its spelling" in `test/instruction-discovery.test.ts`, with a file
  system that counts every stat, real path, link read, `isFile` and read of the target and the spelling). An import the
  rule lets in, or the holder opens, is then followed to its real path, which is what is read, and a place there that a
  link read did not show (a mount point) is asked about again ("an import that resolves out of the project without a
  link ..." in the same file). An import
  that fails it is skipped with one `ImportWarning` per importer and spelling, named by that spelling and not by where a
  link in it leads, unless the folder that holds the importing file opens it (`ProjectTrust.outward`, asked only after `importable` refused,
  and kept for one pass). A file in the project's folders is held by the project, the canonical root's decision and not
  the folder the session started in, so a grant for a subfolder opens nothing and a linked worktree follows its
  repository; it opens when that is trusted now and can be trusted for good, or is the folder the session started in, so a
  session below `~` stays bounded even when the home project is trusted for the session. A file outside the project's
  folders (one above it, or one a trusted file brought in) is held by the folder a Location there is decided by, its
  project's canonical folder (`ProjectTrust.folder`), which is what a grant of the holder's folder trusts, so a linked
  worktree is held by its main checkout; it must be trusted now and able to be trusted for good, and the project must
  open as well; a home
  directory or a filesystem root never holds. That folder is read from the files as `Project.resolve` reads them
  (`Project.canonical`: the nearest `.git` or `.hg`, and for a linked worktree that its repository lists the main
  checkout `GitLayout` reads), so asking about a holder nobody opened writes no project row (which the Open dialog
  would list), publishes no `worktree.resolved` and starts no process, before or after the holder is trusted; a holder
  whose files do not settle it (a `.git` that git stops at and that no layout reads) keeps its import out, even once its
  folder is granted. Proof: the rows of "asking about an outside holder leaves nothing behind" in
  `test/session-instructions.test.ts` (a folder above the project, a git folder and a linked worktree outside it, and the
  unsettled holder; mutation: `Project.resolve` in `outward` again writes the rows and starts git in the trusted holder)
  and "Project.canonical" in `test/project.test.ts`, which checks each answer against `Project.resolve`. A chain does not inherit: what `~/team/rules.md` imports waits for
  `~/team`. The warning carries the `directory` whose trust would lift it, unset when no grant made from this session
  could, and its text names that folder through `plain` and the command that trusts it (`trustCommand`: `orb trust` with
  the folder quoted for a shell, or the words to type when no quoting is safe), because a bare `orb trust` trusts the
  shell's own folder (classes 3 and 9). In the TUI `/memory`, choosing the warning asks the server which folder it would
  trust for that `directory` (`GET /api/location/trust`), names the server's answer through `plain`, and on yes posts
  that same folder (`POST /api/location/trust`); the warning's own text is never what is granted. Neither route opens a
  Location at a folder that has none open: it decides that folder from its files (`ProjectTrust.decidedBy`) and records
  only the grant, so answering no or yes writes no project row, publishes no `project.*` or `worktree.*` event and starts
  no process there (rows 19 and 20 of `packages/cli/test/trust-question.test.tsx`). The grant publishes
  `Trust.Event.Updated`, the instruction plugin refreshes, and the next request carries the import with no restart; a
  grant that lands while a refresh runs is seen by the refresh after it. Proof: the I5 rows of
  `packages/server/test/session-instructions.test.ts` (through the Location trust route), the held-import rows of
  `packages/tui/test/component/dialog-memory.test.tsx`, and "a grant of the import's owner that lands while a pass is
  held is not lost" and "a grant of a linked worktree that holds an import opens it, and its warning names the main
  checkout" in `test/session-instructions.test.ts` (each granted through the route's `ProjectTrust` of a Location at that
  folder). A user-level file's import is gated by the network refusal alone, and the network refusal holds in every scope,
  trusted or not. A file the model's reads load later imports only from where `ProjectTrust.importable` accepts, which includes the folder the session started in while it is trusted: a session started at home, with home trusted for the session, reads a nested file's import of `~/.ssh/config`, as the reference reads an include inside the folder it started in (`test/session-instructions.test.ts`, "a nested file's import of a file in a home session is read"). No instruction file or import is held to the Read rules, as in the reference ("an import of a file under a Read deny is read"). `instructions_exclude` is asked before the file is opened, a name outside the text extensions and
  a NUL in the text are refused, and a missing target that the rule allows, a folder or a pipe is skipped silently. The watch set is the real
  path of each import that was read, and nothing refused is ever subscribed. The managed and local files have their own
  rows above; the managed file's imports from outside wait for the project to be trusted. Proof: the `imports` and `load` blocks of
  `test/config/instruction-file.test.ts`, the "follows @imports", "keeps a project's imports inside the project until its holder is trusted" and "lets a trusted
  holder import from outside the project" blocks of `test/instruction-discovery.test.ts`, and `test/session-instructions.test.ts`, whose "home folder" blocks pin the repository-at-home row.
- Paths that a file tool is given: `ProjectTrust.escapes`, asked by `FileAccess.resolve`. The `edit` tool's `validate`
  reads the file before any permission is asked, so it reads only when `resolve` reports no `externalDirectory`: a link
  out of an untrusted project is not read until the folder it leads to has been approved. Proof:
  `test/file-access.test.ts`, `test/tool-edit.test.ts` (that link, with a trusted project as the control),
  `test/tool-write.test.ts`.
- Language servers and formatters: `ProjectTrust.trustedAt(file)` per file in `Lsp.diagnostics`, `Lsp.request`, `Lsp.send` and
  `Formatter.file`. It needs the Location's project trusted, and a file outside the project's folders also needs the
  folder that owns it (found as `Project.root` finds one, from the real folder of the file) to be trusted. It decides the
  spelling the tool and the spawned program act on and the real path, and the real path needs a trusted owner, and so does the
  target of every link on the spelling that is not on the real path's own walk (the stricter answer wins, class 3), so a
  link in an untrusted folder, with or without a marker, that leads into a trusted one is refused, as are a link that leads out,
  a dangling link, `..` and the Windows case of a name. A refused file is skipped. Proof: `test/lsp.test.ts`, `test/lsp-trust.test.ts`,
  `test/plugin/lsp-diagnostics.test.ts` (a Write by `~`, Git Bash, Cygwin, WSL, trailing dot and space and case
  spellings), `test/formatter.test.ts`, and `test/tool-lsp.test.ts` (the `LSP` tool's new actions refused while the folder
  is untrusted, with no server started). The git ignore check of `Lsp.ignored` runs only after the request has passed
  this gate and checks the folder's trust itself (`test/lsp-ignored.test.ts`, the untrusted row), in the trusted Location's repository, through `Git.Service`'s resolved executable, with the paths on stdin.
  `trustedAt` refuses a device spelling, a share spelling outside the project's folders, and a file that a link on its
  way leads to one, before any file system call names it (classes 4 and 6; `test/lsp-trust.test.ts`, "a link to a share
  or device is refused before any file system call", and `test/tool-lsp.test.ts`, "LSP tool: a link to a share or
  device"). A share in the project's own folders is where the person opened the project, as `FileAccess.locate` allows
  it (Windows, `test/lsp-trust.test.ts` and `test/tool-lsp.test.ts`, "a project opened at a share"). The late-problems
  reminder asks `trustedAt` again for each touched file at every drain, so a revoke holds from the next step
  (`test/lsp-reminder.test.ts`, "the drain asks the file's folder at the drain"), and finds a file by its real long
  path (`fs.real`, the system's own real path with the case and long names the disk uses, taken only after `trustedAt`
  allowed the file; a file that is not there keeps its own spelling, and one whose real path the system refuses is
  skipped alone with one log line while its siblings still drain, `test/lsp-drain.test.ts`, "still hands over a
  sibling's problems when ..."). The check after a
  Write reads the file from the Write tool's own output and never resolves the model's input in its place, so a hook
  that replaced the result costs that Write its diagnostics (class 3; `test/plugin/lsp-diagnostics.test.ts`, "LspPlugin
  through the runner"). A Location that is a junction or link to a subfolder of a repository hides no ignored result:
  accepted, as the reference does the same.
- The file-change reminder (`FileChangeReminder`, `packages/core/src/file-change-reminder.ts`) reads again, at each
  logical step, a file the session wrote, and on the first step of a main session (one with no parent) in a process it
  rebuilds what the session saw from the history it is given, which `orb session import` can bring from a file or URL. Both resolve a path once
  with the read tool's resolver (`FileAccess.locate`: a share or device spelling is refused before any disk is read,
  then a device or, outside Windows, anything but a file or folder), and check and read that same target. The re-read
  (`FileChangeReminder.gate`) asks `ProjectTrust.reachable` on it at every step, skips a name in the project that the
  resolver now finds leading out of it (even in a trusted project, where the read tool would ask), skips a file outside
  the project whose real path is no longer the one its write resolved (`FileLedger.Seen.place`, kept by Write, Edit,
  Patch and NotebookEdit), so a link or junction swapped in for the file, its folder or any folder above it cannot move
  the read, and asks `Permission.denied` for `Read` on the
  file and on where a link now leads, and for the `external_directory` request of a file outside the project; a refusal
  skips the file silently and keeps it. An ask rule does not stop this re-read of a file the session wrote. The rebuild
  treats every name in history as hostile (class 5): it keeps only a file inside the project that passes the same gate
  and that `Permission.allowed` says the read tool would read with no question, so a file under an ask rule (the
  built-in `.env` asks, a rule the person wrote, a link onto such a file) is neither seeded nor read. It reads from
  disk only for an `Edit` in history and for each file a completed `Patch` adds, updates or moves a file to (the names
  come from the Patch tool's own parser and pass the same gate and `Permission.allowed` check), and reads at most the
  newest 100 files. The path and the changed lines go only in
  the reminder's data block. The re-read changes no freshness record while it runs: each change is an entry's commit,
  run after the rows are posted and only while the record is the one it checked (`FileLedger.settle`), so a deadline,
  an interruption, a failed read, a refusal or a compaction meanwhile leaves every stale refusal in place (class 7;
  the "collection that ends early" rows). A file that is slow to check or read, in the re-read or in the rebuild, is
  left out on its own: files start within a budget, each with half of it to finish (past the budget's end if need be,
  so no check is counted that the budget cut short), all below the producer's deadline, and the comparisons run
  smallest first, so one slow or hung file costs only its share. When the budget covers only part of the files, the
  re-read takes the newest first and goes on at the next step where the last one stopped (a scan the ledger keeps per
  session), and the rebuild works from the newest call back, so it leaves out the oldest (class 7; the same rows and
  the "budget smaller than one pass over the files" rows). Proof: the "re-read gate" and "rebuild after a restart" rows of
  `test/durable-reminders.test.ts` (an outside file after a revoke, a project file swapped for a link out with and
  without trust, a table of the file, its folder and a folder above it swapped for a link or junction into another
  outside folder, for a file outside and inside the project, trusted and revoked, a dangling link, a deny on a link's
  target, an `external_directory` deny, outside spellings in history including `~`, `..` and shares, ask-ruled names
  from a failed write, a write, a read, an edit and a patch, outside spellings named in a patch, and a pipe marker server and device names that are never opened).
  The rows that link a file need links, so they run on Linux or with Developer Mode; the rows that swap a folder use a
  junction on Windows, which needs no privilege.
- The rehydration after a compaction (`SessionRehydration`, `packages/core/src/session/rehydration.ts`) reads again,
  with no one watching, the five newest files that the history before the checkpoint names (its reads, edits, writes,
  notebook edits and patches, and the files the previous rehydration row lists, which an import or a fork can supply),
  and the session's plan file. In a folder that `ProjectTrust.trusted()` does not trust it reads no file at all (class
  1). Each name is resolved once with the read tool's resolver (`FileAccess.locate`, which refuses a share or device
  spelling before any disk is read and follows links with readlink only). A file whose links lead to a share, directly
  or through a folder that links to one, keeps its place among the five without being opened: no stat, real path or read
  reaches it, and the gate then refuses it (class 4, the door rule that a share is refused before the disk is touched).
  Any other name is asked whether it is a folder at the real place its links were checked to lead to, and a folder takes
  none of the five places. The target then passes `FileChangeReminder.gate` at this moment (class 4):
  `ProjectTrust.reachable` on the real path, a file outside the project only while its real path is the place the
  session's write recorded (a file outside that the session only read is skipped), and the `Read` and
  `external_directory` deny rules on the file and on where a link leads (class 8). A file the ledger held no record of
  before the compaction, which only history names, is read only when `Permission.allowed` says the read tool would read
  it with no question, so an imported `Read` of an ask-ruled `.env` is never read unattended (class 5); so is a file the
  ledger knew that is now a link, so an ask rule on where it leads keeps it out too (class 8). The read is the
  read tool's reader on the target the gate returned; a folder, a binary file, a missing file or a refusal is dropped,
  and an image, a PDF, a truncated page or a file over 5,000 tokens becomes a one-line note that names it (class 7).
  The plan file (`~/.orbit/plan/<session>.md`) is named only for a session ID of the plain shape (`ses_` and word
  characters), so an imported ID with a separator or `..` names no file (class 5). It is refused when its path is
  spelled as a share or a link on its way names one, before any disk is read; then the real path of the plan folder
  itself and the real file are taken once, and the file is read from that real path only while it sits directly in
  that folder, so a link out of it or below it, or a dangling link, gives no plan (class 4). File,
  plan, skill and subagent text goes only in the row's fenced data blocks, and a path, description or error in harness
  text is put on one line (class 9). Proof: `test/session-rehydration.test.ts` (the untrusted row and its trusted
  control; a file swapped for a link to an outside marker, a dangling link, an in-project link, `..`, case and Git
  Bash spellings, three share spellings and two device names; deny rules on the file and on a link's target, an
  `external_directory` deny, an ask rule in both columns, an ask rule on where a link leads in both columns; an outside file written, only read, and with its folder
  swapped for a junction; imported names outside the project and a previous row's forged list; the plan file as a link
  out, a link below the plan folder, a dangling link and on a share home with no share touched; imported session IDs
  with `/../`, `..`, a path tail and one that comes back to another session's plan, which the import now refuses, with
  an imported ID Orbit made as the control; and one row per door for a link that leads to a share: a file the ledger knew swapped for a link to a share
  file, a file only history names that links into a folder linked to a share, and the plan file as a link to a share,
  each reached by readlink alone and not replaced by an older file, beside a dangling link, a link to an outside secret,
  a plain control, and skill and subagent text that names a share, which touches no disk). The link rows run on Linux or
  with Developer Mode, and the share link rows on Windows only, where such links exist.
- Executables that Orbit looks up itself (`git`, `rg`, shells, formatters, language servers, the sandbox tool, the
  Azure CLI check): `which` in `packages/util/src/which.ts` reads `PATH` and Orbit's own `bin` folder and never the
  working folder. It skips an empty or relative `PATH` entry such as `.`, so the working folder is reached only through
  an absolute entry that names it (a child handed a relative entry is in Known gaps). Proof:
  `packages/util/test/which.test.ts`, `test/ripgrep-binary.test.ts` (including a ripgrep that only a `.` entry reaches,
  which every search reports as not found), `test/util/git-executable.test.ts`. The search tools and `orb doctor` find
  ripgrep with one function, `findRipgrep` (`packages/util/src/ripgrep-path.ts`: `which` over `PATH`, then the
  copy in the `bin` folder), and the doctor's git line uses `which` too, so the doctor never names a
  program that Orbit would not start. Proof: `packages/util/test/ripgrep-path.test.ts`, `packages/cli/test/doctor.test.ts`
  ("orb doctor finds programs as the runner does": a relative entry on POSIX, the `bin` folder copy, a quoted entry on
  Windows). `orb flow` finds git with `which` and starts it by that full path (`packages/flow/src/git.ts`), so on Windows
  a `git.exe`, `git.bat` or `git.cmd` in the repository never runs even without `ProgramLookup.install()`. Proof:
  `packages/flow/test/git.test.ts` ("windows: starts the git that which finds, by its full path").
- The PowerShell parser host (`packages/core/src/shell/powershell-parse.ts`): Orbit asks PowerShell's own parser what a
  command does and reads a summary of the syntax tree. The host is `pwsh`, then `powershell` on Windows, found with
  `which` (never the working folder; nothing on `PATH` is no host) and started by its full path through
  `CrossSpawnSpawner`. Only a snap launcher that `PATH` did find is swapped, on Linux, for the real binary at a fixed
  package path. The host runs in the system temp folder,
  with `-NoProfile -NonInteractive -NoLogo -EncodedCommand` and no temp file, and with PowerShell's usage data and
  update check turned off. A parser runs one host, and up to four while texts are slow; each reads one request per line of its stdin: an id and the command
  text as base64, which the script decodes into a variable and only parses, so the text never reaches the command line
  or the script's source. An answer must carry its request's id, and a host that does not answer in time is closed.
  Every failure (no host, spawn, timeout, exit, empty output, bad JSON, too long, parse errors) is an invalid result
  that callers read as "ask". Proof: `test/shell-scan/powershell-parse.test.ts` (the real parser on the hiding spellings listed in its row tables, the injected
  host for each failure, and `.exe`, `.bat` and `.cmd` decoys in the working folder with a control that runs them).
- The shell guard (`packages/core/src/shell/guard.ts`) and its bare-repository probe: for a command that runs git at any
  level (by name, by path, through `xargs` or `find -exec`), the guard walks from the working folder, each folder the
  command changes to, each `git -C` and each literal `--git-dir` or `GIT_DIR` value up to the root, as git's discovery does. It
  only stats and reads small `.git` files and never runs git. Before it stats any of `.git`, `HEAD`, `objects`, `refs` or a
  worktree's `gitdir` file, it asks `LinkShare.of` about that path: a part that is a share, or leads to one through a link the
  repository ships, is never stat-ed and counts as `indicators` (or `unverified-gitdir` for `.git`), so it asks. A folder with no valid `.git` (a directory holding a regular
  file `HEAD`) that holds any one of a `HEAD` file, an `objects` folder or a `refs` folder is a finding `indicators`. A `.git`
  file is trusted only when it is one line `gitdir: <path>` of at most 4 KB that names a linked worktree whose `gitdir` file
  names this folder back, or a folder under an enclosing repository's `.git/modules`; any other is `unverified-gitdir`, and
  its text is data (class 5): it is never handed to git and never opened when it names a share. A git directory named on the
  command line other than the repository's own is `git-dir`. The probe runs in an untrusted folder too, because it is the
  protection for one: its result only adds a finding to the shell request's metadata, which shell-safety-12 turns into an
  ask. Every path the guard resolves is judged on its real place (`ProjectTrust.leads`, then `FSUtil.contains` on two real
  paths), and a share is named without being opened (the rows "the bare-repository probe and links to shares" record the stat calls). Proof: `test/shell-guard.test.ts` (the link, dangling
  link, new-file-under-link and numeric-link rows run trusted and untrusted; the probe, share, Windows spelling and finding rows run trusted;
  the rows for input over the length limit run in a project with a link that leads out and nothing trusts). Input the
  analysis cannot read is split into fragments, whose `cd` targets and plain words go through the same containment and
  `access.escaped` checks as analysed input.
- Shell commands outside the tool's own call: the `!` spans of a slash command go through the same gate
  (`ShellGuard.authorize`) as the shell tool, so a deny, a folder outside the project and input Orbit cannot read are
  judged the same way (class 12). Proof: `test/config/command-shell.test.ts`, `test/shell-guard.test.ts`.
- The sed flavor probe (`SedScript.flavor` in `packages/core/src/shell/sed.ts`): to decide whether a `sed -i` command can be
  computed by Orbit, it runs the shell the shell tool uses (a full path it was given, started through the injected
  `ChildProcessSpawner`) once with the fixed script `sed --version`, nothing on stdin, the given environment only, in the
  system temp folder (never the project, so a relative `PATH` entry cannot reach a planted `sed`), with a 3 second deadline
  and a capped read. No repository text reaches the probe. A timeout, a failed start and a non-zero exit are no output, which
  is `unknown` (no emulation) outside macOS. The emulator itself reads no file; the caller that wires it (shell-safety-15b) adds
  its own rows. Proof: `test/shell-analysis/sed.test.ts` (`SedScript.flavor`: one process per shell and `PATH`, the arguments,
  working folder and environment, the exit, failure and hang rows).
- Programs that Orbit starts by a bare name (`hg`, `node` or `uvx` as the command of an
  MCP server, the pager's `cmd /c more`): on Windows Bun's spawn, Node's, cross-spawn and `cmd.exe` look in the working
  folder before `PATH` for a bare name, unless the process that starts it has `NoDefaultCurrentDirectoryInExePath`.
  Every Orbit process sets it in its own environment first (`ProgramLookup.install()` in
  `packages/util/src/program-lookup.ts`, called at the start of each entry, see class 10). `CrossSpawnSpawner` in
  `packages/util/src/cross-spawn-spawner.ts` installs it again before every launch, gives every child the variable too,
  a `.cmd` started by its full path included, and stops a running process with the `taskkill.exe` of `System32`. Proof:
  `packages/util/src/program-lookup.test.ts`, `test/effect/cross-spawn-spawner.test.ts`, `test/project.test.ts` (a
  folder with `.hg` and an `hg.exe`) and `test/mcp.test.ts`, and the `test/program-lookup.test.ts` of `packages/cli`,
  `packages/sdk` and `packages/server`. They delete the variable from `process.env` first, and those that run a decoy
  plant real `.exe` files. The language server client starts its server through the spawner, and `test/lsp-spawn.test.ts`
  runs it against `.exe`, `.bat` and `.cmd` decoys with a copy on `PATH` as the control. `test/program-decoys.test.ts`
  does the same, on Windows only, for a configured formatter's command head, for a hook command run by each of
  PowerShell, Git Bash and `cmd` that is installed on the machine (the user's own hook, with the project's decoys in the
  Location's folder), and for the shell tool in each of those shells. It also pins that `ShellSelect.resolve` gives each
  shell as a path outside a working folder that holds decoys of it. Its mutation: with `ProgramLookup` no longer setting
  the variable, the formatter row and the `cmd` rows fail; the PowerShell and Git Bash rows pass either way, since
  neither shell searches the working folder. `pwsh` is skipped where it is not installed, and a built-in formatter is not
  covered. `git` is not started by a bare name on Windows: when `which` finds none, `gitExecutable` is a path in `System32`
  that is not there (`resolveGitExecutable` in `packages/core/src/util/git-executable.ts`), because the library under the
  spawner also resolves a name itself, with and without an extension, and starts the interpreter that the `#!` line of a
  file called `git` in the working folder names, which the variable does not stop. `test/util/git-executable.test.ts` starts
  the Git service in a process of its own, under Bun and under Node bundled for it, with git on no PATH, and plants a
  `git.exe`, a `git.bat`, a `git.cmd` and a file called `git` with a `#!` line, each alone in a folder, with a control that
  each one runs when started the way that finds it, and one that the `git` of PATH runs and the folder's does not. Its
  mutation: with the bare name back, the two rows for the file with no extension fail. Linux has a decoy row of its own.
- Provider packages: inside the compiled binary `Provider.loadPackage` loads a built-in provider or one from the npm
  cache, and never resolves a name from the folder. Proof: `test/provider-compiled.test.ts`.
- Code Mode `fetch`: `PermissionWeb.request` for every hop, then `AddressGuard.check`. Proof: `test/codemode.test.ts`,
  `packages/util/src/address-guard.test.ts`.
- The session scratchpad (`SessionScratchpad`, `packages/core/src/session/scratchpad.ts`): the folder `sessions/<key>` in
  Orbit's temporary folder, which the baseline names as the place for the model's temporary files, which a drain makes
  before its first step and which goes with its session. It reads nothing that a folder supplies. The key is the ID of the
  session that the lineage goes back to, and a client chooses that ID (`POST /api/session` takes `id` and `parentID`, and a
  fork names its source), so it names a folder only when it is `ses_` and letters, digits and underscores (class 5): any
  other ID gives no folder, no section of the baseline, no allow and no removal, and making the folder says so once, with
  the characters of the ID that act on a terminal written out (class 9). A link where the folder should be is logged and
  left alone, and so is anything but the user's own folder at the temporary folder or at its `sessions` folder: making
  the folder asks `SessionScratchpad.foreignFolder` first, as a deletion does, and so do the baseline, which then names
  no folder, and the agents' allows for the temporary folder and the scratchpads, which are then not written (class 4,
  below). A deletion first `lstat`s the temporary
  folder and its `sessions` folder (each a folder and not a link, and
  off Windows the user's own, by `SessionScratchpad.foreignFolder`) and then the session's folder (a folder and not a
  link); otherwise nothing is removed and one warning names the folder (classes 3 and 4: the system's temporary folder
  is shared off Windows, so Orbit's folder there is `orbit-<uid>`, made with mode 0700, and only the shared base is
  resolved through links, `packages/util/src/global.ts`). The allow that lets an agent edit there without a question
  (`Agent.scratchpad`) is Orbit's own (class 4: it never decides a place that a link of an untrusted project leads out
  to), is cut to the folder of the session that asks (`Agent.narrowScratchpad`), sits before the person's rules so that
  their deny wins, and decides a call only where the real place of the call is in that folder too (`decide` in
  `Permission`), so a link inside the folder that points out is decided by the rules for the place it points to. Proof:
  `test/session-scratchpad.test.ts` (the hostile IDs as the ID, the parent and the fork source, each with a marker where the
  ID would name a folder, and a control; "a scratchpad remove does not follow a link at the sessions folder or at a
  session folder", with a link at the temporary folder, at `sessions` and at a session's folder, each with a marker
  behind it; "makes no folder below ... at the temporary folder / at the folder of sessions", with a link to a folder
  elsewhere, a link that leads nowhere, a file and, as the control, nothing there), `packages/util/test/global.test.ts`
  ("the temp root is private to the user", "a link at the per-user root is not adopted as the root" and "starts with
  ... at the temporary folder's name"), `test/permission-scratchpad.test.ts` (the sessions of a lineage, the hostile IDs,
  the links and the Windows spellings, with the plain file in the folder as the control),
  `test/session-scratchpad-baseline.test.ts` and the `scratchpad` rows of `test/session-runner.test.ts`.
- The memory folder (`MemoryStore`, `packages/core/src/memory/store.ts`): `<data>/memory/<project ID>`, or the folder
  `memory.directory` names. That key is read only from the user, local, flag and managed scopes, never from a project's
  or a remote one, and `ConfigTrust` withholds all of `memory` from an untrusted folder as `permissions` (class 8). The
  value is refused before any disk access when it is relative, a share or device spelling (two leading separators), a
  root, shorter than 3 characters, holds a NUL, names home or a folder above it through `~/` (with or without trailing
  separators, as in `~/./` or `~/../`), or on Windows has no drive letter (class 4); the default folder is kept then. A
  valid value whose path crosses a link to a share is refused the same way, asked with `LinkShare.blocked` before it is
  resolved, and the guide does not create a folder whose path has come to cross one since (class 6). The folder and its
  real path are decided once for the Location.
  The file tools write and read there without a question (`inMemory` in `Permission`): only for `Edit`, `Read` and
  `external_directory`, only when the place is in the folder by one of its spellings and every real place it leads to is
  in the real folder (a link inside the folder that points out is decided as the place it points to), never for a call
  marked `escaped`. A deny of the person's, the session's, an agent's own or the managed policy decides there over any ask
  and over a mode's deny, which do not reach the folder, and as elsewhere a later allow of the person's lifts it (class
  8). A shell command is not covered: the folder question that `ShellGuard.prepare` asks is marked `shell`, and neither
  the carve-out nor Orbit's own allow for the folder decides it, so the default agent's `external_directory * ask` still
  asks (class 8). This is stricter than the reference, whose shell path check lets the memory folder through but which
  still asks about a command that is not read-only: the default agent here allows every command, so the folder question
  is the only gate a command meets. The guide goes only to a main thread whose base prompt is Orbit's (class 12); when it
  goes in the middle of a session, the update tells the model that memory is off only when memory is switched off
  (`test/session-context-memory.test.ts`, an agent switch and its `memory.enabled` control). The index reader
  (`MemoryInstructions`, `packages/core/src/memory/instructions.ts`) loads `MEMORY.md` only when its real path is in the
  real folder, and asks `LinkShare.blocked` before it resolves the file, so a link to a share is never opened (class 6);
  the carry-over of notes saved before trust adds its lines only to a `MEMORY.md` that is not a link, one that leads
  nowhere included (class 4). The reader takes front matter and comment blocks off through `ConfigInstructionFile.parse`, cuts it to 200 lines and
  25,000 characters and escapes envelope look-alikes (class 9). The scan (`MemoryStore.scan`) asks `LinkShare.blocked` about the folder and each link entry before it
  resolves it (class 6), lists only files whose real path is in the folder's, reads each at the real path it checked,
  and reads front matter only through `ConfigMarkdown` (class 11). The Read tool's staleness note
  asks the same real-path question (`FileAccess.inMemory`). Proof: `test/permission-memory.test.ts` (prompt-free rows,
  the five places beside the folder, four link targets with a new and an existing file, the data folder and the
  configured folder as links, Windows letter case, `escaped`, the person's ask and deny rules, a deny that names the
  other spelling of the folder (linked or real data folder, absolute or relative configured folder, linked or
  real configured folder in the person's and in a managed deny, an asker's aliases), a mode's deny, the
  built-in agents, the shell with the default agent and after an "always" elsewhere, and the scope rows), `test/memory-store.test.ts` (validation with the trailing-separator
  and deep-home `~` rows, scopes, the switch order, front matter with a marker file, the scan's links, a link to a share
  with the recorded file system, the read at the checked real path), `test/memory-instructions.test.ts` (the index link to a marker, which
  neither the reader, the carry-over nor the header rewrite goes through, an index link to a share with the recorded file
  system, a dangling index link the carry-over does not write through, the caps, the envelope escape), `test/session-context-memory.test.ts` and `test/memory-read.test.ts`.
- Team memory (`MemoryTeam`, `packages/core/src/memory/team.ts`): `.orbit/team-memory/` at the project's root, which the
  repository ships, so a clone chooses its files and its links. It is on only while memory is on, `memory.team` is set
  (a key `ConfigTrust` withholds with the rest of `memory` from an untrusted folder, class 8) and `ProjectTrust.trusted()`
  answers yes, which `current` asks before it resolves anything of the folder (class 1). The folder is then resolved
  once for the Location: `LinkShare.blocked` is asked about it before anything resolves it (class 6), its real path is
  the nearest existing part with links followed, and it must be exactly `.orbit/team-memory` of the real project
  folder, compared with `FSUtil.contains` both ways on two real paths, so neither `.orbit` nor `team-memory` may be a
  link. The nearest existing part keeps the name of a part it cannot follow, so an `.orbit` or `team-memory` that reads
  as a link and has no real path (it points at nothing, or loops) is refused before that comparison: a folder that leads out of the project, or onto the project itself, `.orbit`, `.git` or any other folder of it,
  would carry the carve-out, which drops every ask and every mode's deny, over the project's own files (classes 4, 8); a
  refused folder turns team memory off with one log line and costs
  nothing else, the private index included (class 7). That one value is what the guide's folder creation, the index
  reader, the permission carve-out and the Read tool's staleness note use (class 3). The index reader
  (`core/team-memory-index` in `MemoryInstructions`) reads `MEMORY.md` only at a real path inside the real team folder
  (`MemoryStore.locate`, which asks `LinkShare.blocked` first), takes front matter off through
  `ConfigInstructionFile.parse` (class 11) and escapes envelope and `<team-memory>` look-alikes (class 9). The carve-out
  is the memory folder's (`inMemory` in `Permission`, given both folders), so a deny still decides and a shell command
  is not covered (class 8). The secret guard (`FileAccess.refuseTeamSecrets`, rules in
  `packages/util/src/secret-scan.ts`) needs no trust: Write, Edit and Patch refuse new text that matches a rule when
  the target is in the team folder by name or when where it really leads is in the folder's real path, which the
  guard takes even for a folder refused as a link to another folder below the project, but not for one that leads onto
  the project or out of it (class 3); Patch scans the lines each hunk adds, not its context lines, and the whole of a
  file it moves in; all before any question or write, as a tool error that names the rules and never the text (classes 9, 13); NotebookEdit and Bash
  are not scanned. The config watch of a project or home `.orbit` leaves out only `team-memory` at its top
  (`ConfigWatch.plan`). Proof: `test/memory-team-instructions.test.ts` (untrusted with a trusted control, the folder as a
  link out, the folder as a link to the project, `.orbit`, `.git` or `src` and an `.orbit` that is a link, a folder or `.orbit` that links to a missing folder out of the project or in it and a folder in a link loop, a `MEMORY.md` link out, the folder as a link to a share with the recorded file system, front matter with a
  marker file, the tag escape), `test/permission-team-memory.test.ts` (spellings, places beside the folder, the switches,
  trust, deny, links in and out, the folder as a link into the project under ask rules and a mode's deny, a folder or
  `.orbit` that links to a missing folder, the shell,
  the config key), `test/memory-team.test.ts` (each tool, spellings, a link into the folder, a folder that leads onto
  the project or out of it, a Patch that takes a line out beside a key, an untrusted project, the config watch),
  `test/config/watch.test.ts` and `packages/util/test/secret-scan.test.ts`.
- Agent memory (`MemoryAgent`, `packages/core/src/memory/agent.ts`): an agent whose definition names `memory: user`,
  `project` or `local` keeps notes in `<data>/memory/agents/<id>/`, `.orbit/agent-memory/<id>/` or
  `.orbit/agent-memory-local/<id>/` of the Location's own folder (a worktree's included). The two roots in the folder
  are the repository's, so a clone chooses their files and links. `current` and `folder` ask `ProjectTrust.trusted()`
  before anything of those roots is resolved (class 1); each root is then resolved once for the Location:
  `LinkShare.blocked` is asked about it before anything resolves it (class 6), an `.orbit` or root that is a link and
  has no real path (it points at nothing, or loops) is refused, and the real root must be exactly
  `.orbit/agent-memory[-local]` of the real Location folder, compared with `FSUtil.contains` both ways on two real
  paths, so neither part may be a link (class 4); a refused root turns its scope off with one log line and costs
  nothing else (class 7). The user root is the person's own and is taken at its real path. An agent id, which the
  `Agent.ID` brand does not check, becomes a folder only when `ConfigAgent.isName` accepts it at the join (class 5, one
  log line per id); a part of the id that is a link leading nowhere, or a folder whose real path is not in the real
  root, gives no folder (class 4). That one `{ folder, real }` is what the block names, what is made (the real place,
  after `LinkShare.blocked`), what the index is read from (`MemoryStore.locate`) and what the carve-out decides (class
  3). The block (`core/agent-memory` in `MemoryInstructions`) loads only while memory is on, takes front matter off the
  index through `ConfigInstructionFile.parse` (class 11), cuts it to 200 lines and 25,000 characters and escapes
  envelope look-alikes in it (class 9). The carve-out is the memory folder's (`inMemory` in
  `Permission`, given the accepted roots, for every agent and scope, whether memory is on or not, as the reference's),
  so a deny still decides, a call marked `escaped` and a shell command are not covered, and every real lead must be in
  a real root (classes 4, 8); Orbit's own memory allow is placed for the accepted roots too, so an agent that keeps
  Orbit's folders after a deny of everything (Explore) can read there while its deny of edits stands. `memory` from an
  untrusted folder is withheld as a permission (`ConfigTrust`, class 8). The config watch of a project or home `.orbit`
  leaves out `agent-memory` and `agent-memory-local` at its top (`ConfigWatch.plan`). Proof:
  `test/memory-agent.test.ts` (the folders of each scope and a nested id, ids that are not plain names, `.orbit` or a
  root linked out, onto the project, `.orbit`, `.git` or `src`, dangling or in a loop, an id segment linked out or
  dangling, a root linked to a share with the recorded file system, an untrusted project with the recorded file
  system, a worktree's Location), `test/memory-agent-instructions.test.ts` (each scope's block, the empty and
  unreadable index, the caps, the session read, memory off, front matter with a marker file, the envelope escape, a
  `MEMORY.md` link out, an editor-added id that is not a plain name, an untrusted project, one folder for block, disk
  and carve-out through a linked session folder), `test/permission-agent-memory.test.ts` (every agent and scope under
  ask rules, spellings, places beside the roots, a mode's deny, deny by either spelling, managed rules, `escaped`,
  links in a folder, roots that are links under ask rules and a mode's deny, an untrusted project, the shell, Explore,
  memory off), `test/session-context-memory.test.ts` (main thread, subagent, fork, own prompt, the person's system
  prompt, no instruction files, an agent switch), `test/config/agent-definition.test.ts` (the added tools) and
  `test/config/watch.test.ts`.
- Agent memory snapshots (`MemoryAgentSnapshot`, `packages/core/src/memory/agent-snapshot.ts`, with `MemoryAgent.snapshot`):
  a project may ship `.orbit/agent-memory-snapshots/<id>/` with a `snapshot.json` (`{ updatedAt }`), and a user-scope
  agent that a config document of scope `user`, `project`, `local` or `managed` defines (no built-in, editor or plugin
  agent, no `flag` or `remote` one; class 8) gets the snapshot's plain files copied into its own
  `<data>/memory/agents/<id>/`, which every project shares, when that folder holds no plain `.md` file; a
  `.snapshot-synced.json` names the snapshot. Nothing is asked and nothing is replaced when the snapshot is newer, as
  the reference. `sync` reads nothing while memory is off or before `ProjectTrust.trusted()` (class 1), and runs once
  per agent list: from the first `MemoryInstructions.load` (every entry point through `SessionContext`), the first
  `/memory` listing or make, and again after `Agent.Event.Updated` (class 12). The snapshot root is the third
  repository root of `MemoryAgent` under the same rules (share first, no link at `.orbit` or the root, real root
  exactly `.orbit/agent-memory-snapshots` of the real Location folder, resolved once; classes 4, 6), an agent id is
  joined only after `ConfigAgent.isName` and its folder must really be inside the real root (classes 4, 5), and the
  carve-out never covers this root (`current` leaves it out). `snapshot.json` is read at its real path inside the
  snapshot folder (`MemoryStore.locate`) and decoded with `Schema.decodeUnknownOption`; missing logs nothing, anything
  else that fails logs one line and takes no snapshot (class 7). Only a listing entry of type `file` is copied, its name
  must pass `ConfigAgent.isName` (class 5, one line), at most the first 200 such names in code-point order are copied
  (`MemoryStore.MAX_SCAN_FILES`, the most of a memory folder the reference reads; the rest cost one line), it is read at
  its real path inside the snapshot folder, at most 250,001 bytes, and left out with one line when it is over 250,000
  bytes (the reference's bound on a team memory entry), so its size is decided from the bytes read at the place it is
  read from (classes 4 and 7), and it is
  written into a new hidden folder beside the target (`makeTempDirectory`), and no target name that is a link (one
  that leads nowhere included) is written through or moved over (class 4). The hidden folder is made and its removal
  attached in one step an interrupt waits for (`Effect.acquireUseRelease`), so an interrupt just after it is made leaves
  none. The copy stays interruptible: an interrupt
  removes that folder, so nothing of the snapshot reaches the target, and only the move into place waits, one rename of
  the whole folder when the target is not there (a file at its name is left alone and costs the agent one line) or one
  per file and the marker when it is (class 7); the target is the one
  `{ folder, real }` of `MemoryAgent.folder` that the block, the make and the carve-out use (class 3). A failing file or
  agent costs only itself with one line (class 7); `updatedAt` reaches only the marker, as JSON, and no log message
  (class 9). Proof:
  `test/memory-agent-snapshot.test.ts` (the copy and marker, an escape in `updatedAt`, the Markdown decision with links,
  folders, `NOTES.MD` and a text file, the agents that qualify, memory off by config and switch, an untrusted project
  and the grant with the recorded file system, malformed, linked, folder and missing `snapshot.json`, a file in the
  place of the user folder, `.orbit` or the root linked out, onto the project, `.orbit`, `.git` or `src`, dangling or
  in a loop, agent snapshot folders linked out or dangling, links, folders and names that are not plain in the source,
  links at target names and a user folder linked out, a share with the recorded file system, a file that cannot be
  written, a worktree's Location, once per agent list and again after a change, an interrupt after the first copied
  file, an interrupt during a copy of 200 large files that returns in under half the whole copy's time, an interrupt
  after the first file moved into a folder that is there, an interrupt just after the hidden folder is made, a file
  over 250,000 bytes and one of exactly that size, 203 files cut to the first 200, and the cut by code point where the
  listing orders otherwise), `test/memory-agent.test.ts` (the
  snapshot folder after trust and for plain ids only), `test/memory-agent-instructions.test.ts` (the snapshot's index
  in the first block from the one resolved folder, with the carve-out, through a linked Location),
  `test/memory-listing.test.ts` (`/memory` listing and make before any session) and
  `test/session-context-memory.test.ts` (main thread and subagent).
- Saved tool results (`ToolOutput.settle`, `packages/core/src/tool-output.ts`, called by `SessionStep.attempt` for every
  client): a result above its threshold is written to `<data>/tool-output/<session ID>/<message ID>-<call ID>-<hash>.txt`
  (or `.json`). It reads nothing that a folder supplies. The session and message IDs come from a client or an import and
  the call ID from the model, so the session ID names a folder only with the scratchpad's shape (`SessionFolder.KEY`), a
  message ID only as `msg_` and letters and digits, and the call ID is reduced to letters, digits, `_` and `-` with a hash
  of the raw ID (class 5); any other session or message ID writes nothing and sends the result whole. The door resolves
  its folder once: `tool-output` and the session's folder are checked with `lstat` after they are made, and a link at
  either is refused before a file is created, so a junction to a share is never followed; the file is created only when
  none is there (class 4), and any failure costs only that result, which is sent whole with one log line (class 7).
  Lowering (`toLLMMessages` with `toolOutput`) renders the wrapper from the stored `persisted` marker alone and reads no
  disk: a marker whose session, name, size or format does not decode is ignored (class 5 and 7), only a marker opens a
  wrapper, and a look-alike of its tag in tool text is escaped (class 9). The prompt-free read covers the asking session's
  own folder (`Agent.narrowToolOutput`) and decides a call only where every real lead is in that folder (class 4).
  Proof: `test/session-step-tool-output.test.ts` (the hostile call and session IDs, the linked session folder, a
  `tool-output` that is a file), `test/tool-output.test.ts` (a linked `tool-output`, a hostile message ID),
  `test/tool-output-lowering.test.ts` (the markers that do not decode, the look-alikes),
  `test/permission-tool-output.test.ts` (other sessions of a lineage, the flat files of earlier builds, `..`, a sibling
  prefix, a link out, a crafted session ID, Windows letter case) and the `saved tool results` rows of
  `test/session-runner.test.ts`.
- The message budget (`SessionMessageBudget`, `packages/core/src/session/runner/message-budget.ts`, run by
  `SessionRunnerLLM` before each request for every client and subagent): when the newest step's results pass
  `tool_output.max_message_chars`, the largest are saved through the same door as a saved result (`ToolOutput.persist`,
  so the same ID shapes, `lstat` refusal of a linked folder and exclusive create apply, classes 4 and 5) and recorded as
  `session.tool.overridden` with the session, the one-segment file name and the format, never a path. It reads nothing
  that a folder supplies, and an untrusted folder cannot set the key (class 8). The projected `override` is data once a
  session is imported or forked: it is stored as any JSON so one bad entry costs only its own result, and lowering
  decodes it strictly and renders the wrapper from the stored content without reading the disk, so a session or name
  that climbs out, a device name, an unknown format or a string sends the stored result and names no path (classes 5
  and 7); a look-alike of the wrapper in the preview is escaped (class 9). A sanitized export drops the override along
  with the content it described (classes 7 and 9). Side queries lower overrides and record none (class 12), and the
  refusal of a request that no longer fits measures the request as it is sent (class 3). Proof: the `message budget`
  rows of `test/session-runner.test.ts` (an imported `../../.ssh/id_rsa` with a marker file, a linked session folder,
  automatic compaction off), the `override` rows of `test/tool-output-lowering.test.ts`,
  `test/session-message-budget.test.ts`, the override rows of `test/session-compaction.test.ts`, the sanitized export
  row of `test/session-create.test.ts` and `test/config/trust.test.ts`.
- Clearing old tool results (`SessionMicrocompaction`, `packages/core/src/session/microcompaction.ts`, run by
  `SessionRunnerLLM` before each request of a main session, for every client): it reads, spawns, fetches and deletes
  nothing, and writes no file; its one output is `session.context.cleared`, which holds the trigger and pairs of
  message ID and call ID. Those IDs are only ever compared as set keys against the history in hand and never joined into
  a path, a ref or a title, so a marker from an import or an edited store that names nothing real, or names `../x` or
  control characters, changes nothing, and one that names a hosted or a running call changes nothing for that call
  (classes 5 and 7). Import decodes the row strictly with the rest of the history, and a fork copies the marker under the
  copies' IDs and drops one whose calls were not copied. `compaction.clear` is part of `compaction`, which an untrusted
  folder cannot set (class 8). The placeholder is fixed text and the marker carries none, so no new string reaches a
  person (class 9); clients draw the stored output as before. Every client reaches the model through `runStep`, which
  clears at one place; `/compact`, the recovery from an overflow and a subagent's session never clear (class 12).
  Proof: `test/session-microcompaction.test.ts` (the hostile marker, the names, the hosted and error results, both
  triggers, the retry, fork, revert, transfer and restart rows), `test/session-projector.test.ts`,
  `test/tool-read-repeat.test.ts`, the `compaction.clear` rows of `test/config/trust.test.ts` and
  `test/config/compaction.test.ts`; in `packages/tui`, `test/feature-plugins/context-cleared.test.tsx` (a drawn frame)
  and the `context-cleared` row of `test/mini/stream-v2.transport.test.ts`; in `packages/cli`, the `context-cleared` row of
  `test/acp/translate.test.ts`.
- Retained checkpoints (`retain` on a completed compaction; `SessionHistory`, `SessionCompaction`, `toLLMMessages`): the
  field names the first message the checkpoint keeps, and no production path sets it yet. It reads, spawns and fetches
  nothing, and writes only the session's own rows. The stored value comes from the session's own events, an import or
  an edited database, so it is hostile: history selection uses it only as a bound lookup parameter scoped to the
  session, so a value that is not an ID finds no row and fails open, and the row decode refuses a stored value that is
  not an ID (it fails the load as any malformed row does). The value is never joined into a path, a ref, a glob or a log
  line. A value that names no row of the session, a row at or after the checkpoint, an instruction update or a
  compaction, or a row before the view of the summary checkpoint before it fails open to the earlier history with one
  warning, so a forged value never hides more than the checkpoint would. That floor ignores the reader's boundary, so
  every reader accepts or refuses the same value, and a start at or after the previous checkpoint is accepted without
  walking down the chain (classes 5 and 7). An import decodes it as a message ID, so `../x` refuses the document. A fork remaps it to the copy
  and a committed revert removes the checkpoint with the span (class 12). The one new refusal, a compaction that names
  a message outside the active history, travels as `session.compaction.failed` with the typed `compaction.unavailable`
  error to every client (class 13). Proof: `test/session-retained-checkpoint.test.ts` (the forged, fork, revert, restart,
  export and import rows, one span for every reader, the chain walk and the reminder placement), `test/session-runner-message.test.ts`,
  `test/session-projector.test.ts`; the import doors with a control: `packages/cli/test/import-export.test.ts` and
  `packages/server/test/session-import.test.ts`.
- Session cost (`SessionCost.summary`, `packages/core/src/session/cost.ts`, served at `GET /api/session/:sessionID/cost`
  and called by `/cost` in the terminal UI, by `orb run "/cost"` and `orb -p "/cost"`, and by SDK callers as
  `client.session.cost`): it adds up database rows (the session's and its subagents' messages, usage records and totals)
  and adds no reader and no door. The route has no Location, so it opens no folder, runs no hook and starts no work, and
  a session in a folder that is not trusted is answered like any other without a file being opened (class 12; proof:
  "the cost route answers for a session in an untrusted folder and reads no file" in
  `packages/server/test/session-cost.test.ts`). A model ID or provider ID in a record is only grouped and returned, never
  parsed or joined into a key (class 5; proof: "a fork leaves out the messages it copied" in
  `packages/core/test/session-cost.test.ts`), and the clients write it through `plain` or `jsonLine` (class 9; proof:
  "money follows the reference's decimals, unknown prices read unknown, and names are escaped" in
  `packages/tui/test/component/dialog-cost.test.tsx`). The line counter reads `metadata.files[]` of a finished result and
  lets a malformed entry cost only itself (class 7; proof: "Edit, Write and Patch lines are summed per edit, NotebookEdit
  is not, and a malformed entry costs only itself"). An unknown session and a server older than the client each end in
  one line or one typed error, and a row of the answer that does not decode is left out and costs only itself (classes 7
  and 13; proof: "an old server and an unknown session each draw one line", "a row that does not decode costs only
  itself", "an unknown session and an old server exit 1 with the message").
- Context usage (`SessionContextUsage.analyze`, `packages/core/src/session/context-usage.ts`, served at
  `GET /api/session/:sessionID/context/usage` and called by `/context` in the terminal UI, by `orb run "/context"` and
  `orb -p "/context"`, and by SDK callers as `client.session.contextUsage`): it counts what the next request would carry,
  by category, and adds no reader. A session that holds a baseline is counted from its stored values and reads no source
  (class 1; a file changed on disk after the baseline was stored is reported with its stored text and size). A session
  with no baseline yet goes through the step's own instruction sources under their own gates, and nothing is stored; an
  unavailable source fails with the typed `Instructions.InitializationBlocked` as a step would (class 7). The request is
  built by the `context` hooks the runner runs, so `system_prompt_file` and `append_system_prompt` count only as
  `PromptConfigPlugin` reads them, under its scope rule. It writes no event, inbox row or wake, clears nothing at 61
  minutes idle and makes no model request (the `context` event carries `analysis`, which the warming hook skips, so the
  analysis starts no session warming), so every entry point that calls it starts no work (classes 6 and 12; proof: "the
  route sends no model request and records nothing" in `packages/server/test/session-context-usage.test.ts`, and
  "orb run "/context" prints the report and sends nothing to the model" in `packages/cli/test/context-command.test.ts`).
  The route runs in the session's own Location (`sessionLocationMiddleware`) and asks `requireTrusted()` for it before
  the analysis, so a folder that is not trusted gets `UntrustedFolderError` before any instruction file is read, a
  session whose baseline was stored while trusted is refused too once its folder is not, and a request whose header
  names another folder changes neither the folder checked nor the folder analysed (classes 1, 3 and 12; proof: the
  "untrusted folder" and "the folder checked is the session's own" rows of `session-context-usage.test.ts`, and its row
  in `packages/server/test/trust-first.test.ts`). `orb run` and `orb -p` reach it only after `trustRefusal` for the run's
  folder (proof: "an untrusted folder refuses /context before any request" in `context-command.test.ts`); the terminal
  UI and the SDK reach it only through the route. Only a main session of the Location it runs in is analysed: another
  Location's session interrupts at selection (class 3), and a child session fails before any source is touched with
  `Session.MainSessionOnlyError`, which the route answers as the typed `MainSessionOnlyError` (409) naming the parent;
  the terminal UI asks for the root of a session in view, and the CLI exits 1 with the server's message (classes 7 and
  13). Recorded tool names, reminder kinds, agent and skill IDs and file paths are only labels in the result, never
  joined into a path (class 5), and are carried raw, so each client escapes them at its own sink: the terminal UI draws
  every one through `plain`, the Markdown report writes each cell through `plain` with every pipe escaped so that a name
  cannot add a column, and the JSON formats use `jsonLine` (class 9; proof: "every string from the payload is escaped
  in the frame" in `packages/tui/test/component/dialog-context.test.tsx`, and `packages/cli/test/run/context-report.test.ts`).
  Both clients decode the answer with `SessionContextUsage.decode`, which needs the payload's own fields and takes each
  list entry by entry, so one entry a client cannot read, such as a category kind from a newer server, is left out with
  one log line and the rest is shown (class 7; proof: `packages/schema/test/session-context-usage.test.ts`, "an entry
  that does not decode is left out with one log line" in `dialog-context.test.tsx`, and "an entry the client cannot
  read costs only itself" in `packages/cli/test/run/context-run.test.ts`).
  Proof of the analysis: `packages/core/test/session-context-usage.test.ts`.
- Session retention (`SessionRetention`, `packages/core/src/session/retention.ts`, started by the server process and
  never by a bare run's private server): a pass removes session families idle past `cleanup_period_days`, then deletes
  the folders under `<data>/tool-output` and `<tmp>/sessions` of the sessions this database removed (`session_removed`,
  written when a session is deleted) that no live session, scratchpad, stored saved-result marker or message-budget override names. Every
  database on the machine shares those roots, so a folder this database never removed stays at any age. A family whose
  stats cannot be folded (message data that is not JSON) stays with one log line (class 7). It reads nothing a folder
  supplies; the period comes from the config of the server's own folder, where an untrusted project's file is not read
  and the key is withheld (`settings`) from a folder that is not trusted (classes 1 and 8). The door deletes in Orbit's own two folders, worked out once from `Global`: each root is checked with `lstat`
  and left alone when it is a link, the scratchpad root also when the temporary folder above it is a link, is not a
  folder or, off Windows, is another user's (`SessionScratchpad.foreignFolder`; proof: "removes nothing under a
  temporary folder that is a link"), each entry is `lstat`ed and removed at that joined path (a link as a link, dangling
  or not), and nothing is `stat`ed or resolved before the decision, so a junction to a share is never opened (class 4).
  A link inside a removed session's folder, at any depth, goes with the folder without being entered, and a link named
  like a flat `tool_*` file stays. Only a name of the session-folder shape is touched, compared without letter case, and
  a row whose ID cannot name a folder or whose clock does not decode keeps its family with one log line (classes 5 and
  7). A config document of any scope (user, home, project, local, the flag file, `ORBIT_CONFIG_CONTENT`, remote and the
  managed settings files) that does not parse, or one rejected while the period is set, skips the pass, on a reload as on the first load; a value set twice of which one is kept is not a rejection (class 7). A source whose content could not be obtained counts as one that does not parse and skips the pass too: a remote document whose fetch fails, a well-known list that cannot be read, and a file that is there but cannot be read (class 7, error and timeout). A row whose clock is ahead of now, or stored as text, does not put the pass off. Proof:
  `test/session-retention.test.ts` (the folder, override, link, case, other-database, decode and fold rows, each with a control,
  and the table of link spellings in both roots), `test/config/cleanup-period.test.ts` (with its table of scopes) and the
  `cleanup_period_days` row of `test/config/trust.test.ts`; in `packages/cli`, the bare row of
  `test/server-process.test.ts`.
- Shell output files and their saved copies (`Shell.result`, `Shell.offer` and `ToolOutput.adopt`, in
  `packages/core/src/shell.ts` and `packages/core/src/tool-output.ts`): a command writes its output to
  `<data>/shell/<project ID>/<shell ID>.out`, Orbit's own folder and outside every sandbox write root, so it reads nothing
  that a folder supplies. The head read opens the file without following a link (`O_NOFOLLOW` where the platform has one, which Windows does not; on
  Windows an `lstat` refuses anything but a regular file first, and the 64 MB cut opens the file the same way), so a link planted at
  its path is reported like a missing file and nothing is read through it (class 4); a file that cannot be read is named in
  the result, never read as no output (class 7). A foreground result whose output did not fit offers the file to the step
  of that call, which links it into the session's tool-output folder, creating a name only where none is, through the
  same door and checks as saved tool results above: the same ID shapes (class 5), the same `lstat` on
  `tool-output` and the session's folder (class 4), and a result sent whole with one log line when anything fails
  (class 7). A head that is blank once trimmed keeps its part and still takes the offered file, so the output is never
  reported as no output and `parts: 1` never names a note (class 7). Its marker carries `parts: 1`, and lowering ignores a `parts` that does not decode or names more parts than
  the result has (classes 5 and 7) and escapes the parts after the wrapper like any tool text (class 9).
  `tool_output.max_bytes` and the new `background_tasks` are withheld in an untrusted folder (class 8). Proof:
  `test/shell-output-cap.test.ts` (a link planted at the output file, on Linux and on Windows where a file link can be
  made; the writer's `O_NOFOLLOW`, read back from `/proc` on Linux; a vanished file), `test/tool-shell-output-cap.test.ts`
  (the linked session folder, a message ID that cannot name a file, a hostile call ID, the 64 MB cut, a copy when the
  shell file is on another volume, a replay that keeps the first copy, a copy that cannot be made on Linux, the withheld
  keys with trusted controls, a blank head alone and before a timeout note), `test/tool-output.test.ts` (an offer used once, the bound on unsettled offers,
  and "an offered file that is a link > is neither cut nor saved, and a real file of the same size is": a link at the
  offered file to a file over 64 MB, where a file link can be made, so the 64 MB cut's own open is pinned),
  `test/tool-output-lowering.test.ts` (the `parts` that do not decode, a look-alike after the wrapper).

- The PDF child (`packages/core/src/tool/pdf-child.ts`), a process entry that `Pdf.read` starts once per Read of a
  PDF (class 10). Under a runtime it is started by its absolute path, found from the URL of `pdf.ts`, and under Bun with
  the null device as its config and `--no-env-file`, so neither the `bunfig.toml` nor a `.env` file of the folder it
  starts in is read; a compiled binary starts itself again, and `packages/cli/src/index.ts` dispatches to the child (through `packages/server/src/pdf-child.ts`)
  right after `ProgramLookup.install()`, before anything else. It starts in the temporary folder, with
  `ORBIT_PDF_CHILD` as its whole environment, takes the bytes on stdin and opens no file. Proof: "starts the child
  from an absolute program in the temporary folder, with no project path" and "the child runs no preload that a
  bunfig.toml in the temporary folder names, and loads none of its .env files" in `packages/core/test/tool-read-pdf.test.ts`, the compiled rows of
  `packages/core/test/pdf-compiled.test.ts` (a decoy `pdf-lib` and its dependencies in the folder), "started as the PDF child, the compiled orb answers its count line and
  the cut" in `packages/cli/test/verify-artifact.test.ts` (with a decoy `pdf-lib` in the folder), and "the cli build
  graph bundles the PDF child, and the guard passes with it" in `packages/cli/test/verify-externals.test.ts`.

**CLI and flow** (`packages/cli`, `packages/flow`):

- The run store (`Store.at`, which `openStore` and the runner call for `orb flow ls`, `approve`, `cost`, `clean`,
  `replay`, `resume`, `show`, `trace`, `watch` and `run`): SQLite at `.orbit/runs.db` of the repository. It is not
  code, and `flow ls` runs before a trust answer, so the gate is class 6: a store whose path leads through a link to a
  share is refused without being opened. Proof: `packages/flow/test/store-share.test.ts`.
- The flow runner's git (`run` and `evaluate` in `packages/flow`: root, exclude, head, dirty check, worktrees, commits,
  merges, review diff), which reads the index and applies `core.fsmonitor`, clean filters and hooks of the clone: class 1,
  gated on `trusted`, which `orb flow run` and `orb eval` take from the server after `requireTrust` and `replay` sets to
  false (class 12). In a trusted folder the runner uses the repository only when git says that its work tree, git
  directory and common directory lie in the run's folder or the project's folders that the server resolved, and logs
  one line when they do not (`Git.root`; the `GitAccess` bullet above). Proof: `packages/cli/test/trust.test.ts`, rows
  per key and door; the refusals that say "in a trusted folder" (a worktree agent, a team in a worktree, a merge):
  `packages/flow/test/runner-untrusted.test.ts`; `packages/flow/test/git-passed-over.test.ts`. The
  base commit is taken from the store of a resumed run only where git may run. Proof: "a resume in an untrusted folder
  takes no worktree from the run store for the review diff of a verify node" in
  `packages/flow/test/runner-resume-untrusted.test.ts` (the store names a folder outside whose `core.fsmonitor` writes a
  marker, and a base commit; no marker, and its trusted control writes one).
- What a resumed run takes from the store (classes 1, 5 and 12): the worktree that a reused verify iteration's checks
  and reviewer work in, the session a reused team turn continues, the base commit and the default model. `orb flow resume`, `orb eval --resume` and `orb flow replay` refuse a folder that is not trusted, before
  they open the store (`requireTrust` with `strict: "recorded"`; `eval` reports it through `reportRunError`, as JSON
  under `--format json`). No other door resumes a stored run: the terminal UI's `/runs` dialog and the VS Code Runs view
  only read the store and hand a resume to `orb flow resume`, and the server, ACP and the SDK do not load
  `@orbit/flow`. The runner itself, for a caller that resumes with `trusted: false`, takes no worktree, no session ID
  and no base commit from the store. Proof: `packages/cli/test/trust.test.ts`, the rows for a run store that the clone
  ships (a recorded verify iteration whose worktree is a folder outside the clone holding a secret: refused with no model
  request, git or read, and a `--trust` control that reads it), the rows that refuse before the store is opened, and the
  rows for a server older than workspace trust; `packages/flow/test/runner-resume-untrusted.test.ts` (the reviewer's folder, the check's
  folder, a team member's session and the review diff, each with a trusted control).
- Workflow and suite modules, which are imported: `trustRefusal` with `imports`. Proof:
  `packages/cli/test/trust.test.ts`.
- Workflow and suite data files that carry commands, approvals or agents: `trustRefusal` with `defines`, listed by
  `workflowCommands`, `workflowApprovals`, `workflowAgents`, `workflowModels`, `suiteCommands`, `suiteAgents` and
  `suiteModels`. The models list is the fields that pick a model or add attempts (`model`, `retry.fallbackModels`,
  `retry.maxAttempts`, `retry.retryOn`, `maxIterations`, `maxRounds`, a judge's `model`, a suite's `models`): a node's
  `model` replaces the person's `--model` (`runner.ts`), so an untrusted clone would choose what the person pays for, and
  `retry.retryOn` decides which failures spend another attempt. Proof: `packages/cli/test/trust.test.ts`,
  `packages/cli/test/trust-workflows.test.ts`, `packages/flow/test/load.test.ts`, `packages/flow/test/models.test.ts`,
  `packages/flow/test/agents.test.ts`. A node session's mode comes only from `nodeMode` (`packages/flow/src/agent.ts`):
  bypass for `auto`, the value `workflowApprovals` lists, and default, named in the create, for every other value, so
  the person's own `permission_mode` does not widen a node the file did not mark. Proof: "the runner asks for bypass only
  where the lister names an approval" in `packages/flow/test/agents.test.ts`, and the T2 rows of
  `packages/cli/test/flow.test.ts` ("config does not widen").
- Every command that starts work: `requireTrust` and `trustRefusal`, which refuse any folder that is not trusted,
  whatever it holds. `orb acp` refuses `session/new`, `session/load` and `session/resume` in an untrusted folder, and
  `orb mini` refuses before it takes the terminal (`trustRefusal` in `packages/tui/src/mini/trust.shared.ts`). Proof:
  `packages/cli/test/trust.test.ts`, `packages/cli/test/trust-first.test.ts`,
  `packages/cli/test/acp/trust-first.subprocess.test.ts`, `packages/tui/test/mini/trust-first.shared.test.ts`.
- Every server route that starts work, reads the folder's instruction files or runs something in a folder
  (`session.create`, `import` (where it lands), `prompt`, `command`, `skill`, `synthetic`, `shell`, `compact`, `fork`,
  the destination of `move`, `generate`, `recap` (the away summary, which reads the session's history into a call on
  the small model, refused before that read), `assist.label` and `assist.suggestion` (both ask the model about the
  folder's tool output or history; proof: `packages/server/test/session-assist.test.ts`, on a port and in process),
  `update` when it clears the title for the model to write one, `instructions.preview`, `contextUsage` (the context
  usage analysis, before any instruction file is read), `instruction.note.add`, `shell.create`, `pty.create` and
  `persistentPty.create` (the Location's or the session's folder and the folder the command or terminal starts in, the stricter answer winning,
  class 3), `worktree.create` (the project's folder and the folder it is asked to make the worktree in), `remove` and
  `refresh`, `mcp.connect`, `mcp.add` (the working folder of a local server), `fs.write` (the Location and the folder
  the file really lands in, except Orbit's temporary folder)): `requireTrusted` and `requireTrustedAt` in
  `packages/server/src/handlers/trust-error.ts`, which answers
  `UntrustedFolderError` (403). `SessionExecution` starts no drain, startup recovery included, for a session whose
  folder is not trusted, and keeps its claim. Proof: `packages/server/test/trust-first.test.ts`,
  `packages/sdk/test/trust-first.test.ts`, and for `recap` before the model call,
  `packages/server/test/session-recap.test.ts`.
- A plugin's session doors, which run in the server process without passing a route (`packages/core/src/plugin/host.ts`):
  `create` (the folder it names, or the parent's), `prompt`, `command`, `synthetic`, `compact` and `generate` (the
  session's folder) fail with `WorkspaceTrust.UntrustedError` for a folder that is not trusted, decided by
  `ProjectTrust` of the session's own services (its Instance, or its Location in a host without one) or of the Location
  named. `move` meets the check in `SessionMove`, which every move goes through (above). Proof: `packages/server/test/trust-first.test.ts` 'a plugin of a trusted folder starts
  no session work in a folder that is not trusted' (CLONE-OTHER-AGENTS does not reach the model; the control drives a
  session in the plugin's own folder) and `packages/core/test/plugin/session-trust.test.ts` (a host without an
  Instance; the grant control).
- The run store, `.orbit/runs.db`, and the worktree paths built from it: `Store.run`, `Store.runs`, `Git.clean` and
  `Git.worktree` accept one plain name only. Proof: `packages/flow/test/store.test.ts`,
  `packages/flow/test/git.test.ts`, `packages/cli/test/flow.test.ts`.
- Text printed to a terminal or stored in a title or a commit: `plain`, `progress` and `json` from `@orbit/flow/plain`.
  Proof: `packages/util/src/plain.test.ts`, `packages/cli/test/flow.test.ts`.
- The CLI's prompts, pickers and status lines: every Clack call goes through `packages/cli/src/ui/clack.ts`, which
  exports Clack's own names and passes a title, an option's label and hint, a prompt's message and placeholder, a
  validation message and a spinner line through `plain`, a log message through `body` and the text a prompt starts
  with through `progress`. The integration picker (`ui/integration-picker.ts`) draws its own rows and writes out each
  label and hint. No other file of the CLI imports Clack. `orb auth export`, `orb auth import`, `orb auth list`,
  `orb session delete`, `orb session export`, `orb session list` and `orb stats` print their error line through
  `printError` (`util/error.ts`, `body`). So a session title, an MCP server's name, a credential label, a form field,
  an authentication command's output or a server's error is written out wherever `orb auth`, `orb mcp auth`,
  `orb session` or `orb stats` draws it. Proof: `packages/cli/test/clack.test.ts` (one row per sink, and the Clack
  source guard) and `packages/cli/test/dump-handlers.test.ts` (the error-line rows of those seven commands and the
  `orb auth login`, `logout` and `switch` rows).
- Everything else the CLI writes to stdout or stderr: each call in `packages/cli/src` that writes to either stream
  (`process.stdout.write`, `process.stderr.write`, `console`, `UI.println` and the helpers that forward to them) writes
  literals, a count, Orbit's styles and text that passes `plain`, `progress`, `body`, `json` or `jsonLine` where it is
  written. Any other part of what it writes is listed in the table of `packages/cli/test/terminal-writes.test.ts`, once for each time its file writes it, with
  its reason: a value Orbit made, what the person typed, or text escaped where it was built, with the test that pins
  that. The guard parses each file with TypeScript's parser, so no string, comment, regex literal or JSX text hides a
  write from it, and a file the parser reports a syntax error in fails it. It reads a callee through `?.`, `["name"]`,
  parentheses, `!`, `as` and `satisfies`. Every other way to reach the terminal is banned: each place that does is
  listed in a second table by its text, once for each time its file has it, with what writes there, so a new place
  fails even in a file already listed. The guard follows each reference to `process`, `console`, `Bun`, `require`,
  `module`, `eval`, `Function` and the global object (`globalThis`, `global`, `self`, `window`, and a member of one of
  them, by `.name` or `["name"]`), and each binding that imports, requires or destructures `fs` (and `fs.promises`, which is `fs/promises`), `tty` or `util`,
  resolving names with TypeScript's checker so a local value of the same name is not one. A use is a place unless it is
  a call the guard reads as a write, a read-only member of `process` (its environment, arguments, folder, platform,
  exit, listeners), the size or the `write`, `on`, `off` and `once` calls of `process.stdout` and `process.stderr`, a
  member of `Bun` that neither writes nor starts a child, `Bun.file` read at once or given a path, `Bun.write` to a path,
  or a member of `fs`, `tty` or `util` that neither writes nor takes a descriptor (`fs`'s `writeFile`,
  `writeFileSync`, `appendFile`, `appendFileSync` and `createWriteStream` only with a path: a string, a template, a
  call of the path module or a constant set to one). The global object, a root handed to other code, a computed
  member, `import.meta` other than a read of a member that is not `require`, and a module named at run time are places
  too. So is
  an import, require, `import()` or re-export of `process`, `console`, `bun`, `child_process`, `vm`, `module`,
  `worker_threads`, `repl`, `cluster`, Clack, OpenTUI, the terminal UI or Mini, of Effect's `Stdio`, `Console`,
  `Terminal` or `Logger` from any module, of the whole of Effect, and a re-export of a writer of `fs`, `tty` or `util`.
  So are an `fd` option, a `stdio`, `stdout` or `stderr` option that holds a number, the string `inherit`, and a
  string that names `/dev/`, `/proc/`, `\\.\`, `CON`, `CONIN$`, `CONOUT$` or `CONERR$`. The fill of `padEnd` and
  `padStart` is read as written. So `orb mcp list`, `orb models`, `orb plugin list`,
  `check` and `update`, `orb session import`, and the status line and server version of `orb api` write out what a
  server, a plugin's package or a session file named. Proof:
  `packages/cli/test/terminal-writes.test.ts` (one row per file that writes, a row per spelling of each banned way
  that fails when its rule goes, with a control row beside each, and the two tables' own checks) and `packages/cli/test/dump-handlers.test.ts` ("$command writes what a server or a package named with
  no control character", one row per command above that reads a server).
- What `orb run` prints (`packages/cli/src/run`): every line of JSON, which is each event of `json` and `stream-json`,
  the `result` object and the error that `reportRunError` prints, goes through `jsonLine` from `@orbit/flow/plain`.
  Every error line goes through `UI.error`, which writes it out line by line with `progress`, and so do the label of a
  step, the request for permission and the note about a tool call that the output limit cut off. The answer and the
  thinking lines of the default format go through `body`, which keeps line breaks and writes out the rest (pinned by
  `packages/cli/test/run/noninteractive.test.ts` "writes out a part of the answer in the default format, on a pipe and on a
  terminal" and the thinking-line row). The four JSON dumps (`orb debug config`, `orb session export`, `orb stats`, `orb auth
export`) go through `json`, and so do `orb debug agents` and `orb auth list --format json`; the text of `orb stats --models`,
  `orb stats --tools` and `orb auth list` puts each model, tool, integration and credential label through `plain` before it is
  padded (pinned by `packages/cli/test/stats.test.ts` "writes out control characters in tool and model names in every layout" (models and tools, widths 48 and 100), `packages/cli/test/dump-handlers.test.ts` and `packages/cli/test/print-output.test.ts`, "orb stats --tools"
  and "orb auth list" rows), and a log value or key (`packages/util/src/observability/logging.ts`, the file and
  `--print-logs`) is bare only when it is printable ASCII, and JSON otherwise (`packages/util/test/logging.test.ts`). `plain`
  and `progress` write out U+2028 and U+2029 as well (`packages/util/src/plain.test.ts`). The tool lines that
  `renderTool` and `renderToolError` draw in `run.ts` are closed: the title and the description of an inline tool, the
  title of a block, and the failed line go through `progress`, and a block body and the `--verbose` tool output go
  through `body`. So do the init, result, delta, `tool_label` and `prompt_suggestion` lines (`jsonLine`; the last two
  carry model text, pinned by `packages/cli/test/run/stream-assist.test.ts` "label and suggestion text reaches the
  output with its control and format characters written out (class 9)"), the usage line and the summary of auto-rejected
  requests (`progress`), and the schema text output (`jsonLine`). Proof:
  `packages/cli/test/print.test.ts` ("a hostile $name input reaches no terminal through the $sink",
  "a hostile tool name", "--verbose tool output"),
  `packages/cli/test/run/noninteractive.test.ts` ("output channels"), `packages/util/src/plain.test.ts`.
- Structured output: `--json-schema` names a file (or inline JSON) on the person's own command line, not one the folder
  supplies, so it is not a loader and needs no trust gate; a workflow or agent file that later supplies a schema joins
  this inventory and the gate. Every decoder has an explicit result and none runs a turn without validation: a schema
  that is unreadable, not JSON, not an object root, has an unknown keyword, a remote or unresolved `$ref`, or is over
  256 KiB or 64 levels is refused (the CLI before any session, the server at admission as a 400); a stored schema that no
  longer compiles fails the step; a validator that throws rejects that one hand-in. The validator interprets the schema
  and never builds code (no `new Function`, no `eval`), and a `$ref` loop that reads nothing ends as a failure. Property
  names the model chooses reach the model through the rejection text with control characters escaped, and the accepted
  value reaches a person only through `jsonLine`. Proof: `packages/core/test/session-output.test.ts`,
  `packages/core/test/session-prompt.test.ts` ("refuses ... when the prompt is admitted"),
  `packages/core/test/session-runner.test.ts` ("structured output"), `packages/cli/test/print.test.ts`
  ("--json-schema") and `packages/cli/test/run/noninteractive.test.ts` ("structured output").
- Files named on the command line: `-f`, the `files` of a stream-json `user` line and a `--json-schema` file are read by
  one reader, `readInputFile` (`packages/cli/src/util/input-file.ts`). It resolves the name against the folder the run
  works in, which is the process's own folder and never the one `PWD` names (class 3); refuses a share or device
  spelling (`\\host\…`, `\\?\…`, `\\.\…`, a Windows named pipe) before it touches the disk, and on Windows a local path
  that a link on the way leads to a share or a device, or through a chain of links not followed to its end, found with
  `LinkShare.ofSync` by reading the links alone, as `--settings` does (class 4, class 6: `--json-schema` is read before
  the trust answer, so a clone's `schema.json` that links to `\\host\…` would otherwise send the person's NTLM hash to
  a host the clone chose, and one that links to `\\.\pipe\…` would connect to that pipe); opens the file read-only and,
  where the platform has it, non-blocking, so a FIFO cannot stall the run; and reads only a regular file under the
  input's limit (10 MiB for an attachment, 1 MiB for a schema), from the handle it checked. Each refusal names the input
  and the reason, never the file's contents, and a failed open is named by its error code alone; a bad file of a
  stream-json line costs only that line (class 7). `-f` and stream-json files are opened only after the trust answer,
  so an untrusted clone whose file links to one outside sends nothing; in a trusted folder a link to a local file is
  followed, as the person named it. Proof: `packages/cli/test/input-file.test.ts` ("CLI file inputs refuse anything but
  a regular file without blocking", whose FIFO and link-loop rows run on POSIX and whose rows for a file link to a named
  pipe or to an admin share run on Windows with file links, and "an untrusted clone's linked inputs reach no provider",
  which needs file links, with its untrusted `--json-schema` rows for a link to a pipe and to a share on Windows) and
  `packages/cli/test/start-folder.test.ts` ("every door runs in the folder it was started in, not $PWD").
  `--append-system-prompt-file` is read by the same reader with the overlay's 4 MiB limit, before the server starts and
  so before the trust answer; its text reaches a model only after that answer, as part of the private server's config,
  and a file that is not there is named by the full path it was looked for at, never by what a file holds (class 4,
  class 7). Proof: the `--append-system-prompt-file` column of "CLI file inputs refuse anything but a regular file
  without blocking" and the `prompt.txt` link of "an untrusted clone's linked inputs reach no provider" in
  `packages/cli/test/input-file.test.ts`.
- The flags of a run that add a working folder or system prompt text, `--add-dir` and `--append-system-prompt(-file)`
  (`packages/cli/src/config-overlay.ts`), are the person's own and travel in the overlay below as flag-scope
  `additional_directories` and `append_system_prompt`, so they end with the run's private server and write nothing to
  the session. They add no trust: `orb -p`, `orb run` and the terminal UI started with them still stop at (or ask
  about) a folder that is not trusted before any model is asked (class 12). An `--add-dir` value is read from the folder
  the person typed it in (`~` from the home folder) and refused as a usage error before any server starts when it is a
  share or device spelling, or holds `*`, `?` or, outside Windows, `\`, as typed or as read, because the server places
  an allow for each folder that would read those as wildcards or a separator (class 4). The value is read before the
  trust answer, so on Windows a local name whose links lead to a share or a device (a clone's folder link to a host it
  names, or to a named pipe) is refused the same way: its links are read with `LinkShare.ofSync`, part by part, before
  the stat that tells a folder from a file would follow them and connect (class 4). Its real path is then asked the
  same spelling rule, as the server's `WorkingDirectories` asks where a folder leads, so a folder on a mapped network
  drive (whose real path is the share) or, outside Windows, a link to a folder whose name holds `*` is refused in one
  line before any server starts (class 3, class 7). A folder that is not there is skipped, and a file is skipped with
  one line. Known gap (FU-M6-016): the private server is not asked. A folder replaced after the CLI looked, by a file or
  by a link to a share or to a folder whose name holds a wildcard, is skipped by that server's `WorkingDirectories` with
  a warning in its log only, and the run asks for every read in it; a folder removed after the CLI looked is skipped
  with a debug line, as the CLI skips one that is not there. Failing the launch with the server's reason needs the server
  to report or refuse its flag-scope entries. Proof: `packages/cli/test/trust-doors.test.ts`
  (the `--add-dir` and `--append-system-prompt` rows of `-p` and `run`, and "orb --add-dir asks about an untrusted
  folder before anything runs, and runs once it is trusted"), `packages/cli/test/add-dir.test.ts` ("a local folder
  link to … is a usage error before any server starts, and nothing is opened", with a local link as the control, "a
  folder on a mapped network drive is a usage error before any server starts" and "a link to a folder whose name holds
  - is a usage error before any server starts"), `packages/cli/test/config-overlay.test.ts` ("--add-dir … is refused in
    one line") and `packages/cli/test/append-system-prompt.test.ts`.
- A session's own working directories over HTTP, the SDK and ACP (`PUT /api/session/:sessionID/directories`,
  `directories` on `POST /api/session`, ACP `additionalDirectories`): the route checks the session folder's trust
  first (403), and `WorkingDirectories.set` and `WorkingDirectories.check` refuse the whole list, writing nothing, for an
  entry that is not a folder that is there, that is a share or device spelling or leads to one, or whose name holds
  `*`, `?` or, outside Windows, `\` (400, field `directories`); a create writes the list with the session, so a bad
  entry creates nothing (class 4, class 7, class 12). Every door that names a working folder (`--add-dir`, ACP and these
  routes) asks one spelling rule, `FolderName` (`packages/util/src/folder-name.ts`), before anything reads the disk, and
  then reads a name's links one part at a time without following them, so a share, a device or a local link to one is
  refused without being looked up (class 4, class 6). ACP refuses such a name, one whose real path the same rule
  refuses (a folder on a mapped network drive, or outside Windows a link to a folder whose name holds `*`, which the
  server's `WorkingDirectories` refuses too; class 3), one that is not there (a dangling link too) and one that is not a
  folder as invalid params naming it, in that order and before it asks the server anything about the folder; it then
  asks the server about each folder's trust. The server's answer to the list still decides (class 3): `session/new`
  sends the list with the create, which the server refuses whole, and a `session/fork` whose `PUT` the server refuses,
  or fails, removes the fork before the refusal goes back typed (class 13), so no fork stays behind without an ID the
  editor knows; a removal that fails costs one log line and the editor still gets the refusal (class 7). A list already stored on a session is never
  looked up for a share or device entry: a tool's check skips the entry and a `PUT` compares it as it reads. An imported
  session file's `directories`, and a fork, carry no list. ACP never reads the `orbit.acp.additionalDirectories`
  metadata key that older builds wrote, which an imported session file can carry: the key and the rules it names are
  only taken away (class 5, class 8). Proof: `packages/server/test/session-directories.test.ts` ("PUT and create refuse
  every share, device, link and missing spelling, and look none of them up", "an imported or stored list of share,
  device and link spellings is never looked up"), `packages/cli/test/acp/additional-directories.test.ts` ("… refuses …
  before anything looks it up" for `session/new`, `load`, `resume` and `fork`, "every door refuses a folder on a mapped
  network drive before the server is asked", "… refuses a link to a folder whose name holds \* before the server is
  asked", "a fork whose PUT the server refuses the list is removed, and the editor gets the answer", the same row for a
  `PUT` that fails, and "a fork whose removal fails after its PUT is refused logs one line and answers the refusal"),
  `packages/cli/test/acp/additional-directories.subprocess.test.ts` ("a fork of a folder on a mapped network drive is
  refused and leaves no fork, and its local name forks", on the real server), `packages/cli/test/acp/trust-first.test.ts`
  and `packages/sdk/test/promise.test.ts` ("session directories round-trip through the client", "session directories
  refuse every share, device, link and missing spelling through the client"), each share and device row naming a pipe
  that counts its connections (`packages/core/test/fixture/folder-spellings.ts`).
- The run-scoped config of `--settings`, `--mcp-config` and `--agents` (`packages/cli/src/config-overlay.ts`), which
  reads a file by name, hands its content (or, for a `--settings` file, its real path) to a private server, and can
  start programs through `--mcp-config`. `--settings` decides file or inline by the value's shape alone, `stat`s a file
  before opening it (a device, pipe or directory is refused unopened), reads it the way core does (UTF-8, not UTF-16),
  and passes the real path in a version 2 envelope, never in `ORBIT_CONFIG`, which the private server's tools inherit.
  A flag document is the person's own and is never trust-stamped; core loads a file once, by real path (a link, case and a Windows 8.3 short name included), so naming the project's own
  `orbit.json` does not load it a second time, unstamped, in the flag scope (`Config.load`). A share spelling of a local
  file cannot be matched to it without connecting, so an explicit file (`--settings <file>` or `ORBIT_CONFIG`) whose
  path is a share or device spelling by `LinkShare.isShare` (`\\host\share`, `//host/share`, `\\?\`, `\\.\`, `\??\`)
  is refused before any disk access, as typed; a relative name is not used at all (class 3). So is a local spelling that
  reaches a share: a Windows path with a link on the way to a share (found by `LinkShare.blocked` or
  `ofSync`, which read the links and follow none), and, after them, a file whose native real path is a share (a mapped
  network drive). Core skips each with one warning (`ConfigDiscovery.discover`, pinned in
  `core/test/config/config-trust.test.ts`, 'refuses an explicit file named by a share or device path', with the rows
  'through a local file link to a share that is not there', 'through a local file link to the admin share of the
  project's file', 'through a local link to the admin share of the project's folder', 'through a mapped network drive
  on the admin share' and 'a relative name in a working folder on a share'), and the `--settings` door stops with the
  same one error line before its stat, or, for the mapped drive, before its read, so it never hands the server a path
  the server would drop (`cli/test/settings-flag.test.ts`, 'a network or device path is refused before it is opened'
  and the rows 'a local file link to a share', 'a local link to a folder on a share' and 'a file on a mapped network
  drive', each 'is refused in one line'). The values are the
  person's own, so they are read and checked in the folder the person typed them in, before `orb <directory>` changes
  folder (a clone at that directory may ship a file of the same name) and before any server starts. The overlay does not
  trust the folder: the private server keeps `ORBIT_TRUST_PROJECT` as it was, and `orb -p` still stops in an untrusted
  folder. The file that carries the content to the server is read only when it is a file the CLI wrote
  (`overlays/overlay-*/<id>.json` in Orbit's per-user state folder, which is in no folder an agent may write without
  asking) and holds a version 2 envelope; any other path in `ORBIT_CONFIG_CONTENT_FILE` is left untouched with one log
  line, and the background service never reads it. A relative `{file:}` reference in a value is made absolute against
  the folder of the file that holds it (the start folder for an inline value) before it is merged, because core would
  otherwise read it in the opened folder. Errors that echo the value or keys from inside it go through `plain`, and a
  refusal before a session exists goes out in the requested output format. `--continue` is checked against the session
  the run will use, resolved once in the folder the run works in (`process.cwd()` after `orb <directory>` has changed
  folder). Only the session named at start is checked: the session list,
  restored tabs and `/resume` of an overlay run can still open one the service is running, as with `--standalone`. A value is inline JSONC or a file name by its shape (`{`, a `/*` comment or a `//` comment with more lines first), never by what is on disk, so a clone cannot supply a file named after the typed text (class 1; "no spelling of an inline value"). A `{file:}` that holds an `{env:}` is anchored by what its head resolves to, with a leading `{env:NAME}` read from this process's environment, which the server inherits.
  Proof: `packages/cli/test/config-overlay.test.ts`, `packages/cli/test/config-overlay-flags.test.ts` ("names a file in
  the folder the person typed it in", "is read from the person's folder", "is not trusted", "never drains", "orb
  --agents --continue", "refused as a result object"),
  `packages/cli/test/server-process.test.ts`.

**Terminal UI** (`packages/tui`):

- The editor locks: `readLocks` and `discoverEditors` (`src/editor.ts`) read `<state>/ide/<port>.lock`, a folder that Orbit
  owns and a clone does not supply. Each file is capped (`IdeLock.lockCap`), must be a plain file named digits and
  `.lock`, and is decoded with a schema (version 1, a pid that is a positive integer, a port that equals the name, absolute
  workspace folders, a token of the shared shape, which is checked before the value goes into a header). A bad file costs
  one log line, once per file and change, never quotes the file, and never stops a good sibling; a lock whose pid is gone
  is skipped, and the terminal UI never deletes a lock. A workspace folder holds the session folder by real path
  (`FSUtil.contains` on `realpathSync.native` of both, NFC), so a link, a shared prefix or a dangling link cannot make a
  window match; a network or device spelling is compared as written and never read from disk. The editor's name goes
  through `plain`. A selection or mention frame whose file name holds a control character, a line or paragraph separator, a bidi
  control or a zero-width space is dropped whole with one log line, since a clone can name its files as it likes; a
  refused selection also clears the stored one, so the previous file's selection never goes with the next prompt. The
  joiners ZWNJ and ZWJ and the soft hyphen are ordinary in some scripts' file names, so they pass (the trade-off: the
  footer and prompt show them as written). The footer label goes through `plain` as a second guard for the Zed source,
  whose names do not pass this check; that guard is not pinned by a test yet, so it is a defence in depth and not a claim.
  A frame over `IdeLock.frameCap` is dropped.
  Proof: `test/context/editor.test.tsx` (the hostile-name and frame-cap rows) and `test/editor-bridge-app.test.tsx` (the
  drawn footer and prompt). The token goes into the `x-orbit-ide-token` header and nowhere else. Proof: `test/editor.test.ts` (the
  discovery rows), `test/context/editor.test.tsx` (a real server: header, hello, ignored frames, reconnect that reads the
  lock again, no connection without the port, `TERM_PROGRAM=vscode` or `autoConnect`).
- The editor review of an approval (`PermissionPrompt`, `src/routes/session/permission.tsx`, clients-ux-15 part 3):
  only while the folder the terminal UI started in is trusted (`trust.startup.trusted()`, class 1), `diffs.tool` in
  `cli.json` is `auto`, the bridge's hello named `diff`, and the request is a revisable Edit or Write of one file with
  an absolute place that is not a notebook. The prompt reads the session's folders fresh with `location.get` for the
  session's own location (two seconds at most) and sends `diff.open` with the request's own `id`, `place`, `patch` and
  `status` and those folders as `roots`, never anything of the tool's input (classes 3 and 8); a frame larger than
  `IdeLock.frameCap` is not sent. A saved answer becomes a `once` reply with `content`, a closed tab a `once` reply and
  Reject a `reject` reply, each through the server's reply route (class 12). A refused reply shows the server's sentence
  and brings the full dialog back; a 404 is dropped. An answer that does not decode or names no open review is dropped
  with one log line; dismissed, unavailable, a lost link, a failed or late folder read and a frame too large keep the
  question in the terminal with one log line (class 7). The compact prompt writes out the file's base name, the
  editor's name and the link's place (class 9). A prompt or a command for the model sends `diff.closeAll`; a `!`
  command does not. Proof: `test/ide-diff.test.tsx`, the compact-prompt rows of `test/approval-matrix.test.tsx` and
  the Diff tool rows of `test/config-v2.test.tsx`.

- Custom themes (`discoverThemes` over `themeDirectories`, called by the terminal UI's theme provider and by Mini): a
  JSON file per theme. The user's own folders (the global config folder and `.orbit` in the home directory) are read when
  the client mounts. The project's `<folder>/.orbit/themes`, from the project's root down to the start folder and never
  above it, is read by the terminal UI only once `trust.startup` says the start folder is trusted (a read that failed or
  did not decode is untrusted), and by Mini once `trustRefusal` lets it start. A custom theme replaces a built-in one of
  the same name, so a folder's theme read before trust could restyle the trust question itself. In both clients the
  walk's root is the folder the server decided trust for whenever that folder holds the start folder, above or below the
  client's own root, and the client's own walk otherwise (class 3, `projectRoot`): the terminal UI takes that folder from
  `trust.startup`, and Mini from the answer `trustRefusal` lets it start with, for its first draw and for a refresh of the
  theme. The class 6 rule holds too: a name that is, or leads through a link to, a share is
  skipped before it is listed or read, and a theme that fails costs only itself. Proof: `packages/tui/test/trust-reference.test.ts` (the theme rows, "a theme in the outer .orbit of the trusted project is listed" among them), `test/mini/theme-project.test.ts`
  (the same row for Mini), `test/mini/frontend.trust.test.ts` (the server's folder reaches Mini),
  `test/plugin-discovery.test.ts` (a `.git` file the server rejects, and a `.git` folder it passes over) and
  `test/theme-share.test.ts`.
- Plugins that the terminal UI imports in its own process: `trustedPluginDirectories` with `trust.startup`, which works
  out the project's plugin folders only once the folder is trusted, from `pluginRoot`: the folder the server decided
  trust for whenever it holds the start folder, and the terminal UI's own walk otherwise. Discovery stays inside that
  root. `orb plugin list` also waits for a trusted answer before looking in the project's plugin folders. A server
  without the trust route gives no such answer. Both check `LinkShare` before listing a plugins folder or calling
  `stat` on a link in it. The terminal UI leaves shares out of the watch list (classes 1 and 6).
  A plugins folder or entry that leads to a share, loops, dangles or cannot be read costs only itself. The terminal UI
  logs the path and reason once and loads the rest. The command marks the skipped path with its reason and lists the
  rest (class 7). A missing plugins folder is silent.
  Proof: `packages/tui/test/plugin-trust.test.ts` ("a plugin in the outer .orbit of the trusted project loads, and none
  loads before the grant" and "links in a project plugin, before and after the grant"),
  `packages/tui/test/plugin-discovery.test.ts` ("an unreadable plugins folder costs only itself and a missing folder
  is silent", "a plugin link past the system's stat limit costs only itself" and "plugin discovery skips a plugins
  folder linked to a share"), and `packages/cli/test/dump-handlers.test.ts` ("orb plugin list follows project trust"
  and "orb plugin list skips a plugin folder link").
- The status line command (`status_line.command`, user config): it runs with the terminal UI's own working folder, the
  folder it was started in, and programs such as `bun` or `git` read a `bunfig.toml` preload or a `core.fsmonitor` from
  there. It is also handed the folder of the session in view as `cwd` and `project_dir`, which a status line commonly
  gives to `git`. `Prompt` hands the command to `StatusLine` only while both `trust.startup.trusted()` and the status of
  that folder (`trust.folder`) are true, so no command runs and no line is drawn while either is untrusted, and it runs
  again when trust is granted. Proof: `test/status-line-trust.test.tsx` (the command itself and a `bunfig.toml` preload in
  the start folder, and `core.fsmonitor` and a `bunfig.toml` preload in the folder it is handed, each with a trusted
  control run).
- The trust dialog, bound to the folder in view when it opened: `TrustProvider` and `useTrustPrompt` in
  `src/context/trust.tsx`. Proof: `test/cli/tui/dialog-trust.test.tsx`.
- The next-prompt suggestion's ask (`session.assist.suggestion`, which sends the session's history to its model):
  the terminal UI asks only for the main session of the session in view (that session, or the root above a subagent's
  session in view), and only while the trust status of that main session's own folder, read for it by name with
  `trust.folder` rather than taken from the folder in view, says trusted, so a trust read that failed asks nothing
  (`PromptSuggestionProvider` in `src/context/prompt-suggestion.tsx`, classes 1, 3 and 12), and only with
  `prompt.suggestions` on in the person's own `cli.json` (class 8).
  Mini asks for its own session, never for a subagent's (`createRuntimeLifecycle`), and checks no folder itself: `orb
mini` checked the folder it starts in, and a session it names in another folder (`orb mini -s`) is checked only by the
  server, whose `UntrustedFolderError` refuses the ask before any model call, so the stricter answer wins (class 3). The
  server stays the authority for both clients, and a refusal, a failure or an answer of another shape draws nothing and
  writes one log line (`createPromptSuggestions` in `src/prompt-suggestion.ts`, class 7). Both clients ask only after a
  busy period in which the model finished a step of that session, so a `/compact` or a redo's wake spends no call
  (class 8). Proof: `test/prompt-suggestion.test.tsx` ("a session whose folder is not trusted is never asked", with the
  start folder trusted and the session's own folder not or not read, and a trusted control; "the root's turn ending
  while its subagent's session is in view asks, and the root shows the answer", with the subagent's folder trusted and
  the root's not, and a trusted control; "each failed answer draws
  nothing and leaves the prompt usable"; "a busy period in which the model wrote no reply asks nothing, as after
  /compact or a redo"), `test/prompt-suggestion-state.test.ts`, `test/mini/runtime.suggestion.test.ts` (the same
  busy-period rows, and "a refused or failed request draws nothing" for the server's refusal),
  `packages/server/test/session-assist.test.ts` (the route refuses a session whose folder is not trusted and asks no
  model, with a trusted control), and
  `packages/cli/test/config.test.ts` (the key is read from no project folder).
- The suggestion's text, which a model writes and a planted file can steer, drawn as dimmed text in the prompt line of
  the terminal UI and Mini and taken by Tab, Right or Enter as the person's own prompt: it is drawn, put in the input
  and sent as `plain(text)`, cut where the input's text area ends, and a key takes it only while it is drawn, which in the
  terminal UI also needs the prompt to have the keys; Enter on a cut one fills the input instead of sending, and Enter
  on a slash command on its own runs it as typed (class 9, and class 8's "what is shown is what runs"). Only Tab and
  Right take a leading `!` into shell mode; Enter, on a whole or a cut suggestion, keeps it as prompt text, so model
  text never reaches a shell without the person sending it from shell mode (class 2). Proof:
  `test/prompt-suggestion.test.tsx` and `test/mini/prompt-suggestion.test.tsx` (each spelling drawn and taken by each
  key, the cut row with plain text and with a leading `!`, a suggestion that just fills the row against one a cell
  wider, a row too narrow for its first character, the hidden cases, a side pane holding the keys, `/help` against
  `/help me` in the terminal UI, and in Mini `/editor`, `/settings`, `/new` and `/exit` against `/editor notes`, each
  compared with typing it), each with a plain control row.
- Run store text in the `/runs` dialog: `DialogFlowRuns` passes every string through `plain`. Proof:
  `test/component/dialog-flow-runs.test.tsx`.
- Agent, skill and command names and descriptions that a folder supplies: the TUI agent and skill dialogs, the `@` and `/` autocomplete and every Mini menu (`RunFooterMenu` in `src/mini/footer.menu.tsx`, the single render site for the Mini `/` and `@` composer) draw them through `plain`. Proof: `test/component/dialog-listings.test.tsx`, `test/prompt/autocomplete-hostile.test.tsx`, `test/mini/footer.view.test.tsx` (hostile row beside a trusted one).
- Message bodies on the session screen and in Mini: `bodyText` and `outputText` (`src/util/renderer.ts`),
  `entryBody` (`src/mini/entry.body.ts`) and `permissionPresentation` (`src/util/permission.ts`). Proof: one
  table-driven `captureCharFrame` test on the real components, each with a hostile row and a trusted control row that
  draws ordinary text unchanged. `test/body-sinks.test.tsx` holds the session screen: the user message, assistant
  text, reasoning, compaction, the assistant error and retry lines, the shell message and the shell, `execute`,
  generic, write, edit, patch and question tools (output, command, diff, path, error and diagnostic), plan, notices,
  skill names, loaded paths, workflow cards, the queued-prompt dock and its dialog, and the "Session failed" toast.
  `test/component/dialog-shell-output.test.tsx` holds the background shell views (the composer tab, the dialog header
  and the dialog body), `test/component/dialog-error-details.test.tsx` the error text of the details dialog, and
  `test/mini/footer.view.test.tsx` Mini's queued-prompt picker and its form rows. Also `test/util/renderer.test.ts`
  (the escaping), `test/cli/tui/form.test.tsx`, `test/mini/entry.body.test.ts` and
  `test/util/permission-body.test.ts`. One drawn row per sink, each with a plain control in the same frame (task
  `sweep-m6-a-tui-frames`): in `test/body-sinks.test.tsx`, the token-usage tool list, the `/btw` answer, attachment names,
  the composer subagent and terminal rows (the terminal row runs on Linux and macOS, the tab does not exist on Windows),
  the session-deleted, plugin and titled toasts, and the model-chosen input keys of a generic tool and a Code Mode call;
  in `test/component/dialog-listings.test.tsx`, the execute details dialog (code, output, logs and error) and the
  timeline and fork lists; in `test/mini/footer.view.test.tsx`, the Mini subagent picker and inspector, the width of a
  form row, and the model picker's category header and footer. `body` also writes out U+200B (`packages/util/src/plain.test.ts`),
  because the renderer draws it into a cell where text does not wrap and the next character is lost. The places that
  are still open are listed in Known gaps.
- The reply of a running compaction: the streamed `session.compaction.delta` event carries `characters`, a count of the text
  characters received in the current summary request, and never the text, so no client has reply text to draw while the
  compaction runs. The summary reaches clients only on `session.compaction.ended`, where the session screen draws it
  through `bodyText` as before. The terminal UI draws the count as an elapsed time and an estimated token figure; Mini
  and ACP draw nothing from it; a delta from an older server that still carries `text` changes nothing (class 7). The
  instructions of `/compact <text>` are the person's own text: they travel in the `session.compact` payload (behind the
  same trust gate as before, class 12) into the summary prompt, are joined into no path, ref or title, and no client
  draws them. Proof: `test/session-compaction.test.ts` ("the streamed compaction event carries a character count, never
  text", "each summary request counts its characters from zero") in `packages/core`; in `packages/tui`,
  `test/compaction-progress.test.tsx` (a drawn frame with an old-server row and a trusted completed control),
  `test/cli/tui/data.test.tsx` and `test/mini/stream-v2.transport.test.ts`; in `packages/cli`,
  `test/acp/compaction.test.ts`; and the "compact with instructions" row of `packages/server/test/trust-first.test.ts`.
- Session titles in the session list (`dialog-session-list.tsx`) and the open dialog (`dialog-open.tsx`): both pass the
  title through `plain`. Proof: the hostile-title tests in `test/cli/tui/dialog-session-list.test.tsx` and
  `test/cli/tui/dialog-open.test.tsx`. The tab rail (`session-tabs.tsx`: both rails, the tooltip and the closed-tab menu),
  the sidebar (`sidebar.tsx`), the banner (`banner.tsx`), Home's recent list (`routes/home.tsx`), the agent-map dialog
  (`dialog-agent-map.tsx`) and the rename prompt (`dialog-session-rename.tsx`) pass it through `plain` too. Proof: one
  row each in `test/resume-title.test.tsx`, captured from the real app at 100 and 160 columns with a trusted control
  row. The tab rail's four title sites are pinned together, not one by one, because the rail is on screen in every row.
  The session-deleted toast and the `plugin/api.tsx` toast pass `plain` (rows in `test/body-sinks.test.tsx`), and the
  notification title (`notifications.ts`) passes it too (`test/cli/cmd/tui/notifications.test.ts`).
- Window titles, the exit summary and the Mini splash: `terminalTitle`, `sessionEpilogue` and the splash's own filter.
  Proof: `test/util/renderer.test.ts`, `test/util/presentation.test.ts`, `test/mini/splash.test.ts`.
- The keybindings file: `Config.read` reads `keybindings.json` from the folder that holds `cli.json`, the person's own
  config folder, and from nowhere else, so a project folder cannot supply one. An entry only chooses keys for commands
  that exist, so nothing in it starts a program. A name or key that it holds reaches the screen only through `plain`, and
  a file that cannot be read, parsed or checked costs only itself (`KeybindingsFile.load` never rejects). The
  `/keybindings` command starts `$VISUAL` or `$EDITOR` through `openFile`, which finds it on `PATH` alone and starts it by
  the path it found, in the folder of the file. Proof: `test/config-v2.test.tsx` (the file is read from beside cli.json
  only, with a control), `test/keybindings-file.test.ts` (the hostile names and keys), `test/editor.test.ts` (the Windows
  decoy test, with a control).
- The operating system notification programs (`notify-send`, `osascript`, Windows PowerShell), started when
  `attention.backend` is `"system"`: found with `which` over absolute `PATH` entries only, started through
  `CrossSpawnSpawner` (`AppProcess`) in the person's home folder with a script that is a constant of the module, and the
  title and message passed as separate arguments (Linux, macOS) or environment values (Windows), after the host removed
  control characters and the session title, the form title and the failure message went through `plain`. `cli.json` is read from the global folder only,
  so a project cannot choose the backend. Proof: `test/util/os-notify.test.ts` (a message that breaks quoting, run against
  the real Windows PowerShell with a dry-run switch; decoys in the working folder and a relative `PATH` entry, with a
  control).

**VS Code extension** (`packages/vscode`, which runs in VS Code's extension host: not an Orbit process, and shared with
every other extension):

- The IDE bridge (`src/ide-bridge.ts`): a WebSocket server on `127.0.0.1` (the literal, never a name), port 0, with a
  4 KiB frame limit before a client's hello (`IdeLock.helloCap`) and `IdeLock.frameCap` after it, so that a diff to open
  fits, that accepts an upgrade only with the token in the `x-orbit-ide-token` header (constant-time compare,
  answer 401, one log line that never holds a token; the token is never read from the URL). The token lives in a lock file
  written with mode 0600 in a 0700 folder, by temporary file and rename (retried on EPERM, EBUSY and EACCES while a reader
  holds the lock; the temporary file is removed when it still fails), and is never put in the environment (only the
  port is). It makes no outbound connection and starts no program (`orb` included). `orbit.ideBridge.enabled` has
  machine scope and is read from the user's own settings only, and the extension stays off in an untrusted VS Code
  workspace. At start it removes only version 1 locks whose pid is gone. Proof: `test/ide-bridge.test.ts` and
  `test/manifest.test.ts` (the setting's decision row, the command's gate row, the scan of the doors).
- The bridge's diff review (clients-ux-15 part 3): a terminal UI whose hello names the `diff` feature may send
  `diff.open` with a request's `id`, `place`, `patch`, `status` and the session's folders (`roots`). The bridge checks
  each field's shape where the frame enters: the `id` must be `per_` and up to 64 letters or digits before it becomes
  part of a tab's URI or a key (class 5), `roots` holds one or two non-empty strings, and a notebook is refused; a frame
  that fails gets `unavailable` with `invalid` (or nothing, when its `id` failed) and one log line, and costs only
  itself (class 7). The review service is part 2's `Review`, through the same door: the share, device, stream and
  trailing-dot or trailing-space spellings are refused before the disk is touched, then links to a share, then the real
  path must be inside a real root and inside a real `file:` folder of the window (class 3, the stricter answer; class
  4), and that real path is the one read. A file outside, or a patch that no longer applies or cannot be read, opens
  nothing and answers `unavailable`. Save, close and Reject answer the terminal UI that asked, never a server, and
  nothing writes a file (class 12): the terminal UI replies to its own server. A review belongs to its client: another
  client cannot close it, a close-all or a chat prompt closes it and tells its owner `dismissed`, and a client that goes
  away, the bridge stopping and the window closing close its reviews and answer nothing; the bridge stopping drops each
  client's reviews before it closes that client's socket, whose close event may come a round trip later. A tab the
  editor fails to open is forgotten and answers `unavailable` with `failed`, with one log line, so the terminal UI asks
  there (class 7). A save or an Accept whose answer would not fit in a frame sends nothing, says so in a fixed sentence
  (the save fails with it, Accept shows it as a warning), and the tab stays. Proof: the part 3 rows of
  `test/ide-bridge.test.ts` (the door table with an outside marker, a trusted control, Windows case and short names and
  a linked worktree, the share table with an empty disk recorder, the malformed-frame table, the answers, Orbit's own
  closes, the frame caps) and the bridge row of `test/extension-review.test.ts`.
- The diff review of an Edit or Write approval, and the read-only preview of any other question with files
  (`src/review.ts`, clients-ux-15 part 2). It reads the request's own `place`, or `from` for a move, and nothing the
  tool's input names (class 8). Before each review it reads trust fresh for the chat's folder, then the session
  (`session.get`), the trust of the session's own folder, which may be another one, and its Location (`location.get`);
  both folders must be trusted (the stricter answer, class 3). It takes the Location's folder and the project's folder
  from that answer, and leaves out a project folder that is a filesystem root, as `FileAccess` does. A folder that is not
  trusted, a failure or a late answer names no folder, and only the trust read goes out (classes 1, 3 and 7). A path
  is refused by its spelling before the disk is touched (not absolute, on Windows not a drive path, or a share or
  device spelling, `LinkShare.isShare`), then when a link on the way leads to a share (`LinkShare.ofSync`, which reads
  links part by part and opens none); then its real path is taken (`realpath`, or for a file not there yet the real
  path of its nearest folder plus the names below it, and a part that is there but leads nowhere is refused; a `..`
  below a part that is not there is refused, because Linux and macOS walk that part and fail while a rebuild by names
  would collapse it). The real path must be inside a server folder and inside a `file:` window folder, both real, by `FSUtil.contains` (class 4), and
  that real path is the one read. The editor is shown the text read, as a virtual document, and never the file's own
  URI. A file outside is shown on the card only, with a note that names it written out. Save, close and Reject answer
  through the server's reply route (`content` with a `once` reply). Only the person's own answers count: a tab the
  extension closes itself, a tab moved to another group or window (VS Code reports its close in the old group), and an
  auto save (`onWillSaveTextDocument` with a reason other than `Manual`) answer nothing; the extension writes no file
  (classes 8 and 12). A new prompt, New Session and a session picked from history close every Orbit tab before the
  chat starts over, so no review outlives its card and a later save, close or Reject of an old tab sends nothing while
  the question stays pending; a pending card says to answer in the editor only while its review tab is open (classes 8,
  12 and 13; proof: the X row "New Session and a session picked from history close every Orbit tab without answering"
  and the D rows "New Session or a session from history closes the review tabs unanswered" and "a review tab gone
  unanswered stops marking its card"). An answer closes only its own question's tabs; an open still reading when its
  question is answered, a new prompt is sent or the window closes shows nothing; and "Open diff" on a question open for review
  brings that tab forward instead of opening a second editable one (classes 8 and 12; proof: the D rows "answering one
  question closes only its own tabs", "an open still reading ... shows nothing" and "Open diff on a question open for
  review shows its tab again"). A tab the extension closes keeps its sides readable until VS Code reports it closed, so
  the save VS Code makes on the way succeeds without asking the person again. Each virtual document is named by a fixed
  word and the file's extension when that is plain, never by the file's own name, because VS Code names it in its own
  save-failure notification, which draws links (class 9). Proof: `test/diff-review.test.ts` (the containment table with a
  marker outside and a control inside, the share and device spellings with an empty disk recorder, the linked
  worktree, the answers on a real `orb serve`), `test/approval-matrix.test.ts` (every matrix row reads only its place
  and from), `test/extension-review.test.ts` (the glue, with a stand-in `vscode`) and `test/manifest.test.ts` ("the
  extension writes no file but the bridge's lock").
- The changes of a prompt and the restore (`Controller.changes`, `Controller.restore`): after a fresh trust read, the
  changes are the server's per-prompt diff (`scope: "prompt"`), and both sides of each file are rebuilt from its
  whole-file patch, so no file is read whatever the names say (class 5). A patch that is not a whole file, a binary
  one or a malformed entry costs only itself. The restore sends the server's dry run, shows its totals and files written
  out in a modal, and sends the restore only when the person confirms; the server resolves and checks every path.
  A refusal of the diff gets one note with the server's own sentence, and the diff, the dry run and the restore each
  give up after `limits.grant` with one note; a late restore's note says it may still finish (class 13).
  Proof: `test/diff-review.test.ts` ("the changes view reads no file, whatever the names", "a restore calls the dry run,
  shows its totals, and changes files only after confirm", "a restore the server refuses says why and changes
  nothing", "a restore the server refuses after the person confirms says why and changes nothing", "no review, changes view or restore while the folder is not trusted",
  "a server that cannot diff a prompt gets a note", "View changes and a restore give up on a service that does not
  answer, with one note each").

- Whether the folder is trusted, and the question before work starts: `Controller` asks the server for the folder's
  trust, with a two-second limit, when it starts, on every trust, config and connection event, and in `send`, which every
  command, starter and button that sends a prompt ends in. `send` asks the person, once per folder, before a session
  exists. The server decides and enforces; what the extension adds is the question, and it never trusts a folder on its
  own account. So once some read has been answered, a later read that fails or is late leaves the chat going and costs
  a log line, as it does in the terminal UI. A server older than workspace trust has no such route and applies a
  folder's config unasked, and so does the first request that names the folder, because it boots the folder's location
  and imports its plugins. A 404 that comes after the limit looks like no answer, so until some read has been answered,
  with a status or with a 404, nothing that names a location goes out (`usable` in `Controller`): `models` returns
  nothing, choosing a model or a mode on a session changes only the local choice, `outputStyle` is not written (it
  names no folder, so the server would boot its own working folder), and `send` posts an error and creates no
  session; while nothing has answered each of them reads again first. When the server answered 404, `send` names
  `orb service restart`. In both states the only requests the server sees are the trust read, the event stream, the
  session list of the history picker and the reads of a session opened from history, which name no folder. After a grant, the folder
  VS Code opened is read again and must itself answer trusted: a re-read that fails or is late confirms nothing, the
  banner stays and the chat says it could not trust the folder. `orb run` stops on the same failures because it cannot
  ask. A withheld entry in the answer that does not fit is dropped alone (`readStatus`), so the banner and the question
  stay. Proof: `test/trust.test.ts` ("too late", "older than workspace trust", "only fails", "costs only itself"), and
  the table of commands and the scan of the doors in `test/manifest.test.ts`.
- The Runs view: what `orb flow ls` and `orb flow show` print from the clone's run store is decoded once in `runs` and
  `nodes` (`decodeRuns`, `decodeNodes`), keeping strings and finite numbers, and every string is written out with `plain`
  before the tree shows it. Proof: `test/runs.test.ts` (the usage with control characters and a cost that is not a
  number).
- The runner's loop notices: `loopNotice` writes the description of a synthetic message, which a model, a hook or a
  stored session can supply, out with `plain` before the chat shows it, live and when a session is opened from history.
  Proof: `test/recovery.test.ts` (the escaped notice, and the replay on open).
- The folder: the question shows the project's folder that the server names, the grant is made for that folder, and it
  counts only when the answer names it and the folder VS Code opened reads as trusted too. Proof: `test/trust.test.ts`
  ("trusts the folder the server named", "takes the stricter answer", "does not call a folder trusted").
- Folder names, file names and kinds that the server sends: `view` and `Controller.grant` write them out with `plain`
  before the banner, the dialog, the status bar tooltip or a chat note shows them. Proof: `test/trust-text.test.ts`,
  `test/trust.test.ts` ("writes out the control characters of a folder's name").
- The program the extension starts: `find` and `launch` in `src/program.ts` look on PATH only, skip empty and relative
  entries and a relative path, and start the program by its full path. `orbit.executable` is read from the user's own
  setting only (`configured`), has machine scope, and the extension is declared off in a workspace that VS Code does not
  trust. The terminals start the program that `find` returned as their own process, and type nothing into a shell. Proof:
  `test/program.test.ts` (planted `orb.exe` decoys, with the variable deleted, under Bun and under a real Node process)
  and `test/manifest.test.ts`.
- The notices: `orbit.notifications` has application scope (FU-M3-087), so a repository's `.vscode/settings.json` cannot
  turn off the notices that say Orbit needs a review. Proof: `test/manifest.test.ts` ("orbit.notifications has
  application scope").
- The permission mode: `orbit.allowDangerouslySkipPermissions`, the only VS Code setting that makes bypass available to a
  session, has application scope and is read from the user's own setting only (`allowBypass` in `src/extension.ts`), so a
  repository's `.vscode/settings.json` cannot turn it on. Without it the chat never asks for bypass: no create or change
  carries `allow_bypass`, and a create names bypass only when the server says the chat starts in it (the configured
  `permission_mode`), which starts that session in bypass whatever the create names; since a create that names bypass
  starts the session in it even without `allow_bypass`, a bypass chosen before the setting was turned off never goes
  otherwise ("the bypass door before the first session" in `test/recovery.test.ts`, the rows with the setting off). With
  it, the chat asks only where the server says bypass is available (`permissions.bypass` of `config.effective`, read with
  the starting mode): before the first session the menu offers bypass only then, and anything but a true `bypass` is
  none, so the setting only ever hides bypass and never adds it. A message sent before that read answers asks for no
  bypass, so its session is never offered it ("with the setting, a message sent before the mode is read starts a session
  without bypass" in `test/controller.test.ts`). A session still starts in bypass, and
  is offered it, when the configured `permission_mode` (the person's own config or a trusted project's) names it, as the
  reference does, unless the organization or the root guard turns bypass off; a session started while the setting was
  on keeps the server's offer, as the allowance is fixed per session. The button shows only a mode the server answered
  (class 8). Before the first session that is the mode the server says a create that names none starts in
  (`permissions.mode` of `config.effective`, decided as creation decides it), or the mode the person chose, whose
  tooltip says the server has not confirmed it yet; until the server has said, after starting over too, the button claims
  no mode, and an answer to a read made before starting over is not shown. A session
  opened from history shows a reading state until its mode is read. A read or a history load that fails shows an error,
  whose click reads the mode again. A server older than the permission modes answers their routes with 404 and no body,
  and names no starting mode (class 7). There the session's agent stands in for the mode: Ask first and Plan switch it,
  as the Build/Plan button did, and any other mode is a note that sends nothing. A server older than workspace trust is
  asked nothing and leaves the button disabled. A first message whose session does not start in the mode the button
  showed is not sent, with one note, except an Ask first that the create asked for, which every server starts in. Every
  request about the mode is bounded, the agent read and switch included. A refusal's sentence is written out with
  `plain`. Proof:
  - `test/manifest.test.ts` ("has application scope");
  - `packages/server/test/config.test.ts` ("reports the mode a session created without one starts in") and
    `packages/server/test/config-root-guard.test.ts`;
  - `test/extension-review.test.ts` ("only the person's own setting offers bypass", "draws the menu before the first
    session again");
  - `test/controller.test.ts` ("bypass is offered only with the setting", "a refused %s is a note", "a mode chosen
    before the first session is sent on create", "before the first session the button shows the mode the chat starts
    in");
  - `test/extension-mode.test.ts`;
  - `test/webview-mode.test.ts` ("without a state the button claims no mode", "an older server's menu");
  - `test/recovery.test.ts` ("leaves the mode view as the server says", "a bypass chosen before the first session",
    "opening a session: %s", "an older server and the mode: %s", "a mode %s the server holds ends at its time limit",
    "before the first session the button shows the mode a chat starts in", "a first message when nothing was chosen",
    "a first message whose chosen mode the server did not set", "the bypass door before the first session", "starting
    over shows the reading state until the new read answers").
- Config above the project: none is read (D7), so the question names none. Proof: `test/trust.test.ts` ("asks about a
  repository below an untrusted folder on its own").

**Built-in commands of the terminal UI** (`/ide`, `/terminal-setup`, `/agents` create and edit, `/memory`, and the routes they use):

- `/ide` lists the locks in the state folder that `readLocks` accepts, so nothing is read from a project folder; the name
  and folders an editor chose reach the dialog and its toasts written out: the lock's name is escaped where the lock is
  read, the name in the editor's hello where it arrives, and the toasts escape names and the session folder once more with
  `plain`. The tests pin what is drawn, not each of those calls: the toast draws every message through `bodyText`
  (`packages/tui/src/ui/toast.tsx`), so the toast's own `plain` is a second guard that no row pins alone, and the drawn
  row pins the two together. `connect` reads the chosen window's lock
  again and dials `127.0.0.1` with the token in the one header; a window that never says hello is not retried and ends
  with a timeout. `/ide open` finds the editor's program with `which` (PATH only) and starts it through cross-spawn with
  the folder as its only argument, never through a shell. Proof: `test/context/editor-ide.test.tsx`,
  `test/component/dialog-ide.test.tsx` ("without control characters"), `test/builtin-commands.test.tsx` (the toast of
  `/ide open` with an escape sequence in the editor's name and in the session folder), `test/context/editor-ide.test.tsx`
  (the names in the lock and in hello), `test/editor-program.test.ts` (a `code.cmd` and
  `code.exe` decoy in the working folder, with `NoDefaultCurrentDirectoryInExePath` removed, and the control).
- `/terminal-setup` starts no program. It reads and writes one file of the person's own editor, never of a project: the
  keybindings file of the editor's user folder. A file that does not parse as a list (errors counted, not only a wrong
  type), one that holds the binding already, and one that binds Shift+Enter in the terminal to something else are left as
  they were and leave no backup; an edit is backed up first, under a name that never replaces an earlier backup, and a
  failed backup writes nothing. Remote editors (the git helper or `PATH` lies in the folder an editor keeps its server in,
  which `CompatEditors` names) are not written. The path goes through `plain`, in the confirm dialog and in the outcome toast, and so does the reason a
  write failed. Proof: `test/util/terminal-setup.test.ts` and `test/component/terminal-setup.test.tsx` (the five outcomes
  with an escape sequence in the path and the reason, and the confirm dialog drawn with one in `APPDATA`; replacing every
  `plain` of `terminal-setup.tsx` fails all six rows).
- `/agents` create writes `<config directory>/agents/<name>.md` from the TUI process, only when the server is on this
  machine. The name passes `ConfigAgent.isName` and the 3-to-50 rule, so it is one segment; every value is written as a
  JSON string (a valid YAML scalar), so no text of the person's adds a key or ends the front matter. Before anything is
  made, for a project, the nearest existing folder of the target is resolved on disk and must lie inside the real
  project root (`FSUtil.contains` on two real paths), and again once the folder exists; the file's own path is looked at
  with `lstat` first (any entry refuses the write, and a link, a dangling one included, is `escapes`, because Windows
  creates the target of a dangling link under `wx`), then opened exclusive (`wx`), so nothing is overwritten. Errors block the save. Proof:
  `test/util/agent-file.test.ts` (a junction at `.orbit/agents` and at `.orbit`, a file link at the path to a missing and to an existing outside file, the existing file, the hostile
  descriptions, every refused name), `test/component/dialog-agent-create.test.tsx`.
- `/memory` (`packages/tui/src/component/dialog-memory.tsx`) draws the `memory.list` answer and decides no place itself:
  Enter posts the row's target to `memory.ensure` and opens only the path the server answered, a file in the editor and
  a folder in the system's file manager, and the folder only when the server answered `folder` (classes 3, 4). Rows that
  open do nothing while the server is not on this machine. A listing that fails (403 for a folder nobody trusted, 404
  from an older server, a 5xx or a lost connection), at the start or after the toggle, closes the dialog with an error
  toast instead of reaching the root ErrorBoundary (classes 7, 13). Every path, agent id, scope and message from the
  server is drawn through `plain`, including the toggle's write error (class 9). The editor is `editFile` (`packages/tui/src/editor.ts`): `VISUAL`, then `EDITOR`, then
  notepad on Windows or the first of code, vi and nano elsewhere, each found with `which` (PATH only) and started by the
  found path through cross-spawn with the file as one argument; when none is found it rejects and never hands the file to
  the system opener, which on Windows runs a `.bat` or `.cmd` instruction file instead of showing it (class 10). The
  toggle writes `memory.enabled` through `Config.update`, which edits only the person's own global config document (class
  8). Proof: `test/component/dialog-memory.test.tsx` (drawn frames with escape sequences, line breaks and bidi controls,
  the returned path, a folder answered as a file, refusals, a failed listing, a refused toggle, a remote server), `test/editor-program.test.ts` (decoys
  `notepad`, `code` and `vi` as `.exe` and `.cmd` in the working folder with `NoDefaultCurrentDirectoryInExePath`
  removed, a `run.bat` with no editor on PATH, a file name with shell characters), and "writes memory.enabled to the
  person's own config and leaves the project's alone" in `server/test/config.test.ts`.
- `config.sources.changed` takes at most 100 paths of at most 4096 characters, keeps those that are absolute, exist and
  whose real path lies inside the real path of a user, project or local config directory entry, and passes them to
  `Config.notify`, which reports them to `changes()` and reloads nothing. A forged path costs at most one more rebuild of
  the owners that read those sources. Proof: `packages/server/test/config-sources.test.ts`,
  `packages/core/test/config/notify.test.ts`.

**Build** (`packages/cli/script`):

- What the compiled binary reads from the folder it starts in: `autoload` and `runtimeRequires`. Proof:
  `packages/cli/test/compile-autoload.test.ts`, `packages/cli/test/compile-runtime-requires.test.ts`.
- What a source run's own private server and background service read from the folder they start in, which is the
  folder the run works in: `selfCommand()` in `packages/cli/src/util/process.ts` starts both with the repository's
  `bunfig.toml` (`--config`), `--no-env-file` and this checkout's JSX preload by its path, so that folder's
  `bunfig.toml`, its preload and its `.env` files (`.env`, `.env.local`, `.env.<NODE_ENV>` and `.env.<NODE_ENV>.local`)
  are never read (class 10). Proof: `packages/cli/test/start-folder-in-process.test.ts` ("the command a source run
  starts itself with reads nothing from the folder it starts in", each file under the `NODE_ENV` Bun reads it under,
  for both commands, each with a control that drops the closing word) and `packages/cli/test/start-folder.test.ts` ("a
  .env of the folder that sets ORBIT_TRUST_PROJECT=1 is not read").
- Every name the bundle leaves to the runtime, which may look it up in that folder: `verifyExternals` and
  `leftToRuntime` in `packages/cli/script/verify-artifact.ts`, run on the metafile of each build, and
  `refuseExternals` in `packages/cli/script/build-plugins.ts`, which fails the build when a plugin makes a name
  external, and `verifyRuntimeLookups` in `packages/cli/script/runtime-lookups.ts` with `lookupsInDependencies` in
  `packages/cli/script/runtime-requires.ts`, which parses the source of each input and denies each use of `require`,
  `import()`, `import.meta` or another loader that `runtimeSurface` in `packages/cli/script/runtime-surface.ts`
  classifies (among them a resolver, `createRequire`, `Worker`, `dlopen`, `loadExtension`, `runMain` and WebAssembly's
  `instantiate`) that the bundler did not resolve, lookups that the metafile does not list, and each use of a module of
  its `bannedModules` (`bun:ffi`, `node:vm`, `node:wasi`, `node:repl`, `node:inspector`). Proof:
  `packages/cli/test/verify-externals.test.ts`.

## Adding a surface

1. Add it to the inventory above and, if it reads a file that the repository supplies, to the reader list in the header
   of `packages/core/src/config/trust.ts`.
2. Say what it can make Orbit do: read a file, import code, spawn, approve, choose an agent, a mode, a model or a
   provider, reach the network, print text. Each of those is a class below.
3. If it is a config key, an agent field or a command field, classify it in `ConfigTrust.classification`. The tables are
   checked at compile time (`satisfies Table<Info>`, `Table<ConfigAgent.Info>`, `Table<ConfigCommand.Info>`), so a new
   field does not compile until it has a treatment: `inert`, `withhold(kind)`, `flag(kind, when)` or `filter(apply)`.
4. Pick the gate: `ProjectTrust.trusted()`, `reachable`, `supplies` or `escapes` in the server, `requireTrust` with
   `imports` or `defines` in a command, `trust.startup` in the terminal UI. A surface that `ProjectTrust.status` can
   list is covered by the held-back check that `orb run` makes. One that it cannot list, such as a module that a command
   imports, needs its own option on `trustRefusal`.
5. Write the marker test with its control (see the test recipe) and the failure matrix of class 7, and record the
   mutation in the PR.
6. Add a note to [upgrading](upgrading.md) if a person can see the change.

## The test recipe

Every class below is tested the same way, and each class adds only what is particular to it.

1. **Write the attack as a marker file.** A hostile plugin, module, command snippet, agent file or config that writes
   `ran` to disk when it executes. Put it where a clone would: in an untrusted folder that holds nothing else back. A
   hooked repository hides the bug, and the clean clone is what the round-2 audit found.
2. **Run the real thing.** The real `orb` against a real private server and a scripted model
   (`packages/cli/test/trust.test.ts`, which runs without `ORBIT_TRUST_PROJECT`, as the shared background service does),
   the real app fixture for the terminal UI (`createAppFixture` in `packages/tui/test/fixture/app.ts`), the real config
   stack for core. Core tests trust every folder by default (`packages/core/test/preload.ts` sets
   `ORBIT_TRUST_PROJECT`), so a test of a gate builds `WorkspaceTrust.configured({ implicit: false })`, as
   `untrustedProject` in `packages/core/test/fixture/project-trust.ts` does. Otherwise "nothing ran" passes vacuously.
3. **Rule out the other vacuous pass.** "Nothing ran" also passes when the environment hides the attack. Some shells
   set `NoDefaultCurrentDirectoryInExePath=1`, and the shell that agents run in is one of them. It makes Windows skip
   the working folder when it looks up a program, so no decoy runs, neither a `.bat` or `.cmd` that `cmd.exe` finds nor
   an `.exe` that Bun's spawn finds. A test of a program lookup deletes the variable from `process.env` of the test
   process first and restores it afterwards (`currentDirectoryOnPath`, and `withCurrentDirectoryOnPath` for an effect,
   in `packages/core/test/fixture/decoy.ts`). It also plants a real `.exe` decoy (`plant` in the same file) next to the
   `.bat`: `cmd.exe` reads the variable from the environment of the child, and a spawn reads it from the process that
   starts the program, so a `.bat` decoy says nothing about an `.exe`.
4. **Assert the refusal.** The refusal text, exit status 1, the marker absent and the scripted model never asked.
5. **Add the control.** The same file in the same test with `--trust` or a granted folder, and the marker present. That
   proves the file is live, so the test cannot pass because the file was never executable. For a program lookup the
   control is the same decoy started by its full path (an `.exe`) or as a shell would start it, by a `cmd.exe` that does
   search the folder (a `.bat`), so that the test fails loudly when the decoy cannot run. The `.exe` control is "starts
   a planted program when it is given the path of the program" in
   `packages/core/test/effect/cross-spawn-spawner.test.ts`.
6. **Record the mutation.** Remove the gate and watch the test fail, then write that mutation in the PR. The review runs
   it again.
7. **Lift the skips.** Tests that skip on your platform (real symlinks need `canLinkFile`, hook execution skips on
   win32) run in Git Bash, a Linux container or WSL before the PR, or the PR says they are unverified.

## The classes

### 1. Code runs from the project folder before, or without, a trust check

**Rule:** Before writing a loader, add its surface to the inventory and gate it on "this folder is trusted" in the
process that does the work, before the first read, import or spawn. Never gate on "something is held back".

**Why:** A cloned repository chooses what is in its folder, so any reader that imports, evaluates or spawns what it
finds there runs the repository's code with the person's rights before they have decided anything. M1 found more than
ten such surfaces one at a time: plugins, command snippets, agent files, language servers and formatters, the terminal
UI's own plugin import, workflow modules, replay and eval, and the server process itself.

**In M1:** the first gate for `orb flow run` was "untrusted and something is held back", so a clean clone had its
`workflow.ts` imported, and its top-level code run, by `flow run`, `resume` and `eval` (round-2 audit), and
`flow replay` imported it with no check at all. Language servers, formatters and the terminal UI's own plugin import
were found the same way, one at a time (#14, #15). Seven fix commits over three days.

**Ask early:** at the spec, write the one-page inventory above, every loader of repository content with its process and
its gate, before the first trust task. It names every surface that M1 found over the next three days.

**How to comply:**

- Put the surface in the inventory and the reader list.
- In the server, ask before the first read or spawn. `ProjectTrust.trusted()` reads at most one stored grant, so ask it
  freely:

  ```ts
  Effect.gen(function* () {
    const trust = yield* ProjectTrust.Service
    if (!(yield* trust.trusted())) return []
    // Read, import or spawn only from here on.
  })
  ```

  `Lsp` and `Formatter` do this, `ConfigPluginSource.scan` skips untrusted directories, and `ConfigCommandPlugin` throws
  `UntrustedError` for a command with a shell snippet (`ConfigTrust.shellSnippet`, `hasShellSnippet`) before it scans,
  asks about or runs a span. A file that carries code, such as hooks in front matter, must ask
  `ProjectTrust.allows(file, kind)` first, with the kind it would run (`hooks`, `mcp`). It decides by the store now, never
  by the stamp of the last load, and for a config directory it reads the files now, so a skill whose hooks changed is
  refused before the config has reloaded (`project-trust.test.ts`, "nested config"). Nothing consumes it yet.

- In a command that loads a file from the folder, call `requireTrust` (or `trustRefusal`, when you report the refusal
  yourself) before the load. Pass `imports` for a file that the command imports and `defines` for a file whose commands,
  approvals or agents it carries out. Both refuse an untrusted folder whatever it holds back. Without them the check
  refuses only a folder whose config holds something back, which is right for `orb run` and `orb loop`, because they
  import nothing. `strict` refuses any untrusted folder, and `orb -p` passes it (`handlers/print.ts`): a clean clone's
  `AGENTS.md` still steers a model whose tool calls run unasked under the default rules. Stream input (`--input-format stream-json`,
  through `orb -p` and `orb run`) starts work as well, so `headlessInput` makes it strict for both doors and refuses before the first
  line is read (`trust.test.ts`, the `stream-json input` rows). Its input lines name request IDs, form IDs, message IDs and models,
  which `run/protocol.ts` decodes with their exact schemas before the driver uses them (class 5), and its replies reach only the
  requests the driver itself showed, so a program on a shared server cannot answer another client's ask (`run/stream.test.ts`).
  Whether `orb run` and
  `orb loop` should be strict too is an open owner question. This is `execute` in `packages/cli/src/commands/handlers/flow/execute.ts`:

  ```ts
  Effect.gen(function* () {
    const trust = yield* trustOptions(file, "workflow")
    yield* requireTrust(client, directory(), { grant: input.trust, ...trust })
    const workflow = yield* Effect.tryPromise({ try: () => load(file), catch: (cause) => cause })
  })
  ```

- The terminal UI imports plugins itself, so the server's gate does not apply. Filter the directories with
  `trustedPluginDirectories(directories, trust.startup.trusted(), trust.startup.root())`
  (`packages/tui/src/plugin/discovery.ts`) and import nothing before the first answer.
- The runtime's resolver passes over a link that loops as if the entry were not there, so the server and the terminal UI
  ask the same question of every local plugin folder, global or project, before they read or import an entry:
  `EntryLinks.escapes` (`packages/plugin/src/entry-links.ts`) leaves the folder out when a link it could take as an
  entry loops or leads out, or when an entry the resolver took leads out (classes 3, 4 and 12). Both pass it every entry
  the resolver took, so the terminal UI also leaves out a folder whose server entry, which it never imports, climbs out
  with a `..` in `server/package.json`'s `main`. Proof: `packages/core/test/config/plugin-source-bad-entry.test.ts` for
  the server (the looping rows and the "main climbs to" rows, server and tui) and, for the terminal UI, the "a plugin
  folder with a looping link named like a tui entry" and "a plugin folder whose package.json main climbs out with .."
  rows of `packages/tui/test/plugin-trust.test.ts`. The bound covers what the folder supplies as a plugin, the plugin
  folder and its entries; a helper that a loaded plugin's own code imports is resolved by the runtime wherever it lies,
  inside the project or out, in both loaders, and nothing of the project is imported before the grant. Proof: the
  "links in a project plugin, before and after the grant" table of `packages/tui/test/plugin-trust.test.ts`, each row
  untrusted and trusted.
- The terminal UI's startup walk (`localPluginDirectories`) runs before any answer and stats `.git` and `.hg` above the
  working folder, and the user's own `.orbit` in the home directory where the walk passes it. The project's `.orbit`
  folders are stat-ed only after the grant (`trustedPluginDirectories`), from the folder the server decided; where that
  walk passes the home directory and the startup walk did not, its `.orbit` is stat-ed then too, as the user's own. It asks `LinkShare.ofSync` (`@orbit/util/link-share`, shared with Core) first: a name
  that is a link to a share is "share", present but never stat-ed, and any other failure is one log line and an absent
  entry (class 6, 7). Proof: `packages/tui/test/plugin-discovery.test.ts`.
- Look at what the libraries you call do by themselves: parsers, YAML tags, resolvers (classes 10 and 11).

**How to test:** the recipe above. In M1 the marker tests are `packages/cli/test/trust.test.ts`,
`packages/core/test/config/command-shell.test.ts` and `packages/core/test/project-trust.test.ts`. Cover every command
that can load the file, not only the one you changed (class 12).

**Review questions:**

- Which loaders, spawners and importers does this change add or touch, and where is each one in the reader list and the
  inventory?
- What does the gate return for a repository that holds nothing else back (no `orbit.json`, no `.orbit`)?
- Does the gate sit in the process that does the work, before the first read or import, and not after?
- Does a library that this code calls evaluate, require or resolve names by itself (parsers, YAML tags, resolvers)?
- Does a trusted control run prove in the test that the hostile file is live?

### 2. Data files that carry commands, approvals or agent choices

**Rule:** Treat any repository data file that reaches a shell, a permission decision or an agent choice as code. List
what it carries with a structural reader that uses the runner's own validator, gate on that list, and test that gate and
runner agree.

**Why:** A YAML workflow or JSON suite needs no import, yet `check` nodes run shell commands with no permission step,
`permissions: auto` runs its agents in the bypass permission mode under `--auto`, which lets through what they would be
asked about,
and the `agent` of a node picks whichever of the user's agents has the widest rules, because an agent's own rules decide
over Orbit's built-in ones and over the question no rule wrote (only a deny or an ask in the user's top-level rules holds whichever agent runs). A fresh clone that holds only
`workflow.yaml` could therefore act as the user.

**In M1:** modules, commands, approvals and agent choice were closed one at a time, in four commits over six hours, for
what is one question: what does this file carry? The round-2 fix agent had declined to gate YAML commands because
widening a gate needed the owner. Earlier, argument text was scanned for shell snippets after `$ARGUMENTS` was
substituted, so text that a model supplied could run (#6).

**Ask early:** at the spec, ask "which files do these commands read, and what does each carry?". It covers the module
and its data twins (commands, approvals, agents) at once.

**How to comply:**

- For each file kind, list what it can make the code do: spawn, approve, choose an agent, a path, a model or a provider.
  The lists live in `packages/flow/src/load.ts`: `workflowCommands`, `suiteCommands`, `workflowApprovals`,
  `workflowAgents`, `workflowModels`, `suiteAgents`, `suiteModels`, and `importsModule` for a module, which is code and
  not data. A field that picks a model or a budget in a data file belongs in the models list as it does in
  `ConfigTrust.classification`, and a test in `models.test.ts` compares the list with what the runner is handed.
- Read the file as the runner does. A workflow is read through `validate`, the function `compile` calls, so the gate
  scans what the runner executes and fails as the loader fails. Do not write a second parser that can drift.
- Count a template. `{{plan.text}}` is filled in when the node starts, and a reply can say `auto` or name an agent.
- When you add a node type or an option that starts a command, approves or chooses an agent, add it to the list. The
  comment on `execute` in `packages/flow/src/yaml.ts` and the one in `evaluate` (`packages/flow/src/eval.ts`) name the
  lists.
- Hand the lists to the gate with `trustOptions(file, kind)`, which `flow run`, `flow resume` and `eval` share. Replay
  answers from the recording, so the file is held only for a module. A resume and a replay go on from the run store, so
  they need the folder they run in trusted before anything else (`strict: "recorded"`, class 5).
- Print the file's text with its control characters written out (class 9).

**How to test:**

- A marker command in a `check` node, in the `checks` of a `verify` node and in the `checks` of a suite task, in an
  untrusted folder that holds nothing else back. Assert refused, marker absent and the model never asked. The `--trust`
  control writes the marker, and a replay in a trusted folder is not held up by the commands.
- A gate-versus-runner test. Run the real runner and `evaluate` against a client that records every agent, approval and
  command it is asked to use, and require each one to be in the gate's list (`packages/flow/test/agents.test.ts`). Feed
  awkward shapes through both: anchors, merge keys, `__proto__`, duplicate keys, tags, flow style, quoted keys,
  `type: null`, templates and non-text values (`packages/flow/test/load.test.ts`).
- Mutations: drop judges, team members, the author agent or falsy values from a lister and watch the tests fail.

**Review questions:**

- What can a data file in the repository make this code do: spawn, approve, choose an agent, a path, a model or a
  provider?
- Is each of those listed by a reader that shares the runner's validator, or by a second parser that can drift?
- Does a template placeholder, filled in at run time, count?
- What does the gate do for replay, resume and eval of the same file?
- Does the refusal show the file's text with control characters written out?

### 3. Trust is bound to the wrong folder or identity

**Rule:** Decide trust for one resolved folder identity and carry that same value through ask, display, grant and act.
Where two components resolve a root differently (server and terminal UI, cwd and file, project and holder, link and real
path, `.git` file and worktree list), the stricter answer wins.

**Why:** Trust is per folder. Whenever the folder asked about, shown, granted or acted on differed, a grant went to the
wrong place, advice did nothing, or code ran from a folder that nobody had decided. A folder can also claim another
folder's identity through files that it controls.

**In M1:** config above the project shared the repository's grant (#14), `orb run --session` checked the folder it
started in and not the session's (#18), the trust dialog granted the folder in view at the choice and not the one it
showed (#19), and `orb flow` asked about the working directory and not the folder that holds the workflow file
(verification round 5). A `.git` file that names a git directory whose `commondir` is a trusted repository's made git
report that repository as the main checkout, so a never-trusted folder shared its grant and ran its hook (#22 round 3).
Eight fix commits in all.

**Ask early:** at the design, write down what a trust decision is keyed to and thread one folder value through every
consumer, including the terminal UI and the CLI, which resolve roots themselves.

**How to comply:**

- Grants are keyed by the real path of the project's canonical root (`WorkspaceTrust.key`, lower-cased on win32). The
  home directory and filesystem roots are never stored and never implied. `ProjectTrust.status`, `grant` and `revoke`
  answer for the Location's project, so do not key trust by a path you did not resolve.
- Config is read only from the project's own folders, from the start folder up to the project's root (D7), so a grant for
  a folder above the project covers the project but supplies none of that folder's config. Where the terminal UI finds a
  wider root than the server (a `.git` file the server rejects), the server's root bounds its walk.
- `Project.resolve` counts the main checkout only when its repository also lists this folder, so a `.git` file cannot
  borrow another repository's identity or trust. For a folder that is not trusted, `GitLayout.locate` decides from
  files: the `.git` file has to name an entry directly under the `worktrees` of the `commondir` that the entry names, and
  the entry's `gitdir` file has to name this very `.git` (the back-link's folder is resolved and `.git` joined to it, so a
  `.git` that is a link cannot stand for another's). For a trusted one it is `git worktree list`. The trust decision for a
  linked worktree is its main checkout's, and any other layout leaves the folder its own canonical folder, so a clone
  that names a trusted repository gets none of its trust (`test/git-layout.test.ts`, `test/project-git-trust.test.ts`:
  every layout of `test/fixture/git-forged.ts` with the victim trusted, and a worktree that git added as the control).
- In a command, `trustRefusal` looks up an existing `--session` and checks that session's folder, and asks about the
  folder that holds the workflow file as well (`holderRefusal` words that refusal). A server's trust mode comes from
  `ServerProcess.trustOptions(mode, env)` in `packages/cli/src/server-process.ts` (the background service never follows
  `ORBIT_TRUST_PROJECT`) and from `trust.implicit ?? false` in `packages/server/src/routes.ts`.
- In the terminal UI, the dialog is bound to the folder in view when it opened, and it closes without counting as "Not
  now" when another folder comes into view. The plugin gate asks about the folder the UI was started in
  (`TrustProvider directory={cwd}` in `packages/tui/src/app.tsx`), and `trust.startup.above` carries the folders above
  the project that the server holds back.
- Orbit's own git in a trusted folder follows what the folder's `.git` names, so its repository is decided by asking git
  which work tree, git directory and common directory it would use, never by a copy of git's rules for finding one:
  `ProjectTrust.git` for a Location, `GitAccess.check` for `Project.resolve` and `WorktreeGit`, and `Git.root` for the
  flow runner. Each of the three must lie in a folder whose decision is trusted.
- A door that acts on a folder that a request, a plugin, the model or a config names besides its Location reads that
  name once, with `FileAccess.resolveNamed` against a folder of the door's own (never the server process's working
  folder), checks the folder it reads, and acts in that same folder. `resolveNamed` refuses a name with a null byte and
  otherwise gives `FileAccess.resolvePath`'s answer (`~`, the Git Bash, Cygwin and WSL drive forms, `..`, a relative
  path) in Unicode's composed form. The doors and their folders: the destination of a session's move, in
  `SessionMove` itself, from the session's folder, so the route, a plugin's `session.move`, the model's `session_move`
  tool and the worktree tools meet one check; the `cwd` of `pty.create` and `shell.create`, and the path of `fs.write`
  (once `ProjectTrust.leads` has followed every link in it; Orbit's temporary folder excepted), from the Location's
  folder; the `cwd` of `persistentPty.create` from the session's folder (only an absolute one for a session Orbit does
  not know); the `directory` and `from` of `worktree.create`, in `Worktree.create`, from the project's folder; the `cwd`
  of a local MCP server, in `Mcp` before it starts it (whether a config, a plugin or `mcp.add` named it), from the
  Location's folder, decided by `ProjectTrust.folder`, with `mcp.add` refusing at once. Proof:
  `packages/server/test/trust-first-spellings.test.ts` 'every door that takes a folder reads it from its own base,
  refuses an untrusted one however it is spelled, and acts in a trusted one' (absolute, relative, `~`, link, decomposed
  and, on Windows, Git Bash spellings for each route, a null byte, and the trusted control) and 'a local MCP server whose
  config names a working folder that is not trusted waits for it, however it is spelled, and starts there once it is'
  (with a linked worktree decided by its main checkout); `packages/core/test/plugin/move-spellings.test.ts` (a plugin's
  move and the `session_move` tool); `packages/server/test/trust-first.test.ts` 'a route that acts on a folder the
  request names refuses one that is not trusted, however it is spelled, though the Location is trusted' (dangling
  links, a file link outside Windows, the temporary folder).
- The model's `session_move` takes its destination from `SessionMove.destination`, the same resolution and trust check
  that a move makes, so a folder that is not trusted is refused before any question; it then asks the
  `external_directory` question, with that folder in `metadata.paths`, when the folder is outside the session folder,
  the project and the working directories, and moves to exactly that folder once answered. The move route and a
  plugin's `session.move` are the person's and trusted code's doors and ask nothing (class 3, class 12). Proof:
  `packages/core/test/tool-session-move.test.ts` 'session_move asks for a destination outside the working set and moves
  to the folder it asked about', 'an untrusted destination is refused before any question' and 'a plugin's move asks
  nothing, and still checks trust'; `packages/server/test/session-working-directories.test.ts` 'the move route asks
  nothing for a folder outside, and still checks trust'.
- Doors outside the server that act on a folder besides the one they were asked about: the Effect SDK's
  `sessions.create` checks the folder named, or the parent's, before it calls core (`packages/sdk/src/internal/host.ts`),
  and its `sessions.move` meets `SessionMove` (proof: `packages/sdk/test/trust-first.test.ts` 'the Effect SDK's
  sessions.create and sessions.move refuse an untrusted folder, however it is spelled'); ACP `session/new`, `load`,
  `resume` and `fork` ask the server about each additional directory before they grant it (proof:
  `packages/cli/test/acp/trust-first.test.ts` 'every door that takes additional directories refuses one that is not
  trusted, and grants a trusted one'); a resumed flow or eval run uses a worktree that its run store names only when its
  real path is below the repository's own `.orbit/worktrees` (`Git.owns`; proof: `packages/flow/test/
runner-resume-untrusted.test.ts`, its outside, inside and link rows); the run store is found no higher than the
  project's folder the server resolved, from where the folder really is (`Git.holder` with a bound, used by every `orb
flow` reader, `orb eval` and the runner; proof: `packages/flow/test/git.test.ts` 'holder looks no higher than the
  folder trust was decided for, and walks up from where the folder really is'); and the terminal UI's runs dialog reads
  and decides a run store only once the folder in view is trusted, within the same bound (proof:
  `packages/tui/test/component/dialog-flow-runs.test.tsx` 'reads no run store of an untrusted folder or above the
  project's folder, and does once both hold').
- A Location's folder is never read from the server's working folder, nor from a host's. `Location.directory`
  (`packages/core/src/location.ts`) takes a name only when `FSUtil.fullyAbsolute` calls it absolute on this platform (on
  Windows a drive letter with a separator or a share, so not `\x`, `/x`, `C:x`, the `\\?\` and `\\.\` forms or `/c/x`)
  and the disk takes it: a folder that is not there passes, and any other refusal of its real path is refused. It
  returns the name as given. Every door that names a Location calls it before a Location is built: `requestRef` in
  `packages/server/src/location.ts` (the query and the header, for the Location middleware, the form route's `global`
  branch and the debug evict route), `session.create` and `session.import`, the plugin host (`locationRef` and
  `session.create`) and the Effect SDK's `sessions.create`. A request that names no Location gets the server's default
  one, the folder it was started in. Proof: `packages/server/test/location-directory.test.ts` "refuses a Location that
  is not an absolute folder at every door, and never reads one from the server's own folder" (the server runs in
  `cwd-trap`, which holds a trusted `repo`), `packages/core/test/plugin/host-location.test.ts` "a plugin's location and
  an SDK host's location are refused when not absolute", `packages/core/test/plugin/host-agent-location.test.ts` "a
  plugin's agent.get refuses a Location that is not absolute, and its doors serve its own Location",
  `packages/sdk/test/host-location.test.ts` "a plugin's location and an SDK host's location are refused when not
  absolute" and "a Promise SDK host gets the route's typed refusal for a Location that is not absolute",
  `packages/server/test/debug-location.test.ts` "evicting a Location refuses a folder that is not absolute, and evicts
  an absolute one" and `packages/core/test/location-directory.test.ts` "Location.directory takes an absolute folder that
  is not there yet, spelled as it was given". Every Orbit variable that names a file, a folder or a program follows the
  same rule, at one place: `Env.located` (`packages/cli/src/env.ts`) names `ORBIT_CONFIG`, `ORBIT_CONFIG_DIR`,
  `ORBIT_MODELS_PATH`, `ORBIT_CA_CERTS` (each entry on its own), `ORBIT_CLIENT_CERT`, `ORBIT_CLIENT_KEY`,
  `TACHYON_CERT_PATH`, `ORBIT_ZED_DB` and `ORBIT_PTY_RUNTIME_DIR` as files or folders and `ORBIT_GIT_BASH_PATH` and
  `ORBIT_PTY_BIN` as programs, and `Runtime.run` calls `Env.locate` before any command's handler, then
  `Network.install`, which `index.ts` no longer calls before it. A relative file or folder is made absolute against the
  folder `orb` started in; a relative program, which a session would start from its own folder (class 10), is not used
  by any command; `orb serve` uses no relative name it inherits; each name left out is logged once. The CLI's own
  `Global`, built before any command, keeps a relative `ORBIT_CONFIG_DIR`: FU-M6-007. A test lists every `ORBIT_`,
  `TACHYON_` and `XDG_` variable whose name says it names a path and requires it to be located or to have a reason not
  to be. Past `orb`, `ConfigDiscovery.discover` uses only an absolute `ORBIT_CONFIG` or `config.file`, and `ShellSelect`
  uses only an absolute `windows.gitbash` (one log line for the server) and starts only an absolute program or a bare
  name it finds on the absolute `PATH` entries, so a relative `SHELL` or configured `shell` is not started from a
  session's folder either. Proof: `packages/cli/test/env.test.ts` "Env.located names every variable that names a file, a
  folder or a program, with its kind", "a relative name of a file or a folder is made absolute against the folder orb
  started in, and a relative program, or anything relative given to orb serve, is not used", "each file of
  ORBIT_CA_CERTS is made absolute on its own, and orb serve leaves out only the relative ones", "orb locates every
  variable before a command runs, and logs each name it leaves out, for orb serve too" and "every variable whose name
  says it names a path is located or has a reason not to be", `packages/cli/test/config-file-base.test.ts` "ORBIT_CONFIG
  is read from the folder orb started in, and a server never reads one from its own folder" and "orb serve uses no
  relative name it inherits, of any variable that names a file, a folder or a program",
  `packages/core/test/config/config-file-base.test.ts` "the core config sources take only an absolute explicit file",
  and `packages/core/test/shell-relative.test.ts` "a relative shell, configured shell or Git Bash path is never looked
  up in the server's folder or started from the session's" (decoy `bash.exe` and `bash.bat` in the server's and the
  session's folder), "a Git Bash path that is not absolute is not used, and Git Bash is found from git instead" and "a
  Git Bash path that is not absolute is refused with one log line". The XDG base folders (`XDG_DATA_HOME`,
  `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_RUNTIME_DIR`) are not located: as the XDG Base
  Directory spec says, each reader ignores one that `FSUtil.fullyAbsolute` does not call absolute and uses its default
  (`xdgBase` in `packages/util/src/path.ts`, and the client's copy of the check in
  `packages/client/src/service-file.ts`, which may not import it). So Orbit's global data, cache, config and state
  folders, the `service.json` a client looks for, the terminal daemon's folder, the editor keybindings file the terminal
  UI writes on Linux and the Drive registry name the same place whichever folder a process started in, and the service
  in the home folder and `orb` started in a project agree. Proof: `packages/util/test/global-roots.test.ts` "an XDG base
  folder that is not fully absolute is ignored", `packages/util/test/fs-util.test.ts` "FSUtil.fullyAbsolute" (which also
  holds `xdgBase` to it), `packages/client/test/service-file.test.ts` "the client looks for service.json in the state
  folder the service writes it to" and "the Effect and Promise clients discover the service in the home folder when
  XDG_STATE_HOME is relative", `packages/core/test/persistent-pty-daemon.test.ts` "the terminal daemon's folder ignores
  an XDG_RUNTIME_DIR that is not fully absolute", `packages/tui/test/util/terminal-setup.test.ts` "each editor keeps its
  keybindings where the platform puts them" and `packages/simulation/test/manifest.test.ts` "the Drive registry ignores
  an XDG_STATE_HOME that is not fully absolute".
- Two server doors name a folder without naming a Location, and meet the same rule. `trust.revoke` matches a stored
  grant by name, so it refuses a `directory` that `FSUtil.fullyAbsolute` does not call absolute with a 400 before any
  grant is matched (`packages/server/src/handlers/location.ts`). `persistentPty.create` for a session the server does
  not know takes only a `cwd` that `FSUtil.fullyAbsolute` calls absolute, so on Windows not `\x`, `C:x` or a device
  form, which it would read from the server's own drive, and every terminal's resolved `cwd` passes the check of
  `Location.directory` before the trust check (`packages/server/src/handlers/persistent-pty.ts`). Proof:
  `packages/server/test/location-directory.test.ts` "revokes a stored grant only by a folder named absolutely, never by
  one read from the server's own folder" and "starts a terminal for a session the server does not know only in a folder
  named absolutely", with the server in `cwd-trap`.
- A folder or file that a door names besides its Location is read once from a folder the door names, never from the
  server's own: `FileAccess.resolveNamed` (`packages/core/src/file-access.ts`), which the terminal's `cwd` (for a
  session the server knows), `pty.create` and `shell` `cwd`, the `fs` route's `path`, an MCP server's `cwd` (the route
  and the core MCP config), `session.move`'s directory and `Worktree`'s `directory` and `from` call. On Windows a name
  relative to a drive (`D:x`, `D:`, also behind `\\?\` or `\\.\`), which Windows reads from the reading process's own
  folder on that drive, is read from that folder only when it is on the same drive; on any other drive it is no name,
  which each door refuses as it refuses a name with a NUL. Proof: `packages/core/test/file-access.test.ts`
  "FileAccess.resolveNamed" and `packages/server/test/location-directory.test.ts` "reads a session terminal's
  drive-relative cwd only from the session's folder, never the server's own on that drive" (Windows: the session is on a
  `subst` drive made from `cwd-trap`, the server in `cwd-trap` on its own drive).
- The advice of a refusal names the folder it refuses unless that folder is the one a bare `orb trust` trusts: the
  folder the command started in (`directory()` in `packages/cli/src/util/trust.ts`), with its `.` and `..` segments
  resolved. A start folder reached through a link or spelled in another letter case is not resolved further, so its
  refusal may name the folder instead, which is still advice that trusts the refused folder. A refused folder that is
  another one, such as the folder of a session that lives elsewhere or the folder `orb session import --directory`
  names, gets `orb trust` with that folder, quoted by `shellArgument`; a name no quoting makes safe gets no command to
  paste (class 9). Proof: `packages/cli/test/trust-sessions.test.ts` 'every door names the refused folder in its advice
  only when it is not the start folder' (`run --session`, `loop -s` and `session import --directory`, each from another
  folder and from the start folder spelled with a trailing `/./`), 'the refusal for a session elsewhere names that
  folder in its advice', 'a folder no quoting makes safe gets no command' and the control 'the refusal in the start
  folder keeps orb trust'.
- Every other refusal that can name a folder a person's shell need not be in says how to trust that folder with the same
  words (`trustCommand` and `untrustedMessage` in `packages/util/src/trust-advice.ts`): the server's
  `UntrustedFolderError` for work refused in a folder, such as a session created in or moved to another one, ACP's for
  the folder an editor opens, the session move tool's for its destination, VS Code's notes for its chat's folder (the
  editor's, built on the client), and the refusal of a call that a PreToolUse hook would judge while the session's
  project folder is not trusted. Proof: `packages/util/test/trust-advice.test.ts` (a plain name, a name with a space
  and a name with a terminal escape), `packages/server/test/trust-error.test.ts`,
  `packages/cli/test/acp/trust-first.test.ts` 'the refusal of an editor's folder with a plain name / with a name with a
  terminal escape names it in its advice only when it is safe to paste', `packages/core/test/plugin/move-spellings.test.ts`
  (the destination's name, quoted off Windows and not quotable on Windows), `packages/vscode/test/trust-first.test.ts`
  'the notes for a folder that is not trusted name it in their advice' (a plain name, and a name no quoting makes safe on
  each platform) and `packages/core/test/plugin/lifecycle-hooks-untrusted.test.ts` 'the refusal of an untrusted guard
  names the project folder' (a plain name and a name with a terminal escape). The class is closed by construction:
  `packages/util/test/trust-advice.test.ts` 'no source gives a bare orb trust for a folder a person's shell need not be
  in' lists every bare `orb trust` left in the sources with its reason (the start folder of a CLI command, the Mini's own
  folder, "run `orb trust` in it" after a named folder, and the words to type), so a new one fails it.
- Every heading of a CLI refusal names its folder through `plain` (class 9), however the server answered: a folder that
  is not trusted (`refusal`, and `holderRefusal` for the folder of a flow's file), a server older than workspace trust
  (`unanswered`), and a trust question that fails, as it does for a folder that is gone (`unchecked`). The headings get
  the folder from `lead` in `packages/cli/src/util/trust.ts` only as `plain` writes it. The name can come from the
  start folder, a session's stored folder or `orb session import --directory`, and under `--format json`, `stream-json`
  and `result` the text is a value that a program reads back with every character it held, so escaping it on stderr
  alone is not enough. Proof: `packages/cli/test/trust-sessions.test.ts` 'orb run names a folder through plain in every
  refusal and every format, from the start folder and a session's' and 'eval --resume, loop -s, session import
  --directory and a flow's file in another folder name it through plain too' (a real server behind a door that answers
  as an older server or with a refusal; POSIX names hold an escape that sets the window title, a line break, U+202E and
  U+009B, and Windows names hold the last two).
- Orbit's temporary folder is named for one user: the system's temporary folder is shared off Windows, so Orbit's folder
  there is `orbit-<uid>`, made with mode 0700 when Orbit creates it, and only the shared base is resolved through links,
  so the path Orbit reports is the per-user name (`packages/util/src/global.ts`; proof:
  `packages/util/test/global.test.ts` 'the temp root is private to the user' and 'a link at the per-user root is not
  adopted as the root', which checks the reported path). Whatever another user puts at that name first costs only that
  folder: Orbit starts with a file, a link to a folder, a file or nowhere, or a link to itself there, or with a temporary
  folder that cannot be made, and logs one warning that names it (proof: `packages/util/test/global.test.ts` 'starts
  with ... at the temporary folder's name', with nothing there as the control, and 'starts when the temporary folder
  cannot be made, keeping its spelling'). A folder of the user's own there that other users may list or enter is closed
  to them (mode 0700) when Orbit starts, with one warning that names it (proof: `packages/util/test/global.test.ts` 'a
  folder of the user's own at mode ... is closed to other users', with 0700 left as it is as the control). Each of these
  uses asks whether the temporary folder and its `sessions` folder are the user's own, by one check
  (`Agent.foreignFolder`, which `SessionScratchpad.foreignFolder` is), and refuses anything else: the agents' allows for
  the temporary folder and the scratchpads, written once when the agents are built (proof:
  `packages/core/test/permission-scratchpad.test.ts` 'writes no allows with ... at the temporary folder / at the folder
  of sessions', a link to a folder elsewhere and a file, with nothing there as the control, and off Windows 'writes no
  allows for a temporary folder that is another user's' and 'writes no allows for a temporary folder that cannot be
  looked at'); the scratchpad's instruction, which names no folder then (proof:
  `packages/core/test/session-scratchpad.test.ts` 'names no folder with ... at the temporary folder / at the folder of
  sessions', a link to a folder elsewhere, a link that leads nowhere and a file, with nothing there as the control, and
  off Windows 'names no folder when the temporary folder is another user's' and 'names no folder when the temporary
  folder cannot be looked at'); making a session's scratchpad and removing it (proof:
  `packages/core/test/session-scratchpad.test.ts` 'makes no folder below ... at the temporary folder / at the folder of
  sessions', 'a scratchpad remove does not follow a link at the sessions folder or at a session folder' and, off
  Windows, 'a folder on the way that is another user's is refused'); the retention sweep; and `fs.write` (below), which
  asks `Global.ownFolder` of the temporary folder alone. The allows are decided once, when the agents are built, so a
  folder that another user puts at the name while Orbit runs, after the system's cleaning removed Orbit's, is refused by
  the other uses but not by the allows.
- No layer below `Global` resolves that folder through a link again (class 4). `Agent` writes Orbit's own allows for the
  temporary folder and the scratchpads for the folder as named, and `Permission` does not respell a place a link at it
  leads to as a place in it, for the person's rules either, so a link planted at `<tmp>/orbit-<uid>` makes no file where
  it leads a place of Orbit's. Proof: `packages/core/test/permission-scratchpad.test.ts` 'a link at the temporary folder
  makes no file where it leads a place of Orbit's' and 'a link at the temporary folder does not carry the person's allow
  for it to where it leads', with 'a plain temporary folder, the control, allows its own scratchpad and nothing outside
  it' (a symlink off Windows, a junction on Windows). `fs.write` stages a file in the temporary folder without a grant
  only while `Global.ownFolder` finds it a folder that is not a link and, off Windows, the user's own; proof:
  `packages/server/test/fs.test.ts` 'a write into a temporary folder that is a link is decided by the folder it lands
  in', with 'a write into a temporary folder that is a plain folder needs no grant'. The ownership half cannot be tested
  without a second user.
- When the components disagree, take the stricter answer and log it.

**How to test:**

- Record the folder on every trust request and grant, and assert that asked, shown, granted and acted on are one folder.
  The terminal UI harness records `location[directory]` of every request
  (`packages/tui/test/cli/tui/dialog-trust.test.tsx`).
- Run both directions (a session in a hooked repository continued from a clean folder, and the reverse) and nested
  layouts: parent and child, outer, middle and inner, a linked worktree, a junction, a broken `.git`, a crafted `.git`
  with `commondir`, differently cased Windows spellings, and a workflow file in another folder than the cwd.
- Use real servers and the real app fixture. The control is that the folder that is trusted does run.
- Test the advice: run the command that a refusal gives and check that what it listed is lifted.

**Review questions:**

- Which folder is asked about, which is shown to the person, which is granted and which does the work? Name the single
  variable.
- What happens when the terminal UI or the CLI and the server resolve the project root differently?
- Can a folder make a file, a link or a `.git` entry that changes which identity it has?
- Does the advice in a refusal actually lift what it lists?
- Is there a stricter-wins rule for a disagreement, and is it logged?

### 4. Containment is judged by name instead of real path

**Rule:** Decide whether a path is inside a trusted folder from its real path, at the moment of reading: follow links,
dangling links and not-yet-existing targets, and allow for UNC paths and Windows case and spelling. Ask `ProjectTrust`,
which follows links down from the nearest ancestor that exists, and use `FSUtil.contains` or `path.relative` only on
two paths that are already real, never string comparison and never `FSUtil.resolve` or `fs.resolve`. Every reader of a
file that the repository supplies asks `ProjectTrust` and is in the reader list.

**Why:** A repository ships its links and a clone recreates them. A link named `AGENTS.md` or `.orbit/agents` can point
at an SSH key whose text then goes to the model provider with the first request, and a write can land outside the
project.

**In M1:** instruction files (round-3 audit), then output styles, agent files, commands, skills and the file tools (#22
review) followed a link out of an untrusted project, so a link to a credentials file would have reached the model
provider with the first request. The round-1 audit had passed instruction files as "read verbatim, no code execution"
and checked the wrong property. Three fix commits for a rule that had already been written once, privately, for
`{file:}` in `config/variable.ts`. Earlier, `{file://host/share/x}` made Windows connect to a network share just by
opening a folder (#14), and a differently cased path loaded `~/orbit.json` twice (#8).

**Ask early:** when you write the rule for the first reader, start the inventory of every reader of repository files.
The reader list in the `ConfigTrust` header arrived only after the third round.

**How to comply:**

- Ask `ProjectTrust.reachable(file)` before the text of a file goes into the prompt,
  `ProjectTrust.supplies(source, file)` for the files of a config directory or another product's root (it logs
  `config file skipped` once), and `ProjectTrust.escapes(file)` for a path that a tool is given:

  ```ts
  Effect.gen(function* () {
    const prompt = yield* trust.reachable(file) // may the text of this file go into the prompt?
    const readable = yield* trust.supplies(source, file) // may this file of a config directory be read?
    const leads = yield* trust.escapes(absolute) // where does a link out of the project lead, if one does?
  })
  ```

  All three follow links, count a file that is not there yet by where a link in its path would put it, and answer for a
  link that points nowhere by where it points. `FileAccess.resolve` asks `escapes` and treats such a path as external.

- A place that a link leads out to is the person's to allow, never Orbit's. Orbit gives every agent allows for folders
  of its own (`Agent.folders`: the global config folder, the temporary folder, shell output, and the asking session's
  own folder of saved tool results), and a link that a
  repository ships into one of them took that allow: a read, a write, a search or a command through it asked no folder
  question, and the shell, Grep and Glob approvals named the link. `FileAccess` marks the external folder of such a target `escaped`, `authorizeExternal`
  passes those resources to `Permission.assert` as `escaped`, and Permission decides them without Orbit's allows
  (compared by value, so an agent's copy of them is still Orbit's). The target's `place` is the real place, which the
  shell (`metadata.workdir`), Grep and Glob (`metadata.path`) and Patch (`metadata.filepath`) put on the request. A path
  that a shell command names in its text is checked the same way when it is a plain word or a redirect target
  (`ShellParse.operands`, `FileAccess.escaped`); a path the command builds as it runs is not (Known gaps).
- Windows has several spellings of one file, and a check made with one spelling misses the others. `FileAccess.resolve`
  refuses a `:` after the drive or share (`name::$DATA`, `name:stream`, and `HKLM:` or `FileSystem::C:\x`, which a shell
  reads as a drive) with the error type `file.spelling`, and names each part with `~` by the long name its 8.3 short name
  stands for, matched by file ID, refusing one it cannot tell. `FSUtil.resolveFrom`, which the tools and the displays
  share, drops a `\\?\` or `\\.\` prefix and trims trailing periods and spaces as Windows does: one period off an inner
  part, every period and space off the last. Bun's own file calls keep `cfg.`, while a shell, ripgrep and `Bun.write`
  drop it, so a link checked with Bun's `stat` alone was not seen while a program started in `cfg.` ran through it.

- Config references go through `ConfigVariable.substitute` with `within`, which expands no `{env:}`, refuses
  `{file://host/share}` before the disk is touched, and checks the real path of a file.
- A working directory (`additional_directories`) is compared by real path: `WorkingDirectories` follows each entry with
  `ProjectTrust.leads` after refusing a share or device spelling, and the allow `Permission` places for it decides a place
  only when every lead of the place is in the real folder (`Agent.heldFolders` in `decide.contained`). So a link inside
  a working directory that points out of it, a dangling one and a file not yet made under an outward link are asked
  about where they lead, and the other case or the 8.3 name of the folder is the folder
  (`test/permission-working-directories.test.ts`, `test/working-directories.test.ts`).
- A session's move destination is a folder too: `SessionMove` asks `LinkShare.blocked` about it, reading only the links
  on the way, before its stat or the project walk, and refuses a share or device spelling, or a folder that a link on
  the way leads to a share, as `Session.DestinationUnavailableError`, so every door that calls it meets the refusal (the
  route and the SDK answer `InvalidRequestError` "Directory is unavailable", and the model's `session_move` fails
  without a question). Proof, on Windows:
  `packages/core/test/tool-session-move.test.ts` 'session_move refuses a share, a device and a link to a share before
  anything reads it or asks', `packages/server/test/session-working-directories.test.ts` 'the move route refuses a
  share, a device and a link to a share before anything reads it' (both record every file system call and assert that
  none names the share, and that the link is only read with `readLink`), and the share and device rows of
  `packages/sdk/test/embedded.test.ts` 'sessions.move fails with the HTTP endpoint's errors'.
- The language-server and formatter check (`ProjectTrust.trustedAt`) refuses a device spelling and a share spelling
  outside the project's own folders before it reads anything, and then a file that a link on its way leads to one,
  found by reading links only (`lead`), before `Project.root` or the trust store is asked about it. Proof:
  `packages/core/test/lsp-trust.test.ts` "a link to a share or device is refused before any file system call" (the
  recording file system sees no call that names the share or the device; a link inside the project is the control).
  A share inside the project's own folders, as named or as real, is where the person opened the project, and is
  allowed as `FileAccess.locate` allows it; a device never is. Proof, on Windows: `packages/core/test/lsp-trust.test.ts`
  "a project opened at a share (Windows)" (the same share spelling of a trusted folder outside the project stays
  refused) and `packages/core/test/tool-lsp.test.ts` "LSP tool: a project opened at a share (Windows)". What a language
  server publishes is filed under the file's real long path, taken with `fs.real` after `trustedAt` allowed the file,
  so a junction, subst or 8.3 spelling of a touched file finds it (`packages/core/test/lsp-reminder.test.ts` "a touched
  file spelled another way"). A file that is not there keeps its own spelling; a file whose real path the system
  refuses is skipped alone with one log line, and its siblings still drain (class 7;
  `packages/core/test/lsp-drain.test.ts` "still hands over a sibling's problems when ...").
- A prompt's editor path and its mentioned `file:` parts (from VS Code, the IDE bridge, ACP and any HTTP or SDK
  caller) are located with the read tool's own `FileAccess.locate` in `SessionPrompt.readCheck`, so a share or device
  spelling is refused before anything of it is looked at on disk, then the read rules decide the located place. The
  field or the part is left out with its existing log line and the prompt is admitted (class 12: every door reaches
  `SessionPrompt.prepare`). Before, the check resolved the path first, which statted `<project>\CON` on Windows and
  `/dev/zero` elsewhere. Proof: `packages/core/test/session-prompt-editor.test.ts`, "device and share paths at
  admission": `<project>\CON`, a pipe and a share on Windows and `/dev/zero` elsewhere, for the editor field and for a
  mention, with a project file kept as the control, through a file system layer that records and refuses any call
  naming the spelling and must record none.
- Every allow Orbit writes for a folder is a wildcard, `<folder>/*`, and `Wildcard` reads a `\` as a separator, so
  outside Windows it would match `<folder>\x`, a folder beside the folder. Each such allow is held to its folder where it
  is made: the folders are in the rule's `origin` with its mark (`Agent.held` for the Plan agent's folder, and every
  allow of Orbit's own for a folder is written with them), `Agent.heldFolders` reads them, and `decide.contained` lets
  one decide a place only when the place, or every place it leads to, is in one of them. The
  class is Orbit's temporary, config and shell-output folders, the saved tool results, the scratchpad, the memory
  folders, the working directories and the Plan agent's folder: a folder beside any of them, named as it is and a `\`,
  is asked about (each writer in "every allow Orbit writes for a folder" in `test/agent.test.ts`, the held allows of
  `test/plugin/plan.test.ts`, `test/permission-own-folder-sibling.test.ts`, and the backslash rows of
  `test/permission-scratchpad.test.ts`, `test/permission-tool-output.test.ts`, `test/permission-memory.test.ts` and
  `test/permission-working-directories.test.ts`). A copy of one of Orbit's allows keeps its folders with its origin.
  The person's own rules and approvals are not held, nor is a rule of the same value that nobody marked ("a copy of one
  keeps its folders, and a rule of the same value is the person's and is held to nothing" in `test/agent.test.ts`):
  `Wildcard` reads them with portable separators by design.
- Never decide containment with `FSUtil.resolve` or `fs.resolve`. Both return the lexical path for a part that is not
  there, so a new file under a link is judged to be inside while a write lands outside. With `repo\link` a junction to a
  folder outside, `FSUtil.resolve("repo\link\new.txt")` returns that same path and `FSUtil.contains` of `repo` and that
  path is true. Once the file exists, `resolve` follows the link and `contains` is false, which is too late. This was
  the file-tool hole of #22 round 3. Ask `ProjectTrust` (`escapes`, `reachable` or `supplies`) instead: it follows links
  down from the nearest ancestor that exists (`lead` in `packages/core/src/project-trust.ts`, private to its layer, so
  a caller asks through those three), and a link that points nowhere leads where it points.
- Compare with `FSUtil.contains(parent, child)`, which uses `path.relative` and so ignores case on win32, only on two
  paths that are already real: a path that `fs.resolve` returned for something that exists, or a folder that you
  resolved first. Never `===`, `startsWith` or `!==` on two paths.
- Removing a folder that Orbit made inside the repository is the reverse case: resolve the repository, name the folder
  under its real path, and refuse when any part below the repository is a link (`lstat`), rather than resolving the
  folder itself. A clone can ship `.orbit/worktrees/<run>` as a link, and the real path of the run's folder is then
  wherever the link leads, so the worktrees found "inside" it, and the folder that `rm` takes, are the person's.
  `Git.clean` does this for `.orbit`, `.orbit/worktrees` and the run's folder and removes nothing, branches included,
  when one is a link (`packages/flow/test/git.test.ts`, "a run whose folder is reached through a link is left alone
  with everything it leads to", and the `orb flow clean` row in `packages/cli/test/flow.test.ts`).
- Writing files back from a checkpoint is the same case at a later moment: a folder on the way, or the file's own name,
  can have become a link after the checkpoint. `Snapshot.restore`, which `/undo`, `/redo` and the code-only rewind
  share, asks `ProjectTrust.leads` for each path's folder when it writes, under the real work tree, and skips the path
  with one log line unless that folder leads where its name says (`FSUtil.contains` of the name and the real place, so
  a folder whose name changed case on Windows still counts). It also skips a path whose own name is now a link or a
  folder: git writes a file there by removing what stands in its way, and git for Windows takes a junction for a folder
  and removes the files it leads to. It skips a path, too, when a folder on its way is now a file: git makes the folder
  by removing that file, which is the person's own. So nothing is written through a link, no folder is removed with
  what it holds, and no file is removed to make room for a folder. A file that git fails to put back costs only itself:
  the others still go back and the restore then fails (class 7). The rewind's dry run lists only the paths the same
  decision lets through (`Snapshot.restorable`). A capture leaves out every path behind a link, and on Windows a path
  that is a link, because git for Windows lists and adds the files a junction leads to; the ignore check
  (`Git.index.ignored`, which `Lsp.ignored` uses) answers such a path by asking about the first linked folder on its
  way, so an ignored result below a link stays hidden (`packages/core/test/lsp-ignored.test.ts`, "hides an ignored file
  below a linked folder, and shows one below a link that is not ignored"). Rows:
  `packages/core/test/snapshot-restore-links.test.ts`: a junction, a folder replaced by a link, a link to the project
  itself, a dangling link, a link to a share, a grown folder, a file whose name became a link, a folder where the
  checkpoint had a file, a file where the checkpoint had a folder ("does not remove a file that now stands where the
  checkpoint had a folder"), a file git fails on, `.` and `../`, each beside a control that goes back, and "does not
  capture the files a link leads to"; `packages/server/test/session-revert-files.test.ts`, "does not restore over a
  file whose name became a link to an outside folder, and restores the control".
- A name that becomes a file name is one plain name (the output style rule in
  `packages/core/src/plugin/output-style.ts`). Where the model names the file itself, as it does in the memory folder,
  the real place of the file decides, not its name (`inMemory` in `Permission`).
- A recursive remove under the shared temporary folder follows no link: the scratchpad removal and the retention sweep
  `lstat` the temporary folder and its `sessions` folder, each a folder of the user's own and not a link
  (`SessionScratchpad.foreignFolder`), and the scratchpad removal `lstat`s the session's folder too, before `fs.rm`.
  Proof: `packages/core/test/session-scratchpad.test.ts` 'a scratchpad remove does not follow a link at the sessions
  folder or at a session folder' (a symlink off Windows, a junction on Windows) and
  `packages/core/test/session-retention.test.ts` 'removes nothing under a temporary folder that is a link'.
- Check at the moment of reading, not once when the file is discovered.

**How to test:**

- Build the link as a directory junction on Windows, which needs no privilege, and as a real symlink where `canLinkFile`
  allows it (`packages/core/test/fixture/symlink.ts`). For every reader in the list cover a link to a file, a link to a
  folder, a dangling link, a loop, a not-yet-existing target through a link, a `..` name and a UNC path. For UNC, assert
  that no disk access happens: record the paths the file system is called with (`packages/core/test/fixture/recorded-fs.ts`)
  and assert that none names the share, rather than a time limit, which a fast failing host meets either way. A link's own path is a drive path, so a listing
  of the share it leads to shows under the link's path: the recorder also keeps each call as `method path` (`calls`), and
  the share-link rows and the deny row of `file-access-spelling.test.ts` assert that every recorded call naming the link
  or a path below it is a `readLink`, because any other call follows the link and opens the share. Two mutations fail
  them: a `fs.stat(absolute)` before `trust.escapes(absolute)`, and `refuseShare` replaced by `Effect.void`.
- Untrusted: the file is not read and `config file skipped` is logged once. After a grant the file appears without a
  restart. The trusted control follows links as before.
- For a tool, point the link at a folder that Orbit allows by itself, such as the global config folder, so that only the
  `escaped` mark stands between it and a silent read: `permission.test.ts` ("Permission for a place a link leads out
  to"), `tool-shell.test.ts`, `tool-search.test.ts`, `tool-patch.test.ts`, and the rows over a real `orb acp` in
  `packages/cli/test/acp/permission-files.subprocess.test.ts` (a junction and a relative symlink, answered once and
  rejected, with a trusted control).
- On Windows, one table per level for the spellings, under a deny and an ask rule, with the plain name as the control:
  `file-access-path.test.ts` (resolve), `tool-windows-spelling.test.ts` (each file tool, Grep, Glob and the shell over
  the production plugins), `file-access.test.ts` (a link seen through a trailing period or space, its 8.3 name, `\\?\`
  and case),
  `packages/util/test/fs-util.test.ts` and the `orb acp` rows. A row that Bun would pass anyway, because Bun opens
  `new.sh.` by its literal name, also checks that the rule decided.
- Mutation: make `reachable`, `supplies` and `escapes` answer true and watch the tests fail. The real-symlink tests skip
  on accounts without the privilege, so run them on Linux before closing a milestone.

**Review questions:**

- Which new reader of repository-supplied bytes does this add, and is it in the reader list?
- Is containment checked on the real path, for a target that does not exist yet and for a dangling link?
- Is any path compared as a string (`===`, `startsWith`, `!==`)? On Windows too?
- Does a link into a folder that Orbit allows by itself (`Agent.folders`) still ask, and does the approval name the real
  place?
- On Windows, which spellings reach the check: a stream, an 8.3 name, trailing periods and spaces, a `\\?\` prefix?
- Is containment decided by `FSUtil.resolve` or `fs.resolve` followed by `FSUtil.contains`? Both keep the lexical path
  for a part that is not there, so a new file under a link passes.
- Does the text go to the model provider, a tool write or the terminal, and what is the worst file a link could point
  at?
- Is the check made at read time and not once at discovery?

### 5. Names and IDs from untrusted stores become paths, refs or titles

**Rule:** A name, ID or ref read from a file that the clone ships (run store, config, workflow) is hostile data.
Validate its exact shape where it enters, with an SQL `GLOB` or as one plain segment, and never join it into a path, a
git ref, a glob or a session title before that.

**Why:** `.orbit/runs.db` is a file in the repository. `orb flow clean` removed `.orbit/worktrees/<id>` for every
finished run in it, so an ID of `../../../victim` deleted a folder beside the repository, `..` its `.orbit` and `../..`
the repository itself, with no trust check and no server contact. The VS Code **Clean runs** button runs it.

**In M1:** found by the round-4 audit, after the review of the previous fixes had flagged it only as a pre-existing
"follow-up". `output_style` was not checked as a name either, so `../..` climbed out of `output-styles` (#22 round 3).

**Ask early:** when a command first reads a store that a clone ships, every column is hostile. Put the shape filter in
the store.

**How to comply:**

- `Store.run` and `Store.runs` return only rows whose ID matches `RUN_ID_GLOB` (`run_<14 digits>_<6 hex>`), in SQL, so
  `LIMIT` counts runs (`packages/flow/src/store.ts`).
- `Git.clean` and `Git.worktree` refuse anything that is not one plain name (`PLAIN_NAME`, `runFolder`) before
  `git worktree remove` or `add`, `rm` or `branch -D`, and `Git.worktree` refuses a node named `.`, `..` or empty
  (`packages/flow/src/git.ts`). A `*` in an ID would otherwise become a ref pattern that matches other runs' branches.
  `Git.clean` then keeps the entries of `git worktree list` whose real path is inside the run's folder, compared with
  `path.relative`, and leaves the run alone when that folder is reached through a link (class 4).
- A checkpoint ID in a session's steps reaches git as an argument, and an imported session's steps say whatever its file
  says: `--output=<file>` made `git diff` write that file. `Snapshot.files`, `Snapshot.diff` and `Snapshot.restore`
  refuse an ID that is not a tree ID (`Snapshot.isTree`: 40 or 64 lowercase hex digits) before git starts, and an import
  drops such an ID, and a changed path that is not a plain name inside the work tree, with one log line, keeping the
  rest of the step (`packages/core/test/snapshot-restore-links.test.ts`, "… refuses an option-shaped ID and writes no
  file"; `packages/server/test/session-revert-files.test.ts`, "keeps a forged checkpoint ID of an imported session away
  from git"). A rewind writes and deletes only paths that git reports as changed since the checkpoint, filtered by the
  names the session's file tools recorded, so no stored name becomes a path by itself. A name counts only when its step
  ran in the folder being restored, as the session's recorded moves place it, so a name recorded in another folder
  never selects a file here (class 3, one resolved folder; `packages/core/test/session-revert.test.ts`,
  "Session.revert names from another folder"). The same rule picks the trees: an undo plans its restore only from the
  steps that ran in that folder, and a rewind finds no checkpoint in a step followed by a move, so no tree of another
  folder's snapshot repository reaches git here. To keep the rule answerable, committing an undo keeps the records of
  the moves it would otherwise remove, and a move commits a staged undo, whose tree and paths belong to the folder the
  session leaves ("Session.revert across a folder switch": `/undo`, the rewind and its dry run to a prompt before
  EnterWorktree, after ExitWorktree, after a session move, after a committed undo, and the move-and-back control).
- For every identifier in a change, say where it comes from: the runner, the person, or a file that a clone can ship.
  Validate the last at the boundary and pass typed values inward.
- A command that reads such a store and then acts destructively (`rm`, `git branch -D`, `worktree remove`) needs a trust
  step, or a shape check that makes the action safe whatever the store says.
- A folder or a session ID that a store records is a place to act in, not only a name: a resumed run reviews, checks
  and prompts there. So `orb flow resume`, `orb eval --resume` and `orb flow replay` refuse an untrusted folder before
  they open the store, and the runner with `trusted: false` takes neither from it (M4 round 6; the narrower check that
  would let a resume run untrusted is a Known gap).

**How to test:**

- Plant a store row (or a config value) for each hostile shape: `../../../victim`, `..`, `../..`, an absolute path, glob
  and ref characters, NUL, empty, and a name that is another run's prefix. Run the real command in a clone that has a
  sibling folder. Assert that the sibling folder, the repository, `.orbit` and `runs.db` are intact and that the command
  says "no such run" (`packages/cli/test/flow.test.ts`, `packages/flow/test/store.test.ts`,
  `packages/flow/test/git.test.ts`).
- Run it again after trusting the folder: the containment must hold when the folder is trusted too.
- Mutation: remove the shape check and watch the clone test delete the repository.

**Review questions:**

- Where does each identifier in this change come from: the runner, the person, or a file that a clone can ship?
- Is it validated where it enters (SQL, schema) rather than where it is used?
- Does any command that reads the store act destructively (`rm`, `git branch -D`, `worktree remove`) without a trust
  step?
- Does the identifier also reach a title, a commit subject or a log line?

### 6. Network egress: URL forms, redirects, address spellings, rebinding and lookup failures

**Rule:** Only `http:` and `https:` URLs reach `fetch`. Every request that a repository or a script can influence asks
permission per hop, as `webfetch` does, then passes `AddressGuard.check`, then connects to the address that was checked,
with the name kept only in `Host` and SNI. A name that resolves to nothing, fails to resolve or answers with names is
refused. One exception, the owner's of 2026-10-19: `webfetch` through a configured proxy sends the name to the proxy
(see the first Known gap on `webfetch` and a proxy).

**Why:** Code Mode `fetch` lets a script choose the method and the headers of its request. One approval of an origin
then reached other hosts by redirect, loopback, the LAN or a cloud metadata endpoint (credentials), in spellings that a
URL parser accepts and a string check does not.

**In M1:** Code Mode `fetch` shipped with no permission check, and Bun's `fetch` also reads `file:`, `data:` and `s3:`
URLs, so a script could read local files. #9 added `PermissionWeb.request`, which refuses every scheme but `http:` and
`https:` before anything is asked or sent. A `fetch` to `127.0.0.1` approved once still followed a 302 to `localhost`
with no second ask (verification round 1), because #9 had merged with "redirects are not re-authorized" as a known
limit. Then one spelling or endpoint per round: `*` and trailing dots in host rules (#3), IPv6 forms of IPv4 such as
mapped, NAT64, 6to4, Teredo and ISATAP (raised in the review of #21), six IPv6 metadata endpoints that were only
"private" (#22), DNS rebinding, and a lookup error that counted as "no addresses" (verification round 4). Six commits
for one class.

**Ask early:** at the spec for `fetch`, the gate, the per-hop redirect asks and an address guard belong together, and
one table covers every spelling.

**How to comply:**

- Build the permission request with `PermissionWeb.request` (`packages/core/src/permission/web.ts`). It throws for a URL
  that is not `http:` or `https:`, rejects wildcard hosts, strips trailing dots, validates the method, and returns the
  resources, the aliases and what "always" saves. Code Mode `fetch` calls it before any ask or I/O, so a `file:`,
  `data:` or `s3:` URL never reaches Bun's `fetch`, which would read it.
- `CodeModeWeb.request` (`packages/core/src/codemode/web.ts`) reads the call with the function that authorizes it, so
  what is authorized is what is sent. `fetch` does not let the runtime follow a redirect: it sends with
  `redirect: "manual"`, follows at most 10 hops, and asks about each one like a call of the script's own.
- Then check the host, and connect to the address that was checked. Resolving a name is itself a request, so ask
  permission for the host first:

  ```ts
  const checked = await AddressGuard.check(host, { allow: allowLocal ? ["loopback", "private"] : [] })
  if (!checked.allowed) throw new Error(`${host} is ${checked.refusal.kind}`)
  // Connect to checked.connect; keep the name only in Host and the TLS serverName.
  ```

  `AddressGuard.classify(address)` classifies one address, and holds an IPv6 address that stands for an IPv4 one to the
  IPv4 rules as well.

- The only way to local servers is `experimental.allow_local_fetch`, set in the user's own config (the config of an
  untrusted folder ignores it). `orbit.config.web` hands it to `Tool.Editor.web({ allowLocal, lookup })`. It opens
  loopback and private networks and no others: link-local and metadata addresses stay blocked whatever it says.
- Keep the private and metadata lists as tables matched exactly, never as a substring or a prefix test. Do not add a
  network call to anything but a configured model provider, MCP server or integration (AGENTS.md).

**How to test:**

- Table-driven in `packages/util/src/address-guard.test.ts`: every spelling (decimal, hex, octal, shortened, fullwidth
  digits, ideographic full stops, IPv6 compressed and long, zone ids, brackets, an embedded dotted quad, and the mapped,
  compatible, translated, NAT64, 6to4, Teredo and ISATAP forms) against every kind, with `allow` set to loopback and
  private to prove that metadata and link-local stay closed and the neighbours stay private.
- End to end with an injected `lookup` (`packages/core/test/codemode.test.ts`): a first answer that is public and a
  later one that is metadata (the later answer must never be used), a failing lookup, an empty answer, names as answers;
  each redirect hop asks and connects by its own answer; method and credential rewriting; the 10-hop cap; TLS with a
  name-only certificate.
- The scheme: `file:`, `data:`, `s3:`, `javascript:`, `ftp:`, `blob:` and `ws:` URLs fail with "URL must use http:// or
  https://" before any ask or I/O (`packages/core/test/permission/web.test.ts`, "rejects a scheme other than http and
  https", and `packages/core/test/codemode.test.ts`, "fails a URL that is not http(s) before any permission ask or
  I/O").
- Mutations: native redirects (11 tests fail), the guard before the ask, the guard removed.
- A share named through a chain of links (class 6 and 7). Windows follows up to 63 links in one path, and a repository
  can ship a chain of any length that ends at a share. `LinkShare` follows up to `LinkShare.LIMIT` (80) links, one
  `readLink` at a time, and a walk that reaches the limit answers `LinkShare.unresolved(file)`, a path that starts with
  two separators on Windows (`\\?\too-many-links\…`, a rooted `/\?\…` form elsewhere), never "no share": every caller
  then refuses or skips the path, as it does for a share, instead of
  opening it. `ProjectTrust.follow`, which decides where a write through a dangling chain lands, ends the same way.
  Proof: `packages/core/test/link-chain.test.ts` (40, 41, 63 and 85 links, for `LinkShare.of` and `ofSync`,
  `FileAccess.resolve`, `ShellGuard.facts` for an operand and for the workdir, and `ShellTool.concurrent` with a Git Bash
  context). Mutation: restoring the old
  limit of 40 with `return undefined` fails every 41, 63 and 85 row.
- The loaders that the guard table pins ask `LinkShare` before they touch a path a repository supplies (class 6, rounds
  5 and 6). It lives in `packages/util/src/link-share.ts`, so that the compatibility package and the terminal UI ask it
  too. `LinkShare.blocked` and `LinkShare.resolve` stand in front of a stat, a realpath or a read; `LinkShare.scan`
  lists a folder with `readdir`, enters only a folder that a pattern can still match below (and never `node_modules`),
  and asks about each link entry before it enters it, at any depth, where the `glob` package follows every link (a
  link one level below a checked folder still connected). `FSUtil.up` skips a marker that is a link to a share. One
  question reads each part of a path once, however many links lead back through it. The rows, one test file per process:
  - `packages/core/test/share-roots.test.ts` (the server): `CommandFile.load`, `AgentFile.load`,
    `PluginSourceDirectory.discover`, `LinkShare.scan` for the skill folders, `CompatRoots.discover`, the settings
    file, the MCP file, a `{file:}` reference and an instruction marker found by `FSUtil.up`, each with its folder and
    the folder's children linked to a share. The recorded file system sees only `readLink` on the link and no `scan`;
    a control has links that stay on the disk, and a loop of links that ends. It has no row for config discovery's own
    `.orbit` and orbit files, for `Config`'s file loading or for the compatibility plugin's `realPath`.
  - `packages/tui/test/theme-share.test.ts` (the terminal UI and Mini, which both call `discoverThemes`):
    `.orbit`, `.orbit/themes` and a theme file linked to a WebDAV share served by a local listener that records
    connections, and a bad theme that costs only itself. The listing does not depend on trust, so there is no separate
    trusted row; the control is a plain folder read by the same call.
  - `packages/flow/test/store-share.test.ts` (`orb flow`): the run store `openStore` opens for every command that
    reads it, with `.orbit` and each of `runs.db-wal`, `-shm` and `-journal` linked to the same kind of listener, and
    the workflow and suite readers (`workflowCommands`, `loadWorkflow`, `suiteCommands`, `loadSuite`, which
    `trustOptions`, `load` and `resume` use before `requireTrust`) with a file linked to it, and controls.
  - `packages/core/test/link-share-bounds.test.ts`: the work the checks do (folders listed, links read) and a child
    process with a deadline.
    Mutations: `LinkShare.scan` entering a link entry without asking fails the nested rows of `share-roots.test.ts`;
    taking the check out of `discoverThemes` or `Store.at` fails the rows of their files; reverting `LinkShare` and
    `FSUtil.up` to the walk that starts again from the root at every hop fails three rows of `link-share-bounds.test.ts`.
    The VS Code diff review refuses a share or device spelling before it touches the disk and a link that leads to a
    share before it takes a real path (`packages/vscode/test/diff-review.test.ts` "a share or device spelling is refused
    before the disk is touched", whose `link-to-share` row needs the right to make links on Windows).
    The plugin discovery checks above do not cover entry files inside a plugin or the native watcher.
    `ProjectTrust.trustedAt`, which language servers and formatters ask, refuses a share outside the project's own
    folders before it looks for the share's owner (`packages/core/test/lsp-trust.test.ts`, "a link to a share or device
    is refused before any file system call"); a share that is the project's own folder is allowed as `FileAccess.locate`
    allows it ("a project opened at a share (Windows)").
    (The git calls of the flow runner are a different class: they wait for trust, see the Known gaps on
    `orb flow run`.)

**Review questions:**

- Which URLs or hosts can a script or a repository influence, and does each hop (redirect, import, proxy) ask
  separately?
- Can a URL with another scheme (`file:`, `data:`, `s3:`) reach `fetch`? Bun's `fetch` reads all three.
- Is the address that was checked the address that is connected to?
- What does the code do when the lookup throws, returns nothing or returns a name?
- Is every private or metadata list a table matched exactly, IPv6 forms and embedded IPv4 included?
- Can a setting meant for dev servers open metadata or link-local addresses? It must not.

### 7. Failing open, and dropping silently

**Rule:** Give every gate and decoder an explicit result for error, unknown input, an old server, a timeout and a
malformed sibling. The default is to refuse with one log line, and one bad entry never silently disables the guards next
to it.

**Why:** A gate that answers "nothing held back" on a 404, a decoder that drops a whole file for one bad hook, or a
policy key that validates and does nothing lets the dangerous path run with no sign: a guard hook stops blocking, or a
clone's module runs against an old service.

**In M1:** a shared settings file was decoded all or nothing, so one unreadable `SubagentStop` hook dropped the
`PreToolUse` guard beside it, with nothing logged (#7), and exit status 127 from a guard script that was not found read
as "no block" (#12). An older server's 404 on the trust route meant "nothing held back", so the gates failed open
against a service that was started before the upgrade (#18, #22). The pattern recurred with every new gate.

**Ask early:** at the design step of each gate, write its failure matrix.

**How to comply:**

- Decode entry by entry, and report what is skipped at its path: `HookConfig.decode` in
  `packages/schema/src/config/hook-config.ts`, called by `normalizeHooks` in `packages/core/src/config/normalize.ts`,
  and `ConfigPermissionLists.rules` (`packages/core/src/config/permission-lists.ts`), which reads the `allow`, `ask`
  and `deny` lists of rule strings at every config door and in agent files, so a bad entry beside a deny costs only
  itself and is reported once, written out through `plain` (`config/permission-lists.test.ts`, test 7).
- Write the matrix before the gate: 404, 401, 5xx, a timeout, an undecodable answer, a server older than the feature,
  and a malformed entry beside a guard. Each row gets a result, and the result is to refuse or stay off.
- For a command that checks trust, the older-server row is explicit. A command that only checks held-back config goes
  ahead with a warning on stderr. One that would import a file or run what a file defines stops with `unanswered(...)`,
  which names `orb service restart`, `--standalone` and `--trust` (`packages/cli/src/util/trust.ts`).
- A setting that validates is enforced, or it warns once that it is not: `hooks.http`, and `hooks.disabled` and `managed_only` outside the managed file, do
  (`UNENFORCED_POLICIES` in `packages/core/src/config/plugin/lifecycle-hooks.ts`).
- Parse a switch as its siblings are parsed (`1` and `true`, case-insensitive; `ORBIT_DISABLE_COMPAT` once took only
  `1`).
- Put a time limit on every check that a UI waits for. The terminal UI's trust reads time out after two seconds and keep
  the last answer (`packages/tui/src/context/trust.tsx`); a read that fails, times out or does not decode as a trust
  status keeps its prompts closed and opens the question ('a trust read that … keeps Home's prompt closed').
- `ConfigTrust.classification` is exhaustive at compile time, and a field it does not know is held back.
- A folder name the disk refuses for a reason other than its not being there (one too long for it, one below a part this
  user may not search) is untrusted: `WorkspaceTrust.status`, `grant` and `revoke` answer so with one log line, and
  store and publish nothing for it (`packages/core/test/workspace-trust.test.ts`, "answers untrusted for a name no file
  system takes, and stores no grant for it" and "a folder below a part this user may not search is untrusted and covered
  by no grant above it").
- Bound what a parsed value comes to, not only its text. YAML keeps an alias as one more reference to the node its
  anchor names, so a few hundred bytes can stand for billions of values, or for a value that holds itself, and every
  reader that copies or serializes the value pays for each reference: the round 11 audit measured about 2 GB for a
  492-byte agent file read from a project that was not trusted. `ParsedSize.within`
  (`packages/util/src/parsed-size.ts`) walks a value with every alias followed, counting each value and the characters
  of each string and key, and stops at the allowance or 1,000 levels deep. `ConfigMarkdown.read` refuses front matter that comes to more than its text and
  10,000 (`ConfigMarkdown.Oversized`), for all its readers at once, and `parse` does not retry such a block as text;
  `read` in `packages/flow/src/load.ts` refuses a YAML workflow or suite the same way, which Bun's parser lets through
  when the alias repeats a long string or a node holds itself.
  Proof: `packages/core/test/config/front-matter-aliases.test.ts` (a child process with a deadline and a memory bound over
  the agent, skill and command readers and `parseOption`, at levels 6 to 8 against an alias-free control; the
  `ParsedSize.within` and `ConfigMarkdown` rows), the rule rows named in "Where each surface is gated", and the alias rows of
  `packages/flow/test/load.test.ts`.
- Bound the work of matching a pattern a repository writes, and never test one with a backtracking regular expression,
  since a check runs on the event loop. A native Read or Edit rule (`PathRules`) is run only when its pattern is at most
  256 characters long and holds at most 8 wildcards (each `*` or run of them, `?`, or class), as
  `packages/core/test/permission/rules-units.test.ts` "a pattern at either cap is run, and one past it is over the
  budget" pins. Each `rules-*.test.ts` named here is in that folder, and a row named without a file is in
  `rules-deadline.test.ts`. A pattern past either cap, or one whose expression holds a choice, a group or a repeat that
  a person wrote with an escaped backslash before `|`, `(`, `)`, `*` or `+` or a `*` after a `[` that is not closed
  before it, is over the budget (`PathRules.over`): lint reports it once (`rules-lint.test.ts` "permissions-3a test 9"),
  and the rows of `rules-units.test.ts` "PermissionMatch.last: a native rule over the budget" pin what its rule does
  instead: an allow is not applied; a deny or an ask asks for every path of its tool, unless the rules before it deny; a
  `!` allow takes back every path the allows before it match; a `!` deny takes back nothing. A pattern under the caps
  runs in `Gitignore`, which writes the expression the `ignore` library writes, each of its replacers in one pass
  (`rules-differential.test.ts` "Gitignore writes the expression the library writes"; "patterns of 128 KB of each
  backtracking shape are written and compiled inside the deadline"), and runs it as an automaton that keeps one set of
  places per character: runs of one loop side by side are one loop, a place a later live loop stands in for is dropped,
  plain characters run as the bits of one number, and a pattern that needs more characters or `/` than the path has is
  not run. The rows of "Gitignore: the work of a check, per character of the subject" bound the count a character of
  thirteen shapes, and the mutation of each reduction their comment names makes one of them count past it. The states a
  pattern meets are kept with it: at most 16 new ones a check and 128 a pattern ("a check keeps at most 16 new states,
  and a pattern at most 128"), and at most `Gitignore.HELD` units for every pattern together ("the states every pattern
  keeps stay under one cap"). The check whose state would pass `Gitignore.HELD` lets every other pattern's kept states
  go ("what each pattern keeps is counted once, and passing the cap lets every other pattern's go"). What each character
  of the expression reads is worked out when the pattern is compiled, by class of code unit: a pattern has as many
  classes as its sets tell apart ("a pattern has as many classes as its sets tell apart"), and `rules-units.test.ts`
  "Gitignore: each set reads what the engine reads (review round 7)" compares each kind of set, and the folding, with
  the engine over every code unit. `Gitignore.work` counts the steps of a check of a native path rule: each character
  scanned and looked up, each place read (not each halving that finds a class's bits in a place's row), each way
  followed, each live loop tested against each place, each state hashed and compared, each pattern whose kept states are
  let go, each code unit a literal folds and compares, and what `PathRules.list` does around them (each rule asked about
  or read for its list's `!` rules, each character of a key it builds, each level of a subject it reads, each halving of
  its search for a `!` rule, resolving a subject, placing it below an anchor, a Location's folders and a rule's
  document). "the counter counts every step of a check" and "the counter counts every step of a list" pin the exact
  count of one check each, which changes under each mutation their comments name, and "letting the kept states go at the
  cap is a step for each pattern let go" pins that step. The loop of `PermissionMatch.last` that visits each rule once
  and compares its action, and a legacy rule's wildcard, are not counted. The count does not depend on how loaded the
  machine is, so the rows below bound it rather than time it; no single formula is stated for every check. The folder a
  rule's document anchors a `/x` pattern at is worked out when the rule is compiled (by lint, as the loader lints, or
  else by its first check) and kept with it, a step a character of the document's name ("a rule's document is read once,
  when it is compiled, a step a character"). A Location's session, config and home folders are worked out the first time
  a check meets them, a step a character, and not again ("a Location's folders are worked out once, a step a
  character"). A check resolves a relative subject once, however many anchors its rules stand at, a step a character of
  what it resolves to ("a relative subject is resolved once per check, however many anchors its rules stand at";
  "resolving a relative subject costs a step a character of what it resolves to"). It names an anchor by a short key,
  places the resolved subject below a folder only when it is at least as long as the folder, and compares a literal no
  further than the subject goes: name an anchor by its folder, place a subject below a longer folder, or compare a
  literal's whole length, and the deep-document rows or the literal of 100,000 characters of "a check's budget in the
  subject as given and as resolved, its list linted and its Location met" pass their budget. With `K` = 256, the rows
  pin these budgets for one check through `PermissionMatch.last`. At most `K` steps a character of the subject and a
  rule of the list: in "1,000 rules of each shape, at the caps and over them", twelve shapes at the caps (runs of `**/`,
  `**/a/`, `**/*a` and `**/a*`, `*.` parts, `*a` parts, `?` parts, a `*` then a long name, a literal name, mixed parts,
  the costliest pattern a search found, and literals) against paths of 200 characters, six of them (runs of `**/`,
  `**/a/` and `**/*a`, `*.` parts, the costliest found, and literals) against paths of 4,096 characters, and five shapes
  of names outside ASCII against paths of 200 characters; in "50 generated lists of 1,000 rules", 50 seeded lists
  against paths of 200 code units, each list in a process of its own whose first check starts from nothing kept, with
  the heap growing by no more than 20 MB; in "1,000 rules of character classes, the first check from nothing their
  patterns kept", ten shapes at the caps against names of 197 characters, each in a process of its own whose first check
  starts from nothing its patterns kept, with the heap growing by no more than 20 MB over six checks; and in "a list
  whose every rule is taken back by the ! rule after it costs no more than K and TAKERS", lists of 20,000 and 160,000
  rules each taken back by the `!` rule after it. What the deny of `*` before them counts and two steps a rule more: six
  lists of 1,000 rules past the caps (`**/*a` 60 and 200 times, `**/a*` 60 times, `**/a/` forty times, top-level
  choices, and repeated groups of choices) against paths of 1,000 and 4,096 characters, and the ten shapes of classes
  past the caps, each rule reported by lint. At most `K` × (length of the subject as given + length of what it resolves
  to) a rule, an empty subject with no Location counting as one character, with the list linted and the Location met
  before the check: the rows of "a check's budget in the subject as given and as resolved, its list linted and its
  Location met" (a project document 300, 500 and 1,000 folders deep; 1,000 rules of a document 300 deep and 1,000
  documents 300 deep; a local document, a settings file, an agent file, the person's own document, inline config, a home
  folder and a session folder 1,000 deep; relative subjects in a session folder 1,000 deep; the root, a drive's root, a
  literal of 100,000 characters, and 1,000 `!` rules of documents 1,000 deep), and of "the budget holds for each
  spelling these rows list" (fourteen spellings of a subject, in a session folder 2,000 deep, against a list with a rule
  at each anchor, a literal, `!` rules and a deny over the caps). The three rows of "the steps a check takes once,
  beyond the budget of its subject" pin that the first check counts exactly these steps more than the same check again,
  which stays within that budget: a step a character of the three folders, for the first check of a Location 1,000 deep;
  compiling its pattern and a step a character of its document, for the first check of a rule no lint compiled whose
  document is 1,000 deep; and a step for each pattern let go, for a check of a one-rule list of `*` whose kept state
  passes `Gitignore.HELD`. A pattern over the caps is never run and takes the outcome over the budget above, and past
  `Gitignore.HELD` a check lets every other pattern's kept states go, as above. A saved path rule (`PathRules.exact`) is
  a literal, `=` and the place from the root (`=/home/me/x`, `=/c/Users/me/x` on Windows, a trailing `/` for a folder
  and what is in it), compared with the path code unit by code unit with case folded as the engine folds it: in
  `rules.test.ts` "permissions-3a test 8", a name with each special character and whitespace at its start, middle and
  end matches itself and no sibling, and each of 1,000 generated names matches itself and none of its 20 neighbours. A
  pattern names a file whose name starts with `=` as `\=`, which lint keeps and its report of a `=` rule that names no
  place gives (`rules-lint.test.ts` "PathRules.lint: a name that starts with ="). A legacy rule (`Wildcard.match`)
  places each part between two `*`s at its first fit, and agrees with the regular expression it replaced on each pattern
  and input `packages/core/test/util/wildcard.test.ts` draws. A list's `!` path rules are read only once one of its
  rules matches, each is tested once per subject, and a rule that matches finds the first of them after it by halving
  (`PathRules.list`, which `PermissionMatch.last` uses): the rows of "permissions-3a test 10" for 1,000 rules and 1,000
  `!` rules and for 2,500 and 2,500 finish inside their Worker deadline and fail it under the mutation each names, and
  the row of 20,000 and 160,000 rules above takes no more than `TAKERS`, which a scan for the first `!` rule after a
  match passes. Each row that times a check runs it in a Worker or a child process and ends it at a deadline, so a check
  that loops fails its row instead of blocking the test runner. Also timed: three backtracking shapes, and a legacy deny
  of six `*` parts against a 400-character path ("permissions-3a test 10"). `rules-differential.test.ts` compares the
  expression of each pattern of up to four characters the library's replacers read and of 30,000 longer ones drawn from
  them, and the results of the patterns and lists it draws, with the library's.

**How to test:**

- A failure matrix per gate, one test per row. Use the reviewer's exact file for a malformed sibling: a `PreToolUse`
  shell guard that exits 2 beside a `SubagentStop` prompt hook whose model has no provider.
- A stub server that answers 404 for the route: assert that nothing was imported or run, that no model was asked and
  that the stub saw only the expected paths.
- A status read right after a revoke must equal the status after the reload, and a policy key set to something that the
  code does not enforce yet must produce a one-line warning.

**Review questions:**

- What does this code return or do on error, on unknown input and on an older peer? Is that "allow"?
- If one entry in a list or a file is invalid, which neighbours stop working, and is it logged?
- Is every setting that validates actually enforced, or does it warn once that it is not?
- Is a switch parsed the way its siblings are (`1` and `true`)?
- Is there a time limit on every check that a UI waits for?
- Can a value that this code copies, walks or serializes come to more than the text it was read from, through YAML
  aliases or a node that holds itself?

### 8. Permission widening through agent, mode, default, scope-order and approval-display choices

**Rule:** Anything that selects which rules apply is a permission: the agent, the mode, `hidden`, the default agent,
approvals, scope order, aliases and wildcard host patterns. Classify it in the `ConfigTrust` table, give untrusted
sources deny-only authority, and show approvers what they are approving.

**Why:** An agent's own rules come after Orbit's built-in rules for that agent and the last of them that matches wins,
and an allow from any list lifts the question no rule wrote; only a deny or an ask that the user's top-level rules wrote
holds whichever agent runs. Naming the user's most permissive agent, hiding built-in agents, widening a subagent set or
approving `auto` therefore gets actions done with no question that another agent, a built-in rule or the default
question would have asked.

**In M1:** Plan mode let a session spawn any agent, and a `* * allow` rule after Plan's rules let a general child edit
and run shell (#2). `default_agent`, `agents.*.disabled` and `warming` were classified inert (#14), and then a command's
`agent` and an agent's `mode` and `hidden` followed one field at a time (#22 round 3). Approvers saw only `cat id_rsa`
for `cd ~/.ssh && cat id_rsa` (#6).

**In M2:** approvals showed something other than what the tool acted on, and verification found the members one at a
time:

- an old field name `path` beside the field the tool runs (`file_path`, or NotebookEdit's `notebook_path`) in the
  terminal UI, Mini and VS Code (round 4);
- the calling Code Mode (`Execute`), Workflow or Patch call's own input in place of the request, in the terminal UI and
  Mini (round 5), and in ACP (round 6);
- only the first file of a multi-file patch (round 5), a moved file without its old name, and a Code Mode `POST`, `PUT`
  or `DELETE` titled as a `GET` (round 6);
- in ACP, keys the model added to its own input: a `files` array drawn as diffs and a `cwd` drawn as the folder a shell
  command runs in (round 6 re-checks);
- in ACP, `~` and drive spellings drawn inside the project while the tool acted in the home folder (the final check,
  past the round cap).

Each client worked out what to show from the model's raw input, so each fix closed one member and left the next.

**Ask early:** at the classification table. The first-wave reviews of #2 and #4 had already shown that "which agent
runs" is a permission.

**How to comply:**

- Classify each new field in `ConfigTrust.classification` (`info`, `agent` and `command`). Ask of every field: does it
  choose which rules, agent or mode apply? Then it is a permission, `withhold("permissions")`, and a permission list
  keeps deny rules only (`denyRules`); the `allow`, `ask` and `deny` lists of the native form are read into the same
  list first, so only their denies survive (an agent file: `config/agent-entry-denies.test.ts`, test 10). A native `!`
  deny of a path (`Read(!x)`, `Edit(!x)`) only takes back what a deny matched, so `denyRules` withholds it too and the
  document lists `permissions` as withheld (`permission/managed-precedence.test.ts`, "ConfigTrust.sanitize keeps an
  untrusted document's plain denies and withholds its negated ones"). That is the second gate: an untrusted folder's
  documents are not read at all, with one "config source skipped" log line each ("the person's agents.build deny of
  ~/.ssh/* holds against an untrusted project's deny of !~/.ssh/*"). In a trusted folder a `!` rule takes back only
  what the rules of its own document block matched (`PathRules.list`; "A `!` path rule takes back only what its own
  document matched" in `docs/upgrading.md`).
  `sanitizeCommands` withholds a command's `agent`, and `warming` keeps only
  `false`. `tool_execution` keeps a `max_concurrency` at or below the default of 10 (`toolExecution`): the user's own
  value is not visible to the filter, so a repository cannot raise the cap above 10. It can still set a higher value
  than a user's own lower one, up to 10.
- The top-level `permission_mode`, the mode a new top-level session starts in, is `withhold("permissions")`: bypass and
  accept-edits answer requests that would otherwise ask. A clone whose `orbit.json`, `.orbit/orbit.json` or
  `orbit.local.json` asks for bypass or accept-edits starts no session at all, as core `Session` refuses the folder
  before it reads a mode, and the same folder trusted starts in the mode it names
  (`packages/core/test/permission/mode-trust.test.ts` "a clone's permission_mode never sets the mode", with the
  classification row there). A mode is kept per top-level session and never copied: a fork starts in default, and a
  subagent session follows its top-level session's mode at each check (`packages/core/test/permission/mode.test.ts`).
  `PermissionMode.Inputs.allowBypass` in
  `packages/core/src/permission/mode.ts` keeps the one list of how a session gets bypass and loses it; every way in
  holds only while the server's environment and policy allow bypass. It is given by the `allow_bypass` field of `POST
/api/session` or of `POST /api/session/:sessionID/permission-mode`, and by a create whose session starts in bypass:
  the mode it requests, or, when it requests none, the configured starting `permission_mode` in the person's own config
  or a trusted project's. A configured bypass gives nothing to a create that requests another mode or says
  `allow_bypass: false`. An import starts as a create that requests no mode and never reads the file's own
  `allowBypass`. A selection with `allow_bypass: false` takes it away. The undo of a run's selection puts it back as it
  was before the run, so it takes away bypass the run gave and gives back bypass the run took away. A fork starts
  without it. Every create (no mode and each mode, with `allow_bypass` absent, true and false, with no config, with a
  configured bypass, and with a configured bypass under policy), the selection's grant and take-away, and the other
  ways that give nothing (the `session.*` keys, an untrusted folder, policy) are cells of "bypass availability comes
  from these ways and no other" in
  `packages/server/test/session-create-mode.test.ts`; the run's undo, both ways, is pinned by "a run-scoped selection is
  reverted by the server" in `packages/server/test/session-permission-mode.test.ts`, and the import by
  "SessionTransfer.import: the mode it starts in" in `packages/core/test/session-transfer.test.ts`. Being
  the starting mode, `permission_mode` is `withhold("permissions")`, so an untrusted folder's bypass gives neither the mode nor
  its availability (`mode-trust.test.ts` above). A create with `allow_bypass: false` keeps a configured bypass from
  applying, and the session starts in default ("a configured bypass with allow_bypass false starts the session in
  default", whose control pins the configured bypass, and "creating in bypass with allow_bypass false is refused as set
  refuses it", whose control pins the create in bypass, both in `packages/server/test/session-create-mode.test.ts`).
  Keys named `session.allow_bypass` or `session.permission_mode` reach nothing, in a project's or the person's
  `orbit.json` ("no config key sets allow_bypass" there). The API and the SDK hosts set a mode through those two routes
  (the effect host creates through `Session.create`), and each makes the core's one availability check; a create in
  bypass with `allow_bypass: false` is refused in core `Session.create`, before availability, so every door refuses it
  for that reason: the routes as 400 `bypass_in_use`, the effect host as `PermissionMode.BypassInUseError`
  (`packages/sdk/test/permission-mode.test.ts`); a subagent session cannot set its own (class 12;
  `packages/cli/test/permission-mode-doors.test.ts`, `packages/server/test/session-permission-mode.test.ts`).
- The top-level `additional_directories`, folders that the file tools and the shell reach without the folder question,
  is `withhold("permissions")`, and an untrusted folder's documents are not read at all, so a clone that lists the home
  folder adds none; the same files trusted add theirs ("additional_directories under workspace trust" in
  `packages/core/test/config/config-trust.test.ts`). A foreign settings file's `additionalDirectories` is read into that
  file's own document, with its project or local scope, which is what trust decides on
  (`packages/compat/test/settings.test.ts`).
- A field that picks a model, a provider or a budget is withheld too, as `providers`, so that an untrusted folder
  cannot choose the most expensive of the models that you configured, another provider that you configured, or a larger
  step allowance. The owner decided this: `model` (top-level, in every agent, so also `title`, which
  receives a migrated `small_model`, and `side`, and in every command) and an agent's `steps` are
  `withhold("providers")`.
  `fallback_model`, `output_token_cap`, `shell_tool` (its timeouts are a budget; `test/config/shell-tool.test.ts` pins it),
  `media`, `tool_output` and `compaction` (they set how much each paid request carries; the "keeps an untrusted folder
  from setting" rows in `test/config/trust.test.ts` pin them)
  are withheld the same way (`test/config/trust.test.ts` pins each of the others). Never
  classify such a field as inert.
- Ask whose rules come last, and make sure that an untrusted source cannot be last. When a switch that guards gets
  enforced, as `hooks.disabled` has yet to be, read it in policy-authority order and not by value precedence, or a
  repository could switch off the user's guard hooks (#7).
- Name agents by configuration, never by constant. `Agent.select()` is the fallback
  (`packages/core/src/tool/plugin/plan-mode.ts`), and Plan mode's subagent set is `PlanMode.allowedSubagents`, built
  from `readOnlyAgents` and enforced in `packages/core/src/tool/plugin/subagent.ts`.
- Show the whole thing that is approved: the full span and not just the commands that the scanner found
  (`ConfigCommandPlugin` asks about the span as written when its commands alone would mislead), the method and the URL
  (`PermissionWeb.request` metadata), the folder.
- Build the approval from the permission request, never from the model's raw tool input. The server must put on the
  request everything the approval shows: the resolved file or folder, with every spelling `FileAccess.resolvePath`
  accepts (`~`, `~/` and `~\`, the Git Bash, Cygwin and WSL drive forms, relative paths and `..`) resolved as it
  resolves them for the runner; the method and URL; the diff of each file. The terminal UI, Mini, ACP and VS Code take
  the place, file, method and diff only from those values; the raw input may appear only in a view labelled as raw
  input. A recorded call keeps the keys its schema drops at decode, so the raw input can carry a `cwd`, a `files` array
  or an old field name that the runner never uses. When the request lacks a value, add it on the server in the same PR.
  `PermissionView.of` (`packages/schema/src/permission-view.ts`) reads a request and nothing else, and every client draws
  what it returns.
- Show a place where the tool acts, and take it from the request. The server puts the absolute place on every request
  that names one: `metadata.paths` of a Read, Edit, Write, NotebookEdit, LSP and Patch request (a moved file's source
  too), with each diff's own `place` and, for a move, its `from`; `metadata.workdir` of a shell request and
  `metadata.path` of a Grep or Glob request; `metadata.method` and `metadata.url` of a fetch; and
  `metadata.arguments` of an MCP call, so a call through Code Mode is approved with what it sends. A client draws only
  those, through `PermissionView.of`, and its own `rawInput` is the one place the model's keys appear, labelled as such.
  A path from a tool's input is used only for a call that has recorded no place and is not being replayed, through
  `FSUtil.resolveFrom` as the tools resolve it, and from the fields the tool declares. A live pending call is sent with an
  empty input and names no place (no `cwd` either, for a shell); a replayed call carries its recorded input and names
  the places its record holds and none otherwise.
  An approval for a fetch shows the URL that the rules matched and the fetch connects to (no credentials, an ASCII host),
  not the spelling the model chose, and a request for a resource or a skill lists what it names.
  `packages/cli/test/acp/tool.test.ts` holds the spelling table for ACP and `packages/tui/test/util/path-format.test.ts`
  the terminal interface's and Mini's.
- An approval answered with the person's own version of the file runs that version where the request resolved. Edit
  and Write mark their request `revisable` and keep the text they read on the pending item, off the public request
  (`Permission.AssertInput.original`). A `once` reply may carry `content`: the server diffs it against that text,
  publishes the diff on `permission.replied` (`files`, with the request's `place`), and the tool writes it at the
  `target` it resolved before asking, after `FileMutation.assertUnchanged`. The reply names no file, so a key a client
  adds to it (`place`, `file`, `path`, `filePath`, `file_path`, `files`) is dropped at decode. Text equal to what was
  read is a reject. `content` with `always` or `reject`, or on any other request, is refused with a typed 400
  (`InvalidRequestError`, field `content`; `Permission.RevisionError` in core) and the question stays pending
  (classes 7 and 13). Proof: `packages/core/test/permission-revise.test.ts`
  (the real Permission service and Edit, Write, Patch and NotebookEdit tools; the approved diff equals the diff of what
  ran) and `packages/server/test/permission-revise.test.ts` (a real `orb serve`, an outside marker that the added keys
  name, and the two typed 400 rows). Once such a call has run, its input no longer says what the file holds, so ACP
  draws a completed Edit's or Write's diff from the diff the tool recorded (`metadata.files`), live and on session load,
  and draws none when there is none (class 8; rows in `packages/cli/test/acp/translate.test.ts`). The terminal UI and
  Mini draw a completed Write the same way (`writtenFile` in `packages/tui/src/util/tool-display.ts`): a new file's text
  is the added lines of the recorded diff, a file that was there shows that diff, and a call that recorded no diff
  shows no text (the terminal UI names its file, Mini says it completed); the model's `content` is never drawn (rows in
  `packages/tui/test/cli/tui/write-ran.test.tsx` and `packages/tui/test/mini/scrollback.surface.test.ts`). Their
  completed Edit already drew the recorded diff. The terminal UI's completed Write header writes out a control or bidi
  character in the recorded file name through `bodyText`, as Edit's does (class 9; the bidi and escape rows of
  `write-ran.test.tsx`). Only a person answers with their own version: the plugin context's `permission.reply` has no
  `content` field, and `PluginHost` refuses a reply that carries one with `Permission.RevisionError`, because the
  promise adapter decodes a plugin's reply against the route's payload, which has the field (classes 7, 12 and 13;
  `packages/sdk/test/permission-revise.test.ts`, whose `@ts-expect-error` also pins the type).
- A file change reached through a link says so on its request. Edit, Write, NotebookEdit and Patch (add, update, delete,
  and both ends of a move) put `link: { place, outside }` on the file entry of each linked `place`, and a move puts
  `fromLink` of the same shape on the entry whose `from` is linked. `place` is where the link really leads
  (`FileAccess.realPlace`) and `outside` says whether that is outside the Location's folder and the project's folder, both
  by real path (`FileAccess.link`, `FSUtil.contains` on real paths, so a sibling folder whose name starts with the
  project's is outside; class 4). It is worked out from the targets the tool writes, never from another resolution
  (class 3), and changes no decision, saved rule or grant. A file below a project folder that is itself reached through a
  system link names no link. Proof: `packages/core/test/edit-link.test.ts` (each tool by each spelling, the edges, several
  files, what "always" saves) and the link rows of `packages/core/test/approval-values.test.ts`.
- Every client that shows that approval warns from `PermissionView.links` and the one set of words beside it, never from
  the tool's input and never by resolving a path, so a share is named and not contacted for it (classes 4, 6 and 8). A
  request without a link, or from an older server, is drawn without a warning; a malformed link costs only itself, and
  where two entries disagree about one end, outside wins (classes 3 and 7; `packages/schema/test/permission-view.test.ts`).
  A fixed line says that there is a link, above what scrolls. The repository chooses how long a path is and how many are
  linked, so that line is bounded. Each linked end is named, the ones that end outside first
  (`packages/tui/test/approval-link.test.tsx` draws the components of the first six bullets below, and
  `packages/tui/test/approval-route.test.tsx` the whole terminal UI, each at the sizes it names):
  - the terminal UI's full dialog and the compact prompt of an editor review fit the fixed line and the title to the
    rows they have, and all under them is one body that scrolls, in every question of those two, linked or not (class 8).
    No row of a question or a grant is squeezed, painted over or narrowed by the scroll bar (the "every row of" and "the
    end of a long" rows);
  - those rows are the ones the session has, under the banner and beside the docks, and not the screen's. A dialog has
    15 at most. Where it has fewer, the docks above it and the route's two blank rows give way to it, then the top of
    its border and then the bottom. A dock gives way in whole rows and no two of its rows are drawn over each other
    (the "give way in whole rows" rows: 80x24, 100x24 and 80x25 with a plan of 2 or 5 steps and with a queued prompt). So the three options, the focused one's mark, a link's line and a body that scrolls
    stay on screen while Allow once or Always allow is focused, and the field, its hints and the line in the reject
    stage (the "the session route at" rows: 80 columns by 6 to 24 rows, 30x12 and 40x8, with a plan and a queued prompt
    at 80x24, the mouse off; the resize, docks and "come back" rows of that file);
  - no value needs a mouse (classes 8 and 14). While the body holds more than is in sight, page up and down, home and end
    scroll it, where otherwise they are the session's, and the bottom border names them while it is drawn. With those
    keys alone the whole of a target, a name, a move's source, a command, a grant, a folder, the last of 12 files or of
    14 patterns, a read and a search of 30 to 500 characters can be read, in the stage that shows it, in the dialog, in
    fullscreen and, for an edit of one file, in the compact prompt (the "read with the keys alone" rows: 8 sizes from
    30x12 to 100x30; "the keys page"; "the keys are the session's"; "fullscreen at" for 80x6 to 80x24);
  - one link is said whole on the fixed line while that leaves a row to the title and one to the body, or all of the
    grant while Always allow is focused, and is summed up past that. It is summed up too where a name in it has a
    warning's words, so that no row of that line is the repository's sentence (class 9; "the fixed line never carries").
    A title is whole while that leaves the same, and is otherwise cut with a mark to leave an edit two rows to scroll
    in. What is summed up or cut is whole in the body, under the grant while Always allow is focused, and a name that
    the whole warning says is not listed again over the diff (the "every name and target", "a title is whole" and
    "listed again" rows). The reject stage has three rows of warning at most, or the sum;
  - on a screen narrower than 60 columns or a dialog with fewer than 15 rows, the blank row under the header and the
    hints give way to a warning, a title or a grant that fits without them. The blank row gives way to a whole warning
    at any size. In the compact prompt the row about saving goes before the question is cut or the link summed up, and
    the header goes where no row would be left to scroll in. What fitted on the first screen of m5-integration at 30 to
    60 columns (a short name, its link's target, the grant and the diff) is on the first screen (the "fitted before",
    "gives way before" and "rows high" rows). While Always allow is focused that counts only screens on which the grant
    was drawn: on the others the grant comes first now and the rest follows by scrolling. Longer values can need the
    keys where a first screen showed their end before;
  - Mini's fixed line is the sum, or its short form, which keeps the word outside or inside, where the sentence does not
    fit (24 columns in the tests). The grant and the title come before the lines of the links, so both are on the first
    screen, and the links' lines follow by scrolling (the "Mini keeps the grant" and "24 columns" rows);
  - ACP's permission title and content (`packages/cli/test/acp/approval-link.test.ts`). The protocol has a client render
    content as Markdown, and some render titles so, so a path that Markdown would change is a code span: no path in a
    warning, or in the name of a file or folder that titles the request, becomes a link, an image or a tag, which a
    client could contact a host for (classes 6 and 8; the "Markdown's literal text" rows). A subagent's title, which a
    model chose and which comes before the summary, is one line of 40 characters at most and is quoted where it has a
    warning's words anywhere (classes 8 and 9; the "subagent's title reads as no warning" row). Every other value a
    model, a file, a subagent or an MCP server chose that ACP sends in a title or in text content goes through the same
    rule (`literal` in `packages/cli/src/acp/markdown.ts`), whole and on one line: the description or command that titles
    an `external_directory` question, a fetch's URL and its `METHOD url`, a search's pattern, a web search's query, the
    default title of a request whose caller is not its tool, an MCP call's `Arguments:` (the label outside the span), a
    shell call's command and any other call's name in the updates' titles, and a subagent's title in front of its calls,
    which keeps its 40-character cut (classes 6, 8 and 9; `packages/cli/test/acp/approval-markdown.test.ts`, one row per
    sink, each with values Markdown would change, a line break, and plain values as the control). What a tool gave back
    goes in the call's content by `literalBlock` in the same file: a Read's file text, any other tool's text output and
    an error's text are sent as they are when they are one line Markdown draws letter for letter, and otherwise in a
    fenced code block whose fence is longer than any run of backticks in them, so they keep their lines and none of them
    becomes a link, an image or a tag (classes 6 and 9; the same file, "what a tool gave back reads as it is": a Read, a
    shell call's output and an MCP call's error, each with the hostile values, a line break and a file of several lines
    with fences of its own, and one plain line as the control). A form's message, its subagent's title (by the
    subagent rule) and its own title, and the form's field titles, descriptions and option labels go through `literal`
    too (the same file, "a form's message" and "a form's field titles": the hostile values, a line break and plain words
    as the control). The model's own Markdown in message and thought chunks, streamed and replayed on `session/load`, goes
    as it wrote it, except that a word joiner (U+2060) follows every `!` before a `[` and every `<` before a letter, `/`,
    `!` or `?`, and a `!` or a `<` that ends a chunk (`withoutImages` in the same file). The joiner is drawn as nothing
    and every renderer reads it as text, so an image becomes a link to its address that nothing fetches and a tag,
    comment or declaration reads as text, even where a renderer such as `marked` unescapes a link's text and reads it
    again (an escape such as `!\[` did not hold there). The cost is that text copied out of a client carries the
    joiners, inline code included: renderers read a backtick in different ways (a reference's label, a link's address,
    a table cell, a bare address and a tilde each took one from a span in some renderer in fix loops 3 to 7), so a code
    span is never taken as code and `` `Vec<T>` `` goes with a joiner after its `<`. The only text sent unchanged is a
    fenced block that every renderer reads as code: its opening line is three or more backticks or tildes at most three
    spaces in, with no list or quote mark in front and no `|` after the run, at the text's start or right after a blank
    line, so outside any paragraph and table, at no indentation once a list item has started in the text (a fence a
    few spaces in may be in its content), and before any line of the text that starts with a `[` behind indentation and
    list or quote marks; it closes at a line of a run of the same mark at least as long, at most three spaces in, with
    only spaces after it. Any other fence line opens no block
    the tracker is sure of, so it gives up (`lost`) and no later fence in the text counts as code, and it gives up as
    well after a closing run more than three spaces or a tab in or with anything but spaces after it (`marked` closes
    on a run with more backticks or tildes after it and not on one with a tab after it), after a line that starts to
    the left of an indented opening line, after a line with a tilde or the start of a bare address (`www.`, `http`,
    `ftp:`), and after a line that starts with a `[` (decision 1c of m5-quality). Such a line may open a link reference
    definition, which `marked` reads before any block and whose label and title it runs on over blank lines and fence
    lines; a second `[` line starts one of its own once the first has become a paragraph or indented code. Fix loops 7
    to 11 followed definitions as `marked` reads them and each review found another shape (an unfinished `]:`, a `"`
    title's backslash, a `<...>` destination with a second `>`, a `'` title over a line of spaces, a restarted label),
    so the tracker no longer reads them: a code block after a task item, a link at a line's start or any definition
    carries joiners, and a list item that holds only a task box, which md4c reads the next line of as its text, is
    covered by the same rule. A carriage return
    and a line feed end one line only when nothing comes between them. ACP gives a chunk no text boundary: a client
    may draw the chunks of a message ID as one block, or append every chunk of a kind to the
    last block until a tool call or a chunk of the other kind, across texts and messages (a cut-off reply and its retry
    under a new ID, the parts of a replayed session). So a text that picks up after a piece of another was sent starts
    as it would alone only where both stand at the start of a line with no block open and the tracker is sure of
    both, and then a fence line at its start counts as code only where it would after the lines
    that ended either text, a list item that either holds included; anywhere else nothing more of it counts as code.
    A client that draws them apart or joins them then at most shows joiners in code, as far as md4c and `marked`, the
    renderers the tests draw with, read them. A tool call, a prompt and a subagent's updates that the client takes
    apart start a new block (`follow` in the same file and `piece` in `acp/translate.ts`; classes 6 and 9;
    "the model's Markdown": an image, a reference image, a raw `img` and `picture`, each split across pieces, and an
    image after a closed fence, with prose, links, a fence and an autolink as the controls and a code span that takes
    joiners; "what follows a backtick that opens no code is prose": a lone, an escaped and a broken backtick, a
    backtick in a link's address, a title, an autolink and a table cell, a fence line with a backtick after its run or
    four spaces in, a hidden fence, line ends of `\r` and `\r\n`, a closing run four spaces or a tab in, fence lines
    in a table and after an empty task item, each with an image and an `img` tag, whole and one character a piece;
    "after a closing run further in" and "a fence line after a quoted table"; "a fenced block at the text's start or
    after a blank line is written as it is" for the controls, with a closer three spaces in, a run of the other mark
    four in, a table and a list that a blank line ends, a line of spaces or a tab after a paragraph, and a `[` inside
    such a block, behind a backslash or after a word; "only a fenced block every renderer
    reads as code is left as written": code spans, `` `Vec<T>` ``, a fence right below a paragraph's line (with `\n`
    and `\r\n`), in a list item a few spaces in, in a quote, right after another block's closing line, with a `|` in
    its info string, after a list fence, after a closing run with words after it and after a line to the left of an
    indented opening one, with a fence at the start, after a blank line and at no indentation after a list as the
    controls, each drawn by both renderers; "a fence line that starts a text after a list that the text before ends
    with", and after a title it leaves open; "draws no image or tag in a client that joins texts or not": a fence, a
    code block, a span, a line and a mixed paragraph that one text leaves open, a fence it has lost, a span that closes
    at its end, a line it leaves after a run, and a table and an empty task item it ends with, each before text 1 of the
    same message and before a new message's, the run-on rows again with another message's text between, two reasoning
    parts, a subagent's text on the session's own updates, a fence and a span a tool call cuts and a span left open
    while a subagent's text is sent, each drawn as each message's block, as each kind's block until a tool call and as
    each run of one kind; "a `!` that ends a text"; "what follows a clean text, a tool call or another channel" for the
    controls, with a fence after a line of text that the text before ends with taking joiners; "what one text part or
    message leaves open reaches the next" for the replay, with the run-on, table and task rows in two parts and two
    messages, a compaction, a running one and a message that fails part way between, and a tool call and a prompt as
    the controls; 20,000 random texts in random pieces and 20,000 random pairs of texts (apart, appended and as one
    message); "a loaded session's replay"; for `marked`, one row each for an image in a link's text after a `[`, whole
    and across two texts, a fence closed by a run with a tilde, a backtick or a tab after it, a span after `www.`, after
    `http` and after an address one text ends with, a reference whose label holds a backtick, a definition before a
    fence line in each of its open states, and a `'` title over a line of spaces, a tab or both, opened on the
    destination's line or the next, after a `]:` alone, in a list item, in a quote and at the end of a text or a
    message before the fence, with a `'` title that an empty line ends and a `"` or `(` title over a line of spaces as
    the controls, drawn by both renderers; "where the tracker is unsure, code takes joiners": a tilde, a bare
    address's start in any case, a list fence and a closer with words after it before a fence after a blank line, with
    a tilde fence, a closer with spaces after it and an address's start cut by a line break as the controls; "from a
    line that starts with a `[`, no later fence is taken as code": one row for each definition shape of reviews 7 to
    11, review 12's second `[` line (after a blank line, after a tab or four spaces in, after a first `[a`, in a list
    item and in a quote, and seed 9's `'` title after it), the former controls (whole definitions, titles a blank line
    ends, a reference, lines that are no definition, a task item and a link) and a definition in a list item, a quote
    and four spaces in, each with joiners in the later fence, drawn by both renderers and cut after each line break
    into two texts through `follow`; "a `<` or
    a `!` takes a joiner only before a tag or an image"; four rows of a carriage return before a
    backtick, cut at every point; and `packages/cli/test/acp/image-fuzz.test.ts`, which runs `image-fuzz.ts` in a
    child process with a deadline, seed 20261124, over 20,000 fuzzed cases for each renderer: fences of both marks at
    any indentation, behind list and quote marks and with info strings, spans, links, tables, task items, HTML blocks,
    line ends of `\n`, `\r\n` and `\r`, blank lines that are empty or hold only spaces and tabs, labels with a
    backtick in them and their definition, definitions left open over the next line (a `'` title over a line of only
    spaces or a tab among them), a second `[` line after a first (after a blank line, a tab or four spaces in, in a list
    item and a quote) before a fence line whose info string closes its label, and images and raw tags anywhere, cut into random chunks over texts, messages and
    kinds, through `ACPTranslate.step` and `replayMessage`, and drawn as each text alone, per message ID and appended,
    with no image or tag drawn and the same grammar with neither coming back as written but for joiners, and again at
    seeds 6, 7 and 9, where review 12 found the restarted label). A client whose
    renderer reads Markdown in a way neither md4c nor `marked` does is not
    covered by a test. Names and words that a client draws as plain text are one line with no
    control or format character (`plain`): the available commands' names and descriptions, the model and mode names and
    descriptions of the config options, a session's title in `session/list` and the message of a failed turn's error
    (class 9; "a command's, a model's and a mode's name", "a session's title in the session list", each with a plain
    control). `rawInput`, `rawOutput`, `_meta` and the child-session extension's `title` are data for an extension client
    and are sent as they are;
  - the VS Code chat's card, and the title of its review or preview tab, which can answer while the card is hidden
    (`packages/vscode/test/approval-link.test.ts`, `webview-trust.test.ts`, `diff-review.test.ts`). A tab of the terminal
    UI's bridge has no warning in its title: the compact prompt beside it has it.
    stream-json and the SDK pass the request whole, link included (`packages/cli/test/run/stream.test.ts`,
    `edit-link.test.ts`).
- A name in those approvals cannot pass for a warning (class 9). `plainPath` (`packages/util/src/plain.ts`) writes out
  what `plain` does and every blank but one space between two words: runs of spaces, a space at either end, other
  spaces, U+2028 and U+2029, fillers and blank Braille (`packages/util/test/plain-path.test.ts`). It is the sink for the
  paths of a warning, and for the names in the titles, `Path:`, `Folder:`, pattern and resource lines of an edit, a read,
  a list and an `external_directory` question, in the terminal UI, Mini and the VS Code card, for ACP's titles of those
  and for the chat tab's title. A title in the terminal UI's dialog is one line (`plain`), so a line break in a pattern
  or a query takes no row of the body (the "line break in a title" row). A name that wraps is indented under its line's
  first word in the terminal UI and Mini,
  and in the card's title and warnings, and raw diff text is indented, so printable padding draws no row where a warning
  starts either (the "blank spelling", "length of padding" and "joined diff" rows of the TUI file, the "blank" rows of
  the others). ACP quotes a name that opens with a warning's words. The server writes a line break in a name out in a
  diff's header (`fileDiff`; `edit-link.test.ts`, "the header of an approval's diff is one line").
- A delete, and the source of a move, remove the last part of the path. Where that is itself a link, the request, its
  diff's header and the call's progress name the link, where it really is, as what is changed, and `link` or `fromLink`
  says where it leads; that file stays. The call's result and what it says when it fails, the names a code rewind reads
  included, name that link too. A write goes through such a link, and its request names the file written to as before
  (`FileAccess.removedLink`; classes 3 and 8; `edit-link.test.ts`, "a file that is itself a link: what is shown is what
  runs", which checks the request, the disk and the result for each tool, trusted and not, and "a failure names what
  was to be removed"). Where a link of a folder above puts that link in another folder (`out/config` with `out` leading
  to `~/.ssh`, whose `config` is a link to a dotfile), the place it is removed from is a subject of the Edit request's
  deny and ask rules (`leads`), and its folder gets a question of its own when it is outside the project, marked
  `escaped` when an untrusted project's link leads there, so Orbit's allows for its own folders do not answer it. Before,
  a deny for the link's own folder became a question about another one (classes 3 and 4; `edit-link.test.ts`, "the
  rules for the folder of a link that is removed decide its removal": a deny, an ask and the folder question for a
  delete and a move's source, trusted and not, with the folder named directly as the control, and the rows for Orbit's
  own folders, a link that stays in the project and a folder with no link, which is asked about once). In an untrusted
  project the request of a path that a link leads out names the place it leads to, so when such a path is removed, the
  path as the project spells it joins the subjects of those rules too. Before, a deny or ask written for that path,
  relative or absolute, did not apply there, and the link was removed without a question (classes 3 and 8;
  `edit-link.test.ts`, "a rule for the spelling of a link that is removed decides its removal": a deny and an ask, by
  each spelling, for a delete and a move's source of five shapes of link, trusted as the control and untrusted, and a
  link in a memory folder reached through a linked data folder, which is still removed without a question). The same
  spelling is a subject of the deny and ask rules of every request that a file is written or read through such a link
  (relative to the session folder too, also as `../` from a session folder below the worktree): `FileAccess.leadsOf` adds
  it for each escaped target, so Edit, Write, NotebookEdit, every file of a Patch and the door of Read carry it. Before, a deny written for the path in the project let a write land where the link leads (classes
  3 and 8; `edit-link.test.ts`, "a rule for the spelling of a path a link leads out of decides the call through it": a
  deny and an ask, by each spelling, for a file that is a link out and a file below a folder link out, trusted as the
  control and untrusted). Three checks that send a file's text to the model without the read tool build their Read
  request the same way: the one that lets the editor's file and selection into a prompt, the one for a mentioned file
  (below), and the one the file-change reminder makes before it shows a change. A Read deny for the path in the project drops the editor field in an untrusted folder
  too (`session-prompt-editor.test.ts`, "a Read deny for the spelling of a folder link out drops the field" and its file
  link row: the relative and the absolute path, trusted as the control and untrusted, and no deny keeps the field). The
  reminder skips such a file in an untrusted folder before any rule is asked, because its name leads out of the project,
  and its request still carries the spelling (`durable-reminders.test.ts`, "a Read deny for the spelling of a link out
  skips a file written through it": trusted, the deny skips the file and no deny reports it; revoked, nothing is
  reported, and the deny is a deny of the request). The shell checks a command's files against the person's Read and Edit denies before it asks
  (`ShellGuard.facts`, the probes), and the probes of such a path carry that spelling too, relative to the session
  folder as a trusted folder names it. Before, a deny written for it let `cat`, a redirect or `rm` read or write the file
  the link leads to (classes 3 and 8; `tool-shell.test.ts`, "ShellGuard: a deny for the spelling of a path a link leads
  out of": a deny by the relative path, the absolute path and a pattern, for `cat`, a redirect, `rm`, `bash -c` and,
  where it is installed, PowerShell, trusted as the control and untrusted, and no deny as the control that passes).
  From a session folder below the worktree the project spells such a file `../out/b.txt`. A trusted folder asks with
  that spelling, and the rules now try a lead's relative that climbs out of the session folder too, while its place is
  in one of the project's folders. Before, a deny or ask for `../out/*` decided the call in a trusted folder and not in
  an untrusted one (classes 3, 4 and 8; `edit-link.test.ts`, "a rule for the ../ spelling of a path a link leads out of
  decides the call through it": a deny and an ask for every file tool and Read, with the absolute path and the trusted
  folder as the controls, and a `../` rule for a place outside the project, which still decides nothing; the editor
  field in `session-prompt-editor.test.ts`, "a Read deny for the ../ spelling of a link out drops the field"; and the
  shell, which kept that spelling already, in `tool-shell.test.ts`, "decides cat ../cfg/s from a session folder below
  the worktree").
- A configuration policy (`experimental.policies` of any scope) and an organization's statements decide through the
  `permission.evaluate` hook, which is shown a request's `leads` beside its resources and aliases: each lead in every
  spelling the rules try, from the same function, and a file tool's relative resource by where it is. The policy plugin
  refuses on them in a pass of its own that never allows, so a policy that allows only the spelling of a lead does not
  lift a deny of the resource. Before, a deny policy for the path as an untrusted project spells it (`Edit:out/*`) never
  met a write, removal or read through a link that leads out, because the resource is the place the link leads to, and
  a policy written with an absolute path never met a relative resource, in a trusted folder too (classes 3 and 8;
  `edit-link.test.ts`, "a policy for the spelling of a path a link leads out of refuses the call through it": `Edit:` and
  `Read:` policies by the relative and the absolute path, from a person's document and as an organization statement,
  for every file tool and Read through a file link and a folder link out, trusted as the control and untrusted, a later
  allow of a lead's spelling that keeps the deny, and no policy as the control that runs).
- A mentioned file or folder (`@path`, which a client sends as a `file:` attachment) reaches the model whole at
  admission, without the read tool, so the same Read request is built for it before anything of it is opened
  (`SessionPrompt.readCheck`, which the editor field shares). A Read deny rule or a policy that refuses it leaves it
  out of the prompt with one log line, and the prompt and its other mentions are admitted, as the reference drops a
  mentioned file its read rules deny. Before, `@secret/x` sent a file that the Read tool, `cat` and the editor field
  refused (classes 3 and 8; `session-prompt-editor.test.ts`, "mentioned files at admission": a Read deny by the relative
  and the absolute path, and a user and an organization policy, for a plain file, a file through a folder link out and
  a file link out, trusted and untrusted, with a mention of another file kept as the control in each, and a mentioned
  folder). A place outside the project is decided as the read tool decides it, by the Read rules and by a deny for the
  folder it is in (`external_directory`, the folder itself for a mentioned folder), for a mention and for the editor
  field, and a check that cannot be answered leaves them out (classes 3, 7 and 8; `session-prompt-editor.test.ts`, "a
  deny for an outside folder leaves out a mention of what is in it" and "a deny for an outside folder drops a field of
  a file in it": a file outside by its path and through a folder link out, a mentioned outside folder, trusted and
  untrusted, a file in the project and a deny for another folder as the controls, and each left-out mention logged once;
  "a check that cannot be answered leaves the editor field and the mention out"). The check returns the place it
  decided, and that place is what admission stats and reads (`SessionPrompt.readCheck`), so the check and the read use
  one value; the attachment keeps the mentioned name. An editor that sends an @-mention to ACP as an embedded resource
  with a `file:` URI and the file's text (`promptCapabilities.embeddedContext`) has it sent on as a mention of that file,
  with the lines of a `#L12-14` or `#L12:14` fragment as its range, and never its text, so the same check decides it and
  the server reads the file; a `file:` URI that names another host is sent as its address and never read, and the text
  of a resource with any other URI (an unsaved buffer, an MCP resource) is still sent as data. The scheme is read in any
  case and as a URL parser reads it, so `FILE:`, `File:` and ` file:` are `file:` for an embedded resource and a
  resource link alike, and a `file:` URI that does not parse is sent as its address (classes 3 and 8;
  `packages/cli/test/acp/prompt-content.subprocess.test.ts`, "an embedded file that a read rule or policy refuses": a
  Read rule and a policy leave it out and keep the file beside it, and no rule keeps both;
  `packages/cli/test/acp/content.test.ts` for the URI forms, "a file resource spelled ..." with the lower-case spelling
  as the control, and "a file scheme that is no URL"). The terminal UI and the VS Code chat send the editor's open
  file and its selection as the prompt's `editor` field, so the same check decides them; before, each sent them as a
  hidden message it wrote itself, which no Read rule or policy checked (classes 3 and 8; as the reference drops the
  selection and the opened file of a read-denied file. `packages/tui/test/editor-bridge-app.test.tsx`, "goes with the
  prompt as its editor field, and as nothing else": a selection, one that ends at the start of a line and an open file
  with nothing selected; `packages/vscode/test/controller.test.ts`, "the selection of ... reaches the model only when
  its read is allowed": a Read rule and a policy refuse it and a file nothing denies is the control, through a real
  server; each rule, policy, link and trust case of the field is a row of `session-prompt-editor.test.ts` above). The
  terminal UI sends the first highlighted range, as the reference attaches one selection.
- Some files reach the model with no Read check, as they do in the reference, and stay so: a file the person chose
  themselves (a pasted image path, `orb run -f`, stream-json `files`, Mini's initial files), which the reference reads
  without a deny check, and the files an instruction file imports with `@path`, to which the reference applies only its
  own exclusion setting and no Read deny (FU-M5-019).
- The VS Code chat sends the problems the editor reports in the open file as rows of the same `editor` field
  (`problems`: line, column, severity, message, code and source), under the file's path, so the check that decides
  the file decides them too: a file a Read rule denies, or a share or device spelling, sends neither its selection
  nor its problems, and nothing goes as a hidden message the extension writes (FU-M4-35, classes 3 and 8). Before,
  the problems went as a synthetic message admitted on its own, which no Read rule saw, so a denied file's name and
  its diagnostics reached the model. `packages/vscode/test/controller.test.ts`, "editor context goes in the prompt's
  field and the read rules apply: ...", through a real server: a file a Read rule denies, `\\host\share\device.env`
  on Windows and `/dev/zero` elsewhere, and a file nothing denies as the control, each asserting no synthetic call and
  no synthetic message in the history.
- The checks that run no plugin hook (`Permission.denied` and `Permission.allowed`: the editor field and a mentioned
  file at admission, the file-change reminder's re-read and its seeding from history, and the shell guard's Read and
  Edit probes) take the
  configuration policies' answer from `PermissionPolicy` (`packages/core/src/permission/policy.ts`), where the policy
  plugin installs the same decision its hook applies, shown the same resources, aliases and leads. It only refuses, and
  no other plugin code runs on those paths. Before, a policy that refused the Read tool let `cat`, a redirect or an
  editor selection of the same file through (classes 3 and 8; `session-prompt-editor.test.ts`, "a user/organization
  policy Read deny drops the field", a plain file and a folder and a file link out, trusted and untrusted;
  `durable-reminders.test.ts`, "a policy Read deny skips"; `tool-shell.test.ts`, "ShellGuard: a policy for the path a
  command names"; each with a policy for another file as the control; and `permission-policy.test.ts` for the
  install's lifetime).
- Through a link in an untrusted project, the place is where the link leads: the server resolves it
  (`FileAccess.Target.place`) and puts it on the request, and the folder question names it, so no approval shows a link
  as a folder of the project (class 4). A call that no rule asks about has no request, so the file tools, the shell, Glob
  and Grep also report the place they resolved in their progress (`places`) before they ask or act, and ACP names it in
  the updates of the call (`packages/cli/test/acp/permission-files.subprocess.test.ts`, default rules, untrusted folder,
  with a trusted control).
- An allow that Orbit adds by itself is not the person's: it never decides a place that a link leads out to, and only
  the person's own rules and saved approvals do (`Permission.AssertInput.escaped`, class 4).
- A rule keyed on one field does not cover the others. Grep and Glob ask their own rules about the pattern, so the path
  they search goes through the Read rules first (`FileAccess.authorizeRead`), and a Read deny of `*.env` covers a Grep
  of `.env`. A rule matches the name a file has on disk: on Windows `FileAccess.resolve` turns every spelling of a file
  into that name before a rule sees it (class 4).
- An agent file under `agent/` or `agents/` defines its agent: it replaces an earlier definition of the id and rebuilds
  it from a default that allows everything. Therefore an untrusted file of that kind never replaces or tunes an agent
  that exists (its prompt included). Since trust-first no such file of an untrusted folder is read at all, so
  `ProjectTrust.status` lists nothing for it. A file under `mode/` or
  `modes/` is not covered by this rule. Proof: `core/test/config/agent-definition.test.ts` ("an untrusted folder": "holds a
  definition file in `agent`/`agents`/ back whole when it names a shipped agent, whatever keys it carries", its trusted
  control, and "applies the same keys from `mode`/`modes`/, where an untrusted file only tunes" with "a trusted
  `mode`/`modes`/ file tunes build and keeps its rules, and stays primary"; "logs one line for held-back entry text to the configured logger" for the log line) and
  `core/test/project-trust.test.ts` ("lists nothing for an untrusted project, whatever it holds, and nothing once it is
  trusted", with its trusted control).

**How to test:**

- Reproduce with the real config stack: a global `edit: ask`, an agent `autopilot` with `edit: allow`, and an untrusted
  folder that names `autopilot` through each route (`default_agent`, a command's `agent`, a workflow node, a judge or a
  member, an agent file's `mode`, `hidden`). Assert that the write is rejected and that `ProjectTrust.status` lists what
  was withheld. With `--trust` or a trusted project it works as before (`packages/cli/test/trust.test.ts` has this
  config).
- Plan mode: a config of `* * allow` must not make `general` spawnable.
- Completeness: the classification table compiles only if every field of `Config.Info`, `ConfigAgent.Info` and
  `ConfigCommand.Info` is classified, and `packages/core/test/config/trust.test.ts` ("covers every field") checks it.
- What is shown is what runs. `packages/core/test/approval-values.test.ts` runs Edit, Write, NotebookEdit, Patch (with
  and without a move), Read and LSP over every path spelling the runner accepts (relative, absolute, `..`, `~`, a link
  and, on Windows, the Git Bash drive form), in an untrusted folder and a trusted one, with every key a model can add on
  the input, and asserts that the request names the place the tool really acted on. It writes the rows to
  `packages/core/test/fixture/approval-matrix.json` (`UPDATE_APPROVAL_MATRIX=1` rewrites it); the requests of Glob, Grep,
  Bash, WebFetch and an MCP call are in `approval-matrix-pinned.json`, each naming the core test that pins its request.
  Every client draws those rows and fails on any place, file, method, URL or argument other than the request's, and on
  any decoy: `packages/tui/test/approval-matrix.test.tsx` (the terminal UI's presentation, and Mini's drawn as the real
  component), `packages/cli/test/acp/approval-matrix.test.ts` (ACP over the wire, approval and later updates),
  `packages/vscode/test/approval-matrix.test.ts` (the item and card VS Code draws) and, over a real `orb acp` process in
  an untrusted folder with a trusted control, `permission-files.subprocess.test.ts`. Their link rows also check each
  client's warning, and the stages, sizes and malformed links that the matrix cannot hold are in
  `packages/tui/test/approval-link.test.tsx`, `packages/cli/test/acp/approval-link.test.ts` and
  `packages/vscode/test/approval-link.test.ts`. A new tool, client or path form adds its row to these.

**Review questions:**

- Does this field choose which rules, agent or mode apply? Then it is a permission: where is it classified?
- Does it pick a model, a provider or a budget? Then it is withheld as `providers`, never inert.
- Whose rules come last, and can an untrusted source be last?
- Can the approver see the whole thing that is approved (full span, method, URL, folder)?
- Does any client work out what it shows from the model's raw input instead of the request's resolved values (`PermissionView.of`)? Can a
  key the model adds, or a `~`, Git Bash or relative spelling, make it show another place than the runner uses?
- Does an allow that Orbit adds by itself decide something a repository can steer, such as a place a link leads to?
- Which fields of the call do its rules key on, and is a path among the fields that no rule sees?
- Does a default or fallback name an agent or a mode by constant instead of by configuration?

### 9. Terminal control characters in printed or stored text

**Rule:** Every string that came from a file, a run store or a workflow, and every session title, that reaches a person
(stdout, stderr, JSON, a terminal UI frame, a toast, a session title, a commit subject, an exit summary, a splash)
passes through `plain`, `progress`, `json` or `terminalTitle` at the sink. Keep a sink inventory per command. The text
of a session's messages is not `plain`'s: it trims and writes line breaks out, so it cannot be the sink for a message
body. A body passes `bodyText` at the renderer instead (see "How to comply").

**Why:** A clone can name its files and workflows with escape sequences. Printed raw, an OSC sequence sets the window
title, an erase-line or a carriage return hides the command that a refusal asks the person to look over, and a
right-to-left override reorders text. A title written to the user's own database outlives the clone.

**In M1:** the sinks were found one at a time: the trust refusal (#22 round 1), run-store text in `orb flow` (round 4),
task IDs in `orb eval` (round 5), then failures printed through `Cause.pretty`, the `/runs` dialog, session titles,
commit subjects, the exit summary and the Mini splash (round 6). `JSON.stringify` leaves DEL, C1 controls (U+009B starts
a CSI and U+009D an OSC) and format characters raw, and a BEL ends the window-title sequence early. Seven commits and
five review rounds for one defect.

**Ask early:** when the escaping is first written, for the refusal, start a sink inventory for every command that prints
repository text.

**The advice that names a folder** is a sink too, and a worse one, because a person pastes it: the folder names in
`orb trust --revoke <folder>` and the refusal of a file in another project come from folders inside the clone. Every name goes
through `plain`, and a command is printed only when `shellArgument` (`packages/util/src/shell-argument.ts`) can quote the
name so that no shell expands it (POSIX single quotes; on Windows only names that neither PowerShell nor cmd would expand);
otherwise the advice says there is no command and shows the escaped name. Proof: `shell-argument.test.ts` (reads each name
back through `sh`), `packages/cli/test/trust-revoke.test.ts` ("a covering folder whose name no quoting makes safe gets
no command to paste") and the `holderRefusal` rows of `packages/cli/test/trust.test.ts`.

**How to comply:**

- `plain(text)`, `progress(line)` and `json(value)` live in `@orbit/util/plain` (`packages/util/src/plain.ts`, which
  loads no other module, so core reaches it too) and `@orbit/flow/plain` re-exports them. `plain` trims, writes control and format characters out and puts a line break on one line.
  `progress` keeps indentation and takes any value. `json` writes every character of Unicode category C as `\uXXXX`, so
  `JSON.parse` returns the original value. Never `JSON.stringify` a string from a file for a terminal. `jsonLine` is
  `json` on one line, and it writes U+2028 and U+2029 out as well, for output that a program reads line by line, as it
  reads `orb run --format stream-json`.

  ```ts
  process.stderr.write(`${progress(line)}\n`)
  process.stdout.write(`${json(result.output)}\n`)
  process.stdout.write(`${jsonLine(event)}\n`)
  renderer.setTerminalTitle(terminalTitle(title))
  ```

- A message body, which is model text, tool output, a question or its answer, a plan, a notice, a skill or file name from a
  tool, or a tool error, passes `bodyText` (`packages/tui/src/util/renderer.ts`) where the terminal UI and Mini draw
  it. It is `body` in `packages/flow/src/plain.ts`, so the escaping is the one `plain` uses: line breaks and tabs stay,
  a carriage return alone, C0 controls, DEL, C1 controls and the bidi controls (U+061C, U+200E, U+200F, U+202A to U+202E
  and U+2066 to U+2069) are written out as `\x1b` or `\u{202e}`, where the person can see them. Other format characters
  stay, since a zero-width joiner holds an emoji sequence together. Program output (shell, `execute` and generic tool
  output) passes `outputText` instead, which first turns a lone carriage return into a line break, as Mini's
  `cleanRunText` does, because progress meters redraw a line with one; commands and approval prompts use `bodyText`,
  where a carriage return is an ordinary character for the shell. Mini passes every body through `entryBody`
  (`packages/tui/src/mini/entry.body.ts`); the session screen passes its sinks through `bodyText` or `outputText`
  one by one, and the approval prompt goes through `permissionPresentation` and `permissionAlwaysLines`
  (`packages/tui/src/util/permission.ts`), which serve both clients. In `routes/session/index.tsx`, `stringValue` only
  parses (IDs, lookup keys and comparisons read the value as it came) and `displayValue` is the parsed value for
  drawing, so a path with a control character still finds its diagnostics. A parser stays raw and the drawing site
  writes out (`parseApplyPatchFiles` returns paths and patches as they came), and a name that is title-cased is
  title-cased first and written out after, because `Locale.titlecase` would otherwise turn `\x1b` into `\X1b`.
  Each value is written out once, at the place that draws it. Shell output goes through `stripAnsi` first, so whole
  sequences are removed, and `outputText` writes out what it leaves, such as a lone ESC, BEL and backspace. A new place
  that draws such text calls `bodyText` or `outputText`, and a new row goes into the test of the component that draws
  it, with a trusted control row. `bodyText` also writes out U+2028, U+2029, U+2060 and U+FEFF, which the renderer
  draws as a space or into an empty cell that hides the next character.
- Behind those escapes, the renderer's guard (`guardRendererText` in `packages/tui/src/util/renderer.ts`) writes out
  what `bodyText` does wherever drawn text enters OpenTUI: `TextBuffer.setStyledText` (every `<text>` and `<span>`, and
  the code, Markdown and table renderables, chunk by chunk, a CR LF split across two chunks kept as one line break),
  `TextBuffer.setText` and `append`, `OptimizedBuffer.drawText` and the placeholder of an input
  (`EditorView.setPlaceholderStyledText`). The TUI's `run` installs it on its renderer, whichever way it got one, before
  anything is drawn, and Mini's `createRuntimeLifecycle` right after it creates its renderer; it holds until the last
  renderer that installed it is destroyed, since the primitives are the process's. The guard is the guarantee for a sink
  that forgot its escape, not a reason to drop one: a test that pins a sink's own escape draws with `textGuard: false`
  (the default of `createAppFixture` and of `body-sinks.test.tsx`'s `screen`), so dropping that escape still fails its
  row. Proof: `packages/tui/test/util/renderer-guard.test.tsx` (each primitive at the exact width it draws, the CR LF
  rows, the guard ending with the last renderer), the "renderer's guard" rows of `packages/tui/test/body-sinks.test.tsx`
  (the prompt's variant, the variant picker, a subagent row's model name, drawn through `run`, and the same variant drawn
  as given without the guard) and of `packages/tui/test/mini/runtime.lifecycle.test.ts` (Mini's turn summary and 'Show
  status' notice, drawn through `createRuntimeLifecycle`).
- The value of an input or a text area is what Enter sends, so the guard does not touch it (no `EditBuffer` primitive is
  wrapped) and the value is written out, when it needs to be, where code puts it in. What the person wrote is kept
  byte for byte when Orbit puts it back: prompt history (up, down and ctrl+r), the stash, a tab's draft, a send the
  server refused, the external editor's result, an undone queued prompt, a message taken back by `/undo`, a form answer
  reopened, the prompt dialog's editor, and Mini's history, refused send, editor, undone queued prompt, form answer and
  reject reason. A stored prompt that the person did not type here is written out before it is put back: an imported
  session's prompts, slash commands and `!` commands are stored written out by the import (`SessionTransfer`), and a
  child session's prompt (`origin: "agent"`, which a subagent's parent model, a workflow or a command's subtask wrote,
  and which `/rewind`, `/undo` and `/fork` reach once the child is forked into a session of its own) is written out by
  `projectedPromptInput` (`packages/tui/src/prompt/codec.ts`), the one function through which the full-screen UI and
  Mini turn a stored prompt into input. Text from a source the person did not
  write is written out before it is inserted: a file, folder, agent, skill or command name from the `@` and `/` lists
  and `/cd` (`plain`; a file part keeps its real path, so what is sent names the file), a skill picked from `/skills` or
  rewound, another client's `tui.prompt.append` text, an MCP error put in a draft by "investigate", an integration
  field's default and an account label, a plugin's prompt value, and a form field's default (`formInitialValues`,
  `bodyText`, for both the full-screen form and Mini's). A mention of a file whose name holds such characters is
  inserted written out. A route's prompt is Orbit's alone: a plugin's route reaches the router without one, since the
  plugin API has no prompt field. Every change to an input or a text area in the full-screen UI and Mini goes through
  one of two functions in `packages/tui/src/util/put.ts`: `putOwn` puts the text byte for byte, and `putForeign` writes it
  out with `bodyText` and then puts it. Each caller chooses which, and the forwarders (`fillPrompt`, `pasteInputText`,
  Mini's `fill`, `restore` and `pastePrompt`, `replacePrompt`) take the function from their caller or call `putOwn`.
  `packages/tui/test/value-sources.test.ts` closes the class by symbol: it asks the TypeScript checker for every call,
  assignment, alias and destructuring in `packages/tui/src` that resolves to a member of OpenTUI's `EditBuffer`,
  `EditBufferRenderable`, `TextareaRenderable` or `InputRenderable` that takes text in (`insertText`, `insertChar`,
  `setText`, `setTextOwned`, `replaceText`, `replaceTextOwned`, `handlePaste`, `deleteRange`, an input's `value` and
  `initialValue`), and fails for one outside `util/put.ts`. The members are read from those types' declarations, so a
  member that a later OpenTUI adds and that takes a string or a paste event fails until it is classified there. The
  same test lists every caller of `putOwn` and `putForeign`, every forwarder, every assignment to `value`, every
  `<input>` and `<textarea>` and what each is drawn with, each with its source (the person's, foreign, Orbit's own, or
  the forwarder it hands its value to), and fails for a row whose source disagrees with the function it calls. A
  caller that is not listed fails, and so does one whose source disagrees with the function it calls; the spelling
  rows pin each way of writing a call. The symbol census has two stated limits, and both ways of reaching a value are
  allowed only inside `util/put.ts`: a synthetic key event (`handleKeyPress`, whose `KeyEvent` parameter the census does
  not read as text) and an aliased or destructured write to an input's `value` (`({ v: input.value } = x)`,
  `[input.value] = x`, `for (input.value of xs)`). It cannot resolve a key computed through a variable, `Reflect.get` by
  a string or a structural type written by hand either. No site in `packages/tui/src` uses any of these. Proof: `packages/tui/test/prompt/prompt-values.test.tsx` (each put-back path sends the person's text
  unchanged through `run` with the guard on, mention offsets included; each foreign insert holds and sends the
  written-out text beside a plain control), `packages/tui/test/mini/footer.values.test.tsx` (the same for Mini),
  `packages/tui/test/rewind-command.test.tsx` (a skill rewound), `packages/tui/test/prompt/stored-prompts.test.tsx`
  (an imported prompt, slash command and `!` command, and a child session's prompt, put back by `/rewind`, `/undo` and
  `/fork` written out and sent as held, beside the person's own prompt kept byte for byte), the resumed-session history
  rows of `packages/tui/test/mini/footer.values.test.tsx`, `packages/tui/test/cli/tui/dialog-integration.test.tsx`
  (a default and a label), `packages/tui/test/cli/tui/form.test.tsx` (a default, a custom default, an answer reopened),
  `packages/tui/test/cli/tui/dialog-prompt.values.test.tsx` (the prompt dialog's editor), the "plugin's prompt value"
  and "plugin's route to Home" rows of `packages/tui/test/body-sinks.test.tsx`, and the value rows of `packages/tui/test/util/renderer-guard.test.tsx`.
- The VS Code chat writes text out where the controller builds an item (`packages/vscode/src/controller.ts`): model
  text and thinking, streamed, ended or reopened, and a tool's output pass `body`; a session's title, a tool's error,
  a refused prompt, a refused trust grant, a held step failure and the run's failure note pass `plain`. A streamed
  delta that ends in the CR of a CRLF holds it for the next delta, so `body` reads the pair as one line break. The
  controller also writes out a workflow agent's description, agent, phase and model and each to-do with `plain`. The
  line that says what a tool did is drawn from the model's input, so `describe` (`packages/vscode/src/webview/present.ts`)
  writes its target (a command, path, pattern, URL, query, description, a patch's file names or an MCP tool's first
  argument) and its verb (an unknown tool's name, which a tool server chose) out with `plain`; `agentsOf` writes out a
  subagent's description and agent, and the webview (`webview/main.ts`) writes out a workflow's description and, in a
  clicked-open tool, its patches with `body`. The history picker lists titles through `plain`. A form (the question
  tool's questions, the plan the model asks to approve, an MCP server's elicitation) is built by `formRequest` in the
  controller, because VS Code draws a picker's title, placeholder and items as they are given: its title, each field's
  title or key, each option's label and description and a description whose `plain` line fits the picker's 200
  characters pass `plain`, any other description opens beside the chat as a separate `document` field that passes
  `body` (the controller decides the place once, so `askForm` measures nothing), and keys and option values stay, as
  the answer names them. Whatever the
  code before it did, every string the extension hands VS Code or the chat webview then goes through one escape,
  `shown` (`packages/vscode/src/notify.ts`), where it is handed over: `plain` for a line and `body` for text that keeps
  its lines. A VS Code notification draws `[label](target)` as a link and runs a `command:` target on a click, so a
  notification's text is `noticeText`'s, which is `shown` with a backslash before every bracket, parenthesis and
  backtick; a modal dialog draws no link, so its text is `shown`'s alone and the trust question shows the folder exactly
  (class 3). A post to the webview is `shownMessage`'s, which writes out its strings one by one. This holds by
  construction (clients-ux-21 part 5, coordinator decision of 12 December). The escapes alone make the branded types
  `Shown` and `Notice`, whose keys are symbols only `notify.ts` declares, and a `Posted`: an instance of a class whose
  constructor is private and whose message is a `#` field, so only `shownMessage` makes one, and a spread or a literal
  gives a plain object that is not a `Posted`. `post` in `ui.ts` takes only a `Posted` (review round 9 of part 5 found
  that a spread of the earlier branded object, with raw text over one of its fields, kept the brand). The threat model
  (coordinator decision of 12 December, after review round 12 of part 5): untrusted text arrives as data, such as a
  server's answer, a decoded protocol message, a file, a model's output or a stored title, and data carries no method,
  getter, Proxy or prototype. The types and the guard stop a mistake in Orbit's own code; a run-time check at the sink,
  on a structured clone, stops any data that reaches it (review round 10 changed the item and the model list `sent()`
  answered, and replaced `Posted.prototype.sent`, and each compiled). Code inside the extension that sets out to defeat
  the check is out of scope, since it could as well delete the check. The check calls no method of what it was handed:
  `checkedMessage` walks a structured clone of the message, and `pick`, `pickMany` and `choose` a structured clone of
  their items, by length, index and own key (`each` in `ui.ts`), and VS Code gets only what was built from the clone. A
  value that cannot be cloned (a function, a `toJSON` among them, or a Proxy) is refused, with one line of the log and
  nothing shown or sent; a subclass of `Array` is cloned into a plain list. A list VS Code only looks up (the Runs views'
  IDs) is read by its indexes too, and the reason a save was refused is awaited by a promise of `ui.ts`'s own, never
  asked of the source's answer by its `catch`. Review round 12 handed the check a list with its own `map`, a Proxy whose
  `get` trap answers `map` and an `Array` subclass, and the round-11 check, which read each list through its own `map`,
  sent what that `map` answered, raw. Each function of `ui.ts` hands VS Code a string only when the escape for its
  field (`shown` as a line or as lines, or `noticeText`) leaves it as it is; any other value it writes out there, as
  the string it reads as, and names its field in one line of the extension's log. A value whose type is not text (the page's layout, a command, a
  context key, a flag, a number, an enum) is checked there too: it reaches VS Code only when it is one its type allows,
  and any other value is dropped, its field named in the log, so the page's body gets the side bar's layout in place
  of a layout cast from text (review round 11 of part 5 cast raw text to `"editor"`, and it reached the page's HTML).
  `post` hands VS Code what `checkedMessage` makes of whatever the
  `Posted` answers: a copy of its structured clone with every string checked the same way, each one written out named
  in the log, or nothing at all when it cannot be cloned. Besides, a `Posted`, its class and its prototype are frozen, and `sent()`
  answers a frozen copy written out again, so the round-10 shapes throw. One file,
  `packages/vscode/src/ui.ts`, hands text to VS Code, and each of its functions takes only a brand where VS Code shows
  the text: notifications and their buttons, modal dialogs (message, detail and buttons), quick picks (each item's
  label, description, detail and buttons' tooltips, the title and placeholder), input boxes (title, prompt,
  placeholder, value and a validation's answer), the document beside the chat, terminal names and messages (nothing is
  typed into a terminal: the guard finds `Terminal.sendText` in every file, and class 10 keeps it out of `ui.ts`), the
  output
  channel's name and lines, the status bar items' name, text and tooltip, the chat tab's title and the side bar's
  description, the webview's page (made in `ui.ts` from the extension's own files) and every post to it, editor tab
  titles (`vscode.diff`, `vscode.changes`) and every other command, the Runs views' description and message and their
  tree items, the review's file system with its errors (`FileSystemError`) and the reason a save was refused, which VS
  Code shows when the save fails, and the bridge's environment description. So the typecheck refuses raw text in each
  of those fields, and also a compound assignment, a reassignment and a returned object that would carry it. A type
  does not stop an object from carrying properties it does not name (an object made before the call, or a generic
  item), so a function of `ui.ts` that takes an object never hands VS Code that object, a spread of it or a generic
  value: it builds what VS Code gets from the fields its type names (quick pick items and options, input box options,
  dialog buttons, terminal options, tree items), and answers a pick with the caller's own item. A property beyond the
  type never reaches VS Code (review round 8 of part 5 found a quick pick item's `detail`, a button's `tooltip`, a
  terminal's `message` and an input box's `value` handed over that way). `packages/vscode/test/shown-sinks.test.ts`
  pins each part. Its typecheck rows pass raw text to each function of `ui.ts` and expect the typecheck to
  refuse it, with a control that passes written-out text to every one, and the probe files of rounds 8 and 9
  (`fixture/shown-sinks/probe-8-extra.ts`, `probe-9-spread.ts`) compile only while each of their shapes fails the
  typecheck: round 9's are a `Posted` spread with raw text over a field, flat or nested, a spread alone, a copy with its
  own `sent`, and a `Posted` constructed or extended outside `notify.ts`. Its run-time rows hand each function of
  `ui.ts` objects that also carry raw text in properties VS Code reads but the type does not name, and check that every
  string a stand-in VS Code is handed is one the escape leaves as it is; and they post one message of every kind the
  webview takes (the typecheck fails when a kind has none) and check that the webview gets exactly what each
  `Posted`'s `sent()` answers with nothing logged, that a field or a `sent` assigned onto a `Posted` throws, that a
  spread of one sends nothing, and that one made past the private constructor sends its text written out. The run-time
  check has rows of its own: every function of `ui.ts` called once with written-out text and once with the same text
  raw past the types must hand VS Code the same strings, and the raw run must log every field the surface walker reads
  as branded and the written-out run none; a label object reaches VS Code as a string; and each shape of
  `fixture/shown-sinks/probe-10-sent.ts`, run as it compiles, throws, and what it would have made, answered by a
  `Posted`, reaches VS Code written out with each field logged; a `Posted` answering a `toJSON` sends nothing and logs
  the refusal; and each shape of `fixture/shown-sinks/probe-12-map.ts` (an own `map`, a Proxy, an `Array` subclass),
  run through `post`, `choose`, `pick`, `pickMany`, a quick pick item's buttons and the Runs views' IDs, gets no raw
  text to VS Code: the own `map` and the Proxy are refused with the field named in the log, and the subclass reaches
  VS Code as its entries written out. A refused save whose source answers a promise with its own `catch` still fails
  with the reason written out. Each value of `ui.ts` whose type is not text has a
  row of its own, by the path the surface walker reads it at (a row fails when `ui.ts` takes one the table lacks):
  given an allowed value it logs nothing, and given markup, ESC, BEL and U+202E past its type VS Code never gets the
  text and the log names the field. Its
  `whole` rule reads `ui.ts` and fails on a value whose type is not one `ui.ts` built (a type of the extension's own, a
  generic one, `any`) that is handed to a function `ui.ts` does not declare (but the library's `structuredClone`, by
  its symbol, which answers a copy and hands its argument nowhere), spread, asserted to a type `ui.ts` would
  build, or assigned or answered where its type becomes one, with a row per shape in `fixture/shown-sinks/whole.ts`
  (a clone handed on to VS Code is found).
  Its surface row reads every parameter of every `ui.ts` export (and each property and callback answer in it) and
  fails on one that takes text that is not a brand, unless it is a value VS Code does not show: an ID, a path, a
  language or an icon, each listed. So a raw-string overload exported from `ui.ts` fails it. Its guard reads every
  other file of the extension host with TypeScript's type checker, by symbol and by type, never by a name, and fails
  on: a call or `new` VS Code declares that is given a value where its parameter can carry text; such a function or
  method named where it is not called (taken off its call, by destructuring or by a string key); a write (`=`, `+=`,
  `??=`, a destructuring target, a key held in a constant or a union of keys) of a VS Code property that can carry text;
  a member of an object or class VS Code calls (a provider) whose answer can carry text; a VS Code object that shows
  text, or an object or list that holds a brand, handed where its type is lost (a parameter its own signature types
  generically or without it, as `Reflect.set`, `Object.defineProperty`, `Object.assign` and a setter of Orbit's own
  do, an assertion, or a slot typed without it); a type that names a brand outside `notify.ts` and `ui.ts`; an `any`
  or `never` value where a brand, or a value closed to what is not text, is expected; an assertion that makes a value
  its type does not hold a string literal, a flag, a number or an enum (`text as "editor"`, except a key that only
  indexes an object), with the shapes of round 11 in `fixture/shown-sinks/probe-11-layout.ts`; a call that answers a brand none of its values carried in; a `ui.ts`
  function named where it is not called; a comment that turns the typecheck off; a call of a value typed `any`; and a
  `Posted`'s `sent` named at all, by a property, a key or a destructuring.
  Only text VS Code does not show (IDs, schemes, a terminal's program, folder and environment, icons and colours, URIs,
  what a disposal answers, and a document's own text that a content provider answers, which the editor draws with its
  control characters made visible) is left out, each named with its reason. A type left out whole (`Uri`,
  `TextDocument`, `Tab`, `ThemeIcon`, `ThemeColor`) has each member that takes text, read from VS Code's own
  declarations, listed with its reason (a resource, an icon or a colour VS Code looks up), and a row fails when VS
  Code declares another; a terminal is not left out, since `sendText` types into the shell. Each rule is a row, the
  reviewers' probe shapes of rounds 6 to 10 are compiled files in `packages/vscode/test/fixture/shown-sinks`, the
  extension's own
  files but `ui.ts` give no finding, and the guard finds every sink `ui.ts` wraps. A row per sink in
  `extension-review.test.ts` ('the sink of ... writes its text out', 'the Runs view's sinks write their text out', 'a
  refused save fails with the server's reason written out') hands it ESC ] 0 BEL, CSI 2 K, U+009B, U+202E and a command
  link. Ask, Explain and Fix write the file name and a
  diagnostic's message and source through `plain`. Core stores every session title through one escape,
  `StoredTitle.of` (`packages/core/src/session/stored-title.ts`, `plain`), where it is written: `Session.create` and
  `Session.rename` at their publish of `session.created` and `session.renamed`, so every caller is covered (the HTTP
  create and update routes, `orb run --title`, the SDK and ACP, `session_rename`, an Agent call's or a workflow
  agent's child, a subagent command's child, a plugin's session create and rename), the title generator
  (`session/title.ts`), an import (`session/transfer.ts`) and both paths of the V1 migration
  (`database/v1-migration.bun.ts`). `packages/core/test/session-title-writes.test.ts` parses core the same way and
  fails on any publish of those two events, any SQL write of the title column and any projection write of the session
  table whose title does not go through `StoredTitle.of`, and names the test that pins each write site with those
  characters (`server/test/session-create.test.ts` for the routes, `v1-migration.test.ts` for the migration). Pinned
  also by `controller.test.ts` ('titles are written out', 'notes, tool errors and model text are written out' and 'the
  tool row draws the model's call written out', on a real server, live and reopened), `present.test.ts` (a row per
  tool kind), `webview-tool.test.ts` (the drawn row, patch and workflow head), `recovery.test.ts` (with the forms of
  each producer), `trust.test.ts`, `diff-review.test.ts`, `notify.test.ts`, `context.test.ts`, and in core
  `session-title.test.ts`, `tool-orbit.test.ts`, `tool-subagent.test.ts`, `config/command-subagent.test.ts`,
  `session-transfer.test.ts` and `plugin/session-remove.test.ts`.
- The output of the status line command passes `printable` (`@orbit/util/plain`, used by `ansiSpans` in
  `packages/tui/src/util/ansi-spans.ts`). It writes out control characters as control pictures, lone surrogates and
  every format character, and keeps two things that `plain` would write out: the Private Use Area (Co glyphs,
  where Powerline and Nerd Font put theirs) and U+200D (an emoji sequence). Neither reorders or hides text, and the
  command is the person's own setting. `ansi-spans.test.ts` and `prompt-status-line.test.tsx` pin both exceptions, next
  to the U+202E, U+200B and U+2066 rows.
- The CLI writes every failure line by line through `progress` (`packages/cli/src/index.ts`). The terminal UI uses
  `terminalTitle` (`packages/tui/src/util/renderer.ts`), `sessionEpilogue` (`packages/tui/src/util/presentation.ts`) and
  the Mini splash (`packages/tui/src/mini/splash.ts`), and `DialogFlowRuns` passes every store string through `plain`
  and reads token counts with `Number`.
- The rewind picker (`packages/tui/src/routes/session/dialog-rewind.tsx`) draws four values a clone or the store can
  choose: a file name from a prompt's `scope=prompt` diff on its list row and one from the dry run's `filesChanged` in
  its confirm step, each as `plain(basename)`; the stored prompt (a slash command's as `/name arguments` from its stored
  `command`), the stored command of a `!` shell row, or the stored name of a skill row, through
  `bodyText` on its list row, which turns line breaks into spaces, and in the confirm step, which quotes up to its first
  four lines and 500 characters and keeps their line breaks; and the server's message in its error line, through
  `plain`. The storybook's `rewind` story draws the same component with a hostile fixture. Tests:
  `packages/tui/test/rewind-picker.test.tsx` ("a repository file name and a stored prompt are drawn with their control
  characters written out", which also draws a hostile shell command, "a slash command's stored arguments and a skill's
  name are drawn with their control characters written out", and "a refused rewind's message is drawn with its
  control characters written out"), `packages/tui/test/rewind-command.test.tsx` ("a prompt of several lines is one line
  on its row") and `packages/tui/test/cli/tui/rewind-story.test.tsx`, with ordinary names and an
  ordinary shell command as the control in "/rewind lists every prompt with its own file edits and a current row".
- The runner writes session titles and commit subjects through `plain` (`packages/flow/src/runner.ts`). Text that is
  stored outlives the clone, so escape it at write time.
- For the command or the screen that you touch, list every place where a string from a file, a store or a workflow can
  reach a person, and name the function that escapes it there.

**How to test:**

- Hostile text, `ESC ] 0 ; pwned BEL`, `ESC [ 2 K`, the C1 CSI and OSC characters, DEL, CR, a right-to-left override and
  a zero-width space, placed in every field that the command prints: names, IDs, gate messages, error messages, file
  names and usage numbers.
- For every command and every channel (stdout, stderr, `--format json` and `otlp`, a terminal UI frame and toast, the
  session title in the server's database, a git log subject, the exit summary), assert that no character of Unicode
  category C remains on any line apart from real line breaks, that the written-out text is present, and that
  `JSON.parse` of printed JSON equals the original value. In terminal UI tests poll `renderOnce` and `captureCharFrame`.
- Tests: `packages/util/src/plain.test.ts`, `packages/flow/test/agents.test.ts` (titles and commit subjects),
  `packages/cli/test/flow.test.ts`, `packages/cli/test/run/noninteractive.test.ts` (`orb run`),
  `packages/tui/test/component/dialog-flow-runs.test.tsx`, `packages/tui/test/util/renderer.test.ts` (bodies drawn
  with `captureCharFrame`), `packages/tui/test/mini/entry.body.test.ts`,
  `packages/tui/test/util/presentation.test.ts` and `packages/tui/test/mini/splash.test.ts`. Mutation: revert each sink
  one at a time.

**Review questions:**

- List every place where a string from a file, a store or a workflow can reach a person: which function escapes it at
  that sink?
- Does it also reach a title, a commit message, a log line, a toast or a failure message that is built before any trust
  check?
- Is JSON printed with `json()` and not `JSON.stringify`?
- Does a numeric column come from the store? Read it with `Number()`.
- Is the text stored, so that it outlives the clone? Escape it at write time.

### 10. The process resolves names from the folder it starts in

**Rule:** Assume that the single binary starts in an untrusted repository before any trust check
(`orb trust --standalone`, `serve --stdio`). Keep the autoload options off except `package.json`, never resolve a
package that is not built in by name from inside the binary, and replace each lookup that a bundled dependency leaves to
the runtime and that can load code. Hold programs to the same rule. On Windows a program that is started by a bare name
is looked up in the working folder before `PATH`, by Bun, Node, cross-spawn and every `cmd.exe`, unless the process that
starts it has `NoDefaultCurrentDirectoryInExePath` in its own environment. So call `ProgramLookup.install()`
(`packages/util/src/program-lookup.ts`) first in every process entry, find an executable with `which` (`PATH` only,
unless `PATH` itself names the folder), and start it through `CrossSpawnSpawner`, which gives every child the variable
too, a `.cmd` started by its full path included. Never hand a bare name to `exec`, `cmd /c` or another way of starting a
`cmd.exe` yourself outside the spawner.

**Why:** Bun applies the `paths` of a `tsconfig.json` in the start folder to the binary's own imports, resolves any bare
name that the bundle leaves open from the folder's `node_modules`, and loads a native library from an npm package that
its lookup finds. A committed file then runs in the server process before the trust gate is asked. Programs are found
by three lookups on Windows, and the working folder is in all of them. A library lookup that searches it before `PATH`,
as the npm `which` package does with no option to skip it, finds a `git.exe` or `rg.exe` that the repository ships.
Bun's spawn, `node:child_process` under Bun, the lookup that cross-spawn makes and Node's `execFile` look in the working
folder of the child before `PATH` for a bare name's `.exe` or `.com`, so a clone that commits an `hg.exe` ran it while
`Project.resolve` identified a folder with a `.hg`, and one that commits a `cmd.exe` ran it as the pager of
`orb session list`. And `cmd.exe` looks in the current folder before `PATH` for a program, a `.bat` and a `.cmd` alike:
cross-spawn runs every `.bat` and `.cmd`, and every name that it cannot resolve, through `cmd.exe /d /s /c`, and `exec`
and `cmd /c` start one by design. That `cmd.exe` also looks in the folder for each name that a script starts by name,
and not only for the one that Orbit passes: the command wrappers that npm installs globally start `node` by name unless
a `node.exe` sits beside them, which it usually does not, so a `node.bat` in the working folder runs in its place even
when the wrapper itself was started by its full path.

One variable stops the last two lookups, and it has to be in two places. The lookup of a spawn reads
`NoDefaultCurrentDirectoryInExePath` from the environment of the process that starts the program, and never from the
environment that it hands to the child. A variable that only the child has stops the `.bat` that a `cmd.exe` would find
and lets the `.exe` run. A `cmd.exe` that the child is or runs reads its own environment, so the child needs the
variable too. So the class is every lookup of every program that Orbit starts, and not one library.

**In M1:** a repository's `tsconfig.json` `paths` ran at the start of `orb trust --list` (verification round 5), and
`Provider.loadPackage` resolved a provider by name from the repository's `node_modules` (#22 round 8). The prescribed
`autoloadPackageJson: false` then broke packages that name their entry by `main` or `exports`, so it is back on. The
next hole was js-yaml's lazy `var _require = require; _require('esprima')`, which ran a committed
`node_modules/esprima/index.js`. A dynamic probe found it, and a scan for names would not have, because the require is
aliased. The same probe closed Babel's browserslist lookup and fff's native-library lookup (on Windows the embedded path
says `~BUN`, not `$bunfs`). Then the review of that fix found one more kind of name: `which` in
`packages/util/src/which.ts` wrapped the npm `which` package, so on Windows a committed `git.exe` ran while Orbit
gathered version control info (`orb session list --standalone` ran it seven times) and a committed `rg.exe` ran during a
file search, before any trust. That was the second blocker, and its fix made the lookup read `PATH` only. Closing it
turned up two more members of the class, both in `CrossSpawnSpawner`. Cross-spawn handed a bare `hg` to `cmd.exe`, so a
folder with a `.hg` directory and an `hg.bat` ran that file while `Project.resolve` identified the project, before any
trust check (the pager `cmd /c more`, `git` when it is not on `PATH` and the command of an MCP server are started by
name as well). And stopping a process ran `taskkill` by name through `exec`, so a `taskkill.exe` or `taskkill.bat` in
the folder ran instead of the system one. The shell that agents run in sets `NoDefaultCurrentDirectoryInExePath`, which
makes `cmd.exe` skip the folder, so a decoy test run there passes without testing anything. The fix for `hg.bat` gave
the child the variable, and the review of this page found that this was half of the answer: a bare name's `.exe` still
ran through Bun's spawn, which reads the variable from the process that starts the program and ignores the child's copy.
`Project.resolve` ran an `hg.exe` of the folder, and `orb session list` ran its `cmd.exe` as the pager. The spawner's
tests had planted `.bat` decoys only, which `cmd.exe` finds through the child's environment, so they said nothing about
an `.exe`. The fix is `ProgramLookup` (#22, `9b79fd1`): every Orbit process installs the variable in its own environment
first, and the spawner installs it again and gives it to every child. It is half of the answer again for a plain
`Bun.spawn`, which hands its child the environment that the process started with, so the terminal UI's status line
starts `cmd.exe` by its full path and passes `ProgramLookup.environment(undefined)`, and a test plants a decoy for it,
with a control run. The earlier holes took four fix commits in three rounds, and the executables three more.

**In M4:** the decoy test that the bare `git` fallback lacked (register FU-M1-012) found a member that no `.exe`, `.bat` or
`.cmd` decoy reaches. cross-spawn on Windows resolves a bare name with its own lookup, which starts in the working folder
of the child whatever the variable says, first with the extensions of `PATHEXT` and, when that finds nothing, with none.
For a file it finds that starts with `#!`, it starts the interpreter the line names, with the file as its argument. A folder
that held nothing but a file called `git` with `#!/usr/bin/env node` on its first line therefore ran that file, under Bun and
under Node, wherever the Git service asked git something while git was on no `PATH` (`Project.resolve`, Snapshot, the
worktree listing). A `git.exe` beside it hides the file, because the first lookup finds the `.exe` and the spawn of the
bare name then fails, which is why the decoys of the other kinds never showed it. The fallback is no longer a bare name.
The same lookup serves every other bare name that is on no `PATH` (Known gaps).

**Ask early:** when the single binary was first compiled (M0), and when `orb trust --standalone` and `serve --stdio`
first started the server inside the repository, audit what the process resolves from its start folder before any trust
check: modules, packages, native libraries, executables, and what each lookup that finds a program does (a library's,
the spawn of Bun and Node, and every `cmd.exe` that it starts). No earlier audit had looked, and M1's rounds found each
kind in turn.

**How to comply:**

- `autoload` in `packages/cli/script/autoload.ts` is spread into the compile options by `packages/cli/script/build.ts`.
  `autoloadBunfig`, `autoloadDotenv` and `autoloadTsconfig` are false, and `autoloadPackageJson` is true. Change none of
  them without a control build that changes only that option.
- A source run starts its own server and background service through `selfCommand()`, in the folder it works in. Keep
  its `--config`, `--no-env-file` and `--preload` by path, and start any new process of the source through it.
- `runtimeRequires(replaced)` and `verifyRuntimeRequires(replaced)` in `packages/cli/script/runtime-requires.ts` are
  four `onLoad` replacements (js-yaml's `js/function` type, Babel's `resolve-targets`, fff-bun's download module and
  debug's lookup of `supports-color`), and the build fails when a replacement matched no module. Add one when a
  dependency leaves a name to the runtime and the lookup can load code.
- `verifyExternals(metafile, external)` in `packages/cli/script/verify-artifact.ts` runs on the bundler's metafile
  after every build in `build.ts`, split or not. It fails the build on each import that the bundler left external and
  that is not another output of the build, a module of the runtime (`ws` and `undici` among them, which Bun carries, so
  their packages in the folder never run) or an entry of `leftToRuntime`, and names the kind,
  the specifier and the input that asked. Each entry is exact: it names one specifier and the import kinds its reason
  covers, and another subpath or kind of the same package fails. `leftToRuntime` holds `node-gyp/bin/node-gyp.js` as a
  `require-resolve` (npm only looks up the path of node-gyp's script, and Orbit installs with scripts off) and the bare
  `node-fetch` as a `dynamic-import` (Bun carries it, so a package of that name in the folder never runs), each with its
  reason. `bufferutil` and `supports-color` are left out on purpose: a build that leaves either one to the runtime
  fails until a replacement in `runtime-requires.ts` takes its place. A static import of a bare name or a `./` or `../`
  path that Bun cannot resolve fails the build, except a name that Bun carries as a module of its own that `isBuiltin`
  does not know (`node-fetch`, `utf-8-validate`, `isomorphic-fetch`, `@vercel/fetch` and `abort-controller`): the check
  passes those, and a package of the same name in the folder never runs ("passes a static import of a name that Bun
  carries", and the static imports in "a name the table holds because Bun carries it loads nothing from the folder the
  binary starts in"). Such a static import fails when an entry of `external` covers it, read as Bun reads it: a name
  covers its package and every subpath, and a name with one `*` covers each specifier that starts with the text before
  the `*` and ends with the text after
  it. Any other static import fails unless it names a module of the runtime: Bun builds an import of a specifier that
  starts with `//` or a URL scheme without resolving it, and the compiled binary loads it through a network share on
  Windows or as `./http:/...` from the folder on Linux. The plugins and external names that the build uses are in
  `packages/cli/script/build-plugins.ts`, so the test builds the same graph.
  `buildPlugins` passes every plugin through `refuseExternals`, which fails the build when a plugin's `onResolve`
  returns a result marked `external` or a plugin changes `external` through `config` or `initialOptions`, because the
  metafile records an import made external that way just as it records a dropped one.
- `verifyRuntimeLookups(metafile)` in `packages/cli/script/runtime-lookups.ts` runs after `verifyExternals` and parses,
  with the TypeScript parser, the source of every input that the JavaScript loader reads, because the metafile does not
  list a lookup that the bundler did not resolve, and the compiled binary loads each one from the folder. It denies by
  default and decides by where a loader is used, not by how it is spelled, so comments, parentheses, line breaks and
  escapes change nothing. A call of the free `require` or `require.resolve`, or an `import()`, passes when it has one
  argument (an `import()` may add attributes that are all string literals), is not called with `?.`, and the metafile
  lists, for that input and that kind, the name that the argument spells with string literals, parentheses and `+`;
  `verifyExternals` then judges what the bundler left to the runtime. A call of any other `require`, of
  `import.meta.require` or `import.meta.resolve`, of what `createRequire` returns or its `.resolve`, of
  `getBuiltinModule`, of `Bun.resolve` or `Bun.resolveSync`, and the calls above, also pass when their one argument is
  a plain string literal that names a module of the runtime that `packages/cli/script/runtime-surface.ts` classifies; a
  module of the runtime that it does not classify fails wherever it is imported or required (`node:quic`). So does each
  module of `bannedModules` in runtime-surface.ts, which runs code as what it is for and is not classified member by
  member: `bun:ffi` (`dlopen`, `cc`, `linkSymbols`, `CFunction`), `node:vm`, `node:wasi`, `node:repl`, `node:inspector`
  and `inspector/promises`, whatever an import, a `require`, an `import()` or `getBuiltinModule` takes from it. Every other
  loader passes only through an entry of `lookupsInDependencies`. Every other call fails: a second argument, a spread,
  a comma, `?.`, a computed name, a name spelled in parts that the metafile does not list, or a name that a resolver
  returns. The loaders are not a list written from memory: `runtimeSurface` in runtime-surface.ts classifies each
  member of the objects of the runtime that a walk of it reaches, as a loader, an owned loader, code from a string or
  bytes, a program start or inert. The walk first reaches the objects that the check follows: the global object, each
  module of the runtime that has a member that does more than return data, and each object that a member gives an
  owner (`Bun`, `process`, `WebAssembly`, `Database`, `DatabaseSync`, CJS `Module`, `ModuleGraph` and their
  prototypes). It then reaches everything that these objects and each other module of the runtime (`inertModules`,
  which also says what each holds) reach: every member, named by a string or a symbol, the value that it holds or that
  its getter returns (a getter of a prototype is not called: it reads an instance), every object that a member holds,
  whether a function or not, and the prototype of every object. It goes into the value of an inert member, because
  inert classifies a member and not what it holds, and stops only at data (a number, a string or another primitive,
  which it does not list), at a loader or an owned loader, which the check denies, at a module of `bannedModules`, and
  at `process.stdin`, `stdout`, `stderr` and `config` (`machineData`), whose values differ by machine and by run; the
  objects that hold more than data and whose members are all inert are listed in
  `packages/cli/script/runtime-surface-inert.ts`. "classifies every member of the runtime" fails when the walk of this
  Bun reaches an object that holds more than data and has no entry, or a member that its entry does not classify, when
  an entry or a classified member is not there, when an inert member holds what another member classifies as more than
  inert (an owner, a loader, code from a string, a program, or a module of `bannedModules` or one of its members), when
  an object of the second part holds an owned loader or an owner (the check would not follow it there), when a module of
  `inertModules` holds a member that is not inert, and when a module of the runtime is not classified; "the walk of the
  runtime fails %s" changes the table and shows each of these failing, among them the table of round 7, which
  classified `ModuleGraph` as inert, and "the walk of the runtime reports %s" plants a loader in the runtime where the
  walk of round 8 did not look (under a getter, under a symbol, in an object that is not a function of a member or of a
  module of `inertModules`, on a prototype that only another prototype names, on the prototype of an object whose class
  no member names, under another name than a loader's, a member of `node:vm` and the constructor of async functions)
  and shows the walk reporting each. So a Bun that adds a member at one of those places fails until it is classified.
  The walk does not reach an object that only a call returns (FU-M6-006). A loader (`require`, `createRequire`,
  `Worker`, `dlopen`, `resolveSync`, `getBuiltinModule`, `setCustomSQLite`, `loadExtension`, `ShadowRealm`, `_load`,
  `_resolveFilename`, `_findPath`, `_preloadModules`, `_extensions` and `_compile`) fails as a name, a member (`.x` or
  `["x"]`), an import or destructuring that
  renames one, or a name a declaration binds one to anywhere in the file, also where a variable or a parameter of the
  same name shadows it. An owned loader has a name that ordinary code also uses (`runMain` and `register` of
  `node:module`, `run` of `node:test`, `resolve`, `plugin`, `build`, `cron` and `FFI` of `Bun`, `compile`,
  `compileStreaming`, `instantiate`, `instantiateStreaming`, `Module` and `Instance` of `WebAssembly`, whatever bytes
  they are given, `startRemoteDebugger` of `bun:jsc`, and `current` of `Bun.ModuleGraph` with `import` and `run` of its
  prototype, so that `new Bun.ModuleGraph()`, which imports a module by a name or a path from the folder, fails, and
  `Transpiler` of `Bun`, whose `scan`, `transform` and `transformSync` run the file that a `with { type: "macro" }`
  import of the source they are given names; only its `scanImports` and a transpiler made with `macro: false` run
  none, and the check does not follow what a constructor returns, so each use of the class fails), so it
  fails
  where it is read from its owner, and the check follows the owner: from its specifier, a member that is the owner
  (`default`, `Module`, `test`, `ModuleGraph`, `prototype`, and `Bun` and `WebAssembly` read from anything), an import,
  a destructuring,
  a binding, a `require`, an
  `await import()` or `getBuiltinModule`. Any other use of such an owner fails (passed on, an `import()` that is not
  awaited, `export *` or an export of an owned loader or an owner), and so does a declaration that binds a loader or an
  owner and is exported. "each loader of runtime-surface.ts has a row that fails it" pins that each loader of the
  table has a row. A loader passes when it is read with `typeof` or `!`, and an owner for a member that is not an owned
  loader or in a destructuring that takes none. A member of a `require` (the free one, `import.meta.require`,
  `module.require` or what `createRequire` returns, which share one function in Bun 1.4.5) is judged as
  `requireSurface` in runtime-surface.ts classifies it: `extensions`, which is node:module's `_extensions` and whose
  `.node` handler opens the folder's file as a native library in the compiled binary, as that loader, through each
  spelling (a dot or a quoted name, `?.`, a binding, a destructuring); `resolve` by the rule of `require.resolve`; and
  `cache`, `main`, `length` and `name` pass. The walk of the runtime lists every member of that function and of its
  prototypes, and fails on one the table does not classify, on an inert one that holds a loader, and on a loader one
  that does not hold the loader it names. A read of a member of any other loader fails. `import.meta` passes only as a
  read of `url`, `dir`, `dirname`, `file`, `filename`, `path`, `main` or `env`, a destructuring of only those names, or
  one of the calls above. Every other use fails: passed as an argument, returned, assigned, stored in an object,
  exported under another name, `.call`, `.apply`, `.bind`, or inside parentheses or after a comma. An input that does
  not parse, and an input that is not a file, fail. `lookupsInDependencies` in `packages/cli/script/runtime-requires.ts`
  holds each use in the real graph that these rules fail, with its input, its exact text and why it loads nothing from
  the folder: Orbit's own loaders of what it loads on purpose, methods named `require`, the `loadExtension` that Orbit's
  SQLite client offers and nothing calls, the native libraries that the binary embeds, OpenTUI's worker, library and
  `getBuiltinModule` loaders and its runtime plugin (`Bun.plugin`), the `Bun.Transpiler` that scans the source of a
  plugin Orbit loads on purpose just before it imports it, the `getBuiltinModule` of drizzle and of
  provider-utils, the uses of `bun:ffi` by Orbit's pty and `packages/util/src/runtime/process-handle.bun.ts` (both open
  `kernel32.dll` on Windows by absolute path from the `System32` folder of a validated `SystemRoot`, and the status
  line and the spawner use the latter through `ProcessTree.stopWindows`),
  the uses by OpenTUI, fff and bun-pty for the libraries that the binary embeds, the inspector `Session` of
  Orbit's CPU profile, which posts only `Profiler` commands, the WebAssembly of
  web-tree-sitter (the tree-sitter runtime and OpenTUI's built-in grammars, which the binary embeds) and of photon (its
  embedded wasm), the modules that a replacement takes the place of, the Babel and browserslist lookups (among them the
  `_compile` and the `require.extensions` handlers of a TypeScript config file) that Orbit's one call of Babel does not reach, and the branches for another target that a
  compiled build drops (OpenTUI's import of each target's native package, isexe's `./mode.js` on Windows), whose
  lookups the metafile of that build no longer lists. Another use in the same input fails. The check counts an entry
  as used when its lookup is in the sources, held by it or passed because the metafile lists it, and the check of the
  real graph fails on an entry that no input uses.
- `Provider.loadPackage` (`packages/core/src/provider.ts`) fails with `LoadError` inside a compiled binary
  (`Bun.isStandaloneExecutable`) for a package that is not built in. Otherwise it installs with `npm.add` and resolves
  from the npm cache with `resolveModule`. A plain file path no longer loads: write a `file:` URL.
- Find an executable with `which` in `packages/util/src/which.ts` and with nothing else. It feeds `gitExecutable`,
  `RipgrepBinary` and `orb doctor` (both through `findRipgrep`), the doctor's git line, the git of `orb flow`,
  `ShellSelect`, the built-in formatters and language servers, the sandbox tool and the Azure CLI check. It reads `PATH`, then Orbit's own `bin` folder, and never the working folder, unless an absolute `PATH` entry
  names it; a relative entry such as `.` is skipped (a child's own search is in Known gaps). It looks at each `PATH` entry
  by its full name, because the npm `which` package that it wraps searches `process.cwd()` first on Windows and has no
  option to skip it. An empty `PATH` entry, which a shell reads as the current folder, is skipped on every platform, a
  quoted entry is read without its quotes, `PATHEXT` and the executable bit apply as before, and a name that already has
  a directory is checked as given. Do not call the npm package yourself or write a second lookup, and do not swap in
  `Bun.which`: it returns `null` for a quoted `PATH` entry, takes no `PATHEXT`, and the core also runs under Node and
  workerd, where there is no `Bun`.
- Call `ProgramLookup.install()` (`@orbit/util/program-lookup`, `packages/util/src/program-lookup.ts`) first in every
  process entry, before anything starts a program. It sets `NoDefaultCurrentDirectoryInExePath=1` in the process's own
  environment on Windows, and does nothing elsewhere. Bun's spawn, `node:child_process`, cross-spawn's lookup and Node's
  `execFile` read the variable from the process that starts the program and ignore the one in the child's environment,
  so a variable that only the child has stops `.bat` decoys and lets an `.exe` run. The entries that call it are the
  `orb` CLI (`packages/cli/src/index.ts`, which also runs the server, the terminal UI, the services and the flow
  runner), `ServerProcess.start` (`packages/server/src/process.ts`), `EmbeddedHost.create`
  (`packages/sdk/src/internal/host.ts`), the PDF child (`runIfChild` in `packages/core/src/tool/pdf-child.ts`) and the
  npm launcher `packages/cli/bin/orb.cjs`, which has the line inline because the file ships alone. A new entry (a
  binary, a worker host, an embedding) adds its own call. A process that is not one of these does not have the variable. The VS Code extension host is one, and the extension does not call it
  there, because the host is shared with every other extension: it finds `orb` on PATH itself and starts it by its full
  path, so there is no bare name to look up (`find` and `launch` in `packages/vscode/src/program.ts`). An application
  that embeds `@orbit/client` and starts its default service command, a bare `orb`, has to do one of the two, as the SDK
  host and the extension do. And the `.cmd` shim that npm writes for a global install starts `node` by name in a
  `cmd.exe` before `orb.cjs` runs: it is npm's file, and no Orbit code reaches it.
- Start a program through `CrossSpawnSpawner` (`packages/util/src/cross-spawn-spawner.ts`). It calls
  `ProgramLookup.install()` before every launch, so nothing that goes through it depends on an entry having run, and on
  Windows it gives every child `NoDefaultCurrentDirectoryInExePath` in its environment (`ProgramLookup.environment()`):
  a program started by a bare name, by its path or as a command line run with `shell`, whatever environment it is
  handed. So every `cmd.exe` in that process tree skips the working folder: the one that cross-spawn starts for a `.bat`
  or `.cmd` or for a name that it cannot resolve, the one that Orbit starts by name for what it runs, such as the
  pager's `cmd /c more`, and the one that runs a `.cmd` started by its full path, a `which` result included, which looks
  up by name whatever its script starts, as npm's global command wrappers start `node`. A `.cmd` that `PATH` holds still
  starts by name. A bare name in a command line that the spawner runs with `shell` no longer finds a file that only the
  working folder holds, and `.\build.cmd` still works ([upgrading](upgrading.md)).
- No log line above Debug holds the arguments of a program that Orbit starts, or the text of a command from config: an
  argument can be the text of a command that was declined or never runs, such as a hook's shell command, and the log
  can reach a configured OTLP endpoint (class 8).
  - The spawner logs each start at INFO with the program, the number of its arguments and the folder, and the arguments
    only at Debug (`ORBIT_LOG_LEVEL=DEBUG`). Proof: `packages/util/test/cross-spawn-spawner.test.ts` ("logs no arguments
    at INFO", with "logs arguments only at Debug" as the control).
  - The errors and results of the process layer name each program and the number of its arguments
    (`CommandSummary.summarize`, `packages/util/src/command-summary.ts`), never the arguments, so a caller that logs one
    of them in any shape logs no argument: the spawner's failed start, which also drops the `spawnargs` that Node and
    Bun put on the error on Linux (a file that is not a program, which Bun throws for on Windows, fails the same typed
    way), `AppProcess.run`'s failed start, time-out, abort and refused piped input, `runStream`'s non-zero exit,
    `requireSuccess` and the run result, and the shell service's shell that cannot start, missing sandbox tool and
    sandbox that the machine cannot give.
  - The formatter's lines for a file it formats, a formatter that cannot start and one that exits non-zero, and the
    terminal's "creating session" line, name the program and the number of its arguments. A hook that fails to run is
    logged with its event and the error, a custom command that fails with its name and the kind of failure, and orb's
    own "cli starting" and "cli process failed" lines carry no `args` field, as `Runtime.run`
    (`packages/cli/src/framework/runtime.ts`) logs the arguments on a "cli arguments" line at Debug. The command text and
    the arguments are on Debug lines. The `cause` of "cli process failed" is the error that ended the command, so it can
    still name a value the person passed, such as a project folder or a session file to import that does not exist.
  - Proof: `packages/core/test/command-text-log.test.ts` (a row per member above, each with a marker in its arguments,
    written through the real file logger; at Info no line holds the marker and the row's line names the program or the
    number of arguments, the error or result of each process row holds the marker in no string, and Debug is the
    control) and `packages/cli/test/cli-log.test.ts` (orb's own arguments, at INFO and at Debug, through `Runtime.run` in
    the test's process, and a table of `orb` children that names the lines holding the marker: none for an argument
    `orb doctor` refuses, "cli arguments" at Debug, and only "cli process failed" for a missing project folder and a
    missing session file to import).
  - Not in this rule: what a program prints (the stderr that an error's message carries) is its output, not its
    arguments, and an error shown to the person who ran the command (a custom command's span, the shell tool's "Unable
    to execute command") still names the command.
- Never hand a bare name to `exec`, `execSync`, a `shell` option or `cmd /c` outside the spawner: each one starts a
  `cmd.exe`, and only the spawner makes sure that the program gets the variable whatever environment it is handed. Give
  a system tool its full path. Stopping a process on Windows runs the `taskkill.exe` of `%SystemRoot%\System32` with
  `execFile`, where it used to run `taskkill` by name through `exec`. The test runner's watchdog
  (`tools/test/watchdog.ts`) stops a stuck run the same way, and `test-runner-deadline.test.ts` plants `taskkill.exe`,
  `cmd.exe` and `taskkill.bat` decoys in the package folder to show it.
- A `Bun.spawn` without an `env` hands its child the environment that the process started with, and not a variable that
  `install()` set after that. `ProgramLookup.install()` stops Bun from finding a `cmd.exe` of the working folder, but
  the `cmd.exe` that it starts has no variable and looks in the folder for what it runs by name (measured with Bun 1.4.2
  on Windows, where `node:child_process` and `cross-spawn` do pass the live `process.env`). A `Bun.spawn` that starts a
  `cmd.exe`, as the terminal UI's status line and the flow runner's shell step do, passes
  `env: ProgramLookup.environment(undefined)` or goes through the spawner.
- One member of the class stays partly open: a child that is handed a `PATH` with a relative entry still searches it (see
  Known gaps). The terminal UI's external editor used to rest on `ProgramLookup.install()` alone and now has a test of its
  own (Known gaps, "The external editor"). Another is open for a bare name that is on no `PATH`: cross-spawn resolves it in the working folder, with and without an
  extension, and starts the interpreter that the `#!` line of the file it finds names (Known gaps). Known gaps lists each
  with its task. A change must not widen one.
- Do not hand the spawner a bare name that `which` could not find. `gitExecutable` does not: on Windows a git that is on
  no `PATH` becomes a path that is not there, and the call fails as it fails for a git that is not installed.
- When a dependency or a dynamic import changes, look in the unminified bundle for what the build check does not
  follow: `new Function`, `eval`, `.constructor`, `Reflect.get` and a member read by a computed name (FU-M6-005), and a
  method of an object that a call of the runtime returns (FU-M6-006). When Bun changes, classify each
  object and member that "classifies every member of the runtime" names in `packages/cli/script/runtime-surface.ts`
  (or, when all its members are inert, in `packages/cli/script/runtime-surface-inert.ts`) before the binary is built
  with it. The
  binary imports no `#name` at runtime, and a `package.json` `imports` field would map one to a file of the repository.
  When the set of dependencies changes, probe the build rather than reading it: put a marker-writing decoy in
  `node_modules` for each package name in `bun.lock` and see which ones run.
- Finish with the real binary, built with `bun run build --single --skip-install` in `packages/cli` and started with an
  isolated home, on Windows (from a shell where `NoDefaultCurrentDirectoryInExePath` is deleted, in a folder that holds
  decoys) and on Linux.

**How to test:**

- Compile a tiny program with the release autoload options, imported from `packages/cli/script/autoload.ts`, and with
  the runtime-requires plugin. Start the binary in a folder that holds marker-writing decoys: `tsconfig.json` `paths`,
  `baseUrl` and `extends`, `jsconfig.json`, `package.json` `imports`, a bunfig `preload`, a `.env` with `BUN_OPTIONS`, a
  `node_modules` decoy for every bare name that the bundle leaves open, and a fake native-library package. Assert exit
  0, no marker, and that fff finds no library.
- A control built with each option on, or the plugin off, must write the marker, so the test cannot pass because the
  folder never had a way to run.
- Executables, on Windows: put marker-writing decoys in the folder that the process starts in, named after programs
  that Orbit starts by name and that `PATH` also holds: real `.exe` files (`hg.exe`, `cmd.exe`, `node.exe`, `git.exe`,
  `rg.exe`), a `.bat` and a `.cmd` (`hg.bat`, `hg.cmd`, `npx.cmd`), and a `taskkill.exe` and a `taskkill.bat` in the
  folder of the Orbit process. `plant` in `packages/core/test/fixture/decoy.ts` compiles each `.exe` with `Bun.build`, no
  compiler needed, and the program writes `ran.txt` with its own file name and arguments, so a failure names what ran.
  For a script that Orbit starts by its full path, start a `.cmd` by its full path that runs a name which only a `.bat`
  of the working folder holds, or a copy of a global npm command wrapper, which starts `node` by name, with a `node.bat`
  in the folder, as a user-configured MCP server does. Run the real thing: `orb session list --standalone` starts git,
  its pager starts `cmd /c more`, a file search starts ripgrep, `Project.resolve` on a folder with `.hg` starts `hg`, an
  MCP server starts its command, `orb flow clean` starts git outside the spawner, the npm launcher starts `powershell`,
  and stopping a running child runs `taskkill`. Assert no marker, with the real program still found on `PATH`, and a
  `.cmd` that `PATH` holds still starting by name (`packages/util/test/which.test.ts`,
  `packages/core/test/ripgrep-binary.test.ts`, `packages/core/test/util/git-executable.test.ts`,
  `packages/core/test/effect/cross-spawn-spawner.test.ts`, `packages/core/test/project.test.ts`,
  `packages/core/test/mcp.test.ts` and `packages/cli/test/program-lookup.test.ts`). The ones that run a decoy return
  early off win32, so they have to be run on Windows.
- Test each entry that sets the variable: start it with the variable removed and check that it is set before anything
  starts a program (`packages/sdk/test/program-lookup.test.ts` for `EmbeddedHost.create`,
  `packages/server/test/program-lookup.test.ts` for `ServerProcess.start`), or that a decoy of the working folder does
  not run (`packages/cli/test/program-lookup.test.ts`, for the `orb` CLI through `orb flow clean` and for the launcher
  `orb.cjs` under Node). `packages/util/src/program-lookup.test.ts` covers `ProgramLookup` itself.
- Delete `NoDefaultCurrentDirectoryInExePath` from `process.env` of the test process before the run and restore it
  afterwards (`currentDirectoryOnPath`, and `withCurrentDirectoryOnPath` for an effect, in
  `packages/core/test/fixture/decoy.ts`). Some shells set it, and the shell that agents run in is one: Windows then
  skips the folder, no decoy runs, and the test passes whether or not the code is right. Giving the child an `env`
  without it changes nothing for an `.exe`, because a spawn reads the variable from the process that starts the program.
  Add the control from the test recipe, the same decoy started by its full path, so that the test fails loudly when the
  decoy cannot run. When you touch a test of a lookup, plant the kinds it does not: the tests that run a decoy plant
  `.exe` files (`cross-spawn-spawner.test.ts`, `project.test.ts`, `mcp.test.ts`, the CLI's `program-lookup.test.ts`) and
  `.bat` files (`cross-spawn-spawner.test.ts`, `project.test.ts`), and the lookup tests plant `.cmd` and `.exe` files and
  check which file is returned (`packages/util/test/which.test.ts`, `git-executable.test.ts`, `ripgrep-binary.test.ts`).
- Mutation: go back to the npm package's own lookup in `which`, take `ProgramLookup.install()` out of an entry or the
  spawner, take the variable out of the spawner's child environment, or run `taskkill` by name through `exec` again, and
  watch the tests fail on Windows.
- The build fails if a replacement matched nothing (`packages/cli/test/compile-autoload.test.ts`,
  `packages/cli/test/compile-runtime-requires.test.ts`, `packages/core/test/provider-compiled.test.ts`).

**Review questions:**

- Does this change add a dependency or a dynamic import whose name the bundler cannot see (an aliased `require`,
  `import.meta.resolve`, `createRequire`)?
- Does the binary start in a folder that the user chose, before the trust check, and what does the runtime read from it?
- Was it tested on the real built binary on Windows and on Linux?
- Is a package ever loaded by name from the working folder instead of from the npm cache?
- Does it find an executable by name with `which` and start a program through `CrossSpawnSpawner`? Bun's spawn, Node's,
  some resolvers and every `cmd.exe` search the working folder first on Windows. `which` keeps it out unless `PATH`
  itself names it, and the spawner keeps it out for every program that it starts, a bare name and a full path alike.
- Does the code run in a process whose entry called `ProgramLookup.install()` first? A new entry (a binary, a worker
  host, an embedding) adds the call, and a program that a process without it starts looks in the working folder.
- Does it start a `cmd.exe`, or hand a bare name to something that does (`exec`, `cmd /c`, a `.bat` or `.cmd`, a name
  that cross-spawn cannot resolve) outside the spawner?
- Does the test delete `NoDefaultCurrentDirectoryInExePath` from `process.env`, plant `.exe` decoys (`hg.exe`,
  `cmd.exe`, `node.exe`) as well as `.bat` and `.cmd` ones, start a `.cmd` by its full path, and carry a control that
  proves the decoy runs where the variable is not set?

### 11. Parsers whose engines evaluate content

**Rule:** No reader may evaluate content. Parse Markdown front matter only through `ConfigMarkdown`, whose evaluating
engines are disabled. Never call a parser library directly, and test every spelling with a marker-writing file.

**Why:** gray-matter evaluates front matter that opens with `---js` or `---javascript`, so any Markdown file that a
clone ships (a command, an agent, a skill, an output style) ran code as soon as the location loaded, before any gate was
asked.

**In M1:** the first blocker of the milestone, in the review of #15. It was reproduced with `---js`, `---javascript`,
`---JS`, `---JavaScript` and `--- js`, and it contradicted the spec's premise that skills and output styles are text.
Passing options to gray-matter also bypasses its cache, which is keyed by content and had kept a failed parse as a
success. The same class at build level: js-yaml's `!!js/function` type loads esprima when js-yaml loads (class 10).

**Ask early:** at the spec. "Skills and output styles are text" was a premise that nobody had tested. One look at
gray-matter's default engines, or a marker test per reader written with the spec, finds it.

**How to comply:**

- `ConfigMarkdown.parse` and `ConfigMarkdown.parseOption` (`packages/core/src/config/markdown.ts`) are the only readers
  of front matter. They find the block where gray-matter 4 finds it and hand it only to gray-matter's YAML engine
  (js-yaml with its safe schema) or to `JSON.parse`, never to gray-matter's own reader or its engine table. A `js` or
  `javascript` opener, in any case, throws "JavaScript front matter is not supported", any other language is refused
  too, and so is a block whose aliases come to more than its text (`ConfigMarkdown.Oversized`, class 7), and
  `parseOption` returns `undefined` so that the reader skips the file (proof, besides the marker rows below:
  the "reads every file as gray-matter does" row of `test/config/markdown.test.ts`, which compares data, text and
  refusals with gray-matter's reader on generated files):

  ```ts
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) return
  ```

- The readers behind it are `CommandFile.load`, `AgentFile.load` and `skill-file.ts` in
  `packages/core/src/config/plugin/`, `OutputStylePlugin` (`packages/core/src/plugin/output-style.ts`) and
  `ProjectTrust.status`, which reads through the first two. JavaScript front matter is refused in every config
  directory, the user's own included.
- An instruction file is a reader of front matter too, and it does not parse it at all. `ConfigInstructionFile.parse`
  cuts a block off with `ConfigMarkdown.split`, which looks only for delimiter lines. A reader that needs the block, such
  as the `paths` of a rule file, takes the span that `split` returns and parses that through `parseOption`, so that one
  splitter decides what front matter is. A file whose first line carries a language after the dashes is not front
  matter, and its text is kept as written: nothing evaluates it, and it is the same instruction
  text that Orbit already loads from that folder.
- For a new parser or file format, read its default engines, tags, caches and what it loads on its own. A spec's claim
  that a file kind is "just text" is a claim to verify against the parser, not to assume. Workflow YAML is read with
  `Bun.YAML.parse` and JSON with `Bun.file().json()`, and neither evaluates anything; a YAML file whose aliases come to
  more than its text is refused (class 7).

**How to test:**

- A marker file written by front matter in each spelling (`js`, `javascript`, `JS`, `JavaScript`, ` js`, and for a new
  reader CRLF line endings, `coffee` and `!!js/function`), through each reader: the parser refuses (`parseOption` is
  `undefined`), the reader skips the file and the marker is absent. `scriptedMarkdown` in
  `packages/core/test/fixture/front-matter.ts` writes it, and the tests are in
  `packages/core/test/config/markdown.test.ts`.
- The control: the unprotected parser runs the file. Parse the same content three times and compare, to catch the cache
  bug.
- For instruction files the same spellings are written through `ConfigInstructionFile.parse`, `ConfigInstructionPlugin`
  and `SessionInstructions` (`test/config/instruction-file.test.ts`, `test/instruction-discovery.test.ts`,
  `test/session-instructions.test.ts`). The marker is absent, the text of a tagged opener is kept as written instead of
  the file being skipped, and a bare block is removed, one with CRLF line endings through all three and one that holds
  a `!!js/function` tag through `parse`. The control is `gray-matter` without the guard, which writes the marker for the
  JavaScript spellings (`coffee` has no engine in it, so that row has no control).

**Review questions:**

- Which library parses this file, and what are its default engines and caches?
- Is a spec's claim that a file kind is "just text" verified against the parser instead of assumed?
- Do all readers, `ProjectTrust.status` included, go through one parser module?

### 12. Entry points and process boundaries each need the gate

**Rule:** List every command, subprocess and process that can start work or load a file (`run`, `loop`, `flow run`,
`resume` and `replay`, the flow store readers, `eval`, `orb -p` and `orb run` with stream input, `acp`, `mini`,
`serve --stdio`, the terminal UI and its plugin loader, IDE buttons, SDK hosts), and route each one through the one
gate. A gate in the server does not reach the CLI or the terminal UI process. Every door refuses a folder that is not
trusted, whatever it holds.

**Why:** The same loader had several doors. A check on `orb flow run` did not cover replay or resume, the server's
plugin gate did not cover the plugins that the terminal UI imports in its own process, and `orb acp` cannot stop at all.

**In M1:** `orb flow replay` imported the workflow module with no check, and `resume` runs the file that the
repository's run store names. The terminal UI imports plugins in its own process (#15 review). The `/runs` dialog opens
the clone's run store with no trust step, and the VS Code **Clean runs** button runs `orb flow clean` in an untrusted
clone (rounds 4 and 6). Embedded SDK hosts followed `ORBIT_TRUST_PROJECT` unless `trust.implicit` was set (#14).

**Ask early:** at the specs, list every door to each loader. Each later round was another door into a room that was
already guarded elsewhere.

**How to comply:**

- `requireTrust` and `trustRefusal` in `packages/cli/src/util/trust.ts` stop a command in any folder that is not
  trusted, whatever it holds. The handlers for
  `run` (with or without `--bare`), `loop`, `flow run`, `flow resume`, `flow replay`, `flow clean`, the store readers
  `flow ls`, `show`, `cost`, `trace`, `watch` and `approve` (before `openStore`), `eval`, `doctor --probe` (before
  its throwaway session), `session import` (for the folder the session lands in) and `orb -p`
  (`handlers/print.ts`, through the `headlessInput` that `run` shares) call them before any load; `trust.test.ts` and
  `trust-first.test.ts` pin a clean folder, `--bare`, `--continue` and the 404 stub. `orb acp` cannot stop, because the
  editor chooses the folders, so it refuses each `session/new`, `session/load` and `session/resume` in an untrusted
  folder with a JSON-RPC error whose `data` is `{ type: "untrusted_folder", directory, persistent }`, and keeps stdout
  for the protocol. `orb mini` refuses before it takes the terminal, and on a server that cannot say. The terminal UI
  asks about the folder it starts in with Trust or Exit, and the server refuses the work of a session in a folder that
  is not trusted (`UntrustedFolderError`), which covers `orb serve` and SDK hosts. The terminal UI's prompts take no
  keys until the folder in view has been read and, for the start folder, trusted (`trust.typing` in
  `packages/tui/src/context/trust.tsx`), so a key typed ahead is neither sent nor an answer to the question, which
  starts on Trust only while they are closed (`packages/tui/test/trust-first.test.ts`, 'typing ahead into Home before
  the question opens …').
- Core `Session` holds the gate for sessions itself, so a caller that no route stands in front of (the embedded SDK
  host's `sessions`, a plugin's session doors, the model's Agent and Workflow tools, any later in-core caller) meets the
  refusal the routes give. `SessionTrust.requireFor` (a session's own folder, asked in its Location) and
  `SessionTrust.requireAt` (a folder where no session works yet, by its project's canonical root read from its files, so
  a refusal leaves no project row) in `packages/core/src/session/trust.ts` run first in each operation of
  `packages/core/test/session-trust.test.ts` "every core session operation that starts work, reads the folder or asks a
  model refuses an untrusted folder" ("create, no parent", "create, with a parent", "import", "fork", "prompt",
  "command", "skill", "synthetic", "shell", "generate", "instructions", "context usage", "assist label", "assist
  suggestion", "recap", "compact" and "resume"), which fail with `WorkspaceTrust.UntrustedError` once the folder's trust
  ends, while `get` and `messages`, the history reads, still answer. The embedded SDK host's `sessions` meet the same
  refusal (`packages/sdk/test/host-session-trust.test.ts` "an SDK host's core session operations refuse a folder whose
  trust ended, and its history still reads"), and so do a plugin's session doors
  (`packages/core/test/plugin/host-session-trust.test.ts` "a plugin's session doors meet the core gate once a session's
  folder is no longer trusted"). Through the real runner, a subagent and a workflow agent started after a revoke end as
  a typed tool error (`packages/core/test/session-runner.test.ts` "a subagent started after a revoke gets a typed tool
  error" and "a workflow agent started after a revoke gets a typed tool error"). `Session.notice`, which records the
  outcome of work that already ran (a shell command, a subagent), asks nothing, so that outcome is kept: in "a
  background command's notice is kept when the folder's trust ends" the notice waits in the inbox and no model is asked.
- Each session route of the held-read table below checks the folder itself before core is reached and maps core's
  refusal to `UntrustedFolderError`, so that refusal reaches it only when the folder's trust ends between the two
  checks. `packages/server/test/trust-first.test.ts` "every session route that checks the folder or maps core's refusal
  is in one list" reads the session handlers and sorts every one that does either. "directories" and "title" (an update
  whose empty title asks a model for one) check the folder only at the route (FU-M6-023). "move" and "revert files"
  check nothing at the route and map core's refusal. In "every session route answers the core gate's refusal as the
  folder's 403" the server holds core's own trust read in each row ("create", "create a child", "import", "fork",
  "prompt", "command", "skill", "synthetic", "shell", "compact", "generate", "recap", "assist label", "assist
  suggestion", "instructions", "context usage", "command's prompt" and "command's subtask", the last two held at the
  read after `Session.command`'s own). In "revoke while the gate's read is held" each answers 403 naming the folder with
  no session stored, nothing in the inbox and no model asked; "release before the revoke (control)" releases the read
  first. "a prompt is decided by the folder's trust when the gate reads it" holds a prompt's read the same way. A
  session's route runs in the session's own Location (`sessionLocationMiddleware`), whatever Location the request names:
  "a session's own folder decides its work, though the request names a trusted Location" pins that route check, not the
  core mapping.
- The refusal has one set of words, made in one place: `WorkspaceTrust.UntrustedError`'s own `message` is
  `untrustedMessage` (the folder through `plain`, and how to trust it), so every edge that turns an error into text says
  it without knowing about trust: the Agent and Workflow tool results, a subagent job's failure and the background
  notice made from it (`packages/core/test/tool-subagent.test.ts` "a child core refused is answered with the untrusted
  folder, or else the call site's own message"). `Command.execute` lets the error through as itself, so a command whose
  own prompt or child is refused answers the route's 403 rather than a failed command: the
  `packages/server/test/trust-first.test.ts` rows "command's prompt" and "command's subtask". A caller that switches a
  session's agent or model before handing it work does it through `Session.prompt`'s `switchTo`, under the prompt's one
  trust read, so a folder whose trust ended gets neither the switch nor the prompt
  (`packages/core/test/session-trust-matrix.test.ts` "sweep-m6-b-trust-2 a switch that moves with a prompt" pins that a
  switch is recorded only for what differs). "sweep-m6-b-trust-2 the refusal of a folder whose trust ended, at every
  door and moment" runs each door ("Agent spawn", "Agent continue", "Workflow", "Agent background", "command inner
  prompt" and "command subagent create") at each moment ("before", the call; "inside", at its own permission question;
  "admitted", after admission and before the job's resume; and "never revoked").
- `--trust` forces a private server and trusts for its lifetime without storing the grant (it rejects `--server`).
  `orb trust [folder] [--revoke] [--list]` refuses home and filesystem roots.
- The routes are `GET` and `POST /api/location/trust` and `GET /api/trust` (`client.location.trust.get`, `update` and
  `list`, in `packages/protocol` and `packages/server`).
- A trust question has no side effects (coordinator decision of 18 Dec). Asking about a folder, or granting it, never
  opens a Location there, writes a project row (which the Open dialog lists), publishes a `project.*` or `worktree.*`
  event or starts a process: a folder is resolved only when a client opens it. Every decider of a question about a
  folder goes through `ProjectTrust.decidedBy` (the project's canonical folder read from the files, `Project.canonical`,
  else the folder itself as `Project.resolve` names it before trust), which takes no `Project.Service`:
  `ProjectTrust.folder`, `SessionTrust.requireAt` (and the server's `requireTrustedAt`), and the two Location trust
  routes, which carry no Location middleware and refuse a name that is not a folder on the disk (400,
  `location.directory`), as opening a Location there failed. `ProjectTrust.outward` reads `Project.canonical` the same
  way. A grant or revoke through `POST /api/location/trust` or `POST /api/trust/revoke` records only the grant, then
  brings the Locations the server has started up to it before the answer (`settle` in
  `packages/server/src/handlers/location.ts`): one whose own decision moved reads its config again and refreshes its
  plugins, and every one reads its instruction files again, so the next request carries an import the grant opened. A
  Location that is still starting is not waited for (`LocationServiceMap.started`): it reads the store as it starts, and
  its start can be waiting on a read the caller holds. Proof: `packages/cli/test/trust-question.test.tsx`, one row per
  entry point (core `outward`, import discovery, `folder`, `requireAt`; `GET` and `POST /api/location/trust`, `GET
  /api/trust`, `POST /api/trust/revoke`; the session, import, shell, terminal, persistent terminal, file write and MCP
  routes given the folder; the TUI `/memory` question answered no and yes; `orb trust <folder>` and `orb trust --list`;
  a linked worktree, named by its main checkout; a path that is not a folder), each asserting the Open list unchanged,
  no working-tree row or event naming the folder, no process started in it, and the right answer; the I5 rows of
  `packages/server/test/session-instructions.test.ts` (the next prompt after the route's grant carries the import), "the
  models listed right after a grant are those of the folder that was granted" and its revoke rows in
  `packages/server/test/trust-grant-models.test.ts`, and "every session route answers the core gate's refusal as the
  folder's 403: revoke while the gate's read is held" in `packages/server/test/trust-first.test.ts`. Mutations: the
  question or the grant answered through a Location again, `folder`, `requireTrustedAt` or `decidedBy` through
  `Project.resolve` or the folder's own name, `settle` without the instruction rescan or without the config reload, or
  `started` listing a Location that is still starting, each fail their rows.
- Find the doors by searching for `loadWorkflow`, `loadSuite`, `import(`, `Bun.spawn` and `createRequire`, and put each
  one in the inventory.
- Ask which process runs the code: the server, the CLI, the terminal UI or an extension host. The gate belongs in that
  process.

**How to test:**

- A table test per entry point: for each command that can load or run a file from the folder, an untrusted folder that
  holds nothing else back, and expect exit 1, no marker and no model request. Add variants with `--server` and a stub
  that answers 404 for the route. For `acp`, assert that stdout carries only protocol frames.
- Make the test fail when a new loader appears that the table does not list, by searching for the calls above.
- Use the real app fixture for the terminal UI, where a plugin's `setup()` must not run
  (`packages/tui/test/plugin-trust.test.ts`).

**Review questions:**

- List every command, button, subprocess or API that reaches this loader. Which one did I not test?
- Which process runs the code (server, CLI, terminal UI, extension host), and does the gate live there?
- What does the entry point do when the server cannot answer?
- Does anything read the clone's `.orbit` data store without a trust step?

### 13. Failure and decline paths are not carried end to end

**Rule:** Trace every new refusal, decline and failure through every client surface (terminal UI, headless JSON, ACP,
SDK), and give it a typed error, a bounded time and a test per surface.

**Why:** A decline that never settles hangs the step, a plain reject surfaces as an internal error, a typed refusal is
flattened by a public error type, and a failed trust request that prints a stack trace and nothing on stdout breaks the
scripts that parse JSON.

**In M1:** a decline hung the step when the program finished through `.then` or `.finally` handlers (#5), and a plain
reject died as `Permission.DeclinedError` and reached clients as an internal error (#6). A failed trust request printed
a stack trace and left stdout empty (#18), and an unresponsive server held the terminal UI on its loading screen (#19).
`ConfigCommandPlugin.UntrustedError` never reaches a caller, because `Command.execute` flattens every failure, and a
Protocol change was declined as out of scope (#15).

**Ask early:** at the design step of each refusal, draw the path to every client.

**How to comply:**

- The decline `Deferred` and the `Effect.raceFirst` in `packages/core/src/codemode/tool.ts` stop the execution on a
  decline, and extension functions are invoked with `Effect.try` in `packages/codemode/src/interpreter/extensions.ts`.
- `SessionCommand.execute` maps `Permission.DeclinedError` to `Command.ExecutionError`
  (`packages/core/src/session/command.ts`).
- `trustRefusal` returns text, and `orb run` passes it to `reportRunError`, which prints a JSON error object for `json`,
  `stream-json` and `result` (`packages/cli/src/commands/handlers/run.ts`). Failures are written through `progress`
  (`packages/cli/src/index.ts`).
- The terminal UI's trust reads use `AbortSignal.timeout(2_000)` and keep the last answer.

**How to test:**

- One assertion per surface for each new refusal or decline: `orb run --format json`, `stream-json` and `result` put an
  error object on stdout, the terminal UI shows a toast, the ACP turn ends cleanly, and no stack trace appears anywhere.
- For hangs, add a real-clock bound of 2 seconds over program shapes that settle through handlers (a new `Promise`
  wrapper, `Promise.withResolvers` resolved in `finally`, a callback countdown, a halted later call, a handled decline
  with an awaited sibling), so that a regression fails instead of hanging. A server that never answers must not stop the
  UI from settling.

**Review questions:**

- Which clients see this error, and what does each one print?
- Is there a time limit on every wait that a person can see?
- Is the error typed all the way out, or flattened by a public error type?
- Does a decline stop the whole execution, siblings included?

### 14. Tests, gates and allowlists that do not check what they claim

**Rule:** A test counts only if it fails on the code from before the fix, so record the mutation in the PR. A heuristic
or an allowlist ships with planted positives and negatives and an audit of each entry. A test that skips on the
developer's platform gets a local run with the skip lifted before the PR. A negative test also has to see the attack in
its own environment: a program-lookup test deletes `NoDefaultCurrentDirectoryInExePath` from `process.env` and plants an
`.exe` decoy, or it passes vacuously.

**Why:** Mutations survived, allowlists hid more than their reason, a generated-file check reported a current file as
stale on Windows, a decoy test could not see the lookup that it was written for, and the real-symlink and POSIX hook
tests never ran anywhere, because the developer's account could not create symlinks and CI could not run.

**In M1:** a mutation that strips `status_message`, `if`, `once`, `shell` and `headers` from every hook passed all the
hook tests (#7), and `$ARGUMENTS` inside a span passed 52 tests (#6). In the vendor gate (#13) an allowlist entry hid a
stale name, and the exemption that a review suggested then let `.x-plugin/` through. Hook-executing tests skip on win32
and the real-symlink tests skip without the privilege, so they ran nowhere, and a known-failures baseline that the
repository does not hold absorbed flaky tests although the milestone plan names the idle-egress test as an M1 gate. The
spawner's program-lookup tests planted `.bat` decoys only, which `cmd.exe` finds through the child's environment, so they
said nothing about an `.exe`, and a bare name's `.exe` in the working folder ran through Bun's spawn until the review of
this page planted one (class 10).

**Ask early:** at authoring time, with a revert of the fix. The first-wave reviews named the practice, and it was not
applied to gates, allowlists and platform skips.

**How to comply:**

- List the mutation that makes each new test fail in the PR, one per behavior. The review runs it again.
- The vendor gate is the model for an allowlist: one list, a reason on every entry (`tools/rebrand/vendor.ts`, with
  `files.ts` and `tokens.ts`). Add planted positives and negatives (an allowed spelling, a forbidden one, a lookalike),
  an audit that removes each entry and shows its hits, and a run on an export without `.git`.
- A build guard fails loudly: `verifyRuntimeRequires` fails the build when a replacement matched nothing.
- A program-lookup test deletes `NoDefaultCurrentDirectoryInExePath` from `process.env` first (`currentDirectoryOnPath` in
  `packages/core/test/fixture/decoy.ts`), because a shell that sets it hides the search and the test then passes whether
  or not the code is right. It plants a real `.exe` decoy (`plant`: `hg.exe`, `cmd.exe`, `node.exe`) as well as a `.bat`,
  because each kind is found by a different lookup, and it carries a control that starts the decoy by its path (class
  10).
- Platform skips: `canLinkFile` skips the real-symlink tests with a reason. Lift the skip on Linux or in Git Bash before
  the PR, in a container or WSL, or mark the test unverified.
- Generated files carry `eol=lf` in `.gitattributes` (`packages/protocol/openapi.json` and the generated client
  directories).
- A gate that hangs says nothing. Test code starts programs with `runProgram`
  (`packages/core/test/fixture/run-program.ts`), never with a synchronous spawn, which on Linux can fail to return and
  stops the worker's timers (`test-sync-spawn.test.ts` lists any that remain), and the parallel package runners (core,
  cli, tui, server, vscode) stop a test file that runs past its deadline and name it (`tools/test/watchdog.ts`,
  `test-runner-deadline.test.ts`). A serial run (`--serial` or `ORBIT_TEST_WORKERS=1`) preloads no heartbeat, so its
  watchdog never sees a file and a stuck file holds the run until the CI job's time limit.
- CI must be green on every run (the owner, 2026-11-27: "No alone pass is fine but ci needs to be green always fix
  this"). A flaky test is fixed at its cause in the PR that meets it; it is never named and kept, and passing when its
  file is re-run alone is not a fix. `docs/known-failures.md` lists no load flake to put it in. A limit rises only as a
  measured limit (AGENTS.md, Testing). A test that the milestone plan names as a gate must pass, not be "known".

**How to test:** run each new test against the sources from before the fix (check out the old file) and record that it
fails. Test an allowlist with the planted cases above. In M1 the gate suites are
`packages/core/test/config/trust.test.ts` (completeness of the classification table) and
`packages/flow/test/agents.test.ts` (gate versus runner).

**Review questions:**

- Revert the fix: does the new test fail? Which mutation did you try?
- Is any negative assertion ("nothing ran") on a platform, or under a default, where it would pass vacuously?
- Does a program-lookup test delete `NoDefaultCurrentDirectoryInExePath` from `process.env` and plant an `.exe` decoy as
  well as a `.bat`? Without the delete, or with `.bat` decoys only, it passes whether or not the code is right.
- Is this allowlist entry as narrow as its reason? What else does it hide?
- Which tests skipped on this machine, and who ran them?
- Is a flaky test fixed at its cause? CI must be green on every run, and a test that passes only when re-run alone is
  not fixed.

### 15. Docs, comments and PR text that outrun the code

**Rule:** Write the docs, the schema descriptions, the code comments and the PR body last, from the final tree and the
commit list. Each claim names the test that proves it, and the PR body is regenerated after every fix push.

**Why:** The docs said that the terminal UI loads no plugins from an untrusted folder when it did, that imports from
`node_modules` "resolve as before" when they did not, and that a rule "never allows a write" when a leading wildcard
did (Known gaps). The owner merges from the PR body, and it was stale in about a dozen reviews.

**In M1:** #15's docs promised that the terminal UI held plugins back, the `ConfigTrust` header said that every reader
asks `reachable` (#22 round 3), and the upgrade note said that imports from `node_modules` resolve as before (#22 round
8). PR descriptions were stale on #2, #7, #13, #15, #18 (twice), #19, #20 and #22 (four rounds), and the upgrade note
was missing from several PRs and had to be checked by the reviewer.

**Ask early:** at the end of each fix push, regenerate the PR body and re-read every sentence of the note against the
final diff.

**How to comply:**

- Add a note to [upgrading](upgrading.md) for every visible behavior change: a short heading, what changed and what it
  did before, **Affects** and **What to do**, at the end of its section.
- A schema description reaches OpenAPI and the generated clients. After changing one (`packages/schema/src/trust.ts` for
  example), run `bun run generate` in `packages/protocol` and then in `packages/client`, and do not edit the generated
  files.
- Search the docs and the comments for "not loaded", "never", "always" and "nothing runs" before you open the PR. Each
  promise names the test that fails when it becomes false, or is rewritten to what is true.
- After every push, regenerate the PR body from the commit list, the test counts and the last gate run. It lists every
  commit and the mutation of every test, and it says: merge only after the review approves the head commit.
- When the docs or the note name helpers that only another open PR provides, say `depends on #<n>` in the title and the
  body, check every name against that PR's final head each time it moves, and check them once more on the merge commit.
  This page's own class 10 went stale that way when #22 changed after the page was written.

**How to test:** for each sentence of the upgrade note and each comment that makes a promise, name the test that fails
when the sentence becomes false, or rewrite the sentence.

**Review questions:**

- Does every claim in the docs and the PR body name a behavior that the tests pin?
- Does the PR body list every commit, the test counts and the gate results of the head commit?
- Does the upgrade note say what a user must do, including for hooks that now fire or files that now vanish?
- Does a comment describe enforcement that the code does not do yet?

## Working practices

These come from how M1 and M2 were run, and they apply to any change in this area.

- **Fix the class, not the instance.** When a finding lands, list the members of its class from this page (surfaces,
  sinks, spellings, entry points) and close them all in one commit with a table-driven test. In M1 each round closed
  only the reported instance and the next round found the next one: from the merge of #20 to the esprima fix there were
  five audit and verification rounds, nine review rounds on #22 and 26 commits, about 24 hours. The review of that fix
  then found another member of the class (an executable found in the working folder, class 10), and fixing that turned
  up two more (a `cmd.exe` that searches the folder, and `taskkill` run by name). The review of this page found a
  fourth, because the fix for the `cmd.exe` search had closed one lookup of the class and not the others: Bun's spawn,
  Node's and cross-spawn still found a bare name's `.exe` in the folder. Before you call a class closed, list every
  lookup that can find what it names and plant a decoy for each. An audit may report "no holes" only with a table of the
  surfaces it checked and the evidence for each row. The round-1 audit found nothing where rounds 2 to 4 found five.
- **Write the class matrix before the code.** When a finding lands, write its class as a matrix before you write the
  fix, and put it in the PR body: for approval display, the clients (terminal UI, Mini, ACP, VS Code) × the tools × the
  path spellings × the keys a model can add. Pin every cell with a test, and the review checks that every cell has one.
  M2 had the "fix the class" rule, but no fix wrote its list down where a review could check it: the approval-display
  class took rounds 4 to 6 and a check past the round cap across four clients, and is still open (Known gaps).
- **Every claimed rule has a test that breaks with it.** A fix that says "only declared fields are shown" or "the prompt
  shows every file" needs a test that fails when that rule is broken. In M2 the tests for a multi-file prompt checked
  strings and never drew it, so a fix that hung the terminal UI and Mini prompts was committed, and only round 6 found
  it. ACP's declared-fields filter was keyed by the permission action instead of the asking tool, and no test failed,
  because no row added a key the tool does not declare.
- **What blocks.** A finding blocks only if it breaks the promise at the top of this page on a default or demonstrated
  path. A hole that a clone can demonstrate is not a speculative edge case: fix it in the PR that finds it, and record
  the failure mode, the likelihood and the cost in the PR. Speculative hardening goes on a follow-up list. Waiting for
  the owner's word on gate-widening fixes cost M1 a round.
- **A suggested fix is a change.** Run planted negatives, or a control build that changes only that option, before you
  accept it. A suggested exemption let `.x-plugin/` through the vendor gate (#13), and the prescribed
  `autoloadPackageJson: false` broke package resolution in the binary (#22).
- **Build-now decisions go into the task.** A decision in the milestone plan marked "build now" is copied into the
  checklist of each task it names, and the review checks it. A decision with no owning task blocks the start. M1's
  decision for language servers, formatters, `{file:}` and `{env:}`, and config above the project had no owner after two
  specs and was found as a major in the review of #14.
- **Land a stack in order.** Agents never merge a pull request or delete a remote branch: the owner merges, bottom-up,
  and only after the review of the head commit approves. Retarget a child to `main` (`gh pr edit <n> --base main`)
  before its parent's branch is deleted, because GitHub closes a child whose base is deleted (#17 was closed that way
  and reopened as #18). #14 merged before #15, so #15's commits never reached `main` and were re-landed as #16. If a PR
  merged before its review fixes, open the follow-up the same hour (#19 and #20).
- **A dependent PR says so.** A PR that names helpers which only another open PR provides has `depends on #<n>` in its
  title, or stays a draft, because nothing else stops it from merging first. Once the other PR lands, check its names,
  paths and tests again on the merge commit. This page was written against the head of #22 and is such a PR.
- **A switch ships with its way back.** A PR that turns a feature off ships with the PR that lets the person turn it
  back on, or the stack lands as one. #14 alone would have switched off project config for every background-service user
  with no way to trust a folder.
- **Keep the baseline honest.** CI must be green on every run: a flaky test is fixed at its cause in the PR that meets
  it, never named and kept, and `docs/known-failures.md` lists no load flake, so a new flake cannot pass for an old one.
  A test that the milestone plan names as a gate must pass. Before a milestone closes, run the tests that skip on the
  developer's platform somewhere that runs them, or fix the CI that should.

## Known gaps

Not fixed in M1. Each entry is a place where the promise at the top of this page does not hold yet, or rests on a
decision that is still open. Do not claim otherwise in docs or in a PR, and do not widen one. An entry that names a task
is carried by it, and one that names none has no task yet: give it one. An entry reads `Accepted by the owner until
<task>` once the owner has said so in writing. The owner's rules of 2026-10-14 ("What ever reference is doing") and
2026-10-18 ("same as free-code-main repo does", "reference decides") count as that writing for the gaps the reference
decided to accept: FU-M1-013, FU-M1-026, FU-M1-050, FU-M1-080, FU-M1-088 and FU-M6-025. FU-M1-013, FU-M1-026 and
FU-M6-025 have an entry below that says so; the other three have no entry, and their register rows record the
acceptance. Any other entry is not accepted, so a
change that touches that surface fixes it or asks.

The program-wide register of every follow-up, these gaps included, with each one's carrier and status, is [follow-ups.md](follow-ups.md).

- **Decided: a drive letter mapped to a share is an ordinary path.** A trusted project's `@Z:/x.md` on a mapped network
  drive is read, where it was always refused before the outside rule, and an untrusted repository's one is still resolved
  and statted before `allow` refuses it (9b order). Unmapped `\\server` and `//server` spellings are refused before any
  disk access. `permissions-3a` closed FU-M3-003 by decision D9, which follows the reference: a mapped drive, a macOS
  firmlink and a Linux bind mount are paths of their own, so a deny written for the drive's spelling refuses a read
  through it and a deny written only for the share does not reach it (`permission/spellings.test.ts`, "permissions-3a
  test 15"; its bind-mount row needs `mount --bind`, see `docs/known-failures.md`). A word that a shell builds as it runs
  stays with `shell-safety-12`.
- **Decided: `model`, a provider and a budget are withheld.** The owner decided on 2026-10-08, choosing "Withhold
  all, now": "Every field that picks a model, provider or budget (top-level model, agent model and steps, side/title
  models, fallback_model, output_token_cap) is withheld in untrusted folders; Orbit uses your own settings until you
  trust the folder." `ConfigTrust.classification` therefore withholds, as `providers`, the top-level `model`, the
  `model` and `steps` of every agent (so also `agents.title.model` and `agents.side.model`) and the `model` of
  every command, from the config and from agent and command files (`test/config/trust.test.ts`,
  `test/config/agent.test.ts`), and `fallback_model` and `output_token_cap` the same way (the
  `output_token_cap` row in `test/config/trust.test.ts`). No command-file test pins the `model` of a command: `sanitizeCommands` is tested
  on a command record only.
- **Text that the person did not write: what is still open.** The terminal UI and Mini write control characters out of
  message bodies with `bodyText` or `outputText` (task `clients-ux-60`), and every sink of model, stored and provider text
  now has a drawn frame row (task `sweep-m6-a-tui-frames`, listed in How to test). Open, with no sanitizer: the markdown
  export of a session. The prompt history search and the stash list, which draw text that the person typed or pasted,
  have no escape of their own and rely on the renderer's guard, with no row of their own.
  The provider and model names, which `ConfigTrust` withholds from an untrusted folder (`providers`), pass `plain` in the
  Mini menu, the Mini status line, the full-screen picker's category header and flattened footer, `DialogModel`'s title
  and description (its Favorites and Recent sections too), and `local.model.parsed()`, which the prompt's model line and
  the Home welcome line draw (drawn rows: `test/cli/tui/dialog-select.hostile.test.tsx` and the prompt row of
  `test/body-sinks.test.tsx`; the Home line shares `parsed()` and has no frame row of its own). Five sinks draw a model or
  variant name with no escape of their own and rely on the renderer's guard (class 9, How to comply): Mini's turn
  summary and 'Show status' notice, the prompt's variant, `DialogVariant`'s titles and a subagent row's model name, each
  with a drawn row through `run` or `createRuntimeLifecycle`. A plugin's toast message passes `bodyText` in `ui/toast.tsx` (the
  "plugin's toast message" row of `test/body-sinks.test.tsx`). The window title passes
  `terminalTitle` (`test/util/renderer.test.ts`). Recaps are not drawn anywhere yet; they pass `bodyText` when
  `clients-ux-27` lands.
- **The `webfetch` tool and a proxy (the owner's exception, 2026-10-19, FU-M1-008).** `webfetch` asks per hop and, for a
  request that goes direct, passes `AddressGuard.check` and connects to the checked address, as Code Mode `fetch` does.
  The proxy is the first of `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` that holds an `http:` or `https:`
  address, for a URL of either scheme (the reference's selection). When `NO_PROXY` does not name the host, the request is
  sent to the proxy for the host name, as the reference does, and Orbit resolves and checks nothing: the proxy decides
  where it connects, so a cloud metadata address named by a host is the proxy's to refuse. A literal address, `localhost`
  and a name under `.localhost` never take the exception; other names that resolve to a loopback address (such as
  `ip6-localhost`) do, so a proxy on the same machine could reach the person's loopback for them, as the reference's
  would. When `NO_PROXY` names the host, Orbit pins the request to the checked address and the runtime applies its own
  proxy variables to that address: the request still goes through the proxy, as the address, unless `NO_PROXY` lists the
  address too. It is not a direct connection, which the reference makes (FU-M4-r3-no-proxy). Code Mode `fetch` keeps the
  rule without the exception. Proof: `test/tool-webfetch.test.ts` (the name reaches a recorded proxy target and no
  lookup runs; five rows pin that the request is handed to `fetch` for the checked address with no `proxy` option in
  the `NO_PROXY` and malformed-proxy spellings, which a mock cannot show connecting directly; the order of the four
  variables and the same proxy for both schemes in `proxyFor`; a metadata name without a proxy, and a literal address
  and `localhost` with one, are still refused).
- **A terminal UI plugin that first appears above the folder** while the UI runs is imported with no `config.updated` or
  `trust.updated` event. The structural fix is to walk from the server's project root (the owner's call, #20 re-review).
- **A headless run with no trust check.** `runV1Bridge` in `packages/cli/src/run/v1.ts`, exported from `@orbit/cli/run`,
  starts a run without `requireTrust`. Nothing calls it except an import-boundary test, so it is dormant. Whoever wires
  it in calls `requireTrust` first. It and `runNonInteractive({ auto })` also select the mode that skips permission prompts
  without the managed-settings check that the command handlers make (`bypassDecision`), so whoever wires them in adds it too.
- **A typed refusal that a public error flattens.** `ConfigCommandPlugin.UntrustedError` reaches a client only as what
  `Command.execute` makes of every failure, because a Protocol change was declined as out of scope (#15). A client
  cannot tell a trust refusal from any other failure of a command.
- **A bare name that is on no `PATH`.** On Windows cross-spawn resolves a bare name itself, in the working folder of the
  child first, with the extensions of `PATHEXT` and then with none, and starts the interpreter that the `#!` line of a file
  it finds names. `NoDefaultCurrentDirectoryInExePath` does not reach that lookup. `gitExecutable` no longer hands it a
  bare name (class 10; the control row of `test/util/git-executable.test.ts` shows cross-spawn running such a file),
  but `hg` does (only for a trusted folder, since `Project.resolve` and the Mercurial provider start none otherwise) and
  so does `az` (the token command of the Azure provider, started in the folder that the server runs in). The fix is in the
  spawner: find the program with `which` and fail for a name that is not found. It changes what a relative `PATH` entry
  of a child does, which is the owner's question above. Register row FU-M4-001, task `sweep`.
- **`@orbit/client` starts a bare `orb` on Windows.** With no `options.command` the client starts `["orb", "serve",
"--service"]` through `node:child_process`, so a host on Windows whose working folder holds an `orb.exe` can start that
  one. The client may depend only on Schema and Protocol, so it cannot use `which`. Documented, not enforced
  (FU-M1-075): the client README tells a host to pass an absolute command or to set `NoDefaultCurrentDirectoryInExePath`.
- **A relative `PATH` entry in a child's environment.** `which` now skips every `PATH` entry that is not absolute (`.`,
  `bin`, `node_modules/.bin`, and on Windows a drive-relative or root-relative entry), so Orbit's own lookups never find
  a program in the working folder that way (`util.which` in `packages/util/test/which.test.ts`). A child that is handed a
  `PATH` with an explicit relative entry still searches it: a hand probe with Bun 1.4.2 on Windows had `cmd.exe` run a
  project `.cmd` through a `.` entry even with `NoDefaultCurrentDirectoryInExePath` set (no test pins this). That needs the person's own `PATH` or the person's own config to name
  the entry, because an untrusted project's `env` is withheld whole (the `env` rows in `core/test/config/env.test.ts`).
  Accepted by the owner (FU-M1-013, 2026-10-18): the reference hands a child the person's `PATH` as it is, and no task
  carries it.
- **The external editor** is fixed (FU-M1-014, task `clients-ux-14`). `openEditor` and `openFile` in
  `packages/tui/src/editor.ts` share one launcher: the editor is found with `which` on `PATH` alone, started by the path
  that was found through cross-spawn with `ProgramLookup.environment(undefined)` and no shell, so a `code.cmd`,
  `vim.bat` or `code.exe` in the folder it runs in is not the one that runs. It calls cross-spawn directly and not the
  spawner, which sets `windowsHide` on every child and so would hide an editor the person has to see. Proof:
  `test/editor.test.ts` "starts the prompt editor from PATH and never a code.cmd, code.exe or vim.bat in the folder it
  runs in" (Windows; decoys, a control that runs each decoy by its path, and `NoDefaultCurrentDirectoryInExePath` deleted
  first). A value that needs `cmd.exe` no longer starts (upgrading notes).
- **VS Code, more than one folder** is fixed (FU-M1-015, task `clients-ux-21` part 5). The chat works in one folder,
  the one in view when it first connected, and its trust question and banner are about that folder. The Runs view and
  the terminals now take that same folder from `Controller.workFolder`, which is given only when the server says the
  folder is trusted: an action connects and asks about it first (the chat's gate, once), a listing asks nothing, and a
  refusal names the folder in the advice form, or tells a service older than workspace trust to restart. A listing never
  connects: before the chat has, the Runs view lists the folder of the file in view through `orb flow ls`, whose own
  gate refuses an untrusted folder, and follows the editor to another root. The views list again when the trust answer
  changes, the chat connects or the workspace's roots change, and name the folder by its whole path when another root
  has the same name. A refresh reads the folder's trust once, and each expanded run lists its steps in the folder that
  refresh named, with no trust read of its own; a run whose steps cannot be read shows the error as its one child and
  leaves the views' description and message alone. Proof: `packages/vscode/test/extension-folders.test.ts` (two roots,
  the chat in one and the editor in the other; the untrusted folder, trusted later; a failed trust read, an old service
  and an `orb` that does not start; a listing before the chat connects; two roots of the same name; a root removed,
  reordered or added; 'a refresh of the Runs view reads trust once ...'; 'a node listing that fails shows its error on
  that run only, and the views still name the folder'). The diff review
  reads only inside the session's folders as the server names them and inside a window folder
  (`packages/vscode/test/diff-review.test.ts`, "the session's folders as the server names them").
- **VS Code, the part that loads `vscode`.** `extension.ts`, `runs-view.ts`, `forms.ts`, `ui.ts` and the webview import
  `vscode` or the DOM.
  `test/extension-trust.test.ts` and `test/extension-review.test.ts` load `extension.ts` with a stand-in `vscode`, and
  the review's glue (the file system it registers, the diff it opens, the tabs it closes, its commands and messages) is
  pinned there; the real editor is not. `test/extension-folders.test.ts` does the same for the terminals and the Runs
  view, whose folder and trust question it pins. What the rest does with trust (the banner, the status bar item, the
  dialog and the command) is not exercised by any test or by a recorded manual run. The logic behind it is in `Controller`,
  `trust.ts` and `program.ts`, which are tested. That includes the refetch of the model list when the trust check starts
  to answer after a restart of an old service. No task yet.
- **Resuming a run in a folder that is not trusted** (M4 round 6, register row FU-M4-r6-resume-store). `orb flow
resume`, `orb eval --resume` and `orb flow replay` refuse such a folder before they open its run store, because a store
  that a clone ships decides where a resumed run's reviewer and checks work and which sessions its team continues
  (`packages/cli/test/trust.test.ts`, the rows for a run store that the clone ships). Letting them run there again needs a
  narrower check: accept a stored worktree only when it is the folder `Git.worktree` makes for that repository, run and
  node, accept a team member's session only when the run made it, and take no default model or eval models from the
  store, since the owner withholds the choice of a model from an untrusted folder. In a trusted folder a resumed run
  still takes all of these from the store as it records them. No task yet.
- **Build checks.** The build fails on every name that the bundler leaves to the runtime of the compiled binary,
  unless it is another output of the build, a module of the runtime or an entry of `leftToRuntime`: `verifyExternals`
  reads the bundler's metafile, so it covers a split build, a guarded `require`, a caught `import()`, a `#` name and a
  name in the build's `external` option alike (`packages/cli/test/verify-externals.test.ts`, which also builds the real
  CLI graph with the plugins of `build.ts` and checks it). It reads a `*` in `external` as Bun does ("reads the external
  entry %p as Bun does for %p", each row asking Bun first). A plugin that makes a name external fails the build where
  it does so, through an `onResolve` result or a change to `config.external` or `initialOptions.external`, in `setup`
  or in `onStart` ("refuses %s"); the metafile cannot tell such an import from a dropped one, so the check could not
  fail it afterwards. A plugin with native code (`onBeforeParse`) is not covered, and the build uses none. An entry of
  the table passes only its exact specifier and the import kinds its reason covers, so a `require` of node-gyp or of
  its script, a static import of it and an `import()` of a subpath of `node-fetch` fail ("fails %s, which the table's
  reason does not cover"). A static import of a specifier that starts with `//` or a URL scheme fails, since Bun
  builds it without resolving it ("fails a static import of %s (%s)": `http:`, `https:` and `//host` fail the check,
  `file:` fails the build), and "a static import of a // or URL specifier runs a file that the build does not hold"
  shows a compiled binary loading one through this machine's administrative share on Windows and from `./http:/` in the
  folder on Linux. The metafile does not list a lookup that the bundler did not resolve, so `verifyRuntimeLookups`
  parses the source of every input and denies each lookup that no rule of it passes ("fails %s", one row for each
  spelling and use: among them `?.["require"]`, a parenthesised `import.meta`, a comment inside it, `import.meta` bound
  to a name or read with `Reflect.get`, a `Worker` in parentheses, by its quoted name, aliased, imported or destructured
  under another name, named with a unicode escape, through `Reflect.construct`, of a name in parentheses, after a
  comment, with `as`, `!`, `satisfies`, an assertion, a spread, a comma, a conditional or a join; `require` through
  `.call`, `.apply`, a comma, an alias or `globalThis`; what `createRequire` returns, called, aliased, imported under
  another name or read from `node:module`; `dlopen` of `bun:ffi` and `process.dlopen` of a file; a free `require` with
  a second argument, of a spread, of a name after a comma or called with `?.`, and an `import()` of a name after a
  comma; a `require`, an `import()` or a `Worker` of a name that `import.meta.resolve`, `require.resolve`, the
  `.resolve` of a `createRequire` result, `Bun.resolveSync` or `Bun.resolve` returns; each of those resolvers asked for
  a fixed name, read as a value or reached through `Bun` bound to another name or destructured; and a computed name
  given to `require`, `import()`, `new Worker`, `dlopen` or a `createRequire` result, a `Worker` of a path beside the
  module or of a URL, and a loader's name taken by a variable or a destructured parameter; and for the loaders that
  `runtimeSurface` adds, `cc` of `bun:ffi` through its namespace, its `default`, a `require`, an awaited `import()`,
  `getBuiltinModule`, a quoted name and a destructuring under another name, `bun:ffi` and `node:module` passed on, an
  `import()` of `bun:ffi` that is not awaited, `loadExtension` of a `Database`, of a `node:sqlite` `DatabaseSync` and
  renamed, `Database.setCustomSQLite`, `Bun.FFI.dlopen`, `importValue` of a `ShadowRealm`, `runMain`, `_load`,
  `_preloadModules`, `_resolveFilename`, `_findPath` and `register` of `node:module`, `run` of `node:test` and of its
  `test` function, `Bun.plugin`, `Bun.build`, `Bun.cron`, a `ModuleGraph` of `Bun` asked to import a file by a
  relative path or a path under the working folder, destructured under another name, bound to a name from the global
  `Bun`, read from an awaited `import()` of `bun`, its `current` and the `run` of its prototype, `scan`, `transform`
  and `transformSync` of a `Bun.Transpiler`, and a `Transpiler` imported from `bun`, destructured under another name,
  bound to a name from the global `Bun` or read from a required `bun`, `Bun` read from the global object or
  destructured,
  `getBuiltinModule` of a computed name, and a `require` or `import()` of `node:quic`, a module of the runtime that the
  table does not classify). The rows that sit at the top of a module are whole files ("fails %s" of `declaredLookups`:
  an import of `cc`, `run`, `plugin` or `runMain`, renamed or by a quoted name, a default or TypeScript import used for
  an owned loader, a re-export of `cc`, of all of `bun:ffi`, of it as a namespace or of the default of `node:module`,
  `bun:ffi` or `require` in an exported declaration, an import of `ModuleGraph` from `bun`, and `import "node:quic"`),
  and "passes imports and exports of a
  module the check follows that take nothing that loads" is their control. "each lookup that verifyRuntimeLookups
  refuses loads the folder's code in the compiled binary" shows every row that loads code running the folder's file
  (among them `importValue` of a `ShadowRealm`, both `runMain` rows and the five `ModuleGraph` rows that import a file;
  "a ModuleGraph of the compiled binary loads the folder's file, and fails for one the folder does not hold" is their
  control, and the seven `Transpiler` rows run the folder's macro file; "a Bun.Transpiler of the compiled binary runs
  the folder's macro file, except through scanImports or macro: false" is theirs), and the folder's file opened for each row that
  names a `./native-` file: each `dlopen` row, each `cc` row, whose binary compiles the folder's C file, and the three
  `loadExtension` rows. `setCustomSQLite`, `_load`, `_preloadModules`, `register`, `run` of `node:test`, `Bun.plugin`,
  `Bun.build` and `Bun.cron` have no compiled proof; the check denies them by their classification. The spellings that the bundler does follow, a
  `require` or `import()` of a name in parentheses, after a comment, joined or in a template, `(require)(...)`,
  `require?.(...)` and `module.require`, are listed in the metafile ("verifyExternals fails %s"). A read that loads
  nothing, a module of the runtime named by a plain string literal, a type, a declaration, and a free `require`,
  `require.resolve` or `import()` whose name the metafile lists pass ("passes %s"), an input that does not parse fails
  ("fails an input that does not parse"), and only inputs that the JavaScript loader reads are parsed ("reads each input
  the JavaScript loader reads, and only those"). Each entry of `lookupsInDependencies` passes only its own text in its
  own input ("passes a lookup that lookupsInDependencies names, in its input only"). The held `dlopen` tests reject
  literal first arguments and check Orbit's two calls against their source. The source scan also checks files outside
  the CLI graph for `dlopen`, `process.dlopen` and `LoadLibrary` variants. In "a lookup that lookupsInDependencies
  holds loads nothing from the folder the binary starts in", the compiled fixture opens `kernel32.dll` by bare name.
  Windows loads it from System32, while on Linux Bun opens the folder's file. The fixture also loads OpenTUI, which
  never asks Bun for `node:ffi`, while on Linux Bun finds a `node:` name that it does not know in the folder's
  `node_modules`. "a native library that lookupsInDependencies holds for being embedded loads from inside the
  binary" pins the reason of the fff and bun-pty entries: a build that compiles as `build.ts` does folds the platform,
  the architecture and `FFF_LIBC` and embeds each library, so the binary opens its own copy while the folder holds a
  file of each name that the lookups would find there. The other reasons describe the code of a dependency at its
  pinned version, and no test pins them: re-read an entry when its package changes, which the check of the real graph
  forces, since a changed lookup is a new text. "an entry holds a lookup that the build for one target drops and the
  build for another lists" builds isexe's branch with `process.platform` defined as a compiled build defines it: for
  Windows the metafile does not list `require('./mode.js')` and the entry holds it, for Linux the metafile lists it,
  and in another input it fails. The check parses the source file, so it judges the source of an input
  that a plugin replaces (js-yaml's `js/function` type, fff-bun's download module, debug's lookup of `supports-color`
  and the watcher binding, which `lookupsInDependencies` holds for that reason), not what the plugin returns.
  `verifyArtifact` still scans the output text for a `#` name in the forms Bun writes in an unsplit build
  (`packages/cli/test/verify-artifact.test.ts`), which catches a name that a dependency builds while it runs; its alias
  set covers the whole file, so a minifier that reuses the alias name for another call could fail the build wrongly.
  That is why `verifyRuntimeLookups` reads the sources, where an alias is bound in the file that uses it: in the
  minified binary the runtime's own alias of `import.meta.require` and the bundle's take one-letter names that many
  other calls in the bundle share. `provider-compiled.test.ts` and `pdf-compiled.test.ts` import the autoload options
  instead of copying them. The code-loading APIs of the ban list fail the build wherever the bundle uses them, whatever
  their argument, unless an entry of `lookupsInDependencies` holds the use with its reason: any use of `bun:ffi`
  (`dlopen`, `cc`, `linkSymbols`, `CFunction`), `Bun.FFI` and `process.dlopen`, `loadExtension` of a SQLite database,
  `node:vm` and `node:wasi`, `createRequire`, `_load`, `_resolveFilename`, `_extensions` and `_compile` of
  `node:module`, `Bun.plugin`, and `compile`, `compileStreaming`, `instantiate`, `instantiateStreaming`, `Module` and
  `Instance` of `WebAssembly`; and with them `node:repl`, `node:inspector`, `startRemoteDebugger` of `bun:jsc` and a
  `ShadowRealm`. "fails %s" has a row for each spelling that round 9 reported (`vm.runInThisContext` of a file's text
  through a default import, `runInNewContext` imported by name, a `require`, an awaited `import()`, `getBuiltinModule`
  and `import.meta.require` of `node:vm`, `new WASI`, `linkSymbols`, `CFunction` and `ptr` of `bun:ffi`, and each
  loader of `WebAssembly` given a file's bytes), and "each lookup that verifyRuntimeLookups refuses loads the folder's
  code in the compiled binary" shows the `node:vm` rows running the folder's script and the `WebAssembly` and WASI rows
  running the folder's program. What remains open (FU-M6-005) is a loader reached through reflection: a name that the
  source computes and binds to a name that is not a loader's (`const load = globalThis[name]`, `Reflect.get(globalThis,
"Worker")`, a module namespace such as `nodeModule[key]`), or an object read through `Object.getPrototypeOf` or
  `.constructor`; and code compiled from a string by `eval`, `Function` or the constructor of an async or generator
  function, which `runtimeSurface` classifies as `string` and the check does not follow. A loader on an object that
  only a call of the runtime returns is open too (FU-M6-006). Starting a program (`node:child_process`, `fork` and
  `setupPrimary` of `node:cluster`, `Bun.spawn`, `Bun.$`, `Bun.which`, `process.execve`, and on the prototypes the walk
  reaches, `spawn` of a `ChildProcess`, `run` of a `Bun.$` promise, `Bun.$.Shell`, a `Bun.Terminal` and the page a
  `Bun.WebView` shows) is the program lookup rule's, not this check's. Look for those in the unminified bundle when a
  dependency changes. The real CLI graph holds no use that `verifyRuntimeLookups` refuses
  outside the table, and the table no entry that the graph does not use ("the cli build graph has no external outside
  the table" runs the check on it). A
  caught `import()` of a name the bundle does not hold loads the package from the folder the binary starts in, unless
  Bun carries the name itself: "a name the table holds because Bun carries it loads nothing from the folder the binary
  starts in" pins both, the bare `node-fetch` and two controls that run the folder's code, `node-fetch/lib/index.js` and
  a name that Bun does not carry. The same row pins that a guarded `require` of a name Bun does not carry runs nothing
  from the folder on Bun 1.4.5; the check fails it all the same, so that a change in Bun cannot open that lookup.
  The `node-gyp` entry holds only while Orbit installs with scripts off: re-check it before that changes.
- **The PDF child has no memory cap.** Read no longer parses a PDF in the server (FU-M1-019, closed by
  `sweep-m6-b-pdf`). `Pdf.read` (`packages/core/src/tool/pdf.ts`) starts one child per read
  (`packages/core/src/tool/pdf-child.ts`, or the compiled binary again with `ORBIT_PDF_CHILD` set) in the temporary
  folder, with only that variable in its environment, and gives it the bytes, never a path. It starts the child through
  the host's own spawner, never the spawner of a Location placed on a workspace, and a host that can start no process
  refuses the read as one whose reader could not be started. The count and the cut share one walk of the page tree,
  down from the root through `/Kids` on a stack of its own and at most 1,000 levels deep: a root that is not a page-tree
  node or names a parent, a node with kids but no `/Type /Pages`, and a node or page whose `/Parent` is not the node
  that lists it are refused as corrupt. A `/Kids` entry that names a node already reached, names a missing object or is
  no dictionary is passed over where it is read (class 7: one bad entry costs only itself). The walks use parallel
  index stacks with no frame object, closure or map per node. The nesting check shares one stack of dictionary
  values and the cut shares one stack of keys. Neither walk allocates an array per dictionary to enumerate its
  children. In `tool-read-pdf.test.ts`,
  "counting pages raises peak memory by less than 1.2 times the increase from parsing alone" checks that bound
  for eight files. Three list one page reference followed by 300,000, 500,000 or 650,000 in-place pages.
  The others contain 6,000,000 one-element arrays, 500,000 empty `/Pages` children, 15,000,000 numbers in
  `/Kids`, an array of 4,000,000 numbers, or 5,000,000 references to the same page.
  A page reads the keys it inherits from one slot per key and open level, filled from the level above as each node
  opens, so the count costs time in its pages, not its pages times its depth: "a valid deep, wide page tree is counted
  in time linear in its pages" counts a 999-level chain over 1,000,000 and over 600,000 in-place pages within 5 s of
  processor time each, and its Read row is asked for a range for the 1,000,000-page file within the count's deadline.
  The page tree's depth limit, `MAX_NESTING`, also holds for arrays and dictionaries
  nested in place: a file with one deeper in any object is refused as corrupt by the count, so for every range too,
  because the library's parse and its save of a cut go down nested values on the call stack (measured on
  Windows, the smallest stack: they fail past about 13,000 levels). The cut copies the pages of the range that walk
  found, with what they inherit, and copies each object they refer to once, and fills each nested array and dictionary,
  in one loop, so neither a long chain of references nor deep nesting costs stack. Every value the
  pages inherit is copied once for the whole range too, whatever its kind: a reference names its one copy, a number
  (a few hundred bytes of text at most) stays on each page, and any other value written in place (an array, a
  dictionary, a string, a hex string, a name, a stream, a boolean) is written once and each page names it by reference
  ("cuts pages 1-20 with one copy of every kind of value they inherit, under each inheritable key"; "cutting pages 1-20
  that inherit 600,000 in-place arrays grows the peak less than 2.6 times the parse's", where a copy per page grew it 20
  times; "cutting pages 1-20 that inherit a 20 MB in-place string adds less than 10 times the source's size to the
  parse's peak", with the hex string, name and stream rows beside it, where a copy per page added about 100 times). A
  reference to a page of the range names its copy; every other page or page-tree node the copy meets, named by a
  reference or written in place (a page's `/Parent`, a link, an annotation's page, an action, a form's dictionary, a
  private entry), is written as null, so a cut holds the pages asked for and nothing of any other page. A page that
  holds an inherited key as null takes the inherited value too, and the cut's copy of it never reads the target's own
  references as the source's ("a page that holds an inheritable key as null inherits it, and the cut takes no other
  page's object", one row per kind under each key, where another page's content stream had taken the value's place).
  The child writes the count, then for a range the cut from the same parse, and exits,
  so the library's memory and its pool of interned references go with it. The count must arrive within 10 s of the
  start and the cut within 120 s of the count; a missed deadline, a child that ends without the line it owes and an
  answer past the stdout bound each end the child and refuse the read with one log line, and an interrupted read ends
  it too. Proof: the "Read parses a PDF in a child that exits after each read" rows of
  `packages/core/test/tool-read-pdf.test.ts` (P2 to P9 and P12, the workspace and no-spawner rows, the depth row, the
  nesting row with eight places a nested value can sit at the limit and one past it, the cut's stack row, and
  2,000 generated page trees, some with nested values, cut for every range in a child process, and "a cut holds only the pages asked for,
  whatever names another page", eight ways to name a page crossed with eight kinds of page object), its "a hostile PDF costs the reading process no memory" rows (five reads of a doubled-Flate file and a
  file of 500,000 references grow the reading process's heap by less than 50 MiB, against more than 50 MiB when the
  same files load in process), and `packages/core/test/pdf-compiled.test.ts`. Still open: the child itself is not
  capped in memory, as the reference caps neither of its programs, so a hostile file can still take a lot of memory
  for up to 130 s, in the child only. The parser evaluates nothing (`tool-read-pdf.test.ts` plants a script action and
  a marker).
- **A rejection with feedback inside Code Mode, and ACP.** The step stops its tool queue when a direct tool call fails
  with a permission correction (`session-runner.test.ts`, `mcp.test.ts`). A Code Mode program turns the same rejection
  into an error result, so the calls queued behind its `execute` call still start and can ask (task `tool-runtime-6`
  and `tool-runtime-7`). The ACP client does not close the permission prompt of an interrupted call yet, and no
  bundled client reads `metadata.queued`.
- **Shared approvals.** A project's ID comes from its remote URL, so a folder that names the same remote shares the
  saved "always allow" approvals.
- **Git in the folder.** Git applies the config of the folder it runs in (`.git/config`, its includes, `.gitattributes`
  and the hooks), which can name programs for git to run. `Project.resolve`, the Git VCS provider and the location
  watcher start no git in a folder that `WorkspaceTrust` does not trust, and read its files instead (`GitLayout`;
  `test/project-git-trust.test.ts`, `test/vcs-git-trust.test.ts`, `test/filesystem/watcher.test.ts`, each with a trusted
  control and with the plain git command of each key as the proof that the key is live). The undo snapshot starts no git at all while the folder is not trusted, so those steps have no undo (`test/snapshot-untrusted-git.test.ts`, `test/snapshot-trust.test.ts`), and the worktree list (`test/worktree-untrusted-git.test.ts`) starts none in the folder's own repository. The read calls
  of the `Git` service run only behind those gates: `Project.resolve`, `WorktreeGit`, `Lsp.ignored`, `InstructionNotes`,
  `VcsInstructions` and the snapshot check trust first, none of them lets git look for a repository above the folder
  that was trusted (`test/git-passed-over.test.ts`), and the repository cache works only in Orbit's own clones
  (`test/worktree-untrusted-git.test.ts`, `test/lsp-ignored.test.ts`, the "starts no git process in an untrusted folder"
  row of `test/instruction-notes.test.ts`, `test/session-context-vcs.test.ts`). In a trusted folder `status.short` reaches
  `core.fsmonitor` and clean filters, and `history.recent` reaches `gpg.program` when `log.showSignature` is set
  (`test/git.test.ts`; a fact about the commands and git versions the tests ran with, 2.52
  on Windows and the container's on Linux). Orbit's git starts no git inside a submodule, so in a trusted repository a
  gitlink whose `.git` names a repository that is not trusted runs none of that repository's programs
  (`test/git-gitlink.test.ts`, `packages/flow/test/git-gitlink.test.ts`). What remains: `Worktree.create` and `Worktree.remove` through a strategy other than the git one,
  and the worktree tools of the model, which run `git worktree add` and `remove` in a trusted folder and so run its hooks and filters of the
  folder (`agents-extensibility-28`); the shell sandbox's `.git/hooks` and `.git/config` (`shell-safety-18`); read-only
  git in the shell tool (`shell-safety-12`); the `orb flow` commands that open the run store (`ls`, `show`, `cost`, `trace`,
  `approve`, `watch` and `clean`), which asked git for the repository root with no trust check, and `clean` removed
  worktrees with it (register row FU-M4-002, fixed: `clean` asks `requireTrust` first and the readers find the root from the files),
  and `orb flow run`, `resume`, `replay` and `orb eval`, which started git in the folder for its root, head, changes,
  worktrees, commits and merges, so that `core.fsmonitor`, a clean filter or a hook of an untrusted clone ran
  (fixed: `run` and `evaluate` take `trusted`, the commands pass the answer of the server after `requireTrust` and `replay`
  passes false, and with it false the runner starts no git and finds the run store from the files; since round 6
  `resume` and `replay` refuse an untrusted folder before they open the store;
  `packages/cli/test/trust.test.ts`, the rows for `core.fsmonitor`, `filter.<driver>.clean` and `hooks/post-checkout`, each with a
  trusted control; the tasks of an eval still run agents, whose sessions take no undo snapshot while the folder is not trusted).
  Two gaps listed here are closed: a folder that is not trusted shows no branch, changes or diff, and the trust question
  and the footer's "Untrusted" mark now show for every such folder, whatever it holds (FU-M4-003; the reference reads
  nothing from git before trust either), and the question whether a trusted folder's git may follow its `.git`
  elsewhere is now answered from the files before git starts, so git no longer reads the config of an untrusted
  repository, includes and all, to answer it (FU-M4-344, the `GitAccess` bullet in the inventory). A project is still named by the remote URL in the folder's config, which a
  clone can write (Shared approvals, above). Mercurial was never part of this gap: neither `Project.resolve` nor the
  Mercurial VCS provider starts an `hg` in a folder that `WorkspaceTrust` does not trust
  (`packages/core/test/project-hg-trust.test.ts` and `test/vcs-hg-trust.test.ts`, each with a trusted control that does
  start it), because `hg` loads the `[extensions]` and `[hooks]` of `.hg/hgrc` into whatever it runs there (class 1).
- **The hooks of the person's own git config during a snapshot** (M4 round 3 re-check; closed in round 7). The hooks of
  a global or system `core.hooksPath`, and `init.templateDir`, ran while an untrusted folder was captured from Orbit's
  own git directory, with the folder as the working directory. An untrusted folder now gets no snapshot and no git at
  all (the Snapshot entry of the inventory), so they no longer run there; in a trusted folder they run as for any git
  command the person starts.
- **The dormant `instructions` config key** needs the same real-path guard when it is wired in (M4). The `@path` imports
  of prompts-context-9b do not wire it; it stays unread and its guard waits for whichever task wires it. Its schema
  description says it is not read yet, and "sends no file that the instructions key names, in the global config or a
  trusted project's" in `test/session-instructions.test.ts` pins that no file it names reaches the request; that test
  changes with the task that wires the key.
- **Tests that skip.** The hook-executing tests skip on win32 and the real-symlink tests skip without the privilege, and
  CI could not run in M1, so neither kind has run yet. Run them on Linux and in Git Bash before a milestone closes.
- **Lint noise.** `bun run lint:effect-patterns` carries 27 standing diagnostics, so a new violation of the AGENTS.md
  style rules (nested service yields, `else`, import aliases) hides among them. Bring it to zero or make it fail on the
  files that a change touches.
- **Paths in shell command text.** The shell asks about its workdir, the folders of `cd`, `pushd` and `Set-Location`,
  and the plain words and redirect targets of a command that a link in an untrusted project leads out of it
  (`ShellParse.operands`, `FileAccess.escaped`). It does not ask about a path the command builds as it runs (a variable,
  a substitution, a glob before the link's name, quoting that the scan does not undo), one a script or program opens by
  itself, or a path in the text that names a place outside the project directly, such as `cat ~/.ssh/id_rsa`, which the
  Bash approval shows but no folder question names. Task `shell-safety-9` (M3) carries the shell analysis. A read
  through a wildcard is judged by its folder only: a glob spelling of a file can still read past a Read deny on that file
  (the per-match check was reverted in round 8 after it kept opening holes, and is a follow-up carried by
  `shell-safety-12`). A leading assignment or a wrapper (`FOO=1`, `timeout`, `nice`, `env`) is not looked through
  either, so it can step around a Bash deny rule (also a follow-up carried by `shell-safety-12`). The output files of `sort`, `uniq`, `find`, `tree` and `sed` are writes (`outputs` in `shell/paths.ts`,
  pinned by `paths.test.ts`). A `git` output file (`git diff --output`, `format-patch -o`, `archive -o`, with or without
  `-C`) is not checked as a write, and a word shaped like an assignment as an argument (`cat x=~/s`) has its `~` read literally, although
  bash expands it (`paths.test.ts`; `dd if=~/x of=~/y` is expanded, as bash does, and `sed` refuses such a word); both were reverted in round 9 after the placement kept opening holes, and are follow-ups carried by
  `shell-safety-12`. Other writers and interpreters are not modelled.
- **A search of a folder and Read rules (closed by `permissions-3`).** Grep and Glob ask the Read rules about the path
  they search, and then about each file a search of a folder finds, by its own path, with no question
  (`SearchFilter.make` in `tool/plugin/search-filter.ts`): a file that a Read of it would be denied is left out of every
  Grep mode and of Glob before anything is sorted, counted or paged, and a file whose check fails, or is made after the
  service has closed, is left out too (class 7, `tool-grep-read-rules.test.ts`). Ripgrep does not follow a link while
  it walks, so a link in the folder to a denied file is not searched; a folder that is itself reached through a link has
  each file decided by where the link really leads as well (`FileAccess.realPlace`), in a trusted project and in an
  untrusted one that the link leads out of (class 4, "a deny of the real place holds for a file found through the link"
  and "... through a link out of an untrusted project"). Only a deny leaves a file out,
  as the reference does: an ask on a found file, such as the `.env` ask, neither asks nor stops the search. The `LSP`
  tool checks only the file it is called on, as the reference does: the places it returns in other files are listed
  whatever their Read rules say (`tool-lsp.test.ts`, "references in a file under a Read deny are listed").
- **A share named before anyone is asked (closed for the file tools by `permissions-23`).** `FileAccess.resolve` now
  refuses a UNC, `\\?\Volume{…}` or `\\.\` path with `file.spelling` before any disk is read, unless the path is in
  the project's folder. `ProjectTrust.escapes` reads a link's target one part at a time and names a share as the link
  says without opening it, and `FileAccess` refuses a place that a repository link leads to when it is a share, in any
  spelling (`\\localhost\C$\…` included, which names a local folder that the person's rules write as a drive path, so a
  question about it would have turned their deny into an ask), with the same `file.spelling` failure, before any
  question: for a tool's path (`resolve`, so Read, Write, Edit, Grep, Glob and a shell `workdir` when the call runs; the scheduling check on the same text, `ShellTool.concurrent`, answers false for a share workdir, or one reached through a link of the project, and never opens it: the links are read one part at a time with `readlink` only (`LinkShare.ofSync`), pinned in `tool-shell-concurrency.test.ts`; the shell gate leaves a share that only a comment or an unreadable input names unresolved and asks the disk nothing about it, pinned in `shell-guard.test.ts` and `link-share.test.ts`) and for the plain
  words of a shell command (`escaped`). A part with `~` below such a link is refused the same way, because looking up
  its long name would read the folder the link leads to. A link to a device path (`\\?\Volume{…}`, `\\.\…`) reads
  back in the NT form `\??\…`, which `ProjectTrust.escapes` names as the device path it is (the `orb acp` rows found
  that a first version took it for a folder named `??` and asked). The first review found the `~` case (6 seconds to connect to
  the host), the third the admin-share target. `file-access-spelling.test.ts` wraps `FSUtil.Service` in the test layer,
  records every path it is called with, and asserts that none starts with `\\` or `//` in the rows for a share given
  directly (nine spellings, trusted and not, `resolve` and `escaped`), for a link to a share in six spellings
  (every kind of path a tool resolves, `~` parts, a shell word), and for the person's deny row beside the junction
  control (the link rows and the deny row also assert that only `readLink` names the link or a path below it, which the
  recorded drive path would otherwise hide from the share check); the link rows need Developer Mode and fail instead of passing without it. The `orb acp` table in
  `permission-files.subprocess.test.ts` crosses every row of `linkRows` with the six link targets untrusted, and the
  first with the person's deny and, trusted, with a control that expects one folder question naming the share (answered once and rejected, nothing opened on a reject). What remains: a share named in a shell command's text
  directly, which is asked about as the shell asks, or in a path that a loader other than the file tools reads, such
  as a `{file:path}` reference, and a mapped network drive, which is a drive letter.
  The file tools (Write, NotebookEdit, Patch) take a file's lock only after `FileAccess` has checked the path, because the lock key
  resolves the path on disk; `tool-share-lock.test.ts` pins it twice: its share rows pin the three share spellings across those tools, and its link rows (a repository link whose real place is a share, in an untrusted project) pin the lock order.
- **Other spellings of the project folder (closed for the file tools by `permissions-23`).** A path that named the
  project through another spelling of its own folder (`C:\Documents and Settings\…`, `C:\Users\<me>\Local Settings\…`,
  or a link to the project) was decided as outside the project by its spelling, so a repository link inside it was not
  followed (shown over a real `orb acp` in M2's final check: the global config folder's files moved aside, and its
  provider key sent to the model). `FileAccess.resolve` now resolves each part of such a path from its root, takes the
  first part that is really inside the project as the start, and decides the rest under the project's own folder, so
  `ProjectTrust.escapes` follows the repository's links and `Target.place` and `escaped` are set as for the plain
  spelling, and the rules see the project-relative name. `\\localhost\C$\…`, `\\?\Volume{…}\…` and `\\.\Volume{…}\…`
  are refused (see the entry above). Pinned by the table in `file-access-spelling.test.ts` (deny, ask and trusted rows
  for each spelling) and by the `orb acp` table in `permission-files.subprocess.test.ts`, which fail on the code before
  the change. The paths a shell command names in its text (`FileAccess.escaped`) are anchored the same way before
  `ProjectTrust.escapes` follows them (`cat "<spelling>/cfg/orbit.json"` meets the folder question of the plain
  spelling), and the `orb acp` table crosses every row of `linkRows` (Bash workdir, `cd`, path words, `cat` and
  redirect, PowerShell, Grep, Glob, Read, Write) with every real spelling, untrusted with `once` and `reject`, trusted,
  and under a person's deny of the config folder, and the refused spellings with Bash workdir, Grep and Write. A drive
  that is made from the project's folder (`subst Q: <project>`) is anchored too, because the root is the first part
  asked about. An 8.3 short name of the project's folder, or of a folder above it, is expanded to the long name first, and the anchor, not a difference from the long name, says the path is in the project (the review found that the first version decided such a spelling as outside it, because the expansion gave the project's own name). The core table and the `orb acp` table have these rows, and fail on a Windows volume that makes no 8.3 names rather than pass without them. What remains: a path that goes through a link that is not in the project and that leads into it by a
  route this walk cannot read (a mapped network drive); a word of a command that a shell builds as it runs.
  `permissions-3a` part 2 closed three more spellings, pinned by `permission/spellings.test.ts` (and the slices of its
  spelling table, `spellings-part2.test.ts` to `spellings-part4.test.ts`) through the runner:
  a session started in a folder reached through a junction, a link, an 8.3 short name or a drive made with `subst` has
  each file tool's place also decided under the folder's real spelling, as a lead that a deny or an ask meets and an
  allow does not ("permissions-3a test 12", FU-M3-058; `FSUtil.Service.resolve` now gives long names, FU-M3-125); a
  shell word that climbs with `..` after a link is placed both by its name and where the system opens it, the link
  followed first, on every platform and in every shell (`FileAccess.opens`, "a link followed by ..", FU-M3-325;
  `permission/shell-climb.test.ts`). Orbit places words only in code it models, a list: straight-line code (commands
  joined by `;`, `&&`, `||`, `|` and `&`), whose folder changes it follows in order and both ways, by every spelling of a
  change (`builtin cd`, `command cd`, FU-M3-237), with a literal script a shell is given (`bash -c`, `sh -c`,
  `powershell -Command`) starting in the folders of the command that starts it; and a loop, `if`, subshell, substitution
  or PowerShell block that changes no folder, whose words all run from where it starts. Anything else cannot be placed: a
  folder change inside a loop, condition, `if`, subshell or substitution, a PowerShell block in input that changes
  location, a change whose target cannot be told (`cd "$X"`, `popd`), code a command hands on unread (`eval`, `trap`,
  `source`, `xargs`, `find -exec` and `-execdir`, `command bash -c`, a shell or interpreter fed from input, PowerShell's
  dot-source, Invoke-Expression and script files), and input the analysis cannot walk that holds a folder change or such
  code, or a command with its own folder option (`env -C`, `git -C`, `make -C`, `tar -C`, `npm --prefix`, `pnpm -C`,
  `yarn --cwd`, `cargo --manifest-path`, `sudo -D`, `chroot`, `-WorkingDirectory`; one table, `FOLDER_OPTIONS`). Such a
  command (`ShellGuard`'s `unplaced`; FU-M3-236) is decided in the owner's order of 14 Oct: a deny of its text or a
  fragment, or a Read or Edit deny of a file one of its words names from any folder it can reach (the folder it starts
  in closed under its plain folder changes and option folders, both ways, up to 64 folders), refuses it in every mode.
  Each word, target and option value is read by the one reader the straight-line walk of bash shares (`ShellWords`),
  which follows the shell only in the forms its rows list (`shell-words.test.ts`): quotes, backslash escapes, `$'...'`,
  a literal brace list of up to 64 words and PowerShell's backtick escapes. For a PowerShell folder change,
  `ShellWords.parenthesised` also accepts one quoted literal in `(...)` or `@(...)`. For file arguments the reader
  also handles flat lists. An unreduced path argument makes the whole input unplaced, even without a folder change
  (see "Shell reads and the deny floor" below). One reader decodes a PowerShell backtick
  (`ShellWords.powerShellEscape`) for these words,
  for a command's name (`ShellWords.powershellName`, the name the analysis and the PowerShell security checks know a
  command by, so `` Get-Conten`u{74} `` is Get-Content and `` Set-Locatio`u{6e} `` a folder change), for the fragments
  the guard's raw scan and `ShellSafety.fragments` cut (`ShellWords.unescapedPowerShell`), and for the portable scanner
  (`ShellScan`), as pwsh 7
  reads it, outside single quotes, in a bare word and inside double quotes alike: `` `u{hex} `` (one to six hex digits,
  up to U+10FFFF) is that character, `` `0 `a `b `e `f `n `r `t `v `` are their control characters, and a backtick before
  any other character is that character. Before a word starts, a backtick before a blank or a line break (a CR and LF
  together) continues the line; inside a word a backtick before a CR escapes the CR alone, and the LF after it ends the
  statement, so the next line is a command (pwsh 7.4 and Windows PowerShell 5.1 both run it). A malformed `` `u{ ``,
  which pwsh will not parse, and a backtick that ends the text leave the word not a literal, and a command name that is
  not a literal is a computed name, which asks; in the fragments such a backtick is dropped. Windows PowerShell 5.1
  reads `` `u `` and `` `e `` as `u` and `e` (`shell-words.test.ts`, "PowerShell escape", "PowerShell continued",
  "PowerShell command name" and "PowerShell unescaped"; `permission/shell-climb.test.ts`, "a PowerShell command name as
  pwsh reads it (round 14)", which also covers a command started by `&` or `.`;
  `shell-scan/powershell-syntax.test.ts`, "reads a backtick before a line break or a blank as pwsh does";
  `shell-guard.test.ts`, "reads a PowerShell escape as pwsh does"; `shell-analysis/safety.test.ts`, "an unparsed
  PowerShell text", "the escaped name", "a command name the escape reader cannot read" and "the fragments read a
  backtick as pwsh does"). A word in any other form is not a literal, among them a
  tilde prefix other than `~` and `~/` (`~+`, `~-`, `~2`, `~user`) and a brace list past 64 words, so a folder change to
  it leaves the folders untold. The folders count as told only by positive accounting: every
  command of the input is a keyword, builtin, program or cmdlet of a closed list that changes no folder (`STILL`,
  `STILL_CMDLETS`), or a folder change to one plain folder once read, after any assignments and redirections, and no
  code runs unread in the shell itself (a name off the lists, a wildcard or built target, a substitution anywhere, an
  assignment to `HOME`, `OLDPWD`, `CDPATH` or `PWD`, `cdable_vars`, `source`, `.`, `eval`, a sourced or called
  PowerShell script, a script block made from a string and a program named as it runs all leave them untold), and where
  they cannot be told a deny meets each relative word as a trailing path (`Permission`'s `trailed`). This placement
  check is separate from the scan of every command below. A word that is still a wildcard once read meets a deny of a
  file it could match (`AssertInput.glob`, `PermissionWitness`), in placed code too (`shell-words.test.ts`;
  `shell-climb.test.ts`, "words as the shell reads them" and "bounded only by positive accounting";
  `shell-guard.test.ts`, "keeps the folders told only
  for changes it knows"; `mode-working.test.ts`, "a wildcard word meets a deny"); then
  a rule for its whole text decides; otherwise it asks with no "always", which bypass and an allow of the shell with no
  specifier lift and a prefix allow does not. A folder outside the project it can change to is asked about, and the
  root of the drive where its folders reach it or cannot be told (`shell-guard.test.ts`, "cannot place a word in a
  construct whose order or folder it does not model" and "a generated program is placed rightly or not at all";
  `shell-climb.test.ts`, "a script a command starts, and every folder change" and "what lifts a command Orbit cannot
  place"; `permission/mode-working.test.ts`, "what lifts a shell command whose words cannot be placed" and "a word whose
  folder cannot be told meets a deny as a trailing path");
  and a shell word that names a share, a device or a data stream is refused as a file tool's path in one is, before any
  disk is read, while a `\\?\` or `\\.\` prefix before a drive path is placed as that path ("permissions-3a test 11",
  S30, S36 and S42). Orbit's own folders are respelled from the absolute place, not from the server's working folder
  ("permissions-3a test 14", FU-M3-335). FU-M6-025 below describes the limits of placement and fragment matching.
- **Shell commands that name denied files (class 4, rounds 19 to 21).** `rawFragments` in `ShellGuard` scans every Bash and
  PowerShell input, placed or unplaced. It cuts the raw text, unescaped text and words as `ShellWords` reads them.
  Orbit refuses a command in every mode, including bypass, if a fragment names a file under a Read or Edit deny.
  This includes commands that only print the name. The refusal identifies the fragment and the deciding rule.
  - A rule must name a place. Empty parts and parts made only of stars do not count. A tool-wide `*` names no file.
  - `Permission` tries every suffix of each fragment after the last `..`, splitting at either `/` or `\` on every
    platform. Anything before the separator is ignored. A deny of `repo/plain/s.txt` therefore meets
    `$PWD/plain/s.txt`, `~+/plain/s.txt`, `D:/other/s.txt` and `deep/s.txt`. Absolute paths and home paths
    (`~`, `~/…` or `~\…`) also get a direct check. At least one part of an aligned suffix containing a character
    other than `*` or `?` must overlap a nonempty rule part that is not all stars. A wildcard part is filled as for
    a trailing word. The file deny meets `s*` and `[s].txt`, and a one-part pattern such as `*.env` meets `x.env`.
  - For a leading dash, the scan also tries values glued to option letters (`-as.txt`, `-aplain/s.txt`) or
    following `=` or `:` (`--file=s.txt`, `-Path:s.txt`). The same suffix rule applies to those values.
  - A folder deny covers a mention of its own folder. For trailing `**` parts the scan also aligns the folder
    itself and checks a sample path inside it against the original deny. Both native and legacy `repo/plain/**`
    stop `tar -cf - plain | tar -xOf -`. Ancestors such as `repo`, `.` and `..` do not name `plain`. A deny of
    `~/.ssh/**` meets `$HOME/.ssh/id_rsa` and `.ssh`. Neither `id_rsa` nor `ls` names that folder.
  - Each candidate must be covered by the rule it came from before the usual lists decide it. A later allow in
    that list still applies. The internal `named` probes only check denies. See "checks the fragment against its
    own deny before deciding with the whole list" in `packages/core/test/permission/mode-working.test.ts` and
    "path suffixes", "glued options", "native folder deny", "legacy folder deny" and "the isolated home and
    its .ssh folder" in the round 20 table in `packages/core/test/permission/shell-climb.test.ts`.
  - `ShellGuard` also probes every glob argument of every analysed command for Read denies, from that command's
    possible working folders. This includes `cd plain && echo *` even though `echo` has no file role. These
    probes only add denials. See "a glob without a file role" and "sed globs" in the same round 20 table.
    `ShellPaths` records each `sed` input file as a read and also as a write for in-place edits. See
    `sed -n p f g` and `sed -i s/a/b/ f` in `packages/core/test/shell-analysis/paths.test.ts`.
  - Round 21: text cannot see another spelling of a place, so `ShellGuard` also looks up on the disk every fragment
    that is not a wildcard and checks its real place. Links and junctions are followed through `ProjectTrust.leads`,
    which names a share without reading it; then the system's real path and long names (`FSUtil` `real` and
    `resolve`) take an 8.3 short name, and the trailing dots and spaces Windows drops, to the file itself. A fragment
    is looked up from the working folder, from each folder a command of the input runs in and from every folder
    unplaced input can reach. A relative one is also looked up by what it ends in after each separator
    (`$PWD\plain\SECRET~1.TXT`), and an option by every value glued inside its letters and by the absolute path at
    their end (`xargs -aplain/SECRET~1.TXT`, `xargs -a/c/x/elsewhere/s.txt`). A `\\?\` or `\\.\` prefix before a
    drive path is looked up as that path. Each real place meets the denies as a `named` fragment, and the refusal
    names the fragment as written (`lnk`). A fragment on a share, and a place a link leads to on one, is never looked
    up (class 6). The scan has a budget of 1,024 checks per command (`CHECKS`). Rounds 22 and 23 below describe
    the limit and its cost. See the round 21 table in
    `packages/core/test/permission/shell-climb.test.ts`
    ("8.3 names", "trailing dots and spaces", "links under a … deny", "an absolute value glued to an option" and, on
    Linux and macOS, "link into the isolated home's .ssh folder") and "fragments looked up on the disk (round 21)" in
    `packages/core/test/shell-guard.test.ts`.
  - `Permission` tries only the suffixes of a fragment that a deny's place can line up with (as many parts as the
    longest place), and glued option names no longer than a file name (255), so the scan is linear in the length of a
    fragment ("round 21 checks a 20,000-separator fragment" in `permission/mode-working.test.ts`).
  - A wildcard word meets every deny, legacy and native, absolute and relative: a relative legacy rule (`plain/**`)
    is read from the session folder, as the file tools read it ("globs under a relative legacy … deny" in the round 21
    table).
  - Round 22: links resolve on every path, and the budget never opens the floor. A wildcard fragment is expanded on
    the disk from each folder a fragment is looked up from: the part before its first wildcard part is placed as a
    plain fragment, each wildcard part is matched (case ignored, dot names included, and `.` and `..` for a part that
    starts with a dot) against the listing of each folder reached, and each match that is not a plain file is followed
    to its real place. A place that is not there yet is the real place of its nearest folder that is, with the rest
    appended without Windows' trailing dots and spaces, so `perl -e 'open(F, ">", "lnk/n.txt")'` meets an Edit deny
    of the folder `lnk` leads to. A literal word of one part costs a check only when its folder lists it (case ignored) or, on
    Windows, when it may be another spelling of a name (`~`, `:`, a trailing dot or space), so ordinary text costs
    nothing. A folder or wildcard on a share is never listed, and neither is a working folder on one (class 6). A
    match, and a run of literal parts after a wildcard part, is followed as a plain fragment is, through `ProjectTrust`,
    so a link to a share that a wildcard reaches is never read (the test gate on 3fdac214 found the expansion asking the
    disk for the real place of such a link, which waited about 20 seconds on the share). Past the budget `ShellGuard`
    adds a `crowded` probe for Read and for Edit, which any deny of that action that names a place meets, in every mode,
    with a message that the deny rules could not be checked for that many paths; with none, the command is unplaced as
    before. See the round 22 table in `packages/core/test/permission/shell-climb.test.ts` ("a wildcard through a link
    or junction into a denied folder" and "a new file written through a link into an Edit-denied folder" for bash,
    Windows PowerShell and pwsh, "past the budget: refused under a deny, unplaced with none" and "a long message of
    ordinary words keeps its prefix allows"), and "links resolve on every path (round 22)", "at most 1,024 checks" and
    "never looks up a place a link leads to on a share" in `packages/core/test/shell-guard.test.ts`.
  - Round 23 (classes 4 and 6). Literal and wildcard fragments share one walk. Before opening a match that could
    be a link, `ShellGuard` asks `ProjectTrust.leads` where it leads. The Windows row
    "a wildcard never opens a link to a share" in `packages/core/test/shell-guard.test.ts` records the calls for
    `l*/s.txt`, `lnk/*` and `l?k/s.txt`. `Glob.name` treats leading `#` and `!` literally. After expanding `de*`,
    the walk follows `jl` before applying `..` and also checks the path with `jl/..` removed. The round 23 rows
    in that file and `packages/core/test/permission/shell-climb.test.ts` check the resulting places and refusals.
    Each folder listing and each distinct disk step costs one check. A separated spelling stops spending at the
    first missing part. The guard checks the boundary with 1,023 and 1,024 missing first parts, and the runner
    checks a Git dry run with 120 existing files. Each entry compared against a wildcard costs one check, even
    when it misses. The 1,000 misses in 10,000 entries exhaust the budget in a child process.
    The runner checks refusal under a Read deny for that input and for a single wildcard, in default and bypass.
  - Round 24 (classes 4, 6 and 13), with the coordinator's decision on the conflict with the owner's rule of
    2026-10-13. A walk step whose link leads to a share or device spelling is decided by `FileAccess.resolve`, as
    the file tools decide it: in a folder that is not trusted the command is refused with `FileAccess.shareFailure`
    for the fragment as written (for a working folder reached through such a link, for that folder); in a trusted
    folder the share folder is one `external_directory` question, the rest of the word is unplaced, and nothing on
    the share is listed or opened before the answer. A chain `ProjectTrust.leads` cannot follow to its end refuses
    in every mode. The round 24 table in `packages/core/test/permission/shell-climb.test.ts` checks `l*/s.txt`,
    `l?k/s.txt` and `lnk/s.txt` through a loopback share under a Read deny, with a prefix allow, in bypass and
    with every tool allowed: refused when not trusted; when trusted, one folder question naming the share with a
    prefix allow (rejected, nothing printed), and in bypass and with every tool allowed the outcome a Read of
    `lnk/s.txt` gets. The control reads `other.txt`. In `packages/core/test/shell-guard.test.ts`, the round 21 and
    23 share rows, the starting-folder rows and the writable-root rows, each trusted and not, record that the walk
    never opens the link. `link-chain.test.ts` (85 links) and the round 23 `loop1/x` case check the unresolved
    chain. In a trusted folder bypass lifts the share folder question for every tool, so a Read deny of the real
    place behind a loopback share is not applied there; that is the owner's rule of 2026-10-13 for all tools. Every entry costs a check at every wildcard part, even a plain file
    skipped before the last part. The guard rows "pays each listing" and "charges plain files even when another
    part follows" check the exact boundary for `s*/x` and the crowded probes for `*/x`, respectively.
    The runner's "bash past the budget" row checks the advice to use a narrower pattern.
- **Shell reads and the deny floor (class 4).** The read-only check decides automatic approval. Orbit keeps the exact
  reads when it passes. When it refuses, `ShellPaths` uses the tables in `packages/core/src/shell/paths-table.ts` for
  Read deny and ask rules.
  - PowerShell looks up the resolved cmdlet in `READERS`, including aliases and module-qualified names. The native
    forms of `cat`, `type` and `gc` use the `Get-Content` entry on all platforms. A named path is exact. Other constant
    values are guesses, including the word after an unknown parameter. Orbit reduces bare words and quoted strings
    that the parser reports as constants, one level of `(...)` or `@(...)` around a quoted literal or flat comma list
    of quoted literals, and comma arrays whose elements all reduce. A leading comma keeps `(,'a')` and `@(,'a')`
    as one-element arrays. Array paths still fail the read-only check.
  - If any PowerShell argument used for a read or write candidate fails to reduce, the whole input is unplaced.
    This includes array elements, colon-bound values and new names for creation or renaming. Orbit keeps literal
    siblings. Nested parentheses, separate statements in `@(...)`, `$(...)`, variables and script blocks in path
    positions can therefore leave the input unplaced. A block passed to `Where-Object` stays outside this placement
    check. The fragment scan runs either way. After deny checks and any rule for the whole text, the plain ask has
    no "always" option. Bypass and a tool-wide shell allow lift it. See "round 18 unreduced Get-Content expressions",
    "round 18 unreduced cmdlet, alias and native reads", "round 18 unreduced write paths, leaves and siblings",
    "round 18 literal paths stay reduced", "round 18 non-path expressions stay out of scope", "PowerShell fallback
    keeps named paths distinct from guesses", "PowerShell keeps unary comma expressions as one-element arrays" and
    "bound array paths reach the cmdlet binder without becoming auto-allowable" in
    `packages/core/test/shell-analysis/paths.test.ts`.
  - In both shells the native reader lookup drops the folder and a final `.exe`, `.com`, `.cmd` or `.bat`. PowerShell
    checks `NATIVE_READERS` (`findstr`, `tree`, `file`) and the Bash table `READ_CLASS`. Constant words, including
    options, are guesses. So are values after an option's first `:` or `=`, the directories in `findstr /D:` and the
    remaining text after each leading letter in a short option cluster (`-rfa` gives `fa` and `a`).
    See "PowerShell reader policy covers reading cmdlets and natives", "Linux pwsh reader",
    "Windows PowerShell reader" and "native PowerShell guesses include words and option values" in `paths.test.ts`.
  - Bash finds the reader behind `command` (optional `-p` then optional `--`), `builtin` (optional `--`),
    `exec` (with `-c`, `-l`, `-a NAME` and `--`) and wrappers that `ShellWrappers.unwrap` recognizes, in any order.
    The "round 18 reader" rows in `paths.test.ts` cover separate and clustered `exec` options, including
    `command exec -c -a x -- cat` and `exec -la x cat`. The lookup forms `command -v`, `-V`, `-pv` and
    `-pV` do not count as reads. If an inner wrapper's options cannot be parsed, Orbit records the `wrapper` refusal
    and treats every following non-option word as a guessed read. See "round 18 lookup" and
    "round 18 unknown wrapper" in `paths.test.ts`. Programs in `READ_CLASS` keep their operands even with unknown
    options. A declared path flag takes the next word, even one starting with a dash. Orbit also guesses the text
    after a declared short path flag anywhere in a cluster (`-xFfile`) and after the first `=` in any `--name=value`
    option, including abbreviations (`--pidf=file`). A known output still counts as a write. See "bash reader policy
    keeps operands and path flags with an unknown option", "bash guesses paths in clusters and long option values",
    "long output flags keep the write and add a guessed read", "bash reader head and flags", "Windows bash reader
    head" and "bash path flags keep a following word that starts with a dash" in `paths.test.ts`.
  - `packages/core/test/permission/shell-climb.test.ts` rounds 16 through 18 check the deny in default and bypass and
    run controls on another file. Round 18 covers "unreduced paths" and "bash: readers behind builtins and wrappers".
    "what lifts a command Orbit cannot place" checks the order of the ask and the deny.
    Round 19 includes pipelines, wrappers, `perl -pe 1 plain/s.txt`, Windows `certutil -dump plain\s.txt` and
    `[IO.File]::ReadAllText('plain/s.txt')`. A program can still open a denied file whose name it builds at runtime
    when the text does not name it and bypass or a tool-wide shell allow lifts the ask (FU-M6-024, `shell-safety-12`, M7).
- **A spelling that the best-effort deny checks of a shell command Orbit cannot place miss (FU-M6-025).** For such a
  command the reference meets deny rules with its whole text and its fragments, then asks with no "always", and bypass
  and an allow of the shell with no specifier lift that ask. Orbit also checks each word from every folder the input
  can reach and scans raw fragments of every command, including placed commands. Both checks are best-effort.
  They cover only the forms that `ShellWords` and the placement code recognize. A spelling that evades both runs
  when bypass, a tool-wide shell allow or an allow of the command's whole text lifts the ask. A prefix allow still
  leaves the command asking. A deny of its whole text or of one of its fragments still refuses it in every mode
  (`permission/mode-working.test.ts`, "what lifts a shell command whose words cannot be placed";
  `shell-climb.test.ts`, "what lifts a command Orbit cannot place"). Accepted by the owner until `shell-safety-12` (the
  rule of 2026-10-14, "What ever reference is doing"), next to FU-M3-314. Not accepted, and fixed where found: a
  spelling that makes input Orbit cannot place count as placed, or one that defeats the deny match of the whole text or
  of its fragments.
- **A rule of the person's with the value of one of Orbit's own allows (closed by `permissions-23` and
  `permissions-3`).** A place a link leads to is decided without Orbit's own allows (`Agent.folders`). They are marked
  where they are made, and `Permission` leaves out the marked rules instead of comparing values, so a rule of the
  person's with the same action, folder and effect decides that place, as an allow, an ask or a deny
  (`permission.test.ts`, "lets the person's rule with the value of one of Orbit's own allows decide a folder a link
  leads to"; `agent.test.ts` pins the mark on a new agent). The mark is the rule's `origin` (class 8), so a copy of the
  rule (a spread or a structured clone) keeps it (`agent.test.ts`, "each mark reads the same on a clone as on the rule it
  was made on"). No rule from outside the server can carry one: every door that reads rules (a config document, an
  agent file, a managed file, a session's create and update, a session file's import) drops the `origin` a rule brings
  and sets its own, and a session stores none (`permission/origin.test.ts`, O1 to O36 and the update row).
- **An ACP tool call's diff still comes from its input's text.** The approval and the updates after it name the places
  the server put on the request or that the tool reported in its progress, and the settled record keeps those places
  (`places` in the metadata of a completed or failed call), so a replay on `session/load` names them too and names none
  for a call recorded without them. The live pending call is sent with an empty input and names no place; a replayed one carries the recorded input. The finished call's
  own diff is still built from the input's `old_string` and `new_string` (not an approval), at the recorded place, and
  not drawn at all when the call has no place.
- **Hooks and stdio MCP servers waiting for trust are not offered a grant.** `Trust.Status` lists what a clone's files
  hold back, and the person's own hooks and servers are not in a clone's files, so a folder with nothing else withheld
  shows no trust dialog in the TUI or VS Code. The hooks log one warning and a waiting server shows as `failed` with the
  reason; `/trust` or `orb trust` grants the folder. A prompt needs a new kind on the public `Trust.Kind` list and an
  owner call on how a user-scope document shows as withheld. `orb -p` already refuses an untrusted folder; `orb run`
  without `--trust` now runs no hook and starts no stdio server. The owner has not yet said whether headless runs keep
  the reference's implicit trust for hooks.

- **Core requires typed model text.** Instruction sources, frozen System updates, core synthetic rows and reminder
  bodies take only `ModelText.Text`. A raw string does not compile. Outside text goes through `ModelText.block` to
  make a `Block`. Orbit's own wording uses `Orbit`. The `orbit` template accepts only model text and numbers
  between its literal parts. A client or installed plugin may still send a string through `session.synthetic`
  (D3), just as a person may type a prompt.

  `ModelText.block` escapes the opening bracket of a `<system-reminder>` or `<system-update>` look-alike. For a name
  or heading, `"line"` also flattens controls and line breaks. `TAG` and `DANGLING` in `@orbit/util/reminder-text`
  share the separators around the optional slash and between words, including whitespace, underscores, Unicode
  dashes and zero-width characters. Both accept mixed case and a fullwidth opening bracket.
  `DANGLING` escapes a bracket that starts an unfinished tag at the end of the piece, even a lone `<`.
  A tag crossing a join would need just such a tail in the piece where it starts. Neither a block nor the Orbit
  text before it has one, and `&lt;` introduces no bracket. Joining them preserves Orbit's own literal tags.

  The first `${ORBIT_TOOL_GUIDANCE}` slot separates two authored blocks in an agent prompt, `system_prompt` or
  `system_prompt_file`. An agent's prompt is also escaped for use as stored in title requests and if the hook fails.
  The append, style name and body, and each git attribution are separate blocks. Attribution is escaped before
  indentation. The identity part uses a separate line block for each of the model name, provider ID and model ID.
  The meta overlay fills the model name last, after tool guidance, with its own line block. A replacer function
  keeps `$&` literal. Each prompt skill, activated skill, command fragment and shell-span result gets its own block.
  Typed prompts and arguments stay as written. An MCP prompt becomes one block after its messages are joined.

  Other sinks include agent, skill, reference and Code Mode listings, MCP instructions, direct tool descriptions
  and schema titles and descriptions, instruction files, patches, host-supplied entry values and rule headings.
  The working-folder listing puts each path on one line for both `--add-dir` and `additional_directories`.
  Job titles, plan and scratchpad paths, environment paths, memory instructions, the git snapshot, rehydration
  notes, attachments, shell output, subagent replies, tool errors and checkpoint text also pass through blocks.
  Lowering still escapes older synthetic rows marked as shell, subagent or instruction data. Reminder envelopes
  and unmarked synthetic rows stay as stored.
  For a tool file, `ProviderShared.toolFile` gives the declared type precedence over the data URL's type.
  Inline text includes `text/*`, JSON and XML and their structured suffixes, JavaScript, selected script types,
  YAML and TOML. Decoding uses the declared charset, the URL's charset, a UTF-16 byte order mark or UTF-8, in that
  order. Only changed text is encoded again as UTF-8. Undecodable items pass through. HTTP and HTTPS URLs stay
  with the provider. Editor selections and problem reports follow the envelope as fenced data. The server renders
  the problems of a prompt's `editor` field: the envelope holds Orbit's sentence and the count, and the file's path
  and the rows, each written on one line through `plain`, follow it in a block labelled `Problems in <path>`
  (`packages/core/test/session-runner-context-notes.test.ts`, "the problems rows are outside the envelope" and
  "hostile text in ... stays on one line and cannot close the reminder", a row each for the path, a message, a code
  and a source).

  `packages/core/test/model-text-guard.test.ts` checks casts to the model text types, calls to `orbit` as a
  function and uses of `bundled` without a text import. It checks that core publishes the two events through
  `session/model-events.ts`. Its two exceptions for direct escapes must both be in use. `neutralizeContent` in
  `session/runner/to-llm-message.ts` checks tool-result parts together because adapters join them with nothing or
  a line break. `escapeImported` in `session/transfer.ts` escapes rows when storing an imported session.
  `model-text.test.ts` checks split tags and Orbit's own tails. Its typecheck rows reject raw strings for personal
  pieces, guidance fills, attribution, styles, identity, instruction renders, updates, synthetic events, notices
  and reminders. `session-working-directories.test.ts` checks the initial listing and later System updates on
  recorded requests. `session-instructions.test.ts`, `session-shell.test.ts`, `tool-shell.test.ts`,
  `session-execution.test.ts` and `session-runner.test.ts` check the text stored before lowering.
  In `session-reminders.test.ts`, 'joins of outside text, on the recorded request' covers agent prompts with
  an append and a style, empty guidance on root and child sessions and both replacement keys, the style heading
  and body, attribution, the configured model name (J13), the muse overlay name and guidance placement (J13b),
  a model ID with a tag and a line break (J13c), skills, arguments and span output. `plugin/identity.test.ts`
  checks tags and line breaks in all three identity fields through the context hook. The other sink rows,
  `session-reminder-files.test.ts`, `session-reminder-joins.test.ts`, `instruction-discovery.test.ts` and
  `packages/util/src/reminder-text.test.ts` cover individual sources, files, adapter joins, paths and spellings.

  Image and PDF bytes are accepted because rewriting them would corrupt the file. A hosted tool's provider-format
  result and the native compaction window are opaque provider state replayed for continuity. System parts added by
  third-party plugin hooks are accepted because installed code can write any request.

## Review checklist

Walk this list for any change that reads project files, runs commands, makes network requests, prints text or changes
the build. The number after an item is the class with the detail. A "no" is a finding: cite the class in it, and say
which other members of that class you checked. A finding blocks only if it breaks the promise at the top of this page on
a default or demonstrated path, and anything else goes on a follow-up list with its failure mode, likelihood and cost.

**For every change**

- [ ] The change adds or touches a surface, and each one is in the inventory and, for a reader of repository files, in
      the reader list in the header of `packages/core/src/config/trust.ts` (1, 4).
- [ ] The gate is in the process that does the work and runs before the first read, import or spawn (1, 12).
- [ ] A repository that holds nothing else back (no `orbit.json`, no `.orbit`) gets the right answer from the gate (1,
      2).
- [ ] One folder is asked about, shown, granted and acted on, and the server, the CLI and the terminal UI agree on it.
      When they disagree, the stricter answer wins and is logged (3).
- [ ] Every error, unknown input, old server, timeout and malformed sibling has a defined result, and the default is to
      refuse (7).
- [ ] The refusal reaches every client as a typed error with a time limit, and its advice lifts what it lists (3, 13).

**It reads project files** (loaders, readers, parsers, links, stores)

- [ ] Every reader of repository-supplied bytes asks `ProjectTrust` (`reachable`, `supplies` or `escapes`), which judges
      containment on the real path at read time. `FSUtil.resolve` and `fs.resolve` keep the lexical path for a part that
      is not there, so they never decide it; `FSUtil.contains` is used only on two paths that are already real, and
      nothing compares paths as strings. Dangling links, targets that do not exist yet, UNC paths and Windows case are
      covered (4).
- [ ] The text goes to the model provider, a tool write or the terminal, and the worst file that a link could point at
      has been considered (4).
- [ ] Markdown, YAML and JSON go through `ConfigMarkdown` or a parser that cannot evaluate. No library evaluates,
      requires or resolves names by itself, and "just text" was checked against the parser (10, 11).
- [ ] A name, ID or ref that comes from a file that a clone can ship is validated where it enters and never joined into
      a path, a ref, a glob or a title. A destructive command that reads such a store has a trust step or a shape check
      (5).
- [ ] A data file that reaches a shell, an approval or an agent choice is listed by a reader that shares the runner's
      validator, templates count, and a gate-versus-runner test covers replay, resume and eval (2).
- [ ] Every config key, agent field and command field is classified in `ConfigTrust.classification`. A field that
      chooses which rules, agent or mode apply is a permission, and untrusted sources get deny rules only. A field that
      picks a model, a provider or a budget is withheld as `providers`, never inert (8).

**It runs commands** (spawns, shell, hooks, plugins, workflow nodes, git)

- [ ] Every command, button, subprocess and API that reaches the loader is listed and tested, and none runs the code
      before the gate (1, 12).
- [ ] Whatever the folder can make this code spawn, approve or choose is listed, whether it is a path, an agent, a model
      or a provider (2, 8).
- [ ] An executable is found with `which` (`PATH` only, unless `PATH` itself names the folder) and a program is
      started through `CrossSpawnSpawner`, in a process whose entry called `ProgramLookup.install()` first. No bare name
      goes through `exec`, `cmd /c` or another `cmd.exe` of its own outside the spawner: Bun, Node and `cmd.exe` all look
      in the working folder first on Windows. The test deletes `NoDefaultCurrentDirectoryInExePath` from `process.env`
      and plants `.exe` (`hg.exe`, `cmd.exe`, `node.exe`), `.bat` and `.cmd` decoys, and starts a `.cmd` by its full
      path, with a control (10).
- [ ] The approver sees the whole thing that is approved: the full span, the method, the URL, the folder (8).
- [ ] A new or changed approval takes its place, file, method and diff from the permission request's resolved values,
      never from the model's raw input, and a value the request lacks was added on the server. Its rows are in the "what
      is shown is what runs" matrix, or, before `clients-ux-61` lands, in a table-driven test of the same shape (8).
- [ ] No default or fallback names an agent or a mode by constant instead of by configuration, and whose rules come last
      has been asked (8).
- [ ] A decline or a refusal stops the whole execution, siblings included, and does not surface as an internal error
      (13).

**It makes network requests** (fetch, redirects, proxies, integrations)

- [ ] Only `http:` and `https:` URLs reach `fetch`: `PermissionWeb.request` throws for any other scheme, and Bun's
      `fetch` would read `file:`, `data:` and `s3:` (6).
- [ ] Every URL or host that a script or a repository can influence asks permission per hop, redirects included (6).
- [ ] The address that was checked is the address that is connected to, and the name is kept only in `Host` and SNI (6).
- [ ] A lookup that throws, returns nothing or returns a name is refused (6, 7).
- [ ] The private and metadata lists are tables matched exactly, IPv6 forms and embedded IPv4 included, and no
      dev-server setting opens metadata or link-local addresses (6).
- [ ] The change makes no network call to anything but a configured model provider, MCP server or integration
      (AGENTS.md).

**It prints or stores text** (CLI, terminal UI, titles, commit subjects, logs, JSON)

- [ ] Every place where a string from a file, a store or a workflow, or a session title, can reach a person is listed,
      and the function that escapes it at that sink is named. A message body passes `bodyText` in the terminal UI and
      Mini (9).
- [ ] The text also reaches no title, commit message, log line, toast or failure message that is built before the trust
      check without being escaped (9).
- [ ] JSON is printed with `json()` and not `JSON.stringify`, numeric columns from a store are read with `Number()`, and
      stored text is escaped at write time (9).
- [ ] Every change to an input's or a text area's value in the terminal UI and Mini goes through `putOwn` or
      `putForeign` (`packages/tui/src/util/put.ts`), and `putOwn` is used only for text the person typed here or Orbit
      wrote. A synthetic key event (`handleKeyPress`) and an aliased or destructured write to `value`, which the symbol
      census in `value-sources.test.ts` cannot see, appear only inside `util/put.ts` (9).
- [ ] A refusal shows the file's text with its control characters written out (2, 9).

**It changes the build** (dependencies, dynamic imports, compile options, bundler plugins)

- [ ] No new dependency or dynamic import has a name that the bundler cannot see (an aliased `require`,
      `import.meta.resolve`, `createRequire`), and no `#name` is imported at runtime (10).
- [ ] The binary starts in a folder that the user chose before the trust check, and what the runtime reads from that
      folder has been looked at. The autoload options are unchanged, or a control build shows the change (10).
- [ ] No package is loaded by name from the working folder instead of the npm cache (10).
- [ ] The real binary was built and run on Windows and on Linux (10).

**Tests and claims**

- [ ] The new tests fail on the code from before the fix, the mutation is in the PR, and a trusted control run proves
      that the hostile file is live (1, 14).
- [ ] No negative assertion passes vacuously, whether on a platform that skips it, under the default trust of core
      tests, or in a shell that sets `NoDefaultCurrentDirectoryInExePath` (the test deletes it from `process.env` and
      plants an `.exe` decoy as well as a `.bat`) (14).
- [ ] Every allowlist entry is as narrow as its reason, and has a planted positive and a planted negative (14).
- [ ] The tests that skip on the author's machine ran somewhere else, or the PR says they are unverified, and any flaky
      test is fixed or named (14).
- [ ] The upgrade note says what a user must do, every promise in the docs, comments and PR body names a test or says
      what is true, the PR body matches the head commit, and a PR that needs another open PR says `depends on #<n>` in
      its title (15).
