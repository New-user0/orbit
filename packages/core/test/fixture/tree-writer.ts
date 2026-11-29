import fs from "node:fs"
import path from "node:path"

// Run by test/filesystem/directory-watch.test.ts as a process of its own: `count` files in two folders below the folder.
const [directory, count] = [process.argv[2]!, Number(process.argv[3])]
for (let folder = 0; folder < 2; folder++) fs.mkdirSync(path.join(directory, `d${folder}`), { recursive: true })
for (let index = 0; index < count; index++) fs.writeFileSync(path.join(directory, `d${index % 2}`, `f${index}.txt`), "x")
