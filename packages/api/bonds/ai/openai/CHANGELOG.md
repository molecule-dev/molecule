# @molecule/api-ai-openai

## 1.5.9

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.5.8

### Patch Changes

- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.

## 1.5.7

### Patch Changes

- Include provider response metadata (`model`, `responseId`, `traceId`) on non-streaming `done` events.

## 1.5.6

### Patch Changes

- Persist model metadata and add offline cache-only support to summarizeCached, and document keyless custom baseUrl support in the OpenAI bond.

## 1.5.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.5.4

### Patch Changes

- A system message in the conversation that carries content blocks is now delivered in full instead of as an empty message.
- The system prompt is now sent where OpenAI's GPT-6.2 models can cache it, so repeated turns no longer pay full input price for it.
- Connection failures, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. Chat-completions endpoints now stream tool-call start and argument progress live and report the model's reasoning, and the Responses endpoint verifies the reply belongs to this request and keeps token counts accurate when web searches run.

## 1.5.3

### Patch Changes

- Report reasoning token counts from OpenAI chat and Responses API calls.

## 1.5.2

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.5.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.5.0

### Minor Changes

- Report each rejected 429/503 body's upstream reason, read it exactly once, and use configurable upstream quota semantics to stop OpenAI/Azure billing, spend, and quota failures while preserving compatible-endpoint throttling.

## 1.4.4

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.4.3

### Patch Changes

- Tool-result messages keep their non-tool content parts instead of dropping them.

## 1.4.2

### Patch Changes

- A user message mixing `tool_result` blocks with other content parts (an image riding a tool result — the screenshot tool's capture) no longer loses the non-tool parts on the Chat Completions path: they are emitted as a user message after the tool messages, matching what the Responses, Anthropic and Gemini transports already did. Previously any such part was silently dropped.

## 1.4.1

### Patch Changes

- 43012ca: Replay each tool call's preceding reasoning and web search items on the Responses API, so a model that searched does not search again and repeat its tool call on the next turn.

## 1.4.0

### Minor Changes

- 1412226: Add `TokenUsage.webSearchRequests`, the number of provider-run web searches billed per search on top of tokens; each AI bond reports the searches its provider ran.

## 1.3.0

### Minor Changes

- b703490: Call OpenAI's Responses API (`/v1/responses`) on OpenAI's own endpoint, which lets reasoning models use function tools with reasoning enabled and forwards `serverTools` such as `web_search`; other base URLs keep `/v1/chat/completions`, and the new `api` option overrides the choice.

## 1.2.0

### Minor Changes

- 79524c5: The default model is now `gpt-6-luna` (was `gpt-5.6-luna`) when `defaultModel` is not set.

## 1.1.0

### Minor Changes

- d3fcd88: Add `ChatParams.extraBody` — extra provider-native request-body params (e.g. `reasoning_effort`, `enable_thinking`, `top_k`) shallow-merged into the outgoing request as a base, with the bond's structural fields (model, messages, tools, stream, token limit) always winning. The Gemini bond merges a nested `generationConfig` into its own rather than replacing it.

## 1.0.2

### Patch Changes

- 596361b: Serialize `tool_use` and `tool_result` message blocks as native `tool_calls` and `role:"tool"` messages instead of flattening them to placeholder text. Multi-turn agentic tool loops now receive real tool results, so models that previously looped on their first tool call and never finished can complete a tool-driven conversation.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai@1.0.1
  - @molecule/api-bond@1.0.1
  - @molecule/api-secrets@1.0.1
