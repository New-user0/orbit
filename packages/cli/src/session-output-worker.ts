// The structured-output Worker as an entry of the compiled binary (script/build.ts), so the binary starts it from the
// files it embeds and never looks it up in the folder it runs in. SessionOutput starts it by this name.
import "@orbit/core/session/output-worker"
