import { useRenderer } from "@opentui/solid"
import type { InstructionMemoryListing, InstructionMemoryTarget } from "@orbit/client"
import { plain } from "@orbit/flow/plain"
import { openPath } from "@orbit/util/open"
import path from "node:path"
import { createMemo, createResource } from "solid-js"
import { useClient } from "../context/client"
import { useData } from "../context/data"
import { useLocation } from "../context/location"
import { useTuiPaths } from "../context/runtime"
import { useTheme } from "../context/theme"
import { editFile } from "../editor"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogSelect, type DialogSelectOption } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { onThisMachine } from "./dialog-agent"

// `/memory`: the instruction files the location loaded, the user and project files a person can create, and the memory
// folders. The dialog never decides a place: it posts the row's target, and opens only the path the server answers,
// a file in the person's editor and a folder in the system's file manager (class 3). Every name, path and message the
// server sends is drawn through `plain`, since a repository chooses its file names and an agent its id (class 9).
// A warning that an import waits for a folder lifts from here: the server is asked which folder it would trust for the
// warning's, and that folder alone is shown and granted (class 3).

// Where the file chosen last really is, as the server answered, focused the next time the dialog opens while the process
// runs. The place is kept rather than the row, since a user or project file that a choice made comes back as a loaded
// file with another target and its real path. Folder rows are not kept.
let last: string | undefined

type Row =
  | { readonly type: "toggle" }
  | { readonly type: "file" | "folder"; readonly target: InstructionMemoryTarget; readonly path: string }
  | { readonly type: "warning"; readonly directory?: string }

const unavailable = "Unavailable: the server is not on this machine"

export function DialogMemory(props: {
  /** Opens a folder in the system's file manager. */
  open?: (folder: string) => Promise<unknown>
  /** Opens a file in the person's editor and waits for it to close. */
  edit?: typeof editFile
}) {
  const client = useClient()
  const data = useData()
  const dialog = useDialog()
  const location = useLocation()
  const paths = useTuiPaths()
  const renderer = useRenderer()
  const theme = useTheme().surface("dialog")
  const toast = useToast()

  const ref = () => location.ref ?? data.location.default()
  // Reading a resource in its error state throws again, up to the root ErrorBoundary, which would replace the whole UI.
  // So a listing that fails (a folder nobody trusted, an older server without the route, a lost connection), at the
  // start or after the toggle, closes the dialog with the server's message instead (class 7, 13).
  const [listing, { refetch }] = createResource(() =>
    client.api.location.memory.list({ location: ref() }).catch((error: unknown) => {
      dialog.clear()
      toast.show({ variant: "error", message: `Could not list memory: ${plain(errorMessage(error))}` })
      return undefined
    }),
  )
  const here = () => onThisMachine(client.url, ref().directory)

  // A path as a person reads it: below the home folder or the location's folder, whichever is shorter, else whole.
  const display = (file: string) => {
    const relativeTo = (base: string, mark: string) => {
      const rest = path.relative(base, file)
      return rest === "" || rest === ".." || rest.startsWith(`..${path.sep}`) || path.isAbsolute(rest)
        ? undefined
        : `${mark}${path.sep}${rest}`
    }
    const found = [relativeTo(paths.home, "~"), relativeTo(ref().directory, ".")].filter((item) => item !== undefined)
    return plain(found.toSorted((a, b) => a.length - b.length)[0] ?? file)
  }

  const options = createMemo((): DialogSelectOption<string>[] => {
    const value = listing()
    if (value === undefined) return []
    const shown = new Set(value.files.map((file) => file.path))
    return [
      { value: "toggle", title: `Memory across sessions: ${value.enabled ? "on" : "off"}` },
      ...value.files.flatMap((file) => [
        {
          value: key({ type: "file", target: file.target, path: file.path }),
          title: file.role === "user" ? "Personal instructions" : file.role === "project" ? "Project instructions" : indent(value, file.path) + display(file.path),
          description: here() ? describe(value, file) : unavailable,
        },
        ...warnings(value, file.path),
      ]),
      ...value.warnings.filter((warning) => !shown.has(warning.path)).flatMap((warning) => warnings(value, warning.path, true)),
      ...value.folders.map((folder) => ({
        value: key({ type: "folder", target: folder.target, path: folder.path }),
        title:
          folder.type === "memory"
            ? "Browse saved memories"
            : folder.type === "team"
              ? "Browse team memories"
              : `Browse memories of agent ${plain(folder.agent ?? "")}`,
        description: !here() ? unavailable : folder.type === "agent" ? `${plain(folder.scope ?? "")} scope` : display(folder.path),
      })),
    ]
  })

  // Each warning about `file` as a row of its own; one whose file did not load is named by that file. A file can carry
  // several warnings of one type (two imports that lead out), so a row is told apart by its place in the listing.
  const warnings = (value: InstructionMemoryListing, file: string, alone = false) =>
    value.warnings.flatMap((warning, index) =>
      warning.path !== file
        ? []
        : [
            {
              value: key({ type: "warning" }, String(index)),
              title: alone ? `! ${display(warning.path)}` : `  ! ${plain(warning.message)}`,
              description: alone ? plain(warning.message) : undefined,
              fg: theme.text.feedback.warning.base,
            },
          ],
    )

  // An import sits under its importer, one step deeper for each level of importing.
  const indent = (value: InstructionMemoryListing, file: string) => {
    const depth = (current: string, seen: number): number => {
      const parent = value.files.find((item) => item.path === current)?.importedBy
      return parent === undefined || seen > value.files.length ? seen : depth(parent, seen + 1)
    }
    const levels = depth(file, 0)
    return levels === 0 ? "" : `${"  ".repeat(levels - 1)}└ `
  }

  // The reference's descriptions: a person's file says where it is saved, the project's file whether it is checked in,
  // an import that it is imported.
  const describe = (value: InstructionMemoryListing, file: InstructionMemoryListing["files"][number]) => {
    if (file.kind === "user") return `File: ${display(file.path)}`
    if (file.role === "project") return `${value.git ? "In the repository:" : "File:"} ${display(file.path)}`
    if (file.importedBy !== undefined) return "Imported"
    return undefined
  }

  const rows = createMemo(() => {
    const value = listing()
    const found = new Map<string, Row>([["toggle", { type: "toggle" }]])
    for (const file of value?.files ?? []) found.set(key({ type: "file", target: file.target, path: file.path }), { type: "file", target: file.target, path: file.path })
    for (const folder of value?.folders ?? [])
      found.set(key({ type: "folder", target: folder.target, path: folder.path }), { type: "folder", target: folder.target, path: folder.path })
    for (const [index, warning] of (value?.warnings ?? []).entries())
      found.set(key({ type: "warning" }, String(index)), { type: "warning", directory: warning.directory })
    return found
  })

  const current = () => {
    const files = listing()?.files ?? []
    const chosen = last
    const first = files.find((file) => chosen !== undefined && path.relative(file.path, chosen) === "") ?? files[0]
    return first === undefined ? undefined : key({ type: "file", target: first.target, path: first.path })
  }

  const choose = async (row: Row) => {
    if (row.type === "warning") return row.directory === undefined ? undefined : trust(row.directory)
    if (row.type === "toggle") {
      const value = listing()
      if (value === undefined) return
      await client.api.config
        .update({ memory: { enabled: !value.enabled } })
        .catch((error: unknown) => toast.show({ variant: "error", message: plain(errorMessage(error)) }))
      // What the server reports is shown, which an environment switch or a managed setting may decide.
      return refetch()
    }
    if (!here()) return
    const failed = (error: unknown) => {
      if (row.type === "file") dialog.clear()
      toast.show({ variant: "error", message: `Could not open ${display(row.path)}: ${plain(errorMessage(error))}` })
    }
    const made = await client.api.location.memory.ensure({ location: ref(), target: row.target }).catch((error: unknown) => {
      failed(error)
      return undefined
    })
    if (made === undefined) return
    // A folder opener on a file named like a program would run it, so only a folder answer is opened (class 4).
    if (row.type === "folder") {
      if (made.type !== "folder") return failed(new Error("the server did not answer with a folder"))
      return (props.open ?? openPath)(made.path).catch(failed)
    }
    if (made.type !== "file") return failed(new Error("the server did not answer with a file"))
    // The answer is the real place, which is where the next listing names a file this choice made.
    last = made.path
    const opened = await (props.edit ?? editFile)({ file: made.path, renderer }).catch((error: unknown) => {
      failed(error)
      return undefined
    })
    if (opened === undefined) return
    dialog.clear()
    toast.show({
      variant: "info",
      message: `Opened ${display(made.path)} in ${plain(opened.editor)}. ${
        opened.source === "default"
          ? "To choose an editor, set $VISUAL or $EDITOR."
          : `It was chosen by $${opened.source}=${plain(process.env[opened.source] ?? "")}.`
      }`,
    })
  }

  // The folder the question names and the grant posts is the one the server resolved for the warning's folder, never the
  // warning's own text, so what is asked, shown and granted is one folder.
  const trust = async (directory: string) => {
    const status = await client.api.location.trust.get({ location: { directory } }).catch((error: unknown) => {
      toast.show({ variant: "error", message: `Could not ask about ${display(directory)}: ${plain(errorMessage(error))}` })
      return undefined
    })
    if (status === undefined) return
    const folder = status.directory
    dialog.replace(() => (
      <DialogConfirm
        title="Trust the folder of an import"
        message={`An import waits for ${plain(folder)} to be trusted. Trusting it lets Orbit read what that folder supplies, its instruction files included, from the next message on.`}
        label={{ confirm: "Trust it" }}
        onConfirm={() =>
          void client.api.location.trust.update({ location: { directory: folder }, trust: true }).then(
            (granted) =>
              toast.show({
                variant: "success",
                message: granted.persistent ? `Trusted ${plain(granted.directory)}` : `Trusted ${plain(granted.directory)} until Orbit restarts`,
              }),
            (error: unknown) => toast.show({ variant: "error", message: `Could not trust ${plain(folder)}: ${plain(errorMessage(error))}` }),
          )
        }
      />
    ))
  }

  return (
    <DialogSelect
      title="Memory"
      options={options()}
      current={current()}
      onSelect={(option) => {
        const row = rows().get(option.value)
        void choose(row ?? { type: "warning" })
      }}
      onCancel={() => {
        dialog.clear()
        toast.show({ variant: "info", message: "Memory editing was cancelled." })
      }}
    />
  )
}

// Rows are told apart by what they name, so a chosen option finds its row again whatever moved around it.
function key(row: { readonly type: string; readonly target?: InstructionMemoryTarget; readonly path?: string }, extra = "") {
  return JSON.stringify([row.type, row.target, row.path, extra])
}
