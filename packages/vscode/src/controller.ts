import {
  ClientError,
  isPermissionModeForbiddenError,
  isPermissionModeUnavailableError,
  type OrbitClient,
  type OrbitEvent,
  type PermissionMode,
  type PromptEditorContext,
  type SessionMessageInfo,
  type SessionRewindFiles,
  type TrustStatus,
} from "@orbit/client"
import { body, plain } from "@orbit/flow/plain"
import { PermissionView } from "@orbit/schema/permission-view"
import { SessionMessage } from "@orbit/schema/session-message"
import { trustCommand, untrustedMessage } from "@orbit/util/trust-advice"
import path from "node:path"
import { contextLine, place } from "./context.js"
import {
  formInlineLimit,
  modeNames,
  type FileChange,
  type FormRequest,
  type Item,
  type ModeView,
  type Model,
  type Todo,
  type TrustView,
  type WorkflowAgent,
} from "./protocol.js"
import type { Folders, Outcome } from "./review.js"
import { asksTrust, readStatus, trusted, view, type TrustGrant } from "./trust.js"
import { legacyToolName } from "./tool-name.js"

export type Update =
  | { readonly type: "item"; readonly item: Item }
  /** An item drawn earlier is taken away: it belonged to an attempt that a later one replaced. */
  | { readonly type: "remove"; readonly id: string }
  /**
   * Whether the session is running. `read`: the state the server gave when the chat connected again, which says nothing
   * about a run having ended, since that end may have fallen in the gap.
   */
  | { readonly type: "busy"; readonly busy: boolean; readonly read?: boolean }
  /**
   * The event stream dropped (`lost`), or connected again after it had dropped (`open`). The chat connects again by
   * itself; a run that was busy stays busy.
   */
  | { readonly type: "connection"; readonly state: "lost" | "open" }
  | { readonly type: "title"; readonly title: string }
  | { readonly type: "plan"; readonly todos: ReadonlyArray<Todo> }
  | { readonly type: "form"; readonly form: FormRequest }
  /** The folder is untrusted and holds something back (`trust`), or is not. `unchecked`: the server cannot say. */
  | { readonly type: "trust"; readonly trust: TrustView | undefined; readonly unchecked: boolean }
  /** One line for the log: a trust read that failed and left the last answer standing. */
  | { readonly type: "log"; readonly text: string }
  /** The permission mode to show, as the server last confirmed it. */
  | { readonly type: "mode"; readonly view: ModeView }
  /** The session's history did not load (`failed`), so nothing is sent to it until a retry loads it; or it now has. */
  | { readonly type: "history"; readonly failed: boolean }

/** What the person answered when asked whether to trust the folder: "later" is "Not now", and so is closing the question. */
export type TrustAnswer = "trust" | "later"

/**
 * How long the extension waits on the server: `read` for a read, `trust` for a read of the folder's trust, before it
 * carries on without an answer, `grant` for a change, and `prompt` for a prompt's admission, which is sent once more
 * when it gives up.
 */
export const limits = { read: 2_000, trust: 2_000, grant: 10_000, prompt: 10_000 }

/**
 * How many live events of a session wait for its history to load, or to load again after it failed. Past it the oldest
 * goes first: a history read after that event shows it.
 */
export const heldEvents = 1_000

/** What the chat reads from the person's settings: `orbit.allowDangerouslySkipPermissions`, read when it is needed. */
export interface Options {
  readonly allowBypass: () => boolean
}

// The permission modes in the order the server's ring lists them, which is the order the menu shows them in.
const modes: ReadonlyArray<PermissionMode> = ["default", "accept-edits", "plan", "bypass", "auto", "dont-ask"]

/**
 * One chat in one workspace folder, driven entirely through the Orbit server API. It turns the server's event stream
 * into chat items and knows nothing about VS Code, so it runs the same in tests.
 *
 * Whether the folder is trusted is the server's to say. The chat asks the server before it starts any work, shows what
 * the answer holds back, and asks the person once, through `ask`, whether to trust the folder. The folder is one value
 * from the first read to the work: the server names the project's root in its answer, that root is what the question
 * shows and what a grant is made for, and the work happens in the folder VS Code opened, which the server maps to the
 * same project. `limits` is the time each wait on the server may take.
 */
export class Controller {
  private session: string | undefined
  private model: Model | undefined
  // The mode chosen before the chat has a session, which its create asks for.
  private chosen: PermissionMode | undefined
  // Before the chat has a session, what the server last said about a create here: the mode one that asks for none starts
  // in, and whether bypass is available to it. `older` for a server that does not say, which predates the permission
  // modes. Until it has said, `reading`, and `failed` or `unsupported` when it could not.
  private start:
    | { readonly mode: PermissionMode; readonly bypass: boolean }
    | "older"
    | "reading"
    | "failed"
    | "unsupported" = "reading"
  // The number of the newest read of `start`, so that an answer older than starting over is never shown.
  private starts = 0
  // Every read and change of the mode waits for the one before it, so a slow read never shows a mode older than the
  // answer of a change that came after it.
  private modeQueue: Promise<unknown> = Promise.resolve()
  // The session that `open` could not load, whose button keeps the error until a retry opens it again. Nothing is sent
  // to it meanwhile, since its reply could not be drawn.
  private unloaded: string | undefined
  // The session `open` is loading, or could not load, and its live events that arrived meanwhile, up to `heldEvents`.
  // They wait here until a history is drawn and its state handed on, and are then folded on top of it, so that none is
  // drawn on a view the history then replaces. Questions do not wait: no history holds them.
  private loading: { readonly session: string; readonly events: OrbitEvent[] } | undefined
  // The forms handed on to be asked, so that a form the pending list names again is not asked twice.
  private readonly forms = new Set<string>()
  // The questions answered, dismissed or closed anywhere, asks and forms alike, whether or not the chat drew them. A
  // pending list read before that can still name one, and it is not drawn or asked from that list.
  private readonly settled = new Set<string>()
  private readonly started = new Map<string, number>()
  private readonly items = new Map<string, Item>()
  // The streamed parts whose last delta ended in a carriage return. A stream can split a CRLF across two deltas, so that
  // return waits for the next delta: `body` reads the pair as one line break, and writes out only a return that is alone.
  private readonly returns = new Set<string>()
  // A failed step waits here: a later step of the same run usually recovers from it, and then it is not shown.
  private held: { readonly id: string; readonly text: string; readonly message: string } | undefined
  // The text item drawn last, with the assistant message it came from, while nothing else has been drawn after it. `open`
  // also hands on whether the history recorded that message's step as failed, which the live chat otherwise learns from
  // the failure it holds.
  private last: { readonly message: string; readonly id: string; readonly failed?: boolean } | undefined
  // A cut-off stream that the runner continues: the item its continuation's first text carries on, and that text so far.
  private carried: { readonly id: string; readonly text: string } | undefined
  // The text parts drawn in another part's item, as `carried` set them up.
  private readonly joined = new Map<string, { readonly id: string; readonly text: string }>()
  // The assistant message each tool card came from, by the card's item ID, which names only the call.
  private readonly calls = new Map<string, string>()
  // The event stream: not yet connected, connected, or dropped after it had connected.
  private stream: "waiting" | "open" | "lost" = "waiting"
  // Counts the changes of busy, and of the session, so that a read of busy answered after a newer one is not applied.
  private shifts = 0
  private readonly owned = new Map<string, Promise<boolean>>()
  private readonly abort = new AbortController()
  // The prompt being admitted, whose admission Stop cancels.
  private admitting: { stopped: boolean } | undefined
  // The last trust answer. A read that fails leaves it as it was, because a dropped connection says nothing about trust.
  private status: TrustStatus | undefined
  // The server has no trust routes: it is older than workspace trust.
  private unchecked = false
  // Some trust read has been answered, with a status or with a 404. Until then nothing is known about the server, and a
  // slow 404 from an old server looks the same as no answer, so no call that boots the folder's location goes out.
  private answered = false
  // The number of the newest read that was applied, so that a slow answer never replaces a newer one.
  private reads = 0
  private applied = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  // Folders (the server's, by name) that the person answered "not now" for, until this chat is closed.
  private readonly dismissed = new Set<string>()
  private deciding: Promise<TrustGrant | undefined> | undefined
  // The first trust read. A call that boots the folder's location waits for it: on a server older than workspace trust
  // that boot imports the folder's plugins, so it must not go out before the server is known to be new enough.
  private readonly first: Promise<unknown>

  constructor(
    private readonly client: OrbitClient,
    private readonly directory: string,
    private readonly emit: (update: Update) => void,
    private readonly ask: (trust: TrustView) => Promise<TrustAnswer>,
    private readonly wait = limits,
    private readonly options: Options = { allowBypass: () => false },
  ) {
    void this.listen()
    this.first = this.read()
    this.showPending()
    void this.readStart()
  }

  /** Models available in this folder, for the picker. */
  async models(): Promise<ReadonlyArray<Model>> {
    if (!(await this.usable())) return []
    const list = await this.client.model.list({ location: { directory: this.directory } })
    return list.data.map((item) => ({ providerID: item.providerID, id: item.id, name: item.name }))
  }

  /** The model for the next prompt; applied to the current session too. */
  async select(model: Model) {
    this.model = model
    if (this.session && (await this.usable()))
      await this.client.session.switchModel({
        sessionID: this.session,
        model: { providerID: model.providerID, id: model.id },
      })
  }

  /**
   * Chooses the permission mode. Before the chat has a session the choice waits for the create, which asks for it. With
   * a session the server sets it on the session's root, and the chat shows what the server answers and nothing else
   * (class 8): a refusal is one note with the server's reason, and the mode is read again (classes 7 and 13). Bypass is
   * asked for only when the person's own setting allows it.
   */
  async setMode(mode: PermissionMode): Promise<ModeView | undefined> {
    const sessionID = this.session
    if (!sessionID) {
      // A menu drawn before the setting was turned off, or before the server took bypass back, may still offer bypass;
      // choosing it then keeps the last choice.
      if (mode !== "bypass" || this.offersBypass()) this.chosen = mode
      this.showPending()
      return undefined
    }
    const changed = await this.change(sessionID, mode)
    if (changed.why !== undefined) this.note(unchanged(changed.why), "error")
    return changed.view
  }

  /**
   * Reads the session's mode again, from the button's error state. A session whose history did not load is opened again,
   * which reads both. Before the chat has a session, it reads the mode the chat starts in again.
   */
  async retryMode() {
    const sessionID = this.session
    if (!sessionID) {
      this.start = "reading"
      this.showPending()
      return this.readStart()
    }
    if (this.unloaded === sessionID)
      return this.open(sessionID).catch((error: unknown) =>
        this.emit({ type: "log", text: `could not open the session: ${message(error)}` }),
      )
    this.showMode(sessionID, "reading")
    await this.readMode(sessionID)
  }

  /**
   * Sets the global output style; null returns to the default. The call names no folder, so the server answers it in its
   * own working folder, which an old server would boot: it is made only once the server is known to be new enough.
   * Returns false when it was not made.
   */
  async outputStyle(style: string | null) {
    if (!(await this.usable())) return false
    await this.client.config.update({ output_style: style })
    return true
  }

  /** This folder's sessions, newest first, for the history picker. */
  async sessions() {
    const list = await this.client.session.list({ directory: this.directory, order: "desc", limit: 30 })
    return list.data.filter((session) => !session.parentID)
  }

  /** Continue an earlier session: its transcript is replayed into the chat and the next prompt goes to it. */
  async open(sessionID: string) {
    // A retry of a session whose history did not load folds the events that waited for it on top of the history.
    const kept = this.unloaded === sessionID ? this.loading?.events : undefined
    this.clear()
    this.session = sessionID
    this.owned.set(sessionID, Promise.resolve(true))
    const loading = { session: sessionID, events: kept ?? new Array<OrbitEvent>() }
    this.loading = loading
    // The button makes no claim until the server names the opened session's mode, which is read beside the history: the
    // chat's own menu before a session is not this session's (class 8).
    this.emit({ type: "mode", view: "reading" })
    const reading = this.readMode(sessionID)
    // Each read has the read limit, so a history that does not come is a load that failed, with its retry (class 7).
    const loaded = await Promise.all([
      this.client.session.get({ sessionID }, this.limit("read")),
      this.history(sessionID),
    ]).then(
      (found) => ({ found }),
      (error: unknown) => ({ error }),
    )
    await reading
    // The chat started over or opened another session meanwhile: this load is not drawn.
    if (this.loading !== loading) return
    // A session whose history did not load is not open: the button shows the error, and its retry opens it again. Its
    // events keep waiting for that retry, and nothing is sent to it meanwhile, since its reply could not be drawn. Its
    // questions are read all the same.
    if ("error" in loaded) {
      this.unloaded = sessionID
      this.emit({ type: "history", failed: true })
      this.showMode(sessionID, "failed")
      await this.asks(sessionID)
      throw loaded.error
    }
    this.loading = undefined
    const [session, messages] = loaded.found
    // A title is the model's, a plugin's or a client's: it is drawn on one line, written out (class 9).
    if (session.title) this.emit({ type: "title", title: plain(session.title) })
    // An attempt that stopped at the output limit and was asked again at the model's maximum is named by the notice that
    // replaced it, and only the reply that replaced it is shown.
    const replaced = new Set(
      messages.flatMap((message) => {
        const replaces = message.type === "synthetic" ? replacedBy(message) : undefined
        return replaces ? [replaces] : []
      }),
    )
    // The last text drawn while nothing else has followed it, with its message and whether that message's step failed,
    // and the text that a continued stream's reply carries on.
    let last:
      | { readonly message: string; readonly id: string; readonly text: string; readonly failed: boolean }
      | undefined
    let carried: { readonly id: string; readonly text: string } | undefined
    for (const message of messages) {
      // The runner continues a cut-off stream, whose step failed, after a notice without metadata, and the reply carries
      // on the last text, as the live chat does with the failure it holds. Other senders add notices without metadata too
      // (the synthetic route, a plugin, a background task), and after a reply that ended they continue nothing. A
      // client's message, steered or queued (it has a delivery), continues nothing either, as the live chat never sees it
      // as a runner's notice (FU-M4-201). An attempt that a notice replaced is left out, and the text it carried on goes
      // on to the reply that replaced it.
      carried =
        message.type === "synthetic" && message.delivery === undefined && message.metadata === undefined
          ? last?.failed
            ? last
            : undefined
          : message.type === "assistant" || (message.type === "synthetic" && replacedBy(message))
            ? carried
            : undefined
      last = undefined
      // A slash command's prompt is shown as the command that was run, `/name arguments`, as the terminal UI shows it;
      // its text is the command's expansion, which only the model reads.
      if (message.type === "user")
        this.update({
          type: "user",
          id: `user:${message.id}`,
          text: message.command ? `/${message.command.name} ${message.command.arguments}`.trimEnd() : message.text,
          // The line about the editor context, drawn from the field the server stored, as it was drawn when sent.
          context: message.editor && contextLine(place(this.directory, message.editor.path), message.editor),
          messageID: message.id,
        })
      if (message.type === "synthetic") {
        const notice = loopNotice(message.metadata, message.description)
        if (notice) this.update({ type: "note", id: `notice:${message.id}`, text: notice, tone: "muted" })
      }
      if (message.type !== "assistant" || replaced.has(message.id)) continue
      // Only a reply that opens with text carries the text on.
      const joined = carried
      // A reply with nothing in it yet is still streaming, and its first text carries the text on, live.
      if (message.content.length > 0) carried = undefined
      message.content.forEach((part, index) => {
        last = undefined
        // A part is named by its place among the parts of its kind, as its events number it, so that a reply still
        // streaming goes on in the items the history drew.
        const ordinal = message.content.slice(0, index).filter((other) => other.type === part.type).length
        if (part.type === "text") {
          const failed = message.error !== undefined
          last =
            index === 0 && joined
              ? { message: message.id, id: joined.id, text: joined.text + body(part.text), failed }
              : { message: message.id, id: `text:${message.id}:${ordinal}`, text: body(part.text), failed }
          // A reply still streaming draws the rest of this text where the history drew it.
          if (index === 0 && joined) this.joined.set(`text:${message.id}:0`, joined)
          this.update({ type: "text", id: last.id, text: last.text })
        }
        // A thought counts its seconds from when the history says it began: one still streaming, and one whose end the
        // stream brings only after the history was read.
        if (part.type === "reasoning" && part.time) this.started.set(`${message.id}:${ordinal}`, part.time.created)
        if (part.type === "reasoning")
          this.update({
            type: "reasoning",
            id: `reasoning:${message.id}:${ordinal}`,
            text: body(part.text),
            seconds: part.time?.completed ? Math.round((part.time.completed - part.time.created) / 1000) : undefined,
          })
        if (part.type !== "tool") return
        const state = part.state
        // A call still streaming its input has only the raw text so far.
        const input = typeof state.input === "string" ? undefined : state.input
        const metadata = "metadata" in state ? state.metadata : undefined
        // The task tools report the whole task list in their result metadata.
        const plan = legacyToolName(part.name) === "todo" ? todos(input?.todos) : todos(metadata?.todos)
        if (plan) this.emit({ type: "plan", todos: plan })
        this.calls.set(`tool:${part.id}`, message.id)
        this.update({
          type: "tool",
          id: `tool:${part.id}`,
          name: part.name,
          status: state.status === "completed" ? "completed" : state.status === "error" ? "error" : "running",
          input,
          output:
            "content" in state && state.content
              ? body(state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n"))
              : undefined,
          error: state.status === "error" ? plain(state.error.message) : undefined,
          files: changes(metadata),
          exit: typeof metadata?.exit === "number" ? metadata.exit : undefined,
          agents: agents(metadata?.agents),
        })
      })
    }
    // The events that arrived while the history loaded are folded on top of it in the order they came. The history was
    // read after the last of them that it shows: the message events up to there are already drawn and are skipped, and
    // the others (the run's end, a rename, a question) are folded before the history's state is handed on, since that
    // state already follows them.
    const read = loading.events.findLastIndex((event) => shown(messages, event)) + 1
    for (const event of loading.events.slice(0, read)) if (!drawn(messages, event, true)) this.handle(event)
    // A run still going goes on from where the history ends, as the live chat would have drawn it: a step that fails
    // after the last text, or a notice that continues it, carries that text on.
    this.last = last
    this.carried = carried
    for (const event of loading.events.slice(read)) if (!drawn(messages, event, false)) this.handle(event)
    await this.asks(sessionID)
  }

  // Every message of a session, oldest first, a page at a time, each within the read limit.
  private async history(sessionID: string, cursor?: string): Promise<SessionMessageInfo[]> {
    // A cursor already carries the order of the page it came from.
    const page = await this.client.message.list(
      { sessionID, limit: 200, ...(cursor ? { cursor } : { order: "asc" }) },
      this.limit("read"),
    )
    if (!page.cursor.next || page.data.length < 200) return page.data
    return [...page.data, ...(await this.history(sessionID, page.cursor.next))]
  }

  // The questions waiting for an answer in the session and its subagents, as the server lists them for the folder. No
  // history holds them, and the stream may have brought them while the chat could not draw them, before a load that
  // failed or while it was down. A question drawn already, answered or not, stays as it is drawn, a form is asked once,
  // and a question that settled while the lists were read is left out. A list that fails, answers late or is not a list
  // costs one log line, and an entry that is not a question costs only itself (class 7). On a server not known to be new
  // enough nothing is asked, as for every call that boots the folder's location.
  private async asks(sessionID: string) {
    if (!(await this.usable())) return
    const location = { directory: this.directory }
    const [requests, forms] = await Promise.all([
      this.waiting("permission requests", this.client.permission.request.list({ location }, this.limit("read"))),
      this.waiting("forms", this.client.form.list({ location }, this.limit("read"))),
    ])
    const mine = async <T extends { readonly sessionID: string }>(list: ReadonlyArray<T>) => {
      const owned = await Promise.all(list.map((entry) => this.belongs(entry.sessionID)))
      return list.filter((_, index) => owned[index])
    }
    const [asked, posed] = await Promise.all([mine(requests.filter(isRequest)), mine(forms.filter(isForm))])
    // The chat started over or opened another session meanwhile: these are not its questions.
    if (this.session !== sessionID) return
    // What settled while the lists were read and matched to the chat is left out here, after the last wait.
    for (const request of this.unsettled(asked)) if (!this.items.has(request.id)) this.update(permissionItem(request))
    for (const form of this.unsettled(posed)) this.askForm(form)
  }

  // The entries of a pending list that nothing has settled since. Asks and forms both go through here, so that they keep
  // one rule.
  private unsettled<T extends { readonly id: string }>(list: ReadonlyArray<T>) {
    return list.filter((entry) => !this.settled.has(entry.id))
  }

  // The entries of a pending list, or none, with one log line, when it fails, answers late or is not a list.
  private async waiting(what: string, list: Promise<unknown>): Promise<ReadonlyArray<unknown>> {
    const answer = await list.then(
      (value): { readonly data: ReadonlyArray<unknown> } | { readonly error: string } => {
        const data: unknown = typeof value === "object" && value !== null && "data" in value ? value.data : undefined
        return Array.isArray(data) ? { data } : { error: "the answer is not a list" }
      },
      (error: unknown) => ({ error: message(error) }),
    )
    if ("data" in answer) return answer.data
    this.emit({ type: "log", text: `could not read the pending ${what}: ${answer.error}` })
    return []
  }

  // Hands a form on to be asked, once.
  private askForm(form: Extract<OrbitEvent, { type: "form.created" }>["data"]["form"]) {
    if (this.forms.has(form.id)) return
    this.forms.add(form.id)
    this.emit({ type: "form", form: formRequest(form) })
  }

  /**
   * Sends a prompt. Every command, starter and button that starts work in the chat ends here, so the question about
   * trusting the folder is asked here, before a session exists and before the model is asked anything. `_shown` is the
   * extension's own line about the editor context, which the chat no longer draws: it draws the line of the context the
   * server admitted, as a reopened session does.
   */
  async send(text: string, _shown?: string, editor?: PromptEditorContext) {
    // A session whose history did not load could not draw the reply, so nothing is sent to it until a retry loads it.
    if (this.session !== undefined && this.unloaded === this.session)
      return this.update({
        type: "note",
        id: `history:${crypto.randomUUID()}`,
        text:
          "This session's history did not load, so the message was not sent: its reply could not be shown. Click “Mode not read ↻” to load the session again, then send it again: " +
          JSON.stringify(text),
        tone: "error",
      })
    await this.gate()
    // A server older than workspace trust applies the folder's hooks and servers without asking, and one that has not
    // answered may be such a server, so nothing is sent to either.
    if (this.unchecked || !this.answered)
      return this.update({
        type: "note",
        id: `trust:${crypto.randomUUID()}`,
        text: this.unchecked
          ? "This server is older than workspace trust and cannot say whether the folder is trusted, so the message was not sent. Run `orb service restart`, then send it again: " +
            JSON.stringify(text)
          : "The server's trust could not be reached, so the message was not sent. Send it again in a moment: " +
            JSON.stringify(text),
        tone: "error",
      })
    // Nothing starts in a folder that is not trusted: no session, and no request to the model (trust-first, class 12).
    // The server would refuse it too. The chat's folder is the editor's, which need not be the one a person's terminal
    // is in, so the advice names it (`trustCommand`, class 3).
    if (this.status?.trusted !== true) {
      const directory = this.status?.directory ?? this.directory
      return this.update({
        type: "note",
        id: `trust:${crypto.randomUUID()}`,
        text: `${plain(directory)} is not trusted, so the message was not sent: nothing a folder holds is read, and no work starts there, until it is trusted. Trust it from the banner above or ${trustCommand(directory)}, then send it again.`,
        tone: "error",
      })
    }
    const sessionID = this.session ?? (await this.create(text))
    if (!sessionID) return
    // The line about the editor context is drawn from what the server admitted, as `open` draws it, never from what was
    // asked: the server drops a field its read rules deny, and the line must not name context the model never got.
    const user = { type: "user" as const, id: `user:${crypto.randomUUID()}`, text }
    this.update(user)
    this.busy(true)
    // The editor's context is the prompt's own field, so the server's read rules decide all of it, and a prompt that is
    // not admitted leaves none of it behind (classes 3 and 8). The ID is the chat's, so that the prompt can be asked about
    // again by it (FU-M4-079, FU-M4-080).
    const request = { sessionID, id: SessionMessage.ID.create(), text, delivery: "steer" as const, ...(editor && { editor }) }
    const admitting = { stopped: false }
    this.admitting = admitting
    const answer = await this.admit(request, admitting)
    if (this.admitting === admitting) this.admitting = undefined
    if (this.items.delete(`admitting:${request.id}`)) this.emit({ type: "remove", id: `admitting:${request.id}` })
    // The delivered message keeps the ID of the inbox item, so the prompt's changes can be asked for by it.
    if ("admitted" in answer) {
      const admitted = answer.admitted.payload.editor
      return this.update({
        ...user,
        context: admitted && contextLine(place(this.directory, admitted.path), admitted),
        messageID: answer.admitted.id,
      })
    }
    // The chat has moved to another session, whose busy state is its own.
    if ("left" in answer) return
    this.busy(false)
    // Stopped while the server was still admitting it, and the server ended the admission: nothing was admitted. Only when
    // it then answers no more in time is the outcome not known, as the chat cannot ask again without admitting it anew.
    if (admitting.stopped)
      return this.update({
        type: "note",
        id: `error:${crypto.randomUUID()}`,
        text: late(answer.error)
          ? "Stopped. The Orbit service did not answer in time, so whether the message arrived before the stop is not known. Open the session from history to see before you send it again."
          : "Stopped before the message was admitted, so it was not sent.",
        tone: "error",
      })
    this.emit({ type: "log", text: `The message was not sent: ${plain(message(answer.error))}` })
    this.update({ type: "note", id: `error:${crypto.randomUUID()}`, text: plain(message(answer.error)), tone: "error" })
  }

  /**
   * Asks the server to admit a prompt until it answers. Once the request reaches the server, admitting it is the server's
   * work, which no client time limit cancels: a UserPromptSubmit hook or a plugin install may take far longer than
   * `limits.prompt`. So an answer that is late is not an outcome. The same ID is sent again, which waits for the admission
   * in flight or answers with the item admitted, and runs no hook twice, and the chat says the message is still being
   * admitted, with Stop to cancel it (classes 7 and 13). After Stop, or once the chat has left the session, nothing is
   * sent again: the first would admit the prompt anew, and the second needs no answer.
   */
  private async admit(
    request: Parameters<OrbitClient["session"]["prompt"]>[0] & { readonly id: string },
    admitting: { stopped: boolean },
  ): Promise<
    | { readonly admitted: Awaited<ReturnType<OrbitClient["session"]["prompt"]>> }
    | { readonly error: unknown }
    | { readonly left: true }
  > {
    const answer = await this.client.session.prompt(request, this.limit("prompt")).then(
      (admitted) => ({ admitted }),
      (error: unknown) => ({ error }),
    )
    if ("admitted" in answer || !late(answer.error) || admitting.stopped) return answer
    if (this.session !== request.sessionID) return { left: true }
    this.update({
      type: "note",
      id: `admitting:${request.id}`,
      text: "Orbit is still admitting the message: a hook or plugin that runs first is taking a while. It is sent once they finish; Stop cancels it.",
      tone: "muted",
    })
    return this.admit(request, admitting)
  }

  async stop() {
    // A prompt still being admitted is not sent again once stopped; the interrupt ends its admission on the server.
    if (this.admitting) this.admitting.stopped = true
    if (this.session) await this.client.session.interrupt({ sessionID: this.session }).catch(() => undefined)
  }

  /**
   * Answers a question; `content` is the person's own version of the file, which the server checks, diffs and writes.
   * The answer takes at most `limits.grant`. A question that another answer already ended is `gone`; one the server
   * refuses, or does not answer in time, stays pending, and the chat says why (classes 7 and 13).
   */
  async reply(id: string, decision: "once" | "always" | "reject", content?: string): Promise<Outcome> {
    const item = this.items.get(id)
    if (item?.type !== "permission" || item.status !== "pending") return "gone"
    const outcome = await this.client.permission
      .reply(
        { sessionID: item.sessionID, requestID: item.id, decision, ...(content === undefined ? {} : { content }) },
        { signal: AbortSignal.timeout(this.wait.grant) },
      )
      .then(
        (): Outcome => "sent",
        (error: unknown): Outcome => {
          if (error instanceof Error && error.name === "PermissionNotFoundError") return "gone"
          return { refused: refusal(error) }
        },
      )
    if (typeof outcome === "object") this.note(outcome.refused, "error")
    return outcome
  }

  /** One line in the chat. */
  note(text: string, tone: "muted" | "error") {
    this.update({ type: "note", id: `note:${crypto.randomUUID()}`, text, tone })
  }

  /**
   * Marks a question as open for review in the editor, so its card says how to answer there; with `open` false, clears
   * the mark once that tab is gone unanswered.
   */
  reviewing(id: string, open = true) {
    const item = this.items.get(id)
    if (item?.type === "permission" && item.status === "pending") this.update({ ...item, reviewing: open })
  }

  /**
   * The folders a session's file tools work in, as the server names them: its Location's folder and its project's
   * folder, read from the server for each action after a fresh trust read. Nothing else is asked of a folder that is not
   * trusted, and a failure or a late answer names no folder (classes 1, 3 and 7). The session may work in another folder
   * than the chat's, and its files are read from there, so that folder must be trusted too: the stricter answer wins.
   */
  async folders(sessionID: string): Promise<Folders> {
    const status = await this.read(true)
    if (status?.trusted !== true) return { refused: status ? "untrusted" : "unavailable" }
    const session = await this.client.session.get({ sessionID }, this.limit("read")).catch(() => undefined)
    if (!session) return { refused: "unavailable" }
    const location = { directory: session.location.directory }
    const own = await this.client.location.trust.get({ location }, this.limit("trust")).then(readStatus, () => undefined)
    if (own?.trusted !== true) return { refused: own ? "untrusted" : "unavailable" }
    const found = await this.client.location.get({ location }, this.limit("read")).catch(() => undefined)
    if (!found) return { refused: "unavailable" }
    // The file tools leave out a project folder that is a filesystem root (`FileAccess`), and so does the review.
    const project = found.project.directory
    return { folders: project === path.parse(project).root ? [found.directory] : [found.directory, project] }
  }

  /** The files a prompt of this chat's session changed with the file tools, as whole-file patches. */
  async changes(messageID: string) {
    if (!(await this.trustedNow())) return undefined
    if (!this.session) return void this.note("Send a message first: this chat has no session yet.", "error")
    // Every refusal gets the server's own sentence: a prompt that moved into a worktree, for one, cannot be listed. A
    // service older than `scope` ignores it and lists the whole turn instead (docs/upgrading.md).
    return this.client.session
      .diff(
        { sessionID: this.session, from: messageID, scope: "prompt" },
        { signal: AbortSignal.timeout(this.wait.grant) },
      )
      .catch((error: unknown) => {
        this.note(
          `Could not list the changes: ${late(error) ? "the Orbit service did not answer in time." : plain(message(error))}`,
          "error",
        )
        return undefined
      })
  }

  /**
   * Puts the files a prompt changed back as they were before it, through the server, which checks every path (class
   * 12). A dry run comes first; only when it can be done and `confirm` says yes does the restore itself go out.
   */
  async restore(messageID: string, confirm: (dry: SessionRewindFiles) => Promise<boolean>) {
    if (!(await this.trustedNow())) return
    if (!this.session) return this.note("Send a message first: this chat has no session yet.", "error")
    const target = { sessionID: this.session, messageID }
    // Each call takes at most `limits.grant`. A restore that gave up waiting may still finish on the server, so its note
    // does not say that nothing changed.
    const limit = () => ({ signal: AbortSignal.timeout(this.wait.grant) })
    const fail = (slow: string) => (error: unknown) => {
      this.note(late(error) ? slow : `Files not restored: ${plain(message(error))}`, "error")
      return undefined
    }
    const dry = await this.client.session.revert
      .files({ ...target, dryRun: true }, limit())
      .catch(fail("Files not restored: the Orbit service did not answer in time."))
    if (!dry) return
    if (!dry.canRewind) return this.note(`Files not restored: ${plain(dry.error ?? "the server cannot restore them")}`, "error")
    if (!(await confirm(dry))) return
    const done = await this.client.session.revert
      .files(target, limit())
      .catch(
        fail(
          "The Orbit service did not answer the restore in time. It may still finish: look at the files before you restore again.",
        ),
      )
    const count = dry.filesChanged?.length ?? 0
    if (done)
      this.note(`Restored ${count} ${count === 1 ? "file" : "files"} to how they were before this prompt.`, "muted")
  }

  // A fresh trust read before an action that reads a file or changes files; a folder that is not trusted gets one note.
  private async trustedNow() {
    const status = await this.read(true)
    if (status?.trusted === true) return true
    this.note(
      status
        ? `${plain(status.directory)} is not trusted, so nothing in it is read or changed. Trust it from the banner above or ${trustCommand(status.directory)}.`
        : "The server's trust could not be reached, so nothing was read or changed. Try again in a moment.",
      "error",
    )
    return false
  }

  /**
   * The folder that work a command starts outside the chat (a terminal, a workflow run) runs in, which is this chat's, so
   * one folder is asked about, shown and acted on (class 3). It is given only when the server says now that the folder is
   * trusted; otherwise the answer is why not, naming the folder with the advice to trust it. `ask` puts the trust
   * question first, as `send` does; a view that only lists asks nothing. A service older than workspace trust is refused
   * with the advice to restart it.
   */
  async workFolder(ask: boolean) {
    if (ask) await this.gate()
    const status = await this.read(true)
    if (status?.trusted === true) return { directory: this.directory }
    if (status) return { refusal: untrustedMessage(status) }
    // Such a service never answers, so trying again does not help, and restarting it does (class 7).
    if (this.unchecked)
      return {
        refusal: `This Orbit service is older than workspace trust and cannot say whether ${plain(this.directory)} is trusted, so nothing was started there. Run \`orb service restart\`.`,
      }
    // No answer was published for this refusal, so what shows it is drawn again with the next answer.
    return {
      refusal: `The server could not say whether ${plain(this.directory)} is trusted, so nothing was started there. Try again in a moment.`,
      unanswered: true,
    }
  }

  /** Answers a form, or dismisses it when there is no answer. */
  async answer(form: FormRequest, answer: Record<string, string | boolean | number | string[]> | undefined) {
    const target = { sessionID: form.sessionID, formID: form.id }
    if (answer) await this.client.session.form.reply({ ...target, answer }).catch(() => undefined)
    else await this.client.session.form.cancel(target).catch(() => undefined)
  }

  permission(id: string) {
    const item = this.items.get(id)
    return item?.type === "permission" ? item : undefined
  }

  /**
   * Asks the person whether to trust the folder, even if they said "not now" before, and does what they answer. Nothing
   * is asked when the server says the folder is trusted or holds nothing back. Fails when the grant does.
   */
  review() {
    return this.decision(true)
  }

  /**
   * Draws the menu again after `orbit.allowDangerouslySkipPermissions` changed. Before the chat has a session the menu is
   * the chat's own, so it gains or loses bypass, and a bypass chosen while the setting was on is dropped. A session's menu
   * is the server's, which the setting does not change.
   */
  refresh() {
    if (this.session) return
    this.chosen = this.pending()
    this.showPending()
  }

  /** Start over: the next prompt opens a new session. The button shows the mode the chat starts in once it is read again. */
  reset() {
    this.clear()
    this.start = "reading"
    this.showPending()
    void this.readStart()
  }

  dispose() {
    clearTimeout(this.timer)
    this.abort.abort()
  }

  // Forgets the session and everything drawn of it.
  private clear() {
    this.held = undefined
    this.carried = undefined
    this.joined.clear()
    this.calls.clear()
    this.shifts++
    this.session = undefined
    this.chosen = undefined
    if (this.unloaded !== undefined) this.emit({ type: "history", failed: false })
    this.unloaded = undefined
    this.loading = undefined
    this.items.clear()
    this.owned.clear()
    this.started.clear()
    this.returns.clear()
  }

  // Whether a call that boots the folder's location may go out: the server has answered a trust read, and it is new enough
  // to have trust routes. While nothing has answered, the read is made again.
  private async usable() {
    await this.first
    if (!this.answered) await this.read()
    return this.answered && !this.unchecked
  }

  // Asks about trust before the first work in a folder that is not trusted, and that the person has not said "not now"
  // to. The question is asked once however many prompts arrive meanwhile, and a
  // grant that fails is reported in the chat. A folder that is still not trusted afterwards gets no work (`send`).
  private async gate() {
    const grant = await this.decision(false).catch((error: unknown) => {
      this.update({
        type: "note",
        id: `trust:${crypto.randomUUID()}`,
        text: `Could not trust the folder: ${plain(message(error))}`,
        tone: "error",
      })
      return undefined
    })
    if (grant) this.update({ type: "note", id: `trust:${crypto.randomUUID()}`, text: trusted(grant), tone: "muted" })
  }

  private decision(forced: boolean) {
    this.deciding ??= this.decide(forced).finally(() => (this.deciding = undefined))
    return this.deciding
  }

  private async decide(forced: boolean) {
    // Asked of the server now, not of the last answer: someone may have trusted the folder, or ended its trust, with
    // `orb trust` since.
    const status = await this.read()
    if (!status || !asksTrust(status) || (!forced && this.dismissed.has(status.directory))) return undefined
    if ((await this.ask(view(status, this.directory))) === "later") {
      this.dismissed.add(status.directory)
      return undefined
    }
    return this.grant(status)
  }

  // Trusts the folder that was shown, which is the project's root as the server named it. The server grants for the
  // project of the location it is given, so the location is that root, and the answer has to name the same folder.
  // Then the folder this chat works in is asked about again: both answers must say trusted, and the stricter one stands.
  private async grant(shown: TrustStatus): Promise<TrustGrant> {
    const granted = await this.client.location.trust.update(
      { location: { directory: shown.directory }, trust: true, persist: shown.persistent },
      { signal: AbortSignal.timeout(this.wait.grant) },
    )
    // Folder names are the repository's to choose, so they are written out wherever a person reads them.
    const confirmed = readStatus(granted)
    if (!confirmed?.trusted || confirmed.directory !== shown.directory)
      throw new Error(`The server did not trust ${plain(shown.directory)}.`)
    // Not accepted yet: the banner stays until the opened folder itself is confirmed.
    const working = await this.read(true)
    if (!working?.trusted || working.directory !== shown.directory)
      throw new Error(
        `The server trusted ${plain(shown.directory)} but does not report ${plain(this.directory)} as trusted.`,
      )
    return { directory: plain(confirmed.directory), persistent: confirmed.persistent }
  }

  // Asks the server whether the folder VS Code opened is trusted, and returns the answer that stands afterwards. The
  // read is bounded, and a server that fails, answers late or sends something that is not a trust status leaves the last
  // answer in place and costs one line in the log. A server older than workspace trust has no such route, which is
  // reported apart, because it applies a folder's config without asking.
  private async read(confirm = false) {
    const attempt = ++this.reads
    const answer = await this.client.location.trust
      .get({ location: { directory: this.directory } }, this.limit("trust"))
      .then(
        (status: unknown) => ({ status }),
        (error: unknown) => ({ error }),
      )
    if ("error" in answer) {
      if (!unsupported(answer.error))
        return this.fail(`could not read workspace trust: ${message(answer.error)}`, confirm)
      this.answered = true
      if (attempt > this.applied) {
        this.applied = attempt
        this.unchecked = true
        this.status = undefined
        this.publish()
      }
      return this.status
    }
    const status = readStatus(answer.status)
    if (!status) return this.fail("could not read workspace trust: the answer is not a trust status", confirm)
    this.accept(status, attempt)
    return this.status
  }

  // A confirming read that fails confirms nothing, so it answers nothing instead of the last answer.
  private fail(text: string, confirm: boolean) {
    this.emit({ type: "log", text })
    return confirm ? undefined : this.status
  }

  private accept(status: TrustStatus, attempt: number) {
    this.answered = true
    if (attempt < this.applied) return
    this.applied = attempt
    this.unchecked = false
    this.status = status
    this.publish()
  }

  private publish() {
    this.emit({
      type: "trust",
      trust: this.status && asksTrust(this.status) ? view(this.status, this.directory) : undefined,
      unchecked: this.unchecked,
    })
  }

  // A grant or a revoke, a reload of the config and a reconnect all change the answer, and they send several events at
  // once, which should come to one read.
  private schedule() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.read()
      if (this.session) void this.readMode(this.session)
      else void this.readStart()
    }, 150)
  }

  // The new session asks for the mode chosen before it, and for bypass to be available when the server said it is and the
  // person's own setting allows it. A mode the server refuses costs the prompt, with the mode, the server's reason and
  // the prompt's text to send again: the session would otherwise run in a mode the person did not choose. A mode chosen
  // while the create was on its way is set once the session exists, and a configured starting mode the server could not
  // use is said once (class 7).
  private async create(text: string) {
    const asked = this.pending()
    // What the button showed when the message was sent: the mode chosen, else the one the server said the chat starts in.
    const start = this.start
    const shown = asked ?? (typeof start === "object" ? start.mode : undefined)
    const session = await this.client.session
      .create({
        location: { directory: this.directory },
        // A current server starts Plan as the plan agent whatever agent the create names. A server older than the
        // permission modes ignores `permission_mode`, and its plan agent is its Plan, as the Build/Plan toggle was (class 7).
        agent: asked === "plan" ? "plan" : "build",
        ...(asked && { permission_mode: asked }),
        ...(typeof start === "object" && start.bypass && this.options.allowBypass() && { allow_bypass: true }),
        ...(this.model ? { model: { providerID: this.model.providerID, id: this.model.id } } : {}),
      })
      .catch((error: unknown) => {
        if (!isPermissionModeForbiddenError(error) && !isPermissionModeUnavailableError(error)) throw error
        if (this.chosen === asked) this.chosen = undefined
        const how = asked === undefined ? "" : ` in ${modeNames[asked].label}`
        const why = plain(error.message).replace(/\.?$/, ".")
        this.note(`The message was not sent${how}: ${why} Send it again: ${JSON.stringify(text)}`, "error")
        this.showPending()
        return undefined
      })
    if (!session) return undefined
    this.session = session.id
    this.owned.set(session.id, Promise.resolve(true))
    // A mode chosen while the create was on its way is changed now. Its change queues right behind the first read
    // without waiting for it, so a choice made once the session exists queues behind it and is the one that stays.
    const chosen = this.pending()
    const reading = this.readMode(session.id)
    const changing = chosen !== undefined && chosen !== asked ? this.change(session.id, chosen) : undefined
    const read = await reading
    const changed = await changing
    const view = changed?.view ?? read.view
    if (read.notice !== undefined) this.note(plain(read.notice), "muted")
    // The prompt runs only in the mode the button showed, as the server confirms it: the mode the person chose, else the
    // one the server said the chat starts in, else Ask first. A create that asked for Ask first started in it, since
    // every server starts a create that names it, or the build agent, in Ask first. Otherwise the prompt waits for the
    // person, with one note that says why and what sending it again runs it in (classes 7 and 8).
    const wanted = chosen ?? shown ?? "default"
    if ((typeof view === "object" && view.mode === wanted) || (asked === "default" && chosen === asked)) {
      if (changed?.why !== undefined) this.note(unchanged(changed.why), "error")
      return session.id
    }
    const why = changed?.why ?? (typeof view === "object" && view.older ? "older" : undefined)
    const where = typeof view === "object" ? `in ${modeNames[view.mode].label}` : "all the same"
    const reason =
      why !== undefined
        ? unsent(why)
        : chosen !== undefined
          ? `The Orbit service did not confirm ${modeNames[chosen].label}, the permission mode you chose.`
          : shown === undefined
            ? "The permission mode the chat starts in could not be read before the message was sent."
            : typeof view === "object"
              ? `The session did not start in ${modeNames[shown].label}, the permission mode the button showed.`
              : "The Orbit service did not confirm the permission mode the session started in."
    this.note(`The message was not sent: ${reason} Send it again to run it ${where}: ${JSON.stringify(text)}`, "error")
    return undefined
  }

  // Changes the mode of a session and shows the view that stands afterwards. It returns why the mode was not changed
  // instead of saying it, so that the create can fold it into its own note. A server older than the permission modes
  // answers the change with 404: Ask first and Plan switch its agent, as the Build/Plan toggle did, and any other mode
  // sends nothing (class 7).
  private async change(
    sessionID: string,
    mode: PermissionMode,
  ): Promise<{ readonly view: ModeView; readonly why?: Why }> {
    // On a server that has not said it is new enough nothing goes out, as for every call that names the session.
    if (!(await this.usable())) return { view: (await this.readMode(sessionID)).view }
    const allowBypass = mode === "bypass" && this.options.allowBypass()
    const answer = await this.queueMode(() =>
      this.client.session.permissionMode
        .set({ sessionID, mode, ...(allowBypass && { allow_bypass: true }) }, this.limit("grant"))
        .then(
          (state): Changed => ({ state }),
          async (error: unknown): Promise<Changed> => {
            if (!modeless(error)) throw error
            if (mode !== "default" && mode !== "plan") return { why: "older" }
            await this.client.session.switchAgent(
              { sessionID, agent: mode === "plan" ? "plan" : "build" },
              this.limit("grant"),
            )
            return { switched: true }
          },
        ),
    )
    const view = "ok" in answer && "state" in answer.ok ? modeView(answer.ok.state) : undefined
    if (view) return { view: this.showMode(sessionID, view) }
    // Giving up on a late answer does not stop the server, which may still change the mode; the read after it says.
    const why: Why | undefined =
      "error" in answer
        ? late(answer.error)
          ? "late"
          : { refused: message(answer.error) }
        : "why" in answer.ok
          ? answer.ok.why
          : undefined
    return { view: (await this.readMode(sessionID)).view, ...(why !== undefined && { why }) }
  }

  // Reads the mode of a session, shows it, and returns it with the state's notice: why the configured starting mode could
  // not be used. A server older than the permission modes answers 404, and the session's agent stands in for its mode.
  // A read that fails, answers late or answers with no mode state is `failed`, with one line in the log, and a server
  // older than workspace trust is asked nothing and is `unsupported` (class 7). Every request is bounded, so the queue of
  // mode requests always moves on.
  private async readMode(sessionID: string): Promise<{ readonly view: ModeView; readonly notice?: string }> {
    if (!(await this.usable())) return { view: this.showMode(sessionID, this.unchecked ? "unsupported" : "failed") }
    const read = await this.queueMode(() =>
      this.client.session.permissionMode.get({ sessionID }, this.limit("read")).then(
        (state) => ({ state }),
        (error: unknown) => {
          if (!modeless(error)) throw error
          return this.client.session
            .get({ sessionID }, this.limit("read"))
            .then((session) => ({ agent: session.agent }))
        },
      ),
    )
    if ("error" in read) {
      this.emit({ type: "log", text: `could not read the permission mode: ${message(read.error)}` })
      return { view: this.showMode(sessionID, "failed") }
    }
    if ("agent" in read.ok)
      return {
        view: this.showMode(sessionID, {
          mode: read.ok.agent === "plan" ? "plan" : "default",
          available: ["default", "plan"],
          allowBypass: false,
          older: true,
        }),
      }
    const view = modeView(read.ok.state)
    if (!view) {
      this.emit({ type: "log", text: "could not read the permission mode: the answer is not a permission mode state" })
      return { view: this.showMode(sessionID, "failed") }
    }
    return { view: this.showMode(sessionID, view), notice: noticeOf(read.ok.state) }
  }

  private limit(wait: keyof typeof limits) {
    return { signal: AbortSignal.timeout(this.wait[wait]) }
  }

  // Runs a mode request after the one before it, and answers with its result or its error, so the queue never rejects.
  private queueMode<T>(request: () => Promise<T>) {
    const next = this.modeQueue.then(request).then(
      (ok) => ({ ok }),
      (error: unknown) => ({ error }),
    )
    this.modeQueue = next
    return next
  }

  // An answer about a session the chat has left since says nothing about the chat. A session whose history did not load
  // keeps the error, whose retry opens it again. Returns the view, for the caller that asked about that session.
  private showMode(sessionID: string, view: ModeView): ModeView {
    if (this.session !== sessionID) return view
    const shown = this.unloaded === sessionID ? "failed" : view
    this.emit({ type: "mode", view: shown })
    return shown
  }

  // Before the chat has a session: the mode the person chose, marked as not yet confirmed, else the mode the server says
  // the chat starts in, among the modes the chat can ask for, with bypass only as `offersBypass` says. `allowBypass` is
  // what the server will report for the session the create starts, as it decides it at creation. A server that does not
  // say offers Ask first and Plan, as it does once a session exists. Until the server has said, the button claims no mode
  // (class 8).
  private showPending() {
    if (this.session) return
    const chosen = this.pending()
    const start = this.start
    if (chosen === undefined && (start === "reading" || start === "failed" || start === "unsupported"))
      return this.emit({ type: "mode", view: start })
    const older = start === "older"
    const mode = chosen ?? (typeof start === "object" ? start.mode : "default")
    const bypass = this.offersBypass()
    this.emit({
      type: "mode",
      view: {
        mode,
        available: older
          ? ["default", "plan"]
          : modes.filter((known) => known !== "auto" && (known !== "bypass" || bypass)),
        allowBypass: bypass && (this.options.allowBypass() || mode === "bypass"),
        ...(older && { older: true }),
        ...(chosen !== undefined && { chosen: true }),
      },
    })
  }

  // Reads the mode a create that asks for none starts in, as the server resolves the folder's configured permission_mode
  // after policy and trust, and shows it while the chat has no session. A server that does not name one predates the
  // permission modes (`older`). A read that fails, answers late or names a mode the chat does not know is `failed`, with
  // one line in the log, and a server older than workspace trust is asked nothing and is `unsupported` (class 7).
  // Only the newest read is shown, so an answer to a read made before starting over never is. A bypass the server no
  // longer offers is dropped from the choice, so it does not come back when the server offers it again.
  private async readStart() {
    const attempt = ++this.starts
    const start = await this.fetchStart()
    if (attempt !== this.starts) return
    this.start = start
    this.chosen = this.pending()
    this.showPending()
  }

  private async fetchStart() {
    if (!(await this.usable())) return this.unchecked ? "unsupported" : "failed"
    const read = await this.queueMode(() =>
      this.client.config.effective({ location: { directory: this.directory } }, this.limit("read")),
    )
    if ("error" in read) return this.startFailed(message(read.error))
    const permissions = read.ok.permissions
    if (permissions?.mode === undefined) return "older"
    const mode = modes.find((known) => known === permissions.mode)
    if (mode === undefined) return this.startFailed("the answer names no permission mode")
    // Anything but a true `bypass` is no bypass (class 7).
    return { mode, bypass: permissions.bypass === true }
  }

  private startFailed(why: string) {
    this.emit({ type: "log", text: `could not read the mode the chat starts in: ${why}` })
    return "failed" as const
  }

  // Whether the menu before the first session offers bypass: the server said bypass is available here, and the person's
  // own setting allows it or the chat starts in it. The setting only ever hides bypass (class 8).
  private offersBypass() {
    const start = this.start
    return typeof start === "object" && start.bypass && (this.options.allowBypass() || start.mode === "bypass")
  }

  // The mode the create asks for. Bypass only while the menu offers it: a create that names bypass starts the session in
  // it even without `allow_bypass`, so a choice made before the setting was turned off, or before the server took bypass
  // back, must not go (class 8).
  private pending() {
    return this.chosen === "bypass" && !this.offersBypass() ? undefined : this.chosen
  }

  // The stream carries every session on the server, including the TUI's, so keep only this chat's session and the
  // subagent sessions it spawned.
  private belongs(sessionID: string): Promise<boolean> {
    const known = this.owned.get(sessionID)
    if (known) return known
    if (!this.session) return Promise.resolve(false)
    const result = this.client.session
      .get({ sessionID })
      .then((session) => (session.parentID ? this.belongs(session.parentID) : false))
      .catch(() => false)
    this.owned.set(sessionID, result)
    return result
  }

  private async listen() {
    while (!this.abort.signal.aborted) {
      await this.consume().catch(() => undefined)
      if (this.abort.signal.aborted) return
      // The stream ended or dropped, so the terminal event of the run may have fallen in the gap: a failure held for it is stale.
      this.held = undefined
      // The server restarted or the connection dropped. That is not the end of a run, which may still be going: the chat
      // says the connection was lost, reconnects after a short pause, and then reads whether the session still runs.
      if (this.stream === "open") {
        this.stream = "lost"
        this.emit({ type: "connection", state: "lost" })
      }
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }

  private async consume() {
    for await (const event of this.client.event.subscribe({ signal: this.abort.signal })) {
      // The answer about trust changes with a grant, here or from `orb trust`, with the files that hold things back, and
      // when the connection is made again.
      if (event.type === "trust.updated" || event.type === "config.updated" || event.type === "server.connected") {
        this.schedule()
        // Read once the stream is open again, so that an end of the run after the read arrives as its event.
        if (event.type === "server.connected" && this.stream === "lost") {
          this.emit({ type: "connection", state: "open" })
          void this.reread()
        }
        if (event.type === "server.connected") this.stream = "open"
        continue
      }
      if (!("data" in event) || typeof event.data !== "object" || event.data === null) continue
      const sessionID =
        event.type === "form.created"
          ? event.data.form.sessionID
          : "sessionID" in event.data
            ? String(event.data.sessionID)
            : undefined
      if (!sessionID || !(await this.belongs(sessionID))) continue
      // Subagents' own work stays in their sessions, as it does for the model; their permission requests and
      // questions still need an answer here.
      const question = event.type.startsWith("permission.") || event.type.startsWith("form.")
      if (sessionID !== this.session && !question) continue
      // The session's other events wait while its history loads, and after it failed until a retry loads it. A question
      // is drawn at once whatever the history does, since no history holds it.
      if (this.loading && !question) {
        if (this.loading.events.push(event) > heldEvents) this.loading.events.shift()
        continue
      }
      this.handle(event)
    }
  }

  /** @internal Folds one event into the chat; the stream calls it, and tests do. */
  handle(event: OrbitEvent) {
    switch (event.type) {
      case "session.renamed":
        if (event.data.sessionID === this.session) this.emit({ type: "title", title: plain(event.data.title) })
        return
      // The mode changed, here, in another client, or by entering or leaving plan: the server says what it is now.
      case "session.permission.mode.selected":
      case "session.agent.selected":
        if (this.session) void this.readMode(this.session)
        return
      case "session.reasoning.started":
        this.started.set(`${event.data.assistantMessageID}:${event.data.ordinal}`, event.created)
        return
      case "session.text.delta":
      case "session.text.ended": {
        const own = `text:${event.data.assistantMessageID}:${event.data.ordinal}`
        // The first text of a reply that continues a cut-off stream is drawn on in the item of the text it continues.
        if (this.carried) this.joined.set(own, this.carried)
        this.carried = undefined
        const joined = this.joined.get(own)
        const id = joined?.id ?? own
        const current = this.items.get(id)
        this.update({
          type: "text",
          id,
          text:
            event.type === "session.text.delta"
              ? (current?.type === "text" ? current.text : "") + this.delta(own, event.data.delta)
              : (joined?.text ?? "") + body(event.data.text),
        })
        this.last = { message: event.data.assistantMessageID, id }
        return
      }
      case "session.reasoning.delta": {
        const id = `reasoning:${event.data.assistantMessageID}:${event.data.ordinal}`
        const current = this.items.get(id)
        this.update({
          type: "reasoning",
          id,
          text: (current?.type === "reasoning" ? current.text : "") + this.delta(id, event.data.delta),
        })
        return
      }
      case "session.reasoning.ended": {
        const started = this.started.get(`${event.data.assistantMessageID}:${event.data.ordinal}`)
        this.update({
          type: "reasoning",
          id: `reasoning:${event.data.assistantMessageID}:${event.data.ordinal}`,
          text: body(event.data.text),
          seconds: started === undefined ? undefined : Math.round((event.created - started) / 1000),
        })
        return
      }
      case "session.tool.input.started":
        this.calls.set(`tool:${event.data.id}`, event.data.assistantMessageID)
        this.update({ type: "tool", id: `tool:${event.data.id}`, name: event.data.name, status: "running" })
        return
      case "session.tool.called": {
        const current = this.tool(event.data)
        const plan = legacyToolName(current.name) === "todo" ? todos(event.data.input.todos) : undefined
        if (plan) this.emit({ type: "plan", todos: plan })
        this.update({ ...current, input: event.data.input })
        return
      }
      case "session.tool.progress": {
        const current = this.tool(event.data)
        const list = agents(event.data.metadata.agents)
        if (list) this.update({ ...current, agents: list })
        return
      }
      case "session.tool.success": {
        const current = this.tool(event.data)
        const plan = legacyToolName(current.name).startsWith("task_") ? todos(event.data.metadata?.todos) : undefined
        if (plan) this.emit({ type: "plan", todos: plan })
        const output = body(event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"))
        const exit = event.data.metadata?.exit
        this.update({
          ...current,
          status: "completed",
          output,
          files: changes(event.data.metadata),
          exit: typeof exit === "number" ? exit : undefined,
          agents: agents(event.data.metadata?.agents) ?? current.agents,
        })
        return
      }
      case "session.tool.failed": {
        const current = this.tool(event.data)
        this.update({ ...current, status: "error", error: plain(event.data.error.message) })
        return
      }
      case "permission.asked":
        this.update(permissionItem(event.data))
        return
      case "form.created":
        this.askForm(event.data.form)
        return
      // A question answered, dismissed or closed anywhere is not drawn or asked from a pending list read before that,
      // which can still name it. The server closes an ask it drops, when its call is interrupted or it shuts down, with a
      // reply too.
      case "form.replied":
      case "form.cancelled":
        this.settled.add(event.data.id)
        return
      case "permission.replied": {
        this.settled.add(event.data.requestID)
        const current = this.items.get(event.data.requestID)
        // The server names the files only when it approved the person's own version (class 8).
        if (current?.type === "permission")
          this.update({ ...current, status: event.data.reply, revised: (event.data.files?.length ?? 0) > 0 })
        return
      }
      case "session.step.failed":
        this.held = {
          id: `error:${event.id}`,
          text: plain(event.data.error.message),
          message: event.data.assistantMessageID,
        }
        return
      case "session.step.started":
        this.held = undefined
        return
      case "session.synthetic": {
        // The runner continues a stream that was cut off after the failed step's text with a notice that has no metadata,
        // and the next reply carries that text on. The step failed live, or before `open` read the history.
        const cut =
          this.last && (this.held?.message === this.last.message || this.last.failed)
            ? this.items.get(this.last.id)
            : undefined
        if (event.data.metadata === undefined && cut?.type === "text") this.carried = { id: cut.id, text: cut.text }
        const notice = loopNotice(event.data.metadata, event.data.description)
        if (notice) this.update({ type: "note", id: `notice:${event.id}`, text: notice, tone: "muted" })
        // An attempt that stopped at the output limit, asked again at the model's maximum, is replaced by the new answer.
        // After the notice is drawn, so that the text the replaced attempt carried on goes on to the new answer.
        const replaces = replacedBy(event.data)
        if (replaces) this.forget(replaces)
        return
      }
      case "session.execution.failed":
        if (event.data.sessionID === this.session) {
          // What ended the run replaces the failure of a step that was held back.
          this.held = undefined
          this.update({ type: "note", id: `error:${event.id}`, text: plain(event.data.error.message), tone: "error" })
          this.busy(false)
        }
        return
      case "session.execution.interrupted":
        if (event.data.sessionID !== this.session) return
        // A stop the person asked for does not report the failure of the step it cut short, as `orb run` does.
        if (event.data.reason === "user") this.held = undefined
        else this.release()
        this.update({ type: "note", id: `stopped:${event.id}`, text: "Stopped.", tone: "muted" })
        this.busy(false)
        return
      case "session.execution.succeeded":
        if (event.data.sessionID !== this.session) return
        this.release()
        this.busy(false)
        return
    }
  }

  // The run ended with a step failure nothing recovered from: show it.
  private release() {
    if (!this.held) return
    this.update({ type: "note", id: this.held.id, text: this.held.text, tone: "error" })
    this.held = undefined
  }

  // The card of a tool call, with the assistant message it came from written down.
  private tool(data: { readonly id: string; readonly assistantMessageID: string }): Extract<Item, { type: "tool" }> {
    const id = `tool:${data.id}`
    this.calls.set(id, data.assistantMessageID)
    const current = this.items.get(id)
    return current?.type === "tool" ? current : { type: "tool", id, name: "tool", status: "running" }
  }

  private update(item: Item) {
    // Anything drawn after a text ends what a continued stream may carry on; the text cases set it again.
    if (item.type !== "text") {
      this.last = undefined
      this.carried = undefined
    }
    this.items.set(item.id, item)
    this.emit({ type: "item", item })
  }

  // Takes away what was drawn of an assistant message: its text and reasoning, whose IDs name it, and its tool cards,
  // such as a call whose input the output limit cut off, whose message `calls` names. A message that continued a
  // cut-off stream drew its first text on in the item of the text it continued: that item goes back to the text it had
  // before, and the reply that replaces the message carries that text on in turn, as opening the session draws it.
  private forget(messageID: string) {
    for (const [own, joined] of [...this.joined].filter(([own]) => own.startsWith(`text:${messageID}:`))) {
      this.joined.delete(own)
      this.update({ type: "text", id: joined.id, text: joined.text })
      this.carried = joined
    }
    for (const id of [...this.items.keys()].filter(
      (id) =>
        id.startsWith(`text:${messageID}:`) ||
        id.startsWith(`reasoning:${messageID}:`) ||
        this.calls.get(id) === messageID,
    )) {
      this.items.delete(id)
      this.calls.delete(id)
      this.emit({ type: "remove", id })
    }
  }

  // A streamed part's delta, written out. A return that ends the delta waits in `returns` for the next one.
  private delta(part: string, text: string) {
    const delta = (this.returns.delete(part) ? "\r" : "") + text
    if (delta.endsWith("\r")) this.returns.add(part)
    return body(delta.replace(/\r$/, ""))
  }

  private busy(busy: boolean) {
    this.shifts++
    this.emit({ type: "busy", busy })
  }

  // After the stream connects again, whether the session still runs is read from the server, since the event that ended
  // its run may have fallen in the gap. A change of busy or of the session made meanwhile is newer than the answer, which
  // is then dropped.
  private async reread() {
    const sessionID = this.session
    if (!sessionID) return
    // A question asked while the stream was down came in the gap too.
    void this.asks(sessionID)
    const at = this.shifts
    // The client does not decode the answer, so its shape is checked here: anything but a map of the running sessions
    // says nothing about the run (class 7).
    const read = await this.client.session.active().then(
      (active: unknown) =>
        typeof active === "object" && active !== null && !Array.isArray(active)
          ? { busy: sessionID in active }
          : { error: "the answer is not a list of active sessions" },
      (error: unknown) => ({ error: message(error) }),
    )
    if ("error" in read)
      return this.emit({ type: "log", text: `could not read whether the session is running: ${read.error}` })
    if (at !== this.shifts) return
    this.emit({ type: "busy", busy: read.busy, read: true })
  }
}

// The attempt an output-escalation notice replaces: the runner asked again at the model's maximum after that attempt
// stopped at the output limit. Only that notice replaces anything, and only as the runner recorded it, with no delivery,
// as the model's history and the terminal UI read it (FU-M4-201): a `replaces` in other metadata is its sender's own,
// since the synthetic route and plugins take any metadata, and a client's message that copies the notice reaches the
// history steered or queued, with a delivery, while the model still reads the reply it names.
function replacedBy(synthetic: { readonly metadata?: Readonly<Record<string, unknown>>; readonly delivery?: string }) {
  return synthetic.delivery === undefined &&
    synthetic.metadata?.notice === "output-escalation" &&
    typeof synthetic.metadata.replaces === "string"
    ? synthetic.metadata.replaces
    : undefined
}

// The events of a session's messages, whose outcome its history records.
const messageEvents = new Set<string>([
  "session.step.started",
  "session.step.failed",
  "session.text.started",
  "session.text.delta",
  "session.text.ended",
  "session.reasoning.started",
  "session.reasoning.delta",
  "session.reasoning.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.synthetic",
])

// Whether a history shows the event, which then came before the history was read. Only the events that would draw
// something twice or lose what the history handed on, if folded again on top of it, are looked for: a notice, whose
// synthetic message takes its ID from the event's, `msg_` in place of `evt_` (`SessionMessage.ID.fromEvent`); a step's
// failure, which the history records on its message; and the end of a thought, whose seconds the live chat counts from a
// start it may not have seen. Any other message event folds again to what the history drew.
function shown(messages: ReadonlyArray<SessionMessageInfo>, event: OrbitEvent) {
  switch (event.type) {
    case "session.synthetic":
      return messages.some((message) => message.id === event.id.replace(/^evt_/, "msg_"))
    case "session.step.failed":
      return assistant(messages, event.data.assistantMessageID)?.error !== undefined
    case "session.reasoning.ended":
      return part(messages, event.data, "reasoning")?.time?.completed !== undefined
  }
  return false
}

// Whether a history already draws what the event would. A streamed piece is drawn once its part holds its whole value,
// since the history records a part's text only when it ends. Any other message event is drawn when it came before the
// history was read.
function drawn(messages: ReadonlyArray<SessionMessageInfo>, event: OrbitEvent, before: boolean) {
  if (event.type === "session.text.delta") return (part(messages, event.data, "text")?.text ?? "") !== ""
  if (event.type === "session.reasoning.delta")
    return part(messages, event.data, "reasoning")?.time?.completed !== undefined
  return before && messageEvents.has(event.type)
}

function assistant(messages: ReadonlyArray<SessionMessageInfo>, id: string) {
  return messages.find(
    (message): message is Extract<SessionMessageInfo, { type: "assistant" }> =>
      message.type === "assistant" && message.id === id,
  )
}

// The part an event names: the one its message holds at the event's ordinal among the parts of its kind.
function part<Type extends "text" | "reasoning">(
  messages: ReadonlyArray<SessionMessageInfo>,
  data: { readonly assistantMessageID: string; readonly ordinal: number },
  type: Type,
) {
  return assistant(messages, data.assistantMessageID)?.content.filter(
    (item): item is Extract<Content, { type: Type }> => item.type === type,
  )[data.ordinal]
}

type Content = Extract<SessionMessageInfo, { type: "assistant" }>["content"][number]

// What the runner says about its own loop (today the restart notice; a model fallback, a stop hook or a plan exit appear as those features land). The text comes from the runner
// and the model, so it is escaped as `plain` does before it reaches the chat; one without a description says nothing.
function loopNotice(metadata: Readonly<Record<string, unknown>> | undefined, description: string | undefined) {
  if (typeof metadata?.notice !== "string" || description === undefined) return undefined
  return plain(description) || undefined
}

/**
 * A form as VS Code asks it. The question tool's questions, the plan the model asks to have approved and an MCP
 * server's elicitation are text from the model or a tool server, and VS Code draws a picker's title, placeholder and
 * items as they are given. So the title, each field's title (or its key, where it has none) and each option's label and
 * description are written out on one line, and so is a description whose one line fits the picker; any other opens
 * beside the chat as a document, where it keeps its lines (class 9). Keys and option values stay, as the answer names
 * them.
 */
export function formRequest(form: Extract<OrbitEvent, { type: "form.created" }>["data"]["form"]): FormRequest {
  return {
    id: form.id,
    sessionID: form.sessionID,
    title: plain(form.title),
    fields: form.fields.map((field) => ({
      ...field,
      title: plain(field.title ?? field.key),
      ...formDescription(field.description),
      options:
        "options" in field
          ? field.options?.map((option) => ({
              value: option.value,
              label: plain(option.label),
              description: option.description === undefined ? undefined : plain(option.description),
            }))
          : undefined,
    })),
  }
}

// The picker shows a description as the one line `plain` writes, so that line's length decides: one that fits is the
// picker's, and one past the limit opens beside the chat with the lines `body` keeps. `plain` writes a line break, a tab
// or a format character longer than `body` does, and trims the ends, so neither form's length stands in for the other's.
// Both keys are always set, so the server's own description never passes on.
function formDescription(text: string | undefined) {
  if (text === undefined) return { description: undefined, document: undefined }
  const line = plain(text)
  if (line.length <= formInlineLimit) return { description: line, document: undefined }
  return { description: undefined, document: body(text) }
}

/** The chat item for a permission request: every place, file, method, URL and diff it shows is the request's own. */
export function permissionItem(request: {
  readonly id: string
  readonly sessionID: string
  readonly action: string
  readonly resources: ReadonlyArray<string>
  readonly save?: ReadonlyArray<string>
  readonly metadata?: Readonly<Record<string, unknown>>
  readonly revisable?: boolean
  readonly mode?: string
}): Extract<Item, { type: "permission" }> {
  const mode = modes.find((known) => known === request.mode)
  return {
    type: "permission",
    id: request.id,
    sessionID: request.sessionID,
    action: request.action,
    resources: request.resources,
    view: PermissionView.of(request),
    canSave: (request.save?.length ?? 0) > 0,
    files: changes(request.metadata),
    status: "pending",
    // A server older than the edited reply does not send it, and its questions are only previewed (class 7).
    revisable: request.revisable === true,
    // The mode the server asked in; a server older than modes does not send it.
    ...(mode && { mode }),
  }
}

// A permission request from a pending list, checked where it enters, for what its card reads (class 7).
function isRequest(entry: unknown): entry is Parameters<typeof permissionItem>[0] {
  if (typeof entry !== "object" || entry === null) return false
  const value = entry as Record<string, unknown>
  return (
    typeof value.id === "string" &&
    typeof value.sessionID === "string" &&
    typeof value.action === "string" &&
    Array.isArray(value.resources) &&
    value.resources.every((resource) => typeof resource === "string") &&
    (value.save === undefined || Array.isArray(value.save)) &&
    (value.metadata === undefined || (typeof value.metadata === "object" && value.metadata !== null))
  )
}

// A form from a pending list, checked where it enters, for what `formRequest` reads (class 7).
function isForm(entry: unknown): entry is Parameters<typeof formRequest>[0] {
  if (typeof entry !== "object" || entry === null) return false
  const value = entry as Record<string, unknown>
  const text = (item: unknown) => item === undefined || typeof item === "string"
  return (
    typeof value.id === "string" &&
    typeof value.sessionID === "string" &&
    typeof value.title === "string" &&
    Array.isArray(value.fields) &&
    value.fields.every((field: unknown) => {
      if (typeof field !== "object" || field === null) return false
      const item = field as Record<string, unknown>
      if (typeof item.key !== "string" || !text(item.title) || !text(item.description)) return false
      if (item.options === undefined) return true
      return (
        Array.isArray(item.options) &&
        item.options.every(
          (option: unknown) =>
            typeof option === "object" &&
            option !== null &&
            typeof (option as Record<string, unknown>).label === "string" &&
            text((option as Record<string, unknown>).description),
        )
      )
    })
  )
}

// The files of a request or a result. Each entry is checked here, where it enters, and one that is malformed costs only
// itself (class 7).
function changes(metadata: Readonly<Record<string, unknown>> | undefined): ReadonlyArray<FileChange> {
  const files = metadata?.files
  if (!Array.isArray(files)) return []
  const text = (value: unknown) => value === undefined || typeof value === "string"
  return files.flatMap((file: unknown) => {
    if (typeof file !== "object" || file === null) return []
    const entry = file as Record<string, unknown>
    if (typeof entry.file !== "string" || typeof entry.patch !== "string") return []
    if (!text(entry.place) || !text(entry.from) || !text(entry.status)) return []
    return [file as FileChange]
  })
}

// A workflow's agents from its progress metadata; malformed entries are dropped.
function agents(value: unknown): ReadonlyArray<WorkflowAgent> | undefined {
  if (!Array.isArray(value)) return undefined
  const number = (input: unknown) => (typeof input === "number" && Number.isFinite(input) ? input : undefined)
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return []
    const item = entry as Record<string, unknown>
    const status = item.status
    if (typeof item.sessionID !== "string" || typeof item.description !== "string" || typeof item.agent !== "string")
      return []
    if (status !== "running" && status !== "completed" && status !== "failed") return []
    // A workflow script names its agents and phases, and the model writes a subagent's description: each is drawn on one
    // line, written out (class 9).
    return [
      {
        sessionID: item.sessionID,
        description: plain(item.description),
        agent: plain(item.agent),
        status,
        phase: typeof item.phase === "string" && item.phase ? plain(item.phase) : undefined,
        model: typeof item.model === "string" ? plain(item.model) : undefined,
        started: number(item.started),
        ended: number(item.ended),
        tokens: number(item.tokens),
      },
    ]
  })
}

// The todo tool's input as the model sent it, each entry on one line, written out (class 9); malformed entries are
// dropped.
function todos(value: unknown): ReadonlyArray<Todo> | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((item: unknown) =>
    typeof item === "object" &&
    item !== null &&
    "content" in item &&
    typeof item.content === "string" &&
    "status" in item &&
    (item.status === "pending" || item.status === "in_progress" || item.status === "completed")
      ? [{ content: plain(item.content), status: item.status }]
      : [],
  )
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

// Why an answer was not taken: the server's sentence, written out, or a fixed one when it did not answer in time. A late
// answer may still be taken, since giving up on it here does not stop the server, so that sentence points to the card.
function refusal(error: unknown) {
  if (late(error))
    return "The Orbit service did not answer in time. The card shows the question's state; answer again if it is still waiting."
  return plain(message(error))
}

// The call gave up because the server did not answer within its time limit.
function late(error: unknown) {
  const cause = error instanceof ClientError ? error.cause : error
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "TimeoutError"
}

// Why a change of mode did not take: a server older than the permission modes, no answer in time, or the server's refusal.
type Why = "older" | "late" | { readonly refused: string }

// What a change of mode came to: the server's state, a mode a server older than the permission modes cannot run, or the
// agent that stands in for the mode on such a server, switched.
type Changed = { readonly state: unknown } | { readonly why: "older" } | { readonly switched: true }

// The note for a change of mode that did not take.
function unchanged(why: Why) {
  if (why === "older") return "This Orbit service does not support permission modes, so the mode was not changed."
  if (why === "late") return "The Orbit service did not answer in time; the button shows the mode it reports."
  return `The permission mode was not changed: ${plain(why.refused)}`
}

// The same, as the reason a first message was not sent.
function unsent(why: Why) {
  if (why === "older") return "This Orbit service does not support permission modes."
  if (why === "late") return "The Orbit service did not answer the change of mode in time."
  return `The permission mode was not changed: ${plain(why.refused).replace(/\.?$/, ".")}`
}

// The server's state of a session's mode, checked where it enters. Anything that is not one is no state, never a mode that
// reads as default (class 7); a mode the chat does not know is left out of the menu.
function modeView(state: unknown): Exclude<ModeView, string> | undefined {
  if (typeof state !== "object" || state === null) return undefined
  const value = state as Record<string, unknown>
  const available = value.available
  const mode = modes.find((known) => known === value.mode)
  if (!mode || typeof value.allow_bypass !== "boolean" || !Array.isArray(available)) return undefined
  return { mode, available: modes.filter((known) => available.includes(known)), allowBypass: value.allow_bypass }
}

// The state's notice, when it is one: a configured starting mode that the server could not use.
function noticeOf(state: unknown) {
  const notice = typeof state === "object" && state !== null ? (state as Record<string, unknown>).notice : undefined
  return typeof notice === "string" ? notice : undefined
}

// A server older than the permission modes has no mode routes. It answers them 404 with no body, and as the routes declare
// 404, the client reads that body as a typed error and finds no content type (as `orb run` and the terminal UI read it).
// A session the server does not know is a 404 with a body, and is no such answer.
function modeless(error: unknown) {
  return (
    error instanceof ClientError &&
    error.reason === "UnsupportedContentType" &&
    error.message === "UnsupportedContentType"
  )
}

// A server older than workspace trust has no trust route, and answers 404.
function unsupported(error: unknown) {
  return (
    error instanceof ClientError &&
    error.reason === "UnexpectedStatus" &&
    typeof error.cause === "object" &&
    error.cause !== null &&
    "status" in error.cause &&
    error.cause.status === 404
  )
}
