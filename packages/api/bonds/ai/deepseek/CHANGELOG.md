# @molecule/api-ai-deepseek

## 1.2.9

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.2.8

### Patch Changes

- Preserve summary provider cache identity through decoration, add configurable summary validation policies and optional peer metadata on annotated static-site publishing, expand margin-notes Playwright assertions, and refine subpath dist-read guidance.

## 1.2.7

### Patch Changes

- Include provider response metadata (`model`, `responseId`, `traceId`) on non-streaming `done` events.

## 1.2.6

### Patch Changes

- A request the caller cancels now ends with the caller's own cancellation reason instead of a nameless error.
- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- Connection failures and timeouts now surface as the normal error event instead of an unhandled exception, and one corrupt stream line no longer cuts off an otherwise good reply. Attachment types the model cannot receive (documents, audio, video) are named in the message instead of being dropped, and caller-supplied extra body parameters are now sent.
- A requested web search now runs through DeepSeek's own search tool, and every reply reports how many searches it made.

## 1.2.5

### Patch Changes

- Requires `@molecule/api-ai` 1.6.2 (`onProviderHttpError`) or later, the first release that declares what it uses.

## 1.2.4

### Patch Changes

- Expose upstream DeepSeek HTTP status and diagnostic text through an optional server-side callback while preserving the client-facing error event.

## 1.2.3

### Patch Changes

- Report reasoning token counts from DeepSeek responses.

## 1.2.2

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.2.1

### Patch Changes

- Keep deliberate retry backoffs outside the network attempt timeout.

## 1.2.0

### Minor Changes

- Add a `waitForCredit` option that holds a cancellable request through HTTP 402 until the account is topped up, and report each wait to `params.onProviderWait`.

## 1.1.2

### Patch Changes

- Report the upstream reason with each rejected 429/503 body, read exactly once.

## 1.1.1

### Patch Changes

- Bound first-content waits across response headers and honor cancellation during retry delays.

## 1.1.0

### Minor Changes

- Add provider-specific image token estimates with documented DeepSeek vision support.

## 1.0.13

### Patch Changes

- b4175f6: Read native cache hit and miss counters with legacy fallback and preserve explicit zero usage.
- bc96887: Reject interrupted streams and malformed tool calls without reporting a completed response.

## 1.0.12

### Patch Changes

- ef9ab20: Replay each retained assistant turn's reasoning as `reasoning_content` when thinking mode is enabled, including turns without a tool call.

## 1.0.11

### Patch Changes

- 40df865: Surface an exhausted provider account (HTTP 402 "Insufficient Balance") as its own non-retryable balance error instead of the generic "try again" message, treat 500/502/504/529 like 503 overload, and carry the HTTP status on other API errors so callers can distinguish a billing problem from a transient outage.

## 1.0.10

### Patch Changes

- 5242cf8: Requests can carry `stop` sequences. `ChatParams.stop` declares the sequences a provider must stop generating at (OpenAI-compatible `stop`), and the DeepSeek bond sends them, capped at the 16 its API takes. The matched text is dropped from the reply, so a caller can end a reply it would discard at the cost of the tokens written before the match instead of the whole answer.

## 1.0.9

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.0.8

### Patch Changes

- 8b56035: Clarify the documentation of the stream stall bound.

## 1.0.7

### Patch Changes

- 84217b4: A stream that opens and then produces no content is now bounded: `chat()` waits at most 45 s for the first content event, asks once more with a fresh stream, and after the reply has started bounds the silence between chunks at 60 s instead of leaving both to the caller (`onStreamStall` reports each one).

## 1.0.6

### Patch Changes

- Tool-result messages keep their non-tool content parts instead of dropping them.

## 1.0.5

### Patch Changes

- A user message mixing `tool_result` blocks with other content parts (an image riding a tool result — the screenshot tool's capture) no longer loses the non-tool parts on the Chat Completions path: they are emitted as a user message after the tool messages, matching what the Responses, Anthropic and Gemini transports already did. Previously any such part was silently dropped.

## 1.0.4

### Patch Changes

- b1a0cdc: Relax a forced `toolChoice` to the model's own choice when thinking is enabled. DeepSeek rejects the combination with `400 Thinking mode does not support this tool_choice`, which fails the whole request; the thinking setting is kept and the tool nudge is degraded instead.

## 1.0.2

### Patch Changes

- The provider's fallback `defaultModel` follows the go-forward `deepseek-flash` id (was the retired `deepseek-v4-flash`).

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
