import vscode from "vscode"
import { shown } from "./notify.js"
import { formInlineLimit, type FormField, type FormRequest } from "./protocol.js"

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
    if (field.description && field.description.length > formInlineLimit) {
      const document = await vscode.workspace.openTextDocument({
        content: shown(field.description, "lines"),
        language: "markdown",
      })
      await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true })
    }
    const value = await askField(form.title, field)
    if (value === undefined) return undefined
    answer[field.key] = value
  }
  return answer
}

async function askField(title: string, field: FormField): Promise<Value | undefined> {
  const placeHolder = !field.description
    ? field.title
    : field.description.length <= formInlineLimit
      ? field.description
      : `${field.title} (shown beside)`
  if (field.type === "boolean") {
    const picked = await vscode.window.showQuickPick(["Yes", "No"], {
      title: shown(title),
      placeHolder: shown(placeHolder),
      ignoreFocusOut: true,
    })
    return picked === undefined ? undefined : picked === "Yes"
  }
  if (field.type === "multiselect") {
    const picked = await vscode.window.showQuickPick(
      (field.options ?? []).map((option) => ({
        label: shown(option.label),
        description: shown(option.description),
        value: option.value,
      })),
      { title: shown(title), placeHolder: shown(placeHolder), canPickMany: true, ignoreFocusOut: true },
    )
    return picked?.map((item) => item.value)
  }
  if (field.type === "number" || field.type === "integer") {
    const typed = await vscode.window.showInputBox({
      title: shown(title),
      prompt: shown(placeHolder),
      ignoreFocusOut: true,
      validateInput: (text) => (Number.isFinite(Number(text)) ? undefined : "Enter a number"),
    })
    return typed === undefined ? undefined : Number(typed)
  }
  if (field.options && field.options.length > 0) {
    const picked = await vscode.window.showQuickPick(
      [
        ...field.options.map((option) => ({
          label: shown(option.label),
          description: shown(option.description),
          value: option.value,
        })),
        ...(field.custom ? [{ label: OTHER, description: undefined, value: OTHER }] : []),
      ],
      { title: shown(title), placeHolder: shown(placeHolder), ignoreFocusOut: true },
    )
    if (picked?.value !== OTHER) return picked?.value
  }
  return vscode.window.showInputBox({ title: shown(title), prompt: shown(placeHolder), ignoreFocusOut: true })
}
