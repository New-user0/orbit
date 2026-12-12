import { expect, test } from "bun:test"
import path from "node:path"

// What the manifest and the source say about the doors into the extension: which settings a workspace can set, which
// commands start work, and which functions start programs and sessions. A new setting, command or door fails here until
// it has a decision, because the repository a person opens chooses its files, and the extension runs with their rights.
const root = path.join(import.meta.dir, "..")
const manifest = await Bun.file(path.join(root, "package.json")).json()

test("a workspace cannot set orbit.executable, which chooses the program the extension runs", () => {
  const setting = manifest.contributes.configuration.properties["orbit.executable"]

  // Machine scope: user settings, or the remote machine's, and never the settings of a workspace or a folder.
  expect(setting.scope).toBe("machine")
  expect(setting.markdownDescription).toContain("a workspace cannot set this")
})

test("every setting the extension contributes has a decision on who may set it", () => {
  const decisions: Record<string, string> = {
    "orbit.executable": "machine: the program the extension runs and the terminal starts",
    "orbit.placement": "window: where the chat opens, which runs and chooses nothing",
    "orbit.notifications":
      "application: user settings only, because a workspace must not silence the notices that say Orbit needs a review",
    "orbit.context.includeOpenFile":
      "application: user settings only, because it decides how much of the editor goes to the model",
    "orbit.ideBridge.enabled": "machine: opens a loopback listener, so only the person's own settings decide",
    "orbit.allowDangerouslySkipPermissions":
      "application: user settings only, because it is the one VS Code door that lets a session skip every permission prompt",
  }
  const properties = manifest.contributes.configuration.properties

  expect(Object.keys(properties).sort()).toEqual(Object.keys(decisions).sort())
  // Only a setting that chooses nothing to run keeps the scope that a workspace may set.
  for (const [key, setting] of Object.entries<{ scope?: string; default: string }>(properties))
    if (
      key !== "orbit.placement" &&
      key !== "orbit.notifications" &&
      key !== "orbit.context.includeOpenFile" &&
      key !== "orbit.allowDangerouslySkipPermissions"
    )
      expect({ key, scope: setting.scope }).toEqual({ key, scope: "machine" })
})

// clients-ux-21 T5, row 7 (class 8): the chat asks for bypass only when the person allowed it, and a repository's
// workspace settings must not be able to allow it for them (the lesson of FU-M3-087). Application scope is user settings
// only, never a workspace or a folder. With it off a configured permission_mode of bypass still starts a session in bypass
// and offers it, as the bypass row of "before the first session the button shows the mode the chat starts in" in
// `controller.test.ts` pins, so the description does not say such a session is not offered it.
test("orbit.allowDangerouslySkipPermissions has application scope", () => {
  const setting = manifest.contributes.configuration.properties["orbit.allowDangerouslySkipPermissions"]

  expect(setting.type).toBe("boolean")
  expect(setting.default).toBe(false)
  expect(setting.scope).toBe("application")
  expect(setting.markdownDescription).toContain("a workspace cannot set this")
  expect(setting.markdownDescription).toContain("While this is off the chat never asks for it to be available")
  expect(setting.markdownDescription).toContain("only when your config's `permission_mode` starts the chat in it")
  expect(setting.markdownDescription).not.toContain("are not offered it")
  // The limit "with the setting, a message sent before the mode is read starts a session without bypass" pins.
  expect(setting.markdownDescription).toContain('a message sent while the mode button still reads "Reading mode…"')
})

// clients-ux-21 P5-T2, FU-M3-087 (class 8): the notices say that Orbit waits for the person's review or has finished. A
// repository's workspace settings must not be able to silence them, so the setting has application scope: user settings
// only, never a workspace or a folder. Window scope, which a workspace may set, is not allowed for it.
test("orbit.notifications has application scope", () => {
  const setting = manifest.contributes.configuration.properties["orbit.notifications"]

  expect(setting.type).toBe("boolean")
  expect(setting.default).toBe(true)
  expect(setting.scope).toBe("application")
})

test("the IDE bridge starts when the window opens, is on by default, and only the person's own settings turn it off", () => {
  const setting = manifest.contributes.configuration.properties["orbit.ideBridge.enabled"]

  expect(manifest.activationEvents).toContain("onStartupFinished")
  expect(setting.type).toBe("boolean")
  expect(setting.default).toBe(true)
  expect(setting.scope).toBe("machine")
  expect(setting.markdownDescription).toContain("a workspace cannot set this")
})

test("the open file goes with a message by default, and only the person's own settings decide that", () => {
  const setting = manifest.contributes.configuration.properties["orbit.context.includeOpenFile"]

  expect(setting.type).toBe("boolean")
  expect(setting.default).toBe(true)
  // Application scope: user settings, never a workspace or a folder.
  expect(setting.scope).toBe("application")
  expect(setting.markdownDescription).toContain("a workspace cannot set this")
})

test("the extension stays off in a workspace that VS Code does not trust", () => {
  const capability = manifest.capabilities.untrustedWorkspaces

  expect(capability.supported).toBe(false)
  expect(capability.description).toContain("trust the workspace in VS Code")
  expect(capability.description).toContain("separately")
})

test("every command the extension contributes says what stands between it and work in an untrusted folder", () => {
  const gates: Record<string, string> = {
    "orbit.open":
      "opens the chat; its model list and choices wait for a trust read that has been answered and are not asked of a server that cannot say",
    "orbit.newSession": "starts nothing: clears the chat",
    "orbit.history": "starts nothing: lists this folder's sessions and replays one",
    "orbit.outputStyle":
      "writes the output style of the user's own config, which names no folder: Controller.outputStyle waits for a trust read that has been answered",
    "orbit.askSelection": "sends a prompt: Controller.send asks about trust first",
    "orbit.explainSelection": "sends a prompt: Controller.send asks about trust first",
    "orbit.fixDiagnostics": "sends a prompt: Controller.send asks about trust first",
    "orbit.trust": "asks whether to trust the folder: Controller.review, which is the question itself",
    "orbit.openTerminal":
      "starts the terminal UI in the chat's folder: Controller.workFolder asks about trust first and opens nothing in an untrusted folder",
    "orbit.runs.refresh":
      "before the chat connects, starts orb flow ls in the folder of the file in view, whose own gate refuses an untrusted folder; after that, only in the chat's folder once the server says it is trusted; reads the run store as untrusted text",
    "orbit.runs.clean":
      "starts orb flow clean in the chat's folder after Controller.workFolder asks about trust, and acts only on run names of one plain shape",
    "orbit.runs.approve":
      "starts orb flow approve in the chat's folder after Controller.workFolder asks about trust; records a decision and runs nothing",
    "orbit.runs.reject":
      "starts orb flow approve --reject in the chat's folder after Controller.workFolder asks about trust; records a decision and runs nothing",
    "orbit.runs.resume":
      "starts orb flow resume in a terminal in the chat's folder: Controller.workFolder asks about trust first, and orb refuses an untrusted folder itself",
    "orbit.runs.watch":
      "starts orb flow watch in a terminal in the chat's folder after Controller.workFolder asks about trust; it only reads",
    "orbit.mentionSelection":
      "starts nothing: sends a file reference to a connected terminal UI, which only inserts it into the prompt for the person to send",
    "orbit.review.accept":
      "answers the question through the server's reply route, which checks the text and writes it; the extension writes nothing",
    "orbit.review.reject": "answers the question with a reject through the server's reply route; writes nothing",
  }
  const contributed: string[] = manifest.contributes.commands.map((item: { command: string }) => item.command)

  expect(contributed.sort()).toEqual(Object.keys(gates).sort())
})

test("a program is started in one place, and a session only by Controller.send", async () => {
  const sources = new Map<string, string>()
  for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: path.join(root, "src") }))
    sources.set(file.replaceAll("\\", "/"), await Bun.file(path.join(root, "src", file)).text())
  const where = (pattern: RegExp) =>
    [...sources]
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort()

  // Every way to start a process from the extension host: it goes through `launch`, which finds the program on PATH.
  expect(where(/\bchild_process\b/)).toEqual(["program.ts"])
  expect(where(/\b(?:execFile|execFileSync|exec|execSync|spawn|spawnSync|fork)\s*\(/)).toEqual(["program.ts"])
  // A terminal runs a program too. ui.ts makes every terminal with the program its callers give (`terminal`), and both
  // callers start the one `find` returned and type no command into a shell.
  expect(where(/\bcreateTerminal\s*\(/)).toEqual(["ui.ts"])
  expect(where(/\bsendText\s*\(/)).toEqual([])
  expect(where(/(?<![.\w])terminal\s*\(\s*\{/)).toEqual(["extension.ts", "runs-view.ts"])
  for (const file of ["extension.ts", "runs-view.ts"]) {
    const text = sources.get(file) ?? ""
    expect({ file, terminals: text.match(/(?<![.\w])terminal\s*\(\s*\{/g)?.length }).toEqual({
      file,
      terminals: text.match(/shellPath:\s*program\b/g)?.length,
    })
  }
  // A session is made and a prompt sent only in the controller, and its `send` asks about trust before it does either.
  expect(where(/\bsession\s*\.\s*(?:create|prompt)\s*\(/)).toEqual(["controller.ts"])
  const controller = sources.get("controller.ts") ?? ""
  const send = controller.slice(controller.indexOf("async send("))
  expect(send.indexOf("await this.gate()")).toBeGreaterThan(-1)
  expect(send.indexOf("await this.gate()")).toBeLessThan(send.indexOf("await this.create(text)"))
  expect(send.indexOf("await this.gate()")).toBeLessThan(send.indexOf("session.prompt("))
})

test("the extension writes no file but the bridge's lock", async () => {
  const sources = new Map<string, string>()
  for await (const file of new Bun.Glob("**/*.ts").scan({ cwd: path.join(root, "src") }))
    sources.set(file.replaceAll("\\", "/"), await Bun.file(path.join(root, "src", file)).text())
  const where = (pattern: RegExp) =>
    [...sources]
      .filter(([, text]) => pattern.test(text))
      .map(([file]) => file)
      .sort()

  // Every Node call that writes, moves or removes a file. Only the bridge's lock file is written, and only there.
  expect(
    where(
      /\b(?:fs|fsSync|promises)\s*\.\s*(?:write\w*|appendFile\w*|rename\w*|unlink\w*|rm\w*|copyFile\w*|cp\w*|truncate\w*|symlink\w*|link\w*|mkdir\w*|mkdtemp\w*|chmod\w*|utimes\w*)\s*\(/,
    ),
  ).toEqual(["ide-bridge.ts"])
  expect(
    where(
      /import\s*\{[^}]*\b(?:write\w*|appendFile\w*|rename\w*|unlink\w*|rm\w*|copyFile\w*|cp|mkdir\w*)\b[^}]*\}\s*from\s*"(?:node:)?fs/,
    ),
  ).toEqual([])
  expect(where(/\bBun\s*\.\s*write\s*\(/)).toEqual([])
  // Nor does any file change go through VS Code: no workspace file call that writes, and no edit applied to a document.
  expect(where(/\bworkspace\s*\.\s*fs\s*\.\s*(?:writeFile|delete|rename|copy|createDirectory)\s*\(/)).toEqual([])
  expect(where(/\bworkspace\s*\.\s*applyEdit\s*\(|\bWorkspaceEdit\b/)).toEqual([])
})
