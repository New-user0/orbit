// Says it has started, then never answers: only the deadline ends the wait, and only terminate() can stop it.
postMessage("started")
while (true) {}
