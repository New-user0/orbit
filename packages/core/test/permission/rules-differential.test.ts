import { describe, expect, test } from "bun:test"
import path from "path"
import ignore from "ignore"
import type { Permission } from "@orbit/schema/permission"
import { Gitignore } from "@orbit/core/permission/gitignore"
import { PathRules } from "@orbit/core/permission/rules"
import { native } from "../lib/path-rules"

// permissions-3a-p1 (D1, class 7): `Gitignore` runs what the `ignore` library writes for a pattern as an automaton
// instead of the library's backtracking regular expression, and `PathRules.matches` combines a list's `!` rules as one
// `.gitignore` file does. These rows compare the two with the library itself, `ignore().add(patterns).ignores(path)`, on
// the patterns of the runner rows and on lists drawn from every character the library reads as more than itself. A
// pattern that `PathRules` changes before the library sees it (an anchor, a trailing `/**`, an escaped `?`) is left out:
// those meanings are the runner rows'. Mutations: read `$` as nothing (`end` "none"); test `(?=$|\/$)` as `$`; start a
// match only at the subject's first character; drop the folders above the subject; let a `!` rule take back an earlier
// rule's match only for the subject itself; each fails rows here.

const folders = {
  directory: path.resolve("/orbit-differential/repo"),
  config: path.resolve("/orbit-differential/config"),
  home: path.resolve("/orbit-differential/home"),
}
const session = { source: "session" } as const

// Whether a list of rules matches the subject, as `PermissionMatch.last` asks each rule with the rules after it.
const orbit = (patterns: ReadonlyArray<string>, subject: string) => {
  const rules: ReadonlyArray<Permission.Rule> = patterns.map((pattern) => native("Read", pattern, "deny", session))
  return rules.some((rule, index) =>
    PathRules.matches(rule, path.join(folders.directory, ...subject.split("/")), folders, rules.slice(index + 1)),
  )
}

// Whether one pattern matches the subject or a folder above it, as the automaton reads it; a `!` pattern alone matches
// nothing.
const automaton = (pattern: string, subject: string) => {
  const compiled = Gitignore.compile(pattern)!
  return !compiled.negative && Gitignore.hits(compiled, subject).includes(true)
}

const library = (patterns: ReadonlyArray<string>, subject: string) =>
  ignore()
    .add([...patterns])
    .ignores(subject)

const throws = (pattern: string) => {
  try {
    ignore().add(pattern).test("a")
    return false
  } catch {
    return true
  }
}

// `PathRules` never runs a pattern over the budget (past the caps of 256 characters and 8 wildcards, or a choice, a group
// or a repeat after an escaped backslash), and what it does instead is the over-budget rows' (rules-lint.test.ts,
// rules.test.ts). A list of one such pattern is compared through the automaton itself (`Gitignore.hits`), and a longer
// list that holds one is left out; the generated lists below keep to the caps.
const differences = (cases: ReadonlyArray<{ readonly patterns: ReadonlyArray<string>; readonly subject: string }>) =>
  cases.flatMap((item) => {
    const over = item.patterns.some((pattern) => PathRules.over(native("Read", pattern, "deny", session)))
    if (over && item.patterns.length > 1) return []
    const ours = over ? automaton(item.patterns[0]!, item.subject) : orbit(item.patterns, item.subject)
    return ours === library(item.patterns, item.subject) ? [] : [{ ...item, orbit: ours }]
  })

describe("Gitignore means what the library means", () => {
  test("the patterns of the runner rows", () => {
    const patterns = [
      "*.env",
      "notes",
      "dir",
      "x.txt",
      "t-float.txt",
      "\\#a",
      "[!x]",
      "src/*",
      "src/secret.txt",
      ".env*",
      // The library writes `[\/\]]` for `[/\]]`: a class whose escaped `]` does not close it. Mutation: close a class at
      // its first `]`, escaped or not; the engine then refuses the class.
      "a[/\\]]",
    ]
    const subjects = [
      ".env",
      "a/.env",
      "a/b/c/.env",
      "a.env.example",
      "deep/notes/a.txt",
      "dir/f.txt",
      "other/dir/g.txt",
      "dirx/h.txt",
      "x.txt",
      "sub/x.txt",
      "x.txt.bak",
      "#a",
      "!",
      "x",
      "a",
      "src/a.txt",
      "src/secret.txt",
      "src/deep/a.txt",
      ".env.example",
      ".env.local",
      "a]",
      "a/b",
    ]
    expect(
      differences([
        ...patterns.flatMap((pattern) => subjects.map((subject) => ({ patterns: [pattern], subject }))),
        ...subjects.map((subject) => ({ patterns: ["src/*", "!src/secret.txt"], subject })),
        ...subjects.map((subject) => ({ patterns: [".env*", "!.env.example"], subject })),
        ...subjects.map((subject) => ({ patterns: ["src", "!src/a.txt"], subject })),
        ...subjects.map((subject) => ({ patterns: ["*.txt", "!src/*", "src/secret.txt"], subject })),
        // A `!` with nothing after it, or only spaces the library drops, is an empty expression that matches every path,
        // so it takes back each match before it. Mutation: let an expression with no end match nothing; these rows then
        // keep the earlier match.
        ...subjects.map((subject) => ({ patterns: ["src/*", "!"], subject })),
        ...subjects.map((subject) => ({ patterns: [".env*", "!  ", "x.txt"], subject })),
        // `a/` ends in `$` and `!a` in `(?=$|\/$)`: the `!` takes back the folder `a/`, and `a/` matches no deeper path.
        ...["a", "a/b", "a/b/c", "b/a/c"].map((subject) => ({ patterns: ["a/", "!a"], subject })),
        // Alone, `a/` matches each path below a folder `a`: its `$` meets the `/` that ends the folder `a/`. Mutation: end
        // each folder before its `/`; `a/b` and `b/a/c` then miss.
        ...["a", "a/b", "a/b/c", "b/a/c"].map((subject) => ({ patterns: ["a/"], subject })),
        // The library writes `x\\|y` for the name `x\|y`, so `|` there is a choice, and the end belongs only to the last
        // choice. A name with a backslash in it exists on POSIX only.
        ...(process.platform === "win32" ? [] : ["x\\b", "zx\\", "y", "x\\|y"]).map((subject) => ({
          patterns: ["x\\\\|y"],
          subject,
        })),
        // A later choice starts again at each character at its first character only (`restartOf`). Mutation: start it at
        // its second too; `az` and `zz` then match `yz`.
        ...["az", "zz", "yz", "a/yz"].map((subject) => ({ patterns: ["x\\\\|yz"], subject })),
        // For `\\(xy\\)` the library writes a group after the escaped backslash, which matches the name `\xy\`.
        ...(process.platform === "win32" ? [] : ["\\xy\\", "a/\\xy\\", "xy", "\\(xy\\)"]).map((subject) => ({
          patterns: ["\\\\(xy\\\\)"],
          subject,
        })),
      ]),
    ).toEqual([])
  })

  test("lists drawn from every character the library reads as more than itself", () => {
    // A fixed seed, so a failure names the same case on every run.
    const random = (() => {
      const state = { seed: 0x3a3a }
      return (bound: number) => {
        state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
        return state.seed % bound
      }
    })()
    const tokens = [
      ...[
        "a",
        "b",
        "A",
        "K",
        "é",
        "É",
        ".",
        "-",
        "*",
        "**",
        "?",
        "/",
        " ",
        "#",
        "!",
        "$",
        "(",
        ")",
        "{",
        "}",
        "+",
        "|",
        "^",
      ],
      ...["[ab]", "[!a]", "[^a]", "[a-b]", "[b-a]", "[a-]", "[\\]]", "[]", "[", "]"],
      ...["\\*", "\\[", "\\]", "\\ ", "\\#", "\\!", "\\\\", "\\{", "\\|", "\\$", "\\.", "\\d", "\\s"],
    ]
    const parts = [
      "a",
      "b",
      "A",
      "k",
      "K",
      "é",
      "É",
      "ab",
      "a.b",
      ".a",
      "a b",
      "[a]",
      "#a",
      "!a",
      "*",
      "$",
      "(a)",
      "a+b",
      "^",
    ]
    const pattern = () =>
      `${random(4) === 0 ? "!" : ""}${Array.from({ length: 1 + random(5) }, () => tokens[random(tokens.length)]).join("")}`
    // What `PathRules` reads before the library: anchors, a trailing `/**`, an escaped `?`. A pattern whose expression the
    // engine refuses makes the library throw for the whole list, and matches nothing here (rules-lint.test.ts).
    const plain = (text: string) => !/^!?(?:\/|\.\/|~\/)|\/\*\*$|\\\?/.test(text) && !throws(text)
    const cases = Array.from({ length: 3_000 }, () => {
      const patterns = Array.from({ length: 1 + random(3) }, pattern).filter(plain)
      const subject = Array.from({ length: 1 + random(4) }, () => parts[random(parts.length)]).join("/")
      return { patterns, subject }
    }).filter((item) => item.patterns.length > 0)
    expect(cases.length).toBeGreaterThan(2_000)
    expect(differences(cases).slice(0, 5)).toEqual([])
  })

  // Re-plan of round 4 (class 7): `Gitignore` drops a place while a later `[^/]*` or `(?:\/[^\/]+)*` loop that can wait
  // for whatever it reads is live, runs plain characters as the bits of one number, skips a pattern that needs more
  // characters or `/` than the subject has, and keeps each set of places with the pattern, so a later subject reads it
  // instead of working it out. Long glob patterns of loops, names and classes, each list checked against many deep
  // subjects with the same rules, so later subjects meet the states earlier ones left. Mutations: let a `[^/]*` loop
  // stand in for a place before a `/` (the transfer of `/` for a name loop), or a `(?:\/[^\/]+)*` loop stand in while
  // only one of its characters is live (`need`); take a run's last bit as a place that goes on inside the run; keep a
  // state by its runs without its bits; skip a pattern on `min` plus one. Each fails rows here.
  test("long glob lists checked against many deep subjects, with the states earlier subjects left", () => {
    const random = (() => {
      const state = { seed: 0x5eed }
      return (bound: number) => {
        state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
        return state.seed % bound
      }
    })()
    const tokens = ["*", "**/", "/**/", "a", "b", "?", ".", "/", "a*", "*a", "[ab]", "a/", "*.", "**"]
    const segments = ["a", "b", "ab", "ba", "a.b", ".a", "aa", "aba", "b.a"]
    const lists = Array.from({ length: 400 }, () =>
      Array.from(
        { length: 1 + random(3) },
        () =>
          `${random(5) === 0 ? "!" : ""}${Array.from({ length: 1 + random(14) }, () => tokens[random(tokens.length)]).join("")}`,
      ).filter(
        (text) =>
          !/^!?(?:\/|\.\/|~\/)|\/\*\*$/.test(text) && !throws(text) && PathRules.wildcards(text) <= PathRules.WILDCARDS,
      ),
    ).filter((patterns) => patterns.length > 0)
    const found = lists.flatMap((patterns) => {
      const rules = patterns.map((pattern) => native("Read", pattern, "deny", session))
      return Array.from({ length: 12 }, () =>
        Array.from({ length: 1 + random(9) }, () => segments[random(segments.length)]).join("/"),
      ).flatMap((subject) => {
        const ours = rules.some((rule, index) =>
          PathRules.matches(rule, path.join(folders.directory, ...subject.split("/")), folders, rules.slice(index + 1)),
        )
        return ours === library(patterns, subject) ? [] : [{ patterns, subject, orbit: ours }]
      })
    })
    expect(lists.length).toBeGreaterThan(300)
    expect(found.slice(0, 5)).toEqual([])
  })

  // A check that meets more than 16 new states reads on without keeping any (`loose`), from whatever places are live
  // there, with lists that grow and shrink as it reads. Long subjects of many folders take each list past that point.
  // Mutation: start the loose lists at the size of the state they start from (a fix of this round: places past it were
  // lost); start reading loose at the first new state (`FRESH` of 0) and the results must not change.
  test("long glob lists against subjects long enough to read on without keeping states", () => {
    const random = (() => {
      const state = { seed: 0x10a5e }
      return (bound: number) => {
        state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
        return state.seed % bound
      }
    })()
    const tokens = ["*", "**/", "/**/", "a", "b", "?", "a*", "*a", "[ab]", "a/", "**/a/", "*/", "b/"]
    const segments = ["a", "b", "ab", "ba", "aa", "aba", "bab", "aab"]
    const lists = Array.from({ length: 300 }, () =>
      Array.from(
        { length: 1 + random(2) },
        () =>
          `${random(6) === 0 ? "!" : ""}${Array.from({ length: 2 + random(12) }, () => tokens[random(tokens.length)]).join("")}`,
      ).filter(
        (text) =>
          !/^!?(?:\/|\.\/|~\/)|\/\*\*$/.test(text) && !throws(text) && PathRules.wildcards(text) <= PathRules.WILDCARDS,
      ),
    ).filter((patterns) => patterns.length > 0)
    const found = lists.flatMap((patterns) => {
      const rules = patterns.map((pattern) => native("Read", pattern, "deny", session))
      return Array.from({ length: 4 }, () =>
        Array.from({ length: 20 + random(60) }, () => segments[random(segments.length)]).join("/"),
      ).flatMap((subject) => {
        const ours = rules.some((rule, index) =>
          PathRules.matches(rule, path.join(folders.directory, ...subject.split("/")), folders, rules.slice(index + 1)),
        )
        return ours === library(patterns, subject) ? [] : [{ patterns, subject, orbit: ours }]
      })
    })
    expect(lists.length).toBeGreaterThan(250)
    expect(found.slice(0, 3)).toEqual([])
  })

  // A character whose class left the loose list as it was is skipped when the next character is of the same class
  // (`loose`). A character that makes the list longer or shorter changed it, even when the places it keeps first are the
  // ones it had. Each path here is read on loose and meets such a character. Mutation: take a list whose length changed as
  // unchanged when its first places are; each row then matches a folder the library does not.
  test("long paths where a character makes the loose list longer or shorter", () => {
    expect(
      differences([
        { patterns: ["**/[ab][ab]x[^a]"], subject: "b/aa/c/bbb/ax/xcabx/aaxaa" },
        { patterns: ["**/aab[^a]"], subject: "aab/aaa/ab/aabb/aa/a/ax/x/bcab/aabaa" },
        { patterns: ["**/?[a-x][a-x]b[a-x][a-x]"], subject: "x/ca/aabbcbaa/bba/axcbbax" },
        { patterns: ["**/[ab][ab]?ab"], subject: "aa/a/aaa/abaa/xbac/bbbabb" },
      ]),
    ).toEqual([])
  })

  // Review rounds 6 and 7 (class 7): a character is read by its class, and a class reads what the engine reads for each
  // of its code units, folded as the engine folds case. Long patterns of Latin-1, Latin Extended, Greek and CJK
  // characters, astral characters (a pair, and a class of its halves), lone halves, a combining mark, and the characters
  // whose case folds apart from their look (`İ`, `ı`, `ß`, `ſ`, `ǅ`, `µ`, `Σ`, the Kelvin sign), of classes and ranges of
  // them and of `?`, mostly after a `*`, each against subjects written from the pattern itself (in either case, so that
  // many match) and against names of characters drawn from about 2,000 codes of wide ranges. Mutations: give a fold group
  // whose members a pattern's sets put apart no class of its own (no `apart` in `classesOf`; `[é]` then misses `É`); read
  // a set's listed classes the wrong way round (`wide` always false in `tableOf`; `[^é]` then misses `a`); give each
  // class the bits of the class before it (`bitsOf` off by one); each fails rows here.
  test("long patterns of characters outside ASCII, against subjects written from them and names of many characters", () => {
    const random = (() => {
      const state = { seed: 0x6e6e }
      return (bound: number) => {
        state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
        return state.seed % bound
      }
    })()
    const pick = <T>(items: ReadonlyArray<T>) => items[random(items.length)]!
    const pool = [
      ...Array.from({ length: 400 }, (_, k) => String.fromCharCode(0x100 + k)),
      ...Array.from({ length: 800 }, (_, k) => String.fromCharCode(0x4e00 + k * 3)),
      ...Array.from({ length: 300 }, (_, k) => String.fromCharCode(0x300 + k)),
      ...Array.from({ length: 200 }, (_, k) => String.fromCharCode(0xd800 + k * 5)),
      ...Array.from({ length: 200 }, (_, k) => String.fromCharCode(0xdc00 + k * 5)),
      ...Array.from({ length: 100 }, (_, k) => String.fromCodePoint(0x1f300 + k)),
      ...["İ", "ı", "ſ", "ß", "\u212a", "µ", "Σ", "ς", "σ", "ǅ"],
    ]
    // Each token with characters it reads, or nothing for `*`, which reads up to three of any.
    const tokens: ReadonlyArray<readonly [string, ReadonlyArray<string> | undefined]> = [
      ["é", ["é", "É"]],
      ["É", ["é", "É"]],
      ["文", ["文"]],
      ["字", ["字"]],
      ["ǅ", ["ǅ", "Ǆ", "ǆ"]],
      ["ß", ["ß"]],
      ["ſ", ["ſ"]],
      ["a", ["a", "A"]],
      ["?", ["é", "文", "a", "ǆ"]],
      ["[é]", ["é", "É"]],
      ["[éa]", ["é", "A"]],
      ["[éÉ文]", ["É", "文"]],
      ["[à-ï]", ["à", "Ï", "ê"]],
      ["[^é]", ["^", "é", "É"]],
      ["[^à-ï]", ["^", "à", "Ï"]],
      ["[字-文]", ["文", "字", "孝"]],
      ["[^文]", ["^", "文"]],
      ["İ", ["İ"]],
      ["ı", ["ı"]],
      ["\u212a", ["\u212a"]],
      ["k", ["k", "K"]],
      ["µ", ["µ", "μ", "Μ"]],
      ["Σ", ["Σ", "σ", "ς"]],
      ["\u0301", ["\u0301"]],
      ["e\u0301", ["e\u0301", "E\u0301"]],
      ["😀", ["😀"]],
      ["[😀]", ["\ud83d", "\ude00"]],
      ["[\ud800-\udbff]", ["\ud800", "\ud83d"]],
      ["[İı]", ["İ", "ı"]],
      ["[ǅ]", ["ǅ", "Ǆ", "ǆ"]],
      ["[Α-Ω]", ["α", "Ω", "ς"]],
      ["[\\S]", ["s", "ß", "文", "\u0301"]],
      ["\\W", ["文", "ß", "^"]],
      ["*", undefined],
    ]
    const cases = Array.from({ length: 160 }, () => {
      const drawn = Array.from({ length: 20 + random(60) }, () =>
        random(12) === 0 ? tokens.at(-1)! : pick(tokens.slice(0, -1)),
      )
      const pattern = `${random(4) === 0 ? "" : "*"}${drawn.map((token) => token[0]).join("")}`
      const written = () =>
        drawn
          .map((token) => (token[1] ? pick(token[1]) : Array.from({ length: random(4) }, () => pick(pool)).join("")))
          .join("")
      const subjects = [
        ...Array.from(
          { length: 3 },
          () => `${Array.from({ length: random(4) }, () => pick(pool)).join("")}${written()}`,
        ),
        ...Array.from({ length: 6 }, () => Array.from({ length: 40 + random(80) }, () => pick(pool)).join("")),
      ]
      return { pattern, subjects }
    }).filter((item) => !throws(item.pattern))
    // Through the automaton itself: a path holds no lone half of an astral character once the runtime's path functions
    // have read it (they write U+FFFD for one, as for the path a tool then opens), so `PathRules` never meets one.
    const found = cases.flatMap((item) =>
      item.subjects.flatMap((subject) =>
        automaton(item.pattern, subject) === library([item.pattern], subject)
          ? []
          : [{ pattern: item.pattern, subject }],
      ),
    )
    const matched = cases.flatMap((item) => item.subjects.filter((subject) => library([item.pattern], subject))).length
    expect({ cases: cases.length, matched: matched > 300 }).toEqual({ cases: 160, matched: true })
    expect(found.slice(0, 3)).toEqual([])
  })

  // U+0080 is the first character outside ASCII: a pattern's table of the classes of ASCII codes holds 128, so U+0080
  // must take the search of the spans. U+007F and U+0081 stand beside it, in short runs and in runs of 12. Mutation: read
  // U+0080 from the ASCII table (`code <= 128` in `classOf`); rows here then fail.
  test("U+007F, U+0080 and U+0081, the edge of ASCII, in short and long runs", () => {
    const patterns = [
      "*\u0080",
      "\u0080",
      "?",
      "?".repeat(12),
      `*${"\u0080".repeat(12)}x`,
      "[\u0080]",
      "[\u007f-\u0081]*",
      `*${"\u007f\u0080\u0081".repeat(4)}`,
      "[^\u0080]",
      `a${"?".repeat(11)}`,
    ]
    const subjects = [
      "\u0080",
      "\u0080".repeat(12),
      "\u007f\u0080\u0081".repeat(4),
      `${"a\u0080".repeat(10)}x`,
      `${"\u0080".repeat(12)}x`,
      "\u007f".repeat(12),
      "\u0081".repeat(12),
      `a${"\u0080".repeat(11)}`,
    ]
    const cases = patterns.flatMap((pattern) => subjects.map((subject) => ({ patterns: [pattern], subject })))
    const matched = cases.filter((item) => library(item.patterns, item.subject)).length
    expect({ matched: matched > 20, found: differences(cases).slice(0, 3) }).toEqual({ matched: true, found: [] })
  })
})

describe("Gitignore writes the expression the library writes", () => {
  // Re-plan of round 4 (class 7): the library's replacers backtrack on a long pattern (a 1 KB pattern took 2.5 to 3.5 ms
  // to compile, a list of 1,000 seconds), so `Gitignore.expression` writes the same expression in one pass per replacer.
  // These rows compare it, and whether the pattern takes a match back or is no rule, with the library's own on every
  // pattern of up to four characters from the characters its replacers read, on 30,000 longer ones drawn from them, and
  // on runs of each. Mutations: replace each `\*` of a run of them instead of the run (`stars`); keep a run's last `\*`
  // before a line break; keep the backslashes of a trailing space unpaired (`trailingSpaces`); turn a backslash before
  // a space into a space without keeping its pairs; start a class after a `/` (`ranges`); keep a class's backslashes
  // odd; each fails rows here.
  const ours = (text: string) => {
    const written = Gitignore.expression(text)
    if (written === undefined) return "none"
    const regex = engine(written.source)
    return `${written.negative} ${regex === undefined ? "refused" : regex.source}`
  }
  const theirs = (text: string) => {
    const rule = (ignore().add({ pattern: text }) as unknown as Parsed)._rules._rules[0]
    if (rule === undefined) return "none"
    const regex = engine(() => rule.regex)
    return `${rule.negative} ${regex === undefined ? "refused" : regex.source}`
  }
  const alphabet = [
    ...["\\", "*", "?", "[", "]", "/", "!", "#", " ", "\t", "a", "Z", "-", ".", "(", ")", "|", "^", "$", "{", "}", "+"],
    ...[0x00a0, 0xfeff, 0x2028, 0x0d, 0x0a, 0x30, 0x7a].map((code) => String.fromCharCode(code)),
  ]
  const short = ["\\", "*", "?", "[", "]", "/", "!", "#", " ", "a", "-", "."]
  const differences = (texts: ReadonlyArray<string>) =>
    texts.flatMap((text) => (ours(text) === theirs(text) ? [] : [{ text, ours: ours(text), theirs: theirs(text) }]))

  test("every pattern of up to four characters the replacers read", () => {
    // Each length's patterns are the last length's with one more character.
    const lengths = [1, 2, 3, 4].reduce<string[][]>(
      (all) => [...all, all.at(-1)!.flatMap((text) => short.map((char) => text + char))],
      [[""]],
    )
    const texts = lengths.flat()
    expect(texts.length).toBe(1 + 12 + 144 + 1_728 + 20_736)
    expect(differences(texts).slice(0, 5)).toEqual([])
  })

  test("30,000 longer patterns drawn from them, and runs of each", () => {
    const random = (() => {
      const state = { seed: 0x1d1d }
      return (bound: number) => {
        state.seed = (Math.imul(state.seed ^ (state.seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
        return state.seed % bound
      }
    })()
    const drawn = Array.from({ length: 30_000 }, () =>
      Array.from({ length: random(16) }, () => alphabet[random(alphabet.length)]).join(""),
    )
    const runs = [
      "a",
      "\\",
      "*",
      "\\*",
      "[",
      "[a",
      "\\ ",
      " ",
      "**/",
      "*.",
      "?",
      "/",
      "a/",
      "\\\\",
      "[a-",
      "\\[",
    ].flatMap((unit) =>
      ["", "a", " ", "\\", "]", "*", "/"].map((tail) => unit.repeat(Math.floor(120 / unit.length)) + tail),
    )
    expect(differences([...drawn, ...runs]).slice(0, 5)).toEqual([])
  })
})

// The library keeps its reading of a pattern on the manager it returns; the version is pinned.
interface Parsed {
  readonly _rules: { readonly _rules: ReadonlyArray<{ readonly negative: boolean; readonly regex: RegExp }> }
}

function engine(source: string | (() => RegExp)) {
  try {
    return typeof source === "string" ? new RegExp(source, "i") : source()
  } catch {
    return undefined
  }
}
