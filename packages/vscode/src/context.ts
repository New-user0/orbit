// Prompts built from editor state. Paths are workspace-relative so the agent resolves them in its own directory. A
// file's name and what a language server says about it come from the repository, so each is written on one line by
// `plain` before it reaches the prompt the person sees and the model reads (class 9). The person's question and the
// code they selected are their own, and stay as they are.

import path from "node:path"
import { plain } from "@orbit/flow/plain"
import type { PromptEditorContext } from "@orbit/client"
import { EDITOR_PROBLEMS_MAX } from "@orbit/schema/prompt"

export interface Selection {
  readonly file: string
  readonly language: string
  /** 1-based, inclusive. */
  readonly startLine: number
  readonly endLine: number
  readonly text: string
}

export interface Diagnostic {
  /** 1-based. */
  readonly line: number
  /** 1-based. */
  readonly column: number
  readonly code?: string
  readonly severity: "error" | "warning" | "information" | "hint"
  readonly message: string
  readonly source?: string
}

export function reference(selection: Pick<Selection, "file" | "startLine" | "endLine">) {
  const lines =
    selection.startLine === selection.endLine
      ? `line ${selection.startLine}`
      : `lines ${selection.startLine}-${selection.endLine}`
  return `${plain(selection.file)} (${lines})`
}

export function ask(selection: Selection, question: string) {
  return `${question.trim()}\n\nContext, ${reference(selection)}:\n${fence(selection.language, selection.text)}`
}

export function explain(selection: Selection) {
  return ask(selection, "Explain what this code does and point out anything surprising or risky.")
}

export function fix(file: string, diagnostics: ReadonlyArray<Diagnostic>) {
  const list = diagnostics
    .toSorted((left, right) => left.line - right.line)
    .map((item) => {
      const source = item.source ? ` (${plain(item.source)})` : ""
      return `- line ${item.line}, ${item.severity}${source}: ${plain(item.message.split("\n")[0] ?? "")}`
    })
    .join("\n")
  return `Fix these problems in ${plain(file)}. Read the file first and keep unrelated code unchanged.\n\n${list}`
}

export function review() {
  return "Review my uncommitted changes: run git diff, then point out bugs, risky changes and missing tests. Do not edit anything."
}

/**
 * The 1-based, inclusive lines a selection covers, from the editor's 0-based positions. A selection that ends at the
 * start of a later line does not cover that line, and an empty selection covers nothing.
 */
export function lines(
  start: { readonly line: number; readonly character: number },
  end: { readonly line: number; readonly character: number },
) {
  if (end.line < start.line || (end.line === start.line && end.character <= start.character)) return undefined
  const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line
  return { startLine: start.line + 1, endLine: last + 1 }
}

/** A file as the agent resolves it: relative to its folder with `/`, else the absolute path with an upper-case drive. */
export function place(directory: string, file: string) {
  const relative = path.relative(directory, file)
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`)
  if (relative !== "" && !outside && !path.isAbsolute(relative)) return relative.replaceAll("\\", "/")
  return file.replace(/^[a-z]:/, (drive) => drive.toUpperCase())
}

const severities = ["error", "warning", "information", "hint"]

export interface EditorFile {
  /** The file as the agent resolves it from the chat's folder, for the line the person reads under their message. */
  readonly file: string
  /** The file's absolute path on disk, which the server decides by the person's read rules before the model sees it. */
  readonly path: string
  readonly language: string
  readonly selection?: { readonly startLine: number; readonly endLine: number; readonly text: string }
}

function fence(language: string, text: string) {
  // A longer fence than any run of backticks in the code keeps it intact.
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const marker = "`".repeat(longest + 1)
  return `${marker}${language}\n${text.replace(/\n$/, "")}\n${marker}`
}

/**
 * What goes with a message from the editor's current state and the chips: the prompt's editor field, which holds the
 * open file with its selection and the problems the editor reports in it, and the one muted line the person sees under
 * their message. A chip that is off sends nothing for its part. The server reads the field only once the person's read
 * rules and policies let the file's path through, and leaves all of it out otherwise, the problems included, as it does
 * for the terminal UI's (classes 3 and 8). The problems are the open file's, so they go under its path even when the
 * file chip is off; the server then names the file only as the one the problems are in. The server refuses a field with
 * more than `EDITOR_PROBLEMS_MAX` problems, so a file that reports more sends that many, its errors before its warnings
 * (class 7).
 */
export function outgoing(
  chips: { readonly file: boolean; readonly problems: boolean },
  editor: {
    readonly file?: EditorFile
    readonly problems?: { readonly file: string; readonly diagnostics: ReadonlyArray<Diagnostic> }
  },
) {
  const file = editor.file
  const problems =
    chips.problems && editor.problems?.diagnostics.length
      ? editor.problems.diagnostics
          .toSorted((left, right) => severities.indexOf(left.severity) - severities.indexOf(right.severity))
          .slice(0, EDITOR_PROBLEMS_MAX)
      : undefined
  if (!file || !(chips.file || problems)) return { editor: undefined, shown: undefined }
  const selection = chips.file ? file.selection : undefined
  const field: PromptEditorContext = {
    path: file.path,
    ...(selection && { selection: { start: selection.startLine, end: selection.endLine, text: selection.text } }),
    ...(problems && { problems }),
  }
  return { editor: field, shown: contextLine(file.file, field) }
}

/**
 * The muted line under a message about the editor context its editor field carries, live and when a session is opened
 * again. `file` is the file as the chat names it; it came from the repository, so it passes through `plain`.
 */
export function contextLine(
  file: string,
  editor: {
    readonly selection?: { readonly start: number; readonly end: number }
    readonly problems?: ReadonlyArray<unknown>
  },
) {
  const parts = [
    editor.selection &&
      `${plural(editor.selection.end - editor.selection.start + 1, "line")} selected in ${plain(file)}`,
    editor.problems?.length && `${plural(editor.problems.length, "problem")} in ${plain(file)}`,
  ].filter((part) => typeof part === "string")
  return parts.length > 0 ? parts.join(" · ") : undefined
}

/** What the chat draws about the editor. Every string came from the repository, so each is written on one line by `plain`. */
export function workspaceView(input: {
  readonly folder: string
  readonly file?: string
  readonly selection?: {
    readonly file: string
    readonly startLine: number
    readonly endLine: number
    readonly startColumn: number
    readonly endColumn: number
  }
  readonly problems?: { readonly file: string; readonly count: number }
  readonly includeFile: boolean
}) {
  return {
    folder: plain(input.folder),
    file: input.file === undefined ? undefined : plain(input.file),
    selection: input.selection && { ...input.selection, file: plain(input.selection.file) },
    problems: input.problems && { ...input.problems, file: plain(input.problems.file) },
    includeFile: input.includeFile,
  }
}

function plural(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}
