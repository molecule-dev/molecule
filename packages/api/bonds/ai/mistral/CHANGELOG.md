# @molecule/api-ai-mistral

## 1.1.1

### Patch Changes

- Maps HTTP 404 and 422 API rejections to the non-retryable invalid request error message instead of the generic retryable service error fallback.

## 1.1.0

### Minor Changes

- Adds Mistral EU model support (`mistral-large-4`, `mistral-5-flash`, `mistral-5-nano`), EU region flag handling, and Mistral bond improvements (multi-turn thinking replay, prompt caching keys, reasoning token reporting, HTTP 402 balance errors, `modelMap`, and `mistral-large-4` default).

## 1.0.0

### Major Changes

- Initial release: Mistral AI provider for @molecule/api-ai: streaming chat with tool calls, JSON output and model listing over Mistral's REST API.
