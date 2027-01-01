# @molecule/api-ai-alibaba

## 1.3.3

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.3.2

### Patch Changes

- Omit `chat_template_kwargs` on forced tool-choice requests so re-hosted Qwen4 models preserve structured tool arguments.

## 1.3.1

### Patch Changes

- Reports the tokens a request writes to Alibaba's explicit prompt cache, so they are billed at the model's cache-write price instead of plain input.

## 1.3.0

### Minor Changes

- A request that asks for web search now runs through Alibaba's Responses API instead of being rejected, so a model the endpoint serves can search beside the caller's function tools.

### Patch Changes

- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- Connection failures, timeouts, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. Streamed tool calls now report their start and argument progress live, attachments the provider cannot accept are shown to the model as a note instead of dropped, and caller-supplied `extraBody` params are sent with the request.

## 1.2.3

### Patch Changes

- Report reasoning token counts from Alibaba Cloud responses.

## 1.2.2

### Patch Changes

- The provider's fallback default model is now qwen4-max, the current Qwen flagship.

## 1.2.1

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.2.0

### Minor Changes

- Report the upstream reason with each rejected 429/503 body, read exactly once, and stop retrying the documented `BudgetLimitExceeded` budget failure under a bounded retry budget.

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

## 1.0.2

### Patch Changes

- cda70ae: Model definitions accept `supersededBy`, naming the newer-generation model that replaces an older one. Superseded models are excluded from `MODEL_IDS`, `getAvailableModels()`, `GET /ai/models` and the client picker helpers — so only the newest generation of a family is offered — while `getModel()` still returns them so saved selections and past usage stay priceable. New helpers: `isSelectableModel()` and `resolveSelectableModelId()` (server), `isSelectableModel()` (client). The Alibaba AI bond now defaults to `qwen3.8-max`.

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
