// Answers with a reply that does not decode (R15), then stays alive, so only the helper's release can stop it.
postMessage({})
setInterval(() => undefined, 1_000)
