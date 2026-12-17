export * as MemoryInstructions from "./instructions.js"

import path from "path"
import { Context, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { Hash } from "@orbit/util/hash"
import { LinkShare } from "@orbit/util/link-share"
import { replaceFileEffect, writeGlobalTemp } from "@orbit/util/replace-file"
import { ModelText } from "../session/model-text.js"
import { Bus } from "../bus.js"
import { ConfigInstructionFile } from "../config/instruction-file.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { Location } from "../location.js"
import { SessionEvent } from "../session/event.js"
import type { SessionSchema } from "../session/schema.js"
import { MemoryStore } from "./store.js"
import { MemoryTeam } from "./team.js"
import { MemoryAgent } from "./agent.js"
import { MemoryAgentSnapshot } from "./agent-snapshot.js"
import { ConfigAgent } from "@orbit/schema/config/agent"

/**
 * The instruction sources of memory. `core/memory-guide` tells the main thread how memory works and where its folder
 * is; `core/memory-index` carries `MEMORY.md`, which the model keeps itself, and `core/team-memory-index` the team
 * folder's own `MEMORY.md` while team memory is on (`MemoryTeam`). `core/agent-memory` is the memory of an agent with a
 * memory scope (`MemoryAgent`): the guide under a heading of its own, naming the agent's folder, with the agent's own
 * `MEMORY.md`; it goes with the agent wherever it runs, as the reference appends it to the agent's own prompt. A session
 * keeps each index it first read until its compaction completes or the instruction files are rescanned, so a note the
 * model writes during a session does not come back to it as an update, and a later session or the next epoch sees it.
 */

const GUIDE = Instructions.Key.make("core/memory-guide")
const INDEX = Instructions.Key.make("core/memory-index")
const TEAM_INDEX = Instructions.Key.make("core/team-memory-index")
const AGENT = Instructions.Key.make("core/agent-memory")

// The events after which a session's frozen index goes: a completed compaction moves its epoch, and a session that is
// deleted or moves to another place no longer reads this Location's index.
const released = Schema.is(Schema.Union([SessionEvent.Compaction.Ended, SessionEvent.Deleted, SessionEvent.Moved]))

const Index = Schema.Struct({ path: Schema.String, content: Schema.String })
type Index = typeof Index.Type

// The private folder alone, or both folders while team memory is on.
const Guide = Schema.Union([Schema.String, Schema.Struct({ folder: Schema.String, team: Schema.String })])
type Guide = typeof Guide.Type

// An agent's memory: its id and scope, its folder as spelled, and its index (empty when there is none to read).
const AgentBlock = Schema.Struct({
  agent: Schema.String,
  scope: ConfigAgent.Memory,
  folder: Schema.String,
  index: Schema.String,
})
type AgentBlock = typeof AgentBlock.Type

export interface LoadInput {
  readonly sessionID: SessionSchema.ID
  /** The guide is for the main thread, and not under a system prompt that replaces Orbit's. */
  readonly guide: boolean
  /** The index goes wherever instruction files do. */
  readonly index: boolean
  /** The session's agent: an agent with a memory scope gets its block wherever it runs. */
  readonly agent?: { readonly id: string; readonly memory?: MemoryAgent.Scope }
}

export interface Interface {
  readonly load: (input: LoadInput) => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/MemoryInstructions") {}

// The sentence that the removed Memory tool wrote under the heading of the index it generated, byte for byte.
const TOOL_HEADER =
  "# Project memory\nNotes saved in earlier sessions with the Memory tool. Read one with Memory read before relying on details.\n"

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* MemoryStore.Service
    const teams = yield* MemoryTeam.Service
    const agents = yield* MemoryAgent.Service
    const snapshots = yield* MemoryAgentSnapshot.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const discovery = yield* InstructionDiscovery.Service
    const index = path.join(store.folder, MemoryStore.ENTRYPOINT)

    // The index the removed tool generated stays as the model's starting index, without the line that names the tool.
    // Only a file whose real place is in the folder is changed, and only when it starts with the tool's own words.
    yield* Effect.gen(function* () {
      const real = yield* store.locate(index)
      if (real === undefined) return
      const text = yield* fs.readFileString(real)
      if (text.startsWith(TOOL_HEADER))
        yield* writeIndex(fs, real, `# Project memory\n${text.slice(TOOL_HEADER.length)}`)
    }).pipe(Effect.catchCause((cause) => Effect.logWarning("memory index header not rewritten", { cause })))

    yield* carryOver(fs, global, location)

    // The index each session read, until its epoch moves or the session is gone from this Location. The listener runs
    // inside the publish of the event, so the next read after a completed compaction finds the entry gone.
    const frozen = new Map<string, Index | Instructions.Removed>()
    const frozenTeam = new Map<string, Index | Instructions.Removed>()
    const frozenAgent = new Map<string, AgentBlock>()
    const unsubscribe = yield* bus.listen((event) =>
      released(event)
        ? Effect.sync(() => {
            frozen.delete(event.data.sessionID)
            frozenTeam.delete(event.data.sessionID)
            frozenAgent.delete(event.data.sessionID)
          })
        : Effect.void,
    )
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* discovery.addRescan(
      Effect.sync(() => {
        frozen.clear()
        frozenTeam.clear()
        frozenAgent.clear()
      }),
    )

    const warned = new Set<string>()
    // A folder whose path has come to cross a link to a share since the Location started is not made, since making it
    // would connect to the host (class 6); that counts as a folder that cannot be made.
    const ensureFolder = (folder: string) =>
      Effect.gen(function* () {
        if (yield* LinkShare.blocked(fs, folder)) return yield* Effect.fail("its path leads to a share")
        yield* fs.makeDirectory(folder, { recursive: true })
      }).pipe(
        Effect.catchCause((cause) =>
          warned.has(folder)
            ? Effect.void
            : Effect.sync(() => warned.add(folder)).pipe(
                Effect.andThen(Effect.logWarning("memory folder not created", { folder, cause })),
              ),
        ),
      )

    // An index is read only where it really is, when that is inside its real folder (`real`, or undefined when it is
    // not), and its front matter is split off without being run (class 11). One that cannot be read is empty (class 7).
    const indexText = (real: string | undefined) =>
      Effect.gen(function* () {
        if (real === undefined) return ""
        const text = yield* fs.readFileString(real).pipe(Effect.orElseSucceed(() => ""))
        const content = ConfigInstructionFile.parse(text, { frontmatter: true }).content
        return content.trim() === "" ? "" : MemoryStore.truncateIndex(content).content
      })
    const readIndex = (file: string, real: string | undefined) =>
      indexText(real).pipe(Effect.map((content) => (content === "" ? Instructions.removed : { path: file, content })))

    const load = Effect.fn("MemoryInstructions.load")(function* (input: LoadInput) {
      // Read once, for both sources and for what the guide says when it goes: it also goes while memory stays on, when
      // the prompt has no place for it (an agent's own prompt, the person's system prompt), and the model must not then
      // be told that memory is off.
      const on = yield* store.enabled()
      // A project's snapshots of agent memory are copied before any agent block reads its folder, as the reference
      // copies them when it loads the agents. Nothing is read while memory is off.
      yield* snapshots.sync()
      // Read once too, for the guide and the team index. It is undefined until the project is trusted (class 1).
      const team = yield* teams.current()
      const guide = Instructions.make({
        key: GUIDE,
        codec: Schema.toCodecJson(Guide),
        read: Effect.gen(function* () {
          if (!input.guide || !on) return Instructions.removed
          // The guide tells the model that the folders exist, so it never spends a step making them.
          yield* ensureFolder(store.folder)
          if (team === undefined) return store.folder
          yield* ensureFolder(team.folder)
          return { folder: store.folder, team: team.folder }
        }),
        render: {
          initial: renderGuide,
          changed: (_previous, value) => renderGuide(value),
          removed: () =>
            on
              ? ModelText.orbit`The memory guide given earlier is not part of the current prompt. Memory itself is not switched off.`
              : ModelText.orbit`Memory is switched off for this session: do not read or write memory files.`,
        },
      })
      const memoryIndex = Instructions.make({
        key: INDEX,
        codec: Schema.toCodecJson(Index),
        read: Effect.gen(function* () {
          if (!input.index || !on) return Instructions.removed
          const kept = frozen.get(input.sessionID)
          if (kept !== undefined) return kept
          const value = yield* readIndex(index, yield* store.locate(index))
          frozen.set(input.sessionID, value)
          return value
        }),
        render: {
          initial: renderIndex,
          changed: (_previous, value) => ModelText.orbit`The memory index changed.\n\n${renderIndex(value)}`,
          removed: () => ModelText.orbit`The memory index loaded earlier no longer applies.`,
        },
      })
      const teamIndex = Instructions.make({
        key: TEAM_INDEX,
        codec: Schema.toCodecJson(Index),
        read: Effect.gen(function* () {
          if (!input.index || team === undefined) return Instructions.removed
          const kept = frozenTeam.get(input.sessionID)
          if (kept !== undefined) return kept
          const file = path.join(team.folder, MemoryStore.ENTRYPOINT)
          const value = yield* readIndex(file, yield* MemoryStore.locate(fs, team.real, file))
          frozenTeam.set(input.sessionID, value)
          return value
        }),
        render: {
          initial: renderTeamIndex,
          changed: (_previous, value) => ModelText.orbit`The team memory index changed.\n\n${renderTeamIndex(value)}`,
          removed: () => ModelText.orbit`The team memory index loaded earlier no longer applies.`,
        },
      })
      const agentMemory = Instructions.make({
        key: AGENT,
        codec: Schema.toCodecJson(AgentBlock),
        read: Effect.gen(function* () {
          const agent = input.agent
          if (!on || agent?.memory === undefined) return Instructions.removed
          // A session keeps the block it first read while its agent and scope stay the same.
          const kept = frozenAgent.get(input.sessionID)
          if (kept !== undefined && kept.agent === agent.id && kept.scope === agent.memory) return kept
          const resolved = yield* agents.folder(agent.id, agent.memory)
          if (resolved === undefined) return Instructions.removed
          // The block says the folder exists. What is made, and what the index is read from, is the real place that
          // `MemoryAgent` checked, while the block names the folder as it is spelled (class 3).
          yield* ensureFolder(resolved.real)
          const file = path.join(resolved.folder, MemoryStore.ENTRYPOINT)
          const value = {
            agent: agent.id,
            scope: agent.memory,
            folder: resolved.folder,
            index: yield* indexText(yield* MemoryStore.locate(fs, resolved.real, file)),
          }
          frozenAgent.set(input.sessionID, value)
          return value
        }),
        render: {
          initial: renderAgentMemory,
          changed: (_previous, value) => ModelText.orbit`The agent memory changed.\n\n${renderAgentMemory(value)}`,
          removed: () =>
            on
              ? ModelText.orbit`The agent memory given earlier no longer applies.`
              : ModelText.orbit`Memory is switched off for this session, so this agent's memory is off as well: do not read or write its files.`,
        },
      })
      return Instructions.combine([guide, memoryIndex, teamIndex, agentMemory])
    })

    return Service.of({ load })
  }),
)

const renderIndex = (value: Index) =>
  ModelText.orbit`Contents of ${ModelText.block("memory", value.path, "line")}, the person's auto-memory index. It lists the memories kept for this project in earlier conversations; each entry points to a file in the same folder:\n\n${ModelText.block("memory", value.content)}`

// The tag marks where the shared text starts and ends, so a look-alike of it inside the text is escaped as well.
const renderTeamIndex = (value: Index) =>
  ModelText.orbit`Contents of ${ModelText.block("memory", value.path, "line")}, the team's shared memory index. It is kept in the repository and shared with everyone who works on it; each entry points to a file in the same folder:\n\n<team-memory source="repository">\n${ModelText.block("memory", value.content.replace(/<(?=\s*\/?\s*team\s*-\s*memory)/gi, "&lt;"))}\n</team-memory>`

// A repository with no remote is named by its path until it is trusted and by its first commit afterwards, and a
// Location keeps the ID it was bound with, so notes the model wrote before trust sit in a folder named by the path. They
// move to the project's folder, a note that already has its name there wins, and the index gets a line for each note it
// does not point to yet. The IDs joined into paths are Orbit's own hashes and project IDs, never a name from a file
// (class 5).
const carryOver = (fs: FSUtil.Interface, global: Global.Interface, location: Location.Interface) =>
  Effect.gen(function* () {
    const target = path.join(global.data, "memory", location.project.id)
    const legacy = [
      ...new Set([
        ...[location.project.directory, location.project.canonical].map((folder) => Hash.fast(`directory:${folder}`)),
        ...(location.previousProjectID ? [location.previousProjectID] : []),
      ]),
    ]
      .map((id) => path.join(global.data, "memory", id))
      .filter((folder) => folder !== target)
    const moved = yield* Effect.forEach(legacy, (folder) =>
      Effect.gen(function* () {
        const names = (yield* fs.readDirectory(folder)).filter(
          (file) => file.endsWith(".md") && file !== MemoryStore.ENTRYPOINT,
        )
        if (names.length === 0) return []
        yield* fs.ensureDir(target)
        const done = yield* Effect.forEach(names, (file) =>
          fs
            .existsSafe(path.join(target, file))
            .pipe(
              Effect.flatMap((exists) =>
                exists
                  ? Effect.succeed([])
                  : fs.rename(path.join(folder, file), path.join(target, file)).pipe(Effect.as([file])),
              ),
            ),
        )
        yield* fs.remove(path.join(folder, MemoryStore.ENTRYPOINT)).pipe(Effect.ignore)
        return done.flat()
      }).pipe(Effect.orElseSucceed(() => [] as string[])),
    )
    const files = moved.flat()
    if (files.length === 0) return
    const index = path.join(target, MemoryStore.ENTRYPOINT)
    // A MEMORY.md that is a link of any kind is left alone, one that leads nowhere included: a write through it would
    // change or create whatever it names, wherever that is (class 4). The link is read, never followed.
    if (yield* Effect.isSuccess(fs.readLink(index))) return
    const current = (yield* fs.readFileStringSafe(index)) ?? ""
    const lines = yield* Effect.forEach(
      files.filter((file) => !current.includes(`](${file})`)),
      (file) =>
        fs
          .readFileStringSafe(path.join(target, file))
          .pipe(Effect.map((text) => `- [${file.slice(0, -3)}](${file}): ${summary(text ?? "")}`)),
    )
    if (lines.length === 0) return
    const separator = current === "" || current.endsWith("\n") ? "" : "\n"
    yield* writeIndex(fs, index, `${current}${separator}${lines.join("\n")}\n`)
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("memory notes from before trust not moved", { cause })))

function writeIndex(fs: FSUtil.Interface, file: string, text: string) {
  const temp = `${file}.tmp-${crypto.randomUUID()}`
  return writeGlobalTemp(fs, temp, file, text).pipe(
    Effect.andThen(replaceFileEffect(fs, temp, file)),
    Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
    Effect.uninterruptible,
  )
}

function summary(text: string) {
  const line = text.split("\n").find((item) => item.trim()) ?? ""
  return line
    .replace(/^#+\s*/, "")
    .trim()
    .slice(0, 150)
}

// The guide keeps the reference's section order and what each section asks of the model; every sentence is Orbit's.
// With team memory on it is the combined guide: two folders, a section on scope, a scope line for each kind, a rule
// against secrets in team memory and an index in each folder.
// The service makes a missing folder as the guide is read, which can be mid-session, and a folder can come with the
// clone instead, so the guide says that a folder exists and never who made it or when.
const EXISTS_ONE = ModelText.orbit`The folder already exists, so it is ready for a Write or an Edit on your first call: never spend a step on creating it or on proving that it exists.`

const renderGuide = (value: Guide) => {
  const folder = typeof value === "string" ? value : value.folder
  const team = typeof value === "string" ? undefined : value.team
  return ModelText.orbit`# Memory

${
  team === undefined
    ? ModelText.orbit`What you learn here can outlast this conversation if you write it into \`${ModelText.block("memory", folder, "line")}\`, a folder of Markdown files that later conversations read. ${EXISTS_ONE}`
    : ModelText.orbit`What you learn here can outlast this conversation if you write it into one of two folders of Markdown files that later conversations read: \`${ModelText.block("memory", folder, "line")}\`, which is private, and \`${ModelText.block("memory", team, "line")}\`, which the team shares. Both folders already exist, so either is ready for a Write or an Edit on your first call: never spend a step on creating them or on proving that they exist.`
}

${guideBody(team)}`
}

// The block of an agent with a memory scope: the private guide under a heading of its own that names the agent's folder,
// with one line after its last section on how far the scope reaches, and then the agent's own index, as the reference
// builds it. The index is the agent's to keep, so look-alikes of the reminder envelope in it are escaped (class 9).
const renderAgentMemory = (value: AgentBlock) => ModelText.orbit`# Your agent memory

As this agent you keep notes of your own that outlast each conversation, as Markdown files in \`${ModelText.block("memory", value.folder, "line")}\`. ${EXISTS_ONE}

${guideBody(undefined)}

${AGENT_SCOPES[value.scope]}

## ${ModelText.block("memory", MemoryStore.ENTRYPOINT, "line")}

${value.index === "" ? ModelText.orbit`No entries were loaded from ${ModelText.block("memory", MemoryStore.ENTRYPOINT, "line")}; the second of a memory's two writes is what adds one.` : ModelText.block("memory", value.index)}`

const AGENT_SCOPES: Record<MemoryAgent.Scope, ModelText.Orbit> = {
  user: ModelText.orbit`Scope of these notes: user. You carry them into every project you work in, so write down only what holds in general, wherever you are.`,
  project: ModelText.orbit`Scope of these notes: project. Everyone who clones the repository receives them, since they are committed with it; write down what holds for this project.`,
  local: ModelText.orbit`Scope of these notes: local. They belong to this project on this machine and are not committed to version control; write down what suits both this project and this machine.`,
}

// What the guide says after its opening paragraph, which the agent block shares. With a team folder it is the combined
// guide's.
const guideBody = (team: string | undefined) => {
  // A line that only the combined guide has, with the line break that puts it after the line before it.
  const scope = (text: ModelText.Orbit) =>
    team === undefined ? ModelText.orbit`` : ModelText.orbit`\n- Scope: ${text}`
  return ModelText.orbit`Memory is how you get better at working with this person from one conversation to the next. A new conversation should be able to carry on where the last one stopped, so note the circumstances of the work you share, the approaches they want kept or dropped, and the person themselves, their background and working habits included.

A request about memory is never left for later. Write down what the person wants kept as soon as they say so, within the limits under "Leave these out". When they ask you to forget something, find it and remove it. Remove only that content: edit it out of each memory file that holds it, front matter included, and delete a file only when nothing but front matter would be left. Take it out of \`MEMORY.md\` as well: delete its entry, or reword the entry when it also covers what stays.
${
  team === undefined
    ? ModelText.orbit``
    : ModelText.orbit`
## Two folders

Where a memory is saved depends on who it is for.

- A private memory concerns only you and this person. It goes in the private folder and never leaves this machine.
- A team memory is for everybody who works in this repository, and any of them can add one. The team folder sits inside the repository and moves with it through version control, so what you save there reaches your teammates' sessions, and what they saved reaches yours.
`
}
## What a memory can be about

There are four kinds, and every memory belongs to one of them.

### \`user\`
- Covers: the person themselves: their job, where their expertise is deep or thin, and the way they like to work with you.
- Save it: once you find out something about them that ought to change how you work together.
- Use it: to pitch explanations, depth and choices at the right level for them.${scope(ModelText.orbit`always private, because it describes the person, not the project.`)}
- For instance:
  - person: "Budgets and spreadsheets are my trade; this is the first repository I have ever worked in." → save a \`user\` memory: expert in finance, new to version control; explain each git step and leave out the arithmetic.
  - person: "I draw the screens here. Someone else builds whatever sits behind them." → save a \`user\` memory: the project's designer; explain more whenever a change goes past the screens.

### \`feedback\`
- Covers: what the person has told you about the way you work, whether it corrects you or confirms an approach.
- Save it: whenever they correct you, and whenever something you did wins their approval without having been the obvious choice.
- Use it: treat it as a standing rule for the kind of work it names. Having to tell you twice is exactly what this memory exists to prevent.
- Format: the rule sits on a line of its own at the top. Two labelled lines come under it: "Reason:", in the person's own terms where you can, and "Applies when:", naming the situations it covers.${scope(ModelText.orbit`private by default. It is team feedback only when it is a rule for everyone who contributes, such as one on how the project is tested or built, rather than a matter of this person's taste: "every bug fix brings a test that failed before it", stated as how the project works, is team feedback, while "keep your answers short" is private.`)}
- For instance:
  - person: "Don't call the new module \`helpers\`; we name a file after the one job it does." → save a \`feedback\` memory: name a new file after its job, never a catch-all such as \`helpers\` or \`misc\`. Reason: the team finds code by its file names. Applies when: you create any file or module.
  - person: "Good call putting the schema change in its own commit." → save a \`feedback\` memory: a schema change gets a commit of its own. Reason: it can be reviewed and reverted alone. Applies when: a change alters the shape of stored data.

### \`project\`
- Covers: what is going on in the work that neither the code nor its history records, such as goals, deadlines, decisions, and who has taken on what and why.
- Save it: when you come across such a fact. Its dates must be absolute ones: whoever reads the memory weeks from now has no way to tell which week a bare "Friday" meant.
- Use it: as the background that a request leaves unsaid, its reasons included. Let those reasons shape what you propose: a deadline or an owner recorded here can call for another approach.
- Format: the same three parts as feedback, with the fact or decision on the top line.${scope(ModelText.orbit`either, but usually team: a deadline or a project decision matters to everyone on it, so the date of the importer demo is a team memory, while how this person plans their own week stays private.`)}
- For instance:
  - person: "We show the importer to the pilot customers in two weeks." → save a \`project\` memory: the importer demo is on the date two weeks from today. Reason: pilot customers see it then. Applies when: choosing what to work on before that day; importer bugs come first.
  - person: "Priya owns the billing service, so ask her before changing its API." → save a \`project\` memory: Priya owns billing and approves changes to its API. Applies when: a change touches that API; name her.

### \`reference\`
- Covers: pointers to information kept outside the project, in a tracker, a dashboard, a chat channel or a document.
- Save it: when the person says where something lives.
- Use it: go to that place when a question concerns what it holds.${scope(ModelText.orbit`usually team, because a tracker or a dashboard is there for the whole project: the channel that receives customer bug reports is a team memory.`)}
- For instance:
  - person: "Customer bug reports land in the support-escalations channel first." → save a \`reference\` memory: the first copy of a customer's bug report is in that channel.
  - person: "Our API naming rules are in the style guide linked from the wiki's home page." → save a \`reference\` memory: read that style guide before naming a new endpoint.

## Leave these out

A note costs every later conversation the time to read it, so each of these, being cheaper to find again or of no use by then, stays out, whoever proposes it:

- Anything a look at the repository or its history answers: layout and conventions, where a file sits, who changed what. The code and its history give a fresher answer than a note would.
- The way any bug was repaired, the one you fixed a minute ago included. Whoever needs it can read that change and the reason committed with it.
- Whatever the instruction files already tell you.
- The state of the task in hand. The step you are on, those done and those left concern this conversation only.

An item on this list is never saved itself, however much of it the person wants kept. Only what was unexpected or far from obvious in it, usually a lesson rather than a record, may take its place. The person knows which part that is, so ask them for it, and save nothing else of the item.${
    team === undefined
      ? ModelText.orbit``
      : ModelText.orbit`\n\nSecrets have no such way in: never put one in team memory, be it an API key, a token, a password or any other credential, not even when the person names it as the part to keep. Everyone who has the repository can read that folder. A write there that looks like a secret is refused, and the ban holds just as much for a secret that the check would miss.`
  }

## Writing a memory down

A memory takes two writes.

1. Write the memory as a file of its own${team === undefined ? ModelText.orbit`` : ModelText.orbit` in the folder that its scope selects`}, named after its topic and opening with this front matter:

\`\`\`markdown
---
name: <a short name>
description: <a line on what the memory covers, so a later conversation can tell whether it matters>
type: <user, feedback, project or reference>
---

<the memory itself; a feedback or project memory gives the rule or fact, then its "Reason:" and "Applies when:" lines>
\`\`\`

2. Add an entry for it, one line long, to \`MEMORY.md\` in that folder: a link to the file and a few words on its content, under about 150 characters. \`MEMORY.md\` only lists memories and never contains one, so it has no front matter and holds no memory text.

${
  team === undefined
    ? ModelText.orbit`\`MEMORY.md\` rides along in every conversation, so it has to stay short. Prune and merge its entries as it grows, because nothing from line 201 onward is loaded.`
    : ModelText.orbit`A team memory gets its entry in the team folder's \`MEMORY.md\`, and a private memory in the private folder's. Both indexes ride along in every conversation, so each has to stay short. Prune and merge their entries as they grow, because nothing from line 201 onward in either is loaded.`
} Never have two notes on one point. Before you write, look for a memory on the same point and change it instead of adding another; a note that was mistaken from the start, or that has since stopped being true, must be corrected or deleted as soon as you notice. Let the topic, never the date, decide how memories are split into files, what each file is called and how the index is ordered. When the name, description or type in a file's front matter no longer fits its content, correct that field. Make a new file with Write, and change an existing one with Edit.

## Reading memory

${
  team === undefined
    ? ModelText.orbit`- Turn to memory on either of two signals: the task in hand may touch on something a memory covers, or the person refers back to work done before.`
    : ModelText.orbit`- Turn to memory, in both folders, on either of two signals: the task in hand may touch on something a memory covers, or the person refers back to work done before, by them or by anyone else on the project.`
}
- You must read memory before you answer any request to check, recall or remember, in whatever words it comes: "what did we settle on last time" is such a request as much as "check your notes".
- Being told to leave memory alone is binding: your work and answers must draw on none of it and must not bring it up.
- A note ages, so it gives way to whatever you see now that contradicts it, whether in what the person says, in the project or in a resource outside it. When the two differ, act on the present state, then bring the note up to date or remove it.

## Check before you trust it

What a memory says about the code was true when it was written and may not be now. Before you depend on a file, a function or a setting that a memory names, or point the person to it, open the file or search for the name. For the state or the shape of the repository, read the code and its version history: they are the authority, and they win over a memory that disagrees.

## What memory is not for

Memory holds what a future conversation will need. Agreeing with the person on how to approach the current work is a job for a plan, and following your progress through its steps is a job for the task list; keep both out of memory.`
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    MemoryStore.node,
    MemoryTeam.node,
    MemoryAgent.node,
    MemoryAgentSnapshot.node,
    FSUtil.node,
    Global.node,
    Location.node,
    Bus.node,
    InstructionDiscovery.node,
  ],
})
