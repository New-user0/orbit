// The control of worker-deadline.test.ts: the start notice, then a reply that decodes. It reads nothing it is sent, and
// it stays alive once it has answered, so only the helper's release can stop it.
postMessage("started")
postMessage({ failures: [] })
setInterval(() => undefined, 1_000)
