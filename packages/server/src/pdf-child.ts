// The PDF child as the CLI's entry reaches it: a compiled binary reads a PDF by starting itself again with
// ORBIT_PDF_CHILD set, and its entry dispatches here before anything else runs (packages/cli/src/index.ts).
export { runIfChild } from "@orbit/core/tool/pdf-child"
