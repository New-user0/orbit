export * as ShellSelect from "./select.js"

import path from "path"
import { readFile } from "fs/promises"
import { statSync } from "fs"
import { Context, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@orbit/util/effect/app-node"
import { FSUtil } from "@orbit/util/fs-util"
import { Global } from "@orbit/util/global"
import { State } from "../state.js"
import { which } from "@orbit/util/which"

const META: Record<string, { deny?: boolean; login?: boolean; ps?: boolean }> = {
  bash: { login: true },
  csh: { deny: true, login: true },
  dash: { login: true },
  fish: { deny: true, login: true },
  ksh: { login: true },
  nu: { deny: true },
  powershell: { ps: true },
  pwsh: { ps: true },
  sh: { login: true },
  tcsh: { deny: true, login: true },
  zsh: { login: true },
}

export type Item = {
  path: string
  name: string
  acceptable: boolean
}

export const Options = Schema.Struct({
  gitbash: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

type Data = {
  shell?: string
}

export type Editor = {
  configure: (shell: string) => void
}

export type ResolveInput = {
  priority: "config" | "compat"
}

export interface Interface extends State.Transformable<Editor> {
  readonly resolve: (input: ResolveInput) => Effect.Effect<string>
  readonly list?: () => Effect.Effect<Item[]>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/ShellSelect") {}

function stat(file: string) {
  return statSync(file, { throwIfNoEntry: false }) ?? undefined
}

function findExecutable(name: string, bin?: string) {
  return which(name, undefined, bin)
}

function full(file: string, options?: Options, bin?: string) {
  if (process.platform !== "win32") return file
  const shell = FSUtil.windowsPath(file)
  if (path.win32.dirname(shell) !== ".") {
    if (shell.startsWith("/") && name(shell) === "bash") return gitbash(options, bin) || shell
    return shell
  }
  if (name(shell) === "bash") return gitbash(options, bin) || findExecutable(shell, bin) || shell
  return findExecutable(shell, bin) || shell
}

function meta(file: string) {
  return META[name(file)]
}

function compatible(file: string) {
  return meta(file)?.deny !== true
}

// A program is started from the folder of whatever starts it, which for a shell is a session's folder, so a name that is
// not absolute would be looked up there, in a folder a cloned repository supplies, as a relative PATH entry would be
// (class 10; `which` skips those). So a program is an absolute path, or a bare name, which `which` looks up on the
// absolute PATH entries alone. On Windows `\x` and `C:x` are not absolute: they are read from the starting process's
// drive or folder.
function executable(file: string, options?: Options, bin?: string) {
  const shell = full(file, options, bin)
  if (FSUtil.fullyAbsolute(shell)) return stat(shell)?.isFile() ? shell : undefined
  if (path.basename(shell) !== shell) return
  return findExecutable(shell, bin) ?? undefined
}

function win(options?: Options, bin?: string) {
  return Array.from(
    new Set(
      [
        findExecutable("pwsh", bin),
        findExecutable("powershell", bin),
        gitbash(options, bin),
        process.env.COMSPEC || "cmd.exe",
      ]
        .filter((item): item is string => Boolean(item))
        .map((file) => full(file, options, bin)),
    ),
  )
}

async function unix() {
  const text = await readFile("/etc/shells", "utf8").catch(() => "")
  if (text) return Array.from(new Set(text.split("\n").filter((line) => line.trim() && !line.startsWith("#"))))
  return ["/bin/bash", "/bin/zsh", "/bin/sh"]
}

function select(file: string | undefined, options?: Options, opts?: { compatible?: boolean }, bin?: string) {
  if (file && (!opts?.compatible || compatible(file))) {
    const shell = executable(file, options, bin)
    if (shell) return shell
  }
  if (process.platform === "win32") return win(options, bin)[0]
  return fallback(bin)
}

// Git for Windows has git.exe in its cmd and bin folders, and Git Bash puts its toolchain's copy (ucrt64\bin in recent
// releases, mingw64\bin before, clangarm64\bin on ARM) first on the PATH it hands to the programs it starts, so that copy
// is one folder deeper.
// A Git Bash path that is not absolute is not used (see `executable`): the layer says so once, and Git Bash is found from
// git as when the path is unset.
export function gitbash(options?: Options, bin?: string) {
  if (process.platform !== "win32") return
  if (options?.gitbash && FSUtil.fullyAbsolute(options.gitbash)) return options.gitbash
  const git = findExecutable("git", bin)
  if (!git) return
  const folder = path.dirname(git)
  const root = /^(mingw32|mingw64|ucrt64|clang64|clangarm64)$/i.test(path.basename(path.dirname(folder)))
    ? path.join(folder, "..", "..")
    : path.dirname(folder)
  const file = path.join(root, "bin", "bash.exe")
  if (stat(file)?.size) return file
}

function fallback(bin?: string) {
  if (process.platform === "darwin") return "/bin/zsh"
  const bash = findExecutable("bash", bin)
  if (bash) return bash
  return "/bin/sh"
}

export function name(file: string) {
  if (process.platform === "win32") return path.win32.parse(FSUtil.windowsPath(file)).name.toLowerCase()
  return path.basename(file).toLowerCase()
}

const PLATFORMS: Partial<Record<string, string>> = { darwin: "macOS", win32: "Windows", linux: "Linux" }

/** What people call a platform (`process.platform`'s `darwin` is macOS); a platform with no common name keeps its own. */
export function platformName(platform: string) {
  return PLATFORMS[platform] ?? platform
}

export function login(file: string) {
  return meta(file)?.login === true
}

export function ps(file: string) {
  return meta(file)?.ps === true
}

function info(file: string, options?: Options, bin?: string): Item {
  const item = full(file, options, bin)
  const n = name(item)
  return {
    path: item,
    name: executable(n, options, bin) ? n : item,
    acceptable: compatible(item),
  }
}

export function args(file: string, command: string) {
  const n = name(file)
  if (n === "cmd") return ["/c", command]
  if (ps(file)) return ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command]
  return ["-c", command]
}

// PowerShell 7 sends usage data to Microsoft and checks for new releases unless these say not to, and Orbit makes no
// network calls of its own, so every pwsh that Orbit starts gets them.
export const QUIET_PWSH: Readonly<Record<string, string>> = { POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" }

/**
 * The variables of QUIET_PWSH to add when `file` is pwsh: each that none of `environments` sets, so a value the person
 * set (in their environment, settings or a caller's) wins. Nothing for another shell. Windows reads names in any case.
 */
export function quiet(file: string, ...environments: Array<Readonly<Record<string, string | undefined>> | undefined>) {
  if (name(file) !== "pwsh") return {}
  const sets = (environment: Readonly<Record<string, string | undefined>> | undefined, key: string) =>
    environment !== undefined &&
    Object.entries(environment).some(
      ([name, value]) => value !== undefined && (process.platform === "win32" ? name.toUpperCase() === key : name === key),
    )
  return Object.fromEntries(
    Object.entries(QUIET_PWSH).filter(([key]) => !environments.some((environment) => sets(environment, key))),
  )
}

// Resolve afresh so removing a shell does not leave terminals using a stale cached path.
export function environment(bin?: string, filter?: { compatible?: boolean }) {
  return select(process.env.SHELL, undefined, filter, bin) ?? fallback(bin)
}

let defaultConfigured: { bin?: string; value: string } | undefined
let defaultCompatible: { bin?: string; value: string } | undefined

export function resolve(input: ResolveInput, configShell?: string, options?: Options, bin?: string) {
  const filter = input.priority === "compat" ? { compatible: true } : undefined
  if (configShell) return select(configShell, options, filter, bin)
  if (options?.gitbash) return select(process.env.SHELL, options, filter, bin)
  const cached = input.priority === "compat" ? defaultCompatible : defaultConfigured
  if (cached && cached.bin === bin) return cached.value
  const value = environment(bin, filter)
  if (input.priority === "compat") defaultCompatible = { bin, value }
  if (input.priority === "config") defaultConfigured = { bin, value }
  return value
}
resolve.reset = () => {
  defaultConfigured = undefined
  defaultCompatible = undefined
}

export async function list(options?: Options, bin?: string): Promise<Item[]> {
  const shells = process.platform === "win32" ? win(options, bin) : await unix()
  return shells.filter((shell) => executable(shell, options, bin)).map((shell) => info(shell, options, bin))
}

const layer = (options: Options | undefined, refusal: { said: boolean }) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      if (options?.gitbash && !FSUtil.fullyAbsolute(options.gitbash) && !refusal.said) {
        refusal.said = true
        yield* Effect.logWarning("ignoring windows.gitbash: not an absolute path", { file: options.gitbash })
      }
      const state = State.create<Data, Editor>({
        name: "shell-select",
        initial: () => ({}),
        editor: (editor) => ({
          configure: (shell) => {
            editor.shell = shell
          },
        }),
      })
      return Service.of({
        transform: state.transform,
        reload: state.reload,
        resolve: (input) => Effect.sync(() => resolve(input, state.get().shell, options, global.bin)),
        list: () => Effect.promise(() => list(options, global.bin)),
      })
    }),
  )

export function configured(options?: Options) {
  // The refusal is said once for the server, not once for each Location it builds (class 7).
  return makeLocationNode({ service: Service, layer: layer(options, { said: false }), deps: [Global.node] })
}

export const node = configured()
