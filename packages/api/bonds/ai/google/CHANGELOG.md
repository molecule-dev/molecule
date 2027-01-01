# @molecule/api-ai-google

## 1.3.12

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.3.11

### Patch Changes

- Defaults to gemini-helium when no model is configured, and sends its thinking level.

## 1.3.10

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.3.9

### Patch Changes

- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- Connection failures, a stream that dies mid-reply (including the provider's own request timeout), and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. A response body that is stopped early is released immediately instead of holding its connection until garbage collection.

## 1.3.8

### Patch Changes

- Report thinking token counts from Gemini responses.

## 1.3.7

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.3.6

### Patch Changes

- Defaults to gemini-4-hydrogen when no model is configured.

## 1.3.5

### Patch Changes

- Report the upstream reason with each rejected 429/500/503 body, read exactly once.

## 1.3.3

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.3.2

### Patch Changes

- Gemini accepts other models' tool calls.

## 1.3.1

### Patch Changes

- 43012ca: Replay a tool call Gemini did not make (history from another model) with Google's placeholder thought signature instead of failing the request.

## 1.3.0

### Minor Changes

- 1412226: Add `TokenUsage.webSearchRequests`, the number of provider-run web searches billed per search on top of tokens; each AI bond reports the searches its provider ran.

## 1.2.1

### Patch Changes

- The default model is now gemini-3.8-flash.

## 1.2.0

### Minor Changes

- d5289ec: Tool-use blocks and events carry an optional provider-opaque `signature` replay token. The Google bond captures Gemini 3.x's part-level `thoughtSignature` on function calls and echoes it on replayed calls — without it, Gemini rejects the second request of any tool round-trip (400 "Function call is missing a thought_signature"). The Google bond also sends `thinking.effort` as `thinkingLevel` (previously the effort value was silently ignored and a fixed token budget was sent), and forwards the `google_search` server tool with `includeServerSideToolInvocations` when function tools ride along.

## 1.1.0

### Minor Changes

- d3fcd88: Add `ChatParams.extraBody` — extra provider-native request-body params (e.g. `reasoning_effort`, `enable_thinking`, `top_k`) shallow-merged into the outgoing request as a base, with the bond's structural fields (model, messages, tools, stream, token limit) always winning. The Gemini bond merges a nested `generationConfig` into its own rather than replacing it.

## 1.0.2

### Patch Changes

- Default model is now `gemini-3.7-flash`, replacing the superseded `gemini-3.6-flash`.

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
  - @molecule/api-i18n@1.0.1
  - @molecule/api-secrets@1.0.1
