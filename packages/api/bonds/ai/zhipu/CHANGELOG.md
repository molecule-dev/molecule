# @molecule/api-ai-zhipu

## 1.3.5

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.3.4

### Patch Changes

- A requested web search now returns its results, so every reply that searched reports its search count.
- A system prompt sent as a system message in the conversation is now delivered to the model instead of being silently dropped.
- A requested web search is now enabled on the request, so Zhipu actually searches instead of silently answering without one. Connection failures, timeouts, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. Streamed tool calls now report their start and argument progress live, and attachments the provider cannot accept are shown to the model as a note instead of dropped.

## 1.3.3

### Patch Changes

- Update the default Zhipu model to `glm-5.4`.

## 1.3.2

### Patch Changes

- Report reasoning token counts from GLM responses.

## 1.3.1

### Patch Changes

- Raise the `@molecule/*` peer dependency floor to the first version that exports everything this package imports.

## 1.3.0

### Minor Changes

- Report the upstream reason with each rejected 429/503 body, read exactly once, and stop retrying Zhipu's documented balance, usage, and spend quota failures under a bounded retry budget.

## 1.2.3

### Patch Changes

- 65d90c5: Each call carries a per-request id and reports the response's own id, trace id and served model back on `done`, so a reply that does not belong to the request that asked for it can be identified and traced.

## 1.2.2

### Patch Changes

- Tool-result messages keep their non-tool content parts instead of dropping them.

## 1.2.1

### Patch Changes

- A user message mixing `tool_result` blocks with other content parts (an image riding a tool result — the screenshot tool's capture) no longer loses the non-tool parts on the Chat Completions path: they are emitted as a user message after the tool messages, matching what the Responses, Anthropic and Gemini transports already did. Previously any such part was silently dropped.

## 1.2.0

### Minor Changes

- 1412226: Add `TokenUsage.webSearchRequests`, the number of provider-run web searches billed per search on top of tokens; each AI bond reports the searches its provider ran.

## 1.1.0

### Minor Changes

- d989065: Honor `toolChoice` ('required' and named-tool forms) as OpenAI-compatible `tool_choice`. MiniMax and Moonshot family gates now key on the canonical model id (a `modelMap`-translated upstream id never matched, so re-hosted requests lost their thinking rules); MiniMax forwards image input for the natively-multimodal M3 and disables its thinking via `chat_template_kwargs` on hosts that ignore the `thinking` param; Alibaba pairs a forced tool choice with an explicit thinking-off (DashScope rejects forced `tool_choice` in thinking mode).
- 194da30: Send server tools in Zhipu's native nested schema (`{ type: 'web_search', web_search: {} }`) instead of the abstract `{ type, name }` marker, which the API rejects. New `supportsServerTools: false` config drops server tools for OpenAI-compatible hosts that don't serve them, so tool-carrying requests succeed there.

## 1.0.2

### Patch Changes

- 23dcd7f: Default model is now `glm-5.3` (was `glm-5.2`). Documents that glm-5.3 narrows `reasoning_effort` to low | high | max and can no longer disable reasoning; the budget-tokens fallback keeps returning the `'high'`/`'low'` both generations accept.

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
