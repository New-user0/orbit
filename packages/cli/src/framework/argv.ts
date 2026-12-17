import { PrintBooleanFlags, RootValueFlags, Subcommands, WideningFlags } from "../commands/commands"

export type Classified =
  | { readonly mode: "print" | "root"; readonly args: ReadonlyArray<string> }
  // A print line that cannot be told apart from one that turns a permission on, or one that gives print a value: nothing
  // starts. `format` is the `--output-format` the line names, if it names one, so the error can come in that format.
  | { readonly mode: "usage"; readonly message: string; readonly format?: string }

const valueLong = new Set<string>(RootValueFlags.long)
const valueShort = new Set<string>(RootValueFlags.short)
const booleanShort = new Map(Object.entries(PrintBooleanFlags).flatMap(([name, short]) => (short ? [[short, name]] : [])))
const literals = new Set(["true", "1", "y", "yes", "on", "false", "0", "n", "no", "off"])
const subcommands = new Set<string>(Subcommands)

/**
 * Decides whether a command line is `orb -p <message>`, whose words are the message, or an ordinary `orb` command line.
 *
 * Only the tokens before the first literal `--` are looked at, and a word after a flag that takes a value is that
 * flag's value. A line is a print line when `-p` or `--print` (alone or in a cluster of short flags) is there and either
 * the first word is not a subcommand or the flag comes before it, so `orb -p run the tests` sends "run the tests" and
 * `orb run -p` stays a `run` command line. For a print line every boolean flag is rewritten to its inline form
 * (`--print=true`), so a following word such as `yes` stays in the message instead of becoming the flag's value. When
 * finding the first word, though, a yes/no/true/false literal right after a bare boolean flag is that flag's value, as
 * the parser reads it on an ordinary line, so `orb --standalone yes serve -p` is still a `serve` line. The tokens from
 * `--` on are never touched. The parser has no optional values, so on a print line, on `orb run` and on the interface
 * a `-r` or `--resume` that ends the line, or is followed by another flag, becomes `--resume=`. Print never takes a
 * value: `--print=<value>` (`false` included), `--no-print` and a cluster of short flags that ends in `p=<value>` are
 * usage errors on a print line, wherever they sit on it, and wherever a bare `-p` would make the line a print line.
 */
export function classify(argv: ReadonlyArray<string>): Classified {
  const separator = argv.indexOf("--")
  const flags = separator === -1 ? argv : argv.slice(0, separator)
  const operands = separator === -1 ? [] : argv.slice(separator)

  const tokens = scan(flags)
  const printAt = tokens.findIndex((token) => token.kind === "flag" && token.print)
  const wordAt = tokens.findIndex((token) => token.kind === "word")
  const first = tokens[wordAt]
  const applies = (at: number) => at !== -1 && (first?.kind !== "word" || !subcommands.has(first.text) || at < wordAt)
  const prints = applies(printAt)
  // A valued print is refused on a print line wherever it sits, so `orb -p run --print=false` refuses it too, and where
  // it would itself make the line print, as in `orb --print=x run`.
  const valuedAt = tokens.findIndex((token) => token.kind === "flag" && token.valued)
  if (valuedAt !== -1 && (prints || applies(valuedAt)))
    return { mode: "usage", message: "--print takes no value", format: outputFormat(tokens) }
  if (prints) {
    // `orb -p --trust false x` would send "false x" with the folder trusted, where `orb run --trust false x` refuses it.
    const ambiguous = tokens.find(
      (token, index) => token.kind === "flag" && token.widens && tokens[index + 1]?.kind === "value",
    )
    if (ambiguous?.kind === "flag" && ambiguous.widens)
      return {
        mode: "usage",
        message: `write --${ambiguous.widens} or --${ambiguous.widens}=false: a word after --${ambiguous.widens} is ambiguous on a print line`,
        format: outputFormat(tokens),
      }
  }
  if (prints) return { mode: "print", args: [...tokens.flatMap((token) => token.rewritten), ...operands] }
  // A bare --resume is only a flag of the interface and of `orb run`; another command's -r is its own.
  // The interface also takes a directory as its first word, so only a real subcommand other than `run` keeps its own -r.
  if (first?.kind === "word" && subcommands.has(first.text) && first.text !== "run") return { mode: "root", args: argv }
  return { mode: "root", args: [...tokens.flatMap((token) => token.resumed), ...operands] }
}

type Token =
  | {
      readonly kind: "word"
      readonly text: string
      readonly rewritten: ReadonlyArray<string>
      readonly resumed: ReadonlyArray<string>
    }
  | {
      readonly kind: "flag"
      readonly print: boolean
      /** Set on print written with a value, or turned off with `--no-print`: print takes no value. */
      readonly valued?: boolean
      /** The name of a flag that grants trust or approval when it is bare, set while it is written without a value. */
      readonly widens?: string
      readonly rewritten: ReadonlyArray<string>
      readonly resumed: ReadonlyArray<string>
    }
  // The value of a flag that takes one, which is never a word of the message and is never rewritten.
  | { readonly kind: "value"; readonly rewritten: ReadonlyArray<string>; readonly resumed: ReadonlyArray<string> }

// `rewritten` is what a print line sends the parser. `resumed` is the token as typed, except that a bare -r or
// --resume, which has no value for the parser to take, becomes `--resume=`, an empty value: that is how a line says
// "pick the session from the list". It is the only rewrite an ordinary line gets.
function scan(flags: ReadonlyArray<string>): ReadonlyArray<Token> {
  const result: Token[] = []
  let expectsValue = false
  // The parser takes a literal right after a boolean flag written without a value as that flag's value. It is only
  // classified that way here, so it is never the first word; a print line still sends it as part of the message.
  let afterBoolean = false
  for (const [index, text] of flags.entries()) {
    const bare = afterBoolean
    afterBoolean = false
    if (bare && literals.has(text)) {
      result.push({ kind: "value", rewritten: [text], resumed: [text] })
      continue
    }
    if (expectsValue) {
      expectsValue = false
      result.push({ kind: "value", rewritten: [text], resumed: [text] })
      continue
    }
    // A -r or --resume that ends the line, or is followed by another flag, has no value.
    const next = flags[index + 1]
    const valueless = next === undefined || next.startsWith("-")
    if (text.startsWith("--") && text.length > 2) {
      const equals = text.indexOf("=")
      const name = equals === -1 ? text.slice(2) : text.slice(2, equals)
      if (equals === -1 && name === "resume" && valueless) {
        result.push({ kind: "flag", print: false, rewritten: ["--resume="], resumed: ["--resume="] })
        continue
      }
      if (equals === -1 && valueLong.has(name)) expectsValue = true
      const boolean = equals === -1 && Object.hasOwn(PrintBooleanFlags, name)
      afterBoolean = boolean
      // The parser reads --no-<name> as <name> turned off.
      const negated = equals === -1 && name.startsWith("no-") && Object.hasOwn(PrintBooleanFlags, name.slice(3))
      result.push({
        kind: "flag",
        print: text === "--print",
        valued: (name === "print" && equals !== -1) || name === "no-print",
        widens: boolean && WideningFlags.includes(name) ? name : undefined,
        rewritten: [negated ? `--${name.slice(3)}=false` : boolean ? `${text}=true` : text],
        resumed: [text],
      })
      continue
    }
    // A short flag with an inline value takes no word after it. When every letter is a boolean and the last is print,
    // the value is print's.
    const inline = /^-([A-Za-z]+)=/.exec(text)?.[1]
    if (inline !== undefined) {
      const valued = inline.endsWith("p") && expand(inline).names.length === inline.length
      result.push({ kind: "flag", print: false, valued, rewritten: [text], resumed: [text] })
      continue
    }
    if (/^-[A-Za-z]+$/.test(text)) {
      const cluster = expand(text.slice(1))
      const last = cluster.rewritten.at(-1)
      if (last === "-r" && valueless) {
        result.push({
          kind: "flag",
          print: cluster.names.includes("print"),
          rewritten: [...cluster.rewritten.slice(0, -1), "--resume="],
          resumed: text.length === 2 ? ["--resume="] : [text.slice(0, -1), "--resume="],
        })
        continue
      }
      expectsValue = cluster.value
      afterBoolean = !cluster.value && booleanShort.has(text.at(-1) ?? "")
      result.push({ kind: "flag", print: cluster.names.includes("print"), rewritten: cluster.rewritten, resumed: [text] })
      continue
    }
    result.push({ kind: "word", text, rewritten: [text], resumed: [text] })
  }
  return result
}

// The value the line gives `--output-format`, written after it or inline.
function outputFormat(tokens: ReadonlyArray<Token>) {
  return tokens.flatMap((token, index) => {
    const text = token.kind === "flag" ? (token.resumed[0] ?? "") : ""
    if (text.startsWith("--output-format=")) return [text.slice("--output-format=".length)]
    const next = tokens[index + 1]
    return text === "--output-format" && next?.kind === "value" ? next.resumed : []
  })[0]
}

// A cluster of short flags: each letter that is a boolean flag becomes its inline long form, and the rest of the cluster
// stays a short flag, which is where a letter that takes a value ends it.
function expand(letters: string) {
  const names: string[] = []
  const rewritten: string[] = []
  for (const [index, letter] of [...letters].entries()) {
    const name = booleanShort.get(letter)
    if (name) {
      names.push(name)
      rewritten.push(`--${name}=true`)
      continue
    }
    const rest = letters.slice(index)
    rewritten.push(`-${rest}`)
    return { names, rewritten, value: valueShort.has(letters.at(-1) ?? "") }
  }
  return { names, rewritten, value: false }
}

export * as Argv from "./argv"
