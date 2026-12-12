import vscode from "vscode"
import { shown } from "../../../src/notify"

// A provider hands VS Code what its methods return: a method whose return type is VS Code's, and a method of a class
// that implements VS Code's provider, whose interface gives the return type.
export const annotated = {
  getTreeItem(text: string): vscode.TreeItem {
    return { label: text }
  },
}

export class Implemented implements vscode.TreeDataProvider<string> {
  getTreeItem(text: string) {
    return { label: text }
  }

  getChildren() {
    return []
  }
}

export class Written implements vscode.TreeDataProvider<string> {
  getTreeItem(text: string) {
    return new vscode.TreeItem(shown(text))
  }

  getChildren() {
    return []
  }
}
