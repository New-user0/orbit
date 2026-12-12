import vscode from "vscode"
import { treeText } from "../../../src/ui"

// A generic answer, which the call infers from where it is used.
function cast<T>(value: unknown) {
  return value as T
}

export function raw(view: vscode.TreeView<unknown>, text: string) {
  treeText(view, cast(text), undefined)
}
