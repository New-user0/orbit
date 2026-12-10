import { describe, expect, test } from "bun:test"
import { Wildcard } from "@orbit/core/util/wildcard"

// permissions-3a-p1 (FU-M6-012, class 7): the legacy wildcard is matched by placing each `*`-separated part at its first
// fit, in time linear in the path, and means what the one regular expression it replaced meant. The oracle below is that
// expression as it was, kept here only to compare with on inputs short enough for it to finish. The deadline row for a
// long path is in `permission/rules-deadline.test.ts`.

const regex = (input: string, pattern: string, ignoreCase: boolean) => {
  const normalized = input.replaceAll("\\", "/")
  const escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  const optional = escaped.endsWith(" .*") ? `${escaped.slice(0, -3)}( .*)?` : escaped
  return new RegExp(`^${optional}$`, ignoreCase ? "si" : "s").test(normalized)
}

// Every string of up to `length` characters over `alphabet`.
const strings = (alphabet: string, length: number): string[] =>
  length === 0 ? [""] : ["", ...strings(alphabet, length - 1).flatMap((rest) => [...alphabet].map((char) => char + rest))]

describe("Wildcard.match", () => {
  // Mutations: place a part at its last fit instead of its first; drop the check that the last part starts at or after
  // where the parts before it end; drop the ` *` rule; leave out the case flag. Each makes a row below disagree.
  test("agrees with the regular expression it replaced on every short pattern and input", () => {
    const patterns = [...new Set(strings("a*?/ ", 4).concat(strings("aA*\\.", 3), ["ls *", " *", "*", "a*a*a", "?*?"]))]
    const inputs = [...new Set(strings("aA/ ", 4).concat(strings("a\\.", 3),["ls", "ls -la", "a\nb", "\u00e9", "ss", "\u00df"]))]
    const differ = patterns.flatMap((pattern) =>
      inputs.flatMap((input) =>
        [true, false].flatMap((ignoreCase) =>
          Wildcard.match(input, pattern, ignoreCase) === regex(input, pattern, ignoreCase)
            ? []
            : [{ input, pattern, ignoreCase }],
        ),
      ),
    )
    expect(differ).toEqual([])
  })

  test("named rows", () => {
    expect({
      optional: Wildcard.match("ls", "ls *", false),
      args: Wildcard.match("ls -la", "ls *", false),
      joined: Wildcard.match("lsx", "ls *", false),
      overlap: Wildcard.match("aXa", "a*a*a", false),
      tight: Wildcard.match("aaa", "a*a*a", false),
      one: Wildcard.match("ab", "a?", false),
      line: Wildcard.match("a\nb", "a?b", false),
      folded: Wildcard.match("AB", "a?", true),
      exact: Wildcard.match("AB", "a?", false),
      slashes: Wildcard.match("C:\\x\\y", "C:/x/*", false),
      special: Wildcard.match("a.(b)+", "a.(b)+", false),
    }).toEqual({
      optional: true,
      args: true,
      joined: false,
      overlap: false,
      tight: true,
      one: true,
      line: true,
      folded: true,
      exact: false,
      slashes: true,
      special: true,
    })
  })
})
