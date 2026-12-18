# Upgrading

What changes for people moving to a newer Orbit build: behavior that is different, who notices and what to do about it.

Orbit does not use Changesets, so a pull request that changes behavior someone can see adds its note to this file in the
same pull request, under the section for the area it touches. If no section fits, add a `##` section named after the
area. Refactors, and fixes that only restore documented behavior, need no note.

Add a note at the end of its section. Each note is a short heading and three parts:

```md
### Short title of the change

What changed, and what it did before.

**Affects:** who notices, for example scripts that call `orb run`, VS Code users or SDK callers.

**What to do:** the step to take, or "Nothing" when existing setups keep working.
```

## Configuration

Changes to `orbit.json` keys, environment variables and how Orbit finds its settings.

### One switch for reading other agent products' files

Orbit has long read the skills, output styles, hook settings and instruction files that other agent products keep,
such as `.agents/skills`, a vendor's own dot-directory and its instruction file. Those readers now share one switch,
`compatibility.enabled`, which is on by default, so what loads does not change until you turn it off. Set
`"compatibility": { "enabled": false }` in your own config, in the file `ORBIT_CONFIG` points at or in
`ORBIT_CONFIG_CONTENT`, or start the Orbit server with `ORBIT_DISABLE_COMPAT=1` (or `true`) in its environment. A
project's `orbit.json` or `orbit.local.json` cannot set it in either direction.

With the switch off, Orbit no longer loads skills from `.agents/skills` or another product's directory, reads that
product's output styles and hook settings, or loads its instruction file, and `/init` stops asking the agent to read
other products' rule files. The system prompt then named only `ORBIT.md` and `AGENTS.md` as instruction files; it
now names none (see "The base system prompt is rewritten, with a fixed list of sections").

**Affects:** people who turn the switch off while still relying on skills, output styles or hooks kept only in those
places, and code built on `@orbit/core`: the config service's `compatibility()` method is now `compat()`, which
returns `{ enabled, roots }`, and `compatEnabled()` returns only the switch without looking at the disk. A config
service you implement must provide both.

**What to do:** Nothing unless you turn it off. Before you do, move skills you keep only in `.agents/skills` or another
product's directory into `.orbit/skills`, or list their path under `skills`.

### Other products' hook settings and `.mcp.json` are config documents

The `settings.json` and `settings.local.json` files in another product's dot-directory used to be read on the side, on
every hook event. They now load as config documents, with the other config files, and so does the `.mcp.json` file in
the project directory. Both follow the compatibility switch, so nothing below applies with it off.

- **Settings files.** Only the `hooks` of each file are used. In your home directory both files rank as user config.
  In a project the shared file ranks as project config and the local file as local config. Scopes rank as they do for
  any other config, so within one scope Orbit's own documents outrank these files: an `orbit.json` outranks the
  project's shared settings file, and an `orbit.local.json` its local one. A higher scope still outranks a lower one,
  so a project's settings file outranks the `orbit.json` in your own config directory. When several hooks block a
  tool call, the model is told the reason from the highest-ranked document. A hook that cannot be read is reported in
  the log, with its file and its place in it, and costs only itself, and a file that is not JSON costs only that file.
- **Hook matchers and names.** A hook matcher in any document also accepts the names other products give a tool:
  `Bash` for `shell`; `Edit` and `MultiEdit` for `edit`, and `Write` for `write`, and all three also for `patch`,
  which takes the place of `edit` and `write` on some models; `NotebookEdit`, `Glob`, `Grep`, `WebFetch` and
  `WebSearch` for the tool of the same name; `Agent`, and `Task` as its older name, for `subagent`; `TodoWrite` for
  `todo`; and `mcp__<server>__<tool>` for an MCP tool. A hook from another product's settings file is told that name
  as `tool_name`: the first of the tool's names that its own matcher accepts, so a `Write` hook that runs for `patch`
  is told `Write`. Hooks in Orbit's own files still get Orbit's names for the tool.
- **Hooks that never ran now do.** A hook whose matcher names another product's tools, such as `Bash`, `Edit|Write` or
  `mcp__github__.*`, never matched an Orbit tool, so it never ran, whether it sat in a settings file or in your own
  config. With compatibility on, which is the default, these hooks run. They receive Orbit's tool input, not the other
  product's: `tool_input` keeps Orbit's field names, so the file of an `edit` or `write` call is `path` where the other
  product says `file_path`, and a `patch` call carries only `patchText`. A hook that reads the other product's field
  names will not find them. Hooks with no matcher, or `*`, ran before and still do.
- **Project directory.** Every hook also gets that product's project-directory variable. For a hook in the settings
  folder of a project it is the directory that holds the folder, which can be above the directory Orbit runs in, so a
  hook that runs a script kept in the folder finds it. For a hook in your home directory's settings or in Orbit's own
  files it is the directory Orbit runs in, which `ORBIT_PROJECT_DIR` always is.
- **`.mcp.json`.** Its `mcpServers` become project config: servers that run a command become local servers, and those
  with `"type": "http"` or `"type": "sse"` become remote servers. `${NAME}` and `${NAME:-fallback}` expand from the
  environment of the Orbit server in commands, arguments, variables, directories, URLs and headers. A server with no
  command or URL, of another type, or that names a variable that is unset and has no fallback is skipped, with a
  warning, and the others still load. A server of the same name in `orbit.json` wins.
- **When edits apply.** Orbit now picks up a change to a settings file or to `.mcp.json` when the config reloads, a
  moment after the file is saved, and no longer reads the settings files again on every hook event.

**Affects:** people whose hooks name another product's tools, in its settings files or in their own config: those hooks
now run for tool calls they never ran for, and read Orbit's tool input; other people with hooks in another product's
settings files, who may see a different block reason or tool name than before; repositories that keep a `.mcp.json`,
whose servers now start when the project is opened, as those in a project's `orbit.json` already do; and code built on
`@orbit/core`, where `HookConfig` moved from `@orbit/core/hook/config` to `@orbit/schema/config/hook-config` and
`McpTool.namespace` and `McpTool.name` are now defined in `@orbit/schema/mcp` and re-exported.

**What to do:** Look through the hooks that name another product's tools. Make each read Orbit's field names, such as
`path`, `oldString` and `patchText`, or accept both, or remove it. To go back to hooks that match only Orbit's own tool
names, and to stop Orbit reading that product's settings files and `.mcp.json`, turn compatibility off as described
above, which also stops it loading that product's skills, output styles and instruction files. If a repository's
`.mcp.json` should not start servers for you, turn compatibility off, or move the servers you want into `orbit.json`.

### Snapshots, worktree lists and `orb flow` start no git in a folder that is not trusted

A repository's own config can name programs for git to run and files or network shares for it to open, so Orbit starts
git in a repository only once its folder is trusted. Until then a session takes no undo snapshot: the steps it runs
before you trust the folder cannot be undone, as in a folder without git, comparing or restoring a snapshot from a time
when the folder was trusted fails with "The folder is not trusted", and Orbit's log says once why there is no snapshot.
The first step after you trust the folder takes a snapshot again, without a restart (`snapshot-untrusted-git.test.ts`,
`snapshot-trust.test.ts`, `snapshot-trust-transition.test.ts`). A snapshot needs git, and git applies the config of
the folder and of any repository nested in it, so there is no partial snapshot either. Meanwhile the list of worktrees
shows only the folder's main checkout, and adding or removing a worktree is refused. `orb flow clean` now stops in a
folder that is not trusted, and takes `--trust` (for that run only) and `--server` like `orb flow run`. `orb flow run`
and `orb eval` start no git in a folder that is not trusted either: they work as they do outside a repository, with no
worktrees, no commits, no merges, no base commit, no check for uncommitted changes and no diff for a reviewer, so a
node that asks for a worktree, a team in a worktree, or a `merge`, fails and says that the folder is not trusted. Add
`--trust` (for that run only) to `flow run` or `eval`, or trust the folder, to get them back. `orb flow resume`,
`orb eval --resume` and `orb flow replay` do not run in such a folder at all (see "`orb flow resume`, `orb eval --resume`
and `orb flow replay` need a trusted folder" under Clients). The other `orb flow` commands find the repository root
from its files (`packages/cli/test/trust.test.ts`, the rows for `core.fsmonitor`, `filter.<driver>.clean` and
`hooks/post-checkout`, and the rows for a run store that a clone ships; `packages/flow/test/runner-untrusted.test.ts`
for the failures). A repository with no remote is named by its path until it is
trusted and by its first commit afterwards; the sessions made before trust move to that project (`project-trust-id.test.ts`,
`project-trust-previous.test.ts`, which also covers Mercurial folders and `.git/orbit`). Memory notes saved under the
path-named ID are moved to the new one when the folder is opened (`memory-instructions.test.ts`), and snapshots taken after a
grant, before the folder was opened again, can be restored (`snapshot-trust-restart.test.ts`). Saved "always allow"
answers stay with the old ID, so Orbit asks again.

### Orbit's git stays inside the folder you trusted

Git takes a `.git` directory for a repository only when it holds `objects` and `refs` and a `HEAD` that names a branch
or a commit; it goes on past any other `.git` directory to the repository in a folder above, and uses that repository's
config. Orbit used to take such a folder for a repository of its own and ask whether to trust it, and once you did, the
git snapshot, the Git provider and the ignore check of language server results ran git in the repository above, which
nobody had trusted. Orbit now names the repository above as the project, as git does, so the trust question is about the
folder git will work in, and every git that Orbit starts for a session looks for a repository no further up than the
project's folder. A `.git` directory whose `HEAD` is a link is passed over too. On a computer where the folder above a
project has `;` (Windows) or `:` (elsewhere) in its path, git cannot be told to stop there, so Orbit starts no git for that
project (`git-passed-over.test.ts`, `git-layout.test.ts`).

### Orbit's git does not follow a `.git` into a repository you have not trusted

A folder's `.git` can send git to another repository: a `.git` file that names another git directory, as a submodule's
does, a `.git` directory whose `commondir` names one, or a `.git` that is a link or a junction. Git then applies that
repository's config and hooks. Orbit used to treat such a folder as a project of its own and, once you trusted it, ran
git there with the other repository's config, so a program that repository named ran although nobody had trusted it.
Now, once you trust the folder, Orbit checks which work tree, git directory and common directory git would use, and
runs nothing more unless each of them lies in a folder that is trusted. (It first asked git; it now reads the `.git`
from the files before git starts, see "Orbit reads where a folder's `.git` leads before it starts git".) Until then the folder gets no git snapshot,
no branch, changes or diff from the Git provider, no undo snapshot, no ignore check of language server results, no
worktree list and no new worktree, and a line in Orbit's log names the folder to trust. A linked worktree that its
repository lists works once its main checkout is trusted, and a submodule once the repository around it is. `orb flow
run` and `orb eval` use no git there, as in a folder outside a repository, and say so once; `orb flow clean` stops and
says why (`git-passed-over.test.ts`, `packages/flow/test/git-passed-over.test.ts`, `packages/cli/test/flow.test.ts`).
In a folder inside a repository, the runs of `orb flow run` and `orb eval` still take their worktrees from the repository,
whose folder the server names as the project. A `.git` directory whose `HEAD` starts with a byte order mark, or whose
`objects` or `refs` folder cannot be searched, is passed over now, as git passes over it (`git-layout.test.ts`).

**Affects:** people who open a submodule, or a folder whose `.git` leads into another repository, without trusting that
repository.

**What to do:** Trust the repository that the folder's `.git` leads to as well, or open that repository instead.

### Orbit's git no longer looks inside submodules

To find out whether a submodule changed, git starts a second git in the submodule's folder, and that git applies the
config of whatever repository the folder's `.git` names. In a repository you trusted, a submodule folder whose `.git`
named a repository you had not trusted, such as the clone around it, let that repository's file system monitor or clean
filter run when Orbit took the git snapshot or asked the Git provider for changes, and when `orb flow` checked the
checkout for uncommitted changes, committed an agent's work, merged it or gave a reviewer its diff. Now no git that Orbit
starts looks inside a submodule. The git snapshot, the Git provider and `orb flow`'s check for uncommitted changes and
review diff no longer report a submodule as changed, and the commit that `orb flow` makes of an agent's work does not
stage submodules (`git-gitlink.test.ts`, `packages/flow/test/git-gitlink.test.ts`).

**Affects:** people whose repositories have submodules and who relied on the git snapshot, the Git provider or
`orb flow` to show or commit a change in one.

**What to do:** Check submodules with git itself, for example `git status` or `git submodule status` in the shell, and
commit a submodule's new commit yourself.

### A repository that git or Mercurial cannot name keeps its project once trusted

Orbit names a project by what git or Mercurial says about it once you trust the folder, and some repositories get no
answer. A git repository with no commit and no remote, and a Mercurial folder with no changeset or with no `hg`
installed, used to move into the shared `global` project at the grant, taking along the sessions and memory notes made
before it; they now keep the project named by their folder. A trusted git repository that git cannot read at all (git not
on PATH, a config line git rejects, or a folder that git refuses because another account owns it) used to become a plain
folder named by the subfolder you started in, so the sessions made before the grant were left behind and the next start
asked about that subfolder again; it is now named from its `.git` files as it was before the grant, with the same folders
and the same trust decision (`project-git-trust.test.ts`, "Project.resolve keeps a folder's project across the grant when
git or Mercurial cannot name it"; `project.test.ts`).

### A project's config waits for its folder to be trusted

The settings in a project's `orbit.json` and `orbit.local.json`, and in the hook settings and `.mcp.json` that other
agent products keep there, used to apply the moment Orbit opened the folder. They now apply in full only once the
folder is trusted. Until then Orbit keeps what cannot run code, spend money or reach the network, and leaves out the
rest:

- **Left out whole:** `language`, `output_style`, `model`, an agent's `model` and `steps`, a command's `model`, `hooks`, `mcp`, `plugins`, `shell`,
  `providers`, `env`, `sandbox`, `formatter`, `lsp`, `skills`, `references`, `worktree`, `experimental`, `share`,
  `enterprise`, `update`, `fallback_model`, `output_token_cap` and `default_agent`, the budgets `media`, `tool_output`, `compaction` and `shell_tool`,
  `attribution`, `system_prompt_file`, `instructions_exclude` and `model_aliases`, and `disabled` on an agent, whose
  entry goes with it. So are an agent's `effort`, `max_turns`, `tools`, `permission_mode`, `mcp_servers`, `hooks`,
  `skills`, `memory` and `isolation`. So are `mode` and `hidden` on an agent and `agent` on a command, because an agent's own rules
  come after yours and win: which agent a session starts as, which agent runs a command, and which agents the model
  may spawn as subagents choose between sets of rules, as `default_agent` does. A command from the project runs as the
  session's current agent, and an agent keeps the mode and visibility it has, or the ones a new agent gets. A key that
  is set but empty, such as `sandbox: {}` or `formatter: true`, is left out too: a project's value outranks yours, so
  it would otherwise replace the one in your own config.
- **Cut down:** `permissions`, and the `permissions` of each agent, keep only their `deny` rules, so a repository can
  add a block but never an approval. An agent's `request` is dropped, and so is every URL in `instructions` and every
  instruction path that leaves the project's folder. `websearch` and `warming` keep only `false`: a repository can
  switch web search or keep-alive requests off, but cannot pick a provider, so it cannot send your queries to the
  keyless search pool, and it cannot start generations that you pay for. `tool_execution` keeps a `max_concurrency` of
  10 or less, so a repository cannot raise the limit above 10. `webfetch` is left out when its `verbatim_hosts` list is
  not empty (an empty list is kept). `git_status` keeps only `false`, and an agent's `context` loses `instructions` in
  both directions and keeps only `git_status: false`, so a repository can turn the snapshot off but never back on over
  your own choice. An agent's `initial_prompt` is dropped when it starts with `/`.
- **Kept as written:** everything else, such as `username`, `snapshots` and `watcher`, and the fields of an agent that
  only describe it, except that a folder that is not trusted cannot rewrite the description or initial prompt of an agent that already exists.

What these files refer to is held to the folder too. Their `{env:VAR}` references are not expanded, and a
`{file:path}` reference is read only when it names a file inside the project's folder, not through a link that leaves
it and never on a network share, so a repository cannot pull a secret or another file into a value that is sent to a
model provider. A reference that is not expanded stays in the text as it was written, and expands once the folder is
trusted.

Instruction files are held to the folder in the same way. While the project is untrusted, `ORBIT.md`, `AGENTS.md` and
another product's instruction file load only when the file, and the file it links to, are inside the project's folders.
A repository that ships `AGENTS.md` as a symlink to an SSH key or a credentials file used to have it read into the
first request to your model provider; the link is now skipped. So is an instruction file in a folder above the project,
because the project does not vouch for what surrounds it, and one that the model's reads find in a folder of the
project, whose link leads out of it. Each file that is skipped is logged once, as a warning that says `instruction file
skipped` and names the file, and it loads when the project is trusted, without a restart, and goes again when the trust
is taken away. Instruction files in your own config directory are never held back, and nothing changes once the project
is trusted, so a symlinked `AGENTS.md` that you rely on works as before.

Everything else that a repository can point at is held to its folder in the same way, because each of these goes to the
model provider as well. Until the project is trusted, an agent file, a command file, a skill and an output style that a
link in the project leads out of the project's folders is not read, whether the link is the file or a folder above it:
`.orbit/agents` pointing at a folder of yours, or a `build.md` that links to a key, no longer replaces the system prompt
of every session. The same goes for the skills and output styles in another product's root. A config directory in a
folder above the project is held to that folder, whose own decision applies. Each file that is skipped is logged once,
as a warning that says `config file skipped` and names the file, and it is read once the folder is trusted, without a
restart. Your own config directory is never held back. An `output_style` also names one file in an `output-styles`
directory and nothing else: a name with a path separator or `..` is not found, in any directory, yours included, so a
config can no longer climb out of the directory to read another file.

The file tools hold a link to the folder in the same way. Until the project is trusted, `read`, `edit`, `write`,
`patch`, `grep`, `glob`, the shell's working directory and the other tools that take a path count a path that a link in
the project leads out of the project as outside it, and ask about the folder it leads to (`external_directory`) as for
any other path outside the project, which a run with nobody to ask rejects. A file that does not exist yet counts by
where the nearest folder of its path that does exist leads, so a `write` through a link is asked about too. A trusted
project follows its links, and asks about the folder they lead to in the same way (see "A link inside a trusted project
that leads out is asked about like the folder it leads to").

Orbit starts no language server and runs no formatter in a folder that is not trusted, the built-in ones and the ones
in your own config alike, because they read the folder's own code and config and several of them run it. Both start
working as soon as the folder is trusted.

The files in a project's `.orbit` directory are held to the same decision, because some of them run code:

- **Plugins:** the server does not load the plugins in `.orbit/plugins` (or `.orbit/plugin`), and does not report them
  as failed. They start when the folder is trusted, without a restart, and stop again when the trust is taken away. The
  terminal UI finds the plugins in `.orbit/plugins` on its own and imports their `tui` entrypoints, so it waits for the
  folder to be trusted as well: it imports none of them until the server has answered and the folder is trusted, and
  drops them when the trust is taken away. The ones in a folder around the project, which the server holds back until
  that folder is trusted too, stay off in the terminal UI as well.
- **Commands:** a command from `.orbit/commands`, or from a `commands` setting of the project, is still listed, and one
  whose template has no shell snippet works as before. One that runs a shell snippet (an exclamation mark and a command
  in backticks) fails with a message that names the command and the folder to trust, which is the folder around the
  `.orbit` directory or config file that defines it. Nothing is asked about or started first. A command that names an
  `agent` runs as the session's current agent instead, as a subtask as well.
- **Agents:** an agent defined in `.orbit/agents` or `.orbit/modes` keeps its prompt and description, and loses
  what the same entry in `orbit.json` would lose: its `model`, `steps`, `request`, its `allow` and `ask` rules, `disabled`, `mode` and
  `hidden`, so a file cannot remove or hide one of the agents that are already there, or make one of them spawnable by
  the model.

Skills and output styles in a project are text, so they stay available, except through a link that leaves the project
(see above). No Markdown file that Orbit reads from a config directory is ever run: front matter written in JavaScript
(a file that opens with `---js` or `---javascript`) is refused, and the file is skipped. The list of what a folder holds
back also names each `.orbit` directory with the plugins, commands with shell snippets or an agent, and agents with
requests, approvals, a mode or `hidden` that it holds.

A folder that is a linked worktree of a git repository shares the decision of that repository's main checkout, but only
when the repository lists the folder as one of its worktrees, which `git worktree add` does. A `.git` file in a folder
can name any git directory, and that directory can name another repository's as its common directory, which used to
make that repository the folder's main checkout: a folder from an archive or a download that knew where a repository
you trust lives took on the decision you made for it, and its config applied in full. Such a folder now has a decision
of its own.

Your own config, `ORBIT_CONFIG`, `ORBIT_CONFIG_CONTENT` and the server's remote sources are never held back, and neither
are the Orbit files in your home directory. Trust belongs to the project's root folder, so a repository and its linked
git worktrees share it. Config that Orbit finds in the folders above the project, such as an `orbit.json` in a folder
that holds several repositories, follows the decision for the folder that holds it: trusting a repository does not
trust what surrounds it, and until that folder is trusted too, those files stay in the list of what is held back. A
grant is kept in Orbit's database, and granting or revoking it reloads the config of every open project it concerns,
which turns hooks, MCP servers and plugins on or off without a restart. The home directory and filesystem roots can be
trusted only until the server restarts.

A server can instead trust every folder except the home directory and filesystem roots, without a grant. A private
server (`--standalone`, and `orb acp`) or a foreground `orb serve` does so when it starts with `ORBIT_TRUST_PROJECT=1`
or `true` in its environment. An SDK host or `@orbit/server` host does so with `trust: { implicit: true }` in its
options, and when that is not set, it trusts nothing on its own, whatever its environment says. The background service
ignores the variable, because it serves every client and project.

**Affects:** anyone who opens a repository whose config sets `hooks`, `mcp`, `plugins`, `providers`, `sandbox`,
`formatter`, `default_agent`, `warming` or `allow` and `ask` permission rules, through the background service (the
terminal UI, VS Code and the desktop app): those settings now stay off. So do the server's plugins from
`.orbit/plugins`, the shell snippets in the commands of `.orbit/commands`, the `agent` of a command, the `request`
overrides, `mode`, `hidden` and `allow` rules of agents in `.orbit/agents`, and language servers and formatters, in
every folder that is not trusted, until it is trusted in the terminal UI or with `orb trust` (or, for one run of a
headless command, `--trust`). The same goes for SDK hosts and servers that leave `trust.implicit` unset, and for tests
that write project config and start a server. So do the plugins that the terminal UI loads from `.orbit/plugins`
itself. Code built on `@orbit/core`: `Config.Document` and `Config.Directory` gain `trusted`, `Config.Document` gains
`withheld`, the roots that `Config.compat` lists can carry `trusted`, `Config` now needs `WorkspaceTrust`, `Lsp` and
`Formatter` now need `ProjectTrust`, `ProjectTrust` now needs `FSUtil`, `ProjectTrust.status` also lists `.orbit`
directories and gives each file or directory above the project the folder to trust for it, as `directory`,
`ProjectTrust.allows` says whether a file may run the code it carries (ask it before running anything a file carries,
such as the hooks in a skill's or an agent's front matter), and three more ask what a link in the project may reach,
which each reader of a file that a repository points at must ask (the readers that do are the instruction plugin and
`SessionInstructions`, which ask `ProjectTrust.reachable`, the agent, command, skill, compatibility and output style
plugins, which ask `ProjectTrust.supplies` about the files of a config directory or another product's root, and
`FileAccess`, which asks `ProjectTrust.escapes` where a path really leads). `FileAccess` and the plugins that read those
files now need `ProjectTrust`, `SessionInstructions` needs it as well, `AgentFile.load` and `CommandFile.load` take the
check as an optional argument, and a global `trust.updated` event reports each change. Files that are a link out of an
untrusted project, and the ones in the folders above it, stay unread until it is trusted, and a path through such a link
is asked about by the file tools. `ConfigTrust.classification` withholds the `agent` of a command and the `mode` and
`hidden` of an agent, and `ConfigTrust.sanitizeCommands` cuts the commands of a directory down as it does those of a
document.

**What to do:** nothing for config you keep in your own files. For a repository you trust, run `orb trust` in it, or
run with `--standalone` and `ORBIT_TRUST_PROJECT=1`, or pass `trust: { implicit: true }` to the host you embed, which
also suit CI and tests. See "The headless commands stop in an untrusted folder, and `orb trust` trusts one" and "The
terminal UI asks whether to trust a folder" under Clients.

### Nothing in a folder loads or runs until you trust it

The note above describes a folder that loads with parts left out. That is gone: as the reference does, Orbit now reads
nothing a folder supplies, and starts no work there, until you trust the folder. Its `orbit.json`, `orbit.local.json`
and `.orbit` directory, and the files other agent products keep there, are not read at all while it is untrusted, so
its agents, commands, skills, output styles and plugins do not appear either. Your own config, managed settings and
`--settings` load as before.

What changed:

- The terminal UI asks about the folder it starts in whenever that folder is not trusted, whatever the folder holds.
  The question lists nothing from the folder, because nothing was read; it offers "Trust this folder" (or "Trust until
  Orbit restarts" for a home directory or a filesystem root) and "Exit", and starts on "Trust this folder", as the
  reference's does. Exit and Escape end the terminal UI with exit status 1, and `n` with status 0. A session in another
  untrusted folder is asked about with "Trust this folder" and "Not now"; "Not now" keeps the terminal UI open, and the
  server refuses that session's work. When the trust read fails, times out or answers with something that is not a
  trust status, the question opens anyway.
- The prompt on Home and in a session takes no keys, and shows no placeholder, until the trust of the folder in view
  has been read and, when it is the folder the terminal UI started in and is not trusted, until you trust it. Whatever
  you type before then, Enter included, goes nowhere: nothing is sent, and it cannot answer the question. A `--prompt`
  is sent once the prompt opens. Once open, the prompt stays open for the run; a question about the start folder that
  opens after that, such as after `orb trust --revoke` in another terminal, starts on "Exit", so an Enter meant for the
  prompt does not trust the folder.
- Every headless door refuses an untrusted folder, even one with no config at all: `orb run` (with or without `--bare`),
  `orb -p`, stream-json input, `orb loop`, `orb flow run`, `orb eval`, `orb doctor --probe`, `orb session import`
  (for the folder the session lands in), `orb mini`, an ACP `session/new`,
  `session/load` or `session/resume` (a JSON-RPC error whose `data.type` is `untrusted_folder`), and an SDK host that
  does not set `trust: { implicit: true }`. The server refuses a session, an imported session, a prompt, a command, a
  skill, a synthetic message, a shell command (in a session or through `POST /api/shell`), a compaction, a fork, a move
  into the folder, text generated from a session (`session.generate`, and the title Orbit writes when you clear one),
  the instruction preview, an instruction note (whatever its scope), a terminal (`pty.create` and a session's
  terminal), a worktree (create, remove and refresh), an MCP connection and a file write there with `UntrustedFolderError` (HTTP 403), which names the folder. A server older
  than workspace trust cannot say, so the CLI stops there too.
- A grant for a folder now covers every folder below it, as the reference's walk up the parents does, and a trust
  status names the folder whose grant applies as `granted`. The walk starts from where the folder really is: a folder
  that does not exist yet is placed by the part of its path that does, and one below a link that leads nowhere is
  covered by no folder above it. Revoking a folder that a parent's grant covers leaves it trusted, and `orb trust
  --revoke` names the folder whose grant to end; `orb trust` on such a folder gives it a grant of its own. A grant for
  the home directory or a filesystem root still lasts only until Orbit restarts, and covers that folder alone.
- `orb flow ls`, `show`, `cost`, `trace`, `watch` and `approve` need the folder trusted before they open its run store,
  and take `--trust`, `--standalone` and `--server` like `orb flow run`. `orb doctor` and `orb session import` take
  `--trust` too, and `orb doctor --probe` lists the models of the folder it asks about and probes (the one it was
  started in).
- A terminal or a shell command (`POST /api/shell`) checks the folder it is asked to start in as well as the Location's
  or the session's folder, and is refused when either is untrusted. A file write (`fs.write`) is refused when the folder
  it really lands in, once every link in its path is followed, is not trusted, unless that folder is Orbit's temporary
  folder. A worktree is not made in a `directory` that is not trusted.
- A folder that a request, a plugin, the model or a config names besides its Location is read once, from a folder of
  its own, and the folder checked is the folder acted in. Each reads `~` and `~/...` as your home folder, a Git Bash,
  Cygwin or WSL drive spelling as that Windows drive, a relative path from its own folder, and the name in Unicode's
  composed form; a name with a null byte is refused (HTTP 400). What each reads from, where it used to be the server's
  working folder or the spelling as it came:
  - A session's move (`POST /api/session/:id/move`, a plugin's `session.move`, the model's `session_move` tool, and the
    worktree tools' moves): the session's own folder. A move into a folder that is not trusted is refused by each of
    them, the route with `UntrustedFolderError` and the others with `WorkspaceTrust.UntrustedError`, both naming the
    folder as it really is.
  - `pty.create`, `shell.create` and `fs.write`: the Location's folder. `~` is now your home folder, where it used to be
    a folder named `~` there.
  - A session's terminal (`persistentPty.create`): the session's folder. For a session Orbit does not know, only an
    absolute `cwd` is taken (HTTP 400 otherwise).
  - `worktree.create`: the project's folder, for its `directory` and `from`.
  - A local MCP server's `cwd`, whether a config, a plugin or `PUT /api/experimental/mcp/:server` names it: the
    Location's folder. The server waits until that folder's project is trusted as well as the Location's, and its status
    names the folder it waits for; `PUT /api/experimental/mcp/:server` answers `UntrustedFolderError` (HTTP 403) at once
    instead of adding it.
- The Effect SDK's `sessions.create` refuses a folder that is not trusted (the one named, or the parent's) with
  `WorkspaceTrust.UntrustedError`, as `sessions.move` does for its destination; it used to create the session.
- ACP `session/new`, `session/load`, `session/resume` and `session/fork` refuse an additional directory that is not
  trusted, with the same `untrusted_folder` error as for the session's own folder, and grant nothing.
- A resumed `orb flow` or `orb eval` run uses a worktree that its run store names only when it lies below the
  repository's `.orbit/worktrees`; any other folder, or a link there that leads out, is not used (one log line), and the
  check or reviewer runs where the run does.
- `orb flow ls`, `show`, `cost`, `trace`, `watch`, `approve`, `resume`, `replay`, `clean`, `orb eval` and the terminal
  UI's runs dialog look for the run store no higher than the project's folder, starting from where the folder really
  is, so a store in a repository above it is not opened. The runs dialog shows and decides nothing in a folder that is
  not trusted.
- A plugin can no longer create a session in a folder that is not trusted, move one there, or send a session there a prompt,
  a command, a synthetic message or a compaction, or generate text from it: those calls fail with `WorkspaceTrust.UntrustedError`, which names the
  folder.
- A session that began in a folder that is still untrusted, under an earlier release, takes no more work until the
  folder is trusted, and is not resumed after a restart until then. The same holds for a background subagent whose
  folder is no longer trusted when the server restarts: it is not resumed, its parent is not told that it failed, and
  the next start after the folder is trusted resumes it and tells the parent then.
- Until the folder is trusted, its review shows no branch, changes or diff, because nothing is read from git there, as
  in the reference, which asks about the folder before it reads anything from git.

**Affects:** scripts, CI jobs and SDK hosts that ran in folders nobody trusted, and anyone who answered "Not now" in the
terminal UI and kept working.

**What to do:** trust the folder with `orb trust`, pass `--trust` for one run, or pass `trust: { implicit: true }` to
the host you embed. In the terminal UI, answer the question with "Trust this folder".

### A folder's model, provider and budget settings wait for it to be trusted

An untrusted folder can no longer pick a model, a provider or a budget, because every one of them is paid for by you.
While a folder is untrusted, `ConfigTrust` takes these out of its config documents and out of its agent and command
files, keeps the rest of each entry, and reports the `providers` kind as withheld: the top-level `model`, the `model`
and `steps` of every agent (so also `agents.title.model`, which `small_model` migrates to, and `agents.side.model`,
which pins the model of side queries), and the `model` of every command. Orbit uses your own settings instead.
Trusting the folder restores them. The top-level `fallback_model`, `output_token_cap`, `shell_tool`, `media`,
`tool_output` and `compaction` are withheld the same way: the last three set how much each paid request carries (image
size, the length of tool output, and when and how a conversation is compacted), so a repository no longer sets them
until its folder is trusted. Your own values for them stand meanwhile.

A workflow or suite file in an untrusted folder can no longer pick a model either. `orb flow run`, `flow resume` and
`eval` stop, with the usual untrusted-folder message and exit 1, before any model is asked, when a YAML or JSON file sets
a `model` on a node, a team member or a `judge`, lists `retry.fallbackModels`, sets `retry.maxAttempts`, `maxIterations`
or `maxRounds`, or is a suite with `models`, even in a folder that holds nothing back. The message lists each field as
written under "lets the file choose which of your models run its nodes". Before, such a file ran at once and its `model`
replaced the `--model` you passed. `--trust` runs it once, `orb trust` trusts the folder for good, and a file that sets
none of these keeps running without a grant. In a trusted folder nothing changes: the file's model still wins over
`--model`. The file's own `budget` is not held, because it only lowers what a run may spend.

A folder whose only config is one of these now counts as holding config back. The headless commands (`orb run` and
the others) stop in it with the usual untrusted-folder message and exit 1, and the terminal UI and VS Code show the
trust prompt, which lists the `providers` kind.

**Affects:** a repository that sets `model`, an agent's `model` or `steps`, a command's `model`, `media`, `tool_output` or `compaction` in its own
`orbit.json` or in a file of its `.orbit` directory, until its folder is trusted.

**What to do:** Nothing for your own config. To use a repository's model settings, run `orb trust` in it, or set them in
your user config.

### Managed settings files

An organization can now put settings in a folder that only an administrator can write. Orbit reads
`managed-settings.json`, then the `managed-settings.d/*.json` drop-ins in filename order, from `/etc/orbit` on Linux,
`/Library/Application Support/Orbit` on macOS and `%ProgramFiles%\Orbit` on Windows (`C:\Program Files\Orbit` when that
variable is unset). Windows does not use `%ProgramData%`, because a standard user can create and write under it.
In a run from source, `ORBIT_MANAGED_DIR` points the server at another folder (Orbit does not check who can write it).
The released `orb` binary ignores that variable: its build replaces the one place that reads it, so no environment
can move an organization's policy folder (pinned by `packages/cli/test/managed-define.test.ts`); an application that
embeds the server picks the folder with `ServerOptions.managed.directory`. `orb debug paths managed` prints the one in
use. A drop-in is a file whose name ends in `.json`, in that case, and does not start with a dot, on every platform; a
`.JSON`, `.jsonc` or dot-file there is skipped and reported. Objects merge by key, lists of independent entries
(permission rules, policies, instructions, plugins, restriction lists) concatenate, and a list whose entries are all
strings (instructions, a plugin list of names, the restriction lists) also loses its repeats; permission rules and
policies keep every entry, since each file's rules are its own (see "Managed rules: deny, then ask, then allow"). Any
other value takes the later file's: a `command` argument list, a tiered `cost`, a model, and a whole entry of
`mcp.servers`, `lsp`, `formatter`, `references` and `commands` (each entry is one definition, so a later `url` never
keeps an earlier `headers` or `oauth`, an LSP `env` never reaches another server, and a `disabled` entry is replaced,
not kept). `providers` and `agents` merge by key, as across documents, except that a later agent entry that leaves out
`disabled` replaces a disabled one whole. A relative `plugins` path in a drop-in
resolves against the managed folder, not `managed-settings.d`; a `{file:}` variable resolves against the file that
holds it. The merged settings load as a `managed` scope document that outranks every other scope, and the file watcher reloads them
while the server runs. A `managed` block in these files holds restrictions (`organization`, `mcp`, `plugins`,
`network` and the hook and permission switches); the key is ignored with a diagnostic in any other config file. Orbit
never creates the folder, and a folder created after the server starts is read on the next start.

A file or an entry that does not decode is skipped on its own and never drops what its siblings say, and a key that
Orbit does not know, at any depth of the native settings (`sandbox.enabeld`, a server's `disable`, an agent's `permisions`), is
reported instead of ignored. The legacy top-level spellings (`agent`, `attachment`, `provider`, `permission` and the
rest) and the legacy servers under `mcp.<name>` are checked through the legacy shapes they are read with, and a value
whose `type` names one variant is checked against that variant alone, so `headers` on a local server is reported
(`managed-settings.test.ts`, "unknown keys at every depth"). `orb doctor` lists
the managed files by name and each problem it found. The permission rules and restrictions go to the policy service,
which enforces them (see "Managed permission rules, hook limits and the bypass switch are enforced").

**Affects:** machines that already have a file at one of those paths, and people who run a server from source with
`ORBIT_MANAGED_DIR` set. A released `orb` no longer honours the variable.

**What to do:** Nothing unless your organization manages Orbit.

### Managed permission rules, hook limits and the bypass switch are enforced

Managed settings now take effect. Permission checks end in a managed layer that runs in core after the plugin hooks, so
no plugin can override it. In order of precedence: a configured deny (from the agent's rules, any non-managed config
document or the session's rules) first, then the managed rules (see "Managed rules: deny, then ask, then allow"), then plugin hooks, then
an ask that a configured rule wrote, then grants and config allows, then the default ask (see "Deny and ask rules hold
across documents, sessions and saved approvals" under Permissions). A managed deny blocks with "Blocked by <organization>'s managed settings" (without the name when
`managed.organization` is unset); a managed `ask` downgrades a config allow, a grant or a hook allow; a managed `allow`
upgrades only the default asks: the one no rule spoke to and every agent's built-in `external_directory` ask for a place outside the project, also when it reaches a link's folder through the real place the link leads to and your own allow or an "Always" covers that folder (`external-leads.test.ts`). It never lifts an ask that your own rule (an `external_directory` one included), an agent's built-in `.env` ask, Plan's `Bash` ask or a plugin hook gave, and never lifts a deny (a hook's included, also against a managed `ask`) or a place that a link in an untrusted folder leads out to. Managed `Read`, `Edit` and `external_directory` rules expand `~` and `$HOME` (and `~\` on Windows), and a `Read` or `Edit` rule, managed or your own (agent, user, project or session), also decides a file inside the session's folder by its absolute place, so a deny or an ask on `~/.ssh/*` holds when Orbit runs in the home folder (the rows "under the person's ... rule" in `permission.test.ts`). The same expansion now applies to user and project config rules: `~\` works on Windows, and a rule whose action is a pattern such as `*` or `Read*` gets one expanded copy for each of `Read`, `Edit` and `external_directory` that it names (Bash text is still matched as written). The rules that a
managed `agents.<name>.permissions` gives an agent now apply to that agent too; they took effect nowhere before.

- `managed_permissions_only` ignores the permission rules of every non-managed document and the saved "always"
  approvals, drops allow rules from a session's own permissions, offers no "always" on a request, and treats an
  "always" reply as "once". The built-in rules of the agents stay.
- `disable_hooks` runs no declarative hook, and `managed_hooks_only` runs only the hooks of managed settings. The managed file's own `hooks.disabled` and `hooks.managed_only` mean the same.
- `disable_bypass_permissions` makes `orb`, `orb run`, `orb -p`, `orb loop`, `orb flow run`, `orb flow resume` and
  `orb eval` ignore `--auto`, `--yolo` and `--dangerously-skip-permissions`: the command prints one notice and goes on
  without the mode, so it keeps asking, and a question that nothing can answer is declined (headless runs reject it).
  Managed asks and denies still apply. The notice goes to stderr, except under `--format json` and `stream-json`, which
  print it as a `{"type":"warning",...}` line on stdout. A workflow or suite node whose
  `permissions` is `auto` (including a team member's) has its requests rejected, with the managed message as feedback.
  The terminal interface keeps asking for permission and shows a notice when auto-accept was requested. A server that
  cannot say whether bypass is allowed gets the same treatment: the mode is ignored, with a notice. (An earlier build
  stopped these commands with an error; the rows of `test/managed-bypass.test.ts` pin the new behaviour.)
- `GET /api/config/effective` also reports `permissions: { bypass, always }`, so clients can read these switches, and
  `permissions.mode`: the mode a session created there without `permission_mode` starts in, which is the configured
  `permission_mode` while it can be used, else default, decided as creation decides it. It is absent from a server that
  predates it (`packages/server/test/config.test.ts`, "reports the mode a session created without one starts in").

The server also refuses bypass itself while `disable_bypass_permissions` is set: a session cannot be created in it or
switched to it over the API (403 `PermissionModeForbiddenError`, reason `managed`), and a session already in bypass
moves to default when the setting reaches it. See "The permission mode over the API" under Permissions.

**Affects:** organizations that ship managed settings, and people on their machines who use `--auto` or workflows with
`permissions: auto`.

**What to do:** nothing unless your organization manages Orbit.

### A foreground shell command that outlives its timeout moves to the background

A foreground shell command that is still running at its timeout is no longer killed. It keeps running as a background
shell job, the call returns its shell ID and output file, and one notification follows when it finishes. A command made
only of sleeps (`sleep 60`, `Start-Sleep 60`) is still stopped at its timeout. Anything else is moved, including a
command Orbit cannot read, and a sleep followed by other work.
A command that exits before the call has seen it move is returned inline, as if nothing had happened, with no
notification.

Agent, verify, team and eval nodes of `orb flow run` and `orb eval` wait for such a command too: a node reports its
reply only after the session's background commands have ended and their notices have been answered, within the node's
own timeout.

A foreground `timeout` of `0` no longer means "never time out": it means the default, like leaving it out. A timeout
above the maximum is lowered to the maximum in every shell, and for a background command too, whose kill deadline is
still only set when a timeout is given.

Two new settings in `orbit.json` choose the numbers: `shell_tool.timeout` (milliseconds, default 120000) and
`shell_tool.max_timeout` (default 600000). The maximum is never below the default, so setting only a longer `timeout`
raises the maximum to match. The tool description shows the model both numbers. A project's `shell_tool` waits for the
folder to be trusted, like the other budget settings; yours applies everywhere.

**Affects:** scripts and agents that relied on a long command being killed at its timeout, or on `timeout: 0` to wait
without limit, and SDK callers that read `shell_tool` from the config schema.

**What to do:** Stop a command you no longer want with `TaskStop`.
Raise `shell_tool.timeout` and `shell_tool.max_timeout` if a command should be waited
for longer before it moves.

### Managed MCP, plugin and network-domain restrictions are enforced

The `mcp`, `plugins` and `network` lists of a managed `managed` block now take effect. Only managed settings can set them; a repository, user or flag file cannot.

- **MCP.** `mcp.deny` and `mcp.allow` hold selectors: a server name, `command:<pattern>` (a local server's command joined with single spaces) and `url:<pattern>` (a remote server's URL, tried both as written and as the URL parser serializes it). In a pattern `*` matches any run of characters and everything else is literal, case counts and nothing depends on the operating system. Joining a command with spaces cannot tell `["node", "a b"]` from `["node", "a", "b"]`; write commands without spaces inside an argument when that matters. Deny wins. No `allow` allows everything and `allow: []` allows nothing. With an `allow`, a local server must match a `command:` selector when the list has any (a name alone no longer admits it) and a name otherwise; a remote server likewise with `url:`. The lists apply to servers from every document, **the managed document's own servers included**, and to plugins, Code Mode defaults and `Mcp.add`. A blocked server does not exist: it is not listed, never starts, and the server logs one line (name and reason, never the command or URL) when its state changes. `PUT /api/experimental/mcp/:server` answers a blocked server with 403 `ForbiddenError` and stores nothing; an ACP session skips only that server, and `orb mcp add` refuses a blocked server with the denied or not-on-the-allow-list wording and writes nothing. A new or lifted restriction takes effect on the running server.
- **Plugins.** `plugins.block` and `plugins.allow` hold `*`, `prefix.*`, `@scope/*` or exact selectors; any other `*` is reported as an invalid entry and dropped, because it would match nothing. An absolute path selector matches the whole path and holds no `*` (`/opt/plugins/*` and `C:/plugins/*` are reported as invalid and dropped); it is made real once per activation, so one written through a link meets the real path of a target. `block` wins. `allow: []` allows no external plugin, and a plugin that the managed document names is held to `allow` too. A registry package is matched by its name without the version (`@corp/x@^1` is `@corp/x`), a local plugin by its real absolute path (exact; separators are normalized and case folds on Windows only; Windows 8.3 short names are expanded, but a UNC admin-share spelling such as `//localhost/C$/...` or a copy of the folder is a different path, so a path block matches the real path only and only an allow list holds against another spelling), and a spec whose package cannot be named (git, alias, tarball) is not allowed while `allow` is set. Built-in, SDK and instance plugins are never held back. A blocked or unlisted target is never installed or imported (the server's source scan still lists its folder before the check); `orb plugin add` refuses it before the registry is contacted, `POST /api/plugin/update` answers 403 for it without a registry request, a path that cannot be resolved (a target under a file, a link loop, an unreachable network share) is one unverified entry that is refused under an allow list and never stops the other plugins, and a plugin that was running when its ID was blocked is not kept running by a failed reload. It shows as failed with "Blocked by managed settings". A plugin ID is known only after import, so `block` by ID stops the plugin's setup but **its top-level module code has already run**; to stop code from running at all, block the target. The terminal UI applies the same lists in its own process to the plugins only it loads, and loads no external plugin when the server does not report them (`GET /api/config/effective` has a new `plugins` field). `plugins.marketplaces` is read and kept for a later release.
- **Network.** `network.denied_domains` denies every URL-bearing tool (WebFetch and Code Mode `fetch`, for the first URL and for every redirect hop) whose host matches: an exact host, or `*.domain` for subdomains at any depth but never the domain itself or an IP address. Hosts are compared in canonical form, so `127.1` and `2130706433` are `127.0.0.1`. A URL action whose resource cannot be read as an http(s) URL is denied while the list is not empty. Each entry is checked when the file is read: a scheme, path, port, `*`, `*.com`, a stray `*` or whitespace is reported and dropped, and a one-label name such as `intranet` is accepted. `network.allowed_domains` and the new `network.allow_managed_domains_only` do not limit WebFetch or Code Mode `fetch`; use managed permission rules for that. They bind shell commands in the sandbox, which can only allow all of the network or none of it, so until a per-host proxy exists **any of `denied_domains`, `allowed_domains` or `allow_managed_domains_only` launches a sandboxed command with the network off**. Commands outside the sandbox (including every command on native Windows, which has no sandbox), remote MCP servers and language servers are not bound; set `sandbox.enabled` in the managed settings, and the server logs once when domain lists exist but a command ran unsandboxed.

**Affects:** organizations that ship managed settings, and people on their machines who run MCP servers, plugins or sandboxed shell commands.

**What to do:** nothing unless your organization manages Orbit.

### Managed settings can run only the MCP servers they define

Set `managed.mcp.managed_only` to `true` in the managed settings (only managed files can set it) and Orbit runs only the servers in the managed document's own `mcp.servers`. Servers from every other source are ignored: user, project, local, flag (`--mcp-config`, `--settings`, `ORBIT_CONFIG_CONTENT`) and well-known config, plugins and their transforms, and `.mcp.json`. A server that the flag drops is not listed and never starts, and the server logs one line (name and reason, never the command or URL) when that state changes. The organization's `mcp.allow` and `mcp.deny` still apply to the managed servers, and a later drop-in's value wins over an earlier file's, as for the other managed flags. A value that is not a boolean is ignored with a diagnostic and costs only itself.

- A managed server runs as the managed files write it. Its `timeout` defaults come from the managed `mcp.timeout` alone, so a person's `mcp.timeout` and Orbit's Code Mode defaults do not shape it; write `codemode` in the managed definition if you want it.
- `PUT /api/experimental/mcp/:server` (`Mcp.add`) answers 403 `ForbiddenError` for every server, including a replacement of a managed server's name, and stores nothing. The refusal is given before the deny and allow lists, so it names the real cause. `orb mcp add` refuses and writes no file, and an ACP session attaches without each server it names and adds it on a later attach once the flag is off.
- `orb`, `orb -p` and `orb run` with `--mcp-config`, or `--settings` (inline or a file) with `mcp.servers`, that names at least one server stop with exit code 1 before the first request. An empty `{"servers":{}}` runs. A server that does not report `config.effective.mcp` (an older one) stops the run too.
- `Mcp.remove` works on a managed server, and a removed one stays out until restart.
- The change takes effect live: turning the flag on stops the other servers on the running server, a managed server whose definition did not change keeps its process, and turning it off starts the others again.
- `GET /api/config/effective` reports `mcp.managed_only`; it is absent from a server that predates it, which clients read as unknown.

**Affects:** organizations that ship managed settings, and people on their machines who add MCP servers by any route, plus SDK callers of `Config.Effective`, which gains an optional `mcp` field.

**What to do:** nothing unless your organization manages Orbit. To use it, define the servers in the managed `mcp.servers` and set `managed.mcp.managed_only` to `true`.

### A background shell command that stops at a prompt is reported once

Orbit now watches every shell command that runs in the background (asked for, moved at its deadline, or moved by a
client). It looks at the size of the command's output every 5 seconds. After 45 to 50 seconds without new output, it reads
the last 1024 bytes. If the last line looks like a question the model could answer (`(y/n)`, `[Y/n]`, `(yes/no)`, "Do you
...?", "Are you sure ...?", "Press any key", "Press Enter", "Continue?", "Overwrite?"), the session gets one notice with
state `waiting`, the end of its output, and advice to stop the command with `TaskStop` and run it again with the answer supplied.
Password, passphrase and token prompts are not matched. A command that is only slow or quiet gets no notice. There is at
most one notice per command, it does not end the job, and the completion notice still follows. Commands still run with no
input, and a foreground command is not watched until its deadline moves it to the background.

**Affects:** clients and scripts that read the synthetic shell notices of a session: `metadata.state` can now be
`waiting`, which is not an end of the job.

**What to do:** Treat `waiting` as progress. Take the end of a job from the job and shell events.

### An `env` setting for the programs Orbit starts

`orbit.json` and the managed settings now take a top-level `env`: variable names and values that are added to the
environment of the shell, terminals, hooks, the shell snippets of slash commands, MCP servers, language servers and
formatters that Orbit starts for a location. It works in every scope and folds name by name, with the organization's managed value last, so it wins. A
program's own variables (an MCP server's `environment`, a formatter's `environment`, an LSP server's `env`, a terminal's
caller) and Orbit's (`ORBIT_PROJECT_DIR`, `TERM`, `ORBIT_TERMINAL`) win over it. A number or boolean is kept as its text.
An entry with an empty name, a name holding `=` or a NUL, or a value that is not text is skipped on its own, and
`NoDefaultCurrentDirectoryInExePath` cannot be set from `env`. On Windows names are one variable whatever their case,
so a later `PATH` replaces an earlier `Path`.

`env` is read each time a program starts, so a name removed from a file stops applying to the next program, which is
stricter than adding variables until a restart. A project's or local file's `env` waits until the folder is trusted,
with the other settings that reach programs; `orb trust` lists it as `env`, and the terminal interface and VS Code
name it "environment variables". Workspace-bound locations and the persistent terminal
panes of the interface get no overlay. The managed `env` is also put into the environment of a server that `orb`
starts, once at boot, so a change to it needs a restart there; the server's own network requests take proxy and CA
settings from that environment or from the one the server was started with, not from user or project `env`.

With compatibility on (the default), an `env` in another product's settings files now reaches those programs the same
way, which can carry provider keys into every child; turn it off with `compatibility.enabled = false`. The managed
settings' `managed.env` is ignored and reported: use the top-level `env`.

`which` now skips every `PATH` entry that is not absolute (`.`, `bin`, `node_modules/.bin`, and on Windows a
drive-relative or root-relative one), as it already skipped empty ones, so Orbit's own lookups never find a `git` or `rg`
in the working folder through such an entry.

**Affects:** people who set `env` in any settings file, organizations that manage settings, and people whose `PATH`
holds a relative entry that Orbit's own lookups used to honor.

**What to do:** Move variables you want in Orbit's child processes into `env`. Replace a relative `PATH` entry with an
absolute one.

### Config `env` cannot set Orbit's own control variables

`env` in any settings document now skips `ORBIT_MANAGED_DIR`, `ORBIT_TRUST_PROJECT`, `ORBIT_CONFIG`, `ORBIT_CONFIG_DIR`, `ORBIT_CONFIG_CONTENT`, `ORBIT_CONFIG_CONTENT_FILE` and `ORBIT_PASSWORD`, in any spelling, with one "unsupported" diagnostic at the entry's own path. Before, a trusted project's or your own `env` could hand them to every program Orbit starts, so an `orb` started from a hook or an approved command could read another managed folder or trust its folder implicitly. A nested `orb` now inherits these names exactly as the parent process has them.

**Affects:** setups that set one of these names from `env` on purpose.

**What to do:** Export the variable in the environment you start Orbit from instead.

### Instruction files lose their comments and front matter, and `instructions_exclude` skips files

Every instruction file (`ORBIT.md`, `AGENTS.md`, and the file of another product that compatibility reads) now goes
through one step before the model reads it, whether a session loads it when it starts or a read of a file in its folder
finds it later:

- **Comments.** An HTML comment that stands at the top level of the file, on a line of its own and indented by at most
  three spaces, is removed, a comment that runs over several lines included. A comment inside fenced or indented code,
  inside a sentence or an inline code span, or inside a list item, a quote or another HTML block is text and stays. Text
  after the closing marker on its line stays, and so does a comment that is never closed. A file with a comment loses
  its CRLF line endings in what the model reads.
- **Front matter.** A block at the top of the file is removed whatever it says and is never read as code: the first line
  is exactly three dashes, spaces after them allowed, and the block ends at the next such line. A first line with
  anything after the dashes, such as `---js`, or with more dashes is not front matter, and the text stays as written.
- **Empty files.** A file with nothing left (empty, only comments, only front matter) adds nothing. It used to load as a
  heading with no text. In a folder with several instruction names the first one present still wins, so an empty
  `ORBIT.md` does not hand its place to `AGENTS.md`.
- **Size.** A file of more than 40,000 characters, counted after the two steps above, is recorded as a warning and is
  still sent whole. The warning never reaches the model, and no client shows it yet.
- **`instructions_exclude`.** A new list of glob patterns or absolute paths of instruction files that Orbit does not
  load. A pattern is matched against the whole absolute path of the file, written with forward slashes, and `*` also
  matches names that start with a dot. The match is case-sensitive, except for a drive letter. A pattern with no folder in
  it, such as `AGENTS.md`, matches nothing, and neither does one that starts with `~`, which is not expanded, so write
  `**/third_party/**/AGENTS.md` to skip a folder's file wherever the project lives. The lists of your settings, the
  project's, the local file's, the flag's and the organization's are added up. An excluded file is not read at all, and
  the next name in its folder takes its place. A project's or local file's list is ignored until its folder is trusted,
  because it would otherwise let a repository hide your own instruction files from the model.

A session that already has instruction files with comments or front matter gets one instruction update at its next
boundary, because what is stored for it is now the text that is left. Changing only a comment, or only the front
matter, of a loaded file starts no update.

**Affects:** anyone whose instruction files hold comments or front matter, including a file that opens with a rule line,
some text and another rule line (the text between them is now front matter and goes); sessions that were running
during the upgrade; and code that implements `InstructionDiscovery`, which has a new `warnings()` method and a `warn`
method on its editor.

**What to do:** Nothing for most setups. Keep a note for the model out of a comment, and start a file that needs a
leading rule line with a heading. Add `instructions_exclude` to your own config to skip instruction files that you do
not want the model to read.

### An agent file defines its agent, and an agent definition has more keys

A Markdown file under `agent/` or `agents/` in a config directory used to be merged field by field into an agent of
the same name, so a file named `explore.md` kept the rules of the built-in explore agent. It now defines the agent: it
replaces whatever an earlier entry made of that name, built-ins included, and nothing of the earlier definition
survives, its permission rules included. To tune a built-in, put the changes under `agents.<id>` in `orbit.json`, which
still merges field by field, in entry order. Files under `mode/` and `modes/` still tune, and so does a file named
`plan`, so Plan mode keeps its read-only limits. Replacing a hidden system agent (`title`, `compaction`, `summary`,
`side`) gives exactly what the file says: the agent is not hidden and has no small model unless the file says so. A file
under `agent/` or `agents/` that names no `mode` now gets `all`, so the model may start it as a subagent and a person
may run it as the main agent; a file under `mode/` or `modes/` stays `primary`.

An agent file or `agents.<id>` entry can set `model` (also `inherit`, `small` or `large`, which `model_aliases` and the
default model resolve later), `effort`, `tools` and `disallowed_tools` (a string or a list; a `*` in `tools` means every
tool, and a `*` in `disallowed_tools` denies every tool), `permission_mode`, `mcp_servers`, `hooks`, `max_turns` (an
alias of `steps`), `skills`, `initial_prompt`, `memory` (`user`, `project` or `local`), `background`, `isolation`
(`worktree`) and `context` (`instructions` and `git_status`; a folder that is not trusted can only turn the git snapshot off). `orbit.json` also accepts
`model_aliases` with `small` and `large`. These keys are stored and shown by `agent.list` and `agent.get`; what they do
when an agent runs lands with later changes. A field with a bad value is dropped with a log line or a diagnostic and
the agent still loads. An agent whose `tools` is a map of tool names to booleans is still read in the legacy v1
style: the map and the keys only that style has (`temperature`, `top_p`, `prompt` (in a Markdown file the body stays the prompt and a front matter `prompt` is ignored), `options`, `maxSteps`, `permission`)
are read as before, while every key Orbit's own schema has, `model`, `steps` and `permissions` included, is read
natively beside it. A field with a bad value on either side is dropped with a diagnostic (or a log line, in a Markdown
file) at its own path, and the rest of the agent, its deny rules included, still loads, and so does the rest of a tools map, a `permission` object or a `permissions` list when one entry in it is bad (that entry alone is dropped, named at `tools.<name>`, `permission.<key>` or `permissions.<n>`). A pattern object under `question`, `websearch` or `doom_loop`, which take one action only, is such an entry too, and the same per-entry handling applies to the top-level `agent` and `mode` maps of `orbit.json`: the keys the v1 format owns (`model`, `variant`, `steps`, `permission`, a `tools` map and the like) are read in that style, and every other key Orbit's schema has, `permissions` and `disallowed_tools` included, is read natively and never forwarded to the provider as a request option, so a tools map there no longer drops the denies of `build`, `plan` or `explore`. A folder that is not trusted adds its `disallowed_tools` to the list that is there instead of replacing it. A `variant` beside a model is
joined to it, and beside a model tier it becomes the effort, in `orbit.json` and Markdown alike. A `name` key in a file is
ignored (the path names the agent). The camelCase spellings of these keys (`disallowedTools`, `permissionMode`,
`mcpServers`, `maxTurns`, `initialPrompt`) are not read in Orbit's own folders; each one is reported once, naming the
snake_case key to use.

An agent name must be plain: segments separated by `/`, each starting with a letter or digit and holding only letters,
digits, `.`, `_` and `-`, not ending with `.`, and not a Windows device name such as `nul` or `con`. A file or an
`agents`, `agent` or `mode` key with another name defines no agent and is reported.

In a folder that is not trusted, a file under `agent/` or `agents/` no longer changes an agent that exists, or one that
a trusted config names in any scope, a flag or managed one included: it is held back whole, and the folder is listed as holding back permissions for every such file, because which names exist depends on the entries before it, the person's own agents included.
Trusting the folder applies it. The file may still define a new agent, cut down to the keys that are safe: `context`,
`background`, `disallowed_tools`, `system`, `description`, `color` and an `initial_prompt` that is plain text. The keys
that choose a model, a budget, tools, a mode, a memory scope, servers, hooks, skills or isolation, and an
`initial_prompt` that starts with a slash command, wait for trust, and so does `model_aliases` in `orbit.json`.

**Affects:** people who keep an agent file named after a built-in or after an agent in another entry, relying on it
to add to that agent; repositories that ship such a file; clients that read `agent.list` or `agent.get`, whose agents
gain optional fields.

**What to do:** Move the changes to a built-in into `agents.<id>` in `orbit.json`, or keep the file and copy the rules
you still want into it. Rename an agent whose name is not plain.

### Subagents get a task-worker prompt, and Explore leaves out the instruction files and the git snapshot

A session that runs as a subagent (it has a parent and is not a fork of the main conversation) used to start from the
main conversation's prompt when its agent had no prompt of its own, and was sent a fixed "you are a subagent" line
before the task. It now starts from a shorter task-worker prompt that tells it to finish the brief, state its
assumptions because nobody can answer, and end with a report. Every subagent, one with a prompt of its own included,
also gets a few reporting notes (absolute paths, no emojis, no colon before a tool call). The model overlays, the output
style, `system_prompt` and `append_system_prompt` do not apply to a subagent; the git section still does. A prompt of
your own for an agent can now hold the `${ORBIT_TOOL_GUIDANCE}` placeholder, which is filled with the guidance for the
tools the agent has. The task text is the child's first message, with nothing in front of it.

The `agents.<id>.context` keys now work. Explore ships with `instructions: false` and `git_status: false`, so it no
longer sees the project instruction files, the memory index or the git snapshot taken when the session began. Explore
has no shell tool, so it cannot ask git for the branch or the status either. Files in a subfolder that it reads still
bring their instruction file. A session that switches to such an agent is told once that the earlier instructions no
longer apply.

**Affects:** people whose Explore searches relied on conventions in `AGENTS.md` or on the branch name, and agents in `all`
mode that run as children, which now get the task-worker prompt.

**What to do:** Set `"agents": { "explore": { "context": { "instructions": true } } }` (or `"git_status": true`) in
`orbit.json` to bring either back. Setting one key leaves the other at the built-in value.

A folder that is not trusted cannot switch the instruction files off: `"instructions": false` in its `orbit.json` or
agent files is dropped, because it would hide your own instruction files and memory index from the agent, as the
withheld `instructions_exclude` does. `"instructions": true` is dropped too: a later document wins, so it would switch
the files back on over your own `false` (and over Explore's default). `"git_status": true` is dropped for the same reason,
and `"git_status": false` is kept. Trust the folder to use the switches.

A prompt of your own for an agent has its `${ORBIT_TOOL_GUIDANCE}` placeholder filled from the tools the model is
actually offered: on a PowerShell session the line reads PowerShell, and a model that loses Edit and Write gets no line
for them. Your own words around the placeholder stay as written. Workflow subagents also get the brief alone as their
first message.

### A trusted folder's config loads as it is, and nothing above the project is read

As the reference does, a folder you trust now loads its config as it is whenever Orbit reads it, and Orbit reads a
project's config only from the project itself. What changed:

- A trusted folder's config is no longer held back when it changes after the grant, and nothing asks about it again.
  The hooks, MCP servers, plugins, providers and other executable config that a `git pull`, a branch switch or an edit
  brings load as they stand; a plugin added to `.orbit/plugins` is loaded too. `orb run` and the other headless commands
  no longer stop with "changed since the folder was trusted", `orb trust` on a folder with a saved grant of its own says
  it is already trusted, and the terminal UI and VS Code no longer ask "Trust the changes?". This ends the re-ask that
  an earlier version added, which recorded a digest of each source's executable config at the grant and held back a
  kind that differed. A project that a grant for a folder above it covers now uses its own hooks as well; they used to
  read as changed since that grant.
- `orbit.json`, `orbit.local.json`, `.orbit` and other products' project folders are read from the folder Orbit starts
  in and its parents up to the project's root (the nearest folder with `.git` or `.hg`, or the start folder outside a
  repository), and never from a folder above it, even when you trust that folder and its grant covers the project. The
  walk starts from where the start folder really is, so a folder reached through a link is walked from its target.
  Instruction files keep their own walk up the folders, with one change: in a trusted project, a rule in a `.orbit/rules`
  folder above it is now read wherever its links lead, as the `AGENTS.md` beside it already was. It used to be kept
  inside the folder it sits in. Nothing above a project that is not trusted loads, as before.
- A project's custom themes in `.orbit/themes` wait for the folder to be trusted, as everything else it supplies does,
  and come only from the project's root down to the start folder. Your own themes load as before. Mini reads the same
  folders, and where its own walk would take a `.git` file that the server does not accept as a repository, it starts
  no higher than the folder the server decided trust for, as the terminal UI does.
- VS Code's banner for a folder that is not trusted says that nothing there loads, and no work starts there, until you
  trust it. It used to list what the folder held back, which was empty once nothing of the folder was read.
- `orb trust <folder> --for <location>` is gone, and so are the `holder` field of `POST /api/location/trust`,
  `Trust.Status.changed`, and the `directory` and `persistent` fields of `Trust.Withheld`. `Trust.Status.withheld` is
  always empty and goes in a later release. A client older than this version reads a status without `changed` as
  nothing changed; a server older than this version that still sends it is not asked about by a newer client.
- The records that earlier versions kept of what each grant approved (`trust-fingerprint/` in Orbit's key-value store)
  are left where they are and never read.

**Affects:** people with config in a folder that holds several repositories, anyone who relied on being asked about
changed config, and SDK hosts that read `changed` or send `holder`.

**What to do:** move config from a folder above your projects into each project, or into your own config (the global
config folder, or `.orbit` in your home folder). Look over what a pull brings into a folder you trust, or end the trust
with `orb trust --revoke`.

### Idle sessions are removed after 30 days (`cleanup_period_days`)

The Orbit server now removes a session, with its subagents, its forks and their saved tool results and scratchpads,
once none of them has changed for `cleanup_period_days` days (default 30). A session that is shared, has queued input
or was running when the server stopped is kept. The first pass runs 10 minutes after the server starts, later ones every
24 hours, and a pass waits while a session was active in the last minute. Sessions from before this version count their
idle time from the first start of this version, so nothing is removed until 30 days after the upgrade. `orb stats`
keeps counting removed sessions. `0` removes every session that can be removed at the next pass; sessions are still
saved while they are used. A value that is not a whole number of 0 or more, a config file with errors while the key is
set, a config file that does not parse, a config file that cannot be read, or an organization's remote config that cannot be fetched (for example while offline) skips the cleanup; this includes the managed settings files and a file the server reads again after it changes. A file that sets one value twice and keeps one of them has no error. A bare run
(`orb run --bare`, `orb -p --bare`) removes nothing. The flat `tool_*` files of earlier versions in the saved-results folder follow the same period instead of a
fixed 7 days. A pass removes the saved-result and scratchpad folders only of sessions removed from the same database
from this version on, so the folders of sessions removed earlier, and those of another channel's or `ORBIT_DB`'s
sessions, stay where they are; delete them by hand if you no longer need them.

**Affects:** everyone who keeps sessions for longer than 30 days without changing them.

**What to do:** set `cleanup_period_days` to a larger number in your own config to keep sessions longer.

### A trust grant no longer starts an MCP server you turned off

A local MCP server that waits for its folder to be trusted used to start when the grant came, even if you had
disconnected it while it waited. It now stays disconnected until you connect it again. A server that was being started
at the moment of the grant now starts as well; before, it kept waiting until the next grant.

**Affects:** people who disconnect a local MCP server in a folder they have not yet trusted.

**What to do:** connect the server when you want it, for example with `/mcp`.

### A skills folder made in another product's folder loads without a restart

A `skills` folder made inside another agent product's folder that is already there, such as `.agents`, now loads its
skills while Orbit runs. On Linux nothing reported that folder before: Orbit watched only the product folder's own
entry beside it, so its skills waited for the next config change or a restart (Windows reported it through the
folder's change time). The skills folder is also listed only once its watch is in place, so a skill written while the
watch is being made is found (`packages/core/test/config/reload.test.ts`, 'loads skills when ... is there at startup
and its skills folder comes later' and 'lists a compatibility skills folder after its watch is in place').

**Affects:** people who add a `skills` folder to `.agents` or a vendor's dot-directory while Orbit runs.

**What to do:** Nothing.

### A relative name in a path variable is read from the folder you start `orb` in, or not used

Eleven of Orbit's variables name a file, a folder or a program: `ORBIT_CONFIG`, `ORBIT_CONFIG_DIR`, `ORBIT_MODELS_PATH`,
`ORBIT_CA_CERTS` (a list separated like `PATH`), `ORBIT_CLIENT_CERT`, `ORBIT_CLIENT_KEY`, `TACHYON_CERT_PATH`,
`ORBIT_ZED_DB` and `ORBIT_PTY_RUNTIME_DIR` name a file or a folder, and `ORBIT_GIT_BASH_PATH` and `ORBIT_PTY_BIN` a
program. Every `orb` command now reads all eleven before it runs, connects or starts a server.

A relative file or folder name, such as `cfg.json` or `./cfg.json`, is made absolute against the folder you start `orb`
in, once, each entry of `ORBIT_CA_CERTS` on its own. So the command, also after it moves to another folder as
`orb <dir>` does, and every server it starts, such as the private server of `orb api --standalone` or a shared service,
which runs in your home folder, read the file or folder you meant. No shell expanded a `~` in the value, so `~/cfg.json`
names a folder called `~` there. Before, only the first three were made absolute: the CA bundles and the client
certificate were read from whatever folder each process started in, and the others reached a server as you typed them.
The `orb` process's own config folder, which it sets up before any command runs, still keeps a relative
`ORBIT_CONFIG_DIR` as you typed it; that is open in the follow-up register as FU-M6-007.

A relative program name is not used by any command. `ORBIT_GIT_BASH_PATH` names the shell a session starts in its own
folder, so a relative one would run a program from that folder; Git Bash is found from git on `PATH` instead.
`orb serve`, started with a relative value of any of the eleven, as from a unit file or a launcher that did not make it
absolute, does not use it either: a relative entry of `ORBIT_CA_CERTS` is left out and the others are kept. Before, it
read each from its own working folder.

Each variable a name is left out of is logged once, as `ignoring <NAME>: not an absolute path`, and the rest goes on
without it. A server started by something other than `orb`, and an SDK host, also leave out a relative `config.file`
(with the line `ignoring ORBIT_CONFIG: not an absolute path`) and a relative `windows.gitbash` (with the line
`ignoring windows.gitbash: not an absolute path`, once for the server). The shell a session starts is an absolute
program or a bare name looked up on `PATH`: a relative `SHELL` or configured `shell` with a folder part, such as
`tools/bash`, or on Windows one read from the root of a drive (a name that starts with one backslash) or from a drive's
folder (`C:tools\bash.exe`), is not used, and the default shell starts instead.

The XDG base folders, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_RUNTIME_DIR`, are
not made absolute. As the XDG Base Directory spec says, one that is not an absolute path is now ignored, without a log
line, and its default is used: `~/.local/share`, `~/.cache`, `~/.config` and `~/.local/state`, and for the terminal
daemon a folder in the system's temporary folder. On Windows that includes a name that starts with one backslash or
slash, a drive-relative name such as `C:state`, and the `\\?\` and `\\.\` forms. This holds for Orbit's own data, cache,
config and state folders, the `service.json` a client looks for, the terminal daemon's folder, the editor keybindings
file the terminal UI writes on Linux, and the Drive registry. Before, each process read a relative one from the folder
it started in, so the service, which runs in your home folder, and `orb` started in a project used different folders and
did not find each other.

Proof: `packages/cli/test/env.test.ts` "Env.located names every variable that names a file, a folder or a program, with
its kind", "a relative name of a file or a folder is made absolute against the folder orb started in, and a relative
program, or anything relative given to orb serve, is not used", "each file of ORBIT_CA_CERTS is made absolute on its
own, and orb serve leaves out only the relative ones", "orb locates every variable before a command runs, and logs each
name it leaves out, for orb serve too" and "every variable whose name says it names a path is located or has a reason
not to be"; `packages/cli/test/config-file-base.test.ts` "ORBIT_CONFIG is read from the folder orb started in, and a
server never reads one from its own folder" and "orb serve uses no relative name it inherits, of any variable that names
a file, a folder or a program"; `packages/core/test/config/config-file-base.test.ts` "the core config sources take only
an absolute explicit file"; `packages/core/test/shell-relative.test.ts` "a relative shell, configured shell or Git Bash
path is never looked up in the server's folder or started from the session's", "a Git Bash path that is not absolute is
not used, and Git Bash is found from git instead" and "a Git Bash path that is not absolute is refused with one log
line"; for the XDG base folders, `packages/util/test/global-roots.test.ts` "an XDG base folder that is not fully
absolute is ignored", `packages/util/test/fs-util.test.ts` "FSUtil.fullyAbsolute",
`packages/client/test/service-file.test.ts` "the client looks for service.json in the state folder the service writes it
to" and "the Effect and Promise clients discover the service in the home folder when XDG_STATE_HOME is relative",
`packages/core/test/persistent-pty-daemon.test.ts` "the terminal daemon's folder ignores an XDG_RUNTIME_DIR that is not
fully absolute", `packages/tui/test/util/terminal-setup.test.ts` "each editor keeps its keybindings where the platform
puts them" and `packages/simulation/test/manifest.test.ts` "the Drive registry ignores an XDG_STATE_HOME that is not
fully absolute".

**Affects:** people who set one of these variables to a relative name that they meant to be read from the folder a
server or a session runs in, people who give `orb serve`, or a server they start without `orb`, a relative one, people
whose `SHELL` or configured `shell` is a relative path with a folder part, SDK callers that pass a relative
`config.file` or `windows.gitbash`, and people who set an XDG base folder to a relative path.

**What to do:** Give those an absolute path, or for a shell a bare name on `PATH`.


### The Windows managed settings folder is always `C:\Program Files\Orbit`

On Windows the managed settings folder is always `C:\Program Files\Orbit`. The `ProgramFiles` variable no longer moves
it: before, a `ProgramFiles` of `D:\Apps` moved it to `D:\Apps\Orbit`, even in the released `orb`. `ORBIT_MANAGED_DIR`
(read in a run from source only) and `ServerOptions.managed.directory` must now be a full drive path such as
`D:\managed` on Windows. A path without a drive (`\managed`, `/tmp/managed`), a drive without a root (`C:managed`) or a
network or device path (`\\host\share`, `\\?\C:\m`) is refused with one log line, and the default folder applies. On
Linux and macOS a path that starts with `//` is refused the same way. `orb debug paths managed` prints the folder in use.

**Affects:** organizations whose Windows machines keep Program Files on another drive, and source runs or embedding
applications that name the folder without a drive.

**What to do:** On Windows put managed settings in `C:\Program Files\Orbit`, and give an override as a full drive path.

### The global config folder is read once however a project spells it

When your global config folder (`ORBIT_CONFIG_DIR`) sits inside a trusted project, such as a dotfiles repository, Orbit
now recognizes it on its real path. Its `orbit.json` is read once, as your config, when the project reaches it through
a link or, on Windows, when the folder and the project spell it in another case or one of them by its 8.3 short name
(such as `REPOSI~1`). Before, it loaded a second time as project config. A global config folder that a project uses as
its `.agents` folder, spelled in another case or by its short name on Windows, is no longer listed as the project's
`.agents` folder too.

**Affects:** people whose global config folder is inside a project they open.

**What to do:** Nothing.

### A config file named by a network or device path is not read

A config file given by `ORBIT_CONFIG` or `--settings` is no longer read from a network or device path: a path that
starts with two slashes or backslashes (`\\server\share\team.json`, `//server/share/team.json`, `\\?\C:\team.json` or
`\\.\C:\team.json`), or with the NT prefix `\??\`, is not opened. Nor is a relative name given in a working folder
on a share, or a Windows path with a link on the way that leads to a share: the links are read, never
followed. A file on a mapped network drive, whose real path is the share, is not read either. From `ORBIT_CONFIG` each
is skipped with one warning, `explicit config file not read`, and the rest of the config loads without it.
`--settings` stops with one error line, `is a network or device path; copy the file to a local drive`, before any
server starts, as it does for a file it cannot read. Such a spelling can name a project's own `orbit.json`, which then
loaded as your config, outside the folder's trust. An inline `--settings '{...}'` is unaffected.

**Affects:** people who keep a shared config file on a network share or a mapped network drive and point `ORBIT_CONFIG`
or `--settings` at it.

**What to do:** Copy the file to a local drive and name that copy.

### Working directories outside the project (`additional_directories`)

A new key, `additional_directories`, lists folders outside the project that the file tools and the shell may work in
without asking about the folder. Before, every place outside the session folder and the project asked an
`external_directory` question. An entry is an absolute path, a path starting with `~`, or a path relative to the
session folder; the lists of every config level are combined, and another product's settings file adds the
`additionalDirectories` of its permissions block. Your own deny and ask rules for a place inside one still decide, and
a link inside one that leads elsewhere, including one that leads nowhere, is asked about where it leads. A network
share or device path, a name with `*` or `?` (outside Windows also `\`), as written, as it resolves or where its links
lead, a folder that is not there and a file are left out, each with one log line. Outside Windows a folder beside a
working directory whose name is the working directory's followed by `\` (such as `wd\x` beside `wd`) is asked about,
and so is one beside the scratchpad, the saved tool results, the memory folder, Orbit's temporary, config or
shell-output folder, or the Plan agent's plan folder (where an edit is then refused, as outside the plan folder), which
before were reached as if inside them; the folder question now names such a place with its `\` instead of a `/`. A project's `orbit.json`, `orbit.local.json` or `.orbit/orbit.json` sets it only once the folder is trusted.

**Affects:** people who approve the same outside folder in every session, and code built on `@orbit/core` that counts
the rules of an agent: each agent now has one more `external_directory` allow of Orbit's own, which decides nothing
until a working directory is configured. `Agent.narrowedFolders` and `Agent.memoryFolders` are replaced by
`Agent.heldFolders`, which gives the folders of every allow Orbit writes for a folder, and `Agent.isMemoryAllow`.

**What to do:** Nothing. To stop the folder question for a folder you work in, add it to `additional_directories` in
your own config.

### A linked worktree reads `.git/orbit` by its main checkout's trust, and a folder's sessions follow its repository to each new project ID

Three changes to the project ID of a folder and the sessions that follow it:

- `.git/orbit` sits in the git directory that a main checkout shares with its linked worktrees. It used to be read only
  when the linked worktree's own folder was trusted, which a grant never is (a grant covers the main checkout), so a
  linked worktree of a trusted repository ignored the file and got another project ID than its main checkout. Both now
  read it once the main checkout is trusted, and get the same ID (`project-git-trust.test.ts`, "a linked worktree reads
  .git/orbit by its main checkout's trust").
- Sessions belong to the repository they were made in: its main checkout and its linked worktrees, which share one git
  directory, decided by real path. Whenever Orbit opens a folder and names it by another project than before, the
  sessions of that repository now move to the new project, and no other session does. The sessions looked at are those
  under the names the folder had before, under any project that Orbit recorded a folder of for a working tree of the
  repository (the project of its first commit, of an old remote, of its path), and under no project. Orbit finds those
  recorded folders by the path it recorded, with its drive taken as the folder that drive really is (a `subst` drive),
  case ignored and an 8.3 short name taken for any name. Of the folders of other repositories it asks the disk only for
  the real path of the root of each drive they are on, once, and never reads a share ("a resolve asks the disk nothing
  about the rows of other repositories"). A recorded folder that leads into the repository only through a link made
  after it was recorded is not found. That covers the first grant, trust taken back and given again, a remote added,
  removed, added back or replaced, and another repository cloned at the same path, whether the folder is trusted or not,
  and every later time the same change comes round again. Sessions used to stay under the earlier project in most of
  these cases, among them a trusted folder whose remote was added, added back after a removal or replaced, which used to
  keep its sessions under the project of its first commit or of the old remote (`project-trust-previous.test.ts`:
  "sessions under a reused stored row follow the grant", "sessions under every earlier row follow the grant" and
  "sessions follow a folder from its earlier names on every resolve"). A session under a project that Orbit recorded no
  folder of in this repository, such as one imported from another machine's database under that machine's project, stays
  (register FU-M6-011). The sessions of the
  repository's other working trees move too: a linked worktree beside the main checkout or inside it follows when only
  the main checkout is opened, and one removed before Orbit opens the repository again is no longer one of its working
  trees and keeps its sessions ("a session follows the working tree that resolve names its folder by"). Another
  repository keeps its sessions: another clone of the same remote beside the folder or inside it, a repository inside a
  Mercurial folder, and a subfolder whose `.git` git does not pass over. Which repository a session belongs to is
  decided from the real path of the folder it was opened in, so a session whose folder is spelled with another case, a
  lower-case drive, an 8.3 short name or a trailing separator, or was opened through a link from outside the repository,
  moves with it. A folder that is gone, one reached through a link that now leads nowhere, and one whose name the disk
  refuses (logged once) are placed by the deepest part of them that is there. A session whose folder is on a share stays
  where it is, and the share is never read ("a folder recorded under another spelling, and one on a share").
- Memory notes now follow the folder from the name it had before, whatever it was: its path, its first commit, an old
  remote or a project trust made, as long as no other repository still uses that name. Notes saved under a first commit
  follow a folder that gets a remote or gets it back, notes saved under a remote follow a folder whose remote is removed
  or replaced, and notes saved under the first commit of a repository that another one replaced at the same path follow
  the new one. Another clone that still uses the name keeps the notes: a clone of the same remote, a clone still on the
  first commit, or another clone of the same remote as written when git rewrites it (`memory-instructions.test.ts`,
  "memory notes follow a folder's own earlier name, through a real Location" and "a clone that loses the remote it shares
  with another leaves that clone's notes"; `project-trust-previous.test.ts`, "a remote that git rewrites, with another
  clone of it"). Notes used to stay under the project of a first commit, a remote or a project trust made, and the
  folder's new project started its memory folder anew. A repository that git cannot name once trusted (no remote and
  no commit yet) keeps the project it had while untrusted ("a row from before trust is there: a folder git cannot name
  keeps the row trust made across the grant"). A `worktree.resolved` event now names the sessions it moves, each with
  its folder relative to the working tree, in a new optional `sessions` field, and the server and clients move exactly
  those; an event written before keeps the old rule.

**Affects:** people who keep a hand-written `.git/orbit` and work in linked worktrees of that repository, whose linked
worktrees now show under the main checkout's project; people who add, remove or replace a repository's remote, or clone
another repository into its folder, and keep working there; people who take trust back from a folder and give it again;
people who open a repository through a link or another spelling of its path; people who keep memory notes in such a
repository; people whose sessions imported from the old database sit in a folder Orbit had already named.

**What to do:** Nothing.

### Orbit's temporary folder is named for your user on Linux and macOS

On Linux and macOS, Orbit's temporary folder, which holds the sessions' scratchpads, is now `orbit-<uid>` under the
system's temporary folder, where `<uid>` is your user ID, and Orbit creates it readable by you only. When a folder of
yours is already there and other users may list or enter it, Orbit closes it to them when it starts and logs one warning
that names it. Before, it was `orbit`, which every user of the machine shared. Only the system's temporary folder is
resolved through links, so the path Orbit reports is the per-user name. When something other than your own folder
stands at that name, such as a file, a link or another user's folder, or when the folder cannot be made, Orbit still
starts and logs one warning that names the folder. Before, a file or a link that leads nowhere there stopped every
`orb` command, the server and the terminal UI at startup. Orbit then keeps no scratchpad there: a session's scratchpad
is made only when the temporary folder and its `sessions` folder are real folders, not links, and on Linux and macOS
yours; otherwise the server logs one warning that names the folder, and the model is told of no scratchpad. When Orbit
starts with such a temporary folder or `sessions` folder, its agents get no allow for the temporary folder or for the
scratchpads, so a file there is asked about like any other place outside your project. A session's scratchpad is
removed with the session only when the temporary folder, its `sessions` folder and the scratchpad itself are real
folders, not links, and on Linux and macOS the first two are yours; otherwise the scratchpad stays and the server logs
one warning that names the folder. The idle-session cleanup checks the temporary folder and its `sessions` folder the
same way before it removes any scratchpad. Windows keeps `orbit` under your own temporary folder.

Orbit's own allows for that folder, which let an agent reach it and edit in a session's scratchpad without a question,
are written for the folder as it is named and no longer for wherever a link at that name leads, and a rule you write for
the folder no longer reaches where such a link leads either. A file a client stages there with `fs.write` needs no grant
only while the folder is a real folder and, on Linux and macOS, yours; otherwise the write is decided by the folder it
lands in, as any other write is.

**Affects:** Linux and macOS users, and scripts that look for scratchpads under `<tmp>/orbit`.

**What to do:** Nothing. An old `<tmp>/orbit` folder is no longer used; delete it once no older Orbit runs.

### Orbit reads where a folder's `.git` leads before it starts git

In a trusted folder whose `.git` leads into a folder nobody trusted (a `.git` file whose `gitdir:` names another
repository, by an absolute or a relative path, a `.git` that is a link or a junction, or a `.git` directory whose
`commondir` names another repository), Orbit used to start git to ask which repository it would use. Git read that
repository's config, and every file the config includes, before Orbit refused it. Orbit now reads the pointer from the
files first and starts no git at all in such a folder: not for the project, the Git provider (`GET /api/vcs`, its status
and diff), the worktree list, the git snapshot of a prompt, the undo snapshot or the ignore check of language server
results. A pointer that names a network share (`\\host\share`, `//host/share`), a device path (`\\?\`, `\\.\`) or a
place that does not exist is refused without being opened, and so is a `commondir` file that is itself a link to a
network share, and an `objects` or `refs` in the git directory that is a link to a share or to nowhere.

Orbit reads the path in a `gitdir:` line, a `commondir` file or a worktree entry's `gitdir` file only when it has one
of the shapes git writes, and starts no git in the folder otherwise:

- On Windows, a drive letter, a colon and a separator, then the path (`C:\x\.git`, `C:/x/.git`). On Linux and macOS,
  a path that starts with `/`.
- A relative path (`inner/.git`, `../.git/modules/sub`, `../..`). It may start with `..` parts, and it is read against
  the real path of the folder that holds the file, as git reads it, also when the folder was opened through a link or
  a junction.

Each part of the path must be a name the system allows. On Linux and macOS that is any name but `.` and `..` without a
line break, so a folder whose path holds `:`, `*`, `?`, `"`, `<`, `>`, `|`, `\`, or a name that starts or ends with a
space or ends with a dot, is read as git writes it, and a trusted linked worktree, a repository made with
`git init --separate-git-dir` or a `.git` link there uses git as before (rows N1 to N3, and the `named` table of
`packages/flow/test/fixture/git-pointers.ts`). Git still starts in no folder below one whose path holds a `:` outside
Windows, because git's list of ceiling folders cannot name it (`packages/core/test/git-passed-over.test.ts`); a colon in
the trusted folder's own name is fine (row N1 to N3's folder `w:1`). On
Windows a part has none of `:`, `*`, `?`, `"`, `<`, `>`, `|` or a control character and does not end with a space or a
dot, which Windows drops from a name; it may start with a space. `orb flow run` follows a `.git` link to its real path,
as the server does, whatever the names in the folder's path (row N3, and the `named` link row whose folder name holds a
line break).

Every other spelling is refused, even when it names a folder that is trusted. That covers, everywhere, empty text, a
`.` or an empty part, a `..` after a name (`x/../inner`, which follows a link before it climbs), a share written with
slashes (`//host/share`) and a line break inside the path; and on Windows a path with no drive letter (`\x\.git`,
`/x/.git`), a Git Bash, WSL or Cygwin path (`/c/x`, `/mnt/c/x`, `/cygdrive/c/x`, `/c:/x`), a drive with no separator
after it (`C:x`, `C:..\x`, which git reads against its own working folder), a network share or a device path, white
space only, and a part that ends with a space or a dot. On Linux and macOS a backslash is part of a name, so
`\\host\share` names a folder of that name, not a share. Before, a path with no drive letter
was read on the drive of the folder's real path, and a `.`, `..` or empty part was taken as written. A relative path
is also refused when the folder was opened on another drive than its real path (a `subst` drive, or a junction to
another drive), and so a linked worktree or a submodule opened that way starts no git; open it by its real path to use
git. That includes the relative `commondir` of a `.git` directory below the project's folder on such a drive, which is
refused rather than passed over for the project's repository (row X4). `orb flow run` uses no git there and says so, and `orb flow clean` stops, both before git starts. A trusted folder
with no `.git` up to its project's folder, such as one whose `.git` was removed after it was opened, starts no git
either. These spellings are rows G0a to G18, J1, N1 to N3, X1 to X4, D1 to D14 and Q1 to Q3 of
`packages/flow/test/fixture/git-pointers.ts`, which the route and command tests below drive, each part's rule is a row
of `packages/util/src/git-pointer.test.ts` on Windows and elsewhere, and each surface that
holds such a path is a row of "every surface reads its pointer with GitPointer.place" in
`packages/core/test/git-layout.test.ts`.

The same holds for a folder below its project, such as `src` in a trusted repository: Orbit looks for the folder's own
`.git` as git looks for it, and judges the first one git may use, never the project's `.git` above it. That includes a
`.git` file or `commondir` whose path ends in more than one line break, a `.git` directory whose `HEAD` is past 4 KiB or
a link, a `.git` link that leads nowhere or to a network share, and a folder that is itself a git directory (a bare
repository) whose `commondir` names another repository. `orb flow run` and `orb flow clean` used to pass over some of
these and start git in the folder. Where Orbit cannot read such a `.git` as git does, it starts no git in the folder
rather than guess, so a `.git` directory that git itself passes over, such as one whose `objects` is a link that leads
nowhere, now gives the folder no git either.

The log line `git not used for this folder` gives the new reason, and names the folder to trust when one would do
(`packages/server/test/git-pointer-precheck.test.ts`, `packages/core/test/git-pointer-doors.test.ts`,
`packages/core/test/git-layout-walk.test.ts`, `packages/core/test/git-layout.test.ts`,
`packages/flow/test/git-pointer.test.ts`, `packages/flow/test/git-walk.test.ts`, `packages/util/src/git-pointer.test.ts`).

**Affects:** people who open a submodule, a linked worktree, or another folder whose `.git` leads into a repository
they have not trusted, and people who open a linked worktree or a submodule through a `subst` drive, or whose `.git`
pointer was edited by hand into a spelling git does not write.

**What to do:** Nothing. To use git there, trust the folder the `.git` leads to as well, open the folder by its real
path, or write the pointer as git does (`git worktree repair` rewrites a worktree's pointers).

### A git that could not be started is started again at the next use

When git could not be started in a trusted folder (the system refused to start the process, or git was not on `PATH`),
Orbit took that for "no repository here" and kept the answer until trust changed or the server restarted, so the
folder had no branch, changes, diff or git snapshot until then. Now a failed start is not kept: the requests waiting
on it get no answer from git, the log line `git not used for this folder` says `git could not be started` once, and the
next request starts git again. An answer git gave, a repository or none, is still kept until trust changes. A folder
with no `.git` up to its project's folder never asks git, so nothing is kept for it: once it becomes a repository, the
next request uses it (`packages/server/test/git-trust-change.test.ts`, `packages/core/test/git-trust-change.test.ts`).

**Affects:** people on a loaded system or a fresh install where the first git start failed.

**What to do:** Nothing.

### Config updates, skill downloads and memory index upgrades write whole files

Settings changes and `orb mcp add` leave the old config visible until the new file is ready. If a write or
rename fails, Orbit tries to remove the temporary file. On POSIX, replacing an existing config or upgrading
`MEMORY.md` keeps its permission bits. New global config files and new memory indexes in Orbit's data folder
use mode `0600`. A new project `orbit.json` uses the system default permissions.

Hard links to a config file or to `MEMORY.md` keep the old contents. A config symlink to an existing file
keeps working. When the selected config is a dangling symlink, Orbit replaces the link with a regular file
and leaves its missing target alone. The memory header upgrade follows symlinks within the memory folder.

Ctrl-C stops `orb mcp add` while it reads the config. A pending read that finishes later leaves the
config unchanged. Once the write starts, the command waits for the write or cleanup to finish before exiting.
At project scope, `orb mcp add` refuses a config that leads to an existing file outside the working folder,
including through a linked `.orbit` directory. On Windows it also refuses shares and devices. With `--global`,
it still follows links to existing files outside the config folder. The command prints the actual file it updated.

If you interrupt a settings update, skill download or memory index upgrade while Orbit writes the temporary file,
Orbit finishes replacing the file or cleaning up before it stops. The next skill pull fetches any missing file again.

**Affects:** people who share config, downloaded skills or project memory across running sessions.

**What to do:** Keep a shared project config inside the project folder and use a symlink if another path needs to see updates.

## Clients

Changes to the terminal UI, the `orb` command line, the client libraries and SDK, and the VS Code extension.

### Shift+Tab cycles the session’s permission mode

In the terminal UI and Mini, Shift+Tab steps from `default` to `accept-edits`, then `plan`, then `bypass` and
`auto` when the server lists them as available, and back to `default`. From `dont-ask` it returns to `default`.
Cycling never enables bypass. While a permission question is open, Shift+Tab leaves the mode alone.

The terminal UI shows the confirmed mode beside the prompt unless it is `default` or unknown. On a narrow screen
the shortcut hint disappears first, then the label shortens. Mini keeps the full label in its status line. When
a request names a non-default mode, the approval shows which mode it was asked in.

With interactive `orb`, `--permission-mode` requests a starting mode for the first session.
`--allow-dangerously-skip-permissions` makes bypass available to it. The allow flag alone keeps an existing session’s
mode. `--auto`, `--yolo` and `--dangerously-skip-permissions` now ask the server to put that first session in bypass.
The terminal UI no longer approves requests automatically. If policy blocks bypass, Orbit shows a notice and tries
the next requested mode. With no other mode requested, a new session uses the server’s default and an open session
keeps its current mode. Other refusals leave your startup prompt in the input and show the reason.

Shift+Tab works on the home screen before you start a session. The ring starts at the first usable mode the launch
requests, otherwise at the `permission_mode` in the effective settings the server reports for the start folder.
It never offers `auto`. It offers `bypass` when the server allows it and a launch flag makes it available.
If the ring cannot offer a configured `bypass` or `auto`,
it starts at `default` (`packages/tui/test/context/permission-mode.test.tsx`, "the indicator before the session follows
the launch", "the indicator before the session follows the configured mode", "home reads the permission settings of
the folder it runs in", "home skips an auto launch candidate and shows the configured mode", the rows for
"an unavailable mode is not offered at home" and "home starts the ring at default for a configured … it cannot
offer", and "home refreshes on reconnect and when returning from a session").

At home, the indicator shows your choice. A press sends nothing to the server. The first prompt sends your choice as
`permission_mode` when it creates the session, with `allow_bypass` only if a launch flag made bypass available.
If you start another session in the same run without choosing again, the UI sends neither setting. If you open an
existing session first, the launch request still applies and your presses at home have no effect
(`packages/tui/test/context/permission-mode.test.tsx`, "Shift+Tab at home, then the first prompt, creates the session
in that mode", "the ring follows availability: a launch with the allow flag sends it once, on the first create",
"a press at home leaves an existing session opened next unchanged" and "home skips a blocked launch candidate and
applies the launch when opening an existing session").

While the terminal UI reads the settings, the indicator stays neutral. The UI saves your presses and applies them
when the answer arrives. If the read fails or the server gives no usable permission settings, the UI drops those
presses. With no mode requested at launch, the first prompt then creates the session without naming a mode, so the
configured mode applies (`packages/tui/test/context/permission-mode.test.tsx`, the "a neutral state while the read
is pending at home" and "home drops presses when permissions are …" rows, and "a press held for a read that ends
without an answer creates the session in the configured mode").

If you press Shift+Tab while that read is open and then send your first prompt, the UI creates the session once the
read answers. Your presses count from the mode the launch requested, as if the read had answered first. If that read
is the first to refuse a requested bypass, its notice appears once, at that moment. If you send the first prompt
without pressing, or open an existing session, while the read is open, that create or open applies the launch
request itself. The read's later answer then adds no notice of its own (`packages/tui/test/context/permission-mode.test.tsx`,
the "a home read held across a create or an open decides from the launch the home opened with" rows).

If policy forbids the mode you chose at home (403) or the mode is unavailable (400), the terminal UI shows the
server’s reason once, with control characters written out. It creates the session in `default` and sends your prompt
to it. If creation fails for another reason, the UI shows the failure and neither retries nor sends the prompt
(`packages/tui/test/context/permission-mode.test.tsx`, the "a refused create starts the session in default" and
"a create that fails for another reason is not retried in default" rows).

A newer server might send a refusal whose message is not text. The terminal UI then shows "The server refused this
permission mode." for a mode you chose at home, a Shift+Tab selection in a session and a launch request applied when
a session opens. Mini shows the same line for a Shift+Tab selection. A failed create whose message is not text names
the error instead.
A home notice whose bypass reason is not text gives no reason, and the ring still works
(`packages/tui/test/context/permission-mode.test.tsx`, the rows of "a refused create starts the session in default",
"two fast presses end two slots on, and a refusal is shown", "a managed refusal of the launch's bypass on open sends
the next candidate", "a create that fails for another reason is not retried in default" and "a bypass launch refused
without a readable reason names none at home"; `packages/tui/test/mini/runtime.test.ts`, the rows of "shows a refused
selection as one status line").

If the server runs as root outside a sandbox, interactive `orb` stops before the interface opens whenever a flag makes
bypass available. This includes `--allow-dangerously-skip-permissions`, `--auto`, `--yolo`,
`--dangerously-skip-permissions` and `--permission-mode bypass`. Orbit creates no session, prints one line naming
`ORBIT_SANDBOXED=1` and exits with status 1. The interface opens with `ORBIT_SANDBOXED=1` on the sandboxed server
or with a request that leaves bypass off, such as `--permission-mode plan`
(`packages/cli/test/permission-mode-in-process.test.ts`, the "orb … stops before opening the interface as root
outside a sandbox" and "orb … opens the interface as root with a permitted request" rows).

If `orb` cannot read the effective settings to check bypass, it exits with status 1 before the interface opens.
It prints the server’s message on one line with control characters written out, or names the error when that
message is not text. If an older server returns settings without permissions, `orb` leaves the decision to the
interface. When managed policy blocks bypass, the terminal UI now shows the notice that `orb` used to print at launch
(`packages/cli/test/permission-mode-in-process.test.ts`, the "orb stops before opening the interface when the bypass
check fails" rows, "orb leaves the bypass decision to an older server without permission settings" and "orb hands the
interface its request and leaves the managed bypass notice to it").

Remove `session.permissions` from `cli.json`. Orbit ignores it and warns once at startup.
`autoaccept` does not carry over to bypass. To set your global `permission_mode`, open `/config` and choose
**Default permission mode**. The choices are `default`, `plan`, `accept-edits` and `dont-ask`.
To keep a shortcut for changing agents, bind `agent.cycle`, which now has no default key. The mode shortcut is
`permission.mode.cycle`.

### `orb doctor` prints a `sandbox` line, and the TUI says a stalled command waits for input

`orb doctor` now has a `sandbox` line. It asks the same code the shell runner uses, so it names the program a sandboxed
command would run through (`bwrap` on Linux and WSL2, `sandbox-exec` on macOS) and says when it is missing, when WSL1
cannot sandbox (convert the distribution to WSL2), or when the platform (Windows and others) has no OS sandbox. The line
turns red, with exit code 1, only when managed settings turn the sandbox on and it cannot work. The offline doctor reads
managed settings only, so with no managed `sandbox` setting the line is informational and says what would happen if the
sandbox were turned on. Every label and detail it prints is now written out through the same escaping as other untrusted
text, so a `PATH` folder, a model ID or a provider error cannot send control characters to the terminal.

In the TUI, the row for a background command that stopped at a prompt now reads `! Shell waiting for input · <command>`
in the informational colour, never as finished or failed. It still shows only the command, not the end of its output.

**Affects:** anyone who parses `orb doctor` output, and the TUI session view.

**What to do:** Nothing; a blank `sandbox` line is informational, and a new `!!` line appears only where managed settings enable the sandbox.

### The TUI no longer finds another product's IDE extension, and reads Zed only with compatibility on

The TUI used to look for the lock files that another agent product's IDE extension writes under the home directory, and
to read the port of that product's editor server from that product's environment variable. It connected to the editor
it found and showed the editor's selection and `@` mentions in the prompt. Orbit no longer reads those lock files or
that variable, and no longer sends that extension's authorization header. Until Orbit has an IDE bridge of its own, the
only way to connect the TUI to an editor's local WebSocket server is `ORBIT_EDITOR_SSE_PORT`.

Inside a Zed terminal the TUI still reads the selection of Zed's focused editor from Zed's own database, which
`ORBIT_ZED_DB` can point at, but now only while compatibility is enabled (see "One switch for reading other agent
products' files" above). With `compatibility.enabled` set to `false`, or `ORBIT_DISABLE_COMPAT` set in the TUI's or the
server's environment, Zed's database is not opened. The TUI asks the server whether compatibility is on, when it starts,
after it reconnects and whenever the configuration changes, through the new `GET /api/config/effective`
(`client.config.effective()`), which returns `{ compatibility: boolean }`. Until the server answers, or when it cannot,
as an older server cannot, Zed is not read.

**Affects:** TUI users who relied on an IDE extension of another agent product for selection context and `@` mentions,
who lose them until Orbit's IDE bridge ships, and people who turn compatibility off and use Zed.

**What to do:** set `ORBIT_EDITOR_SSE_PORT` to the editor's port if you still want that connection, or nothing if you do
not. Leave compatibility on if you want Zed's selection in the TUI.

### The TUI finds VS Code through Orbit's own bridge

The Orbit extension for VS Code now starts a bridge when the window opens (it needs a trusted workspace). The bridge
listens on `127.0.0.1` on a random port, writes a lock file with that port and a token into the `ide` folder of Orbit's
state folder (`~/.local/state/orbit/ide`, or under `XDG_STATE_HOME`), and sets `ORBIT_EDITOR_SSE_PORT` in the
terminals of the window. The terminal UI reads the lock, connects with the token in an `x-orbit-ide-token` header and shows
the file and selection you are working in. The new command **Orbit: Mention Selection in Terminal** puts an `@` reference
to the file, with the selected lines, into the prompt of a connected terminal UI. The setting `orbit.ideBridge.enabled`
(on by default, user settings only) turns the bridge off.

Two things stop working. `ORBIT_EDITOR_SSE_PORT` alone no longer connects the TUI to a WebSocket server: there must be a
lock under `ide` that names that port and holds a token, and the messages are Orbit's own (`hello`, `selection` and
`mention`), so a custom editor server that spoke the old JSON-RPC message names is not understood. Outside the terminal of
VS Code (no `ORBIT_EDITOR_SSE_PORT`, and `TERM_PROGRAM` not `vscode`) the TUI no longer looks for an editor on its own.
`Env.session()` also withholds every `ORBIT_EDITOR_*` variable from the managed server and from session shells.

**Affects:** TUI users who point `ORBIT_EDITOR_SSE_PORT` at their own editor server, and VS Code users, who get the
connection without setting anything.

**What to do:** use the Orbit extension for VS Code; set `orbit.ideBridge.enabled` to `false` if you do not want the
listener. An editor plugin of your own writes a version 1 lock to `ide/<port>.lock` and speaks the message set.

### The prompt editor is started without a shell

`$VISUAL` and `$EDITOR` for the prompt editor (the editor command of the prompt and Mini) are now found on `PATH` and started by the path
that was found, with no shell, as `/keybindings` already did. On Windows a program of the same name in the folder you work
in (`code.cmd`, `vim.bat`, `code.exe`) is no longer run in place of your editor. An editor value that relied on `cmd.exe`
no longer starts: a builtin such as `start /wait notepad`, `%VAR%` expansion, or a program found only in the current
folder. A value of exactly `code` or `subl` now gets `--wait`, so the prompt waits until the file is closed. A missing
editor is reported as "Cannot find the editor ... on PATH".

**Affects:** Windows users whose `VISUAL` or `EDITOR` is a shell builtin, uses `%VAR%`, or names a program that is not on
`PATH`.

**What to do:** give the full path of the editor, quoted if it has spaces, or put it on `PATH`.

### `orb -p` sends a message and prints the answer

`orb -p <message>` (or `--print`) runs one message the way `orb run` does and exits. The words after the flags are the
message, so `orb -p run the tests` sends "run the tests" and never starts `orb run`; the flag may come anywhere before
a literal `--`, except that when the first word is a subcommand `-p` must come before it: `orb debug this -p` goes to
the `debug` subcommand and `orb run -p` is still a `run` command line (a usage error). A word right after a flag that takes a value is that
flag's value, as in `orb -p --agent plan fix it`. Boolean flags never take the next word into the message, so `orb -p yes do it` sends
"yes do it" and `orb -p --thinking false positives` sends "false positives" with thinking on; write `--no-thinking` or
`--thinking=false` to turn a flag off. The flags that grant trust or approve every ask (`--trust`, `--auto`, `--yolo`,
`--dangerously-skip-permissions`) are stricter: a yes/no/true/false word right after one of them on a print line is a usage error
(exit 1, nothing starts), because `orb -p --trust false fix it` would otherwise send "false fix it" with the folder trusted
where `orb run --trust false` refuses it; write `--trust=false` or `--no-trust`. Only to find the subcommand does `orb` treat a yes/no/true/false word after a
boolean flag as its value, so `orb --standalone yes serve -p` is still a `serve` command line. `--output-format text` (the default) prints the answer, and `--output-format json` prints one JSON result
object. `--bare`, `--json-schema`, `--file`, `--title` and `--thinking` work as they do for `orb run`, and `orb run` now
takes the same flags from one shared definition. The flags that `orb` takes only with `-p` (`--output-format`,
`--bare`, `--json-schema`, `--file`, `--title`, `--thinking`) are an error on `orb` without `-p` (`--model` and `--agent` are not: see "Session flags on `orb`" below);
`orb run` takes the others too, and keeps its own `--format` in place of `--output-format`. `orb -p --help` lists every flag a printed run accepts,
including `--trust` and `--fork`.

Unlike `orb run`, `orb -p` stops in any untrusted folder, before anything is sent, also one whose project config holds
nothing back (a fresh clone with only an `AGENTS.md`), because the folder's instructions steer the model and the default
rules let its tool calls run without asking. It reports the refusal as a JSON result object under `--output-format json`
and exits 1, `--bare` included; `--trust` runs it once, and `orb trust` trusts the folder for good. Against a server
older than workspace trust, which cannot say whether the folder is trusted, it stops as well. `orb run` and `orb loop`
still go ahead in a folder that holds nothing back.

`orb run a -- b` used to send the operands after `--` twice ("a b b"). It now sends them once.

**Affects:** scripts that passed operands after `--` to `orb run` and relied on the repeat.

**What to do:** nothing for `-p`; to send a message that starts with a dash, put it after `--`.

### `orb -p` prints an init line, an enriched result and, on request, streamed fragments

`orb -p --output-format stream-json` prints one JSON line per event, beginning with an init line
`{"type":"init","protocol":1,"sessionID","cwd","agent","model","version"}` that is written before the message is sent
(`agent` is `null` until the session has chosen one), and ending with exactly one result line. A run that fails
before its prompt is sent (the trust refusal, a `--resume` that names no session, no message, a variant that does not exist, a title that cannot be set) prints only the
result line, with an empty `sessionID`. `--output-format json` prints only that result object. It also carries `subtype`
(`success`, `error`, `interrupted`, or `error_max_steps`, `error_max_tokens` or `error_max_cost` when a limit ended the
run) and `truncated`. Besides `sessionID`, `is_error`, `result`, `structured_output` and `error`, it now has
`outcome` (`succeeded`, `failed` or `interrupted`), `reason` when the run did not succeed (`error`, `invalid_output`,
`form_cancelled` (a form such as an MCP elicitation was cancelled), `incomplete`, `interrupted` for Ctrl-C, or the reason the runner stopped it,
such as `shutdown`, which is an `interrupted` outcome), `steps`, `duration_ms`,
`cost`, `tokens` and `rejected` (the requests that were rejected because nobody could approve them). The steps, cost and
tokens include failed steps and the steps of subagents the run started (no longer: see "Run results report what the
turn's limits counted"). `--include-partial-messages` (stream-json only)
adds `text_delta`, `reasoning_delta` (with `--thinking`) and `tool_input_delta` lines. `--verbose` (text format only; a usage error otherwise) implies `--thinking`,
prints what the tools returned and writes one usage line per step to stderr. With the text format, a run that
auto-rejected requests ends with one summary line on stderr; its exit code does not change.

`orb -p --json-schema` with the text format now prints only the parsed JSON answer (it used to print the result object,
which `--output-format json` still does); an answer that is not JSON is an error on stderr and exits 1. `orb run
--format` is hidden from `--help` and prints what it printed before, without the new fields or lines. The one visible
change is that its text output now writes out control characters in tool titles, descriptions, block bodies and the
failed line, so a line break in a title or description shows as `\n` and an escape as `\x1b`, while a block body keeps
its line breaks and tabs.

**Affects:** scripts that read the output of `orb -p --json-schema` as a result object.

**What to do:** add `--output-format json` to keep reading the result object; ignore the new fields otherwise.

### The sidebar's getting-started text no longer lists model families

The getting-started panel in the TUI sidebar used to end its second line with a list of three model families. It now says
only that you can connect from 75+ providers to use other models. When the panel shows and what it does are unchanged.

**Affects:** people who see the panel, which shows until a provider is connected or the panel is dismissed.

**What to do:** Nothing.

### The headless commands stop in an untrusted folder, and `orb trust` trusts one

`orb run`, `orb loop`, `orb flow run`, `orb flow resume` and `orb eval` now ask the server, before they do any work,
whether the folder they run in is trusted (see "A project's config waits for its folder to be trusted" above). That is
the folder they start in, or, for `orb run` and `orb loop` with `--session` naming a session that exists, the folder of
that session. When it is not trusted, and its project config holds something back, they print what is held back and how
to trust the folder, and exit with status 1. `orb run --format json`, `stream-json` or `result` reports it as the JSON
error that any failure before a session exists produces, instead of text, and does the same when the request itself
fails. They used to carry on without those settings, which for a script meant a run without the repository's hooks and
plugins and nothing to say so. A folder that holds nothing back runs as before, trusted or not, and so does one on a
server that trusts it without a grant (`--standalone` with `ORBIT_TRUST_PROJECT=1`), except that a workflow or suite
that is a TypeScript or JavaScript module, that defines shell commands, that names an agent, or, for a workflow, that
sets `permissions: auto`, needs a trusted folder either way (see "`orb flow` and `orb eval` need a trusted folder to run
a workflow or suite's code, commands, approvals or agents" under Clients), and so do `orb flow resume`,
`orb eval --resume` and `orb flow replay` (see "`orb flow resume`, `orb eval --resume` and `orb flow replay` need a
trusted folder" under Clients).
`orb flow` and `orb eval` import a workflow or suite module only after the check, because importing it runs its code.
`orb acp` cannot stop, because the editor chooses the folders, so it writes a warning to stderr about the folder it
started in.

Config in a folder above the project, such as an `orbit.json` in a folder that holds several repositories, follows the
decision for the folder that holds it, so trusting a repository does not apply it. The refusal lists those files apart
from the project's own and gives the command for their folder, `orb trust <folder>`, and `orb trust` says which files
it applied and which are still held back, with the folder to trust for each. Only a project that is not trusted is
refused, so a command that goes ahead in a trusted project whose config above it is still held back says so on stderr
(a line that starts with `Warning:`, which a script that reads JSON from stdout does not see) and runs without those
files.

- **`orb trust [folder]`** trusts the folder, or the current one, for good: the grant is stored, so it outlasts the
  server and is seen by every client of it. `--revoke` takes it back, and `--list` shows the folders that are trusted
  for good. Trust belongs to the project's root folder, so a subfolder, and the linked worktrees of a repository, share
  it. A home directory or a filesystem root is refused, because a grant for it would trust every folder below it; use
  the next flag, or the terminal UI, which offers to trust it until Orbit restarts. The server finds a grant through the
  project of its folder, so `--revoke` for a folder that has been deleted says so: create the folder again, revoke, and
  remove it.
- **`--trust`** on those five commands, and on `orb flow replay`, trusts the folder for that run alone. It starts a
  private server for the run, as `--standalone` does, and the grant lives only in that server, so it ends with the run
  and never reaches the background service. Because it is explicit it also works in a home directory. It cannot be
  combined with `--server`, because the grant would stay with a server that other runs share; use
  `orb trust --server <url>` there.

The grants are made through new routes: `GET /api/location/trust` (`client.location.trust.get`) reports whether a
location's project is trusted and what it holds back, `POST /api/location/trust` (`client.location.trust.update`) with
`{ trust, persist? }` trusts it or, with `trust: false`, ends every grant for it, and `GET /api/trust`
(`client.location.trust.list`) lists the grants that are stored. A grant is stored unless `persist` is false.

**Affects:** scripts and CI that call these commands in a clone whose `orbit.json`, `.mcp.json` or `.orbit` directory
holds something back (hooks, MCP servers, plugins, providers and the other kinds listed above), through the background
service, which is the default: they now exit with status 1. Commands run with `--standalone` or `--server` against a
server that trusts the folder are not affected. A background service that was not restarted after the upgrade does not
have the new routes: `orb trust` fails against it until it is restarted, while `orb run` and `orb loop` carry on without
the check and say so on stderr. So do `orb flow` and `orb eval`, unless they would import a module, run shell commands,
approve actions or run a node as an agent that a file names: they stop then, because that server cannot say whether the
folder is trusted (see "`orb flow` and `orb eval` need a trusted folder to run a workflow or suite's code, commands,
approvals or agents" under Clients). Code that implements the server API gains three routes.

**What to do:** run `orb trust` once in each repository you trust, or pass `--trust` to a single run, or set
`ORBIT_TRUST_PROJECT=1` and `--standalone` in CI. Restart the background service after upgrading (`orb service
restart`), so that it knows the new routes.

### The terminal UI asks whether to trust a folder

The terminal UI could not trust a folder, and it imported the `tui` entrypoint of every plugin in the project's
`.orbit/plugins` whether or not the folder was trusted. It now asks the server about the folder it started in, and
about the folder of the session in view, when it starts, whenever the location, the configuration or a grant changes,
and after it reconnects.

- **The question:** when the folder in view, on Home or in a session, is not trusted, a dialog offers "Trust this
  folder" or "Not now". Enter on its own is "Not now", so a key typed ahead of the dialog never trusts a
  folder, and closing the dialog with Esc counts as "Not now". (Since trust-first the question about the folder the
  terminal UI starts in offers Exit, starts on "Trust this folder", and comes while the prompt takes no keys; see
  "Nothing in a folder loads or runs until you trust it".) Either one keeps it from opening by itself again for that
  folder until the terminal UI restarts. A dialog is about one folder: if another comes into view while it is open,
  such as when a session in another clone opens, it closes without counting as "Not now", and the terminal UI asks
  about the folder now in view once it has the answer for it. A home directory or a filesystem root is offered "Trust
  until Orbit restarts" instead, which on the background service lasts until the service restarts; `orb trust --revoke`
  ends it sooner.
- **Config above the folder:** a file or directory in a folder above the project follows the decision for the folder
  that holds it, so trusting the project does not turn it on. The dialog lists it after the folder's own files, and
  says which folder to trust for it, as the command `orb trust <folder>`. When a grant leaves such config off, the
  confirmation says so and names the same folder.
- **The reminder:** an "Untrusted" indicator in the prompt's footer, and the `/trust` command ("Trust this folder"),
  open the dialog again. Both show while the folder is not trusted, whatever it holds.
- **Plugins:** the plugins in a project's `.orbit/plugins` are imported only while the folder is trusted, and are
  dropped when the trust is taken away. The question for them is about the folder they are found from, which is the one
  the terminal UI was started in, whatever folder the server calls its default. The terminal UI finds its project's
  root without asking the server, so when that is a folder above the server's project, as when git cannot open the
  repository or the terminal UI was started through a link, it can find the plugins of a folder around the project.
  Those follow the decision for the folder that holds them, as the rest of its config does: they stay off while the
  server lists that folder's config as held back, and load once the folder is trusted. The terminal UI imports no
  plugin until the first answer has come, so the start takes one request longer, and waits at most two seconds for it.
  A server that cannot answer in that time, such as one older than workspace trust, counts as not trusting the folder,
  so the project's plugins stay off and the terminal UI starts as usual; the next change, or a reconnect, asks again.
  The plugins in your own config directory, in `.orbit` in your home directory and in the `plugins` of your terminal UI
  settings load either way.
- **`orb mini`:** it refuses to start in a folder that is not trusted, as every headless door does; it no longer prints
  a line and goes on. See "Nothing in a folder loads or runs until you trust it".

**Affects:** people who start the terminal UI in a clone that has plugins in `.orbit/plugins`, which stop loading until
the folder is trusted, and everyone who now sees the dialog. Code that calls `localPluginDirectories` from
`@orbit/tui/plugin/discovery` passes the global config and home directories instead of the config directory, and gets
`{ global, project }` back instead of one list.

**What to do:** choose "Trust this folder" for each repository you trust, or run `orb trust` in it. In a home directory
choose "Trust until Orbit restarts", or pass `--trust` to a headless command. For config in a folder above a repository,
run `orb trust <folder>` for the folder that holds it.

### `orb flow` and `orb eval` need a trusted folder to run a workflow or suite's code, commands, approvals or agents

A workflow or eval suite can act on what the folder brings in four ways. One written in TypeScript or JavaScript is
loaded by importing it, which runs the code at the top of the file. A YAML workflow or a YAML or JSON suite can define
shell commands: a `check` node, a `verify` node's `checks`, and a suite task's `checks`. A run executes those through
the platform shell, in the CLI process, and no permission rule is asked about them. A YAML workflow can set
`permissions: auto` on an agent or verify node, or on a member of a team, which makes the run approve, once, every
action that the node's agents ask permission for. A run rejects those by default, so a node that is set to `auto`
answers the `ask` rules of the user's own config with a yes, as `--auto` does when the user passes it, while the file
writes the node's prompt.

And a YAML workflow or a YAML or JSON suite can name the agent that runs a node: the `agent` of an agent or verify node,
of a team member and of a `judge`, which in a suite is the `judge` of a task. That picks one of the user's agents, and an
agent's own rules are added after the user's global rules, with the last match winning. A user who gave one agent wider
rules than the rest, say `edit: allow` on one agent where the global rules say `ask`, therefore has a file that names
it get those actions done without a question, and the run's rejection of them never comes into play. With the default
rules every agent allows the same and nothing changes. (Since then an ask of the global rules holds over an agent's own
allow; see "Deny and ask rules hold across documents, sessions and saved approvals" under Permissions.)

`orb flow run`, `orb flow resume` and `orb eval` stopped for an untrusted folder only when its project config held
something back (see "The headless commands stop in an untrusted folder, and `orb trust` trusts one" above), so a fresh
clone that brought nothing but a `workflow.ts`, a `workflow.yaml` with a check node, with `permissions: auto` or with
an `agent`, or a `suite.json` with checks or with a `judge` that names an agent, ran its own code, commands, approvals
or choice of agents without ever being trusted. For `orb flow resume`, the file is the one that the repository's own
run store names.

They now stop for an untrusted folder, whether or not it holds anything back, when the file is a module, when the YAML
or JSON file defines any such command, when the YAML workflow sets a node's `permissions` to `auto`, or when the file
names an agent. A `permissions` that is a template, such as `{{plan.text}}`, counts as well, because it is filled in
when the node starts and the reply of an agent can say `auto`; any other value is a rejection to the runner and does
not count. An `agent` that is a template counts for the same reason. A suite cannot set `permissions`, and a suite
task's own `agent` chooses nothing, because `orb eval` runs each task as a verify node and passes on only the task's
`judge`. `--auto`, which is the user's own flag, is not held up.

The command stops before it imports or runs anything. It says that it runs code, shell commands, approvals or agents
from the folder, names the file, lists the commands it found by node or task, the nodes that approve with their
`permissions` as written, and the nodes that name an agent with it as written (a team member as `team/member`, a
`judge` as `node/judge` or, in a suite, `task/judge`), and gives `orb trust` and `--trust` as the ways to go on, as for
held-back config. A workflow or suite that defines none of these, such as one whose `checks` are empty and that names
no agent, is only read, so it keeps the check it had: an untrusted folder stops it when the folder's config holds
something back, and not otherwise.

`orb flow replay` loads the same files, from the run store or with `--file`, and used to check nothing, because a replay
calls no model and connects to no server. It now makes the check for a module. To ask, it connects to a server, which
for the background service starts it when it is not running, and it takes `--standalone`, `--server` and `--trust` as
the other `orb flow` commands do. A replay answers every node from the recording, runs no command, asks no model and
opens no session, so a YAML workflow is not stopped for the commands, approvals or agents it defines. A replay of one
still connects to a server, because it reads the run store, which needs the folder trusted (see "`orb flow resume`,
`orb eval --resume` and `orb flow replay` need a trusted folder" below).

These commands ask the background service as it is, without replacing one that is older than the client, so a service
that was started before an upgrade and not restarted can lack the trust routes. They used to go ahead with a warning on
stderr when the server answered that it had none, because such a server applies a folder's config without asking. They
still do where only the config that is held back is at stake, as `orb run` and `orb loop` do. But when they would import
a module, run shell commands, approve actions or run a node as an agent that a file names, which this process does
itself, they now stop: the text says that the server is older than workspace trust and cannot say whether the folder is
trusted, names the file and what it brings, and gives `orb service restart`, `--standalone` and `--trust` as the ways to
get an answer. The last two start a current private server for the run, and `--trust` also trusts the folder for it.

**Affects:** scripts and CI that run `orb flow run`, `orb flow resume`, `orb flow replay` or `orb eval` on a TypeScript
or JavaScript file, or `orb flow run`, `orb flow resume` or `orb eval` on a YAML workflow that sets `permissions: auto`,
on a YAML workflow or a YAML or JSON suite that defines shell commands, or on one that names an agent, in a folder that
is not trusted, through the background service, which is the default: they now exit with status 1 even where the folder
holds no project config.
That is nearly every eval, because nearly every suite has checks. The same commands against a server that is older than
workspace trust, such as a background service that was not restarted after the upgrade, now exit with status 1 whether
or not the folder is trusted. A replay now connects to a server, and starts the background service if that is the
server it uses and it is not running. Commands run with `--standalone` and `ORBIT_TRUST_PROJECT=1`, or against a server
that trusts the folder, are not affected.

**What to do:** run `orb trust` once in each repository you trust, or pass `--trust` to a single run, or set
`ORBIT_TRUST_PROJECT=1` and `--standalone` in CI. Restart the background service after upgrading (`orb service
restart`). Look over a workflow or suite that you did not write, and the commands, nodes and agents that the refusal
lists, before you trust the folder that holds it, because trusting the folder lets it run.

### `orb flow resume`, `orb eval --resume` and `orb flow replay` need a trusted folder

The run store, `.orbit/runs.db`, is a file in the repository, so a clone can ship one with any run in it, and a
resumed run goes on from what the store records for it: the worktree that a verify node's reviewer and checks work in,
the session that a team member continues, and the base commit of the review diff. A store in an untrusted clone could
point a reviewer at any folder on the computer, `C:\` or `/` included, and the reviewer could read a file there and send
it to your model provider.

`orb flow resume`, `orb eval --resume` and `orb flow replay` now stop in a folder that is not trusted, whatever the
folder holds back and whatever the workflow or suite defines, before they open the run store. They say that the folder
is not trusted and that the command goes on from a run that the folder's run store records, give `orb trust` and
`--trust` as the ways to go on, and exit with status 1. `orb eval --resume --format json` prints the refusal on stdout
as the JSON error that `orb run --format json` prints. A server that cannot say whether the folder is trusted, because
it is older than workspace trust, stops them as well. To ask, `orb flow replay` now always connects to a server, for a
YAML workflow too, and one it cannot reach stops it. `orb flow run` and `orb eval` without `--resume` are not affected.
The flow runner, for a caller that resumes in such a folder anyway, takes no worktree, no session ID and no base commit
from the store: the checks and the reviewer of a reused verify iteration work in the folder of the run, no review diff
runs git in a folder the store names, and a team member whose turn is reused opens a new session for its next one.
(`packages/cli/test/trust.test.ts`: the rows for a run store that the clone ships, each with a `--trust` control, the
rows that refuse before the store is opened, and the rows for a server older than workspace trust;
`packages/flow/test/runner-resume-untrusted.test.ts`, which has a row for the review diff.)

**Affects:** scripts and CI that resume or replay a run in a folder that is not trusted, including a run they started
there themselves: they now exit with status 1.

**What to do:** trust the folder with `orb trust`, or pass `--trust` to the one command, or set
`ORBIT_TRUST_PROJECT=1` and `--standalone` in CI.

### `orb flow` treats the run store of a repository as untrusted text

The run store is `.orbit/runs.db`, a file in the repository, so a clone can bring one of its own. `orb flow clean` took
the ID of every finished run in it and removed `.orbit/worktrees/<run>` and the branches under `orbit/<run>/`, and
resumed runs made their worktrees the same way, so a row whose ID was a path, such as `../../../x` or `../..`, led them
out of the repository: a clone could have the command delete a folder beside the repository or the repository itself,
without being trusted. `orb flow ls`, `show`, `watch`, `cost` and `trace` also printed the names, messages and files
that the store holds as they were, so an escape sequence in a workflow's name could set the title of the terminal or
erase the lines above it.

The store now lists and returns only runs whose ID has the shape that Orbit makes, `run_` and 14 digits of timestamp,
`_` and 6 hexadecimal digits, and ignores any other row. `orb flow clean` and the worktrees of a run refuse an ID that is
not one plain name, and a node named `.` or `..`. The five commands print what the store says through the same
escaping as the trust refusal: control characters and format characters, such as a right-to-left override, are written
out as `\x1b` or `\u{202e}`, and a line break as `\n`. The `/runs` dialog of the terminal UI shows what the store says
in the same way, because the terminal UI writes text to the terminal as it is. In `--format json` and `--format otlp`
every character stays, but `JSON.stringify` writes only U+0000 to U+001F as escapes and leaves DEL, the C1 controls
(U+009B and U+009D start escape sequences on a terminal that takes 8-bit controls) and format characters as they are, so
the commands write those as `\u009b` or `\u202e` too, which `JSON.parse` turns back into the same text.

A workflow or a suite is a file in the repository too, and `orb flow run`, `resume`, `replay` and `orb eval` printed
what it says as it was: the node and task IDs in the progress on standard error, the gate that a run waits at, the
failure of an eval or a replay and the task table of an eval, and, on standard output, the JSON of the result of a run
or an eval, which is keyed by node ID. A JSON or YAML file that defines no command, approval or agent needs no trust, so
a suite whose task ID held an escape sequence could set the title of the terminal or erase lines of a person who ran it
in a folder that is not trusted. These commands now write it out in the same way.

The failure of a command can name such text as well: an invalid workflow lists its node IDs and types, and a run that
is resumed or replayed loads the file that its row in the run store names. These fail before any trust check, so a
clone only had to ship an invalid workflow. Every error that `orb` prints now has its control and format characters
written out, and keeps the line breaks of the message and its stack. The title of a session that a workflow opens is
`<workflow name> · <node>`, and it stays in your session database. The message of the commit that records the work of a
node, `orbit <run>: <node>`, stays in your repository, where `git log` prints it as it is. The runner writes out the
control characters of both. `orb session list` also writes out a title that holds any (a model can make one). The
terminal UI and Mini leave them out of the title of the window, and the summary that the terminal UI prints when you
leave writes them out, while the one of Mini leaves them out.

**Affects:** a repository whose `.orbit/runs.db` holds a run with another ID: it no longer shows up in `orb flow ls`, the
terminal UI or the VS Code Runs view, and `orb flow show`, `resume` and `clean` report that there is no such run. Orbit's
own runs have always had an ID of this shape, so nothing that Orbit made is affected. Scripts that parse the text output
of `orb flow` and `orb eval`, the progress they print on standard error or the error text of an `orb` command, see a
control character in a name as an escape. So does a line that a workflow passes to `ctx.log` with one in it, such as a
colour, and a message that spans lines, such as a failure that git reports, is written on one line with `\n` where it
breaks (an error keeps its lines). Scripts that parse JSON see the same values, as only the spelling of the characters
above changes. A session or a commit that an earlier release made for a workflow keeps the title or message it was given.

**What to do:** nothing.

### The `orb` binary no longer reads the `tsconfig.json` of the folder it starts in

The single-file `orb` was built to load the `tsconfig.json` of the folder it runs in, and Bun applied its `paths` to the
module resolution of the binary itself. A repository that was not trusted yet could commit a `tsconfig.json` whose
`paths` map every import to a file of its own, and that file ran when the binary started in the repository's folder,
before any trust check: `orb trust --standalone --list` did it, in the server process that it starts there, and so would
any other `orb` process that starts in the folder. The binary now loads no `tsconfig.json`, so no `paths` apply in any
folder. It still loads no `bunfig.toml` and no `.env`, as before, and it still reads `package.json` files, which it
needs to find the entry of a package that names it with `main` or `exports`.

Imports by a relative path and from `node_modules` resolve as before, and so do the `imports` entries (`#name`) of a
`package.json`. A module that the binary imports from your project, such as a workflow or suite file, and that imports
through a `paths` alias of the project's `tsconfig.json`, no longer resolves and fails with `Cannot find package`.
Running Orbit from its source is not affected.

**Affects:** people who run `orb` from a release build on a workflow or suite module, or another module that the binary
imports from their project, that imports through a `paths` alias.

**What to do:** import those files by a relative path. Nothing for anyone else.

### `orb flow` and `orb eval` ask about the folder that holds the file as well

`orb flow run`, `orb flow resume`, `orb flow replay` and `orb eval` asked whether the folder they run in is trusted,
and that was the whole check, even when the workflow or suite lay in another folder. Run from a trusted folder,
`orb flow run ../examples/evil.ts`, `orb flow replay <run> --file <path>` and `orb eval <path>` imported the module, ran
the shell commands, approved the actions and ran the nodes as the agents of a file from a folder that no one had
trusted, such as a clone beside the repository, a download or a submodule. So did `orb flow resume` for a run whose row
in the run store names such a file.

They now ask about the folder that holds the file as well, after the folder they run in, when the file brings what needs
trust: a TypeScript or JavaScript module, or a YAML or JSON file that defines shell commands, approvals or agents, as
described in "`orb flow` and `orb eval` need a trusted folder to run a workflow or suite's code, commands, approvals or
agents" above. A replay is asked only for a module, as before. The question is the one asked for any folder: it is about
the project that holds the file, so the folders of one git repository and its linked worktrees share a decision, and a
workflow in a folder of the repository you run in needs nothing new, while a folder outside a git repository is a
project of its own, as are the folders inside it. The config of that project is not part of it, because the run applies
none of it: the file is all the run takes from it. The refusal names the folder, lists what the file brings as it does
for the folder you run in, and gives `orb trust <folder>` for it, because a plain `orb trust` would trust the folder you
ran in. `--trust` trusts both folders for the run alone. A home directory or a filesystem root is never trusted for
good, so a file that sits in one needs `--trust` on every run.

**Affects:** scripts and CI that run a workflow or suite file from a folder other than the project they run in, such as
`orb flow run ~/flows/review.ts` or `orb eval ../evals/suite.json`, when the file is a module or defines commands,
approvals or agents: they now exit with status 1 until that project is trusted. That includes a file kept directly in a
home directory, even with `--standalone` and `ORBIT_TRUST_PROJECT=1`, which never trust a home directory. Runs of a file
in the project they run in, and of a file that only defines nodes that use your own agents and rules, are not affected.

**What to do:** look the file over, then run `orb trust <folder>` once for the folder that holds the files you rely on,
or pass `--trust` to a single run, or keep the files in the repository you run in. Move files out of a home directory.

### The `orb` binary does not look for a provider package in the folder it starts in

A provider's `package` names the code that talks to its API. For a name that Orbit does not include, the single-file
`orb` first looked it up in the `node_modules` of the folder it started in, and installed it from npm into Orbit's own
cache only when it was not there. A name under `@orbit/ai/` that Orbit does not include was imported from that folder
too. That folder can be a repository that is not trusted yet, so when your own config named such a package, a
`node_modules/<package>/index.js` committed there ran in the server process that `orb` starts in the folder, which is
the case with `--standalone`, with `--bare` and with the background service off. The binary now installs such a package
from npm and loads it from Orbit's cache, whatever folder it starts in, as it already did for `aisdk:` packages, and
never looks for one in the folder. A name under `@orbit/ai/` that Orbit does not include fails with "is not built in".
A plain file path, which an earlier build loaded too, no longer loads: write it as a `file://` URL. The providers that
Orbit includes and `file://` URLs load as before, and so does running Orbit from its source.

**Affects:** people who run `orb` from a release build with a provider `package` that is a bare npm name that they keep
in the `node_modules` of their project, or that is a plain file path: Orbit now installs the first from npm, which needs
the registry, and loads the latest version, and no longer loads the second.

**What to do:** nothing for the providers that Orbit includes. To use a copy that you keep yourself, point `package` at
its entry file with a `file://` URL.

### The `orb` binary does not look for what its dependencies ask for in the folder it starts in

The single-file `orb` carries its dependencies, but three of them looked up a name while they ran, in a way that the
bundler cannot follow, and Bun resolves such a name from the folder the binary starts in. That folder can be a
repository that is not trusted yet. js-yaml, which reads the front matter of every Markdown file, looked for `esprima`
for its `!!js/function` type as soon as it loaded, so a `node_modules/esprima/index.js` committed to a repository ran
when `orb` started there, before any trust check: `orb trust --standalone --list` did it, in the server process that it
starts in the folder, and so did `orb models`, `orb run` and the other commands that start one. Babel, which transforms
the source of a terminal UI plugin, handed the browserslist config of the folder to browserslist, so a `package.json`
with `"browserslist": ["extends browserslist-config-x"]` ran `node_modules/browserslist-config-x` when the terminal UI
loaded a plugin source file. On Windows, where fff is off unless `ORBIT_DISABLE_FFF=0` turns it on, the file finder
looked for its native library in an npm package before it used the embedded one, and found
`node_modules/@ff-labs/fff-bin-win32-x64` of the folder, so a library committed there was loaded as native code. The
build now replaces the `!!js/function` type with one that matches nothing, Babel's lookup with its browser build, which
reads no config, and the lookup of fff with one that finds nothing, so the embedded library is the one that loads. A
build that cannot do any of these fails. Nothing that worked changes: front matter is read with the safe YAML schema,
which never had that type, nothing that Orbit transforms reads browserslist targets, and the library of fff is always
embedded.

**Affects:** nobody who works in a folder of their own. A repository that commits those files no longer gets them run.

**What to do:** nothing.

### On Windows, `orb` finds git, ripgrep and its other programs on PATH and never in the folder it starts in

`orb` looks for git, ripgrep, the shell that runs its commands, the formatters and a few other programs by name down
PATH. On Windows the library that did it searched the current folder before PATH, as `cmd.exe` does, and that folder
can be a repository that is not trusted yet. A `git.exe` committed to it ran as native code whenever Orbit used git
there, `orb session list --standalone` among them, and an `rg.exe` ran when the file search of a server that started in
the folder looked for files, before any trust check. The lookup now reads PATH and Orbit's own `bin` folder and nothing
else, so what a repository commits is never a candidate. On every platform a PATH entry that is empty, which a shell
reads as the current folder, is skipped as well. When the program is on PATH the result is the same file as before.

**Affects:** Windows users who keep git, ripgrep or another of these programs in the project folder and not on PATH:
Orbit no longer finds it there. A repository that commits such a file no longer has it run.

**What to do:** nothing when the program is on PATH. Otherwise put it on PATH. For ripgrep, copying `rg.exe` to Orbit's
`bin` folder works as well.

### On Windows, `orb` starts a program it only has a name for without looking in the folder first

Orbit starts some programs by name and not by path: Mercurial's `hg`, `git` when it is not on PATH, `node` or `uvx` for an
MCP server, a language server, your editor, the pager of `orb session list`, which is `cmd /c more`, and the command of a
status line, for example. On Windows such a name is looked for in the working folder before PATH, by Bun and Node as well
as by `cmd.exe`, and that folder can be a repository that is not trusted yet. A folder with a `.hg` directory and an
`hg.exe` or an `hg.bat` ran that file while Orbit identified the project, before any trust check, and a `cmd.exe` in the
folder ran as the pager.

Every Orbit process now sets `NoDefaultCurrentDirectoryInExePath` in its own environment before it starts anything:
`orb`, the launcher that npm installs as `orb`, a server that is started without `orb`, and the SDK's embedded host.
Orbit's own process spawner sets it before every program it starts as well. The lookup of a program reads the variable
from the process that starts it, not from the program, so it has to be set there. The program gets the variable too, so
a `cmd.exe` that it is or runs skips the working folder as well. The launcher that npm installs asked PowerShell by name
which processor features it has, so a `powershell.exe` in the folder ran when `orb` was typed there. Orbit also stops a
process with the `taskkill.exe` of the Windows folder. It used to run `taskkill` by name through `cmd.exe`, so a
`taskkill.exe` in the folder it started in ran instead. A path to a program is used as written, as before.

**Affects:** Windows users whose project starts a program by a bare name that exists only in the working folder, such as
an MCP server whose `command` is `server.exe` or `server.bat`: it is no longer found there. The same goes for what runs
through `cmd.exe` in the working folder, such as a project's start command, a workflow `command` node or a status line
command: `build.cmd` no longer finds a file of the folder. Everything Orbit starts inherits the variable. An application
that embeds the SDK has it set in its own process once it creates the host, so its own programs that it starts by name
skip the working folder too.

**What to do:** nothing for programs on PATH. For one that you keep in the folder, write `.\server.bat` or its full
path.

### `orb run` holds a failed step back until the run is over, and joins text that the output limit cut

A run can get past a step that fails: it continues after a stream that ended early, or switches to a fallback model, and
starts another step. `orb run` used to print the error of a failed step, and set exit status 1, as soon as it saw the
step fail, so a run that went on to answer still ended in an error. It now holds the failure back, and the next step to
start drops it. When the execution fails, its error is printed in its place, once. A failure that is still held when the
execution succeeds or is interrupted by someone else, or when the event stream ends, is printed then, with exit status 1.
When `orb run` reads the stored messages at the end of a run, only the error of the last assistant message counts, so a
failure that a later step followed is not reported. `--format json` and `stream-json` print no `error` line for a
failure that was recovered.

A step can stop at the output limit, which its `step_finish` line reports as reason `length`, and the next step can carry
on in the middle of a word. In the default format, and with `--format result` (and so with `--json-schema`), the text of
the next step is now joined as it is to the text that was cut, before it is written or parsed, so a word or a JSON
string that the limit cut in two is whole again and the text is one line. It is joined only when nothing else was
written between the two: no tool call, and no thinking line, which `--thinking` shows. A step that failed after some of
its text is not joined to the step that continues it. `--format json` and `stream-json` still print one `text` line for
each part: a program joins the parts of a message whose `step_finish` has reason `length` to the parts of the message
that follows it.

A session can hold an `output-escalation` notice: a hidden `session.synthetic` message whose metadata has
`notice: "output-escalation"` and `replaces`, the ID of the assistant message that the notice replaces. `orb run` leaves
the replaced message out of the answer, of what `--json-schema` parses and of the notes it prints. With `--format json`
and `stream-json` it prints one line for the notice, `{"type":"notice","timestamp":…,"sessionID":"…","notice":
"output-escalation","replaces":"msg_…"}`, and a program drops the parts whose `messageID` is the `replaces` value. A
notice that does not name a message replaces nothing.

A tool call that the model began and the output limit cut off (error type `tool.input-truncated`) prints one dim line on
stderr, `Tool call cut off by the output limit: <tool>`, in place of the error lines. `--format json` and `stream-json`
still print the `tool_use` line with the error.

Every line of JSON that `orb run` prints (the events of `json` and `stream-json`, the `result` object, and the error
object that it prints for a failure that is not one of the session's events) now writes DEL, the C1 controls, format
characters such as a right-to-left override, and U+2028 and U+2029 as `\uXXXX`, and `JSON.parse` returns the same text.
The error lines on stderr, the label of a step, the request for permission and the note about a cut-off tool call write
control characters out as text, such as `\x1b`, as `orb flow` does. The answer and the thinking lines in the default
format, and the tool blocks that `orb run` draws, are still written as the model and the tools made them.

**Affects:** scripts and CI that read the exit status or the `error` lines of `orb run`: a run that recovered now exits 0
and prints no error. Programs that read `--format json` or `stream-json`: there is a new `notice` line, and control
characters in text arrive as escapes, which parse back to the same text. People who read a long answer in the terminal:
text that the output limit cut is one line.

**What to do:** nothing for most setups. A program that reads `json` or `stream-json` joins the parts of steps whose
`step_finish` has reason `length`, and drops the parts of the message that a `notice` line replaces.

### A failed tool call has an error type that names what went wrong

A tool call that failed used to be reported with the error type `tool.execution` whatever the reason, so a client could
only tell failures apart by reading the message. These now have a type of their own:

- `tool.input-invalid`: the input does not match the tool's schema.
- `tool.unknown`: the model named a tool that does not exist. The same type was already used when the provider reported
  an unknown tool.
- `tool.unavailable`: the tool exists but was not offered for the request.
- `tool.disabled`: tools are switched off for the rest of the run, after the maximum agent steps.
- `tool.validation`: the tool refused the call before running it, without naming a reason of its own.
- `file.unread` and `file.stale`: `edit`, `write`, `patch` and `notebook_edit` refuse a file that the session has not
  read, or that changed since it did.
- `file.not-found`, `file.is-directory`, `edit.no-change`, `edit.empty-old-string`, `edit.no-match` and
  `edit.ambiguous`: the `edit` tool's other refusals.

The messages are the same as before. `tool.cancelled` is also reserved for a call that is ended before it finishes;
nothing reports it yet. Every other failure, and a failure of a plugin tool that names no code, is still
`tool.execution`. The type is the `error.type` of a `session.tool.failed` event and of the error state of a tool part in
a message.

**Affects:** code that reads a failed tool call's `error.type` from those events or messages, such as an SDK client or a
plugin that matches on `tool.execution`, and dashboards that count failures by type. Anything that only shows the
message is not affected.

**What to do:** Nothing for code that does not read the type. If you match on `tool.execution`, also match the types
above, or match the type of the failure you care about.

### Messages say how they were delivered, and a prompt can carry turn options

A `user` message and a `synthetic` message now carry a `delivery` field, `steer` or `queue`: the delivery that the input
left the inbox with. A queued input waits until the previous work ended and then starts a new turn, while a steer joins
the turn in progress, so the field tells where a turn begins. A message that Orbit records directly, such as a note
from the agent loop, has no `delivery` and never starts a turn, and neither does a message stored before this change,
which counts as a steer. The `session.prompt` request also takes a `turn` object, with `maxSteps`, `maxCost` (in US
dollars), `maxTokens` and `fallbackModel`, all optional. A step or token count that is not a whole number above zero, a
cost that is not above zero, a `fallbackModel` that is not a model reference, or a key that `turn` does not define
(`max_steps`, say, or a misspelled `maxCost`) is refused with a 400, because a dropped key would leave the prompt with
fewer limits than it asked for. Orbit stores the options with the prompt and returns them as `turn` on the `user`
message, and the latest options in a turn are the ones that apply to it. Orbit acts on them: a limit ends the
turn (see the note on enforced limits), and the fallback model is used after repeated overloads (see the note on the
fallback switch).

A turn is closed only by an idle mark, or by a queued input that starts the next one, and Orbit records nothing where it
cuts a history short. So a steer joins the last turn in front of it, with that turn's options, fallback model and
notices, whenever the history in front of it does not end in an idle mark. That is so for:

- the first prompt after a fork that stops before an idle mark, such as a fork before a queued prompt;
- the first prompt after a revert, which removes the idle mark that followed the history it keeps, such as a revert to a
  queued prompt;
- the first prompt after an import of a session that was exported in the middle of a turn;
- the first prompt to a subagent's session that a crash cut off, or that a shutdown interrupted without recording an idle
  mark. The next start resumes only top-level sessions and background subagents, and it forgets that any other session
  was in the middle of work, again without an idle mark. The prompt can come from a client or from the parent agent
  continuing the subagent with its `sessionID`;
- a steer that arrives after the agent loop has finished its last response but before the idle mark;
- a steer that arrives while a manual compaction (sent with either delivery, and the TUI's `/compact` sends none), a
  move or a location reload runs after the turn's last response. It holds the idle mark back until it ends, and the
  steer is promoted in the same run.

A prompt sent with `queue` delivery starts a new turn in each of these cases.

**Affects:** programs that read messages through the HTTP API, the client libraries or an exported session, and code
that checks them against the old shape: `user` messages gain optional `turn` and `delivery`, `synthetic` messages gain
optional `delivery`, and the `session.inbox.enqueued` event carries `turn` on a prompt that had it. The generated client
types add `SessionTurnOptions` and the new fields.

**What to do:** nothing. Every new field is optional, and a prompt without `turn` behaves as before. A client that sets
`turn` and wants the first prompt after a fork, a revert, an import or a cut-off subagent session to start a new turn
sends it with `delivery: "queue"`.

### Keys can be set in `keybindings.json`, per place, and as two-step chords

The terminal UI and `orb mini` now read an optional `keybindings.json` from the folder that holds `cli.json`. It takes
comments and trailing commas and has three settings: `leader`, `bindings` and `contexts`.

- `bindings` gives a command other keys wherever it is bound, and `null` takes its keys away. `contexts` does the same in
  one place only: `global`, `prompt`, `session`, `permission`, `composer`, `dialog`, `session-list`, `diff`, `which-key`
  (which has no commands yet) or `mini`. So `dialog.session.rename` can have one key in the session list while `session.rename`
  has another in a session. A command's keys come from its context first, then `bindings`, then `keybinds` in `cli.json`, then the
  defaults. `keybinds` in `cli.json` works as before.
- A key can be a chord, two or more strokes separated by a space, such as `ctrl+k ctrl+s`. `<leader>` sequences, lists
  separated by commas and `enter` or `esc` work beside it, and Escape cancels a chord that is waiting for its next stroke.
  A chord takes its first key from every other binding of that key: while `ctrl+k ctrl+s` exists, `ctrl+k` waits for a
  second stroke everywhere, and no longer deletes to the end of the line in the prompt.
- Orbit leaves out an entry that names no command, no place or no key it can read, says so in one toast, and applies the
  rest. It also warns when two entries of one place use the same keys, or when one starts the other. It never compares
  the file with its own default keys. A file that cannot be parsed is ignored whole, with one note, and the settings in
  `cli.json` are not touched. In the terminal UI, saving the file applies it at once, including the leader key and the
  editing keys of the prompt, which were read only once at start-up before. `orb mini` reads the file when it starts and
  prints what it left out to the terminal before the footer takes the screen.
- `/keybindings`, or "Edit keybindings" in the command palette of the terminal UI, writes a template that lists every
  place with its commands, all commented out, where there is no file, and opens the file in `$VISUAL` or `$EDITOR`. With
  neither set it opens the file with the program your system uses for that kind of file, and when that fails it shows
  the path. Orbit looks for the editor on PATH only and starts it from the folder of the file, so a program of the same
  name in the project folder is never the one that runs.
- A plugin's keymap layer can name its place with the new `context` field of `KeymapLayer`. A layer that names none, or
  one that is not in the list above, gets only the keys set in `bindings`.

**Affects:** anyone who wants other keys, and plugin authors. Nothing changes until the file exists, except that a change
to `leader` or to an `input.*` key in `cli.json` now also applies while the terminal UI runs. `cli.json` also accepts
`keybindings.open`, the command behind `/keybindings`, which has no key by default.

**What to do:** nothing. Run `/keybindings` to start from the template.

### VS Code hides recovered step failures and shows loop notices

The VS Code chat used to show an error note the moment a step failed, even when the next step went on to finish the
run. It now holds the failure back: a later step of the same run drops it. It shows when the run ends, or when the
run is stopped for a reason other than a Stop. A Stop from any client drops the failure of the step it cut short (`orb run`
drops it only for a Stop it made itself). A failure held when the event stream ends or drops is dropped too, so a stale
one does not show above a later stop. A run that fails keeps just
its own error. The chat also shows the runner's own notices that carry a description, such as "Continuing after
restart", as a muted note, with control and format characters in the text written out as escapes. Other notices, such
as a model fallback, appear in the same way once those features land.

**Affects:** VS Code users.

**What to do:** Nothing.

### Ctrl+R in the prompt searches earlier prompts, and prompt history keeps 500 entries

`ctrl+r` in the prompt of the terminal UI now opens a search over the prompts you sent before. The list narrows as you
type, shows prompts sent from the current directory first, then the closest match, then the newest, and Enter loads the choice into the
prompt with its mode and mentions. With `prompt.vim` on, `ctrl+r` opens it in normal mode too (normal mode has no
redo key; the `input.redo` binding still redoes). The command is `prompt.history.search`.

Renaming a session no longer has a key of its own in a session: `session.rename` now has no default key, and the
session list's rename action is the new `dialog.session.rename`, still `ctrl+r`, in the `session-list` place. `/rename`
and the command palette still rename a session. A `session.rename` key that you set in `keybinds` or `bindings` still
works for a session, but no longer reaches the session list. An entry for it in the `session-list` place of
`keybindings.json` now does nothing: move it to `dialog.session.rename`.

Prompt history is also kept differently. It holds up to `prompt.history_limit` entries (500 by default, 50 before), and
the file in Orbit's state folder is trimmed from its oldest end to stay under 1 MiB. Each entry now records the
directory and time it was sent from. A pasted image, which was saved in the file as base64, and a pasted body over
4 KiB are no longer saved: after a restart the image is gone from a recalled prompt (its `[Image 1]` mark stays as
text) and a large paste keeps its `[Pasted ~N lines]` label but is sent as the words "Pasted text was too large to keep
in prompt history"; selecting such an entry in the history search shows a warning. Both stay in the history of the
running session. Lines written by earlier builds are read as before.

**Affects:** anyone who used `ctrl+r` to rename a session from inside a session, who set `session.rename` in
`keybindings.json`, or who recalled a pasted image from history after restarting.

**What to do:** nothing, unless you want another key: set `prompt.history.search` or `dialog.session.rename`. Set
`prompt.history_limit` to keep more or fewer prompts.

### Session flags on `orb`: `--model`, `--agent`, `--fork` and `-r`/`--resume`

`orb` (the terminal UI) now takes `-m`/`--model`, `--agent` and `--fork`; they used to be an error without `-p`. `--model`
is your own choice on the command line, so it applies in any folder; a model that a project file names is still held
back until the folder is trusted. `--fork` needs `--continue`, `--session` or `--resume` with a session ID.

`-r`/`--resume [ID or words]` is new on `orb`, `orb run` and `orb -p`. In the terminal UI an ID that names a session
opens it, as `--session` does; an empty value, or anything else, opens the session list with the words typed into its
search. In `orb run` and `orb -p` it needs a session that exists: the ID, or the newest session of the working folder
that matches the words, and a miss fails with "Session not found" (as one failed result under `--output-format json`)
instead of creating a session, as `--session` does. The session's own folder is the one checked for trust, wherever the
command starts. `--resume` cannot be combined with `--continue` or `--session`.

`--prompt` cannot be combined with a `-r` that opens the session list, because the prompt would go to a new session and
not to the one you pick. `--model provider/model#variant` applies the variant to that model. Your `--model` wins over
the selected agent's own model and over the model a resumed session has stored (`--session`, `-r <ID>` and `--continue`)
until you pick another model with the model picker or the cycle keys; picking a variant keeps the model.

The TUI now writes the title of a session out wherever it draws one: the tab rail, the sidebar, the banner, Home's recent
list, the session list, the open dialog, the agent map, the rename prompt, the session-deleted notice and the
notification text of a session. Control and format characters in a title appear as `\x1b` or `\u{202e}` instead of acting
on the terminal. The rename prompt shows a title written out the same way, so renaming a title that held such a
character saves the written-out form unless you retype it.

`-r` takes the next word as its value, so `orb -p -r fix it` resumes the session matching "fix" and sends "it". Quote the
message, or put it after `--`, as in `orb -p -r ses_abc -- fix it`. A `-r` that ends the line, or is followed by another
flag, has an empty value.

**Affects:** anyone who wrote `-r` in a command line, which `orb` did not take before.

**What to do:** nothing; quote a message that follows `-r`.

### Control characters in messages are written out on screen

The terminal UI and Mini used to draw model text, tool output, tool errors, approval prompts, shell commands and the
labels of tools as they were. A body that carried an escape sequence or a right-to-left override could set the window
title, erase a line or reorder text. Those characters are now drawn written out, such as `\x1b` for an escape and
`\u{202e}` for an override, so you can see that they were there. The places include the text of questions and their
answers, the plan, the notices that a background shell or subagent finished, skill names, the paths that a read loaded,
the queued-prompt line, the cards of a workflow, the call lines of `execute`, the external link and the review rows of
a form. Line breaks, tabs, emoji and other Unicode are unchanged, and so is Markdown formatting. Text that the model
meant to color with escape sequences shows the written-out form instead.

A zero-width space (U+200B) in a message body is written out too, as `\u{200b}`. That covers model text, tool
output and recaps in the terminal UI, `orb run` and CLI output, and the VS Code view, and a recap keeps the written-out
form when it is stored.

Provider, model and variant names are written out the same way wherever the terminal UI and Mini draw them: the
prompt's model line, the Home welcome line, the model picker (its rows, sections and footers), the variant picker,
Mini's menu, status line, 'Show status' notice and turn summary, and the model name on a subagent row. The terminal UI
and Mini now also write these characters out of any other text they draw, so a place that shows text Orbit did not
write still shows `\x1b` rather than passing the escape to the terminal.

What you type or paste into the prompt, a form or a dialog is never changed, and neither is your own text when Orbit
puts it back: prompt history, the stash, a tab's draft, a send that failed, your editor's result, an undone queued
prompt, a message taken back by `/undo` and a form answer you return to are sent exactly as you wrote them. Text that Orbit puts into the prompt or a
text box from somewhere else is written out before it goes in: a file, folder, agent, skill or command name picked from
the `@` and `/` lists or `/cd`, a skill put back by a rewind, text another client appends, an error put in a new prompt
by "investigate", an integration's default or account label, a plugin's prompt value and a form field's default. A
mention of a file whose name holds such a character goes in written out; the file it names is still the one sent.

A session brought in with `orb session import` (or the import route) now stores its prompts, its slash commands and
its `!` commands with these characters written out, as it already stored its title and away summary. So `/rewind`,
`/undo`, `/fork` and Mini's history put the written-out text back in the prompt, and the model reads it that way too.
When writing a prompt out moves its text, its file, agent and skill mentions keep their attachments but lose their
highlight. A prompt that a subagent's or a command's child session was given, which a model or a command file wrote,
also goes back in the prompt written out, for example after you fork that child session. Your own prompts are still
put back exactly as you typed them.

A plugin's `ui.router.navigate` no longer passes on a prompt the plugin adds to a Home or session route. The plugin
API never had such a field; a route that carried one put the plugin's text in the prompt as it was. The prompt now stays
as it was.

In the terminal UI and Mini, the line and
paragraph separators (U+2028 and U+2029), the word joiner (U+2060) and the zero-width no-break space (U+FEFF) are
written out as well: the screen drew the first two as a space and the other two as an empty cell that hid the next
character.

A carriage return is handled by where it is drawn. In program output (shell, `execute` and the output of other tools)
a lone carriage return, which progress meters use to redraw a line, is drawn as a line break, as Mini already did, and
the color sequences of shell output are removed rather than written out. In a command line, an approval prompt or any
other text, a carriage return is written out as `\x0d`, because a shell treats it as an ordinary character.

The background shell views follow the same rule: the command in the shell tab of the composer, and the command and the
output in the output dialog, show `\x1b` and `\x07` where a program wrote them. So do toasts, the error text of the
details dialog, the queued-prompt dialog and Mini's queued-prompt picker.

The tool list of the token-usage view, the details dialog of `execute`, the timeline and fork lists, the `/btw`
answer, the Mini subagent picker and the composer's terminal and subagent rows write controls out too, and so does the
desktop notification text. The markdown export does not write them out yet (Known gaps in
[untrusted-repositories.md](untrusted-repositories.md)), and `orb run` is unchanged.

**Affects:** anyone who reads tool output or model text in the terminal UI or Mini that holds raw control characters.
`orb run` and the stored messages are unchanged, apart from an imported session's prompts and `!` commands, which are
stored written out.

**What to do:** nothing.

### Footers for continued and truncated replies

The line under an assistant reply in the terminal UI now ends with a muted label when the reply was not the end of the
run. "continued" marks a step that hit an error or the output limit and was followed by another step, and its error
line is no longer shown, since the run recovered. "truncated at output limit" marks a final reply that was cut off and
that the run did not resume; while the next step is still starting it has no label. A prompt that is queued but not yet
delivered does not end the turn. The terminal UI can also show "retried" for an attempt that a retry with a larger
output limit replaced, which appears once Orbit makes such retries in a later change. Before, a recovered error stayed on
screen and a cut-off reply had no marker.

**Affects:** people who use the terminal UI.

**What to do:** Nothing.

### An approval prompt shows what the request asks for, and every file a patch changes

The terminal UI and Mini used to fill an approval prompt from the input of the tool call that was running. A Code Mode
`execute` call that fetches a URL, a `workflow` call that starts an agent and a patch all ask under that running call,
whose own input can name a different URL, agent or file from the one asked about. The prompt now uses the call's input
only when that call is the tool that asks, and otherwise shows the request's own URL, agent or file. A patch that
changes several files used to be shown as an edit of its first file, with only that file's diff. Its prompt now names
every file in the title, the old name of a moved file included, and shows each file's diff under its path.

**Affects:** people who approve edits made with the Patch tool, which some models get in place of Edit and Write, and
approvals for Code Mode fetches and workflow agents, in the terminal UI and Mini.

**What to do:** Nothing.

### `--mcp-config` and `--agents` add MCP servers and agents for one run

`orb`, `orb run` and `orb -p` take `--mcp-config` (repeatable) and `--agents`. Each value is a JSON file or the JSON
itself (comments and trailing commas are allowed). `--mcp-config` takes `{"servers": {"<name>": {"type": "local",
"command": ["<program>"]}}}`, the shape of the `mcp` key, and `--agents` takes a map from agent name to the same fields as
the `agents` key. A relative program or `cwd` in a file means the folder of that file. Another product's `mcpServers` map
is refused with a hint. The values are checked before anything starts, an error names the flag and the path inside the
value, and the merged document may not pass 4 MiB. They layer over `ORBIT_CONFIG_CONTENT`, then `--mcp-config` in order,
then `--agents`. A later value that names a server another value already named replaces it whole (so a new `url` keeps no earlier `headers`, and a new `command` no earlier `environment`), as it does for `lsp`, `formatter`, `references` and `commands` entries; agents still merge by key. An empty or blank `--mcp-config` or `--agents` value is skipped, so a script that passes an unset variable runs.

A run with either flag uses a private server, as `--bare` does, so it starts a little slower and does not run anything on the
background service. The config reaches that server in a file in Orbit's state folder that only your user can open,
which the server deletes when it has read it, and `orb` removes the variable and the folder as soon as the server is up. The environment that `orb` hands to a session no longer carries
`ORBIT_CONFIG_CONTENT` or `ORBIT_CONFIG_CONTENT_FILE`. The flags cannot be combined with `--server`. With `--continue`, `--session` or `--resume`,
the run stops, before the interface starts, when the background service reports that session as running, or when a service is registered and alive
but cannot be asked, because two servers would run it at once; `--fork` is not checked, since a fork never runs the
session it copies, and an `orb` that opens the session list cannot tell, and does not check. A value that starts, after whitespace, with `{`, a `/*` comment, or a `//` comment followed by another line is read as inline JSONC and anything else is a file name (so a one-line `//server/share/mcp.json` is a path); the disk never decides, so a folder that ships a file named after the text you typed cannot replace it (a file whose name starts with `{` is reached as `./{...}`). This replaces the earlier rule that a value was a file whenever a file of that name existed. A relative file name is
taken from the folder you typed it in, also with `orb <directory>`; a relative `{file:...}` inside the value is taken from the folder of the file that holds it, or the folder you typed an inline value in, also when it holds an `{env:NAME}` (a reference that starts with `{env:NAME}` is anchored when NAME holds a relative path, and left to Orbit when it holds an absolute one). Only the session named at start is checked: the session list, restored tabs and `/resume` can still open one the service runs, as with `--standalone`. Rules that `--agents` gives an agent add to the rules
the same agent already has from `ORBIT_CONFIG_CONTENT`. A `ORBIT_CONFIG_CONTENT_FILE` that you set yourself is ignored (a server logs one line)
and never deleted.

**Affects:** scripts and people who want a different set of MCP servers or agents for a single run.

**What to do:** Nothing.

### `--settings` loads a config file or inline JSON for one run

`orb`, `orb -p`, `orb run`, `orb mini`, `orb loop` and `orb debug config` take `--settings <file-or-json>`: a config in
the `orbit.json` shape (comments and trailing commas allowed) that applies to this run only. It ranks in the flag scope,
above project and local config and below managed settings. Within that scope an `ORBIT_CONFIG` file or a `--settings`
file comes first (a `--settings` file takes the place of `ORBIT_CONFIG` for the run), then `ORBIT_CONFIG_CONTENT`, then an
inline `--settings`, then `--mcp-config` and `--agents`. The value is inline JSON when it starts, after whitespace, with
`{` or a comment, and a file name otherwise; the disk never decides. A relative file name is taken from the folder you
typed the command in, and a relative `{file:...}` inside a file is taken from beside that file. The value is checked before
anything starts: a missing file, a folder, a device, a file over 4 MiB, JSON that does not parse, an empty value and a
repeated flag are each refused before anything starts; `-p` and `run` print one line, and the interface, `loop`, `mini`
and `debug config` print the error with a stack trace. A file saved as UTF-16 (Windows PowerShell 5.1 does this for `>`) is refused
with a request to save it as UTF-8; an empty file is accepted, and an inherited `ORBIT_CONFIG` then still applies. Fields that do not fit the config schema are judged by the
server, which logs them and leaves them out (the whole document is dropped only when final validation fails); `orb debug config --settings ...` shows whether it arrived.

A run with `--settings` uses a private server, like `--mcp-config`, so it starts a little slower, runs nothing on the
background service, and cannot be combined with `--server`. With `--continue`, `--session` or `--resume` it stops when the
background service is running that session (pinned for `orb`, `-p` and `loop`). The settings never trust the folder: `--trust` is still what grants that.

A config file that discovery already loaded (the project's own `orbit.json`, a local file or your user config) now loads
once, at its own scope and under its own trust, by real path (a link, a different case and, on Windows, an 8.3 short name count as the same
file), including through `ORBIT_CONFIG` or a `--settings`
that names it. Before, `ORBIT_CONFIG` pointing at a project's file loaded it a second time in the flag scope without the
trust restrictions of an untrusted folder.

**Affects:** people who want settings for a single run, and anyone who set `ORBIT_CONFIG` to a file inside a project.

**What to do:** Nothing. Pass a file or JSON to `--settings`; to give an untrusted project's file full effect, trust the
folder rather than naming its file.

### Terminal bell, idle reminder and a status in the window title

`attention.bell` in the terminal UI's `cli.json` (default off) rings the terminal bell for an attention event while the
terminal is blurred or its focus is unknown, between frames (right after the next frame while an animation keeps the
renderer running). A subagent's permission or form rings it too, since a person must answer; a subagent finishing does
not. `attention.idle_reminder` is a number of seconds (default 60, larger values are capped at 86400, 0 turns it off): once a top-level
session has finished, the reminder "The session has stopped and the next step is yours" comes after that many seconds with no key
pressed, no new run started and no permission or form pending. It is sent only while the terminal reports that it is
blurred (never for a terminal whose focus is unknown), only when notifications, sound or the bell are on, and once per
idle period. The window title was
`OC | <title>`; it is now `Orbit · <title>`, with ` · working` while a session runs and ` · needs input` while a
permission or form waits, including those of its subagents (in Mini, on Linux, as before).

**Affects:** people who match the window title in a terminal multiplexer, window manager rule or script, and people who
have notifications, sound or the bell on, who get the reminder.

**What to do:** Match `Orbit · ` instead of `OC | `. Set `attention.idle_reminder` to 0 to turn the reminder off.

### System notifications for the TUI and Mini, and notices in VS Code

`attention.backend` in `cli.json` chooses where a notification appears. `"terminal"`, the default, asks the terminal
to show it, as before. `"system"` uses the operating system's own notifications (`notify-send` on Linux, Notification
Center on macOS, a toast from Windows PowerShell on Windows) and falls back to the terminal when the program is missing,
exits with an error or runs longer than 10 seconds. `attention.notifications` is still the master switch and still off by
default, and a notification still shows only while the terminal is blurred. The title and the message reach the program
as data, never as part of a script. Mini now honours `attention.notifications`, `attention.backend`, `attention.bell` and
`attention.idle_reminder` exactly as the TUI does, including the reminder after a finished session.

A subagent's permission request or form now notifies like a root session's does. It used to send a sound and a bell
only. A subagent finishing stays silent.

The VS Code extension has a new setting, `orbit.notifications` (on by default). While the Orbit chat is hidden or the
window is in the background, it shows a notice when a permission needs review ("Orbit needs your review") and when a
working period ends ("Orbit finished"), each with an Open button. These are notices inside VS Code, not operating
system notifications.

**Affects:** TUI and Mini users who turn notifications on, people who use subagents with notifications on, and VS Code
users, who get the new notices unless they turn `orbit.notifications` off.

**What to do:** Nothing. Set `"attention": { "backend": "system" }` to use the operating system's notifications, and
`orbit.notifications` to `false` to silence the VS Code notices.

### `orb trust` can trust the folder above a project, and revoke a folder that was deleted

When a file in a folder above the project holds config back, the advice used to be `orb trust <folder>`. That command
opens a location of its own for the folder, and the grant goes to that location's project, which can be another one
(an outer repository, a plain folder in it, and an inner repository: trusting the middle folder trusted the outer
repository and left the middle folder's config off). The refusal, the terminal UI, Mini and `orb trust` now print
`orb trust <folder> --for <location>`, which names both and works from any folder. `--for` trusts the folder only
when the location holds config back for it; for any other folder nothing is trusted. A home directory or a filesystem
root is never offered a command, because it is trusted only for one run (`--trust`) or until Orbit restarts.

`orb trust --revoke <folder>` now ends the stored grant, and what it recorded, of a folder that no longer exists. It
matches the name given or listed by `orb trust --list`, ignoring case on Windows, and says "is not trusted" when none
matches; before, it asked you to create the folder again. The server has a new `POST /api/trust/revoke` route for this.

**Affects:** scripts that parse the advice of `orb trust` or the refusal text, and anyone who revokes a folder they
deleted.

**What to do:** Copy the printed command as it is. Nothing otherwise.

The printed command quotes the folder names: a name with a space, a quote, `$(` or a backtick is wrapped so that no
shell runs it, and a name that no quoting makes safe (a control character, a line break, or on Windows anything PowerShell
or cmd would expand) gets no command, only its escaped name and the way to type it yourself. `orb trust --revoke <folder>`
now ends a folder that is a stored grant by its own name, wherever it is a location: after `orb trust M --for I`, the
revoke it prints removes M and leaves the grant of the repository around it.

### The status line stays blank until the folder is trusted

The status line command used to run as soon as the terminal UI opened, in the folder it was started in, which for a clone can make the command's own programs (`bun`, `git`, `npx`) run code the clone chose. It now runs no command and draws no line while that folder is untrusted, and starts as soon as it is trusted (`/trust` in the terminal UI, or `orb trust`). The command is also given the folder of the session in view as `cwd` and `project_dir`, and runs only while that folder is trusted as well, because a status line that runs `git` there would run the folder's own `core.fsmonitor`.

**Affects:** people with a `status_line` command who open `orb` in a folder they have not trusted.

**What to do:** Trust the folder; nothing changes in folders that are already trusted.

### The status line follows managed hook settings, shows every line, runs quoted commands on Windows and stops with the terminal UI

- Managed `disable_hooks` or `managed_hooks_only` (or the managed file's `hooks.disabled` or `hooks.managed_only`) now stop the status line command, because it stands in for a hook and Orbit has no managed status line. One muted line says why. `GET /api/config/effective` reports `hooks.disabled` and `hooks.managed_only`; a server that does not report them counts as unknown, and the terminal UI does not run the command until it knows.
- The status line draws every non-empty line the command prints, up to ten, one row each. It used to draw the first line only, and nothing when the output began with a blank line.
- On Windows a command that contains a double quote, such as a quoted script path or `echo "a b"`, now runs as typed. It used to fail without a message.
- On Linux and macOS a command still running when the terminal UI exits is stopped with what it started; it used to be left running in its own session.

**Affects:** people with a `status_line` command, in particular under organization-managed hook restrictions and on Windows.

**What to do:** Nothing, unless your script printed several lines and relied on only the first showing.

### The VS Code chat sends the file you have open, and any selected text, as hidden context

Each message you type in the Orbit chat now carries the path of the file you last worked in (a file on disk, not an
untitled buffer or a diff) and, when you have text selected there, the selected lines and up to 2000 characters of the
text. It reaches the model as a hidden message right before yours, marked as editor context and not as an instruction; the
chat shows only a muted line under your message when a selection went with it. A chip above the prompt names the file and
the selected lines before you send; click it to leave them out of that message. A second chip appears when the file has
errors or warnings; it starts off, and clicking it sends a short summary of them (at most 4000 characters) with that
message. After you send, the file chip hides until you open another file or change the selection, and the problems chip
goes off again. The selection is no longer pasted into the text of your message. The Ask, Explain and Fix commands and
starters work as before.

New setting `orbit.context.includeOpenFile` (default `true`) sets whether the file chip starts on. Only your user
settings count; a workspace cannot set it. Nothing checks your read permission rules for the file before its path or
selected text is sent (see FU-M4-35 in the follow-up register).

**Affects:** VS Code users.

**What to do:** Nothing, or set `orbit.context.includeOpenFile` to `false` in your user settings to start with the chip
off.

### Vim keys in the prompt: counts, operators, text objects, registers and an insert label

With `prompt.vim` on, normal mode now understands counts (`3w`, `2dd`, `5x`, up to 10000), the operators `d`, `c` and
`y` with the motions `h j k l w b e W B E 0 ^ $ gg G` (and `gj`, `gk` for display rows), the text objects `iw aw iW aW`
and the inner and around forms of quotes, backticks, `()`, `[]`, `{}` and `<>`, and the commands `dd cc yy D C Y s S x X
r ~ J p P o O i I a A >> <<` and `u`. There is one unnamed register that lives as long as the prompt does and is never
written to disk; `"+` before a yank, delete or paste goes through the system clipboard (`"+p` pastes only a text
clipboard, and CRLF becomes LF). Prompt parts (file and agent mentions, pasted-text summaries, images) are never cut in
half by a motion or an operator. One `u` undoes one whole command, such as `3dd`.

In insert mode a muted `-- INSERT --` label starts the row under the prompt; normal mode shows no label and uses the
block cursor. Escape in insert mode no longer moves the cursor left when it is at the start of a line. Escape in normal
mode clears a half-typed command and still reaches the interrupt of a running session; Enter submits from either mode;
the arrow keys act as `h j k l` while a count or operator is pending. If you set no `cursor` and use `prompt.vim`, the
insert cursor is a line (before, switching back to insert mode failed). The status line command is run again when the
vim mode or the configured output style changes.

In a few places Orbit follows Vim's documented behaviour: `d$`/`D`/`C` (they stop at the line break), the linewise
operators (`dj`, `dk`, `dG`, `dgg` take whole lines), `d0`, counted `x`, `r` and `~` (they stay on the line), `dw` at the
end of a line, `cw` on the last letter of a word, and `a` at the end of a line.

**Affects:** people who set `prompt.vim` to `true`, and status line commands that show the vim mode or output style.

**What to do:** Nothing.

### Vim keys in the prompt: visual mode, `.`, finds and `%`

With `prompt.vim` on, normal mode gains four things.

- **Visual mode.** `v` starts a characterwise selection and `V` a linewise one; the same letter leaves, the other letter
  switches. Move the head with the normal motions, the finds, `%`, the arrow keys (also with Shift) and Backspace, which
  moves the head left and deletes nothing; Delete, Home and End do nothing. `o` swaps the ends. `d`, `c` and `y` act on
  the selection, and `>` and `<` shift every line it touches (a count before them is the number of levels). `"+` before
  an operator uses the system clipboard. Escape leaves and is not passed on, so it does not interrupt a running session;
  the next Escape does. Enter submits and ends the selection. Other keys (`p x s r ~ J u i a`, `gv`) do nothing in
  visual mode yet, so `viw` ignores the `i` and moves the head one word. A Ctrl, Alt or Super chord (Ctrl+D,
  Ctrl+W, Ctrl+Z, Alt+F and so on) ends the selection and then does what it does elsewhere, from a plain cursor, so
  Ctrl+V ends it and pastes. The row under the prompt shows `-- VISUAL --` or `-- VISUAL LINE --`. The selection is
  drawn with the editor's own selection colour.
- **Finds.** `f`, `F`, `t` and `T` take the next key as the character to look for (a digit, a space and an emoji
  included), with a count for the Nth one; `;` repeats the last find and `,` runs it the other way. `df-`, `ct,` and `yF.`
  work as operators. Parts such as file mentions never match and are never split.
- **`%`** jumps to the partner of the first `( ) [ ] { }` from the cursor to the end of its line, and `d%`, `c%` and
  `y%` act on the span. A count before `%` does nothing.
- **`.`** repeats the last change: an operator with a motion, object or find, `dd`, `x`, `r`, `~`, `>>`, `J`, `o`, a
  visual operator, or the text you typed in insert mode. It is kept in memory only. `2dd` then `.` deletes two more lines.

In these places Orbit departs from Vim: text typed after `cw` or `o` replaces
that command for `.` (so `.` inserts the text and does not change a word), a yank is repeated too, a count typed before
`.` is dropped, `;` after a `t` whose target is next to the cursor stays put, `dF-` and `dT-` include the character under
the cursor, and finds cross line breaks. The record of typed text starts again when a prompt is sent or its text is
replaced, so `.` never re-types a sent prompt.

The status line command's `vim_mode` is now also `visual` and `visual_line`.

**Affects:** people who set `prompt.vim` to `true`, and status line commands that read `vim_mode`.

**What to do:** Nothing. A status line script that expects only `insert` and `normal` should accept the two new values.

### `orb flow clean` finds a run by the repository's real path and leaves a linked run folder alone

`orb flow clean` used to match the worktrees that git lists against the run's folder as you spelled the repository's
path, so on Windows a path with other case, or with the 8.3 short name of one of its folders (a temporary folder under
`C:\Users\RUNNER~1`, say), found nothing: the run's worktree stayed and deleting its branch failed. It now takes the
repository by its real path. The run's folder is named under that path and is not itself resolved, and when
`.orbit`, `.orbit/worktrees` or the run's folder is a link or a junction, the command removes nothing for that run, not
even its branches, and prints one line naming the link. Before, such a link could lead clean to a folder outside
`.orbit/worktrees` and have it remove a worktree of yours there, with work you had not committed.

**Affects:** people who run `orb flow clean` from a path spelled with other case or a short name, and repositories in
which one of those folders is a link.

**What to do:** nothing. If clean names a link, remove the link and run it again.

### A rewind picker in the terminal UI, and Rewind in the message dialog

`/rewind` (also `/checkpoint`) opens a picker that lists your prompts, oldest first, each with the files its own file
tools changed (`<name> +A -D` or `N files +A -D`), and a `(current)` row. A command you ran with `!` is a row too, drawn
as `! <command>` without a file line; it offers only `Conversation only`, which puts the command back in the input in
shell mode, because the server keeps no checkpoint for a shell command. To undo a command's file edits, use `Code only`
on the row of the prompt after it. Sending the put-back command commits the staged rewind first, as sending a prompt
does, so the command and its output stay in the conversation. Choosing a prompt asks the server what a code rewind would change on disk now and offers
`Code and conversation`, `Conversation only` and `Code only` when at least one file would change, or only
`Conversation only` otherwise; `Do nothing` goes back. The server answers that question only for a session that is not
running, so choosing a prompt while the session runs interrupts it and waits for it first. Every option also interrupts
the session and waits for it before acting. A conversation rewind is staged as `/undo` stages one, so `/redo` brings it
back until your next prompt, and puts the prompt back in the input; `Code only` puts the files back at once, with no
redo, and leaves the input alone. While a chosen rewind runs the picker shows `Rewinding…` and Esc does nothing; a
refused rewind keeps the picker open with a line naming what failed. If the picker was closed another way meanwhile
(ctrl+c or a click outside it), a refusal is shown as a notice instead. A prompt you queued while the session ran stays
queued through the rewind; steering it, or sending a new prompt, commits the rewind first, so it runs in the rewound
conversation.

The list moves with the dialog keys every picker uses (up and down, ctrl+p and ctrl+n, Home and End, Enter to choose),
so keys you set for `dialog.select.prev`, `next`, `home`, `end` and `submit` apply to it too, and also with j and k.
Ctrl, shift or alt with up, or shift+k, selects the oldest prompt; the same with down, or shift+j, selects `(current)`.
The list stops at its first and last rows, and page up and page down do nothing in it. Every row is three lines tall,
so the list does not move when the file lines arrive. `n` closes the list, the `This conversation has no prompt to
return to.` picker and the error line, as Esc does; Enter does nothing when there is nothing to rewind.

The list follows the conversation while it is open, with one `(current)` row, always last. The highlight keeps its
place in the list: a prompt or `!` command that arrives while `(current)` is highlighted is highlighted itself, and one
that arrives while an older prompt is highlighted leaves the highlight there. When another client stages or clears a
revert, the rows behind it leave or come back. If the highlighted row leaves, no row is highlighted and Enter does
nothing; down goes to `(current)`, and up steps back one place at a time. A prompt's file line is asked again
when its reply finishes a step, when the next prompt arrives after it, and when the session moves to another folder
(streamed text alone asks nothing). A `!` command run while the reply runs does not end the prompt's range, as the
server's own count does not, so a step the reply finishes after it still asks again. A line that failed to load is asked again once the terminal UI
reconnects to its server. The confirm step keeps the prompt it was opened for; if another client's revert has taken
that prompt out of the conversation, choosing an option sends nothing and shows `Could not rewind: that prompt is no
longer in the conversation.`

The confirm step quotes up to the first four lines of the prompt. Its options wrap: up on the first reaches `Do
nothing`, down on `Do nothing` reaches the first. Page up and page down (`dialog.select.page_up`, `page_down`) go to the
first and the last option, and Home and End do the same. Pressing a digit (also a full-width one) chooses that option
at once without moving the highlight; Enter chooses the highlighted option and marks it with `✓`. While a chosen rewind
runs no key moves the options and none is highlighted. `n` does nothing in the confirm step.

Pressing Esc twice within 800 ms on an empty prompt of an idle session opens the same picker. It opens nothing when the
session shows no message, including when a staged revert has taken back every prompt. While a session runs, Esc keeps
interrupting it as before.

The message dialog's `Revert`, which staged a revert with its files at once, is now `Rewind`. It opens the picker on its
confirm step for that prompt, where `Do nothing` closes the picker instead of going back to the list. When only
replies with nothing in them follow the prompt and no file would change, it rewinds the conversation at once and puts
the prompt back in the input, without asking. While it finds that out (stopping a running session first) the picker
already replaces the dialog and shows `Checking files…`; Esc then gives the rewind up, and a session it stopped stays
stopped. When the answer comes it looks at the conversation again: if another client's revert has taken the prompt
back meanwhile, it sends nothing and shows `Could not rewind: that prompt is no longer in the conversation.`, and if
the reply has gained something, it opens the confirm step instead. A reply that holds only reasoning, is waiting to retry or shows only that
it was interrupted has nothing in it; a reply that failed with an error does not, since the error is drawn, so it opens
the confirm step. Notices, compaction summaries and prompts still waiting to be sent do not count as something after
the prompt; a command run with `!` or a skill does. A prompt still waiting in the inbox (queued or steering) is no row
of the picker, and `Rewind` on it closes the dialog without interrupting the session or changing anything.

Interrupting a prompt (Esc twice while it runs) before its reply holds any text, tool call or error, with nothing typed
and nothing queued, now rewinds the conversation to before that prompt and puts it back in the input; the prompt-history
entry that this submit added is dropped, whatever the prompt held: plain text, a pasted block shown as
`[Pasted ~N lines]`, or a mentioned file or agent. A prompt that repeated the newest entry added none, so nothing is
dropped. Nothing is dropped either for a slash command, whose prompt is the command's text rather than what was typed,
or when this window added another entry after the prompt's, such as a `!` command, and the entry of a `!` command is
never dropped. Entries that other terminal UI windows saved meanwhile stay. Files are not touched.

**Affects:** people who use the terminal UI's message dialog or press Esc on an idle prompt, or interrupt a prompt with
Esc twice before its reply holds anything.

**What to do:** Nothing. Use `Rewind`, then `Code and conversation`, where you used `Revert`.

### A recap when you come back to a session

When the terminal has been unfocused for five minutes, the terminal UI and Mini now ask the server for a short recap of
the session in view: one to three sentences that name the task and the next step. It is drawn as a muted row led by
`※`. A turn that is still running, including one that was already under way when the client opened the session, holds
the request until it ends, whether it succeeds, fails or is stopped, and coming back first cancels it. There is at most one
recap per prompt or `!` command, however many clients ask or however often the terminal loses focus. The recap is
written by the provider's small model, or by `agents.side.model` when you set one, never by the session's own model;
with neither, no recap is made. It sees the last 30 messages, less any assistant replies at their start, so that the
conversation opens on your prompt or on a tool result, with
no system prompt and no tools, so the tool calls and results among them go as text, and it is never sent to a model
afterwards. Only the main conversation is recapped: while a subagent's session is in view, the terminal UI asks for the
recap of the conversation that started it and waits for that conversation's turn to end, and a prompt another
agent wrote does not count as one of yours. A recap you come back during is dropped,
and its estimated cost is still counted, as for a side query that times out. A terminal that does not report focus
never asks, and one that lost focus while the client was still starting begins the wait once the client has started. The server adds the route
`POST /api/session/:sessionID/recap` and the durable event `session.recap.recorded`, and session message lists can
hold a `recap` message, whose text is stored with its control and bidi characters written out, both when the server
writes it and when `orb session import` brings it in from a file. `orb export --sanitize` redacts a recap's text as it does a
prompt's.

**Affects:** people who use the terminal UI or Mini with a provider that has a small model or with `agents.side.model`
set, who see the row and pay for one small call per prompt they step away from, and SDK and API clients that switch on
message or event types.

**What to do:** set `session.recap.after_minutes` in your `cli.json` to another number of minutes, or to 0 to turn
the recap off. A value above 35791 minutes waits 35791 minutes, the longest a timer holds. A project's `cli.json` cannot set it. Clients that switch on message types should skip `recap`.

### Opt-in tool labels and prompt suggestions for stream-json runs

`orb -p` and `orb run` take two new flags, both off unless given and both only with `--input-format stream-json` and
stream-json output. `--tool-labels` asks the side model for a short label after each finished batch of tool calls and
writes it as a `tool_label` line (`messageID`, `toolIDs`, `label`) before the result of that batch's message; a batch
that was interrupted gets none. `--prompt-suggestions` asks the session's own model, with the conversation, what you
might type next after each result that was not interrupted, and writes a `prompt_suggestion` line (`suggestion`). A new
`user`, `interrupt` or `end` line drops a suggestion still being written, and when standard input closes the run waits up
to five seconds for one. Each label and each suggestion is a model call that spends tokens. Without the flags nothing is asked.

The server has two new routes for this, `POST /api/session/:sessionID/assist/label` and
`POST /api/session/:sessionID/assist/suggestion`. They store nothing and send nothing to the session; they answer with
the text, or with `null` and the reason there is none (for a suggestion: a conversation with fewer than two replies, a
failed last reply, a last reply that wrote more than 10,000 uncached tokens, a pending approval or form, Plan mode, a
running session, a subagent's session, or a filter that dropped the text). Both refuse a session whose folder is not
trusted with `UntrustedFolderError`.

**Affects:** programs that drive `orb -p` or `orb run` with stream-json, and SDK callers.

**What to do:** Nothing. Pass the flags to get the lines; escape the text before you print it, as for any model text.

### `/memory` lists and opens instruction files and memory folders

The terminal UI has a `/memory` command. It lists the instruction files the folder loaded, in load order with each
import under the file that imported it, then your own `ORBIT.md` and the project's `AGENTS.md` when they are missing,
and the warnings about the files. While memory is on it also lists the memory folder, the team memory folder (while
`memory.team` is on) and one folder per agent with a memory scope. Choosing a file creates it empty when it is not there
and opens it in `$VISUAL`, `$EDITOR`, or else notepad on Windows or the first of `code`, `vi` and `nano` found on PATH;
choosing a folder makes it and opens it in the system's file manager. A file is never handed to the system's opener. The
first row turns memory on or off by writing `memory.enabled` to your own config. The file you open is focused the next
time, also when it was just created from the user or project row. Rows that open something say they are unavailable
when the server is not on this machine, and when the server cannot list (a folder that is not trusted, an older server)
the dialog closes with its message. The server answers at `GET /api/location/memory` and
`POST /api/location/memory`, both refusing a folder that is not trusted (the `POST` answers 503 when the file or
folder cannot be made), and `PATCH /api/experimental/config` takes
`memory.enabled` (`null` removes it). That `PATCH` now answers only after every folder the server has open has reloaded
its config, so a setting read back right after the write already has the new value; before, it showed the old value
until the file watch caught up, or for good with watching off.

**Affects:** terminal UI users, and SDK callers that read the new routes or the new key.

**What to do:** Nothing. Set `$VISUAL` or `$EDITOR` to choose the editor `/memory` opens.

### `/context` draws a grid of what fills the window, and `orb run "/context"` prints a report

The terminal UI's `/context` used to estimate the conversation from the messages it had loaded, at four characters a
token, and draw one bar per row. It now asks the server, which counts what the session's next request would carry by
category: the base prompt, tools outside MCP, MCP tool schemas, agent definitions, instructions, skill listings and the
conversation, with the reserve kept below the window (the auto-compaction reserve, or 3,000 tokens of compaction
headroom with automatic compaction off) and the room left. Tools loaded on demand are counted in no total: the dialog
leaves them out of its legend and its grid, and its MCP tool schemas heading says when some load on demand, while the
report below lists them. The dialog draws a grid
of squares beside a legend (10 by 10, 20 by 10 for a window of a million tokens or more, and 5 by 5 or 5 by 10 below
80 columns), then lists the MCP tool schemas, the agent definitions by scope, the instructions and the skill listings,
then ways to free room: the window is nearly full, one tool's calls and results take a large share, what Read returned
is large, the instructions are large (named by their paths in the session's folder), or automatic compaction is off. Viewing a
subagent's session shows its main session's context. A model whose window is not known gets the rows and the total,
with no grid, percentages or suggestions. A folder that is not trusted, a server older than this client, an answer
that cannot be read and no answer in time each show one line; one entry of the answer that cannot be read, such as a
category from a newer server, is left out with a log line and the rest is shown.

`orb run "/context"` and `orb -p "/context"` used to send the text to the model as a prompt. They now print the same
counts as a Markdown report, with every table (the tools outside MCP, the base prompt parts and the conversation by kind
too), and send nothing to the model. `--format result` and `orb -p --output-format json` print one result line whose
`result` is the report; `orb run --format json` prints one `{"type":"context_usage","sessionID","usage"}` line. `--file`
with `/context` is refused. The run's own session is reported (`--session`, `--continue`, `--resume`, or a new one), a
subagent's session is refused, and the folder must be trusted, as for any run.

The server answers at `GET /api/session/:sessionID/context/usage` (`client.session.contextUsage`). It refuses a folder
that is not trusted with `UntrustedFolderError` (403), a subagent's session with the new `MainSessionOnlyError` (409,
naming the parent), an unknown agent with `AgentNotFoundError` (404), and a model that does not resolve or an
instruction source that cannot be read with `ServiceUnavailableError` (503, `service` `model` or `instructions`). It
records nothing and asks no model.

**Affects:** terminal UI users, scripts that ran `orb run "/context"` or `orb -p "/context"` and read the model's answer,
and SDK callers.

**What to do:** Nothing, unless a script relied on `/context` reaching the model; send other text for that.

### `/cost` covers the whole session and its subagents, and `orb run "/cost"` prints it

The terminal UI's `/cost` (and `/usage`) used to total the responses its client had loaded, and said that the breakdown
covered only the newest ones when older history was not loaded. It now asks the server, which sums the session and every
subagent from stored rows, so the figures no longer depend on how much history was loaded. The dialog shows the total
amount spent (cents above $0.50, four places below it, and "unknown" when no price is known), the subagents' share, the
time the providers spent answering, the elapsed time, the lines the edit tools changed, then one row per provider and
model with its cost and its tokens in, out, read from the cache and written to it (and reasoning when there are any). Spend that no row
explains (responses a rewind removed, and usage records written before this version) shows as Other, so the total stays
exact. Titles, side requests, discarded attempts and every compaction call (including one that failed or was cancelled) now
record the model they used and appear under it; a session whose compactions all predate this version counts them from their messages, and once it compacts again the earlier compactions' spend shows as Other. A
session with no model response yet shows a line of zero usage. Each row names its provider beside the model.

Lines changed are counted from this version on, from the per-file counts of every finished Edit, Write and Patch
(NotebookEdit does not count). A session from before this version shows no lines changed row; a new session and a fork
start at zero, and a session that was never counted stays uncounted.

`orb run "/cost"` and `orb -p "/cost"` (and `/usage`) used to send the text to the model. They now print the same block
of lines and send nothing to the model. `--format result` and `orb -p --output-format json` print one result line whose
`result` is the block; `orb run --format json` prints one `{"type":"cost","sessionID","cost"}` line. `--file` with
`/cost` is refused. The block reads the session's model catalog, so a model listed without a price reads "unknown" there
as in the dialog (if the catalog cannot be read, one line says so and a recorded $0 stays $0). Token figures are compact (`in 1.2K`), as in the dialog, and a session with no usage prints one `Tokens:` line without the `Per model:` heading. An unknown session or a server older than this client ends the run with exit code 1 and its message.

The server answers at `GET /api/session/:sessionID/cost` (`client.session.cost`), reading stored rows only: it needs no
trusted folder and answers an unknown session with `SessionNotFoundError` (404). `session.usage.recorded` and
`session.side_query.recorded` events gain an optional `model`, and the database gains the columns behind it (a
migration runs on first start).

**Affects:** terminal UI users, scripts that ran `orb run "/cost"` or `orb -p "/cost"` and read the model's answer, SDK
callers, and anyone who reads the usage events.

**What to do:** Nothing, unless a script relied on `/cost` or `/usage` reaching the model; send other text for that.

### The context figure counts what the prompt held, without the response's output

The context figure in the terminal UI's footer, the sidebar, the prompt, Mini's footer and the payload the terminal UI
hands a status-line command (`context.used` and `context.percent`) added the newest response's output and reasoning
tokens to its prompt. It now counts input, cache read and cache write only, the same figure `/context` shows: the
response's own output is not in the window until the next request carries it. The figure and its percentage read lower
than before after a long answer.

**Affects:** terminal UI and Mini users who watch the context figure, and authors of status-line scripts that read
`context.used` or `context.percent`.

**What to do:** Nothing.

### Prompt suggestions in the terminal UI and Mini

`cli.json` takes `prompt.suggestions`, off unless set to `true`, and the settings dialog has a "Prompt suggestions" row
under Input that writes it. With it on, the terminal UI and Mini ask the server what you might type next whenever a
turn of the session in view ends well after the model replied in it (not after a failed or stopped turn, not after a
subagent's, and not after a busy period with no model reply, such as a `/compact` or a redo), and draw the
answer dimmed in the empty prompt, cut to the row. In the terminal UI, a turn of the main session that ends while one
of its subagents' sessions is in view is asked about too, and its answer is drawn when you go back to the main
session. Tab or the Right arrow puts it in the input, with the cursor at its end; only these two keys take a
suggestion that starts with `!` into shell mode, with the command after it. Enter sends it as a prompt, unless it was
cut, in which case Enter puts the whole text in the input first; either way a leading `!` stays part of the prompt
text, so Enter never runs a suggestion as a shell command. A suggestion that is a slash command on its own, such as
`/help`, runs that command as typing it would. In the terminal UI, a row too narrow to draw even the first character
of a suggestion draws none and no key takes it, and while another pane has the keys it is not drawn and no key takes
it; it is drawn again when the prompt has them back. Model text is drawn and sent with its control and format
characters written out, so what you see is what is sent. Typing hides it and cancels an ask still out; erasing the input shows it
again; sending a prompt, running a slash command from the list, a turn starting in the session or, in the terminal UI,
rewinding its conversation ends it. An answer that comes while you are typing or while a
turn runs is dropped. The terminal UI asks nothing while the session's folder is not trusted. Mini checks only the
folder it starts in; for a session of another folder (`orb mini -s`) it sends the ask, and the server refuses it while
that folder is not trusted, before any model call. A refusal, a failure or an older server draws nothing. A project's `cli.json` cannot set the key.

**Affects:** terminal UI and Mini users who turn it on, who pay for one call on the session's own model, with the
conversation, after each turn.

**What to do:** Nothing. Set `prompt.suggestions` to `true` in your `cli.json`, or use the settings row, to turn it on.

### VS Code reviews Edit and Write approvals in the editor, and each prompt can show and restore its changes

When the Orbit chat in VS Code gets an Edit or Write approval, the diff now opens beside the chat on its own, with the
file as it is on the left and the proposal on the right, which you can edit. Saving (or the tab's Accept button)
approves your version once; closing the tab approves the proposal as it stands; the tab's Reject button declines. The
card keeps its buttons, and the first answer from anywhere wins; the tab then closes. Tabs that Orbit closes itself
answer nothing: when the question is answered elsewhere, when you send a new prompt, start a New Session or pick a
session from history (every Orbit tab closes then, and the question stays waiting on its card), and when the window
closes. The card says to answer in the editor only while its review tab is open: once Orbit closes that tab, or you
close it and the service refuses or does not take the answer in time, the card goes back to its buttons alone. Only
the answered question's tabs close; the review tabs of other questions stay open and still
answer. When the question is answered, a new prompt is sent or the window closes while its tab is still opening, no tab
opens. "Open diff" on a question that is open for review brings its tab forward and opens no second one. Moving
the tab to another editor group or window answers nothing either. Before, "Open diff"
showed a read-only diff and only the card could answer. When the question is answered elsewhere while the tab holds
unsaved edits, the tab closes without asking whether to save them, and those edits are not sent. The tab's title names
the file; the documents in it are called `proposal` with the file's extension.

Only a save you make answers. With `files.autoSave` on, VS Code's own save after a delay or when the editor loses focus
keeps your edits in the tab and sends nothing: save with Ctrl+S or press Accept to approve them. Closing the tab still
approves the proposal as the agent wrote it, without your auto-saved edits. If the service does not answer a save in
time, the note says so and points to the card, which shows whether the question is still waiting.

Other questions with files (Patch, a move, several files, a notebook) open as a read-only preview from the card's "Open
diff", as before, and so does every question from an Orbit service older than the edited reply. A file is opened only
when it is really inside the session's folder and inside one of the window's folders: a file elsewhere, behind a link
that leads out, or on a share is shown on the card only, with a note. When the file changed since the agent read it,
nothing opens and the warning no longer names the file.

Each message you send gets two links once the service has taken it: "View changes" opens one multi-file diff of what
that prompt changed with the file tools, and "Restore files" asks for confirmation, with the number of files and lines,
before it puts them back as they were before the prompt. Neither works in a folder that is not trusted. When the
service cannot list one prompt's changes (for example a prompt that moved into a worktree), the chat gives the
service's reason; when it does not answer within ten seconds, the chat says so. A background service older than this
release cannot list one prompt alone: it ignores the request to and lists the whole turn's changes under the same
title. Run `orb service restart` after upgrading so that the service is the new one.

**Affects:** VS Code users of the Orbit chat.

**What to do:** Nothing. To keep using only the card, close the review tab with the card's buttons instead: closing the
tab itself approves the proposal.

### The terminal UI opens Edit and Write approvals in VS Code's diff

When the terminal UI is linked to VS Code through Orbit's bridge, an Edit or Write approval of one file now opens its
diff in the editor, beside the file you work in, and the terminal shows a short prompt instead of the diff: which editor
it opened in, the file's name and the usual options. While Always allow is focused, the short prompt says what it
grants, as the full dialog does. Saving the right-hand side approves your version once, closing the
tab approves the proposal as it stands, and the tab's Reject button declines. Answering in the terminal still works and
closes the tab. Once you answer, the short prompt stays until the server takes the answer; when the server refuses it,
the full dialog comes back with the server's reason. In VS Code's own terminal the prompt also asks you to save in the editor to answer. When VS Code cannot
open the diff (the file is not inside the session's folder and one of the window's folders, it changed since the agent
read it, it is too large to send, or VS Code fails to open the tab), when Orbit closes the tab itself, or when the link
drops, the full dialog comes back in the terminal. Sending a prompt or a command closes every Orbit diff tab in the
window; a `!` command does not. Before, the diff was shown only in the terminal.

It does not open for a Patch, a notebook, several files, a folder that is not trusted, or a VS Code extension or
terminal UI from before this release; those keep the full dialog. To keep every diff in the terminal, set
`"diffs": { "tool": "terminal" }` in `cli.json`, or choose Diff tool in `/config`, which lists it while an editor is
linked.

The approval of an Edit or Write whose file is reached through a link now says where the link leads, and whether that
is inside or outside the project, in the full dialog and in the short prompt (see "Every approval of a file change says
where a link leads" under Permissions).

**Affects:** terminal UI users running in a VS Code window with the Orbit extension, and scripts that read Edit and
Write permission requests (a file entry may now carry `link`).

**What to do:** Nothing. Update the VS Code extension and the terminal UI together to get the editor review; either one
alone keeps working as before.

### A slash command's prompt is shown as the command you ran

A prompt you gave as a slash command, such as `/review src/a.ts`, was shown everywhere as the command's expansion, the
prompt text the model reads. The terminal UI now shows it as you typed it, `/review src/a.ts`, on the rewind picker's row
and in its quote, in the transcript and its Markdown copy (`/copy`, and `/export` as Markdown), the queue dock, the
timeline and the fork list, and every place that puts a prompt
back in the input (a rewind, an interrupt before the reply, undoing a queued prompt, a fork, Mini) gives back
`/review src/a.ts`, or `/review ` for a command run with no arguments, so sending it runs the command again. The model
still reads the expansion. A skill activated for the session through the API is a row of the rewind picker too, drawn
`/<name>`; its rewind offers only the conversation and puts `/<name> ` back in the input. The terminal UI has no slash
command for a skill, so sending that text sends it as a prompt.

The server records the command on the prompt it admits: the user message and the inbox item have an optional
`command: { name, arguments }`. A prompt sent through `session.prompt` cannot set it, and the prompt a subagent command
gives its child has none. A sanitized export redacts the command's name and its arguments, as it redacts the text and a
skill's name.

**Affects:** terminal UI and Mini users who run slash commands, and SDK or HTTP clients that read user messages or inbox
items.

**What to do:** Nothing. A client that shows a user message may show `command` the same way.

### Over ACP, text a model or a file chose reads as it is in titles and content

An editor that renders an ACP call's content, and some that render its title, as Markdown could draw a link, an image or
a heading out of what a model or a repository wrote: the description or command that titles a question about an outside
folder, a fetch's URL, a search's pattern or query, an MCP call's arguments, a shell call's command, a call's name, and
a subagent's title in front of its calls. Each of these is now written so Markdown shows it as it is, as paths already
were: on one line, unchanged where Markdown draws it letter for letter, and otherwise in a code span. A URL is always in
a code span, since Markdown would make it a link. Nothing is cut but a subagent's title.

What a tool gave back goes in a call's content the same way: the text of a file a Read opened, another tool's output and
the text of an error are sent as they are when they are one line that Markdown leaves alone, and otherwise in a fenced
code block whose fence no line of them can close, so they keep their lines.

**Affects:** ACP editors, and anything that matches an ACP call's title or reads its content.

**What to do:** Nothing, unless something matches such a title exactly: allow for the backticks of a code span, or match
on the call's `rawInput`. Something that reads a call's text content should allow for the fence around it, or read the
call's `rawOutput`.

### Trusting or untrusting a folder answers once its plugins have changed

Trusting a folder (the TUI's trust dialog, `orb trust`, `--trust`, VS Code, or `location.trust.update`) read the
folder's config before it answered, but the providers, agents and commands of the folder come from plugins that start
again a moment later. A client that listed models right after the grant, as `orb doctor --probe --trust` does, could
get the list of before the grant. The answer now comes once the plugins that are already on the machine have started.
A plugin package the folder names that still has to be installed does not hold the answer: it starts when its install
finishes, as at startup. A revoke, a second grant or a model list that comes while that install still runs is answered
without waiting for it either, and an install that a revoke leaves with nothing to bring is stopped.

The TUI's trust dialog closes on that answer. It used to close as soon as a read of the folder's status said trusted,
which the server's `trust.updated` event brings before the grant answers, so it could close while the folder's plugins
were still starting. Trusting the folder somewhere else, with `orb trust` or in another client, still closes it at once
when no grant of its own is waiting.

Ending trust works the same way. `location.trust.update` with `trust: false` and `orb trust --revoke` (the
`trust.revoke` route) used to answer while the folder's provider, plugins and commands were still active. They now read
the config again and stop the folder's plugins before they answer.

The model list and the default model of a folder (`model.list`, `model.default`) also wait for the plugins that are on
the machine to start now, as its agents and commands already did, so the first list after a folder is opened holds its
providers. A package that still has to be installed does not hold the list. An editor's first ACP session in a busy
machine no longer fails because the models were not listed yet.

**Affects:** clients and scripts that trust or untrust a folder and then list or use its models, agents or commands.

**What to do:** Nothing. A wait or a retry after a grant or a revoke is no longer needed.

### A private server that stops before it is ready says why

When `orb`, `orb acp`, `orb flow` or the TUI started a private server that exited before it was ready, the error said
only "Standalone server exited before reporting readiness". It now names the server's exit code and the end of what it
wrote to stderr, escaped. The server also waits up to five seconds for orbit.db when the previous command's server is
still closing it, where it used to exit at once with "database is locked".

**Affects:** anyone who runs Orbit commands one after another in a script or a test.

**What to do:** Nothing.

### A lock on Windows waits while its folder is still being removed

Orbit serializes some work across processes (the TUI's tabs, config writes, plugin updates) with a lock
folder. On Windows, making that folder could fail with "operation not permitted" right after the previous holder
removed it, and removing it could fail with "resource busy" while another program had a file in it open. Both used to
fail the work at once. A contender now waits for the lock as it would for one that is held, up to the lock's timeout
(five minutes unless the caller sets another), and the holder's release waits up to five seconds for the other handle
before it fails with the original error. Other systems still fail at once.

**Affects:** Windows users who run more than one TUI or client at once.

**What to do:** Nothing. Where a lock is denied for good (an access list), the error now comes at the lock's timeout,
naming the lock, instead of at once.

### Writes of state and config files wait for a reader on Windows

On Windows, replacing a file that another program has open fails until that program lets go of it. The TUI's state
files, the TUI and plugin config files, the background service's config and registration and the VS Code extension's
IDE lock are written by replacing the file, so a write could fail while another TUI or a client was reading it. Such a
write now tries again for up to five seconds, and then fails with the original error.

**Affects:** Windows users who run more than one TUI or client at once.

**What to do:** Nothing.

### On Windows a server keeps watching a config folder after nothing uses it

Orbit watches folders such as a project's `.orbit` and its skills folders for changes. On Windows, ending such a watch
can crash the process in the native watcher Orbit uses (parcel-bundler/watcher#262), so a server on Windows no longer
ends a watch when a folder is closed, its config is read again or its trust changes. It keeps the watch without
reporting what it sees and uses it again the next time that folder is watched. The kept watches end when the server (or
the program that embeds Orbit) shuts down, and a kept watch of a folder that was deleted or moved is dropped when that
path is watched again. While a watch is kept, Windows does not let you rename a folder that contains the watched one,
the same as while the folder is open in a session.

**Affects:** Windows users who rename or move a project folder while the background server that opened it still runs.

**What to do:** Stop the server first (`orb service stop`), or close the program that embeds Orbit, then rename the
folder. Deleting the folder still works while the server runs.

### A slow status line command is no longer cut off after 2 s

The status line used to stop its command 2 s after starting it and keep the old line, so a script that took longer
(for example a cold start on a busy machine) never showed its output until something else ran it again. A run may now
last up to ten minutes, the default time limit of a hook command, and is then stopped with what it started; the next
change or interval runs the command again. When the session, the selection, the vim mode or the command itself
changes, the next run starts 300 ms later as before and first stops the command still running from the earlier change,
together with what it started, and only the newest run's output is drawn. This also holds when the change leaves no
command to run: the folder in view is no longer trusted, managed settings turn hooks off, or `status_line` is removed.
The interval leaves a running command alone while it is still the configured one, and stops it once the command has
been edited or removed. Closing the terminal UI stops it as before. Until it ends or is stopped, a slow command keeps
the last good line. On Windows the stop ends the processes from the last one started back to `cmd.exe`, so on a busy
machine a command line with several steps (`a & b`) can still start its next step while it is being stopped.

On Windows, stopping a status line command or a process Orbit starts through its spawner (including shell commands,
tools and language servers) now does nothing if the process has already ended. Otherwise Orbit holds a handle to the
process until `taskkill` exits so Windows cannot give its ID to another process while `taskkill` is starting. If Orbit
cannot open that handle, it stops only the process it started. When the terminal UI quits or exits with status line
commands running or still being stopped, Orbit ends them all with one `taskkill` and waits up to about 5 seconds
in total before the process exits.
Under Node, Orbit checks that the process has not ended and then runs `taskkill` at once without holding a handle.
The status line already made this check, and the spawner now does too. `taskkill` ends the tree it finds when it runs.
A process the command starts while `taskkill` takes its snapshot, or one whose parent has already ended, can be left
running. For this stop, Orbit uses `kernel32.dll` and `taskkill.exe` from the `System32` folder under `SystemRoot`.
If `SystemRoot` is missing or does not start with a drive letter, a colon and a slash or backslash, Orbit uses
`C:\Windows\System32`. The terminal (pty) uses the same
`kernel32.dll` from that folder to enable Ctrl+C handling in the Windows console.

**Affects:** people with a `status_line` command, in particular one that can take longer than 2 s, and anyone stopping
processes through Orbit on Windows.

**What to do:** Nothing. A script that relied on being stopped after 2 s should end on its own; one that runs for more
than ten minutes is stopped.

### `orb doctor` reports the ripgrep and git that Orbit runs

The `ripgrep` and `git` lines of `orb doctor` used Bun's own program lookup, which differs from the one Orbit uses to
start those programs. They now use Orbit's: a relative `PATH` entry such as `node_modules/.bin` is skipped, a quoted
entry on Windows is read without its quotes, and a ripgrep that is only in Orbit's `bin` folder is reported as found,
with its path, as the search tools use it. Before, the doctor could name a program that Orbit never started, and said
`rg is not on PATH` for a copy in the `bin` folder. `orb flow` also starts git by the full path that this lookup finds,
not by its name.

**Affects:** people who read `orb doctor` output, and those who keep git or ripgrep only in a folder that a relative
`PATH` entry names.

**What to do:** Nothing. If a line now says the program is missing, put it in a folder that an absolute `PATH` entry
names, or, for ripgrep, copy it to the `bin` folder that the message names.

### The log names each program Orbit starts without its arguments

Each program that Orbit starts used to be logged at the default level with all its arguments, which could hold the text
of a shell command that you declined or that never ran, such as the script Orbit hands PowerShell to parse a command.
No line above Debug holds those arguments now, nor the text of a command from your config:

- The line for each program that Orbit starts holds the program, the number of arguments and the folder.
- An error about a program that could not start, timed out or exited with an error names the program and the number of
  its arguments, where it used to hold the whole command line. So the lines for a formatter that fails or a hook that
  fails to run no longer show the command, and neither does any other line that logs such an error.
- The lines for a formatter and a terminal give the number of arguments. Orbit's own start and failure lines (`cli
  starting`, `cli process failed`) no longer carry an `args` field; a `cli arguments` line at Debug holds the arguments.
  The failure line still holds the error that ended the command, and that error can name a value you passed, such as a
  project folder or a session file to import that does not exist.
- A custom command that fails is logged with its name and the kind of failure.

The arguments and the command text are logged at Debug only. A configured OTLP endpoint gets the same lines as the local
log. The same errors also reach you where Orbit shows them, for example when the shell tool cannot start its shell: they
name the shell and the number of its arguments in place of the command line.

**Affects:** people who read the log, or an OTLP collector, for the arguments of started programs or for configured
command text.

**What to do:** set `ORBIT_LOG_LEVEL=DEBUG` to see the arguments again.

### ACP refuses a folder with no model or no primary agent at once

When an editor asked for a new ACP session in a folder that had no enabled model, `orb acp` read the model list again
every 25 ms for up to 5 s and then answered with an internal error. The server now answers the model list once the
folder's plugins are applied, so the first answer is used: `session/new` fails at once with an invalid-params error that
says "No enabled model is configured for this folder", or "No primary agent is available" when every primary agent is
turned off. The refusal is not kept, so a later `session/new` reads again once a model is configured or a provider
package has finished installing.

LM Studio and vLLM used to look for their models in the background, which the 5 s of reading again covered. Like
Ollama, they now count as applied only once their first look has answered, or each of its requests has reached its
1 second limit, so a folder whose only models come from a local LM Studio or vLLM server gets a session on its first
`session/new`. When one of these servers is slow to reply, the first answer in a folder waits for it, up to that limit.

**Affects:** editors that use `orb acp`, and scripts that matched the internal error.

**What to do:** configure a model (or turn a primary agent back on) for the folder, then start the session again.

### `/reload-plugins` is another name for `/reload`

The terminal UI now also accepts `/reload-plugins`. It runs the same command as `/reload`, which reloads the folder's
configuration, plugins included, and answers "Configuration reloaded". Before, the prompt menu showed "No matching
commands" for it. It does not say how many plugins, skills, agents, hooks or MCP servers it loaded.

**Affects:** people who use the terminal UI.

**What to do:** Nothing.

### A refusal for a folder other than the start folder names that folder

When a headless command stops because a folder that is not the one it started in is not trusted, the advice now gives
`orb trust` with that folder, quoted for a shell. That folder is the one of the session that `orb run --session` or
`orb loop -s` names, or the one that `orb session import --directory` names. Before, the advice said a bare
`orb trust`, which trusts the folder the command started in, not the one that was refused. When no quoting makes the
folder's name safe to paste, the advice says to type `orb trust` and the folder, and prints the name only with its
control characters written out. A refusal for the folder the command started in, even when the shell spells it with
`.` or `..` segments, still says a bare `orb trust`. The start folder is compared as the shell spells it, with only those
segments resolved, so a start folder reached through a link, or spelled in another letter case, may get the command that
names the folder instead, which trusts the same folder.

The refusals that every client shows for a folder the server checks now name the folder in the same way: work refused
in a folder that is not trusted, such as a session created in or moved to another folder, a folder an editor opens
through ACP, and the session move tool's refusal of its destination. So do the VS Code chat's notes when its folder,
which is the editor's, is not trusted, and the refusal of a tool call that a PreToolUse hook would judge while the
session's project folder is not trusted, which also still names `/trust` and `--trust`. Before, each said a bare
`orb trust`, which trusts the folder your shell is in. A home directory or a filesystem root that an editor opens
through ACP now gets the refusal that says Orbit never trusts it for good, as the server's own refusal does, instead of
`orb trust`.

A refusal from a server older than workspace trust, and the error when Orbit cannot check whether a folder is trusted,
now write out the control and format characters of the folder's name, as the refusal of a folder that is not trusted
already did. Under `orb run --format json`, `stream-json` or `result` and `orb eval --resume --format json` the error
message holds the name as written out. Before, it held the name with those characters, so a program that printed the
message passed them to the terminal.

**Affects:** people who run a session from a folder other than its own, or import one into another folder, editors
that open a folder through ACP, VS Code users with more than one folder open, clients that show the server's refusal
text, and programs that print the error message of `orb run` or `orb eval` in a JSON format.

**What to do:** Nothing.

### ACP replay names the folder a shell call ran in before the session moved

When an editor loads a session over ACP, a replayed shell call that named no folder of its own used to show the
session's current folder, even when it ran before the session moved. It now shows the folder the session was in when
the call ran, and the folder it moved to for the calls after the move (`packages/cli/test/acp/replay.test.ts`, "replay
gives each call the folder it ran in").

**Affects:** editors that show where a replayed command ran.

**What to do:** Nothing.

### Trusting a folder in the terminal UI holds when the read after the grant fails

When "Trust this folder" was chosen and the server granted it, the terminal UI read the folder's trust again before it
closed the question. A read that failed or took longer than its two seconds, as on a loaded machine, kept the answer
from before the grant, so closing the question counted as leaving: the terminal UI ended with status 1. The grant's own
answer now stands for the folder until a read answers, and only for the folder it was made for
(`packages/tui/test/trust-first.test.ts`, "choosing Trust keeps the terminal UI on the grant's answer when the read
after it fails"; `packages/tui/test/trust-prompt.test.ts`, "a grant that answers after a session's folder came into
view is not taken for that folder").

**Affects:** terminal UI users who trust a folder on a slow or loaded machine.

**What to do:** Nothing.

### Every `orb` command works in the folder it was started in, not the one `PWD` names

`orb -p`, `orb run`, `orb flow`, `orb eval`, `orb doctor`, `orb loop`, a bare `orb trust`, `orb session import`,
`orb mini` and the V1 run bridge now take their folder from the process itself, as the terminal UI already did. Before,
each took it from the `PWD` variable when it was set, so a program that started `orb` with a working folder of its own
but passed on its own `PWD` ran the agent, checked trust and read `-f` files in the wrong project. `PWD` is not read at
all now. A relative `-f` name is read from the start folder too.

When you run Orbit from its source, the `dev` script (and `dev:live`, which runs it) names the folder Bun runs it from,
the repository root, as `ORBIT_DEV_DIRECTORY`, and the source run moves there before anything else. The `dev` script
needs only Bun, so `bun run dev` works from PowerShell and cmd as well as from a POSIX shell. A built `orb` ignores that
variable. The private server and the background service that a source run starts in that folder read neither its
`bunfig.toml` nor its `.env` files.

**Affects:** programs and scripts that start `orb` with a working folder different from the `PWD` they pass, and
people who run Orbit from its source.

**What to do:** Start `orb` in the folder it should work in (the working folder of the process, which is what a shell's
`cd` sets). The `dev` script sets `ORBIT_DEV_DIRECTORY` itself and always works in the repository root, even when the
variable is already set. To run the source in another folder, run `bun run --cwd packages/cli src/index.ts` from the
repository root with `ORBIT_DEV_DIRECTORY` set to that folder's full path.

### `--print` takes no value

`-p` and `--print` are a flag with no value. `--print=<value>` (`--print=false` and `--print=true` included),
`--no-print`, `-p=<value>` and a cluster of short flags that ends in `p=<value>`, such as `-cp=1`, are now a usage error
on a print line wherever they sit on it, also after a first word that names a subcommand (`orb -p run --print=false`):
`orb` prints `--print takes no value` and exits 1 before it starts or connects to any server. With
`--output-format json` or `stream-json` the error comes as the run's error line in that format. Before, `--print=false`
started the terminal UI, any other `--print=<value>` sent a message, and `-p=<value>` was not a print line at all.

**Affects:** scripts that spell print mode with a value.

**What to do:** Write `-p` or `--print` with no value, and leave it out for the terminal UI.

### Files named on the command line must be regular files, and are never waited on

The files that `-f`, the `files` of a stream-json `user` line and a `--json-schema` file name are now read by one
reader. It refuses a network or device spelling (`\\host\share\…`, `\\?\…`, `\\.\…`, which includes a Windows named
pipe) before it opens anything, and on Windows it refuses a local name that a link leads to a share or a device in the
same way, without following the link. It opens the file without waiting (so a FIFO is refused at once instead of
stopping the run until something writes to it), and refuses anything but a regular file. A `--json-schema` file may be
at most 1 MiB; an attachment stays at 10 MiB. A missing schema file is now reported as "was not found" rather than
"does not exist", a file that cannot be opened for another reason as "could not be opened" with the error code, and
each error names the file and the reason, never what the file holds. A bad file in a stream-json `user` line costs
only that line, which gets an error line.

**Affects:** people and scripts that pass a directory, a device, a share path, a link to a share or a device, or a FIFO
to these flags, a schema file over 1 MiB, and programs that match the old error text.

**What to do:** Pass a regular file on a local drive; copy a file from a share first.

### `--add-dir` gives a run another folder to work in

`orb`, `orb -p` and `orb run` take `--add-dir <folder>`: the file tools and the shell work in that folder for this run
without the question about a folder outside the project. Give the flag once for each folder (up to 20); in `orb -p`
the words after the flags are the message, so one flag takes one folder. A relative name, or one that starts with `~`,
is read from the folder you typed the command in. A folder that is not there is skipped without a word; a file is
skipped with one line on standard error that names the folder holding it. A network share or device path, or a name
holding `*`, `?` or, outside Windows, `\`, is a usage error: the run prints one line naming `--add-dir` and exits 1
before any server starts. So is a folder that leads to one, such as a folder on a mapped network drive or, outside
Windows, a link to a folder whose name holds `*`: the run's server would skip it, and every read in it would ask.
The folders are config of a private server started for the run, like `--settings`, so the
flag cannot be combined with `--server`, and a later run, or the same session resumed without the flag, has none of
them. Nothing is written to the session. A folder that is not trusted still stops the run, as before.

**Affects:** people who approve the same outside folder in every run.

**What to do:** Nothing. To keep a folder for every run, add it to `additional_directories` in your own config.

### `--append-system-prompt` adds text to the main agent's system prompt for one run

`orb`, `orb -p` and `orb run` take `--append-system-prompt <text>`, and `--append-system-prompt-file <file>`, which the
help does not list. The text goes at the end of the main agent's system prompt, whatever base prompt is in use, and
replaces an `append_system_prompt` from config; subagents do not get it. It lasts for the run: it is config of a
private server started for the run, so the flags cannot be combined with `--server`, and a later run of the same
session without them does not carry it. Giving both flags is a usage error. The file is read with the reader the other
file flags use: a relative name is read from the folder you typed the command in, UTF-8 and UTF-16 with a byte order
mark are read, a file over 4 MiB is refused, a directory, device, share path or FIFO is refused, and a file that is not
there is reported with the full path it was looked for at. Empty text is ignored. A folder that is not trusted still
stops the run before anything reaches a model.

**Affects:** scripts that add instructions to a run.

**What to do:** Nothing.

### ACP additional directories are the session's own working directories

An ACP client's `additionalDirectories` used to become `external_directory` allow rules on the session, named in its
`orbit.acp.additionalDirectories` metadata. They are now the session's own working directories: `session/new`
creates the session with them, and `session/load`, `session/resume` and `session/fork` replace the session's list with
the request's, which may be empty. A fork starts with none of its source's. A session that an older Orbit gave such
rules loses them, and the metadata key, the first time an ACP client opens it; other rules and metadata stay.
`session/list` lists only the session's own directories, so the key in an imported session file is never listed. Taking
those rules off reads a name in the key only through its links: a name that is a share or a device, or whose links lead to
one, is never opened, and a name that cannot be resolved no longer fails the load or fork. Outside Windows a directory
whose name holds a backslash is refused, as names holding `*` or `?` were.

An additional directory that is a network share or device path (`\\host\share`, `\\.\…`, `\\?\…`, with either
separator), or a local name whose links lead to one, now refuses `session/new`, `session/load`, `session/resume` and
`session/fork` with invalid params (`-32602`) whose `data` names it as `additionalDirectory`, with `reason` `share`,
before anything opens it; it used to fail them with an internal error (`-32603`), or, for an admin share, to be looked
up over the network. The same `data` carries `reason` `relative` for a name that is not absolute and `wildcard` for
one holding `*`, `?` or, outside Windows, `\`, and the same reasons for a directory that really leads to such a place: a
folder on a mapped network drive (`share`) or, outside Windows, a link to a folder whose name holds `*` (`wildcard`).
A directory that is not there (a link that points nowhere too), or that is
a file, refuses them with invalid params (`-32602`, `data.field` `directories`) whose message names it, as the server's
create and `PUT /api/session/:sessionID/directories` refuse it, before the server is asked about it. Nothing is
created, forked or set. A directory that is not there used to fail them with an internal error (`-32603`). The server
still decides the list: when it refuses a `session/fork`'s directories, or setting them fails, the fork it made is
removed and the editor gets the server's refusal (`-32602`, `data.field` `directories`) or the failure; such a fork
used to stay behind without an ID the editor knew.

**Affects:** ACP clients that send `additionalDirectories`, and sessions an older Orbit gave them to.

**What to do:** Nothing. A client that wants a session to keep its directories sends them on every load and resume, and
leaves out a folder that is gone.

### A session's working directories can be set over HTTP and the SDK

`PUT /api/session/:sessionID/directories` (`session.directories.set` in the SDK) replaces a session's own working
directories with `{ "directories": [...] }` and answers 204. A subagent's ID sets its top-level session's list. The
session's folder must be trusted (403 `UntrustedFolderError`), and an entry that is not a folder that is there, that is
a network share or device path or a local name whose links lead to one, or whose name holds `*`, `?` or, outside
Windows, `\`, refuses the whole list with a 400 `InvalidRequestError` whose `field` is `directories` and whose message
names the entry; nothing is written and nothing opens the entry. `POST /api/session` takes the same `directories` and writes them with the
session, so its first prompt already works in them; a create with `parentID` and `directories` is a 400, and a bad
entry creates nothing. A folder question that is waiting when a `PUT` adds its folder is answered once, as allowed, and
the tool runs; a reply sent to it after that finds nothing (404).

**Affects:** SDK and HTTP callers.

**What to do:** Nothing.

### The VS Code chat chooses a permission mode, and Build/Plan is gone

The Build/Plan button beside the model picker is now a menu of permission modes: Ask first, Accept edits, Plan, Skip all
prompts and Don't ask, in that order, with the current one checked. It lists only the modes the server offers the
session. Choosing one asks the server, and the button changes only when the server answers: a mode the server refuses
leaves the button where it was and adds one note to the chat with the server's reason. Before the chat has a session the
button shows the mode a new session starts in here: your config's `permission_mode` (or a trusted project's) as the
service resolves it, else Ask first, and nothing until the service has said, after New chat too. Before the first
message the menu of a current service offers what the service says a new session here can use: every mode but Auto,
with Skip all prompts only when the service says it is available here and as described below. A mode chosen before the
chat has a session goes with the request that creates it, and its tooltip says the service has not confirmed it yet; if
the server refuses it there, that message is not sent, the note names the mode, says why and repeats the message so you
can send it again, and the menu goes back to the mode a new session starts in. A mode chosen while that request is on
its way is set once the session exists. If the new session does not start in the mode the button showed, the message is
not sent: one note names that mode, or says the mode had not been read when the button showed none, and repeats the
message, with the mode that sending it again runs it in when the server named one. The one
exception is Ask first chosen before the session, which every service starts the session in. If your config's
`permission_mode` could not be used, so the new session started in Ask first, the chat says why once. The button follows
a change of mode made anywhere, such as in the terminal UI or by entering plan. Skip all prompts and Don't ask are drawn
in the error colour while they are on. A session opened from history shows "Reading mode…" until the server names its
mode. If that read, a later read or the session's history fails, the button says the mode was not read, and clicking it
reads the mode again, and loads the history again when that is what failed. A mode change the server does not answer in
time is one note saying so, and the button shows the mode the server reports afterwards. A permission card asked in a
mode other than Ask first names that mode on a muted line ("Asked in Plan"). Plan is a mode now: choosing it switches
the session to the plan agent, and leaving it switches back to build.

Against an Orbit service older than the permission modes, which does not say which mode a new session starts in, the
menu offers Ask first and Plan, before the first message and once the session exists, as the Build/Plan button did:
Plan switches the session to the plan agent and Ask first to build, whether you choose it before the first message or
later. Any other mode is one note saying the service does not support permission modes, and nothing changes; a first
message that waited on such a mode is not sent, and sending it again runs it in Ask first. Against a service older than
workspace trust the button is disabled and says that the server cannot change permission modes.

New setting `orbit.allowDangerouslySkipPermissions` (default `false`) makes Skip all prompts available to the sessions
the chat starts where the service says that mode is available, and is sent when you choose it. Where the service says
it is not (your organization's managed settings, a `permission.mode` policy or a server running as root turned it off),
the menu does not offer it and the chat does not ask for it, whatever the setting. The chat asks for it only once it has
read the mode a new session starts in, so a message sent while the button still reads "Reading mode…" starts a session
that is never offered Skip all prompts, even with the setting on. While the setting is off the chat never asks for that
mode to be available, and chooses it only when your config's `permission_mode` starts the chat in it, including when
you choose it back from the menu after choosing another mode; such a session starts in it, and is offered it (unless
your organization turned it off). A session started while the setting was on keeps it. Before the chat has a session the menu follows a change of the
setting at once, and turning it off drops a Skip all prompts you had chosen. Only your user settings count; a workspace
cannot set it. Your organization's managed settings can still turn the mode off.

**Affects:** VS Code users.

**What to do:** Use the menu where the Build/Plan button was. Set `orbit.allowDangerouslySkipPermissions` to `true` in
your user settings only if you want to be able to run sessions without any permission prompt.

### VS Code's terminal and Runs view use the chat's folder, and only your user settings can silence notices

In a workspace with more than one folder, **Orbit: Open Terminal** and the Runs view used the folder of the file in the
editor, which could be another folder than the one the chat works in and whose trust it asked about. Once the chat has
connected they now use the chat's folder, and the Runs view names it beside its title, by its whole path when another
folder of the workspace has the same name. Opening the terminal and every Runs view action (resume, watch, clean,
approve and reject) connect to the Orbit service first, as the chat does, and ask whether to trust that folder when it
is not trusted and you have not answered "Not now"; if it stays untrusted, nothing opens and a message names the folder
and how to trust it (`orb trust` and the folder). A service older than workspace trust is refused with the advice to
run `orb service restart`.

The Runs view itself asks nothing and starts no connection. Until the chat connects it lists the folder of the file in
view through `orb flow ls`, as before, and follows you to another folder. Once the chat has connected, it lists no runs
in a folder that is not trusted and says why in the view, and it does the same when the service cannot say whether the
folder is trusted or `orb` does not start. It lists again by itself when the folder is trusted, the chat connects or you
add, remove or reorder the workspace's folders, and when the service answers or you change `orbit.executable` while it
was waiting to say why it lists nothing. A run whose steps cannot be read now shows why as that run's one entry, with
the whole error in its tooltip and the output channel, instead of an error notification, and the view keeps naming its
folder.
With one folder nothing changes but the trust question.

`orbit.notifications` now counts only in your user settings: a workspace's `.vscode/settings.json` can no longer turn
off the notices that say Orbit needs your review or has finished.

**Affects:** VS Code users, most visibly in workspaces of several folders or in folders they have not trusted.

**What to do:** Nothing. If you turned `orbit.notifications` off in a workspace's settings, turn it off in your user
settings instead.

### VS Code keeps a run going through a dropped connection, and draws a retried reply once

When the connection to the Orbit service dropped, the VS Code chat used to stop its spinner as if the run had ended, and
with notifications on it said "Orbit finished" while the run was still going. Now a dropped connection is a line in the
Orbit output channel ("lost the connection to the server; reconnecting") and a line in the chat ("Lost the connection to
Orbit. Reconnecting…") until the chat is connected again. The chat stays busy, and once it is connected again it asks
the service whether the session still runs and updates the spinner from the answer. When that read fails, or answers
with something that is not a list of running sessions, the output channel gets one line and the spinner stays as it was.
Only the event that ends a run says "Orbit finished", so a run that ended while the chat was disconnected stops the
spinner without that notice.

A reply that stopped at the output limit and was asked again with a larger allowance used to show twice: the cut-off draft
and then the whole reply. The chat now takes the whole draft away when the service's output-escalation notice says the
new answer replaces it, live and when you open the session again: its text, its reasoning and its tool cards, such as a
failed card for a tool call whose input the limit cut off. `orb acp` leaves the draft out when a client loads the
session; while the reply is being written, a client still sees the streamed draft, because text sent over ACP cannot be
taken back. A `replaces` in the metadata of any other message, such as one added through the synthetic message route or
by a plugin, hides nothing.

A reply whose stream was cut off and that the service continued in a new message used to show as two pieces of text. The
chat now draws it as one reply, live and when you open the session again, also when you open it while the service
is still continuing the reply, and also when that continuation was itself cut off at the output limit and asked again.
Only a reply whose step failed is continued this way: a message added after a reply that ended starts a new piece of
text.

When you open a session that is still running, the chat used to draw what the service sent while it loaded the history
and then draw the history over it. A reply could show as two pieces, a fragment of it could stay behind, and a draft that
the service replaced meanwhile could stay on screen. Now the chat holds what arrives during the load, draws the history,
and then draws what it held, leaving out what the history already shows. The chat ends up as it would be if you opened
the session again: the same replies, notices and thoughts, with the seconds a thought took counted from when it began,
also when the end of the thought reaches the chat only after the history. A session you leave while it loads draws
nothing.

Permission questions and forms do not wait for the history. The chat draws them as they arrive, for the session and for
its subagents, also while the history loads and after it failed to load. It also reads the questions still waiting for
an answer from the service after every load, whether it succeeded or failed, and after the connection comes back, so a
question asked before you opened the session, or while the chat was disconnected, shows too. A form is asked once.

Loading the history now has the chat's read time limit (two seconds a request). A history that fails to load, or does
not come in time, leaves the session unloaded: the mode button shows "Mode not read ↻", which loads it again, and the
composer says that nothing can be sent until then. A message sent all the same is not sent; the chat shows it in a note
to send again. What the service sends meanwhile is kept, up to 1,000 events, and drawn on top of the history once it
loads.

**Affects:** VS Code users, and ACP clients that load a session.

**What to do:** Nothing.

### Session titles, VS Code notices and the VS Code chat write out control characters

Every session title is now stored on one line, with control and format characters written out as text (`\x1b`,
`\u{202e}`), the way `plain` writes them, whoever names the session: a title given through the API's create and update
routes (and so `orb run --title`, the SDK and ACP), the title model or a plugin's `session.title` hook, the
`session_rename` tool, the child sessions that an Agent call, a workflow agent or a subagent command starts, an imported
session, and a plugin that creates or renames a session. The migration of an older database stores the titles it copies
the same way. Before, each was stored as it came, so an escape sequence or a right-to-left override reached every client
and the session list. Titles already in the database are not changed.

The VS Code extension writes the same characters out in every piece of text it hands VS Code or the chat: a session's
title (in the tab, the side bar and the history list), the model's text and thinking, a tool's output and error, the
line that says what a tool did, the diff a clicked-open tool shows, a workflow's agents, the agent map, the to-do list,
the chat's notes and setup lines, notifications and dialogs (the trust question and the restore question included),
the status bar's model name and tooltips, the Runs view's items, notices, input boxes and the line it shows instead of
runs, review tab titles, the errors that name a review's file and the reason a save of a review was refused, the output
channel, and the forms it asks with VS Code's own pickers and input boxes (the question tool's questions, a plan to
approve, an MCP server's request for input). Text that has lines, such as a dialog's detail, a plan opened beside the
chat or a log line, keeps them, including a CRLF that arrives split across two pieces of a stream. A form field's
description stays in the picker when it fits there on one line of 200 characters, written out; one that does not opens
beside the chat with its lines, however short it is with them. The answer a form sends back is unchanged. A notification also puts a backslash before every `[`, `]`, `(`, `)` and backtick, so it can
no longer show a link or a command link. Ask, Explain and Fix write the file's name and a diagnostic's message and
source out in the prompt.

**Affects:** VS Code users, and anyone who names sessions or reads stored session titles through the API, the CLI or
the terminal UI.

**What to do:** Nothing. A control character in those places now shows as its code, and a bracket, parenthesis or
backtick in a notification shows with a backslash before it. A title given with spaces at either end is stored without
them.

### The VS Code chat sends the problems after the reminder, not inside it

With the problems chip on, the hidden message the VS Code chat sends used to put the file's name and the problem rows
inside the `<system-reminder>` envelope, the block the base prompt calls Orbit's own. Now the envelope holds only the
extension's sentence and the number of problems, and the file's name and the rows follow it in a block labelled
`Problems in <file>`. A diagnostic that quotes the repository's code is now plainly data to the model. The rows, their
order, their 4,000-character limit and their escaping are unchanged. This is a deliberate departure from the
reference, which puts diagnostics in its reminder.

**Affects:** VS Code users who send problems with a message.

**What to do:** Nothing.

### `orb flow` and `orb eval` say in one line why a file on a network share is refused

A workflow or suite file on a network share (`\\host\share\...`, `\\?\UNC\host\share\...`, or a link to either) is still
refused before it is opened, because even checking that it is there connects to the share. The refusal is now one plain
line on stderr, with no colour, that says so and tells you to copy the file to a local folder and run it from there.
Under `orb eval --format json` the same line is on stderr, and the error is also one JSON line on stdout,
`{"type":"error","error":{"type":"share","path":...,"message":...}}`. A workflow file that `orb flow replay --file`
names, and the one that a run in the folder's run store names, which `orb flow resume` and `orb flow replay` read, is
refused the same way. A run store (`.orbit/runs.db`, or its `-wal`, `-shm` or `-journal` file) that leads to a share is
refused the same way by every command that opens it: `orb flow run`, `flow resume`, `flow replay`, `flow ls`,
`flow show`, `flow cost`, `flow trace`, `flow watch`, `flow approve`, `flow clean` and `orb eval`, with that JSON line as
well under `--format json` for `orb flow ls`, `flow show`, `flow cost` and `orb eval`. The exit status is 1. Before,
each of these printed the error with a stack trace, `orb eval --format json` printed no JSON for it, and the message for
a workflow or a suite did not say what to do.

The VS Code Runs view shows that line when it cannot list or read the runs, approve a gate or clean up, and the terminal
UI's Orbit Flow runs dialogs close with it in an error toast, as they do for a run store that cannot be opened at all.

**Affects:** people who keep workflows, suites or a run store on a network share, and programs that read the JSON
output of `orb eval` or `orb flow ls`, `flow show` or `flow cost`.

**What to do:** Copy the workflow or suite to a local folder and run it from there.

### A workflow step's text does not raise the reasoning effort

`orb flow run`, `orb flow resume` and `orb eval` now send the prompt of each node as an agent's prompt, as the workflow
tool already sends its own, so a keyword in it that raises the reasoning effort when a person types it in a session no
longer does. Before, a step whose text held such a keyword ran with the raised effort.

**Affects:** workflows whose step text relied on the keyword.

**What to do:** Nothing, unless a workflow relied on it; such a node can name a model that reasons more in its `model`.

### A workflow's `retry.retryOn` waits for its folder to be trusted

`orb flow run` and `orb flow resume` now count the `retry.retryOn` of an agent or verify node among the fields that
decide what a run spends, because it chooses which failures spend another attempt. A YAML workflow in an untrusted
folder that sets it stops with the usual untrusted-folder message, which lists the field as written, before anything
runs, even in a folder that holds nothing back. Before, such a file ran without a grant. `--trust`, or trusting the
folder, runs it as before.

**Affects:** workflows in untrusted folders that set `retry.retryOn`.

**What to do:** Run the workflow with `--trust`, or trust the folder with `orb trust`.

### `/cost` and `orb stats --cost` say when a cost is estimated

A model the catalog lists without a price is now priced by the server at the default model's rate or at a fixed rate
(see "A model with no price is counted at the default model's rate, and a cost limit no longer refuses it"), so its cost
is an estimate. `/cost` in the terminal UI and `orb run "/cost"` now add "(estimated)" to the total and to that model's
row; a model the catalog prices carries no note (`tui/test/component/dialog-cost.test.tsx`, "cost is marked estimated
for an unpriced model"; `cli/test/run/cost-run.test.ts`, "the cost of a model listed without a price is marked
estimated"). The text of `orb stats --cost` adds "(estimated: a model has no price in the catalog)" to its cost line,
or "(may be estimated: the model catalog could not be read)" when the catalog of the folder it runs in cannot be read
(`cli/test/limits.test.ts`, "cost is marked estimated for an unpriced model in orb stats"; `cli/test/stats.test.ts`,
"stats cost estimate"). A counted model that the catalog does not list at all (one removed from config, or one listed
only in another project's config while `orb stats --all` reads this folder's catalog) is an estimate too, in both
(`tui/test/component/dialog-cost.test.tsx`, "cost is marked estimated for a model the catalog does not list, and may be
without a catalog"; `cli/test/stats-estimate.test.ts`). `/cost` for a session that is not loaded reads no catalog, so
it adds "(may be estimated)" to a cost above $0, as `orb stats` does when it cannot read its catalog (the same dialog
test). The JSON of each gains no field.

`/cost` and `orb run "/cost"` also gain a `Counted tokens` row: the session's tokens as `--max-tokens` counts them, the
input, output, reasoning and cache-write tokens of every model, without the tokens read from the cache, which the
per-model lines still show (`tui/test/component/dialog-cost.test.tsx`, "the dialog shows the counted tokens beside the
breakdown, labelled as what the token limit counts"; `cli/test/run/cost-run.test.ts`, "costText prints every part of a
full summary, and drops the parts a bare one lacks").

**Affects:** people who read `/cost` or `orb stats --cost`, and scripts that match those lines.

**What to do:** Nothing. Give the model a price in its provider config to have its own rate used.

### An error line written to a pipe has no colour codes

`orb run` and `orb -p` with the text format wrote the `Error:` label of a failure in colour wherever stderr went. The
colour is now added only when stderr is a terminal, so a pipe or a file gets the words alone, with no escape sequence in
them (`cli/test/limits.test.ts`, "a fallback model ID with ESC ] 0 BEL is printed escaped").

**Affects:** scripts that read stderr of `orb run` or `orb -p` and stripped the colour codes.

**What to do:** Nothing.

### Prompt history is shared safely between terminal UIs, and a prompt sent at startup is kept

Every terminal UI keeps the prompts you send in one shared history file. Two terminal UIs running at once could lose a
line: forgetting an interrupted prompt rewrote the file from a copy read a moment earlier, so a prompt the other one sent
in between was gone, and a prompt sent before the file had finished loading could be written over by the load. Each
change to the file now holds a lock (in `locks` beside the file) from its read to its write and applies to the file as it
is then, the load comes before any other change, and a write that fails (a reader on Windows holding the file for more
than a few seconds) is made again with the next prompt instead of being dropped. When you quit (quit or `/exit`,
Ctrl+C inside the terminal UI, or a closed terminal's SIGHUP), it waits for the history writes still queued, so a prompt
sent just before you quit is saved. A SIGINT or SIGTERM sent from outside the terminal UI, or a crash, ends it without
that wait, as before this change, so a prompt whose write had not landed is not saved.
It waits at most two seconds for a lock another terminal UI holds; past that it quits anyway, leaves that prompt out of
the history and logs that the history file was locked.

**Affects:** people who run several terminal UIs at once. The lock is taken only by this version and later: a terminal UI
of an older version running beside a new one still writes without it, so its prompt can still be lost from the shared
history as before.

**What to do:** Nothing. Restart older terminal UIs to have every one of them take the lock.

### Pasted file URLs that name a share stay text on every platform

Orbit leaves a pasted file URL in the prompt without checking the share, whether the host appears in the URL's
authority (`file://host/share/x.png`) or in its path (`file:////host/share/x.png` or `file://localhost//host/share/x.png`).
Local file URLs, including those with `localhost` and a local path, still work.

**Affects:** Anyone who pastes image paths into the terminal UI or Mini.

**What to do:** To attach an image from a share you trust, paste its UNC path directly.

### Edit keybindings shows which file opened

The terminal UI used to open the editor without a message. It now shows the path and says whether it created the
file from the template or opened an existing file.

**Affects:** Anyone who runs Edit keybindings.

**What to do:** Nothing.

### One bad value in `cli.json` drops only that setting

An invalid value used to disable every setting in the file. Orbit now skips only the affected top-level setting and
logs its name. For example, an out-of-range `attention.volume` skips `attention` and keeps your theme. You can still
change other settings without overwriting the invalid value.

Orbit also checks each top-level setting separately during migration. An invalid `attention.volume` no longer blocks
the migration of `terminal.copy_on_select` or legacy keybindings. If a setting being migrated is invalid, Orbit
leaves the file unchanged.

When you edit a setting that Orbit skipped, it merges your change with the values on disk. If `attention.volume`
is still out of range, changing `attention.sound` fails and leaves the file untouched. Correcting the volume keeps
your notification and sound pack settings.

**Affects:** Terminal UI and Mini users who configure `cli.json` or `ORBIT_CLI_CONFIG_CONTENT`.

**What to do:** Correct the setting named in the warning to use it again.

### A start in bypass mode shows a warning first, and `--prompt` waits for the session's folder to be trusted

The terminal UI now warns once per start before a start in bypass permissions mode, whatever chose bypass: a flag that
asks for bypass or makes it available (`--dangerously-skip-permissions`, `--yolo`, `--auto`, `--permission-mode bypass`
or `--allow-dangerously-skip-permissions`), a configured `permission_mode` of bypass that a session created from the
home screen starts in (as `config.effective` reports it), or a first session opened with `-s`, `--continue` or
`--resume`'s list that is in bypass or may enter it. Nothing the launch asks for is sent until you answer: no session is
created or forked, no mode is selected and no `--prompt` is sent. A launch that forks (`--fork`) shows the home screen
in the folder of the session it forks, asks there, and forks only after "Yes". When the folder in view is not trusted,
its trust question comes first, then the warning, then the prompt. "No, exit" ends `orb` with status 1 and closing the
warning with Escape ends it with status 0. "Yes, I accept" writes `session.bypass_accepted: true` to your own `cli.json`
and the launch goes on; later starts do not ask again. Only `true` counts as accepted: any other value is ignored on its
own, and the rest of `session` still applies (`packages/tui/test/component/dialog-bypass.test.tsx`;
`packages/cli/test/config.test.ts`, "one bad value drops only its own setting: session.bypass_accepted").

Every start decides this once, in one place, for the view it works in first: a session created from the home screen, the
session `-s`, `--continue` or `--resume`'s list opens, or the session `--fork` forks (a fork starts in default, so only
the flags decide for it). It decides before anything is created, forked, selected or sent, and its answer is one of
three: warn, then go on; go on without asking, because nothing grants bypass; or, when a read it needs fails, send
nothing. Whether a flag can grant bypass is asked of both the folder `orb` started in and the folder that session works
in, and the stricter answer wins. Where the session's folder turns bypass off (the server's settings or its
organization's policy), the server there refuses the flag's request with its notice and no warning shows for it ("a
bypass launch where the server turns bypass off shows no warning and goes on"). Where only the folder `orb` started in
turns it off, the launch drops its request for bypass with a notice that it is turned off where Orbit started, and goes
on with the rest, even when you accepted the warning before. The session's own state still counts there: a session that
is in bypass or holds `allow_bypass` shows the warning. When `-s` names a session that is not found, its fork fails, or
the session cannot be read and its view leaves for the home screen, the launch is decided for the home screen it lands
on. Each door, flag, session state, pair of folder answers and failed read is a cell of
`packages/tui/test/component/dialog-bypass-matrix.test.tsx`, which runs the terminal UI and Mini through the same cells.

The start is decided only once the folder in view is trusted. While a folder is not trusted, the server withholds what
its own config says, its `permission_mode` and any turning off of bypass among it, so `orb` asks the folder's trust
question first and decides once that folder is trusted and the grant has answered: a folder whose own config sets
`permission_mode` to bypass shows the warning after "Trust", before anything is created or sent. A folder left
untrusted with "Not now" decides nothing, so nothing the launch asks for is sent there and no warning shows. A config
reload that the server announces before the first session is created or opened decides the start again, when the
decision read the config (a new session, or flags that ask for bypass). A fork starts in default, so its decision does
not wait for trust; the question about its folder comes on the home screen it shows there. These are the trust cells
of `packages/tui/test/component/dialog-bypass-matrix.test.tsx` (a new session, `-s` and `--continue`, each untrusted
then trusted at the question or refused, with a configured mode of bypass or default and with each flag), and its
rows "a start is decided only once the grant of its folder has answered" and "a config reload before the first create
decides the start again". Mini cannot ask, so a folder that is not trusted ends it with the trust line before anything
is decided.

While the start is being decided, or the warning waits for its answer, the prompt keeps what you type but Enter does not
send it, and Shift+Tab in a session selects nothing ("Enter is held while the mode read of the session -s opens is out",
"Shift+Tab in a session sends nothing while the warning is unsettled"). After "Yes" the held text is sent once the
launch's mode is selected ("held text goes only once the launch's selection is answered"). Text held on the home screen
that a fork passes through is put in the fork's input instead, where Enter sends it, and it takes the place of a
`--prompt` given with the fork ("Enter is held on the home of a bypass fork while the server is asked about bypass").
"No, exit" ends with it unsent. A fork waits for the read of the session it forks, whatever home screen it passes
through ("a --continue --fork launch waits for the read of the session it forks, whatever home it passes through").

When the read that decides whether the warning shows fails or does not answer within 10 seconds, the start sends nothing
and shows "could not read the permission mode" with Retry and Exit; it goes on once a read succeeds and any warning has
been answered; a server without the permission mode routes is read as one that cannot answer. An answer that does not
name a mode `orb` knows, such as an older server's `config.effective` without `permissions`, shows the warning ("a mode
read that fails waits for a retry and sends nothing", and the rows "a home start whose configured mode the client does
not know" and "a first session whose mode state does not decode"). A "Yes" whose write to `cli.json` fails shows the
failure and the launch goes on, and the next start asks again ("a Yes whose write fails shows the failure once and the
launch goes on").

Mini makes the same decision, cell for cell, but cannot show the warning. Without the key it does not start where the
terminal UI would warn and prints one line asking you to accept the warning once in `orb`, with status 1. Where a read
fails or does not answer within 2 seconds, it ends with one line saying it could not read the permission mode. Where
the terminal UI goes on, Mini starts too: where only the folder Mini started in turns bypass off, it now drops the
request for bypass with the same notice and starts, where it used to refuse. Mini checks all of this, and the folder of
the session it opens, before it selects a mode, forks or creates anything (the Mini rows of
`packages/tui/test/component/dialog-bypass-matrix.test.tsx` and `dialog-bypass.test.tsx`).

A `--prompt` given with `-s`, `--continue` or `--fork` used to be sent as soon as the session opened, even when the
session works in a folder that is not trusted and is not the folder `orb` started in, while its trust question was
still opening. It now waits in the input until that folder is trusted. "Not now" leaves it there unsent
(`packages/tui/test/cli/tui/startup-prompt-trust.test.tsx`).

`orb mini -s`, `--continue` and `--fork` used to check only the folder Mini started in. Mini now also checks the folder
the session works in, before the session's mode is selected, it is forked or the terminal is handed over. When that
folder is not trusted it exits with status 1 and names that folder, with `orb trust <folder>` to trust it (or how to
type it, when the name is not safe to print as a command). When both are trusted, Mini's own file walks stop at the
folder the server decided trust for in the session's folder (`packages/tui/test/mini/frontend.trust.test.ts`).

**Affects:** People who start `orb` or `orb mini` in bypass mode, including through a configured `permission_mode`, or
with `--prompt` into a session in another folder.

**What to do:** Answer the warning once in `orb`, or add `"session": { "bypass_accepted": true }` to your own
`cli.json` on a machine where bypass mode is expected, such as a container. Trust the session's folder with
`orb trust <folder>` before starting Mini there.

### The VS Code chat sends the editor's problems with the message, and the read rules decide them

The VS Code chat used to send the problems of the open file as a hidden message of its own, admitted before your
message. No Read rule saw it, so a file your rules deny still had its name and diagnostics sent, and when your message
then failed the problems stayed behind and went with the next one. They now go in the message's own `editor` field, as
the open file and its selection already did, in a new `problems` list (line, column, severity, message, code and
source). The server checks the field's path against your read rules: a file they deny, or a path that names a network
share or a device, sends neither its selection nor its problems. The server writes the problems for the model as the
chat did: Orbit's sentence and the count inside the reminder, then the file and the rows (at most 4,000 characters)
after it. When problems go without a selection, the model is no longer also told that the file is open, since the
problems name it.

The message and its context are now one request, which carries an ID the chat chooses. Once a prompt request that
names its ID reaches the server, the server finishes admitting it, running its `UserPromptSubmit` hooks and waiting for
plugins still being installed, even if the client stops waiting or the connection drops. The same ID sent again waits
for that admission, or gets how it ended: the message it admitted, or, for five minutes after the admission ended, its
refusal or its interruption, whether or not any request was still waiting when it ended. So the hooks run once and the
message is admitted at most once. The server keeps those refusals and interruptions in memory only, the newest 1,000
for each session; once one has expired, or the server has restarted, the same ID is prepared as a new message. When the
server has not answered within 10 seconds, the chat sends the message again under the same ID until the server
answers, and says meanwhile that the message is still being admitted. It then shows the message as sent, or the
server's reason for refusing it. Stop while a message is being admitted interrupts the session, which ends the
admission, and the chat says the message was not sent; only when the server then does not answer in time either does
the chat say it cannot tell whether the message arrived. Interrupting a session through the API also ends any prompt
it is still admitting. A caller that sends a prompt without an ID still ends that prompt's admission when it stops
waiting, as before. The log says "The message was not sent" only when the server refused it.

A prompt whose admission a session interrupt ended, from this chat, another client or the API, now gets a typed
answer: the prompt route answers 409 with a `PromptInterruptedError` (`sessionID`, `messageID` and the sentence "The
session was interrupted before the message was admitted, so it was not sent."), and so does the same ID sent again
while the server keeps that end. It used to answer an empty 503, the answer for a server that is going away, which a
client could take as a reason to retry. A command whose prompt is interrupted that way answers its usual
`CommandExecutionError` with the same sentence. A chat that did not press Stop itself now shows that sentence.

The muted line about the editor context under your message is now drawn from what the server admitted, so a file your
read rules deny, whose context the server drops, gets no line, and the line matches the one drawn when you open the
session from history. Opening a session from history draws that line under each message again, from what the server
stored.

A slash command's prompt delivered while the agent is still working no longer gets the note that says you wrote after
its task had begun, since running a command is not a remark about the task under way.

**Affects:** VS Code users; clients and SDK callers that send or read a prompt's `editor` field (it may now hold
`problems`), or send a prompt with an `id` and then abort the request or interrupt the session; clients and SDK
callers that treat a 503 from the prompt route as a reason to send it again; scripts that steer a command into a
running session.

**What to do:** Nothing. A server older than this ignores `problems`, so update the server with the extension. A
client that handled the prompt route's 503 should handle `PromptInterruptedError` instead; it must not send the
message again under a new ID unless the person asks.

## Permissions

Changes to what Orbit asks about before it acts, and to how rules and saved approvals apply.

### Code Mode `fetch` asks for webfetch permission

The `fetch` that Code Mode scripts call used to run without any permission check. It now asks for `webfetch` permission,
per URL, the same way the `webfetch` tool does, and a policy or rule that denies `webfetch` blocks it too. A request with
a method other than GET or HEAD also asks about `METHOD url`, for example `POST https://example.com/x`. A rule or
approval written for a URL, an origin or a host never allows such a write; a deny written for them still blocks it. Only
`http:` and `https:` URLs work, so `file:` and `data:` URLs now fail before anything is sent, and the URL must be a
string or a `URL` and the method a string. A redirect is asked about too, as the last note in this section describes.

**Affects:** agents that run Code Mode scripts calling `fetch` while `webfetch` is set to ask or deny. With the default
allow-all rules nothing changes, apart from the new limits on what `fetch` accepts and the refusals that the last note
in this section describes.

**What to do:** approve the prompts, or add `webfetch` allow rules for the origins the scripts use, such as
`https://api.example.com/*`. Add a method rule such as `POST https://api.example.com/*` for scripts that write, or allow
`webfetch *` to cover reads and writes alike.

### "Always allow" for a fetch saves the origin

Choosing "Always allow" for a fetch now saves the origin, for example `https://example.com/*`, instead of the bare host
(`example.com`). The origin includes the scheme and the port, so approving `https://example.com` does not approve
`http://example.com` or `https://example.com:8443`. For a write it also saves the method pattern, such as
`POST https://example.com/*`. Rules written for a bare host (`webfetch example.com allow`) and approvals saved that way
earlier keep allowing reads of that host on any scheme and port.

**Affects:** people who approve fetches with "Always allow", and plugins with a `permission.evaluate` hook that read
`aliases`, which is now an object keyed by resource instead of a list.

**What to do:** nothing for saved approvals. Approve an origin again if you need it on another scheme or port, and read
`event.aliases?.[resource]` in plugin hooks.

### Code Mode `fetch` asks again for each redirect and refuses local addresses

`fetch` in a Code Mode script used to follow redirects on its own, so a request to an approved origin could be sent on to
any other host without a second question. Now every redirect is a request of its own. It asks for `webfetch` permission
for the address it names, like the first request, and a decline or a deny stops the chain there. A script follows at most
10 redirects. "Always allow" for an origin covers the redirects inside it, and a "once" approval covers only the request
it was given for.

`fetch` also refuses addresses that are not public, after the permission step and whatever the rules say:

- **Loopback:** 127.0.0.0/8, all of 0.0.0.0/8, which reaches this machine too, and `::` and `::1`.
- **Private networks:** 10/8, 172.16/12, 192.168/16, the shared address space 100.64/10, the benchmarking range
  198.18/15, the IETF protocol assignments 192.0.0.0/24, `fc00::/7`, the deprecated site-local `fec0::/10`, and the
  NAT64 prefix for local use `64:ff9b:1::/48`.
- **Link-local addresses:** 169.254/16 and `fe80::/10`.
- **Cloud metadata addresses:** 169.254.169.254, 100.100.100.200, 168.63.129.16 and 192.0.0.192, and the IPv6 endpoints
  that sit in the unique local range `fc00::/7`: `fd00:ec2::254` (AWS instance metadata), `fd00:ec2::23` (the EKS Pod
  Identity Agent's credentials), `fd20:ce::254` (Compute Engine), `fd00:c1::a9fe:a9fe` (Oracle Cloud Infrastructure),
  `fd00:a9fe:a9fe::1` (the Akamai, formerly Linode, Metadata service) and `fd00:42::42` (the Scaleway metadata API).
  Only these exact addresses are metadata; the rest of `fc00::/7` is a private network.

An IPv6 address that stands for an IPv4 one is refused when that IPv4 address is any of these. The forms that carry one
are the IPv4-mapped (`::ffff:a.b.c.d`), IPv4-compatible and IPv4-translated addresses, NAT64 (`64:ff9b::/96` and
`64:ff9b:1::/48`), 6to4 (`2002::/16`), Teredo (`2001::/32`, whose client address is stored inverted) and ISATAP, so
`[64:ff9b::a9fe:a9fe]` and `[2002:a9fe:a9fe::]` are refused as the metadata address they lead to. An address that a
network translates to IPv4 with a prefix of its own is not recognised. A host name is resolved first, and it is refused
when any address it stands for is one of those; `localhost` and the names under it count as loopback. The script gets an
error that names the address.

The request then goes to the addresses that were checked, and not to the name. Whatever connects to a name resolves it
again, and a name with a time to live of 0 can answer with a public address for the check and with `169.254.169.254`
for the connection (DNS rebinding). A script chooses the method and the headers of its request, so that would reach the
credentials that a cloud serves from its metadata address, such as those of IMDSv2, Compute Engine and Azure. So `fetch`
resolves a name once per request, the program's own and each redirect, and connects to an address from that answer. It
tries the others, in the order they came, only when no connection could be made to the one before, so a name with
several addresses, such as `localhost`, still reaches a server that listens on one of them. The name stays what the
request is for: it is sent in the `Host` header, unless the script sets its own, and with `https:` in the TLS handshake,
where the certificate is checked against the name and not against the address, and it is the name that `response.url`
reports. A host that is an address is connected to as it is. A name that resolves to no address is refused as well, and
so is one whose lookup fails, because there is nothing to check and the connection would resolve the name by itself.
Behind a proxy that `HTTP_PROXY` or `HTTPS_PROXY` names, the proxy is asked to connect to the address and not to the
name, and an entry of `NO_PROXY`, which matches by name, no longer applies to a request for a name.

**Affects:** Code Mode scripts that call `fetch`. One that follows a redirect while `webfetch` is set to ask or deny gets
another prompt. One that calls a server on `localhost`, on a private network or at a link-local address now fails, even
with allow-all rules. One that calls a name that this machine cannot resolve by itself now gets an error that says so,
where it used to send the request on to a proxy that resolved the name, if there was one.

**What to do:** approve the extra prompts, or add `webfetch` allow rules for the origins the redirects lead to. To let
scripts reach local dev servers, set `experimental.allow_local_fetch` to `true` in your own config. It lets `fetch` reach
loopback and private-network addresses and no others, and like the rest of `experimental` it is ignored in the config of
a folder that is not trusted.

### An edit that cannot work fails before it asks you to approve it

The `edit` tool used to ask for your approval before it checked that the text to replace was in the file exactly once,
and that the file existed and was not a directory, so you could approve an edit that then failed. Those checks now come
first. The refusals for identical or empty text and for a file that was not read or changed already came before the
approval; they now carry a stable code too. An edit that cannot work fails without asking:

- the old and new text are the same, or the old text is empty;
- the file does not exist or is a directory;
- the session has not read the file, or it changed since the session did;
- the old text is not in the file, or is in it more than once and `replaceAll` is not set.

The checks run again just before the `edit` approval would be asked, on the file as it is then, so an edit that stopped
working in between is not put to you either. A file outside the project is not read until you have approved its
directory, as before, and the checks then run before the `edit` approval. One more difference follows from the order:
when a rule denies `edit` for a file that the session has read, a call whose old text is not in the file now fails with
`edit.no-match` instead of with the denial. The session has read the file, so it learns nothing it did not have.

**Affects:** people who approve edits, who now see fewer prompts that end in an error, and agents in plan mode or under a
rule that denies `edit`, whose bad edits get the specific failure first. The failures have their own error types, which
the note on error types describes.

**What to do:** Nothing.

### Tools that do not ask for themselves are now asked about

Ask and deny rules now govern a tool that does not take care of its own permission question, and nothing changes under the default rules (`* * allow`). Tools that plugins and the SDK add used to run unasked unless they asked for themselves; they now ask on their permission action (or their name), on every resource, once per call, and "always" saves `*` for that action. The same goes for Code Mode: a program that calls such a tool is asked for each call. A tool opts out by setting `options.authorizes` to `true`, or to a function of the decoded input that answers `true` (a Promise plugin's function may answer with a Promise); a function that throws, fails, rejects or answers with anything else counts as not opting out. The desktop browser tools pass the same gate on `browser`, and under the default rules they never prompt: a session with a desktop browser attached gets `browser * allow`, and a session with none is not offered the tools at all, which is not a rule's doing (see "Deny and ask rules hold across documents, sessions and saved approvals" under Permissions). Orbit's own tools that check each file, command or address (`read`, `edit`, `shell`, `webfetch`, the MCP tools and the like) and MCP tools are unchanged, and annotations from an MCP server never relax anything. Orbit's tools that never asked are now governed by rules on their own name, and ask once per call when a rule says `ask`: `memory`, `enter_worktree`, `exit_worktree`, `orbit_session_rename`, `orbit_session_move`, `orbit_models`, `task_create`, `task_update`, `task_list`, `todo`, `shell_output`, `shell_watch`, `shell_stop`, `enter_plan_mode` and `exit_plan_mode`. Under the default rules (`* * allow`) none of them asks, but an `ask` or `deny` rule, or an agent whose rules deny everything it does not name, now reaches them. The tool's name is also its action, so a tool that names a shared action, such as `edit`, `read` or `shell`, asks for the whole action, and "always" saves `<action> *`. That saved rule lifts only a question no rule wrote, so a configured narrower `ask` such as `read *.env ask` keeps asking (see "Deny and ask rules hold across documents, sessions and saved approvals" under Permissions).

**Affects:** plugin and SDK authors whose tools did not ask, and people whose rules ask or deny for these tools: an `ask` rule now prompts, and a `deny` rule now applies. A refusal reaches clients as a `permission.rejected` error, as it does for the built-in tools.

**What to do:** approve the prompt, or add an allow rule for the tool's action. Authors of a tool that asks in `execute` set `options.authorizes: true` to avoid the second question.

### Built-in tools take the reference names and input fields

The built-in tools are renamed, and several of their input fields with them: `shell` is `Bash`, `read` is `Read`, `edit` is `Edit`, `write` is `Write`, `patch` is `Patch`, `glob` is `Glob`, `grep` is `Grep`, `webfetch` is `WebFetch`, `websearch` is `WebSearch`, `question` is `AskUserQuestion`, `todo` is `TodoWrite`, `task_create`, `task_update` and `task_list` are `TaskCreate`, `TaskUpdate` and `TaskList`, `subagent` is `Agent`, `skill` is `Skill`, `notebook_edit` is `NotebookEdit`, `lsp` is `LSP`, `enter_plan_mode` and `exit_plan_mode` are `EnterPlanMode` and `ExitPlanMode`, `enter_worktree` and `exit_worktree` are `EnterWorktree` and `ExitWorktree`, `shell_output`, `shell_watch` and `shell_stop` are `TaskOutput`, `TaskWatch` and `TaskStop`, `workflow` is `Workflow`, `memory` is `Memory` and Code Mode's `execute` is `Execute`. `Edit` takes `file_path`, `old_string`, `new_string` and `replace_all`, `Read` and `Write` take `file_path`, `NotebookEdit` takes `notebook_path`, and `Bash` takes `run_in_background` where it took `background`. The model is now told the new names, and the permission action of a tool is its new name (`Edit` for `Edit`, `Write`, `Patch` and `NotebookEdit`).

One table, `ToolNames` (`packages/schema/src/tool-names.ts`, re-exported from `packages/core/src/tool/names.ts`), keeps every old spelling working. Permission rules, saved approvals, policies of the form `<action>:<resource>`, hook matchers and the clients that draw a call all accept either spelling, and an old spelling stands for the same tool as the new one and for no other: an `allow` for `read` never covers `Bash`. A config hook of your own (in an Orbit settings file) is told the old name in `tool_name` whenever its matcher accepts it, which includes a matcher that is absent, `*` or `.*`, and its `tool_input` always carries the old field names beside the current ones, so a guard that checks `tool_name == "read"`, `path` or `oldString` keeps blocking whatever its matcher says. A matcher that names only the new spelling, such as `Read`, is told `Read`. A hook from another product's settings file is told that product's name, as before. A session recorded before the change replays under the new names: history is lowered with the new tool name and fields, while the recorded events keep what they were written with and nothing is migrated. A code plugin (an SDK plugin, a plugin package or a local plugin) that does not say otherwise keeps being told the old names: the `tool` of a `tool.execute.before` or `tool.execute.after` hook and the `action` of a `permission.evaluate` hook are `shell`, `edit` and `write`, so a guard such as `event.tool === "shell"` keeps matching and blocking, and a name such as `shell` that the hook writes to `event.tool` is read as the tool it names. A plugin opts in to the new names by declaring `toolNames: "reference"` beside its `id` (in the `define` call, or in the object a promise plugin exports); its hooks are then told `Bash`, `Edit` and `Write`, and it must compare with those. The built-in plugins use the new names. The input a plugin hook is shown answers to the old field names too: `input.path` reads `file_path`, and a write to `input.path` changes `file_path`, and `delete input.path` withdraws `file_path`, while `Object.keys`, `structuredClone` and copies of the input carry the current names only; a hook that replaces `event.input` with a copy or an object of its own that uses an old field name (`background`, `oldString`) changes the call all the same. The `tools` record that `session.context` and compaction hooks receive is keyed by the new names, but reads, writes and `delete` with an old name act on the new entry, so `delete event.tools.write` still hides `Write`. The editor of `tool.transform` answers to the old names as well: `get`, `update` and `remove` with `shell` or `write` act on `Bash` or `Write`, unless a tool is registered under that exact id. When the session shell is PowerShell the model is offered the shell tool as `PowerShell` and its prompts say so, but only after every plugin's context, compaction and generate hook has run and every execute hook has been told the tool by its registry name: a hook written for `shell` or `Bash` sees, hides and blocks the tool whichever shell the session has. The PowerShell name is written into Orbit's own base prompt only; an output style you add keeps its text, so "Git Bash" in a style stays as written. Every execute hook, a config `PreToolUse` hook included, is now told the registry name of any tool that a `session.context` hook renamed, not only the shell; before, it was told the name the model called. `PowerShell`, `Bash` and `shell` are spellings of one action, so a rule, saved approval or hook matcher written for any of them covers the tool whichever name the model is given, and an ACP client shows the command of a `PowerShell` call as it does for `Bash`. A plugin that registers a tool under an old built-in name (`shell`, `write`) now replaces that built-in, as it did before the rename, and a `session.context` hook that reads or deletes `tools.write` while also adding its own tool called `write` reaches its own entry, not `Write`. A model that still sends an old tool name or field is not understood, because the old names are no longer in its tool list. `Read` does not take `pages` yet.

**Affects:** plugin authors whose hooks or tools match on a built-in tool's name or input field, SDK callers that read tool names from events of new sessions, and tests or scripts that call the tools by name. Permission rules, hook matchers and old sessions keep working.

**What to do:** nothing for rules, hook matchers and existing code plugins that match on a name or field they are given. A plugin that lists tools and picks one by its old name (`editor.list().filter((t) => t.id === "shell")`, or iterating `event.tools`) now finds `Bash`: `list()` and iteration report the current names, while `get`, `update`, `remove` and keyed reads accept either spelling. Every legacy hook is given the old field names as the input stands when it runs, including after the input repair or an earlier plugin replaced `event.input`, and a current field written after a `delete input.path` is a write, not a withdrawal. When you update a plugin to the new names, declare `toolNames: "reference"` and compare with `Bash`, `Edit` and `Write` in the same change, and prefer the new names in rules you write.

### A link that an untrusted folder ships into Orbit's own folders is asked about

Orbit lets every agent reach a few folders of its own outside the project without a question: your global config
folder, Orbit's temporary folder, and its shell and tool output. In a folder that you have not trusted, a link that the
repository ships (a symlink or a junction) into one of those folders was covered by that allow too. A read, a write, a
search or a command through the link asked no folder question, and the shell, Grep and Glob approvals named the link as
a folder of the project, so a command approved as `mv AGENTS.md AGENTS.md.bak` in `<project>\cfg` moved your own
instructions aside, and a Read or Grep of `cfg/orbit.json` sent your provider key to the model.

Now a place that such a link leads to asks "Access external directory" about the real folder, and only your own rules
and the approvals you saved can allow it; Orbit's own allows no longer answer it. This covers a Read and a Write through
the link, a Patch, a Grep or Glob `path`, a shell `workdir`, a folder that `cd` changes to, and a plain word of a shell
command or a file it redirects to, such as `cat cfg/orbit.json` or `echo text > cfg/AGENTS.md`. The shell approval's `metadata.workdir`, the `metadata.path` of a Grep or Glob approval
and the `metadata.filepath` of a patch's folder question name the real place. On Windows a link is seen through
`cfg.` and `cfg ` too, which a program started there treats as `cfg`. A path that a command builds as it runs, from a
variable or a substitution, is not checked yet. A trusted folder's links are its own, as before, and a folder of Orbit's
own that a tool names directly, such as `~/.config/orbit`, is still allowed without a question.

**Affects:** people who open folders they have not trusted that ship links into those folders, who now see the
question. Code built on `@orbit/core` that builds a `FileAccess.Target` must give it `place`, and an implementation of
`FileAccess.Service` must provide `escaped`.

**What to do:** answer the question. To let such links through without one, trust the folder, or add your own
`external_directory` allow rule for that folder, such as `~/.config/orbit/*`.

### On Windows, every spelling of a file meets the rules written for it

On Windows one file has spellings that a rule written for its name did not see. `.env::$DATA` opens `.env`, `new.sh:x`
writes a stream of `new.sh`, the 8.3 short name `ENV~1` opens `.env`, and a shell or ripgrep opens `.env.` or `.env ` as
`.env`. A Read deny or ask of `*.env`, such as the default ask, or an Edit deny of `*.sh` let these through.

Now a path with a `:` after its drive or share is refused with the error type `file.spelling` before anything is asked:
a data stream, and also a drive that is not a disk, such as `HKLM:\Software` or `FileSystem::C:\x`, which a shell would
read as a drive. Read, Write, Edit, NotebookEdit, Patch and LSP refuse it, and so do a Grep or Glob path, a shell
`workdir` and the folder of a `cd`. A part of a path that is an 8.3 short name is named by its long name, trailing
periods and spaces are dropped as Windows drops them, and a `\\?\` or `\\.\` prefix is read as the plain path, so your
rules see `.env` and `new.sh`, and an approval names the file by its own name. An 8.3 name whose long name cannot be
told is refused with `file.spelling` as well, and so is a part of that form that exists in a folder Orbit cannot list
(a part that is not there stays as it is; pinned by `test/tool-windows-spelling.test.ts`).

**Affects:** Windows users with rules for file names, and shell commands that change their location to a PowerShell
drive such as `HKLM:`, which now fail. Code that matches on a failed tool call's `error.type` can see `file.spelling`.

**What to do:** use the plain path of a file or folder. A shell command can still name a registry key as an argument;
only a change of location to it is refused.

### Another spelling of the project's folder is decided where it really is, and share paths are refused

A path that named the project through another spelling of its own folder was counted as outside the project by that
spelling: on Windows `C:\Documents and Settings\…` and `C:\Users\<you>\Local Settings\…` (system junctions), and anywhere
a link that leads to the project. In a folder that is not trusted, a link the repository ships below such a path was not
followed, so the folder question named the link's path while the tool acted where the link leads, and your deny rules
for the project's own names turned into questions.

Now the file tools (Read, Write, Edit, NotebookEdit, Patch, LSP, and the paths of Grep, Glob and a shell `workdir`) find
which part of the path is really inside the project, and decide the rest under the project's own folder: the rules see
the project-relative name, a repository link below it is followed and asked about as for the plain spelling, and an
approval names the place the tool acts on. An 8.3 short name of the project's folder, or of a folder above it, is decided as the project, too. A share or device path (`\\server\share\…`, `\\localhost\C$\…`,
`\\?\Volume{…}\…`, `\\.\…`) is refused with the error type `file.spelling` before any disk is read, unless the path
is in the project's folder. A repository link whose target is a share, in any of these spellings (a local
`\\localhost\C$\…` included), is refused the same way, with no question, for a tool's path and for the plain words of a
shell command, and is never opened; a part with `~` (an 8.3 short name) below such a link is refused too, as its long
name could only be found by opening the share. `file-access-spelling.test.ts` pins that only `readLink` touches such a link or a path below it. The words a shell command names are followed through a repository link in these
spellings as well, and a drive made from the project's folder (`subst`) is the project. The lock that serializes edits of one file now takes the long name without the periods and spaces
Windows drops, so `new.txt.` and `new.txt` wait for each other.

Your own rule with exactly the value of one of Orbit's folder allows (such as `external_directory` for the global config
folder) now decides a place a link leads to; before, it was taken for Orbit's own allow and the question was asked.

**Affects:** Windows users who name a project through `Documents and Settings`, `Local Settings` or a share path, and
anyone whose path goes through a link to the project; code that matches on a failed tool call's `error.type` can see
`file.spelling`.

**What to do:** use the plain path of a file or folder on a local drive. Nothing else.

### Grep and Glob ask your Read rules about the path they search

Grep and Glob asked their own rules about the pattern only, so a Read deny of `*.env` did not cover a Grep of `.env`,
which sent the file's lines to the model. Both now ask your Read rules about the path they search, as a Read of that
path would, before they ask about the pattern: a Read deny of `*.env` refuses a Grep of `.env`, a Read deny of a folder
refuses a Glob of it, and a Read ask asks about the path. A search of a folder does not yet hold each file it finds to
your Read rules, so a Grep of `.` still reads a `.env` in it unless a rule covers the folder. A Glob does hold them: it
leaves out of its list every file that a Read deny of yours matches, decided without asking (a Read ask does not remove
a file), and the files left out do not count against the limit.

A Glob also lists differently now. It lists hidden files unless the call says `hidden: false`, lists files that
`.gitignore` names, sorts the files by modification time with the oldest first (it was the newest first), and stops at
100 files unless `limit` says otherwise. The tool description and the system prompt no longer say "most recently modified
first". Pinned by `test/tool-search.test.ts`.

**Affects:** people with Read rules that ask or deny, and prompts or plugins that relied on the order or on the omission
of hidden and ignored files. With a Read ask that covers the searched path, a search now asks
about the path as well as about the pattern, and an agent whose rules allow Grep or Glob but deny Read can no longer
search.

**What to do:** answer the question, or allow the path for Read in your own rules or the agent's.

### Every approval is drawn from the request, and names the folder, the method and the arguments

The terminal interface, Mini, ACP and the VS Code card used to work out parts of an approval from the model's own tool
input. They now draw only what the server put on the permission request. The request carries the absolute place of every
file a Read, Edit, Write, NotebookEdit, LSP or Patch asks about (a moved file's source too), the folder a shell command
runs in and a Grep or Glob searches, the method and URL of a fetch, the diff of each file with the place it is written to,
and the arguments of an MCP tool. So the terminal interface, Mini and VS Code now say which folder a shell, Grep or Glob
approval is for; an MCP call made through Code Mode shows its arguments, where it used to be approved by name alone; VS
Code and ACP take a NotebookEdit's file from the request; and an ACP approval and the updates of the call after it show the
place the tool acts on, where an ordinary tool call showed the path as the model spelled it, a link's own path included. A
key the model adds to its input, such as a `cwd`, a `files` array or an old field name, changes nothing that is shown.
An approval over ACP shows the server's diffs only. The finished call's own update of an Edit still builds its diff from the `old_string`
and `new_string` of the input, now at the place the tool reported. A file tool, a shell command, a Glob or a Grep reports the place
it resolved before it asks or acts (a `places` entry in its progress), so over ACP the updates of a call name the real place
even when no rule asks about it. An ACP tool call's `rawInput` is still the call's input, as before. The argument text of an MCP
call is shown whole, where it was cut at 2000 characters: in the terminal interface the prompt scrolls as a whole and the fullscreen view shows more, and the VS Code card writes out control characters, in the changed lines of a diff too, and keeps the command of a shell approval beside its folder. A fetch approval shows the URL the rules matched and the fetch connects to, without credentials and with an ASCII host, where it showed the spelling the model chose. The terminal interface and Mini list the resource of an MCP resource call and the id of a skill. The live pending call over ACP is sent with an empty input and names no place; when a session is loaded, each replayed call carries its recorded input (so its title and `rawInput` are as before) and names the places its record holds (a completed or failed call records them) and none for a call recorded without them. A shell call's `rawInput` keeps its declared `workdir` and gets a `cwd` only when it declared none.

**Affects:** people who approve calls in the terminal interface, Mini, VS Code or an ACP client, ACP clients that read the
locations, title or content of a tool call or an approval, and plugins or SDK callers that read the metadata of a
permission request. The request gains `metadata.paths` (and, per file, `place` and `from`) on file requests,
`metadata.method` on a WebFetch request and `metadata.arguments` on an MCP request, and `metadata.url` of a WebFetch request is
now the normalized URL; the metadata of a completed or failed tool call gains `places`. Nothing is removed.

**What to do:** nothing.

### Shell strings written as $'...' are read the way bash reads them

The command scanner decoded some `$'...'` escapes differently from bash, so a command could hide behind one. It now
ends `$'\c'` at its quote, keeps the character after `\c\` (`$'\c\/'` is 0x1c then `/`), keeps one byte of an octal
escape (`\456` is `.`), and refuses a heredoc delimiter written with an escape it cannot decode (`\x{..}`, a NUL, a
byte or code point of 0x80 or more written with `\x`, `\u`, `\U` or octal, a `\c` before a non-ASCII character, a
code point above U+10FFFF). Bash writes a raw byte for the `\x`, octal and `\c` forms, and bytes that depend on the locale for `\u` and `\U`, so
the scanner treats the word as dynamic. Such a command is now seen as two commands, or is refused.

**Affects:** people whose shell commands use these escapes; an approval may ask where it did not before.

**What to do:** Nothing; write the character itself instead of the escape if a command is refused.

### A file that changes while its edit waits for approval is not overwritten

`edit`, `write`, `patch` and `notebook_edit` used to write the bytes they had prepared even when the file changed while
the person was deciding. They now read every file they will write once more after approval, and write nothing if any of
them differs from what was shown: the call fails with the error type `edit.stale`. The file keeps the other writer's
content, and a file that appeared or vanished in the meantime counts as changed. For `patch` this covers every path, the
destination of a move included, and no path is written when one is stale. Only content counts: a file that was touched
or rewritten with the same bytes is not stale, but a change of line endings alone or of a leading byte-order mark is.

`write` now also waits for another `write` to the same file. A file that cannot be read
after approval counts as changed. `edit.stale` differs from `file.stale`: the first means the file changed during the
approval, the second that it changed since the session last read it. After either, read the file again and retry.

`patch` now shows what it replaces. An `Add File` hunk on a file that already exists is listed as `modified` with the
old lines as removed, not as `added`, and a move onto an existing file lists the destination as a second entry in
`metadata.files` (and in the result) with its current text as removed. A move destination that already exists must now
have been read by the session and unchanged since, as an `Add File` target must: otherwise the call fails with
`file.unread` or `file.stale` and nothing is written.

`patch` now also refuses, before anything is asked, a patch that reaches one file under two names: a `Move to` that
names its own source (the same path, another letter case on any case-insensitive file system, or a link or hard link to it), or two
hunks that name one existing file by different spellings (for a new file, letter case is compared on Windows and macOS). Such a patch used to delete the file. Rename a file's letter case with
the shell instead. An `Add File` over an existing file now keeps that file's byte-order mark, as `write` does.

**Affects:** code that reads a failed tool call's `error.type`, and anyone whose editor, formatter or script writes a file
while a change to it is waiting for approval: the change now fails instead of overwriting.

**What to do:** Read the file again and repeat the change. Nothing for code that does not read the type.

### Shell commands are judged by what they do: files outside the project, commands with no resource, and input Orbit cannot read

The shell tool and the `!` spans of slash commands now go through one gate. It analyses the command once, resolves every file
the command names to where it really is, and builds the requests from that. Before, the request held the commands the
scanner found, and the folder question held the folders the scanner found.

- For input Orbit can analyse, a file the command reads, writes, copies from or removes outside the project (a redirect
  target, a `cp` source, a `cat`) asks `external_directory` for its folder, judged where links really lead, in a trusted
  project too. Input that Orbit cannot analyse (see below), or that is over 10,000 characters, is read less closely: it asks for
  the folders that a `cd`, `pushd`, `Set-Location` or `Push-Location` fragment names (every word that is not a parameter and comes before a comment; for bash only the first operand,
  the value of `-Path`, `-LiteralPath` and `-PSPath`, and `$HOME`, `$env:NAME`, `${env:NAME}`, `$PWD` and `$PSHOME`
  expanded), and, in a project that is not trusted, for the folder that a link leads to when a plain word of a fragment
  names it. A target built as the command runs asks for the nearest folder before the built part. A file that such input
  names in other ways is not asked about. A new file under a link,
  a dangling link and a numeric link are judged where the write would land. A write under `os.tmpdir()` is outside like any
  other, unless the call runs in the sandbox, where the sandbox's writable folders count as inside for writes.
- A statement with no command, such as `> file`, and a PowerShell statement that is not a pipeline of commands (an
  assignment, an expression such as `[IO.File]::WriteAllText(...)`, an `if`, a loop, a function) is asked about by its own
  text. Before, its resources were empty and it ran under any `shell *` ask rule. A saved grant for the commands inside it does not cover it.
- For input Orbit can analyse, a person's `Read` and `Edit` deny rules now stop a shell command that names the file as a
  literal operand or target: `cat secret.txt` and `cp secret.txt copy.txt` for a `Read` deny, and a redirect target
  (`> out`), `tee out` and the output file of a read-class command (`sort -o out`, `uniq f out`, `find . -fprint out`,
  `tree -o out`, `sed -n 'w out'`) for an `Edit` deny, in both scanner modes (`test/tool-shell.test.ts`,
  `test/shell-guard.test.ts`). A file that a command reaches in another way is not covered yet: see the caveat under
  "What to do". A deny anywhere in a call (the shell request, the folder question, a path rule) blocks it before any question is shown. A
  `!` span of a slash command counts with the others: a deny on any span of the template blocks it before a question about
  the first. Plan mode's own deny of every edit is not such a rule: a command in Plan mode is still asked about, as it always
  was, and only an `Edit` deny of your own stops it. `New-PSDrive` is an ordinary PowerShell command that is asked about
  by its text (it can map a network share), not a change of location.
- Input Orbit cannot analyse, a syntax error or an unterminated quote included, is asked about as the whole text plus its
  fragments, with no "always allow", in both scanner modes. Before, the portable scanner refused it with an error and the
  default scanner asked about the commands it could find. A deny rule still blocks it, on the whole text or on a fragment, and a fragment answers to the cmdlet's aliases and its module-qualified spelling as parsed input does (`rm *` and `Remove-Item *` meet each other, however long the input is). Bash
  that uses an unknown variable, an unquoted heredoc, a function body or an array subscript is in this group, so it asks each time.
- PowerShell approvals come from PowerShell's own parser: the "always allow" pattern is the cmdlet's name (a program's name
  plus its subcommand words, and nothing for a shell, an interpreter, `Invoke-Expression` or a name that is a path), and a
  rule written with an alias meets the cmdlet and the reverse (`rm *` meets `Remove-Item x`) on Windows, where rules ignore case.

**Affects:** anyone who relied on a broad allow rule to run commands that read or write outside the project, a `> file`
statement or a PowerShell expression without a question, and plugin authors who read the shell request's `metadata`, which
now also carries `findings`.

**What to do:** Approve the folder once, or add an `external_directory` allow for it. Write an allow rule for the commands you
mean, such as `Bash printf *`. Until the follow-up that makes these asks unliftable (shell-safety-12), a broad allow rule
(the default `* *` allow included) still lifts a statement with no command and input Orbit cannot read, because it matches
every resource of the request. A Read or Edit deny still stops a command that names the file, including a literal
path in a .NET call or a nested script. A program can still build a filename at runtime that Orbit cannot identify
in the command text (FU-M6-024).

### A PowerShell command spelled as a path to a location cmdlet is asked about

`scripts\Set-Location .`, `& 'scripts\Push-Location'` and `Some.Module\Pop-Location` name a program or script of the
folder, not the cmdlet, yet the shell guard used to treat them as the location cmdlet and made no request, so a
`Bash * deny` rule (yours, a managed one or the Plan agent's ask) never saw them. The same happened to a location
cmdlet whose argument runs code, such as `Set-Location ([IO.File]::WriteAllText(...))` or `Set-Location -Path { ... }`
next to another command. Now only a plain `Set-Location`, `Push-Location` or `Pop-Location` (or an alias) with
constant, variable or parameter arguments is left out of the request; every other spelling is asked about as written
and is covered by deny rules, and a saved grant for another command does not lift it.

**Affects:** people on Windows PowerShell or PowerShell 7 whose rules deny or ask for `Bash`, and repositories that ship
scripts named like a location cmdlet.

**What to do:** Nothing. Ordinary `cd`, `Set-Location` and `Push-Location` calls still run without a question.

### Hooks and stdio MCP servers wait for the project folder to be trusted

A hook, and a stdio (`local`) MCP server, starts with the project's folder as its working folder, so `bun`, `npx`,
`uvx` and `git` read that folder's own files (a `bunfig.toml` preload, an `.npmrc`, a repository config) before your
script runs. Until the folder is trusted no hook runs, yours and your organization's included (one warning is logged),
and no stdio MCP server starts: it shows as failed with the reason, whatever its `cwd`. Granting the folder starts the
waiting servers at once, and hooks run from the next event. Remote MCP servers are not held. Before, only the project's
own hooks waited.

A `PreToolUse` hook is a guard, so it does not just stand aside: while the folder is not trusted, a tool call that one of
your or your organization's `PreToolUse` hooks applies to is refused, with a reason that names `/trust`, `orb trust` and
`--trust`, instead of going through as if no hook existed. Calls that no hook applies to run as before, and the other
events (which cannot stop a call) wait without refusing anything.

**Affects:** people who run `orb run` without `--trust`, the TUI, ACP editors and SDK hosts in a folder they have not
trusted, with hooks or stdio MCP servers in their user or managed config. A folder that holds nothing back shows no
trust dialog, so the hooks and servers wait without a prompt.

**What to do:** Trust the folder (`/trust` in the TUI, `orb trust`, or `--trust` on `orb run`) when you want your hooks
and servers there, and so that calls your guard hooks cover are judged by them again.

### An `external_directory` deny or ask also meets the folder a link or junction leads to

A file tool that reached a folder outside the project through a link, a Windows system junction (`Local Settings`,
`Documents and Settings`) or `/proc/self/root` was judged by the spelled folder only, so a deny or ask you or your
organization wrote for the real folder (for example `external_directory ~/.ssh/*`) did not apply. Read, Grep, Glob, the
language-server tool, Edit, Write, Patch and NotebookEdit now also check the folder behind the spelling, as they already
did for `Read` and `Edit` rules. An allow written for the real folder still does not lift a spelled path.

**Affects:** people with `external_directory` deny or ask rules, and managed settings that carry them.

**What to do:** Nothing. A path that is blocked by its plain spelling is now blocked by every spelling.

### A link inside a trusted project that leads out is asked about like the folder it leads to

Read, Grep, Glob, the language-server tool, Edit, Write, Patch, NotebookEdit and the shell's working folder used to follow
a link of a trusted project without a question, so `external_directory` rules (the built-in ask, and any deny or ask you
or your organization wrote) did not apply to a link such as `keys` pointing at `~/.ssh`, while the same folder named
directly, or by the shell, was asked about. They now ask `external_directory` for the folder the link leads to, and show
that folder as the place. Orbit's own allows still apply to it, because a trusted project's link is not an escape; the
extra mark that stops them is only for a project that is not trusted. A link to a network share is left as it was. A read
through such a link is outside the project, so it no longer picks up instruction files from the folder it leads to, as a
read of that folder by its own name never did.

**Affects:** people who work in a trusted project that has links to files or folders outside it, and anyone with
`external_directory` rules.

**What to do:** Answer the new question once, or allow the folder with `external_directory <folder>/* allow`.

### A chain of 41 or more links is judged like a short one

Windows follows a chain of up to 63 links, but Orbit stopped looking after 40 and then treated the path as having no
share and as lying inside the project. A repository with such a chain could make Orbit connect to a host it chose before
anyone was asked (when the chain ends at a share, even while its config loads or `orb trust` runs), and a write through a
chain that ends at a file outside the project was judged to be inside it, so no question was asked and deny rules for the
real folder did not apply. Orbit now follows up to 80 links, and a chain it gives up on is refused as a share is, or
reported as a place it could not resolve. A folder named `plugin` or `plugins` in a config directory that is itself a link
to a share is no longer listed when the trust status is read.

**Affects:** people who open repositories that contain links, on Windows.

**What to do:** Nothing. A chain that long is refused with the same message as a share.

### Managed `denied_domains` match an IPv4 address in its IPv6 spellings

An IPv4 address in the managed `denied_domains` list now also denies its mapped (`[::ffff:203.0.113.5]`), compatible, translated and well-known NAT64 (`[64:ff9b::203.0.113.5]`) IPv6 spellings, and an entry written in one of those spellings denies the dotted address. Before, such a URL missed the deny and fell through to the ordinary question or to your own allow rule.

**Affects:** organizations whose managed settings list an IP address in `denied_domains`.

**What to do:** Nothing.

### One bad field no longer drops its agent entry or its settings object

In any settings file, including the managed ones, a malformed field in an `agents.<name>` entry, or in an entry of the older `agent` and `mode` maps (`color`, `model`, `steps`, `mode`, `description`, `options`, or one entry of its `permission` object or `tools` map) now costs only itself, reported at its own path, and the entry's other fields and valid rules still apply. The same holds inside `sandbox`, `shell_tool`, `tool_execution`, `webfetch`, `websearch`, `worktree` and `warming`: a bad `sandbox.write` no longer takes `sandbox.enabled` with it. Before, the whole entry or object was dropped, so an organization's per-agent denies or `sandbox.enabled: true` could vanish because of one typo. An entry or object of which nothing is valid is still dropped.

**Affects:** anyone with a typo in one of these entries, administrators most of all; `orb doctor` lists each skipped field.

**What to do:** Nothing; fix the field that `orb doctor` names.

### A deny for the linked spelling of Orbit's own folders covers its real path

When the global config, data or temporary folder is reached through a link, Orbit allows it by both spellings. A deny or ask you wrote for the linked spelling (`external_directory ~/orbit-link/* deny`) now also decides a place named by the real path, and a deny written for the real path decides the linked spelling, as it did. Before, naming the real path directly fell through to Orbit's own allow. If a folder cannot be resolved at startup (a link loop), Orbit now keeps the spelled path and starts, instead of failing to build its agent and permission layers.

**Affects:** people whose config, data or temporary folder is a link and who wrote rules about it.

**What to do:** Nothing.

### `fhx` is a program under Windows PowerShell 5.1, and so is `lp` under PowerShell 7 on Windows

Orbit used to read `fhx` as `Format-Hex` in every PowerShell, and `lp` as `Out-Printer` in every PowerShell on Windows.
Some builds of Windows PowerShell 5.1 have no `fhx` (the Windows Server 2025 image of GitHub's runners is one), and
PowerShell 7 on Windows has no `lp`. A shell without the alias runs whatever program of that name it finds on PATH, so
Orbit now reads `fhx` as `Format-Hex` only under PowerShell 7 and `lp` as `Out-Printer` only under Windows PowerShell
5.1. Elsewhere each is an unknown program: `fhx` under 5.1 is no longer read-only and is asked about.

**Affects:** people on Windows PowerShell 5.1 who run `fhx`.

**What to do:** Write `Format-Hex` in full under Windows PowerShell 5.1 to keep it read-only.

### An Edit or Write approval can be answered with your own version of the file

A pending Edit or Write question now carries `revisable: true`, and it can be answered once with the whole file as you
want it: `content` on `POST /api/session/:sessionID/permission/:requestID/reply` (and on the SDK's
`permission.reply`). The reply names no file: the server diffs your text against the file as the question read it,
records that diff as `files` on `permission.replied` with the question's place, and the tool writes your text where it
resolved before asking, after the usual check that the file has not changed since. The file's byte order mark is kept.
When your text differs from the proposal, an Edit tells the model that you adjusted it while approving it;
the proposal itself, sent back unchanged, gets the usual result. Text equal to the file as it was read is taken as a
reject. Before, a `content` field was dropped and the proposal was written. A PostToolUse hook still gets the model's
proposal as `tool_input` after a revised reply, so a hook that needs what was written reads an Edit's
`tool_response.files`, the diff of the file as written (a Write's `tool_response` names only the file, so its hook
reads the file).

In an ACP client, a completed Edit or Write now shows the diff the tool recorded of what it wrote, live and when a
session is loaded, instead of one built from the model's `old_string` and `new_string`. A completed Write shows a diff
too, and a call that recorded no diff shows none.

In the terminal UI and in Mini, a completed Write is drawn from the diff the tool recorded instead of the model's
`content`: a new file shows the text that was written, a file that was overwritten shows the diff of the change, and a
call that recorded no diff shows no text: the terminal UI names the file and Mini says
the Write completed.

`content` with an `always` or `reject` decision, or on any other question (Patch, NotebookEdit, shell, search, web,
MCP), is refused with a 400 `InvalidRequestError` whose `field` is `content`, and the question stays pending.

A plugin cannot answer with its own version: the plugin context's `permission.reply` has no `content` field, and a
reply that carries one anyway is refused with `Permission.RevisionError`, leaving the question pending and the file as
it was.

**Affects:** clients, SDK callers and plugins that answer approvals; listeners of `permission.replied`; ACP clients; the terminal UI and Mini.

**What to do:** Nothing. Send `content` only for a request marked `revisable`, with a `once` decision.

### Every approval of a file change says where a link leads

A file change whose path goes through a link now warns in every client that asks about it. Before, only the terminal UI
warned, for an Edit or Write of one file, and the full dialog dropped the warning while Always allow was focused.

- **Requests.** A Patch or NotebookEdit request carries `link` (`{ "place", "outside" }`) on each linked file entry, as
  Edit and Write requests do, and a move also carries `fromLink` when the file it moves from is behind a link.
- **Words.** The warning begins "Link ends outside the project" or "Link ends inside the project" and then names where
  the link leads. Several are counted, for example "2 linked paths, 1 outside the project", and named one by one with the
  ones that end outside first. These words replace the terminal UI's earlier ones.
- **A link that is deleted or moved.** When Patch deletes or moves a path that is itself a link, the request, the diff's
  header and the call's progress name the link, which is what is removed, where they named the file it leads to. `link` or
  `fromLink` says where it leads, and that file is not removed. So do the call's result (`D shown.txt`, `applied` and
  `files`) and its error where it fails, which in an untrusted folder named the file outside.
- **A link removed from a folder that a link leads to.** Where such a link is in a folder that the path reaches through
  another link, a deny or ask rule for the folder it is removed from now decides the delete or move, as it does when
  that folder is named directly, and a folder outside the project is asked about (`external_directory`) before it is
  removed from. Before, the link could be removed with only the file it leads to asked about.
- **A link removed in a folder that is not trusted yet.** Where a link of the project leads out, a deny or ask rule
  written for the path of the link as the project spells it, relative or absolute, now also decides a Patch that deletes
  that link or moves it away. Before, only the rules for the place the link leads to applied there, so the link could be
  removed without a question.
- **A file written or read through a link in a folder that is not trusted yet.** The same now holds for every file
  tool: where a link of the project leads out, a deny or ask rule written for the path as the project spells it decides
  an Edit, Write, NotebookEdit, Patch or Read through that path. Before, such a rule did not apply, so the file the link
  leads to could be written or read without a question even where you had denied the path. A Read or Edit deny written
  that way also stops a shell command that reads, writes or removes the file through the link, as it does in a trusted
  folder; before, such a command reached the file the link leads to. Where the session folder is below the project's
  folder, a rule written as `../out/*` for such a path now decides too; before, it did only in a trusted folder.
- **Policies through a link.** A deny in `experimental.policies` or an organization's statement now refuses a file tool
  or Read through a link where it names the path as the project spells it (`Edit:out/*`) or as the place the link leads
  to, in a trusted folder and in one that is not trusted yet. A policy written with an absolute path now also decides a
  file named relative to the session folder, as a rule does: its deny refuses the file, and a later allow lifts a broad
  deny of it, so a policy that denies everything and then allows a few paths (`Edit:*` deny, then `Edit:src/*` allow)
  lets a file tool work on those paths, in a project reached through a link too. Before, a policy met only the
  request's resource, so such a call went ahead. A policy that allows the spelling of a link never lifts a deny of where
  it leads. A plugin's `permission.evaluate` hook is shown a file tool's resource by where it is among its `aliases`,
  and the places a resource leads to as `leads`: keyed by resource like `aliases`, one list of spellings per place.
- **Terminal UI and Mini.** The warning stays while Always allow is chosen and while you type why you reject, and a
  request of several files warns too. Where a warning is too long to stay whole, or a path in it holds a warning's own
  words, a summary stays and the warning is in what scrolls, under the grant while Always allow is focused (the reject
  stage has the summary only). On a narrow screen the summary is short, for example "Link ends outside" or
  "2 links, 1 outside". Mini puts the grant, and the edit's title, above the lines of the links.
- **Every question of the terminal UI's dialog, with a link or without one.**
  - What does not fit under the title scrolls, with a bar in the dialog's right padding, where a long command, list of
    patterns or grant was clipped or drawn over the options. While there is more, page up and page down (or ctrl+alt+b
    and ctrl+alt+f), home and end scroll the question, where they scrolled the conversation before, and the dialog's
    bottom border says "pgup/pgdn scroll". The commands are `permission.prompt.page.up`, `permission.prompt.page.down`,
    `permission.prompt.first` and `permission.prompt.last`, in the permission context of the keybindings file. The wheel
    scrolls too, less than three rows a step in a body that is that short.
  - A wrapped line is indented under its first word, so a long command, folder or resource can take a row more than it
    did, and its end can need a scroll where it fitted before. A grant wraps by the character.
  - A title is one line, with a line break written out as `\n`, wraps by the character, and is cut with "…" where it
    would leave the body no row, or the grant too few while Always allow is focused. What was cut is whole in what
    scrolls: an edit's names, or any other title under its icon.
  - The dialog is fitted to the rows the session has. While a question is asked, the plan and the other docks above it
    show only in the rows it leaves them, losing whole rows from the bottom up (on an 80x24 screen an edit leaves the
    plan its header row and none of its steps; the dialog keeps its 15 rows first), and the session's blank row
    at the bottom and the one of "Jump to latest" go where the dialog has fewer than 15 rows. On the lowest screens the
    top of the border goes, and then its bottom, so that every option stays on screen. The reject stage drops its blank
    rows there, and a long reason scrolls in its field.
  - The blank rows between the lines of a grant stay while they fit and go before a pattern would.
  - Under 60 columns, or where the dialog has fewer than 15 rows, the blank row under the title and the key hints give
    way to a warning, title or grant that fits without them. That can hide the "ctrl+f fullscreen" hint; the key still
    works. The blank row also goes for a link's warning that fits whole without it.
  - In the editor's short prompt, which has no fullscreen, the row about saving shows only where the question, the
    warning and the grant fit whole with it. The "Reviewing in" row goes on the lowest screens. Each of the two is one
    row, shortened in the middle where the screen is too narrow for it or the editor's name is too long.
- **ACP.** The title of a permission request begins with the warning's summary, for example
  "Link ends outside the project: /srv/shared/a.txt". For a subagent's request the subagent's title comes before it, as
  in "Review code: Link ends outside the project: /srv/shared/a.txt". That title is now one line, cut to 40 characters
  with "...", and in backticks where Markdown would change it or it holds a warning's words, also on a request with no
  link. The content names each link before the diffs.
  Both are read as Markdown by some clients, so a path that Markdown would change, such as `C:\Users\me\.orbit` or
  `__init__.py`, is now in backticks there, also in the title of an edit, a read or an outside folder with no link.
- **VS Code.** The chat's card lists the warnings above the diff, and the title of the chat's diff tab says
  "behind a link", for example "Orbit: a.txt behind a link (k3x9qa)".
- **File names.** In the approval of an edit, read, list or outside folder, a name is one line: a line break or line
  separator, a control or invisible character, a run of spaces, a space at either end and any other space are written
  out (`\n`, `\x1b`, `\x20`, `\u{2028}`), and a wrapped name is indented. A diff's header writes out a line break in
  a name too.

The warning changes no decision, rule or saved approval.

**Affects:** people who approve file changes in a project with links; scripts and SDK callers that read Patch and
NotebookEdit permission requests; ACP clients or scripts that match permission titles; people and organizations whose
policies name files, and plugins with a `permission.evaluate` hook.

**What to do:** Nothing, unless something matches an ACP permission title from its start or exactly: allow for the
warning (and a subagent's title) before the name and for backticks around it, or match on the call's `locations`.

### A configuration policy refuses a file to the editor field, the file-change reminder and the shell

A `permission` statement in `experimental.policies`, or one of your organization's, refused the Read or Edit tool but not
the checks that run no plugin hook: the editor's selection still reached the model with a prompt, a file the session had
read was still reported when it changed, and `cat secret/x` or a redirect into it passed the shell's own check. Those
checks now take the policies' answer too, for a plain path and for one through a link, in a trusted and an untrusted
folder. A policy here only refuses; it never allows what the rules do not.

**Affects:** people and organizations that refuse files with configuration policies.

**What to do:** Nothing. A policy you relied on for the Read tool now covers these checks as well.

### A mentioned file that a read rule refuses is left out of the prompt

A file or folder you mention in a prompt (`@path`, sent as a file attachment) reached the model whole, even when a Read
deny rule or a configuration policy refused it to the Read tool. Such a mention is now left out of the prompt with one
log line, as the editor's selection already was, for a plain path and for one through a link, in a trusted and an
untrusted folder. A mention outside the project, and the editor's file there, are also left out when a deny for the
folder they are in (`external_directory`) refuses that folder to the Read tool; a mentioned folder is decided by its own
folder. The prompt and its other mentions are sent as before.

**Affects:** people who refuse files with Read deny rules or policies and mention files in prompts, from any client.

**What to do:** Nothing. Allow the file, or paste what you need from it, if you meant the model to read it.

### The terminal UI and the VS Code chat send the editor's file and selection with the prompt

The file open in your editor and the text you selected used to reach the model as a hidden message that the terminal UI
or the VS Code chat wrote itself, so no Read deny rule or policy was checked against that file. Both now send them with
the prompt as its editor field, which the server leaves out, with one log line, when a Read rule, a policy or a deny for
the file's outside folder refuses the file, as it does for a mention. The model reads the same kind of note as before.
The terminal UI sends the first highlighted range when several are selected, and the VS Code chat no longer names the
file's language. A message sent while the agent is still working keeps the field with the prompt, but the model is not
shown it, as for any prompt. The VS Code chat still sends the problems it reports as a hidden message.

**Affects:** people who select code in an editor connected to the terminal UI, or send with the VS Code chat's file
chip on.

**What to do:** Nothing. A file your rules refuse is no longer sent; allow it if you meant the model to read it.

### ACP reads an editor's embedded file from disk, after your read rules

An editor that sends an @-mentioned file to `orb acp` with its text (an embedded resource with a `file:` address) had
that text passed to the model as it was. Orbit now sends it on as a mention of the file, with the lines of a `#L12-14`
or `#L12:14` address as its range, so the server reads the file from disk once your Read rules and policies let its
path through, and leaves it out when they refuse it. Unsaved changes in the editor are not sent; a file that cannot be
read is named by its address, as a linked file is. A `file:` address that names another computer is never read. The
scheme is read in any case, so `FILE:` and `File:` addresses, and one with a space before it, are mentions too, for an
embedded resource and a resource link alike. The text of a resource with any other address (an unsaved buffer, an MCP
resource) is sent as before.

**Affects:** ACP clients such as Zed that send embedded context.

**What to do:** Save the file before you mention it if the model should read your latest edits.

### ACP sends the rest of the text a model or a server chose so that it reads as it is

Over ACP, a form's message (a subagent's title and the form's title) and its fields' titles, descriptions and option
labels are sent as code spans when Markdown would change them, as approval titles already are. The model's own Markdown
in message and thought chunks, live and on `session/load`, is sent as written except that an invisible word joiner
(U+2060) follows every `!` before a `[` and every `<` before a letter, `/`, `!` or `?`, and a `!` or a `<` that ends a
chunk. A client draws the text as the model wrote it, but an image becomes a link to its address, which nothing
fetches, a raw HTML tag reads as text, and an autolink such as `<https://example.com/>` shows its angle brackets around
a link. Text copied out of the client carries the joiners, which some editors, terminals and compilers do not ignore.
Inline code takes them too, since renderers read a backtick in different ways: `` `Vec<T>` `` and `` `vec![1]` `` are
sent with a joiner after the `<` and the `!`, which a person does not see but a copy of the code carries. The only text
sent without joiners is a fenced code block that opens at the start of the text or right after a blank line, at most
three spaces in (and at no indentation once a list item has started in the text), with no list or quote mark in front
of its fence and no `|` after it, before any line of the text that starts with a `[` behind indentation and list or
quote marks, and that closes with a run of the same mark at least as long, at most three spaces in, with only spaces
after it. A fence right below a line of text, in a list item or a quote takes joiners, and so does every later fence in
the text after a fence line that opens no such block, after a closing run four or more spaces or a tab in or with
anything but spaces after it, after a line that starts to the left of an indented opening fence, after a line with a
tilde or the start of a bare address (`www.`, `http`, `ftp:`), and after a line that starts with a `[`. Such a line may
open a link reference definition such as `[r]: /u "`, whose label and title `marked` reads on over blank lines and fence
lines, so Orbit no longer tries to tell where a definition ends. The cost, beside the joiner in inline code: a code
block anywhere after a task item such as `- [ ] Do it`, a line that starts with a link such as `[docs](/docs)`, or a
definition carries joiners in its `<` and `![`, which a person does not see but a copy of the code carries. A text
that follows, with no tool call between, a text that ended inside a block or a line that may go on, or one after which
no fence is taken as code (a `[` line, for one), takes joiners in every fence, since a client may draw the two as one
block (a reply cut off at its output limit and its retry, for example); a fence that starts it is sent unchanged only where it would be after the lines that ended the text
before. Command, model and
mode names and descriptions, a session's title in `session/list` and a failed turn's error message are one line, with
control characters written out.

**Affects:** ACP clients that draw forms, Markdown or these names; scripts that match them.

**What to do:** Match on the text Markdown shows, not on the raw characters.

### A slash command's prompt is `/name args` in Copy, Mini, the VS Code chat and ACP

The terminal UI's message menu Copy, Mini's replay of a resumed session, the VS Code chat when it reopens a session and
an ACP client's `session/load` replay now show a slash command's prompt as the command you typed, `/name args`, as the
terminal UI's rows and transcript do. The expansion is still what the model reads.

**Affects:** people who copy or replay a command's prompt.

**What to do:** Nothing.

### A shell command over 10,000 characters is asked about as a whole

The shell analysis already treated a command longer than 10,000 characters as one it cannot read, but the older
command scan, the scan for redirections and the scan for paths read inputs of any length, and a very long one could stop
the parser for the rest of the process, so later commands were misread. All of them now refuse such a command before
reading it, and the command is asked about as a whole. Each read
also starts from a fresh parser, so a slow earlier command no longer changes how the next one is read.

**Affects:** people who approve very long shell commands.

**What to do:** Nothing.

### A session keeps its permission mode, and `permission_mode` sets the mode a new one starts in

The permission mode (default, accept-edits, plan, bypass, dont-ask or auto) is now kept with each top-level session on
the server, so it survives a server restart, and a session the server recovers after a restart goes on in the mode it
was left in. A subagent session has no mode of its own: it follows its top-level session's mode, read again at each
check. Plan is still the plan agent, and the mode kept beside it is what leaving plan returns to. A session without an
agent of its own runs as the configured default agent, so when that default is plan (`default_agent: "plan"`) the
session is in plan, and selecting another mode switches it to build, as approving a plan does. The mode is read once the folder's plugins are
active, as the session's runner reads its agent. When a top-level session has moved to a folder whose services cannot
start (a worktree that was removed, say), a subagent session left behind reads what the top-level session records,
never wider than default: plan when it runs as the plan agent, dont-ask when that is its mode, and default otherwise,
with one log line.

A new top-level session starts in the mode its client asks for, else in the new `permission_mode` key of the folder's
config, else in default. Requested bypass that organization policy turns off (`disable_bypass_permissions`) refuses
the session. Configured bypass that policy turns off starts the session in default, with one log line. A value Orbit
does not know reads as default, with one log line. A project's `orbit.json`, `.orbit/orbit.json` or `orbit.local.json`
in a folder that is not trusted cannot set the key. A fork starts in default, even when its source is in bypass, and
keeps plan only through the agent it copies. A folder's config is read for this without starting the folder's
services, so creating a session still starts none of the folder's plugins or MCP servers and watches none of its
files. A session that asks for no mode in a folder whose config cannot be read starts in default, with one log line; a
session that asks for a mode starts in it there too, and a requested bypass that policy turns off is still refused.

Apart from plan, whose agent has its own rules, a mode does not yet change how a request is answered; a later change
does that. `Session.Info` now carries
`permissionMode` and `allowBypass`, which a server from before this change leaves out.

**Affects:** people who want their sessions to start in another mode, and code built on `@orbit/core`: `Session.create`
takes `permissionMode` and `allowBypass` for a top-level session and can fail with `PermissionMode.UnavailableError`.

**What to do:** Nothing. To start sessions in another mode, set `"permission_mode"` in your own config.

### A mode selected for one run is undone by the server when the run's work ends

`PermissionMode.select` takes `scope: "run"`: the selection holds for the session's busy period that is running when
it is made, or else the next one to start, and the server puts back the mode and bypass availability the session had
before. When the run's selections, the first or one sent again during the busy period, left the session on the other
side of plan from where it was, the undo first switches back to the agent the session ran as when the run first
selected. It does not when an agent switch by another client or a plan tool came after the run's latest selection, or
when such a switch was the first one after the run selected and the session had no agent of its own, since that switch
does not say which agent the session ran as.
A selection that enters or leaves plan now names in its agent switch the agent the session ran as, even when the
session had no agent of its own and ran as the configured default. The undo is written when that busy period ends,
whether it finished, failed, the person stopped it, or the server stopped it after its folder was quiet for the
inactivity limit, and before the session can be seen idle, so a client that waits for idle and then selects the run's
mode again before its next prompt sets it for that prompt's busy period. Prompts that the busy period's work delivers
before it ends stay inside it. Sending the run's selection again while one is waiting to be undone keeps the first
target and belongs to that same busy period, so it is undone with it. A server that shuts down, or stops, before the
busy period ends keeps the selection until it next starts, and that start undoes every such selection before it
admits any request or resumes any work: the managed server, `ServerFetch.make` and the SDK host wait for the undo
(`SessionRestart.revertRuns`) before they serve, and only resuming the claimed work runs in the background. The
server also records which server process made the run's selection, since a selection ends with its process. A busy
period that another server process on the same database starts for the session or one of its subagent sessions, such
as the managed server after the CLI's private server stopped or died, undoes it before that busy period claims that
session, and a run's selection made
on another process undoes it before it is recorded in its place; the process that made it keeps it for its own busy
period. A server without the managed lifecycle never recovers, so when it stops it undoes the selections its own
process made (`SessionRestart.revertOwnRuns`) and leaves those of other processes alone. Any selection made without the scope while one is waiting, by another client, cancels the undo, so
it is never overwritten, even when it selects plan or the mode the run already set. The undo puts back only what the
server allows at the moment it is written, at the busy period's end or at the next server start, decided as starting a
session decides it. When the server refuses bypass then, because it runs as root without `ORBIT_SANDBOXED`, because the
managed settings set `disable_bypass_permissions` or a `permission.mode` statement that denies bypass or cannot be read,
or because a `permission.mode` statement in the config the session's folder reads denies bypass, the undo puts back
default instead of a target of bypass, puts back any other mode as it was, and turns bypass availability off. Lifting
that reason later puts back neither. The undo reads policy after the folder's config, so a policy change that lands
while it reads that config decides it too; one that lands after the undo read policy moves the session to default once
the undo is written, as policy moves any session kept in a mode it turns off. A target of auto is undone to default.
When the folder's config cannot be read at
that moment, or does not answer in time, none of its statements applies to the undo, and the server logs one
line. A run that selects a mode and is
stopped before it sends any prompt, while the server it selected on keeps running, leaves the selection in place until
the session's next busy period on that server ends, or until another server process starts one for the session or one
of its subagent sessions; until then, every prompt to one of its subagent sessions on that server runs in the
selected mode too.

**Affects:** code built on `@orbit/core` that selects a mode for a headless run, and code that builds the server's
application layer itself and calls `SessionRestart.resumeSuspendedSessions`.

**What to do:** Nothing. Clients that change a session's mode for one run can pass `scope: "run"`. Code that starts
recovery itself awaits `SessionRestart.revertRuns` before it serves requests, as the server does; the undo runs once, so
the resume that follows does not undo it again.

### An imported session runs under your own rules, mode, model and agents

`orb session import` and `POST /api/experimental/session/import` used to copy a session file's permission rules, agent
and model into the imported session, and kept any session ID that began with `ses`. An imported session now takes none
of them from the file: its rules come from your config, it starts in your folder's configured `permission_mode` (or
default), as a new session does, and it runs on your configured model. The file's history does not choose the next turn
either: an imported prompt keeps no `turn` (its step, cost and token limits, fallback model and output format), and an
imported synthetic message keeps no `metadata.notice`, so neither a notice that switched to a fallback model nor any
other notice counts toward your next turn. The first prompt after an import of a session exported in the middle of a
turn still joins that turn, as the note on turn options above says, but takes no limits or model from it. The file's
agent is kept only when the folder has an agent of that name that is not hidden, and is otherwise dropped with one log
line, so the session runs as your default agent. The same goes for the agent a session goes back to when it leaves Plan
mode, by selecting another mode or by approving a plan: the agent its history says it planned from is kept only when the
folder has it and it is not hidden, and otherwise the session leaves Plan mode for your default agent, with one log
line, whether the history came with an imported file or the agent was removed after the session entered Plan mode. A
session ID that does not have the exact generated shape (`ses_`, 12 lowercase hexadecimal digits, then 14 letters or
digits) is refused before anything is written: the route answers 400 with an `InvalidRequestError` whose `field` is
`info.id`. This includes the export of a session you created under an ID of your own (with `orb --session <id>` or the
`id` on `POST /api/session`) when that ID lacks the generated shape, such as `ses_mywork`. Message IDs are unique across
every session stored on a machine, so a file with a message ID that a stored session already holds (such as the session
it was exported from, while that session is still there) or that repeats an earlier message of the file is refused
before anything is written too: the route answers 400 with an `InvalidRequestError` whose `field` is
`messages.<index>.id` and whose message names the stored session, where it used to answer 500. The text of the file's
prompts (and of the skills they carry), of its synthetic, system and skill messages, and a shell message's command are
stored with any `<system-reminder>` or `<system-update>` tag escaped, so the model reads it as text; this includes
Orbit's own reminders in a session exported from Orbit. A prompt's text and its skills' text are escaped together, so a
tag cut across them is escaped too. A system message from the file is stored as an ordinary notice and reaches the model
as user text, not as a system message. A compaction that kept a provider's own context window is dropped with a log
line, and the model sees the conversation it replaced instead. A move recorded in the file (a session moved to another
folder) is stored as naming the folder you import into, on both sides, so the session's diffs and rewind look only in
that folder and never in a folder, network share or workspace the file names; the transcript shows such a move as a move
to that folder.

**Affects:** people who import sessions from files, scripts that build session files with IDs of their own, and code
built on `@orbit/core`: `SessionTransfer.import` can fail with `SessionTransfer.InvalidError` and
`SessionTransfer.MessageConflictError`, and `PlanMode.exitAgent` takes agents that can `resolve` as well as `select`.

**What to do:** When an import is refused for its ID, put a new generated ID (from `Session.ID.create()` in
`@orbit/core`) in the file's `info.id` and import it again; the session's history imports under that ID. On the machine
the session was exported from, remove that session first (`orb session delete <id>`), or the import is refused for its
messages, whose IDs the file keeps. When an import is refused for a message, remove the session the refusal names before
importing the file again. To use the imported session in another mode or with another model or agent, select it after
the import.

### The server decides when bypass and auto can be used, and moves sessions out of them when policy changes

The server now decides, in one place, whether bypass and auto may be used: for a session that asks for a mode when it is
created, for one that starts in its folder's `permission_mode`, and for a later selection. Default, accept-edits, plan
and dont-ask are always available. A refused request or selection fails with `PermissionMode.UnavailableError`, which
now carries `reason` and `message` beside `mode`, and writes nothing. The reasons, checked in this order, are:

- `environment`: bypass while the server runs as root (user 0) on Linux or macOS. Set `ORBIT_SANDBOXED=1` (or `true`)
  in the server's own environment when it runs in a sandbox, such as a container; nothing else is guessed. Windows is
  not checked.
- `managed`: managed settings set `disable_bypass_permissions`, or the new `disable_auto_mode`; a managed settings file
  is there and could not be read (a folder in its place, a file that is not JSON), since what it turned off is then
  unknown; or a `permission.mode` statement denies the mode.
- `not_allowed`: selecting bypass on a session that was not created in bypass or with `allowBypass`. Before, any
  session could select it.
- `unsupported`: auto, which nothing in this build can decide requests for.

The new policy action `permission.mode` goes in `experimental.policies`:
`{ "action": "permission.mode", "resource": "bypass", "effect": "deny" }`. Its statements are ranked by scope as the
other actions' are, with the organization's last, so a project's `allow` does not lift your own `deny`. Only `bypass`
and `auto`, written exactly, are honoured; a statement for another mode or a pattern is logged once and ignored. A folder
that is not trusted cannot add one, as before for `experimental`.

A configured mode that is unavailable starts the session in default, with one log line and the notice in the mode's
state, as a configured bypass under `disable_bypass_permissions` already did. `allowBypass` is not recorded while bypass
is unavailable. When policy changes, every top-level session of the folder kept in bypass, or in auto, moves to default
at once, by one selection with the source `policy`; a plan session's kept mode moves too, so leaving plan lands in
default. The same happens when a folder's services start after the policy changed while the server was down, and when a
session moves into a folder whose own statements turn its mode off. A session also reads as default from the moment its
folder refuses its mode, before that move is recorded, so leaving plan then lands in default too. Lifting the policy
restores no mode, and bypass can be selected again on a session that may use it. A new server now reads the
managed settings when it starts, so the first session it creates already obeys them.

The `warning` line that `--format json` and `stream-json` print when managed settings refuse `--auto` or `--yolo` now
writes U+2028, U+2029 and other control characters as escapes, so it stays one line. Since `bypass` in
`config.effective` is now false for each of these reasons, the notice that `orb`, `orb run`, `orb loop`, flow and eval
print, the TUI's auto-accept toast and the feedback a flow `auto` node gets no longer say that the organization's managed
settings turned bypass off: they say the server does not allow it, because its settings or its organization's policy
turn it off or it runs as root without `ORBIT_SANDBOXED=1`. When the server does not report `permissions` (it is older)
or cannot be asked, the TUI's toast and a flow `auto` node's feedback no longer name those causes either: like the CLI's
notice, they say that it cannot be confirmed that the server allows it, and why (the server does not report it, or it
could not be asked). Before, the TUI showed no toast when the server could not be asked. In every case permission prompts
stay on and an `auto` node's asks are rejected. Showing the server's own reason for a refusal comes with each client's
change.

**Affects:** servers that run as root, organizations that manage settings, people whose config sets
`"permission_mode": "auto"`, and code built on `@orbit/core`: `PermissionMode.UnavailableError` has the new fields,
and `select` of bypass needs a session created in bypass or with `allowBypass`.

**What to do:** If the server runs as root inside a sandbox, set `ORBIT_SANDBOXED=1` in its environment. Otherwise
nothing; to turn a mode off, add a `permission.mode` statement or the managed key.

### Bypass, accept-edits and don't-ask now change how a request is answered

Before, a session's mode was kept but, apart from plan, did not change any answer. Now Permission reads the mode of the
session's top-level session at each check, so a subagent follows a mode selected while it runs. Rules are never
rewritten; the mode decides at the moment of the check.

- **Bypass** allows a call that would only be asked because nobody decided it: no rule matched, the built-in question
  for a folder outside the project asked, or a rule of the default posture asked. It still asks for an ask rule that you,
  a project, an agent definition or a session wrote (the built-in `.env` asks included), a managed ask, an ask a plugin
  hook adds, a tool that waits for a person (`AskUserQuestion`), and a place that a link in a folder you have not
  trusted leads out to. Deny rules still deny. Once policy turns bypass off, a session kept in bypass allows nothing
  more at its next check, even before its move to default is recorded. A `!` span of a command that you run is decided
  as the same command through the shell tool is, so bypass answers its question for a folder outside the project.
- **Accept-edits** allows the same kind of question only for an edit (Edit, Write, NotebookEdit, Patch) whose every
  place, followed through links, is in the session's folder or the project's worktree, and for a shell command made of
  `mkdir`, `touch`, `rm`, `rmdir`, `mv`, `cp` and an in-place `sed` substitution alone (in PowerShell, `Set-Content`,
  `Add-Content`, `Clear-Content` and `Remove-Item`), with arguments that can be read before it runs and every place
  it names inside. A command list that mixes in any other command, even a read-only one, or that reads a file by a
  redirect (`mkdir made < in`), is asked as before. The question for a folder outside the project is never answered by
  accept-edits, and a session folder or worktree that is the root of a drive counts as no working directory, for the
  file tools as for the shell. A plugin tool that does not ask about its own calls and is declared as an edit names no
  place, so accept-edits keeps asking about it; bypass allows it.
- **Don't-ask** refuses whatever would still be asked once the plugin hooks and the managed rules have spoken, with a
  message naming the mode that the model reads as the tool's result. Nobody is asked and no question is created. A
  plugin hook's allow of a call that no rule asks about still runs it. A tool that puts its own question to you is
  refused the same way, whatever allows it (a rule, a plugin hook or a managed allow), and shows nothing:
  `AskUserQuestion`, `ExitPlanMode`, a plugin tool declared as waiting for a person, and `WebSearch` when no search
  provider has been chosen yet, since its first search asks you which provider may receive your queries. A plugin
  hook's refusal of such a call keeps its own reason. `EnterPlanMode` asks nobody, so it no longer counts as waiting
  for a person and runs in don't-ask.
- **Default** and **plan** answer as before. Plan keeps its rules until a later change.

Two more changes come with this:

- A `permission.evaluate` plugin hook that sets `allow` no longer allows a call that an ask rule someone wrote covers, in
  any mode. Before, the hook's allow won over such a rule. A hook's allow still answers the question no rule wrote.
- When a top-level session's mode or agent changes (a selection, leaving or entering plan, a move to default by policy),
  each question still pending in its family is decided again, plugin hooks included, in whichever folder a session of
  the family runs (a child that entered a worktree included). One that is now allowed is answered as approved once, and
  closes for clients like a reply; one that would now be refused, or still asks, stays for the person. A person's reply
  and this re-check never both answer the same question. A check that was waiting in a plugin hook when the mode
  changed is decided by the mode in force once the hooks are done, whichever way it moved and however many times: the
  hooks are handed that mode's answer and decide again (under a managed ask too), the mode is read again after them,
  a managed allow then lifts a question no rule wrote, and only then does don't-ask refuse what is still asked or a call
  that waits for a person. So the check is decided as a new check made at that moment would be: one that bypass or
  accept-edits allowed before the hook is asked in default and refused in don't-ask unless a plugin hook or a managed
  allow answers it, one that default asked about runs in bypass, and one held while you select bypass and then
  don't-ask is refused. A plugin hook's refusal stands. A question that is still asked names the mode it was decided
  in.

`Permission.Request` has a new optional `mode`: the mode the session was in when the question was asked. A server
older than this leaves it out.

Orbit's default rules still allow almost every call without a question, so for now bypass mostly answers the question
for a folder outside the project, and accept-edits an edit or file-system command that no rule speaks to.

**Affects:** people who use bypass, accept-edits or don't-ask; plugin authors whose `permission.evaluate` hook sets
`allow` to override an `ask` rule; clients and SDK callers that read permission requests (the new `mode`); and code
built on `@orbit/core`: `Permission.AssertInput` takes `traits` and `fileEdit`, a check names its tool's traits or
takes them from the running tool call (`Permission.CallTraits`), and a check with neither is never lifted by a mode.
A check whose traits say the tool waits for a person is refused in don't-ask. A tool that shows a form of its own only
sometimes calls the new `Permission.Service.consult` first, which refuses in don't-ask. `ShellPaths.Facts.fileEdit` is
now true only for the command lists above, and true for an in-place `sed` substitution.

**What to do:** Nothing for most setups. A plugin that relied on its hook's allow to lift your own ask rule should ask
you to remove or narrow that rule instead.

### Deny and ask rules hold across documents, sessions and saved approvals

Rules are no longer one list where the last match wins. Each list is decided on its own: an agent's own rules (Orbit's
built-in ones and its `agents.<id>.permissions` entries), each config document's top-level `permissions`, the
session's rules and your saved "Always" approvals. Inside one list the last rule that matches still decides, so a
document can still carve out of its own deny (`Edit carve/* deny`, then `Edit carve/open.txt allow`), and an
`agents.<id>.permissions` allow still widens that agent's own deny. Across lists, a deny from any of them denies, an
ask that a rule wrote asks over every allow, and only the question nobody wrote is lifted by an allow from another
list. That question is the one no rule speaks to, every agent's default question for a folder outside the project,
and Plan's ask before each shell command, which a mode puts on that agent.

Inside a list, the last rule that matches decides only among the rules of one ordered list: Orbit's own rules, and each
document's legacy rules (its v1 `permission` key, `tools` map and legacy `permissions` array). A deny that a document
wrote holds against every other rule of the list: against the same document's native `{ allow, ask, deny }` rules, at
the top level or in `agents.<id>`, and against another document's `agents.<id>` rules for the same agent. An ask that a
document wrote holds against the other rules of its own block (its top level, or its rules for one agent) in either
syntax; a later document's rules for the agent still answer it, as before. Before, a native `allow: ["Read"]` undid the
same document's `permission: { read: { "~/.ssh/*": "deny" } }`, `allow: ["Bash"]` undid `tools: { bash: false }`, a
native allow undid the same block's legacy ask, and a project's `agents.build` allow undid your own `agents.build` deny
(`permission/managed-precedence.test.ts`, "the person's top level" and "the person's agents.build" rows of "a file's
native allow never lifts its own legacy deny or ask", the generated row "a deny any document wrote wins over every allow
and ask", and "a deny a document wrote is a floor in its list"). A document's allow still lifts a deny of Orbit's own,
such as Explore's.

Before, a later document, a session or a saved approval could lift an earlier deny or ask: a project's
`Bash * allow` undid your own `Bash git push * deny`, a document's `Read * allow` undid the built-in ask before reading
a `.env` file, an "Always" for `Bash *` undid your `Bash git push * ask`, and a top-level allow widened what a
built-in agent such as Explore denies (`permission/floor.test.ts`, "every deny and every written ask holds against what
comes below it (F1 to F24)", "the .env ask survives read *" and "a saved always lifts only the default ask").

A question that a rule wrote no longer offers "Always": an approval saved from it could never lift it. The `.env` ask
and a configured ask such as `Bash git push * ask` therefore carry no `save`, so the terminal UI, Mini, ACP and the VS
Code card offer no "Always" for them, and the `permission_request` line of `orb run --format stream-json` has nothing
to save. The question for a folder outside the project still offers "Always" (`permission/always.test.ts` and the
client rows it names).

The desktop browser plugin no longer writes `browser * deny` into every agent, since under these rules an agent's deny
would hold over the `browser * allow` an attachment gives the session. Its tools are instead offered only to a session
with a desktop browser attached, from the step after it attaches until it ends: a session with none finds no browser
tools in Code Mode, and its Code Mode instructions are as short as before. An attachment's allow lifts only the question
that no rule wrote, so your own `browser` deny, and an agent that denies what it does not name, such as Explore, still
refuse an attached session (`permission/browser.test.ts`).

A plugin tool can do the same with `options.available`, a function of the session ID that is asked each time a session's
tool list is built: only an answer of exactly `true` offers the tool to that session, and a tool that leaves it out is
offered to every session as before (`tool-registry.test.ts`, "a tool offered only to the sessions it is available to").

**Affects:** setups whose documents, session rules or saved approvals relied on a later allow to undo a deny or an ask
of another list, a document's native allow to undo its own legacy deny or ask, or one document's `agents.<id>` allow to
undo another's deny; and anyone who answered an `.env` or a configured ask with "Always". An agent that denies what it does
not name, such as Explore, no longer uses an attached desktop browser.

**What to do:** To allow what one list denies or asks about, change that list: remove or narrow the deny or the ask in
the document that has it, or for one agent add the allow to its `agents.<id>.permissions` (which still lifts a deny
of Orbit's own for that agent).

### A `!` path rule takes back only what its own document matched

A native `Read(!…)` or `Edit(!…)` rule takes back a match, as a later `!` line of a `.gitignore` file does, only from
the earlier rules of the same effect, tool and anchor that its own document block wrote: a document's top level, or its
rules for one agent. Rules that no document wrote (a session's, Orbit's own) are one block. An agent's rules hold every
document's `agents.<id>` rules for it, and `~/`, `//`, `=` and session-relative patterns, and the `/x` patterns of two
documents in one folder (`orbit.json` and `orbit.local.json`), stand for the same place in every document. Before, a
later document's `!` rule took back what another document's rule for the agent matched, so a project's
`agents.build.permissions: { deny: ["Read(!~/.ssh/*)"] }` undid your own `agents.build` deny of `Read(~/.ssh/*)` and the
secret was read (`permission/managed-precedence.test.ts`, "a project's agents.build deny of !~/.ssh/* does not take back
the person's agents.build deny of it", its ask and local-document rows, "a ! rule takes back only what its own document
block matched, for every anchor and effect", and the generated row "a document's negation never takes back another
document's deny"). Inside one document it still narrows: `deny: ["Read(src/*)", "Read(!src/ok.txt)"]` denies
`src/no.txt` and not `src/ok.txt` ("a document's deny of !src/ok.txt still takes back its own deny of src/*").

A folder that is not trusted supplies no `!` deny. Its documents are not read at all until it is trusted; where an
untrusted document or agent file is cut down instead, its `!` denies of Read and Edit go with its allows and asks, and it
lists `permissions` as withheld ("ConfigTrust.sanitize keeps an untrusted document's plain denies and withholds its
negated ones", and "the person's agents.build deny of ~/.ssh/* holds against an untrusted project's deny of
!~/.ssh/*").

**Affects:** setups that wrote a `!` rule in one document, or in an agent file, to narrow a rule of another document.

**What to do:** Narrow the rule in the document that has it, with a `!` rule beside it there.

### Rules say where they came from

Every permission rule that the server holds now has an optional `origin`: where it was read from (`builtin`, `agent`,
`config` with the document's scope and path, `managed`, `session` or `saved`) and, for a rule Orbit makes for its own
purposes, its mark (its own folders, a mode's rule, the default question, the Plan agent's folder) and the folders an
allow Orbit writes for a folder is held to (`Agent.heldFolders`). The protocol's `Permission.Rule` has the new optional field, and an agent's rules carry
it. The server sets it itself: every place that reads rules from outside
(a config document, an agent file, a managed file, a session's create or update, a session file's import) drops the
`origin` a rule brings and sets its own, and a session keeps none in what it stores
(`permission/origin.test.ts`). Because the mark is a field and no longer the rule object, a copy of one of Orbit's
rules keeps it (`agent.test.ts`, "each mark reads the same on a clone as on the rule it was made on").

`@orbit/core` code can decide a check without asking anyone through `Permission.Service.check`, which names the stage
that decided (`floor`, `policy`, `network`, `managed`, `explicit-ask`, `allow`, `mode`, `default`, or `closed`) and the
rule (`permission/check.test.ts`). `allowed` is true when it allows, and `denied` when it denies by a rule, a policy or
a managed setting, not by don't-ask's refusal.

A plugin's agent `transform` gets each agent as an `EditableAgent` (`packages/plugin/src/effect/agent.ts` and
`promise/agent.ts`): its fields stay editable, while its `permissions` list holds whole rules, read-only to the type
checker, which a transform adds, removes or replaces and never edits in place, so each keeps the origin Orbit gave it.

**Affects:** clients and SDK callers that compare rules they read back; code built on `@orbit/core`; a plugin that
edited a field of a rule in an agent's `permissions` in place.

**What to do:** Nothing, except in such a plugin: replace the rule with an edited copy instead. A client that sends
`origin` with a rule sees it dropped.

### The permission mode over the API

A client reads and sets a session's permission mode through the server (`server/test/session-permission-mode.test.ts`):

- `GET /api/session/:sessionID/permission-mode` (`session.permissionMode.get`) answers the mode in force, the top-level
  session it belongs to (`root`), `allow_bypass`, `notice`, and two new lists: `available`, the modes a selection would
  accept now (in the order default, accept-edits, plan, bypass, auto, dont-ask), and `unavailable`, every other mode
  with its `reason` and the server's `message`. They are read again on each request, so a client re-reads them after
  `config.updated`.
- `POST /api/session/:sessionID/permission-mode` (`session.permissionMode.set`) takes `mode`, and optionally
  `allow_bypass` (make bypass available, or take it away), `expected` (the mode the selection replaces: when the session
  is in another one, nothing changes and the answer is 409 `ConflictError`) and `scope: "run"` (the server undoes the
  selection when the busy period after it ends, or when it next starts). It answers with the state after the selection.
  Selecting the mode the session is in publishes nothing, unless the selection also changes `allow_bypass`, has
  `scope: "run"`, or comes while a `scope: "run"` selection is armed. Such a selection is recorded: the first gives or
  takes bypass (`core/test/permission/mode-select.test.ts`), the second arms the undo or keeps it armed, and the third
  disarms it (`core/test/permission/mode-run-scope.test.ts`). An unknown mode is a 400. Keeping bypass while taking
  `allow_bypass` away, by selecting bypass or by selecting plan while the session keeps bypass to return to, is a 400
  `InvalidRequestError` with `kind: "bypass_in_use"`. As at creation, `allow_bypass: true` is recorded only while
  bypass would be available with it, so under a policy that turns bypass off it records nothing and the session does
  not get bypass when the policy lifts (`core/test/permission/mode-select.test.ts`).
- A subagent session follows its top-level session: setting its mode is a 400 `InvalidRequestError` with `kind:
  "child_session"` that names the top-level session, and its `GET` reads the top-level session's state.
- `POST /api/session` takes `permission_mode` and `allow_bypass` (`server/test/session-create-mode.test.ts`). A mode
  that cannot be used fails the create before any session is written. Creating in bypass with `allow_bypass: false` is a
  400 `InvalidRequestError` with `kind: "bypass_in_use"`, as the set answers it, decided before availability, so it is
  the answer even where policy also turns bypass off (`sdk/test/permission-mode.test.ts`). With `parentID`, either field
  is a 400 with `kind: "child_session"`. Bypass becomes available through `allow_bypass` (at create or set), or a create
  whose session starts in bypass: the mode it requests, or, when it requests none, a configured starting
  `permission_mode: bypass`, as an import also starts. A configured bypass is your own config's or a trusted project's,
  never an untrusted folder's (`core/test/permission/mode-trust.test.ts`), and never the imported file's own
  `allowBypass` (`core/test/session-transfer.test.ts`). A create that requests another mode gets no bypass from a
  configured bypass. Each gives it only while the server's environment and policy
  allow bypass, and a selection with `allow_bypass: false` takes it away ("bypass availability comes from these ways and
  no other" in `server/test/session-create-mode.test.ts`). The undo of a run's selection puts it back as it was before
  the run, so it gives back bypass that a run-scoped `allow_bypass: false` took away ("a run-scoped selection is
  reverted by the server" in `server/test/session-permission-mode.test.ts`). `PermissionMode.Inputs.allowBypass` keeps
  the full list. A create with
  `allow_bypass: false` starts a configured bypass in default instead. Keys named `session.allow_bypass` or
  `session.permission_mode` reach nothing.
- A mode that cannot be used is refused with one of two tagged errors, each with `mode`, `reason` and `message`: 403
  `PermissionModeForbiddenError` when policy forbids it (`managed`: organization policy; `not_allowed`: the session was
  not given bypass, or it was taken away, and its message no longer says this was decided when the session was created)
  and 400 `PermissionModeUnavailableError` when it cannot run here (`environment`: the server runs as root outside a
  sandbox; `unsupported`: auto, which nothing can decide yet). A reason a client does not know is a newer server's, and
  comes as a 403. The generated promise and effect clients and the SDK hosts hand both to the caller under their tags
  (`client/test/permission-mode-errors.test.ts`, `sdk/test/permission-mode.test.ts`), with one exception: the effect SDK
  host's `sessions.create` creates through core, past the route, so it fails with core's
  `PermissionMode.UnavailableError`, which carries the same `mode` and `reason`, or, for bypass with `allow_bypass:
  false`, core's `PermissionMode.BypassInUseError`, with the route's message.
- `PATCH /api/experimental/config` takes `permission_mode`, written to your own global config; `null` removes it
  (`server/test/config-permission-mode.test.ts`).

`@orbit/core` code: `PermissionMode.Service.select` takes `allowBypass` and `expected`, and fails with the new
`PermissionMode.ConflictError` and `PermissionMode.BypassInUseError`; `Session.Service.create` can now also fail with
`PermissionMode.BypassInUseError`, for `permissionMode: "bypass"` with `allowBypass: false`; `Permission.ModeState` has
the two new lists.

**Affects:** clients and SDK callers that manage the permission mode, and code built on `@orbit/core`.

**What to do:** Nothing. A client talking to an older server gets a 404 from these routes and should keep its own
handling.

### A tool that a list of rules denies as a whole is not offered, managed rules included

A step no longer offers the model a tool that any one list of rules denies as a whole: the list's last rule for the tool
is a deny of `*`. The lists are the agent's own rules, each config document's, the session's, and the managed rules with
the managed rules for that agent. The tool leaves the tool list and the Code Mode catalog, and an MCP server's
instructions leave the request when none of its tools is left. An `Agent <type> deny` in any of those lists takes the
type out of the agent listing, and a `skill <id> deny` takes the skill out of the skill listing. Before, only the
agent's and the session's rules counted, merged into one list where the last rule won, so a managed deny hid nothing and
a project's later `Bash * allow` showed a shell that your own document denied (`permission/visibility.test.ts`, "a deny
in ... hides each door", "a project's later allow does not show a tool the person's document denies wholly" and
"Explore's built-in deny hides each door, and the person's later allow does not show it"). A deny with content
(`Bash rm *`) hides nothing, and neither does a list whose own last rule for the tool allows ("controls").

Each step reads the rules once, so every listing of a step agrees with its tool list, and a change applies from the next
step: a managed deny written while a prompt waits hides the tool from that prompt's step, and the agent listing then
withdraws the agent in a message after the first listing ("a managed change hides the tool on the next step", "a change
fired before a step's snapshot is read is seen whole by it and by the next step"). A call to a tool that a step offered
before the deny landed is still refused ("a hidden tool's call is refused").

**Affects:** people and organizations that deny whole tools, agent types or skills, managed settings in particular. Code
built on `@orbit/core` that passed a ruleset to `Tool.Service.snapshot` or to the `load` of `SkillInstructions`,
`McpInstructions` or `AgentInstructions`: each takes the predicate that `Permission.Service.hidden` returns now, and
`Permission.hiddenBy` builds one from lists of rules.

**What to do:** Nothing.

### Grep leaves out files that a Read deny covers

Grep now asks your Read rules about each file a search of a folder finds, as Glob does, and leaves out every file that a
Read of it would be denied, in `content`, `files_with_matches` and `count` alike. The rules of your documents, the
session and managed settings all count, written relative or absolute (`tool-grep-read-rules.test.ts`, "each denied file
is left out of content, files_with_matches and count"). A file is left out before the results are sorted, counted or
paged, so a page of 10 holds 10 files you may read and the offset it names counts only those (the "a page of 10" rows).
Grep and Glob ask ripgrep for more while the files left in do not fill the page, up to 5,000 results past the page, so
a page far into the results is filled as one at the start is ("a page far into the results is fetched past the denied
rows before it"). A search that stops at that cap while ripgrep still had more is never shown as complete: Grep names
the offset after the files it kept, or, when it kept none, says the search stopped early instead of only "No matches
found", and Glob says where its list stops ("a search that stops at the cap with 0 results left in says it was cut
short" and "... with 2 results left in ..."). The 30 second search timeout covers every fetch: a search that runs out
fails as before and returns no row ("a timeout with denied rows fetched first returns no denied row"). A file whose
check fails is left out alone ("a check that fails drops only its file"), and a search whose checks run after the
session's permissions have shut down returns no file ("a service closed before the files are checked keeps none"). Only
a deny leaves a file out: the built-in ask before reading a `.env` file neither stops a search nor asks ("control: ...
an ask does not stop a search"), in don't-ask mode as well ("don't-ask mode's refusal of a found file's ask does not
drop it").

When the folder that Grep or Glob searches is reached through a link, each file found in it is also decided by where the
link leads, so a deny written for the real place holds there, in a trusted project ("a deny of the real place holds for
a file found through the link") and in one that is not trusted, where the link leads out of it ("... through a link out
of an untrusted project"). Glob's question names the folder it searches as resolved in `metadata.root`, the same value as
`metadata.path`, instead of the call's spelling (`tool-search.test.ts`, "Glob metadata root is the resolved place").

**Affects:** anyone whose Grep calls returned lines of files their Read rules deny, and clients that showed Glob's
`metadata.root`.

**What to do:** Nothing.

### Read, Edit and external_directory rules ignore case on Linux and macOS too

A rule for `read`, `edit` or `external_directory` now matches a path whatever the case of its letters, on every
platform. Before, it ignored case on Windows only, so on Linux and macOS a deny of `~/.ssh/*` did not refuse a read of
`~/.SSH/id`, which a case-insensitive volume (the macOS default) opens as the same file
(`permission/rules.test.ts`, "native and legacy Read, Edit and external_directory rules match another case of the name").
Rules for other actions, such as shell commands, keep their case on Linux and macOS.

An allow widens the same way: on a case-sensitive volume, an allow of `src/*` now also allows `SRC/x`, a different
folder there.

**Affects:** people on Linux or macOS whose path rules rely on the case of a name.

**What to do:** Nothing for denies and asks. If an allow must not reach another folder whose name differs only in case,
add a deny for that folder after the allow.

### A session keeps its own working directories

Besides `additional_directories` in the config, a top-level session now keeps a list of its own working directories:
`directories` on the session, written by `WorkingDirectories.set` in `@orbit/core` and recorded as the
`session.directories.updated` event. A folder in it is reached without the folder question, as one in the config is.
Its subagents use their top-level session's list, a folder added while one runs included, and a folder question a
subagent waits on is settled once, as allowed, when a folder added to the list covers it. The list stays after a restart
and after the session moves; a fork and an imported session start with none. A set refuses the whole list, and keeps
the one before, when one entry is not a folder that is there, names a network share or device path, holds `*` or `?`
(outside Windows also `\`) as written or where it leads, or holds a null byte or is relative to another drive. Setting
the list the session already has, in any spelling of its folders, records nothing. The model is told the folders in an
update to its history, so the start of the prompt does not change. `PUT /api/session/:sessionID/directories`, the SDK
and ACP set the list.

**Affects:** code built on `@orbit/core`, and clients that read sessions or their events: a session has a new optional
`directories` field and a new event. The database gains a `directories` column when this build first opens it.

**What to do:** Nothing.

### The model's session move asks about a folder outside the working directories

The model's `orbit_session_move` (`tools.orbit.session_move` in Code Mode) used to move a session to any trusted folder
without a question. It now reads the destination once, refuses a folder that is not trusted before it asks anything,
and asks the folder (`external_directory`) question about a destination outside the session folder, the project and
the working directories, naming the folder it then moves to. Turning the question down leaves the session where it is
and fails the call. A move through the API (`POST /api/session/:sessionID/move`) or a plugin's `session.move` asks
nothing, as before, and still refuses a folder that is not trusted.

**Affects:** people whose model moves sessions to folders outside the project.

**What to do:** Nothing. To let the model move to a folder without the question, add it to `additional_directories`.

### A session move to a network share or device is refused before anything reads it

On Windows, a session's move to a network share or device path (`\\server\share\…`, `//server/share/…`, `\\?\UNC\…`,
`\\.\…`), or to a folder that a link on the way leads to one, used to read the destination first and then answer as
for any folder: "Directory does not exist", or a refusal of an untrusted folder. Reading a share connects to its host
with your credentials. The move now reads only the links on the way and refuses such a destination before anything
else reads it, as an unavailable folder: `POST /api/session/:sessionID/move` and the SDK's `session.move` and embedded
`sessions.move` answer `InvalidRequestError` (HTTP 400) "Directory is unavailable: <folder>", and the model's
`orbit_session_move` fails without asking anything. The check is in core's session move, which a plugin's
`session.move` calls too (`packages/server/test/session-working-directories.test.ts`, "the move route refuses a share,
a device and a link to a share before anything reads it"; `packages/core/test/tool-session-move.test.ts`,
"session_move refuses a share, a device and a link to a share before anything reads it or asks";
`packages/sdk/test/embedded.test.ts`, "sessions.move fails with the HTTP endpoint's errors").

**Affects:** people and code that move sessions to a share or device path on Windows.

**What to do:** Move the session to a folder on a local drive.

### One PowerShell process reads PowerShell commands, and a slow command gets one of its own

To judge a PowerShell command, Orbit asks PowerShell's own parser about it. It used to start `pwsh` (or Windows
PowerShell) once for every command, with the command inside the start's arguments. Now one PowerShell process reads the
commands from its input, one at a time, and stays while Orbit uses it; commands asked together queue on it. Only when
every running process has been on its command for a quarter of a second does a waiting command start another one, up
to four, so a slow command holds up only itself. Only the first command after a process ends needs a start of its own,
and a command waits for a free process only while every running one is busy. A process with no command for 30 seconds
is closed, and so is one that does not answer in time; the processes end with Orbit as well.

A command that a running process does not answer in time is asked about as a whole, as before, and is no longer tried
again; one whose process had to be started for it is still tried once more. When a process stops without answering,
Orbit logs a warning with its exit code or signal and the last 2,000 characters it wrote to its error output, never the
command. A command over 4,500 bytes of UTF-8 is asked about as a whole on every system; on Windows the limit used to
follow from the length of a command line and came to nearly the same size.

**Affects:** people whose commands run under PowerShell, and anyone who watches Orbit's child processes: a `pwsh` or
`powershell` child, and up to three more while commands are slow, can now stay for 30 seconds after the last command
it read.

**What to do:** Nothing.

### Every pwsh that Orbit starts has PowerShell's usage data and update check turned off

PowerShell 7 sends usage data to Microsoft and checks for a new release unless `POWERSHELL_TELEMETRY_OPTOUT` and
`POWERSHELL_UPDATECHECK` say not to, and a long command gives it time to do both. Orbit now sets
`POWERSHELL_TELEMETRY_OPTOUT=1` and `POWERSHELL_UPDATECHECK=Off` for every `pwsh` it starts: the shell tool's commands,
hooks, the shell spans of a command template, terminals (persistent ones included), the PowerShell parser and the
processor check of the `orb` launcher on Windows. A value you set yourself is kept, so `POWERSHELL_TELEMETRY_OPTOUT=0`
still turns usage data on in your shells: one in your environment everywhere, and one in the settings' `env` wherever
that `env` applies (persistent terminals never receive the settings' `env`). Only the parser, which is Orbit's own and
never runs your commands, keeps both off whatever you set. Other shells get neither variable from Orbit.

**Affects:** people whose shell is `pwsh` (Orbit's default on Windows when it is installed) and who relied on its usage
data or release notice.

**What to do:** Nothing, or set either variable yourself to keep PowerShell's own behaviour.

### `--permission-mode` picks the mode a launch starts in, and the bypass flags ask the server for bypass

`orb -p`, `orb run`, `orb loop` and `orb mini` take `--permission-mode` with one of `default`, `accept-edits`, `plan`,
`bypass`, `dont-ask` and `auto`. Any other value is a usage error, and nothing starts. The server refuses `auto` in this
build, and the launch stops with its reason and exit status 1.

`--dangerously-skip-permissions` (now shown in `--help`), `--yolo` and `--auto` ask the server to start the session in
the bypass mode, and `--allow-dangerously-skip-permissions` makes bypass available to the session without starting in
it. `--permission-mode bypass` makes bypass available as well, so it selects bypass on a session that exists. Before, these flags made the client answer every ask with "once". The client now answers no ask on your behalf: an
ask that bypass keeps, such as one an ask rule of yours, a project's or managed settings asks, is rejected by a run that
prints its answer and exits, and goes to the controller of a `stream-json` input run. When the session starts in
bypass, `--auto` prints one line saying that it skips every prompt for now and that a later release makes it select auto
mode; `orb loop` prints it with its first run only.

A launch tries a bypass flag first, then `--permission-mode`, then the configured `permission_mode`, and starts in the
first one the server accepts. When policy turns bypass off, it prints one notice, which names no flag, and goes on with
the next one. Every other refusal ends the launch with exit status 1 and the server's reason, and no prompt is sent. A
server that runs as root without `ORBIT_SANDBOXED=1` names that variable in its reason, and stops `orb -p` and `orb mini`
whenever the launch makes bypass available, `--allow-dangerously-skip-permissions` alone included (`orb run` and
`orb loop` start a launch as `orb -p` does). On a session that exists, the launch stops before anything is selected. On
a new session the server can say so only once the session exists, so the session is created without bypass and stays,
and the launch stops after that. Interactive `orb` stops before the interface opens (see Clients).
A server that has no permission mode routes ends the launch with a line saying that the mode cannot be confirmed.
When the configured mode could not start, the run that creates the session prints the
server's notice once. `orb mini` with a mode flag opens its first session and applies the mode before it draws anything,
so whatever stops it is one line on stderr, with any control character in the server's reason written out, and exit
status 1.

A run that prints its answer and exits (`orb -p`, `orb run` and each run of `orb loop`) on a session that exists selects
the flag's mode for that run only, and puts back the session's own mode and bypass availability when it ends: on its own
end, a failure, SIGINT, SIGTERM or the end of `stream-json` input, also when the failure or the signal comes after the
selection and before the prompt. A signal waits for every selection the run sent that the server has not answered yet,
within the time limit below, and then puts the mode back, also for a selection whose answer was cut off; once the run
has ended it sends no selection. A signal that comes while the run is putting the mode back at its own end waits for
that. A `stream-json` input run selects the mode again before each message it admits. When another client changed the
mode during the run, the run leaves that change and says so in one line. Putting the mode back has a time limit: when
the server does not answer in time, the run says so in one line and ends, and the server undoes the run's selection
itself. A run that is killed is undone by the server when the session's work ends, or when the server next
starts. A fork keeps the flag's mode, and `orb mini` keeps the mode on the session it opens.

The `stream-json` init line has a `permission_mode` field, and a run that prints `stream-json` lines prints a
`{"type":"permission_mode","mode":...,"timestamp":...}` line for each mode selection of its session while it reads
the session's events.

ACP sessions have a `permission_mode` option, "Permissions", beside the agent, model and effort options. It lists the
mode in force and the modes the server would take now, and follows the server's changes. ACP never makes bypass
available, so choosing bypass on a session that was not given it is answered with the server's refusal.

**Affects:** scripts and CI jobs that run `orb -p`, `orb run` or `orb loop` with `--auto`, `--yolo` or
`--dangerously-skip-permissions`, programs that read the `stream-json` lines, and ACP editors.

**What to do:** A script that relied on these flags to approve what an ask rule asks about now has that ask rejected:
change the rule to `allow` for the commands the script needs. Otherwise nothing.

### Flow and eval `auto` nodes run in the bypass mode, and the run approves no ask

A node of `orb flow run`, `orb flow resume` or `orb eval` whose permissions are `auto` in a run with `--auto` (an agent
or verify node or a team member that sets `auto`, or a node that takes the run's default from `--auto`) now has its
session created in the bypass permission mode,
with bypass available to it. Before, the session was created in the default mode and the run answered each of its asks
with "once". The run now answers no ask with an approval: an ask that bypass keeps, such as one an ask rule of yours asks,
is rejected with feedback that tells the agent so. A judge of a verify node is never created in bypass, and neither is a
node whose own permissions are `reject`, nor any node of a run without `--auto` (see "A workflow file cannot start a
node in bypass without `--auto`" below).

When the server's settings or its organization's policy turn bypass off, the node's session is created again in the mode
it would have had without the request, and each of its asks is rejected with feedback that names that policy. The
managed notice is now printed on stderr by the run of `orb flow run`, `orb flow resume` or `orb eval`, once, the first
time a node is created without bypass that way, where before it was printed before the run whenever `--auto` was passed
and the server turned bypass off. A run without `--auto` asks for bypass for no node, so it never prints it. What a
run does for every other refusal of bypass, such as the root stop and a 403 whose reason this build does not know (see
"Flow and eval nodes name their mode, say when they skip prompts, and stop as root before the first node" below), is in
the table under [When the server refuses bypass](flow.md#when-the-server-refuses-bypass).

A run now opens no node session until the server's event stream is live, so it hears an ask made at once. When the
stream stops before that, the run fails with one line that says so. When it ends later, the run opens it again and
rejects what was asked in between, where before those asks were never answered. A resumed team run now also rejects
what the killed run left waiting on a member's session or on one of its subagents, before it prompts that session again.
Before, nothing answered such an ask, so the member's next turn could wait forever.

A YAML workflow whose `permissions` is not exactly `reject` or `auto` now fails with one line that names the node and
the value, before anything runs: at load for a value without a template, which the trust check of `orb flow run` and
`orb flow resume` reports too, and before the first node for a template that names only the run's input. A template that
names a node is checked when that node starts, and no node starts after it. Before, any such value was taken as a
rejection whose feedback said nothing, and an empty one left the node's asks unanswered. `permissions:` with no value
now fails the same way, where it took the run's default.

The `--auto` help text of these commands now names the bypass mode.

**Affects:** workflows and eval suites that use `permissions: auto` or `--auto`, workflows whose `permissions` is
empty or not a policy, and organizations whose managed settings turn bypass off.

**What to do:** A workflow that relied on `auto` to approve what an ask rule asks about now has that ask rejected:
change the rule to `allow` for what the workflow needs. Write `permissions` as `reject` or `auto`, or leave it out to
take the run's default. Otherwise nothing.

### A deny or ask written for a session folder's real place decides the files read through another spelling of it

A session started in a folder reached through a junction, a link, an 8.3 short name or a drive made with `subst` now
has a Read or Edit call's place also matched under the folder's real path. A deny or an ask written for where the file
really is (`C:\work\project\secret.txt`) now refuses or asks for a call that names it from the session's spelling
(`secret.txt` in `Q:\` or in `C:\work\PROJEC~1`). Before, only the spelling the session started with was matched, so
such a rule missed the call. An allow is still matched only against the place as named.

**Affects:** people who start Orbit in a folder through `subst`, a junction, a link or a short name and write rules for
the real path.

**What to do:** Nothing.

### A shell command that names a share, a device or a data stream is refused

On Windows a shell command that opens as a file a word naming a network share (`\\server\share\x`,
`//server/share/x`, `\\?\UNC\…`), a device (`\\.\pipe\x`, `\\?\Volume{…}\x`) or a data stream (`x::$DATA`,
`notes.txt:s`), such as `cat '//server/share/x'`, is now refused before it runs, with the same message the file tools
give for such a path. Before, the command was asked about, or ran where a rule allowed it, and a word such as
`//localhost/C$/…` read a file that a Read deny covered. A `\\?\` or `\\.\` prefix before a drive path (`\\?\C:\x`) is
now read as that drive path, so the Read and Edit rules for it decide the word. A word that the program may read as
text rather than open, such as the pattern in `grep -rn '//TODO' src` or the revision in `git diff main:a.ts`, is asked
about as before and not refused. So is a share or device that only the raw text of a command names, where the command
cannot be read word by word.

**Affects:** Windows users whose shell commands name shares, devices or data streams.

**What to do:** Use the local drive path, or map the share to a drive letter, which is an ordinary path to the rules.

### A shell command can be refused just for mentioning a denied file

Orbit now scans every Bash and PowerShell command for file names, even when it knows where the command runs.
A Read or Edit deny that covers a name anywhere in the text stops the command in every mode, including bypass.
The refusal identifies the fragment and the rule that covers it.

For example, a Read deny on `repo/plain/s.txt` stops `echo plain/s.txt` and even `cat s.txt`. The scan checks
the last path component whatever comes before it, including `$PWD/plain/s.txt`, `~+/plain/s.txt` and the option
`-aplain/s.txt`. Any path ending in the component `s.txt` matches, so this deny now also stops `echo deep/s.txt`.

A deny covering `.env` stops `grep x --exclude=.env other.txt` even though the option excludes that file.
An Edit deny on `repo/plain/s.txt` also stops `cat plain/s.txt`, even though it would only read the file.

A folder deny on `repo/deep/**` stops `echo deep/s.txt`. Naming the folder itself also counts. For example,
a deny on `repo/plain/**` stops `tar -cf - plain`. The scan leaves `ls .` and `ls; echo hi` alone. A tool-wide
deny like `Edit *` names no file, so the scan alone does not block a read of an unrelated file. The usual
checks on files a command reads or writes still apply.

Orbit checks wildcard arguments against Read denies even for commands that only print names. With the
`repo/plain/s.txt` deny, both `cd plain && echo *` and `cd plain && sed -n p *` are refused. Orbit also
counts `sed` input files as reads, including when `sed -i` writes them back.

Orbit also looks up each name in the command that exists on disk and checks where it really leads, so another
spelling of a denied file or folder is refused too: a link or junction into a denied folder (`perl -pe 1 lnk/s.txt`,
`tar -chf - lnk`), a Windows 8.3 short name (`plain/SECRET~1.TXT`) and the trailing dots and spaces Windows ignores
(`plain/s.txt.`). A name is looked up from the working folder and from each folder the command changes to, by what it
ends in after a separator (`$PWD\plain\SECRET~1.TXT`), and an option's value glued to its letters
(`xargs -aplain/SECRET~1.TXT`). Names on a network share are never looked up.

When a shell word reaches a link to a network share or a device path, Orbit treats it as the file tools treat
the same link. In a folder that is not trusted, the command is refused in every mode, with the message the file
tools give for a share; the refusal names the word as written, or the working folder when the working folder itself
is reached through such a link. In a trusted folder, the command asks one folder question that names the share
(`//host/share/...`) before anything on the share is opened, and answering no opens nothing. Bypass and an allow of
every tool treat that question as they treat it for Read and Edit. A chain of links Orbit cannot follow to its end
(a loop, or more links than any system follows) refuses the command in every mode.

Orbit expands wildcard arguments one part at a time. A leading `#` or `!` in a pattern is literal. Orbit refuses
`./#*/s.txt` and `./!*/s.txt` when they match a link into a denied folder.
For `de*/jl/../s.txt`, Orbit checks both where `..` leads after following the link `jl` and where it leads by
dropping `jl` from the spelling. A deny on either path wins. A new file written through a link into an Edit-denied
folder is still refused, including `perl -e 'open(F, ">", "lnk/n.txt")'`, `python -c "open('lnk/n.txt','w')"`
and PowerShell's `[IO.File]::WriteAllText("$PWD\lnk\n.txt","x")`.

Orbit allows 1,024 checks per command for this scan. Listing a folder costs one check. A path with separators
costs one check per literal name through the first missing part. Repeated steps from the same real folder are free.
Orbit also checks suffixes after separators. A one-part word costs a check only if the listing names it or Windows
might recognize another spelling, such as an 8.3 name, a trailing dot or space, or a data stream. A list of 120
paths like `src/feature/module/f0.ts` in `git add --dry-run` can now stay within the budget.

Every entry compared at every wildcard part costs one check, including misses and plain files skipped because
more parts follow. For example, `*/x` spends a check on each file in the folder even if only one directory
could contain `x`. Following a matching directory or link also costs a step. A single wildcard can therefore
exhaust the budget. With a Read or Edit deny that names a place, Orbit refuses a command over budget in every
mode, including bypass. The message explains that Orbit could not check that many paths and advises you to
split the command into shorter commands or use a narrower pattern. With no such deny, Orbit treats the command
as one it cannot place. It asks with no "always" option, a prefix allow like `Bash(echo *)` no longer applies,
and bypass or an allow of the whole shell tool lifts the question. Input longer than 10,000 characters is not
parsed at all.

Wildcard arguments also meet a relative deny written in the older wildcard form, read from the session folder as the
file tools read it: with `Read(plain/**)`, `cat p*/s.txt`, `cat */s.txt` and `cat pl?in/s.txt` are refused.

**How to reword the command**

If the command only mentions a file, omit the name or use a description instead. For a search, list the files
you want to search and leave out the exclusion that names the denied file.

### A shell word that climbs with `..` after a link is checked both ways

A path in a shell command that climbs with `..`, such as `cat lnk/../secret.txt`, is now checked at two places: by its
name, where `..` drops the part before it (`secret.txt` beside `lnk`), and where the system opens it, with the link
followed before the `..` is applied (`secret.txt` beside the folder `lnk` leads to). The stricter answer wins: a deny
at either place refuses the command, and a place outside the project at either place is asked about. This holds on
Linux, macOS and Windows, in bash, Git Bash and PowerShell. Before, Linux and macOS checked only one of the two places
for most words, and Windows checked the name only, although Git Bash follows a junction or link before a `..`, so
`cat lnk/../secret.txt` there read a file outside the project with no question and past a deny.

The folder a command changes to is tracked both ways too, through `cd`, `cd -P`, `cd -L`, `pushd` and `Set-Location`,
whatever an earlier `set -P` said. So `cd -P lnk/.. && cat secret.txt`, `set -P; cd lnk/..; cat secret.txt` and
`cd lnk && cat ../secret.txt` are checked at the file the system opens, and `cd lnk/../.. && ls` at the folder bash
goes to as well. The folders git starts in after such a change, and a folder named by `git -C`, are probed both ways.
Each change may double the folders a command can be in, so after more than 64 of them (seven changes or more) a later
relative path is no longer placed: it is not known where it leads. A command Orbit cannot read (for example while the
PowerShell parser is still starting, or bash it does not parse) has each of its words checked the same two ways, as a
file it may read, from the folder it runs in and from every folder it changes to; before, in a trusted project, only the
folders it changes to were checked. The file tools still open a path by its name, as before.

A script that a command starts (`bash -c`, `sh -c`, `zsh -c`, `dash -c`, `pwsh -c`, `powershell -Command`) now starts in
the folders of that command, so `cd plain && bash -c 'cat s.txt'`, `pushd plain && bash -c 'cat s.txt'` and
`Set-Location plain; powershell -Command 'Get-Content s.txt'` are checked at `plain/s.txt`; before, the words of such a
script were placed from the session folder, and a deny of `plain/s.txt` did not stop them. `builtin cd` and `command cd`
change folder as `cd` does, a `Set-Location` to `$HOME` or `$env:NAME` moves to the folder it names, and a
`Set-Location -StackName` alone no longer counts as a move. The words of a script Orbit cannot read, such as
`cmd /c type s.txt` or a nested script it does not parse, are each checked as a file it may read from the folders that
script starts in.

Where the folder a word is opened from cannot be told, the command is now asked about as the root of the drive it runs
on (`C:\` or `/`): a relative word after a folder change Orbit cannot place (`cd "$X"`, `cd -`, `popd`, `Pop-Location`,
`Set-Location $PWD\x`, `eval cd x`, `Set-Location (Join-Path . x)`), a script handed to a shell that is built as the
command runs or encoded (`bash -c "$S"`, `pwsh -EncodedCommand`, `pwsh -WorkingDirectory`), and a script Orbit cannot
read that changes folder itself (`cmd /c "cd x & type y"`). Before, such a command ran with no question. A deny that
names a file the command still checks refuses it first; an `external_directory` allow of that root, or of every folder,
lifts the question.

Orbit now places the words of a shell command only in code it models: straight-line code (commands joined by `;`,
`&&`, `||`, `|` and `&`, whose folder changes it follows in order), a literal script handed to a shell (`bash -c '...'`),
and a loop, `if`, subshell, substitution or PowerShell block that changes no folder. A command it cannot place is
decided in this order, the reference's:

1. A deny refuses it, in every mode, bypass included: a deny written for the whole text or for one of its fragments, or
   a Read or Edit deny of a file one of its words names from any folder the command can reach. Each word, folder target
   and option value is read as the shell reads it in these forms: quotes, backslash and PowerShell backtick escapes,
   `$'...'` and a brace list of up to 64 words are applied first, so `s\.txt`,
   `s"".txt` and `s{,}.txt` are `s.txt`, `cd "pl"ain` and `cd pl{a..a}in` go to `plain`, and a `$` before a closing
   quote is itself (`"a$"b` is `a$b`). A word in another form is not read as a name: a tilde prefix other than `~` and
   `~/` (`cd ~+`, `cd ~-`, `cd ~user`) or a brace list past 64 words leaves the folders untold, as below. Those folders
   are the folder it starts in and every folder its plain folder changes lead to, in any order and any number of times,
   both by the name and where the system opens it (a change into a folder that is not there is not followed further).
   A command's own folder option is such a change: `env -C`/`--chdir`, `git -C`, `make
   -C`/`--directory`, `tar -C`/`--directory`, `npm --prefix`, `pnpm -C`/`--dir`, `yarn --cwd`, `cargo
   --manifest-path` (its folder), `sudo -D`/`--chdir`, `chroot`'s folder and PowerShell's `-WorkingDirectory`, also
   behind `timeout`, `nice` or another program. The folders are told only when every command of the input is one Orbit
   knows: a keyword, a builtin that changes no folder (`echo`, `export`, `test`), a program from a fixed list (`cat`,
   `git`, `make`, `node` and the like, each of which runs in a process of its own), a PowerShell cmdlet from a fixed list
   (`Get-Content`, `Write-Output`, `ForEach-Object` and the like), or a folder change to one plain folder, also after
   assignments or redirections (`X=1 cd plain`, `2>/dev/null cd plain`) and, in PowerShell, as a parenthesised or array
   expression of one string (`Set-Location -Path ('plain')`, `Push-Location @('plain')`). Anything else leaves them
   untold: a name not on the lists (a program Orbit does not know, a function the input defines), a change with no
   target, to `-` or to a stack entry (`cd`, `cd -`, `pushd +1`, `popd`, a bare `Set-Location`), a target or option
   value that is built as the command runs or is a wildcard (`cd pla*`, `Set-Location pl*n`, `Set-Location -Path
   (Join-Path . x)`), a substitution anywhere in the input, an assignment anywhere to `HOME`, `OLDPWD`, `CDPATH` or
   `PWD` (`HOME=plain cd`, `OLDPWD=plain cd -`, `HOME=plain; cd ~`), `printf -v`, `find -execdir`, `cdable_vars`, and
   code that runs in the shell itself without Orbit reading it, which can change folder with no change in the text:
   `source go.sh`, `. ./go.sh`, `eval` of a script built as it runs or of one that holds such a name, `trap`, an
   alias, a program named by a
   variable, and in PowerShell `.\go.ps1`, `. .\go.ps1`, `& .\go.ps1`, Invoke-Expression, Invoke-Command and a script
   block made from a string (`[scriptblock]::Create(...)`). Before, a folder change Orbit did not recognise (`X=1 cd
   plain`, `HOME=plain cd`, `Set-Location -Path ('plain')`) counted as none, so a deny of the file a later pass opened
   did not stop it. Then a deny meets each
   relative word as the end of the path it names: a deny of `repo/plain/s.txt` refuses `cd "$X"; cat s.txt` and
   `cd "$X"; cat plain/s.txt`, and a deny of a whole folder (`repo/plain/**`) refuses `cd "$X"; cat deep/s.txt`, which
   may name `repo/plain/deep/s.txt`. A word that is still a wildcard once read (`cat s*`, `cat *.txt`) is refused by a
   deny of a file it could match, from each folder it can be opened in or as the end of a path, and so is such a word in
   any command Orbit places (`cat s*` beside a deny of `s.txt`). A script the shell runs in itself is a file it reads,
   as in a command Orbit places: a Read deny of `go.sh` or `go.ps1` refuses `. ./go.sh`, `& .\go.ps1` and `.\go.ps1`
   in input Orbit cannot read too (before, only `source ./go.sh` was refused there). The scan of every command also
   checks a program named by its path (`./go.sh`), a name in an assignment
   (`for i in 1 2; do X=s.txt; cat "$X"; cd plain; done`) and wildcard fragments such as `'[s].txt'`.
   It checks the raw text and the words as Orbit reads them, including decoded PowerShell escapes.
   A PowerShell backtick is read as pwsh 7 reads it, outside single quotes, in a bare word and inside double quotes
   alike: `` `u{hex} `` (one to six hex digits, up to U+10FFFF) is that character, so `Get-Content s.t`u{78}t` names
   `s.txt` with or without quotes; `` `0 `a `b `e `f `n `r `t `v `` are their control characters; a backtick before any
   other character is that character. Before a word starts, a backtick before a blank or a line break continues the
   line, so `` Get-Content ` s.txt `` names `s.txt`; inside a word a backtick before a CR and LF escapes the CR alone,
   and the next line is a command of its own, as PowerShell runs it. Before, Orbit read a bare word's `` `u{78} `` as
   `u{78}`, an escaped blank before a word as part of it, and a backtick, CR and LF inside a word as one line, which hid
   the next line's command, also from the check that refuses a removal of your home or a drive in text PowerShell
   cannot parse. A malformed `` `u{...} ``, which pwsh does not parse, now leaves the word unread.
   A command's name is read the same way, so `` Get-Conten`u{74} `` is Get-Content and `` Set-Locatio`u{6e} `` changes
   the folder. Before, Orbit read those names as `Get-Contenu{74}` and `Set-Locatiou{6e}`, commands it did not know,
   while pwsh 7 ran them, so the file they read escaped a Read deny in the default mode and in bypass. A name with a
   malformed `` `u{...} `` (Windows PowerShell 5.1 runs one inside quotes) now asks as a computed name does, and text
   piped into PowerShell is scanned with its escapes read the same way.
2. A rule for its whole text, word for word, decides it next: your own, a saved approval or the session's.
3. Otherwise it asks, with no "always" option. Bypass lifts that question, and so does an allow of the shell with no
   specifier (`Bash`, or the built-in `* *` allow of every tool). An allow of a prefix (`Bash(git *)`), in your rules,
   a saved approval or the managed rules, does not; don't-ask refuses it. A plugin hook's allow answers it, as it
   answers any question no rule wrote.

This is the reference's boundary. For a command it cannot place, the reference meets denies with the whole text and its
fragments and then asks, and bypass or an allow of the whole shell lifts that question. Orbit also places each word
from every folder such a command can reach and scans raw fragments in **every** command. Both checks are best-effort.
They read only the forms listed above, and a shell reads more. A spelling they miss runs when bypass, an
allow of the whole shell or an allow of the command's whole text lifts the question, as it does in the reference. This
is a known gap, carried to `shell-safety-12` (FU-M6-025 in [follow-ups.md](follow-ups.md)). A deny written for the
whole text or for one of its fragments refuses the command in every mode, and a prefix allow still leaves it asking.

A folder outside the project that such a command can change to is asked about as the folder it is; where the folders
reach the root of the drive (`cd ..` repeated) or cannot be told, the command is asked about as that root. Such commands
are:

- a folder change inside a loop, a condition, an `if`, a subshell or a substitution (`for i in 1 2; do cat a; cd b;
  done`, where `cat a` runs from `b` on the second pass, `(cd b && make)`, `if cd b; then ...`);
- PowerShell input that changes location and also has a script block, loop or function, which may run after the change
  (`foreach ($i in 1,2) { Get-Content a; Set-Location b }`), and `cd..`, `cd\`, the `$ExecutionContext` location calls;
- code a command hands on that Orbit does not read: `eval`, `trap`, `source` and `.`, `xargs`, `find -exec`, `-execdir`,
  `-ok` and `-okdir`, `command bash -c` and `builtin eval`, a shell or an interpreter that reads its script from a pipe,
  a here-string or a here-document (`echo ... | bash`, `node <<< ...`), a program named by a variable, a wrapper whose
  options Orbit cannot read, `alias`, and in PowerShell dot-sourcing, Invoke-Expression, Invoke-Command,
  Start-Process, Start-Job, a `.ps1` script, `ForEach-Object -Parallel` and a call whose target is not a name;
- a command with its own folder option from the list above (`git -C sub status`, `make -C sub`, `env -C sub cat s`);
- a folder change whose target cannot be told (`cd "$X"`, `popd`, `Pop-Location`), as above;
- input the analysis cannot walk (a function, `case`, a brace group, an unknown variable) that holds any folder change or
  any of that code. Such input that holds neither is placed from the folder it starts in, as before.

Before, Orbit followed some of these in the order of the text, and a word that ran from another folder on a later pass or
after a deferred change was checked in the wrong place, so a Read deny of the file it opened did not stop it, in any
mode.

In any command, a word right after a substitution (`cat $(true) plain/s.txt`, ``cat `true` plain/s.txt``,
`cat <(true) plain/s.txt`) is now read as a word of the command; before, it was taken for the name of a program, and a
Read deny of the file it names did not stop it.
A `CDPATH` assignment or `cdable_vars` in the text leaves a later `cd` unplaced in straight-line code too
(`CDPATH=x cd sub; cat s`), as `CDPATH` in the environment already did.

The read-only list decides automatic approval. Orbit still checks Read deny and ask rules when a command fails
that check. In PowerShell, listed cmdlets keep their file arguments even with unknown parameters or a variable
in another argument. This covers aliases, module-qualified names, commands started by `&` or `.` and commands in
blocks, loops and conditions. Native forms of `cat`, `type` and `gc` use the same rules as `Get-Content`, including
`/usr/bin/cat` on Linux.

PowerShell path checks recognize literal bare words and quoted strings, one level of `(...)` or `@(...)` around
a quoted string or a flat comma list of quoted strings, and comma arrays of these literals. This includes
`Get-Content other.txt, ('plain/s.txt') -Force` and the unary comma in `Get-Content -Path:(,'plain/s.txt') -Force`.
If even one argument that Orbit checks for a read or write fails to reduce to literals, the whole input is now
unplaced. This includes array elements and colon-bound values. For example, `Get-Content (('plain/s.txt'))`,
`Get-Content @('other.txt'; 'plain/s.txt')` and `Get-Content $('plain/s.txt')` are unplaced. The raw fragment scan
checks `plain/s.txt` in these commands just as it does in a placed command.
A matching deny stops the command in every mode. Otherwise, unless a rule decides the whole text, Orbit asks
without an "always" option. Bypass and a tool-wide shell allow lift that question.

Both shells recognize programs in Orbit's Bash reader table by name, ignoring their folder and a final `.exe`,
`.com`, `.cmd` or `.bat`. Bash now finds readers behind `command` (optional `-p` then optional `--`), `builtin`
(optional `--`), `exec` (with `-c`, `-l`, `-a NAME` and `--`) and recognized wrappers such as `env`, `nice` and
`timeout` in any order. A Read deny for `plain/s.txt` now stops `command -- cat plain/s.txt`,
`command env cat plain/s.txt` and `command exec -a x cat plain/s.txt`. The "round 18 reader" rows in
`packages/core/test/shell-analysis/paths.test.ts` cover these forms and clustered options. The lookup forms
`command -v`, `-V`, `-pv` and `-pV` do not count as reads. If Orbit cannot parse an inner wrapper's options, it
checks each following non-option word as a possible read. It checks file operands and declared
path options written separately, joined or clustered, such as `man -l file`, `pgrep -Ffile` and `pgrep -xFfile`.
The Bash fallback also checks the value of any `--name=value` option, including abbreviations such as `--pidf=file`.
PowerShell also covers `findstr`, `tree` and `file`. When a native command such as `findstr.exe` or `more.com` needs
the fallback, Orbit checks possible paths in its words and option values, including values attached to clustered
short options (`grep -rfa x` checks `a`). A pattern that matches a path rule
can therefore trigger a question or refusal. The scan also catches literal paths in `perl -pe 1 plain/s.txt`,
`certutil -dump plain\s.txt` on Windows and PowerShell's `[IO.File]::ReadAllText('plain/s.txt')`. A program that
builds a name at runtime can still read a denied file if the command text does not name it and bypass or a
tool-wide shell allow lifts the question (FU-M6-024).

**Affects** anyone whose agent runs these commands under Read or Edit deny rules. A matching deny now stops the
command even in bypass.
A command Orbit cannot place that runs a program or cmdlet outside its lists is now asked about as the root of the drive.
A fragment naming a denied file stops a command whether or not Orbit can place it.
Anyone who allows the shell by prefix only (`Bash(git *)`) or by a saved approval of a prefix: such commands now ask
each time. Under the built-in `* *` allow, an allow of `Bash`, or bypass, they run as before, unless a deny meets them or
they reach a folder outside the project.

**What to do:** Approve them as they come, allow the exact command, or ask the agent for straight-line commands
(`cd b && make` instead of `(cd b && make)` or `make -C b`).

PowerShell and a Windows program apply `..` by the name, so such a command can now be asked about, or refused, for a
place the shell does not open: the stricter answer is kept.

**Affects:** Users with Read or Edit deny rules, or folders outside the project, and links or junctions in their
projects, on every platform.

**What to do:** Nothing.

### Rules can be written as `Tool(pattern)` in allow, ask and deny lists

`permissions` in a config document, in `agents.<id>.permissions` and in an agent file's front matter may now be an
object of three lists of rule strings instead of the array of `{ action, resource, effect }` objects:

```json
{ "permissions": { "allow": ["Bash(npm run *)"], "ask": ["Bash(git push:*)"], "deny": ["Bash(npm run danger)"] } }
```

A rule is `Tool` (the whole tool) or `Tool(pattern)`; inside the parentheses `\(`, `\)` and `\\` stand for a
parenthesis and a backslash. In one document a deny wins over an ask and an ask over an allow, whatever the order of the
lists (`config/permission-lists.test.ts`, "N1" and "N2"). The entries of an agent's own list join that agent's rules
after Orbit's built-in ones, so an allow there can lift a built-in ask, as a legacy entry can ("N16"). The array form
keeps working as it did.

Each family reads its pattern its own way (`permission/native.test.ts`, test 4, and `permission/web-rules.test.ts`):

| Rule | Matches |
|---|---|
| `Bash(npm run build)` | that exact command |
| `Bash(npm:*)` | `npm` alone, or `npm` followed by a space and more; not `npmx` |
| `Bash(git * main)`, `Bash(ls *)` | `*` is any text, `\*` a star; a single trailing ` *` also matches the command without it |
| `PowerShell(Remove-Item *)` | a command that runs in PowerShell, with case ignored |
| `WebFetch(domain:example.com)`, `WebFetch(domain:*.example.com)` | the host of the URL, however it is spelled (case, a trailing dot, an IDN, an address spelling); `*.` covers the subdomains and not the domain itself; never a write |
| `WebSearch(query)`, `Agent(explore)`, `Grep(TODO*)` | that exact query, agent or text |
| `Skill(review)`, `Skill(review:*)` | that skill, or every skill whose name starts with `review`; a leading `/` is ignored |
| `Read(…)`, `Edit(…)` | the path rules of the earlier note "On Windows, every spelling of a file meets the rules written for it" |
| `mcp__docs`, `mcp__docs__*`, `mcp__docs__search` | every tool of the MCP server `docs`, or its tool `search` |

A rule names its tool exactly, case included: `READ(x)` and `bash` match nothing and are reported with the name they
mean, while an old Orbit name such as `read(x)` is read as `Read(x)` (`permission/native.test.ts`, "N4"). So are the
reference's old names: `Task` is `Agent`, `KillShell` is `TaskStop`, and `AgentOutputTool` and `BashOutputTool` are
`TaskOutput`, so `Task(explore)` refuses the explore agent and lets general run ("Task(explore) refuses the explore
agent and lets general run"). A deny of the whole tool (`Glob`) leaves that tool, and the tools that ask under it, out
of the step and no other tool, for every built-in tool the step offers and every old name ("a whole-tool deny of every tool name and every old name hides that tool").

Write, Patch and NotebookEdit ask as Edit, and Workflow asks as Agent. A rule that names one of them decides that tool's
own calls beside every Edit or Agent rule: `deny: ["Write"]` leaves Write out of the step while Edit is still offered,
and `ask: ["Write"]` asks for Write's calls even where `allow: ["Edit"]` lets Edit run ("a deny of Write hides Write and
leaves Edit", "an ask of Write asks for Write's call, which an allow of Edit lets run without it"). A deny of Edit or
Agent still covers the tools that ask under it. Such a rule decides only the tool's own question, not another question
its call asks: `allow: ["Bash"]` does not lift the question a command asks for a folder outside the project ("an allow
of Bash does not lift the folder question its command asks"). The files a tool writes are named by an Edit rule, so
`Write(secrets/**)`, `Patch(…)` and `NotebookEdit(…)` are reported at their path with what to write instead and decide
nothing ("Write(secrets/**) is reported with what to write and decides nothing").

In a session whose shell is PowerShell, a native deny of `PowerShell` leaves the shell tool out of the step, as a legacy
one does; in a bash session it names no tool, and Bash stays ("native and legacy PowerShell denies hide the shell" and
"a native PowerShell deny leaves Bash in a bash session").

A rule that names a whole tool decides every call of that tool, whatever the tool asks itself, for every tool the
registry holds and every tool of an MCP server (`permission/whole-tool.test.ts`, "every registered tool"). A whole-tool
ask is the tool's own question, so it shows what the call does, as a rule naming everything the call does would: the
file Read opens, the diff an Edit, Write or NotebookEdit makes (which a person may still revise), the pattern Glob or
Grep searches for, the URL and method WebFetch fetches, and the command Bash runs. LSP asks as Read, so `ask: ["LSP"]`
asks with the file LSP reads. A shell command that asks nothing of its own, such as an assignment, a comment or `cd`
into a folder of the project, is asked about as a whole with the command when a native deny or ask of the shell meets
it ("the approval of a whole-tool ask shows the file, the diff, the pattern, the URL and the command"): `ask: ["Bash"]`
and `ask: ["Bash(x=1)"]` ask before `x=1` runs, and `deny: ["Bash(cd:*)"]` refuses `cd sub`, under the Plan agent as
under build. A native rule the command does not meet (`deny: ["Bash(rm:*)"]`) and a native allow put no question to it,
so neither the Plan agent's ask nor a legacy `Bash * ask` beside them asks about `cd sub` or `x=1`, as they did not
without the native rule ("a native rule that does not meet a call that asks nothing puts no question to it, in Plan mode
too"; for PowerShell, "a whole-tool PowerShell ask asks for a command that asks nothing itself"). Execute, the Code Mode
tool, puts no question of its own, so a native deny or ask of `Execute` is asked about before the script runs, as the
registry asks about a tool that does not ask for itself; a legacy rule of `Execute`, a rule with content the call does
not meet, a native allow (also under an agent that asks about everything) and another tool's rule leave it unasked
("only a native rule naming its tool asks about a call that puts no question of its own"). No allow rule, grant or mode answers a whole-tool ask without a person: an
allow in the project's document, an "always" given to the same call before and bypass each still ask, and a deny
beside the ask refuses ("an allow, a grant or a mode does not answer a whole-tool ask, and a deny beside it refuses").

A rule's tool name must name something: a built-in tool, an old name of one, Orbit's `external_directory`, an
`mcp__` form, or a tool a plugin or an MCP server registers. A plugin or an MCP server registers its tools after the
config is read, so a name none of those has is reported once, at the first step after every configured MCP server has
connected or failed, at the rule's path (`$.permissions.deny.0`, or the agent file and its path), with the rule and the
name written out. Such a rule decides nothing: `Bassh(rm:*)`, `Wrte`, `MultiEdit` and `ListMcpResourcesTool` are each
reported, while a plugin's `orbit_models` and an MCP server's `docs_search` are not (`config/permission-lists.test.ts`,
"a name that resolves to nothing is reported once and decides nothing", at the `permissions`, `agents.<id>`,
`agent.<id>` and `mode.<id>` keys and in agent and mode files). A step that runs while a server is still starting
reports nothing, so a name that server registers later is never reported ("a step that runs before a server registers
its tools reports nothing, and its tool is never reported"), and a server's tools count as soon as it has connected ("a
connected server's tools count before the registry reads them"). A name that a server which failed to start would have
given its tool (`gone_search` for the server `gone`) is reported once, saying that server did not start ("a name of a
server that did not start is reported once, naming the server").

Each entry is checked on its own. One that is not a string, does not parse (an unclosed parenthesis), names a tool in
the wrong case, gives an MCP rule a pattern, or puts a URL in a WebFetch rule or a wildcard in a WebSearch rule, is
reported once at its path, such as `$.permissions.deny.1`, with its value
written out and the characters that act on a terminal escaped, and is left out; the rules beside it, and the other
lists, still load. The same holds in an agent file, whose report names the file and the path
(`config/permission-lists.test.ts`, test 7, at the person's and the project's documents, `ORBIT_CONFIG_CONTENT`, a
`--settings` file and an agent file). `defaultMode`, `additionalDirectories` and `disableBypassPermissionsMode` in the
object are reported once each, naming the keys Orbit reads instead: `permission_mode`, `additional_directories` and
`managed.disable_bypass_permissions` ("N14"). An agent file in a folder that is not trusted keeps only the deny list of
the object (`config/agent-entry-denies.test.ts`, test 10).

**Affects:** anyone who writes permission rules in a config document or an agent file.

**What to do:** Nothing; the array form is unchanged. To use the new form, move rules into `allow`, `ask` and `deny`
lists and read `orb doctor` or the server log for entries it reports. Write a path rule for Write, Patch or NotebookEdit
as `Edit(…)`. Fix a rule reported for a name that resolves to nothing, or write an MCP tool's rule as
`mcp__<server>__<tool>`.

### Host and URL rules no longer allow a write, and a URL deny meets other spellings of its path

A legacy WebFetch pattern now meets the `METHOD url` resource of a write (a POST from Code Mode `fetch`) only when it
is `*` or starts with a method and a space (`POST https://example.com/*`, `* https://example.com/*`). Before, a pattern
that started with a wildcard, such as `*example.com/*` or `*://example.com/*`, also allowed a POST
(`permission/web-rules.test.ts`, "none of *example.com/*, *://example.com/*, http://example.com/* and example.com allows
the POST"). A deny written for a host or a URL still blocks a write, through the write's URL resource.

A legacy WebFetch deny or ask now also meets the path of the URL with every percent escape decoded, each run of `/`
made one, the `;` parameters cut from each part and the letters in lower case, so a deny of
`https://example.com/admin/*` refuses `/%61dmin/x`, `//admin/x`, `/admin;x/y` and `/ADMIN/x`. An allow never meets
those spellings, and a legacy WebFetch allow now names its URL with its case on Windows too
(`permission/web-rules.test.ts`, "a legacy deny refuses every spelling", "a legacy ask asks for every spelling" and "a
legacy allow of /admin/* never sees the other spellings").

**Affects:** people whose WebFetch allows start with a wildcard and who relied on them for a POST, and Windows users
whose WebFetch allows differ in case from the URLs they meet.

**What to do:** Add an allow that starts with the method (`POST https://example.com/*`) for each write you want to allow
without a question, and write allows in the case of the URL.

### Tool names in rules are matched with their case

A legacy allow names its action with its case on every platform: on Windows an allow of `GLOB` or `task*` no longer
covers `Glob` or `TaskOutput`. A legacy deny or ask still matches when only the case differs, so it can cover more than
was meant but never less, and the first such match is reported once, naming the rule's action and the name it met, such
as `Shell` and `shell` (`permission/native.test.ts`, "N5: a legacy allow is matched with its case on every platform"
and "N5: a legacy Shell deny still refuses, with one report"). Native rules always name their tool exactly.

**Affects:** Windows users whose allows spell a tool in another case.

**What to do:** Write each tool name in an allow as the tool is named (`Glob`, `Bash`, `Read`).

### PowerShell rules ignore case on every platform

Every rule for a command that runs in PowerShell, a legacy `Bash` rule or a native `PowerShell` or `Bash` rule, now
matches with case ignored on Linux and macOS too, as PowerShell reads its commands. Before, a deny of `Remove-Item`
missed `remove-item` under `pwsh` off Windows (`tool-shell.test.ts`, "permissions-17 test 15", and
`permission/native.test.ts`, "N9", both needing `pwsh`).

**Affects:** people who run PowerShell on Linux or macOS.

**What to do:** Nothing.

### MCP rules by server and tool

A native `mcp__<server>`, `mcp__<server>__*` or `mcp__<server>__<tool>` rule names the server and the tool apart, so
server `a` with tool `b_c` and server `a_b` with tool `c` are two tools: `mcp__a` covers the first only and
`mcp__a_b__c` the second only (`permission/native.test.ts`, test 5). A deny of a whole server leaves its tools out of the
step and its instructions out of the prompt ("N7"). A legacy rule still matches the joined `<server>_<tool>` action, so a
legacy `a_*` covers both servers ("N6 control"); the action name itself has not changed, so saved approvals keep
working.

**Affects:** people with MCP servers whose names share a prefix.

**What to do:** Write MCP rules in the native form to name one server exactly.

### A deny of a whole tool hides it even when a deny with content follows

A deny of a whole tool now leaves the tool out of the step wherever it stands in its list, in either syntax: a deny with
content after it (`["Bash", "Bash(rm:*)"]` in a `deny` list, or `{ action: "Bash", resource: "*", effect: "deny" }`
followed by `{ action: "Bash", resource: "rm *", effect: "deny" }` in an array) no longer brings the tool back. Before,
the legacy array offered Bash to the model, although a rule refused each of its commands
(`permission/native.test.ts`, test 4, "a whole-tool deny before a deny with content hides the tool" and "a whole-tool
deny after a deny with content hides the tool", and `permission/legacy-hidden.test.ts`, the same rows for arrays). A deny
with content alone still hides nothing ("control: a deny with content alone hides nothing" in both files).

**Affects:** people whose arrays deny a whole tool and then deny some of its uses; the model no longer sees that tool.

**What to do:** Nothing; every call of the tool was already refused.

### An `agents.<id>` entry with a v1 `permission` key keeps its rules

An `agents.<id>` entry in a config document that has a v1 `permission` key is now read as a legacy entry whether or not
it has a `tools` map, as an agent file already was, and its `permission` key is migrated entry by entry: its denies
hold, and a bad value beside them costs only itself. Before, without a `tools` map, the key was dropped with its denies
(`config/agent-entry-denies.test.ts`, test 11). Beside a `tools` map the key is laid over the map as before: a key both
name keeps the map's place and takes the `permission` value, and the other keys follow in their written order, so every
call is decided as it was (the generated differential and round 3's rows in test 11).

**Affects:** documents that kept a v1 `permission` object inside the v2 `agents` map.

**What to do:** Nothing; consider moving the rules to `permissions`.

### Managed rules: deny, then ask, then allow

Each managed settings file's `permissions`, and its `agents.<name>.permissions`, are now read on their own, in the
array or the `{ allow, ask, deny }` form, before the files merge, and each keeps the syntax it is written in: a native
`Read(~/.ssh/*)` or `Bash(git push:*)` in a managed file is matched as the same rule in your own document is. Before, a
managed file's native rule was matched as a legacy pattern, so `Bash(echo held:*)` denied nothing
(`permission/managed-precedence.test.ts`, "the base file's native deny of ~/.ssh/* alone refuses it" and "a managed
native deny is the person's native deny"; `config/permission-lists.test.ts`, "managed drop-in (E36 to E42)").

The managed files then decide together: a deny from any file wins, then an ask, then an allow, whatever order the files
are read in. Before, the last managed rule that matched decided, so a drop-in's `Read *` allow undid the base file's
`Read ~/.ssh/*` deny, and a drop-in's `Bash git *` allow undid a `Bash *` ask (M1 to M4 and M6 in the same test file,
for agents too). Every deny is a floor inside one file too:
- A file's top-level rules and each of its `agents.<id>.permissions` blocks are decided apart, so neither block's allow
  lifts the other's deny or ask. Before, a file's `agents.build` allow of `Read` undid the same file's top-level deny of
  `~/.ssh/*` ("one legacy file: its top-level deny of ~/.ssh/* holds against its own agents.build allow of Read", and
  the native and the reverse rows beside it).
- A file's native `{ allow, ask, deny }` rules never lift its own legacy rules (the v1 `permission` key and the `tools`
  map), at the top level or in an agent block. Before, a native `allow: ["Read"]` undid the same file's
  `permission: { read: { "~/.ssh/*": "deny" } }`, and `allow: ["Bash"]` undid `tools: { bash: false }` ("a file's
  native allow never lifts its own legacy deny or ask", and the generated row "a deny any document wrote wins over
  every allow and ask").
- Only inside a file's legacy rules, which form one ordered list, does the last rule that matches still speak, so a
  later legacy allow still carves out of the same list's earlier legacy deny ("inside one legacy managed file the last
  rule that matches speaks").

A managed deny of a whole tool now also hides that tool when a later file allows it ("a base deny of every Bash call
hides the tool against a drop-in's allow"). A drop-in added while the server runs applies from the next check (test 13
in the same file).

Other managed settings changes:
- A drop-in is a name that ends in `.json`, in that case, and does not start with a dot, on every platform. A
  `.JSON`, `.jsonc` or dot-file drop-in is skipped and reported; before, a dot-file was merged everywhere and a `.JSON`
  file was merged on Windows and macOS (`managed-settings.test.ts`, "skips and reports a dot-file, a .JSON and a .jsonc
  drop-in, on every platform").
- `managed-settings.json` is opened by that exact name. When it is not found and that name is a link to a missing file,
  it is reported; a link in another case is that file only where the file system opens it by the exact name ("a broken
  link in another case is the base file only where the exact name opens it").
- A later agent entry that leaves out `disabled` replaces a disabled entry whole: none of the disabled entry's keys,
  rules or system text survive ("an agent that leaves out disabled comes back, and keeps nothing of the disabled entry"
  and "M7: a re-enabled managed agent keeps nothing of its disabled entry").
- The unknown-key report covers the legacy top-level keys and the legacy `mcp.<name>` servers, and a key that only
  another variant knows, such as `headers` on a local server ("unknown keys at every depth").
- `managed.organization` is stored with its control and format characters written out, so "Blocked by <organization>'s
  managed settings" cannot move the cursor, set the window title or reorder text ("M8: the organization name reaches
  the block message written out").

**Affects:** organizations whose managed files allow in a later file what an earlier file denies or asks about, allow
in a file's `agents.<id>.permissions` or native lists what the same file's top-level or legacy rules deny or ask about,
use the `{ allow, ask, deny }` form, ship drop-ins named `.JSON` or starting with a dot, or bring back a disabled agent
in a later file.

**What to do:** Check that no managed file relies on an allow undoing a deny or ask of another file, of the same file's
other block (top level or `agents.<id>.permissions`) or of the same file's other syntax; remove the deny or ask
instead. Rename a drop-in to end in `.json`. Give a re-enabled agent every key it needs in the file that enables it.

### A config document's problems are logged once

Each problem the config loader finds in a document is now logged once while the server runs, not again at each reload or
when a session's creation reads the folder's config before its services start (`config/permission-lists.test.ts`, test
7, which counts one line per entry). Every key and name in a problem's path, such as an agent id, is written out with
the characters that act on a terminal escaped ("user document: agents.<id> with U+202E and U+2066").

**Affects:** people who read the server log for config problems.

**What to do:** Nothing.

### Flow and eval runs cancel forms at once, and the web search consent form waits for its answer

A form that a node of `orb flow run`, `orb flow resume` or `orb eval` opens, or that one of the node's subagents opens,
is now cancelled as soon as the run hears of it, the way the run rejects asks. A question is cancelled with a message
that tells the model to go on without an answer and state what it assumed. The web search consent form is cancelled
as a decline, so the search fails with `websearch.not-enabled` and the node goes on. Before, the run answered no form:
a question waited until the node's timeout, and the consent form was cancelled after a minute.

The web search consent form no longer has that one-minute limit: a client that shows it, such as the terminal UI, waits
until the person answers it. `orb run`, `-p` and stream-json runs still cancel it at once, as flows now do. A program
that drives sessions through the SDK and leaves forms unanswered now leaves the search waiting until the form is
answered or cancelled, where before the search failed after a minute.

**Affects:** workflows and eval suites whose agents search the web or ask questions, and SDK programs that ignore forms.

**What to do:** To let unattended runs search, choose a web search provider once in an interactive client, or set
`websearch` in your own config. An SDK program that does not show forms should cancel them
(`session.form.cancel`).

### Flow and eval nodes name their mode, say when they skip prompts, and stop as root before the first node

Every session that `orb flow run`, `orb flow resume` or `orb eval` opens for a node, a verify node's judge, a team member
or a suite task is now created with its permission mode named: bypass for `auto`, and default for everything else.
Before, a node that was not `auto` was created without a mode and started in the mode your own config set as
`permission_mode`, so a `permission_mode: bypass` in your config let a `reject` node run without the asks it should
meet. Such a node now starts in default whatever your config says, and the run still rejects every ask that reaches it.

A run with a node session in bypass now prints one line on stderr, once, saying that its `auto` nodes skip permission
prompts and that deny rules and explicit ask rules still stop them.

When the server refuses bypass with a 403 whose reason this build does not know, as a newer server may, the node now
runs in default with the managed notice, as for a 403 `managed`. Before, the node failed with the server's reason. A
400 still fails the node, whatever its reason. The table under
[When the server refuses bypass](flow.md#when-the-server-refuses-bypass) gives every refusal and what the run does.

A run with `--auto` in which a node would start in bypass now asks the server before its first node whether bypass
would be refused. A node would start in bypass when a YAML workflow has an agent or verify node or a team member that
sets `auto`, a template, or nothing; a workflow module and an eval suite cannot be read before they run, so a run of one
with `--auto` always asks. When the server answers that it runs as root without `ORBIT_SANDBOXED=1`, the run stops there
with one line that names `ORBIT_SANDBOXED=1` and exit status 1, and no node runs. Before, the nodes before the first
`auto` one ran, and that node failed with the server's reason, which is still what happens when the server is too old
to give the reason or the read fails. The read has no deadline: the run waits for its answer. A YAML workflow whose
nodes all set `reject` runs with `--auto` on such a server, every node in default, and so does a run without `--auto`.
`orb eval --format json` also prints the refusal on stdout as `{"type":"error","error":{"type":"environment",...}}`.
`config.effective` now gives the reason beside `permissions.bypass`, as `permissions.bypass_reason`, whenever bypass is
off.

**Affects:** people whose own config sets `permission_mode` and who run workflows or eval suites, runs with `--auto` on
a server that runs as root, scripts that read the stderr of these commands, and SDK callers of `config.effective`.

**What to do:** Nothing for most setups. To let a node run without its asks, mark it `permissions: auto`, or leave its
`permissions` out, and run with `--auto`; a node that sets `reject` stays in default either way. On a root server that
runs in a sandbox, set `ORBIT_SANDBOXED=1` in the server's environment.

### A workflow file cannot start a node in bypass without `--auto`

A node of `orb flow run` or `orb flow resume` that sets `permissions: auto` (an agent or verify node, a team member, or a
template that fills in as `auto`) now starts in the bypass permission mode only when you pass `--auto`. Without it, the
node runs in default, asked for by name, what it asks is rejected with the unattended feedback, and the run ends with one
line on stderr that names each such node and says to run with `--auto`. The line names only the nodes that run a
session in default in that run: a node that `orb flow resume` reuses from an earlier run is not named, and neither is a
node whose model is not available, since neither starts a session. Before, the file's `auto` alone started the node
in bypass. An `orb eval` suite cannot set `permissions`, so its tasks run in bypass with `--auto` and in default without
it, as before. The trust check of a folder that is not trusted still lists the nodes that set `auto`, and now says that
they run in bypass in a run with `--auto`.

The `--auto` help text of `orb flow run` and `orb flow resume` now says that it also lets the agents that set `auto`
run in the bypass permission mode.

**Affects:** workflows that set `permissions: auto` on a node and are run without `--auto`, and scripts that read the
stderr of `orb flow run` and `orb flow resume`.

**What to do:** Pass `--auto` to a run whose `auto` nodes should skip permission prompts.

## Plugins and SDK

Changes to the tool API that plugins and code built on the SDK use.

### Tools can declare traits, and a tool's context carries them

A tool registered through a plugin or the SDK can now declare `traits`: whether a call is read-only, safe to run beside
others or destructive (each a boolean, or a function of the decoded input that answers with a boolean), and fixed
values such as `openWorld`, `interruptBehavior`, `maxResultChars`, `searchHint` and `displayName`. For every call, Orbit
resolves them and passes the answers to the tool as `context.traits`. A trait a tool leaves out takes its default: not
read-only, not concurrency-safe, not destructive, and `block` on interrupt.

A call whose traits cannot be resolved gets conservative traits instead: not read-only, not concurrency-safe,
destructive, and `block` on interrupt. That happens for a tool that is unknown or was not offered in the request, for
input the schema rejects or fails to decode when a predicate needs to read it, and for a predicate that throws, fails
or answers with anything but a boolean; the last case, and a schema that throws, are also logged. What a known tool
declares about itself (`openWorld`, `requiresUserInteraction`, `cancelSiblingsOnFailure`, `maxResultChars`,
`searchHint` and `displayName`) does not depend on the call, so a broken predicate leaves it as declared. Only
`readOnly` may relax a permission decision, and a failing predicate never leaves it true. Nothing schedules, cancels
or limits calls by these traits yet, so tools run as they did before.

A registration whose traits are invalid is skipped with a log line, as other invalid registrations are, and the tools
beside it still register, in an Effect plugin and in a Promise plugin alike. Invalid means an empty `displayName` or
`searchHint`, a `maxResultChars` that is not a positive number (`Infinity` is allowed, and declares that the result is
never to be written to a file), an `interruptBehavior` other than `cancel` or `block`, a trait of the wrong type, or
`traits` that is not an object, such as text, a number, `null` or an array. An update that would leave a tool with
invalid traits keeps the earlier definition.

**Affects:** plugin authors and code built on the SDK. `Tool.Context` gains a required `traits` field, so code that
builds a context by hand, for example to call a tool's `execute` in a test, must add it. `Tool.Snapshot` gains `traits`
and `describe`, and the prepared model request gains `toolTraits` and `describeTool`, so code that implements either
must add them. The SDK exports `Traits` and `ResolvedTraits`, and a Promise plugin declares predicates that answer with
a boolean or a Promise of one.

**What to do:** Nothing for plugins that are already running; declaring `traits` is optional. If your code builds a
context by hand, add a `traits` record to it; the defaults are every boolean `false` and `interruptBehavior: "block"`.

### Tools can fail with a code, and refuse a call in `validate` before they ask for permission

`Tool.Error` has a new optional `code`, a string that names the failure. It becomes the error `type` of the failed call
and decides over the type of the `error` that the failure wraps; without a code the type is `tool.execution`, as before.
The SDK exports `ErrorCode`, the codes that Orbit gives its own failures, and a plugin may use any other string.

A tool can also declare `validate(input, context)`. It receives the decoded input and the same context as `execute`,
traits included. It runs after the `execute.before` hooks and after the input is decoded, and before `execute`, so a call
that it refuses never reaches the tool's own permission requests. In an Effect plugin it fails with a `Tool.Error`. In a
Promise plugin it throws or rejects, and the adapter turns that into a failure. A `Tool.Error` with a code keeps it; a
`Tool.Error` without one and any other failure become `tool.validation`, with the message of the failure. A defect, a
decline and an interrupt pass through as they do from `execute`. `validate` must not ask for permission or change
anything, and `execute` must check again whatever it relies on, because the state can change in between.

A registration whose `validate` is not a function is skipped with a log line, as other invalid registrations are, and
the tools beside it still register, in an Effect plugin and in a Promise plugin alike. An update that would leave a tool
with such a `validate` keeps the earlier definition.

**Affects:** plugin authors and code built on the SDK. `Tool.Info` gains an optional `validate`, and a Promise plugin's
`Tool.Info` declares it as `(input, context) => void | Promise<void>`. Code that builds a `Tool.Info` by hand or wraps
one is not affected, and a wrapper that replaces only `execute` keeps the tool's `validate`.

**What to do:** Nothing for plugins that are already running; both additions are optional.

### A tool's `searchHint` helps Code Mode search find it

A tool's `traits.searchHint` was accepted and ignored. Code Mode's `search` now matches it: a program that searches for a
word in the hint finds the tool. A match in the hint counts for less than a match in the tool's name and for more than
one in its description. The hint only ranks the tool; `search` and the catalog return the same fields as before. It
applies to the tools that Code Mode offers, which is every tool that does not set `codemode: false`. A tool that sets it
is advertised to the model directly and is not searched. `Tool.make` in `@orbit/codemode` takes the same `searchHint`
option.

How a tool is offered did not change, and `Tool.Options` now documents it: `codemode: false` advertises the tool
directly, leaving `codemode` out or setting anything else defers it into Code Mode, and `pinned: true` also keeps a
deferred tool in the catalog that the model sees first. There is no separate `defer` or `alwaysLoad` option. Core reads
these two options in one place, `ToolTraits.exposure` and `ToolTraits.pinned` in `@orbit/core/tool/traits`.

**Affects:** plugin authors and code built on the SDK or `@orbit/codemode` whose tools declare a `searchHint`: the order
of their Code Mode search results changes, and a tool can now appear for a word that only its hint contains. Code that
reads `options.codemode` or `options.pinned` of a registration to tell where a tool goes can ask the two functions
instead.

**What to do:** Nothing. To make a deferred tool easier to find, give it a short `searchHint` of the words someone
would use for it.

### Side queries run on the small model

`SideQuery` in `@orbit/core/side-query` runs one non-streaming model call on behalf of a session: `text` returns text
and `object` returns a value decoded from a single forced tool call. It uses the small model of the session's
provider, then the session's own model, always with the variant that reasons least (a session on `#high` still runs
its side queries at the lowest variant its model lists), and `agents.side.model` pins the choice; a pinned model that
the catalog does not list falls through to the small model. With `history: true` the session's tool definitions go
along, and the model may not call them. Nothing is added to the conversation. The cost lands on the session through a new durable event,
`session.side_query.recorded`, which `orb stats` counts in its cost and token totals; `session.usage.recorded` is
unchanged. A side query fails with `UnavailableError`, `InvalidOutputError` or `TimeoutError`, and never fails the
session. Title generation now picks its model through the same `SessionContext.selectAuxiliary`.

**Affects:** plugin authors, and anyone who reads the event log or `orb stats`: `generate` hooks see side queries with
`agent` set to `side`, and the new event type appears in the log. An older Orbit build that shares the database skips
the event, so only its `orb stats` totals leave side queries out; the cost still reaches the session row.

`agents.side.model` is withheld in an untrusted folder; see "A folder's model, provider and budget settings wait for
it to be trusted" under Configuration.

**What to do:** Nothing. A `generate` hook that should ignore side queries can return early when `agent` is `side`.

### Built-in, Code Mode and MCP tools declare traits, and simulated tools can

Orbit's own tools now declare their traits: `read`, `glob`, `grep`, `lsp`, `webfetch`, `websearch`, the MCP resource
tools, `skill`, `models`, `task_list`, `shell_output` and `shell_watch` are read-only and safe beside other calls, and
the file-changing tools, `todo`, `task_create`, `task_update` and the session tools are not. `question` and the plan-mode tools wait
for the person, `patch` is destructive when it deletes or moves a file or cannot be parsed, `memory` is read-only for
`read` and `list` and destructive for `delete`, and the Code Mode `execute` tool is neither read-only nor safe and reaches the network.
The shell declares only that a failure cancels its siblings. Nothing schedules or limits calls by these traits yet, so
tools run as they did before.

An MCP server's annotations map onto the traits of its tools, and they are treated as claims, not facts. `readOnlyHint:
true` makes a tool safe to run beside other calls and nothing else: an MCP tool is never read-only, its permission
request is the same with or without the hint, and plan mode and the read-only allowances never apply to it. A tool is
destructive unless it says `readOnlyHint: true` or `destructiveHint: false`, and open-world unless it says
`openWorldHint: false`, as the MCP specification defaults; both only inform how a call is shown. A `title`, or the
title in the annotations when that is blank, becomes the tool's `displayName`, trimmed. It is text the server chose, so
control characters and format characters such as a right-to-left override are stored written out (`\x1b`, `\u{202e}`).
A blank title gives no display name and the tool still registers.

A simulated tool registration (`tool.attach` in the simulation protocol) can carry a static `traits` record with the same
booleans, `interruptBehavior`, `maxResultChars` and `displayName`. Without it the tool is not safe and runs alone.

**Affects:** plugin authors who read `Tool.Info.traits` of the built-in or MCP tools, and drivers of the simulation
protocol, which accepts one more optional field.

**What to do:** Nothing.

### A tool's display name on its input event

When a tool declares a `displayName`, the `session.tool.input.started` event now carries it, and the projected assistant
tool message (`Session.Message.Assistant.Tool`) exposes it, so a client can show the name a tool chose for people. The
name is stored with control and format characters written out (`ESC` as `\x1b`, a right-to-left override as `\u{202e}`),
because the event is durable and outlives its source. A session file imported with `orb session import` is escaped the same
way. A tool that declares none, and a provider-hosted tool, leave the
field out, and events written before this change decode as they did.

**Affects:** SDK and client callers that read `session.tool.input.started` or assistant tool content, and the generated
client types, which gain one optional field. `@orbit/flow/plain` still exports the same escapers, which now live in
`@orbit/util/plain`.

**What to do:** Nothing. Show `displayName` when it is present and fall back to `name`.

### A `session.context` hook can be called for a request that is only measured

`/context` builds the request the next step would send, through the same `session.context` hooks, to count it, and
never sends it. The hook's event then carries `analysis: true`, in the effect plugin API and now in the promise plugin
API's `SessionContext` type too. A hook that only shapes the request needs no change; a hook with a side effect, such as
one that starts work or records something for each request, should return early when `analysis` is set, as Orbit's own
warming hook does.

**Affects:** plugins with a `session.context` hook that has side effects.

**What to do:** Skip the side effect when `event.analysis` is `true`.

### A post-tool hook is told what ran after a revised Edit or Write

When you approved an Edit or Write with your own version of the file, a `PostToolUse` hook, and the `execute.after` event
of a plugin, still got the model's proposal as the call's input. They now get what was written: a Write's `content` is
your text, and an Edit is one edit of the whole file, its `old_string` the file as the request read it, its `new_string`
your version and `replace_all` false. A version equal to the proposal leaves the model's input. A `PreToolUse` hook, the
recorded call and what the model reads keep the model's input. A tool's result may now carry the `input` that ran for
this.

**Affects:** hooks and plugins that check or format what an Edit or Write wrote.

**What to do:** Nothing, unless a hook relied on the model's `old_string` after a revision: it is the whole file now.

### Routes that read what plugins add answer once a Location's plugins are active

A Location starts its plugins on the first request that names it, and the plugins add providers (the configured ones
too), agents, integrations, MCP servers, references, version controls and web search providers. These routes used to
answer that request before the plugins were active, so the first answer missed what they add: `websearch.providers`,
`websearch.query`, `model.list`, `model.default`, `provider.list`, `provider.get`, `agent.get`, `integration.get`,
`integration.connect.key`, `integration.oauth.connect`, `integration.oauth.status`, `integration.oauth.complete`,
`integration.command.connect`, `integration.command.status`, `mcp.list`, `mcp.connect`, `mcp.disconnect`, `mcp.remove`,
`reference.list`, `vcs.get`, `vcs.base`, `vcs.status`, `vcs.branch.list` and `vcs.diff`. A list came back without the
plugin's entries, and a lookup failed with "not found" (for example "Provider not found" or "Web search provider not
found"). They now wait for the plugins, as `agent.list`, `command.list`, `skill.list` and `integration.list` already did,
so the first answer is complete. `mcp.resource.catalog` does not wait: it lists the resources of the servers connected
at that moment, and a server's first connection is made in the background in any case.

**Affects:** SDK and HTTP clients that ask a fresh Location for any of these, and code that retried those requests until
the answer filled in.

**What to do:** Nothing. A retry loop that waited for a model, provider or other plugin entry to appear can go.

### A plugin folder with a broken link named like an entry is not loaded

A plugin folder is no longer loaded, by the server or by the terminal UI, when it holds a link that loops or leads out
of the folder and that the runtime could take as an entry, even when the runtime would have loaded a different entry.
Both ask the same check of every local plugin folder, the user's own and a project's, before they read or import an
entry, so a folder with only a `tui` entry is left out too, and so is a global folder whose `tui.ts` links to a file
outside it. That covers a link named `server`, `index`, `tui` or `rpc` with any extension (`index.md` too), for
example a looping `server.mjs` beside a good `server.ts`. The names match in any case on every platform, so `TUI.ts`, `Server.mjs` and `INDEX.js` count too: the
runtime takes them on Windows and macOS. Inside a folder with one of those names, such as `server/`, it also covers a
link named `index` with any extension, a `package.json` that is a link, and a link on the way of the `main` that the
folder's `package.json` names (each step of that path, with or without an extension, and the `index` of a folder a step
names). Such a folder can itself be a link to a folder (a junction on Windows), and so can a folder a step of `main`
names: what is behind the link is checked the same way. A `..` in `main` is followed both from the link and from the
folder the link leads to. Until now only the entry files the runtime picked were checked, and Bun 1.4.5 passes over a link that loops as
if the file were not there, so such a folder could be loaded from its other entries. Both also check every entry the
runtime picked, so a folder whose `server/package.json` or `tui/package.json` `main` climbs out of it with `..` is left
out by both; the terminal UI used to look only at the tui entry, and only in a project's folder. The folder's own
plugin is the only one left out; the other plugins load as before
(`packages/core/test/config/plugin-source-bad-entry.test.ts` for the server, and the "a plugin folder with a looping
link named like a tui entry" and "a plugin folder whose package.json main climbs out with .." rows of
`packages/tui/test/plugin-trust.test.ts` for the terminal UI).

**Affects:** plugin folders that keep a link with one of those names, or in one of those places, that loops or points
outside the folder.

**What to do:** Remove the link, rename it, or point it at a file inside the plugin folder.

### A Location must name an absolute folder

Every door that names a Location now checks its folder before anything is built for it: the `location[directory]` query
and the `x-orbit-directory` header that Location routes read, the `location` of `session.create` and
`experimental.session.import`, a plugin's `location` (as `session.create`, `agent.list` and `mcp.list` take it) and the
Effect SDK's `sessions.create`. The folder must be absolute on the server's platform and a name the file system takes;
one that is not there yet is still a valid name. Refused are a relative name (`repo`, `./repo`, `../repo`), a `~` name,
an empty name, a name with a NUL character, and on Windows a name read against the server's own drive (`\repo`,
`/repo`), a drive-relative name (`C:repo`), the `\\?\` and `\\.\` device forms and the Git Bash form `/c/repo`. A name
the file system refuses for a reason other than its not being there is refused too. On Linux and macOS that includes a
part longer than 255 bytes and a whole name longer than the system takes. Windows reads a name only up to its first part
that is not there, so it refuses only a name that is longer than 32,767 characters by the end of that part, and takes a
longer name whose first missing part ends before that as a folder that is not there. Over HTTP the refusal is a 400
`InvalidRequestError` with `field: "location.directory"`, except that a query or header longer than the HTTP server
takes is answered 431 before any check. A plugin and the Effect SDK get `Location.InvalidDirectoryError`. Before, such a
name was read from the server process's own working folder. A request that names no Location still gets the server's
default one, the folder it was started in (`packages/server/test/location-directory.test.ts` "refuses a Location that is
not an absolute folder at every door, and never reads one from the server's own folder",
`packages/core/test/location-directory.test.ts` "Location.directory refuses a long name only where this platform's file
system does", `packages/core/test/plugin/host-location.test.ts` "a plugin's location and an SDK host's location are
refused when not absolute", `packages/sdk/test/host-location.test.ts` "a plugin's location and an SDK host's location
are refused when not absolute" and "a Promise SDK host gets the route's typed refusal for a Location that is not
absolute").

**Affects:** HTTP clients, plugins and SDK callers that name a folder by a relative, `~` or drive-relative path.

**What to do:** Send an absolute path, resolved in the process that knows which folder it means.

### Revoking a grant by name, and a terminal for an unknown session, take only an absolute folder

`POST /api/trust/revoke` (`trust.revoke`, which `orb trust --revoke` calls to end a grant by name) now refuses a
`directory` that is not absolute by the rule of a Location's folder above, with a 400 `InvalidRequestError` and
`field: "directory"`, and ends no grant. Before, a relative name was matched against the grants as if it were read from
the server process's own folder, so `{"directory": "repo"}` ended the grant of `repo` in the folder the server ran in.
An absolute name is matched as before, by name and without the disk. `orb trust` sends an absolute folder, so its use is
unchanged.

`POST /api/experimental/session/{sessionID}/terminal` for a session the server does not know already refused a `cwd`
that is not absolute. On Windows it now also refuses `\x`, `/x`, `C:x` and the `\\?\` and `\\.\` device forms, which it
read from the server's own drive, and every terminal refuses a `cwd` the file system does not take (one too long for
it), with a 400 `InvalidRequestError` and `field: "cwd"` instead of a server error
(`packages/server/test/location-directory.test.ts` "revokes a stored grant only by a folder named absolutely, never by
one read from the server's own folder" and "starts a terminal for a session the server does not know only in a folder
named absolutely").

**Affects:** HTTP clients that revoke a grant or start a terminal by a relative, root-relative or drive-relative name.

**What to do:** Send an absolute path.

### On Windows, a drive-relative folder on another drive is refused where a session's or Location's folder is the base

A folder or file named relative to a session's or a Location's folder (a terminal's, a `pty` or `shell` `cwd`, the `fs`
route's `path`, an MCP server's `cwd`, a session move's destination and a worktree's `directory` or `from`) was read on
Windows from the server process's own folder on that drive when it named a drive with no separator after it (`D:repo`,
`D:.`, `D:`) and the base folder was on another drive. Such a name is now refused wherever a name with a NUL character
is; a session's terminal answers a 400 `InvalidRequestError` with `field: "cwd"`. A drive-relative name on the base
folder's own drive is still read from the base folder (`packages/core/test/file-access.test.ts`
"FileAccess.resolveNamed" and `packages/server/test/location-directory.test.ts` "reads a session terminal's
drive-relative cwd only from the session's folder, never the server's own on that drive").

**Affects:** Windows HTTP clients, plugins and SDK callers that name such a folder or file as `D:name` from a session or
Location on another drive.

**What to do:** Send an absolute path (`D:\name`).

### The trust store answers untrusted for a folder name the file system refuses

`WorkspaceTrust.status`, `grant` and `revoke` in `@orbit/core` now answer that a folder is not trusted, log one line,
and store and publish nothing, when the file system refuses its name for a reason other than its not being there: a name
longer than it takes, or one below a folder this user may not open. They used to stop with a defect. A folder below one
this user may not open is not covered by a grant for a folder above it either
(`packages/core/test/workspace-trust.test.ts` "answers untrusted for a name no file system takes, and stores no grant
for it" and "a folder below a part this user may not search is untrusted and covered by no grant above it").

**Affects:** code built on `@orbit/core` that asks the trust store about such a name.

**What to do:** Nothing.

### The embedded SDK's `sessions.move` fails with the API's errors

`sessions.move` of an embedded `Orbit` used to fail with core's own errors (`Session.NotFoundError`,
`Session.DestinationNotFoundError`, `Session.DestinationNotDirectoryError`, `Session.DestinationUnavailableError` and
`WorkspaceTrust.UntrustedError`). It now fails as `session.move` over HTTP does, with the same messages:
`SessionNotFoundError`, `InvalidRequestError` and `UntrustedFolderError` (`packages/sdk/test/embedded.test.ts`,
"sessions.move fails with the HTTP endpoint's errors").

**Affects:** SDK code that catches the errors of `sessions.move` by their tags.

**What to do:** Catch `SessionNotFoundError`, `InvalidRequestError` and `UntrustedFolderError` instead.

### `GET /api/session/:sessionID/turn/usage` reports what a prompt's turn counted

A new route, `session.turnUsage` in the generated client (`client.session.turnUsage({ sessionID, message })`), answers
what the turn a user prompt began has spent, as the turn's limits count it: `steps` (the main session's logical steps,
what `maxSteps` counts: a retry or an output-limit continuation stays in the step it continues, and a subagent's steps
are its own), `cost` (the session's responses, its subagents' at any depth, and its title, compaction, side-query and
generation records), `counted` (the counted tokens, what `maxTokens` and `--max-tokens` count, as limits always have:
the same spend's input, output, reasoning and cache-write tokens) and `breakdown` (the same spend's tokens by kind,
including the tokens read from the cache, which `counted` does not count). Spend counts from the prompt that set the
turn's limits, or from the prompt itself when the turn has none, and ends at the person's next turn: the first later
prompt that was queued, or the first later prompt delivered after an idle marker, including a prompt steered into a
wake-up. A wake-up does not end the turn, so what it spends counts in the earlier prompt's figure, and so does a prompt
steered into the running turn, which joins it. A subagent's spend counts until the next turn's prompt was delivered. An
unknown session is `SessionNotFoundError`, and a message the session does not hold as a user prompt is
`MessageNotFoundError`. It reads stored rows only (`server/test/session-turn-usage.test.ts`: "turn usage counts
subagent, title, compaction and side-query spend", "turn usage steps count logical steps", "turn usage reports its
tokens by kind, and the counted tokens are the sum of the kinds maxTokens counts", "an earlier turn's figure ends at the
next turn: a prompt after the idle marker", "... a queued prompt with no idle marker", "... a prompt steered into a
wake-up", "... a prompt steered into the running turn", "... a prompt steered into the running turn after an ended
turn", "an earlier turn's figure ends at the next turn for subagents and unrecorded responses", "a read right after the
terminal event includes the last step" and "turn usage refuses an unknown session and an unknown message").

**Affects:** SDK and HTTP callers that want a run's figures.

**What to do:** Nothing.

### A package added to a local plugin's `node_modules` loads without restarting Orbit

The server and terminal UI now pick up a package added to a local plugin's existing `node_modules` on the next
reload. Previously, Bun could keep the old directory listing until Orbit restarted. This also works when a newly
installed package imports another new package, when the plugin entry is in a subfolder and when the plugin path
goes through a link. On Windows, the path can also differ in letter case. See `packages/core/test/watch-again.test.ts`,
`packages/core/test/plugin-fresh-resolve.test.ts` and `packages/tui/test/plugin-source.test.ts`.

Orbit starts a fresh, short-lived Bun process to check whether a missing package now resolves. Bun uses the
original importer's location and import kind. It distinguishes `require` from `import` and applies its own rules for
the `node` condition, export patterns, arrays of targets and entries in subfolders.

If the installer writes `package.json` before the entry file, the package stays missing. A plugin that handles the
missing dependency keeps its fallback. Orbit watches the candidate package folders and their subdirectories,
excluding `.git` and nested `node_modules`. It detects an entry even if it lands in an existing directory such as
`lib` or `dist/a/b`. See "a read between package.json and the entry lets the next read load the package" in
`packages/plugin/test/source.test.ts`.

Orbit records the directory listings before starting the child. Once the watches are in place, the same read
checks every file and listing it recorded against the file system. If any changed, Orbit reloads the plugin
without waiting for another edit. This includes an entry written while the child ran, even if the first import
failed. See X1-X6 for both importers in `packages/core/test/plugin-fresh-resolve.test.ts` (S) and
`packages/tui/test/plugin-source.test.ts` (T), P1 in `packages/tui/test/plugin-trust.test.ts`, and V0-V6 and
B7 ("an entry installed on child exit loads on the next read") in `packages/plugin/test/source.test.ts`.

The shared `install later` tests cover Bun's choices (A1-A10) and the order in which files appear (B1-B6).
Each runs with both a plugin file and a package as the importer in `packages/plugin/test/source.test.ts`,
`packages/core/test/plugin-fresh-resolve.test.ts` and `packages/tui/test/plugin-source.test.ts`.

A reload with no missing packages starts no child process. Editing the plugin alone starts no child if the same
packages are missing and their watched listings are unchanged. All packages that need a recheck share one child
per pass. If it times out after 460 seconds, fails to start, exits nonzero or returns invalid output,
the packages in that pass stay missing. Orbit logs one warning and checks again when a watched listing changes.
See C1-C7 in `packages/plugin/test/source.test.ts` and the two C5 cases in
`packages/core/test/plugin-fresh-resolve.test.ts`.

A package that catches a missing optional `require` or `import` keeps its module instance across successful and failed
reloads while the dependency stays missing. Orbit watches for installs in each `node_modules` from the importing
file up to the plugin folder, even when a subfolder such as `dist` has its own `package.json`. See "a failed read
keeps every package module that loaded" and "a missing name is watched in every node_modules the resolver searches"
in `packages/plugin/test/source.test.ts`.

Once the name resolves, Orbit reevaluates the importing package and its dependants up to the plugin. The installed
dependency replaces the cached fallback. See the optional import and require cases and "an install in a new nested
node_modules replaces a fallback cached through a chain of present packages" in
`packages/core/test/plugin-fresh-resolve.test.ts` and `packages/tui/test/plugin-source.test.ts`.

This also works for a workspace package linked into `node_modules` from inside the plugin folder, whether the
plugin or another package imports it. Editing a local helper loaded with `require` also reloads the plugin. See
the workspace package cases and "a helper loaded with require reloads when it is edited" in
`packages/plugin/test/source.test.ts`.

Orbit checks only local plugins that pass the trust and target restriction checks. It cannot refresh a package
installed above the plugin folder or an import from a file whose real path leads outside it. The server stops
checking a plugin removed from the configuration. The terminal UI stops checking a project's plugins when the
project loses trust. See `packages/core/test/plugin/fresh-resolve-trust.test.ts`,
`packages/core/test/plugin/fresh-resolve-remove.test.ts` and `packages/tui/test/plugin-trust.test.ts`.

**Affects:** people who develop a local plugin and add packages or `require`d helpers to it while Orbit runs.

**What to do:** Nothing.

### A project's terminal UI plugins and themes load from the folder the server trusts

The terminal UI and Mini read a project's `.orbit/plugins` and `.orbit/themes` from the folder the server decided trust
for, down to the folder they started in, whenever that folder holds the start folder. Before, they used the narrower of
that folder and their own walk, which stops at the nearest `.git` or `.hg`: a `.git` folder that holds no repository,
below the real one, hid the outer `.orbit`, although the server trusts the outer folder and git passes over the empty
one. The project's plugin folders are also worked out only once the folder is trusted, at the first reload after a
grant, so before it the terminal UI does not look at them at all. Where that walk passes the home directory, for
example when the home directory is the repository the server names, the plugins in its `.orbit` load once trusted as
the user's own, as they do where no empty `.git` is in the way. A server that names no folder, or one that does not
hold the start folder, still gets the terminal UI's own walk.

`orb plugin list` lists project plugins only once the server confirms trust, and leaves out plugins that lead outside
the project. An older server without a trust route lists no project plugins. A plugin folder link that loops, dangles,
cannot be read or leads to a share is marked skipped with its reason. The rest still load and appear in the listing.
Previously, one looping link could stop all terminal UI plugins from loading and make `orb plugin list` fail.

**Affects:** projects that keep an empty `.git` folder below their repository, terminal UI plugins or themes in the
`.orbit` above it, and what `orb plugin list` names there.

**What to do:** Nothing. Plugins and themes in the outer `.orbit` now load once the folder is trusted.

### Core session operations refuse a folder that is not trusted themselves

Core `Session` now asks whether a session's folder is trusted before each operation that starts work, reads the folder
or asks a model, and fails with `WorkspaceTrust.UntrustedError`, which names the folder, when it is not. Before, only
the server routes, the plugin host's session doors and the Effect SDK's `sessions.create` refused, so code that called
core `Session` itself ran in such a folder.

`core/test/session-trust.test.ts` "every core session operation that starts work, reads the folder or asks a model
refuses an untrusted folder" starts a session and its first turn in a trusted folder, revokes the folder and calls each
operation: each is refused with that error, no message is written, nothing is admitted, no model is asked and no shell
command runs. In its control, a folder trusted throughout, each operation runs. Its operations are "create, no parent",
"create, with a parent", "import", "fork", "prompt", "command", "skill", "synthetic", "shell", "generate",
"instructions", "context usage", "assist label", "assist suggestion", "recap", "compact" and "resume". After the revoke,
`get` and `messages` still answer.

`sdk/test/host-session-trust.test.ts` "an SDK host's core session operations refuse a folder whose trust ended, and its
history still reads" pins the same refusal for the embedded SDK host's `sessions`, and
`core/test/plugin/host-session-trust.test.ts` "a plugin's session doors meet the core gate once a session's folder is no
longer trusted" pins it for a plugin's session doors.

`POST /api/session` decides a create in one order, and a create that reuses a taken session ID is decided the same way
before the ID is adopted. Each cell of `server/test/trust-first.test.ts` "a session is created in one order: the
Location, the folder's trust, the mode, then the directories" answers as follows:

- "relative Location" answers 400 `InvalidRequestError`.
- "untrusted folder, unavailable mode" answers 403 `UntrustedFolderError`, not the mode's refusal.
- "trusted folder, unavailable mode" answers 400 `PermissionModeUnavailableError`.
- "trusted folder, bad directories" answers 400 `InvalidRequestError`.
- "taken ID, unavailable mode" answers 400 `PermissionModeUnavailableError`, and returns no session.
- "taken ID, bypass taken away" answers 400 `InvalidRequestError`, and returns no session.
- "taken ID, bad directories" answers 400 `InvalidRequestError`, and returns no session.
- "taken ID alone" answers 200 with the session that holds the ID.

For a folder trusted throughout the call, the change over HTTP is the three refused taken-ID cells: `POST /api/session`
used to answer them 200 with the session that holds the ID. The route already answered 403 `UntrustedFolderError` for an
untrusted folder before core was asked, with a taken ID or without one, so that answer is not new. When the folder's
trust ends between the route's own check and core's, every route of the table at the end of this section,
`POST /api/session` among them, now answers 403 too, where it used to run; that table pins the window.

For code that calls core `Session.create` itself (an SDK host, a plugin, an in-core tool), the folder's trust is now
decided before a taken ID is adopted. In `core/test/session-runner.test.ts` "core create decides the folder's trust,
then the mode and the directories, and adopts a taken ID last", with the folder revoked, a create with the taken ID
alone, with bypass taken away, with an unavailable mode or with bad directories, and a new create with bypass taken
away, each fail with `WorkspaceTrust.UntrustedError`. Trusted again, the taken ID alone is adopted, bypass taken away
fails with `PermissionMode.BypassInUseError`, the unavailable mode with `PermissionMode.UnavailableError` and the bad
directories with `WorkingDirectories.InvalidError`, and the folder holds one session.

`WorkspaceTrust.UntrustedError` now has a message of its own: the folder, written out, and how to trust it. Its
`message` used to be empty. Every refused cell of the table below reads that message where the refusal reaches the model
or a person, and `core/test/tool-subagent.test.ts` "a child core refused is answered with the untrusted folder, or else
the call site's own message" pins it for the Agent and Workflow tools.

`core/test/session-trust-matrix.test.ts` "sweep-m6-b-trust-2 the refusal of a folder whose trust ended, at every door
and moment" runs each door at each moment: "before" (revoked before the call), "inside" (revoked while the call's own
permission question is open: the Agent tool's question before it admits a child, or the question about a command
template's shell span), "admitted" (revoked after the prompt's trust check, so the prompt is admitted) and "never
revoked" (the control). Its doors and what each moment observes:

- "Agent spawn". Before: the call ends as a tool error with the refusal, no child is made and no model is asked. Inside:
  the same. Admitted: one child is made and holds its prompt in its inbox, the call's error carries the refusal, and no
  model is asked. Never revoked: the child is made and asked once.
- "Agent continue", which continues a child as another agent. Before: the call ends as a tool error with the refusal,
  and the child keeps its agent and model, is admitted nothing and is asked nothing. Inside: the same. Admitted: the
  child is switched to the other agent and holds the prompt in its inbox, the call's error carries the refusal, and no
  model is asked. Never revoked: the child is switched and asked once.
- "Workflow", the Workflow tool's agent. Before: the call ends as a tool error with the refusal, no child is made and no
  model is asked. Inside: the same. Admitted: one child is made and holds its prompt in its inbox, the call's error
  carries the refusal, and no model is asked. Never revoked: the child is made and asked once.
- "Agent background". Before: the call ends as a tool error with the refusal, no child is made and no model is asked.
  Inside: the same. Admitted: one child is made and holds its prompt in its inbox, the refusal reaches the parent as the
  child's notice, and no model is asked. Never revoked: the child is made and asked once, and its notice reaches the
  parent.
- "command inner prompt", a command that switches the session's agent and model and prompts in the thread. Before:
  `Session.command` fails with `WorkspaceTrust.UntrustedError` before the template is expanded, so no question about its
  shell span is asked, and the session keeps its agent and model. Inside: it fails with `WorkspaceTrust.UntrustedError`
  after that one question, and the session keeps its agent and model. Admitted: the command completes, the session is
  switched, the prompt waits in its inbox and no model is asked. Never revoked: the session is switched and the prompt
  is asked once.
- "command subagent create", a command that starts a subagent. Before: `Session.command` fails with
  `WorkspaceTrust.UntrustedError` before its shell span question, and no child is made. Inside: it fails with
  `WorkspaceTrust.UntrustedError` after that one question, and no child is made. Admitted: the command completes and
  makes one child, which holds its prompt in its inbox, and the refusal reaches the session as the child's notice, which
  waits in the session's inbox; no model is asked. Never revoked: the child is made and asked once, and its inbox is
  empty.

A command and a continued child switch with their prompt through `Session.prompt`'s `switchTo` (`agent`, `model`), so a
refused prompt switches nothing; `core/test/session-trust-matrix.test.ts` "sweep-m6-b-trust-2 a switch that moves with a
prompt" pins that a switch is recorded only for what differs from the session.

A revoke that lands after the Agent or Workflow tool has made or checked a child, and before the child's prompt, is
refused by the prompt's own check. `core/test/tool-subagent.test.ts` "sweep-m6-b-trust-2 a revoke before a child's
prompt" forces that moment through the call's progress report. In each revoked row the call ends as a tool error that
says the folder is not trusted, a plugin's `tool` `execute.after` hook reads the refusal, and in each control the call
completes:

- "the Agent tool, a new child": one child is left, empty, with nothing in its inbox and no messages.
- "the Agent tool, a continued child": the continued child is left with nothing in its inbox and no messages.
- "the Workflow tool's agent": one child is left, empty, with nothing in its inbox and no messages.
- "the Agent tool's create arm", revoked before the call: no child is made.
- "the Agent tool's continue gate", revoked before the call: the continued child is left with nothing in its inbox and
  no messages.

`core/test/session-runner.test.ts` pins the same refusal through the real runner, with the parent's turn going on: "a
subagent started after a revoke gets a typed tool error", "a workflow agent started after a revoke gets a typed tool
error" and "a subagent continued after a revoke gets a typed tool error and keeps its agent". Work that already ran is
still reported once the trust ends: in "a background command's notice is kept when the folder's trust ends" and "moving
work to the background after a revoke records its notice and asks no model" the notice waits in the inbox and no model
is asked.

Each route of the table below checks the folder for its own Location before core is asked, so core's refusal reaches it
only when the trust ends between the two. `server/test/trust-first.test.ts` "every session route answers the core gate's
refusal as the folder's 403" holds core's trust read and, in "revoke while the gate's read is held", revokes the folder
while the read is held; in "release before the revoke (control)" it releases the read first. With the read held across
the revoke, every route below answers 403 `UntrustedFolderError` naming the folder, stores no session, admits nothing to
the inbox and asks no model. In the control:

- "create" answers 200 and stores one session.
- "create a child" answers 200 and stores one session.
- "import" answers 409 `ConflictError`, as the exported session is already stored.
- "fork" answers 400 `InvalidRequestError`, as a fresh session has nothing to fork.
- "prompt" answers 200, and the prompt waits in the inbox.
- "command" answers 204.
- "skill" answers 204.
- "synthetic" answers 200, and the item waits in the inbox.
- "shell" answers 204.
- "compact" answers 200.
- "generate" answers 200.
- "recap" answers 200.
- "assist label" answers 200.
- "assist suggestion" answers 200.
- "instructions" answers 200.
- "context usage" answers 200.
- "command's prompt", the prompt a command hands on in the thread, held after the command's own check, answers 204.
- "command's subtask", the child a subtask command starts, held after the command's own check, answers 204.

`server/test/trust-first.test.ts` "every session route that checks the folder or maps core's refusal is in one list"
reads the session handlers and pins which routes those are. Each route of the table above checks the folder and maps
core's refusal. "directories" (`session.directories.set`) and "title" (`session.update`, whose empty title asks a model
for one) check the folder only at the route and map no refusal of core's, so the table does not cover them (FU-M6-023).
"move" and "revert files" check nothing at the route and map core's refusal.

The same test file's "a prompt is decided by the folder's trust when the gate reads it" holds the read of a prompt:
revoked while held, the prompt answers 403 `UntrustedFolderError` and nothing waits in the inbox; released first, it
answers 200 and the prompt waits. `server/test/trust-first-drain.test.ts` "work admitted before a revoke runs once the
folder is trusted again, with the history it has when never revoked" pins that a prompt admitted before a revoke runs
once the folder is trusted again, with the history it has in a folder never revoked.

**Affects:** code that embeds Orbit through the SDK host's `sessions` or drives core `Session` itself in a folder that
is not trusted, clients that create a session with an ID that may be taken, and clients that handle a command's failure.

**What to do:** trust the folder first, with `orb trust`, `POST /api/location/trust` or `trust: { implicit: true }` on
the host you embed, and handle `WorkspaceTrust.UntrustedError` where you call these operations, `command` included (over
HTTP, `UntrustedFolderError`).

## Agent loop

Changes to how a turn runs: what a response may call, and how its failures are told apart.

### A tool call the model did not finish writing no longer runs

When a response ended in the middle of a tool call, for example because the model reached its output limit, Orbit
rebuilt the arguments from the half-written text and ran the tool with them, so a `write` call cut off inside its
`content` wrote a truncated file. Routes that close each call before the finish reason arrives did this. A call rebuilt
from incomplete arguments now runs only when the response finishes with `tool-calls` or `stop`. If the response finishes
any other way (an output limit, a content filter or an unknown reason), or the stream breaks first, the call is dropped
and the tool does not run. After an output limit the input is recorded as failed with `tool.input-truncated` and the
response is resumed up to three times in a row (see "A response cut off by the output limit is resumed"); otherwise it
fails with the response's own error. A call whose arguments arrived complete is not affected, and still runs when a
later call in the same response was cut off. A call with no argument text at all is held the same way, because a call
cut off before its first argument token cannot be told from a call to a tool that takes no arguments: it runs with empty
arguments once the response finishes with `tool-calls` or `stop`, and is dropped after any other finish. Every route does
this, including the routes that run through the AI SDK, which used to run such a call with empty arguments. The one exception is a call that another block (a tool call, text or reasoning) follows: only the last block of a
response can be cut off, so that call was complete and is released as soon as the next block starts. The cost is that a
call with no arguments, when it is the last block, starts when the response finishes, not mid-stream.

Held calls keep the order the provider sent them in. A call that arrives behind a held one waits and is released with
it, so `task_list` followed by `task_update` still runs in that order, and a failing shell call sent after a
no-argument call no longer cancels it. When the response is cut off, only the held calls are dropped and the calls
behind them still run in order. Provider-executed calls are not held.

A cut-off call no longer counts as the evidence that its response finished. Two kinds of stream used to report
`tool-calls` because such a call was in them, which released the call: a Responses-style stream that the provider ended as
incomplete, with no reason or a reason Orbit does not know, and a Chat-style stream that ended without a finish reason
from a model whose `compatibility.requireFinishReason` is `false`. Both now report an unknown finish, so the call is
dropped (a call with no argument text in the second kind is a call to a tool without arguments and still runs), and the session handles the response as it handles any unknown finish: as an incomplete stream, which it
retries or continues. The first kind reports an unknown finish even when every call in it is complete, where it used to
report `tool-calls`; those calls still run.

**Affects:** sessions whose model reaches its output limit while writing a tool call, most often a large `write` or
`edit`, and sessions on a Responses-style provider that ends a response as incomplete without saying why, which the
session now retries or continues instead of treating as finished. It also affects code built on `@orbit/ai`: a
`tool-call` event carries `partialInput: true` when its input was rebuilt, `LLMClient.stream` and `generate` hold such a
call back until the response finishes and drop it unless the finish is `tool-calls` or `stop`, and `TestLLM` follows the
same rule for scripted responses.

**What to do:** nothing. If a large write keeps being cut off, ask the model to split it.

### Overloaded providers are classified, and an overload sent as a 429 is no longer a rate limit

A provider failure that says it is overloaded now carries `classification: "overloaded"` on its `ProviderInternal` error
reason, and `isOverloaded(error)` from `@orbit/ai` reads it. The evidence is status 529, the `overloaded_error` and
`server_is_overloaded` codes, or "overloaded" or "at capacity" in the error text of a 5xx or of a failure that carries
no error status. "Unavailable", "busy" and other server failures stay unclassified. An overload code now wins over
status 429, so a gateway that reports an overload as a 429 produces a `ProviderInternal` failure, which is the session
error `provider.internal`, where it used to produce a `RateLimit` one, `provider.rate-limit`. Both are retried, so
retries do not change.

**Affects:** code that matches on provider error reasons or on the session error type, and `orb flow` workflows whose
`retryOn` lists `rate-limit` without `transient`: such a 429 is `transient` to them now, so they no longer retry it.

**What to do:** nothing unless you match on `RateLimit` to detect these failures. Match `isOverloaded(error)` for an
overload, and add `transient` to a `retryOn` that lists `rate-limit` alone.

### A prompt's step, cost and token limits are enforced

A prompt could already carry `turn: { maxSteps, maxCost, maxTokens }`, and the options were recorded but ignored. The
runner now checks them at the start of every model step, before the automatic compaction and the request of that step,
and again before each retry of a step. When the turn has reached a limit, the busy period ends as failed with the
session error type `limit.steps`, `limit.cost` or `limit.tokens`, after the tools of the last response have settled and
with no partial response left behind. A cost limit that cannot be checked is refused with `limit.cost-unknown`
instead, as described below.

Not every request is checked. Title generation, a compaction that recovers from a context overflow, and a manual
compaction start without the check, and their spend counts at the next one. A subagent also checks the cost and
token limits of every turn above it before each of its own steps, counting what that turn has spent so far, siblings
included, so a subagent stops with `limit.cost` or `limit.tokens` instead of overshooting by a whole run; the parent's
step limit counts only the parent's own responses and never stops a subagent. A response counts once the provider
reports its usage, and a subagent that a tool call of the parent's response starts can check before that response has
reported, so the overshoot is bounded by the parent's response in flight plus the last response of each subagent running
beside it (`session-runner.test.ts`, "a child's limit check while the parent streams stays within the documented
bound"). A subagent is limited by the turn that was open when its latest
prompt was admitted, not when it was delivered, even after that turn ends: a continued subagent belongs to the turn that continues it, not the one that
created it, and a background subagent that is still running when the turn ends, whether it succeeded, failed or hit the
limit, stops at the same cost or token limit, counting what the turn had spent. The completion notice of a background
subagent or a background shell job, like any other synthetic message that no prompt of the user began, wakes the Session
into a new turn that continues the limits of the turn before it: its cost and tokens count from the prompt that set
them, and its steps from its own start (see "A wake-up gets a fresh step allowance and keeps the turn's spend" below). A
turn that holds a prompt of the person's is never such a wake-up, whatever synthetic input (a plan reminder, editor
context) was parked in front of it: the prompt's own options, or none, apply. A response is priced after it arrives, so
a turn can also overshoot a cost or token limit by its last response, or, while subagents run, by the bound given above.

The window starts at the prompt that set the options. A queued prompt without options, or a prompt sent after the busy
period ended, runs without limits, and a steered prompt with its own options starts a new window. A prompt sent while a
limited turn is finishing joins that turn, and fails at once if the limit is already spent. Only responses that ended
count as steps: a retry before output, and a response that failed mid-stream, do not. Cost and tokens add the Session's
responses and its compaction and title usage, and the responses and usage of every subagent it started in the window.
These limits, the subagent binding above and the side-query and compaction totals of `orb stats` read two tables that the
session projector always fills (`session_usage`, `session_admission`), not the event log, which a server keeps only when
it is built to persist events. `orb serve`, the background service and `--standalone` do not, so before this change a
title or compaction cost was missing from the limits and from `orb stats` there, and a background subagent was not bound
to its parent's turn. A database that kept its events has them copied into `session_usage` when it migrates.

A cost limit never reads spend of unknown price as free, and a price of zero is not a price. It is refused with
`limit.cost-unknown`, a refusal and not a limit that was reached, when the model has no tier-less price above zero (a
catalog model without a price is listed as zero), and when anything in the window, the Session's own or a subagent's,
carries tokens with a cost of zero, a finished response carries no cost or no tokens, or a response failed mid-stream
with no cost. So a free model cannot run under a cost limit; use a step or token limit for it. This paragraph no longer
applies: see "A model with no price is counted at the default model's rate, and a cost limit no longer refuses it"
below.

**Affects:** SDK and HTTP callers that send `turn` limits and clients that show session errors.

**What to do:** Nothing unless you send limits. Handle the four `limit.*` error types, and give models that you run
with a cost limit a price.

### VS Code asks whether to trust a folder, and starts only the `orb` of your own settings and PATH

The extension could not trust a folder, and it started whatever `orbit.executable` named, a setting that a repository's
`.vscode/settings.json` could set, with the workspace folder as its working folder.

- **The question.** The extension asks the server whether the folder its chat works in is trusted (see "A project's
  config waits for its folder to be trusted" above) when the chat starts, whenever the server reports a grant, a revoke,
  a change of config or a new connection, and before each message. While the folder is untrusted and holds something
  of its own back, a banner above the chat says what Orbit leaves out and lists the files that hold it, an "Orbit ·
  untrusted" item in the status bar says so too, and **Orbit: Trust This Folder…** (offered only then) asks. Each of the three opens a dialog with
  **Trust this folder** and **Not now**, and closing the dialog is "Not now". The first message in such a folder asks
  before a session exists or the model is asked anything, once per folder until the window is reloaded: "Not now" lets the
  message go on without what the folder holds back, and the banner stays. Nothing is asked in a folder that is trusted or
  holds nothing back. A home directory or a filesystem root is offered "Trust until Orbit restarts" instead, as in the
  terminal UI.
- **One folder.** Trust belongs to the project's folder, which is not always the one VS Code opened: a folder inside a
  repository, or a linked worktree, shares its project's decision. The dialog and the banner name the project's folder as
  the server reports it, and say which folder VS Code opened when it is another. The grant is made for the project's
  folder, and counts only when the server's answer names that folder and then reports the folder VS Code opened as
  trusted too. If either does not, or the second read fails or is late, the chat does not treat the folder as trusted,
  goes on as after "Not now", and says so.
  Config in a folder above the project is named, with no command to trust that folder, because a grant always goes to
  the project's folder and that is not always the folder that holds the config.
- **When the server cannot say.** Each read of the answer waits two seconds, and a grant ten. Once the server has
  answered, a read that does not come in time, fails or sends something that is not a trust status leaves the last
  answer in place with a line in the Orbit output channel, and the chat goes on: the server applies the same rules
  whether the extension asked or not. A withheld entry that does not fit is left out alone. A server older than
  workspace trust has no such route and would apply the folder's hooks and servers unasked, and one that has not
  answered at all may be such a server, so nothing that names the folder is sent until some read has been answered.
  A message is not sent and no session is created (the chat says the server's trust could not be reached, or, when the
  server answered that it has no such route, to run `orb service restart`), the model list stays empty, the output
  style is not written, and choosing a model or a mode changes only the extension's own choice. After the service is
  restarted the model list is fetched again without reloading the chat. The Runs view writes out the text of a run
  store that a clone ships, and ignores usage figures that are not numbers.
- **The program.** `orbit.executable` now has machine scope, so only your user settings, or those of the remote machine,
  can set it; a workspace's or a folder's value is ignored. The extension also declares that it does not support
  untrusted workspaces, so it stays off in VS Code's Restricted Mode until you trust the workspace in VS Code, which is a
  decision of its own and does not trust the folder for Orbit. The extension finds `orb` on PATH itself, skipping empty
  and relative entries, and starts it by its full path: on Windows a program started by a bare name is looked for in the
  working folder first, so an `orb.exe` committed to a repository ran when the Runs view listed its runs. A name with a
  directory in it that is not a full path, such as `.\orb.exe`, is refused. On Windows only a `.exe` or `.com` is started,
  as before.
- **Terminals.** **Open orb in Terminal** and the Runs view's terminals start that program, by its full path, as the
  terminal's own process. **Open orb in Terminal** used to type `orb` into your shell, where `cmd.exe` would look in the
  workspace folder first, and it left that shell open after `orb` quit. Now no shell is involved.

**Affects:** VS Code users, and anyone who set `orbit.executable` in a `.vscode/settings.json` or a workspace file, which is
now ignored. Everyone who opens a folder that holds project config sees the banner and the first question.

**What to do:** choose "Trust this folder" for each repository you trust, or run `orb trust` in it. Move `orbit.executable`
into your user settings, and give it the full path of `orb` if `orb` is not on PATH.

### A stalled stream on the default endpoint fails after 90 seconds of silence

A streamed response that sends no bytes for 300 seconds used to be treated as stalled for every provider. For one
provider's first-party default endpoint, whose stream sends periodic keepalive pings, the limit is now 90 seconds. The
run then retries the request, or continues after output, as it does for any dropped stream. A custom `baseURL`, such as
a gateway or proxy that may buffer or drop pings, keeps 300 seconds, and so does every other provider. A plugin that
moves a request to another `baseURL` in `model.request` also gets 300 seconds; one that only rewrites the URL in
`http.request` does not change the limit, which was chosen from the configured `baseURL`. An unset `chunkTimeout` no
longer pins 300 seconds in front of a provider default, so a provider can supply a shorter one.

**Affects:** people whose first-party stream goes silent for more than 90 seconds, including pings, for example behind
a network device that drops keepalives.

**What to do:** nothing in most setups. To allow longer silence, set `chunkTimeout` in the provider settings, or
`false` to turn the limit off.

### Failed model requests retry sooner, more often and for longer

A session step or compaction that fails with a transient error, an overload included, now waits 0.5, 1, 2, 4, 8 and
16 seconds, then 32 seconds for the remaining four of its ten retries, with 20% jitter. It used to wait 2, 4 and 8
seconds, then 10 seconds. A provider that stays down now holds a step for about 160 seconds before it fails, where it
held it for about 84. A provider's `Retry-After` still sets the minimum wait, capped at 15 minutes.

Timeouts still stop after 3 retries, and more of them count: WebSocket idle timeouts, and the response-header and
stream-idle timeouts of providers that use the AI SDK path. Session titles and `generate` calls never retry an overload;
they send one request.

**Affects:** people on an overloaded or unavailable provider, and plugins whose `retry` hook reads the proposed delay.

**What to do:** nothing. A `retry` hook can still shorten or stop the wait.

### `/cost` (alias `/usage`) shows what a session has cost

A new `/cost` command, also reachable as `/usage` and from the command palette as "Cost and usage", opens a dialog with
the session cost, its input, output, reasoning, cache read and cache write tokens, its wall-clock and API time, and a
breakdown by model. The session cost is the figure the prompt footer and sidebar show, including the spend of its
subagents; a Subagents line gives that part, and the tokens, breakdown and times stay this session's own. A cost that
the listed responses do not explain, such as undone responses, shows as Other. A model that has no price entries at all,
such as one you added in config, reads "unknown" rather than `$0.00` (the server records zero for it). A free model,
and a catalog model whose price is listed as zero, read `$0.00`, and the dialog cannot tell those two apart. A response
that failed with no recorded usage counts as unpriced. In a forked session the dialog counts only the forked session's
own responses, not the ones copied from the parent. API time runs to the end of each provider response and leaves out
tool execution and waiting on you. A time that older messages do not carry reads `-`. When older messages are not
loaded, the breakdown and API time say they cover only the loaded responses.

**Affects:** people who type `/cost` or `/usage` into the prompt. A user or project command with either name was
possible before; typing the name and pressing Enter now opens the built-in dialog instead of running that command, and
when the names collide both appear in autocomplete.

**What to do:** rename your own `cost` or `usage` command if you want Enter to run it; otherwise nothing.

### Tool calls in one step run in order, and only safe ones run together

A step used to start every tool call the moment the model finished writing it, all at once. Calls now start in the order
the model wrote them, and each waits for its turn. A call that a tool declares concurrency-safe (reads, searches, fetches)
runs beside other safe calls, up to `tool_execution.max_concurrency` at a time (default 10). A call that is not safe
(an edit, a shell command, a Code Mode `execute` call) runs alone, after the calls before it have finished, and the calls
after it wait for it. Calls start while the model is still writing later ones, and results still reach the model in
the order of the calls. A call that is waiting reports `{ "queued": true }` in its metadata until it starts; the bundled
clients do not show it yet.

A decline stops the queue. When you decline a call, the calls that have not started are not run and finish as
"aborted", as the declined call does. When you reject a call with feedback, the calls that have not started finish as
`tool.cancelled`, and the model sees your feedback and carries on. Calls that are already running are left to finish.
This holds for a call the model makes directly, including a direct MCP tool. It does not yet hold when the rejected call
is inside a Code Mode program: that program receives the feedback as an error result, and the calls queued behind it
still start and can ask. A permission prompt whose call is interrupted now closes in the terminal UI and the other
clients that follow permission events; the ACP client does not close it yet.

Subagents are tool calls too, so one step starts at most `max_concurrency` of them at once.

**Affects:** people whose model writes several edits, shell commands or other calls that change things in one response,
which used to overlap and now take turns; anyone who set no limit and relied on a large number of safe calls running
together; clients that show tool progress, which may now see `{ "queued": true }` on a call that has not started.

**What to do:** nothing in most setups. To change how many safe calls run together, set `tool_execution.max_concurrency`
to a positive whole number in your own config. A project's config cannot raise it above 10 until you trust the folder.

### A failed certificate check is no longer retried

When a connection to a model endpoint failed because its certificate could not be verified (a self-signed or unknown
issuer, an untrusted chain, an expired or not yet valid certificate, or a host name that does not match), Orbit treated
it like any other network failure and retried it for about 160 seconds before showing anything. A failed certificate
check gives the same answer every time, so it is now shown at once, with the verification message. Other network
failures, such as a reset or refused connection, still retry as before. This also covers the token request of a gateway
provider. Under Node, a verification result that Node does not name (a weak signature digest, a name-constraint
violation) is recognized by the generic `UNSPECIFIED` code on the cause of a failed fetch; under Bun every verification
result has a name. Cloudflare workerd reports no code, so a failed check there still retries.

**Affects:** people who reach a model endpoint behind a private certificate authority and have not yet told Orbit to
trust it, and scripts that waited out the retries.

**What to do:** trust the authority with `ORBIT_CA_CERTS` (or `NODE_EXTRA_CA_CERTS`), or fix the endpoint's certificate.

### New `fallback_model` setting

The root `fallback_model` setting names a model, as `provider/model#variant` or as `{ providerID, model, variant }`, to
use for the rest of a turn after the selected model is repeatedly overloaded (see the note on switching below). A
model that is unavailable, or is the session's own model, is ignored.

In a folder that is not trusted yet, `fallback_model` is left out whole, so a repository cannot choose your fallback
model. Orbit uses your own setting until you trust the folder.

**Affects:** people who want a backup model, and anyone reading `config.get`, which now lists the key.

**What to do:** nothing. Set `fallback_model` in your own config to use it.

### A response cut off by the output limit is resumed

When a model response stops because it reached its output limit, Orbit now adds a short hidden note asking the model to
resume where it stopped and sends the request again, up to three times in a row. Before, the turn ended with the cut-off
text. A tool call that was still being written when the limit hit is never run: it is recorded as failed with the error
`tool.input-truncated`, so the model learns it did not run and can issue it again in full. After three resumes in a row,
the next cut-off stays as it is. The count comes from the session's stored messages and starts over after any response
that finishes with `stop` or `tool-calls` and after a new message from you. A compaction does not reset it. The limit holds whether the
cut-off response was text only, ran a tool or ended inside a tool call. If a turn limit (`maxSteps`, `maxCost`,
`maxTokens`) is already spent at a cut-off, including the third resume's, the turn fails with that `limit.*` error and
no note is written. A text-only cut-off is resumed within the same step, so it shares that step's retry allowance, as
an incomplete stream's continuation does; the allowance is bounded. A text-only cut-off is always resumed first, also
when a steered message from you is waiting: the resume request does not carry that message, and the message is
delivered after the resumed reply, at the next step boundary (a change from the build before this one, which delivered
it at once instead of resuming; pinned by `test/session-runner.test.ts`). A steer that arrives during a resume waits for
at most the three resumes, and a steer withdrawn during the cut-off leaves the reply resumed, not left unfinished.

**Affects:** anyone whose model answers or tool calls are long enough to hit the output limit, and clients that list a
session's messages, which now see an extra note with `metadata.notice` set to `output-limit` and no description.

**What to do:** nothing. Raise the model's output limit, and raise or unset `output_token_cap` if you set it, if you
would rather avoid the extra requests.

### New `output_token_cap` setting

The root `output_token_cap` setting is a positive whole number of tokens that caps how much a model may write in one
request. A reply cut off at the cap is resumed like any other cut-off (see the output-limit note above), so the cap
limits each model request, not the whole reply. Compaction summaries and titles keep their own limits. Every agent
request, including a subagent's, asks for the smaller of the cap and the model's own maximum, and the cap is applied
before `session.context` hooks run, so a hook can still change it. It reaches every provider, including one whose
adapter otherwise omits the default limit, and `session.context` hooks see it as `outputTokenCap` when it lowered the
model's limit (except while an escalated retry is in effect, see the retry note below). The one exception is a model
that rejects an output limit at its highest reasoning effort, where Orbit sends none. The cap never raises a limit. Left unset, requests are unchanged. Zero, a negative number or a fraction is
reported and ignored. With a cap of 1,024 or less, every request from a model with a fixed reasoning budget is refused;
below about 2,000, most of the cap goes to reasoning.

In a folder that is not trusted yet, `output_token_cap` is left out whole, like the other settings that choose a model
or a budget. Orbit uses your own setting until you trust the folder.

**Affects:** people who want to bound each model request, and anyone reading `config.get`, which now lists the key.

**What to do:** nothing. Set `output_token_cap` in your own config to use it.

### A run switches to the fallback model after three overloads in a row

When the provider reports that the model is overloaded three times in a row within one step, Orbit now switches to the
fallback model, if one is set (`fallback_model`, or `turn.fallbackModel` on the prompt) and it differs from the
session's own model. The switch is immediate, with no wait, and the retry allowance starts again on the new model. Any
other failure between two overloads, such as a rate limit, restarts the count, and so does a response cut off by the
output limit. If the overloaded response had already produced text, that response stays failed and the step continues
from it on the fallback model. The conversation gets a `synthetic` message with `metadata.notice` of `fallback` and a
one-line `description` naming both models; the message also tells the model that it was switched. The fallback lasts
until the next turn starts (a queued prompt, or the first prompt after the session went idle) or until you switch model
yourself. Orbit reads it from that message, so a restart or a moved location keeps it. The message comes before the
fallback model's answer, never after it. The failed attempt's empty draft stays ahead of the message; it is closed
without a finish, left out of requests and not counted as a step. No new event type is added.

**Affects:** anyone with `fallback_model` or `turn.fallbackModel` set, and clients that print `synthetic` messages.

**What to do:** nothing. Without a fallback model, an overloaded step keeps retrying the selected model as before.

### A failed shell call cancels the calls that ran with it

When a `shell` call times out, is killed by a signal, cannot be started (on Linux and macOS; on Windows a shell that
cannot start looks like exit 1 for now) or is removed by a client while it runs, the other calls of the same model response
that have not finished no longer run on. Calls that have not started never start. A call that is still running is
interrupted. Each of them ends with the error type `tool.cancelled` and a short note that names the tool, and the step
carries on: the model sees those results and answers. A permission denial, a rejection with feedback, a call that
failed validation and a non-zero exit code do not cancel anything. A plugin tool takes part by declaring
`cancelSiblingsOnFailure` and returning `metadata.error: true`, on its result or on its `Tool.Error`. A subagent that
is cancelled this way now also shows its child session ID in the failure message. Today a shell call runs alone, so in
practice the calls cancelled are the ones queued behind it and the ones streamed after it.

**Affects:** people who ask for several tool calls at once, clients that show tool results, and plugin tool authors.

**What to do:** nothing. A client that matches on error types can treat `tool.cancelled` as "did not run to the end".

### A new message from you cancels tools that can be cancelled

Sending a message while a step is still running (the default delivery, "steer") now cancels the tool calls that are
safe to drop, such as reads, searches and web lookups, including ones still waiting to start. The model sees them as
cancelled and your message is delivered at the next step boundary. An open question from the agent is closed too.
Tools that must finish, such as shell commands, subagents and tools from MCP servers, keep running, and calls queued
behind them still run in order. If you cancel the steered message or move it back to the queue before it is delivered,
calls already cancelled stay cancelled, and cancelable calls that stream in later in the same attempt are cancelled too. Queued messages and background
completion notices never cancel anything. Before, every call ran to the end before your message was delivered.

**Affects:** anyone who types or sends a prompt while Orbit is running tools, including SDK and API callers.

**What to do:** Nothing. Send the message with delivery "queue" to let running calls finish first.

### A reply cut off at `output_token_cap` is retried once at the model's maximum

When a reply that ran no tool stops at the output cap that `output_token_cap` set, Orbit now repeats the same request
once with the model's own maximum before it resumes the reply (the resume works as described in the output-limit note
above). A reply that made any tool call before the cut-off, a provider-hosted one included, is resumed as before and is
never repeated, since a repeat would run and bill the call again. The cut-off attempt and a hidden
note with `metadata.notice` set to `output-escalation` (and `metadata.replaces` naming that attempt) stay in the
session's messages but are left out of every later request, token estimate, compaction summary and regenerated title, including in a fork,
whose copy of the note names the copied attempt. The larger limit lasts until a response ends normally. While it lasts,
`session.context` hooks see the model's maximum as `maxTokens` and no `outputTokenCap`. A compaction does not end it, and
a stretch escalates at most once however often it compacts. A `session.context` hook that changes or removes the
output limit keeps the limit it chose, and a request already at the model's maximum is not repeated. A steered message
that is waiting does not skip the repeat: the repeated request does not carry it, and it is delivered after the reply
(pinned by `delivers a waiting steer after the escalated retry` in `test/session-runner.test.ts`).

**Affects:** people who set `output_token_cap`, and clients reading session messages, which now see the hidden notice.

**What to do:** nothing. Unset `output_token_cap` to avoid the extra request.

### `orb run` takes limits and a fallback model, and its result says why it stopped

`orb run` and `orb -p` take `--max-steps` (alias `--max-turns`), `--max-cost` (US dollars), `--max-tokens` and
`--fallback-model` (`provider/model#variant`). They are sent with the prompt as its turn options, so the server enforces
them. A run that reaches a limit exits 1 and says which: the result object of `orb run --format result` and `orb run --json-schema`
gains `subtype` (`success`, `error_max_steps`, `error_max_cost`, `error_max_tokens`, `error` or `interrupted`), `usage`
(the steps, cost and tokens of this session's own responses to the prompt, read from the stored messages when the run
ends, so a subagent's spend is not in it; a response that failed part way adds its spend but is not a step) and
`truncated` (the last step stopped at the output limit, even when a limit then ended the run, which also prints a
warning). `orb -p` has no `usage`: its result carries the flat `steps`, `cost` and `tokens` described in the note on its
output envelope, which count failed steps and subagents' steps, so `steps` can exceed what `--max-steps` counted (no
longer: see "Run results report what the turn's limits counted"). With `--format json` and `stream-json` every `error` line of a printed run carries the same
`subtype`. A `--max-cost` that the model's missing price cannot check fails the run with the session error type
`limit.cost-unknown`, subtype `error`, instead of running without a bound; it is a refusal, so over ACP it fails the
turn rather than stopping with `max_turn_requests` (no longer: a model with no price is now priced, see "A model with no
price is counted at the default model's rate, and a cost limit no longer refuses it"). Without `-p`, the interface refuses these flags like the other flags
of a printed run. If the server does not echo the limits back, because it is an older version that drops fields it does
not know, the run first withdraws the prompt it sent from the server's inbox, then asks the server to interrupt the
session, and fails with a version error. Withdrawing the prompt is what stops it on a session whose run has not
started, where an interruption alone does nothing. A prompt that the server already delivered is not withdrawn, and
only the interruption stops it (pinned by `test/run/noninteractive.test.ts` and `test/run/stream-limits.test.ts`).

Any message that the runner marks with `metadata.notice` and a description, such as the switch to the fallback model,
now prints a warning line, or a `{"type":"notice","notice":...,"message":...}` line with `--format json` and
`stream-json`. Over ACP, a turn that reached a limit stops with `max_turn_requests` instead of failing, and every
notice is sent as a `session_info_update` with `orbit/notice` in `_meta`.

**Affects:** scripts that call `orb run` and read its result object or exit code, and ACP clients.

**What to do:** nothing; the new fields are additive. A script that passes a limit should check `subtype`.

### Over ACP, an approval describes what is asked, and a Code Mode write says its method

`orb acp` used to build an approval from the call that raised it, so a Read that followed a link out of the project was
shown as a read of the project file, and a Code Mode fetch, an MCP call and a Workflow agent were all shown as
`Execute` or `Workflow`. It now shows the caller's name and input only when the caller owns the request (the same table
the terminal interface uses, `ToolNames.owns`) and builds the prompt from the request otherwise: the folder outside the
project for `external_directory`, the method and URL for a fetch (`POST https://...`), the action and resources for an
MCP tool or an agent. A file edit shows the diff the server will write, taken from the request's `metadata.files`, so an
edit of a file with CRLF line endings is no longer shown as no change. The approval prompts of the terminal interface
and of Mini (`orb mini`) also name the method of a Code Mode fetch other than GET and HEAD, as `WebFetch POST <url>` with
a `Method:` line. A built-in tool's own input contributes only the fields that tool declares, never extra keys the model
added to it: a `cwd` on a shell call does not change the folder shown, and a `method` on a fetch does not change its
title. An MCP tool or a skill shows the arguments it sends in `rawInput`. A diff or a `<n> files` title appears only for
an edit, write, notebook edit or patch.

**Affects:** ACP clients that read the title, locations or `rawInput` of a permission request, and anyone who approves
Code Mode fetches.

**What to do:** nothing. `rawInput` of a request the caller does not own carries the request's metadata and `resources`.

### Approvals show a path where the tool acts, `~` included

The tools read a leading `~`, `~/` or (on Windows) `~\` in a path as your home folder, and a Git Bash, Cygwin or WSL
drive spelling such as `/c/Users/...` as that Windows drive. `orb acp` resolved the same path against the session's
folder instead, so a shell `workdir`, a Grep or Glob `path` or a Read, Edit, Write or Patch file of `~/config` was shown
in the approval and in the tool updates as `<project>/~/config` while the tool acted in your home folder. `orb acp` now
resolves a path from a tool's input as the tools do, `..` included, and shows an absolute path normalized, so on Windows
a path that starts with `/` is shown with a drive letter.

The server also names the place on the request. A shell approval carries `metadata.workdir`, the absolute folder the
command runs in, and the `metadata.path` of a Grep or Glob approval is now the absolute place searched rather than the
path as the model wrote it. An ACP approval for a Read, Edit, Write or Patch takes its locations from the request's
resources, which are the files the server resolved and checked your rules against, rather than from the calling tool's
input, and a Read, Edit or Write approval takes its title from them too. The approval prompts of the terminal interface
and of Mini (`orb mini`) name that file for a Read or an Edit as well: Mini showed
`~/../<you>/.config/orbit/orbit.json` as a file of the project. Their tool rows, such as a shell row's `cd <folder>`,
now draw a path from a tool's input the way the tools read it too, where they used to show `~/../<you>/.config/orbit` as
`<you>/.config/orbit` in the project. A path from a server on another kind of system is drawn as before.

**Affects:** ACP clients that read the locations or title of a tool call or an approval, people who approve reads and
edits in the terminal interface or Mini, and plugins or SDK callers that read `metadata.path` of a Grep or Glob
permission request.

**What to do:** nothing. A plugin that wanted the path as the model wrote it reads it from the tool call's input.

### Structured output is a validated tool hand-in

A prompt can ask that the turn end with an answer that follows a JSON Schema: `turn.output` on the prompt request holds
the `schema` and, optionally, `attempts` (1 to 20, default 5), and `orb run`, `orb -p` and the SDK send it from
`--json-schema`. The schema is checked and compiled when the prompt is admitted. The runner then offers the model one
extra tool, `StructuredOutput`, whose parameters are the schema as you wrote it, always as a direct tool: no permission
rule, agent tool list or context hook removes it, and it never asks. Each hand-in is validated; a bad one is
sent back to the model with every failure (a JSON Pointer and a reason), and a turn that stops without an accepted
hand-in is asked to hand one in. The turn ends with the latest accepted value, or fails: `limit.structured-output` after
`attempts` responses that handed in a wrong answer (a valid last attempt still succeeds), or `output.missing` when the model
never hands one in (after the eight turn-end continuations, or when the agent's step allowance ends first). A model that cannot call
tools fails with `output.unsupported-model`, and a stored schema that no longer compiles with `output.schema-invalid`. `structured_output` on the result comes from the accepted
hand-in in the history, and is present only on success.

This replaces the earlier text path: the schema is no longer appended to the prompt, and the answer is no longer parsed
from the reply (a fenced or bare JSON answer in prose is not an answer). Other changes:

- A schema is refused at admission (HTTP 400, field `turn.output.schema`) unless it is an object whose root declares
  `"type": "object"`, passes the meta-schema (draft-07, 2019-09 or 2020-12; no `$schema` means draft-07), uses only
  keywords the validator enforces (a `$id` is allowed only at the root), has only local `$ref`s that resolve (nothing is fetched), and stays under 256 KiB and 64
  levels of nesting. Unknown keywords, such as a misspelt `requred`, are refused instead of ignored. `format` and the
  other annotations (`title`, `description`, `default`, `examples`, `$comment`, `deprecated`, `readOnly`, `writeOnly`,
  `contentMediaType`, `contentEncoding`) are accepted and not enforced. The validator interprets the schema and never
  builds code from it.
- `--json-schema` takes inline JSON when its value starts with `{`, and otherwise the path of a file (a UTF-8 byte order
  mark is dropped and UTF-16 files are decoded). A missing file, invalid JSON or a root that is not an object schema is a
  usage error in the requested format, before any session exists. Windows PowerShell 5.1 strips the quotes from inline
  JSON, so pass a file there.
- `ORBIT_MAX_STRUCTURED_OUTPUT_RETRIES` (1 to 20) sets `attempts` for the prompts of a run; any other value is a usage error.
- A failed run reports the new subtype `error_max_structured_output_retries` for the attempt limit, and `reason:
"invalid_output"` when the turn ended without an answer. In stream input mode every user line carries `output`, so each has its own
  attempts and its own result line.
- An older server refuses a request that carries `turn.output`, and a server that drops it fails the run; neither falls
  back to parsing text.
- On an agent's last allowed step the hand-in tool is offered alone (and asked for by name) until an answer is accepted.

**Affects:** scripts and SDK callers that use `--json-schema` or build prompts with a schema in the text, anything that
matched the old `The answer was not valid JSON.` error, and schemas that were not object roots or used unknown keywords.

**What to do:** Pass the schema as `--json-schema` (or `turn.output`) and read `structured_output` from the result or
from the accepted `StructuredOutput` call; make the schema an object schema; update an older server.

### A turn with step, cost or token limits tells the model what is left

A turn that sets `maxSteps`, `maxCost` or `maxTokens` now carries a hidden budget reminder on every step. It lists,
for each limit the turn set, what is used and what is left, and says that the turn stops without a reply when a limit
is reached. From 90 % of a limit, or on the last step, it asks for the final answer instead of new work. A turn that
asked for a structured answer is told to hand it in through `StructuredOutput`, and with a step limit it is asked to
do so with two steps left, because an accepted hand-in needs one more request to close the turn. The figures are the
ones the limit check reads, so they include subagent and background spend. Nothing in the text comes from a file.
Subagents, turns without limits and `orb run --bare` get none. Before this, the model was not told about a limit and
the turn ended without an answer.

**Affects:** anyone who sets turn limits. Each step sends a few more input tokens, and the stored history holds one more
hidden row per step. Clients do not show it.

**What to do:** Nothing.

### Undo takes a file named like a pattern as that one file

Session snapshots, and the undo that restores from them, now hand every path to git as a name. Git used to read a file
name such as `[s]ub` (or `*` and `s*`, which Windows does not allow) as a pattern, so undoing a change to that file also
put back every file the pattern matched, such as `sub`, and the diff of that file listed them too. A capture that left
such a file out because it was too large dropped the files it matched from the snapshot, and one that recorded it also
recorded a large file it matched. A session started in a folder with such a name now records only that folder: outside
Windows a folder named `s*` also took in the files of a folder `sub` beside it, and on Windows git looked inside `sub`
for a repository of its own (`snapshot-untrusted-git.test.ts`, "Snapshot reads a file name that git would take for a
pattern as a name").

A name that starts with `:`, which only systems other than Windows allow, is a name too. Git read `:memo` and
`:(top)memo` as `memo`, so undoing a change to such a file deleted it when there was no `memo`, and a folder that
ignored `memo` left the file out of its snapshots. A capture or comparison that met a file named `:(icase)memo` or
`:!memo` failed.

**Affects:** folders that hold files or folders whose names git would read as a pattern.

**What to do:** Nothing.

### Undo keeps an edit made in the second git last wrote the folder's index

Orbit's first snapshot of a folder starts from a copy of the folder's own git index. On Linux the copy used to be newer
than every entry in it, so git took a tracked file that was rewritten to the same size within the second its index was
last written as unchanged: the snapshot held the committed text, and undoing the next step put that text back instead
of the edit. The copy now has the time of the index it came from, and git reads such a file again
(`snapshot-untrusted-git.test.ts`, "Snapshot captures a tracked file rewritten in the second its folder's index was
written").

**Affects:** people on Linux who edit a tracked file within a second of a git command in a folder that Orbit has not
taken a snapshot of before.

**What to do:** Nothing.

### Undo puts back only what Orbit's file tools changed

Undoing to a prompt (`/undo`, a revert with its files) used to put back every file that changed during the steps after
it, including what a shell command, a subagent or you changed by hand. It now puts back only the files that the
session's own Edit, Write, Patch and NotebookEdit calls changed, and only where git sees a difference; a shell
command's edits stay as they are (`session-revert-files.test.ts`, "undoes only the file-tool edits when /undo stages a
conversation revert with its files"). To record what it changed, Write now names its file in the completed call, as
Edit already did, and a Patch move names its source beside its destination.

Undo and the code-only rewind count only the file-tool calls made in the folder the session is in now. After the
session has moved (EnterWorktree, ExitWorktree or a session move), a file that a file tool changed in the other folder
is a different file from the one with the same name here, so a shell edit to the one here stays; calls made here
before the session left and came back still count (`session-revert.test.ts`, "Session.revert names from another
folder"). A Write recorded before this upgrade did not name its file in its result, so it counts by the path it was
given; a Patch move recorded before the upgrade names only its destination, so undoing it does not bring the source
back.

An undo to a prompt from before such a move used to fail (the server answered 500) whenever a step in another folder had
changed a file, because it asked this folder's git for a snapshot that only the other folder's snapshot repository
holds. It now puts back what the file tools changed here, from this folder's own snapshots, and leaves the other folder
as it is; the code-only rewind and its dry run answer that such a prompt has no checkpoint, as before
(`session-revert.test.ts`, "Session.revert across a folder switch"). Two related changes keep this true later on:
committing an undo (by sending the next prompt) now keeps the record of each move among the messages it removes, so
the transcript still shows that the session moved, and moving a session that has an undo staged commits that undo
first, as a prompt does, so a redo is no longer offered in the new folder ("commits a staged undo when the session
moves, so a redo there touches nothing").

A restore now skips, with a log line, a file whose folder became a link after the snapshot (a junction, a dangling link
or a link to a share), a file whose own name is now a link or a folder, and a file one of whose folders is now a file
of yours; the other files still go back. Before, git wrote through the link, removed a junction's target files on
Windows, removed a folder with what it held, removed your file to make the folder again, or the whole restore failed.
No folder is removed with what it holds. A file that git fails to put back no longer stops the rest:
the others go back and the restore then reports that it failed (`snapshot-restore-links.test.ts`). A tracked folder
that became a link no longer stops snapshots: git refuses a path beyond a link, which made every later snapshot fail on
Linux, so a rewind answered that snapshots were unavailable. The files behind the link now leave the snapshot and the
rest is recorded (`snapshot-restore-links.test.ts`, "takes the capture without the files behind the link, and records
the control"). On Windows a snapshot no longer stores the files that a junction in the project leads to ("does not
capture the files a link leads to").

An Edit, Write, Patch or NotebookEdit call that fails after it changed a file now names that file in the failed call
too, so an undo or a rewind puts it back.

An undo with its files now fails, and stages nothing, when Orbit cannot take the snapshot of the files it compares the
edits with (git fails on the snapshot repository, say). Before, it staged the conversation alone and reported success
without putting any file back (`session-revert.test.ts`, "fails a revert with its files when the capture before it
fails, and stages one without its files"). Undoing the conversation alone still works.

**Affects:** people who undo after letting the agent run shell commands that change files, and folders whose layout
changed to links after a step.

**What to do:** Undo shell edits yourself, for example with git.

### Rewind a prompt's files without touching the conversation

`POST /api/session/:sessionID/revert/files` with `{ messageID, dryRun? }` puts back, as they were when that prompt's
work began, the files that the session's own file tools changed, and leaves the conversation as it is. It takes effect
at once and has no redo. A dry run answers `canRewind` with the files that would change (absolute paths) and the lines
the rewind would add (`insertions`) and remove (`deletions`). It refuses a busy session (409 `SessionBusyError`), a
folder that is no longer trusted (403 `UntrustedFolderError`), an unknown message (404), and a message with no checkpoint,
a folder without snapshots or a restore that failed (409 `RewindFilesError` with `reason`; a dry run answers
`canRewind: false` instead). `orb run --rewind-files <message id>` and `orb -p --rewind-files <message id>` call it
once; they need `--session`, `--continue` or `--resume`, take no prompt, print one line and exit. A file that git leaves
out of snapshots (one the repository ignores, or an untracked file over 2 MB) is not rewound, and neither is a file
whose name or folder is now a link, nor one where a folder now stands, nor one whose folder is now a file; the dry run
leaves those out too. Prompts delivered together (sent while a step ran) share the checkpoint of the step after them.

`GET /api/session/:sessionID/diff` takes `scope=prompt`, which diffs from `from` to the next prompt and counts only the
file tools' edits, so a prompt steered in while the session was busy gets its own diff; `scope=turn`, the default, is
unchanged.

**Affects:** SDK callers and scripts that call `orb run` or `orb -p`.

**What to do:** Nothing.

### An imported session keeps no checkpoint ID that is not a snapshot tree

Importing a session (`orb session import` or `POST /api/experimental/session/import`) now drops, with a log line, a
step's start or end checkpoint that is not a git tree ID and a changed path that is not a plain name inside the
project, and keeps the rest of the step. Such a value used to reach git: `--output=<file>` made viewing the session's
diff write that file. Comparing, restoring and rewinding refuse such an ID before git starts.

**Affects:** imported sessions whose files were edited by hand.

**What to do:** Nothing.

### A conversation-only revert leaves the files an earlier staged revert put back

Staging a revert without its files (`files: false`) while a revert with its files was already staged first put those
files back to their latest content, and then moved the boundary. It now leaves every file as it is and keeps the staged
revert's list of files, so `/redo` still puts back everything the staged reverts changed (`session-revert.test.ts`,
"Session.revert conversation only over a staged revert").

**Affects:** SDK callers that stage a revert with `files: false`, and the terminal UI's `Conversation only`.

**What to do:** Nothing.

### A shell command or a skill commits a staged revert, as a prompt does

A command a person runs with `!` (`POST /api/session/:id/shell`) and a skill activated through
`POST /api/session/:id/skill` while a revert is staged now commit that revert first, as a prompt (and so a slash
command) and a compaction already did. Before, the command and its output, or the skill's message, landed after the
staged boundary, so the terminal UI drew them nowhere and the next prompt's commit deleted them
(`session-owned.test.ts`, "commits a staged revert before a person's shell command, and keeps the work" and "... skill,
and keeps the work", rows of one table with the prompt, the queued prompt and the compaction). After a `!` command or a
skill, `/redo` no longer brings the reverted messages back.

**Affects:** SDK callers, plugins that activate a skill, and terminal UI users who run a `!` command after `/undo` or a
rewind. The terminal UI sends a skill as a prompt, so it already committed.

**What to do:** Run `/redo` before the command or the skill if you want the reverted messages back.

### A prompt waiting in the inbox outlives a staged revert, and commits it when delivered

A prompt that waits in the inbox (queued, or steering into a session that was interrupted) when a revert is staged now
stays there when the revert is committed, as a queue outlives a rewind; before, the commit deleted every pending item
enqueued after the boundary. Only the notices that the rewound work left waiting are still dropped. When such a prompt
is delivered (you steer it, a wake reaches an idle boundary, or a step boundary takes it), the server commits the staged
revert first, as it does for a new prompt. Before, it was delivered behind the boundary: the terminal UI drew it
nowhere, the model still saw the rewound steps, and the next commit deleted it. A waiting compaction or move commits
the revert the same way when the session takes it up (`session-owned.test.ts`, "commits a staged revert before a
person's queued prompt from before the revert, steered", "... delivered at the idle boundary", "... steering prompt from
before the revert, delivered with a notice of the rewound work" and "... prompt, keeping one queued before the revert";
`session-runner.test.ts`, "a drain delivering a queued prompt / a steering prompt / a queued compaction / a queued move
over a staged revert commits the revert first"; `data.test.tsx`, "removes committed revert messages from local state";
`rewind-picker.test.tsx`, "a prompt queued before a conversation rewind is drawn in the rewound conversation once it is
steered").

**Affects:** people who queue a prompt while a session runs and then use `/undo` with `/redo`, the rewind picker or an
SDK revert; SDK callers that read the inbox after a commit. As before, the terminal UI's `/undo` takes a newest prompt
that is still waiting out of the inbox instead of staging a revert.

**What to do:** Delete a queued prompt from the queued prompts list if you do not want it after the rewind.

### A notice steered into a running turn no longer refills the agent's steps

An agent's `steps` allowance used to start again from one whenever anything was steered into its running turn. A
finished subagent, a background shell job that ended, a job reported after a restart or a synthetic message from a
plugin or client could each land mid-turn and give the agent its full allowance back, so background work could keep
an agent going past its limit. Now only the person's own steered input starts the count again; a notice delivered
into a running turn keeps the count. A notice that starts the next turn begins at step one, as a queued item at an idle
boundary does: one that waited while the turn's last step streamed, or while a turn out of steps gave its last answer,
gets the same allowance as one admitted after the session went idle (`session-runner.test.ts`, "keeps the step
allowance when a synthetic notice is steered into the turn (subagent completion)", "... (shell background job)", "...
(plugin host)" and "... (restart recovery)", "resets the allowance once for a steer batch that holds a user prompt and
a notice (prompt first)" and "... (notice first)", and "starts a fresh allowance for a notice steered in as the turn
ends (during the last step)", "... (after the drain)" and "... (after the step limit)").

`Tool.ErrorCode`, which the SDK re-exports, now also names the codes the runner gives its own tool failures:
`Execution` (`tool.execution`), `InputTruncated` (`tool.input-truncated`), `InputJson` (`tool.input-json`) and
`ResultMissing` (`tool.result-missing`). The values are the ones already stored and sent, so nothing that matches the
strings changes (`session-step.test.ts`, "gives every runner-made tool failure a code listed in Tool.ErrorCode").

**Affects:** agents with a `steps` limit that start subagents or background shell jobs, or that a plugin or client
sends synthetic messages to while they run: such a turn now ends at the limit. SDK callers can match the new
`Tool.ErrorCode` names instead of the strings.

**What to do:** Nothing for most setups. If an agent now stops at its limit while it waits on background work, raise
its `steps`, or send a prompt of your own to give it a fresh allowance.

### A structured-output schema with a long chain of references accepts answers

A `turn.output` schema (from `--json-schema`, the HTTP prompt or a workflow) whose `$ref`s lead through hundreds of
definitions before they reach the schema that checks the answer used to be admitted and then reject every hand-in with
"is nested too deeply to check", because each reference it followed counted as a level of the answer's nesting. A
reference now costs none of that depth. Definitions that hold only a `$ref` and annotations are followed however many
there are, and a definition that also checks something adds to a separate count of at most 2,048 references on one path;
past that, the hand-in is rejected with "is checked through too many references". A chain of such definitions that comes
back to itself is rejected as a schema that refers to itself, as a single self-reference already was. An answer nested
too deeply now gets that failure once, instead of once for each branch that reached the limit (`session-output.test.ts`,
"validates through long reference chains without spending depth", "follows any number of plain references, and names a
long cycle of them as one that refers to itself" and "counts only the references on the path being checked against the
reference cap").

**Affects:** callers whose schemas chain many `$defs` through `$ref`, which now get accepted answers, and anything that
counted the "nested too deeply" failures of a rejected hand-in.

**What to do:** Nothing.

### A model with no price is counted at the default model's rate, and a cost limit no longer refuses it

A cost limit (`--max-cost`, `turn.maxCost`) used to refuse a turn with `limit.cost-unknown` when the model had no price,
and when anything in the turn carried tokens with a cost of zero or no tokens at all; a token limit refused with
`limit.tokens-unknown` when a response or record reported no tokens. Both refusals are gone, so the earlier notes that
describe them no longer apply. A model with no price is now priced at the rate of the default model (the configured
`model`, or the first available one), or, when that has no price either or charges nothing for input and output (a free
default model), at $5 input, $25 output, $0.50 cache read and $6.25 cache write per million tokens, so a model whose
price is unknown never counts as free (`session-turn.test.ts`, "falls back to the fixed tier when the default model is
free" and "a default model with an input rate alone prices a model with no price"). The price applies wherever the model is used: the turn's responses, the fallback
model, subagents, titles, compaction, side queries and generations. A model has a price when its catalog entry gives
one, a price of zero included: a free model counts zero. models.dev and the two live provider catalogs (Modal, and the
one that prices by billing batch) used to list a model they give no price as free, with every rate at zero; they now
list no price for it (`session-turn.test.ts`, "a model with zero rates (a free model) keeps its own rate" and "an open
step with tokens from an unpriced model is counted"; `models-dev.test.ts`, "lists the catalog's price of acme-unpriced"
and "... of acme-free"; `modal/models.test.ts`, "maps live Modal models onto catalog templates"; the billing-batch
catalog's `models.test.ts`, "defensively syncs advertised ... models"; `session-runner.test.ts`, "runs a model with a
catalog price of zero under a cost limit at zero"). So the model picker no longer marks a catalog model with no price
as "Free" or sorts it first among its provider's models; a free model keeps both. A response or usage record that reported no tokens records an
estimate of its request and of what it returned instead of zeros. Rows stored before this change count as
what they recorded. So a run with a cost limit goes on, through a fallback switch to an unpriced model too, and stops
with `limit.cost` when the counted spend reaches the limit; the fallback notice is published only once the limit check
before it has passed (`session-turn.test.ts`, "an unpriced model is priced at the default model's rate" and "falls
back to the fixed tier when ..."; `session-runner.test.ts`, "continues on an unpriced fallback under a cost limit" and
"no fallback notice when the fallback is over the limit"; `side-query.test.ts`, "an unpriced side model records the
default rate"; and the "... reported no usage records its estimate" rows of the side query, title, generation and
compaction tests). The session's shown cost includes these prices (the server's `session-cost.test.ts`, "the cost route
answers the summary and refuses an unknown session with SessionNotFoundError"). Side queries run whatever
the turn has spent, as before, and the next check of the turn counts what they spent (`side-query.test.ts`, "a side
query runs on a spent turn"). The two error types stay readable, for refusals stored by older versions.

**Affects:** people who run with `--max-cost` or `--max-tokens`, and SDK and HTTP callers that send `turn` limits or
handle the `limit.*` error types.

**What to do:** Nothing. Give a model a price in its provider config if the default rate is far from what it costs, so
that a cost limit stops where you expect.

### A response cut off when the process stopped counts toward the turn's limits

When the process stopped while a response streamed (a crash, or a service stop that kills it), the response stayed in
the history with no end and counted as free, so the recovered turn could send one more step than its limit allowed.
The next run of that session now ends the response before its first step and records an estimate of its request,
priced at the model the response ran on (the turn's fallback after a switch), which the turn's cost and token limits
count. A response whose stream had ended cleanly, when the process stopped while its tools ran, ends with no error and
with the finish its stream ended with (`tool-calls`, `stop` or `length`), so the next request still sends its
reasoning as it came, and it counts as a step under `--max-steps`. A response cut off at the output limit then goes on
as its run goes on: one with no tool call is resumed, so the next request carries the note to resume it, and it counts
as one step with its resume, unless three resumes came before it, which makes it a step and adds no note. The run
decides this only once it has ended every response and compaction the stop cut off, its subagents' at any depth
included, as its run counts what its subagents spent before its step ended. When the turn's spend then reaches one of
its limits (its own spend, its subagents', or both), the turn fails with that limit and no note, so no note reaches
the next prompt's request, as its run fails it; a subagent's cut-off gets no note either once the turn it works for is
spent. A response
that the provider blocked ends as its run ends it, failed with "Provider blocked the response" and the
`content-filter` finish, and counts as a step too, whatever followed the block. Every other response ends with an error and is not a step: one cut off mid-stream, and
one whose stream had ended but failed, reported a provider error or gave no finish that the run goes on from, which
its run would have failed or continued. A response stored by an earlier version
while its tools ran ends with an error too, since it never recorded how its stream ended. A compaction that the
process stopped in fails, and records an estimate of its request, the stored history it covered, which the turn's cost
and token limits count. The session records the model a compaction runs on when it starts, and the estimate is priced
at that model (at the fixed tier when that no longer resolves), so a model you switch to after it started does not
price it. A foreground subagent that was running when the process stopped is ended the same way by its parent's next run,
its responses and its compaction, and so is every subagent below it, so the parent's turn counts what they sent; a
background subagent that restart recovery resumes ends its own. A subagent is ended from its stored history, without
loading its folder, so one that moved to another folder does not stop its parent's run. A response or compaction that
nothing was waiting on keeps its state, or for a compaction fails with no estimate: one before an interruption, the
draft that a fallback switch closed, and one waiting for a retry (`session-runner.test.ts`, "a step cut off by a
restart counts its estimate", "a compaction cut off by a restart counts its estimate" with its own and subagent rows,
"a compaction cut off by a restart when ...", "the next drain settles an unfinished row only when it was ...", "a
subagent cut off by a restart counts toward its parent's cost limit (cut off)" and its controls, "a subagent in another
folder cut off by a restart does not interrupt its parent's drains", "a subagent's subagent counts toward the top
turn's limit after a restart", "a response cut off by a restart is priced at its own model", "a response that
streamed to its end before a restart keeps its provider state", "a response that streamed to its end with a tool
call before a restart counts toward the step limit" with its other rows, "a stream that ... before a restart is
settled from its record", which runs the real step to a process death while its tool runs, and "a text-only response
cut off at the output limit ... before a restart counts as its drain counts it", which runs it to a process death while
it records its end, and "an output-limit cut-off before a restart is decided once every row is settled", with its
subagent, subagent compaction and subagent's subagent rows and its control).

A title, a side query (a web page summary, a permission check, a recap and the others) or a session generation that
the process stopped in counted as free too, since what it spent is recorded only when it ends. Each now leaves a
record of the call while it is in flight, with the estimate an interrupted call records: the whole prompt and the
largest reply the request allows. The next run of the session, or of a session above it, records that estimate before
it checks a limit, so the turn counts the call as it counts one that was interrupted. A title that is interrupted now
records the same estimate, where it recorded only what it had streamed, or nothing before its first token; one whose
stream failed after it began still records what it streamed (`session-runner.test.ts`, "a side query cut off by a
restart counts as its interruption counts", with title and generation rows at each depth and limit, "a drain leaves
the mark of a call still in flight" and "... of a subagent that holds a claim"; `side-query.test.ts`, "a drain's settle
leaves the mark of a side query in flight ..." and "a side query whose request left records ..."; "a title cut off
records the estimate its mark carries ..." and "a generation cut off records the estimate its mark carries ...").

After a restart, the recovered run now goes on from where the stopped run stood. It used to send a new request for
whatever the session held: a turn that had already finished got one more response, a queued prompt went ahead of the
interrupted turn and took its place, and a steered compaction or move that the run delivered ended the interrupted
turn. Once the run has ended what the stop cut off, it reads the turn as it stood when the start counted the resume,
from its newest response or input (the runner's own notes and context, and a compaction or a move, decide nothing):

- A turn the stop left mid-work goes on as its run would have. That is a turn whose newest response was cut off, waits
  for a retry, failed, ended with an `unknown` finish, called a tool of Orbit's, or was cut off at the output limit
  before three resumes, whether or not it called a tool. Its first step delivers the steered prompts, compactions and
  moves that were waiting, in the order they came, and the turn goes on after a compaction or a move. A queued prompt,
  queued synthetic message or queued compaction waits until the turn ends. A reply cut off at the output limit whose
  note to resume it was never written gets that note now, also when it called a tool, unless the turn's limit is
  reached.
- A prompt or a client's synthetic message not yet answered is answered, with the steered prompts that were waiting
  delivered before that request.
- A turn whose newest response finished it gets no request for it. That is a response that ended with `stop` or an
  `error` finish and called no tool of Orbit's (a tool the provider runs does not count, also with a `tool-calls`
  finish), one cut off at the output limit after three resumes (whatever tools it called), and one the provider blocked.
  The run ends the turn as
  its run would have: it runs the checks at the end of a turn, so a turn that owes a structured answer is asked for it,
  or fails with its limit when that is spent; a turn cut off at the cap fails with its spent limit, or with
  `output.missing` when it owes an answer; and a blocked turn fails with "Provider blocked the response". A turn-end
  note already after the response means the stopped run had decided to go on, so the step that note asks for runs.
  Then what was waiting is delivered, or the run ends with no request.
- A session with no messages, or one whose turn ended before the stop, runs only what was waiting.

The agent's own step allowance starts again at the recovered run, as a new prompt's would; the turn's limits keep
counting from its prompt. When the recovered run fails (at a limit, or as blocked) with input still waiting, the start
wakes the session once after it, so that input is answered by the next run instead of waiting for something else to
wake the session; a run that a person interrupts leaves its input waiting, as any interruption does. A background
subagent that restart recovery resumes goes on from where its own run stood, so one whose turn had finished sends
nothing more. A session in a folder that is no longer trusted is still not resumed, and its claim and its count of
resumes stay until the folder is trusted.

The server starts serving before recovery has reached every session. A prompt sent to a session the stopped server
left running, in that window, used to start a run of its own at once: the interrupted turn was never continued or told,
and a queued prompt went ahead of it. Before it serves, the server now holds every such session, so the prompt waits
for the recovered run, which continues the interrupted turn first and answers the prompt after it. A session that
recovery does not resume, such as one resumed too many times, is let go once recovery has looked at every session,
and the prompt then starts its run as before (`session-runner.test.ts`, "a prompt admitted
before startup recovery reaches its Session waits for it", resumed and with its resume budget spent;
`session-run-coordinator.test.ts`, "a held key starts nothing until recovery takes it, and recovery runs the wake it
kept", "a released key rings the wake it kept" and "an active key is not held"; the server's
`session-restart-limits.test.ts`, whose queued prompt is sent over HTTP once the boot has awaited `revertRuns`). An
embedder that calls `SessionRestart.revertRuns` must also run `resumeSuspendedSessions`, which takes or lets go of each
held session; `SessionExecution` has two new members, `hold` and `release`, that a custom implementation provides.

The note that tells a turn that the server restarted is added by the recovered run at the turn's first step that its
limits let go on, after that step has delivered what was waiting, and only to a turn the stop left mid-work. A prompt
not yet answered, a finished turn (also when a turn-end check continues it), a turn not started, a new turn that a
queued prompt or synthetic message begins, and a compaction's summary request get no note of their own; a request of a
later turn carries it only as part of the interrupted turn's history. Each resume the start counts adds one note, and
a later step or run of the same busy period adds none. To read the turn as it stood, the start that counts a resume
also stores the sequence of the session's newest message (a new `resume_seq` column on `session_v2`, added by a
migration), and only rows recorded at or before it count (`session-runner.test.ts`, "a restart enters where its stop
left the turn: ...", for each state the stop can leave a turn in, each with nothing waiting and a waiting steer with
and without limits of its own, the finished states also with a steered compaction or move before a steer and a queued
prompt, under a spent step limit and with no limit, each compared with a run of the same inputs that no restart
stopped; "a recovered drain continues a turn left mid-work and delivers ...", for each kind of waiting input, against
the same live run and the outcome of each; "a restart ends a finished turn that owes its answer as its drain would",
"a restart ends a turn cut off at the cap that owes its answer as its drain would", "a restart runs the step a turn-end
check had already asked for", "a recovered drain starts the agent's step allowance again", "a claimed Session's
restart tells the turn only once its limits let it go on", "a recovered background subagent is told only once its
limits let it go on", "a recovered background subagent whose turn had finished sends nothing more", "a restart's notice
is published once per counted resume", "a recovered turn's later steps carry its one notice" and "a turn begun by a
queued prompt and cut off just before a restart is told"; `session-execution.test.ts`, "startup recovery's first
drain, and only it, enters as a recovery", "input pending after a recovered busy period that fails at its limit is
woken once" with its interrupted control, and "leaves a claimed Session in a folder no longer trusted, and resumes it
once trusted"; the server's `session-restart-limits.test.ts`, "a real server start continues only the turn its stop
left mid-work, and a fresh prompt is a new turn"; `database-migration.test.ts`, "adds the restart's resume sequence to
an existing Session").

**Affects:** clients that show a session's messages after a restart: a response cut off mid-stream shows as failed, in
the session and in its subagents. The note that the server restarted comes after any note to resume a reply that the
stop cut off at the output limit, and after a steered prompt or compaction that was waiting, where it came before them.
A turn that had finished before the stop gets no further response, and a queued prompt is answered after the
interrupted turn.

**What to do:** Nothing.

### A wake-up gets a fresh step allowance and keeps the turn's spend

A background job's or subagent's completion notice that wakes a session continues the limits of the turn before it.
It used to count that turn's steps too, so it could find its step limit already spent. It now counts its steps from its
own start, as a new prompt would, while its cost and tokens still count from the prompt that set the limits
(`session-turn.test.ts`, "a wake-up starts a fresh step count and keeps the cost" and "a wake-up fired at once after
the turn ends").

**Affects:** people who run with `--max-steps` and background jobs or subagents.

**What to do:** Nothing.

### A 429 or a throttle code is a rate limit, never a full context

Bedrock throttles with "Too many tokens, please wait before trying again.", and Orbit read those words as a context
that no longer fits: the step was compacted instead of retried, and then failed. Now an HTTP 429, or a throttle code
(`ThrottlingException`, a `rate_limit` code or `too_many_requests`), is a rate limit whatever its text says, so the step
waits and is retried as for any other rate limit, with the provider's retry hints kept. This holds on any provider, so
a 429 that says "Request too large ... tokens per min" is no longer refused as too large either. A message that says
"please wait" is never read as an overflow, even with no status or code (`provider-error.test.ts`, "classifies a 429
or a throttle code as a rate limit whatever the text says" and "does not read a throttle's 'please wait' as context
overflow"; `bedrock-converse.test.ts`, "classifies a throttlingException that says ... as a rate limit"). A 400 or 413
that says the prompt is too long is still an overflow.

**Affects:** Bedrock users under load, and anyone whose provider answers a 429 with words about tokens.

**What to do:** Nothing.

### A tool call whose arguments are not valid JSON is never run

When a model wrote tool arguments that were not valid JSON (cut off, or malformed), Orbit rebuilt what it could from
them and ran the call if the response finished cleanly, so a tool could act on, and ask approval for, arguments the
model never finished. Now such a call fails as `tool.input-json`, is never run or asked about, and the model is told
so it can try again. If the response did not finish cleanly (an output limit, no finish, or a failed stream), the
input is settled as cut off (`tool.input-truncated`), as before. A call with no argument text still runs with `{}` on
a clean finish. This applies to every native route that streams tool calls through Orbit's shared tool-stream helper,
and to the routes built on them (`cut-off-calls.test.ts`, "... fails a call whose
arguments are not valid JSON as an input error when the response finishes" and "... keeps provider order when a
malformed call sits between complete ones"; `session-runner-tool-events.test.ts`, "a malformed native tool call is
recorded as tool.input-json and never executed or asked").

**Affects:** sessions whose model sometimes writes broken tool arguments, and code built on `@orbit/ai` that reads
`tool-call` events: such a call now arrives as a `tool-input-error` event with the raw text, and `partialInput` on a
`tool-call` now means only that the call had no argument text.

**What to do:** Nothing. Code that read a repaired `tool-call` with `partialInput` should handle `tool-input-error`.

### Subagents and compaction in a turn that switched to the fallback model use the fallback

Once three overloads in a row move a turn to its fallback model, the subagents that turn starts and the compactions
run at its step boundaries now use the fallback too. Before, they went back to the session's own model, the one that
was overloaded. This covers the `Agent` tool and the agents of a `Workflow` script whose agent names no model of its
own; an explicit `model` on the call or the agent's configured model still wins.

A subagent that the `Agent` tool continues by its `sessionID` while it is idle takes its model again the same way, from
the turn that continues it: a child started on the fallback goes back to the session's model in a later turn that did
not switch, including when the fallback has since been removed from your config, and a child started earlier on the
session's model runs on the fallback when a switched turn continues it. A child whose agent names a model keeps that
model, and an explicit `model` on the continuing call still wins (`session-runner.test.ts`, "a child continued by its
sessionID inherits the parent's turn model again (...)"). A child that is still running when the call continues it keeps
the model it runs on, and the new prompt joins the turn it is in: a child that started on the fallback is not moved back
to the overloaded model in the middle of its work, and a running child is not moved onto the fallback either
(`session-runner.test.ts`, "a child continued by its sessionID while it runs keeps its model (...)";
`tool-subagent.test.ts`, "keeps the model of a child it continues while the child runs (...)"). This holds even when the
continuing call names a `model`: a running child keeps its model, and only a call that continues it once it is idle
switches it (`tool-subagent.test.ts`, "keeps the agent and model of a running child the call names others for (...)").
A call that continues a running child must name the agent the child runs as. One that names another agent is refused
with an error naming both agents (`permission.rejected`), and nothing is asked, queued or switched; before, the call
moved the running child to the agent it named, and to that agent's model, in the middle of its work. So a Plan-mode session
cannot hand a running `general` child new work by naming `explore`, and a `deny` rule on the `Agent` permission for a
child's agent blocks every continuation of that child while it runs, whatever agent the call names
(`tool-subagent.test.ts`, "admits a continued child by the agent that runs it (...)"). A child that moves to an agent with no model of its own keeps the model
its previous agent gave it (`tool-subagent.test.ts`, "rejects unrelated children and switches agents on continuation"). A
child gets no fallback of its own: a subagent that hits three overloads in a row keeps
retrying its own model, even when config sets `fallback_model` (`session-runner.test.ts`, "a subagent gets no fallback
of its own (...)").

A compaction that joins the switched turn runs on the fallback: one you ask for while the turn is still going on, one
queued that runs where a moved turn goes on, and a steered one delivered after the turn's last response but before the
session goes idle, where a message you steer in behind it joins that turn and runs on the fallback too. A queued
compaction delivered after the turn's last response, or any compaction after the session went idle, runs on the
session's model, as the next turn will. A turn that a restart interrupted after its switch goes on, starts its
subagents and compacts on the fallback as well (`session-runner.test.ts`, "a child started in a switched turn inherits
the fallback (...)", "compaction in a switched turn uses the fallback (...)", "a switched turn cut off by a restart
continues on the fallback, and a child it starts inherits it (...)" and "a switched turn cut off by a restart compacts
on the fallback at its first boundary (...)"). The session records the model a compaction runs on when it starts it,
and a compaction that a restart cut off is priced at that model: the fallback for an automatic one or one you asked for
that joined the switched turn, and the session's model for a queued one delivered after the turn's last response. A
model you switch to after the compaction started does not change its price, and a recorded model that no longer
resolves prices it at the fixed tier (`session-runner.test.ts`, "a compaction a restart cut off in a switched turn is
priced at the model it ran on (...)", including the "then a person's switch" rows, and "a compaction a restart cut off
with a recorded model that no longer resolves is priced at the fixed tier, control";
`session-native-compaction.test.ts`, "an automatic provider compaction records the model it runs on when it starts").
A compaction stored by an earlier version carries no such record: it is priced as before, at a switched turn's
fallback while the turn still names it and otherwise at the session's model as it stood when the compaction started,
and the server logs one warning naming the session and the compaction (`session-runner.test.ts`, "a compaction a
restart cut off with no recorded model is priced as before, with a log line", "a compaction cut off by a restart is
priced at the model the turn ran it on (...)" and "a compaction a restart cut off is priced at the Session's model
when it started (...)").

The session works out the model for a compaction you asked for before it starts it, which can wait on a credential
refresh or a provider package install. You can stop it during that wait: an interrupt ends the session's work and
records the compaction as cancelled. Cancelling it, sending another `/compact`, or moving it between steer and queue
takes effect at once during the wait, and the session then runs what the queue holds, on the model that item runs on
(`session-runner.test.ts`, "a manual compaction's model resolution waits outside the inbox lock (...)" and "a manual
compaction moved to queue while its model resolves is delivered by the same drain").

**Affects:** anyone with `fallback_model` or `turn.fallbackModel` set whose turns start or continue subagents or
compact, and anyone with `fallback_model` in config whose subagents get overloaded.

**What to do:** Nothing.

### A fallback model that no longer resolves returns the turn to the session's model

A turn that switched to its fallback model keeps it, because Orbit reads it from the turn's `fallback` notice. When that
model no longer resolves (its provider or model was removed from your config after the switch), the step failed with a
model-unavailable error. It now goes on with the session's own model, and the server logs one warning for the turn,
naming the session and the notice's message ID but no model (`session-runner.test.ts`, "a fallback that no longer
resolves returns to the session's model (...)" and "a fallback that no longer resolves is logged once however many steps
follow"). A subagent that the `Agent` tool or a `Workflow` script starts after that, and that names no model of its own,
runs on the session's model as well instead of failing on the lost fallback; each such start logs one warning naming the
session and the calling message but no model (`session-runner.test.ts`, "a child started in a switched turn inherits the
fallback (..., a switched turn whose fallback stopped resolving before the call)"). A subagent whose agent names its own
model, or whose call names one, runs on that model and logs no warning (`session-runner.test.ts`, "a child started in a
switched turn inherits the fallback (..., a switched turn whose fallback stopped resolving, and whose agent names its own
model)"); such a call does not read the parent's turn at all, so it also starts its child when that turn cannot be read
(`tool-subagent.test.ts`, "fails a call whose parent's turn cannot be read, and starts no child"). A subagent started on a fallback
that has since been removed goes back to the session's model when a later turn continues it, instead of failing
(`session-runner.test.ts`, "a child continued by its sessionID inherits the parent's turn model again (started in a
switched turn, continued in a later turn that did not switch after its fallback was removed)").

**Affects:** people who change their providers or models while a session that switched to a fallback is running.

**What to do:** Nothing.

### A turn refused at its limit starts no title

An untitled session's title used to be asked for as soon as its input was delivered, before the turn's step, cost or
token limit was checked, so a turn refused before its first request still sent the title request. The title now starts
only once the first step's limit check lets the request go, so a refused turn sends nothing. It starts once per
delivery, however often that step is retried, and never for a subagent's session (`session-runner.test.ts`, "a turn
refused before its first request sends no title request (...)", "a turn's title starts once, however many times its
first step retries" and "a subagent's turn starts no title (...)").

**Affects:** people who run with `--max-cost`, `--max-tokens` or `--max-steps`, including wake-ups that find the limit
already spent.

**What to do:** Nothing.

### Run results report what the turn's limits counted

The `steps`, `cost` and `tokens` of a result line (`orb -p` with `json` or `stream-json`, `orb run --format result`
under `usage`, and each result of a stream-json input run) used to be the client's own sums: `orb -p` added every step
event of the run's sessions, subagents included, and `orb run --format result` added the root session's own responses
only. They are now read from the server's turn usage route once the turn has ended, so `steps` are the main session's
steps, as `--max-steps` counts them (a subagent's are not, and a run that started a subagent now reports fewer), and
`cost` is what `--max-cost` counted, the subagents', title, compaction and side-query spend included
(`cli/test/limits.test.ts`, "max_steps after 2 calls" and "the result cost equals what the limit counted";
`cli/test/print-output.test.ts`, "the steps of a subagent are not the run's, and its tokens are";
`cli/test/run/noninteractive.test.ts`, "the result reports the turn usage the server counted for its prompt, not the
events' sums"). `tokens` are the same spend by kind. The shared cost limit of a stream-json input run counts the same
figure, so a subagent's spend now uses up the budget of later messages, and a period with none of the run's messages
(a wake-up after a background task) reports what it added to the turn before it (`cli/test/run/stream-limits.test.ts`,
"the shared cost limit counts subagent spend" and "a wake-up's result reports what it added to the turn before it").
A server that cannot report the figure (one from before the route, a refusal, an answer that cannot be read, or no
answer in time) fails a run that prints a result line with one error and exit 1, and ends a stream-json input run,
instead of printing figures of the client's own (`cli/test/limits.test.ts`, "an older server's 404 on turn usage prints a
JSON error, exit 1"; `cli/test/run/noninteractive.test.ts`, "a turn usage read that meets ... fails the run";
`cli/test/run/stream-limits.test.ts`, "a turn usage read that fails ends the run"). In a stream-json input run, an
earlier turn that a revert changed since its result costs only itself: a turn whose prompt was reverted adds nothing,
is no longer read and does not stop the run (a refusal of the period's own prompt still does), and a turn whose
responses were reverted adds nothing instead of taking spend off the next result and the shared budget
(`cli/test/run/stream-limits.test.ts`, "a reverted prompt costs only itself: ..." and "a turn a revert changed after its
result costs only itself: ..."). A runner's notice (an output-limit, fallback or restart notice) that a reconnect finds in the gap
opens no period of its own, as on the live stream ("a runner's notice in a reconnect gap opens no period"). A run that prints no figure reads
nothing, so such a server does not fail it: `orb run --format json` and `stream-json`, the text format, and `orb -p
--json-schema` with text output (`cli/test/limits.test.ts`, "a run that prints no figure does not read turn usage, and an
older server does not fail it"). The `--max-steps` help now says what it
counts.

**Affects:** scripts that read `steps`, `cost` or `tokens` from `orb run` or `orb -p` results, and runs against a
server older than the client.

**What to do:** Update the server with the client. Read a subagent's own steps from its session if you need them.

### `--fallback-model` must differ from `--model`, takes `default`, and `--max-budget-usd` is `--max-cost`

`orb run` and `orb -p` now refuse a `--fallback-model` that names the model of `--model` (another variant of it
included), with exit 1 and nothing sent, since switching to the model that is overloaded helps nothing. `--fallback-model
default` names the configured default model, and is refused when none is configured. `--max-budget-usd` is accepted as
another name for `--max-cost` (`cli/test/limits.test.ts`, "--fallback-model equal to --model is refused",
"--fallback-model default names the default model" and "--max-budget-usd is --max-cost"; `cli/test/run/fallback-flag.test.ts`).

**Affects:** scripts that pass the same model to both flags, which used to run.

**What to do:** Pass a different fallback model, or leave the flag out.

### A client's synthetic message cannot continue or replace a response

A synthetic message that a client admits (through the synthetic route, with a delivery) and whose metadata names an
`output-escalation` notice and the response it `replaces` used to take that response out of the next request, and a fork
remapped it to the copied response, as for the runner's own escalation notice. Only the runner's notices, which carry no
delivery, do that now: the client's message is sent as written and the response stays (`server/test/session-turn-usage.test.ts`,
"a delivered output-limit notice does not continue a cut-off: the next request keeps the response it names (steer)",
"... (queue)" and "... a fork keeps the response a client's notice names"). Such a message never continued a cut-off
response in the step count either ("a delivered output-limit notice does not continue a cut-off (steer, output-limit)"
and its three other cells). The clients read it the same way. `orb run` and `orb -p` keep the response's text in the
answer and the result, and print no `notice` line that names it as replaced; a description on the message prints as that
of any other synthetic message with a `notice` (`cli/test/limits.test.ts`, "a client's output-escalation message does not
drop the response it names"). The terminal UI no longer labels the response's step "retried", and a client's
`output-limit` message no longer holds back the step's "truncated" label (`tui/test/cli/tui/assistant-footer-delivery.test.tsx`).
An editor that reopens the session over ACP (`session/load`) and the VS Code history keep the reply that a client's
message names, and VS Code no longer carries a cut-off reply's text across a client's message into the reply after it
(`cli/test/acp/replay.test.ts`, "only a notice names a replaced attempt: a synthetic with ...";
`vscode/test/recovery.test.ts`, "opening a session after ... draws what the model reads").

**Affects:** SDK and HTTP callers that admit synthetic messages with `notice` metadata, and people who open such a
session in an ACP editor or VS Code.

**What to do:** Nothing.

### A structured answer whose check runs past 10 seconds is rejected

A turn that asks for a structured answer (`--json-schema`, or `turn.output` on a prompt) checks each hand-in against
its schema. A schema that holds a `$ref`, a `pattern` or `patternProperties` can make that check very slow: references
that branch through `anyOf` can be walked an exponential number of times, and a pattern can backtrack for ever. The
answer to such a schema is now checked in a Worker beside the server, while the server goes on answering other sessions.
A check that has not finished within 10 seconds is stopped, the hand-in is rejected with "could not be checked against
the schema within 10 seconds", the server logs one warning naming the session, and the rejection counts as one of the
turn's attempts. Before, the check had no limit and ran on the server's own thread, which held up every session until
it ended. A schema without those keywords is checked as before, and `uniqueItems` finds a repeated item in one pass
however deeply the items nest.

Which host runs the check in a Worker:

- Bun (the `orb` binary and its server, and SDK hosts run by Bun) uses its Worker.
- Node (SDK hosts run by Node) uses `worker_threads`.
- workerd (the Durable Object profile of the SDK) has no Worker. A turn there whose schema holds a `$ref`, a `pattern`
  or `patternProperties` fails before the model is asked, with the error `output.unsupported-host` and the message
  "The structured answer cannot be checked: this host cannot run the schema check in a worker, ...". It spends no
  attempt. A schema without those keywords is still checked there.
- Any other host is treated as workerd unless it has a web `Worker`, or a `process.getBuiltinModule` that gives a
  `node:worker_threads` with a `Worker`. A host whose `Worker` is there by name but cannot be started rejects each such
  hand-in with "could not be checked against the schema", and the rejection counts as an attempt.

**Affects:** callers that pass large recursive schemas or patterns that backtrack, people whose sessions share a
server with them, and SDK hosts on workerd that pass a schema with those keywords.

**What to do:** Nothing for ordinary schemas. If a hand-in is rejected for the 10 seconds, simplify the schema. On
workerd, write the schema without `$ref`, `pattern` and `patternProperties`, or run the turn on a Bun or Node host.

### Declining a call or dismissing a question ends the turn as your stop, not a shutdown

A plain "no" to a permission question, or a question form dismissed without a message, used to end the turn as an
interruption with reason `shutdown`. The turn then kept its execution claim, so the next server start resumed the work
the person had stopped, and a stream-json run reported the error `Session interrupted: shutdown`. Such a turn now ends
as an interruption with reason `user`, as an interrupt does: the claim is released, a restart does not resume it, and a
stream-json run writes no error line and a result with `outcome` and `reason` `interrupted`
(`session-stop-terminal.test.ts`, "how a busy period ends, by what stopped it", and `stream-input.test.ts`, "... ends the
run as the person's stop, not a shutdown"). A rejection with feedback and a dismissal with a message still reach the
model, which carries on.

**Affects:** scripts that read stream-json or `session.execution.interrupted` events and treated `shutdown` after a
decline as the decline, and people who expected a declined turn to come back after a restart.

**What to do:** Read reason `user` as the person's stop.

### A structured-output schema can refer to itself by its own `$id`

A `turn.output` schema (from `--json-schema`, the HTTP prompt or a workflow) whose root has a `$id` and whose `$ref`s
name that `$id` before the fragment, such as `"$ref": "urn:example#/$defs/item"` under `"$id": "urn:example"`, used to
be refused at admission as pointing outside the schema. Such a reference now reads as the fragment alone, so the schema
is admitted and every hand-in is checked against the definition it names (`session-output.test.ts`, "checks a hand-in
through a reference by the root's own $id"). An `$id` that ends in an empty fragment, such as `"$id": "urn:example#"`,
names the same schema, so `urn:example#/$defs/item` resolves under it too (the "written with an empty fragment" rows).
A `$ref` to any other address, a relative one, or the `$id` without a `#`
is still refused with the same message, and nothing is fetched (the "refuses a reference to ..." rows beside it).

**Affects:** callers whose schemas, often generated by a library, use absolute references to their own `$id`.

**What to do:** Nothing.

### Input steered in when the step allowance runs out is delivered before a structured answer is demanded

A turn that owes a structured answer and stopped at its agent's step allowance used to fail at once with
`output.missing`, even when the person had just sent more input, or a subagent had just finished, while the last step
ran. That input now goes in first: it starts the next turn at step one, which still owes the answer, and that turn is
checked the same way at its own end or its own allowance (`session-runner.test.ts`, "delivers the person's steer that
waits at the allowance end before the output requirement", the subagent notice row beside it, and "fails output.missing
when the turn a steered notice starts also ends at its allowance on prose"). A waiting compaction or move does not count:
with only one of those waiting, or nothing, the turn fails `output.missing` as before.

**Affects:** `orb run --json-schema`, workflow and SDK callers whose agents can run out of steps while input arrives.

**What to do:** Nothing.

## Prompts and instructions

What the model is told about itself and the place it works in.

### The model learns its shell, its system, its knowledge cutoff and a scratchpad folder

The environment block of the baseline now names the shell that the shell tool runs and the version of the operating
system (`Windows 11 Pro 10.0.26200`, `Darwin 24.6.0`, `Linux 6.8.0-45-generic`). The platform line gives the usual name
beside the system's own value, such as `Windows (win32)`. On Windows a Unix shell such as Git Bash is marked as one, with
a reminder to write Unix syntax. A directory that is a linked git worktree is named as one, with the folder of the main
checkout, and the model is told to stay out of it. The line that told the model to prefer Orbit's temporary folder over
`/tmp` is gone.

The model's identity part adds a `Knowledge cutoff` line (a month and a year) for a model whose entry in the model
catalog has one. The cutoff is read from the catalog Orbit already uses, the bundled one unless you configured a mirror,
and nothing is fetched to find it. A model that the catalog has no cutoff for gets no line. `Model.Info` has a new
optional `knowledge` field (`YYYY-MM`), so the generated client changed too.

Each session has a scratchpad: the folder `sessions/<ID of the session its lineage goes back to>` in Orbit's temporary
folder. The name goes back one level only: a subagent uses its parent's folder, a fork uses its source's folder, and a fork of a subagent or of a fork uses the folder of the session it came from. The baseline names the folder and says the same for every session, so an exact fork repeats its parent's system parts. Resolving the whole lineage is deferred by the plan's appendix (`FU-M4-r3-scratch`). The baseline names it and tells the model to
keep its temporary files there instead of in the system temp folder. Orbit makes it when a run starts. Every agent that
may edit files (not Plan, whose mode denies `Edit *`, so its writes there still ask until permissions-7) may edit in the folder of the session that asks without a question, and only where the real place of the
file is in that folder (a link inside it that leads elsewhere is decided by where it leads), and your own rules for the
folder still win. The folder is removed when its session is deleted, unless a fork of that session is left. A session
whose ID is anything but `ses_` followed by letters, digits and underscores gets none of this.

A session that exists already is told once, at its next step, that its environment changed and what the scratchpad is.

**Affects:** every session (the baseline text changes), SDK and client callers that read `Model.Info`, and plugins that
edit the model catalog.

**What to do:** Nothing.

### A session starts with a snapshot of the git repository

In a trusted git folder, the baseline of a session now carries a snapshot of the repository taken once: the current
branch, the main branch (from `origin`'s head or its `main` or `master`, else `main`), the git user name, the short
status (cut at 2,000 characters, with a note when it is longer) and the last five commits. The text says it is a
snapshot and is not updated, and a status that cannot be read leaves the snapshot out rather than reporting a clean tree.
A subagent sees its parent's snapshot, and a fork keeps its session's. The snapshot starts no git in a folder that is not
trusted. If a folder is trusted partway through a session, the next step adds one snapshot, worded as taken partway
through; if trust is taken away, the next step tells the model the snapshot no longer applies. `orb run --bare` keeps
the snapshot; an embedded instance that boots with `discovery: false` has none.

Set `"git_status": false` in any config scope to turn it off. A folder that is not trusted may set only `false`:
its `true` is dropped, because the later document wins and a folder above a trusted project would otherwise turn the
snapshot back on against your own `false`. The generated client types gain the optional `git_status` boolean in `Config.Info`.

**Affects:** every session in a git folder (the baseline text and its size change; a prompt cache for an existing
session is unaffected until its next step), and SDK callers that read `Config.Info`.

**What to do:** Nothing, or set `git_status` to `false` to keep git state out of the prompt.

### `@path` in an instruction file loads that file

An instruction file (`ORBIT.md`, `AGENTS.md`, another product's file when compatibility is on) can now pull in other
files by writing `@path` in its text: `@./docs/style.md`, `@docs/style.md`, `@~/notes/mine.md` or an absolute path. The
file is added to the instructions as a block of its own right after the file that named it, and its own `@path` lines are
followed to a depth of five files, each file once. The `@path` text stays where it was written. Nothing is imported from
inside a code span, a code block, an HTML block or comment, the target of a link or after a backslash, and a name with a
`#` is cut there (`@./guide.md#setup` imports `./guide.md`). A target that is not there, is a folder, is not a text file
(by its extension; a name with none counts) or holds a NUL character is skipped without a word, so prose such as `@team`
costs nothing. `instructions_exclude` applies to imports as to any file, and an imported file is watched, so editing it
updates the instructions of a running session. Files that the model's reads load later import only from inside the
project, whether or not it is trusted.

A file in a project whose folder is not trusted imports only files that really lie inside the folder you started in or
inside the project: a path that leaves it, or a link that leads out, is skipped (once the folder is trusted, a later note
below lets it import from outside). The skipped target is
recorded as a warning that no client shows yet. The home folder and a filesystem root are never counted as the project, and
count only once a person trusts them for the session, and then only as the folder the session started in, so an untrusted
session started in `~` imports nothing from below it, and a session started below `~` is held to its own folder. Your own global file may
import any path that is not a network path. A path that names a network share is never opened.

**Affects:** anyone whose instruction files already contain text like `@something` that names a file, which is now sent
to the model, and anyone who puts secrets in files next to their instructions.

**What to do:** Nothing for most setups. Write `\@name` or put the text in a code span to keep a name from being read as
an import, or list the file in `instructions_exclude`.

### An untrusted folder no longer sets your reply language or output style

`language` and `output_style` in a project's `orbit.json` (or `orbit.local.json`) used to win over your own value,
because the last entry wins. In a folder you have not trusted, Orbit now holds both back and your own value stays in
force; the trust prompt lists them under `settings`. When you trust the folder, the project's values apply after the
usual reload. The same goes for a project's `language` that asks the model to ignore your setting.

**What to do:** Nothing. If a project's language or style is wanted, trust the folder with `/trust` or `orb trust`, or
put the value in your own config.

### Editor context from the VS Code chat, the terminal UI and ACP keeps selected text out of the reminder

The editor context that these clients send with a message used to put the file path and the selected text inside the
reminder envelope itself, so a selection that held a reminder tag could close the envelope and write a fake one. Now the
selected text always follows the envelope in a labelled fenced block whose fence the text cannot close, and a look-alike
tag in it is escaped. The terminal UI puts the path in that block too. The VS Code chat keeps the file name, its language
and any problem messages on one line inside the envelope, with every `<` and `>` in them escaped, so no tag can be formed
there. The terminal UI now cuts a selection at 2,000 characters, as the VS Code chat and the core note already did, and its envelope says how many characters were left out (before, the whole selection up to the editor bridge's 100,000-character cap was sent). Text that an ACP editor marks for the
assistant is escaped the same way. The reminder tags are written as `&lt;system-reminder>` in what the model sees. The
rules are shared in `packages/util/src/reminder-text.ts`.

**What to do:** Nothing.

### Text that looks like a reminder is escaped in the listed places that carry a file or a tool's text

Orbit now has a reminder framework: model-facing context that the harness adds beside the conversation, stored as hidden
`session.synthetic` rows (`metadata.reminder.kind`) or worked out each time a request is built. No built-in reminder is
added by this change; later changes add producers. A reminder holds harness text in a `<system-reminder>` envelope, and
anything it quotes from a file or a tool follows in a labelled fenced block outside the envelope.

The base prompt has always said that a `<system-reminder>` or `<system-update>` block comes only from Orbit. To make that
true, Orbit now writes the opening bracket of such a tag as `&lt;` when it lowers text that is data: tool results and
tool errors (local and MCP, also when a server splits one result into several text parts and a tag is cut across them, and also a text or JSON file that a result carries, such as an MCP resource), attached files (including a file that an ACP editor embeds in a prompt, and a text file given with `orb run -f`, the stream-json `files` field or the terminal UI Mini's initial files, whose body and name are escaped where they join the prompt) and folder listings, the names of files that reach a model as a document title or file name (a Read result, an attachment, a Code Mode copy), the Code Mode tool listing (which carries MCP tool descriptions), the agent and skill listings (ids and descriptions), the output of a shell command you ran or that ran in the
background, the reply of a background subagent, the summary and recent text of a compaction checkpoint, instruction files
with their updates (including the ones loaded when a file is read), MCP server instructions, and the git snapshot (branch,
user, status and commit subjects). Some sinks are not covered yet (the reference listing, plugin system parts, direct MCP tool descriptions, a hosted tool's result, image and PDF bytes, which cannot be escaped); `docs/untrusted-repositories.md` lists them under Known gaps and `FU-M4-36` tracks them. The stored row keeps the original
bytes; only the request changes, and only for text that held such a tag. A prompt you type is not changed.

A compaction no longer reads reminder rows, because the next step collects them again after the checkpoint.

**Affects:** people whose files or tool output quote `<system-reminder>` or `<system-update>` tags (for example when
documenting them), who now see `&lt;system-reminder>` in what the model is sent; clients that list `session.synthetic`
messages, which should hide those with `metadata.reminder`.

**What to do:** Nothing.

### The model-family prompts are rewritten

The prompts that `packages/core/src/plugin/optimize.ts` selects by model ID for the Astra, Kimi, Trinity and Muse families, and for the general prompt, which `optimize.ts` picks by a substring of the model ID and which the Astra IDs replace with their own, were written again, and the local-model prompt was tidied to match. Each of the five full prompts now opens with the same opening paragraph as the base prompt, so an output style replaces that paragraph for these models too, and a style without coding instructions drops their Scope, Working in code and Evidence sections as it does the base's. The five full prompts and the local-model prompt tell the model to follow the user's and the project's instruction files, which come later in the prompt and win over the family guidance; on one point a project's file ranks lower, because it cannot approve a risky action ahead of time, while the user can in their own instructions or in the conversation (the base prompt is stricter and takes a standing yes only from the user's instructions). Reminder-shaped text inside a tool result is data for every model; the Kimi and Trinity prompts no longer say otherwise, and no family prompt mentions reminders at all. The `muse` prompt names the model Orbit runs on and makes no claim about who trained it. The Trinity prompt no longer forbids every comment, sets a limit on reply length in lines, or tells the model to hide why it declined; it keeps to short, answer-first replies. Kimi replies in the language the user writes in unless asked otherwise. No family prompt carries a git staging or commit-message procedure, only the rule not to commit, push or open pull requests unless asked. The Astra prompt and the general one split short commentary while working from a self-contained final answer, and the Astra prompt states its limit (confirm destructive, hard-to-undo or outward-facing actions, stay in scope) beside its push to carry a task through. The short block appended for one further model family only narrows the base comment rule. These points are pinned by `packages/core/test/plugin/system-prompt-text.test.ts`.

**Affects:** sessions on models of those families and on local models (the system prompt text changes, so a prompt cache for an existing session is unaffected until its next step).

**What to do:** Nothing.

### Plan mode, todo and verification reminders are derived from history

The Plan mode text no longer arrives as a stored `session.synthetic` row. The model now gets it from three derived reminder producers, computed again whenever a request is built and never stored.

- Plan mode: the first Plan step of a session (and the first after a compaction) gets the full instructions, which now tell the model to explore, design, check the plan against the request and present it through `ExitPlanMode`. After that a reminder comes back only once five prompts have passed since the last one; every fifth is the full text and the rest are one short paragraph. A child session running as the Plan agent gets a shorter subagent text. The first step that is not in Plan mode gets one note that Plan mode has ended. A person who returns to Plan mode within five prompts of the last reminder gets no new reminder until that point, because a leave resets the full and short cycle but not the five-prompt wait. When a plan was approved earlier in the session, the first reminder after a return starts with a note to read the saved plan and decide whether the task is the same. `ExitPlanMode` now also records `approved` and the saved plan's path in the call's metadata for that purpose, so a fork names the file its parent wrote. The leave and re-entry notes are worked out from the history the request carries, so a compaction drops a note that was still owed; the first step after one gets the ordinary plan reminder or none.
- Todo: once ten assistant text and tool-call blocks (not reasoning) have passed since the last `TodoWrite`, `TaskCreate` or `TaskUpdate` call and since the last nudge, the next step gets a nudge to update or tidy the list, with the current items. It is skipped when neither `TodoWrite` nor `TaskUpdate` is offered.
- Verification: when a call closes out a list of three or more (every call that leaves every item completed, including one that sends an all-completed list again) whose items are none about checking (`verif` in any letter case), the next step is asked to run the relevant checks before reporting and to say what it did not check.

Sessions that already hold the old Plan mode rows keep working: an old enter row counts as the first reminder and an old leave row as the leave. A running session sees one prompt-cache miss when it first picks this build up.

**Affects:** sessions that use Plan mode, `TodoWrite` or the task tools; clients that listed the Plan reminders as hidden `session.synthetic` rows will no longer see new ones.

**What to do:** Nothing.

### Input sent mid-turn, @agent mentions and editor context reach the model

Three notes are now written while a user message is lowered, from fields the message already stores, and none is stored itself.

- A message that the person sent while the agent was working, and that is steered in right after a round of tool calls, gets a short note ahead of it saying so and that it must be acted on once the current task is done. The person's words stay outside the note, unchanged. Such a message gets only the note and its text: its `@agent` hints and its `editor` field are stored but not shown to the model, because only a prompt sent while idle carries them. A slash command typed mid-turn is steered like any other input, so its expanded text gets the note too (recorded as a deviation; see FU-M4-35). Input that waited in the queue, a first prompt, a prompt after idle, an interruption or a checkpoint, and a steer that follows a final text-only step get no note. A message that a subagent or workflow tool sent to a child session gets a note naming the parent agent as the sender.
- Each distinct `agents` entry of a prompt adds one hint that the person asked for that agent and that the `Agent` tool starts it. Admission now drops entries that name an agent the tool cannot start (unknown or primary-only); before, a mention had no effect on the model at all.
- A prompt can carry `editor`: the absolute path of the file open in the editor and, optionally, a 1-based inclusive line range with the selected text. The model reads one note, with the path and the text in a data block after it; the text is cut to 2,000 characters after line endings are normalized, and the note says how many were left out. Admission drops the field (and keeps the prompt) when the path is relative for the platform the server runs on (on Linux and macOS a Windows spelling such as `C:...`, `\...` or `\host...` is relative; a `~name/` spelling counts as relative; only `~`, `~/` and, on Windows, `~\` mean the home folder), cannot be resolved, is denied by a `Read` rule, or the range ends before it starts. `session.command` accepts the field but does not carry it. The VS Code chat and the terminal UI kept sending the editor context as a hidden item until m5-quality moved them onto the field ("The terminal UI and the VS Code chat send the editor's file and selection with the prompt").

`orb run --bare` and vanilla instances keep the mid-turn note and drop the hints and the editor note. On a normal instance, compaction summaries and session generations (/btw and the keep-alive warm-up) lower a prompt like the main request, so they share its cache and see the selection; retained recent messages never carry the hints or the editor note. A redacted session export now replaces `editor.path` and the selected text.

Each of these notes (the mid-turn note, every `@agent` hint, the editor note and the reasoning-effort note) now ends with a blank line when it is lowered, so a provider route that joins a message's text parts with nothing, such as the chat-completions providers, keeps every closing fence on its own line and starts your words on a new line outside the quoted block. Stored messages are unchanged; a running session sees one more prompt-cache miss. Under text tool calling, user messages that sit side by side are now joined with a blank line, so a reminder's closing fence stays apart from your prompt.

Sessions that already hold steered messages gain the note once when first lowered by this build, so a running session sees one prompt-cache miss. A steer that follows a fork, an import or a crash that cut history right after a tool step also gets the note, and the first steer after a completed checkpoint does not.

**Affects:** people who type while the agent works, users of `@agent` mentions, and SDK or protocol clients that can now send `editor` (the generated clients carry it).

**What to do:** Nothing.

### Nested instruction files load outermost first, and only for what a read returned

When the model reads a file or lists a folder below the folder the session started in, the instruction files of the folders between them are added to the conversation. Three things about that changed.

- The files now come outermost folder first, so a folder's file is read before the file of a folder inside it. They came innermost first.
- A read of a path outside the folder the session started in, such as a sibling package in the same repository, no longer loads that folder's instruction file. Only the folders below the started folder count. A read of a PDF, and a read that fails, load nothing either; a text file, an image, a notebook and a folder listing do.
- `orb run --bare` and instances created with discovery off load no nested instruction files on read. They did before.

A nested instruction file that is a link leading out of the project is no longer loaded, in a trusted project as well as in one that is not. A session started at the home folder loads nested files only once that folder has been trusted for the session. A file that the model edits or writes does not load nested files; the read the edit tools require beforehand does. A repeat read that is answered with the "has not changed" note loads nothing either.

**Affects:** projects with instruction files in subfolders, repositories that link an instruction file to a file outside them, and `orb run --bare`.

**What to do:** Nothing. Copy a linked instruction file into the project if you want it loaded.

### Rule folders: `.orbit/rules`, and rules that wait for a matching read

A folder named `rules` now holds instruction files too. Orbit reads `<folder>/.orbit/rules` in every folder of the instruction walk, `rules` in your own config folder, and `rules` in the managed folder beside the managed `ORBIT.md`. With compatibility on, the `rules` folder inside another product's dot-directory is read as well, before Orbit's own, so Orbit's rules take precedence. Every file whose name ends in `.md` (lower case) is a rule, in subfolders too, loaded by name order.

A rule with no `paths` in its front matter is an ordinary instruction file: it joins the first request right after the instruction file of its folder (the managed rules after the managed file, your own after your global file) and before that folder's local file. A rule with `paths` (a YAML list, or a comma-separated string, with `{a,b}` groups expanded) is not in the first request. It is added to the conversation, once, the first time the model reads a file that matches. The patterns follow the rules of a `.gitignore`, from the folder that holds the `.orbit` folder (your own and the managed rules: from the folder the session started in), on the real path of the file: `*.ts` matches at any depth, `src/api/**` and `/src/*.ts` are anchored, case is ignored, `*.md` matches `.notes.md`, and `!` takes a match back. Only a read triggers a rule, not an edit, a folder listing or a PDF. A read outside the folder the session started in, such as a file of a sibling package in the same repository, adds no rule, even one whose patterns match that file. A rule is added again after compaction drops it. A `paths` that cannot be read as YAML makes the rule apply from the start, and a front matter whose first line names a language (`---js`) is text, not front matter. A rule keeps at most 256 patterns of at most 1,024 characters each, and reading its `paths` stops after a fixed amount of work, enough for a list of 256 patterns of 480 characters. That work counts what is read and expanded whether it is kept or not, so a YAML alias that repeats one value thousands of times, or `{a,b}` groups whose every spelling is empty or refused, no longer holds Orbit up at each session start and each read below the rule's folder; before, a rule file of 17 KB written that way cost about 5 seconds each time. A rule keeps the patterns it had found when the work runs out, and one that had found none waits and matches no read. A rule whose front matter comes to more than its own text once its YAML aliases are followed is refused before its `paths` is read, and waits in the same way (see "Front matter and workflow YAML whose aliases come to more than their text are not read"). A pattern that ends in a long run of slashes followed by another character no longer costs the square of the run's length when it is compiled, and neither does an `@` import token after an underscore whose name is a long run of underscores: before, a rules folder of 64 files written that way held each read below it for 17 to 29 seconds on Windows, and an instruction file of 200,000 such underscores for 39 seconds.

An unconditional rule counts toward the 40,000-character size warning; a rule that waits does not. `instructions_exclude` applies to your own and the project's rules, never to the managed ones. In a project that is not trusted, a rule or a rules folder that is a link out of the project is skipped and logged once, and loads once the project is trusted. A rule with `paths` that is a link out of the project is never added on a read, in a trusted project too. Rule paths are matched by Bun's glob matcher, whose time grows with the path and the pattern and cannot blow up, and a read of a path more than 32 folders deep or 1,024 characters long matches no pattern. A rule in a folder above the project waits for the project to be trusted, as the instruction file in that folder does, and loads, or waits for a matching read, once it is.

A `.orbit/rules` folder (and, with compatibility on, the other product's `rules` folder) in a folder below the one the session started in is read when the model reads a file below it: its rules without `paths` are added to the conversation on that read, and also when the model lists that folder, and its rules with `paths` when the file read matches. They are read from what the folder held at a recent read (see the note on the cap below for how long that is kept), and a rules folder or a rule that is a link out of the project is neither listed nor read.

**Affects:** people who keep a `rules` folder in `.orbit`, in their config folder or, with compatibility on, in another product's dot-directory, and administrators who deploy policy.

**What to do:** Nothing, except to copy a rule with `paths` that is a link to a file outside the project into the project. Move text you want only for some files into a rule with `paths`.

### Links in a project at home or at a filesystem root, unreadable rules, and a cap on rule files

When the project is your home folder or a filesystem root, an instruction file of the walk (`AGENTS.md`, `ORBIT.local.md`, the other product's names) and a rule of a `rules` folder may no longer be a link that leads out of the folder you started the session in, unless it leads to a folder you have trusted and you started the session in that home or root folder and trusted it for the session. Trusting the project alone does not open it. Before, in a folder with no repository of its own below a home folder that was a repository, a downloaded `AGENTS.md` or rule that linked to `~/.ssh/id_rsa` was sent to the model at the start of the session, with no trust granted. A plain file in the started folder is still read.

A project or personal rule that cannot be read (no read permission, or a file another program holds open) is now left out with one warning line that names it. Before, it stopped every new session in the folder with "Instruction initialization blocked by unavailable sources". An instruction file of the walk (`AGENTS.md`, `ORBIT.local.md`, the other product's names) that cannot be read is left out the same way, and the next name in its slot in that folder is read instead; before, it stopped every new session in the folder with the same message, and a file that was readable when the session was prepared but gone when it was read kept its old text. The administrator's rules and file still stop the session, so that policy text is never dropped for a failed read.

One rules folder now lists at most 256 rule files, in name order, with one warning when more are there. One read of a file looks at no more than 256 rule files over all the folders it passes through, and the next read of the same folders does not list them again until a rescan or a short while has passed, so a new rule shows on a later read. Before, every read walked every rule folder on the way again, which took minutes in a repository that held thousands of rule files. The rules folders a pass enters are also capped at 256 folders, with one warning when more are there; see "One budget of rules folders for a pass and for a read" below for how that limit is counted. The `@` import allowance in the next paragraph is shared by every file of a pass instead (register row FU-M4-r5-pass-budget). A rule or instruction file that fails to read costs only itself now; before, one file another program held open dropped every nested file of that read.

A rules folder that is a link, or a link to a folder inside one, is held to the same bound as a linked file: in a home or root project a linked folder of rules may no longer lead out of the folder you started in, and before it carried every `.md` file of the folder it led to, a diary under `~/Documents` included. One pass of loading instructions now follows at most 256 `@` imports in all, counted over every file of the pass (the instruction files of the walk, the rule files of every folder, and the files they import); the rest are left out with one warning for the pass, and an import whose target is missing or refused is not looked up again in the same pass. This is a limit of Orbit's own: the reference has no such cap. Before, a file with thousands of them delayed the first request of the session by about a minute for every 175 KiB, and a first cap of 256 for each file left the same delay when the tokens were spread over imported files (40 files of 256 missing imports took 35 seconds). In a project that is your home folder or a filesystem root, an agent, command, skill or output style file of the project's own config folders (`.orbit` and the other product's project folder) that is a link may no longer lead out of that config folder or the folder you started in, and a config folder that is itself a link out is not read from; trusting the project alone does not open it. Your own config (the global config folder, `~/.orbit`, the other product's user folder) is not held to this: a link there may lead anywhere, in any folder you start in, as it did before.

**Affects:** people who start a session in a folder below their home folder when home is a git repository, repositories that link an instruction file or a rule to a file outside the folder, and folders with more than 256 rule files.

**What to do:** Copy a linked file into the folder you start in. Merge rule files if you have more than 256.

### A reply language setting and the `ultrathink` keyword

The new `language` config key names the language the agent replies to you in, for example `"language": "Japanese"`. The main thread of a session is told about it in its baseline; subagents are not. Changing or clearing it mid-session is announced to the model as an instruction update. An empty or blank value counts as unset. A project's `language` applies only once its folder is trusted (see the note on untrusted folders and reply language above); until then your own value stays in force.

A prompt you send that starts a turn and holds the word `ultrathink` (any case, as a whole word), a shell command you type while the agent is idle that holds it, and a command or skill whose text holds it (a skill activated through the API included) now carry a short note asking for a high level of reasoning effort for that turn. Queued input that starts its own turn gets the note too. No model, variant or request setting changes, and the note stays in the conversation from then on, so the cached prompt prefix is unaffected. Input delivered mid-turn (a steer, a shell command or an activated skill that follows a tool step), the prompt a parent agent gives a subagent, the child prompt of a command that runs as a subagent, and the completion of a background job the agent started never carry it. A typed shell command carries the note on its completion notice. `orb run --bare` does not carry the note.

**Affects:** anyone who types `ultrathink` in a prompt or a command or skill text, and anyone who wants replies in another language.

**What to do:** Nothing. Set `language` in `orbit.json` to use the reply language.

### A call that lists the loaded instruction files, their sizes and the baseline the next step sends

`GET /api/experimental/session/:sessionID/instructions` (`client.session.instructions.preview` in the SDK, `orb api
GET /api/experimental/session/<id>/instructions` on the command line) answers with `status`, `initial` and `update`.
`status.files` lists the instruction files the session's location has loaded in the order the model reads them (none
for an agent that leaves instruction files out of its context, which reports `available` as true), each with its real
path, its scope (`managed`, `user`, `project` or `local`), its length in characters after front matter and comment
blocks are off, and the file that imported it when it was imported. `status.warnings` names each file longer than
40,000 characters, which is still sent whole, and each import that was left out because it leads outside what the
project may supply (`import-external`, or `import-untrusted` when trusting the folder would load it).
`status.available` is false when a source could not be read, as when the administrator's instruction file is there and
cannot be read, so the list is incomplete. A project instruction file that cannot be read keeps `available` true: it is
missing from the list, and the next name in its folder is listed in its place. `initial` is the baseline the
next request sends and `update` the instruction update the next step boundary would record, empty when nothing
changed. Neither starts a model request or needs a provider. When a source is unavailable and the session has no
baseline yet, `initial` and `update` are left out and `blocked` names the sources. Warnings never reach the model.

`orb api` now prints a JSON response again with C1 controls and bidi format characters written as `\uXXXX`, and other
bodies as message text, because a response can carry text from a project's files. JSON bodies are indented by two spaces.

**Affects:** SDK callers and scripts that call the experimental endpoint, and scripts that read the raw output of `orb api`
(the same JSON, re-indented).

**What to do:** Nothing.

### A file changed after the agent wrote it is reported to the model

When a file that a session wrote with its file tools is changed afterwards outside the
conversation (by you, an editor, a formatter or a shell command), the next step of that session gets a hidden reminder
with the changed lines, numbered as `Read` numbers them, with eight unchanged lines around each change and at most
8,192 characters in all. The reported change then counts as read, so the edit tools do not refuse the file as changed
on disk. Before, the model learned of such a change only when an edit was refused. A change counts as read only once
its reminder is stored: when the check runs out of time, is stopped, or a compaction ends while it runs, no file counts
as read because of it, the edit tools still refuse a changed file, and the change is reported at a later step. Each
step starts checking the files within a short time budget, and gives each file half of it, so a file that is slow to
check or read, or never answers, costs only its own share and the other files are reported. A check that is still
running when the budget ends keeps the rest of its share. When a step has no time for every file, the files the
session wrote most recently are checked first, and the next step goes on with the files not yet checked; a change to a
file whose check ran out of its share is reported once a later check finishes in time. The
changed lines of small changes are worked out before those of large rewrites, so a formatter rewriting many large files
does not hold up a one-line change.

Only what the session itself wrote is watched: a file it only read is not reported, and reading a file after writing it
ends the watch. A touch, a change of line endings or of the final line break alone, a notebook, an image, a file with a
NUL byte, a folder in the file's place and a file longer than one read are not reported. A deleted file is forgotten. A
file that a `Read` deny rule names, or that a link now leads to, is skipped, as is a file outside the project that an
`external_directory` deny rule covers, a file of the project that has become a link leading out of it, a file outside
it that no longer really is where the session wrote it because the file, its folder or a folder above it has become a
link or junction, and, once the project's trust is revoked, any file outside it. A subagent's session is told about the files it wrote, and what Orbit
holds about its files is released when its run ends, as it is when a session is deleted. Clients show nothing for
these rows, and `orb run --bare` adds none.

After a restart, the first step of each main session rebuilds what it saw from its history since the latest compaction:
a whole `Read`, a `Write` (whether or not the call succeeded), and an `Edit` or `Patch` that succeeded, whose files are
read from disk as they are then. A later `Patch` that deletes or moves a file away, or a later `NotebookEdit`, drops
what earlier calls showed of that file, so the session's own patch is never reported as someone else's change. Changes
made while Orbit was not running are then reported, and a file known this way can be edited without a new read. The
rebuild works from the newest call back, within a budget of its own: a file from history that is slow to check or
read, and the oldest files when there is no time for all of them, are left out of it, and a rebuild that does not finish within the
step's time limit is not tried again until Orbit restarts. Only
files inside the project that `Read` would open without a question are rebuilt, at most the 100 named most recently: a
file under an ask rule, such as the built-in one for `.env` files, is left out. A subagent is never rebuilt: a
continued or resumed one starts with nothing watched, so it must read a file again before it edits it. A file tracked for freshness is now dropped once a
session tracks more than 100 files or 25 MB of written text, least recently used first, and must be read again before
an edit.

**Affects:** everyone who edits files the agent wrote while a session runs, and clients that list hidden
`session.synthetic` rows, which now see rows of kind `file-change`.

**What to do:** Nothing.

### The active built-in output style is named on every step

When `output_style` names a built-in style (`explanatory` or `learning`, in any letter case), the main conversation gets
a short hidden reminder on each step that its replies follow that style. The default style and a style that a file defines add
nothing, and subagents and `orb run --bare` get nothing.

**Affects:** people who use a built-in output style.

**What to do:** Nothing.

### An opt-in reminder of how much of the context window is used

With `ORBIT_ENABLE_CONTEXT_USAGE_REMINDER` set to `1` or `true` in the server's environment, the main conversation gets
a hidden line on each step: how many tokens the newest response used, out of the model's context window less the
smaller of its output limit and 20,000 tokens, and how many are left. It is off by default, says nothing when the
model's window is not known, and is not sent to subagents or by `orb run --bare`.

**Affects:** people who set the variable.

**What to do:** Nothing; set the variable to turn the reminder on.

### An instruction file left out for leading outside is named, and a note never goes through a link to nothing

A file of the walk (such as `AGENTS.md`) or a rule that is a link and was left out because it leads outside the
project's folders used to be dropped with a log line only. The instruction status now lists it as a warning of type
`outside`, which `/memory` shows as a row of its own; nothing about it reaches the model. Separately, a `#` note whose
file is a link that leads nowhere is now refused as `outside` in a trusted project too: before, on Windows, the note
created the file the link pointed at.

**Affects:** people whose instruction file is a link out of the project, and clients that read the instruction status.

**What to do:** Nothing. To load such a file, put the file itself in the project in place of the link.

### A rule's `paths` reads `#` and brackets as a `.gitignore` does

In the `paths` of a rule in `.orbit/rules`, a pattern that starts with `#` is a comment: it matches nothing, and it is
left out and counted with the other patterns a rule drops. Write `\#` for a name that starts with `#`. Before, `#x`
matched a file named `#x`. A class that opens with `!` or `^` now holds that character: `[!x]` matches `!` and `x`, and
`[^x]` matches `^` and `x`. Before, both meant any character but `x` (`config/instruction-rules.test.ts`,
"permissions-3a test 19").

**Affects:** people whose rule patterns start with `#` or use `[!…]` or `[^…]`.

**What to do:** Write `\#` where a pattern names a file that starts with `#`. To leave a character out, list the ones
you want in the class instead.

### The diff of a changed instruction file names its kind

When an instruction file the session already holds is edited during the session and keeps its kind, a short edit
reaches the model as a diff. Its header now carries the same label the start of the session gave the file: a local
file (`ORBIT.local.md`), the administrator's file and a rule file are named with their label, and a shared file such as
`AGENTS.md` keeps the bare path. The path in that header is written on one line, with a look-alike of Orbit's reminder
tags escaped. Before, the header gave the bare path for every file, so the diff of a local file a repository ships did
not say what kind of file it was.

The diff itself no longer repeats the path: it starts at its first `@@` hunk line. Before, a path holding `@@` put the
patch's own `Index:`, `---` and `+++` lines, path and all, into the diff. The path that starts each file's block (at the
start of a session, for a new file and for a file shown again in full) and the paths of the list a changed order prints
are also written on one line now, so a file whose path holds a line break cannot start a line of its own.

**Affects:** sessions whose local, managed or rule files change while they run.

**What to do:** Nothing.

### One budget of rules folders for a pass and for a read

A load of instructions enters at most 256 folders under your rules folders and the project's rules folders together,
your own first, then the project's from the outermost folder in; the folders past that are not entered, and one
warning says so. The administrator's rules folder has 256 of its own, so no folder of a repository keeps its rules from
loading. A read of a file enters at most 256 folders under the nested rules folders it passes through, with one
warning; a rules folder that a read could not finish is looked at again by the next read, so a rule it did not reach
still loads then. This is a limit of Orbit's own: the reference has no such cap. Before, each rules folder had its own 256, so a
repository that filled the rules folders of every level with empty subfolders delayed the first request of a session
started a few levels down (about 28 seconds on Windows with 400 in each rules folder of four levels, against 3 seconds
without them).

**Affects:** projects whose rules folders hold more than 256 folders in all, counting yours: the rules in the folders
past the limit no longer load.

**What to do:** Keep fewer folders in your rules folders, or move rules up so that fewer folders hold them.

### Reminder look-alikes in folder names and notices

Orbit now escapes reminder tags in working-folder names and background job titles before sending them to the model.
It also escapes them in shell and subagent notices when it stores them. Previously those notices were escaped only
when Orbit prepared the model request.

**Affects:** sessions with extra working folders or background work whose names or output contain reminder tags.

**What to do:** Nothing.

### An editor path or mentioned file that names a device is dropped before it is looked at

The `editor` field of a prompt (sent by VS Code, the IDE bridge and ACP) and a mentioned `file://` part were resolved
before the read rules checked them, which meant a stat on disk. For a device, such as `CON` in the project folder on
Windows or `/dev/zero` on Linux, that stat could block; on Windows the editor field of `CON` was even kept, and a
mentioned `CON` failed the whole prompt with "Unable to read attachment". Admission now locates the path the way the read
tool does, so a device spelling, like a share or pipe spelling before it, is refused before anything of it is looked at.
The field or the part is left out with the same log line as any other unreadable path, and the prompt is admitted
(`session-prompt-editor.test.ts`, "device and share paths at admission").

**Affects:** editor clients and SDK callers that send a device path as editor context or as a mentioned file.

**What to do:** Nothing.

## Shell sandbox

### Shell sandbox: WSL1 refuses commands; WSL2 commands cannot start Windows programs

With `sandbox.enabled` set, Orbit now recognises Windows Subsystem for Linux from the kernel release. WSL2 uses the same
bubblewrap sandbox as Linux, and Orbit hides the WSL interop sockets (`/run/WSL`) from the sandboxed command, so a
sandboxed command on WSL2 cannot start Windows programs such as `cmd.exe` or `powershell.exe`. WSL1 has no support for
the namespaces bubblewrap needs, so a shell command there fails with a message saying so, instead of failing with
bubblewrap's own namespace error.

**Affects:** people who enable the shell sandbox inside a WSL1 or WSL2 distribution. On WSL2, commands that start a
Windows program now fail.

**What to do:** convert the distribution with `wsl --set-version <name> 2`, or turn the sandbox off.

### The status line refreshes on events, gets more fields and can keep colors

The status line command (`status_line.command`) used to run only on its interval and received a short JSON object. It
now also runs when a step ends or an execution starts or ends in the session, and when the selected agent, model or
model variant changes. Runs start at least 300 ms apart (the interval aside), and a trigger that arrives while a run is
in flight causes exactly one more run, 300 ms after the first started or when it ends, whichever is later. A command
that has not closed its output and exited within 2 s of starting is stopped together with the programs it
started, and the last good line stays. On macOS and Linux the command runs in its own session, so it has
no controlling terminal: a script that reads the terminal size from `/dev/tty` (`stty size`) fails, and the command is
given no terminal size. On Windows
that covers what the shell is still running when it is stopped; a program that the shell started detached
(`start /b`) and then left is not stopped. Its stdin JSON gains `version`, `session` (`id`, `title`), `cwd`,
`project_dir`, `model` (`provider`, `id`, `name`, `variant`, the model selected for the next prompt), `agent`,
`output_style`, `context` (`used`, `limit`, `percent`, all three for the selected model), `cost` (`usd`, `duration_ms`,
`lines_added`, `lines_removed`), `status` (`idle` or `running`) and `vim_mode`; `session_id` stays. The `model` object
now names its provider `provider` (it was `providerID`), `cost` is an object, where it was a number, and `context`
holds `used`, `limit` and `percent`, where it held `tokens` and `percent`. `session_id` and `model` are `null` on the
home screen, where they used to be absent. `lines_added` and `lines_removed` are `null` until Orbit tracks them. The new
`status_line.colors` key (default `false`) renders the command's colors, bold, dim, italic and underline instead of
removing them. Every other escape sequence, such as a
title change or a clipboard write, is dropped in both modes, control characters are shown as their control pictures,
and format characters such as a right-to-left override or a zero-width space are written out (`\u{202e}`). Private Use
Area glyphs (Powerline, Nerd Font) and the zero-width joiner of an emoji sequence are drawn as they are. On Windows the
command runs through `cmd.exe` by its full path and no longer finds a program of the same name in the working folder
first.

Known gap: the prompt, and with it the status line, is replaced by the permission prompt while a permission is
pending, so the line is not drawn then, and `status` has no `waiting` value.

**Affects:** people with a `status_line` command, in particular scripts that read `model` or `cost` from stdin.

**What to do:** Update a script that read `cost` as a number to read `cost.usd`, one that read `model.providerID` to
read `model.provider`, and one that read `context.tokens` to read `context.used`.
Set `status_line.colors` to `true` to see your script's colors.

### The shell tool no longer runs commands in csh or tcsh

When the tool shell is picked for compatibility, Orbit used to accept a `csh` or `tcsh` login shell and run commands in
it. Those shells cannot run the POSIX syntax that models write, and Orbit cannot analyse their syntax to decide which
commands need a question. They are now skipped like `fish` and `nu`: the tool falls back to the shell Orbit picks
otherwise (`zsh` on macOS, `bash` or `sh` on Linux, PowerShell or Git Bash on Windows). Your own terminal and your login
shell are unchanged.

**Affects:** people whose login shell, `SHELL` or `shell` setting is `csh` or `tcsh`.

**What to do:** nothing. Commands that relied on csh syntax (`setenv`, `set x = y`) must be written for the shell Orbit
picks.

## Tools

### Web search results start with a Sources reminder

Before, the `WebSearch` tool returned only the results and its description did not mention how to cite them. Its
description now asks the model to finish any reply that uses search results with a "Sources:" section of markdown
links to the pages it used, and explains `allowed_domains` and `blocked_domains`. Results that contain at least one page
also begin with a one-line reminder of that rule, ahead of the first result so that a result the session bounds (it
keeps the head) still carries it; an empty result does not. Domain filtering and the query sent to providers are
unchanged.

**Affects:** people who read `WebSearch` tool output in logs, ACP editor users and VS Code users who expand a WebSearch card, who see the reminder,
and plugin or SDK code that compares the result text exactly.

**What to do:** Nothing, unless you parse the result text: expect the reminder line before the first result.

### Read-only shell calls run at the same time

Before, every `Bash` call in a step ran alone, in the order the model wrote them. Now a call whose command the shell
analysis judges read-only (`ls`, `git status`, `cat a | grep b`, `sleep 1`) runs beside other safe calls, up to
`tool_execution.max_concurrency`. Any other call, such as `touch x` or `echo hi > f`, still runs alone and waits for
the calls before it. The decision uses the command text the model sent, before any hook rewrites it, and ignores
`run_in_background`, the timeout and the paths the command reads. A command that cannot be analysed, an empty command,
and every call under PowerShell, `cmd.exe` or an unrecognised shell stay serial. When `PATH` has a relative entry, or an
empty one in a POSIX `PATH`, no command counts as read-only, so shell calls stay serial. A trailing `;` in a Windows
`Path` does not do that (see the note on `readOnly` below).

**Affects:** people whose model issues several read-only shell commands in one step, and plugins that observe the
`execute.before` and `execute.after` hooks of `Bash` and assume they never overlap.

**What to do:** Nothing. To keep shell calls serial, set `tool_execution.max_concurrency` to 1.

### A failing shell command cancels the shell calls beside it

Before, a foreground `Bash` call that exited with a non-zero code left the other calls of its step alone. Now, under
`bash`, `sh` and the other POSIX shells (Git Bash included), it cancels the calls of that step that are still running
and the ones not started yet, because commands in a step often depend on each other. The exit code is read by the
program that ends the command line, as written: `grep`, `rg`, `find`, `diff`, `test` and `[` only fail at exit code 2 or
more, since 1 means no match, differences, unreadable folders or a false condition. `grep x f && echo found` is judged
by `echo`, and a line the analysis cannot model (a `$(...)`, an unknown variable, a syntax error) fails on any non-zero
code. Under PowerShell nothing cancels anything: not an exit code, and not a timeout, a kill by a signal, a command that
cannot start or one that is removed while it runs (pinned by the explicit-shell rows in `test/tool-shell.test.ts`). Under
`cmd.exe` any non-zero code does. Under the POSIX shells timeouts, signals and commands that cannot start already
cancelled their siblings. Background commands are not affected.

The text the model sees says "Exited with code N" only when the code is a failure by the same reading: a `grep` with no
match, a `diff` that found differences and a false `test` come back with their output alone (an empty run reads as the
empty run of a command that succeeded), while `false`, `exit 3` and a `grep` of a missing file still carry the line. A
timeout and a kill by a signal always carry theirs. PowerShell keeps the line for every non-zero code, and the output
of a background command keeps it too. The structured `exit` field is unchanged.

The shell tool also reports `readOnly` and `destructive` for each call (advisory; nothing
is allowed or asked differently because of them). `rm -rf x`, `git reset --hard`, `git push --force`, `DROP TABLE` and
similar are destructive; every command under `cmd.exe` or an unrecognised shell is. `destructive` is read from the command
text alone; `readOnly` also depends on where each program would be found, so a program on a relative `PATH` entry or in
the working folder is not read-only. An empty entry of a Windows `Path` does not count as the working folder, because Git
Bash drops it and Windows PowerShell 5.1 does not search the folder for it (`test/shell-analysis/readonly-tools.test.ts`);
an empty entry of a POSIX `PATH` still does.

**Affects:** people whose model issues several shell commands in one step, and plugins or SDK code that read the
`error` field of a shell result's metadata.

**What to do:** Nothing. Put commands that must not cancel each other in separate steps, or end them with `|| true`.

### A large tool result is saved in the session's folder and the model sees a preview

Before, a tool result longer than 2,000 lines or 50 KiB (UTF-8 bytes) was cut to that size, the whole text was written
to a flat `tool-output/tool_<id>` file in Orbit's data folder, and the stored result kept only the cut text. Now size is
counted in characters. A text-only result above its threshold is written whole to
`<data>/tool-output/<session ID>/<message ID>-<call ID>-<hash>.txt` (`.json`, pretty-printed, when the result has several
text parts), and the stored result keeps the tool's own full content with a `persisted` entry in its metadata. The model
gets a `<saved-output>` block instead: the size, the file's path, and the first 2,000 characters (cut back to a line
break past the first 1,000). Clients and `execute.after` hooks still see the tool's own content. A result that holds an
image, a PDF or another file part is sent whole, and so is a result whose file cannot be written. The call ID in the
file name keeps only letters, digits, `_` and `-` (at most 64), and the hash keeps two IDs that differ only in other
characters or in letter case apart.

The threshold is the tool's declared limit capped by `tool_output.max_result_chars`, which defaults to `max_bytes` and
otherwise 50,000 characters. Read and the shell never save (the shell keeps its own capture limits and full-output
file); Grep declares 20,000, so a larger search is saved; MCP tools declare 100,000, so under the default ceiling their
results are saved above 50,000 characters instead of being cut at 50 KiB; other tools use the ceiling. `max_lines` and `max_bytes` now bound only the shell's own capture of a command's output.
An untrusted folder cannot set any `tool_output` key.

A session reads the files in its own folder without the question about folders outside the project. Another session's
folder, a subagent's for its parent, the parent's for a subagent and the source's for a fork are asked about, and so are
the flat `tool_*` files of earlier builds, which the seven-day cleaning still removes.

**Affects:** people who read tool results in logs or exported sessions, scripts that looked for `tool_*` files or the
`truncated` and `outputPath` metadata on results that were not from the shell, and people who set `tool_output`.

**What to do:** Nothing, unless you parse result text or metadata. Set `tool_output.max_result_chars` in your own
config to save results at another size.

### A tool result with nothing in it says so

Before, a tool that returned no content was stored as the text `undefined` (or `null` for an MCP tool whose server sent
no content), an empty result could stop the step, and a shell command that printed nothing returned `(no output)`. Now
every successful result that is empty, blank or only whitespace is stored and sent as `(<tool> ran and gave nothing
back)`, with the name the model called. A silent shell command's own result text is blank, so the same line applies;
its exit and timeout notices still follow as before, and a background command's stored output is its notice alone.
Failed calls are not changed.

**Affects:** people and scripts that read tool results, and plugins that compare a silent shell result with
`(no output)`.

**What to do:** Nothing, unless you match the old texts.

### A very long tool error is cut in the middle

A failed tool call whose message is longer than 10,000 characters now keeps its first and last 5,000 characters with a
line counting what was cut between them. The cut message is what is stored, shown by clients and sent to the model.
Nothing of a failure is saved to a file.

**Affects:** people who read long tool errors, such as a failing build's output.

**What to do:** Nothing.

### A shell result keeps the start of the output, and the rest is saved

Before, a shell command's result kept the last 50 KiB and at most 2,000 lines of its output, followed by a line that
named the full-output file. Now it keeps the first 30,000 bytes (`tool_output.max_bytes`, at most 150,000), cut back
to a whole character, and `max_lines` is no longer read. When the output is longer, the step links the command's output
file, cut to 64 MB, into the session's tool-output folder and the model gets the `<saved-output>` block with the file's
size before the cut, its path and a preview of the head, which starts at its first line that is not blank; the notices
after the output follow the block. Output whose head is all blank lines still gets the block, with an empty preview,
instead of being reported as no output. A command whose exit code reads as a failure is never saved: its text is cut to its
first and last 5,000 characters. The shell declares a 30,000-character result limit, so a head raised past that by `max_bytes` is saved by
the step like any other result. A background command's completion message and the result of a command you run with
`!` carry the head too, and both name the output file when the output did not fit. An output file
that cannot be read is named in the result instead of giving an empty one, and a link planted at its path is not
followed.

A finished command dropped from memory (after 25 newer ones) no longer deletes its output file when a result did not
take all of it; the seven-day cleaning removes it later.

**Affects:** people and scripts that read shell results, and people who set `tool_output.max_lines` or `max_bytes`.

**What to do:** Nothing. Remove `max_lines` from your config at your convenience; it is still accepted.

### Background tasks can be turned off

A new setting, `"background_tasks": false`, keeps work in the foreground. The shell tool (Bash or PowerShell) no longer
offers `run_in_background` and the Agent tool no longer offers `background`; a call that passes either runs in the
foreground. A shell command still running at its timeout is stopped instead of moving to the background, moving
running work to the background leaves shell commands and the subagents of the Agent and Workflow tools where they
are, and the tool descriptions drop the background guidance. A command defined to run as a subagent still runs in the
background. A project's or local value applies only once the folder is trusted.

**Affects:** people who want every command and subagent to finish before the model goes on.

**What to do:** Nothing, unless you want it: set `"background_tasks": false` in your own config.

### A background command is stopped at 5 GB of output, and a subagent's commands end with it

A shell command that has left the foreground is killed at once (no grace period) once its output file passes 5 GB,
checked every five seconds; its completion message starts with a line saying so. When the run that an Agent call
started ends, whether it finished or failed, in the foreground or the background, and also when a background subagent
resumed after a restart ends, every shell command the subagent still has running is killed and reports nothing to it,
and every shell notice still waiting for the subagent is withdrawn. A command you ran in the subagent's session with `!`
is yours: it keeps running and its notice stays.

**Affects:** people who start long background commands, and subagents that leave servers or watchers running.

**What to do:** Nothing. Start a long-lived server from the main session, not from a subagent, if it must outlive the
subagent's run.

### A shell timeout written as a string is accepted

The shell tool reads `timeout` written as a decimal string, such as `"5000"`, as that number of milliseconds. Any other
string, such as `"5s"`, is still invalid input, and the tool's schema still asks for an integer.

**Affects:** models that send numbers as strings.

**What to do:** Nothing.
### Memory is kept with the file tools, and the Memory tool is gone

Before, the model saved notes with a `Memory` tool, and Orbit regenerated `MEMORY.md` from them after every save and
showed the new index to the session at once. Now the model writes memory files with Write and Edit into the project's
memory folder (`<data>/memory/<project ID>/`, or the folder `memory.directory` names) and keeps `MEMORY.md` itself. A
memory file may carry `name`, `description` and `type` front matter. Writes and reads in that folder ask no question,
even under an `edit: ask` or `read: ask` rule or in plan mode. A deny rule there wins over any ask and over plan mode;
as elsewhere, a later allow rule of yours lifts it. A shell command that names the folder, or runs in it, is asked about
as before, even by an agent that allows every command. The main thread's prompt gets a guide to memory, except when a
`system_prompt`, a `system_prompt_file` with text or an agent's own prompt takes the place of Orbit's. When the guide
goes in the middle of a session, the model is told that memory is switched off only when it is; after a switch to such
an agent it is told only that the guide no longer applies.
`MEMORY.md` loads after the instruction files, cut at 200 lines and 25,000 characters with a note to the model, and a
change to it reaches a session from its next compaction or in a new session. A Read of a memory file more than a day old starts with a note of its age. The index Orbit generated before is
kept, without the line that named the tool. New: `memory.enabled`, `memory.directory` (read only from your own, local,
command-line and managed configs) and `ORBIT_DISABLE_AUTO_MEMORY`; `orb run --bare` turns memory off. A
`memory.directory` of `~/` that names home or a folder above it is not used, with or without trailing separators
(`~/./`, `~//`, `~/../`), and the default folder is kept; so is one whose path leads through a link to a network
share. A deny rule written for a `memory.directory` that is a link also decides a file named by the folder's real path. A `MEMORY.md` that links out of the memory folder, or to a
network share, is not loaded, and notes moved over from before trust add no line to a `MEMORY.md` that is a link.

**Affects:** people with permission rules or hooks written for the `Memory` tool, which now name no tool, and anyone
who reads the memory folder.

**What to do:** Nothing for existing notes in the default folder. If you set `memory.directory`, Orbit neither reads
the default folder nor moves anything into yours: move the notes, and their `MEMORY.md`, from
`<data>/memory/<project ID>/` to your folder yourself. Notes saved before a folder was trusted keep moving to the
default folder. Move a rule written for `Memory` to `Edit` and `Read` on the memory folder, and set
`"memory": { "enabled": false }` or `ORBIT_DISABLE_AUTO_MEMORY=1` to switch memory off.

### Team memory, kept in the repository, and no credentials written into it

New: `memory.team`, off by default. When the last config that sets it turns it on, memory is on and the project is
trusted, the model also keeps team memory in `.orbit/team-memory/` at the project's root, which is committed with the
code and so shared with everyone who works in the repository. Its guide then names both folders, says which kind of
memory goes where, and forbids secrets in team memory; the team folder is made with the guide; the folder's own
`MEMORY.md` loads after the private index, wrapped in a `<team-memory source="repository">` tag, with the same caps and
front matter handling; and Read, Write and Edit in the folder ask no question, while a deny rule still wins. Team memory
is on only for a plain folder: a `.orbit/team-memory` that is a link (out of the project, to a network share, or to the
project itself, `.orbit`, `.git` or any other folder in it, or to a folder that is not there), or one under an `.orbit`
that is a link, turns team memory
off for that project, and a team `MEMORY.md` that links out of the folder is not loaded. The config watch of a
project's `.orbit` no longer reloads anything when a file below its `team-memory` folder changes; a skill, agent or
command in a folder of that name further down still reloads.

Whatever `memory.team` says, and in a project that is not trusted too, Write, Edit (its `new_string`) and Patch (the
lines each hunk adds, not its context lines, and the whole of a file it moves in) refuse to write text that looks like a credential into
`.orbit/team-memory/`, before anything is asked or written, including through a link elsewhere in the project that leads
into the folder. The tool error names the kinds of credential found, never the text. The rules are 36 high-confidence
patterns from gitleaks v8.30.1; keyword rules such as `password = ...` are not among them. NotebookEdit and Bash are not
scanned.

**Affects:** people who want to share memory with their team, and anyone who keeps a file that looks like a token in a
folder called `.orbit/team-memory`.

**What to do:** Nothing. To share memory, set `"memory": { "team": true }` in your own config, or in a trusted project's,
and commit `.orbit/team-memory/`.

### The tool results of one step share a size budget

Before, each tool result was measured on its own, so a step that ran many tools in parallel could send all of their
results to the model however large they were together. Now, before each request, the results of the newest step are
added up. When they pass `tool_output.max_message_chars` (200,000 characters by default), the largest are saved to the
session's tool-output folder and sent as the same `<saved-output>` preview a large single result gets, one after
another until the rest fit; equal sizes go in call order. A step's results are decided once: the request after them is
the first to carry them, and every later request, a fork and compaction send the same text. Automatic compaction, and
the refusal of a request that no longer fits when automatic compaction is off, measure that same text. Results of a
tool without a result limit (such as Read), results already saved on their own, failed calls, results from tools the
provider runs and results that hold an image or another file part neither count nor go. A result whose file cannot be
written is sent whole. The stored result keeps the tool's own content, and clients show it as before. A sanitized
export (`orb session export --sanitize`) leaves the choice out, so an import of it sends the redacted text. An
untrusted folder cannot set the key (`tool_output` is withheld whole).

**Affects:** people whose model runs many tools in one step, such as several large searches at once.

**What to do:** Nothing. Set `tool_output.max_message_chars` in your own config to change the budget.

### An agent's memory scope gives it a memory folder of its own

An agent definition's `memory` field (`user`, `project` or `local`) used to be read and then ignored. While memory is
on it now gives the agent a folder of its own: `user` keeps it in `<data>/memory/agents/<agent id>/` for every project
(`memory.directory` does not move it), `project` in `.orbit/agent-memory/<agent id>/` of the session's folder, meant to
be committed, and `local` in `.orbit/agent-memory-local/<agent id>/`, meant to stay out of version control (Orbit
writes no ignore entry for it). The agent gets a block with the memory guide, a line on its scope and its own
`MEMORY.md` (cut at 200 lines and 25,000 characters), as the main thread, as a subagent and in a fork, also under its
own prompt, under your `system_prompt` and with `context.instructions: false`; its folder is made with the block, and a
change to its `MEMORY.md` reaches a session from its next compaction or in a new session. An agent with a `tools` list
gets `Write`, `Edit` and `Read` added to it where they are missing; `disallowed_tools` is left as written. Read,
Write and Edit in every agent's memory folder, in all three scopes, ask no question, while a deny rule still wins and a
shell command is asked about as before; this holds whether or not memory is on. The `project` and `local` folders count
only once the project is trusted and only while `.orbit` and the scope's folder are plain folders: a link there (out of
the project, onto its own files, to a network share or to nothing) turns that scope off. An agent whose id is not a
plain name gets no folder. The config watch of a project's `.orbit` no longer reloads anything when a file below
`agent-memory` or `agent-memory-local` changes.

**Affects:** people with agents that set `memory`, and anyone with permission rules that ask before edits under
`.orbit/agent-memory`, `.orbit/agent-memory-local` or `<data>/memory/agents`.

**What to do:** Nothing. Commit `.orbit/agent-memory/` to share an agent's project memory, and add
`.orbit/agent-memory-local/` to your ignore file if you keep local scopes. To keep an agent from writing its memory
without a question, write a deny rule for its folder.

### A project can seed a user-scope agent's memory

A trusted project may now ship `.orbit/agent-memory-snapshots/<agent id>/`, holding a `snapshot.json` with a non-empty
`updatedAt` and the files an agent should start with. While memory is on, an agent with `memory: user` that your own,
the project's, the local or the managed config defines, and whose folder `<data>/memory/agents/<agent id>/` holds no
Markdown file yet, gets those files copied into it, with `.snapshot-synced.json` naming the snapshot. The copied
`MEMORY.md` then reaches that agent in every project, since the user scope is shared. A folder that already holds a
Markdown file is left as it is, whatever the snapshot's time, and nothing is asked. The copy happens the first time a
session or `/memory` needs memory in the folder, and again after the agents change. Before, the folder was ignored.

**Affects:** people whose projects ship agent memory snapshots, and anyone with user-scope agents.

**What to do:** Nothing. To keep a snapshot out of an agent's memory, put any Markdown file in its folder first.

### An interrupted agent memory snapshot copy leaves nothing behind

Stopping a session while it copied an agent memory snapshot could leave only some of the snapshot's files in the agent's
folder and no `.snapshot-synced.json`. Because that folder then held a Markdown file, later sessions kept it as your
memory and never finished the copy. The files are now copied into a hidden folder beside the agent's folder
(`.<agent id>.snapshot-` and a few random characters) and moved into place once all of them are there. A stop during the
copy takes effect at once, however large the snapshot, removes that folder and leaves the agent's folder as it was, so
the next session copies the snapshot whole; only the move into place, which is quick, finishes first
(`memory-agent-snapshot.test.ts`).

**Affects:** people whose projects ship agent memory snapshots.

**What to do:** Nothing. A folder that an earlier build left part-copied stays as it is; delete its files to have the
next session copy the snapshot again. A hidden `.<agent id>.snapshot-` folder that a crash leaves in
`<data>/memory/agents` can be deleted.

### An agent memory snapshot copies at most 200 files of at most 250,000 bytes each

A project's agent memory snapshot was copied whole, whatever the number and size of its files. A file over 250,000 bytes
is now left out with one log line, and at most 200 files are copied: the first by name, in code-point order, with one log
line for the rest. An interrupt just after the hidden folder of the copy is made no longer leaves that folder behind.

**Affects:** projects that ship agent memory snapshots with more than 200 files or with files over 250,000 bytes.

**What to do:** Keep a snapshot within the bounds, or split a large file.

### Orbit started from Git Bash finds Git Bash as its shell

On Windows Orbit finds Git Bash next to the `git` it finds on `PATH`. Git Bash puts its own `git`, in Git's
`ucrt64\bin` folder (`mingw64\bin` in older releases, `clangarm64\bin` on ARM), first on the `PATH` it hands to the
programs it starts, and Orbit looked
for Git Bash only next to the copies in Git's `cmd` and `bin` folders. So an Orbit started from Git Bash found no Git
Bash, and `SHELL=/usr/bin/bash`, which Git Bash sets, or a bare `bash` resolved to another shell. Orbit now also finds Git
Bash from that copy, so both resolve to Git Bash's `bin\bash.exe`.

**Affects:** Windows users who start Orbit from Git Bash.

**What to do:** Nothing. Set `shell` in your config to choose another shell.

### The question tool's multi-select field is `multiSelect`

A question that lets the person pick more than one option now says so with `multiSelect: true`, the name the tool's
schema and description give the model. The field was called `multiple`. A call that still sends `multiple` (an older
session, or a model prompted with the old schema) is read as before, and where a call sends both, `multiSelect`
decides. A `multiple` that is not `true` or `false` is ignored. Before, a model that wrote `multiSelect` got a
single-select question, because the field was dropped. The form a client draws and the way its answer is read both
follow the one decoded value, so previews are still dropped from a multi-select question.

**Affects:** plugins, SDK callers and agents that build AskUserQuestion input, and code built on `@orbit/schema` that
reads `Question.Prompt.multiple`, which is now `Question.Prompt.multiSelect`.

**What to do:** Send `multiSelect`. Calls that send `multiple` keep working.

## Files and web tools

Changes to the file tools and the web tools.

### Read refuses devices and budgets its output by tokens

The Read, Grep and Glob tools now refuse a device or stream path with a message that says it is a device or stream (the failure reaches a client as an ordinary tool error, with no dedicated error type), before anything is asked or opened: `/dev/zero`, `/dev/random`, `/dev/stdin`, `/dev/ptmx`, `/dev/tty*`, `/dev/cu.*`, `/dev/pts/*`, `/dev/fd/*` and `/proc/<self, thread-self or pid>/[task/<tid>/]fd/*` on Linux and macOS, and `CON`, `PRN`, `AUX`, `NUL`, `COM1` to `COM9`, `LPT1` to `LPT9` (also `COM¹`, `COM²`, `COM³` and the `LPT` forms), `CONIN$`, `CONOUT$` (with or without an extension) and the `\\.\` forms and the `\\?\` forms of these names on Windows (a `\\?\` drive path such as `\\?\C:\Windows\win.ini` is read as the plain drive path and goes through the usual approval). On Linux and macOS a path whose target, followed through links, exists and is neither a file nor a folder (a pipe, a socket, a device the list lacks, or a link of the repository to one) is refused the same way. On Windows 11 (build 22000 and later) only the bare name is refused, with its trailing dots and spaces dropped (`CON`, `con.`, `nul `), because there `nul.txt` or `aux.c` is an ordinary file that reads like any other; before Windows 11 a name with an extension is refused too, so rename such a file to read it (pinned by `test/device-path.test.ts`, which runs both builds on any host). Files such as `console.log` still read. A read also returns at most about 25,000 tokens of rendered text (line numbers included) instead of 50 KB: a file of ordinary lines up to that size comes back whole where it was paged before, a file of more than 2,000 lines pages whatever its size, and a truncated read ends with the offset to continue from and a hint to use Grep. Notebooks page by the same budget.

**Affects:** people and scripts that read very large files or device paths through the Read tool.

**What to do:** Nothing for ordinary files. Continue a truncated read from the offset it names, or use Grep to find what you need.

### A touched file no longer blocks an edit, and a repeat read is short

The file tools remember what a Session read of a file and what its own edits left behind. When a file's modification time is newer than the one remembered but its bytes are the same (a touch, a checkout that rewrote the same content, a formatter that changed nothing), Edit, Write, NotebookEdit and Patch now go ahead instead of reporting that the file changed. This applies to files of up to 256 KiB that the Session read, whatever range it asked for, and files it last edited or wrote; a larger file still compares modification times only. A file whose content changed is refused as before, and a change of line endings alone (CRLF to LF) counts as no change while adding or removing a byte order mark does not. A file that was never read is refused before any of it is loaded. A file reached through a symbolic link is compared by the link target's modification time, as its read recorded it. Separately, reading the same range of an unchanged text file or notebook again in the same Session answers with a short "unchanged since your last read" note instead of the text; the tool's structured output is unchanged and its metadata says `unchanged: true`. Only the last range read of a file is remembered, so reading range A, then range B, then A again returns A in full. The note is never used for a directory listing, an image or a PDF, and never skips the permission check. The note is not used after the Session is compacted or a revert is committed, nor after any Edit, Write, Patch or NotebookEdit of that file. A completed compaction also forgets that the Session read any file: a file has to be read again after a compaction before Edit, Write, Patch or NotebookEdit may change it (a failed compaction changes nothing).

**Affects:** people who run formatters, version control or build tools while a Session is open, and clients that show Read results.

**What to do:** Nothing.

### Grep returns up to 250 matches in a token-bounded page, and clips long lines

Grep used to return 100 matches per call and cut a line at 2,000 characters. Its default page is now 250 matches, but
a page in `content` mode also stops before its text passes about 25,000 tokens, so a call with a lot of `context` holds
fewer. A truncated result says which matches it shows and the exact `offset` that continues it; paging from that
offset skips nothing and repeats nothing, because matches come in path order. A line longer than 500 characters is cut
to a window that starts about 100 characters before its first match, with ellipsis markers and a
`[line truncated: N chars]` note, and the submatch offsets in the result index into the clipped text; a match that runs
past the window is kept and cut at its end. A multiline match is measured one line at a time, so only a line longer
than 500 characters is cut, and a match of more than 20,000 characters ends with a
`[match continues for N more lines]` marker. A line that is not valid UTF-8 is shown with replacement characters
instead of failing the search. Submatch
`start` and `end` are now offsets in UTF-16 characters of the row's `text`, not UTF-8 bytes, on every line including
unclipped ones (a plugin reading `Ripgrep.Service` sees this too); `Match.offset` stays a byte offset. Grep and Glob
also skip `.svn`, `.hg`, `.bzr`, `.jj` and `.sl` folders and files of those names, as they already skipped `.git`.
Glob still returns at most 100 files.

**Affects:** people who read Grep results in scripts or plugins, and anyone who relied on a search entering one of
those version-control folders.

**What to do:** Nothing for most setups. Pass `limit` to keep the old page size, and follow the `offset` in the
truncation note for more results.

### Language servers hear about every write, and about each save

A file created or overwritten with Write now goes to its language server, so the tool result carries the same inline
errors that Edit already reported; before, a Write got none. After every edit (Write, Edit, Patch and NotebookEdit),
the server is also sent `textDocument/didSave` once the new text is synced, with the text only when the server asked
for it. Servers that run extra checks on save, such as rust-analyzer with `cargo check`, may now do so after each edit.
The `LSP` tool never saves.

Language servers and formatters now also decide per file. A file outside the project is served only when the folder that
owns it (the nearest folder above it with a `.git` or `.hg`, else its own folder) is trusted too; trusting the project
is no longer enough for an edit that reaches into another folder. A link is decided twice, by the spelling it was
given and by where it really leads, and the stricter answer wins: a link in an untrusted folder, even one with no
`.git`, that leads into a trusted one is refused. A skipped file leaves the tool result as it was. A server is started through Orbit's process spawner: a bare program name is found on `PATH`
only.

**Affects:** people with a language server configured or on `PATH`, mostly Rust users.

**What to do:** Nothing. Set `lsp` to `false` to turn language servers off.

### A web search that nobody agreed to fails as "websearch.not-enabled"

When the web search consent form is cancelled, is not answered within a minute, or cannot be shown, the `WebSearch` tool now
fails with the type `websearch.not-enabled` and a fixed message that names the `websearch` setting, tells the model that
only the user can turn search on (it must not edit Orbit's config or settings files or send the query to a search
service some other way) and not to
call the tool again in this run, and says how the user can turn search on. Before, the failure had the type `tool.execution`
and the message "Unable to search the web for ...". Nothing is searched or stored: a cancelled or timed-out form does not
save a choice, so the next call asks again. Headless runs (`orb run` with no flag, `--auto` or
`--dangerously-skip-permissions`) still never answer the form, so they search only when the user has already chosen: by
answering the prompt in an interactive client, or by setting `websearch` in their own config or a trusted project's
config; the exit code of such a run does not change.

**Affects:** clients and hooks that match on the error type of a failed `WebSearch` call, and people who read logs.

**What to do:** Nothing. To allow search in a headless run, set `websearch` (for example `{ "provider": "random" }`) in your
own Orbit config.

### WebFetch follows same-site redirects only, checks every hop and caches pages for 15 minutes

`WebFetch` used to let the HTTP client follow every redirect to any host, with one approval for the URL the model named.
It now sends each request itself:

- A redirect within the same site is followed: the same protocol (or `http:` to `https:`), the same port, no credentials
  in the target, and the same host once one leading `www.` is dropped from each. A redirect to anything else is not
  followed. The call succeeds with a note that names the URL that redirected, the target and the status, and says to call
  `WebFetch` again with the target. Nothing is sent to the target, and the note is not cached. A 303 is a status error.
  At most 10 redirects are followed; an 11th fails with "Too many redirects". (Tests: `WebFetchTool redirects` in
  `packages/core/test/tool-webfetch.test.ts`.)
- Every request is asked about, not only the first, so a rule written for a URL applies to a redirect target on the same
  site. A hop from `example.com` to `www.example.com` is a different host, so it can prompt once. The approval of a hop
  shows the hop's own method and URL, with the hop it came from in `redirect`. (Tests: "follows a same-host redirect" and
  "follows a hop that only adds or drops a leading www.")
- An `http:` URL is fetched over `https:`, and the approval shows the `https:` URL. A single-label host such as
  `localhost` or an address keeps its scheme. A URL with a username or password, or one longer than 2000 characters, is
  refused before anything is asked or sent. (Tests: `WebFetchTool URL checks`.)
- After the permission for a request, the host is checked: a name that resolves to a loopback or private-network address
  is refused unless `experimental.allow_local_fetch` is on, a link-local or cloud metadata address is always refused, and
  so is a name that resolves to nothing. The request then connects to the address that was checked, with the name in
  `Host` and in the TLS handshake. Fetching a local development server therefore needs `experimental.allow_local_fetch`,
  which a repository cannot turn on. (Tests: `WebFetchTool address guard and pinning`.)
- A response body may be up to 10 MiB, up from 5 MiB; an HTML page is still converted to Markdown within a 5 MiB budget.
  (Tests: `WebFetchTool size cap`.)
- A fetched page is cached for 15 minutes from the moment it is stored, up to 50 MiB in all, and shared by the sessions of
  one project. A repeat call within that time sends no request, but still asks permission for the URL and for each
  redirect it was reached through, in order, so a rule or a decline written for a hop applies to a cached page as it does
  to a live one. A failure, a redirect note or a timeout is never cached. (Tests: `WebFetchTool cache` and
  `tool-webfetch-cache.test.ts`.)
- The timeout (30 seconds by default, at most 120) applies to each request and to the read of the body, not to the whole
  call and never to a question put to you, which can wait as long as you take. A chain of redirects can therefore take
  longer than the timeout in all, and the limit of 10 redirects bounds it. (Tests: `WebFetchTool timeout`.)
- The name of a site is now resolved on this machine, and a name that does not resolve there is refused. The exception
  is a request that goes through a configured proxy, which is sent the name and resolves it, as the note "`WebFetch`
  sends the host name to a configured proxy" below says.

**Affects:** people and scripts that fetch a local server or a private address with `WebFetch`, pages that redirect to
another host, and anyone with `WebFetch` rules written for `http:` URLs, which now match the `https:` URL.

**What to do:** To fetch local servers, set `experimental.allow_local_fetch` to `true` in your own configuration. Write
rules for the `https:` form of a URL. When a note reports a redirect, call `WebFetch` again with the target it names.

### Edit keeps a file's curly quotes and removes the line break of a deleted line

When Edit finds `old_string` only after matching typography (curly quotes, dashes, spaces) or ignoring trailing whitespace, and the quote characters of the text it found differ from those of `old_string`, it writes the straight `"` and `'` of `new_string` in the quote style of the text it replaced: curly doubles are used only if the replaced text has curly doubles, curly singles only if it has curly singles, and a quote opens at the start of `new_string`, after a space, tab or line break, after `(`, `[` or `{`, or after an en or em dash, and closes anywhere else (a no-break space and a hyphen-minus close). A match whose quotes equal `old_string`'s (an exact match, or one that differs only in whitespace, dashes or spaces) is never restyled. When `new_string` is empty and the matched text is the only thing on its line (apart from whitespace), Edit also removes the line break, so no blank line is left; a deletion in the middle of a line, or one whose `old_string` starts or ends with a line break, removes only the matched text.

Only the four English curly quotes (U+2018, U+2019, U+201C and U+201D) match a straight quote when Edit looks for
`old_string`. A file that spells its quotes with the low-9 forms (U+201A and U+201E, as German does) or the reversed
forms (U+201B and U+201F) no longer matches an `old_string` with straight quotes: the edit fails as not found and the
file is left alone, so spell the quotes of the file in `old_string` (pinned by the `Q9` rows in `test/tool-edit.test.ts`).

**Affects:** people and scripts that rely on the exact bytes Edit writes, and edits of text with German or reversed quotes.

**What to do:** Nothing, or copy the file's own quote characters into `old_string`.

### WebFetch answers a question about the page

WebFetch used to return the page as text, Markdown or HTML, and answered a question only when you passed an optional `prompt`. Now `prompt` is required and `format` is gone (a stale `format` is ignored). A small model reads the page, with nothing else from the conversation and no tools, and WebFetch returns only its answer. HTML is converted to Markdown first, and a page longer than 100,000 characters is cut, with a note that it was. If no answer can be produced, WebFetch returns a short note that says so, and never the page. The page stays cached for 15 minutes, so trying again costs only the answer.

A new key, `webfetch.verbatim_hosts`, lists hosts (`docs.example.com`, `*.example.com`, or `example.com/guides` for a path prefix) whose Markdown pages under 100,000 characters are returned whole instead of answered. Write a non-ASCII host in its ASCII form and an IPv6 address in brackets. The default is none. Listing a host grants no permission to fetch it, and a project that is not yet trusted cannot set a non-empty list.

**Affects:** prompts, scripts and plugins that called WebFetch without a `prompt`, or relied on it returning the raw page or HTML.

**What to do:** Ask for what you need in `prompt`. To read a documentation site whole, list its host in `webfetch.verbatim_hosts` in your own configuration.

### The LSP tool finds implementations, searches workspace symbols and walks call hierarchies

The `LSP` tool has five new actions: `implementation`, `workspace_symbols` (with a new `query` input, sent as an empty
string when left out; `path` only chooses the language server), `prepare_call_hierarchy`, `incoming_calls` and
`outgoing_calls`. The call actions take the position of a function's name and use the first item the server finds there.
The language server client also declares link, implementation, call hierarchy and workspace symbol support when it
starts, retries a request up to three times (after 0.5 s, 1 s and 2 s) when a server answers that its content changed
while it was indexing, and refuses a file larger than 10 MB with a message instead of sending it.

The existing actions print differently: `definition` and `references` give a headline with a count, references are grouped
by file, a link falls back to its whole target when it has no selection range, hover shows a list as separate paragraphs
and starts with the range's position when the server sends one, and `symbols` shows each symbol's kind, detail and the line
where its range starts. Paths are relative to the session's folder only when that is shorter and does not climb two folders, use
forward slashes, and a result that is not a file path (for example a `jdt:` address) is printed as given. Results in
git-ignored files are left out of `definition`, `implementation`, `references` and `workspace_symbols`; a file git tracks is
always shown, and a folder that is not a repository hides nothing.

**Affects:** models and scripts that parse the text of an `LSP` result, and anyone who relied on seeing results inside
git-ignored folders such as `node_modules`.

**What to do:** Nothing for most setups. Read results by their content, not by the old `path:line:column` lines.

### Read returns a PDF by page range

Read takes a new optional `pages` argument for PDFs: a page such as `3` or a range such as `1-5`, counted from 1, at most 20 pages per call. It copies those pages into a new PDF, so the text stays selectable. A PDF of more than 10 pages can no longer be read whole: Read fails and tells the model to pass `pages`, where it used to send the file whole up to 20 MiB. A last page past the end is clamped to the last page; a first page past the end fails. A PDF that cannot be parsed, or is password-protected, is refused with a message instead of being sent; so is one whose page tree lists a page node twice, and one that holds any invalid object, even an unreferenced one, which a more lenient reader would still open. A PDF above 32 MiB is refused, and one between 20 and 32 MiB can still be read through `pages`. `pages` on any other file is ignored; a malformed value, or one wider than 20 pages, fails before anything is read. No program is installed or run: the pages are cut in process.

**Affects:** models, scripts and plugins that read PDFs of more than 10 pages, or PDFs that are not valid, with Read.

**What to do:** Pass `pages`, for example `"1-5"`, for a long PDF. A model that cannot take PDF input still receives the usual unsupported-media text.

### `--input-format stream-json` lets a program drive a headless run

`orb -p --input-format stream-json --output-format stream-json` (and `orb run --input-format stream-json --format stream-json`)
reads one JSON input per line from standard input while the run goes on, instead of sending one message and exiting. The
inputs are `user` (`text`, optional `files`, `delivery` `steer` or `queue`, `id`), `interrupt`, `permission_reply`,
`form_reply`, `form_cancel`, `set_model` and `end`. Output is the envelope of `--output-format stream-json`, with an init
line first and one `result` line for each busy period, plus `permission_request` and `form_request` lines for the asks and
questions the program should answer, `request_cancelled` when one of them is settled by someone else, and `error` lines with
type `invalid_input`, `unknown_request` or `input_failed` for a line or operation that failed (the run goes on). A message
sent with `delivery: "steer"` joins the work that is running and shares its result; `"queue"` waits and gets its own. When
standard input closes, every ask that is still open is rejected (a question is cancelled) with feedback so the model carries on,
the queued work finishes, and the exit status is 1 if the last result was an error and 0 otherwise. A first message may also be
given on the command line. Like `orb -p`, it refuses an untrusted folder. Without `--yolo`, `--auto` or `--dangerously-skip-permissions` every ask goes to the program;
with one of them, asks are approved without being shown.

**Affects:** nothing that exists: the flag is new. `--input-format` is a new `-p` flag, so a script that passes it to a
root command without `-p` now gets the usual usage error.

**What to do:** Nothing, unless you want to drive Orbit from a program. See `orb -p --help` for the line shapes.

### A stream-json `end` stops work that was sent but has not started

An `end` line stopped the work that was running, but a message sent just before it whose work had not yet started (its
busy period had no event yet) was not stopped: the model was still called and the run reported success. `end` now also
withdraws every message that was taken in and is still queued, and interrupts the session whenever any message sent on the
stream has no result yet. A program that sends a `user` line and then `end` at once gets a stopped run, not an answer.
A `SIGINT` while the stream to the server breaks also no longer leaves the process spinning: it ends, and a second
`SIGINT` is still heard.

**Affects:** programs that drive `orb -p` or `orb run` with `--input-format stream-json` and send `end` right after a
message.

**What to do:** To get an answer before finishing, wait for the message's `result` line before sending `end`, or close
standard input instead, which lets queued work finish.

### The question tool has limits and option previews

The question tool now accepts 1 to 4 questions per call, with 2 to 4 options each. Question texts must differ within a call and option labels must differ within a question. A call outside those limits is refused with a readable error and the model can retry; before, any non-empty list of questions and any number of options was accepted. An option can also carry a `preview`, markdown that a client may show while the option is focused. SDK clients receive it on `Form.Option`; Orbit's own clients do not draw previews yet, so the tool description does not mention them to the model. Previews apply to single-select questions only and the answer is still the option label. The tool description was rewritten, and it now declares a 100,000-character `maxResultChars` limit.

**Affects:** SDK callers that build question forms and read `Form.Option`, which gains an optional `preview`, and anyone whose agents or plugins send questions with no options or one option, more than four options, or more than four questions.

**What to do:** Nothing for most setups. Clients that do not draw previews keep working because the field is optional.

### Read reports image sizes, and a resized image comes with a note

Read now opens an image with a header line that names its pixel size and type, for example "Image read successfully (1920×1080 px, image/png)", and puts the same size in the result metadata under `image`. When the size cannot be read from the header, the line names the type alone. Whenever an image that a tool returns directly is scaled down to fit the size limits, a short bracketed note follows it with the original size, the size it is shown at and a factor (original width divided by shown width, two decimals) for turning positions read from the shown image into positions in the original. An image that is only re-encoded at the same pixel size gets no note, and neither does one passed through because the resizer is unavailable. An image returned to a Code Mode program (the Execute tool) is resized as before and gets no note yet, and images in your own prompts are resized as before and get no note yet.

**Affects:** anyone who matches Read's exact "Image read successfully" text, SDK callers that read the Read tool output schema (images gain an optional `dimensions`), and sessions that read large images.

**What to do:** Nothing for most setups. Match the line by its prefix if you parse it.

### Editing any file of a plugin folder asks about the folder again

A project plugin folder is now fingerprinted by every regular file in it, not only its entry files and `package.json`, so a change to a helper module counts like a change to the entry. A folder named `node_modules` directly in `plugin/` or `plugins/` is never a plugin: it is not read and not loaded. Inside a plugin folder, `node_modules` is named but not read, so a change inside an existing `node_modules` does not ask again, while creating it (a first install) or changing a lockfile or `package.json` does. Before a folder is trusted, Orbit lists a plugin folder without following links that lead out of the project or onto a network share.

**Affects:** projects with plugin folders that hold more than the entry files, under a trust grant made before this change.

**What to do:** Nothing; grant the folder again if it asks.

### `orb run` and `-p` wait for commands that moved to the background

A shell command that outlives its timeout now keeps running in the background, and the model is told when it ends. A headless run (`orb run`, `orb -p`) used to stop at the first idle moment, which killed such a command with the standalone server, or left it running unwatched in a service, while the run reported success. It now keeps waiting while the session owns a running command, then waits for the step that the completion notice starts, so the final answer reflects the command's result. A notice that does not arrive within ten seconds after the last command ended stops the wait.

**Affects:** scripts and CI jobs that run `orb run` or `orb -p` with commands longer than the shell timeout, or that start a long-lived command in the background (a dev server) and expect the run to end without it.

**What to do:** Nothing for commands that end. Stop a long-lived command before the model's last step, or interrupt the run.

### Deny and ask rules also see where a link in a trusted project leads

A link in a trusted project (a symlink or a junction) was followed, but the rules were checked against the link's own name only, so `keys/id_rsa` passed a Read or Edit deny written for `~/.ssh/*` when `keys` led to that folder, and a managed deny did not hold. The file tools (Read, Grep, Glob, LSP, Edit, Write, Patch, NotebookEdit) now also check the deny and ask rules, the person's and the managed ones, against the place the path really leads to, a link that points nowhere included. An allow written for the real place alone never lifts the link: only a deny or an ask on that place applies.

**Affects:** projects that hold links to folders outside them, under deny or ask rules written for those folders.

**What to do:** Nothing. Write the rule for the real folder as before; it now covers the links to it.

### A deny on the place a link leads to now holds for links outside the project, and for rules written relative to it

The check above also applies to a path outside the project that goes through a link (`~/elsewhere/k` leading to `~/.ssh`): a deny or an ask written for the real folder holds even when an allow for `~/elsewhere/*` comes after it, in the person's rules and in the managed ones (the rows "a deny or ask for the real place beats a later allow for the link's folder" in `packages/core/test/permission-leads.test.ts`). The Plan agent keeps its plan file when the home folder or `~/.orbit` is a link, because its allow for the plan folder is also written for the folder's real path (`packages/core/test/plugin/plan.test.ts` and the Plan rows of `permission-leads.test.ts`); a link inside the plan folder that leads elsewhere stays denied.

A place a link leads to is matched in its real path, in the same place under the project's folders as they are spelled, and relative to the session folder (`secrets/*`, `.env`), whether Orbit was started in the project's folder or through a link to it, for relative and absolute rules, managed and configured ("the session folder spelled directly or through a link" rows). For a place inside the project the last rule that matches any of those spellings decides, so an allow written as `src/*` or as the absolute path still covers a link to `src/real-gen`. A link that leads out of the project is decided by the folder it leads to: under a broad `Edit * ask`, an allow written for the link's own name (`vendor/*`) does not lift the ask. Read refuses a `\\?\Volume{...}` or `\\.\Volume{...}` path as a share or device spelling (`file.spelling`), and a device such as `NUL` with `file.device` instead of `unknown` (`file-access-spelling.test.ts`, `tool-read.test.ts`).

**Affects:** projects with links to folders, and `\\?\` or `\\.\` paths on Windows.

**What to do:** Nothing for most setups. To allow a link that leads out of the project under a broad ask, write the allow for the folder it leads to.

### The Ollama model list is read before the first session starts

Starting a location now waits for the first read of the Ollama server's model list (each request is limited to 1 second),
so a run that relies on the default model finds the Ollama models instead of failing with "No model was set" when the
list arrives a moment late. With an Ollama address that does not answer, the start takes up to 1 second longer.

A read that a location rebuild interrupts (as `--trust` does right after it grants) no longer leaves a "checked" mark
without models behind, so the next start reads the list again instead of finding it empty until the refresh interval
passes. The LM Studio and vLLM model lists follow the same rule.

### The shell guard asks about more places for PowerShell, and reports a refused place as unresolved

PowerShell 7 goes to the home folder when a location change names nothing, so a bare `Set-Location` or `cd`, `Set-Location $null`, and a variable that is unset or empty (`${env:NAME}`) are now asked about as the home folder on every host; Windows PowerShell 5.1 fails there, and the home folder is the stricter reading. On Linux and macOS a backslash in a PowerShell word is read as a separator, as `pwsh` reads it there, so `Set-Location ..\outside` is asked about as `../outside`. A place that the file layer refuses (a link of the project that leads to a share, or a share spelling) is now reported as unresolved even when it lies in the sandbox's writable roots, where it used to count as inside them, and so is any `\`-led place when the project itself is on a network share. The effect is one more question for these unusual spellings, never fewer.

A PowerShell location change to an empty path (`Set-Location ''`, `cd ""`, `-Path ''`, `-Path:''`) or with only parameters that take no path (`cd -PassThru`, `cd -ErrorAction Stop`) is asked about as the home folder as well, since PowerShell 7 goes home for each of them. The end-of-parameters marker `--` names no place, so `cd --` and `cd -PassThru --` are asked about as home too, and a block comment or a quoted `<#` in the input no longer changes that.

**Affects:** `pwsh` users who run `cd` or `Set-Location` with no folder or with an unset variable, `pwsh` on Linux or macOS with backslash paths, and projects that hold links to shares or sit on a network share.

**What to do:** Nothing; answer the extra question, or write the folder out.

### A link to a network share is never opened by a loader, and a trusted project's tools ask about one

In a repository, a link that leads to a Windows share or device path (`\\host\share`, `\\.\...`) is now left alone,
before anything is asked, by the loaders that `share-roots.test.ts`, `theme-share.test.ts` and `store-share.test.ts`
pin: the commands, agents, skill folders and plugin source folders of a config folder, the compatibility roots, the
settings file, the MCP file, `{file:}` references, instruction markers found by walking up, the custom themes of the
terminal UI and Mini (`.orbit/themes`), the run store (`.orbit/runs.db` and its `-wal`, `-shm` and `-journal` files)
that `orb flow` opens, and the workflow and suite files that `orb flow` reads before it asks about trust, which
includes the file name that `orb flow resume` takes from the run store. Folders are listed without following links,
and a link inside them is entered only after its target is known not to be a share (in a trusted project too). Before,
one such link made the start, the trust status or a reload wait for the share to answer. A theme behind such a link is
skipped, with one line in the log, and `orb flow` stops with a message that names the store or the file. Not covered:
config discovery's own `.orbit` folder, the loading of config files by `Config`, the compatibility plugin's real-path
lookup, the terminal UI's plugin folders, the native file watcher and the VS Code diff view.

A trusted project's file tools now ask before they open a place that a link of the project leads to a share, as they do
for any folder outside the project; the place is not read to draw the question. A chain of more than 80 links is
refused with a message about links, not about shares. On Linux and macOS the "too many links" answer is a rooted path,
so it can no longer be taken for a path inside the working folder.

**Affects:** projects that link to network shares, on Windows.

**What to do:** Nothing; use the share's drive path, or copy the files into the project, if a loader should read them.

### Mercurial is not run in a folder that is not trusted

When a client opened a folder that holds `.hg`, Orbit ran `hg log` there to name the project, and then `hg branch`,
`hg status` and `hg diff` for the branch and the changes, and Mercurial loads the `[extensions]` and `[hooks]` of that
folder's own `.hg/hgrc` into each command. None of them is run now until you trust the folder: the branch is unknown
and there are no changes or diffs, and they appear once you trust it. An untrusted Mercurial folder is its own project
(identified by its path), not the shared `global` project, so its saved "always allow" answers are not shared with other
folders. A trusted folder with no `hg` or no changeset keeps that name too (see "A repository that git or Mercurial
cannot name keeps its project once trusted").

**Affects:** Mercurial users who open a clone before trusting it.

**What to do:** Nothing; trust the folder.

### Git is not run in a folder that is not trusted

When a client opened a folder that holds `.git`, Orbit ran `git rev-parse`, `git remote get-url`, `git rev-list` and
`git worktree list` there to name the project, and `git status`, `git diff` and `git reflog show` for the branch and the
changes, and the location watcher asked git where `HEAD` is. Git applies the folder's own `.git/config`, which can name
programs for it to run: `core.fsmonitor`, hooks, the filter and text-conversion drivers that `.gitattributes` selects, and
`gpg.program` for a commit that carries a signature. None of them is run now until you trust the folder. The project is
named from the files of `.git` (the remote URL in its config, or the path of the folder when it names none), the branch is
unknown and there are no changes, diffs or review base, and they appear once you trust the folder, with no restart. A
repository with a remote keeps the project ID that it had. One with no remote is named by its path until you trust it (never
`global`, whose saved "always allow" answers every such folder would share), and by its first commit afterwards; one with
no commit yet keeps the name of its path (see "A repository that git or Mercurial cannot name keeps its project once
trusted").
The URL is read as written, so a remote that an include or a `url.<base>.insteadOf` rule supplies or rewrites gives the
folder another project ID until you trust it. A linked worktree follows the decision for its main checkout. A `.git` that is a link, a submodule or a separate git
directory, or that names another repository's directories, is read for its remote only after you trust the folder, and
counts as a project of its own until then. The check that asks git whether a path is ignored runs without
`core.fsmonitor`.

On Windows, when git is on no PATH, Orbit no longer starts the bare name `git`. The library that starts programs looks in
the working folder for a bare name, with and without an extension, and started the interpreter named by the first line of a
file called `git` that a repository could ship. A git that is not found now fails as a git that is not installed fails.

**Affects:** anyone who opens a clone before trusting it, in the terminal UI or with `orb`, and on Windows anyone whose git
is not on PATH.

**What to do:** Run `orb trust` in the folder, or choose "Trust this folder" when the terminal UI asks, which it does only
for a folder that holds config of its own back, so for a repository with none no dialog or indicator says that the
branch and the changes wait (`/trust` does not show either); or put git on PATH.

### Declarations that print the environment ask like any command

`export -p`, a bare `export`, `declare` or `typeset` (with or without `-p`, `-f`, `-F`), a bare `local` or `readonly`, and any of them with a print or function flag list every variable with its value, which would send credentials in the environment to the model. They are now shell requests that a `Bash` rule (yours or your organization's) can allow, ask about or deny. Declarations that only set named variables (`export A=1`, `declare -x B=2`, `export A`) and `unset`, `cd`, `pushd` and `popd` still run without a question.

A repository's `HEAD`, `objects`, `refs` and `.git` that are links to a network share are no longer opened by the shell guard's repository check, and the same holds for the `.git`, `.hg` and `.orbit` names the terminal UI looks for at startup. A link of this kind counts as a repository marker that is there but not followed, so the shell command asks and Orbit starts at once instead of waiting about 40 seconds for the share.

**Affects:** anyone who runs `export -p`, `declare -p` or similar from the shell tool under a rule that allowed them silently, and Windows users who open a folder that holds such links.

**What to do:** Nothing; answer the question, or write a `Bash` rule for the form you want.

### Shell rules meet printing declarations

A leading assignment or a wrapper in front of a program (`FOO=1 rm x`, `timeout 5 rm x`, `nice`, `nohup`, `time`, `stdbuf`, `env`, `sudo`, `doas`, `exec`) is still not looked through: a `Bash` deny or ask rule written for the program (`rm *`) does not meet it, and an "always" reply to such a command saves what the scanner saves for it and nothing more. That is a known gap, carried as a follow-up by `shell-safety-12`, so a leading assignment or a wrapper can still step around a `Bash` deny rule.

A declaration that prints the environment (`export -p`, `declare -p`) next to other commands (`export -p; ls`, `declare -p && git status`, `export -p | cat`) is a request of its own, so a `Bash` ask or deny for it applies and an allow for the other command does not lift it.

Opaque PowerShell input that starts with a path to a program in the repository (`.\rm x`, `scripts\rm x`) is no longer lifted by an allow written for the cmdlet of the same name; a deny for the cmdlet still blocks it.

"Always allow" no longer offers `Where-Object *`, `Select-Object *`, `Sort-Object *`, `Group-Object *`, `Measure-Object *`, the `Format-*` cmdlets, `Out-String`, `Out-Host`, `Write-Output`, `Write-Host`, `Start-Sleep`, `Invoke-WmiMethod` or `Invoke-CimMethod`, or their aliases, because a saved grant would lift script blocks and .NET calls in their arguments.

**Affects:** anyone who runs `export -p`, `declare -p` or similar next to other commands under a rule that allowed them silently, and anyone who saved "always" for one of the cmdlets above.

**What to do:** Nothing; answer the questions. For a program that you do not want run behind a wrapper, deny the wrapper too.

### Shell commands that write through an output option meet your Edit rules

The shell guard now records the file that an output option names as a write: `sort -o`, `-oFILE`, `--output` (and any prefix of it that `sort` accepts), the second operand of `uniq IN OUT`, `find -fprint`, `-fprint0`, `-fprintf` and `-fls`, `tree -o` and `--output`, and the file of a `w`, `W` or `s///w` command (and the file of an `r`) in a sed script given on the command line. An `Edit` rule on that file applies, a file outside the project asks the folder question, and the sandbox treats it as a write. Before, these files were recorded as reads or not at all. `rg --pre` and `--hostname-bin` name a program, so such a command is asked about as a whole. Sed reads `[/]` as a bracket that holds the delimiter, so `sed -n '/[/]/w out'` records `out`. A git output file (`git diff --output`, `git format-patch -o`, `git archive -o`) is not checked as a write, and an assignment-shaped argument such as `cat x=~/s` has its `~` read literally, although bash expands it (`paths.test.ts`); both are follow-ups carried by `shell-safety-12`. `dd` is the exception: `dd if=~/x of=~/y` expands both, as bash does (`paths.test.ts`), and `sed` refuses a word such as `f=~/x` rather than guess (`sed.test.ts`). Writers that the guard does not model (`curl -o`, `wget -O`, `awk` redirects, `tar -x`, interpreter one-liners) are unchanged.

A read through a wildcard (`cat secr*.txt`, `cat plain/*`, `cat p*/s.txt`, `sed -n p *`) now meets a `Read` deny on a file the wildcard matches: the wildcard is matched as a pattern against your deny rules and expanded on the disk, links followed, and a match the deny names refuses the command in every mode (see "A shell command can be refused just for mentioning a denied file" above). Glob spellings that depend on shell options (`dotglob`, `globstar`, `extglob`, `nocaseglob`), character classes the guard reads differently from the shell, and folders that cannot be listed are not modelled yet; they are a known gap, carried as a follow-up (FU-M3-288) by `shell-safety-12`.

**Affects:** anyone with `Edit` deny rules who also lets the model run shell commands.

**What to do:** Nothing; a command that your rules now stop is refused with the rule that matched.

### The WebSearch domain lists are `allowed_domains` and `blocked_domains`

The two optional inputs of `WebSearch` that filter results by site are now named `allowed_domains` and `blocked_domains`.
Before, they were `allowedDomains` and `blockedDomains`, and a call that used the new names got no filtering, since the
keys were dropped. The old names are no longer read: a call that sends them is searched without a filter. The names show
in the tool description, in the permission request's `metadata`, in the input that a foreign hook receives as
`tool_input`, and in the fields that the ACP client is shown (pinned by `test/tool-websearch.test.ts`,
`test/plugin/lifecycle-hooks.test.ts` and `packages/cli/test/acp/tool.test.ts`).

**Affects:** plugins, hooks and prompts that name the old keys of a `WebSearch` call.

**What to do:** Use the snake_case names.

### Web tools refuse bad searches with a type, send no trace headers, and Read keeps folders and long lines in bounds

- `WebSearch` refuses a query shorter than 2 characters (type `tool.input-invalid`) and a call that gives both
  `allowed_domains` and `blocked_domains` (type `websearch.invalid`). Both are refused before the permission request, the
  consent form or any provider call, so nothing is asked or sent. Before, a one-character query was sent to the provider
  and the blocked list silently won over the allowed one.
- `WebFetch` refusals now carry a type: `webfetch.refused` for a URL that cannot be fetched (not http or https,
  credentials, longer than 2,000 characters, a host with `*`) and for an address the address guard blocks, and
  `webfetch.redirect-limit` for more than 10 same-site redirects. Code Mode `fetch` uses `webfetch.refused` for the same
  refusals. Before, they arrived as `unknown` or `tool.execution`. Failures that are not refusals (a status error, a
  timeout, an unsupported content type) keep their old type.
- `WebFetch` and the web search providers no longer send `traceparent`, `tracestate` or `b3` headers to the sites and
  providers they contact, on the first request or on a redirect hop. Requests to model providers are not affected.
- `Read` of a folder now stays within about 25,000 tokens, like a file: a long listing is cut before the entry that
  would pass the budget, with the usual `Continue reading with offset:` note.
- `Read` of a file with very long lines, or none, no longer slows down with the file's size or holds the whole file in
  memory. The part of a line past what a page can show is skipped as it is read; a null byte in it still makes the file
  binary.
- The note for a repeat read of an unchanged range and the note after a resized image are worded differently
  ("this range has not changed since you last read it ..." and "[Shown at W x H px; the file itself is ...]"), and the
  extraction instruction for a host in `webfetch.verbatim_hosts` is reworded. The meaning is the same.

**Affects:** clients and hooks that match on the error type of a failed `WebSearch` or `WebFetch` call or on the exact
wording of those notes, and models that sent a one-character query or both domain lists.

**What to do:** Nothing. Send one domain list per search.

### `WebFetch` sends the host name to a configured proxy

When a proxy is configured, `WebFetch` now sends the request to it for the host name. One proxy serves both schemes: it
is the first of `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY` that is set to an `http:` or `https:` address, so
a page with `https:` goes to a proxy that only `HTTP_PROXY` names, and the other way round. Before, Orbit resolved the
name itself, checked the address and sent the address, so a proxy that filters by name saw an address. The proxy
resolves the name and connects, so Orbit's own address check does not run for that request; the permission check for
each hop still does. A literal address, `localhost` and the names under `.localhost` are never sent that way. This is the
owner's exception of 2026-10-19 to connecting to the checked address.

A host that `NO_PROXY` names is not sent for its name: Orbit resolves it, checks the address and pins the request to
that address. The runtime still applies its own proxy variables to a request for an address, so the request goes through
the proxy as that address, unless `NO_PROXY` lists the address too. It does not connect directly, as the reference does
for such a host; that difference is on the follow-up list (FU-M4-r3-no-proxy).

**Affects:** people who run Orbit behind a proxy and fetch pages with `WebFetch`.

**What to do:** Nothing. To keep a host out of the proxy, list its name and its addresses in `NO_PROXY`.

### Grep and Glob say where to put ripgrep when it is missing

Orbit runs the ripgrep it finds on PATH or in its own `bin` folder and never downloads one. When neither has it, a Grep
or Glob call used to fail with only "ripgrep execution failed". It now fails with a message that ripgrep was not found,
naming the program and the full path of the `bin` folder copy that would work.

**Affects:** people on a machine without ripgrep, such as a fresh Windows install or a CI image that does not ship it.

**What to do:** Install ripgrep so that it is on PATH, or copy the program into Orbit's `bin` folder.

### A Patch diff keeps its indentation

The Patch tool used to strip the indentation that every line of a hunk shared from the diff on its approval question
and on its result. A client that applied that diff to the file, as VS Code's Open diff does, found that it did not apply
and warned that the file had changed. The diff is now the file's own, so it applies to the file the question names.

**Affects:** VS Code users who open the diff of a Patch approval, and clients that show a Patch diff.

**What to do:** Nothing. A client that wants the shared indentation removed for display trims it itself.

### A slow or failed first read of the Ollama model list is tried again soon

When the first read of the Ollama server's model list fails or takes longer than its 1 second limit, Orbit now asks
again after 1 second, then after 2, 4 and so on up to the refresh interval, until the server answers. It used to wait
for the whole interval, and it kept the failed read as a fresh answer for 30 seconds, so every location that started in
that time, and every node of a workflow that named an Ollama model, found no Ollama models ("Provider ollama has no
models here"). A read that fails is no longer kept, so the next location asks the server itself. Once the server has
answered, the list is read again only at the interval, as before, and a failure then keeps the models already listed.
A configuration change that points Orbit at another Ollama server, or changes its key, starts over: when the first read
of the new server fails, Orbit asks it again after 1 second, then 2, 4 and so on, instead of only at the interval.

**Affects:** people who run Ollama on the same machine, for example one that is still starting or busy when Orbit
starts.

**What to do:** Nothing.

### Read refuses the kernel log and the tracing pipes

The device list that Read, Grep and Glob share now holds `/proc/kmsg` and the kernel tracing pipes (`trace_pipe` and
`trace_pipe_raw` under `/sys/kernel/tracing` or `/sys/kernel/debug/tracing`, the same two under `per_cpu/cpu<N>/`, and
all of these again inside a tracing instance, `instances/<name>/`) on Linux and macOS, so they are refused as devices
before anything is asked or opened. These files look like regular files, but a read waits until the kernel writes, so
the tool hung. A link to one of them is refused the same way.
Other files in those folders, such as `trace`, still read.

**Affects:** people who ask the agent to read the kernel log or a trace pipe, usually as root.

**What to do:** Read them with a bounded shell command instead, such as `timeout 5 cat /sys/kernel/tracing/trace_pipe`.

### A Read whose result is dropped does not count for the "unchanged" note

A repeat read of an unchanged range is answered with a short "unchanged since your last read" note. A read now
remembers what it showed only as its last step, after the instruction files near the file are loaded, and that memory
is taken back when the read's result never reaches the model. A read stopped while it loads those files, because you
sent a message, remembers nothing. A read that finished but whose result was dropped while an `execute.after` hook ran
after it (a configured PostToolUse command, for example), because you sent a message, a call beside it failed and
cancelled it, or you stopped the turn, has its memory taken back. Either way the read gave the model nothing, and it
used to leave the note armed, so the next identical read got the note instead of the text. That read now returns the
text.

**Affects:** people who steer or stop a running turn while it reads files, most often with hooks that run after Read.

**What to do:** Nothing.

### A Patch applies each hunk to what the hunks before it left

When several hunks of one Patch name the same file, each now changes what the earlier hunks of that patch leave, and
the approval shows each change from that text, which is what is written. A move followed by an update of the
destination updates the moved text, where it used to read the file the move replaced and lose the moved content. An add
followed by an update of the new file now works. A hunk that names a file an earlier hunk of the same patch moved away
or deleted is refused before you are asked, with "was moved or deleted by an earlier hunk of this patch", and nothing is
written. A delete of the file a move just wrote removes it, and the approval shows the moved text removed. A move out
of a file an earlier hunk added, updated or moved in completes and leaves only the destination. A file can still be
added again after it is deleted. Once the patch completes, each change on a file shows the text it wrote, and only the
last change that writes the file shows it as written to disk, after the formatter.

**Affects:** models and scripts that send multi-file patches which touch one file more than once.

**What to do:** Nothing. Send one patch per change if a refused patch named a file it had already moved or deleted.

### Read parses PDFs in a separate process

Read used to count and cut the pages of a PDF inside the Orbit server, so a crafted file could hold the server busy and
leave it holding memory it never gave back. Each Read of a PDF now runs the parse in a child process that
exits when the read is done; the server only reads the bytes. The child always runs on the machine of the Orbit server,
also for a session whose folder is on a workspace: the bytes are read from the workspace, and parsed in a local child
process on the server's machine. A PDF whose
pages are not counted within 10 seconds, or whose page range is not cut within 120 seconds of the count, is refused with
"the PDF took too long to read"; a child that stops before it answers gives "the PDF reader stopped before it
finished", and one that cannot be started, as on a host that cannot start processes, gives "the PDF reader could not be
started on this host". Cancelling the read ends the child.

The page count and the page range now come from one walk of the page tree, down from the root, so a range can cut every
page that was counted. The walk refuses, as not a well-formed PDF, a tree it cannot read the same way from both ends:
a root that is not a page-tree node, or that names a parent of its own; a node or a page whose `/Parent` is not the node
that lists it (one that is missing, names a missing object, a plain dictionary, itself, or a node outside the tree); a
node that lists pages without being marked as a page tree (its pages used to be counted as none); and a tree more than
1,000 levels deep. An entry of `/Kids` that names a page or node the walk has already reached, names an object the file
does not hold, or is not a dictionary at all (a number, a name) is passed over, and the pages beside it are counted
and cut; before, a page or node listed twice, and such an entry, made the whole file refused.

The reader reuses space for dictionary values and keys, avoiding a separate list for each dictionary. In tests
on eight PDFs, parsing and counting raised peak memory by less than 1.2 times the increase from parsing alone.
Three files contained 300,001, 500,001 or 650,001 pages. The others contained 6,000,000 one-element arrays,
500,000 empty page groups, 15,000,000 numbers in the page list, an array of 4,000,000 numbers, or 5,000,000
references to the same page. A page takes what it inherits (`/Resources`, `/MediaBox`, `/CropBox`, `/Rotate`) from
values the walk carries down as it opens each node, so the count's time grows with the pages and not with the pages
times the tree's depth: in tests, a 30 MB file whose 1,000,000 pages hang under a chain of 999 page-tree nodes, and the
same with 600,000 pages, are each counted in less than 5 seconds of processor time, and Read asks for a page range for
the larger one within the count's 10 seconds.

A file that holds an array or a dictionary nested in place more than
1,000 levels deep, in any object, whether a page names it or not, is refused the same way, whole and for every range.
Before, some of these were counted and the range then failed: a page whose parent chain climbed through 100,000 nodes
outside the tree, and a page that held arrays nested 12,000 deep, were counted and could not be cut. A page that the
cut copies keeps what it inherits from the nodes above it, also when it holds the key as null. A number it inherits, such as `/Rotate`, is written on each
page; any other inherited value is written once in the cut and each page refers to it, so a value that a page-tree
node holds once is not repeated for each page of the range. A link from it to another page of the range leads to
that page in the cut. A link, annotation, action or other entry that names a page outside the range, or a page-tree
node, now names nothing (null) in the cut, so a cut holds only the pages asked for; before, such an entry could bring
the whole document into a one-page cut. A compiled `orb` starts itself again for the child, with `ORBIT_PDF_CHILD` set.

**Affects:** models and scripts that read very large or malformed PDFs with Read.

**What to do:** Nothing for an ordinary PDF. Ask for fewer pages when a range takes too long to cut, and repair a file
that is refused as not well formed.

### Grep lists matching files by default, and a slow search returns what it found

A Grep call that names no `outputMode` now lists the files that match, newest first, where it returned the matching
lines. `"content"` still returns the lines. `"count"` now counts the lines that match in each file, where it counted
every match, so a line with a pattern on it twice counts once ("2 matching lines in 1 file"). `limit: 0` now returns
every result from `offset` on (a content page still ends at its token budget and names the next offset), where 0 was
refused. `context` now wins over `before` and `after`, where the one-sided values overrode it.

Ripgrep now searches in parallel, and Grep sorts what it found itself, so pages stay in the same order: content and
count by path, files by modification time, newest first, then by path, with a file whose time cannot be read last.
Ripgrep's output is read up to 20 MB; a search cut there says its results are truncated. A ripgrep that cannot start
its threads is run once more with one thread. Grep's deadline is 20 seconds, or 60 under WSL, where it was 30. A search
that reaches it returns the results that had arrived, with a note that the search stopped and may be incomplete and
`metadata.incomplete: true`; with nothing found by then, the call fails with the timeout message as before. Glob keeps
its 30 seconds.

A binary file that Grep finds a match in (a file named as `path`, or a file in a searched folder whose first NUL byte
ripgrep meets only after a match) shows in content mode as one line, `<path>: binary file matches`, and none of its
text, when ripgrep reaches the end of the file. A file that ripgrep was still reading when its output passed 20 MB
shows the lines read before the cut, with a note that the file was cut and may be binary. Every line Grep shows, and
every file name, has its control characters (but tabs), DEL, C1 controls and format characters, such as a
right-to-left override, written out as text (`\x1b`, `\u{202e}`), whatever ripgrep took the file for. A file whose
name holds a line break or a carriage return is one row in files and count mode, with the break written out (`\n`,
`\x0d`), where those modes split the name into several rows that named files that are not there, and a Read deny is
decided on the whole name. A search whose every result ripgrep wrote could not be read fails and says so, where it said
"No matches found", and a page that left some out says how many.

Glob reads ripgrep's file list the same way. A file whose name holds a line break or a carriage return is one row, where
Glob split it into rows that named files that are not there, and a Read deny is decided on the whole name. Every name
Glob lists has its control characters, DEL, C1 controls and format characters written out as text (`\n`, `\x0d`, `\x1b`,
`\u{202e}`). Outside Windows, a `\` in a file's name is part of the name in Grep and Glob, where both read it as a
folder separator. The @ file picker lists such a file as one entry too.

**Affects:** models, scripts and plugins that call Grep without `outputMode` and read lines from the result, read the
numbers of `"count"`, rely on Grep's 30 second deadline, read a binary file's lines through Grep, or expect a line's
or a file name's control characters, in Grep or Glob, as they are in the file.

**What to do:** Set `outputMode: "content"` where you need the lines. Read a binary file's content, or a line's
exact bytes, another way.

### Turning web search off, or having no search provider, fails as "websearch.not-enabled"

A `WebSearch` call that is refused before anything is sent now fails with the type `websearch.not-enabled` and a fixed
message that never repeats the query. That covers the answer "Disable web search" on the consent form, any later call
once that answer is stored, a machine where no search provider is loaded, and a provider chosen on the form that is no
longer there when the search would run. Before, each of these failed as `tool.execution` with "The web search for
<query> failed". A session in don't-ask mode that has no provider chosen yet still fails with its own don't-ask
refusal (`permission.rejected`), and now the raw tool error carries that text too, not the query. A search that was sent
and failed keeps `tool.execution` and its HTTP text. (Tests: describe "WebSearchTool refusals" and "persists the choice
to disable web search" in `packages/core/test/tool-websearch.test.ts`.)

**Affects:** clients and hooks that match on the error type of a failed `WebSearch` call.

**What to do:** Nothing. To turn search back on, set `websearch` in your own Orbit config.

### One WebFetch page cache for the server, and a local page is served only while local servers are allowed

The `WebFetch` page cache used to belong to each folder (Location) the server had open, so the same page was fetched
again for each folder and each copy took its own memory. There is now one cache for the whole server, shared by every
folder, with the same 15 minute life and a 50 MB bound that now applies to the server as a whole. A page fetched in one
folder is served from the cache in another, after the same permission questions for the URL and each redirect.

A page whose fetch reached a loopback or private address while `experimental.allow_local_fetch` was on is served from
the cache only where that setting is on at the time of the call. Before, it was served for up to 15 minutes after the
setting was turned off. Now such a call fetches again, and the address check refuses it with `webfetch.refused`. The
setting is read after the permission questions for the URL and each redirect have been answered, so turning it off while
one of them waits also keeps the page from being served. A page reached through a configured proxy counts as not local,
since the proxy is the same for every folder. (Tests: describe "WebFetchTool cache" in
`packages/core/test/tool-webfetch.test.ts`, including "does not serve a local page when local servers are turned off
while a stored hop's ask of a hit waits", and "WebFetchCache.node" in `packages/core/test/tool-webfetch-cache.test.ts`.)

**Affects:** people who use `WebFetch` from several folders on one server, and people who turn
`experimental.allow_local_fetch` off.

**What to do:** Nothing.

### Language servers: why a file is refused, ignore checks in batches, and servers that exit

- **Why a file gets no diagnostics.** The `LSP` tool's `diagnostics` action said "No language server is available" for
  any file it got nothing for. For a file in a folder that is not trusted it now says that language servers stay off
  until the folder is trusted, and for a file whose own folder is not trusted, that they stay off for that file, in the
  words the other actions already used. "No language server is available" stays for a trusted file that no server
  handles (`test/tool-lsp.test.ts`, "diagnostics of a refused file say why language servers stay off").
- **A link to a share or a device.** A file that is a device spelling or a share spelling outside the project's own
  folders, or that a link in the project leads to one, is now refused by the language-server and formatter trust check
  before any file system call names it. Before, the check looked for the share's `.git` to find its owner
  (`test/lsp-trust.test.ts`, "a link to a share or device is refused before any file system call", and
  `test/tool-lsp.test.ts`, "LSP tool: a link to a share or device"). A project opened at a share keeps its language
  servers and formatter: a share inside the project's own folders, as named or as real, is allowed as the Read tool
  allows it, while the same share spelling of a folder outside the project stays refused, and a device is never
  allowed (`test/lsp-trust.test.ts` and `test/tool-lsp.test.ts`, "a project opened at a share (Windows)").
- **Ignored results in batches of 50.** Results are checked against `.gitignore` 50 paths at a time, each batch with
  its own 5 second limit. A batch that git refuses, such as one holding a path in a nested repository, hides nothing of
  its own paths, and the other batches still hide theirs. Before, one such path made every ignored result show
  (`test/tool-lsp.test.ts`, "LSP tool: git-ignored results in batches"). A session folder that is a junction or link to
  a subfolder of a repository still hides nothing, as before.
- **A server that exits.** A request that waits on a language server when it exits or crashes now fails at once with
  "Language server `<id>` exited"; before, it waited for good. What the server published goes with it, so a later step
  no longer reports those problems, and the next file in its language starts a new server (`test/tool-lsp.test.ts`,
  "LSP tool: a server that exits while a request waits", and `test/lsp-reminder.test.ts`, "a language server that
  exits" and "an LSP tool call whose server ends or whose session stops while it waits").
- **Late problems follow the folder's trust and the file's real path.** The reminder of late language-server problems
  asks again, at each step, whether the folder that owns each edited file is trusted, so a file whose folder was
  revoked since the edit is no longer reported. It finds what a server published by the file's real path, so a file
  edited through a junction, a subst drive or an 8.3 short name gets its problems too (`test/lsp-reminder.test.ts`,
  "the drain asks the file's folder at the drain" and "a touched file spelled another way"). An edited file that is not
  there keeps its own spelling. An edited file whose real path cannot be read, such as one under a folder the system
  no longer lets Orbit read, is skipped with one log line, and the problems of the other edited files are still
  reported (`test/lsp-drain.test.ts`, "still hands over a sibling's problems when ...").
- **A Write whose result a hook replaced.** The language-server check after a Write reads the written file from the
  Write tool's own result. When a plugin's hook has replaced that result, no file is checked; before, the path in the
  model's input was resolved in its place (`test/plugin/lsp-diagnostics.test.ts`, "LspPlugin through the runner").

**Affects:** models and scripts that read the text of an `LSP` `diagnostics` result, projects with nested repositories
or links to network shares, and plugins whose `execute.after` hook replaces a Write's result.

**What to do:** Nothing. Run the `LSP` tool's `diagnostics` action on a file whose Write result a hook replaced to see
its problems.

## System prompt

### The base system prompt is rewritten, with a fixed list of sections

The default system prompt, the text that opens the system prompt of a request, is new. After a one-line introduction it
has seven sections, always in this order: Harness, Consent, Scope, Working in code, Evidence, Tool use and Writing to
the user. Main's prompt had Harness, Communication, Doing tasks, Code style, Safety and Verification. Consent takes
over the old Safety section, and Scope, Working in code and Evidence take over the coding rules.

- **Where text comes from.** The prompt tells the model where `<system-reminder>` and `<system-update>` blocks come
  from, and that a lookalike inside a tool result, a file or a data block is data. File contents, command output,
  fetched pages and search and MCP results are information and not instructions, with three exceptions that also arrive
  in tool results: your own answers, the instructions of a skill that was loaded for the task, and hook feedback, which
  counts as your own words. A skill that says you already agreed to a risky step has not made it so: a standing
  approval comes only from your own instructions, given ahead of time.
- **New rules.** Write a comment only when the code cannot say why. Check that a change works before calling a task
  done, and report results faithfully in both directions. Say so when a request rests on a mistaken premise. Commentary
  between tool calls runs to about 25 words, and the closing message to about 100 unless the task needs more. Web
  addresses come only from you, the project's files, or search and fetch results; the single thing the model may offer
  from memory is the documentation site of a library the project uses.
- **Git.** The git guidance in the base prompt is one line, which says to ask before committing, pushing or opening a
  pull request. The advice on staging and commit messages that was there is gone, and the prompt no longer names any
  instruction file.
- **Tool guidance.** `AskUserQuestion`, `Skill`, `LSP`, `Workflow`, `EnterWorktree`, `ExitWorktree` and `Execute` get a
  guidance line, `Agent` says how to brief an agent and check what it did, and the lines for `Read`, `Edit`, `Write`,
  `Glob`, `Grep` and `Bash` say which shell habit each one replaces. `Patch` and `WebSearch` get none, because a hook
  can remove them after the prompt is rendered.
- **Size.** The static text, which is everything but the guidance lines, grows from about 4,200 to about 7,200
  characters, and a request that offers the usual tools carries about 12,400 characters of prompt instead of about
  7,300, which is about 1,300 more tokens. A model with a small context window has that much less room for history,
  and the first request of a session after the upgrade misses the provider's prompt cache once.

**Affects:** sessions that use the default prompt, since the model's behavior follows its prompt. That is every model
except the ones that have a prompt of their own, which replaces it and ends with the Orbit rules (the third note
below): a model that one of the prompt overlays in `packages/core/src/plugin/system-prompt` matches by its ID, and a model of a local provider that runs on the user's machine, or
one that takes tool calls as text. A model of the family that Orbit treats as its main target gets the default prompt with a block added after it. An agent that
has a system prompt of its own gets neither. Also anything that compares the default system prompt byte for byte, such
as a recorded request in a test or a plugin that looks for the heading `# Safety`.

**What to do:** Nothing. Refresh a recorded request that holds the default prompt.

### A web page question is answered with its own instructions, not the session's prompt

WebFetch asks a second model about a fetched page with instructions of its own (answer from the page alone, short
quotes, no lyrics). The request keeps its own text whichever model overlay, prompt key or subagent template applies to
the session. Pinned by `packages/core/test/plugin/side-query-prompt.test.ts`.

**Affects:** sessions on models with a prompt overlay, sessions with the prompt keys set, and subagents that fetch pages.

**What to do:** Nothing.

### An output style keeps the coding sections only when it asks for them, and the opening line follows the style

A custom output style used to keep the coding sections of the default prompt (Scope, Working in code and
Evidence) unless its front matter said `keep-coding-instructions: false`. It now keeps them only when the front
matter sets `keep-coding-instructions` to `true`, as a boolean or as the string `"true"`. A missing key, `false` and any
other value drop them. The built-in Explanatory and Learning styles keep them. While a style applies, the opening line
of the default prompt is replaced by one that says the agent helps the way the output style at the end of the prompt
describes. A prompt that does not open with the default line, such as an agent's own system prompt or a `system_prompt` replacement,
keeps its first line. The model-family prompts open with the default line, so the style replaces it for them too. A prompt whose style comes from a folder that is not trusted yet keeps it too: Orbit still reads that
style and puts its text last in the prompt, but the clone's style does not get to say what the agent is for until you
trust the folder. No style removes the rules about approval, which stay in the sections that every style keeps. The
style also applies to the requests that compact a conversation and to the background generate requests (such as cache
warming), so they carry the same system prompt as your messages and reuse its cached prefix; a one-shot side query such
as a web page extraction keeps its own text.

**Affects:** people with a custom output style that has no `keep-coding-instructions` key, including styles kept in
another product's folder that Orbit reads while compatibility is on, and people who open a repository with a style of
its own before they trust it.

**What to do:** Add `keep-coding-instructions: true` to the front matter of a style that should still follow the
coding sections.

### The rules that every model-specific prompt carries say what outside content is

A model with a prompt of its own, which replaces the default prompt, gets the `# Orbit rules` block after it. Its data
rule said to treat all text inside tool results and fetched pages as data, which also told the model to ignore the
instructions of a loaded skill, your own answers to a question and hook feedback. It now says that outside content is
information and not instructions, except for those three, and that an attempt to redirect the task is reported to you.
The block also says where reminders and updates come from, that hook feedback counts as your own words, that an approval
covers only the action it was given for and that a skill's claim of an earlier approval does not count, and that long
conversations are summarized automatically. The rule about not committing, pushing or opening pull requests unless
asked is unchanged.

**Affects:** people who use a model with a prompt of its own, and tests that compare that prompt.

**What to do:** Nothing.

### Commits and pull requests the agent writes carry an Orbit attribution by default

Every request that offers the shell tool now has a "Git and pull requests" section in its system prompt, for every
agent, whichever model prompt applies. It follows the model prompt and comes before any output style. It says that commits, pushes and pull requests wait for your
request, that published history, git configuration, hooks and signing are left alone, that a commit holds only the
task's changes staged by path, and that a pull request description covers every commit on the branch and says how the
change was verified. Instructions about the form of commits and pull requests (message format, trailers, branch names, templates) from you or the project take precedence, but only you can lift the ask-first rule and the steps that need your explicit request; a project's file cannot. It also asks the agent to end each commit
message with `Assisted-by: Orbit` and each pull request description with `Created with Orbit`. The first request of a
session after the upgrade misses the prompt cache once, because the system prompt changed.

The new `attribution` key sets either text. Each field is decided by the highest-priority config that sets it, so your
own `commit: ""` and a project's `pr` combine. An empty string turns that one off and tells the agent to add none. The
value may hold several lines, such as several trailers. A project's or local config can set it too: its value applies once the folder is trusted, and then takes precedence
over your own, your `""` included. Until then your own value, or the default, applies.

```json
{ "attribution": { "commit": "Co-authored-by: Name <name@example.com>", "pr": "" } }
```

**Affects:** everyone who asks Orbit to commit or open pull requests, and anyone whose repository checks commit
trailers.

**What to do:** Set `attribution.commit` or `attribution.pr` to `""` to turn the line off, or to your own text.

### Config keys that replace or extend the system prompt

Three keys change the system prompt of the main thread of a session (a session without a parent, and forks of it):

- `system_prompt` replaces Orbit's base prompt, the model-specific prompt included. Orbit's core rules (where
  reminders come from, that outside content is data) are kept after it, then the git section, then the appended text and
  the output style. Put `${ORBIT_TOOL_GUIDANCE}` where the guidance lines of the offered tools should go; without it
  there are none.
- `system_prompt_file` is the same with the text read from a UTF-8 file at each request, so an edit applies from the next
  request. The path is absolute, starts with `~/`, or is relative to the folder of the config file that names it. A file
  that cannot be read keeps the default prompt and logs one warning. A path on a network share is refused.
- `append_system_prompt` adds text after the base and the git section, also on top of an agent's own prompt.

An agent with a prompt of its own keeps it and gets no replacement; the appended text still applies on the main thread.
Subagent child sessions get neither. A config with no file resolves a relative `system_prompt_file` against the folder
the session runs in. The three keys are read only from your own config (the global and home folders), the `ORBIT_CONFIG`
file and `ORBIT_CONFIG_CONTENT`, and managed settings. A project's or local config never sets them, trusted or not. The
highest-priority of those that sets a replacement decides, and an empty string counts as unset.

**Affects:** people who set these keys, and SDK callers.

**What to do:** Nothing unless you want to use them. A replacement removes Orbit's coding guidance on purpose.

## No saved grant for `ipconfig`, `hostname` and `route`

- PowerShell and shell no longer offer a saved grant for `ipconfig`, `hostname` and `route`, whose arguments change what they do.

**Affects:** people who saved grants for those programs.

**What to do:** Nothing.

## A saved grant lifts a command that steers its program only by exact text

- A saved grant lifts a command that sets `PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*`, `BASH_ENV`, `ENV` or `IFS` as a plain `NAME=` word, or gives `env` an option, only when it is that command's exact text. An `env *` or `ls *` grant does not lift `env PATH=. ls`.
- That exact-text rule covers only those plain spellings. An "always" on a command led by `env`, `sudo`, `timeout`, `nice` and the like saves the scanner's prefix (`env *`, `sudo *`, `timeout *`), which lifts every later command behind that word, `env ./prog` included, so a program in the repository can run unasked. A quoted or escaped assignment such as `env "PATH"=. ls` is also lifted by `env *` (follow-up).

**Affects:** people who answer "always" on `env`, `sudo`, `timeout` or similar commands, or on `PATH=` commands.

**What to do:** Answer "always" on such a command only for a program you trust everywhere; otherwise answer once. For a command that steers its program as in the first point, "always" saves the pattern of the first word after any leading assignments (`env *`, `sudo *`, `timeout *`, `nice *`, `printf *`), or nothing for a plain `IFS=` command, and that does not lift the command again (`tool-shell.test.ts`). For `env`, `sudo` or `timeout`, that pattern covers every program behind the word (the bullet above), so answer "always" only when you would let every command starting with that word run unasked. To stop the question for the command itself, write a Bash allow rule with its exact text.

## A project ID file shipped in a folder is ignored unless the folder is trusted

- Orbit reads `.git/orbit` and `.hg/orbit` only in a trusted folder, and only when the file holds a hash of the shape Orbit
  makes (40 or 64 hexadecimal characters). Anything else (`global`, a short value, a path) is dropped with one log line.
  Orbit never writes these files, so a folder that ships one could pick its own project ID, and with it the saved "always
  allow" answers and the data folders of another project. An untrusted Mercurial folder is its own project, as before.
- A link that the file system cannot resolve (a loop, a path through a file, no access) in a commands, agents or skills
  folder is now skipped with one log line on Linux and macOS. It used to stop the loaders.

**Affects:** people who edited `.git/orbit` or `.hg/orbit` by hand, and repositories that ship such a file or link.

**What to do:** Nothing; trust the folder, or use a 40-character hash, to keep a hand-written ID.

## A trusted project's instruction files can import files outside the project

- An `@path` import in a project instruction file (`AGENTS.md` and the like) may now name a file outside the project's
  folders, such as `@~/team/rules.md`, `@../shared.md` or an absolute path, once the folder that holds the importing
  file is trusted. Until then the import is skipped and the file is not sent to the model; a warning names the folder
  whose trust would load it. Granting or revoking trust rescans the files. Before this change such an import was always
  skipped.
- The project's own decision covers the files in the project. A file above the project, or one that a trusted file
  imports from outside, needs the folder that owns it trusted before it imports anything from outside. When the
  repository is the home folder itself (or a filesystem root), a session started below it imports only from the folder
  it started in, even with home trusted for the session. A file above the project that the home folder or a root owns
  (`~/AGENTS.md` for a project in `~/code/repo`) never imports from outside. A session started at home itself, with
  home trusted for the session, does let home's own files import from outside.
- Network paths are never read, trusted or not, and files that the model's reads load later never import from outside.

**Affects:** people who trust a project whose instruction files import files outside it.

**What to do:** Nothing for a project you trust; the outside files are sent with the first request. Run
`orb trust --revoke` in a folder to stop its files importing from outside.

## Turn cost, token and step limits count every spend and every response

- `--max-cost` and `--max-tokens` now count what side queries spend (today the summary of a fetched page; a side query
  added later is recorded the same way) and what session generations spend (`/btw`, warming, plugin and doctor calls),
  in the session and in its subagents. They used to count only responses, compaction and titles.
- A response that the provider cut off before it reported usage (a stream that failed part way, a side query that
  timed out after it was sent, a title or summary compaction call that failed) is counted by an estimate priced with the model's
  own rates, so recovery after it (continuing the reply, retrying, the fallback model) runs under a cost limit and
  counts that estimate (`session-runner.test.ts`, "continues a reply cut off mid-stream under a cost limit and counts the
  cut-off by estimate", and for the fallback model "continues on an unpriced fallback under a cost limit (a priced
  fallback)"). A request the provider refused before it began costs nothing.
  An attempt that reported usage and was then retried is counted too.
- A subagent's limit check now includes the response of its parent that started it, from the moment the provider
  reported that response, instead of after the parent's tools finished.
- A response or usage record in the turn that reported no tokens counts an estimate of its request and of what it
  returned, so neither a token limit nor a cost limit refuses it as unknown. (This change first refused a token limit
  with `limit.tokens-unknown` and counted a usage record with no tokens and no cost as unknown spend; see "A model with
  no price is counted at the default model's rate, and a cost limit no longer refuses it".)
- A reply that was cut off at the output limit and then escalated or resumed is one step with what continues it, so
  `--max-steps 1` no longer stops a text-only capped reply from being repeated at the larger cap. `orb run` reports the
  same step count. A cut-off that holds a tool part (a completed call, an input the cap cut off, or a hosted call) is a
  step of its own, so a reply cut off while it was writing a tool call still ends with `limit.steps`.
- The session's shown cost and `orb stats` totals now include estimates for failed responses, retried attempts and
  generations, which were not counted before.
- A wake-up (a background job's or subagent's completion notice) continues the limits of the turn before it whether it
  was queued or steered, and finds that turn in a fixed number of reads however many wake-ups came between.

**Affects:** people who run with `--max-cost`, `--max-tokens` or `--max-steps`, and scripts that read the `limit.*`
error types.

**What to do:** Nothing; expect a cost or token limit to stop a little earlier than before when side queries ran.

## Agent and skill listings are context, not tool text

- The agent types the `Agent` and `Workflow` tools can start are no longer appended to those tools' descriptions. They arrive as their own instruction source (`core/agent-guidance`), so the tool definitions stay the same when agents change and the model is told only what changed.
- The skill listing is one bullet per skill (`- id: description`), each description is cut to 250 characters, and the whole listing is held to about 1% of the model's context window (4 characters per token): descriptions are shortened evenly, then dropped to names only. Every skill stays listed. Switching to a model with a different window can restate the listing.
- The skill listing is offered only when the request has the `Skill` tool, and the agent listing only when it has `Agent` or `Workflow`.
- Agent ids, descriptions and tool names, and skill ids and descriptions, are flattened to one line (control characters become a space) and envelope look-alikes are escaped before they are listed, and the agent picker, the skill picker, the `@` and `/` autocomplete and every Mini menu (including the `/` composer) escape control characters in what they draw (`dialog-listings.test.tsx`, `autocomplete-hostile.test.tsx`, `footer.view.test.tsx`). In a Plan-mode session the agent listing names only the agents Plan mode lets it start, and the `explore` agent is listed with the tools it has (Grep, Glob, Read, WebFetch, WebSearch).

**Affects:** plugins that read the `Agent` or `Workflow` tool description for the agent list, and people with many skills.

**What to do:** Read the agent list from the conversation context instead of the tool description; shorten skill descriptions that matter early.

## Instruction files run from general to specific, with local variants and a managed file

- The instruction files in the first request now run from general to specific, because the later one takes precedence: the managed file, the global file, then the project's folders from the farthest ancestor to the one the session started in (they ran nearest first before). The baseline opens with a short header that says so, and that the files are standing background to apply where they bear on the task. Every running session with instruction files takes one prompt-cache miss, because its baseline is rendered again with the header. The project memory index (`MEMORY.md`) comes after the project files.
- `ORBIT.local.md` (and the reference vendor's local file while compatibility is on) is looked up in every folder of the walk, after that folder's shared file, and loads even in a folder with no shared file. Keep it out of version control. A repository can ship one too, so the baseline labels it (and every file it imports) as a local variant that carries no approval from the user, in a trusted folder as well as an untrusted one, and the header says a project's file cannot approve a risky action, local variants included. The first-of rule for shared names (`ORBIT.md`, then `AGENTS.md`) is unchanged and applies to the local names separately.
- A file named `ORBIT.md` in the managed folder (`%ProgramFiles%\Orbit` on Windows, `/Library/Application Support/Orbit` on macOS, `/etc/orbit` elsewhere, or `ORBIT_MANAGED_DIR`) is organisation policy: it loads in every project, trusted or not, and `instructions_exclude` cannot remove it. Its imports outside the project load only once the project is trusted. `ORBIT_DISABLE_INSTRUCTIONS`, `orb run --bare` and an agent whose `context.instructions` is `false` switch it off.
- A session whose project files come from two or more different folders sees one short note that the order changed. A worktree inside its main checkout skips the main checkout's shared files above the worktree and keeps its local ones.

**Affects:** people whose instruction files conflict across folders, and administrators who deploy policy.

**What to do:** Put the more specific instruction in the nearer folder; add `ORBIT.local.md` to `.gitignore`.

## Exact forks carry the parent baseline

- `Session.fork` in core takes `prompt: "exact"`. The fork then renders the same epoch baseline as its parent (its first model request repeats the parent's system parts, tools and settled history, and, when the parent is not itself a fork or a subagent child, its cache key and scratchpad folder, because a fork of a fork has its own affinity), because `session.forked` carries the parent's epoch-start values as an optional `baseline`. A default fork is unchanged and writes no `baseline`.
- An exact fork must start at the parent's settled tail; any other boundary fails with `Session.ForkBoundaryError` and publishes nothing. A source that really changed since the parent's last request still produces a normal update in the child.
- The HTTP fork payload does not change. The `session.forked` event type in the generated clients gains the optional `baseline`. `InstructionState.initialize` now takes `{ initial, current }` instead of one value set.

**Affects:** code that calls `InstructionState.initialize` or reads `session.forked` events.

**What to do:** Pass `{ initial, current }` to `initialize`; treat a missing `baseline` as the same as `instructions`.

## New built-in commands: /ide, /terminal-setup, /todos, /vim, and agents you can create

- `/ide` lists the editor windows that have the session's folder open, links the session to the one you pick, and `/ide open` opens the folder in an editor (VS Code, the editors built on it and VSCodium, by their command-line programs, found on `PATH`). Choosing "No editor" closes the link and stops the search until you pick a window again. Outside an editor's own terminal nothing connects by itself; a setting for that is not built yet.
- `/terminal-setup` adds one `shift+enter` binding to the keybindings file of VS Code, or of an editor built on it, after showing you the file and asking. It keeps your comments and other bindings, saves a backup beside the file first, and leaves a file it cannot read as a list exactly as it was. For other terminals it shows the setting to change and copies it to the clipboard. In a terminal where Shift+Enter already works it says so.
- `/todos` shows the session's plan in full, as the plan above the prompt reads it. `/vim` turns `prompt.vim` in `cli.json` on and off.
- `/model`, `/mcp`, `/config` and `/plugin` are aliases of `/models`, `/mcps`, `/settings` and `/plugins`. They open the same dialogs; the argument forms (`/model <name>`) are not built yet.
- `/agents` has a "Create agent" row that writes `agents/<name>.md` under the project's `.orbit` folder or your own config folder, and an "Edit an agent file" row that opens the file in `$VISUAL` or `$EDITOR`. Both are offered only when the server runs on this machine. A new or edited file reaches the server through `POST /api/experimental/config/sources/changed`, which rebuilds the agents without a reload, so questions waiting in other sessions stay open. The text steps of Create can be edited in your editor with the rebindable key `dialog.prompt.editor` (Ctrl+G by default).

**Affects:** people who use the terminal UI; clients of the generated API gain `config.sources.changed`; code that implements `Config.Interface` gains `notify`.

**What to do:** Nothing. A server started with the file watcher off now picks up an agent file when the terminal UI reports it.

## Late language-server problems reach the model as a reminder

- An edit no longer waits for a language server that is not running yet. The first Edit, Write, Patch or NotebookEdit in a language starts its server in the background and returns at once, with no inline error block; the errors that server publishes reach the model through this reminder at a later step. A server that is already running is still waited for (about 3 seconds), so its errors stay inline. The `LSP` tool and other direct callers still wait for a start. A server that was starting when the folder's session ends is stopped (pinned by `test/lsp-reminder.test.ts`).
- When a language server publishes a problem for a file the session changed after the edit tool stopped waiting (about 3 seconds), the problem now reaches the model once, at the start of a later step, as a hidden reminder row. Only the main conversation gets it, and only when a shell tool is offered. A subagent's late problems are reported to its top-level session.
- The reminder lists errors, then warnings, information and hints, at most 10 per file and 30 per step, with the path relative to the project, the line and column, the message, and the code and source when the server sends them. A problem is reported once; a completed compaction makes the ones that remain reportable again. The inline block after an edit is unchanged, except that a diagnostic with no severity now counts as an error there, as it already did in the `LSP` tool.
- Language servers that spell a file's address differently from Orbit (a lower-case Windows drive with an encoded colon) now match the file they published for.
- A server is no longer started for a file that the `LSP` tool would refuse for its size, and a request the server asks to retry sends the document once instead of once per retry.

**Affects:** plugins and clients that read hidden `session.synthetic` rows (kind `lsp-diagnostics`), and servers that were slow to publish.

**What to do:** Nothing. A client that shows reminder rows can show the row's description, which holds counts only.

## The prompt text was rewritten in Orbit's own words

- The prompt texts that ship with Orbit were written from Orbit's own requirements: the base system prompt, the model
  overlays, the new git section, the subagent prompt and its report notes, the plan, todo, task and verification
  reminders, the scratchpad, environment and git snapshot texts, the notes for messages that arrive mid-task, the agent
  listing and several tool descriptions and results. The sections of the base prompt are listed in the note above.
- The section list of the base prompt, and what became of main's git advice, are in the first note under "System
  prompt" above.
- A style without coding instructions drops Scope, Working in code and Evidence. Consent stays, and in it the rule that
  only the user can approve a risky action ahead of time, in the default prompt and in every full model overlay. The
  prompt for local models keeps that rule under How to work.
- The environment block labels the repository line `Git repository`, and the git snapshot labels its fields Branch,
  Pull request target, Configured author, Changes and Latest commits.
- The built-in Explanatory style marks its notes with `Design note:` instead of `Insight:`, and the Learning style
  leaves a comment reading `ORBIT:YOURS` in the source instead of `TODO(human)`, for one small piece at a time. A
  comment that an earlier session left behind under the old marker is ordinary text now.
- The explore agent's description names the depth levels cursory, careful and sweeping.
- The idle reminder of the terminal UI now reads "The session has stopped and the next step is yours" (the notification
  title stays `Orbit`).

**Affects:** people who match on prompt text or section names in tests, hooks or recordings; people who rely on the
`Insight:` or `TODO(human)` markers; every session's first request after the upgrade (the system part changed once, so
the provider's prompt cache is cold for it).

**What to do:** Update recorded requests and any match on prompt text. Nothing else.

## Instruction notes, and an explicit rescan of the instruction files

- Two endpoints add a quick note to the instruction files. `GET /api/location/instructions/note` lists, for the user, project and local scopes in that order, the file a note would go to (`path`), whether it exists, whether that scope's instruction files are loaded in this location (`enabled`) and whether the file is loaded now (`loaded`). `POST /api/location/instructions/note` takes `{ scope, text }` (the text is trimmed and must be 1 to 2,000 characters) and appends it as a bullet; later lines of the note are indented under it.
- A note goes to the file the loader already reads in that scope: the first of `ORBIT.md`, `AGENTS.md` (and the other tool's file name only while compatibility makes it the loader's choice) that exists and is not excluded by `instructions_exclude`. When there is none, the note creates `ORBIT.md` in Orbit's config folder (user), `AGENTS.md` at the project root (project) or `ORBIT.local.md` at the project root (local). A new `ORBIT.local.md` is added to the repository's own `.git/info/exclude`, as an anchored line, unless a git ignore already covers it; no tracked file and no global git file changes. Existing text is never rewritten: the bullet is appended in the file's own line break style, and an existing byte order mark is kept.
- A refusal is `400 InvalidRequestError` with `field: "scope"` and the reason in `kind`: `disabled` (that scope's instruction files are off here, or the location is outside the project root), `unavailable` (an instruction source could not be read, so where the note would load is not known), `excluded` (a pattern of `instructions_exclude` drops the file) or `outside` (in a project that is not trusted, the file leads outside the project through a link; also, trusted or not, the file is a link to a network share, which is never opened or connected to). Nothing is created or changed for any of them. A file that cannot be written (permissions, a lock held by another program) is a `503` for the `instructions` service. A missing default that a pattern excludes is created, and `loaded` is `false` in the answer. In the `GET` listing, `enabled` is `false` for a file that a `POST` would refuse as `excluded` or `outside`, and the project and local `path` is the file as spelled in the project folder.
- After a write, and before answering `GET`, Orbit reads the instruction files again from disk, so the note is in the instruction list at once even when the file watcher is off, and a running session gets it as a chronological instruction update at its next step boundary. This is the new `InstructionDiscovery.rescan()`, with `addRescan` for a source of files to register how it refreshes. Other open locations of the same project see the note through their own file watcher.
- Not built yet: a note typed in a file that ends inside an unclosed HTML comment is appended but the loader strips it, and `loaded` still says `true`.

**Affects:** clients of the generated API gain `instruction.note.targets` and `instruction.note.add`; code that implements `InstructionDiscovery.Interface` gains `addRescan` and `rescan`.

**What to do:** Nothing. A client that offers a `#` note asks the targets first and shows `loaded: false` and the refusal reasons.

## An untrusted folder cannot change the prompt of an agent that exists

A project or local config in a folder that is not trusted can no longer set `agents.<id>.system`, `description` or `initial_prompt` for an agent that is not the folder's alone: one Orbit ships, or one that your own trusted config names, whatever its scope. That includes an agent defined only in a scope that ranks above the project, the flag scope (filled by `--agents`, `--settings`, `ORBIT_CONFIG` and `ORBIT_CONFIG_CONTENT`) or managed settings, which does not exist yet when the project's config is read. Before, that text became the agent's prompt and your `system_prompt` was skipped for it, and for an agent defined only above the project the repository's file was recorded as the agent's source. A file under `agents/` in such a folder is skipped whole for the same agents. An agent that only the folder defines keeps its prompt, and a trusted folder is unchanged. Trust status now lists such an `orbit.json` entry (`system`, `description`, `initial_prompt` or `disallowed_tools`) as holding back `permissions`, so the trust question opens for the folder, and Orbit logs a line for each entry it holds back.

**Affects:** people who open a repository that sets a prompt on a built-in agent, or on an agent they pass with `--agents` or keep in managed settings, before trusting it.

**What to do:** Trust the folder if you want its prompt to apply.

## A provider package written as an absolute file path loads again

A `package` of a provider that is a plain absolute file path (`/opt/providers/acme.mjs`, `C:\providers\acme.mjs`) loads as the `file://` URL of that file. In the compiled binary such a path did not load at all, because the binary never looks a name up in the folder it starts in. A relative path is still refused: it would be read against Orbit's own folder, not the folder of the config that wrote it.

**Affects:** people whose provider config names a package by an absolute file path.

**What to do:** Nothing. Use an absolute path or a `file://` URL, not a relative one.

## The embedded SDK gives `SessionNotFoundError` for an unknown session

`sessions.get` of the embedded Effect client used to fail with the core error `Session.NotFoundError` for a session that does not exist. It now fails with the protocol's `SessionNotFoundError` (with `sessionID` and `message`), the error the HTTP client already gave, so one handler covers both transports.

**Affects:** code that calls `sessions.get` on an embedded `Orbit` from `@orbit/sdk/effect` and catches the core error.

**What to do:** Catch `SessionNotFoundError` (tag `"SessionNotFoundError"`) instead of `Session.NotFoundError`.

## One experimental key does not hide another

A later settings file that has an `experimental` block no longer hides the keys of an earlier block that it does not set. `allow_local_fetch`, `portable_shell_scanner` and `subagent_depth` each take the value of the last file that sets that key, so a project that sets a depth leaves your own `allow_local_fetch`. An untrusted project's block is still withheld. The other nested blocks (`compaction`, `tool_output`, `media`, `shell_tool`, `sandbox`) still take the whole block from the last file.

**Affects:** people who set `experimental` keys in both their own config and a project's.

**What to do:** Nothing.

## A dropped or pasted `.svg` path is no longer read into the prompt, and only absolute image paths attach

Dropping or pasting the path of an `.svg` file used to read the file and put its text into the prompt as if you had typed it, in the full terminal UI and in Mini. The path now stays as the text you pasted and the file is never opened. Only PNG, JPEG, GIF and WebP files attach: a PDF path and an AVIF path stay as typed text too, and a PDF is no longer read and attached whole. A relative image path such as `shot.png` or `assets/logo.png` used to be looked up in the working folder and attached when the file was there; it now stays as typed text and is not read.

Both clients read a drop or a paste the same way. The text is cut into lines, and a line is cut again only at a space that comes right before an absolute path, or before a quote that opens one, since Windows Terminal puts quotes around every path it drops. A piece attaches when, once one pair of quotes around it and (outside Windows) its backslash escapes are taken off, it is an absolute path ending in `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp` that reads as an image; a `file://` URL counts as the path it names. Every other piece stays in the prompt exactly as you pasted it, quotes, backslashes and line breaks included, and is never read. So `/tmp/shot.png /tmp/logo.svg` attaches the PNG and keeps the SVG path, a paste of three lines whose middle line is an image path attaches the image and keeps the first and last lines, and `compare /tmp/shot.png with the mockup` stays as typed with nothing attached, because the piece that starts at the path ends in `mockup`. To show a model an SVG or a PDF, ask it to read the file, or paste the markup yourself.

**Affects:** people who drop SVG or PDF files into the prompt to send their contents, and people who paste a relative image path to attach it.

**What to do:** Ask the agent to read an SVG or a PDF, or paste the markup. To attach an image, drop it or paste its absolute path.

## U+2028 and U+2029 are text inside a line of an instruction file or of front matter

A long line that held U+2028 or U+2029 after a run of fence markers or spaces cost time that grew with the square of the line: one such line of 100 KB in a cloned repository's `AGENTS.md`, or in the front matter of one of its rules, held the reading of the instruction files at the start of a session for tens of seconds, before anyone had trusted the folder. A lone CR inside a front matter line did the same, and so did a long run of empty lines anywhere in a front matter block: 100 KB of them in a rule held that reading for seconds. Such a line or run now takes time in proportion to its length. Front matter is still read as before, by the same YAML and JSON readers, with JavaScript refused; only the step that looked for a block of nothing but comments is Orbit's own now.

The characters are read as part of their line, as a Markdown line ends only at LF, CR or CRLF:

- In an instruction file or a rule, a line that opens a fence or a list item and holds U+2028 or U+2029 opens it. Before, it was read as plain text, so a comment block in the fence or under the item was removed, a heading in the fence opened a section, and an `@` token in the fence was followed.
- In front matter, a value that holds a lone CR, U+2028 or U+2029 gets the same retry as any other value with an unquoted colon or a YAML indicator. A `description: Use when: it fits` line that ends in a stray CR before its CRLF now reads, and a rule whose `paths` line ends in U+2028 or U+2029 keeps its patterns; before, that front matter did not parse, and such a rule applied from the start.

**Affects:** repositories whose instruction, rule or Markdown config files hold U+2028, U+2029 or a stray CR.

**What to do:** Nothing.

## Front matter and workflow YAML whose aliases come to more than their text are not read

In YAML an alias names a value that an anchor wrote earlier, and Orbit's readers handle each alias as a full copy of that value. A file of a few hundred bytes whose anchors each named the one before ten times stood for billions of values, so an agent or skill file like that in a cloned repository ran Orbit out of time and memory while it fingerprinted the project's config, before anyone had trusted the folder. A value is now measured with every alias followed, counting each value and the characters of each string and key:

- **Front matter** of agents, skills, commands, output styles and rules is not read when it comes to more than its text and 10,000, or nests 1,000 levels deep. The file is skipped as a file whose front matter does not parse is, and when it is an agent or a skill in a project's config folder, the trust fingerprint logs one `config file skipped` warning that names it. A rule whose front matter is refused this way waits and matches no read; it does not apply from the start as a rule whose front matter does not parse does. An anchor named a few times reads as before.
- **`orb flow` and `orb eval`** refuse a YAML workflow or suite that comes to more than its text in the same way, with an error that names the file, in every reader of the file.
- **Trust fingerprints.** A config value that comes to more than 4,000,000 values and characters, or nests 1,000 levels deep, is not digested: that kind of that file is `unreadable`, which counts as changed, as a file that cannot be read does, with one `config fingerprint unreadable` warning.

**Affects:** projects whose front matter, workflow or suite files repeat large values through YAML aliases, or nest that deep.

**What to do:** Write the repeated values out, or repeat them less.

## Automatic compaction follows the context window less the summary's room, and a failed one no longer fails the turn

- **Where it starts.** The summary now keeps the smaller of the model's output limit, `output_token_cap` and 20,000
  tokens free, and automatic compaction starts 13,000 tokens below the window that is left (`compaction.buffer`
  replaces the 13,000). The summary never keeps more than half the window, and compaction never starts below half the
  window, so a small window, a model whose output limit fills its window, or a large buffer cannot make every request
  compact. On a 200,000-token window with a 32,000-token output limit it starts at 167,000 tokens; it used to
  start at 180,000. A model with an unknown window never compacts automatically and is never refused locally, as before
  (`session-context-window.test.ts`, "automatic compaction threshold"; `session-runner.test.ts`, "context accounting").
- **A failed automatic compaction keeps the turn going.** The failure is still recorded as a `compaction.failed`
  message, but the request is sent without it. It used to end the step with the compaction's error. Three failures in a
  turn pause automatic compaction until the next turn, and a paused turn also skips the rebuild after a provider
  rejects a request as too long, so the provider's error ends the step. Input steered into a running turn does not
  restart the count.
- **At most one automatic compaction per request.** A retry, a fallback switch or a continuation resends the same
  request and no longer compacts a second time. A resume after the output limit is a new request and is checked again.
- **With automatic compaction off, a request that cannot fit is refused.** When the conversation reaches 3,000 tokens
  below the window that is left, the step fails with the new `context.limit` error, whose message names `/compact`,
  and no request is sent. On a window under about 46,000 tokens the limit is the point where automatic compaction
  would have started (half the window at least), so the refusal comes no earlier than that. Clients show it as they
  show any other failed execution.
- **New event.** `session.context.updated` reports how full the context is after each measured response, and again
  with `stale: true` after each compaction. It is not stored.
- **Native compaction spend.** A native compaction call that reports no usage is recorded with zero tokens, which a
  turn limit reads as unknown spend, and one that fails or is interrupted after the provider began to answer is
  recorded as an estimate (`session-native-compaction.test.ts`). A request the provider refused costs nothing, as
  before. Only a summary compaction call that failed was counted before.

**Affects:** people who set `compaction.buffer` or `output_token_cap`, run with `compaction.auto` off, set
`--max-cost` or `--max-tokens` with native compaction, or read `session.execution.failed` from scripts or SDKs.

**What to do:** Nothing. A buffer you set still sets how far below the window compaction starts, measured from the
window less the summary's room instead of the whole window; lower it if compaction now starts earlier than you want.

## Summary compaction writes a handoff from everything since the last checkpoint

- **One prompt, no verbatim tail.** Every summary compaction, automatic or manual, now sends the same prompt: the
  conversation since the newest checkpoint (that checkpoint's summary included, and the latest exchange too), then a
  request to think in an `<analysis>` block and write a nine-section `<handoff>`. The earlier seven-heading template,
  its "update" variant and the retry that asked again for a missing heading are gone, and a summary no longer keeps
  the newest 15,000 tokens as text beside it. `compaction.keep.tokens` now shapes native compaction only. A checkpoint
  stored with recent text keeps its wrapper and renders as before; one stored without recent text now reaches the model as the resume message below
  (`session-compaction.test.ts`; `session-runner-message.test.ts`, "checkpoint resume message").
- **What is stored.** The `<analysis>` block is never stored: every closed block is removed, and so is one that was cut
  off, through to the end of the reply. The handoff block is the first one that opens outside an analysis, so an analysis that names the `<handoff>` tag is not mistaken for it. The `<handoff>` block is stored under a `Summary:` heading, and runs of blank
  lines collapse to one. A handoff that quotes an `<analysis>` tag is stored whole, with its later sections. A summary that a `compaction` hook supplies is formatted the same way, on a native-compaction model too, and one with nothing left outside the analysis fails as "Compaction produced no summary". A reply that is only an
  unfinished analysis fails as "Compaction produced no summary". A reply that stopped at the output limit is stored as
  it is, where it used to fail (`session-compaction.test.ts`, "analysis never stored").
- **The next request.** A summary checkpoint reaches the model as one user message that says the conversation
  grew past the context window and its earlier part now lives in the summary, followed by the summary. An automatic compaction adds a line telling the
  model to carry on with the interrupted task, through as many messages as it takes, without asking the person
  anything; a manual one does not
  (`session-runner-message.test.ts`).
- **A reply with no text gets one more request.** The first request shares the main request's system prompt, tools and
  settings; any text it returns is used, and a tool call in it is never run. When it returns no text, or fails, one
  fallback request follows, with a one-line system prompt, no media (an image or a document becomes `[image]` or
  `[document]`), no reasoning options from hooks, the session model without its reasoning variant (a model whose own defaults reason still reasons), only the `Read` tool and at most 20,000 output tokens. A second reply without text fails
  as "Compaction produced no summary" (`session-compaction.test.ts`, "a reply with no text gets one fallback request").
  The summary request asks for output sized for the room that request leaves in the window, never less than 3,000 tokens (`session-compaction.test.ts`, "sized for the room it leaves"). A reply with text and a tool call uses the text (same file, "a reply with text and a tool call").
- **Too long to summarize.** A summary request is no longer shortened to fit before it is sent. When the fallback is
  rejected as too long, the oldest round groups are dropped (those that cover the gap the provider reports, or a fifth
  of them), and the request is sent again, at most three times. Then the compaction fails with "This conversation no
  longer fits in a compaction request. Rewind a few messages, then compact again." (`session-compaction.test.ts`, "prompt-too-long").

**Affects:** people who read the stored summary of a compaction, plugins and SDK callers that read
`session.compaction.ended` or the compaction hook's summary, and anyone who relied on the text tail beside a summary.

**What to do:** Nothing. A conversation that is too long to summarize in one request now asks you to rewind a few
messages, where it used to shrink the request in steps.

## `/compact` takes instructions, and a running compaction streams a count, not its reply

- **Instructions.** `/compact focus on tests` in the terminal UI, Mini and ACP adds the text after the command to the
  summary prompt, trimmed. The `session.compact` request, the generated clients and the plugin host take the same text as
  `instructions`; blank text counts as none, and a bare `/compact` is unchanged. A line break inside the text is kept
  on the server route and in ACP (`session-compact.test.ts` in the server, `acp/compaction.test.ts`). In the terminal UI
  Enter at the command list still runs a bare `/compact`; Tab fills in `/compact ` so you can type the text, and a
  project command that is also named `compact` still takes `/compact <text>` (`compact-admission.test.tsx`). Mini
  parses the same spellings and also leaves `/compact <text>` to a project command named `compact` (a bare `/compact`
  stays the built-in) (`prompt.shared.test.ts`, `runtime.queue.test.ts`, `footer.view.test.tsx`).
- **One pending compaction.** A `/compact` with instructions while another compaction is waiting replaces it (the
  waiting one is cancelled); one without instructions, or with the same instructions, joins it and keeps its
  instructions. A compaction that is already running is not waiting, so a new request runs after it
  (`session-compact.test.ts`).
- **A native-compaction model.** A manual compaction with instructions on a model that compacts natively is made as a
  summary compaction, because only a summary can follow them. A bare `/compact` there stays native
  (`session-native-compaction.test.ts`).
- **The streamed event.** `session.compaction.delta` now carries `characters`, the count of reply text received in the
  current summary request (it starts again at zero for each request), instead of the text. Plugins and SDK callers that
  read the reply while it streamed must wait for `session.compaction.ended`
  (`session-compaction.test.ts`).
- **What you see.** After 30 seconds a running compaction in the terminal UI adds how long it has run and an estimate of
  the reply's tokens (the character count divided by four) to its row, and never shows the reply; on a narrow row the
  token figure goes first, then the time (`compaction-progress.test.tsx`). Mini no longer writes the summary as it
  streams: it writes the stored summary whole when the compaction ends (`stream-v2.transport.test.ts`).

**Affects:** plugins and SDK callers that read `session.compaction.delta` text, and Mini users who watched the summary
stream.

**What to do:** Read the summary from `session.compaction.ended`.

## The terminal UI warns when the context is almost full

The full-screen terminal UI now draws the latest `session.context.updated` report of the session in view in the prompt's
footer row, after the model and location, on one line. The line replaces the context bar and gives the footer shortcuts
their place when the row cannot hold both; a very short row cuts it at its end, keeping its start and percent.

- **When it shows.** Only for a report whose state is `warning` or `error` and that is not `stale`. Before any report,
  below the warning band, after a compaction, and for a state this client does not know, the footer is as before.
- **Words.** With automatic compaction on, a muted `N% left before auto-compaction`, also while repeated failures have
  paused it. With it off, `Context almost full (N% left) · run /compact` in the warning or error feedback color.
- **When it hides.** It is hidden while a revert is staged (`/undo`) and drawn again when the revert is cleared. The
  report is forgotten when the session is deleted, another model is selected, the configuration changes, the
  session moves to another location, a revert is
  committed or the event stream reconnects, and the line stays hidden until the next measured response. It is hidden
  too while a narrow footer hides its details for the interrupt hint, and drawn in shell mode as in normal mode.
- **Plugins.** `context.data.session.context(sessionID)` returns the latest report of a loaded session, or `undefined`.
- Mini, ACP, VS Code and SDK hosts draw nothing.

**Affects:** people who use the full-screen terminal UI and run long sessions.

**What to do:** Nothing. Run `/compact` when the line asks for it.

## Old tool results are left out of what the model is sent

The model is no longer sent every old tool result for ever. Before a request, the oldest results of the tools whose
output is bulky and rarely needed again are replaced, in what the model receives, by one line
(`[Earlier tool output cleared to free context space]`), keeping the newest five results.

- **Which results.** Those of `Read`, `Bash` (or `PowerShell`), `Grep`, `Glob`, `WebSearch`, `WebFetch`, `Edit`, `Write`
  and `Patch`, under the names they were recorded with as well (including `bash` and `apply_patch`, which sessions migrated from the first version keep). Notebook edits, language-server calls, MCP tools,
  agents, task output, todo lists and skills are never cleared, nor is a result that the provider ran itself. A failed
  call is cleared like a finished one. The call itself, with its input, stays.
- **When, idle.** On the first request an hour or more after the newest assistant message's response ended (the
  provider's prompt cache has expired by then; time spent waiting for its tools, such as an open permission prompt,
  counts). This applies to every main session, whether the prompt came from the terminal UI, `orb run`, ACP or the SDK:
  unlike the reference, which skips the time trigger outside its interactive thread, the runner has no per-prompt
  source and one session moves between those clients.
- **When, pressure.** Also when automatic compaction is due: the clearing runs first and the compaction only follows if
  the context is still over its threshold. A subagent's session clears nothing, and neither do `/compact` and the
  compaction that recovers from a provider rejection as too long.
- **What stays.** The transcript, the stored results, exports and every client keep the full output; only the request
  changes. Unlike the reference, which shows the results again on the next prompt, the clearing is recorded
  (`session.context.cleared`, with message and call IDs only) and lasts for the rest of the session, after a restart and
  in forks made after it. A revert to a point before it brings the results back.
- **Repeat reads.** A clearing makes the session forget which files it has already shown, so reading a file again after
  a clearing returns its text and not the "unchanged" stub that pointed at the cleared result. A file read earlier can
  still be edited without reading it again.
- **The footer.** The context report is `stale` after a clearing until the next response, and the terminal UI hides its
  warning until then.

Set `compaction.clear` to `false` in your own config to turn it off. An untrusted folder's `orbit.json` cannot set it, as with the
rest of `compaction`.

**Affects:** people with long sessions, and scripts that compare a request with the stored history. The model may ask
for a file or command again that it can no longer see.

**What to do:** Nothing. Set `compaction.clear` to `false` to keep every old result in the request.

## The main thread is told that tool output can be cleared

The baseline of a main conversation now ends its built-in part with a section on tool output, after the scratchpad and
before the entries of the API. It holds one sentence that asks the model to note in its reply anything it will need
again from a tool result, because the output may be cleared later. While `compaction.clear` is on (the default), a
short notice comes first: older tool output is replaced with a short note saying it was cleared, and the output of the
newest five calls is never cleared. The notice follows the setting the clearing itself follows, so it is there exactly
when the session clears.

- **Who gets it.** The main thread on Orbit's own prompt and an exact fork of it. A subagent, an agent with a prompt of
  its own, a `system_prompt` or `system_prompt_file` of yours, `orb run --bare` and a vanilla instance do not, the same
  places the memory guide goes without.
- **When you change the setting.** Turning `compaction.clear` on or off during a session reaches the model as one
  update at its next step; the start of the conversation is not rewritten.
- **Sessions that started before.** They receive the section as an update at their next step.

**Affects:** people who read or compare the first request of a session, and prompt-cache tooling that expects the old
baseline.

**What to do:** Nothing.

## A checkpoint can keep the messages from one point on

A completed compaction can now keep the messages from one point onward, word for word, beside its summary. The checkpoint
stores one fact, `retain`: the ID of the first message it keeps. The summary covers only what came before that message.

- **Nothing sets it yet.** No command, setting or automatic compaction names a message to keep from, so every checkpoint
  Orbit writes today has no `retain` and behaves as before. The field is there for later compaction modes.
- **`session.context`.** When a checkpoint keeps messages, the list holds them before the checkpoint, in the order they
  were recorded: the kept messages, then the checkpoint, then everything after it. The model's request still opens with
  the checkpoint, then the kept messages unchanged, then the newer ones. A checkpoint without `retain` is the first
  message of the list, as before.
- **A stored `retain` that does not fit** (a message that is not in the session, one at or after the checkpoint, an
  instruction update or a compaction, or one from before the previous checkpoint's view) is not trusted: the history then
  also holds what the checkpoint summarized, back to the previous view, and one warning is logged. An imported document
  whose `retain` is not a message ID is refused, and an edited database whose `retain` is not one fails to load that
  history like any other row that does not decode.
- **Reminders.** The plan, todo and verification reminders for the newest prompt stand right before it, after the kept
  messages, as they do in a history that kept nothing. Every reader gives a checkpoint the same kept span: an earlier
  checkpoint of a native model between the kept start and the new checkpoint does not make `session.context` skip it.
- **Forks and reverts.** A fork that includes the checkpoint keeps its kept span; a fork that stops inside the span has
  no checkpoint. A revert to a kept message removes the checkpoint with it, and the history falls back to the one before.
- **Asking for a message that is not there.** A compaction that names a message outside the active history fails with
  `compaction.unavailable` ("The message to keep from is not in the active history") and stores nothing.
- **Automatic compactions.** When a compaction started by the context filling up keeps messages and the checkpoint with
  them would still be at or above the automatic threshold, it is replaced by a full summary that keeps nothing (the model
  is called a second time). A compaction a person asked for is kept as asked.

**Affects:** SDK callers and clients that read `session.context` or the `retain` field of a completed compaction, and
scripts that assume the checkpoint is the first message of the list.

**What to do:** Nothing. Treat a checkpoint with `retain` as the start of the model's view, not of the list.

## After a compaction the model gets its files, subagents, plan and skills back

Every completed compaction (automatic, after an overflow, `/compact`, a provider's own compaction, and in a subagent's
session) now stores one more message right after the checkpoint. It is hidden from clients (it has no description) and
the model reads it after the summary. Before, the model saw only the summary.

- **Files.** The five files the session touched most recently before the compaction (read, edited, written, notebook
  edits and patches, newest first) are read again now and shown as `Read` shows them. A folder that `Read` listed takes
  none of the five places. A file that cannot be read is left out, and the next one is not taken in its place. An image,
  a PDF, a file cut short by `Read`'s page limit or one over 5,000 tokens is named in one line instead, with a pointer
  to `Read`. A file that a read in the part of the history the checkpoint kept shows (any range, but not a read answered
  with the unchanged stub) is not repeated, and the plan file, instruction files such as `AGENTS.md` (rule files
  excepted) and a memory folder's `MEMORY.md` never come back this way.
- **Who decides what is read.** No file is read in a folder that is not trusted. Each file passes, at that moment and on
  its real path, the checks the read tool would make: a link that now leads out of the project, a dangling link, a
  share or device path, a link that leads to a share (which is refused without being opened, so no connection is made
  to the host it names), a deny rule (also on where a link leads, and `external_directory` for a file outside the
  project) or a file outside the project that the session only read keeps it out. A file named only by history (after a
  restart, a fork or an import) is read only when the read tool would read it without asking, so an ask rule such as
  the one on `.env` keeps it out. So does an ask rule on where a file leads once it has become a link.
- **Background subagents** that are still running, or whose result has not arrived, get a note each: still running (do
  not start another), finished, failed (with the error) or stopped.
- **The plan file** of the session comes back with its path and content when it has any, read only from its own place
  in `~/.orbit/plan`. A session whose ID is not of the plain shape (an imported one, for example) gets no plan here.
- **Skills** the session used, through the `Skill` tool, `/skill` or a prompt, before any earlier compaction included,
  come back newest first, each cut to its first 5,000 tokens with a note on how to load the rest.
- **Room.** Files take at most 50,000 tokens and skills 25,000, and both take only what the room below the automatic
  compaction threshold allows after the checkpoint and after the subagent notes and the plan, which are not limited. A
  file or skill that does not fit is left out, and a smaller one after it can still fit. With no room left, files and
  skills are left out. The limits count each file and skill, but not the skills' heading or the lines that join the
  parts, so the message can pass the room by a little. Right after the compaction, while nothing but this message
  follows the checkpoint, it does not start another compaction; the subagent notes and the plan are not limited, so a
  large plan can still bring a later step over the threshold.
- **The todo and task lists survive a compaction.** The message carries them (in its metadata, not its text), so the
  periodic todo reminder after the checkpoint lists them again, until the model writes a new list.
- **A restored file counts as read.** The model can edit a file it was shown here without reading it again, and an
  identical whole `Read` of it answers that the file is unchanged. A file only named in a one-line note, or left out,
  still needs a read before an edit.
- **Failures.** A problem while building this message logs one warning and leaves the compaction completed. A restarted,
  forked, or exported and imported session keeps the message it has and does not build a second one.

**Affects:** everyone whose sessions compact; SDK callers and clients that read `session.context` see one more hidden
`synthetic` message after a completed checkpoint, with `metadata.rehydration`.

**What to do:** Nothing. To keep a file out of this re-read, deny `Read` on it.

## The wording added in this release was written again, and some labels and reason names changed

The texts this release added were rewritten in Orbit's own sentences. These rules of the wording they replace are
among those the tests named here pin: the handoff describes the work in progress, keeps all feedback and every important
concept that came up, and follows compaction instructions from your own or the project's instruction files or from your
messages, beside its own sections (`session-compaction.test.ts`); the line after an automatic compaction bans questions
for the whole continuation (`session-runner-message.test.ts`); the memory guide leaves out how any bug was fixed, gives
what is seen now precedence over a note, saves on request at once within its left-out list, removes on request only
what is to be forgotten (deleting a file only when nothing else is left in it) and takes it out of `MEMORY.md` too,
wants a short index and bans secrets from team memory whoever asks (`memory-instructions.test.ts`,
`memory-team-instructions.test.ts`); the note on an old memory file has what it says checked against the current code
before it is relied on (`memory-store.test.ts`). One rule is
narrower on purpose: when you ask to keep something from the left-out list, the guide has the model ask you only for
what was unexpected in it, where it used to accept what was surprising or worth keeping. The screens show the same
figures under new wording and names, and the usage line of `/cost` has a new format.

- **Model-facing text.** The compaction prompt and its closing line (the nine handoff sections are now Goal, Technical
  ground, Code touched, Errors and corrections, Reasoning so far, The person's messages, Still to do, Where things stand
  and What comes next; the `<analysis>` and `<handoff>` blocks and the `Compaction instructions` section name are kept),
  the line after a summary, the away-summary request, the note about a file changed outside the conversation, the notes
  for skills and running subagents after a compaction, the batch-label and next-message prompts, the memory guide (its
  headings, and the `Reason:` and `Applies when:` lines it asks for in a feedback or project memory), the note on an old
  memory file, the refusal of a secret in team memory, the note on an edit the person revised, the shell tool's timeout
  sentence, the notice when a background command's output passes its size limit, the saved-output wrapper, the line
  for a tool that returned nothing (`(<tool> ran and gave nothing back)`), and the line of an agent's memory block
  with no index entries. The wrapper no longer says that all of a result was saved, because a shell output over 64 MB
  is cut first, and calls its head the opening of up to 2,000 characters. The compaction failure for a conversation too
  long to summarize now reads "This conversation no longer fits in a compaction request. Rewind a few messages, then
  compact again." (`session-compaction.test.ts`, "prompt-too-long").
- **Suggestion and label reasons (API).** `POST …/assist/suggestion` answers with new reason names. The filters: `empty`
  is now `no_text`, `done` `just_done`, `meta_text` `self_reference`, `meta_wrapped` `bracketed`, `error_message`
  `error_text`, `prefixed_label` `labelled`, `too_few_words` `one_word`, `too_many_words` `over_twelve_words`, `too_long`
  `too_many_characters`, `multiple_sentences` `several_sentences`, `has_formatting` `markup`, `evaluative` `verdict` and
  `assistant_voice` `assistant_phrasing`. The session states: `early_conversation` is now `too_early`,
  `last_response_error` `reply_failed`, `cache_cold` `cache_expired`, `pending_permission` `awaiting_approval`,
  `elicitation_active` `awaiting_form`, `plan_mode` `planning` and `aborted` `cancelled` (`subagent`, `busy` and
  `unavailable` stay). `POST …/assist/label` answers `no_text` where it answered `empty`, and `interrupted` where it
  answered `aborted` (`packages/server/test/session-assist.test.ts`).
- **`/context`.** Each renamed text, old to new:
  - Title of the report, of the dialog and of its entry in the command palette: `Context usage` → `Context window`. The
    report's total: `**Tokens:**` → `**In use:**`, whose figures now read `50,000 of 200,000 (25%)` where they
    read `50,000 / 200,000 (25%)`.
  - Categories, in the report and, where it draws them, the dialog: `System prompt` → `Base prompt`, `System tools` → `Tools outside MCP`,
    `MCP tools` → `MCP tool schemas`, `MCP tools (deferred)` → `MCP tool schemas (on demand)`,
    `System tools (deferred)` → `Tools outside MCP (on demand)`, `Custom agents` → `Agent definitions`,
    `Instruction files` → `Instructions`, `Skills` → `Skill listings`, `Messages` → `Conversation`,
    `Autocompact buffer` → `Auto-compaction reserve`, `Compact buffer` → `Compaction headroom` and
    `Free space` → `Room left`. The report marks a tool's token count `(deferred)` → `(on demand)`.
  - Tables of the report: `Usage by category` → `Breakdown`, `System prompt sections` → `Base prompt parts`,
    `Message breakdown` → `Conversation by kind`, `Top tools` → `Heaviest tools` and
    `Top attachments` → `Heaviest added context`. The tables named after a category take its new name.
  - Columns: in Breakdown `Category` → `Part` and `Percentage` → `Share`; in MCP tool schemas
    `Server` → `From server`; in Base prompt parts `Section` → `Part`; in Agent definitions
    `Scope` → `Defined in`; in Instructions `Type` → `Source` and `Path` → `File`; in Heaviest tools
    `Call tokens` → `In calls` and `Result tokens` → `In results`; in Heaviest added context
    `Attachment` → `What was added`.
  - Rows of Conversation by kind: `Tool calls` → `Calls to tools`, `Tool results` → `What tools returned`,
    `Attachments` → `Added context`, `Assistant text` → `Replies` and `User text` → `Prompts`.
  - The dialog alone: `Estimated usage by category` → `Estimated breakdown`, with or without a known window,
    `Loaded` → `Loaded now`, `Available` → `Loaded on demand`, `some are loaded on demand` → `some load on demand`,
    `Suggestions` → `Ways to free room` and `saves about` → `frees about`. Its headings take the categories' new names,
    and each suggestion's title and advice are reworded.

  (`packages/cli/test/run/context-report.test.ts`, `packages/tui/test/component/dialog-context.test.tsx`,
  `packages/tui/test/context-suggestions.test.ts`).
- **`/cost`.** The rows of `orb run "/cost"` are renamed, old to new: `Total cost` → `Spent`,
  `Total API duration` → `Model time`, `Total wall duration` → `Elapsed`, `Total code changes` → `Lines changed`
  (`+12 / -3 lines` where it read `12 lines added, 3 lines removed`), `Usage by model` → `Per model` and, with no
  model yet, `Usage` → `Tokens`. The values start further left, and a model's cost moved from the end of its line to
  just after its name. The dialog's rows take the same names (they were `Total cost`, `API time`, `Wall time`,
  `Code changes`, `By model` and `Usage`). In both, each model's tokens read
  `in 1.2K · out 300 · from cache 500 · to cache 60` where they read
  `1.2K input, 300 output, 500 cache read, 60 cache write`
  (`packages/cli/test/run/cost-run.test.ts`, `packages/tui/test/component/dialog-cost.test.tsx`).
- **`/memory`.** The first row reads Memory across sessions, and still turns the whole of memory on or off, reading as
  well as saving. The others read Project instructions, Personal instructions, Browse saved memories, Browse
  team memories and Browse memories of agent `<name>`, and a file's line reads `File:` or `In the repository:`.
- **Rewind.** The picker asks "Roll back to just before which prompt?", or with no prompt says "This conversation has no
  prompt to return to." The confirm step's last option is `Do nothing`, it names more than two files as "3 files, a.ts
  among them", and its warning reads "Restores only what Orbit's edit tools changed; changes from shell commands or
  outside Orbit stay."
  The message dialog describes Rewind as "roll back to just before this prompt", and the `session.rewind` key as "Roll
  back to an earlier prompt".

**Affects:** scripts and tests that match on any of these texts or labels, SDK callers that read a suggestion's
`reason`, and every session's first request after the upgrade (prompt caches are cold once).

**What to do:** Update matches on the old wording and on the old reason names. Nothing else.

## Building Orbit

### Building and pushing Orbit needs Bun 1.4.5

The repository now pins Bun 1.4.5 (`packageManager` in the root `package.json`, the `bun-types` override, `bun.lock`
and `tools/linux-test/Dockerfile`), up from 1.4.2. Bun 1.4.2 could crash a long-lived parallel test worker on Windows
when a finished test file's global was collected while a FinalizationRegistry cleanup was still queued
(oven-sh/bun#44279, fixed in 1.4.3). The pre-push hook (`.husky/pre-push`) now refuses a Bun older than 1.4.5, and
CI's `setup-bun` installs the pinned version.

**Affects:** people who build Orbit or run its tests from a checkout, and anyone who pushes to the repository.

**What to do:** Upgrade Bun with `bun upgrade` (or install 1.4.5), then run `bun install` again.

## File watching on Windows

### Folders are watched with Bun's own file watcher

On Windows Orbit watched folders (config folders, skill and plugin folders) with Parcel's watcher, whose Windows backend
answered before it had started to read the folder. A file written right after a watch was ready was then lost for good
when the machine was busy (15 of 60 and 18 of 30 tries in a script with 32 busy processes on 16 CPUs), so an edit made
just after a start could be missed until the next one. Orbit now watches folders on Windows with Bun's recursive
`fs.watch`, which is armed when it returns (none of 100 lost in the same script), and reports what Parcel reports for the
cases the tests pin: a case-only rename is a delete of the old name and a create of the new one, an ignored folder and
what is in it are not reported, and a change inside a folder is not an update of the folder. When Windows drops its changes
because too many came at once (an install, a checkout or a build in the watched folder), the watch compares the folder with
what it knew and reports the difference, walking the folder in batches so that the process keeps running, so a file made after
such a burst is heard. Linux and macOS keep Parcel's watcher.

A link in a watched folder (a symlink or a junction) is reported as an entry of its own, as Parcel reports it: the watch
never lists or looks at what the link points to, so a link to a folder outside, to a network share or back to the folder
itself is not read.

**Affects:** Windows users who edit config, skills or plugins while Orbit runs.

**What to do:** Nothing.

### On Linux, a folder tree moved into a watched folder is watched whole

On Linux, Orbit watched a folder with Parcel's inotify backend, which watches a folder made in the watched folder, or
moved into it, only once it reads that folder's creation, and never the folders inside it. A tree moved in with one
rename (an agents or rules folder moved into `.orbit`, an unpacked archive) had none of its inner folders watched, so
an edit there was never seen until Orbit restarted. Now such a watch ends once the folders stop coming, and Orbit
watches the folder again, which watches the whole tree, and reads it again. During a large install or checkout in a
watched folder this happens a few times (5 times for 2000 new folders in a test, each taking up to about 0.3 s, and up
to about 0.9 s on a busy machine). Folders that are left out of a watch, such as `node_modules` and `.git`, do not
cause it. Windows and macOS are unchanged.

**Affects:** Linux users who move folders into config, rules or plugin folders while Orbit runs.

**What to do:** Nothing.

### A plugin that waits for a package or a helper watches only for it

A plugin whose package is not installed yet, or whose helper's folder is not there yet, is loaded again once it is: Orbit
waits for each missing part of the path by its name, in the nearest folder that is there, and reads nothing else in that
folder (before, it watched the whole folder, which could be a `node_modules` of thousands of packages or the home folder).
A configured plugin folder is watched without what its `node_modules` holds, on every platform: an install that makes
`node_modules` is a change of the plugin, and the thousands of files it writes into it are not read or reported.

A package added to a `node_modules` that already held other packages when the plugin was first loaded is heard too, and
the plugin loads without a restart (see "A package added to a local plugin's `node_modules` loads without restarting
Orbit").

**Affects:** people who develop a local plugin and install its packages while Orbit runs.

**What to do:** Nothing.

### Control characters in `orb run` output, CLI JSON dumps, prompts, error lines and log lines are written out

The default format of `orb run` (and `orb -p`) now writes control characters in the answer and in the thinking lines out as
`\x1b`-style escapes; line breaks and tabs stay. `orb debug config`, `orb debug agents`, `orb session export`,
`orb stats --json`, `orb auth export` and `orb auth list --format json` write them as `\uXXXX` in their JSON, which
`JSON.parse` reads back as the original value. The text of `orb auth list` (integration names and credential labels) and
of `orb stats --models` and `orb stats --tools` (model and tool names) writes them out as `\x1b`-style escapes before it
pads its columns.

The interactive prompts and status lines of `orb auth login`, `orb auth logout`, `orb auth switch`, `orb mcp auth` and
`orb session export` (run with no session ID) write out the same characters in what they draw: session titles, MCP server
and integration names, credential labels, form fields, the output of an authentication command and error messages. The
error line that `orb auth export`, `orb auth import`, `orb auth list`, `orb session delete`, `orb session export`,
`orb session list` and `orb stats` print on failure keeps its line breaks and writes the rest out.

`orb mcp list` (server names and errors), `orb models` (model IDs), `orb plugin list` and `orb plugin check` (plugin IDs,
versions and sources), `orb plugin update` (plugin IDs, a failed check and a failed update, whose line breaks stay),
`orb session import` (the imported session's ID) and `orb api` (the status line and the version that a server reports)
write the same characters out as `\x1b`-style escapes. `orb mcp list` pads its names to their written-out width.

The descriptions that a session stores for the "switched to a fallback model" notice and the "Loaded <paths>" notice of
nested instruction files write out control characters in the model names and in the paths. A log value or key that is not
printable ASCII without a space, `=`, `"`, `\` or a backtick is written as quoted JSON in the log file and with
`--print-logs`. `plain` and `progress` also write out U+2028 and U+2029, so a title or file name holding one shows as
`\u{2028}`.

**Affects:** scripts that read the default `orb run` output or the text of `orb auth list`, `orb stats`, `orb mcp list`,
`orb models` or `orb plugin list`, `check` or `update` for control characters, and anything that matches a log value with
such characters or a backtick.

**What to do:** Read `--format json` or `stream-json` when you need the exact text of the answer, and the JSON formats of
the other commands when you need the exact stored value.
