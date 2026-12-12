import { setDefaultTimeout } from "bun:test"
import { stallLimit } from "../fixture/runner-stall"
import { describeSpellingTable } from "./spelling-table"

// permissions-3a-p2 (§4.1, §5 test 11): slice 3 of the spelling table (`spelling-table.ts`).

// Each test starts a server over a new git repository and makes several steps: its slowest row took 45.18 s on Windows.
setDefaultTimeout(stallLimit(45.18))

describeSpellingTable(2, 4)
