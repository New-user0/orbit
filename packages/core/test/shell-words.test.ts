import { describe, expect, test } from "bun:test"
import { ShellWords } from "@orbit/core/shell/words"
import { PermissionWitness } from "@orbit/core/permission/witness"

// permissions-3a-p2, the coordinator's decision of 12 Dec after review round 7: every word of input Orbit cannot place is
// read the way its shell reads it, by the one reader the straight-line walk of bash shares (classes 3 and 4). Each row is
// a word as written and what the shell makes of it: its value, whether anything in it is expanded as it runs, and whether
// it is still a wildcard. Mutations, each failing rows here: escapes kept (the backslash rows); double-quoted text kept
// as written (the double-quote rows); no `$''` reading (the ANSI-C rows); no brace expansion (the brace rows).
describe("ShellWords: a word as its shell reads it", () => {
  const BASH: ReadonlyArray<readonly [string, string, boolean, boolean]> = [
    ["s.txt", "s.txt", true, false],
    ["'s.txt'", "s.txt", true, false],
    ['"s.txt"', "s.txt", true, false],
    ['s"".txt', "s.txt", true, false],
    ["s''.txt", "s.txt", true, false],
    ['"pl"ain', "plain", true, false],
    ["pl'ai'n", "plain", true, false],
    ["s\\.txt", "s.txt", true, false],
    ["pl\\ain", "plain", true, false],
    ["a\\ b", "a b", true, false],
    ["$'s.txt'", "s.txt", true, false],
    ["$'\\x73.txt'", "s.txt", true, false],
    ["$'\\163.txt'", "s.txt", true, false],
    // Test gate on 08332ff8: the named and control escapes of `$''` (mutations: `ansi` without its table, `\t` stays `t`;
    // without the control rule, `\cJ` stays `cJ`).
    ["$'a\\tb'", "a\tb", true, false],
    ["$'a\\cJb'", "a\nb", true, false],
    ['$"s.txt"', "s.txt", true, false],
    ['"a\\"b"', 'a"b', true, false],
    ['"a\\nb"', "a\\nb", true, false],
    // An escaped quote does not close the string, so the blank after it is inside the word (test gate on 08332ff8;
    // mutation: `close` without escapes, the word ends at the escaped quote and the row is two words).
    ['"a\\" b"', 'a" b', true, false],
    // A quote left open by a cut runs to the end.
    ["'cat s.txt", "cat s.txt", true, false],
    ["s.txt'", "s.txt", true, false],
    // Expanded as it runs.
    ["$X", "$X", false, false],
    ['"$X"/s', "$X/s", false, false],
    ["../out/${X}", "../out/${X}", false, false],
    ["$(pwd)/s", "$(pwd)/s", false, false],
    // A bracket in single quotes inside a substitution does not close it (test gate on 08332ff8; mutation: `balanced`
    // without the quote rule, the substitution ends at the quoted bracket and the quote after it runs to the end).
    ["$(echo ')' b)/s", "$(echo ')' b)/s", false, false],
    // A substitution a cut left open runs to the end of the text, blanks and all (mutation: `balanced` ending it where
    // it starts, the row is two words).
    ["$(echo a", "$(echo a", false, false],
    ["`pwd`/s", "`pwd`/s", false, false],
    ['"$', "$", false, false],
    // A `$` before a closing quote is itself, as bash reads it (test gate on 08332ff8; mutation: `expands` taking a `$` at
    // the end of the quoted text for a cut expansion, the word is built).
    ['"a$"b', "a$b", true, false],
    ["$", "$", false, false],
    ["'$X'", "$X", true, false],
    ["a$ b", "a$", true, false],
    // A special parameter is two characters, so a wildcard after it is still one (test gate on 08332ff8; mutation: `part`
    // without the special-parameter rule, the `*` is taken into the expansion).
    ["$1*", "$1*", false, true],
    // Wildcards, and the same characters quoted or escaped.
    ["pla*", "pla*", true, true],
    ["s?txt", "s?txt", true, true],
    ["[s].txt", "[s].txt", true, true],
    ["'pla*'", "pla*", true, false],
    ['"s?txt"', "s?txt", true, false],
    ["pla\\*", "pla*", true, false],
    // The decision of 13 Dec after review round 9: a tilde prefix other than `~` and `~/` names a folder the shell knows
    // as it runs (`$PWD`, `$OLDPWD`, the folder stack, a user's home), so the word is not a literal; a quoted tilde is
    // no prefix. Mutation: `~+` taken as a literal (`read` without the tilde check: the `~+`, `~-`, `~2` and `~root`
    // rows are literal).
    ["~", "~", true, false],
    ["~/x", "~/x", true, false],
    ["~+/../outside", "~+/../outside", false, false],
    ["~+", "~+", false, false],
    ["~-/s.txt", "~-/s.txt", false, false],
    ["~2/s.txt", "~2/s.txt", false, false],
    ["~root/s.txt", "~root/s.txt", false, false],
    ["'~+'/s.txt", "~+/s.txt", true, false],
    ["\\~+/s.txt", "~+/s.txt", true, false],
  ]
  for (const [raw, value, literal, glob] of BASH)
    test(`bash ${raw}`, () => {
      const words = ShellWords.bash(raw)
      expect([words.length, words[0]!.value, words[0]!.literal, words[0]!.glob]).toEqual([
        raw === "a$ b" ? 2 : 1,
        value,
        literal,
        glob,
      ])
    })

  // Brace expansion makes several words of one, as bash makes them; braces bash leaves as written, or that make more than
  // 64 words, are not read as names. Mutation: no expansion (`expand` giving the word back: the rows keep their braces).
  const BRACES: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean]> = [
    ["pl{a..a}in", ["plain"], true],
    ["{s,t}.txt", ["s.txt", "t.txt"], true],
    ["s{,}.txt", ["s.txt", "s.txt"], true],
    ["a{1..3..2}", ["a1", "a3"], true],
    ["{01..02}", ["01", "02"], true],
    ["{c..a}", ["c", "b", "a"], true],
    ["{a,{b,c}}", ["a", "b", "a", "c"], true],
    ["'{s,t}'.txt", ["{s,t}.txt"], true],
    ["\\{s,t}.txt", ["{s,t}.txt"], true],
    ["{plain}", ["{plain}"], true],
    ["{a..}", ["{a..}"], false],
    ["{1..100}", ["{1..100}"], false],
    // Test gate on 08332ff8: each limit holds alone. Groups that multiply past 64 words (mutation: no limit on the words
    // `expand` makes, the row gives 128 names), and a sequence too long to make at all (mutation: no limit on the count in
    // `sequence`, which then builds an array past the longest there is and throws).
    ["{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}", ["{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}"], false],
    ["{1..99999999999}", ["{1..99999999999}"], false],
    // The reviewer's spelling of round 9: an empty choice drops the last letter (`secret.tx{t,}` is two names). A brace
    // list bash expands before it reads a tilde, so a tilde prefix in a choice is still one.
    ["secret.tx{t,}", ["secret.txt", "secret.tx"], true],
    ["{~+,x}/s.txt", ["~+/s.txt", "x/s.txt"], false],
  ]
  for (const [raw, values, literal] of BRACES)
    test(`bash braces ${raw}`, () => {
      const words = ShellWords.bash(raw)
      expect([words.map((word) => word.value), words.every((word) => word.literal)]).toEqual([[...values], literal])
    })

  test("bash splits at blanks outside quotes only", () => {
    expect(ShellWords.bash(`cd "pl ain" x\\ y $(echo a b) 'c d'`).map((word) => word.value)).toEqual([
      "cd",
      "pl ain",
      "x y",
      "$(echo a b)",
      "c d",
    ])
  })

  const POWERSHELL: ReadonlyArray<readonly [string, string, boolean, boolean]> = [
    ["s.txt", "s.txt", true, false],
    ["'s.txt'", "s.txt", true, false],
    ["s''.txt", "s.txt", true, false],
    ["s`.txt", "s.txt", true, false],
    ["p`lain", "plain", true, false],
    ["pl`ain", "pl\x07in", true, false],
    ["'it''s'", "it's", true, false],
    ["\"a`\"b\"", 'a"b', true, false],
    ["'a`b'", "a`b", true, false],
    ["$X", "$X", false, false],
    ['"$X"', "$X", false, false],
    ["'$X'", "$X", true, false],
    ["pl*n", "pl*n", true, true],
    ["'pl*n'", "pl*n", true, true],
    // PowerShell 6 and later decode `` `u{hex} `` inside double quotes (the decision of 13 Dec after review round 9);
    // single quotes keep it as written. Mutation: `u{}` not decoded (`powershell` without the `unicode` step: the
    // double-quoted rows read `u{78}`).
    ['"s.t`u{78}t"', "s.txt", true, false],
    ['"`u{1F600}"', "\u{1F600}", true, false],
    ["“s.t`u{78}t”", "s.txt", true, false],
    ["'s.t`u{78}t'", "s.t`u{78}t", true, false],
    // A code point past the last one is no escape that pwsh parses, so Orbit cannot tell the word (the decision of 16 Dec
    // after review round 11: the reader refuses it, and the word is not literal).
    ['"`u{110000}"', "`u{110000}", false, false],
    // Test gate on b429c5d4: the last code point, in six digits, is one (mutations: the bound made `<`, or the digits
    // made `{1,5}`: the row reads `u{10FFFF}`), and pwsh 7.4 reads a bare word's `` `u{} `` as it reads a double-quoted
    // one (`Write-Output a`u{78}b` prints `axb`; mutation: the `unicode` step kept to quotes, the row reads `s.tu{78}t`).
    ['"`u{10FFFF}"', "\u{10FFFF}", true, false],
    ["s.t`u{78}t", "s.txt", true, false],
  ]
  for (const [raw, value, literal, glob] of POWERSHELL)
    test(`PowerShell ${raw}`, () => {
      const words = ShellWords.powershell(raw)
      expect([words.length, words[0]!.raw, words[0]!.value, words[0]!.literal, words[0]!.glob]).toEqual([
        1,
        raw,
        value,
        literal,
        glob,
      ])
    })

  // permissions-3a-p2, the coordinator's decision of 16 Dec after review round 11 (classes 3 and 4): one reader of
  // PowerShell's backtick escapes (`ShellWords.powerShellEscape`), which the scanner, these words and the guard's fragment
  // cut share, and which reads each escape where pwsh 7.4 reads it. Each row is what pwsh 7.4.6 printed for `show <input>`
  // (a function that prints its arguments) in the linux-test image, and Windows PowerShell 5.1 where the row says so.
  // Mutations, each failing its rows: `u{} decoded only inside quotes (the bare `s.t`u{78}t` rows); the boundary left
  // out (`` ` b ``, the line continued before a word, and after a quoted word, read as words); a refused escape kept
  // literal (the malformed `u{} rows and the backtick that ends the text).
  const ESCAPES: ReadonlyArray<readonly [string, string[], boolean]> = [
    ["s.t`u{78}t", ["s.txt"], true],
    ['"s.t`u{78}t"', ["s.txt"], true],
    ["“s.t`u{78}t”", ["s.txt"], true],
    ["'s.t`u{78}t'", ["s.t`u{78}t"], true],
    ["s`u{000078}t", ["sxt"], true],
    ["`u{78}b", ["xb"], true],
    ['"s.t`u{78}t"x`u{78}', ["s.txt", "xx"], true],
    ["s`0t`at`bt`et`ft`nt`rt`tt`vt`xt", ["s\0t\x07t\bt\x1bt\ft\nt\rt\tt\vtxt"], true],
    // An escaped blank or line break before a word starts continues the line and is no word (a CR and LF together); an
    // escape that decodes to a blank starts one.
    ["` b", ["b"], true],
    ["a `\r\nb", ["a", "b"], true],
    ["`\nb", ["b"], true],
    ["'a'`\r\nb", ["a", "b"], true],
    ["a `\r\n", ["a"], true],
    ["`tb", ["\tb"], true],
    ["`u{20}b", [" b"], true],
    ["a `u{20}b", ["a", " b"], true],
    // Inside a word a backtick escapes the one character after it: a blank, an LF, or a CR, after which an LF still
    // ends the statement (pwsh and 5.1 run the next line as a command).
    ["a` b", ["a b"], true],
    ["a`\nb", ["a\nb"], true],
    ["a`\rb", ["a\rb"], true],
    ["a`\r\nb", ["a\r", "b"], true],
    // pwsh will not parse a malformed `u{} (past U+10FFFF, empty, not hex, more than six digits, no closing brace), and
    // a backtick that ends the text escapes nothing.
    ["s`u{110000}t", ["s`u{110000}t"], false],
    ["s`u{}t", ["s`u{}t"], false],
    ["s`u{zz}t", ["s`u{zz}t"], false],
    ["s`u{0000078}t", ["s`u{0000078}t"], false],
    ["s`u{78t", ["s`u{78t"], false],
    ["a`", ["a`"], false],
  ]
  for (const [raw, values, literal] of ESCAPES)
    test(`PowerShell escape ${JSON.stringify(raw)}`, () => {
      const words = ShellWords.powershell(raw)
      expect([words.map((word) => word.value), words.every((word) => word.literal)]).toEqual([values, literal])
    })

  // The text the guard and `ShellSafety.fragments` cut into commands: the lines a backtick continues joined where pwsh
  // joins them. Mutations: a CR inside a bare word joined (the `Set-Location` row is one line); the boundary left out (the
  // continued line before a word stays); an LF inside a word, or a line break inside double quotes, not joined; the joins
  // taken out first to last, so a later join cuts at a place the earlier one moved (the row with three).
  const CONTINUED: ReadonlyArray<readonly [string, string]> = [
    ["Write-Output x`\r\nSet-Location sub", "Write-Output x`\r\nSet-Location sub"],
    ["Write-Output `\r\nx", "Write-Output x"],
    ["Write-Output `\nx", "Write-Output x"],
    ["Write-Output 'a'`\r\nb", "Write-Output 'a'b"],
    ["Write-Output x`\ny", "Write-Output xy"],
    ['Write-Output "x`\r\ny"', 'Write-Output "xy"'],
    ["Write-Output 'x`\ny'", "Write-Output 'x`\ny'"],
    ["Write-Output `\r\na`\nb `\r\nc", "Write-Output ab c"],
  ]
  for (const [raw, text] of CONTINUED)
    test(`PowerShell continued ${JSON.stringify(raw)}`, () => {
      expect(ShellWords.continued(raw)).toBe(text)
    })

  // Review round 14: a command name read as one word by the one escape reader, as pwsh looks the command up. Mutations:
  // the name read with `/`(.)/` (the `u{} rows give `Get-Contenu{74}`, the single-quoted row decodes); a name the reader
  // refuses, or of more than one word, counted as literal.
  const NAMES: ReadonlyArray<readonly [string, string, boolean]> = [
    ["Get-Conten`u{74}", "Get-Content", true],
    ['"Get-Conten`u{74}"', "Get-Content", true],
    ["Set-Locatio`u{6e}", "Set-Location", true],
    ["Ge`t-Content", "Ge\t-Content", true],
    ["'Get-Conten`u{74}'", "Get-Conten`u{74}", true],
    ['"Get-Conten`u{zz}"', "Get-Conten`u{zz}", false],
    ['"Get Content"', "Get Content", true],
    ["a b", "a b", false],
    ['"Get-$x"', "Get-$x", false],
  ]
  for (const [raw, value, literal] of NAMES)
    test(`PowerShell command name ${raw}`, () => {
      const name = ShellWords.powershellName(raw)
      expect([name.value, name.literal]).toEqual([value, literal])
    })

  // Review round 14: text whose word boundaries are not known (the fragment scans), every backtick read by the one reader;
  // a malformed `` `u{ `` or a backtick that ends the text loses only its backtick. Mutation: `/`(.)/` (the `u{} rows).
  const UNESCAPED: ReadonlyArray<readonly [string, string]> = [
    ["Get-Conten`u{74} s.t`u{78}t", "Get-Content s.txt"],
    ["a``b `$x", "a`b $x"],
    ["`n`t", "\n\t"],
    ["s`u{zz}t", "su{zz}t"],
    ["a`", "a"],
  ]
  for (const [raw, text] of UNESCAPED)
    test(`PowerShell unescaped ${JSON.stringify(raw)}`, () => {
      expect(ShellWords.unescapedPowerShell(raw)).toBe(text)
    })

  // The decision of 13 Dec after review round 8: a parenthesised or array expression of one quoted string is that string,
  // as a parameter binds it; anything else in parentheses is code or more than one value, and gives nothing. Mutations:
  // the quote check left out (`(plain)`, which runs a command `plain`, is read as a string); the one-word check left out
  // (`('a' 'b')`); the literal check left out (`("$x")`).
  const PARENTHESISED: ReadonlyArray<readonly [string, string | undefined]> = [
    ["('plain')", "plain"],
    ['("plain")', "plain"],
    ["@('plain')", "plain"],
    ["( 'pl''ain' )", "pl'ain"],
    ["(‘plain’)", "plain"],
    ["(plain)", undefined],
    ["('a' 'b')", undefined],
    ["('a')x", undefined],
    ['("$x")', undefined],
    ["((plain))", undefined],
    ["$('plain')", undefined],
    ["('a','b')", undefined],
  ]
  for (const [raw, value] of PARENTHESISED)
    test(`PowerShell parenthesised ${raw}`, () => {
      expect(ShellWords.parenthesised(raw)?.value).toBe(value)
    })

  // A list in parentheses is quoted strings joined by commas, with an optional leading comma; anything else is code.
  // Mutations (test gate, 16 Dec): an empty list kept; a missing comma between strings; a bare word as an element; an
  // open quote at the end; a trailing comma; one string of a list read as the whole value (`('a','b')` above).
  const LISTS: ReadonlyArray<readonly [string, string[] | undefined, boolean?]> = [
    ["('a','b')", ["a", "b"], true],
    ["( 'a' , \"b\" )", ["a", "b"], true],
    ["(,'a')", ["a"], true],
    ["@('a')", ["a"], false],
    ["@()", undefined],
    ["()", undefined],
    ["('a' 'b' 'c')", undefined],
    ["(a)", undefined],
    ["('a', b)", undefined],
    ["('a)", undefined],
    ["('a',)", undefined],
  ]
  for (const [raw, values, array] of LISTS)
    test(`PowerShell parenthesised list ${raw}`, () => {
      const list = ShellWords.parenthesisedList(raw)
      expect(list?.words.map((word) => word.value)).toEqual(values)
      expect(list?.array).toBe(array)
    })
})

// The names Permission fills a wildcard with (`PermissionWitness`): one both patterns name, or none. Mutations: a class
// read as its spelling (the class rows find nothing); case kept (the case row finds nothing). Braces are names, as no
// rule's matcher expands them, and a backslash makes the character after it a name.
describe("PermissionWitness: a name two patterns share", () => {
  const MEET: ReadonlyArray<readonly [string, string, string | undefined]> = [
    ["s*", "s.txt", "s.txt"],
    ["*.txt", "s.txt", "s.txt"],
    ["s?txt", "s.txt", "s.txt"],
    ["[s].txt", "s.txt", "s.txt"],
    ["[!t].txt", "s.txt", "s.txt"],
    // Test gate on 08332ff8: a range in a class (mutation: `bracket` reading `-` as a member, `b` is in no class).
    ["[a-c].txt", "b.txt", "b.txt"],
    // A class's case is ignored (mutation: `bracket` testing the character as given, `b` is not in `A-C`), and a `]` first
    // in a class is a member of it (mutation: the class closed at the first `]`, the class is empty).
    ["[A-C].txt", "b.txt", "b.txt"],
    ["[]a]", "]", "]"],
    ["*.md", "s.txt", undefined],
    ["s*", "*.txt", "s.txt"],
    ["S*", "s.TXT", "s.TXT"],
    ["*", "[ab]", "a"],
    ["s*", "{t,s}.txt", undefined],
    ["*", "*", "x"],
    ["[ab]", "[cd]", undefined],
  ]
  for (const [word, part, expected] of MEET)
    test(`${word} and ${part}`, () => {
      const found = PermissionWitness.meet(word, part)
      expect(found === undefined ? undefined : found.toLowerCase()).toEqual(expected?.toLowerCase())
    })

  test("a pattern names its own sample", () => {
    expect(["[ab]", "{a,b}.txt", "*", "x?", "plain", "", "[!a]", "\\[ab]"].map(PermissionWitness.sample)).toEqual([
      "a",
      "{a,b}.txt",
      "x",
      "xx",
      "plain",
      "",
      "x",
      "[ab]",
    ])
  })
})
