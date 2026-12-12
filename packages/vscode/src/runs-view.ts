import path from "node:path"
import vscode from "vscode"
import { noticeText, shown } from "./notify.js"
import { find, missing } from "./program.js"
import { decide, decisionText, nodeItem, nodes, orb, runItem, runs, type Item } from "./runs.js"
import { fail, inform, input, line, terminal, trees, treeText, warn, type TreeSource } from "./ui.js"

type Entry =
  | { readonly kind: "run"; readonly run: string }
  | { readonly kind: "node"; readonly run: string; readonly node: string }
  | { readonly kind: "failed"; readonly run: string; readonly error: Error }

/** The folder the view lists and acts in, or why it may not, which names that folder. */
export type Folder = { readonly directory: string } | { readonly refusal: string }

// Runs of the chat's folder (until the chat connects, of the folder of the file in view) and their nodes. It refreshes
// when the run store changes on disk, which happens on every step of a run, so a running workflow updates live. `folder`
// says which folder that is and whether work may start in it; with `ask` the trust question comes first, which an
// action asks and a listing does not.
export class RunsView implements TreeSource<Entry> {
  private readonly changed = new vscode.EventEmitter<Entry | undefined>()
  readonly onDidChange = this.changed.event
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
    this.views = trees(context, ["orbit.runs", "orbit.runs.explorer"], this)
    context.subscriptions.push(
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
        inform(noticeText(output))
      }),
    )
  }

  // Writes come in bursts, so refreshes are batched.
  refresh() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.changed.fire(undefined), 300)
  }

  item(entry: Entry) {
    // A run whose nodes could not be read shows why as its only child, so the error stays on that run.
    if (entry.kind === "failed")
      return {
        label: shown(`Could not read ${entry.run}: ${entry.error.message.split("\n")[0]}`),
        tooltip: shown(entry.error.message, "lines"),
        icon: "error",
        expandable: false,
      }
    const key = entry.kind === "run" ? entry.run : `${entry.run}\u0000${entry.node}`
    const item = this.items.get(key)
    return {
      id: key,
      label: shown(item?.label ?? (entry.kind === "run" ? entry.run : entry.node)),
      description: shown(item?.description),
      tooltip: shown(item?.tooltip, "lines"),
      context: item?.context,
      icon: item?.icon,
      expandable: entry.kind === "run",
    }
  }

  async children(entry?: Entry): Promise<Entry[]> {
    // A run's nodes are listed in the folder the last root listing decided, whose trust that refresh read once. A node
    // listing reads no trust of its own and leaves the views' description and message as the root listing set them, so
    // the views never name one folder while listing in another (class 3). A node listing that fails shows its error on
    // that run alone.
    if (entry) {
      if (entry.kind !== "run" || !this.directory) return []
      const list = await nodes(this.executable(), this.directory, entry.run).catch((error: Error) => error)
      if (list instanceof Error) {
        line(this.log, shown(`Could not read ${entry.run}: ${list.message}`, "lines"))
        return [{ kind: "failed", run: entry.run, error: list }]
      }
      return list.map((node) => {
        this.items.set(`${entry.run}\u0000${node.id}`, nodeItem(node))
        return { kind: "node" as const, run: entry.run, node: node.id }
      })
    }
    const folder = await this.folder(false)
    this.directory = "directory" in folder ? folder.directory : undefined
    // Each view names the folder it lists, or says why it lists nothing.
    for (const view of this.views)
      treeText(
        view,
        "directory" in folder ? shown(named(folder.directory)) : undefined,
        "refusal" in folder ? shown(folder.refusal) : undefined,
      )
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
    const note = await input({
      title: shown(text.title),
      prompt: shown("An optional note the workflow receives with the decision"),
      placeHolder: shown("Note (optional)"),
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
    const choice = await inform(noticeText(text.done), shown("Resume"))
    if (choice === "Resume") this.terminal(["flow", "resume", entry.run])
  }

  // Long-running commands get a terminal of their own, so their progress stays visible and Ctrl+C works. The program is
  // the one found on PATH, by its full path: a name left to the terminal could be found in the workspace folder first.
  private async terminal(args: string[]) {
    const program = find(this.executable())
    if (!program) return void this.fail("Could not open a terminal", new Error(missing(this.executable())))
    const folder = await this.folder(true)
    if ("refusal" in folder) return this.refuse(folder.refusal)
    terminal({
      name: shown(`orb ${args.slice(0, 2).join(" ")}`),
      shellPath: program,
      shellArgs: args,
      cwd: folder.directory,
      env: { PWD: folder.directory },
    }).show()
  }

  private refuse(text: string) {
    void warn(noticeText(`Orbit: ${text}`))
  }

  private fail(message: string, error: Error) {
    line(this.log, shown(`${message}: ${error.message}`, "lines"))
    fail(noticeText(`${message}: ${error.message.split("\n")[0]}`))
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
