---
'@molecule/api-ai-google': patch
---

Connection failures, a stream that dies mid-reply (including the provider's own request timeout), and a non-JSON success body now surface as the package's standard error event instead of throwing, and cancelling a request during a rate-limit retry wait propagates the cancel instead of reporting a rate limit. A response body that is stopped early is released immediately instead of holding its connection until garbage collection.
