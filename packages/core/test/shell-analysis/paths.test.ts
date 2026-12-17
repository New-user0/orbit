import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { ShellAnalysis } from "../../src/shell/analysis"
import { ShellPaths } from "../../src/shell/paths"
import { PowerShellParse } from "../../src/shell/powershell-parse"
import { CMDLETS, type Entry, NATIVE_READERS, READERS } from "../../src/shell/paths-table"
import { ShellReadOnly } from "../../src/shell/readonly"
import { bash, linux, nest, powershell, pwsh, pwshLinux, windows } from "./helper"
import { pathCases, unreducedPaths } from "./path-cases"
import win51 from "./cmdlets-win51.json"
import linux7 from "./cmdlets-linux7.json"
import recorded from "./powershell.json"

// What a command does to which files, as data (src/shell/paths.ts). Each cell is `role candidates [flags] (form)`; a
// dynamic operand has no candidates and shows its spelling. The platform is injected, so the Windows rows run on every
// host, and PowerShell rows use the parser's recorded answers (record-powershell.ts).
type Case = [text: string, files: string[]]

function cell(item: ShellPaths.Operand) {
  const where = item.candidates.length > 0 ? item.candidates.join("|") : item.spelled
  const flags = item.flags.length > 0 ? ` [${item.flags.join(",")}]` : ""
  const form = item.form === "literal" ? "" : ` (${item.form})`
  return `${item.role}${item.via === "redirect" ? "<" : ""} ${where}${flags}${form}`
}

const files = (result: ReturnType<typeof bash>) => result.paths.files.filter((item) => item.role !== "read").map(cell)
const reasons = (result: ReturnType<typeof bash>) => result.paths.unvalidatable.map((item): string => item.reason)

describe("bash extraction", () => {
  test.each([
    "command -- cat",
    "command -p -- cat",
    "command env cat",
    "command nice cat",
    "builtin command cat",
    "command exec cat",
    "command exec command cat",
    "command command cat",
    "builtin -- command cat",
    "exec command cat",
    "exec -a x cat",
    "exec -c cat",
    "exec -cl -- cat",
    "exec -la x cat",
    "command exec -a x cat",
    "command exec -- cat",
    "command exec -c -a x -- cat",
    "builtin exec -l cat",
    "nohup command cat",
    "time command cat",
    "command timeout 5 cat",
    "command env X=1 cat",
    "command nice -n 5 cat",
    "command env builtin command -p -- cat",
  ])("round 18 reader: %s plain/s.txt", (head) => {
    const result = bash(`${head} plain/s.txt`)
    expect(result.paths.files.map(cell)).toEqual(["read /work/plain/s.txt"])
    expect(result.paths.files[0].guess).toBeUndefined()
  })

  test.each(["command -v cat plain/s.txt", "command -V cat", "command -V cat plain/s.txt", "command -pv cat plain/s.txt", "command -pV cat plain/s.txt"])(
    "round 18 lookup: %s",
    (text) => expect(bash(text).paths.files).toEqual([]),
  )

  // Only `exec` takes options: an option given to `builtin`, or one `exec` does not take, stops the command before it
  // runs a program, so there is no reader.
  test.each(["builtin -c cat plain/s.txt", "command exec -z cat plain/s.txt"])("round 18 invalid option: %s", (text) =>
    expect(bash(text).paths.files).toEqual([]),
  )

  // An outer wrapper Orbit cannot read is analysis' own refusal (the guard leaves such input unplaced), so the reader
  // search adds no guessed reads for it; only a wrapper behind `command`, `builtin` or `exec` adds them.
  test("round 18 outer unknown wrapper: nice -x cat plain/s.txt", () => {
    const result = bash("nice -x cat plain/s.txt")
    expect(reasons(result)).toEqual(["wrapper"])
    expect(result.paths.files).toEqual([])
  })

  test("round 18 unknown wrapper: command nice -x cat plain/s.txt", () => {
    // stdbuf with no option cannot be read, so the word right after it is a guessed read too.
    for (const [head, program] of [["command nice -x", "cat"], ["command env nice -x", "unknown"], ["command stdbuf", "cat"]]) {
      const result = bash(`${head} ${program} plain/s.txt`)
      expect(reasons(result)).toEqual(["wrapper"])
      expect(result.paths.files.map(cell)).toEqual([`read /work/${program}`, "read /work/plain/s.txt"])
      expect(result.paths.files.every((item) => item.guess)).toBe(true)
    }
  })

  test("bash reader policy keeps operands and path flags with an unknown option", () => {
    // A relative PATH forces the fallback even for commands whose read-only list accepts every option.
    const ctx = linux({ env: { PATH: ".:/usr/bin" } })
    const extra = "find uniq tr awk jq less more more.com xxd sha224sum sha384sum sha512sum b2sum cksum sum zcat bat iconv"
    const policy = ShellReadOnly.readers().bash
    const names = policy.filter((spec) => spec.reads).map((spec) => spec.name)
    const cases = [
      ...[...names, ...extra.split(" ")].map((name) => `${name} --orbit-unknown plain/s.txt`),
      ...policy.flatMap((spec) =>
        spec.flags.flatMap((flag) => [
          `${spec.name} --orbit-unknown ${flag} plain/s.txt`,
          `${spec.name} --orbit-unknown ${flag}${flag.startsWith("--") ? "=" : ""}plain/s.txt`,
          flag.startsWith("--")
            ? `${spec.name} --orbit-unknown ${flag.slice(0, 6)}=plain/s.txt`
            : `${spec.name} --orbit-unknown -${flag === "-a" ? "b" : "a"}${flag[1]}plain/s.txt`,
        ]),
      ),
    ]
    expect(cases.filter((text) => !bash(text, ctx).paths.files.map(cell).includes("read /work/plain/s.txt"))).toEqual([])
  })

  test.each([
    "/bin/cat plain/s.txt --zz",
    "/usr/bin/cat plain/s.txt",
    "command cat --zz plain/s.txt",
    "command -p cat --zz plain/s.txt",
    "exec cat --zz plain/s.txt",
    "command exec cat --zz plain/s.txt",
    "man -P cat -l plain/s.txt",
    "pgrep --pidfile=plain/s.txt --bogus",
    "pgrep -Fplain/s.txt --bogus",
  ])("bash reader head and flags: %s", (text) => {
    expect(bash(text).paths.files.map(cell)).toContain("read /work/plain/s.txt")
  })

  test.each(["cat.exe --zz plain/s.txt", "more.com plain/s.txt", "'C:\\bin\\CAT.CMD' plain/s.txt", "cat.bat plain/s.txt"])(
    "Windows bash reader head: %s",
    (text) => {
      const reads = bash(text, windows()).paths.files.filter((item) => !item.guess).map(cell)
      expect(reads).toContain("read C:\\work\\plain\\s.txt")
    },
  )

  test("bash path flags keep a following word that starts with a dash", () => {
    expect(bash("pgrep --bogus -F -file").paths.files.map(cell)).toContain("read /work/-file")
  })

  test.each([
    "grep --bogus -rfplain/s.txt x",
    "man -P cat -alplain/s.txt",
    "pgrep --bogus -xFplain/s.txt",
    "pgrep --pidf=plain/s.txt --bogus",
    "grep --exclude-fr=plain/s.txt --bogus",
    "file --bogus -afplain/s.txt",
    "cat --unknown=plain/s.txt",
  ])("bash guesses paths in clusters and long option values: %s", (text) => {
    const result = bash(text, linux({ env: { PATH: ".:/usr/bin" } }))
    expect(result.paths.files.filter((item) => item.guess).map(cell)).toContain("read /work/plain/s.txt")
  })

  // Every read, in order, with `?` for a guess, so a word the fallback must skip is seen: the program after `command`,
  // the `--` that ends options, git's `diff`, a cluster or `=` with nothing after it, and the rest of a long option.
  // A relative PATH forces the fallback. A value after `--file=` keeps its tilde, as bash leaves it. Mutations (test gate,
  // 16 Dec): the full words after `command`; `--` dropped or read; every git word read (and a git option read as a
  // flag of the table); a guess of an empty value; a long option read as a cluster; `--f=` left out; `-p` skipped after
  // `exec`.
  test.each([
    ["command cat plain/s.txt --zz", ["plain/s.txt /work/plain/s.txt"]],
    ["command cat plain/s.txt", ["plain/s.txt /work/plain/s.txt"]],
    ["cat --zz -- -s.txt", ["-s.txt /work/-s.txt"]],
    ["git diff --no-index --stat a b", ["a? /work/a", "b? /work/b"]],
    ["grep --bogus -rf a x", ["a? /work/a", "x? /work/x"]],
    ["grep --bogus --file=a x", ["a? /work/a", "x? /work/x"]],
    ["grep --bogus --f=a x", ["a? /work/a", "x? /work/x"]],
    ["grep --bogus --file=~/a x", ["~/a? /work/~/a", "x? /work/x"]],
    ["exec -p cat a", []],
    ["command exec -p cat a", []],
    ["builtin -p cat a", []],
  ])("bash reads exactly: %s", (text, expected) => {
    const reads = bash(text, linux({ env: { PATH: ".:/usr/bin" } })).paths.files.filter((item) => item.role === "read")
    expect(reads.map((item) => `${item.spelled}${item.guess ? "?" : ""} ${item.candidates.join("|")}`)).toEqual(expected)
  })

  // Mutations (test gate, 16 Dec): the case kept on Windows or folded on Linux; the folder cut only at `/`; an extension
  // removed anywhere in the name.
  test.each([
    ["/usr/bin/cat", linux(), "cat"],
    ["CAT", linux(), "CAT"],
    ["C:\\bin\\CAT.CMD", windows(), "cat"],
    ["cat.exe.txt", windows(), "cat.exe.txt"],
    ["more.com", windows(), "more"],
  ])("reader key of %s", (head, ctx, name) => {
    expect(ShellPaths.readerName(head, ctx)).toBe(name)
  })

  // A declared path option whose value starts with a dash still names that file, so the bash table must list every path
  // option of the read-only list. Mutation (test gate, 16 Dec): a long option removed from the table (`pgrep --pidfile`).
  test("bash reader table keeps a dash-led value of every path option of the read-only list", () => {
    const ctx = linux({ env: { PATH: ".:/usr/bin" } })
    const missing = ShellReadOnly.readers().bash.flatMap((spec) =>
      spec.flags
        .map((flag) => `${spec.name} --orbit-unknown ${flag} -s.txt`)
        .filter((text) => !bash(text, ctx).paths.files.map(cell).includes("read /work/-s.txt")),
    )
    expect(missing).toEqual([])
  })

  // The policy tests above compare the tables with this list, so the list must take each kind of read-only spec.
  // Mutations (test gate, 16 Dec): `patterns` options, `filePaths`, operands read, a `search` program, a `reads` native,
  // a `binding` cmdlet, the PowerShell path flags or the native mark left out.
  test("the reader policy takes every kind of read-only spec", () => {
    const policy = ShellReadOnly.readers()
    const bashSpec = (name: string) => policy.bash.find((spec) => spec.name === name)
    expect(bashSpec("grep")).toMatchObject({ reads: true, flags: expect.arrayContaining(["-f", "--file", "--exclude-from"]) })
    expect(bashSpec("diff")?.flags).toEqual(expect.arrayContaining(["-X", "--exclude-from", "--from-file", "--to-file"]))
    expect(bashSpec("cat")?.reads).toBe(true)
    expect(policy.powershell.find((spec) => spec.name === "tree")).toMatchObject({ native: true, reads: true })
    expect(policy.powershell.find((spec) => spec.name === "select-string")).toMatchObject({ native: false, reads: true })
    expect(policy.powershell.find((spec) => spec.name === "findstr")).toMatchObject({ native: true, reads: true, flags: ["/g", "/d"] })
  })

  const rows: Case[] = [
    ["rm -rf build dist", ["remove /work/build", "remove /work/dist"]],
    ["rm -- -x", ["remove /work/-x"]],
    ["rmdir -p a/b", ["remove /work/a/b"]],
    ["unlink f", ["remove /work/f"]],
    ["shred -u -n 3 f", ["remove /work/f"]],
    ["shred -n 3 f", ["write /work/f"]],
    ["mv a b", ["remove /work/a", "write /work/b"]],
    ["mv a b dir/", ["remove /work/a", "remove /work/b", "write /work/dir"]],
    ["cp a b", ["source /work/a", "write /work/b"]],
    ["cp ~/k ./k", ["source /home/u/k", "write /work/k"]],
    ["install -m 644 a /x", ["source /work/a", "write /x"]],
    ["install -d a b", ["create /work/a", "create /work/b"]],
    ["install -t dest a", ["write /work/dest", "source /work/a"]],
    ["ln -s t l", ["source /work/t", "create /work/l"]],
    ["ln -s t", ["source /work/t", "create /work"]],
    ["mkdir -m 755 d", ["create /work/d"]],
    ["mkdir -p a/b c", ["create /work/a/b", "create /work/c"]],
    ["touch -r ref f", ["source /work/ref", "create /work/f"]],
    ["touch -d 'next week' f", ["create /work/f"]],
    ["tee -a log", ["write /work/log"]],
    ["truncate -s 0 f", ["write /work/f"]],
    ["truncate -r ref f", ["source /work/ref", "write /work/f"]],
    ["chmod -R 755 d", ["write /work/d"]],
    ["chmod -x f", ["write /work/f"]],
    ["chmod --reference=r f", ["source /work/r", "write /work/f"]],
    ["chown u:g f", ["write /work/f"]],
    ["chgrp g f", ["write /work/f"]],
    ["dd if=/dev/zero of=img bs=1M", ["source /dev/zero", "write /work/img"]],
    ["timeout 5 rm x", ["remove /work/x"]],
    ["nice -n 5 mv a b", ["remove /work/a", "write /work/b"]],
    ["env A=1 rm x", ["remove /work/x"]],
    ["sudo rm x", ["remove /work/x"]],
    ["nohup touch x", ["create /work/x"]],
    ["cat a b", []],
    ["echo hi", []],
  ]
  test.each(rows)("%s", (text, expected) => {
    const result = bash(text)
    expect(files(result)).toEqual(expected)
    expect(reasons(result)).toEqual([])
  })

  const refused: [string, string[], string[]][] = [
    ["rm --frobnicate x", ["remove /work/x"], ["option"]],
    ["rm a -/../x", ["remove /work/a"], ["option"]],
    ["mv -f a b", ["remove /work/a", "write /work/b"], ["option"]],
    ["mv -- a b", ["remove /work/a", "write /work/b"], ["option"]],
    ["mv -t d a", ["write /work/d", "remove /work/a"], ["option"]],
    ["cp -t dest a b", ["write /work/dest", "source /work/a", "source /work/b"], ["option"]],
    ["cp --target-directory=dest a", ["write /work/dest", "source /work/a"], ["option"]],
    ["cp -r a b", ["source /work/a", "write /work/b"], ["option"]],
    ["ls | xargs rm", [], ["stdin"]],
    ["find . -name x | xargs mv", [], ["stdin"]],
    ["dd of", [], ["operand"]],
  ]
  test.each(refused)("%s is unvalidatable but reports what it can", (text, expected, why) => {
    const result = bash(text)
    expect(files(result)).toEqual(expected)
    expect(reasons(result)).toEqual(why)
    expect(result.paths.fileEdit).toBe(false)
  })

  test("macOS tools stop reading options at the first operand, so a later dash word is a path", () => {
    const result = bash("rm a -/../x", linux({ platform: "darwin" }))
    expect(files(result)).toEqual(["remove /work/a", "remove /work/x"])
    expect(reasons(result)).toEqual([])
  })

  test("a wrapper that cannot be read leaves the command unvalidatable", () => {
    expect(reasons(bash("timeout --frob 5 rm x"))).toContain("wrapper")
  })

  test("a path-valued option is reported with its role even clustered", () => {
    expect(files(bash("install -dm755 x"))).toEqual(["create /work/x"])
  })
})

// A command that reads can also write a file through an output option or an operand position (class 8: the Edit rules,
// the folder question and the sandbox are asked about what is written). Each cell is `role place`, reads included, so a
// write that is also recorded as a read shows. The control rows are the same commands without the output.
describe("bash output files of read-class commands", () => {
  const rows: Case[] = [
    ["sort -o out f", ["write /work/out", "read /work/f"]],
    ["sort -oout f", ["write /work/out", "read /work/f"]],
    ["sort --output out f", ["write /work/out", "read /work/f"]],
    ["sort --o out f", ["write /work/out", "read /work/f"]],
    ["sort -ro out f", ["write /work/out", "read /work/f"]],
    ["sort -k 2 -o out f", ["write /work/out", "read /work/f"]],
    ["sort -t , -o ../x f", ["write /x", "read /work/f"]],
    ["sort -o ~/out f", ["write /home/u/out", "read /work/f"]],
    ["sort -- -o", ["read /work/-o"]],
    ["sort -r f", ["read /work/f"]],
    ["uniq in out", ["write /work/out", "read /work/in"]],
    ["uniq -f 1 in out", ["write /work/out", "read /work/in"]],
    ["uniq -f1 in out", ["write /work/out", "read /work/in"]],
    ["uniq --skip-fields 1 in out", ["write /work/out", "read /work/in"]],
    ["uniq -c in ../out", ["write /out", "read /work/in"]],
    ["uniq in", ["read /work/in"]],
    ["uniq in -", ["read /work/in"]],
    ["find . -fprint out", ["write /work/out", "read /work"]],
    ["find . -fprint0 out", ["write /work/out", "read /work"]],
    ["find . -fls ../out", ["write /out", "read /work"]],
    ["find . -fprintf out %p", ["write /work/out", "read /work"]],
    ["find . -name x", ["read /work"]],
    ["tree -o out", ["write /work/out"]],
    ["tree -ao out d", ["write /work/out", "read /work/d"]],
    ["tree -oout", ["write /work/out"]],
    ["tree --output out", ["write /work/out"]],
    ["tree -L 2 d", ["read /work/d"]],
    // A git output file is not recorded as a write (a follow-up), and an assignment-shaped `~` word is read literally.
    ["git -C ~ diff --output=o f1 f2", []],
    ["git diff --output=o", []],
    ["cat x=~/s", ["read /work/x=~/s"]],
    ["git diff --stat", []],
    ["sed -i s/a/b/ f", ["read /work/f", "write /work/f"]],
    ["sed -i s/a/b/ f g", ["read /work/f", "write /work/f", "read /work/g", "write /work/g"]],
    ["sed -i.bak s/a/b/ f", ["read /work/f", "write /work/f"]],
    ["sed --in-place -e s/a/b/ f", ["read /work/f", "write /work/f"]],
    ["sed -i -f s.sed f", ["source /work/s.sed", "read /work/f", "write /work/f"]],
    ["sed -n 'w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n 's/a/b/w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n -e 's/a/b/gw out' f", ["write /work/out", "read /work/f"]],
    ["sed --expression='/x/w out' f", ["write /work/out", "read /work/f"]],
    ["sed -ne 'w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n 'p;w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n '1,3{w out\n}' f", ["write /work/out", "read /work/f"]],
    ["sed -n 'W out' f", ["write /work/out", "read /work/f"]],
    ["sed 'r in' f", ["source /work/in", "read /work/f"]],
    ["sed -n 'w /dev/stdout' f", ["read /work/f"]],
    ["sed -n 's/w out/x/p' f", ["read /work/f"]],
    ["sed -n 'y/w/x/' f", ["read /work/f"]],
    ["sed -n '/w out/p' f", ["read /work/f"]],
    // GNU sed reads `[/]` as a bracket expression that holds the delimiter.
    ["sed -n '/[/]/w ../out' f", ["write /out", "read /work/f"]],
    ["sed -n 's/[/]/x/w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n '/[[:alpha:]/]/w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n '/[]/]/w out' f", ["write /work/out", "read /work/f"]],
    ["sed -n '/[a]/p' f", ["read /work/f"]],
    ["sed 'a w out' f", ["read /work/f"]],
  ]
  const cells = (result: ReturnType<typeof bash>) => result.paths.files.map(cell)
  test.each([
    ["sed -n p f", ["read /work/f"]],
    ["sed -n p f g", ["read /work/f", "read /work/g"]],
  ] satisfies Case[])("%s reads its file operands exactly once without guessing", (text, expected) => {
    const result = bash(text)
    expect(cells(result)).toEqual(expected)
    expect(result.paths.files.some((item) => item.guess)).toBe(false)
    expect(reasons(result)).toEqual([])
  })
  test.each(rows)("%s", (text, expected) => {
    const result = bash(text)
    expect(cells(result)).toEqual(expected)
    expect(reasons(result)).toEqual([])
  })

  test.each([
    ["sort --output=out f", ["read /work/f"]],
    ["sort --out=out f", ["read /work/f"]],
    ["tree --output=out", []],
  ] as const)("long output flags keep the write and add a guessed read: %s", (text, operands) => {
    const result = bash(text)
    expect(cells(result)).toEqual(["write /work/out", "read /work/out", ...operands])
    expect(result.paths.files[1].guess).toBe(true)
    expect(reasons(result)).toEqual([])
  })

  test("the write is also found with Windows path rules", () => {
    expect(cells(bash("sort -o out f", windows())).filter((item) => item.startsWith("write"))).toEqual(["write C:\\work\\out"])
  })

  test("rg --pre names a program, so the command cannot be judged", () => {
    for (const text of ["rg --pre ./x pat f", "rg --pre=./x pat f", "rg --hostname-bin ./x pat"]) {
      const result = bash(text)
      expect(reasons(result)).toEqual(["option"])
      const program = result.paths.files.filter((item) => cell(item).includes("/x"))
      expect(program.map((item) => [cell(item), item.guess])).toEqual(text.includes("=") ? [["read /work/x", true]] : [])
    }
    expect(reasons(bash("rg pat f"))).toEqual([])
  })
})

describe("bash redirects", () => {
  const rows: Case[] = [
    ["echo hi > out", ["write< /work/out"]],
    ["> f", ["write< /work/f"]],
    ["echo a >> log", ["write< /work/log"]],
    ["cmd 2>/dev/null", []],
    ["cmd >/dev/null 2>&1", []],
    ["cmd >&2", []],
    ["cmd 2>&1", []],
    ["cmd &> log", ["write< /work/log"]],
    ["cmd &>> log", ["write< /work/log"]],
    ["cmd >| log", ["write< /work/log"]],
    ["cmd >& log", ["write< /work/log"]],
    ["cat < in", []],
    ["cat <<< x", []],
    ["if true; then echo a > f; fi", ["write< /work/f"]],
  ]
  test.each(rows)("%s", (text, expected) => {
    const result = bash(text)
    expect(result.opaque).toBeUndefined()
    expect(files(result)).toEqual(expected)
  })

  test("an input redirect is a read, not a write", () => {
    expect(bash("cat < in").paths.files.map(cell)).toEqual(["read /work/in"])
  })
})

describe("forms and flags", () => {
  const rows: [string, ReturnType<typeof linux>, string[]][] = [
    ["rm *.log", linux(), ["remove /work (glob)"]],
    ["rm build/*", linux(), ["remove /work/build (glob)"]],
    ["rm proj/*/../../etc/x", linux(), ["remove /work/etc/x (glob)"]],
    ["rm 'a*b'", linux(), ["remove /work/a*b"]],
    ["rm 'a*b'", windows(), ["remove C:\\work (glob)"]],
    ['rm "$HOME/x"', linux(), ["remove <unknown>/x (dynamic)"]],
    ['D=/tmp/x; rm "$D"', linux(), ["remove /tmp/x"]],
    ["rm ~/x", linux(), ["remove /home/u/x"]],
    ["rm ~", linux(), ["remove /home/u"]],
    ["rm ~root/x", linux(), ["remove ~root/x (dynamic)"]],
    ["HOME=/etc; rm ~/x", linux(), ["remove ~/x [expansion] (dynamic)"]],
    ["rm ~/x", windows({ env: { HOME: "D:\\h" } }), ["remove D:\\h\\x"]],
    ["rm ~/x", windows(), ["remove C:\\Users\\u\\x"]],
    ["touch 100%.txt", linux(), ["create 100%.txt [expansion] (dynamic)"]],
    ["rm 'a$b'", linux(), ["remove a$b [expansion] (dynamic)"]],
    ["rm /c/Users/u/x", windows(), ["remove C:\\Users\\u\\x"]],
    ["rm C:\\Users\\x", windows(), ["remove C:Usersx [drive-relative] (dynamic)"]],
    ["rm '\\\\srv\\share\\x'", windows(), ["remove \\\\srv\\share\\x [share]"]],
    ["rm '//srv/share/x'", windows(), ["remove //srv/share/x [share]"]],
    ["rm '\\\\10.255.255.1\\s'", windows(), ["remove \\\\10.255.255.1\\s [share]"]],
    ["rm '\\\\?\\C:\\x'", windows(), ["remove C:\\x"]],
    ["rm 'f.txt:s'", windows(), ["remove C:\\work\\f.txt:s [stream]"]],
    ["rm 'f::$DATA'", windows(), ["remove f::$DATA [expansion,stream,drive-relative] (dynamic)"]],
    ["rm 'PROGRA~1/x'", windows(), ["remove C:\\work\\PROGRA~1\\x [short-name]"]],
    ["rm 'x. '", windows(), ["remove C:\\work\\x [trailing]"]],
    ["rm '.../x'", windows(), ["remove C:\\work\\...\\x [dots]"]],
    ["rm '//srv/share/x'", linux(), ["remove /srv/share/x"]],
    ["rm 'f.txt:s'", linux(), ["remove /work/f.txt:s"]],
  ]
  test.each(rows.map((row) => ({ text: row[0], ctx: row[1], expected: row[2], name: `${row[0]} on ${row[1].platform}` })))("$name", ({ text, ctx, expected }) => {
    expect(files(bash(text, ctx))).toEqual(expected)
  })

  test("brace expansion and a bare variable are too complex", () => {
    expect(bash("rm {a,b}").opaque?.reason).toBe("word:brace")
    expect(bash("rm $HOME/x").opaque?.reason).toBe("var:unknown")
    expect(bash("rm {a,b}").paths).toEqual(ShellPaths.empty())
  })

  test("a glob keeps the folder before the wildcard as its prefix", () => {
    const item = bash("rm build/*.log").paths.files[0]
    expect(item.prefix).toBe("build")
    expect(bash("rm *.log").paths.files[0].prefix).toBe(".")
    expect(bash("rm proj/*/../../etc/x").paths.files[0].prefix).toBe("proj/*/../../etc/x")
  })

  test("a share or a device has no candidate place, so the guard never touches the disk for it", () => {
    for (const text of ["rm '\\\\srv\\share\\x'", "rm '//srv/share/x'", "rm '\\\\?\\UNC\\srv\\s\\x'", "rm '\\\\.\\pipe\\x'"]) {
      const item = bash(text, windows()).paths.files[0]
      expect(item.candidates).toEqual([])
      expect(item.flags.some((flag) => flag === "share" || flag === "device")).toBe(true)
    }
  })

  // permissions-3a (S31 to S36): a `\\?\` or `\\.\` prefix before a drive path names the path on the local disk, so a
  // deny written for the path meets the word. Mutation: keep the device flag for it; these rows fail.
  test("a device prefix before a drive path is placed as the path", () => {
    for (const text of ["rm '\\\\?\\C:\\x'", "rm '\\\\.\\C:\\x'", "rm '//?/C:/x'"]) {
      const item = bash(text, windows()).paths.files[0]
      expect([text, item.candidates, item.flags]).toEqual([text, ["C:\\x"], []])
    }
  })

  // permissions-3a (classes 4 and 6): a bare `\\.\C:` or `\\?\C:`, with no path after the drive's colon, is the raw
  // volume, a device, not the drive-relative folder `C:`. Mutation: let the drive prefix end at the colon
  // (`(?:[\\/]|$)`); these rows are placed as the drive and lose the device flag.
  test("a device prefix before a bare drive is the volume device", () => {
    for (const text of ["cat '\\\\.\\C:'", "cat '\\\\?\\C:'", "cat '//./C:'", "cat '//?/C:'"]) {
      const item = bash(text, windows()).paths.files[0]
      expect([text, item.candidates, item.flags.includes("device")]).toEqual([text, [], true])
    }
  })

  // permissions-3a (coordinator decision of 11 Dec, after review round 3; classes 3 and 4): every word is placed both
  // ways, on every platform and in every shell. The candidates apply `..` to the name; each spelling of the word from a
  // folder the shell may be in that climbs with `..` is kept as written (`climbs`), for the guard to place where the
  // system opens it. A folder change keeps both views whatever its options say (`cd -P`, `set -P`, `cd -L`), and a
  // `cd` the read-only check refuses still reports its target. The analysis is pure, so the Windows rows run everywhere.
  // Mutations: drop the climbs on Windows or in PowerShell (the win32 and PowerShell rows lose them); keep only the
  // working folder's spelling (`state.trails` not extended by a change: the rows after a `cd` lose `lnk/`); do not record
  // a refused `cd`'s target (the `cd -P` rows lose their first entry); apply `..` in `expandHome` or fd's join (the `~/`
  // and fd rows lose their climb).
  test("every word that climbs keeps its spelling from each folder the shell may be in", () => {
    type Row = [string, ReturnType<typeof linux>, (string | string[])[][]]
    const placed = (result: ReturnType<typeof bash>) =>
      result.paths.files.map((item) => [item.spelled, item.candidates, (item.climbs ?? []).map((climb) => climb.path)])
    const rows: Row[] = [
      ["cat lnk/../x", linux(), [["lnk/../x", ["/work/x"], ["lnk/../x"]]]],
      ["cat lnk/../x", windows(), [["lnk/../x", ["C:\\work\\x"], ["lnk/../x"]]]],
      ["cat lnk/x", linux(), [["lnk/x", ["/work/lnk/x"], []]]],
      ["cat lnk/x", windows(), [["lnk/x", ["C:\\work\\lnk\\x"], []]]],
      ["cat ~/a/../x", linux(), [["/home/u/a/../x", ["/home/u/x"], ["/home/u/a/../x"]]]],
      ["cat ~/a/../x", windows(), [["C:\\Users\\u\\a/../x", ["C:\\Users\\u\\x"], ["C:\\Users\\u\\a/../x"]]]],
      ...[linux(), windows()].flatMap((ctx): Row[] => {
        const work = ctx.cwd
        const at = (name: string) => ctx.path.join(work, name)
        return [
          ["cd -P lnk/.. && cat x", ctx, [["lnk/..", [work], ["lnk/.."]], ["x", [at("x")], ["lnk/../x"]]]],
          ["set -P; cd lnk/..; cat x", ctx, [["lnk/..", [work], ["lnk/.."]], ["x", [at("x")], ["lnk/../x"]]]],
          ["cd lnk/.. && cat x", ctx, [["lnk/..", [work], ["lnk/.."]], ["x", [at("x")], ["lnk/../x"]]]],
          ["pushd lnk/.. && cat x", ctx, [["lnk/..", [work], ["lnk/.."]], ["x", [at("x")], ["lnk/../x"]]]],
          ["cd lnk && cat ../x", ctx, [["lnk", [at("lnk")], []], ["../x", [ctx.path.join(ctx.path.dirname(work), "x"), at("x")], ["../x", "lnk/../x"]]]],
          ["cd -P lnk/.. && echo x > notes", ctx, [["lnk/..", [work], ["lnk/.."]], ["notes", [at("notes")], ["lnk/../notes"]]]],
          // An absolute word stands alone after a change.
          ["cd lnk/.. && cat /abs/x", ctx, [["lnk/..", [work], ["lnk/.."]], ["/abs/x", [ctx.path.resolve(work, "/abs/x")], []]]],
        ]
      }),
      ["fd --base-directory lnk x ../leak", linux(), [["lnk", ["/work/lnk"], []], ["lnk/../leak", ["/work/leak"], ["lnk/../leak"]]]],
      ["fd --base-directory lnk x ../leak", windows(), [["lnk", ["C:\\work\\lnk"], []], ["lnk\\../leak", ["C:\\work\\leak"], ["lnk\\../leak"]]]],
      // A base spelled with a trailing separator is joined with one, so a base at the root stays the root and is not read
      // as a share (`/\..`). Mutation: keep the base's trailing separator in `joined` (the root row becomes a share).
      ["fd --base-directory lnk/ x ../leak", linux(), [["lnk/", ["/work/lnk"], []], ["lnk/../leak", ["/work/leak"], ["lnk/../leak"]]]],
      ["fd --base-directory lnk/ x ../leak", windows(), [["lnk/", ["C:\\work\\lnk"], []], ["lnk\\../leak", ["C:\\work\\leak"], ["lnk\\../leak"]]]],
      ["fd --base-directory / x ../leak", windows(), [["/", ["C:\\"], []], ["\\../leak", ["C:\\leak"], ["\\../leak"]]]],
      // A share word is judged by its spelling alone, so it has no climb for the guard to place on the disk (class 6).
      // Mutation: give a closed word its trails.
      ["grep x '\\\\host\\share\\..\\y'", windows(), [["x", ["C:\\work\\x"], []], ["\\\\host\\share\\..\\y", [], []]]],
    ]
    for (const [text, ctx, expected] of rows) expect([text, ctx.platform, placed(bash(text, ctx))]).toEqual([text, ctx.platform, expected])
    // PowerShell, on Windows and on Linux, the same.
    expect(placed(powershell("Remove-Item a\\..\\..\\x", pwsh()))).toEqual([["a\\..\\..\\x", ["C:\\x"], ["a\\..\\..\\x"]]])
    expect(placed(powershell("Remove-Item a\\..\\..\\x", pwshLinux()))).toEqual([["a/../../x", ["/x"], ["a/../../x"]]])
    // findstr joins each /D: folder onto a relative file and keeps its `..`. Mutation: join them with `path.join` (the
    // joined word loses its climb).
    expect(placed(powershell("findstr /D:lnk foo ..\\leak", pwsh()))).toEqual([
      ["lnk", ["C:\\work\\lnk"], []],
      ["..\\leak", ["C:\\leak"], ["..\\leak"]],
      ["lnk\\..\\leak", ["C:\\work\\leak"], ["lnk\\..\\leak"]],
    ])
  })

  // Each folder change can double the folders the shell may be in (it keeps the old one, as the change may fail), by name
  // and as spelled. Unbounded, the work doubles with each change (16 changes took 20 s on Windows). Past 64 folders a
  // later relative word cannot be placed, and is asked about; six changes still fit. Mutation: drop the bound in `move`
  // (the seventh and twelfth changes' word is literal). Twelve changes stay quick unbounded, so the mutation cannot hang
  // the test runner.
  test("the folders the shell may be in are bounded", () => {
    const last = (changes: number, target: (index: number) => string) => {
      const item = bash(`${Array.from({ length: changes }, (_, index) => `cd ${target(index)}`).join("; ")}; cat x`).paths.files.at(-1)
      return [item?.form, item?.flags.includes("directory") ?? false]
    }
    for (const target of [(index: number) => `d${index}`, (index: number) => `d${index}/..`]) {
      expect(last(6, target)).toEqual(["literal", false])
      expect(last(7, target)).toEqual(["dynamic", true])
      expect(last(12, target)).toEqual(["dynamic", true])
    }
  })

  test("what is shown has control and bidi characters replaced", () => {
    const item = bash("rm 'a\u009b]0;x\u202eb'").paths.files[0]
    expect(item.spelled).not.toMatch(/[\u009b\u202e]/)
  })

  test("an unknown part is shown as a placeholder, never as the marker", () => {
    const item = bash('rm "$(date)/x"').paths.files[0]
    expect(item.spelled).toBe("<unknown>/x")
    expect(item.form).toBe("dynamic")
  })
})

describe("directory changes", () => {
  test("a target adds a base; later operands resolve from every base", () => {
    const result = bash("cd sub && rm x")
    expect(result.paths.directoryChanges).toBe(1)
    expect(files(result)).toEqual(["remove /work/x|/work/sub/x"])
  })

  test("each change adds to the bases", () => {
    const result = bash("cd a; cd b; rm x")
    expect(result.paths.directoryChanges).toBe(2)
    expect(files(result)).toEqual(["remove /work/x|/work/a/x|/work/b/x|/work/a/b/x"])
  })

  test.each(["cd - && rm x", "popd && rm x", "pushd && rm x", "cd a b && rm x", "cd -2 && rm x"])("%s leaves a relative path unknown", (text) => {
    expect(files(bash(text))).toEqual(["remove x [directory] (dynamic)"])
  })

  test("an absolute path stays known after a change that leads nowhere known", () => {
    expect(files(bash("cd - && rm /tmp/x"))).toEqual(["remove /tmp/x"])
  })

  test("CDPATH makes a bare target unknown, but not ./ ../ or /", () => {
    const env = linux({ env: { CDPATH: "/z" } })
    expect(files(bash("cd sub && rm x", env))).toEqual(["remove x [directory] (dynamic)"])
    expect(files(bash("cd ./sub && rm x", env))).toEqual(["remove /work/x|/work/sub/x"])
    expect(files(bash("cd ../up && rm x", env))).toEqual(["remove /work/x|/up/x"])
  })

  test("a leading cd into the working folder changes nothing and is not counted", () => {
    const result = bash("cd /work && mkdir x")
    expect(result.paths.directoryChanges).toBe(0)
    expect(files(result)).toEqual(["create /work/x"])
  })

  test("cd with no argument goes home", () => {
    expect(files(bash("cd; rm x"))).toEqual(["remove /work/x|/home/u/x"])
  })

  test("a wrapped cd is still a directory change", () => {
    expect(bash("timeout 5 cd x; rm y").paths.directoryChanges).toBe(1)
    expect(bash("FOO=1 cd x; rm y").paths.directoryChanges).toBe(1)
  })
})

describe("fileEdit in bash", () => {
  const yes = [
    "mkdir -p build && touch build/a",
    "rm -rf build",
    "rmdir d",
    "mv a b",
    "cp a b",
    "mkdir a > log",
    "sed -i s/a/b/ f",
    "sed -i -E s/a+/b/g f g",
    "sed --in-place s/a/b/ f",
  ]
  test.each(yes)("%s", (text) => expect(bash(text).paths.fileEdit).toBe(true))

  const no = [
    'mv "$A" b',
    "cp -r a b",
    "mv -f a b",
    "timeout 5 rm x",
    "A=1 rm x",
    "sudo rm x",
    "cd sub && touch x",
    "mkdir x && npm test",
    "rm *.log",
    "tee f",
    "install a b",
    "ln -s a b",
    "chmod 600 f",
    // Accept-edits takes the file-system commands alone: a list that mixes in any other command, read-only or not, asks.
    "echo hi > notes.txt",
    "ls && mkdir x",
    // sed only to substitute in place: no backup suffix (it can name another folder), no script of more than one `s`,
    // no `w` or `e` flag, no script from a file and nothing built when the command runs.
    "sed -i.bak s/a/b/ f",
    "sed -i s/a/b/w out f",
    "sed -i s/a/b/e f",
    "sed -i 1d f",
    // The `s` command alone, with no address, `/` as its delimiter and at most one digit of count.
    "sed -i 1s/a/b/ f",
    "sed -i 's/a/b/;s/c/d/' f",
    "sed -i 's|a|b|' f",
    "sed -i s/a/b/10 f",
    "sed -i -e s/a/b/ f",
    "sed -i -f s.sed f",
    'sed -i "$S" f',
    // A replacement built when the command runs can end the `s` command early and add a `w` flag of its own.
    'sed -i "s/a/$X/" f',
    "sed s/a/b/ f",
    "sed -i s/a/b/",
    "dd of=x",
    "echo hi > ~root/x",
    "echo hi > $(date)",
    "echo hi >& f; npm test",
    "rm ~root/x",
    "rm a -/../x",
    "ls | xargs rm",
    // A redirect that reads a file names a place no operand shows, a share among them (class 4, 6).
    "mkdir made < //host/share/in",
    "touch t < ../outside/in",
    "rm x 3< in",
  ]
  test.each(no)("%s", (text) => expect(bash(text).paths.fileEdit).toBe(false))
  // Control: what a redirect copies or writes is no read of a place.
  test.each(["mkdir made 2>/dev/null", "mkdir made 2>&1", "rm a <<< x"])("%s", (text) =>
    expect(bash(text).paths.fileEdit).toBe(true),
  )

  test.each(["touch 'x. '", "rm 'f.txt:s'", "rm 'PROGRA~1/x'", "rm '.../x'", "rm '\\\\srv\\s\\x'", "echo a > 'x. '"])("%s on Windows", (text) => {
    expect(bash(text, windows()).paths.fileEdit).toBe(false)
  })
  // Windows finds a program whatever the case of its name and with or without `.exe`, so these are the same commands.
  // Mutation: take the command's name as written (each row reads false).
  test.each(["RM x", "Mkdir made", "rm.exe x", "SED.EXE -i s/a/b/ f"])("%s on Windows", (text) => {
    expect(bash(text, windows()).paths.fileEdit).toBe(true)
  })

  // Class 4: a reader's operands are reads whatever its redirects are, and a program in the working folder is no `rm`.
  const reading = (text: string, ctx = linux()) =>
    bash(text, ctx)
      .paths.files.filter((item) => item.role === "read")
      .map(cell)
  test.each([
    ["cat ~/.ssh/id_rsa > notes.txt", ["read /home/u/.ssh/id_rsa"], ["write< /work/notes.txt"]],
    ["cat < /etc/shadow > notes", ["read /etc/shadow"], ["write< /work/notes"]],
    ["grep -r secret /etc > out", ["read /etc"], ["write< /work/out"]],
    ["cat /etc/shadow >> log 2>&1", ["read /etc/shadow"], ["write< /work/log"]],
  ])("%s reports the read beside the redirect", (text, read, written) => {
    expect(reading(text)).toEqual(read)
    expect(files(bash(text))).toEqual(written)
  })

  // A read-class command that fails the read-only check still reads what it names; no allow rule may hide that.
  test.each([
    ["sort -o out /etc/shadow", ["read /etc/shadow"]],
    ["find /etc -delete", ["read /etc"]],
    ["find ~/.ssh -exec cat {} +", ["read /home/u/.ssh", "read /work/cat", "read /work/{}", "read /work/+"]],
    ["timeout 5 cat /etc/shadow > out", ["read /etc/shadow"]],
    ["nice cat /etc/shadow > out", ["read /etc/shadow"]],
    ["A=1 cat /etc/shadow > out", ["read /etc/shadow"]],
    ["cat /etc/shadow > out", ["read /etc/shadow"]],
    ["git diff --no-index /etc/shadow x", ["read /etc/shadow", "read /work/x"]],
    ["git status /etc", []],
  ])("%s reports its reads", (text, read) => {
    expect(reading(text)).toEqual(read)
  })

  test.each(["PATH=bin; rm x", "PATH=/work/bin; rm x", "for PATH in bin; do rm x; done"])("%s is no edit", (text) => {
    expect(bash(text).paths.fileEdit).toBe(false)
  })
  test("an unrelated assignment stays an edit", () => expect(bash("FOO=1; rm x").paths.fileEdit).toBe(true))

  test.each([
    ["echo a > '~/x'", ["write< /work/~/x"]],
    ['echo a > "~"/x', ["write< /work/~/x"]],
    ["dd if='~/x' of=y", ["source /work/~/x", "write /work/y"]],
    ['dd if=~/"x y" of=y', ["source /home/u/x y", "write /work/y"]],
  ])("%s keeps a quoted tilde literal", (text, expected) => {
    expect(files(bash(text))).toEqual(expected)
  })

  test("a reader that is not read-only asks, so it is not an edit", () => {
    for (const text of ["find /etc -delete", "sort -o out /etc/shadow"]) expect(bash(text).paths.fileEdit).toBe(false)
  })

  test("mkdir --context takes an optional value, so the next word is a path", () => {
    const result = bash("mkdir --context /tmp/evil")
    expect(files(result)).toEqual(["create /tmp/evil"])
    expect(reasons(result)).toEqual([])
    expect(files(bash("mkdir --context=x d"))).toEqual(["create /work/d"])
  })

  test.each([
    ["rm x", linux({ local: (head: string) => head === "rm" })],
    ["rm x", linux({ env: { PATH: ":/usr/bin" } })],
    ["rm x", linux({ env: { PATH: "bin:/usr/bin" } })],
    ["cp a b", linux({ env: { PATH: "/usr/bin:" } })],
  ])("%s is no edit when the program may be the project's own", (text, ctx) => {
    expect(bash(text, ctx).paths.fileEdit).toBe(false)
  })

  test("the same commands are edits with a system PATH", () => {
    expect(bash("rm x", linux({ local: (head: string) => head === "other" })).paths.fileEdit).toBe(true)
    expect(bash("rm x", linux({ env: { PATH: "/usr/bin" } })).paths.fileEdit).toBe(true)
  })

  test.each([
    ["rm '~/x'", ["remove /work/~/x"]],
    ["rm ~/x", ["remove /home/u/x"]],
    ["touch --reference=~/x f", ["source /work/~/x", "create /work/f"]],
    ["dd if=~/x of=~/y", ["source /home/u/x", "write /home/u/y"]],
    ["echo a > ~/x", ["write< /home/u/x"]],
  ])("%s", (text, expected) => {
    expect(files(bash(text))).toEqual(expected)
  })

  test("an opaque input has no facts", () => {
    const result = bash("rm {a,b}")
    expect(result.paths).toEqual(ShellPaths.empty())
  })
})

describe("PowerShell extraction", () => {
  test("round 18 unreduced Get-Content expressions", () => {
    for (const ctx of [pwsh(), pwshLinux()])
      for (const text of unreducedPaths) expect(powershell(text, ctx).paths.unreduced, text).toBe(true)
    expect(powershell(unreducedPaths[0], pwsh()).paths.files.map(cell)).toEqual(["read C:\\work\\other.txt"])
  })

  test("round 18 unreduced cmdlet, alias and native reads", () => {
    for (const ctx of [pwsh(), pwshLinux()])
      for (const text of [
        "Get-Content -Unknown $x",
        "Get-Content -Unknown:$x",
        "Get-Content ($x.ToString())",
        "Get-Content ('a' | Write-Output)",
        "Get-Content { 'a' }",
        'Get-Content "$home\\x"',
        "cat $x",
        "type $x",
        "gc $x",
        "grep a,$x",
        "grep -f:$x a",
      ]) expect(powershell(text, ctx).paths.unreduced, text).toBe(true)
  })

  test("round 18 unreduced write paths, leaves and siblings", () => {
    for (const text of [
      "Remove-Item $x",
      "Remove-Item -Path:$x",
      "Remove-Item -Path:a,$x",
      "Remove-Item -Unknown:$x",
      "Remove-Item -Unknown $x",
      "Remove-Item -Bogus:a,$x",
      "New-Item -Path d -Name:$x",
      "Rename-Item a $x",
    ]) expect(powershell(text, pwsh()).paths.unreduced, text).toBe(true)
    expect(files(powershell("Remove-Item -Path:a,$x", pwsh()))).toEqual(["remove C:\\work\\a"])
    // The literal elements colon-bound to a parameter the cmdlet does not have are still reported, so a deny can meet them.
    expect(files(powershell("Remove-Item -Bogus:a,$x", pwsh()))).toEqual(["write C:\\work\\a"])
  })

  // PowerShell lists every element of an array literal. A parse that lists none names no literal, so the argument is
  // unreduced rather than an empty list of paths.
  test("round 18 an array without its element list is unreduced", () => {
    const text = "Remove-Item a,b"
    const output = JSON.parse((recorded as Record<string, { output: string }>)[text].output)
    delete output.commands[0].arguments[0].elements
    expect(ShellAnalysis.analyze(text, pwsh(), PowerShellParse.interpret(0, JSON.stringify(output))).paths.unreduced).toBe(true)
  })

  test("round 18 literal paths stay reduced", () => {
    for (const [text, paths] of [
      ["Get-Content -Path ('plain/s.txt') -Force", ["plain/s.txt"]],
      ["Get-Content other.txt, ('x.txt')", ["other.txt", "x.txt"]],
      ["Get-Content @('other.txt','a') -Force", ["other.txt", "a"]],
      ["Get-Content -Path:@('other.txt','a') -Force", ["other.txt", "a"]],
      ["Get-Content (,'a') -Force", ["a"]],
      ["Remove-Item a,b", ["a", "b"]],
      ["grep -fa", ["-fa", "a"]],
    ] as const) {
      const result = powershell(text, pwsh()).paths
      expect(result.unreduced, text).toBe(false)
      expect(result.files.map((item) => item.spelled), text).toEqual([...paths])
    }
  })

  test("round 18 non-path expressions stay out of scope", () => {
    for (const text of ["Where-Object { $_.Length }", "Set-Content f -Value $x", "Remove-Item -Path a -Force -Recurse:$false"])
      expect(powershell(text, pwsh()).paths.unreduced, text).toBe(false)
    // A value parameter names no path, but a value Orbit cannot read still leaves the command unvalidatable.
    expect(reasons(powershell("Set-Content f -Value $x", pwsh()))).toEqual(["dynamic"])
  })

  test("PowerShell reader policy covers reading cmdlets and natives", () => {
    const missing = ShellReadOnly.readers().powershell.filter((spec) => {
      if (!spec.reads && !spec.flags.length) return false
      const paths = spec.native
        ? NATIVE_READERS[spec.name]?.map((flag) => flag.toLowerCase().replace(/:$/, ""))
        : READERS[spec.name]?.paths.flatMap((path) => path.toLowerCase().split("|"))
      return !paths || spec.flags.some((flag) => !paths.includes(flag))
    })
    expect(missing).toEqual([])
  })

  test.each([
    "cat a", "type a", "gc a", "cat a -Force", "type a -Force", "gc a -First 5", "/usr/bin/cat a",
    "head a", "grep TOKEN a", "more a", "less a", "file --bogus a", "tree /Z a",
  ])("Linux pwsh reader: %s", (text) => {
    expect(powershell(text, pwshLinux()).paths.files.map(cell)).toContain("read /work/a")
  })

  test.each([
    "cat a -Force", "type a -Force", "findstr /OFF TOKEN a", "findstr.exe TOKEN a", "findstr /G:a x",
    "more.com a", "cat.exe a", "tree /Z a", "file --bogus a",
  ])("Windows PowerShell reader: %s", (text) => {
    for (const ctx of [pwsh(), windows({ shell: "powershell.exe" })])
      expect(powershell(text, ctx).paths.files.map(cell)).toContain("read C:\\work\\a")
  })

  const candidates: [string, string[], string[]][] = [
    ["cat.exe -Path:a", ["a"], []],
    ["type.exe -Path:a", ["a"], []],
    ["gc.exe -Path:a", ["a"], []],
    ["Get-Content other.txt, ('a') -Force", [], ["other.txt", "a"]],
    ["Get-Content other.txt, @('a') -Force", [], ["other.txt", "a"]],
    ["Get-Content -Path:other.txt,('a') -Force", ["other.txt", "a"], []],
    ["Get-Content ('other.txt','a') -Force", [], ["other.txt", "a"]],
    ["Get-Content @('other.txt','a') -Force", [], ["other.txt", "a"]],
    ["Get-Content -Path:('other.txt','a') -Force", ["other.txt", "a"], []],
    ["Get-Content -Path:@('other.txt','a') -Force", ["other.txt", "a"], []],
    ["Get-Content ('a,b', \"c`)\")", [], ["a,b", "c)"]],
    ["Get-Content ('a',$x) -Force", [], []],
    ["Get-Content (,'a') -Force", [], ["a"]],
    ["Get-Content @(,'a') -Force", [], ["a"]],
    ["Get-Content -Path:(,'a') -Force", ["a"], []],
    ["Select-String -Pattern '\\\\d+' -Path ~/a -Exclude x", ["C:\\Users\\u\\a"], ["\\\\d+", "x"]],
    ["Get-Content -PSPath:a,$x,b -Stream ':$DATA'", ["a", "b"], [":$DATA"]],
    ["Get-Content -Force -LiteralPath a,b -Unknown:c,d -Encoding $x", ["a", "b"], ["c", "d"]],
    ["Import-Csv -Path:a -Other:b", ["a"], ["b"]],
    ["Get-AuthenticodeSignature -FilePath a", ["a"], []],
    ["Get-WinEvent -Path a -Bogus b", ["a"], ["b"]],
    ["Test-Json -LiteralPath a", ["a"], []],
    ["Get-ChildItem -Bogus", ["."], []],
    // A path given by name or by position replaces the folder a listing reads by default.
    ["Get-ChildItem -Bogus a", [], ["a"]],
    ["Get-ChildItem -Path:a -Bogus", ["a"], []],
    // Only the word after a named path parameter is certain; the one after it is a guess again.
    ["Get-Content -Bogus -Path a b", ["a"], ["b"]],
  ]
  test.each(candidates)("PowerShell fallback keeps named paths distinct from guesses: %s", (text, exact, guesses) => {
    const reads = powershell(text, pwsh()).paths.files.filter((item) => item.role === "read")
    expect(reads.filter((item) => !item.guess).map((item) => item.spelled)).toEqual(exact)
    expect(reads.filter((item) => item.guess).map((item) => item.spelled)).toEqual(guesses)
  })

  test("PowerShell keeps unary comma expressions as one-element arrays", () => {
    for (const text of ["Get-Content (,'a') -Force", "Get-Content @(,'a') -Force", "Get-Content -Path:(,'a') -Force"]) {
      const arg = powershell(text, pwsh()).commands[0].source!.arguments[0]
      expect((arg.bound ?? arg).kind).toBe("ArrayLiteralAst")
    }
  })

  test.each([
    ["findstr /OFF /G:a x", "/G:a"],
    ["findstr /F:a x", "/F:a"],
    ["findstr /OFF '/D:b;a' x", "/D:b;a"],
    ["grep --file=a", "--file=a"],
    ["grep -fa", "-fa"],
    ["grep -rfa x", "-rfa"],
    ["grep -f:a", "-f:a"],
    ["grep -f:b,('a')", "b"],
    ["grep b,('a')", "b"],
  ])("native PowerShell guesses include words and option values: %s", (text, word) => {
    const guesses = powershell(text, pwsh()).paths.files.filter((item) => item.role === "read" && item.guess)
    expect(guesses.map((item) => item.spelled)).toContain(word)
    expect(guesses.map(cell)).toContain("read C:\\work\\a")
  })

  // A colon-bound value that is not a constant gives no word, so the option's own text is not guessed either.
  // Mutation (test gate, 16 Dec): the option text kept whatever its bound value.
  test("native PowerShell guesses nothing from an option bound to a variable", () => {
    const guesses = powershell("grep -f:$x a", pwsh()).paths.files.filter((item) => item.role === "read" && item.guess)
    expect(guesses.map((item) => item.spelled)).toEqual(["a"])
  })

  test("bound array paths reach the cmdlet binder without becoming auto-allowable", () => {
    const result = powershell("Copy-Item -Path:('other.txt','a') -Destination b", pwsh())
    expect(reasons(result)).toContain("array")
    expect(files(result)).toContain("source C:\\work\\a")
  })

  type Row = [text: string, windows: string[], linux: string[], reasons?: { windows?: string[]; linux?: string[] }]
  const rows: Row[] = [
    ["Remove-Item -Path a -Recurse", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["ri a", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["del a", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["Remove-Item -LiteralPath:'a b'", ["remove C:\\work\\a b"], ["remove /work/a b"]],
    ["Remove-Item \u2013Path a", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["Remove-Item -Lit a", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["Remove-Item -ErrorAction SilentlyContinue x", ["remove C:\\work\\x"], ["remove /work/x"]],
    ["Remove-Item -Path a -Force -Recurse:$false", ["remove C:\\work\\a"], ["remove /work/a"]],
    ["Copy-Item a b", ["source C:\\work\\a", "write C:\\work\\b"], ["source /work/a", "write /work/b"]],
    ["Copy-Item -Destination b a", ["write C:\\work\\b", "source C:\\work\\a"], ["write /work/b", "source /work/a"]],
    ["Move-Item a b", ["remove C:\\work\\a", "write C:\\work\\b"], ["remove /work/a", "write /work/b"]],
    ["New-Item -ItemType Directory build", ["create C:\\work\\build"], ["create /work/build"]],
    ["New-Item -Path d -Name f", ["create C:\\work\\d", "create C:\\work\\f", "create C:\\work\\d\\f"], ["create /work/d", "create /work/f", "create /work/d/f"]],
    ["Rename-Item a b", ["remove C:\\work\\a", "write C:\\work\\b"], ["remove /work/a", "write /work/b"]],
    ["Set-Content f 'x'", ["write C:\\work\\f"], ["write /work/f"]],
    ["Add-Content -Path f -Value x", ["write C:\\work\\f"], ["write /work/f"]],
    ["Clear-Content f", ["write C:\\work\\f"], ["write /work/f"]],
    ["Out-File o", ["write C:\\work\\o"], ["write /work/o"]],
    ["Out-File -FilePath o", ["write C:\\work\\o"], ["write /work/o"]],
    ["Export-Csv -Path c.csv", ["write C:\\work\\c.csv"], ["write /work/c.csv"]],
    ["epcsv c.csv", ["write C:\\work\\c.csv"], ["write /work/c.csv"]],
    ["Invoke-WebRequest https://h -OutFile o", ["write C:\\work\\o"], ["write /work/o"]],
    ["iwr https://h", [], []],
    ["Set-Content f x -Stream s", ["write C:\\work\\f [stream]"], ["write /work/f [stream]"]],
    // The edition decides what a short name means.
    ["rm a", ["remove C:\\work\\a"], [], { linux: ["native"] }],
    ["mkdir build", ["create C:\\work\\build"], [], { linux: ["native"] }],
    ["md build", ["create C:\\work\\build"], [], { linux: ["native"] }],
    ["tee t", ["write C:\\work\\t"], [], { linux: ["native"] }],
    ["mv a b", ["remove C:\\work\\a", "write C:\\work\\b"], [], { linux: ["native"] }],
    ["touch x", [], [], { windows: ["native"], linux: ["native"] }],
    ["sc f x", [], []],
    // A value that is not a constant, an unknown or ambiguous parameter, an array.
    ["Remove-Item -P a", ["remove C:\\work\\a"], ["remove /work/a"], { windows: ["parameter"], linux: ["parameter"] }],
    ["Remove-Item -Frobnicate a", ["remove C:\\work\\a"], ["remove /work/a"], { windows: ["parameter"], linux: ["parameter"] }],
    ["Remove-Item a,b", ["remove C:\\work\\a", "remove C:\\work\\b"], ["remove /work/a", "remove /work/b"], { windows: ["array"], linux: ["array"] }],
    ["Remove-Item -Path:$x", ["remove $x (dynamic)"], ["remove $x (dynamic)"], { windows: ["dynamic"], linux: ["dynamic"] }],
    ["Remove-Item $x", ["remove $x (dynamic)"], ["remove $x (dynamic)"], { windows: ["dynamic"], linux: ["dynamic"] }],
    ["Remove-Item $HOME\\x", ["remove $HOME\\x (dynamic)"], ["remove $HOME/x (dynamic)"], { windows: ["dynamic"], linux: ["dynamic"] }],
    ["New-Item -Name ..\\x", [], [], { windows: ["leaf", "no-path"], linux: ["leaf", "no-path"] }],
    ["'a' | Remove-Item", [], [], { windows: ["pipeline"], linux: ["pipeline"] }],
    ["'x' | Tee-Object -FilePath t", ["write C:\\work\\t"], ["write /work/t"], { windows: ["pipeline"], linux: ["pipeline"] }],
    ["Get-ChildItem *.log | Remove-Item", [], [], { windows: ["no-path"], linux: ["no-path"] }],
    ["Remove-Item", [], [], { windows: ["no-path"], linux: ["no-path"] }],
    ["Remove-Item -Path", [], [], { windows: ["parameter", "no-path"], linux: ["parameter", "no-path"] }],
  ]
  test.each(rows.map((row) => ({ text: row[0], onWindows: row[1], onLinux: row[2], why: row[3] })))("$text", ({ text, onWindows, onLinux, why }) => {
    const w = powershell(text, pwsh())
    const l = powershell(text, pwshLinux())
    expect(files(w)).toEqual(onWindows)
    expect(files(l)).toEqual(onLinux)
    expect(reasons(w)).toEqual(why?.windows ?? [])
    expect(reasons(l)).toEqual(why?.linux ?? [])
  })

  test("links are noticed by item type, abbreviated or colon-bound", () => {
    for (const text of ["New-Item -ItemType SymbolicLink -Path l -Value /etc", "New-Item -it:Junction -Path j -Value x"]) {
      expect(powershell(text, pwsh()).paths.links).toBe(true)
      expect(powershell(text, pwshLinux()).paths.links).toBe(true)
    }
    expect(powershell("New-Item -ItemType Directory build", pwsh()).paths.links).toBe(false)
  })

  test("a backtick argument is dynamic, like a backtick redirect", () => {
    expect(files(powershell("Remove-Item a`b", pwsh()))[0]).toContain("(dynamic)")
  })

  test("a backtick in a path flags it", () => {
    expect(files(powershell("Remove-Item a`b", pwsh()))[0]).toContain("[escape]")
  })

  test("a path of the cmdlet's own -Stream is an alternate stream whatever the platform", () => {
    expect(powershell("Set-Content f x -Stream s", pwshLinux()).paths.files[0].flags).toContain("stream")
  })
})

describe("PowerShell redirects", () => {
  const rows: Case[] = [
    ["Get-Date > out.txt", ["write< C:\\work\\out.txt"]],
    ["'x' > f", ["write< C:\\work\\f"]],
    ["Get-Date *> log", ["write< C:\\work\\log"]],
    ['Get-Date > "a b"', ["write< C:\\work\\a b"]],
    ["Get-Date > $null", []],
    ["Get-Date 2>&1", []],
    ["Get-Date > a`b", ["write< a� [escape] (dynamic)"]],
    ["Get-Date > $p", ["write< $p (dynamic)"]],
    ["if ($true) { Get-Date > inner }", ["write< C:\\work\\inner"]],
    ["if ($true) { Remove-Item inner }", ["remove C:\\work\\inner"]],
  ]
  test.each(rows)("%s", (text, expected) => {
    expect(files(powershell(text, pwsh()))).toEqual(expected)
  })

  test("the null device on a POSIX host is not a write", () => {
    expect(files(powershell("Get-Date > /dev/null", pwshLinux()))).toEqual([])
  })
})

describe("PowerShell forms", () => {
  const rows: [string, string[], string[]][] = [
    ["Remove-Item ~/x", ["remove C:\\Users\\u\\x"], ["remove /home/u/x"]],
    ["Remove-Item ~root/x", ["remove ~root/x [expansion] (dynamic)"], ["remove ~root/x [expansion] (dynamic)"]],
    ["Remove-Item env:FOO", ["remove env:FOO [provider] (dynamic)"], ["remove env:FOO [provider] (dynamic)"]],
    ["Remove-Item HKCU:\\x", ["remove HKCU:\\x [provider] (dynamic)"], ["remove HKCU:/x [provider] (dynamic)"]],
    ["Remove-Item FileSystem::C:\\x", ["remove FileSystem::C:\\x [provider] (dynamic)"], ["remove FileSystem::C:/x [provider] (dynamic)"]],
    ["Remove-Item Z:/x", ["remove Z:\\x"], ["remove Z:/x [provider] (dynamic)"]],
    ["Remove-Item C:x", ["remove C:x [drive-relative] (dynamic)"], ["remove C:x [provider] (dynamic)"]],
    ["Remove-Item a\\..\\..\\x", ["remove C:\\x"], ["remove /x"]],
    ["Remove-Item //srv/share/x", ["remove //srv/share/x [share]"], ["remove //srv/share/x [share]"]],
    ["Remove-Item \\\\srv\\share\\x", ["remove \\\\srv\\share\\x [share]"], ["remove //srv/share/x [share]"]],
    ["Remove-Item \\\\?\\C:\\x", ["remove C:\\x"], ["remove //?/C:/x [device,share]"]],
    ["Remove-Item 'f.txt:s'", ["remove C:\\work\\f.txt:s [stream]"], ["remove /work/f.txt:s"]],
    ["Remove-Item PROGRA~1\\x", ["remove C:\\work\\PROGRA~1\\x [short-name]"], ["remove /work/PROGRA~1/x"]],
    ["Remove-Item 'x. '", ["remove C:\\work\\x [trailing]"], ["remove /work/x. "]],
    ["Remove-Item .../x", ["remove C:\\work\\...\\x [dots]"], ["remove /work/.../x"]],
    ["Remove-Item *.log", ["remove C:\\work (glob)"], ["remove /work (glob)"]],
  ]
  test.each(rows)("%s", (text, onWindows, onLinux) => {
    expect(files(powershell(text, pwsh()))).toEqual(onWindows)
    expect(files(powershell(text, pwshLinux()))).toEqual(onLinux)
  })

  test("a read glob is reported with its folder", () => {
    for (const ctx of [pwsh(), pwshLinux()]) {
      const item = powershell("Get-Content *.txt", ctx).paths.files[0]
      expect([item.role, item.form, item.prefix]).toEqual(["read", "glob", "."])
    }
  })
})

// PowerShell opens a path as Windows does, so a Git Bash, WSL or Cygwin drive spelling is a folder on the current drive.
describe("PowerShell drive spellings", () => {
  const win51 = windows({ shell: "C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" })
  test.each([
    ["Remove-Item /c/work/x", "remove C:\\c\\work\\x", "remove /c/work/x"],
    ["Remove-Item /x", "remove C:\\x", "remove /x"],
    ["Remove-Item /mnt/c/x", "remove C:\\mnt\\c\\x", "remove /mnt/c/x"],
    ["Remove-Item /cygdrive/d/x", "remove C:\\cygdrive\\d\\x", "remove /cygdrive/d/x"],
  ])("%s", (text, onWindows, onLinux) => {
    expect(files(powershell(text, pwsh()))).toEqual([onWindows])
    expect(files(powershell(text, win51))).toEqual([onWindows])
    expect(files(powershell(text, pwshLinux()))).toEqual([onLinux])
  })

  test("the same spellings in Git Bash are the drive's folders", () => {
    expect(files(bash("rm /c/work/x", windows()))).toEqual(["remove C:\\work\\x"])
  })

  test("an alias that only Windows PowerShell 5.1 defines binds there", () => {
    expect(files(powershell("sc f x", win51))).toEqual(["write C:\\work\\f"])
  })
})

// A named -LiteralPath fills the slot of the first bare argument, so that argument is the next parameter.
describe("PowerShell positional binding beside a named path", () => {
  test.each([
    ["Copy-Item -LiteralPath a b", ["source C:\\work\\a", "write C:\\work\\b"]],
    ["Copy-Item -LP a b", ["source C:\\work\\a", "write C:\\work\\b"]],
    ["Rename-Item -LiteralPath C:\\dir\\a b", ["remove C:\\dir\\a", "write C:\\dir\\b"]],
    ["Set-Content -LiteralPath f '/etc/x'", ["write C:\\work\\f"]],
    ["Out-File -LiteralPath o x", ["write C:\\work\\o"]],
  ])("%s", (text, expected) => {
    expect(files(powershell(text, pwsh()))).toEqual(expected)
  })
})

describe("PowerShell directory changes", () => {
  test.each([
    ["Set-Location sub; Remove-Item x", 1, ["remove C:\\work\\x|C:\\work\\sub\\x"]],
    ["Set-Location sub", 0, []],
    ["Set-Location .; Remove-Item x", 1, ["remove C:\\work\\x"]],
    // A stack name alone chooses the stack; the location stays.
    ["Set-Location -StackName s; Remove-Item x", 1, ["remove C:\\work\\x"]],
    ["Set-Location $d; Remove-Item x", 1, ["remove x [directory] (dynamic)"]],
    ["Pop-Location; Remove-Item x", 1, ["remove x [directory] (dynamic)"]],
  ] as const)("%s", (text, count, expected) => {
    const result = powershell(text, pwsh())
    expect(result.paths.directoryChanges).toBe(count)
    expect(files(result)).toEqual([...expected])
  })

  test("a drive mapped by New-PSDrive leads anywhere", () => {
    const text = "New-PSDrive -Name p -PSProvider FileSystem -Root /etc; Remove-Item p:/x"
    for (const ctx of [pwsh(), pwshLinux()]) {
      const result = powershell(text, ctx)
      expect(result.paths.directoryChanges).toBe(1)
      expect(files(result)).toEqual(["remove p:/x [provider] (dynamic)"])
    }
  })
})

describe("fileEdit in PowerShell", () => {
  const yes = [
    "Set-Content f 'x'",
    "Remove-Item build -Recurse",
    "Clear-Content f",
    "del a",
  ]
  test.each(yes)("%s", (text) => expect(powershell(text, pwsh()).paths.fileEdit).toBe(true))

  const no = [
    // Only the four cmdlets: a pipeline that mixes in any other command, read-only or not, asks.
    "Set-Content f x | Out-Null",
    "Get-ChildItem; Remove-Item x",
    "Remove-Item x; Get-Date",
    "New-Item -ItemType Directory build",
    "Copy-Item a b",
    "Move-Item a b",
    "Set-Content f x > log",
    "Set-Location d; Set-Content f x",
    "Remove-Item $x",
    ".\\Remove-Item f",
    "New-Item -ItemType SymbolicLink -Path l -Value x; Set-Content l\\f y",
    "Set-Content f x -Stream s",
    "Remove-Item -Path a -Force -Recurse:$false",
    "Remove-Item *.log",
    "Remove-Item a,b",
    "Remove-Item -P a",
    "'a' | Remove-Item",
    "Remove-Item a`b",
    "if ($true) { Remove-Item inner }",
  ]
  test.each(no)("%s", (text) => expect(powershell(text, pwsh()).paths.fileEdit).toBe(false))

  test("a content edit is not a candidate where the name is a native program", () => {
    expect(powershell("rm a", pwshLinux()).paths.fileEdit).toBe(false)
    expect(powershell("rm a", pwsh()).paths.fileEdit).toBe(true)
  })
})

describe("the cmdlet table against recorded hosts", () => {
  const hosts = [
    ["Windows PowerShell 5.1", win51],
    ["pwsh 7 on Linux", linux7],
  ] as const
  const common = new Set(
    "Verbose Debug ErrorAction WarningAction InformationAction ErrorVariable WarningVariable InformationVariable OutVariable OutBuffer PipelineVariable ProgressAction WhatIf Confirm UseTransaction".split(" "),
  )
  const table = CMDLETS
  const spellings = (text: string) => text.split(" ").filter(Boolean).map((item) => item.split("|").map((name) => name.toLowerCase()))
  function describeCmdlet(entry: Entry) {
    const paths = entry.paths.map((item) => item.slice(0, item.lastIndexOf(" ")).toLowerCase().split("|"))
    const leaf = (entry.leaf ?? []).map((item) => item.toLowerCase().split("|"))
    const sibling = (entry.sibling ?? []).map((item) => item.toLowerCase().split("|"))
    const switches = spellings(entry.switches)
    const values = spellings(entry.values)
    return { all: [...paths, ...leaf, ...sibling, ...switches, ...values], switches, positional: entry.positional.map((item) => item.toLowerCase()) }
  }

  test("every cmdlet of the table is in the table module, and every table entry is recorded", () => {
    expect(Object.keys(table).sort()).toEqual(ShellPaths.cmdletNames().sort())
    for (const [, host] of hosts) expect(host.cmdlets.map((item) => item.cmdlet.toLowerCase()).sort()).toEqual(ShellPaths.cmdletNames().sort())
  })

  describe.each(hosts)("%s", (_label, host) => {
    test("every recorded parameter is in the table with the same kind, and every alias is known", () => {
      const missing = host.cmdlets.flatMap((cmdlet) => {
        const mine = describeCmdlet(table[cmdlet.cmdlet.toLowerCase()])
        return cmdlet.parameters
          .filter((param) => !common.has(param.name))
          .flatMap((param) => {
            const group = mine.all.find((names) => names[0] === param.name.toLowerCase() || names.includes(param.name.toLowerCase()))
            if (!group) return [`${cmdlet.cmdlet} -${param.name}`]
            const alias = param.aliases.filter((name) => !group.includes(name.toLowerCase()))
            if (alias.length > 0) return [`${cmdlet.cmdlet} -${param.name} aliases ${alias}`]
            const isSwitch = mine.switches.some((names) => names[0] === group[0])
            return isSwitch === param.switch ? [] : [`${cmdlet.cmdlet} -${param.name} switch ${param.switch}`]
          })
      })
      expect(missing).toEqual([])
    })

    test("positional parameters bind in the recorded order", () => {
      const wrong = host.cmdlets.flatMap((cmdlet) => {
        const mine = describeCmdlet(table[cmdlet.cmdlet.toLowerCase()]).positional
        const recorded = cmdlet.parameters
          .filter((param) => param.positions.length > 0 && !common.has(param.name))
          .sort((a, b) => Math.min(...a.positions) - Math.min(...b.positions))
          .map((param) => param.name.toLowerCase())
        // A host may lack a parameter that another has; its own positions must be an ordered subsequence of the table.
        let at = 0
        const ordered = recorded.every((name) => {
          at = mine.indexOf(name, at) + 1
          return at > 0
        })
        return ordered ? [] : [`${cmdlet.cmdlet}: table ${mine}, host ${recorded}`]
      })
      expect(wrong).toEqual([])
    })
  })

  test("mkdir is a function on Windows and a program on Linux, which is how the analysis treats it", () => {
    expect(win51.kinds.find((item) => item.name === "mkdir")?.type).toBe("Function")
    expect(linux7.kinds.find((item) => item.name === "mkdir")?.type).toBe("Application")
    expect(files(powershell("mkdir build", pwsh()))).toEqual(["create C:\\work\\build"])
    expect(reasons(powershell("mkdir build", pwshLinux()))).toEqual(["native"])
  })
})

describe("the module is pure", () => {
  const texts = ["rm -rf a b", "cp ~/k ./k", "cd sub && rm x", "echo a > f", "rm '\\\\srv\\share\\x'", "rm 'f.txt:s'", "mv -t d a"]
  const snapshot = () => [
    ...texts.flatMap((text) => [bash(text, linux()).paths, bash(text, windows()).paths]),
    ...pathCases.flatMap((text) => [powershell(text, pwsh()).paths, powershell(text, pwshLinux()).paths]),
  ]

  test("the answers do not depend on the host's platform", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!
    const baseline = JSON.stringify(snapshot())
    try {
      for (const other of ["linux", "win32", "darwin"]) {
        Object.defineProperty(process, "platform", { ...real, value: other })
        expect(JSON.stringify(snapshot())).toBe(baseline)
      }
    } finally {
      Object.defineProperty(process, "platform", real)
    }
  })

  test("the source never reads the platform or the disk", () => {
    const lines = fs.readFileSync(path.join(import.meta.dir, "../../src/shell/paths.ts"), "utf8").split("\n")
    const source = lines.filter((line) => !line.trimStart().startsWith("//")).join("\n")
    expect(source).not.toMatch(/process\.platform|node:fs|from "fs"|realpath|existsSync/)
  })

  test("a reason is a fixed code, whatever the command says", () => {
    const hostile = ["rm --\u001b]0;pwned\u0007 x", "mv -\u009b31m a b", "cp --evil\u202e a b"]
    const results = [
      ...[...hostile, ...texts].map((text) => bash(text)),
      ...pathCases.flatMap((text) => [powershell(text, pwsh()), powershell(text, pwshLinux())]),
    ]
    const codes = new Set(results.flatMap((result) => result.paths.unvalidatable.map((item) => item.reason)))
    expect([...codes].every((code) => /^[a-z-]+$/.test(code))).toBe(true)
    expect(codes.size).toBeGreaterThan(5)
  })

  test("every path case parses on both hosts", () => {
    for (const text of pathCases) {
      expect(powershell(text, pwsh()).opaque).toBeUndefined()
      expect(powershell(text, pwshLinux()).opaque).toBeUndefined()
    }
  })
})

// permissions-3a-p2, the coordinator's decision of 12 Dec (classes 3 and 4): every spelling of a folder change moves the
// folders later words are placed from, a script a command starts begins in the folders of that command, and a change the
// text cannot place leaves later relative words unknown. Mutations: `folderChange` without `builtin` and `command` (their
// rows keep only `/work/x`); `eval` not taken as a change (its rows are placed from `/work`); `nest` without `start` (the
// nested rows are placed from `/work` alone); `ctx.folder` not read (the `$d` row stays dynamic).
describe("folder changes: every spelling, and the scripts a command starts", () => {
  test.each([
    ["builtin cd sub; rm x", ["remove /work/x|/work/sub/x"]],
    ["command cd sub; rm x", ["remove /work/x|/work/sub/x"]],
    ["command -p cd sub; rm x", ["remove /work/x|/work/sub/x"]],
    ["builtin pushd sub; rm x", ["remove /work/x|/work/sub/x"]],
    // `command -v` only looks the name up.
    ["command -v cd; rm x", ["remove /work/x"]],
    ["eval cd sub; rm x", ["remove x [directory] (dynamic)"]],
    ["eval 'cd sub'; rm x", ["remove x [directory] (dynamic)"]],
    ["eval echo hi; rm x", ["remove /work/x"]],
  ])("%s", (text, expected) => {
    expect(files(bash(text))).toEqual(expected)
  })

  test.each([
    ["bash -c 'rm x'", ["remove /work/x"]],
    ["cd sub && bash -c 'rm x'", ["remove /work/x|/work/sub/x"]],
    ["cd sub; sh -c 'rm x'", ["remove /work/x|/work/sub/x"]],
    ["pushd sub && zsh -c 'rm x'", ["remove /work/x|/work/sub/x"]],
    ["builtin cd sub && dash -c 'rm x'", ["remove /work/x|/work/sub/x"]],
    ["popd; bash -c 'rm x'", ["remove x [directory] (dynamic)"]],
  ])("%s", (text, expected) => {
    expect(nest(bash(text), linux()).nested?.map((item) => files(item.analysis))).toEqual([expected])
  })

  test("a script two levels down starts where the level above it is", () => {
    const result = nest(bash("cd a && bash -c \"cd b && sh -c 'rm x'\""), linux())
    const deepest = result.nested?.[0]?.analysis.nested?.[0]?.analysis
    expect(deepest ? files(deepest) : undefined).toEqual(["remove /work/x|/work/a/x|/work/b/x|/work/a/b/x"])
  })

  test("a location that a variable the shell defines for folders names moves the folders", () => {
    const folder = (text: string) => (text === "$d" ? "C:\\elsewhere" : undefined)
    expect(files(powershell("Set-Location $d; Remove-Item x", pwsh({ folder })))).toEqual([
      "remove C:\\work\\x|C:\\elsewhere\\x",
    ])
  })
})
