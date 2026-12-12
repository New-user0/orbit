export * as PermissionWitness from "./witness.js"

// Names that a wildcard pattern names, one part of a path at a time, so that Permission can try a deny on a place it
// names (the coordinator's decision of 12 Dec after review round 7 of permissions-3a-p2). A shell word that is still a
// wildcard once read (`s*`) may name a denied file, and a deny's own pattern (`x/[ab]/s.txt`) does not name its own
// spelling: each is turned into a name it does name before the deny's matcher is asked. Case is ignored, as path rules
// ignore it on every platform.

type Step = { star: true } | { star: false; test: (char: string) => boolean; chars: string }

/** Whether a part of a path holds a wildcard: `*`, `?` or a bracket class. */
export const glob = (part: string) => /[*?[]/.test(part)

/**
 * A name that `pattern` names: `*` nothing, `?` a letter, a class one of its members, and a character after a backslash
 * itself. A pattern with no wildcard is itself, and a name is never empty. Braces are names: no rule's matcher expands
 * them.
 */
export function sample(pattern: string) {
  if (!/[*?[\\]/.test(pattern)) return pattern
  const made = steps(pattern)
    .map((step) => (step.star ? "" : pick(step)))
    .join("")
  return made === "" ? "x" : made
}

/** A name that both the wildcard `word` and the pattern `part` name, or undefined when they name none in common. */
export function meet(word: string, part: string) {
  return walk(steps(word), steps(part))
}

// Each state is a pair of positions, one in each pattern, and whether a character was taken yet (a name is never empty);
// a star may stand for nothing, or take a character and stay. The states are at most twice the product of the lengths,
// each visited once.
function walk(left: Step[], right: Step[]) {
  const seen = new Set<string>()
  const queue: { i: number; j: number; made: string }[] = [{ i: 0, j: 0, made: "" }]
  while (queue.length > 0) {
    const state = queue.shift()!
    const key = `${state.i},${state.j},${state.made === ""}`
    if (seen.has(key)) continue
    seen.add(key)
    const a = left[state.i]
    const b = right[state.j]
    if (a === undefined && b === undefined && state.made !== "") return state.made
    if (a?.star) queue.push({ i: state.i + 1, j: state.j, made: state.made })
    if (b?.star) queue.push({ i: state.i, j: state.j + 1, made: state.made })
    if (a === undefined || b === undefined) continue
    const char = common(a, b)
    if (char === undefined) continue
    queue.push({ i: a.star ? state.i : state.i + 1, j: b.star ? state.j : state.j + 1, made: state.made + char })
  }
  return undefined
}

const FALLBACK = "xa0_-."

function common(a: Step, b: Step) {
  const candidates = [...(a.star ? "" : a.chars), ...(b.star ? "" : b.chars), ...FALLBACK]
  return candidates.find((char) => (a.star || a.test(char)) && (b.star || b.test(char)))
}

function pick(step: Extract<Step, { star: false }>) {
  return [...step.chars, ...FALLBACK].find(step.test) ?? "x"
}

function steps(pattern: string): Step[] {
  const found: Step[] = []
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!
    if (char === "*") {
      if (found.at(-1)?.star !== true) found.push({ star: true })
      continue
    }
    if (char === "?") {
      found.push({ star: false, test: () => true, chars: "" })
      continue
    }
    if (char === "[") {
      const end = pattern.indexOf("]", at + (/[!^]/.test(pattern[at + 1] ?? "") ? 3 : 2))
      if (end !== -1) {
        found.push(bracket(pattern.slice(at + 1, end)))
        at = end
        continue
      }
    }
    const literal = char === "\\" && at + 1 < pattern.length ? pattern[++at]! : char
    found.push({ star: false, test: (other) => other.toLowerCase() === literal.toLowerCase(), chars: literal })
  }
  return found
}

function bracket(body: string): Step {
  const negated = /^[!^]/.test(body)
  const members = negated ? body.slice(1) : body
  const ranges: [string, string][] = []
  for (let at = 0; at < members.length; at++) {
    const low = members[at]!
    if (members[at + 1] === "-" && at + 2 < members.length) {
      ranges.push([low, members[at + 2]!])
      at += 2
    } else ranges.push([low, low])
  }
  const inside = (char: string) =>
    ranges.some(([low, high]) =>
      [char, char.toLowerCase(), char.toUpperCase()].some((form) => form >= low && form <= high),
    )
  return {
    star: false,
    test: (char) => inside(char) !== negated,
    chars: negated ? "" : ranges.map(([low]) => low).join(""),
  }
}
