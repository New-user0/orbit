import vscode from "vscode"

// Round 7, probe 3: a property set through `Reflect`, which names no member.
export function raw(view: vscode.TreeView<unknown>, text: string) {
  // oxlint-disable-next-line no-restricted-globals -- The probe is the reflection the guard must find.
  Reflect.set(view, "message", text)
}
