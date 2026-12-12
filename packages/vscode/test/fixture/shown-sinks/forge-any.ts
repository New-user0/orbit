import vscode from "vscode"
import { treeText } from "../../../src/ui"

// Raw text as `any`, which the typecheck takes for any type.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  treeText(view, text as any, undefined)
}
