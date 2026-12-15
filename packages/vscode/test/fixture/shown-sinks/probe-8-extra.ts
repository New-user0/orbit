import vscode from "vscode"
import { shown } from "../../../src/notify"
import { input, pick, terminal } from "../../../src/ui"

// Review round 8 of clients-ux-21 part 5: properties VS Code shows that a function of ui.ts did not name, which it handed
// to VS Code with the caller's object. ui.ts now names each as `Shown` and builds what VS Code gets from the fields it
// names alone, so raw text in any of them fails the typecheck. Each line after a directive must fail: if one compiles,
// its directive is unused, and the package's typecheck and shown-sinks.test.ts fail.
export function probe(text: string, icon: vscode.ThemeIcon, cwd: string) {
  // @ts-expect-error a quick pick item's detail is Shown
  void pick([{ label: shown("a"), detail: text }], {})
  // @ts-expect-error a quick pick item's button is named by an icon, and its tooltip is Shown
  void pick([{ label: shown("a"), buttons: [{ iconPath: icon, tooltip: text }] }], {})
  // @ts-expect-error a quick pick item's button's tooltip is Shown
  void pick([{ label: shown("a"), buttons: [{ icon: "gear", tooltip: text }] }], {})
  const options = { name: shown("Orbit"), shellPath: "orb", cwd, env: {}, message: text }
  // @ts-expect-error a terminal's message is Shown, even in an object made before the call
  terminal(options)
  const box = { title: shown("Orbit"), value: text }
  // @ts-expect-error an input box's value is Shown, even in an object made before the call
  void input(box)
}
