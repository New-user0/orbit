import { setDefaultTimeout } from "bun:test"
import { stallLimit } from "../fixture/runner-stall"
import { describeSpellingTable } from "./spelling-table"

// permissions-3a-p2 (§4.1, §5 test 11): slice 4 of the spelling table (`spelling-table.ts`).

// Each test starts a server over a new git repository and makes several steps: its slowest row took 49.57 s on Windows.
setDefaultTimeout(stallLimit(49.57))

describeSpellingTable(3, 4)
