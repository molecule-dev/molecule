---
'@molecule/api-ai-openai': patch
---

Connection failures, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. Chat-completions endpoints now stream tool-call start and argument progress live and report the model's reasoning, and the Responses endpoint verifies the reply belongs to this request and keeps token counts accurate when web searches run.
