import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { runNonInteractive, type RunCommandInput } from "../../src/run/run"

// clients-ux-26 part 3 (D12): `--fallback-model` that names the model of `--model` is refused before anything is sent,
// and `--fallback-model default` names the configured default model. These run `orb run` in process against a stub
// server that answers only the default model, so a refusal is shown to send nothing else; `cli/test/limits.test.ts`
// pins the same flags end to end through the spawned `orb -p` and `orb run`.

let configured: { providerID: string; id: string } | undefined
const asked: string[] = []
const stub = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const url = new URL(request.url)
    asked.push(`${request.method} ${url.pathname}`)
    if (url.pathname === "/api/model/default")
      return Response.json({
        location: { directory: "/repo", project: { id: "proj_1", directory: "/repo" } },
        data: configured ? { ...configured, name: configured.id, cost: [] } : null,
      })
    return new Response(null, { status: 500 })
  },
})
const endpoint = { url: `http://127.0.0.1:${stub.port}` }

afterAll(() => stub.stop(true))
afterEach(() => {
  asked.length = 0
  configured = undefined
})

// The fallback is compared by provider and model: a variant of the same model is still the model that is overloaded.
// Mutation: drop the check, or compare the variant too.
test.each([
  ["the same reference", "ollama/llama3", "ollama/llama3"],
  ["another variant of it", "ollama/llama3#fast", "ollama/llama3#slow"],
])("a fallback that is %s as --model is refused before any request", async (_name, model, fallback) => {
  for (const format of ["default", "result"] as const) {
    const run = await capture({ format, model, fallbackModel: fallback })
    expect(run.exitCode).toBe(1)
    expect(`${run.stdout}${run.stderr}`).toContain("--fallback-model names the same model as --model (ollama/llama3)")
  }
  expect(asked).toEqual([])
})

// Control: another model of the same provider, or a model of the same name at another provider, is a fallback, so the
// run gets past the check and goes on to the server (which this stub refuses). Mutation: compare the provider alone, or
// the model alone.
test.each([
  ["another model of the same provider", "ollama/other"],
  ["the same model name at another provider", "lmstudio/llama3"],
])("a fallback that is %s is not refused", async (_name, fallback) => {
  const run = await capture({ format: "result", model: "ollama/llama3", fallbackModel: fallback })
  expect(`${run.stdout}${run.stderr}`).not.toContain("--fallback-model names the same model")
  expect(asked.length).toBeGreaterThan(0)
})

// `default` is resolved through the server's default model, and then checked like any other fallback. Mutation: pass
// `default` through as a model name, which parses as no model at all.
test("--fallback-model default is the configured default model", async () => {
  configured = { providerID: "ollama", id: "llama3" }
  const run = await capture({ format: "result", model: "ollama/llama3", fallbackModel: "default" })
  expect(run.exitCode).toBe(1)
  expect(JSON.parse(run.stdout)).toMatchObject({
    is_error: true,
    error: "--fallback-model names the same model as --model (ollama/llama3); choose a different fallback model",
  })
  expect(asked).toEqual(["GET /api/model/default"])
})

// Class 7: with no default model configured, `default` names nothing, and the run says so instead of running without a
// fallback. Mutation: go on with no fallback.
test("--fallback-model default with no default model is refused", async () => {
  const run = await capture({ format: "result", model: "ollama/llama3", fallbackModel: "default" })
  expect(run.exitCode).toBe(1)
  expect(JSON.parse(run.stdout)).toMatchObject({
    is_error: true,
    error: "--fallback-model default names the configured default model, and none is configured",
  })
  expect(asked).toEqual(["GET /api/model/default"])
})

async function capture(input: Partial<RunCommandInput> & Pick<RunCommandInput, "format">) {
  const stdout: string[] = []
  const stderr: string[] = []
  const exitCode = process.exitCode
  const isTTY = process.stdin.isTTY
  // A terminal on standard input means the run reads no piped message.
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true, writable: true })
  const stdoutWrite = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk))
    return true
  })
  const stderrWrite = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk))
    return true
  })
  process.exitCode = 0
  try {
    await runNonInteractive({ server: { endpoint }, message: ["hello"], file: [], ...input } as RunCommandInput)
    return { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: process.exitCode }
  } finally {
    process.exitCode = exitCode ?? 0
    Object.defineProperty(process.stdin, "isTTY", { value: isTTY, configurable: true, writable: true })
    stdoutWrite.mockRestore()
    stderrWrite.mockRestore()
  }
}
