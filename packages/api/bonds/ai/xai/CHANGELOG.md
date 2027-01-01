# @molecule/api-ai-xai

## 1.1.1

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.1.0

### Minor Changes

- A request that asks for web search now runs through xAI's Responses API, so a model can search beside the caller's function tools and every reply reports how many searches it made.

### Patch Changes

- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- Connection failures, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. A requested web search is now sent in the form xAI's API expects and is metered from the response's tool count, and attachments the provider cannot accept (documents, audio, video) are shown to the model as a note instead of dropped.

## 1.0.12

### Patch Changes

- Requires `@molecule/api-ai` 1.6.1 or later, the first release that declares what it uses.

## 1.0.11

### Patch Changes

- Report reasoning token counts from xAI responses.

## 1.0.10

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.0.9

### Patch Changes

- Report the upstream reason with each rejected 429/503 body, read exactly once.

## 1.0.7

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.0.6

### Patch Changes

- Tool-result messages keep their non-tool content parts instead of dropping them.

## 1.0.5

### Patch Changes

- A user message mixing `tool_result` blocks with other content parts (an image riding a tool result — the screenshot tool's capture) no longer loses the non-tool parts on the Chat Completions path: they are emitted as a user message after the tool messages, matching what the Responses, Anthropic and Gemini transports already did. Previously any such part was silently dropped.

## 1.0.4

### Patch Changes

- 8963d38: Default model is now grok-4.7.

## 1.0.2

### Patch Changes

- 199861d: Parse xAI's string-form error bodies (`{ code, error }`) so upstream 400 details are logged instead of a bare "HTTP 400", and surface an attachment-specific message when an image is rejected for size instead of the generic invalid-request text.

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
