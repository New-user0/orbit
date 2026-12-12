// Stands in for the structured-output Worker (src/session/output-worker.ts) with a reply that does not decode: it says it
// has started, then posts failures that are not a list. The shipped Worker never answers so, so only this fixture can.
postMessage("started")
postMessage({ failures: "none" })
