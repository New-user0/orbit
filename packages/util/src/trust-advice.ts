import { plain } from "./plain.js"
import { shellArgument } from "./shell-argument.js"

// What a refusal of an untrusted folder tells a person to do. A bare `orb trust` trusts the folder the person's shell is
// in, which need not be the refused one: a session can live elsewhere, a session can be moved to another folder and an
// editor picks its own. So every refusal that can name another folder names it (class 3), quoted for a shell, and a name
// no quoting makes safe gets no command to paste (class 9). Core, the server and the CLI all reach it here.

/**
 * How to trust `folder` for good, to follow "trust it": `orb trust` with the folder as one shell argument, or, when no
 * quoting makes its name safe to paste, the words to type, because a shell could act on the name.
 */
export function trustCommand(folder: string) {
  const argument = shellArgument(folder)
  return argument === undefined
    ? "by typing `orb trust` and the folder (its name is not printed as a command because a shell could act on it)"
    : `with \`orb trust ${argument}\``
}

/**
 * The text of the refusal of work in `directory`, a folder that is not trusted. It names the folder through `plain`,
 * because a clone picks its own name. A home directory or a filesystem root (`persistent` false) is never trusted for
 * good, so it gets no `orb trust`.
 */
export function untrustedMessage(input: { readonly directory: string; readonly persistent: boolean }) {
  const folder = plain(input.directory)
  return input.persistent
    ? `${folder} is not trusted. Trust it ${trustCommand(input.directory)}, or start \`orb\` there and answer the question.`
    : `${folder} is not trusted. It is a home directory or a filesystem root, which Orbit never trusts for good: start \`orb\` there to trust it until Orbit restarts.`
}
