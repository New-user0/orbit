export * as PowerShellParse from "./powershell-parse.js"

import { CrossSpawnSpawner } from "@orbit/util/cross-spawn-spawner"
import { makeGlobalNode } from "@orbit/util/effect/app-node"
import { Cause, Clock, Context, Deferred, Duration, Effect, Exit, Layer, Option, Queue, Schema, Scope, Stream } from "effect"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner, type ChildProcessHandle } from "effect/unstable/process/ChildProcessSpawner"
import fs from "node:fs"
import os from "node:os"
import { which } from "@orbit/util/which"
import { ShellSelect } from "./select.js"
import { ShellWords } from "./words.js"

// Orbit never tokenizes PowerShell itself to learn what a command does. It asks PowerShell's own parser, reads back a
// summary of the syntax tree and decides everything in TypeScript from that summary. The parser resolves comments,
// backtick continuations, member access split across lines and expressions inside arguments and redirects, so none of
// them reaches hand-written code. When no clean parse can be had, the answer is `{ valid: false, reason }`, and a caller
// treats that as "ask". This module only describes; it never decides that a command is allowed.

// transient reasons are not cached, because a later attempt can succeed. The others describe the text itself.
export type Reason = "no-host" | "spawn" | "timeout" | "exit" | "empty" | "json" | "too-long" | "parse-errors"
const TRANSIENT: ReadonlySet<Reason> = new Set(["no-host", "spawn", "timeout", "exit", "empty", "json"])

export type Redirect = {
  kind: "file" | "merge"
  // ">" ">>" "2>" "*>>" and so on for a file; "<from>&<to>" stream names for a merge such as 2>&1.
  operator: string
  // Source text of the target. A merge has none.
  target?: string
  // File redirect only: the target as a constant, quotes removed and backtick escapes resolved. Absent when the target is
  // not a string constant (a variable, an expandable string, an expression), which a caller treats as not known.
  value?: string
  // File redirect only: the target is the variable $null (or ${null}), which discards the output.
  nullSink?: boolean
  text: string
}
type Expression = {
  kind: string
  text: string
  // Set when the parser folded the argument to a constant: quotes removed and backtick escapes resolved.
  value?: string
  // ArrayLiteralAst only: each element's AST kind and constant value, as the parser sees them.
  elements?: { kind: string; value?: string }[]
}
export type Argument = Expression & {
  // CommandParameterAst only: the parameter name without its dash, and the value bound with -Name:value.
  parameter?: string
  bound?: Expression
}
export type CommandClass = "cmdlet" | "application" | "unknown"
export type Command = {
  // Lower case, with aliases resolved, a module qualifier removed and an executable extension removed (bare names only).
  name: string
  // The name as written in the source.
  written: string
  class: CommandClass
  // Not a command at all: a statement or pipeline element that is an expression. Its name is its whole text, so it can
  // never match an allowlist entry.
  placeholder: boolean
  // GetCommandName was null: the name is computed (& $x, a call on an expression), so it is not known before the command runs.
  dynamic: boolean
  text: string
  // `&` or `.` when the command is invoked through the call or dot-source operator.
  operator?: "&" | "."
  // True for a command inside a script block, a subexpression, a parenthesis, an if or for body, a trap or a function.
  nested: boolean
  arguments: Argument[]
  redirects: Redirect[]
}
export type Element = { kind: "command" | "expression" | "parenthesized"; text: string; command: Command }
export type Statement = {
  // AST kind of the statement, for example PipelineAst, AssignmentStatementAst or IfStatementAst.
  kind: string
  text: string
  // Belongs to the script itself rather than to a nested script block.
  top: boolean
  // Pipeline elements; a statement that is not a pipeline has one placeholder command.
  elements: Element[]
  // Every file or merging redirect anywhere under the statement, nested expressions included.
  redirects: Redirect[]
  memberAccess: boolean
  subexpression: boolean
  expandable: boolean
  scriptBlock: boolean
  assignment: boolean
}
export type Variable = { name: string; scope: string; splatted: boolean }
export type Using = { kind: string; name?: string }
export type Summary = {
  statements: Statement[]
  // Every command node at any depth, nested ones included. Placeholders (a statement or pipeline element that is not a
  // command, such as [IO.File]::Delete('x')) are not here: they live only in statements[].elements[].command, so an
  // allowlist check must walk the statements' elements, not only this list.
  commands: Command[]
  variables: Variable[]
  types: string[]
  // --% in any dash spelling.
  stopParsing: boolean
  usings: Using[]
  requires: boolean
}
export type Result = { valid: true; summary: Summary } | { valid: false; reason: Reason }

export interface Interface {
  readonly parse: (text: string) => Effect.Effect<Result>
}

export class Service extends Context.Service<Service, Interface>()("@orbit/PowerShellParse") {}

// The host's script. It writes READY once it reads requests, then reads one request per line from stdin, "<id> <text as
// UTF-8 base64>", and answers each on one line of stdout, "<id> <summary as JSON>", or "<id> !" when the walk stopped
// with an error. The text arrives as data
// and is only handed to the parser: the script never runs, imports or evaluates anything from it, and each walk runs in a
// function scope of its own, so nothing of one text reaches the next. Every character of an answer is printable ASCII
// (the last line escapes the rest), so an answer is never split across lines. PowerShell 5.1 collapses a one-element
// array to a plain object and an empty one to nothing, which `normalize` below undoes.
export const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function K($n) { $n.GetType().Name }
function Under($n) { @($n.FindAll({ param($x) $true }, $true)) }
function Value($n) { if ($n -is [System.Management.Automation.Language.ConstantExpressionAst]) { return [string]$n.Value }; return $null }
function ArgumentValue($a) {
  $arg = [ordered]@{ kind = K $a; text = $a.Extent.Text; value = Value $a }
  if ($a -is [System.Management.Automation.Language.ArrayLiteralAst]) { $arg.elements = @($a.Elements | ForEach-Object { [ordered]@{ kind = K $_; text = $_.Extent.Text; value = Value $_ } }) }
  $arg
}
function Redirect($n) {
  if ($n -is [System.Management.Automation.Language.FileRedirectionAst]) {
    $s = @{ Output = ''; All = '*'; Error = '2'; Warning = '3'; Verbose = '4'; Debug = '5'; Information = '6' }[[string]$n.FromStream]
    $null_ = ($n.Location -is [System.Management.Automation.Language.VariableExpressionAst]) -and ($n.Location.VariablePath.UserPath -eq 'null')
    [ordered]@{ kind = 'file'; operator = $(if ($n.Append) { $s + '>>' } else { $s + '>' }); target = $n.Location.Extent.Text; value = Value $n.Location; nullSink = [bool]$null_; text = $n.Extent.Text }
  } else {
    [ordered]@{ kind = 'merge'; operator = [string]$n.FromStream + '>&' + [string]$n.ToStream; text = $n.Extent.Text }
  }
}
function Summary($source) {
$tokens = $null
$errors = $null
$root = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)
$all = Under $root
$cmds = @($all | Where-Object { $_ -is [System.Management.Automation.Language.CommandAst] })
$statements = @()
$direct = @()
foreach ($b in @($all | Where-Object { $_ -is [System.Management.Automation.Language.ScriptBlockAst] })) {
  $top = [object]::ReferenceEquals($b, $root)
  $list = @()
  foreach ($nb in @($b.BeginBlock, $b.ProcessBlock, $b.EndBlock, $b.CleanBlock, $b.DynamicParamBlock)) {
    if ($nb) { $list += @($nb.Statements); $list += @($nb.Traps) }
  }
  if ($b.ParamBlock) { $list += $b.ParamBlock }
  foreach ($s in $list) { if ($s) { $statements += [pscustomobject]@{ n = $s; top = $top } } }
}
$out = @()
foreach ($e in $statements) {
  $s = $e.n
  $d = Under $s
  $els = @()
  if ($s -is [System.Management.Automation.Language.PipelineAst]) {
    foreach ($p in @($s.PipelineElements)) {
      $i = -1
      if ($p -is [System.Management.Automation.Language.CommandAst]) { $i = [array]::IndexOf($cmds, $p); if ($e.top) { $direct += $i } }
      $paren = ($p -is [System.Management.Automation.Language.CommandExpressionAst]) -and ($p.Expression -is [System.Management.Automation.Language.ParenExpressionAst])
      $els += [ordered]@{ kind = $(if ($paren) { 'parenthesized' } elseif ($i -ge 0) { 'command' } else { 'expression' }); text = $p.Extent.Text; command = $i }
    }
  }
  # One pass over the subtree decides every flag; a pass per flag made deep nesting cost many times more.
  $reds = @()
  $fm = $false; $fs = $false; $fe = $false; $fb = $false; $fa = $false
  foreach ($x in $d) {
    if ($x -is [System.Management.Automation.Language.RedirectionAst]) { $reds += Redirect $x }
    elseif ($x -is [System.Management.Automation.Language.MemberExpressionAst]) { $fm = $true }
    elseif ($x -is [System.Management.Automation.Language.ExpandableStringExpressionAst]) { $fe = $true }
    elseif ($x -is [System.Management.Automation.Language.ScriptBlockExpressionAst]) { $fb = $true }
    elseif ($x -is [System.Management.Automation.Language.AssignmentStatementAst]) { $fa = $true }
    elseif ($x -is [System.Management.Automation.Language.SubExpressionAst] -or $x -is [System.Management.Automation.Language.ArrayExpressionAst] -or $x -is [System.Management.Automation.Language.ParenExpressionAst]) { $fs = $true }
  }
  $out += [ordered]@{
    kind = K $s; text = $s.Extent.Text; top = $e.top; elements = $els; redirects = $reds
    memberAccess = $fm; subexpression = $fs; expandable = $fe; scriptBlock = $fb; assignment = $fa
  }
}
$commands = @()
for ($c = 0; $c -lt $cmds.Count; $c++) {
  $n = $cmds[$c]
  $args1 = @()
  for ($i = 1; $i -lt $n.CommandElements.Count; $i++) {
    $a = $n.CommandElements[$i]
    if ($a -is [System.Management.Automation.Language.CommandParameterAst]) {
      $v = $a.Argument
      $bound = $null
      if ($v) { $bound = ArgumentValue $v }
      $args1 += [ordered]@{ kind = 'CommandParameterAst'; text = $a.Extent.Text; parameter = $a.ParameterName; bound = $bound }
    } else {
      $args1 += ArgumentValue $a
    }
  }
  $commands += [ordered]@{
    name = $n.GetCommandName(); written = $n.CommandElements[0].Extent.Text; text = $n.Extent.Text
    operator = [string]$n.InvocationOperator; nested = -not ($direct -contains $c)
    arguments = $args1; redirects = @($n.Redirections | ForEach-Object { Redirect $_ })
  }
}
$stop = [bool]@($tokens | Where-Object { $_.Text -match '^[-\u2013\u2014\u2015]{2}%' }).Count
$summary = [ordered]@{
  errors = @($errors | ForEach-Object { [string]$_.Message })
  statements = $out
  commands = $commands
  variables = @($all | Where-Object { $_ -is [System.Management.Automation.Language.VariableExpressionAst] } | ForEach-Object {
    $p = $_.VariablePath
    [ordered]@{ name = $p.UserPath; scope = $(if ($p.IsDriveQualified) { [string]$p.DriveName } elseif ($p.IsGlobal) { 'global' } elseif ($p.IsScript) { 'script' } elseif ($p.IsPrivate) { 'private' } elseif ($p.IsLocal) { 'local' } else { '' }); splatted = [bool]$_.Splatted }
  })
  types = @($all | ForEach-Object {
    if ($_ -is [System.Management.Automation.Language.TypeExpressionAst] -or $_ -is [System.Management.Automation.Language.TypeConstraintAst]) { $_.TypeName.FullName }
    elseif ($_ -is [System.Management.Automation.Language.ConvertExpressionAst]) { $_.Type.TypeName.FullName }
    elseif ($_ -is [System.Management.Automation.Language.AttributeAst]) { $_.TypeName.FullName }
  })
  stopParsing = $stop
  usings = @($all | Where-Object { $_ -is [System.Management.Automation.Language.UsingStatementAst] } | ForEach-Object { [ordered]@{ kind = [string]$_.UsingStatementKind; name = $_.Name.Extent.Text } })
  requires = [bool]$root.ScriptRequirements
}
$json = ConvertTo-Json -InputObject $summary -Compress -Depth 10 -WarningAction SilentlyContinue
[regex]::Replace($json, '[^\u0020-\u007E]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
}
[Console]::Out.Write('0 ready' + [char]10)
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
$space = $line.IndexOf(' ')
try { $answer = Summary ([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($line.Substring($space + 1)))) } catch { $answer = '!' }
[Console]::Out.Write($line.Substring(0, $space) + ' ' + $answer + [char]10)
[Console]::Out.Flush()
}
`
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)
  .join("\n")

// The host reads a text from stdin, so no command line limits its size; the cap bounds what one text can ask of the host.
// It is the size the command line allowed on Windows when each text went on it.
const CAP_BYTES = 4_500

export function fits(text: string) {
  return Buffer.byteLength(text) <= CAP_BYTES
}

const DEFAULT_TIMEOUT_MS = 5_000
const CACHE_SIZE = 256
// A host with nothing to parse for this long is closed, so an idle Orbit keeps no PowerShell running.
const IDLE = Duration.seconds(30)
// How much of what a host wrote to stderr the log of its end keeps.
const STDERR_TAIL = 2_000
// How many hosts one parser runs at most, so a slow text holds up only the host it is on.
const POOL = 4
// How long every running host must have been on its text before a text that waits gets a host of its own. On a warm
// host the 522 recorded and row texts took 4 ms at the median, 35 ms at the 99th percentile and 74 ms at most (the widest
// text) with four busy loops on four CPUs; only 150 nested script blocks took longer (0.3 to 0.7 s). A text past this is
// slow, not queued behind a busy host.
const STALL = Duration.millis(250)
// The line a host's script writes once it reads requests. Requests count their ids from 1.
const READY = "0 ready"
const FLAGS = ["-NoProfile", "-NonInteractive", "-NoLogo", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")]

function timeoutFromEnv() {
  const value = Number(process.env.ORBIT_PWSH_PARSE_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS
}

// A launcher such as the snap shim starts a confined copy through a daemon and can hang without a terminal, so it is
// not a usable host. When PATH names one, the real binary is looked for in the places the packages install it.
const REAL_LINUX_HOSTS = ["/opt/microsoft/powershell/7/pwsh", "/usr/local/microsoft/powershell/7/pwsh"]

export function isLauncher(file: string, platform: NodeJS.Platform = process.platform) {
  return platform === "linux" && file.startsWith("/snap/")
}

function realPath(file: string) {
  try {
    return fs.realpathSync(file)
  } catch {
    return file
  }
}

// A link such as /usr/bin/pwsh that points at the snap shim is the shim, so the test is made on the real path.
export function usableHost(
  first: string | null,
  options: { platform?: NodeJS.Platform; real?: (file: string) => string; exists?: (file: string) => boolean } = {},
) {
  const platform = options.platform ?? process.platform
  const real = options.real ?? realPath
  // No PowerShell on PATH is no host: the fixed paths are tried only to get past a launcher that PATH did find.
  if (!first) return null
  if (!isLauncher(real(first), platform)) return first
  if (platform !== "linux") return first
  const exists = options.exists ?? fs.existsSync
  return REAL_LINUX_HOSTS.find((candidate) => exists(candidate) && !isLauncher(real(candidate), platform)) ?? null
}

let found: string | null | undefined
// PATH only, never the working folder: which() skips it (class 10). Cached for the life of the process.
export function findHost() {
  if (found !== undefined) return found ?? undefined
  found = hostFrom(which)
  return found ?? undefined
}

// The choice itself, with the lookup and platform injectable so a test can pin the fallback.
export function hostFrom(lookup: (name: string) => string | null, options: Parameters<typeof usableHost>[1] = {}) {
  const platform = options.platform ?? process.platform
  const first = lookup("pwsh") ?? (platform === "win32" ? lookup("powershell") : null)
  return usableHost(first, options)
}

// For tests: look the host up again, as a new process would.
export function forgetHost() {
  found = undefined
}

export type Options = {
  // The host program; absent means none. Defaults to a PATH lookup of pwsh, then powershell on Windows.
  host?: () => string | undefined
  timeout?: Duration.Duration
  // How long a host with nothing to parse is kept; tests shorten it.
  idle?: Duration.Duration
  // How long every running host must have been on its text before another starts.
  stall?: Duration.Duration
}

type Host = {
  scope: Scope.Closeable
  input: Queue.Queue<string, Cause.Done>
  answers: Queue.Queue<string, Cause.Done>
  handle: ChildProcessHandle
  stderr: string
  // Its stderr has been read to the end.
  drained: Deferred.Deferred<void>
  // Its stdout ended: it answers nothing more.
  gone: boolean
  // When its script said it reads requests (clock milliseconds); a host that is still starting is not stalled.
  ready?: number
  // A text is being parsed by it, since `since` (clock milliseconds).
  busy: boolean
  since: number
  // How many texts it was given, so an idle timer knows whether it was used since.
  uses: number
}

export function layerWith(options: Options = {}) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner
      const scope = yield* Effect.scope
      const host = options.host ?? findHost
      const timeout = options.timeout ?? Duration.millis(timeoutFromEnv())
      const idle = options.idle ?? IDLE
      const stall = Duration.toMillis(options.stall ?? STALL)
      // Pending and finished results by exact text, oldest first, so concurrent callers share one answer.
      const cache = new Map<string, Deferred.Deferred<Result>>()
      // One host answers the texts, one at a time, and a text that waits for it gets a host of its own only when every
      // running host has been on its text for `stall`, up to POOL hosts: a slow text holds up only itself, and normal
      // use costs one host. A start of PowerShell takes most of a second and about twenty threads, and a start that
      // cannot create them aborts: CI run 48262027336 lost three texts to pwsh dying with SIGABRT while it started a
      // host per text. A host reads its texts from stdin, so it also ends when Orbit does.
      const hosts = new Set<Host>()
      let starting = 0
      let asked = 0
      // Completed, and replaced, whenever a host frees, starts or becomes ready, so a waiting text looks again.
      let wake = Deferred.makeUnsafe<void>()
      const notify = Effect.suspend(() => {
        const woken = wake
        wake = Deferred.makeUnsafe()
        return Deferred.succeed(woken, undefined)
      })

      const start = (program: string) =>
        Effect.gen(function* () {
          const own = yield* Scope.fork(scope)
          const input = yield* Queue.unbounded<string, Cause.Done>()
          const answers = yield* Queue.unbounded<string, Cause.Done>()
          const handle = yield* spawner
            .spawn(
              ChildProcess.make(program, FLAGS, {
                // A neutral folder: the project is never the working folder of the parser.
                cwd: os.tmpdir(),
                // Orbit's own parser, not the person's shell, so these hold whatever the environment says.
                env: ShellSelect.QUIET_PWSH,
                extendEnv: true,
                stdin: { stream: Stream.encodeText(Stream.fromQueue(input)), endOnDone: true },
              }),
            )
            .pipe(
              Scope.provide(own),
              Effect.onError(() => Scope.close(own, Exit.void)),
            )
          const started: Host = {
            scope: own,
            input,
            answers,
            handle,
            stderr: "",
            drained: Deferred.makeUnsafe(),
            gone: false,
            busy: true,
            since: 0,
            uses: 0,
          }
          hosts.add(started)
          yield* handle.stderr.pipe(
            Stream.decodeText(),
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                started.stderr = (started.stderr + chunk).slice(-STDERR_TAIL)
              }),
            ),
            Effect.ignore,
            Effect.ensuring(Deferred.succeed(started.drained, undefined)),
            Effect.forkIn(own),
          )
          yield* handle.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) =>
              line === READY
                ? Clock.currentTimeMillis.pipe(
                    Effect.tap((now) =>
                      Effect.sync(() => {
                        started.ready = now
                      }),
                    ),
                    Effect.andThen(notify),
                  )
                : Queue.offer(answers, line),
            ),
            Effect.ignore,
            Effect.ensuring(
              Effect.suspend(() => {
                started.gone = true
                return Queue.end(answers)
              }),
            ),
            Effect.forkIn(own),
          )
          return started
        })

      const close = (closing: Host) =>
        Effect.suspend(() => {
          hosts.delete(closing)
          return Scope.close(closing.scope, Exit.void)
        })

      // A host that stopped answering is logged with its exit code or signal and the end of its stderr, so the failure
      // names its cause. The script never writes the text it parses, so neither does this log. The reason is the one a
      // host run per text gave the same end: a signal was spawn, another exit code exit, and a clean exit empty.
      const ended = (gone: Host) =>
        Effect.gen(function* () {
          const exit = yield* gone.handle.exitCode.pipe(
            Effect.map((code) => ({ code: Number(code) })),
            Effect.catch((error) =>
              Effect.succeed({
                signal: error.cause instanceof CrossSpawnSpawner.KilledBySignal ? error.cause.signal : error.message,
              }),
            ),
            Effect.timeoutOption(Duration.seconds(1)),
          )
          yield* Deferred.await(gone.drained).pipe(Effect.timeoutOption(Duration.seconds(1)))
          yield* close(gone)
          const end = Option.getOrElse(exit, () => ({ signal: "unknown" }))
          yield* Effect.logWarning("PowerShellParse: the parser host ended", { ...end, stderr: gone.stderr })
          if ("code" in end) return { valid: false, reason: end.code === 0 ? "empty" : "exit" } satisfies Result
          return { valid: false, reason: "spawn" } satisfies Result
        })

      // A host for one text: one that waits, or else a new one when there is none, or when every running host has been
      // on its text for `stall` and fewer than POOL run; otherwise the text waits until one of those holds. The wait is
      // not first come, first served: one wake signal wakes every waiting text and the first to run takes the host.
      // Growth on a stall bounds that in practice, since a host that stays on one text for `stall` lets a waiting text
      // start another. Hosts that ended while they waited are logged and dropped first. `cold` says whether the host was
      // started for the text.
      const acquire = (program: string, state: { host?: Host; cold: boolean }) =>
        Effect.gen(function* () {
          while (true) {
            for (const gone of [...hosts].filter((item) => !item.busy && item.gone)) yield* ended(gone)
            const now = yield* Clock.currentTimeMillis
            const free = [...hosts].find((item) => !item.busy)
            const running = [...hosts]
            // How long until every running host has been on its text for `stall`; a host still starting never has.
            const due =
              starting > 0 || running.some((item) => item.ready === undefined)
                ? Infinity
                : Math.max(...running.map((item) => Math.max(item.since, item.ready ?? 0))) + stall - now
            const room = running.length + starting < POOL
            const grow = !free && (running.length + starting === 0 || (room && due <= 0))
            if (free || grow) {
              starting += grow ? 1 : 0
              const using = free ?? (yield* start(program).pipe(Effect.ensuring(Effect.sync(() => (starting -= 1)))))
              using.busy = true
              using.since = yield* Clock.currentTimeMillis
              using.uses++
              state.host = using
              state.cold = !free
              if (grow) yield* notify
              return using
            }
            const woken = Deferred.await(wake)
            yield* room && Number.isFinite(due)
              ? woken.pipe(Effect.timeoutOption(Duration.millis(due)))
              : woken
          }
        })

      // One text on the host it was given. `ended` says that the host stopped before it answered.
      const ask = (using: Host, text: string) =>
        Effect.gen(function* () {
          const id = String(++asked)
          yield* Queue.offer(using.input, `${id} ${Buffer.from(text, "utf8").toString("base64")}\n`)
          const line = yield* Effect.option(Queue.take(using.answers))
          if (Option.isNone(line)) return { result: yield* ended(using), ended: true }
          const space = line.value.indexOf(" ")
          // An answer to another request means that Orbit and the host no longer agree on which line answers what.
          if (line.value.slice(0, space) !== id) {
            yield* close(using)
            return { result: { valid: false, reason: "json" } satisfies Result, ended: false }
          }
          const answer = line.value.slice(space + 1)
          // The walk stopped with an error, which a host run per text reported as a failed exit.
          if (answer === "!") return { result: { valid: false, reason: "exit" } satisfies Result, ended: false }
          return { result: interpret(0, answer), ended: false }
        })

      // Closes a host once nothing has asked it anything for `idle`.
      const release = (used: Host) => {
        const mine = used.uses
        return Effect.sleep(idle).pipe(
          Effect.andThen(
            Effect.suspend(() => (hosts.has(used) && !used.busy && used.uses === mine ? close(used) : Effect.void)),
          ),
          Effect.forkIn(scope),
        )
      }

      // One text on one host. The wait for a host is not timed; the host's answer is. `cold` says whether the host was
      // started for the text, and `ended` whether it stopped before it answered.
      const attempt = (program: string, text: string) =>
        Effect.gen(function* () {
          const state: { host?: Host; cold: boolean } = { cold: false }
          const done = yield* acquire(program, state).pipe(
            Effect.flatMap((using) =>
              ask(using, text).pipe(
                Effect.timeout(timeout),
                // A host that did not answer in time may still be parsing, so it is closed and the next text starts another.
                Effect.catchTag("TimeoutError", () =>
                  Effect.as(close(using), { result: { valid: false, reason: "timeout" } satisfies Result, ended: false }),
                ),
              ),
            ),
            // Any failure, a defect such as a synchronous throw while starting the process included, is a failed run.
            Effect.catchCause(() =>
              Effect.as(state.host ? close(state.host) : Effect.void, {
                result: { valid: false, reason: "spawn" } satisfies Result,
                ended: false,
              }),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                if (state.host) state.host.busy = false
                return notify
              }),
            ),
          )
          if (state.host && hosts.has(state.host)) yield* release(state.host)
          return { ...done, cold: state.cold }
        })

      const run = (text: string): Effect.Effect<Result> =>
        Effect.gen(function* () {
          if (!fits(text)) return { valid: false, reason: "too-long" } satisfies Result
          const program = host()
          if (!program) return { valid: false, reason: "no-host" } satisfies Result
          const first = yield* attempt(program, text)
          // A host that answered before may have ended before it read this text, as a kept connection can close before a
          // request reaches it, so the text is asked of another host once. A host started for it that ends is the answer.
          if (first.ended && !first.cold) return (yield* attempt(program, text)).result
          // Only a timeout is retried, and only one whose host had to be started for it, which a cold start can explain.
          // A running host that did not answer in time spent the time on this text, and a host that answered with a
          // failure would answer the same way again.
          if (first.result.valid || first.result.reason !== "timeout" || !first.cold) return first.result
          return (yield* attempt(program, text)).result
        })

      const parse = (text: string) =>
        Effect.gen(function* () {
          const hit = cache.get(text)
          if (hit) {
            cache.delete(text)
            cache.set(text, hit)
            return yield* Deferred.await(hit)
          }
          const pending = Deferred.makeUnsafe<Result>()
          cache.set(text, pending)
          if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
          // Detached, so a caller that stops waiting does not strand the others that share this answer.
          yield* run(text).pipe(
            Effect.catchCause(() => Effect.succeed<Result>({ valid: false, reason: "spawn" })),
            Effect.tap((result) =>
              Effect.sync(() => {
                if (!result.valid && TRANSIENT.has(result.reason) && cache.get(text) === pending) cache.delete(text)
              }),
            ),
            Effect.flatMap((result) => Deferred.succeed(pending, result)),
            Effect.forkDetach,
          )
          return yield* Deferred.await(pending)
        })

      return Service.of({ parse })
    }),
  )
}

export const node = makeGlobalNode({ service: Service, layer: layerWith(), deps: [CrossSpawnSpawner.node] })

// What a finished host run means. Exported for tests that feed it a recorded run.
export function interpret(code: number, output: string): Result {
  if (code !== 0) return { valid: false, reason: "exit" }
  if (!output.trim()) return { valid: false, reason: "empty" }
  const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(output)
  if (json._tag === "None") return { valid: false, reason: "json" }
  const raw = Schema.decodeUnknownOption(Raw)(json.value)
  if (raw._tag === "None") return { valid: false, reason: "json" }
  if (many(raw.value.errors).length > 0) return { valid: false, reason: "parse-errors" }
  return { valid: true, summary: normalize(raw.value) }
}

// The shape the script writes. A field that PowerShell 5.1 collapses may arrive as one value, a list, or nothing.
const optional = <S extends Schema.Top>(schema: S) => Schema.optional(Schema.NullOr(schema))
const list = <S extends Schema.Top>(schema: S) =>
  Schema.optional(Schema.NullOr(Schema.Union([Schema.Array(schema), schema])))

const RawRedirect = Schema.Struct({
  kind: Schema.Literals(["file", "merge"]),
  operator: Schema.String,
  target: optional(Schema.String),
  value: optional(Schema.String),
  nullSink: optional(Schema.Boolean),
  text: Schema.String,
})
const RawValue = Schema.Struct({
  kind: Schema.String,
  text: Schema.String,
  value: optional(Schema.String),
  elements: list(Schema.Struct({ kind: Schema.String, text: optional(Schema.String), value: optional(Schema.String) })),
})
const RawArgument = Schema.Struct({
  ...RawValue.fields,
  parameter: optional(Schema.String),
  bound: optional(RawValue),
})
const RawCommand = Schema.Struct({
  name: optional(Schema.String),
  written: Schema.String,
  text: Schema.String,
  operator: optional(Schema.String),
  nested: Schema.Boolean,
  arguments: list(RawArgument),
  redirects: list(RawRedirect),
})
const RawElement = Schema.Struct({
  kind: Schema.Literals(["command", "expression", "parenthesized"]),
  text: Schema.String,
  command: Schema.Number,
})
const RawStatement = Schema.Struct({
  kind: Schema.String,
  text: Schema.String,
  top: Schema.Boolean,
  elements: list(RawElement),
  redirects: list(RawRedirect),
  memberAccess: Schema.Boolean,
  subexpression: Schema.Boolean,
  expandable: Schema.Boolean,
  scriptBlock: Schema.Boolean,
  assignment: Schema.Boolean,
})
const Raw = Schema.Struct({
  errors: list(Schema.String),
  statements: list(RawStatement),
  commands: list(RawCommand),
  variables: list(Schema.Struct({ name: Schema.String, scope: Schema.String, splatted: Schema.Boolean })),
  types: list(Schema.String),
  stopParsing: Schema.Boolean,
  usings: list(Schema.Struct({ kind: Schema.String, name: optional(Schema.String) })),
  requires: Schema.Boolean,
})
type RawSummary = Schema.Schema.Type<typeof Raw>
type RawCommandType = Schema.Schema.Type<typeof RawCommand>
type RawRedirectType = Schema.Schema.Type<typeof RawRedirect>

// Windows PowerShell 5.1 turns a one-element array into the element itself and an empty one into nothing.
function many<A>(value: A | ReadonlyArray<A> | null | undefined): A[] {
  if (value === null || value === undefined) return []
  return Array.isArray(value) ? [...value] : [value as A]
}

function normalize(raw: RawSummary): Summary {
  const commands = many(raw.commands).map(command)
  return {
    statements: many(raw.statements).map((statement) => ({
      kind: statement.kind,
      text: statement.text,
      top: statement.top,
      elements: elements(statement, commands),
      redirects: many(statement.redirects).map(redirect),
      memberAccess: statement.memberAccess,
      subexpression: statement.subexpression,
      expandable: statement.expandable,
      scriptBlock: statement.scriptBlock,
      assignment: statement.assignment,
    })),
    commands,
    variables: many(raw.variables),
    types: [...new Set(many(raw.types))],
    stopParsing: raw.stopParsing,
    usings: many(raw.usings).map((using) => ({ kind: using.kind, ...(using.name ? { name: using.name } : {}) })),
    requires: raw.requires,
  }
}

function elements(statement: Schema.Schema.Type<typeof RawStatement>, commands: Command[]): Element[] {
  const list = many(statement.elements)
  // A statement that is not a pipeline (an assignment, if, for, ...) is one placeholder command: its whole text.
  if (list.length === 0) return [{ kind: "expression", text: statement.text, command: placeholder(statement.text) }]
  return list.map((element) => ({
    kind: element.kind,
    text: element.text,
    command: commands[element.command] ?? placeholder(element.text),
  }))
}

function placeholder(text: string): Command {
  return { name: text, written: text, class: "unknown", placeholder: true, dynamic: false, text, nested: false, arguments: [], redirects: [] }
}

function redirect(raw: RawRedirectType): Redirect {
  return {
    kind: raw.kind,
    operator: raw.operator,
    ...(raw.target ? { target: raw.target } : {}),
    ...(raw.value !== undefined && raw.value !== null ? { value: raw.value } : {}),
    ...(raw.nullSink ? { nullSink: true } : {}),
    text: raw.text,
  }
}

function command(raw: RawCommandType): Command {
  return {
    ...classify(raw.name ?? undefined, raw.written),
    placeholder: false,
    dynamic: raw.name === null || raw.name === undefined,
    text: raw.text,
    // The parser names the operator: Ampersand, Dot, or Unknown when the command has none.
    ...(raw.operator === "Ampersand" ? { operator: "&" as const } : raw.operator === "Dot" ? { operator: "." as const } : {}),
    nested: raw.nested,
    arguments: many(raw.arguments).map((argument) => ({
      ...constant(argument),
      // The parser keeps a backtick escape in a parameter name (-Rec`urse is -Recurse), so resolve it here. Not the word
      // reader (`ShellWords.powerShellEscape`): pwsh does not decode `` `u{} `` in a parameter name.
      ...(argument.parameter ? { parameter: argument.parameter.replace(/`(.)/gs, "$1") } : {}),
      ...(argument.bound ? { bound: constant(argument.bound) } : {}),
    })),
    redirects: many(raw.redirects).map(redirect),
  }
}

// Preserve array shape for the read-only check, including a unary comma. Keep the kind of each unreduced
// expression so ShellPaths can mark a path argument unplaced even when its siblings are literals.
function constant(raw: Schema.Schema.Type<typeof RawValue>): Expression {
  if (raw.kind === "ArrayLiteralAst")
    return {
      kind: raw.kind,
      text: raw.text,
      elements: many(raw.elements).flatMap((element) =>
        quotedStrings(element.kind, element.text)?.elements ?? [
          { kind: element.kind, value: element.value ?? undefined },
        ],
      ),
    }
  const list = quotedStrings(raw.kind, raw.text)
  if (list) return list.array ? { kind: "ArrayLiteralAst", text: raw.text, elements: list.elements } : list.elements[0]
  return { kind: raw.kind, text: raw.text, ...(raw.value !== null && raw.value !== undefined ? { value: raw.value } : {}) }
}

// Only one level of (...) or @() around a flat list of quoted literals reduces here. An expression
// outside that grammar keeps its original kind, as does an element whose recording lacks text.
function quotedStrings(kind: string, text: string | null | undefined) {
  if (!text || (kind !== "ParenExpressionAst" && kind !== "ArrayExpressionAst")) return
  const list = ShellWords.parenthesisedList(text)
  if (!list) return
  return {
    array: list.array,
    elements: list.words.map((word) => ({ kind: "StringConstantExpressionAst", text: word.raw, value: word.value })),
  }
}

// The aliases Orbit resolves, written here rather than asked of a host, so the answer does not depend on the PowerShell
// edition or on a profile. Left out on purpose: sc, sort, curl, wget, compare and diff, which are native programs on PowerShell 7
// for Linux and macOS.
// An alias that is not here stays unknown and so never matches an allowlist.
const ALIASES = new Map(
  Object.entries({
    "Get-ChildItem": "ls dir gci",
    "Get-Content": "cat gc type",
    "Set-Location": "cd sl chdir",
    "Get-Location": "pwd gl",
    "Write-Output": "echo write",
    "Remove-Item": "rm del erase rd ri rmdir",
    "Copy-Item": "cp copy cpi",
    "Move-Item": "mv move mi",
    "New-Item": "ni md mkdir",
    "Clear-Host": "cls clear",
    "Get-Member": "gm",
    "Select-Object": "select",
    "Where-Object": "where ?",
    "ForEach-Object": "foreach %",
    "Group-Object": "group",
    "Measure-Object": "measure",
    "Format-Table": "ft",
    "Format-List": "fl",
    "Format-Wide": "fw",
    "Out-Host": "oh",
    "Get-Command": "gcm",
    "Get-Process": "gps ps",
    "Stop-Process": "kill spps",
    "Get-Service": "gsv",
    "Start-Service": "sasv",
    "Start-Process": "saps start",
    "Start-Sleep": "sleep",
    "Invoke-Expression": "iex",
    "Invoke-Command": "icm",
    "Invoke-Item": "ii",
    "Invoke-RestMethod": "irm",
    "Invoke-WebRequest": "iwr",
    "Set-Variable": "set sv",
    "Get-Variable": "gv",
    "Set-Item": "si",
    "Get-Item": "gi",
    "Get-ItemProperty": "gp",
    "Set-ItemProperty": "sp",
    "Clear-Content": "clc",
    "Add-Content": "ac",
    "Get-History": "h history ghy",
    "Get-Help": "man help",
    "Get-Alias": "gal",
    "Set-Alias": "sal",
    "New-Alias": "nal",
    "Export-Alias": "epal",
    "Import-Alias": "ipal",
    "Get-Unique": "gu",
    "Tee-Object": "tee",
    "Push-Location": "pushd",
    "Pop-Location": "popd",
    "Rename-Item": "rni ren",
    "Resolve-Path": "rvpa",
    "Select-String": "sls",
    "Get-ItemPropertyValue": "gpv",
    "Import-Module": "ipmo",
    "Start-Job": "sajb",
    "New-PSSession": "nsn",
    "Enter-PSSession": "etsn",
    "Exit-PSSession": "exsn",
    "Get-PSSession": "gsn",
    "Remove-PSSession": "rsn",
    "Out-GridView": "ogv",
    "Export-Csv": "epcsv",
    "Remove-ItemProperty": "rp",
    "Clear-Item": "cli",
  }).flatMap(([cmdlet, names]) => names.split(" ").map((alias) => [alias, cmdlet.toLowerCase()] as const)),
)

const EXTENSIONS = /\.(exe|cmd|bat|com)$/i
// A module qualifier (Module\Name) makes the command a path, so the class is decided on the name as written: Windows
// PowerShell 5.1 runs a script file of that path in the working folder before it looks for the cmdlet. For the name
// only, everything up to the last backslash is dropped, so a deny rule on remove-vm also meets Hyper-V\Remove-VM. A
// drive, a UNC path and a name that starts with .\ or ..\ are paths, not modules, and keep their text.
const PATH_START = /^([A-Za-z]:|\\\\|\.{1,2}\\)/
const CMDLET = /^[A-Za-z]+-[A-Za-z][A-Za-z0-9]*$/

function classify(name: string | undefined, written: string): Pick<Command, "name" | "written" | "class"> {
  // GetCommandName is null for a computed name such as & $x; the source text is then the best description.
  const given = (name ?? written).replace(/^(["'])(.*)\1$/s, "$2")
  // A dot, a path separator or a character outside ASCII (a look-alike letter) means a program, never a cmdlet.
  const program = /[./\\]|[^\x00-\x7f]/.test(given)
  // An extension comes off a bare name only: C:\tools\git.exe stays as written.
  const qualified = given.includes("\\") && !PATH_START.test(given) && !given.endsWith("\\")
  const lower = (
    qualified ? given.slice(given.lastIndexOf("\\") + 1) : /[\\/]/.test(given) ? given : given.replace(EXTENSIONS, "")
  ).toLowerCase()
  if (program) return { name: lower, written, class: "application" }
  if (name === undefined) return { name: lower, written, class: "unknown" }
  return {
    name: ALIASES.get(lower) ?? lower,
    written,
    class: ALIASES.has(lower) || CMDLET.test(lower) ? "cmdlet" : "unknown",
  }
}
