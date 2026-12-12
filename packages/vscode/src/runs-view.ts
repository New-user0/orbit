import path from "node:path"
import vscode from "vscode"
import { noticeText, shown } from "./notify.js"
import { find, missing } from "./program.js"
import { decide, decisionText, nodeItem, nodes, orb, runItem, runs, type Item } from "./runs.js"

type Entry =
  | { readonly kind: "run"; readonly run: string }
  | { readonly kind: "node"; readonly run: string; readonly node: string }

/** The folder the view lists and acts in, or why it may not, which names that folder. */
export type Folder = { readonly directory: string } | { readonly refusal: string }

// Runs of the chat's folder (until the chat connects, of the folder of the file in view) and their nodes. It refreshes
// when the run store changes on disk, which happens on every step of a run, so a running workflow updates live. `folder`
// says which folder that is and whether work may start in it; with `ask` the trust question comes first, which an
// action asks and a listing does not.
export class RunsView implements vscode.TreeDataProvider<Entry> {
  private readonly changed = new vscode.EventEmitter<Entry | undefined>()
  readonly onDidChangeTreeData = this.changed.event
  private readonly items = new Map<string, Item>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private views: vscode.TreeView<Entry>[] = []
  // The folder the last root listing listed in, or undefined when it listed nothing.
  private directory: string | undefined

  constructor(
    private readonly executable: () => string,
    private readonly folder: (ask: boolean) => Promise<Folder>,
    private readonly log: vscode.OutputChannel,
  ) {}

  register(context: vscode.ExtensionContext) {
    const watcher = vscode.workspace.createFileSystemWatcher("**/.orbit/runs.db*")
    const refresh = () => this.refresh()
    // With the chat in an editor tab, runs are listed in the Explorer instead of the Orbit side bar.
    this.views = ["orbit.runs", "orbit.runs.explorer"].map((id) =>
      vscode.window.createTreeView(id, { treeDataProvider: this }),
    )
    context.subscriptions.push(
      ...this.views,
      watcher,
      watcher.onDidChange(refresh),
      watcher.onDidCreate(refresh),
      vscode.commands.registerCommand("orbit.runs.refresh", refresh),
      vscode.commands.registerCommand("orbit.runs.approve", (entry: Entry) => this.decide(entry, true)),
      vscode.commands.registerCommand("orbit.runs.reject", (entry: Entry) => this.decide(entry, false)),
      vscode.commands.registerCommand("orbit.runs.resume", (entry: Entry) =>
        this.terminal(["flow", "resume", entry.run]),
      ),
      vscode.commands.registerCommand("orbit.runs.watch", (entry: Entry) =>
        this.terminal(["flow", "watch", entry.run]),
      ),
      vscode.commands.registerCommand("orbit.runs.clean", async () => {
        const folder = await this.folder(true)
        if ("refusal" in folder) return this.refuse(folder.refusal)
        const output = await orb(this.executable(), folder.directory, ["flow", "clean"]).catch((error: Error) => error)
        if (output instanceof Error) return this.fail("Could not clean runs", output)
        vscode.window.showInformationMessage(noticeText(output))
      }),
    )
  }

  // Writes come in bursts, so refreshes are batched.
  refresh() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.changed.fire(undefined), 300)
  }

  getTreeItem(entry: Entry) {
    const key = entry.kind === "run" ? entry.run : `${entry.run}\u0000${entry.node}`
    const item = this.items.get(key)
    const tree = new vscode.TreeItem(
      shown(item?.label ?? (entry.kind === "run" ? entry.run : entry.node)),
      entry.kind === "run" ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    )
    tree.id = key
    tree.description = shown(item?.description)
    tree.tooltip = shown(item?.tooltip, "lines")
    tree.contextValue = item?.context
    if (item) tree.iconPath = new vscode.ThemeIcon(item.icon)
    return tree
  }

  async getChildren(entry?: Entry): Promise<Entry[]> {
    // A run's nodes are listed in the folder the last root listing decided, whose trust that refresh read once. A node
    // listing reads no trust of its own and leaves the views' description and message as the root listing set them, so
    // the views never name one folder while listing in another (class 3).
    if (entry) {
      if (entry.kind !== "run" || !this.directory) return []
      const list = await nodes(this.executable(), this.directory, entry.run).catch((error: Error) =>
        this.fail(`Could not read ${entry.run}`, error),
      )
      return (list ?? []).map((node) => {
        this.items.set(`${entry.run}\u0000${node.id}`, nodeItem(node))
        return { kind: "node" as const, run: entry.run, node: node.id }
      })
    }
    const folder = await this.folder(false)
    this.directory = "directory" in folder ? folder.directory : undefined
    // Each view names the folder it lists, or says why it lists nothing.
    for (const view of this.views) {
      view.description = "directory" in folder ? shown(named(folder.directory)) : undefined
      view.message = "refusal" in folder ? shown(folder.refusal) : undefined
    }
    if ("refusal" in folder) return []
    const list = await runs(this.executable(), folder.directory).catch((error: Error) =>
      this.fail("Could not list runs", error),
    )
    return (list ?? []).map((run) => {
      this.items.set(run.id, runItem(run))
      return { kind: "run" as const, run: run.id }
    })
  }

  private async decide(entry: Entry, approve: boolean) {
    if (entry.kind !== "node") return
    const folder = await this.folder(true)
    if ("refusal" in folder) return this.refuse(folder.refusal)
    const text = decisionText(approve, entry.node, entry.run)
    const note = await vscode.window.showInputBox({
      title: shown(text.title),
      prompt: "An optional note the workflow receives with the decision",
      placeHolder: "Note (optional)",
    })
    if (note === undefined) return
    const result = await decide(this.executable(), folder.directory, {
      run: entry.run,
      gate: entry.node,
      approve,
      note: note || undefined,
    }).catch((error: Error) => error)
    if (result instanceof Error) return this.fail(text.failure, result)
    this.refresh()
    const choice = await vscode.window.showInformationMessage(noticeText(text.done), "Resume")
    if (choice === "Resume") this.terminal(["flow", "resume", entry.run])
  }

  // Long-running commands get a terminal of their own, so their progress stays visible and Ctrl+C works. The program is
  // the one found on PATH, by its full path: a name left to the terminal could be found in the workspace folder first.
  private async terminal(args: string[]) {
    const program = find(this.executable())
    if (!program) return void this.fail("Could not open a terminal", new Error(missing(this.executable())))
    const folder = await this.folder(true)
    if ("refusal" in folder) return this.refuse(folder.refusal)
    const terminal = vscode.window.createTerminal({
      name: shown(`orb ${args.slice(0, 2).join(" ")}`),
      shellPath: program,
      shellArgs: args,
      cwd: folder.directory,
      env: { PWD: folder.directory },
    })
    terminal.show()
  }

  private refuse(text: string) {
    void vscode.window.showWarningMessage(noticeText(`Orbit: ${text}`))
  }

  private fail(message: string, error: Error) {
    this.log.appendLine(shown(`${message}: ${error.message}`, "lines"))
    vscode.window.showErrorMessage(noticeText(`${message}: ${error.message.split("\n")[0]}`))
    return undefined
  }
}

// A folder by its name, or by its whole path when another root of the workspace has the same name, so that the folder
// the view names cannot be taken for another one (class 3).
function named(directory: string) {
  const key = (text: string) => (process.platform === "win32" ? text.toLowerCase() : text)
  const shared = (vscode.workspace.workspaceFolders ?? []).some(
    (folder) =>
      key(path.basename(folder.uri.fsPath)) === key(path.basename(directory)) &&
      key(folder.uri.fsPath) !== key(directory),
  )
  return shared ? directory : path.basename(directory)
}
