---
'@molecule/api-ai-xai': patch
---

Connection failures, a stream that dies mid-reply, and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. A requested web search is now sent in the form xAI's API expects and is metered from the response's tool count, and attachments the provider cannot accept (documents, audio, video) are shown to the model as a note instead of dropped.
