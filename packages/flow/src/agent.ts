import { isPermissionModeForbiddenError, type OrbitClient } from "@orbit/client"
import { waitForBackground } from "./background.js"
import type { ErrorClass, Usage } from "./workflow.js"

// One attempt of one agent node: a fresh Orbit session in the node's directory, one prompt, then the final reply,
// usage and error read back from the session.

export interface Attempt {
  readonly session: string
  readonly text: string
  readonly usage: Usage
  readonly error?: { readonly class: ErrorClass; readonly message: string }
}

export async function attempt(
  client: OrbitClient,
  input: {
    readonly directory: string
    readonly title: string
    readonly prompt: string
    readonly model?: string
    readonly agent?: string
    readonly timeout?: number
    /** Continue this session instead of starting one; its model, agent and permission mode stay as they are. */
    readonly session?: string
    /** The node's policy, which gives a new session its permission mode through `nodeMode`. */
    readonly policy?: "reject" | "auto"
    /**
     * Called once the session exists, before any action can ask for permission. `managed` says that policy refused the
     * bypass mode, so the session was started without it.
     */
    readonly started: (session: string, managed: boolean) => void
  },
): Promise<Attempt> {
  if (input.model && !input.session) {
    const models = await available(client, input.directory, input.model)
    if (!models.includes(input.model)) {
      const provider = input.model.split("/")[0]
      const same = models.filter((item) => item.startsWith(`${provider}/`))
      return {
        session: "",
        text: "",
        usage: {},
        error: {
          class: "invalid",
          message: `Model ${input.model} is not available. ${
            same.length > 0
              ? `Available ${provider} models: ${same.join(", ")}.`
              : `Provider ${provider} has no models here.`
          } \`orb models\` lists every model.`,
        },
      }
    }
  }
  const session = input.session ? { id: input.session, managed: false } : await open(client, input)
  input.started(session.id, session.managed)
  // Newest first, so a long session's latest reply is always in the page; on a continued session, only messages
  // that were not there before this prompt count toward its reply and usage.
  const recent = () => client.message.list({ sessionID: session.id, limit: 200, order: "desc" })
  const before = new Set(input.session ? (await recent()).data.map((message) => message.id) : [])
  // A step's text comes from the workflow file, not from a person typing in the session, so it goes in as an agent's
  // prompt, as the workflow tool sends its own: a keyword in it does not raise the reasoning effort.
  const admitted = await client.session.prompt({
    sessionID: session.id,
    text: input.prompt,
    delivery: "steer",
    metadata: { origin: "agent" },
  })
  // A command the model moved to the background outlives its step, and its notice starts another one, so the reply
  // is read only once those have ended too. The timeout covers both waits.
  let abandoned = false
  const finished = await waitFor(
    delivered(client, session.id, admitted?.id).then(() =>
      waitForBackground({
        client,
        sessionID: session.id,
        location: { directory: input.directory },
        abandoned: () => abandoned,
      }),
    ),
    input.timeout,
  )
  if (!finished) {
    abandoned = true
    await client.session.interrupt({ sessionID: session.id }).catch(() => undefined)
    return {
      session: session.id,
      text: "",
      usage: {},
      error: { class: "timeout", message: `No result within ${input.timeout} ms` },
    }
  }
  const assistant = (await recent()).data
    .filter((message) => !before.has(message.id))
    .toReversed()
    .flatMap((message) => (message.type === "assistant" ? [message] : []))
  const last = assistant.at(-1)
  return {
    session: session.id,
    text: (last?.content ?? [])
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n")
      .trim(),
    usage: {
      cost: assistant.reduce((total, message) => total + (message.cost ?? 0), 0),
      input: assistant.reduce((total, message) => total + (message.tokens?.input ?? 0), 0),
      output: assistant.reduce((total, message) => total + (message.tokens?.output ?? 0), 0),
    },
    ...(last?.error
      ? { error: { class: classify(last.error.type), message: last.error.message } }
      : last
        ? {}
        : {
            error: {
              class: "unknown" as const,
              message: input.model
                ? "The agent produced no reply"
                : 'The agent produced no reply. No model was set for it; set `model` on the agent, or "model" in orbit.json.',
            },
          }),
  }
}

/**
 * The permission mode a node session starts in, from the node's policy: bypass for `auto`, the one value
 * `workflowApprovals` lists a node for, and default for every other value. A session is always created with its mode
 * named, so the person's own `permission_mode` never widens a node that the workflow did not mark `auto` (classes 2
 * and 8).
 */
export function nodeMode(policy: unknown) {
  return policy === "auto" ? ("bypass" as const) : ("default" as const)
}

// A new session for the attempt, in the mode `nodeMode` gives. A refusal of bypass by policy (403 `managed`), or a 403
// whose reason this build does not know, a newer server's, starts the session again in default, and says so. Every
// other refusal, a 400 whatever its reason and a 403 `not_allowed` among them, fails the attempt with the server's
// reason. The table "When the server refuses bypass" in docs/flow.md gives each, and permissions.test.ts checks it.
async function open(
  client: OrbitClient,
  input: {
    readonly directory: string
    readonly title: string
    readonly model?: string
    readonly agent?: string
    readonly policy?: "reject" | "auto"
  },
) {
  const create = (mode: "bypass" | "default") =>
    client.session.create({
      title: input.title,
      location: { directory: input.directory },
      ...(input.model ? { model: modelRef(input.model) } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      permission_mode: mode,
      ...(mode === "bypass" ? { allow_bypass: true } : {}),
    })
  const mode = nodeMode(input.policy)
  if (mode === "default") return { id: (await create(mode)).id, managed: false }
  return create(mode).then(
    (session) => ({ id: session.id, managed: false }),
    async (error: unknown) => {
      if (!isPermissionModeForbiddenError(error) || NOT_POLICY.includes(error.reason)) throw error
      return { id: (await create("default")).id, managed: true }
    },
  )
}

// The reasons this build knows for a refused mode that are not a policy turning it off.
const NOT_POLICY = ["environment", "not_allowed", "unsupported"]

// `session.wait` resolves once no execution is active, and it says nothing about a prompt that no execution has taken
// yet (an execution that ended just before the prompt was admitted, a wake that coalesced into it). Such a prompt
// is still in the inbox, so the reply is awaited until it has been delivered. A prompt that stays queued for this
// long is not going to run, and is read as it is.
const DELIVERY_GRACE_MS = 10_000

async function delivered(client: OrbitClient, sessionID: string, inboxID: string | undefined) {
  const started = Date.now()
  while (true) {
    await client.session.wait({ sessionID })
    // Without an id (a server that does not report one) there is nothing to look for.
    if (!inboxID) return
    const queued = await client.session.inbox.list({ sessionID }).catch(() => [])
    if (!queued.some((item) => item.id === inboxID) || Date.now() - started > DELIVERY_GRACE_MS) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

export function modelRef(model: string) {
  const separator = model.indexOf("/")
  if (separator <= 0) throw new Error(`Model must be provider/model, got ${model}`)
  return { providerID: model.slice(0, separator), id: model.slice(separator + 1) }
}

/** Map the session's structured error type onto the classes retry policies are written in. */
export function classify(type: string): ErrorClass {
  if (type === "provider.rate-limit") return "rate-limit"
  if (type === "provider.internal" || type === "provider.transport" || type === "provider.invalid-output")
    return "transient"
  if (type === "provider.timeout") return "timeout"
  if (type === "provider.auth") return "auth"
  if (type === "provider.quota") return "quota"
  if (type === "provider.content-filter") return "content"
  if (type === "provider.invalid-request" || type === "provider.no-route" || type === "provider.unsupported-operation")
    return "invalid"
  if (type === "permission.rejected") return "permission"
  return "unknown"
}

function waitFor(promise: Promise<unknown>, timeout: number | undefined) {
  if (!timeout) return promise.then(() => true)
  return Promise.race([
    promise.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), timeout)),
  ])
}

// The server's model list can come before every provider has loaded, so a missing model is only reported once the
// list has stopped changing. A list that contains the model is cached for the rest of the run.
const settled = new WeakMap<OrbitClient, ReadonlyArray<string>>()

async function available(client: OrbitClient, directory: string, model: string) {
  const known = settled.get(client)
  if (known?.includes(model)) return known
  const deadline = Date.now() + 15_000
  const poll = async (previous: string, stable: number): Promise<ReadonlyArray<string>> => {
    const current = (await client.model.list({ location: { directory } })).data.map(
      (item) => `${item.providerID}/${item.id}`,
    )
    const key = current.join("\n")
    if (current.includes(model) || (key === previous && current.length > 0 && stable >= 2) || Date.now() > deadline)
      return current
    await Bun.sleep(250)
    return poll(key, key === previous ? stable + 1 : 0)
  }
  const models = await poll("", 0)
  if (models.includes(model)) settled.set(client, models)
  return models
}
