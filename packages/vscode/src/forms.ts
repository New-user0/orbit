import vscode from "vscode"
import { shown } from "./notify.js"
import type { FormField, FormRequest } from "./protocol.js"
import { choose, document, input, pick, pickMany } from "./ui.js"

type Value = string | boolean | number | string[]

const OTHER = "Type your own answer…"

/**
 * Asks each field of a server form with VS Code's own pickers and input boxes. Returns undefined when the user
 * dismisses any of them, which cancels the whole form. The model or a tool server wrote every title, description and
 * label, so each goes through `shown` where VS Code gets it (class 9); the values name the answer and stay as they are.
 */
export async function askForm(form: FormRequest): Promise<Record<string, Value> | undefined> {
  const answer: Record<string, Value> = {}
  for (const field of form.fields.filter((item) => item.type !== "external" && !item.hidden)) {
    // The controller chose where the description goes (`formRequest`): it is either the picker's line or this document.
    if (field.document) {
      const opened = await document(shown(field.document, "lines"), "markdown")
      await vscode.window.showTextDocument(opened, { viewColumn: vscode.ViewColumn.Beside, preview: true })
    }
    const value = await askField(form.title, field)
    if (value === undefined) return undefined
    answer[field.key] = value
  }
  return answer
}

async function askField(title: string, field: FormField): Promise<Value | undefined> {
  const placeHolder = field.description || (field.document ? `${field.title} (shown beside)` : field.title)
  const options = { title: shown(title), placeHolder: shown(placeHolder), ignoreFocusOut: true }
  if (field.type === "boolean") {
    const picked = await choose([shown("Yes"), shown("No")], options)
    return picked === undefined ? undefined : picked === "Yes"
  }
  const choices = (field.options ?? []).map((option) => ({
    label: shown(option.label),
    description: shown(option.description),
    value: option.value,
  }))
  if (field.type === "multiselect") return (await pickMany(choices, options))?.map((item) => item.value)
  if (field.type === "number" || field.type === "integer") {
    const typed = await input({
      title: shown(title),
      prompt: shown(placeHolder),
      ignoreFocusOut: true,
      validateInput: (text) => (Number.isFinite(Number(text)) ? undefined : shown("Enter a number")),
    })
    return typed === undefined ? undefined : Number(typed)
  }
  if (choices.length > 0) {
    const picked = await pick(
      [...choices, ...(field.custom ? [{ label: shown(OTHER), description: undefined, value: OTHER }] : [])],
      options,
    )
    if (picked?.value !== OTHER) return picked?.value
  }
  return input({ title: shown(title), prompt: shown(placeHolder), ignoreFocusOut: true })
}
