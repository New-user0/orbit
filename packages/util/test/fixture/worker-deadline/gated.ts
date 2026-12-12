// Says it has started, and then answers, each only once the test opens its gate: slot 0 of the shared `gate` it is sent
// for the start, slot 1 for the answer. The test moves the clock between the two, so neither wait depends on real time.
addEventListener("message", (event) => {
  const gate: Int32Array = (event as MessageEvent<{ readonly gate: Int32Array }>).data.gate
  Atomics.wait(gate, 0, 0)
  postMessage("started")
  Atomics.wait(gate, 1, 0)
  postMessage({ failures: [] })
})
