import vscode from "vscode"
import { shown } from "../../../src/notify"

// A provider hands VS Code what its methods answer: an object typed as VS Code's provider, a class that implements it,
// and one whose text is written out. Each answers VS Code outside ui.ts, so each is found by the member VS Code calls;
// a tree source of ui.ts (`trees`) is the way to answer one.
export const annotated: vscode.TreeDataProvider<string> = {
  getTreeItem(text) {
    return { label: text }
  },
  getChildren() {
    return []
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
