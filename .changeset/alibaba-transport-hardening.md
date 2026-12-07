---
'@molecule/api-ai-alibaba': patch
---

Connection failures, timeouts, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. Streamed tool calls now report their start and argument progress live, attachments the provider cannot accept are shown to the model as a note instead of dropped, and caller-supplied `extraBody` params are sent with the request.
