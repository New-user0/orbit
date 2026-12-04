// Resolves the shell for each row the way a session's terminal and shell tool do, in a process of its own, so that its
// working folder is one the test chose without the test process changing folder (files share a worker). Each row names
// the configured shell, the SHELL variable and the Git Bash path; the answers are printed as one JSON array.
import { ShellSelect } from "@orbit/core/shell/select"

type Row = { readonly config?: string; readonly shell?: string; readonly gitbash?: string }

const rows = JSON.parse(process.argv[2] ?? "[]") as ReadonlyArray<Row>
const answers = rows.map((row) => {
  if (row.shell === undefined) delete process.env.SHELL
  else process.env.SHELL = row.shell
  ShellSelect.resolve.reset()
  return ShellSelect.resolve({ priority: "config" }, row.config, { gitbash: row.gitbash })
})
process.stdout.write(JSON.stringify(answers) + "\n")
