import vscode from "vscode"
import type { Shown } from "../../../src/notify"

// Review round 8 of clients-ux-21 part 5: a function that hands VS Code the caller's object, or a value made from it
// without naming its fields, hands over every property the object carries beyond its type. The `whole` rule reads ui.ts
// for these; each shape here is found, and the control that builds each object from named fields is not.
type Choice = { readonly label: Shown; readonly description?: Shown }
type Picking = { readonly title?: Shown }

// The items and options as they were given, generic or not.
export function given<T extends Choice>(items: readonly T[], options: Picking) {
  return vscode.window.showQuickPick(items, options)
}

// The caller's list spread into a new one, and the caller's item spread into the one VS Code gets.
export function spread<T extends Choice>(items: readonly T[], one: Choice) {
  void vscode.window.showQuickPick([...items])
  return vscode.window.showQuickPick([{ ...one }])
}

// The caller's object behind a promise, VS Code's own promise, an assertion, and a variable of VS Code's type it starts
// with or is given.
export function hidden(items: readonly Choice[], one: Choice) {
  void vscode.window.showQuickPick(Promise.resolve(items))
  const pending: Thenable<readonly Choice[]> = (async () => items)()
  void vscode.window.showQuickPick(pending)
  void vscode.window.showQuickPick([one as vscode.QuickPickItem])
  const made: readonly vscode.QuickPickItem[] = items
  void vscode.window.showQuickPick(made)
  let later: readonly vscode.QuickPickItem[] = []
  later = items
  void vscode.window.showQuickPick(later)
}

// The caller's object answered where VS Code's type is.
export function returned(one: Choice): vscode.QuickPickItem {
  return one
}

// The caller's object copied into one of VS Code's.
export function copied(entry: { readonly label: Shown; readonly tooltip: string }) {
  return Object.assign(new vscode.TreeItem(entry.label), entry)
}

// A structured clone of the caller's list handed to VS Code: the clone has no method of its own, but it keeps every
// property the caller's items carry beyond their type.
export function cloned<T extends Choice>(items: readonly T[]) {
  return vscode.window.showQuickPick(structuredClone(items))
}

// Control: each object VS Code gets is made here, of named fields, from a structured clone of the caller's list.
export function built<T extends Choice>(items: readonly T[], options: Picking) {
  const made = structuredClone(items).map((item) => ({ label: item.label, description: item.description }))
  return vscode.window.showQuickPick(made, { title: options.title })
}
