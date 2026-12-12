import vscode from "vscode"
import { treeText } from "../../../src/ui"

// Raw text cast to the type ui.ts takes, named without naming the brand.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  treeText(view, text as Parameters<typeof treeText>[1], undefined)
}
