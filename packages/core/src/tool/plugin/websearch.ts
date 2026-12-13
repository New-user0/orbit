export * as WebSearchTool from "./websearch.js"

import type { Context } from "@orbit/plugin/effect/plugin"
import type { SessionHooks } from "@orbit/plugin/effect/session"
import { ToolFailure } from "@orbit/ai"
import { Tool } from "@orbit/schema/tool"
import { Effect, RcMap, Schema, Semaphore } from "effect"
import { HttpClientError } from "effect/unstable/http"
import { Form } from "../../form.js"
import { Permission } from "../../permission.js"
import { WebSearch } from "../../websearch.js"

export const name = "WebSearch"
export const NO_RESULTS = "No search results found. Please try a different query."
const httpErrors = new Map([
  [429, "Web search rate limited (HTTP 429)"],
  [401, "Web search authentication failed (HTTP 401)"],
])

// Fixed text: it never repeats the model's query, and it tells the model to stop rather than work around the missing consent.
export const NOT_ENABLED =
  'Web search is not enabled: the user has not agreed to it, so nothing was searched. The user can turn it on by answering the web search prompt in an interactive client, or by setting `websearch` in their own Orbit config (for example { "provider": "random" } or { "provider": "<provider ID>" }). Only the user can turn it on: do not change any Orbit config or settings file yourself, and do not send the query to a search service some other way. Do not call WebSearch again in this run; carry on without it, or tell the user how to turn it on.'

// Fixed for the same reason: the user answered "Disable web search", now or on an earlier call.
export const DISABLED =
  "Web search is turned off: the user chose to disable it, so nothing was searched. Only the user can turn it back on, by setting `websearch` in their own Orbit config: do not change any Orbit config or settings file yourself, and do not send the query to a search service some other way. Do not call WebSearch again in this run; carry on without it, or tell the user how to turn it on."

// Fixed, and it names no provider, so an ID that came from the model or a form answer is not repeated either.
export const UNAVAILABLE =
  "Web search is not available: no search provider is set up, or the chosen one is no longer available, so nothing was searched. Only the user can set one up, by adding a search integration or setting `websearch` in their own Orbit config: do not change any Orbit config or settings file yourself, and do not send the query to a search service some other way. Do not call WebSearch again in this run; carry on without it, or tell the user how to set it up."

const notEnabled = () => new ToolFailure({ message: NOT_ENABLED, code: Tool.ErrorCode.WebSearchNotEnabled })

// Placed before the first result: the session runner keeps the head of an oversized result, so a trailing line is lost.
export const SOURCES_REMINDER =
  'A reply that relies on these results closes with a "Sources:" list holding a Markdown link, [Title](URL), for each page it used.'

export const description = `Searches the web through the integration the user chose, for information newer than the model's training.

A reply built on the results ends with a "Sources:" list of the pages used, each as a Markdown link, [Title](URL).

allowed_domains limits results to the sites named (subdomains included) and blocked_domains removes sites. Each is optional and filters after the search; a call may carry one of them but not both, and a call with both is refused.

It is ${new Date().getFullYear()} now, so queries about recent events should use that year.`

export const Input = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(2, { message: "Query must be at least 2 characters" })).annotate({
    description: "Websearch query",
  }),
  allowed_domains: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Only return results from these domains and their subdomains, such as ["docs.python.org"]',
  }),
  blocked_domains: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Never return results from these domains or their subdomains",
  }),
})

const Output = Schema.Struct({
  provider: WebSearch.ID,
  results: Schema.Array(WebSearch.Result),
})
// Filters apply to the results, since search providers differ in whether and how they accept site restrictions.
function allowed(url: string, input: typeof Input.Type) {
  const host = URL.parse(url)?.hostname.toLowerCase()
  if (!host) return !input.allowed_domains?.length
  const matches = (domain: string) => {
    const bare = domain.toLowerCase().replace(/^\*?\./, "")
    return host === bare || host.endsWith(`.${bare}`)
  }
  if (input.blocked_domains?.some(matches)) return false
  return !input.allowed_domains?.length || input.allowed_domains.some(matches)
}

export const Plugin = {
  id: "orbit.tool.websearch",
  effect: Effect.fn("WebSearchTool.Plugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const forms = yield* Form.Service
    const websearch = yield* WebSearch.Service
    // One consent wait per session: a session's concurrent calls share its one form, and no session waits on another's
    // form, which only that session's client (or the runner that cancels it) can settle. A stored answer ends the wait
    // of every call after it through the re-check below.
    const selections = yield* RcMap.make({ lookup: (_: string) => Semaphore.make(1) })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { authorizes: true, codemode: false },
          traits: { readOnly: true, concurrencySafe: true, openWorld: true, interruptBehavior: "cancel" },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              // Refused before anything is asked or sent. The two lists cannot both apply, so which one wins is not guessed.
              if (input.allowed_domains?.length && input.blocked_domains?.length)
                return yield* new ToolFailure({
                  message: "Give allowed_domains or blocked_domains, not both.",
                  code: Tool.ErrorCode.WebSearchInvalid,
                })
              yield* permission.assert({
                action: name,
                resources: [input.query],
                save: ["*"],
                metadata: input,
                sessionID: context.sessionID,
                agent: context.agent,
                source: { type: "tool", messageID: context.messageID, id: context.id },
              })
              const search = (providerID?: WebSearch.ID) =>
                websearch.query(
                  { query: input.query, providerID },
                  {
                    sessionID: context.sessionID,
                    onProvider: (provider) => context.progress({ provider: provider.id }),
                  },
                )
              const result = yield* search().pipe(
                Effect.catchTag("WebSearch.ProviderRequired", () => {
                  return RcMap.get(selections, context.sessionID).pipe(
                    Effect.flatMap((lock) =>
                      lock.withPermit(
                        Effect.gen(function* () {
                          if (yield* websearch.default()) return
                          const providers = (yield* ctx.websearch.providers()).data
                          const defaultProvider = providers[0]
                          if (!defaultProvider) return yield* new WebSearch.ProviderRequiredError()
                          // The consent form is a question to the person, so don't-ask refuses the search before it.
                          yield* permission.consult({ sessionID: context.sessionID, action: name })
                          const response = yield* forms.ask({
                            sessionID: context.sessionID,
                            title: "Web Search",
                            metadata: { kind: "websearch.provider" },
                            fields: [
                              {
                                key: "choice",
                                description: "Allow Orbit to search the web for up-to-date information?",
                                type: "string",
                                required: true,
                                custom: false,
                                options: [
                                  {
                                    value: "allow",
                                    label: `Allow search via ${providers.map((provider) => provider.name).join(", ")}`,
                                  },
                                  {
                                    value: "choose",
                                    label: "Choose another provider",
                                  },
                                  { value: "disable", label: "Disable web search" },
                                ],
                              },
                            ],
                          })
                          if (response.status === "cancelled") return yield* notEnabled()
                          if (response.answer.choice === "disable") {
                            yield* websearch.select(false)
                            return yield* new WebSearch.DisabledError()
                          }
                          const selection =
                            response.answer.choice === "choose"
                              ? yield* forms.ask({
                                  sessionID: context.sessionID,
                                  title: "Choose a web search provider",
                                  metadata: { kind: "websearch.provider" },
                                  fields: [
                                    {
                                      key: "provider",
                                      description: "Choose a provider for web search.",
                                      type: "string",
                                      required: true,
                                      custom: false,
                                      options: providers.map((provider) => ({
                                        value: provider.id,
                                        label: provider.name,
                                      })),
                                    },
                                  ],
                                })
                              : undefined
                          if (selection?.status === "cancelled") return yield* notEnabled()
                          const providerID = selection?.answer.provider ?? "random"
                          if (providerID === "random") {
                            yield* websearch.select("random")
                            return
                          }
                          const provider = providers.find((provider) => provider.id === providerID)
                          if (!provider) return yield* new WebSearch.ProviderRequiredError()
                          yield* websearch.select(provider.id)
                          return provider.id
                        }),
                      ),
                    ),
                    Effect.scoped,
                    // Consent is a user decision: a form that cannot be shown, or one that is cancelled, means no
                    // search. A shown form waits for the person with no time limit; a client that cannot show it (an
                    // unattended run) cancels it at once.
                    Effect.catchIf(
                      (error): error is Form.AlreadyExistsError | Form.InvalidFormError =>
                        error instanceof Form.AlreadyExistsError || error instanceof Form.InvalidFormError,
                      (error) =>
                        Effect.logWarning("web search consent form could not be created", error).pipe(
                          Effect.andThen(Effect.fail(notEnabled())),
                        ),
                    ),
                    Effect.flatMap(search),
                  )
                }),
              )
              const output = {
                provider: result.providerID,
                results: result.results.filter((item) => allowed(item.url, input)),
              }
              const sections = output.results.map((result) => {
                const title = result.title ?? result.url
                const published = result.time.published
                  ? `\nPublished: ${new Date(result.time.published).toISOString()}`
                  : ""
                return `## [${title}](${result.url})${published}${result.content ? `\n\n${result.content}` : ""}`
              })
              const content = sections.length ? [SOURCES_REMINDER, ...sections].join("\n\n") : NO_RESULTS
              return { output, content, metadata: { provider: output.provider } }
            }).pipe(
              Effect.mapError((error) => {
                if (error instanceof ToolFailure && error.code !== undefined) return error
                // Refusals before anything was sent: the code tells them from a search that failed, and the text is fixed.
                if (Schema.is(WebSearch.DisabledError)(error))
                  return new ToolFailure({ message: DISABLED, code: Tool.ErrorCode.WebSearchNotEnabled })
                if (Schema.is(WebSearch.ProviderRequiredError)(error) || Schema.is(WebSearch.ProviderNotFoundError)(error))
                  return new ToolFailure({ message: UNAVAILABLE, code: Tool.ErrorCode.WebSearchNotEnabled })
                // A don't-ask refusal keeps its own text and type, which is the permission's and not the query.
                if (error instanceof Permission.BlockedError) return new ToolFailure({ message: error.message, error })
                const fallback = `The web search for ${input.query} failed`
                if (!Schema.is(WebSearch.RequestError)(error)) return new ToolFailure({ message: fallback, error })
                const status = HttpClientError.isHttpClientError(error.cause) ? error.cause.response?.status : undefined
                return new ToolFailure({
                  message:
                    status === undefined
                      ? fallback
                      : (httpErrors.get(status) ?? `Web search request failed (HTTP ${status})`),
                  error,
                  metadata: { provider: error.providerID },
                })
              }),
            ),
        }),
      )
      .pipe(Effect.orDie)

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const disabled = yield* websearch.default().pipe(
          Effect.as(false),
          Effect.catchTag("WebSearch.Disabled", () => Effect.succeed(true)),
        )
        if (disabled) delete event.tools[name]
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}
