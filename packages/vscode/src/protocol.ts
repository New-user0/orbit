// Messages between the extension host and the chat webview. Kept free of `vscode` and DOM types so both sides and the
// tests share them.

import type { PermissionMode } from "@orbit/client"
import type { PermissionView } from "@orbit/schema/permission-view"

export interface FileChange {
  readonly file: string
  /** The absolute place the server resolved the file to, and where a moved file came from. */
  readonly place?: string
  readonly from?: string
  readonly patch: string
  readonly status?: string
  readonly additions?: number
  readonly deletions?: number
}

/** One agent a workflow started, as the workflow tool reports it. */
export interface WorkflowAgent {
  readonly sessionID: string
  readonly description: string
  readonly agent: string
  readonly status: "running" | "completed" | "failed"
  readonly phase?: string
  readonly model?: string
  readonly started?: number
  readonly ended?: number
  readonly tokens?: number
}

export type Item =
  | {
      readonly type: "user"
      readonly id: string
      readonly text: string
      /** One muted line under the message naming the editor context that went with it; the host writes it. */
      readonly context?: string
      /** The message ID the server gave the prompt, once it has one: its changes can be viewed and restored. */
      readonly messageID?: string
    }
  | { readonly type: "text"; readonly id: string; readonly text: string }
  | { readonly type: "reasoning"; readonly id: string; readonly text: string; readonly seconds?: number }
  | {
      readonly type: "tool"
      readonly id: string
      readonly name: string
      readonly status: "running" | "completed" | "error"
      readonly input?: Readonly<Record<string, unknown>>
      readonly output?: string
      readonly error?: string
      readonly files?: ReadonlyArray<FileChange>
      readonly exit?: number
      readonly agents?: ReadonlyArray<WorkflowAgent>
    }
  | {
      readonly type: "permission"
      readonly id: string
      readonly sessionID: string
      readonly action: string
      readonly resources: ReadonlyArray<string>
      /** Whether an "always" reply would save a grant; managed_permissions_only withholds it. */
      readonly canSave: boolean
      /** What the card shows: the request's own values, never the calling tool's input. */
      readonly view: PermissionView.View
      readonly files: ReadonlyArray<FileChange>
      readonly status: "pending" | "once" | "always" | "reject"
      /** Whether the person may answer with their own version of the file: an Edit or Write, as the server marks it. */
      readonly revisable: boolean
      /** The server's answer approved the person's own version. */
      readonly revised?: boolean
      /** A review of it is open in the editor. */
      readonly reviewing?: boolean
      /** The permission mode the session was in when the server asked, when the server says. */
      readonly mode?: PermissionMode
    }
  | { readonly type: "note"; readonly id: string; readonly text: string; readonly tone: "muted" | "error" }

export interface Model {
  readonly providerID: string
  readonly id: string
  readonly name: string
}

export interface Todo {
  readonly content: string
  readonly status: "pending" | "in_progress" | "completed"
}

/** What the empty chat offers, from the editor's current state. */
export interface Workspace {
  readonly folder: string
  readonly selection?: {
    readonly file: string
    readonly startLine: number
    readonly endLine: number
    /** 1-based columns of the selection's ends, so selecting other text on the same lines counts as a change. */
    readonly startColumn: number
    readonly endColumn: number
  }
  readonly problems?: { readonly file: string; readonly count: number }
  readonly file?: string
  /** Whether the file chip starts on: the person's own orbit.context.includeOpenFile setting. */
  readonly includeFile?: boolean
}

export interface Check {
  readonly ok: boolean
  readonly text: string
}

/**
 * The permission mode the chat shows. A state is the server's for the session's root. Before the chat has a session it is
 * the mode the server says the chat starts in, or the mode the person chose for the create, marked `chosen` because the
 * server has not confirmed it yet. `available` is in the order the menu lists it. `older` marks a server older than the
 * permission modes, whose session's agent stands in for them: Plan is the plan agent and Ask first the build agent, as
 * the Build/Plan toggle was, and nothing else is offered. The other views say why there is no state: `reading` while the
 * mode is read, `failed` when it could not be read (the button reads it again), and `unsupported` for a server older
 * than workspace trust, which the chat asks nothing that starts the folder's location.
 */
export type ModeView =
  | {
      readonly mode: PermissionMode
      readonly available: ReadonlyArray<PermissionMode>
      readonly allowBypass: boolean
      readonly older?: true
      readonly chosen?: true
    }
  | "reading"
  | "failed"
  | "unsupported"

/** How the menu, the button, a card and the chat's notes name each permission mode. */
export const modeNames: Readonly<Record<PermissionMode, { readonly label: string; readonly tooltip: string }>> = {
  default: { label: "Ask first", tooltip: "Asks before edits and commands" },
  "accept-edits": { label: "Accept edits", tooltip: "Edits files without asking; asks for commands" },
  plan: { label: "Plan", tooltip: "Plans first; asks before edits and commands" },
  bypass: { label: "Skip all prompts", tooltip: "Runs every tool without asking" },
  auto: { label: "Auto", tooltip: "Lets the server decide each request without asking" },
  "dont-ask": { label: "Don't ask", tooltip: "Refuses whatever would ask" },
}

/**
 * What the chat shows about a folder that is not trusted yet and holds something back. Every string came from the
 * server or from a file in the folder, and arrives written out by `plain`, so none carries a control or format character.
 */
export interface TrustView {
  /** The project's folder, which is the one trust is decided for, granted for and worked in. */
  readonly directory: string
  /** The folder VS Code opened, when it is not that folder: a folder inside the project, or a linked worktree. */
  readonly opened?: string
  /** Whether a grant can be kept on disk. A home directory or a filesystem root can only be trusted until Orbit restarts. */
  readonly persistent: boolean
  /** What is left out, as a list of kinds: "hooks, MCP servers". */
  readonly summary: string
  /** The files and directories of the project that hold something back, by path from its folder. */
  readonly held: ReadonlyArray<{ readonly name: string; readonly kinds: string }>
}

/**
 * A question the server needs answered: the question tool's questions, a plan to approve or an MCP server's
 * elicitation. The model or a tool server wrote every title, description and option label and description, so each
 * arrives written out (class 9); the keys and option values name the answer, and stay as the server sent them.
 */
export interface FormRequest {
  readonly id: string
  readonly sessionID: string
  readonly title: string
  readonly fields: ReadonlyArray<FormField>
}

/**
 * A form field's description whose one line, as the picker shows it, is longer than this, such as a plan to approve,
 * opens beside the chat instead of in a picker.
 */
export const formInlineLimit = 200

export interface FormField {
  readonly key: string
  readonly type: string
  /** The field's title, or its key where the server gave none. */
  readonly title: string
  /** The description on one line, as the picker shows it; unset when it opens beside the chat instead. */
  readonly description?: string
  /** A description whose one line is past `formInlineLimit`, with its lines, to open beside the chat. */
  readonly document?: string
  readonly options?: ReadonlyArray<{ readonly value: string; readonly label: string; readonly description?: string }>
  readonly custom?: boolean
  readonly hidden?: boolean
}

/** From the extension host to the webview. */
export type ToView =
  | { readonly type: "item"; readonly item: Item }
  /** Takes away an item drawn earlier: an attempt that a later one replaced. */
  | { readonly type: "remove"; readonly id: string }
  | { readonly type: "busy"; readonly busy: boolean }
  /** The event stream dropped (`lost`) or connected again after it had dropped (`open`). */
  | { readonly type: "connection"; readonly state: "lost" | "open" }
  /** The session's history did not load (`failed`): nothing is sent to it until a retry loads it. */
  | { readonly type: "history"; readonly failed: boolean }
  | { readonly type: "reset" }
  | { readonly type: "models"; readonly models: ReadonlyArray<Model>; readonly selected?: string }
  | { readonly type: "status"; readonly text: string }
  | { readonly type: "setup"; readonly checks: ReadonlyArray<Check> }
  | { readonly type: "workspace"; readonly workspace: Workspace }
  | { readonly type: "mode"; readonly view: ModeView }
  | { readonly type: "title"; readonly title: string }
  | { readonly type: "plan"; readonly todos: ReadonlyArray<Todo> }
  | { readonly type: "trust"; readonly trust: TrustView | undefined }

/** From the webview to the extension host. */
export type FromView =
  | { readonly type: "ready" }
  | { readonly type: "send"; readonly text: string; readonly file: boolean; readonly problems: boolean }
  | { readonly type: "starter"; readonly starter: "explain" | "fix" | "review" }
  | { readonly type: "stop" }
  | { readonly type: "permission"; readonly id: string; readonly decision: "once" | "always" | "reject" }
  | { readonly type: "diff"; readonly id: string }
  /** Opens the changes of the prompt with this message ID. */
  | { readonly type: "changes"; readonly messageID: string }
  /** Restores the files of the prompt with this message ID, after a dry run and the person's confirmation. */
  | { readonly type: "restore"; readonly messageID: string }
  | { readonly type: "model"; readonly model: string }
  /** The mode the person chose; nothing changes until the server answers. */
  | { readonly type: "mode"; readonly mode: PermissionMode }
  /** Reads the session's mode again, from the button's error state. */
  | { readonly type: "modeRetry" }
  /** Asks whether to trust the folder; the extension host shows the question, so a click here never trusts by itself. */
  | { readonly type: "trust" }
