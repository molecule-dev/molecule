# @molecule/api-ai-minimax

## 1.4.1

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.4.0

### Minor Changes

- A request that asks for web search now runs through MiniMax's Responses API, so a model can search beside the caller's function tools and every reply reports how many searches it made.

### Patch Changes

- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- A chat request now reports a dropped connection, a timeout, a stream that dies mid-answer or a non-JSON reply as the usual error event instead of throwing, and cancelling during a rate-limit retry stops cleanly. Attachments this provider cannot receive are named to the model instead of dropped, request-body extras are sent, and a tool call is reported as soon as it starts streaming.

## 1.3.0

### Minor Changes

- Supports MiniMax M4: forwards image input and sends the reasoning effort for it, and refuses a MiniMax M-series model it does not know instead of sending a request built for the wrong one.

## 1.2.4

### Patch Changes

- Preserve reasoning token counts when MiniMax chat endpoints provide them.

## 1.2.3

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.2.2

### Patch Changes

- Report the upstream reason with each rejected 429/503 body, read exactly once.

## 1.2.0

### Minor Changes

- 06d7140: Supports MiniMax M3.1 Flash: its thinking cannot be disabled, so reasoning depth is sent as `reasoning_effort` instead.

## 1.1.4

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.1.3

### Patch Changes

- Tool-result messages keep their non-tool content parts instead of dropping them.

## 1.1.2

### Patch Changes

- A user message mixing `tool_result` blocks with other content parts (an image riding a tool result — the screenshot tool's capture) no longer loses the non-tool parts on the Chat Completions path: they are emitted as a user message after the tool messages, matching what the Responses, Anthropic and Gemini transports already did. Previously any such part was silently dropped.

## 1.1.0

### Minor Changes

- d989065: Honor `toolChoice` ('required' and named-tool forms) as OpenAI-compatible `tool_choice`. MiniMax and Moonshot family gates now key on the canonical model id (a `modelMap`-translated upstream id never matched, so re-hosted requests lost their thinking rules); MiniMax forwards image input for the natively-multimodal M3 and disables its thinking via `chat_template_kwargs` on hosts that ignore the `thinking` param; Alibaba pairs a forced tool choice with an explicit thinking-off (DashScope rejects forced `tool_choice` in thinking mode).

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
