import vscode from "vscode"

// Round 7, probe 5: setters of Orbit's own that take any object: typed by the call, untyped, and typed as an object.
function put<T, K extends keyof T>(target: T, key: K, value: T[K]) {
  target[key] = value
}

function putAny(target: any, key: string, value: unknown) {
  target[key] = value
}

function putObject(target: object, key: string, value: unknown) {
  // oxlint-disable-next-line no-restricted-globals -- The probe is the reflection the guard must find.
  Reflect.set(target, key, value)
}

export function raw(view: vscode.TreeView<unknown>, text: string) {
  put(view, "message", text)
  putAny(view, "message", text)
  putObject(view, "message", text)
}
