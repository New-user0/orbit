import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { CLI_STALL_LIMIT } from "../../core/test/fixture/runner-stall"

// Class 10 (the FU-M3-370 class). `orb.cjs` is what npm installs as `orb`, and it runs under Node in the folder `orb` was
// typed in, before any trust decision. Off Windows it asks `ldd` (Linux) or `sysctl` (x64 macOS) which build to start. A
// bare name is looked up on PATH as it is, and a relative entry of it (`bin`, as `node_modules/.bin` often is) resolves
// against that folder, so a clone that ships `bin/ldd` ran it. The launcher looks on the absolute entries of PATH only.
// The test puts a program of that name on a relative entry, in the clone, and one on an absolute entry after it, the
// control: the absolute one runs and the clone's never does. Two absolute entries ahead of it hold a file of that name
// that is not executable and a folder of that name, which the launcher passes over. Mutation: dropping the
// `path.isAbsolute` skip in `onPath` of `orb.cjs`, or starting the bare name again, runs the clone's program; dropping its
// `X_OK` or `isFile` check picks the file or the folder, which fails to start, so the absolute program never runs.
const program =
  process.platform === "linux" ? "ldd" : process.platform === "darwin" && process.arch === "x64" ? "sysctl" : ""

test.skipIf(!program)(
  `the launcher that npm installs starts ${program || "its probe"} from an absolute PATH entry, never from a relative one`,
  async () => {
    await using root = await tmpdir()
    const clone = path.join(root.path, "clone")
    const bin = path.join(root.path, "bin")
    const marker = (folder: string) => path.join(folder, "ran.txt")
    for (const folder of [path.join(clone, "bin"), bin]) {
      const file = path.join(folder, program)
      await Bun.write(file, `#!/bin/sh\necho ran >> '${marker(folder)}'\n`)
      await fs.chmod(file, 0o755)
    }
    const unexecutable = path.join(root.path, "unexecutable")
    await Bun.write(path.join(unexecutable, program), `#!/bin/sh\necho ran >> '${marker(unexecutable)}'\n`)
    await fs.chmod(path.join(unexecutable, program), 0o644)
    const folder = path.join(root.path, "folder")
    await fs.mkdir(path.join(folder, program), { recursive: true })

    const child = Bun.spawn([Bun.which("node") ?? process.execPath, path.join(import.meta.dir, "../bin/orb.cjs")], {
      cwd: clone,
      // The launcher ends by starting this program, which is the one that a real install would start.
      env: {
        ...process.env,
        PATH: ["bin", unexecutable, folder, bin, process.env.PATH].join(path.delimiter),
        ORBIT_BIN_PATH: "/usr/bin/true",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stderr, , code] = await Promise.all([
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
      child.exited,
    ])

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(await Bun.file(marker(path.join(clone, "bin"))).exists()).toBe(false)
    expect(await Bun.file(marker(unexecutable)).exists()).toBe(false)
    expect(await Bun.file(marker(bin)).text()).toBe("ran\n")
  },
  CLI_STALL_LIMIT,
)

// The same launcher when the only entry of PATH that holds the program is the clone's relative one: it finds none, starts
// nothing, and still starts the build, as it does on a system without the program. (Starting the bare name again runs the
// clone's program; dropping the check that none was found throws inside the same `try`, so it changes nothing.)
test.skipIf(!program)(
  `the launcher that npm installs starts no ${program || "probe"} when only a relative PATH entry holds one`,
  async () => {
    await using root = await tmpdir()
    const clone = path.join(root.path, "clone")
    const file = path.join(clone, "bin", program)
    await Bun.write(file, `#!/bin/sh\necho ran >> '${path.join(clone, "ran.txt")}'\n`)
    await fs.chmod(file, 0o755)

    const child = Bun.spawn([Bun.which("node") ?? process.execPath, path.join(import.meta.dir, "../bin/orb.cjs")], {
      cwd: clone,
      env: { ...process.env, PATH: "bin", ORBIT_BIN_PATH: "/usr/bin/true" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stderr, , code] = await Promise.all([
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
      child.exited,
    ])

    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(await Bun.file(path.join(clone, "ran.txt")).exists()).toBe(false)
  },
  CLI_STALL_LIMIT,
)
